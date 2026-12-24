import { createHash, randomUUID } from 'node:crypto'
import type { Attestation } from './recovery.js'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { Progress } from '../core/src/progress/index.js'
import type { Draft, Snapshot, Approval as PlannerApproval } from '../adapters/planner/planner.js'

export type Approval = PlannerApproval
export type Packet = NonNullable<ReturnType<Progress['packet']>>
export type Intent = {
  planId: string
  eventRequest: string
  attestation?: Attestation
  confirmation?: { key: string; receipt: Approval }
}
export type Saved = { key: string; draft: Draft; approval?: Approval }
export type DraftAttempt = {
  key: string
  operation: 'plan' | 'revise' | 'retryValidation'
  text: string
  autoCorrectionLimit?: number
  previous?: { planId: string; key: string; digest: string }
}

export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message)
}

export class Store {
  private lock: DatabaseSync
  private db: DatabaseSync
  readonly progress: Progress
  private events: DatabaseSync
  constructor(
    readonly directory: string,
    readonly workspaceId = 'simulation',
  ) {
    this.lock = new DatabaseSync(join(directory, 'writer.db'))
    try {
      this.lock.exec('BEGIN EXCLUSIVE')
    } catch {
      this.lock.close()
      throw Error('模拟工作区已有写入进程')
    }
    this.db = new DatabaseSync(join(directory, 'simulation.db'))
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS trial_settings(singleton INTEGER PRIMARY KEY CHECK(singleton=1), attempts INTEGER NOT NULL, revision INTEGER NOT NULL);
      INSERT OR IGNORE INTO trial_settings VALUES (1,1,0);
      CREATE TABLE IF NOT EXISTS plan_models(key TEXT PRIMARY KEY, demo TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS plan_blocks(plan TEXT PRIMARY KEY, reason TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS handles(plan TEXT PRIMARY KEY, key TEXT UNIQUE);
      CREATE TABLE IF NOT EXISTS bindings(run TEXT PRIMARY KEY, data TEXT);
      CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY, hash TEXT, result TEXT);
      CREATE TABLE IF NOT EXISTS continuations(request TEXT PRIMARY KEY, plan TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS intents(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS draft_jobs(id TEXT PRIMARY KEY, hash TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS usage_baselines(
        plan TEXT, approvedKey TEXT, ids TEXT NOT NULL, PRIMARY KEY(plan,approvedKey));
      CREATE TABLE IF NOT EXISTS comparison_calls(
        ticket TEXT PRIMARY KEY, approved TEXT NOT NULL, expected TEXT NOT NULL, earlier TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS comparison_jobs(
        plan TEXT, node TEXT, ticket TEXT, target TEXT, reference TEXT, PRIMARY KEY(plan,node));
      CREATE TABLE IF NOT EXISTS attestations(request TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS drafts(plan TEXT, version INTEGER, draft TEXT, approval TEXT,
        PRIMARY KEY(plan,version));
      CREATE TABLE IF NOT EXISTS calls(run TEXT PRIMARY KEY, callId TEXT UNIQUE, packet TEXT, snapshot TEXT);
      CREATE TABLE IF NOT EXISTS artifacts(sha TEXT PRIMARY KEY, body BLOB);
      CREATE TABLE IF NOT EXISTS question_facts(
        workspace TEXT, plan TEXT, node TEXT, question INTEGER, evidence TEXT,
        event TEXT NOT NULL, data TEXT NOT NULL, checksum TEXT NOT NULL,
        PRIMARY KEY(workspace, plan, node, question, evidence));
    `)
    const progressOptions = {
      workspaceId,
      deviceId: 'local',
      tools: [{ id: 'verify.review', tags: [] }],
      requireRecoverySnapshots: true,
    } as ConstructorParameters<typeof Progress>[1]
    this.progress = new Progress(join(directory, 'events.db'), progressOptions)
    this.events = new DatabaseSync(join(directory, 'events.db'), { readOnly: true })
  }

  planBlocks() {
    const rows = this.db.prepare('SELECT plan, reason FROM plan_blocks').all()
    return new Map(rows.map(({ plan, reason }) => [String(plan), String(reason)]))
  }

  blockPlan(plan: string, reason: string) {
    this.db.prepare('INSERT OR REPLACE INTO plan_blocks(plan, reason) VALUES (?, ?)').run(plan, reason)
  }

  close() {
    this.events.close()
    this.progress.close()
    this.db.close()
    this.lock.close()
  }

  atomic<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  settings() {
    const value = this.db.prepare('SELECT attempts,revision FROM trial_settings WHERE singleton=1').get()
    check(value && Number.isSafeInteger(value.attempts) && Number(value.attempts) >= 0, 'INVALID_SETTINGS')
    return { autoCorrectionLimit: Number(value.attempts), revision: Number(value.revision) }
  }
  updateSettings(id: string, revision: number, attempts: number) {
    return this.atomic(() => {
      const result = this.db
        .prepare('UPDATE trial_settings SET attempts=?,revision=revision+1 WHERE singleton=1 AND revision=?')
        .run(attempts, revision)
      check(result.changes === 1, 'STALE_REVISION')
      const next = this.settings()
      this.finish(id, next)
      return next
    })
  }
  bindDemo(key: string, id: string) {
    this.db.prepare('INSERT INTO plan_models VALUES(?,?)').run(key, id)
  }
  demo(key: string) {
    const row = this.db.prepare('SELECT demo FROM plan_models WHERE key=?').get(key)
    return row ? String(row.demo) : undefined
  }

  // Unpublished edits use a separate database. VACUUM INTO includes committed WAL pages.
  fork(key: string) {
    check(/^[0-9a-f-]{36}$/.test(key), 'INVALID_FILE_KEY')
    const next = randomUUID()
    const file = (id: string) => join(this.directory, 'planner-' + id + '.db')
    const current = new DatabaseSync(file(key), { readOnly: true })
    try {
      current.prepare('VACUUM INTO ?').run(file(next))
      const demo = this.demo(key)
      if (demo) this.bindDemo(next, demo)
      return next
    } finally {
      current.close()
    }
  }

  stage(id: string, intent: Intent) {
    this.db.prepare('INSERT INTO intents VALUES(?,?)').run(id, JSON.stringify(intent))
  }

  stageDraft(id: string, job: DraftAttempt) {
    const saved = this.db
      .prepare('INSERT INTO draft_jobs SELECT id,hash,? FROM requests WHERE id=? AND result IS NULL')
      .run(JSON.stringify(job), id)
    check(saved.changes === 1, 'REQUEST_COLLISION')
  }

  draftJob(id: string): DraftAttempt | undefined {
    const row = this.db
      .prepare(
        'SELECT j.data,j.hash,r.hash AS original FROM draft_jobs j JOIN requests r ON j.id=r.id WHERE j.id=? AND r.result IS NULL',
      )
      .get(id)
    if (!row) return
    check(row.hash === row.original, 'REQUEST_COLLISION')
    return JSON.parse(String(row.data))
  }

  usageBaseline(plan: string, key: string, ids: string[]) {
    this.db.prepare('INSERT OR IGNORE INTO usage_baselines VALUES(?,?,?)').run(plan, key, JSON.stringify(ids))
    const row = this.db
      .prepare('SELECT ids FROM usage_baselines WHERE plan=? AND approvedKey=?')
      .get(plan, key)
    check(row, 'USAGE_SOURCE_MISMATCH')
    return new Set<string>(JSON.parse(String(row.ids)))
  }

  beginComparison(plan: string, node: string, target: string, reference: unknown) {
    const ticket = randomUUID()
    this.db
      .prepare('INSERT OR REPLACE INTO comparison_jobs VALUES(?,?,?,?,?)')
      .run(plan, node, ticket, target, JSON.stringify(reference))
    return ticket
  }
  comparisons(plan: string) {
    return this.db
      .prepare('SELECT * FROM comparison_jobs WHERE plan=?')
      .all(plan)
      .map((r) => ({
        ticket: String(r.ticket),
        node: String(r.node),
        target: String(r.target),
        reference: String(r.reference),
      }))
  }
  bindComparison(ticket: string, approved: string, expected: string, earlier: string[]) {
    this.db
      .prepare('INSERT OR REPLACE INTO comparison_calls VALUES(?,?,?,?)')
      .run(ticket, approved, expected, JSON.stringify(earlier))
  }
  comparisonBinding(ticket: string) {
    const row = this.db.prepare('SELECT * FROM comparison_calls WHERE ticket=?').get(ticket)
    return (
      row && {
        approved: String(row.approved),
        expected: String(row.expected),
        earlier: new Set<string>(JSON.parse(String(row.earlier))),
      }
    )
  }
  endComparison(ticket: string) {
    this.db.prepare('DELETE FROM comparison_jobs WHERE ticket=?').run(ticket)
  }

  // Read the original planner's committed receipt only. Never invoke an edit to find out
  // whether a dead process sent it, and never create a replacement database here.
  draftReceipt(id: string, job: DraftAttempt): Draft | undefined {
    check(/^[0-9a-f-]{36}$/.test(job.key), 'INVALID_FILE_KEY')
    const db = new DatabaseSync(join(this.directory, 'planner-' + job.key + '.db'), { readOnly: true })
    try {
      const row = db.prepare('SELECT op,result FROM requests WHERE id=?').get(id)
      if (!row) return
      check(row.op === job.operation, 'REQUEST_COLLISION')
      return JSON.parse(String(row.result))
    } finally {
      db.close()
    }
  }

  revision(plan: string, version: number): Draft {
    const row = this.db.prepare('SELECT draft FROM drafts WHERE plan=? AND version=?').get(plan, version)
    check(row, 'STALE_DRAFT')
    const draft = JSON.parse(String(row.draft)) as Draft
    check(draft.id === plan && draft.revision === version, 'STALE_DRAFT')
    return draft
  }

  pendingPlan(id: string) {
    const row = this.db.prepare('SELECT data FROM intents WHERE id=?').get(id)
    if (row) return (JSON.parse(String(row.data)) as Intent).planId
  }

  continuation(id: string) {
    const row = this.db.prepare('SELECT plan FROM continuations WHERE request=?').get(id)
    if (row) return String(row.plan)
  }

  advanced(id: string) {
    this.db.prepare('DELETE FROM continuations WHERE request=?').run(id)
  }

  resumed(planId: string) {
    this.db.prepare('DELETE FROM continuations WHERE plan=?').run(planId)
  }

  pending() {
    return this.db
      .prepare('SELECT id FROM requests WHERE result IS NULL')
      .all()
      .map((r) => String(r.id))
  }

  // Only an actual event can commit the companion host records. Never replay an uncommitted command.
  settle(id: string) {
    const row = this.db.prepare('SELECT result FROM requests WHERE id=?').get(id)
    if (!row || row.result !== null) return
    if (this.draftJob(id)) return
    const staged = this.db.prepare('SELECT data FROM intents WHERE id=?').get(id)
    const intent: Intent | undefined = staged ? JSON.parse(String(staged.data)) : undefined
    const eventRequest = intent?.eventRequest ?? 'user-' + id
    const prior = this.events
      .prepare('SELECT plan,body FROM progress_events WHERE workspace=? AND request=?')
      .all(this.workspaceId, eventRequest)
      .filter((row) => !intent || row.plan === intent.planId)
    check(prior.length <= 1, 'REQUEST_COLLISION')
    if (!prior.length) {
      this.atomic(() => {
        this.db.prepare('DELETE FROM attestations WHERE request=?').run('user-' + id)
        this.db.prepare('DELETE FROM intents WHERE id=?').run(id)
        this.db.prepare('DELETE FROM requests WHERE id=? AND result IS NULL').run(id)
      })
      return
    }
    const event = JSON.parse(String(prior[0]!.body))
    check(
      event.actor === 'user' && event.requestId === eventRequest && event.planId === prior[0]!.plan,
      'REQUEST_COLLISION',
    )
    const receipt = intent?.confirmation?.receipt ?? {
      requestId: id,
      planId: event.planId,
      revision: event.revision,
      eventId: event.id,
    }
    this.atomic(() => {
      if (intent?.confirmation) {
        const { key, receipt: approval } = intent.confirmation
        const current = this.latest(event.planId)
        check(
          event.command.type === 'decide' &&
            event.command.approve === true &&
            event.command.draftRevision === current.draft.revision &&
            event.command.draftId === current.draft.id &&
            approval.approved === digest(current.draft) &&
            !current.approval,
          'INVALID_APPROVAL',
        )
        this.db.prepare('UPDATE handles SET key=? WHERE plan=?').run(key, event.planId)
        this.approve(approval)
      }
      if (intent?.attestation) {
        const a = intent.attestation
        check(
          event.command.approve === true &&
            event.command.cardId === a.cardId &&
            event.command.evidenceDigest === a.evidenceDigest &&
            event.revision === a.revision + 1,
          'REVIEW_REQUIRED',
        )
        this.attest(eventRequest, a)
      }
      this.finish(id, receipt)
      this.db.prepare('INSERT INTO continuations VALUES(?,?)').run(id, event.planId)
      this.db.prepare('DELETE FROM intents WHERE id=?').run(id)
    })
    return receipt
  }

  begin(id: string, body: unknown) {
    check(typeof id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(id), '请求标识无效')
    const hash = digest(body)
    const row = this.db.prepare('SELECT * FROM requests WHERE id=?').get(id)
    if (row) {
      check(row.hash === hash, 'REQUEST_COLLISION')
      if (row.result) return JSON.parse(String(row.result))
      check(!this.draftJob(id), 'REQUEST_IN_PROGRESS')
      const recovered = this.settle(id)
      if (recovered) return recovered
    }
    this.db.prepare('INSERT INTO requests VALUES(?,?,NULL)').run(id, hash)
  }
  finish(id: string, result: unknown) {
    this.db.prepare('UPDATE requests SET result=? WHERE id=?').run(JSON.stringify(result), id)
  }
  attest(request: string, record: Attestation) {
    this.db.prepare('INSERT INTO attestations VALUES(?,?)').run(request, JSON.stringify(record))
  }
  attestation(request: string): Attestation | undefined {
    const row = this.db.prepare('SELECT data FROM attestations WHERE request=?').get(request)
    if (row) return JSON.parse(String(row.data))
  }

  // Only an issued card and its journal event may identify an earlier comparison.
  // A second write can never replace that question with a new interpretation.
  rememberQuestion(
    plan: string,
    node: string,
    question: number,
    evidence: string,
    event: string,
    data: unknown,
  ) {
    const identity = [this.workspaceId, plan, node, question, evidence, event]
    const bytes = JSON.stringify(data)
    this.db
      .prepare('INSERT OR IGNORE INTO question_facts VALUES(?,?,?,?,?,?,?,?)')
      .run(...identity, bytes, digest([...identity, bytes]))
  }

  questionFacts(plan: string, node: string, question: number, evidence: string, event: string) {
    const key = [this.workspaceId, plan, node, question, evidence]
    const r = this.db
      .prepare(
        'SELECT event, data, checksum FROM question_facts WHERE workspace=? AND plan=? AND node=? AND question=? AND evidence=?',
      )
      .get(...key)
    if (!r) return
    check(
      r.event === event && typeof r.data === 'string' && digest([...key, event, r.data]) === r.checksum,
      'ORIGINAL_EVIDENCE_UNAVAILABLE',
    )
    return JSON.parse(r.data) as unknown
  }

  save(draft: Draft, key: string, previous?: Saved) {
    if (previous) {
      const current = this.latest(draft.id)
      check(
        !current.approval && current.key === previous.key && digest(current.draft) === digest(previous.draft),
        'STALE_DRAFT',
      )
      this.db.prepare('UPDATE handles SET key=? WHERE plan=?').run(key, draft.id)
    } else {
      check(!this.hasSavedPlan(draft.id), 'STALE_DRAFT')
      this.db.prepare('INSERT INTO handles VALUES(?,?)').run(draft.id, key)
    }
    const result = this.db
      .prepare(
        `
      INSERT INTO drafts VALUES(?,?,?,NULL) ON CONFLICT(plan,version)
      DO UPDATE SET draft=excluded.draft WHERE drafts.approval IS NULL
    `,
      )
      .run(draft.id, draft.revision, JSON.stringify(draft))
    check(result.changes === 1, 'STALE_DRAFT')
  }

  approve(approval: Approval) {
    const result = this.db
      .prepare('UPDATE drafts SET approval=? WHERE plan=? AND version=? AND approval IS NULL')
      .run(JSON.stringify(approval), approval.planId, approval.revision)
    check(result.changes === 1, 'ALREADY_CONFIRMED')
  }

  hasSavedPlan(id: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM drafts WHERE plan=? LIMIT 1').get(id))
  }

  disputedVersions(id: string): Set<string> {
    const ids = new Set<string>()
    for (const row of this.db.prepare('SELECT draft FROM drafts WHERE plan=?').all(id)) {
      const draft: Draft = JSON.parse(String(row.draft))
      for (const item of draft.materials ?? []) {
        if (item.verified !== false || !item.id) continue
        const version =
          typeof item.content === 'string'
            ? createHash('sha256').update(item.content, 'utf8').digest('hex')
            : item.sha256
        if (version) ids.add(JSON.stringify([item.id, version]))
      }
    }
    return ids
  }

  latest(id: string): Saved {
    const row = this.db.prepare('SELECT * FROM drafts WHERE plan=? ORDER BY version DESC LIMIT 1').get(id)
    check(row, 'UNKNOWN_PLAN')
    const draft: Draft = JSON.parse(String(row.draft))
    const key = this.db.prepare('SELECT key FROM handles WHERE plan=?').get(id)?.key
    check(typeof key === 'string', 'MISSING_PLANNER_FILE')
    if (!row.approval) return { key, draft }
    const approval: Approval = JSON.parse(String(row.approval))
    check(
      approval.planId === id && approval.revision === draft.revision && approval.approved === digest(draft),
      'INVALID_APPROVAL',
    )
    return { key, draft, approval }
  }

  draftIds() {
    return this.db
      .prepare('SELECT DISTINCT plan FROM drafts')
      .all()
      .map((r) => String(r.plan))
  }

  all() {
    return this.draftIds().map((id) => this.latest(id))
  }

  planIds() {
    return this.events
      .prepare('SELECT DISTINCT plan FROM progress_events WHERE workspace=?')
      .all(this.workspaceId)
      .map((r) => String(r.plan))
  }

  inFlight(key: string, nodeId: string) {
    check(/^[0-9a-f-]{36}$/.test(key), 'INVALID_FILE_KEY')
    const db = new DatabaseSync(join(this.directory, 'planner-' + key + '.db'), { readOnly: true })
    try {
      return !!db.prepare("SELECT 1 FROM calls WHERE node=? AND state='running'").get(nodeId)
    } finally {
      db.close()
    }
  }

  archive(packet: Packet, s: Snapshot, approval: Approval) {
    const saved = this.call(packet.runId)
    check(
      saved &&
        s.state !== 'running' &&
        s.call.finishedAt &&
        s.runId === packet.runId &&
        s.version === packet.version &&
        s.nodeId === packet.nodeId &&
        s.planId === packet.planId &&
        s.approvalHash === digest(approval) &&
        s.packetHash === digest(packet) &&
        s.packetHash === digest(saved.packet) &&
        s.packetHash === digest(s.packet) &&
        saved.binding.approved === approval.approved &&
        saved.snapshot.call.id === s.call.id,
      'SNAPSHOT_CONFLICT',
    )
    if (digest(saved.snapshot) === digest(s)) return
    check(saved.snapshot.state === 'running', 'SNAPSHOT_CONFLICT')
    this.atomic(() => {
      if (s.state === 'ready') {
        check(
          s.artifact &&
            'outputHash' in s.call &&
            s.call.outputHash === digest({ text: s.artifact.text }) &&
            this.putText(s.artifact.text) === s.artifact.sha256,
          'INVALID_ARTIFACT',
        )
      }
      this.db.prepare('UPDATE calls SET snapshot=? WHERE run=?').run(JSON.stringify(s), packet.runId)
    })
  }

  snapshot(packet: Packet, s: Snapshot, reconcile = false) {
    check(
      s.planId === packet.planId &&
        s.nodeId === packet.nodeId &&
        s.runId === packet.runId &&
        s.version === packet.version &&
        s.packetHash === digest(packet) &&
        (reconcile
          ? this.progress
              .show(packet.planId)
              .nodes.some(
                (n) => n.phase === 'unresolved' && n.runId === packet.runId && n.version === packet.version,
              )
          : this.progress.matchesPacket(packet.planId, packet)),
      'STALE_RUN',
    )
    const { draft, approval } = this.latest(packet.planId)
    check(approval && s.revision === draft.revision, 'STALE_REVISION')
    if (s.state === 'running') {
      const p = this.progress.show(packet.planId)
      const inputs = packet.inputs.map((input) => {
        const upstream = p.nodes.find((n) => n.id === input.id)
        check(upstream?.phase === 'done', 'INVALID_DEPENDENCY')
        return { nodeId: input.id, version: upstream.version, hash: digest(input) }
      })
      const binding = {
        planId: draft.id,
        draftRevision: draft.revision,
        approved: approval.approved,
        revision: p.revision,
        packetHash: digest(packet),
        inputs,
        callId: s.call.id,
      }
      this.atomic(() => {
        this.db.prepare('INSERT INTO bindings VALUES(?,?)').run(packet.runId, JSON.stringify(binding))
        this.db
          .prepare('INSERT INTO calls VALUES(?,?,?,?)')
          .run(packet.runId, s.call.id, JSON.stringify(packet), JSON.stringify(s))
      })
      return
    }
    const row = this.db.prepare('SELECT * FROM calls WHERE run=?').get(packet.runId)
    if (reconcile && row?.snapshot === JSON.stringify(s)) return
    check(
      row &&
        row.callId === s.call.id &&
        row.packet === JSON.stringify(packet) &&
        JSON.parse(String(row.snapshot)).state === 'running',
      'STALE_CALL',
    )
    if (s.artifact) {
      this.db
        .prepare('INSERT OR IGNORE INTO artifacts VALUES(?,?)')
        .run(s.artifact.sha256, Buffer.from(s.artifact.text))
    }
    this.db.prepare('UPDATE calls SET snapshot=? WHERE run=?').run(JSON.stringify(s), packet.runId)
  }

  putText(body: string) {
    const sha256 = createHash('sha256').update(body).digest('hex')
    this.db.prepare('INSERT OR IGNORE INTO artifacts VALUES(?,?)').run(sha256, Buffer.from(body))
    check(this.text(sha256) === body, 'INVALID_ARTIFACT')
    return sha256
  }

  text(sha: string) {
    const value = this.db.prepare('SELECT body FROM artifacts WHERE sha=?').get(sha)?.body
    check(
      (typeof value === 'string' || value instanceof Uint8Array) &&
        createHash('sha256').update(value).digest('hex') === sha,
      'INVALID_ARTIFACT',
    )
    return typeof value === 'string' ? value : Buffer.from(value).toString()
  }

  call(run: string) {
    const row = this.db.prepare('SELECT packet,snapshot FROM calls WHERE run=?').get(run)
    if (!row) return
    const packet: Packet = JSON.parse(String(row.packet))
    const snapshot: Snapshot = JSON.parse(String(row.snapshot))
    const binding = JSON.parse(
      String(this.db.prepare('SELECT data FROM bindings WHERE run=?').get(run)?.data),
    )
    check(
      binding.packetHash === digest(packet) && binding.callId === snapshot.call.id && packet.runId === run,
      'INVALID_BINDING',
    )
    return { packet, snapshot, binding }
  }
}
