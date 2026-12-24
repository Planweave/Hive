import { randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { sameUsage, usageReceipt } from './usage.js'
import { materialScopeApproved } from './materials.js'
import { previewCorrection } from './corrections.js'
import { fold } from './engine.js'
import { check, nonempty, time } from './graph.js'
import { inspectEvents, type InspectOptions, type InspectResult } from './history.js'
import { project, packet } from './projection.js'
import { auditRecovery, extractReconciliationProof, verifyRecordedRecoveryApproval, verifyRecoveryApproval } from './recovery.js'
import type {
  ApplyContext,
  Event,
  ProgressOptions,
  ReconciliationProof,
  RecoveryAudit,
  RecoverySnapshot,
  ReplayOptions,
  Request,
  State,
} from './types.js'

function ulid(ms: number) {
  check(ms >= 0 && ms < 2 ** 48, 'BAD_TIME')
  let value = BigInt(ms)
  for (const byte of randomBytes(10)) value = (value << 8n) | BigInt(byte)
  let id = ''
  for (let i = 0; i < 26; i++) {
    id = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'[Number(value & 31n)] + id
    value >>= 5n
  }
  return id
}

function uniqueEvents(events: Event[]) {
  const byId = new Map<string, Event>()
  for (const e of events) {
    check(!byId.has(e.id) || isDeepStrictEqual(byId.get(e.id), e), 'EVENT_COLLISION')
    byId.set(e.id, e)
  }
  return [...byId.values()]
}

export function replay(events: Event[], options?: ReplayOptions): State {
  let state: State | undefined
  const sorted = uniqueEvents(structuredClone(events)).sort((a, b) => a.revision - b.revision)
  const first = sorted[0]
  const prefix: Event[] = []
  for (const e of sorted) {
    check(e.workspaceId === first?.workspaceId && e.planId === first.planId, 'WRONG_PLAN')
    if (state) verifyRecordedRecoveryApproval(prefix, state, e)
    state = fold(state, e, options)
    prefix.push(e)
  }
  check(state, 'NO_PLAN')
  return state
}

/** Offline validation only. Concurrent edits of a common revision require reconciliation. */
export function auditMerge(...logs: Event[][]) {
  const events = uniqueEvents(logs.flat())
  const slots = new Map<string, Set<string>>()
  for (const e of events) {
    const key = JSON.stringify([e.workspaceId, e.planId, e.revision])
    const ids = slots.get(key) ?? new Set<string>()
    ids.add(e.id)
    slots.set(key, ids)
  }
  const conflicts = [...slots.values()].filter(ids => ids.size > 1).map(ids => [...ids].sort()).sort()
  if (conflicts.length) return { conflicts, events: [] }
  events.sort((a, b) => a.revision - b.revision || a.id.localeCompare(b.id))
  const plans = new Map<string, State>()
  const prefixes = new Map<string, Event[]>()
  for (const e of structuredClone(events)) {
    const key = JSON.stringify([e.workspaceId, e.planId])
    const curState = plans.get(key)
    const curPrefix = prefixes.get(key) ?? []
    if (curState) verifyRecordedRecoveryApproval(curPrefix, curState, e)
    plans.set(key, fold(curState, e))
    curPrefix.push(e)
    prefixes.set(key, curPrefix)
  }
  return { conflicts, events }
}

/** One local writer. Reads fold the durable stream, so stale handles never cache decisions. */
export class Progress {
  private db: DatabaseSync
  constructor(file: string, private options: ProgressOptions) {
    nonempty(options.workspaceId)
    nonempty(options.deviceId)
    this.db = new DatabaseSync(file)
    this.db.exec(`
      PRAGMA busy_timeout = 3000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS progress_events (
        workspace TEXT NOT NULL, plan TEXT NOT NULL, revision INTEGER NOT NULL,
        id TEXT PRIMARY KEY, request TEXT NOT NULL, body TEXT NOT NULL,
        UNIQUE(workspace, plan, revision), UNIQUE(workspace, plan, request)
      );
    `)
  }

  planIds(): string[] {
    return this.db.prepare('SELECT DISTINCT plan FROM progress_events WHERE workspace=? ORDER BY plan')
      .all(this.options.workspaceId).map(row => String(row.plan))
  }

  events(planId: string): Event[] {
    return this.db.prepare('SELECT body FROM progress_events WHERE workspace=? AND plan=? ORDER BY revision')
      .all(this.options.workspaceId, planId).map(row => JSON.parse(String(row.body)) as Event)
  }

  previewCorrection(planId: string, input: Parameters<typeof previewCorrection>[1]) {
    return previewCorrection(replay(this.events(planId)), input)
  }
  show(planId: string) { return project(replay(this.events(planId))) }
  inspect(planId: string, options?: InspectOptions): InspectResult {
    return inspectEvents(this.events(planId), options)
  }
  inspectAll(options?: InspectOptions): Array<{ planId: string } & InspectResult> {
    return this.planIds().map(planId => ({ planId, ...this.inspect(planId, options) }))
  }
  reconciliationProof(
    planId: string,
    nodeId: string,
    runIndex: number,
    external?: RecoverySnapshot,
  ): ReconciliationProof | undefined {
    return extractReconciliationProof(this.events(planId), nodeId, runIndex, external)
  }
  auditRecovery(
    planId: string,
    nodeId: string,
    snapshots?: RecoverySnapshot[] | Record<string, RecoverySnapshot>,
  ): RecoveryAudit {
    const events = this.events(planId)
    const trusted = snapshots !== undefined ? snapshots : this.options.recoverySnapshots?.(planId, nodeId)
    // A strict host cannot preview a pure-event approval that apply() must reject.
    return auditRecovery(events, replay(events), nodeId, trusted === undefined && this.options.requireRecoverySnapshots ? [] : trusted)
  }
  packet(planId: string, nodeId: string) { return packet(replay(this.events(planId)), nodeId) }
  /** Validate JSON received at the adapter boundary against the live, approved run. */
  matchesPacket(planId: string, candidate: unknown): boolean {
    if (!candidate || typeof candidate !== 'object' || !('nodeId' in candidate)) return false
    const state = replay(this.events(planId))
    const n = state.nodes.find(n => n.id === candidate.nodeId)
    if (!n || state.proposal?.saving.includes(n.id) || !materialScopeApproved(state)) return false
    const expected = packet(state, n.id)
    return !!expected && isDeepStrictEqual(JSON.parse(JSON.stringify(expected)), JSON.parse(JSON.stringify(candidate)))
  }

  close() { this.db.close() }

  apply(planId: string, requestId: string, request: Request, context?: ApplyContext) {
    nonempty(requestId)
    nonempty(planId)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const events = this.events(planId)
      const state = events.length ? replay(events) : undefined
      const prior = events.find(e => e.requestId === requestId)
      const { workspaceId, deviceId, tools } = this.options
      const { actor, command }: Request = JSON.parse(JSON.stringify(request))
      // Clients must never smuggle external recovery snapshots inside command payloads.
      check(!('recoverySnapshots' in command) && !('snapshots' in command), 'FORBIDDEN_SOURCE')
      // Return original receipt for idempotent retries before inspecting live recovery snapshots,
      // so later snapshot changes never reject or re-dispatch an already-committed approval.
      if (prior && state) {
        check(prior.actor === actor && (prior.command.type === 'recordUsage' && command.type === 'recordUsage'
          ? sameUsage(prior.command, command) : isDeepStrictEqual(prior.command, command)), 'REQUEST_COLLISION')
        const view = project(state)
        this.db.exec('COMMIT')
        return { duplicate: true, eventId: prior.id, view }
      }
      if (state && command.type === 'recordUsage') {
        check(actor === 'system', 'FORBIDDEN')
        const eventId = usageReceipt(state, command)
        if (eventId) {
          const view = project(state)
          this.db.exec('COMMIT')
          return { duplicate: true, eventId, view }
        }
      }
      // A historical packet still describes what was sent. Its file names
      // cannot authorize a new execution or a new research answer.
      if (state?.stage === 'active' && (command.type === 'dispatch' || command.type === 'updateEvidence' ||
        command.type === 'withdrawDecision' || (command.type === 'correctBranch' && command.action !== 'stop'))) {
        check(materialScopeApproved(state), 'MATERIAL_AUTHORIZATION_REQUIRED')
      }
      let verifiedRecovery: ReturnType<typeof verifyRecoveryApproval>
      if (state && actor === 'user' && command.type === 'decide' && command.approve === true) {
        const recoveryCard = state.cards.find(
          c => c.id === command.cardId && c.version === command.version && c.kind === 'recovery',
        )
        if (recoveryCard?.nodeId) {
          const trustedSnapshots =
            context?.recoverySnapshots !== undefined
              ? context.recoverySnapshots
              : this.options.recoverySnapshots?.(planId, recoveryCard.nodeId)
          verifiedRecovery = verifyRecoveryApproval(
            events,
            state,
            { actor, command },
            {
              ...(trustedSnapshots !== undefined && { trustedSnapshots }),
              ...(this.options.requireRecoverySnapshots !== undefined && {
                requireRecoverySnapshots: this.options.requireRecoverySnapshots,
              }),
            },
          )
        }
      }
      const at = this.options.now?.() ?? new Date().toISOString()
      const event = {
        id: ulid(time(at)), requestId, at, workspaceId, deviceId, planId, actor, command,
        revision: events.length + 1,
        ...((command.type === 'create' || command.type === 'redraft' || command.type === 'reviseDraft' ||
          command.type === 'verify' || command.type === 'correctBranch') && { correctionVersion: 1 }),
        ...((command.type === 'create' || command.type === 'redraft' || command.type === 'reviseDraft') && { tools: tools ?? [] }),
        ...((command.type === 'create' || command.type === 'redraft' || command.type === 'reviseDraft' ||
          command.type === 'repairDraft' || command.type === 'dispatch' ||
          (command.type === 'decide' && state?.stage === 'draft')) && { materialScopeVersion: 1 }),
        ...((command.type === 'recordUsage' || command.type === 'dispatch' ||
          (command.type === 'decide' && command.approve && state?.stage === 'draft')) && { usageVersion: 1 }),
        ...(verifiedRecovery && { recoveryProofVersion: 1 }),
        ...(verifiedRecovery?.canonicalSnapshots && { recoverySnapshots: verifiedRecovery.canonicalSnapshots }),
      } as Event
      const body = JSON.stringify(event)
      const view = project(fold(state, event))
      this.db.prepare('INSERT INTO progress_events VALUES (?, ?, ?, ?, ?, ?)')
        .run(workspaceId, planId, event.revision, event.id, requestId, body)
      this.db.exec('COMMIT')
      return { duplicate: false, eventId: event.id, view }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}
