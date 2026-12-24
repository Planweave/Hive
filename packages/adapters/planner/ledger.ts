import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { Draft } from './planner.ts'
import type {
  Approval,
  AutoResolutionRecord,
  CallCounts,
  DecisionPayload,
  DraftFailureState,
  EvidenceBundle,
  JudgmentOutcome,
  ModelCallLogEntry,
  OpenQuestionOptions,
  QuestionHistoryEntry,
  QuestionStateRecord,
  RecordedPreference,
  ReviewResult,
  Snapshot,
  WithdrawalPayload,
} from './types.ts'

const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const now = () => new Date().toISOString()

// Keep R1 rows readable. New receipts distinguish explicit parameters from
// defaults and compare JSON objects independently of their key order.
function requestHash(payload: unknown) {
  const json = JSON.stringify(payload, (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]))
  })
  return 'v2:' + createHash('sha256').update(json).digest('hex')
}

export function normalizeRequestId(requestId: string | undefined): string | undefined {
  if (requestId === undefined) return undefined
  if (typeof requestId !== 'string' || !requestId.trim()) {
    throw new Error('BAD_REQUEST_ID')
  }
  return requestId.trim()
}

// Presentation order cannot by itself establish a change of facts.
function comparisonRows(rows: string[][]) {
  return rows.map(row => JSON.stringify(row)).sort()
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

export type ReserveRequestResult<T> =
  | { status: 'completed'; result: T }
  | { status: 'join'; owner: string }
  | { status: 'busy'; owner: string }
  | { status: 'acquired' }

// One file per plan. SQLite serializes competing claimants, including other processes.
export function ledger(file: string) {
  const db = new DatabaseSync(file)
  db.exec(`
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS draft (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), body TEXT NOT NULL, approval TEXT
    );
    CREATE TABLE IF NOT EXISTS calls (
      run TEXT PRIMARY KEY, node TEXT NOT NULL, version INTEGER NOT NULL,
      state TEXT NOT NULL, body TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS unresolved ON calls(node) WHERE state='running';
    CREATE TABLE IF NOT EXISTS draft_meta (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      epoch INTEGER NOT NULL DEFAULT 0,
      last_failure TEXT
    );
    CREATE TABLE IF NOT EXISTS draft_material_limits (
      draft_id TEXT PRIMARY KEY, identities TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS model_calls (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      phase TEXT NOT NULL,
      draft_revision INTEGER,
      node_id TEXT,
      run_id TEXT,
      state TEXT NOT NULL,
      error TEXT,
      body TEXT NOT NULL,
      at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS questions (
      node TEXT PRIMARY KEY,
      version INTEGER NOT NULL,
      status TEXT NOT NULL,
      body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS question_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      node TEXT NOT NULL,
      version INTEGER NOT NULL,
      event TEXT NOT NULL,
      body TEXT NOT NULL,
      at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conclusion_starts (
      node TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      reused TEXT NOT NULL,
      at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auto_resolutions (
      node TEXT PRIMARY KEY,
      body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS preferences (
      id TEXT PRIMARY KEY,
      body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS requests (
      id TEXT PRIMARY KEY,
      op TEXT NOT NULL,
      hash TEXT NOT NULL,
      result TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS execution_bindings (
      run TEXT PRIMARY KEY, call_id TEXT NOT NULL UNIQUE, identity TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS execution_preflight (
      run TEXT PRIMARY KEY, call_id TEXT NOT NULL, initial_hash TEXT NOT NULL, context_hash TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('queued','started','cancelled'))
    );
    CREATE TABLE IF NOT EXISTS verified_tool_inputs (
      run TEXT NOT NULL, node TEXT NOT NULL, source_run TEXT NOT NULL, sha256 TEXT NOT NULL, body TEXT NOT NULL,
      PRIMARY KEY(run, node)
    );
    CREATE TABLE IF NOT EXISTS judgment_receipts (
      call_id TEXT PRIMARY KEY, bundle_hash TEXT NOT NULL, receipt_hash TEXT NOT NULL, body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS output_reviews (
      run TEXT PRIMARY KEY, identity TEXT NOT NULL, owner TEXT NOT NULL, receipt TEXT
    );
    CREATE TABLE IF NOT EXISTS draft_attempts (
      owner TEXT PRIMARY KEY, request_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS inflight_requests (
      id TEXT PRIMARY KEY,
      op TEXT NOT NULL,
      hash TEXT NOT NULL,
      owner TEXT NOT NULL,
      started_at TEXT NOT NULL
    );
  `)
  db.prepare('INSERT OR IGNORE INTO draft_meta(singleton, epoch, last_failure) VALUES(1, 0, NULL)').run()

  function transaction<T>(fn: () => T): T {
    db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      db.exec('COMMIT')
      return value
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Ignore rollback failure when transaction is already closed.
      }
      throw error
    }
  }

  function current() {
    const row = db.prepare('SELECT * FROM draft').get()
    return {
      draft: row ? (JSON.parse(String(row.body)) as Draft) : undefined,
      approval: row?.approval ? (JSON.parse(String(row.approval)) as Approval) : undefined,
    }
  }

  // A deletion removes access, not a recorded dispute. Keep only the key of
  // a disputed original in this plan, never its name or bytes. Old keyed
  // edits may be the only surviving record after a list was cleared.
  function rememberDisputes(draft: Draft | undefined) {
    if (!draft?.id || !Array.isArray(draft.materials)) return
    for (const m of draft.materials) {
      if (m?.verified !== false || !m.id) continue
      const raw = typeof m.content === 'string'
        ? createHash('sha256').update(m.content).digest('hex') : m.sha256
      if (raw) db.prepare('INSERT OR IGNORE INTO material_disputes(identity) VALUES(?)')
        .run(hash([draft.id, m.id, raw]))
    }
  }

  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='material_disputes'").get()) {
    transaction(() => {
      db.exec('CREATE TABLE IF NOT EXISTS material_disputes(identity TEXT PRIMARY KEY)')
      rememberDisputes(current().draft)
      for (const row of db.prepare("SELECT result FROM requests WHERE op IN ('plan','revise','retryValidation')").iterate()) {
        rememberDisputes(JSON.parse(String(row.result)))
      }
    })
  }

  function lastFailure(): DraftFailureState | undefined {
    const row = db.prepare('SELECT last_failure FROM draft_meta WHERE singleton=1').get()
    return row?.last_failure ? (JSON.parse(String(row.last_failure)) as DraftFailureState) : undefined
  }

  function epoch(): number {
    const row = db.prepare('SELECT epoch FROM draft_meta WHERE singleton=1').get()
    return Number(row?.epoch ?? 0)
  }

  function snapshot(runId: string) {
    const row = db.prepare('SELECT body FROM calls WHERE run=?').get(runId)
    return row ? (JSON.parse(String(row.body)) as Snapshot) : undefined
  }

  // Persist the start identity independently from the mutable running/ready
  // snapshot. A terminal receipt must additionally match the actual call log.
  function executionIdentity(s: Snapshot) {
    return hash([s.planId, s.revision, s.nodeId, s.version, s.runId, s.approvalCardId,
      s.packetHash, s.approvalHash, s.inputsHash, s.call.kind, s.call.tier, s.call.startedAt, s.call.inputHash])
  }

  function boundCall(s: Snapshot) {
    if (!s.call?.id || s.call.kind !== 'compose') return undefined
    const bound = db.prepare('SELECT call_id, identity FROM execution_bindings WHERE run=?').get(s.runId)
    if (bound && (bound.call_id !== s.call.id || bound.identity !== executionIdentity(s))) return undefined
    const calls = db.prepare("SELECT * FROM model_calls WHERE (run_id=? AND phase != 'review') OR id=?").all(s.runId, s.call.id)
    if (!calls.length) return bound && (s.state === 'running' || s.retirement) ? s.call.id : undefined
    const log = calls[0]!
    if (calls.length !== 1 || log.id !== s.call.id || log.node_id !== s.nodeId || log.run_id !== s.runId ||
        log.phase !== 'execution' || log.kind !== 'compose' || log.draft_revision !== s.revision) return undefined
    const recorded = JSON.parse(String(log.body))
    if (recorded.id !== s.call.id || executionIdentity({ ...s, call: recorded }) !== executionIdentity(s)) return undefined
    if (!s.retirement && s.state !== 'running' && (log.state !== (s.state === 'ready' ? 'ok' : 'failed') ||
        requestHash(recorded) !== requestHash(s.call))) return undefined
    return s.call.id
  }

  function counts(): CallCounts {
    const rows = db.prepare('SELECT kind, phase, state FROM model_calls').all() as Array<{
      kind: string
      phase: string
      state: string
    }>
    let planningCalls = 0
    let repairCalls = 0
    let judgmentCalls = 0
    let reviewCalls = 0
    let executionCount = 0
    let failedCalls = 0
    for (const row of rows) {
      if (row.phase === 'planning') planningCalls++
      if (row.kind === 'repair') repairCalls++
      if (row.phase === 'judgment') judgmentCalls++
      if (row.phase === 'execution') executionCount++
      if (row.phase === 'review') reviewCalls++
      if (row.state === 'failed') failedCalls++
    }
    return {
      planningCalls,
      repairCalls,
      judgmentCalls,
      ...(reviewCalls ? { reviewCalls } : {}),
      executionCount,
      totalModelCalls: rows.length,
      failedCalls,
    }
  }

  function callLog(): ModelCallLogEntry[] {
    const rows = db
      .prepare(
        'SELECT id, kind, phase, draft_revision, node_id, run_id, state, error, body, at FROM model_calls ORDER BY rowid ASC',
      )
      .all() as Array<Record<string, unknown>>
    return rows.map((r) => ({
      id: String(r.id),
      kind: r.kind as ModelCallLogEntry['kind'],
      phase: r.phase as ModelCallLogEntry['phase'],
      draftRevision: r.draft_revision === null ? null : Number(r.draft_revision),
      nodeId: r.node_id === null ? null : String(r.node_id),
      runId: r.run_id === null ? null : String(r.run_id),
      state: r.state as ModelCallLogEntry['state'],
      error: r.error === null ? null : String(r.error),
      call: JSON.parse(String(r.body)),
      at: String(r.at),
    }))
  }

  function recordModelCall(entry: ModelCallLogEntry) {
    db.prepare(
      'INSERT OR REPLACE INTO model_calls(id, kind, phase, draft_revision, node_id, run_id, state, error, body, at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    ).run(
      entry.id,
      entry.kind,
      entry.phase,
      entry.draftRevision,
      entry.nodeId,
      entry.runId,
      entry.state,
      entry.error,
      JSON.stringify(entry.call),
      entry.at,
    )
  }

  function checkRequest<T>(
    rawRequestId: string | undefined,
    op: string,
    payload: unknown,
  ): T | undefined {
    const requestId = normalizeRequestId(rawRequestId)
    if (!requestId) return undefined
    const row = db.prepare('SELECT op, hash, result FROM requests WHERE id=?').get(requestId)
    const claim = row ?? db.prepare('SELECT op, hash FROM inflight_requests WHERE id=?').get(requestId)
    if (!claim) return undefined
    if (claim.op !== op) throw new Error('REQUEST_COLLISION')
    const result = row && JSON.parse(String(row.result))
    const expected = String(claim.hash)
    if (expected !== requestHash(payload) && expected !== hash(payload)) {
      // R1 hashed the then-current revision even when the caller did not send
      // one. Use only the revision in that receipt, never today's draft.
      const legacyRetry = op === 'retryValidation' && result && hash(payload) === hash({}) &&
        Number.isSafeInteger(result.revision) && expected === hash({ revision: result.revision })
      if (!legacyRetry) throw new Error('REQUEST_COLLISION')
    }
    return result as T | undefined
  }

  function saveRequest(
    rawRequestId: string | undefined,
    op: string,
    payload: unknown,
    result: unknown,
  ) {
    const requestId = normalizeRequestId(rawRequestId)
    if (!requestId) return
    db.prepare('INSERT OR IGNORE INTO requests(id, op, hash, result) VALUES(?,?,?,?)').run(
      requestId,
      op,
      requestHash(payload),
      JSON.stringify(result),
    )
    db.prepare('DELETE FROM inflight_requests WHERE id=?').run(requestId)
  }

  function reserveRequest<T>(
    rawRequestId: string | undefined,
    op: string,
    payload: unknown,
    owner: string,
    isLiveOwner: (candidateOwner: string) => boolean,
  ): ReserveRequestResult<T> {
    const requestId = normalizeRequestId(rawRequestId)
    if (!requestId) return { status: 'acquired' }
    const digest = requestHash(payload)
    return transaction(() => {
      const done = checkRequest<T>(requestId, op, payload)
      if (done !== undefined) return { status: 'completed', result: done }
      const inflight = db.prepare('SELECT owner FROM inflight_requests WHERE id=?').get(requestId)
      if (inflight) {
        const existingOwner = String(inflight.owner)
        if (isLiveOwner(existingOwner)) {
          return { status: 'join', owner: existingOwner }
        }
        const ownerPid = Number(existingOwner.split(':')[0])
        if (isPidAlive(ownerPid)) {
          return { status: 'busy', owner: existingOwner }
        }
      }
      if (op === 'retryValidation') {
        // Check the other owners before *either* a fresh claim or a dead-owner
        // takeover. An edit already in flight has priority over the old draft.
        const { draft, approval } = current()
        const revision = (payload as { revision?: number }).revision
        if (approval || !draft || (revision !== undefined && revision !== draft.revision)) {
          throw new Error('STALE_DRAFT')
        }
        if (draft.validation.status !== 'unavailable') throw new Error('REPAIR_LIMIT_REACHED')
        const pending = db.prepare("SELECT owner FROM inflight_requests WHERE op IN ('revise','retryValidation')").all()
        if (pending.some(row => isPidAlive(Number(String(row.owner).split(':')[0])))) {
          throw new Error('REQUEST_IN_PROGRESS')
        }
      }
      if (inflight) {
        // A dead process may have sent the request upstream. Without a
        // committed receipt we cannot charge it again as a replay.
        if (db.prepare('SELECT 1 FROM draft_attempts WHERE owner=? AND request_id=?')
          .get(String(inflight.owner), requestId)) throw new Error('REQUEST_IN_PROGRESS')
        db.prepare('UPDATE inflight_requests SET owner=?, started_at=? WHERE id=?').run(owner, now(), requestId)
      } else {
        db.prepare('INSERT INTO inflight_requests(id, op, hash, owner, started_at) VALUES(?,?,?,?,?)')
          .run(requestId, op, digest, owner, now())
      }
      db.prepare('INSERT INTO draft_attempts(owner, request_id) VALUES(?,?)').run(owner, requestId)
      return { status: 'acquired' }
    })
  }

  function releaseInflight(rawRequestId: string | undefined, owner: string) {
    const requestId = normalizeRequestId(rawRequestId)
    if (!requestId) return
    transaction(() => {
      db.prepare('DELETE FROM inflight_requests WHERE id=? AND owner=?').run(requestId, owner)
      db.prepare('DELETE FROM draft_attempts WHERE owner=?').run(owner)
    })
  }

  function supersedeNodePreferences(nodeId: string, replacementId: string) {
    const rows = db.prepare('SELECT id, body FROM preferences').all() as Array<{
      id: string
      body: string
    }>
    const prefPrefix = `pref:${nodeId}:`
    const corrPrefix = `corr:${nodeId}:`
    for (const row of rows) {
      const parsed = JSON.parse(row.body) as RecordedPreference & { supersededBy?: string }
      const belongs = parsed.nodeId !== undefined ? parsed.nodeId === nodeId
        : row.id.startsWith(prefPrefix) || row.id.startsWith(corrPrefix)
      if (belongs && !parsed.supersededBy) {
        db.prepare('UPDATE preferences SET body=? WHERE id=?').run(
          JSON.stringify({ ...parsed, supersededBy: replacementId }), row.id,
        )
      }
    }
  }

  function appendQuestionHistory(
    nodeId: string,
    questionVersion: number,
    event: QuestionHistoryEntry['event'],
    body: Record<string, unknown>,
  ) {
    db.prepare(
      'INSERT INTO question_history(node, version, event, body, at) VALUES(?,?,?,?,?)',
    ).run(nodeId, questionVersion, event, JSON.stringify(body), now())
  }

  function autoResolution(nodeId: string): AutoResolutionRecord | undefined {
    const row = db.prepare('SELECT body FROM auto_resolutions WHERE node=?').get(nodeId)
    return row ? JSON.parse(String(row.body)) : undefined
  }

  function storeAuto(rec: AutoResolutionRecord) {
    db.prepare('INSERT OR REPLACE INTO auto_resolutions(node, body) VALUES(?,?)').run(
      rec.nodeId, JSON.stringify(rec),
    )
    appendQuestionHistory(rec.nodeId, rec.questionVersion, 'auto_resolved', { ...rec })
  }

  return {
    current,
    lastFailure,
    epoch,
    snapshot,
    snapshots(nodeId: string): Snapshot[] {
      const rows = db
        .prepare('SELECT body FROM calls WHERE node=? ORDER BY rowid ASC')
        .all(nodeId) as Array<{ body: string }>
      return rows.map((r) => JSON.parse(r.body) as Snapshot)
    },
    counts,
    callLog,
    boundCall,
    disputed(planId: string, id: string, sha256: string) {
      return !!db.prepare('SELECT 1 FROM material_disputes WHERE identity=?')
        .get(hash([planId, id, sha256]))
    },
    recordModelCall,
    // A receipt is a historical response, not permission to adopt it now.
    // The original bundle is compared by digest, never stored in this table.
    finishJudgment(bundle: EvidenceBundle, outcome: JudgmentOutcome) {
      const { call, nodeId } = outcome
      const identity = requestHash(bundle)
      transaction(() => {
        recordModelCall({ id: call.id, kind: 'judge', phase: 'judgment',
          nodeId, runId: null, draftRevision: null, state: 'ok', error: null, at: now(), call })
        db.prepare('INSERT INTO judgment_receipts(call_id,bundle_hash,receipt_hash,body) VALUES(?,?,?,?)')
          .run(call.id, identity, hash([identity, outcome]), JSON.stringify(outcome))
      })
    },
    judgmentReceipt(callId: string, expected?: EvidenceBundle): JudgmentOutcome | null {
      if (!callId?.trim()) return null
      const row = db.prepare(`SELECT r.body,r.bundle_hash,r.receipt_hash,m.body AS trace,m.node_id
        FROM judgment_receipts r JOIN model_calls m ON m.id=r.call_id
        WHERE r.call_id=? AND m.phase='judgment' AND m.kind='judge' AND m.state='ok' AND m.run_id IS NULL`).get(callId)
      if (!row || (expected && requestHash(expected) !== row.bundle_hash)) return null
      try {
        const result = JSON.parse(String(row.body)) as JudgmentOutcome
        const draft = current().draft
        if (result.call.id !== callId || result.nodeId !== row.node_id ||
            (draft && result.planId !== draft.id) || requestHash(result.call) !== requestHash(JSON.parse(String(row.trace))) ||
            hash([row.bundle_hash, result]) !== row.receipt_hash) return null
        return result
      } catch {
        return null
      }
    },
    // Never repeat a review after loss of the reviewer. A new dispatch
    // has its own run id and cannot reuse this receipt.
    reserveReview(run: string, identity: string, owner: string, interrupted: ReviewResult,
      local: (key: string) => boolean, gapIdentity: string, legacyIdentity?: string[]): ReserveRequestResult<ReviewResult> {
      return transaction(() => {
        const row = db.prepare('SELECT * FROM output_reviews WHERE run=?').get(run)
        if (!row) {
          db.prepare('INSERT INTO output_reviews(run,identity,owner) VALUES(?,?,?)').run(run, identity, owner)
          return { status: 'acquired' }
        }
        if (row.identity !== identity) {
          // The old material review receipt did not retain all original
          // citations. Preserve the real charge, never replay an unchecked
          // pass or send another model request after a protocol upgrade.
          if (legacyIdentity?.includes(String(row.identity)) && row.receipt) {
            const prior = JSON.parse(String(row.receipt)) as ReviewResult
            const trace = prior.call && db.prepare("SELECT body FROM model_calls WHERE id=? AND run_id=? AND node_id=? AND phase='review'")
              .get(prior.call.id, run, interrupted.nodeId)
            if (prior.nodeId === interrupted.nodeId && prior.version === interrupted.version && prior.runId === run &&
                (!prior.call || (trace && requestHash(JSON.parse(String(trace.body))) === requestHash(prior.call)))) {
              return { status: 'completed', result: prior.status === 'pass'
                ? { ...interrupted, call: prior.call, reason: '旧检查未逐句核对依据，请核对本轮成品' } : prior }
            }
          }
          // v2a could store a non-chargeable manual receipt under the gap
          // identity if an unrelated event landed between show and events.
          // Never reinterpret such a receipt as a pass or resend the call.
          if (row.identity === gapIdentity && row.receipt) {
            const prior = JSON.parse(String(row.receipt)) as ReviewResult
            if (prior.nodeId === interrupted.nodeId && prior.version === interrupted.version && prior.runId === run &&
                prior.status === 'needs_human' && prior.call === null && prior.sourceNodeId === null &&
                !db.prepare("SELECT 1 FROM model_calls WHERE run_id=? AND phase='review'").get(run)) {
              return { status: 'completed', result: interrupted }
            }
          }
          throw new Error('STALE_REVIEW')
        }
        if (row.receipt) return { status: 'completed', result: JSON.parse(String(row.receipt)) }
        const id = String(row.owner)
        if (local(id)) return { status: 'join', owner: id }
        if (isPidAlive(Number(id.split(':')[0]))) return { status: 'busy', owner: id }
        db.prepare('UPDATE output_reviews SET receipt=? WHERE run=?').run(JSON.stringify(interrupted), run)
        return { status: 'completed', result: interrupted }
      })
    },
    releaseUnstartedReview(owner: string) {
      db.prepare('DELETE FROM output_reviews WHERE owner=? AND receipt IS NULL').run(owner)
    },
    finishReview(owner: string, result: ReviewResult, entry?: ModelCallLogEntry) {
      transaction(() => {
        const update = db.prepare('UPDATE output_reviews SET receipt=? WHERE run=? AND owner=? AND receipt IS NULL')
          .run(JSON.stringify(result), result.runId, owner)
        if (!update.changes) throw new Error('STALE_REVIEW')
        if (entry) recordModelCall(entry)
      })
    },
    checkRequest,
    reserveRequest,
    releaseInflight,
    isInflight(id: string, owner: string) {
      return !!db.prepare('SELECT 1 FROM inflight_requests WHERE id=? AND owner=?').get(id, owner)
    },
    pending(nodeId: string) {
      const row = db
        .prepare("SELECT body FROM calls WHERE node=? AND state='running'")
        .get(nodeId)
      return row ? (JSON.parse(String(row.body)) as Snapshot) : undefined
    },
    close: () => db.close(),
    beginDraftEdit(previous?: Draft) {
      return transaction(() => {
        const stored = current()
        if (stored.approval || JSON.stringify(stored.draft) !== JSON.stringify(previous)) {
          throw new Error('STALE_DRAFT')
        }
        db.prepare('UPDATE draft_meta SET epoch = epoch + 1 WHERE singleton=1').run()
        return epoch()
      })
    },
    materialLimit(id: string): string[] | undefined {
      const row = db.prepare('SELECT identities FROM draft_material_limits WHERE draft_id=?').get(id)
      return row ? JSON.parse(String(row.identities)) : undefined
    },
    put(
      draft: Draft,
      previous?: Draft,
      expectedEpoch?: number,
      req?: { requestId?: string; op: string; payload: unknown },
      materialLimit?: string[],
    ): Draft {
      return transaction(() => {
        const reqId = normalizeRequestId(req?.requestId)
        if (reqId && req) {
          const prior = checkRequest<Draft>(reqId, req.op, req.payload)
          if (prior) return prior
        }
        if (expectedEpoch !== undefined && epoch() !== expectedEpoch) {
          throw new Error(req?.op === 'retryValidation' ? 'STALE_DRAFT' : 'STALE_DRAFT_RESPONSE')
        }
        if (current().approval) throw new Error('草稿已确认')
        const existing = db.prepare('SELECT body FROM draft WHERE singleton=1').get()
        if (existing) {
          if (previous && String(existing.body) !== JSON.stringify(previous)) {
            throw new Error('STALE_DRAFT_RESPONSE')
          }
          const result = db
            .prepare('UPDATE draft SET body=? WHERE singleton=1 AND approval IS NULL')
            .run(JSON.stringify(draft))
          if (!result.changes) throw new Error('草稿已变化')
        } else {
          if (previous) throw new Error('草稿已变化')
          const result = db
            .prepare('INSERT OR IGNORE INTO draft VALUES(1,?,NULL)')
            .run(JSON.stringify(draft))
          if (!result.changes) throw new Error('草稿已变化')
        }
        rememberDisputes(previous)
        rememberDisputes(draft)
        if (materialLimit !== undefined) {
          db.prepare('INSERT OR REPLACE INTO draft_material_limits VALUES(?,?)')
            .run(draft.id, JSON.stringify(materialLimit))
        }
        db.prepare('UPDATE draft_meta SET last_failure = NULL WHERE singleton=1').run()
        if (reqId && req) {
          saveRequest(reqId, req.op, req.payload, draft)
        }
        return draft
      })
    },
    recordDraftFailure(failure: DraftFailureState, expectedEpoch: number) {
      transaction(() => {
        if (epoch() !== expectedEpoch) return
        db.prepare('UPDATE draft_meta SET last_failure=? WHERE singleton=1').run(
          JSON.stringify(failure),
        )
      })
    },
    confirm(view: Draft, approval: Approval, rawRequestId?: string) {
      const requestId = normalizeRequestId(rawRequestId)
      return transaction(() => {
        if (requestId) {
          const reqPayload = { planId: view.id, approved: hash(view) }
          const prior = checkRequest<Approval>(requestId, 'confirm', reqPayload)
          if (prior) return prior
          const cur = current()
          if (cur.approval) throw new Error('STALE_DRAFT')
          if (!cur.draft || JSON.stringify(cur.draft) !== JSON.stringify(view)) {
            throw new Error('STALE_DRAFT')
          }
          const result = db
            .prepare('UPDATE draft SET approval=? WHERE body=? AND approval IS NULL')
            .run(JSON.stringify(approval), JSON.stringify(view))
          if (!result.changes) throw new Error('STALE_DRAFT')
          const stored = current().approval!
          saveRequest(requestId, 'confirm', reqPayload, stored)
          return stored
        }
        // Legacy R3/R4 cross-connection idempotency when no requestId is supplied.
        const result = db
          .prepare('UPDATE draft SET approval=coalesce(approval,?) WHERE body=?')
          .run(JSON.stringify(approval), JSON.stringify(view))
        if (!result.changes) throw new Error('草稿已变化')
        return current().approval!
      })
    },
    claim(event: Snapshot, contextHash: string) {
      transaction(() => {
        const result = db
          .prepare(
            `INSERT OR IGNORE INTO calls
          SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM calls WHERE node=? AND version>?)`,
          )
          .run(
            event.runId,
            event.nodeId,
            event.version,
            event.state,
            JSON.stringify(event),
            event.nodeId,
            event.version,
          )
        if (!result.changes) throw new Error('已有执行记录、未决调用或过期版本，请核对进度')
        db.prepare('INSERT INTO execution_bindings(run,call_id,identity) VALUES(?,?,?)')
          .run(event.runId, event.call.id, executionIdentity(event))
        db.prepare("INSERT OR REPLACE INTO execution_preflight VALUES(?,?,?,?,'queued')")
          .run(event.runId, event.call.id, requestHash(event), contextHash)
      })
    },
    // This is the last synchronous operation before entering the provider.
    // A crash after this fence is indeterminate, never proof of non-execution.
    start(event: Snapshot) {
      const update = db.prepare(`UPDATE execution_preflight SET status='started'
        WHERE run=? AND call_id=? AND initial_hash=? AND status='queued'
        AND EXISTS(SELECT 1 FROM calls WHERE run=? AND body=? AND state='running')`)
        .run(event.runId, event.call.id, requestHash(event), event.runId, JSON.stringify(event))
      if (!update.changes) throw new Error('调用已失效')
    },
    cancelledBeforeStart(event: Snapshot) {
      if (event?.state !== 'running' || !event.call?.id || !event.runId) return false
      return !!db.prepare(`SELECT 1 FROM execution_preflight WHERE run=? AND call_id=? AND initial_hash=?
        AND status='cancelled' AND NOT EXISTS (SELECT 1 FROM calls WHERE run=?)
        AND NOT EXISTS (SELECT 1 FROM model_calls WHERE id=?)`)
        .get(event.runId, event.call.id, requestHash(event), event.runId, event.call.id)
    },
    matchesContext(event: Snapshot, fingerprint: string) {
      const row = db.prepare('SELECT * FROM execution_preflight WHERE run=?').get(event.runId)
      // Old receipts have no preflight record. They still require full authorization.
      return !row || (row.call_id === event.call.id && row.status === 'started' && row.context_hash === fingerprint)
    },
    release(event: Snapshot) {
      transaction(() => {
        const cancelled = db.prepare(`UPDATE execution_preflight SET status='cancelled'
          WHERE run=? AND call_id=? AND initial_hash=? AND status='queued'`)
          .run(event.runId, event.call.id, requestHash(event))
        if (!cancelled.changes) return
        const removed = db.prepare('DELETE FROM calls WHERE run=? AND body=?')
          .run(event.runId, JSON.stringify(event))
        if (removed.changes) db.prepare('DELETE FROM execution_bindings WHERE run=?').run(event.runId)
      })
    },
    toolInput(run: string, node: string, sourceRun: string, sha256: string) {
      const row = db.prepare('SELECT body FROM verified_tool_inputs WHERE run=? AND node=? AND source_run=? AND sha256=?')
        .get(run, node, sourceRun, sha256)
      return row && String(row.body)
    },
    finish(event: Snapshot, tools: Record<string, string> = {}) {
      return transaction(() => {
        const started = snapshot(event.runId)
        if (!started || started.call.id !== event.call.id ||
            executionIdentity(started) !== executionIdentity(event) || !boundCall(started)) throw new Error('调用已失效')
        if (started.state !== 'running') {
          // A late bill belongs to the fenced run. Never replace the
          // retirement, import its artifact or attribute it to a successor.
          if (!started.retirement || event.retirement ||
              !db.prepare("SELECT 1 FROM execution_preflight WHERE run=? AND call_id=? AND status='started'")
                .get(event.runId, event.call.id) ||
              db.prepare('SELECT 1 FROM model_calls WHERE id=?').get(event.call.id)) throw new Error('调用已失效')
          const error = event.call.error ?? 'RETIRED_RUN'
          recordModelCall({ id: event.call.id, kind: 'compose', phase: 'execution', draftRevision: event.revision,
            nodeId: event.nodeId, runId: event.runId, state: 'failed', error, call: { ...event.call, error }, at: event.at })
          return false
        }
        const result = db
          .prepare("UPDATE calls SET state=?,body=? WHERE run=? AND state='running'")
          .run(event.state, JSON.stringify(event), event.runId)
        if (!result.changes) throw new Error('调用已失效')
        for (const [node, text] of Object.entries(tools)) {
          const input = event.packet.inputs.find(p => p.id === node)?.output
          const sha = createHash('sha256').update(text).digest('hex')
          if (!input?.check?.ok || input.artifacts.length !== 1 || input.artifacts[0]?.sha256 !== sha) {
            throw new Error('MISSING_EVIDENCE')
          }
          db.prepare('INSERT INTO verified_tool_inputs VALUES(?,?,?,?,?)').run(event.runId, node, input.runId, sha, text)
        }
        if (!event.retirement) recordModelCall({
          id: event.call.id, kind: 'compose', phase: 'execution', draftRevision: event.revision,
          nodeId: event.nodeId, runId: event.runId, state: event.state === 'ready' ? 'ok' : 'failed',
          error: event.call.error ?? null, call: event.call, at: event.at,
        })
        return true
      })
    },
    questionState(nodeId: string): QuestionStateRecord | undefined {
      const row = db.prepare('SELECT body FROM questions WHERE node=?').get(nodeId)
      return row ? (JSON.parse(String(row.body)) as QuestionStateRecord) : undefined
    },
    autoResolution,
    allQuestions(): QuestionStateRecord[] {
      const rows = db.prepare('SELECT body FROM questions ORDER BY node ASC').all() as Array<{
        body: string
      }>
      return rows.map((r) => JSON.parse(r.body) as QuestionStateRecord)
    },
    questionHistory(nodeId?: string): QuestionHistoryEntry[] {
      const rows = (
        nodeId
          ? db.prepare('SELECT * FROM question_history WHERE node=? ORDER BY id ASC').all(nodeId)
          : db.prepare('SELECT * FROM question_history ORDER BY id ASC').all()
      ) as Array<Record<string, unknown>>
      return rows.map((r) => ({
        id: Number(r.id),
        nodeId: String(r.node),
        questionVersion: Number(r.version),
        event: r.event as QuestionHistoryEntry['event'],
        body: JSON.parse(String(r.body)),
        at: String(r.at),
      }))
    },
    openQuestion(
      planId: string,
      nodeId: string,
      decision: DecisionPayload,
      options?: OpenQuestionOptions,
    ): QuestionStateRecord {
      const requestId = normalizeRequestId(options?.requestId)
      return transaction(() => {
        if (
          !decision || !Number.isInteger(decision.questionVersion) ||
          decision.questionVersion < 1 ||
          !decision.evidenceVersion?.trim()
        ) {
          throw new Error('DECISION_VERSION_REQUIRED')
        }
        const reqPayload = {
          planId,
          nodeId,
          decision,
          ...(options?.expectedVersion !== undefined
            ? { expectedVersion: options.expectedVersion }
            : {}),
          ...(options?.expectedEvidenceVersion !== undefined
            ? { expectedEvidenceVersion: options.expectedEvidenceVersion }
            : {}),
        }
        const prior = checkRequest<QuestionStateRecord>(
          requestId,
          'openQuestion',
          reqPayload,
        )
        if (prior) return prior

        const existingRow = db.prepare('SELECT body FROM questions WHERE node=?').get(nodeId)
        const existing = existingRow
          ? (JSON.parse(String(existingRow.body)) as QuestionStateRecord)
          : undefined
        const startedRow = db
          .prepare('SELECT run_id FROM conclusion_starts WHERE node=?')
          .get(nodeId)

        if (existing) {
          if (existing.planId !== planId) throw new Error('WRONG_PLAN')
          if (existing.status === 'answered') {
            throw new Error('QUESTION_ALREADY_ANSWERED')
          }
          if (existing.status === 'withdrawn') {
            throw new Error('QUESTION_ALREADY_WITHDRAWN')
          }
          if (existing.conclusionStarted) {
            throw new Error('CONCLUSION_ALREADY_STARTED')
          }
          if (
            options?.expectedVersion !== undefined &&
            existing.questionVersion !== options.expectedVersion
          ) {
            throw new Error('STALE_QUESTION_VERSION')
          }
          if (
            options?.expectedEvidenceVersion !== undefined &&
            existing.evidenceVersion !== options.expectedEvidenceVersion
          ) {
            throw new Error('STALE_EVIDENCE_VERSION')
          }
          if (decision.questionVersion < existing.questionVersion) {
            throw new Error('STALE_QUESTION_VERSION')
          }
          if (decision.questionVersion === existing.questionVersion) {
            if (decision.evidenceVersion !== existing.evidenceVersion) {
              // Strict monotonic questionVersion: new evidence MUST advance questionVersion (3-R1).
              throw new Error('STALE_QUESTION_VERSION')
            }
            if (requestHash(existing.decision) === requestHash(decision)) {
              saveRequest(requestId, 'openQuestion', reqPayload, existing)
              return existing
            }
            throw new Error('STALE_QUESTION_VERSION')
          }
          if (decision.evidenceVersion === existing.evidenceVersion) {
            throw new Error('STALE_EVIDENCE_VERSION')
          }
        } else {
          if (options?.expectedVersion !== undefined && options.expectedVersion !== 0) {
            throw new Error('STALE_QUESTION_VERSION')
          }
          if (options?.expectedEvidenceVersion !== undefined) {
            throw new Error('STALE_EVIDENCE_VERSION')
          }
          if (autoResolution(nodeId)) throw new Error('QUESTION_ALREADY_ANSWERED')
          if (startedRow) {
            throw new Error('CONCLUSION_ALREADY_STARTED')
          }
        }

        const record: QuestionStateRecord = {
          planId,
          nodeId,
          questionVersion: decision.questionVersion,
          evidenceVersion: decision.evidenceVersion,
          status: 'open',
          decision: structuredClone(decision),
          winner: 'none',
          conclusionStarted: false,
          updatedAt: now(),
        }
        db.prepare(
          'INSERT OR REPLACE INTO questions(node, version, status, body) VALUES(?,?,?,?)',
        ).run(nodeId, record.questionVersion, record.status, JSON.stringify(record))
        appendQuestionHistory(
          nodeId,
          record.questionVersion,
          existing ? 'updated' : 'opened',
          { evidenceVersion: decision.evidenceVersion, prompt: decision.prompt, decision },
        )
        saveRequest(requestId, 'openQuestion', reqPayload, record)
        return record
      })
    },
    recordAutoResolution(args: {
      planId: string
      nodeId: string
      questionVersion?: number
      evidenceVersion: string
      recommendedOptionId?: string
      recommendation?: string
      allowCorrection?: boolean
      requestId?: string
    }): AutoResolutionRecord {
      const requestId = normalizeRequestId(args.requestId)
      return transaction(() => {
        const qv = args.questionVersion ?? 1
        const ev = args.evidenceVersion?.trim() ?? ''
        if (!args.planId?.trim() || !args.nodeId?.trim()) {
          throw new Error('缺少计划或节点标识')
        }
        if (!Number.isInteger(qv) || qv < 1 || !ev) {
          throw new Error('DECISION_VERSION_REQUIRED')
        }
        const reqPayload = {
          planId: args.planId.trim(),
          nodeId: args.nodeId.trim(),
          questionVersion: qv,
          evidenceVersion: ev,
          ...(args.recommendedOptionId !== undefined
            ? { recommendedOptionId: args.recommendedOptionId }
            : {}),
          ...(args.recommendation !== undefined ? { recommendation: args.recommendation } : {}),
          allowCorrection: args.allowCorrection !== false,
        }
        const prior = checkRequest<AutoResolutionRecord>(
          requestId,
          'recordAutoResolution',
          reqPayload,
        )
        if (prior) return prior

        const existingQuestion = db
          .prepare('SELECT body FROM questions WHERE node=?')
          .get(args.nodeId)
        if (existingQuestion) {
          const q = JSON.parse(String(existingQuestion.body)) as QuestionStateRecord
          if (q.status === 'answered') throw new Error('QUESTION_ALREADY_ANSWERED')
          if (q.status === 'withdrawn') throw new Error('QUESTION_ALREADY_WITHDRAWN')
          throw new Error('QUESTION_ALREADY_OPEN')
        }
        const startedRow = db
          .prepare('SELECT run_id FROM conclusion_starts WHERE node=?')
          .get(args.nodeId)
        if (startedRow) {
          throw new Error('CONCLUSION_ALREADY_STARTED')
        }
        const existing = autoResolution(args.nodeId)
        if (existing) {
          if (existing.planId !== reqPayload.planId) throw new Error('WRONG_PLAN')
          if (existing.correction) throw new Error('QUESTION_ALREADY_ANSWERED')
          if (qv <= existing.questionVersion) throw new Error('STALE_QUESTION_VERSION')
          if (ev === existing.evidenceVersion) throw new Error('STALE_EVIDENCE_VERSION')
        }
        const at = now()
        const rec: AutoResolutionRecord = {
          planId: args.planId.trim(),
          nodeId: args.nodeId.trim(),
          questionVersion: qv,
          evidenceVersion: ev,
          ...(args.recommendedOptionId ? { recommendedOptionId: args.recommendedOptionId } : {}),
          ...(args.recommendation ? { recommendation: args.recommendation } : {}),
          allowCorrection: args.allowCorrection !== false,
          recordedAt: at,
          updatedAt: at,
        }
        storeAuto(rec)
        saveRequest(requestId, 'recordAutoResolution', reqPayload, rec)
        return rec
      })
    },
    answerQuestion(args: {
      nodeId: string
      questionVersion: number
      evidenceVersion: string
      choiceId?: string
      label?: string
      freeReply?: string
      requestId?: string
    }): {
      applied: boolean
      duplicate?: boolean
      record: QuestionStateRecord
      preference?: RecordedPreference
    } {
      const requestId = normalizeRequestId(args.requestId)
      const result = transaction(() => {
        if (
          !Number.isInteger(args.questionVersion) ||
          args.questionVersion < 1 ||
          !args.evidenceVersion?.trim()
        ) {
          throw new Error('DECISION_VERSION_REQUIRED')
        }
        const reqPayload = {
          nodeId: args.nodeId,
          questionVersion: args.questionVersion,
          evidenceVersion: args.evidenceVersion,
          ...(args.choiceId !== undefined ? { choiceId: args.choiceId } : {}),
          ...(args.label !== undefined ? { label: args.label } : {}),
          ...(args.freeReply !== undefined ? { freeReply: args.freeReply } : {}),
        }
        const prior = checkRequest<{
          applied: boolean
          record: QuestionStateRecord
          preference?: RecordedPreference
        }>(requestId, 'answerQuestion', reqPayload)
        if (prior) return { ...prior, duplicate: true }

        const row = db.prepare('SELECT body FROM questions WHERE node=?').get(args.nodeId)
        if (!row) throw new Error('UNKNOWN_QUESTION')
        const record = JSON.parse(String(row.body)) as QuestionStateRecord
        if (record.questionVersion !== args.questionVersion) {
          throw new Error('STALE_QUESTION_VERSION')
        }
        if (record.evidenceVersion !== args.evidenceVersion) {
          throw new Error('STALE_EVIDENCE_VERSION')
        }
        if (record.status === 'withdrawn') {
          appendQuestionHistory(args.nodeId, args.questionVersion, 'late_answer_rejected', {
            reason: record.withdrawal?.reason ?? '系统已撤回',
            attempted: {
              choiceId: args.choiceId,
              label: args.label,
              freeReply: args.freeReply,
            },
          })
          const err = new Error('QUESTION_WITHDRAWN') as Error & {
            withdrawal?: WithdrawalPayload
          }
          if (record.withdrawal) err.withdrawal = record.withdrawal
          return err
        }
        if (record.status === 'answered') {
          if (requestId && record.answer?.requestId === requestId) {
            return { applied: false, duplicate: true, record }
          }
          throw new Error('QUESTION_ALREADY_ANSWERED')
        }
        const matchedOption = args.choiceId
          ? record.decision.options.find(o => o.id === args.choiceId) ??
            record.decision.options.find(o => o.preferenceDimension === args.choiceId)
          : args.label
            ? record.decision.options.find((o) => o.label === args.label || o.note === args.label)
            : undefined
        const freeReply = args.freeReply?.trim()
        if (!matchedOption) {
          if (!freeReply || !record.decision.allowFreeReply) {
            throw new Error('INVALID_CHOICE')
          }
        }
        const answeredAt = now()
        const updated: QuestionStateRecord = {
          ...record,
          status: 'answered',
          winner: 'user_answer',
          answer: {
            ...(matchedOption ? { choiceId: matchedOption.id, label: matchedOption.label } : {}),
            ...(freeReply ? { freeReply } : {}),
            scope: 'plan',
            questionVersion: args.questionVersion,
            evidenceVersion: args.evidenceVersion,
            answeredAt,
            ...(requestId ? { requestId } : {}),
          },
          updatedAt: answeredAt,
        }
        db.prepare(
          'UPDATE questions SET status=?, body=? WHERE node=? AND version=? AND status=?',
        ).run('answered', JSON.stringify(updated), args.nodeId, args.questionVersion, 'open')
        const statement = freeReply ?? matchedOption!.label
        const preference: RecordedPreference = {
          id: `pref:${args.nodeId}:v${args.questionVersion}`,
          nodeId: args.nodeId,
          label: matchedOption?.label ?? statement,
          statement,
          scope: 'plan',
          source: 'user_reply',
          questionVersion: args.questionVersion,
          evidenceVersion: args.evidenceVersion,
          recordedAt: answeredAt,
        }
        supersedeNodePreferences(args.nodeId, preference.id)
        db.prepare('INSERT OR REPLACE INTO preferences(id, body) VALUES(?,?)').run(
          preference.id,
          JSON.stringify(preference),
        )
        appendQuestionHistory(args.nodeId, args.questionVersion, 'answered', {
          answer: updated.answer,
          preferenceId: preference.id,
        })
        const result = { applied: true, record: updated, preference }
        saveRequest(requestId, 'answerQuestion', reqPayload, result)
        return result
      })
      // Reject the action only after the audit row is committed.
      if (result instanceof Error) throw result
      return result
    },
    withdrawQuestion(args: {
      nodeId: string
      questionVersion: number
      withdrawal: WithdrawalPayload
      requestId?: string
    }): {
      applied: boolean
      duplicate?: boolean
      winner: 'user_answer' | 'system_withdrawal'
      recompareRequired: boolean
      record: QuestionStateRecord
    } {
      const requestId = normalizeRequestId(args.requestId)
      return transaction(() => {
        const reqPayload = {
          nodeId: args.nodeId,
          questionVersion: args.questionVersion,
          withdrawal: args.withdrawal,
        }
        const prior = checkRequest<{
          applied: boolean
          winner: 'user_answer' | 'system_withdrawal'
          recompareRequired: boolean
          record: QuestionStateRecord
        }>(requestId, 'withdrawQuestion', reqPayload)
        if (prior) return { ...prior, duplicate: true }

        const w = args.withdrawal
        if (
          w.actor !== 'system' ||
          w.recordedAsUserApproval !== false ||
          w.recordedAsUserPreference !== false ||
          w.expandsAuthorization !== false ||
          !w.reason?.trim() ||
          !w.evidenceVersion?.trim() ||
          w.questionVersion !== args.questionVersion ||
          w.nodeId !== args.nodeId
        ) {
          throw new Error('INVALID_WITHDRAWAL')
        }
        const row = db.prepare('SELECT body FROM questions WHERE node=?').get(args.nodeId)
        if (!row) throw new Error('UNKNOWN_QUESTION')
        const record = JSON.parse(String(row.body)) as QuestionStateRecord
        if (record.questionVersion !== args.questionVersion) {
          throw new Error('STALE_QUESTION_VERSION')
        }
        if (record.decision.requireUserDecision || w.originalQuestion !== record.decision.prompt ||
            w.evidenceVersion === record.evidenceVersion || w.basis?.gap || w.basis?.conflict ||
            !w.basis?.sources?.length || (w.decision &&
              (w.decision.requireUserDecision || w.decision.evidenceVersion !== w.evidenceVersion ||
               w.decision.questionVersion !== record.questionVersion ||
               w.decision.options.length < 2 ||
               !record.decision.options.every(o => w.decision!.options.some(candidate => candidate.id === o.id))))) {
          throw new Error('INVALID_WITHDRAWAL')
        }
        if (record.status === 'withdrawn') {
          const already = {
            applied: false,
            duplicate: !requestId,
            winner: 'system_withdrawal' as const,
            recompareRequired: false,
            record,
          }
          return already
        }
        if (record.status === 'answered') {
          // User answer arrived first: preserve user answer & ownership, require re-comparison with new evidence.
          const updated: QuestionStateRecord = {
            ...record,
            lateEventNotice: '用户已先回复，保留原答并结合新证据重新比较',
            updatedAt: now(),
          }
          db.prepare('UPDATE questions SET body=? WHERE node=? AND version=?').run(
            JSON.stringify(updated),
            args.nodeId,
            args.questionVersion,
          )
          appendQuestionHistory(args.nodeId, args.questionVersion, 'late_withdrawal_ignored', {
            evidenceVersion: w.evidenceVersion,
            reason: w.reason,
          })
          const result = {
            applied: false,
            winner: 'user_answer' as const,
            recompareRequired: true,
            record: updated,
          }
          saveRequest(requestId, 'withdrawQuestion', reqPayload, result)
          return result
        }
        const decision = w.decision
        const winner = w.recommendedOptionId
        if (!decision || !winner || decision.recommendedOptionId !== winner ||
            decision.basis.gap || decision.basis.conflict || !decision.basis.sources.length ||
            !decision.basis.rows.length ||
            (requestHash(record.decision.basis.columns) === requestHash(decision.basis.columns) &&
              requestHash(comparisonRows(record.decision.basis.rows)) === requestHash(comparisonRows(decision.basis.rows))) ||
            requestHash(decision.basis.rows) !== requestHash(w.basis.rows) ||
            requestHash(decision.basis.columns) !== requestHash(w.basis.columns) ||
            requestHash(decision.basis.sources) !== requestHash(w.basis.sources) ||
            new Set(decision.options.map(o => o.id)).size !== decision.options.length ||
            new Set(decision.profiles.map(lens => lens.id)).size !== decision.profiles.length ||
            !decision.options.some(o => o.id === winner) ||
            !decision.profiles.length || !decision.profiles.every(profile =>
              profile.winnerOptionId === winner && decision.options.every(o => o.id === winner ||
                (o.ranks?.[profile.id] ?? 0) > 1 || Object.values(o.satisfies ?? {}).includes(false) ||
                (!!o.metrics && !o.ranks)) && decision.options.some(o =>
                o.id === winner && o.ranks?.[profile.id] === 1)) ||
            !record.decision.profiles.every(old => decision.profiles.some(lens => lens.id === old.id))) {
          throw new Error('INVALID_WITHDRAWAL')
        }
        const updated: QuestionStateRecord = {
          ...record,
          status: 'withdrawn',
          winner: 'system_withdrawal',
          withdrawal: structuredClone(w),
          updatedAt: w.at || now(),
        }
        db.prepare(
          'UPDATE questions SET status=?, body=? WHERE node=? AND version=? AND status=?',
        ).run('withdrawn', JSON.stringify(updated), args.nodeId, args.questionVersion, 'open')
        // System withdrawal NEVER writes to preferences and NEVER counts as user approval.
        appendQuestionHistory(args.nodeId, args.questionVersion, 'system_withdrawn', {
          withdrawal: w,
        })
        const result = {
          applied: true,
          winner: 'system_withdrawal' as const,
          recompareRequired: false,
          record: updated,
        }
        saveRequest(requestId, 'withdrawQuestion', reqPayload, result)
        return result
      })
    },
    claimConclusionStart(args: {
      nodeId: string
      requiredSharedNodeIds: string[]
      completedNodeIds: string[]
      conclusionRunId: string
      requestId?: string
      planId?: string
      questionVersion?: number
      evidenceVersion?: string
      recommendedOptionId?: string
      recommendation?: string
      allowCorrection?: boolean
    }): {
      ready: boolean
      started: boolean
      alreadyStarted: boolean
      waitingFor: string[]
      conclusionRunId?: string
      reusedMaterialNodeIds: string[]
      record?: QuestionStateRecord
    } {
      const requestId = normalizeRequestId(args.requestId)
      return transaction(() => {
        const reqPayload = {
          nodeId: args.nodeId,
          requiredSharedNodeIds: args.requiredSharedNodeIds,
          completedNodeIds: args.completedNodeIds,
          conclusionRunId: args.conclusionRunId,
          ...(args.planId !== undefined ? { planId: args.planId } : {}),
          ...(args.questionVersion !== undefined ? { questionVersion: args.questionVersion } : {}),
          ...(args.evidenceVersion !== undefined ? { evidenceVersion: args.evidenceVersion } : {}),
          ...(args.recommendedOptionId !== undefined
            ? { recommendedOptionId: args.recommendedOptionId }
            : {}),
          ...(args.recommendation !== undefined ? { recommendation: args.recommendation } : {}),
          ...(args.allowCorrection !== undefined ? { allowCorrection: args.allowCorrection } : {}),
        }
        const prior = checkRequest<{
          ready: boolean
          started: boolean
          alreadyStarted: boolean
          waitingFor: string[]
          conclusionRunId?: string
          reusedMaterialNodeIds: string[]
          record?: QuestionStateRecord
        }>(requestId, 'claimConclusionStart', reqPayload)
        // Replaying a claim returns its run, never a second dispatch permit.
        if (prior) return { ...prior, started: false, alreadyStarted: true }
        if (!args.nodeId?.trim() || !args.conclusionRunId?.trim()) throw new Error('BAD_RUN')
        const completed = new Set(args.completedNodeIds)
        const missingMaterials = args.requiredSharedNodeIds.filter((id) => !completed.has(id))
        const row = db.prepare('SELECT body FROM questions WHERE node=?').get(args.nodeId)
        const record = row ? (JSON.parse(String(row.body)) as QuestionStateRecord) : undefined
        let auto = autoResolution(args.nodeId)
        const stored = record ?? auto
        if (stored && args.planId !== undefined && args.planId !== stored.planId) throw new Error('WRONG_PLAN')
        if (args.questionVersion !== undefined &&
            (!Number.isSafeInteger(args.questionVersion) || args.questionVersion < 1 ||
              (stored && args.questionVersion !== stored.questionVersion))) {
          throw new Error('STALE_QUESTION_VERSION')
        }
        const version = record?.withdrawal?.evidenceVersion ?? stored?.evidenceVersion
        if (args.evidenceVersion !== undefined &&
            (!args.evidenceVersion.trim() || (version && version !== args.evidenceVersion))) {
          throw new Error('STALE_EVIDENCE_VERSION')
        }
        if (!stored && args.questionVersion !== undefined && !args.evidenceVersion) {
          throw new Error('DECISION_VERSION_REQUIRED')
        }
        const waitingFor = [...missingMaterials]
        if (record && record.status === 'open') {
          waitingFor.push('question:' + args.nodeId)
        }
        if (waitingFor.length > 0) {
          return {
            ready: false,
            started: false,
            alreadyStarted: false,
            waitingFor,
            reusedMaterialNodeIds: [],
            ...(record ? { record } : {}),
          }
        }

        const existingStart = db
          .prepare('SELECT run_id, reused FROM conclusion_starts WHERE node=?')
          .get(args.nodeId)

        if (record?.conclusionStarted || existingStart) {
          const runId = record?.conclusionRunId ?? (existingStart ? String(existingStart.run_id) : undefined)
          const reused =
            record?.reusedMaterialNodeIds ??
            (existingStart
              ? (JSON.parse(String(existingStart.reused)) as string[])
              : [...args.requiredSharedNodeIds])
          const result = {
            ready: true,
            started: false,
            alreadyStarted: true,
            waitingFor: [],
            ...(runId ? { conclusionRunId: runId } : {}),
            reusedMaterialNodeIds: reused,
            ...(record ? { record } : {}),
          }
          saveRequest(requestId, 'claimConclusionStart', reqPayload, result)
          return result
        }

        const at = now()
        if (!record && !auto && args.evidenceVersion) {
          auto = {
            planId: args.planId?.trim() || current().draft?.id || 'plan',
            nodeId: args.nodeId, questionVersion: args.questionVersion ?? 1, evidenceVersion: args.evidenceVersion,
            ...(args.recommendedOptionId ? { recommendedOptionId: args.recommendedOptionId } : {}),
            ...(args.recommendation ? { recommendation: args.recommendation } : {}),
            allowCorrection: args.allowCorrection !== false, recordedAt: at, updatedAt: at,
          }
          storeAuto(auto)
        }
        const claim = {
          conclusionRunId: args.conclusionRunId,
          reusedMaterialNodeIds: [...args.requiredSharedNodeIds],
        }
        const updated = record ? { ...record, ...claim, conclusionStarted: true, updatedAt: at } : undefined
        if (updated) {
          db.prepare('UPDATE questions SET body=? WHERE node=? AND version=?').run(
            JSON.stringify(updated), args.nodeId, updated.questionVersion,
          )
        }
        db.prepare('INSERT INTO conclusion_starts(node, run_id, reused, at) VALUES(?,?,?,?)').run(
          args.nodeId, args.conclusionRunId, JSON.stringify(args.requiredSharedNodeIds), at,
        )
        appendQuestionHistory(args.nodeId, record?.questionVersion ?? auto?.questionVersion ?? 0, 'conclusion_started', {
          ...claim, withoutPreferenceQuestion: !record,
        })
        const result = {
          ready: true, started: true, alreadyStarted: false, waitingFor: [], ...claim,
          ...(updated ? { record: updated } : {}),
        }
        saveRequest(requestId, 'claimConclusionStart', reqPayload, result)
        return result
      })
    },
    correctDecision(args: {
      nodeId: string
      statement: string
      evidenceVersion: string
      questionVersion: number
      requestId?: string
    }): RecordedPreference {
      const requestId = normalizeRequestId(args.requestId)
      return transaction(() => {
        const statement = args.statement?.trim() ?? ''
        const evidenceVersion = args.evidenceVersion?.trim() ?? ''
        if (!args.nodeId?.trim() || !statement) {
          throw new Error('缺少纠正内容或节点标识')
        }
        if (
          args.questionVersion === undefined ||
          args.questionVersion === null ||
          !Number.isInteger(args.questionVersion) ||
          args.questionVersion < 1 ||
          !evidenceVersion
        ) {
          throw new Error('DECISION_VERSION_REQUIRED')
        }
        const reqPayload = {
          nodeId: args.nodeId,
          statement,
          evidenceVersion,
          questionVersion: args.questionVersion,
        }
        const prior = checkRequest<RecordedPreference>(
          requestId,
          'correctDecision',
          reqPayload,
        )
        if (prior) return prior

        const row = db.prepare('SELECT body FROM questions WHERE node=?').get(args.nodeId)
        const question = row ? JSON.parse(String(row.body)) as QuestionStateRecord : undefined
        const auto = question ? undefined : autoResolution(args.nodeId)
        const stored = question ?? auto
        if (!stored) throw new Error('UNKNOWN_QUESTION')
        if (question?.status === 'open') throw new Error('QUESTION_NOT_DECIDED')
        if ((question?.decision ?? auto)?.allowCorrection === false) throw new Error('FORBIDDEN')
        if (args.questionVersion !== stored.questionVersion) throw new Error('STALE_QUESTION_VERSION')
        if (evidenceVersion !== (question?.withdrawal?.evidenceVersion ?? stored.evidenceVersion)) {
          throw new Error('STALE_EVIDENCE_VERSION')
        }
        const at = now()
        const preference: RecordedPreference = {
          id: 'corr:' + args.nodeId + ':' + randomUUID(),
          nodeId: args.nodeId, label: statement, statement, scope: 'plan', source: 'user_correction',
          questionVersion: stored.questionVersion, evidenceVersion, recordedAt: at,
        }
        supersedeNodePreferences(args.nodeId, preference.id)
        db.prepare('INSERT INTO preferences(id, body) VALUES(?,?)').run(preference.id, JSON.stringify(preference))
        const correction = {
          statement, questionVersion: stored.questionVersion, evidenceVersion,
          preferenceId: preference.id, at, ...(requestId ? { requestId } : {}),
        }
        if (question) {
          const { conclusionRunId, reusedMaterialNodeIds, ...rest } = question
          db.prepare('UPDATE questions SET body=? WHERE node=? AND version=?').run(
            JSON.stringify({ ...rest, conclusionStarted: false, correction, updatedAt: at }),
            args.nodeId, stored.questionVersion,
          )
        } else {
          db.prepare('UPDATE auto_resolutions SET body=? WHERE node=?').run(
            JSON.stringify({ ...auto, correction, updatedAt: at }), args.nodeId,
          )
        }
        db.prepare('DELETE FROM conclusion_starts WHERE node=?').run(args.nodeId)
        appendQuestionHistory(args.nodeId, stored.questionVersion, 'user_correction', {
          fromOutcome: question?.status ?? 'auto_resolved', preference, ...correction,
        })
        saveRequest(requestId, 'correctDecision', reqPayload, preference)
        return preference
      })
    },
    addPreference(pref: RecordedPreference, nodeId?: string) {
      transaction(() => {
        if (pref.scope !== 'plan') throw new Error('PREFERENCE_MUST_BE_PLAN_SCOPED')
        db.prepare('INSERT OR REPLACE INTO preferences(id, body) VALUES(?,?)').run(
          pref.id,
          JSON.stringify(pref),
        )
        if (pref.source === 'user_correction') {
          appendQuestionHistory(nodeId ?? pref.id, pref.questionVersion ?? 0, 'user_correction', {
            preference: pref,
          })
        }
      })
      return pref
    },
    preferences(): RecordedPreference[] {
      const rows = db.prepare('SELECT body FROM preferences ORDER BY rowid ASC').all() as Array<{
        body: string
      }>
      return rows.map(r => JSON.parse(r.body) as RecordedPreference & { supersededBy?: string })
        .filter(pref => !pref.supersededBy)
    },
  }
}
