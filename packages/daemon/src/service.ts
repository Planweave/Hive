import {
  activeUploads,
  hasUnscopedFiles,
  materialRefs,
  verifyMaterials,
  verifyMaterialPacket,
} from './materials.js'
import { demos, demoSource, executionContext } from './demos.js'
import {
  correctionInput,
  currentSubmitted,
  decisionReceipts,
  limit,
  verifyReview,
  type Settings,
  type CorrectionInput,
  type Limit,
  type SystemCheck,
} from './trial.js'
import { decisionState, researchBundle, researchSources } from './research.js'
import {
  adoptedComparison,
  adoptedFacts,
  compareQuestion,
  previousComparison,
  rememberIssuedQuestion,
  verifiedSupplement,
} from './question-evidence.js'
import { reconciliation } from './reconciliation.js'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { runReview, reviewBody } from './review.js'
import {
  collectRecoverySnapshots,
  dispatchAt,
  reviewCard,
  verifyChain,
  type ReviewCard,
  type Attestation,
} from './recovery.js'
import { syncUsage } from './metering.js'
import { checkBudget, withTokenLimit } from './budget.js'
import { Planning, toPlannerPacket } from './planning.js'
import {
  graph,
  historicalDraft,
  enabled,
  validatePreview,
  normalizedBudget,
  verifyConstraintSource,
} from './boundary.js'
import { outcomeToDecisionSpec } from './judgment-bridge.js'
import {
  registry,
  type BudgetSpec,
  type Draft,
  type DraftMaterial,
  type EvidenceBundle,
  type PlanOptions,
  type PriorDecisionRef,
  type ReviseOptions,
  type Snapshot,
} from '../adapters/planner/planner.js'
import type { Model } from '../adapters/planner/model.js'
import {
  copyReplanSeed,
  evaluateDecision,
  satisfiesConstraint,
  normalizeRecoverySnapshots,
  replay,
  ProgressError,
  type DecisionBasis,
  type DecisionSpec,
  type HardConstraint,
  type Progress,
  type PlanView,
  type PlanInput,
  type RecoverySnapshot,
  type Request,
  type Task,
} from '../core/src/progress/index.js'
import { Store, check, digest, type Packet, type Approval, type Saved } from './store.js'

const evaluated = Symbol('verified research comparison')
const draining = Symbol('draining')

function receiptPending(error: unknown) {
  return (
    error instanceof Error &&
    (error.message === 'RECEIPT_PENDING' || ('code' in error && error.code === 'RECEIPT_PENDING'))
  )
}
type Supplement = {
  materialId: string
  revision?: number
  cardId?: string
  version?: number
  questionVersion?: number
  evidenceVersion?: string
}

type ComparisonJob = ReturnType<Store['comparisons']>[number]
type ComparisonSource =
  { input: EvidenceBundle } | { reference: Supplement; job: { ticket?: string } } | { initial: true }
type ComparisonReceipt = NonNullable<ReturnType<ReturnType<Planning['open']>['judgmentReceipt']>>
type ResumeMeta = {
  nodeId: string
  ticket: string
  revision: number
  requestId: string
  confirmedStopped: true
}

function descendants(nodes: PlanView['nodes'], start: Iterable<string>) {
  const held = new Set(start)
  let previous = -1
  while (previous !== held.size) {
    previous = held.size
    for (const n of nodes) if (n.dependsOn.some((id) => held.has(id))) held.add(n.id)
  }
  return held
}

type Meta = Limit & {
  demoId?: string
  requestId: string
  planId?: string
  revision?: number
  fromPlanId?: string
  fromRevision?: number
  materials?: DraftMaterial[]
  startAt?: string
  endAt?: string
  deadline?: string
  budget?: BudgetSpec
  confirmedStopped?: boolean
  oldRunId?: string
  stoppedRunIds?: string[]
  evidenceDigest?: string
  questionVersion?: number
  evidenceVersion?: string
  condition?: HardConstraint
  origin?: unknown
  ruleVersion?: unknown
  trustedRuleVersion?: unknown
  recoverySnapshots?: unknown
}

type TrustedApplyContext = { recoverySnapshots?: RecoverySnapshot[] }
type ApplyWithContext = (
  this: Progress,
  planId: string,
  requestId: string,
  request: Request,
  context?: TrustedApplyContext,
) => ReturnType<Progress['apply']>

export function mergeReplanMaterials(
  seedMaterials: DraftMaterial[],
  clientMaterials: DraftMaterial[] | undefined,
): DraftMaterial[] {
  type Material = Omit<DraftMaterial, 'id'> & { id?: string }
  const key = (m: Material) =>
    JSON.stringify([m.id, m.sha256, m.name, m.id || m.sha256 ? null : [m.source, m.content, m.kind, m.size]])
  const valid = (m: Material) => m && typeof m.name === 'string' && m.name.trim()
  const verified = (m: Material) =>
    m.verified === true &&
    Boolean((m.id?.trim() && m.content?.trim()) || m.sha256) &&
    (m.sha256 === undefined ||
      (/^[a-f0-9]{64}$/.test(m.sha256) &&
        (m.content === undefined || createHash('sha256').update(m.content).digest('hex') === m.sha256)))
  const source = new Map<string, DraftMaterial>()
  const conflict = new Set<string>()
  for (const material of seedMaterials.filter(valid)) {
    const id = key(material)
    const prior = source.get(id)
    if (!prior) source.set(id, material)
    else if (
      prior.content !== material.content ||
      prior.verified !== material.verified ||
      (['source', 'kind', 'size'] as const).some(
        (k) => prior[k] !== undefined && material[k] !== undefined && prior[k] !== material[k],
      )
    )
      conflict.add(id)
  }
  const out: DraftMaterial[] = []
  const seen = new Set<string>()
  for (const raw of (clientMaterials ?? [...source.values()]).filter(valid)) {
    const id = key(raw)
    const byDigest =
      !raw.id &&
      raw.sha256 &&
      [...source.values()].filter((m) => m.sha256 === raw.sha256 && m.name === raw.name)
    // A digest-only request must match one original across named and anonymous files.
    // Even an exact anonymous key is ambiguous if another id has that name and digest.
    const original = byDigest ? (byDigest.length === 1 ? byDigest[0] : undefined) : source.get(id)
    const exact =
      original &&
      !conflict.has(key(original)) &&
      (['source', 'size', 'content', 'kind'] as const).every(
        (k) => raw[k] === undefined || raw[k] === original[k],
      )
    // A match locates a possible record. Only verified, unambiguous references may supply
    // omitted bytes or provenance. Otherwise preserve only the caller's own fields.
    const matched = exact && raw.verified !== false && verified(original) ? original : undefined
    const material = matched ? { ...matched } : { ...raw }
    material.verified = Boolean(matched)
    const identity = JSON.stringify([key(material), material.content, material.verified])
    if (seen.has(identity)) continue
    seen.add(identity)
    out.push(material)
  }
  return out
}

type Decision = Extract<Request, { actor: 'user' }>

const text = (s: unknown) => typeof s === 'string' && s.trim() && s.length <= 8000

const ALLOWED_DECIDE_KEYS: Record<string, true> = {
  type: true,
  cardId: true,
  version: true,
  approve: true,
  note: true,
  targets: true,
  previewed: true,
  extend: true,
  extraRounds: true,
}

const ALLOWED_DONE_KEYS: Record<string, true> = {
  type: true,
  nodeId: true,
  version: true,
  note: true,
}

const ALLOWED_CORRECT_KEYS: Record<string, true> = {
  type: true,
  nodeId: true,
  questionVersion: true,
  evidenceVersion: true,
  note: true,
  condition: true,
}

const SUPPORTED_CARD_KINDS: Record<string, true> = {
  decision: true,
  signoff: true,
  change: true,
  recovery: true,
  failure: true,
  budget: true,
}

function assertNoForgedSource(meta: Meta, view?: unknown) {
  check(
    meta.origin === undefined && meta.ruleVersion === undefined && meta.trustedRuleVersion === undefined,
    'FORBIDDEN_SOURCE',
  )
  check(meta.recoverySnapshots === undefined && !Object.hasOwn(meta, 'snapshots'), 'FORBIDDEN')
  if (view && typeof view === 'object') {
    const v = view as { origin?: unknown; ruleVersion?: unknown; trustedRuleVersion?: unknown }
    check(v.trustedRuleVersion === undefined, 'FORBIDDEN_SOURCE')
    check(v.origin !== 'history' && v.origin !== 'legacy_event', 'FORBIDDEN_SOURCE')
    check(v.ruleVersion === undefined || v.ruleVersion === 'hive-v1', 'FORBIDDEN_SOURCE')
  }
}

function assertUserRequest(request: Decision) {
  check(
    request &&
      request.actor === 'user' &&
      request.command &&
      Object.keys(request).every((k) => k === 'actor' || k === 'command'),
    'FORBIDDEN',
  )
  for (const field of ['origin', 'ruleVersion', 'trustedRuleVersion', 'recoverySnapshots', 'snapshots']) {
    check(!Object.hasOwn(request.command, field), 'FORBIDDEN_SOURCE')
  }
}

function validateCondition(c: HardConstraint) {
  const scalar = (v: unknown) => typeof v === 'boolean' || Number.isFinite(v) || Boolean(text(v))
  check(
    c &&
      text(c.id) &&
      text(c.field) &&
      text(c.label) &&
      Object.keys(c).every((k) => ['id', 'field', 'label', 'operator', 'value'].includes(k)) &&
      (['in', 'not_in'].includes(c.operator)
        ? Array.isArray(c.value) && c.value.length && c.value.every(scalar)
        : c.operator === 'eq'
          ? scalar(c.value)
          : ['lte', 'gte'].includes(c.operator) && Number.isFinite(c.value)),
    'BAD_DECISION',
  )
}

// A research result can be written only for an identifiable choice.
// A constraint can resolve a free reply if exactly one eligible option remains.
function requireSelection(
  spec: DecisionSpec,
  note: string,
  constraints: HardConstraint[],
  condition?: HardConstraint,
) {
  const exact = spec.options.filter((o) => [o.id, o.label, o.note].includes(note.trim()))
  check(exact.length <= 1, 'CHOICE_REQUIRED')
  const eligible = (exact.length ? exact : spec.options).filter(
    (o) =>
      constraints.every((c) => satisfiesConstraint(o, c)) &&
      (!condition || satisfiesConstraint(o, condition)),
  )
  if (!exact.length && !condition) {
    check(!/(?:只要|如果|要是|前提|不超过|以内|除非|才选|否则)/.test(note), 'CONDITION_REQUIRED')
    check(false, 'CHOICE_REQUIRED')
  }
  check(eligible.length > 0, 'CONDITION_UNMET')
  check(eligible.length === 1, 'CONDITION_REQUIRED')
}

export class Service {
  readonly store: Store
  private active = new Set<string>()
  private readonly simulation: boolean
  private comparing = 0
  private liveComparisons = new Set<string>()
  private rejectedReceipts = new Set<string>()
  private checking = new Map<string, Promise<void>>()
  private reviewTail = new Map<string, Promise<void>>()
  private closed = false
  private edits = new Map<string, string>()
  private writing = new Map<string, { hash: string; operation: Promise<unknown> }>()
  private judging = new Set<string>()
  private judgmentIssues = new Map<string, string>()
  private blocked: Map<string, string | typeof draining>

  private block(id: string, reason: string) {
    if (this.blocked.get(id) === 'RECEIPT_PENDING') return
    this.blocked.set(id, reason)
    this.store.blockPlan(id, reason)
  }

  private planning: Planning
  private planningTimeoutMs: number | undefined

  constructor(
    directory: string,
    private model: Model,
    readonly source: string,
    private aiConfigured = true,
    options?: { planningTimeoutMs?: number; workspaceId?: string; simulation?: boolean },
  ) {
    this.simulation = options?.simulation === true
    this.planningTimeoutMs = options?.planningTimeoutMs
    this.store = new Store(directory, options?.workspaceId)
    this.blocked = this.store.planBlocks()
    this.planning = new Planning(this.store, model)
    for (const request of this.store.pending()) {
      try {
        if (this.store.draftJob(request)) this.recoverDraft(request)
        else this.store.settle(request)
      } catch {
        const id = this.store.pendingPlan(request)
        if (id) this.block(id, 'REVIEW_REQUIRED')
      }
    }
    // Only live v1 plans with matching approvals may restart. Never open a planner for a legacy stream.
    for (const { planId: id, ...entry } of this.store.progress.inspectAll()) {
      if (this.blocked.has(id) || !entry.ok || !this.bound(id, entry.view)) continue
      try {
        this.meter(id)
        if (!['active', 'tripped'].includes(this.store.progress.show(id).stage)) continue
        this.recoverFailures(id)
        if (entry.view.nodes.some((n) => n.phase === 'running')) {
          this.recoverRunning(id)
        }
        this.resume(id)
        this.store.resumed(id)
      } catch (error) {
        this.block(id, error instanceof Error ? error.message : 'REVIEW_REQUIRED')
      }
    }
  }

  private recoverRunning(id: string) {
    const state = this.store.progress.show(id)
    if (!state.nodes.some((n) => n.phase === 'running')) return
    this.store.progress.apply(id, 'recover-' + digest([id, state.revision]), {
      actor: 'system',
      command: { type: 'recover' },
    })
  }

  // A missing snapshot is not a cancellation. Only the planner can prove that
  // this exact reservation was released before it entered the provider.
  private cancelledBeforeStart(id: string, nodeId: string, runId: string) {
    const saved = this.store.call(runId)
    if (!saved || saved.snapshot.state !== 'running') return false
    const { key, approval } = this.store.latest(id)
    const engine = this.planning.open(key)
    if (
      !approval ||
      engine.snapshot(runId) ||
      this.store.inFlight(key, nodeId) ||
      engine.callLog().some((row) => row.runId === runId || row.id === saved.snapshot.call.id)
    )
      return false
    const packet = dispatchAt(this.store.progress.events(id), nodeId, runId)
    return (
      saved.binding.approved === approval.approved &&
      digest(saved.packet) === digest(packet) &&
      saved.snapshot.approvalHash === digest(approval) &&
      saved.snapshot.packetHash === digest(packet) &&
      engine.cancelledBeforeStart(saved.snapshot) === true
    )
  }

  // A completed failure is known before a global recovery would turn it into an unknown run.
  private recoverFailures(id: string) {
    const { key, approval } = this.store.latest(id)
    check(approval, 'UNCONFIRMED')
    const engine = this.planning.open(key)
    const progress = this.store.progress
    for (const task of progress.show(id).nodes) {
      if (task.phase !== 'running' || task.kind !== 'ai' || !task.runId || this.active.has(task.runId))
        continue
      const runId = task.runId,
        failed = engine.snapshot(runId)
      if (!failed && this.cancelledBeforeStart(id, task.id, runId)) {
        progress.apply(id, 'cancelled-' + runId, {
          actor: 'worker',
          command: {
            type: 'fail',
            nodeId: task.id,
            runId,
            reason: '模型未启动，请核对后决定是否重试',
          },
        })
        continue
      }
      if (failed?.state !== 'failed' || failed.retirement || !failed.call.finishedAt || !failed.call.error)
        continue
      const packet = progress.packet(id, task.id)
      const record = this.store.call(runId)
      check(
        packet &&
          record &&
          packet.runId === runId &&
          record.snapshot.call.id === failed.call.id &&
          digest(record.packet) === failed.packetHash &&
          record.binding.approved === approval.approved,
        'REVIEW_REQUIRED',
      )
      engine.recover(toPlannerPacket(packet), approval, failed)
      this.store.archive(packet, failed, approval)
      progress.apply(id, 'fail-' + runId, {
        actor: 'worker',
        command: {
          type: 'fail',
          nodeId: task.id,
          runId,
          reason: /^[A-Z_]+$/.test(failed.call.error) ? failed.call.error : '模型失败',
        },
      })
    }
  }

  private meter(id: string) {
    const { key } = this.store.latest(id)
    syncUsage(this.store, id, this.planning.open(key))
  }

  private resume(id: string) {
    if (this.blocked.has(id)) return
    this.assertNotIsolated(id)
    this.meter(id)
    if (this.store.progress.show(id).stage !== 'active') return
    const { key, approval } = this.store.latest(id)
    check(approval, 'UNCONFIRMED')
    const engine = this.planning.open(key)
    for (const n of this.store.progress.show(id).nodes) {
      if (n.branchStopped) continue
      const runId = n.runId ?? n.current
      if (
        n.kind === 'tool' &&
        n.phase === 'submitted' &&
        n.capability === 'verify.review' &&
        runId &&
        !this.active.has(runId)
      ) {
        const packet = dispatchAt(this.store.progress.events(id), n.id, runId)
        const expected = reviewBody(this.store, engine, approval, packet)
        const output = n.outputs.find((o) => o.runId === runId && o.version === n.version)
        const file = output?.artifacts[0]
        check(
          file &&
            output.artifacts.length === 1 &&
            file.path === n.id + '-review-' + runId + '.json' &&
            this.store.text(file.sha256) === expected &&
            !output.check,
          'REVIEW_REQUIRED',
        )
        this.store.progress.apply(id, 'verify-' + runId, {
          actor: 'system',
          command: { type: 'verify', nodeId: n.id, runId, ok: true, reason: '本机检查日志已写入并核验摘要' },
        })
        continue
      }
      if (n.kind !== 'ai' || !runId || this.active.has(runId)) continue
      const snapshot = engine.snapshot(runId)
      if (n.phase === 'submitted' && snapshot?.state === 'ready') {
        const record = this.store.call(runId)
        const output = n.outputs.find((o) => o.runId === runId && o.version === n.version)
        check(
          record &&
            digest(snapshot) === digest(record.snapshot) &&
            snapshot.approvalHash === digest(approval) &&
            snapshot.artifact &&
            snapshot.artifact.sha256 === output?.artifacts[0]?.sha256 &&
            this.store.text(snapshot.artifact.sha256) === snapshot.artifact.text,
          'REVIEW_REQUIRED',
        )
        this.verify(snapshot)
      }
      if (n.phase === 'unresolved' && snapshot?.state === 'failed' && !snapshot.retirement) {
        const packet = dispatchAt(this.store.progress.events(id), n.id, runId)
        check(
          engine.recover(toPlannerPacket(packet), approval, snapshot).action === 'manual',
          'REVIEW_REQUIRED',
        )
        this.store.archive(packet, snapshot, approval)
        // The run ended after recovery had frozen it. Core has no transition
        // from unresolved to failed: leave it held for a person.
        continue
      }
      if (n.phase !== 'unresolved' || snapshot?.state !== 'ready') continue
      if (engine.recover(snapshot.packet, approval, snapshot).action !== 'review') continue
      const record = this.store.call(runId)
      check(record, 'MISSING_BINDING')
      this.store.snapshot(record.packet, snapshot, true)
      this.submit(snapshot, true)
    }
    this.advance(id)
  }

  isBusy() {
    return (
      this.active.size > 0 ||
      this.checking.size > 0 ||
      this.edits.size > 0 ||
      this.judging.size > 0 ||
      this.writing.size > 0 ||
      this.comparing > 0
    )
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.planning.close()
    this.store.close()
  }

  info() {
    return {
      source: this.source,
      capabilities: this.capabilities(),
      hermesAvailable: this.aiConfigured,
      demos: structuredClone(demos),
    }
  }
  getSettings() {
    return this.store.settings()
  }
  updateSettings(meta: Settings & { requestId: string }) {
    check(
      meta && Object.keys(meta).every((k) => ['revision', 'requestId', 'autoCorrectionLimit'].includes(k)),
      'INVALID_SETTINGS',
    )
    const attempts = limit(meta.autoCorrectionLimit)
    check(Number.isSafeInteger(meta.revision) && meta.revision >= 0, 'STALE_REVISION')
    return this.write(meta, ['updateSettings'], () =>
      this.store.updateSettings(meta.requestId, meta.revision, attempts),
    )
  }

  previewCorrection(planId: string, meta: CorrectionInput) {
    this.assertNotIsolated(planId)
    const input = correctionInput(meta, false)
    const preview = this.store.progress.previewCorrection(planId, input)
    if (input.action !== 'stop' && hasUnscopedFiles(this.store.latest(planId).draft))
      return { ...preview, allowed: false, blockers: [...preview.blockers, 'MATERIAL_SCOPE_REQUIRED'] }
    const waiting = this.store.comparisons(planId).some((j) => preview.affectedNodeIds.includes(j.node))
    if (this.blocked.has(planId) || waiting || this.liveView(planId).needsReview) {
      return { ...preview, allowed: false, blockers: [...new Set([...preview.blockers, 'REVIEW_REQUIRED'])] }
    }
    return preview
  }
  correctBranch(planId: string, meta: CorrectionInput & { requestId: string }) {
    const input = correctionInput(meta, true)
    return this.write(meta, ['correctBranch', planId], () => {
      const preview = this.previewCorrection(planId, input)
      check(preview.allowed, preview.blockers[0] ?? 'BAD_CORRECTION')
      check(
        input.action === 'stop' || this.aiConfigured || this.store.demo(this.store.latest(planId).key),
        'HERMES_MISSING',
      )
      return this.commit(planId, { actor: 'user', command: { type: 'correctBranch', ...input } }, meta)
    })
  }

  capabilities() {
    return Object.entries(registry).map(([id, [kind, description]]) => ({
      id,
      kind,
      description,
      available: enabled.has(id) && (id !== 'ai.compose' || this.aiConfigured),
    }))
  }

  private timedModel(): Model {
    const ms = this.planningTimeoutMs
    if (!ms || ms <= 0) return this.model
    return async (prompt, format, tier) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const err = new Error('TIMEOUT') as Error & { code?: string }
          err.code = 'TIMEOUT'
          reject(err)
        }, ms)
      })
      try {
        return await Promise.race([this.model(prompt, format, tier), timeout])
      } finally {
        clearTimeout(timer)
      }
    }
  }

  private async write<T>(meta: Meta, payload: unknown[], fn: () => Promise<T> | T): Promise<T> {
    const id = meta.requestId
    const body = [payload, meta]
    const hash = digest(body)
    const busy = this.writing.get(id)
    if (busy) {
      check(hash === busy.hash, 'REQUEST_COLLISION')
      return busy.operation as Promise<T>
    }
    // A concurrent operation is recorded before calling into an async planner.
    const operation = Promise.resolve().then(async () => {
      const prior = this.store.begin(id, body)
      if (prior) {
        const unfinished = this.store.continuation(id)
        if (unfinished) {
          try {
            this.resume(unfinished)
            this.store.advanced(id)
          } catch {
            // The original receipt is durable. Resume only from a verified state, including after restart.
          }
        }
        return prior as T
      }
      try {
        const result = await fn()
        return result
      } catch (error) {
        if (!this.closed) this.store.settle(id)
        throw error
      }
    })
    this.writing.set(id, { hash, operation })
    try {
      return await operation
    } finally {
      this.writing.delete(id)
    }
  }

  private recoverDraft(requestId: string) {
    const job = this.store.draftJob(requestId)
    if (!job) return
    const draft = this.store.draftReceipt(requestId, job)
    if (!draft) return
    const prior = job.previous
    let previous: Saved | undefined
    if (prior) {
      this.editable(prior.planId)
      previous = this.store.latest(prior.planId)
      check(
        !previous.approval &&
          previous.key === prior.key &&
          digest(previous.draft) === prior.digest &&
          draft.id === prior.planId &&
          draft.revision === previous.draft.revision + (job.operation === 'revise' ? 1 : 0),
        'STALE_DRAFT',
      )
    } else
      check(draft.revision === 1 && draft.id && !this.store.progress.events(draft.id).length, 'STALE_DRAFT')
    if (job.autoCorrectionLimit !== undefined)
      check(draft.autoCorrectionLimit === job.autoCorrectionLimit, 'SCOPE_MISMATCH')
    verifyConstraintSource(draft, job.text, previous?.draft)
    this.saveDraft(draft, job.key, requestId, previous)
  }

  private buildReplanOptions(
    sourcePlanId: string,
    expectedRevision: number | undefined,
    requireRedraftStage: boolean,
    meta: Meta,
  ): PlanOptions {
    const events = this.store.progress.events(sourcePlanId)
    check(events.length > 0, 'UNKNOWN_PLAN')
    const inspection = this.store.progress.inspect(sourcePlanId)
    const currentRevision = inspection.ok ? inspection.view.revision : inspection.isolated.revision
    if (requireRedraftStage) {
      check(
        inspection.ok && inspection.view.stage === 'redraft' && expectedRevision === currentRevision,
        'STALE_REVISION',
      )
    } else if (expectedRevision !== undefined) {
      check(Number.isInteger(expectedRevision) && expectedRevision === currentRevision, 'STALE_REVISION')
    }
    // History summaries may collapse two sources with the same id and hash.
    // Use only the prefix which the core itself can fold. A rejected first
    // event is never authority for a goal, a filename or its verification flag.
    let prefix = events
    let source = inspection.ok ? inspection.view : undefined
    let originalsFromPrefix = source?.materials
    if (!inspection.ok) {
      let low = 0,
        high = events.length
      while (low < high) {
        const length = Math.ceil((low + high) / 2)
        try {
          const state = replay(events.slice(0, length))
          check(state.id === sourcePlanId, 'WRONG_PLAN')
          originalsFromPrefix = state.materials
          low = length
        } catch {
          high = length - 1
        }
      }
      check(low > 0, 'UNVERIFIABLE_HISTORY')
      prefix = events.slice(0, low)
    }
    const seedRes = copyReplanSeed(prefix, randomUUID())
    check(seedRes.ok, seedRes.ok ? '' : seedRes.reason)
    const seed = seedRes.seed

    // The portable seed deduplicates by id and digest. A full, valid replay also exposes
    // aliases and conflicting provenance. An isolated stream can supply only the
    // validated prefix selected by copyReplanSeed.
    const originals = (originalsFromPrefix ?? []).map((m) => ({
      ...m,
      source: m.source ?? 'history_material',
    }))
    const verifiableSeedMaterials = [...seed.materials, ...originals].map((m) => {
      const material = { ...m } as DraftMaterial
      if (m.source?.startsWith('verified_run:') && m.sha256 && material.verified === true) {
        try {
          material.content = this.store.text(m.sha256)
        } catch {
          // A portable history may contain the digest but no readable artifact body.
          material.verified = false
        }
      }
      return material
    })
    const dedupedSeedMaterials = mergeReplanMaterials(verifiableSeedMaterials, undefined)
    const materials = mergeReplanMaterials(verifiableSeedMaterials, meta.materials)
    const priorDecisions: Array<Omit<PriorDecisionRef, 'status'>> = (seed.fromSummary.decisions ?? []).map(
      (d) => ({
        nodeId: d.nodeId,
        question: (inspection.ok && inspection.view.nodes.find((n) => n.id === d.nodeId)?.title) || d.nodeId,
        answer: d.answer,
        scope: 'plan' as const,
        sourcePlanId,
      }),
    )

    return {
      origin: 'replan',
      fromPlanId: sourcePlanId,
      fromRevision: currentRevision,
      fromSummary: {
        planId: sourcePlanId,
        revision: currentRevision,
        name: seed.name,
        goal: seed.goal,
        ...(inspection.ok && inspection.view.feedback ? { feedback: inspection.view.feedback } : {}),
        materials: dedupedSeedMaterials,
        priorDecisions: priorDecisions.map((pd) => ({ ...pd, status: 'needs_review' as const })),
      },
      materials,
      priorDecisions,
      ...(meta.startAt !== undefined ? { startAt: meta.startAt } : {}),
      ...(meta.endAt !== undefined ? { endAt: meta.endAt } : {}),
      ...(meta.deadline !== undefined ? { deadline: meta.deadline } : {}),
      requestId: meta.requestId,
    }
  }

  plan(goal: string, meta: Meta) {
    assertNoForgedSource(meta)
    check(text(goal), this.simulation ? '请填写简短的模拟目标' : '请填写简短的目标')
    checkBudget(meta.budget)
    return this.write(meta, ['plan', goal], async () => {
      let planOptions: PlanOptions = {
        origin: 'new',
        // Retain an explicit warning but strip all client assertions of trust. Current
        // uploads can be cited only after confirmation and byte-for-byte verification.
        ...(meta.materials !== undefined && meta.fromPlanId === undefined && meta.planId === undefined
          ? { materials: activeUploads(meta.materials) }
          : {}),
        ...(meta.startAt !== undefined ? { startAt: meta.startAt } : {}),
        ...(meta.endAt !== undefined ? { endAt: meta.endAt } : {}),
        ...(meta.deadline !== undefined ? { deadline: meta.deadline } : {}),
        requestId: meta.requestId,
      }
      if (meta.fromPlanId !== undefined || meta.fromRevision !== undefined) {
        check(typeof meta.fromPlanId === 'string' && meta.fromPlanId.trim(), 'STALE_REVISION')
        planOptions = this.buildReplanOptions(meta.fromPlanId, meta.fromRevision, false, meta)
      } else if (meta.planId !== undefined || meta.revision !== undefined) {
        check(meta.planId && Number.isInteger(meta.revision), 'STALE_REVISION')
        planOptions = this.buildReplanOptions(meta.planId, meta.revision, true, meta)
      }

      const origin = meta.fromPlanId ?? meta.planId
      const inherited =
        origin && this.store.hasSavedPlan(origin) ? this.store.demo(this.store.latest(origin).key) : undefined
      const demo = meta.demoId ?? inherited
      if (meta.demoId !== undefined)
        check(!origin && demos.some((d) => d.id === meta.demoId && d.goal === goal), 'UNKNOWN_DEMO')
      check(this.aiConfigured || demo, 'HERMES_MISSING')
      const autoCorrectionLimit =
        meta.autoCorrectionLimit === undefined
          ? this.getSettings().autoCorrectionLimit
          : limit(meta.autoCorrectionLimit)
      planOptions.autoCorrectionLimit = autoCorrectionLimit
      planOptions.budget = withTokenLimit(meta.budget)
      const key = randomUUID()
      if (demo) this.store.bindDemo(key, demo)
      this.store.stageDraft(meta.requestId, { key, operation: 'plan', text: goal, autoCorrectionLimit })
      const scoped = this.planning.openScoped(key, this.timedModel())
      try {
        const trimmed = goal.trim()
        const d = await scoped.plan(
          this.simulation && !trimmed.startsWith('【模拟】') ? '【模拟】' + trimmed : trimmed,
          planOptions,
        )
        check(d.revision === 1 && d.id && !this.store.progress.events(d.id).length, 'STALE_DRAFT')
        check(d.autoCorrectionLimit === autoCorrectionLimit, 'SCOPE_MISMATCH')
        verifyConstraintSource(d, goal)
        return this.saveDraft(d, key, meta.requestId)
      } finally {
        scoped.close()
      }
    })
  }

  private saveDraft(d: Draft, key: string, requestId: string, previous?: Saved) {
    check(!this.closed, 'CLOSED')
    if (this.simulation || this.store.demo(key)) check(d.name.startsWith('【模拟】'), '模拟目标缺少标识')
    if (d.validation.canConfirm) graph(d)
    const reader = this.planning.openScoped(key, this.model)
    try {
      const candidate = reader.current()
      check(!candidate.approval && candidate.draft && digest(candidate.draft) === digest(d), 'STALE_DRAFT')
    } finally {
      reader.close()
    }
    this.store.atomic(() => {
      this.store.save(d, key, previous)
      this.store.finish(requestId, d)
    })
    return d
  }

  private editable(id: string) {
    const events = this.store.progress.events(id)
    if (!events.length) return
    const entry = this.store.progress.inspect(id)
    check(entry.ok, 'ISOLATED_PLAN')
    check(entry.view.ruleVersion === 'hive-v1', 'READ_ONLY_HISTORY')
    check(entry.view.stage === 'draft', 'STALE_DRAFT')
  }

  drafts() {
    return this.store.draftIds().flatMap((id) => {
      try {
        this.editable(id)
        const { draft, approval } = this.store.latest(id)
        return !approval && draft.ruleVersion === 'hive-v1' ? [draft] : []
      } catch {
        return []
      }
    })
  }

  revise(feedback: string, meta: Meta) {
    assertNoForgedSource(meta)
    const id = meta.planId
    check(
      id && (text(feedback) || (feedback === '' && meta.autoCorrectionLimit !== undefined)),
      '缺少计划或修改意见',
    )
    return this.write(meta, ['revise', feedback], () => this.edit(id, meta, feedback))
  }

  retryValidation(id: string, meta: Meta) {
    assertNoForgedSource(meta)
    check(text(id), 'UNKNOWN_PLAN')
    return this.write(meta, ['retryValidation', id], () => this.edit(id, meta))
  }

  private async edit(id: string, meta: Meta, feedback?: string) {
    checkBudget(meta.budget)
    this.editable(id)
    const previous = this.store.latest(id)
    const { draft, approval } = previous
    check(this.aiConfigured || this.store.demo(previous.key), 'HERMES_MISSING')
    check(meta.demoId === undefined, 'FORBIDDEN_SOURCE')
    if (feedback === undefined) check(meta.autoCorrectionLimit === undefined, 'BAD_CORRECTION_LIMIT')
    const autoCorrectionLimit =
      meta.autoCorrectionLimit === undefined ? draft.autoCorrectionLimit : limit(meta.autoCorrectionLimit)
    check(!approval && meta.revision === draft.revision && draft.ruleVersion === 'hive-v1', 'STALE_DRAFT')
    if (feedback === undefined) check(draft.validation.status === 'unavailable', 'REPAIR_LIMIT_REACHED')
    const key = this.store.fork(previous.key)
    this.store.stageDraft(meta.requestId, {
      key,
      operation: feedback === undefined ? 'retryValidation' : 'revise',
      text: feedback ?? draft.sourceGoal,
      ...(autoCorrectionLimit !== undefined ? { autoCorrectionLimit } : {}),
      previous: { planId: id, key: previous.key, digest: digest(draft) },
    })
    const scoped = this.planning.openScoped(key, this.timedModel())
    this.edits.set(id, key)
    try {
      const opts: ReviseOptions = {
        ...(meta.materials !== undefined
          ? { materials: activeUploads(meta.materials, draft.materials, this.store.disputedVersions(id)) }
          : {}),
        ...(meta.startAt !== undefined ? { startAt: meta.startAt } : {}),
        ...(meta.endAt !== undefined ? { endAt: meta.endAt } : {}),
        ...(meta.deadline !== undefined ? { deadline: meta.deadline } : {}),
        ...(meta.budget !== undefined ? { budget: meta.budget } : {}),
        requestId: meta.requestId,
      }
      if (meta.autoCorrectionLimit !== undefined) opts.autoCorrectionLimit = meta.autoCorrectionLimit
      const current = scoped.current()
      check(!current.approval && current.draft && digest(current.draft) === digest(draft), 'STALE_DRAFT')
      const retryValidation: (options: { requestId: string; revision: number }) => Promise<Draft> =
        scoped.retryValidation.bind(scoped)
      const next =
        feedback === undefined
          ? await retryValidation({ requestId: meta.requestId, revision: draft.revision })
          : await scoped.revise(feedback, opts)
      check(!this.closed && this.edits.get(id) === key, 'STALE_DRAFT')
      this.editable(id)
      const latest = this.store.latest(id)
      check(
        !latest.approval &&
          latest.key === previous.key &&
          latest.draft.revision === draft.revision &&
          next.id === id &&
          next.revision === draft.revision + (feedback === undefined ? 0 : 1),
        'STALE_DRAFT',
      )
      if (autoCorrectionLimit !== undefined)
        check(next.autoCorrectionLimit === autoCorrectionLimit, 'SCOPE_MISMATCH')
      verifyConstraintSource(next, feedback ?? draft.sourceGoal, draft)
      return this.saveDraft(next, key, meta.requestId, previous)
    } catch (error) {
      if (
        error instanceof Error &&
        ['STALE_DRAFT_RESPONSE', '草稿已变化', '草稿已确认'].includes(error.message)
      ) {
        throw Error('STALE_DRAFT')
      }
      throw error
    } finally {
      if (this.edits.get(id) === key) this.edits.delete(id)
      scoped.close()
    }
  }

  confirm(view: Draft, meta: Meta) {
    assertNoForgedSource(meta, view)
    return this.write(meta, ['confirm', view], () => {
      this.editable(view.id)
      const { key, draft, approval } = this.store.latest(view.id)
      check(this.aiConfigured || this.store.demo(key), 'HERMES_MISSING')
      check(meta.autoCorrectionLimit === undefined && meta.demoId === undefined, 'SCOPE_MISMATCH')
      check(!approval && digest(view) === digest(draft), 'STALE_DRAFT')
      check(
        draft.validation?.canConfirm === true,
        draft.validation?.errorCode === 'HARD_CONSTRAINT_REQUIRED'
          ? 'HARD_CONSTRAINT_REQUIRED'
          : 'VALIDATION_REQUIRED',
      )
      checkBudget(draft.budget)
      const plan = graph(draft)
      const candidate = this.store.fork(key)
      const scoped = this.planning.openScoped(candidate, this.model)
      let receipt: Approval
      try {
        receipt = scoped.confirm(view, { requestId: meta.requestId })
      } finally {
        scoped.close()
      }
      check(
        receipt.planId === draft.id &&
          receipt.revision === draft.revision &&
          receipt.approved === digest(draft) &&
          isDeepStrictEqual(receipt.authorization, draft.authorization) &&
          isDeepStrictEqual(receipt.deliverables, draft.deliverables) &&
          isDeepStrictEqual(normalizedBudget(receipt.budget), normalizedBudget(draft.budget)),
        'SCOPE_MISMATCH',
      )
      const progress = this.store.progress
      // A crash can leave only the create event. Replay each real intervening
      // draft in sequence, preserving explicit removal in the sparse revision protocol.
      const last = progress.events(draft.id).at(-1)
      if (last) {
        check(last.command.type === 'create' || last.command.type === 'reviseDraft', 'STALE_DRAFT')
        if (last.command.plan.draftRevision === draft.revision) {
          const expected = { ...plan, materials: plan.materials ?? [] }
          check(
            isDeepStrictEqual(
              { ...last.command.plan, materials: last.command.plan.materials ?? [] },
              expected,
            ),
            'SCOPE_MISMATCH',
          )
        }
      }
      let created = last
        ? progress.show(draft.id)
        : progress.apply(draft.id, 'create', { actor: 'chief', command: { type: 'create', plan } }).view
      check(
        created.stage === 'draft' && created.draftRevision && created.draftRevision <= draft.revision,
        'STALE_DRAFT',
      )
      for (let version = created.draftRevision + 1; version <= draft.revision; version++) {
        const step = version === draft.revision ? draft : this.store.revision(draft.id, version)
        check(step.id === draft.id && step.revision === version, 'INVALID_DRAFT_HISTORY')
        const next = version === draft.revision ? plan : historicalDraft(step)
        const update = { ...next, materials: next.materials ?? [] }
        created = progress.apply(draft.id, 'revise-' + version, {
          actor: 'chief',
          command: { type: 'reviseDraft', plan: update, baseDraftRevision: version - 1 },
        }).view
        check(created.draftRevision === version, 'STALE_DRAFT')
      }
      const card = created.cards.find((c) => c.kind === 'plan')
      check(card && created.stage === 'draft', 'MISSING_PLAN_CARD')
      check(
        created.draftRevision === draft.revision &&
          created.draftId === draft.id &&
          (plan.autoCorrectionLimit === undefined ||
            created.autoCorrectionLimit === plan.autoCorrectionLimit) &&
          isDeepStrictEqual(created.materials ?? [], plan.materials ?? []) &&
          isDeepStrictEqual(created.hardConstraints ?? [], plan.hardConstraints ?? []),
        'SCOPE_MISMATCH',
      )
      verifyMaterials(created, draft)
      const eventRequest = 'approve-' + meta.requestId
      this.store.stage(meta.requestId, {
        planId: draft.id,
        eventRequest,
        confirmation: { key: candidate, receipt },
      })
      progress.apply(draft.id, eventRequest, {
        actor: 'user',
        command: {
          type: 'decide',
          cardId: card.id,
          version: card.version,
          approve: true,
          draftId: draft.id,
          draftRevision: draft.revision,
          ...(plan.autoCorrectionLimit !== undefined
            ? { autoCorrectionLimit: plan.autoCorrectionLimit }
            : {}),
          deliverables: draft.deliverables as NonNullable<PlanInput['deliverables']>,
          budget: draft.budget as NonNullable<PlanInput['budget']>,
          authorization: draft.authorization,
        },
      })
      this.store.settle(meta.requestId)
      verifyMaterials(progress.show(draft.id), draft, receipt)
      this.advance(draft.id)
      this.store.advanced(meta.requestId)
      return receipt
    })
  }

  private bound(id: string, view: PlanView) {
    if (view.ruleVersion !== 'hive-v1' || !this.store.hasSavedPlan(id)) return false
    try {
      const { draft, approval, key } = this.store.latest(id)
      if (
        !approval ||
        draft.id !== id ||
        draft.ruleVersion !== 'hive-v1' ||
        view.draftId !== draft.id ||
        view.draftRevision !== draft.revision ||
        !/^[0-9a-f-]{36}$/.test(key) ||
        !existsSync(join(this.store.directory, 'planner-' + key + '.db'))
      )
        return false
      verifyMaterials(view, draft, approval)
      const live = this.planning.open(key).current()
      return Boolean(
        live.draft &&
        live.approval &&
        digest(live.draft) === approval.approved &&
        digest(live.approval) === digest(approval),
      )
    } catch {
      return false
    }
  }

  private assertNotIsolated(id: string) {
    const entry = this.store.progress.inspect(id)
    check(entry.ok, 'ISOLATED_PLAN')
    if (entry.view.ruleVersion === 'hive-v1' && this.store.hasSavedPlan(id)) this.store.latest(id)
    check(this.bound(id, entry.view), 'READ_ONLY_HISTORY')
  }

  // Only a confirmed dependency mapping can trigger an automatic research evaluation.
  private startJudgments(view: PlanView, draft: Draft, approval: Approval, key: string) {
    for (const task of view.nodes) {
      if (task.branchStopped) continue
      const refs = researchSources(draft.nodes.find((n) => n.id === task.id))
      if (!refs.length || !['waiting_external', 'waiting_human', 'done'].includes(task.phase)) continue
      const id = JSON.stringify([view.id, task.id])
      if (this.judging.has(id) || this.store.comparisons(view.id).some((j) => j.node === task.id)) continue
      const current = decisionState(view, task.id)
      let bundle: EvidenceBundle
      try {
        const engine = this.planning.open(key)
        bundle = researchBundle(
          view,
          task,
          draft,
          approval,
          engine,
          this.store,
          current.ev ? { activeVersion: current.ev } : undefined,
        )
        if (current.ev && current.ev !== bundle.evidenceVersion) {
          try {
            adoptedComparison(bundle, current.ev, draft, view)
            this.judgmentIssues.delete(id)
            continue
          } catch {
            // There may have been a genuine new run. Verify its own citations
            // before considering it as a new initial evaluation.
            bundle = researchBundle(view, task, draft, approval, engine, this.store)
          }
        }
      } catch (err) {
        this.judgmentIssues.set(id, err instanceof Error ? err.message : 'MISSING_EVIDENCE')
        continue
      }
      // After a later supplement or withdrawal the first source packet is still readable.
      // Replaying that earlier input would resurrect its question. Compare identities in the durable journal,
      // including after restart. A genuine replacement run has a new evidence digest.
      if (
        current.ev === bundle.evidenceVersion ||
        (current.ev &&
          this.store.progress
            .events(view.id)
            .some(
              (e) =>
                e.actor === 'system' &&
                e.command.type === 'updateEvidence' &&
                e.command.nodeId === task.id &&
                e.command.decision.evidenceVersion === bundle.evidenceVersion,
            ))
      )
        continue
      this.judgmentIssues.delete(id)
      this.judging.add(id)
      void this.evaluateJudgment(view.id, task.id, bundle)
        .then((result) => {
          this.judging.delete(id)
          if (!this.closed && result.action === 'stale_discarded') this.advance(view.id)
        })
        .catch((err) => {
          this.judging.delete(id)
          this.judgmentIssues.set(id, err instanceof Error ? err.message : 'MISSING_EVIDENCE')
        })
    }
  }

  async evaluateJudgment(planId: string, nodeId: string, input: EvidenceBundle) {
    return this.evaluateComparison(planId, nodeId, { input })
  }

  // Server-only. The reference selects an already approved material; neither
  // new bytes nor a verified flag are accepted from a client.
  async reviewResearchSupplement(planId: string, nodeId: string, reference: Supplement) {
    check(!this.store.comparisons(planId).some((j) => j.node === nodeId), 'REQUEST_IN_PROGRESS')
    this.assertNotIsolated(planId)
    const submitted = structuredClone(reference)
    this.comparing++
    const job: { ticket?: string } = {}
    try {
      const result = await this.evaluateComparison(planId, nodeId, { reference: submitted, job })
      if (
        result.action === 'stale_discarded' &&
        job.ticket &&
        this.store.comparisons(planId).some((j) => j.ticket === job.ticket)
      ) {
        const active = decisionState(this.store.progress.show(planId), nodeId)
        // The model's previous calculation was for an unanswered question. Keep the
        // verified facts but recompute with the actual user's answer and preferences.
        if (
          this.store.progress.show(planId).stage === 'active' &&
          active.node.decisionRecord?.actor === 'user' &&
          active.ev === submitted.evidenceVersion &&
          active.qv === submitted.questionVersion
        ) {
          return await this.evaluateComparison(planId, nodeId, { reference: submitted, job })
        }
      }
      return result
    } finally {
      this.comparing--
      if (job.ticket && !this.closed) {
        const active = decisionState(this.store.progress.show(planId), nodeId)
        if (
          this.store.progress.show(planId).stage === 'active' &&
          (active.node.decisionRecord?.actor !== 'user' || active.ev !== submitted.evidenceVersion)
        ) {
          this.store.endComparison(job.ticket)
          this.advance(planId)
        }
      }
    }
  }

  // Reconstruct the exact input from approved bytes on every read or retry.
  // Never accept an evidence bundle or model receipt in a browser request.
  private prepareComparison(planId: string, nodeId: string, source: ComparisonSource, continuation = false) {
    this.assertNotIsolated(planId)
    const input = 'input' in source ? source.input : undefined
    const reference = 'reference' in source ? source.reference : undefined
    if (input)
      check(
        input.planId === planId && input.nodeId === nodeId && text(input.evidenceVersion),
        'SOURCE_MISMATCH',
      )
    const { key, approval, draft } = this.store.latest(planId)
    check(approval, 'UNCONFIRMED')
    const view = this.store.progress.show(planId)
    check(view.stage === 'active' || (continuation && view.stage === 'tripped'), 'REVIEW_REQUIRED')
    const before = decisionState(view, nodeId)
    check(!before.node.branchStopped, 'REVIEW_REQUIRED')
    const engine = this.planning.open(key)
    const fromMaterials = researchSources(draft.nodes.find((n) => n.id === nodeId)).length > 0
    if (!fromMaterials) throw new ProgressError('BAD_DECISION')
    const gap = before.node.phase === 'waiting_external' && !before.card && !before.node.decision
    const answered = before.node.phase === 'done' && before.node.decisionRecord?.actor === 'user'
    if (reference) {
      const card = before.card
      const activeAnswer = before.node.decisionRecord
      const answeredFromCard =
        answered &&
        activeAnswer?.cardId === reference.cardId &&
        this.store.progress
          .events(planId)
          .some(
            (e) =>
              e.actor === 'user' &&
              e.command.type === 'decide' &&
              e.command.cardId === reference.cardId &&
              e.command.version === reference.version &&
              e.command.evidenceVersion === reference.evidenceVersion &&
              e.at === activeAnswer?.at,
          )
      check(
        before.qv === reference.questionVersion &&
          before.ev === reference.evidenceVersion &&
          (gap
            ? (continuation || reference.revision === view.revision) &&
              !reference.cardId &&
              !reference.version
            : (card?.id === reference.cardId && card?.version === reference.version && !!card) ||
              answeredFromCard),
        'STALE_QUESTION_VERSION',
      )
      check(
        !answered ||
          !view.nodes.some((n) => n.phase === 'running' && descendants(view.nodes, [nodeId]).has(n.id)),
        'REVIEW_REQUIRED',
      )
    }
    const context = reference
      ? gap
        ? { supplement: true as const }
        : before.ev
          ? { activeVersion: before.ev }
          : undefined
      : undefined
    const original = () => researchBundle(view, before.node, draft, approval, engine, this.store, context)
    const sourceBundle = original()
    const bundle = reference
      ? verifiedSupplement(reference.materialId, sourceBundle, draft, view)
      : sourceBundle
    if (reference && gap)
      check(isDeepStrictEqual(sourceBundle.priorities, bundle.priorities), 'INCOMPLETE_COMPARISON')
    if (input) check(bundle.evidenceVersion === input.evidenceVersion, 'STALE_EVIDENCE_VERSION')
    const consumed = this.store.progress
      .events(planId)
      .some(
        (e) =>
          e.actor === 'system' &&
          ((e.command.type === 'updateEvidence' &&
            e.command.nodeId === nodeId &&
            e.command.decision.evidenceVersion === bundle.evidenceVersion) ||
            (e.command.type === 'withdrawDecision' && e.command.evidenceVersion === bundle.evidenceVersion)),
      )
    check(!consumed, 'STALE_EVIDENCE_VERSION')
    let prior: ReturnType<typeof previousComparison> | undefined
    if (before.card?.decision) {
      prior = previousComparison(this.store, before, draft, () => sourceBundle)
      compareQuestion(prior, bundle)
    } else if (reference && answered && before.ev) {
      prior = adoptedFacts(sourceBundle, before.ev, draft, view)
      compareQuestion(prior, bundle)
    }
    if (before.node.requireUserDecision || before.node.decision?.requireUserDecision)
      bundle.requireUserDecision = true
    if (before.qv && before.ev && before.node.decision) {
      bundle.previousQuestion = {
        questionVersion: before.qv,
        evidenceVersion: before.ev,
        prompt: before.node.decision.prompt,
        status: before.card ? 'open' : before.node.withdrawal ? 'withdrawn' : 'answered',
        ...(prior
          ? { evidence: structuredClone(prior.evidence), priorities: structuredClone(prior.priorities) }
          : {}),
      }
    } else delete bundle.previousQuestion
    for (const p of view.preferences ?? []) {
      if (('active' in p && p.active === false) || ('supersededBy' in p && p.supersededBy) || !p.at) continue
      if (!bundle.knownPreferences.some((pref) => pref.id === p.id))
        bundle.knownPreferences.push({
          id: p.id,
          label: p.label,
          statement: p.condition ? JSON.stringify([p.label, p.condition]) : p.label,
          source: p.source === 'user_correction' ? 'user_correction' : 'user_reply',
          recordedAt: p.at,
          scope: 'plan',
        })
    }
    return {
      before,
      approval,
      draft,
      engine,
      bundle,
      reference,
      prior,
      answered,
      sourceBundle,
      context,
    }
  }

  private restoreInput(planId: string, job: ComparisonJob) {
    const ref = JSON.parse(job.reference) as Supplement | null
    const source: ComparisonSource = ref ? { reference: ref, job: { ticket: job.ticket } } : { initial: true }
    const { bundle, approval, draft, engine, before } = this.prepareComparison(planId, job.node, source, true)
    check(['waiting_external', 'waiting_human', 'done'].includes(before.node.phase), 'STALE_COMPARISON')
    const binding = this.store.comparisonBinding(job.ticket)
    check(
      bundle.evidenceVersion === job.target && (!binding || binding.approved === approval.approved),
      'STALE_COMPARISON',
    )
    // Only receipts issued after reserving this exact request are eligible.
    // A changed actual decision invalidates the old computation, not the new evidence.
    const matches: ComparisonReceipt[] = []
    if (binding?.expected === digest(bundle)) {
      for (const row of engine.callLog()) {
        if (
          row.phase !== 'judgment' ||
          row.nodeId !== job.node ||
          row.state !== 'ok' ||
          binding.earlier.has(row.id)
        )
          continue
        const value = engine.judgmentReceipt(row.id, bundle)
        if (value) matches.push(value)
      }
    }
    check(matches.length <= 1, 'AMBIGUOUS_RECEIPT')
    const names = new Set(bundle.evidence.map((e) => e.source))
    const files = draft.materials.filter(
      (m) =>
        m.verified !== false &&
        m.content &&
        (names.has(m.id ?? '') || names.has(m.sha256 ?? '') || (ref && m.id === ref.materialId)),
    )
    check(
      files.length &&
        files.every(
          (m) =>
            m.id?.trim() &&
            m.sha256 &&
            m.content &&
            createHash('sha256').update(m.content, 'utf8').digest('hex') === m.sha256,
        ),
      'MISSING_EVIDENCE',
    )
    const label = files.map((m) => m.name + ' · ' + m.id + ' · ' + m.sha256!.slice(0, 12)).join('，')
    return { source, bundle, label, receipt: matches[0] }
  }

  private interruptedComparisons(p: PlanView, needsReview: boolean) {
    return this.store
      .comparisons(p.id)
      .filter((job) => !this.liveComparisons.has(job.ticket))
      .map((job) => {
        const base = {
          nodeId: job.node,
          ticket: job.ticket,
          status: 'interrupted' as const,
          draftRevision: p.draftRevision,
          evidenceVersion: job.target,
        }
        try {
          const { receipt, label } = this.restoreInput(p.id, job)
          return {
            ...base,
            source: label,
            canResume:
              !receipt &&
              !needsReview &&
              p.stage === 'active' &&
              !this.blocked.has(p.id) &&
              (this.aiConfigured || !!this.store.demo(this.store.latest(p.id).key)),
            message: receipt
              ? '已找到本次比较回执，将在核实当前版本及预算后接续。'
              : '上次比较的结果未核回。请确认旧比较已停止，再次比较可能产生费用。',
          }
        } catch {
          return {
            ...base,
            source: '当前无法核实原始材料及版本',
            message: '请先核对原件、当前决定和生效范围。',
            canResume: false,
          }
        }
      })
  }

  // The grant and the ticket change are one transaction. An unknown network
  // response can be retrieved even if the process dies before the next call.
  resumeComparison(planId: string, meta: ResumeMeta) {
    check(
      meta &&
        Object.keys(meta).every((k) =>
          ['nodeId', 'ticket', 'requestId', 'confirmedStopped', 'revision'].includes(k),
        ),
      'FORBIDDEN',
    )
    const { nodeId, ticket: priorTicket, revision, requestId, confirmedStopped } = meta
    const intent = { nodeId, ticket: priorTicket, revision, requestId, confirmedStopped }
    return this.write(intent, ['resumeComparison', planId], () => {
      check(meta.confirmedStopped === true, 'STOP_CONFIRMATION_REQUIRED')
      this.assertNotIsolated(planId)
      this.meter(planId)
      const view = this.liveView(planId)
      check(view.revision === meta.revision, 'STALE_REVISION')
      check(view.stage !== 'tripped', 'BUDGET_REQUIRED')
      check(view.stage === 'active' && !view.needsReview, 'REVIEW_REQUIRED')
      check(this.aiConfigured || this.store.demo(this.store.latest(planId).key), 'HERMES_MISSING')
      const old = this.store
        .comparisons(planId)
        .find((j) => j.node === meta.nodeId && j.ticket === meta.ticket)
      check(old, 'STALE_COMPARISON')
      check(!this.liveComparisons.has(old.ticket), 'REQUEST_IN_PROGRESS')
      let recovered
      try {
        recovered = this.restoreInput(planId, old)
      } catch (e) {
        if (e instanceof Error && /^STALE_/.test(e.message)) throw Error('STALE_COMPARISON')
        throw Error('MISSING_EVIDENCE')
      }
      check(!recovered.receipt, 'STALE_COMPARISON')
      const result = {
        planId,
        nodeId: old.node,
        ticket: old.ticket,
        requestId: meta.requestId,
        revision: view.revision,
      }
      const ticket = this.store.atomic(() => {
        const next = this.store.beginComparison(planId, old.node, old.target, JSON.parse(old.reference))
        this.store.finish(meta.requestId, result)
        return next
      })
      this.resumeEvaluation(planId, old.node, ticket, recovered.source)
      return result
    })
  }

  private resumeEvaluation(
    plan: string,
    node: string,
    ticket: string,
    source: ComparisonSource,
    receipt?: ComparisonReceipt,
  ) {
    if ('job' in source) source.job.ticket = ticket
    this.comparing++
    void this.evaluateComparison(plan, node, source, { ticket, receipt })
      .catch(() => {
        if (receipt) this.rejectedReceipts.add(ticket)
      })
      .finally(() => {
        this.comparing--
      })
  }

  private recoverComparisons(planId: string) {
    for (const job of this.store.comparisons(planId)) {
      if (this.liveComparisons.has(job.ticket) || this.rejectedReceipts.has(job.ticket)) continue
      try {
        const saved = this.restoreInput(planId, job)
        if (saved.receipt) this.resumeEvaluation(planId, job.node, job.ticket, saved.source, saved.receipt)
      } catch {
        // Missing or superseded sources remain visible without authorizing a call.
      }
    }
  }

  private async evaluateComparison(
    planId: string,
    nodeId: string,
    source: ComparisonSource,
    recovery?: { ticket: string; receipt: ComparisonReceipt | undefined },
  ) {
    this.assertNotIsolated(planId)
    this.meter(planId)
    check(this.store.progress.show(planId).stage === 'active', 'BUDGET_REQUIRED')
    check(!this.liveView(planId).needsReview, 'REVIEW_REQUIRED')
    const prepared = this.prepareComparison(planId, nodeId, source, !!recovery)
    const { before, approval, draft, engine, bundle, reference, prior, answered, sourceBundle, context } =
      prepared
    let ticket = recovery?.ticket ?? ('job' in source ? source.job.ticket : undefined)
    const existing = this.store.comparisons(planId).find((j) => j.node === nodeId)
    check(
      !existing || (ticket === existing.ticket && !this.liveComparisons.has(existing.ticket)),
      'REQUEST_IN_PROGRESS',
    )
    if (!ticket)
      ticket = this.store.beginComparison(planId, nodeId, bundle.evidenceVersion, reference ?? null)
    if ('job' in source) source.job.ticket = ticket
    if (!recovery?.receipt)
      this.store.bindComparison(
        ticket,
        approval.approved,
        digest(bundle),
        engine
          .callLog()
          .filter((x) => x.phase === 'judgment')
          .map((x) => x.id),
      )
    this.liveComparisons.add(ticket)
    try {
      const outcome =
        recovery?.receipt ??
        (await engine.evaluateJudgment(bundle).finally(() => {
          if (!this.closed) this.meter(planId)
        }))
      check(!this.closed, 'CLOSED')
      const after = this.store.progress.show(planId)
      const current = decisionState(after, nodeId)
      const stale = () => ({ outcome, action: 'stale_discarded' as const, view: this.show(planId) })
      if (
        after.stage !== 'active' ||
        current.node.branchStopped ||
        !this.store.comparisons(planId).some((j) => j.ticket === ticket) ||
        current.inputs !== before.inputs ||
        current.ev !== before.ev ||
        current.qv !== before.qv ||
        current.node.phase !== before.node.phase ||
        current.ev === bundle.evidenceVersion ||
        this.liveView(planId).needsReview
      )
        return stale()
      const rechecked = researchBundle(after, current.node, draft, approval, engine, this.store, context)
      if (rechecked.evidenceVersion !== sourceBundle.evidenceVersion) return stale()
      const spec = outcomeToDecisionSpec(bundle, outcome, after, nodeId)
      if (bundle.requireUserDecision) spec.requireUserDecision = true
      const reason = outcome.withdrawal?.reason ?? spec.basis.summary
      const card = current.card
      if (prior) {
        const originalAgain = answered
          ? adoptedFacts(rechecked, current.ev!, draft, after)
          : previousComparison(this.store, current, draft, () => rechecked)
        check(isDeepStrictEqual(originalAgain, prior), 'ORIGINAL_EVIDENCE_UNAVAILABLE')
        compareQuestion(originalAgain, bundle)
        check(
          !spec.basis.gap &&
            !spec.basis.conflict &&
            prior.priorities.every((p) =>
              spec.profiles?.some((old) => old.id === p.id && old.label === p.label),
            ),
          'INCOMPLETE_COMPARISON',
        )
      }
      if (answered && reference) {
        const old = current.node.decisionRecord!
        const result = evaluateDecision(
          spec,
          after.hardConstraints,
          after.preferences,
          current.node.requireUserDecision,
        )
        const previous = spec.options.find((opt) => opt.id === old.selectedOptionId)
        // Never attribute a different winner to the person who supplied the old answer.
        // An already written dependent also needs a new version before it can be signed.
        const branch = descendants(after.nodes, [nodeId])
        if (
          !previous ||
          (old.condition && !satisfiesConstraint(previous, old.condition)) ||
          (result.winnerOptionId && result.winnerOptionId !== old.selectedOptionId) ||
          after.nodes.some((n) => n.id !== nodeId && branch.has(n.id) && n.current)
        ) {
          spec.requireUserDecision = true
          spec.prompt = '依据已改变，请重新核对本次选择。' + spec.prompt
        }
      }
      this.judgmentIssues.delete(JSON.stringify([planId, nodeId]))
      if (outcome.kind === 'withdraw_question' && card?.decision) {
        const result = this.withdrawDecision(
          planId,
          {
            cardId: card.id,
            version: card.version,
            questionVersion: card.decision.questionVersion,
            expectedEvidenceVersion: card.decision.evidenceVersion,
            evidenceVersion: bundle.evidenceVersion,
            reason,
            recommendation: outcome.recommendedLabel ?? spec.recommendation ?? reason,
            ...(spec.recommendedOptionId && { recommendedOptionId: spec.recommendedOptionId }),
            basis: spec.basis,
            decision: spec,
          },
          evaluated,
        )
        return { outcome, action: 'withdrawn' as const, ...result }
      }
      const result = this.updateEvidence(
        planId,
        nodeId,
        spec,
        reason,
        {
          expectedRevision: after.revision,
          expectedPhase: current.node.phase,
          ...(current.qv !== undefined && { expectedQuestionVersion: current.qv }),
          ...(current.ev !== undefined && { expectedEvidenceVersion: current.ev }),
        },
        evaluated,
      )
      rememberIssuedQuestion(this.store, this.store.progress.show(planId), nodeId, bundle, result.eventId)
      return { outcome, action: 'updated' as const, ...result }
    } finally {
      this.liveComparisons.delete(ticket)
    }
  }

  updateEvidence(
    planId: string,
    nodeId: string,
    decision: DecisionSpec,
    reason?: string,
    expected?: {
      expectedRevision?: number
      expectedQuestionVersion?: number
      expectedEvidenceVersion?: string
      expectedPhase?: string
    },
    origin?: typeof evaluated,
  ) {
    this.assertNotIsolated(planId)
    const view = this.store.progress.show(planId)
    check(!this.liveView(planId).needsReview, 'REVIEW_REQUIRED')
    const state = decisionState(view, nodeId)
    if (expected?.expectedRevision !== undefined)
      check(expected.expectedRevision === view.revision, 'STALE_REVISION')
    check(!researchSources(state.node).length || origin === evaluated, 'UNVERIFIED_COMPARISON')
    const qv = expected?.expectedQuestionVersion ?? state.qv
    const ev = expected?.expectedEvidenceVersion ?? state.ev
    const req = {
      actor: 'system',
      command: {
        type: 'updateEvidence',
        nodeId,
        decision,
        ...(reason !== undefined && { reason }),
        expectedRevision: expected?.expectedRevision ?? view.revision,
        expectedPhase: expected?.expectedPhase ?? state.node.phase,
        ...(qv !== undefined && { expectedQuestionVersion: qv }),
        ...(ev !== undefined && { expectedEvidenceVersion: ev }),
      },
    } as Request
    const res = this.store.progress.apply(planId, 'sys-ev-' + randomUUID(), req)
    this.advance(planId)
    return { eventId: res.eventId, revision: res.view.revision, view: this.show(planId) }
  }

  withdrawDecision(
    planId: string,
    params: {
      cardId: string
      version: number
      questionVersion: number
      expectedEvidenceVersion?: string
      evidenceVersion: string
      reason: string
      recommendation: string
      recommendedOptionId?: string
      basis: DecisionBasis
      decision: DecisionSpec
    },
    origin?: typeof evaluated,
  ) {
    this.assertNotIsolated(planId)
    const view = this.liveView(planId)
    check(!view.needsReview, 'REVIEW_REQUIRED')
    const current = view.cards.find((c) => c.id === params.cardId && c.version === params.version)
    if (current)
      check(
        !researchSources(view.nodes.find((n) => n.id === current.nodeId)).length || origin === evaluated,
        'UNVERIFIED_COMPARISON',
      )
    const expected = params.expectedEvidenceVersion ?? current?.decision?.evidenceVersion
    check(
      params.decision &&
        params.decision.evidenceVersion === params.evidenceVersion &&
        Array.isArray(params.decision.profiles) &&
        params.decision.profiles.length > 0 &&
        params.decision.options.every((o) => o.ranks && Object.keys(o.ranks).length > 0),
      'WITHDRAWAL_NOT_ALLOWED',
    )
    const res = this.store.progress.apply(planId, 'sys-withdraw-' + randomUUID(), {
      actor: 'system',
      command: {
        type: 'withdrawDecision',
        ...params,
        ...(expected !== undefined && { expectedEvidenceVersion: expected }),
      },
    })
    this.advance(planId)
    return { eventId: res.eventId, revision: res.view.revision, view: this.show(planId) }
  }

  propose(id: string, request: Decision, meta: Meta) {
    assertNoForgedSource(meta)
    return this.write(meta, ['propose', id, request], () => {
      this.assertNotIsolated(id)
      assertUserRequest(request)
      const view = this.liveView(id)
      const c = request.command
      check(
        request.actor === 'user' && c.type === 'propose' && text(c.reason) && Array.isArray(c.changes),
        'FORBIDDEN',
      )
      check(
        view.revision === meta.revision && c.revision === view.revision && !view.needsReview,
        'STALE_REVISION',
      )
      for (const change of c.changes) {
        const n = view.nodes.find((n) => n.id === change.nodeId)
        check(
          n?.kind === 'ai' &&
            ['pending', 'ready'].includes(n.phase) &&
            !n.runs.length &&
            text(change.instruction),
          '仅支持未开始的文本任务，运行中无法安全暂停',
        )
      }
      return this.commit(id, request, meta)
    })
  }

  done(id: string, request: Decision, meta: Meta) {
    assertNoForgedSource(meta)
    return this.write(meta, ['done', id, request], () => {
      this.assertNotIsolated(id)
      assertUserRequest(request)
      const view = this.liveView(id)
      check(view.revision === meta.revision && !view.needsReview, 'STALE_REVISION')
      const c = request.command
      check(
        request.actor === 'user' &&
          c.type === 'done' &&
          text(c.note) &&
          Object.keys(c).every((k) => Object.hasOwn(ALLOWED_DONE_KEYS, k)),
        'FORBIDDEN',
      )
      const todo = view.nodes.find((n) => n.id === c.nodeId)
      check(
        todo?.kind === 'user' && todo.phase === 'waiting_user' && todo.version === c.version,
        'STALE_TODO',
      )
      return this.commit(id, request, meta)
    })
  }

  private commit(
    id: string,
    request: Decision,
    meta: Meta,
    context?: TrustedApplyContext,
    attestation?: Attestation,
  ) {
    this.store.stage(meta.requestId, {
      planId: id,
      eventRequest: 'user-' + meta.requestId,
      ...(attestation && { attestation }),
    })
    const applyFn = this.store.progress.apply as ApplyWithContext
    const result = context
      ? applyFn.call(this.store.progress, id, 'user-' + meta.requestId, request, context)
      : this.store.progress.apply(id, 'user-' + meta.requestId, request)
    this.store.settle(meta.requestId)
    if (request.command.type === 'decide' && (request.command.extend || request.command.extraRounds)) {
      this.resume(id)
    } else this.advance(id)
    this.store.advanced(meta.requestId)
    return {
      requestId: meta.requestId,
      planId: id,
      revision: result.view.revision,
      eventId: result.eventId,
    }
  }

  correctDecision(id: string, request: Decision, meta: Meta) {
    assertNoForgedSource(meta)
    return this.write(meta, ['correctDecision', id, request], () => {
      this.assertNotIsolated(id)
      assertUserRequest(request)
      const view = this.liveView(id)
      check(view.revision === meta.revision && !view.needsReview, 'STALE_REVISION')
      const c = request.command
      check(
        request.actor === 'user' &&
          c.type === 'correctDecision' &&
          typeof c.nodeId === 'string' &&
          c.nodeId.trim() &&
          text(c.note) &&
          Object.keys(c).every((k) => Object.hasOwn(ALLOWED_CORRECT_KEYS, k)),
        'BAD_DECISION',
      )
      const qv = c.questionVersion ?? meta.questionVersion
      const ev = c.evidenceVersion ?? meta.evidenceVersion
      check(Number.isInteger(qv) && typeof ev === 'string' && ev.trim(), 'DECISION_VERSION_REQUIRED')
      check(
        (c.evidenceVersion === undefined ||
          meta.evidenceVersion === undefined ||
          c.evidenceVersion === meta.evidenceVersion) &&
          (c.questionVersion === undefined ||
            meta.questionVersion === undefined ||
            c.questionVersion === meta.questionVersion),
        'BAD_DECISION',
      )
      check(
        c.condition === undefined ||
          meta.condition === undefined ||
          isDeepStrictEqual(c.condition, meta.condition),
        'BAD_DECISION',
      )
      if (c.condition !== undefined) validateCondition(c.condition)
      const condition = c.condition ?? meta.condition
      if (meta.condition !== undefined) validateCondition(meta.condition)
      const node = view.nodes.find((n) => n.id === c.nodeId)
      if (researchSources(this.store.latest(id).draft.nodes.find((n) => n.id === c.nodeId)).length) {
        check(node?.decision, 'STALE_EVIDENCE_VERSION')
        requireSelection(node.decision, c.note, view.hardConstraints ?? [], condition)
      }
      const command = {
        type: 'correctDecision' as const,
        revision: meta.revision,
        nodeId: c.nodeId,
        questionVersion: qv,
        evidenceVersion: ev,
        note: c.note,
        ...(condition ? { condition } : {}),
      }
      return this.commit(id, { actor: 'user', command }, meta)
    })
  }

  decide(id: string, request: Decision, meta: Meta) {
    assertNoForgedSource(meta)
    return this.write(meta, ['decide', id, request], () => {
      this.assertNotIsolated(id)
      assertUserRequest(request)
      const view = this.liveView(id)
      const c = request.command
      check(request.actor === 'user' && c.type === 'decide', 'FORBIDDEN')
      check(
        typeof c.approve === 'boolean' &&
          (c.note === undefined || text(c.note)) &&
          (c.targets === undefined || (!c.approve && Array.isArray(c.targets))) &&
          Object.keys(c).every((k) => Object.hasOwn(ALLOWED_DECIDE_KEYS, k)),
        'BAD_DECISION',
      )

      const withdrawn =
        view.withdrawals?.findLast(
          (w) => w.cardId === c.cardId && 'cardVersion' in w && w.cardVersion === c.version,
        ) ?? view.withdrawals?.findLast((w) => w.cardId === c.cardId)
      if (withdrawn && !view.cards.some((k) => k.id === c.cardId && k.version === c.version)) {
        check(c.approve && !view.needsReview, 'STALE_CARD')
        check(
          Number.isInteger(meta.questionVersion) && text(meta.evidenceVersion),
          'DECISION_VERSION_REQUIRED',
        )
        check(meta.questionVersion === withdrawn.questionVersion, 'STALE_QUESTION_VERSION')
        check('cardVersion' in withdrawn && c.version === withdrawn.cardVersion, 'STALE_CARD')
        const withdrawalEvent = this.store.progress
          .events(id)
          .findLast(
            (e) =>
              e.command.type === 'withdrawDecision' &&
              e.command.cardId === c.cardId &&
              e.command.version === c.version &&
              e.command.questionVersion === meta.questionVersion,
          )
        if (withdrawalEvent?.command.type === 'withdrawDecision') {
          check(
            withdrawalEvent.command.expectedEvidenceVersion === meta.evidenceVersion,
            'STALE_EVIDENCE_VERSION',
          )
        }
        throw new ProgressError('QUESTION_WITHDRAWN', withdrawn.reason, {
          withdrawal: structuredClone(withdrawn),
        })
      }

      check(view.revision === meta.revision, 'STALE_REVISION')
      const card = view.cards.find((k) => k.id === c.cardId && k.version === c.version)
      check(card, 'STALE_CARD')
      if (c.approve && ['failure', 'budget', 'recovery'].includes(card.kind))
        check(!hasUnscopedFiles(this.store.latest(id).draft), 'MATERIAL_SCOPE_REQUIRED')
      check(Object.hasOwn(SUPPORTED_CARD_KINDS, card.kind), '此类卡片暂未接通')
      check(
        !view.needsReview || card.kind === 'recovery' || card.kind === 'budget',
        '存在未决执行，请先人工核对',
      )
      if (card.kind === 'budget' && c.approve) {
        const extra = c.extraRounds
        const values = Object.entries(c.extend ?? {})
        check(
          (extra === undefined || (Number.isSafeInteger(extra) && extra > 0)) &&
            (values.length > 0 || extra !== undefined) &&
            values.every(
              ([k, v]) =>
                ['tokens', 'usd', 'activeMinutes'].includes(k) &&
                typeof v === 'number' &&
                Number.isFinite(v) &&
                v > 0,
            ),
          'BAD_BUDGET',
        )
      } else check(!('extend' in c || 'extraRounds' in c), 'BAD_BUDGET')

      if (card.kind === 'signoff' && c.approve) {
        validatePreview(card.manifest, 'previewed' in c ? c.previewed : undefined, (sha) =>
          this.store.text(sha),
        )
      } else check(!('previewed' in c), 'UNEXPECTED_PREVIEW')

      let coreRequest: Decision = request
      let trustedContext: TrustedApplyContext | undefined
      let attestation: Attestation | undefined

      if (meta.condition !== undefined) {
        check(card.kind === 'decision' && card.decision && c.approve, 'BAD_DECISION')
        validateCondition(meta.condition)
      }
      // Versioned preference decision card vs plain R4 decision card
      if (card.kind === 'decision' && c.approve) {
        const { key, approval, draft } = this.store.latest(id)
        const spec = draft.nodes.find((n) => n.id === card.nodeId)
        if (researchSources(spec).length) {
          check(approval && card.decision && card.nodeId, 'REVIEW_REQUIRED')
          const state = this.store.progress.show(id)
          const current = decisionState(state, card.nodeId)
          check(current.ev && meta.evidenceVersion === current.ev, 'STALE_EVIDENCE_VERSION')
          const latest = researchBundle(
            state,
            current.node,
            draft,
            approval,
            this.planning.open(key),
            this.store,
            { activeVersion: current.ev },
          )
          const adopted = adoptedComparison(latest, current.ev, draft, state)
          const bound = previousComparison(this.store, current, draft, () => latest)
          check(
            isDeepStrictEqual(adopted.evidence, bound.evidence) &&
              isDeepStrictEqual(adopted.priorities, bound.priorities) &&
              isDeepStrictEqual(adopted.options, bound.options),
            'STALE_EVIDENCE_VERSION',
          )
          check(text(c.note), 'INVALID_CHOICE')
          requireSelection(card.decision, c.note!, state.hardConstraints ?? [], meta.condition)
        }
        if (card.decision) {
          check(
            Number.isInteger(meta.questionVersion) &&
              typeof meta.evidenceVersion === 'string' &&
              meta.evidenceVersion.trim(),
            'DECISION_VERSION_REQUIRED',
          )
          check(text(c.note), 'INVALID_CHOICE')
          coreRequest = {
            actor: 'user',
            command: {
              ...c,
              questionVersion: meta.questionVersion!,
              evidenceVersion: meta.evidenceVersion!,
              ...(meta.condition ? { condition: meta.condition } : {}),
            },
          }
        } else {
          const node = view.nodes.find((n) => n.id === card.nodeId)
          check(node?.kind === 'decision' && c.note && node.choices.includes(c.note), 'INVALID_CHOICE')
        }
      }

      if (card.kind === 'recovery' || card.kind === 'failure') {
        const task = view.nodes.find((n) => n.id === card.nodeId)
        check(task?.kind === 'ai' && card.runId && task.runs.at(-1)?.id === card.runId, 'STALE_RUN')
        if (card.kind === 'recovery')
          check(card.recovery && card.recoveryEvidence && !card.recoveryError, 'REVIEW_REQUIRED')
        if (c.approve) {
          check(this.aiConfigured || this.store.demo(this.store.latest(id).key), 'HERMES_MISSING')
          if (card.kind === 'recovery') {
            const r = card.recovery
            check(
              r && card.recoveryEvidence && !r.runIds.some((run) => this.active.has(run)),
              'REVIEW_REQUIRED',
            )
            // Collect ONE trusted snapshot set from planner SQLite and use the exact same set
            // for auditRecovery verification AND Progress.apply(..., { recoverySnapshots }).
            const engine = this.planning.open(this.store.latest(id).key)
            const recoverySnapshots = collectRecoverySnapshots(engine, task)
            const audit = this.store.progress.auditRecovery(id, task.id, recoverySnapshots)
            check(
              audit.ok &&
                !audit.frozen &&
                audit.evidence &&
                audit.oldRunId === r.oldRunId &&
                isDeepStrictEqual(audit.requiredRunIds, r.runIds) &&
                audit.evidence.evidenceDigest === card.recoveryEvidence.evidenceDigest,
              'REVIEW_REQUIRED',
            )
            // Verify user's previewed evidenceDigest strictly against trusted snapshot audit;
            // NEVER recompute or overwrite what the user saw.
            check(
              typeof meta.evidenceDigest === 'string' &&
                /^[a-f0-9]{64}$/i.test(meta.evidenceDigest) &&
                meta.evidenceDigest === audit.evidence.evidenceDigest &&
                isDeepStrictEqual(audit.evidence, card.recoveryEvidence),
              'REVIEW_REQUIRED',
            )
            check(
              meta.confirmedStopped === true &&
                meta.oldRunId === r.oldRunId &&
                isDeepStrictEqual(meta.stoppedRunIds, r.runIds),
              'STOP_CONFIRMATION_REQUIRED',
            )
            const verifiedDigest = meta.evidenceDigest
            attestation = {
              ...r,
              planId: id,
              nodeId: task.id,
              version: task.version,
              revision: view.revision,
              cardId: card.id,
              cardVersion: card.version,
              evidenceDigest: verifiedDigest,
            }
            trustedContext = { recoverySnapshots }
            coreRequest = {
              actor: 'user',
              command: {
                ...c,
                confirmedStopped: true,
                oldRunId: r.oldRunId,
                stoppedRunIds: [...r.runIds],
                evidenceDigest: verifiedDigest,
              },
            }
          } else {
            const engine = this.planning.open(this.store.latest(id).key)
            const snapshot = engine.snapshot(card.runId)
            check(
              snapshot?.state === 'failed' ||
                (!snapshot && this.cancelledBeforeStart(id, task.id, card.runId)) ||
                (!snapshot &&
                  task.feedback === 'REGISTRATION_FAILED' &&
                  !this.store.call(card.runId) &&
                  !this.store.inFlight(this.store.latest(id).key, task.id)),
              'REVIEW_REQUIRED',
            )
          }
        }
      }
      return this.commit(id, coreRequest, meta, trustedContext, attestation)
    })
  }

  private unresolved(n: Task, approval: Approval, key: string) {
    if (n.phase === 'ready') {
      try {
        this.retryFor(n, approval, key)
      } catch {
        return true
      }
    }
    const last = n.runs.at(-1)
    return (
      (n.phase === 'submitted' && !this.checking.has(n.current ?? '')) ||
      n.phase === 'unresolved' ||
      (n.phase === 'running' && (!last || !this.active.has(last.id)))
    )
  }

  // Use the core's grouping. A disconnected run is an unresolved receipt, not active work.
  private liveView(id: string) {
    const { key, draft, approval } = this.store.latest(id)
    check(approval, 'UNCONFIRMED')
    const p = this.store.progress.show(id)
    const unresolved = new Set<string>()
    const events = this.store.progress.events(id)
    const nodes = p.nodes.map((n) => {
      const spec = draft.nodes.find((x) => x.id === n.id)!
      const needsReview =
        !(p.stage === 'tripped' && n.phase === 'submitted') && this.unresolved(n, approval, key)
      const research = researchSources(spec).length > 0
      const issue = this.judgmentIssues.get(JSON.stringify([id, n.id]))
      const checking =
        !n.branchStopped && research && !n.decision && ['waiting_external', 'waiting_human'].includes(n.phase)
      if (needsReview) unresolved.add(n.id)
      const outputs = n.outputs.map((o) => {
        if (n.kind === 'tool' && spec.capability === 'verify.review') {
          const packet = dispatchAt(events, n.id, o.runId)
          const file = o.artifacts[0]
          check(o.version === packet.version && file && o.artifacts.length === 1, 'INVALID_CHECK')
          const bodyText = this.store.text(file.sha256)
          check(
            bodyText === reviewBody(this.store, this.planning.open(key), approval, packet),
            'INVALID_CHECK',
          )
          return { ...o, artifacts: [{ ...file, text: bodyText }] }
        }
        const record = this.store.call(o.runId)
        check(
          record &&
            record.binding.approved === approval.approved &&
            record.packet.planId === id &&
            record.packet.version === o.version &&
            record.packet.nodeId === n.id,
          'INVALID_RUN',
        )
        // recover() is for live or unresolved packets. Completed outputs
        // must match both durable mirrors and their immutable bytes.
        const saved = this.planning.open(key).snapshot(o.runId)
        check(
          saved?.state === 'ready' &&
            digest(saved) === digest(record.snapshot) &&
            saved.approvalHash === digest(approval) &&
            saved.packetHash === digest(record.packet) &&
            o.artifacts.length === 1 &&
            saved.artifact?.sha256 === o.artifacts[0]?.sha256,
          'INVALID_RESULT',
        )
        return {
          ...o,
          artifacts: o.artifacts.map((a) => ({ ...a, text: this.store.text(a.sha256) })),
        }
      })
      return {
        ...n,
        outputs,
        minutes: spec.minutes,
        choices: checking ? [] : spec.choices,
        ...(checking && {
          blocker: issue ? '调研依据不足或冲突，待补证' : '正在核对调研依据',
          researchError: issue,
        }),
        capability: spec.capability,
        needsReview,
        ...(needsReview && { status: 'waiting' as const, blocker: '执行状态待人工核对，未自动重跑' }),
        ...(n.phase === 'failed' && !n.branchStopped && { blocker: n.feedback }),
        executions: n.runs.map((run, index) => {
          const saved = this.store.call(run.id)
          const actual = this.planning.open(key).snapshot(run.id)
          const bound = saved?.packet ?? dispatchAt(events, n.id, run.id)
          const report = n.kind === 'tool' ? outputs.find((o) => o.runId === run.id) : undefined
          return {
            ...run,
            call: report ? { kind: 'verify.review', id: run.id } : actual?.call,
            binding: saved?.binding,
            approvalCardId: bound.approvalCardId,
            instruction: bound.instruction,
            modelTier: bound.modelTier,
            feedback: bound.feedback,
            inputDigest: bound.inputDigest,
            ...(materialRefs(bound) !== undefined && { materialRefs: materialRefs(bound) }),
            inputs: bound.inputs,
            state: report?.check?.ok ? 'ready' : actual?.state,
            snapshotAvailable: !!actual || !!report?.check?.ok,
            retirement: actual?.retirement,
            artifact: actual?.artifact && { sha256: actual.artifact.sha256 },
            reconciliation: reconciliation(events, n, index, actual, this.store, approval, (rid) =>
              dispatchAt(events, n.id, rid),
            ),
          }
        }),
      }
    })
    const strategies = p.strategies
      .map((g) => ({ ...g, targets: g.targets.filter((t) => !unresolved.has(t.id)) }))
      .filter((g) => g.targets.length)
    const missingScope =
      p.stage === 'active' &&
      hasUnscopedFiles(draft) &&
      (p.dispatchable.length > 0 ||
        p.nodes.some((n) => !n.branchStopped && n.phase === 'ready') ||
        p.nodes.some(
          (n) => !n.branchStopped && n.phase === 'waiting_external' && researchSources(n).length > 0,
        ))
    const needsReview = missingScope || !!unresolved.size || p.stage === 'draft' || this.blocked.has(id)
    const demoId = this.store.demo(key)
    const unavailable = !this.aiConfigured && !demoId && p.dispatchable.length > 0
    const cards: ReviewCard[] = p.cards
      .filter((card) => card.kind !== 'recovery' || !this.blocked.has(id))
      .filter(
        (card) =>
          card.kind !== 'decision' ||
          card.decision ||
          !researchSources(draft.nodes.find((n) => n.id === card.nodeId)).length,
      )
      .map((card) =>
        card.kind === 'recovery'
          ? reviewCard(
              card,
              p.nodes.find((n) => n.id === card.nodeId),
              this.planning.open(key),
              this.store,
              approval,
            )
          : card,
      )
    const effective = nodes.filter((n) => !n.branchStopped)
    const running = effective.filter((n) => n.status === 'running').length
    const progressText =
      p.stage === 'tripped'
        ? '预算已达上限'
        : p.stage === 'stopped'
          ? '已停止'
          : p.stage === 'redraft'
            ? (p.feedback ?? '需重新规划')
            : p.stage === 'completed'
              ? '已完成，无需签收'
              : unavailable
                ? 'AI 环境未安装'
                : needsReview
                  ? '待人工核对'
                  : p.stage === 'signed'
                    ? '已签收'
                    : running
                      ? running + ' 步执行中'
                      : effective.some((n) => n.phase === 'failed')
                        ? '执行失败'
                        : p.cards.length
                          ? '待本人决定'
                          : effective.filter((n) => n.status === 'done').length +
                            '/' +
                            effective.length +
                            ' 步完成'
    return {
      ...p,
      pendingComparisons: this.interruptedComparisons(p, needsReview),
      ...(p.decisionHistory ? { decisionHistory: decisionReceipts(p, events) } : {}),
      ...(demoId ? { demoId } : {}),
      nodes,
      cards,
      inbox: {
        ...p.inbox,
        decisions: cards.filter((c) => c.kind !== 'signoff'),
        signoffs: cards.filter((c) => c.kind === 'signoff'),
      },
      ...(running && { status: 'running' }),
      ...(needsReview && { dispatchable: [] }),
      strategies,
      needsReview,
      readOnly: false,
      isolated: false,
      source: demoId ? demoSource : this.source,
      approval,
      minutes: draft.minutes,
      limitation: draft.limitation,
      planningCall: draft.planningCall,
      usage: { ...p.usage },
      summary: missingScope
        ? '旧计划未确认各步骤的材料范围，请复制重拟并逐项确认。'
        : (p.summary ?? progressText),
      progress:
        p.stage === 'stopped'
          ? progressText
          : p.corrections?.some((r) => r.status === 'needs_user' && r.actions.length > 0)
            ? '待本人接手'
            : this.checking.size && p.nodes.some((n) => n.current && this.checking.has(n.current))
              ? '正在核对成品'
              : progressText,
    }
  }

  show(id: string) {
    const entry = this.store.progress.inspect(id)
    if (!entry.ok) return { ...entry.isolated, source: this.source }
    const p = entry.view
    if (this.bound(id, p)) {
      try {
        return this.liveView(id)
      } catch {
        return {
          ...p,
          cards: [],
          dispatchable: [],
          inbox: { ...p.inbox, decisions: [], signoffs: [] },
          source: this.source,
          readOnly: true,
          needsReview: true,
          progress: '执行凭据不完整，待核对',
        }
      }
    }
    return {
      ...p,
      cards: [],
      dispatchable: [],
      inbox: { ...p.inbox, decisions: [], signoffs: [] },
      source: this.source,
      readOnly: true,
      isolated: false,
      needsReview: true,
      origin: p.origin ?? 'history',
      ruleVersion: p.ruleVersion ?? 'unknown',
      progress: '只读事件记录，未绑定当前规划器',
    }
  }

  list() {
    return this.store.progress
      .inspectAll()
      .flatMap<object>((entry) =>
        entry.ok &&
        entry.view.stage === 'draft' &&
        entry.view.ruleVersion === 'hive-v1' &&
        this.store.hasSavedPlan(entry.planId)
          ? []
          : [this.show(entry.planId)],
      )
  }

  private retryFor(task: Task, approval: Approval, key: string) {
    const prior = task.runs.at(-1)
    if (!prior) return
    if (prior.reason === 'recomputed') {
      const saved = this.store.call(prior.id)
      const terminal = this.planning.open(key).snapshot(prior.id)
      check(
        !this.active.has(prior.id) &&
          saved &&
          terminal &&
          terminal.state !== 'running' &&
          prior.version < task.version &&
          terminal.version === prior.version &&
          terminal.runId === prior.id &&
          terminal.planId === approval.planId &&
          terminal.nodeId === task.id &&
          terminal.call.finishedAt &&
          terminal.approvalHash === digest(approval) &&
          terminal.packetHash === digest(saved.packet) &&
          terminal.call.id === saved.snapshot.call.id &&
          digest(terminal) === digest(saved.snapshot),
        'REVIEW_REQUIRED',
      )
      return
    }
    if (!['interrupted', 'budget'].includes(prior.reason ?? '')) return
    const progress = this.store.progress
    if (task.version > prior.version) {
      // Rework after a verified reconciliation has no outstanding call to retire.
      const engine = this.planning.open(key)
      const s = engine.snapshot(prior.id),
        mirror = this.store.call(prior.id)
      const events = progress.events(approval.planId)
      const packet = dispatchAt(events, task.id, prior.id)
      const out = task.outputs.find((o) => o.runId === prior.id && o.version === prior.version)
      const recovered = events.find(
        (e) =>
          e.actor === 'system' &&
          e.command.type === 'reconcile' &&
          e.command.nodeId === task.id &&
          e.command.runId === prior.id,
      )
      const verified = events.find(
        (e) =>
          e.actor === 'system' &&
          e.command.type === 'verify' &&
          e.command.nodeId === task.id &&
          e.command.runId === prior.id,
      )
      check(
        recovered &&
          verified &&
          recovered.revision < verified.revision &&
          recovered.command.type === 'reconcile' &&
          recovered.command.version === prior.version &&
          verified.command.type === 'verify' &&
          verified.command.ok === out?.check?.ok &&
          verified.command.reason === out?.check?.reason &&
          prior.end &&
          !this.active.has(prior.id) &&
          s?.state === 'ready' &&
          s.call.finishedAt &&
          s.artifact &&
          mirror &&
          s.packetHash === digest(packet) &&
          digest(mirror.packet) === s.packetHash &&
          s.approvalHash === digest(approval) &&
          digest(mirror.snapshot) === digest(s) &&
          s.artifact.sha256 === out?.artifacts[0]?.sha256 &&
          this.store.text(s.artifact.sha256) === s.artifact.text &&
          engine.recoverySnapshots(task.id).some((x) => x.runId === prior.id && x.state === 'ready'),
        'REVIEW_REQUIRED',
      )
      return
    }
    const event = progress
      .events(approval.planId)
      .find(
        (e) => e.actor === 'user' && e.command.type === 'decide' && e.command.cardId === task.approvalCardId,
      )
    check(event && event.command.type === 'decide' && event.command.approve, 'REVIEW_REQUIRED')
    const record = this.store.attestation(event.requestId)
    check(
      record &&
        task.phase === 'ready' &&
        record.planId === approval.planId &&
        record.nodeId === task.id &&
        record.version === task.version &&
        record.cardId === task.approvalCardId &&
        record.cardVersion === event.command.version &&
        record.revision + 1 === event.revision &&
        record.evidenceDigest === event.command.evidenceDigest &&
        typeof record.evidenceDigest === 'string' &&
        /^[a-f0-9]{64}$/i.test(record.evidenceDigest) &&
        event.command.oldRunId === record.oldRunId &&
        isDeepStrictEqual(event.command.stoppedRunIds, record.runIds) &&
        !record.runIds.some((runId) => this.active.has(runId)),
      'REVIEW_REQUIRED',
    )
    const engine = this.planning.open(key)
    const approved = event.recoverySnapshots
    check(
      approved &&
        isDeepStrictEqual(normalizeRecoverySnapshots(collectRecoverySnapshots(engine, task)), approved) &&
        isDeepStrictEqual(normalizeRecoverySnapshots(engine.recoverySnapshots(task.id)), approved),
      'REVIEW_REQUIRED',
    )
    verifyChain(engine, this.store, approval, task, record)
    return record
  }

  private advance(id: string) {
    if (this.closed) return
    if (!this.aiConfigured && !this.store.demo(this.store.latest(id).key)) return
    this.assertNotIsolated(id)
    const progress = this.store.progress
    const { key, draft, approval } = this.store.latest(id)
    check(approval, 'UNCONFIRMED')
    this.meter(id)
    const p = progress.show(id)
    if (p.stage !== 'active' || this.blocked.has(id) || hasUnscopedFiles(draft)) return
    for (const task of p.nodes) {
      const prior = task.runs.at(-1)
      if (prior?.reason === 'recomputed' && !this.active.has(prior.id)) {
        this.captureTerminal(approval, key, task.id, prior.id)
      }
    }
    if (p.nodes.some((n) => this.unresolved(n, approval, key))) return
    const current = this.planning.open(key).current()
    check(
      current.approval &&
        digest(current.approval) === digest(approval) &&
        digest(current.draft) === approval.approved,
      'INVALID_APPROVAL',
    )
    this.recoverComparisons(id)
    this.startJudgments(p, draft, approval, key)
    const pending = this.store.comparisons(id)
    const held = descendants(
      p.nodes,
      pending.flatMap((job) => {
        if (decisionState(p, job.node).ev === job.target) {
          this.store.endComparison(job.ticket)
          return []
        }
        return [job.node]
      }),
    )
    for (const nodeId of p.dispatchable) {
      if (held.has(nodeId)) continue
      const task = p.nodes.find((n) => n.id === nodeId)!
      if (task.branchStopped) continue
      const spec = draft.nodes.find((n) => n.id === nodeId)
      check(
        (spec?.capability === 'ai.compose' && task.kind === 'ai') ||
          (spec?.capability === 'verify.review' && task.kind === 'tool' && task.purpose === 'check'),
        'FORBIDDEN_DISPATCH',
      )
      const retry = this.retryFor(task, approval, key)
      const latest = progress.show(id)
      if (
        latest.stage !== 'active' ||
        !latest.dispatchable.includes(nodeId) ||
        latest.stoppedNodeIds?.includes(nodeId)
      )
        continue
      const revision = latest.revision
      progress.apply(id, 'dispatch-' + digest([id, nodeId, revision]), {
        actor: 'system',
        command: { type: 'dispatch', nodeId, revision },
      })
      const packet = progress.packet(id, nodeId)!
      this.active.add(packet.runId)
      void this.run(packet, approval, key, retry)
        .catch((error) => {
          if (this.closed) return
          this.meter(id)
          const engine = this.planning.open(key)
          const current = progress.show(id).nodes.find((n) => n.id === nodeId)
          const previous = current?.runs.find((run) => run.id === packet.runId)
          if (previous?.reason === 'recomputed' || previous?.reason === 'budget') return
          const actual = engine.snapshot(packet.runId)
          if (receiptPending(error)) {
            // Sending succeeded but the receipt could not be delivered. Only a
            // fresh, independently verified terminal receipt can be collected.
            if (
              current?.phase === 'running' &&
              current.runId === packet.runId &&
              actual &&
              !actual.retirement &&
              actual.state !== 'running' &&
              progress.matchesPacket(id, packet)
            ) {
              const receipt = engine.recover(toPlannerPacket(packet), approval, actual)
              this.store.archive(packet, actual, approval)
              if (receipt.action === 'review' && actual.state === 'ready') this.submit(actual, false)
              else if (actual.state === 'failed' && actual.call.error) {
                progress.apply(id, 'fail-' + packet.runId, {
                  actor: 'worker',
                  command: {
                    type: 'fail',
                    nodeId,
                    runId: packet.runId,
                    reason: /^[A-Z_]+$/.test(actual.call.error) ? actual.call.error : '模型失败',
                  },
                })
              } else this.block(id, 'RECEIPT_PENDING')
            } else this.block(id, 'RECEIPT_PENDING')
            return
          }
          const cancelled = !actual && this.cancelledBeforeStart(id, nodeId, packet.runId)
          if (
            current?.phase === 'running' &&
            current.runId === packet.runId &&
            (cancelled ||
              (!actual && !this.store.call(packet.runId) && !this.store.inFlight(key, nodeId)) ||
              (actual?.state === 'failed' && this.store.call(packet.runId)?.snapshot.state === 'failed'))
          ) {
            const reason = cancelled
              ? '模型未启动，请核对后决定是否重试'
              : actual
                ? error instanceof Error && /^[A-Z_]+$/.test(error.message)
                  ? error.message
                  : '模型失败'
                : error instanceof Error && error.message === 'MISSING_EVIDENCE'
                  ? 'MISSING_EVIDENCE'
                  : 'REGISTRATION_FAILED'
            progress.apply(id, randomUUID(), {
              actor: 'worker',
              command: {
                type: 'fail',
                nodeId,
                runId: packet.runId,
                reason,
              },
            })
            return
          }
          // Keep unknown calls intact. Once local execution has drained, recover via the normal evidence flow.
          if (!(error instanceof Error) || error.message === 'REVIEW_REQUIRED') this.block(id, 'REVIEW_REQUIRED')
          else if (!this.blocked.has(id)) this.blocked.set(id, draining)
        })
        .finally(() => {
          this.active.delete(packet.runId)
          if (this.closed) return
          const state = progress.show(id)
          if (
            this.blocked.get(id) === draining &&
            state.stage === 'active' &&
            !state.nodes.some((n) => n.runId && this.active.has(n.runId))
          ) {
            this.recoverRunning(id)
            this.blocked.delete(id)
          }
          if (state.stage === 'active' && state.nodes.some((n) => n.phase === 'unresolved')) this.resume(id)
          else this.advance(id)
        })
        .catch(() => {
          if (!this.closed) this.block(id, 'REVIEW_REQUIRED')
        })
    }
  }

  // The planner may finish after Progress superseded its packet. Archive that terminal receipt only.
  // A running/missing snapshot is never turned into a stopped call by this host.
  private captureTerminal(approval: Approval, key: string, nodeId: string, runId: string) {
    const actual = this.planning.open(key).snapshot(runId)
    if (!actual || actual.state === 'running' || !actual.call.finishedAt) return
    const packet = dispatchAt(this.store.progress.events(approval.planId), nodeId, runId)
    this.store.archive(packet, actual, approval)
  }

  private async run(packet: Packet, approval: Approval, key: string, retry?: Attestation) {
    const { nodeId, runId, planId } = packet
    const progress = this.store.progress
    verifyMaterialPacket(progress.show(planId), this.store.latest(planId).draft, approval, packet)
    if (packet.kind === 'tool') return runReview(this.store, this.planning.open(key), approval, packet)
    const inputs = Object.fromEntries(
      packet.inputs.map((input) => {
        if (input.output) {
          check(input.output.check?.ok, 'UNCHECKED_INPUT')
          return [input.id, this.store.text(input.output.artifacts[0]!.sha256)]
        }
        check(text(input.answer), 'NO_ANSWER')
        return [input.id, input.answer!]
      }),
    )
    const engine = this.planning.open(key)
    const plannerPacket = toPlannerPacket(packet)
    check(progress.matchesPacket(planId, packet), 'STALE_RUN')
    if (retry) {
      check(packet.approvalCardId === retry.cardId && packet.version === retry.version, 'STALE_RUN')
      engine.retireInterrupted(retry.oldRunId, plannerPacket, retry.runIds)
    }
    const save = async (snapshot: Snapshot) => {
      check(!this.closed, 'CLOSED')
      // The planner committed its call before delivering a terminal save.
      // Charge immediately, even if archiving or applying the result later fails.
      if (snapshot.state !== 'running') this.meter(planId)
      engine.recover(plannerPacket, approval, snapshot)
      this.store.snapshot(packet, snapshot)
    }
    const node = progress.show(planId).nodes.find((n) => n.id === nodeId)
    const manual =
      !!node?.branchId &&
      progress.show(planId).corrections?.some((r) => r.id === node.branchId && r.actor === 'user') === true
    const ready = await executionContext.run({ packet, manual }, () =>
      engine.execute(plannerPacket, inputs, save),
    )
    check(
      progress.matchesPacket(planId, packet) &&
        engine.recover(plannerPacket, approval, ready).action === 'review',
      'STALE_RUN',
    )
    this.meter(planId)
    this.submit(ready, false)
  }

  private submit(ready: Snapshot, reconcile: boolean) {
    const { nodeId, runId, planId, version } = ready
    const progress = this.store.progress
    const a = ready.artifact!
    this.store.text(a.sha256)
    const result = {
      summary: a.text.slice(0, 120),
      artifacts: [{ path: nodeId + '-v' + version + '-' + a.sha256 + '.txt', sha256: a.sha256 }],
    }
    progress.apply(
      planId,
      randomUUID(),
      reconcile
        ? {
            actor: 'system',
            command: {
              type: 'reconcile',
              nodeId,
              runId,
              version,
              reason: '已验证原轮次规划快照和内容摘要',
              result,
            },
          }
        : { actor: 'worker', command: { type: 'submit', nodeId, runId, result } },
    )
    this.verify(ready)
  }

  private verify(ready: Snapshot) {
    const { planId, nodeId, runId } = ready
    const progress = this.store.progress
    const view = progress.show(planId)
    if (view.stage !== 'active' || this.checking.has(runId)) return
    const node = view.nodes.find((n) => n.id === nodeId)
    check(currentSubmitted(this.store, ready), 'STALE_REVIEW')
    const { draft, key } = this.store.latest(planId)
    const apply = (checkResult: SystemCheck) => {
      if (this.closed || progress.show(planId).stage !== 'active' || !currentSubmitted(this.store, ready))
        return
      progress.apply(planId, 'verify-' + runId, checkResult)
    }
    if (node?.purpose !== 'deliverable' || draft.autoCorrectionLimit === undefined) {
      apply({
        actor: 'system',
        command: {
          type: 'verify',
          nodeId,
          runId,
          ok: true,
          reason: '非空文本、调用、版本与 SHA256 一致，内容仍需本人验收',
        },
      })
      return
    }
    // One content check per submitted run. Serialize checkpoints within a plan
    // so every later review sees all previously charged execution and review usage.
    const task = (this.reviewTail.get(planId) ?? Promise.resolve())
      .then(async () => {
        if (this.closed || !currentSubmitted(this.store, ready)) return
        this.meter(planId)
        const current = progress.show(planId)
        if (current.stage !== 'active') return
        const manual = (reason: string, help: string): SystemCheck => ({
          actor: 'system',
          command: {
            type: 'verify',
            nodeId,
            runId,
            ok: false,
            reason,
            correction: { needsHuman: true, help },
          },
        })
        let result: SystemCheck
        try {
          const { approval } = this.store.latest(planId)
          check(approval && !hasUnscopedFiles(draft), 'MATERIAL_SCOPE_REQUIRED')
          verifyMaterialPacket(current, draft, approval, dispatchAt(progress.events(planId), nodeId, runId))
          const evaluator = this.planning.open(key)
          const review = await evaluator
            .reviewOutput({ nodeId, runId, version: ready.version })
            .finally(() => {
              if (!this.closed) this.meter(planId)
            })
          if (this.closed || !currentSubmitted(this.store, ready)) return
          result = verifyReview(this.store, ready, review)
        } catch (error) {
          if (this.closed || !currentSubmitted(this.store, ready)) return
          this.meter(planId)
          if (receiptPending(error)) {
            // Keep the verified submission. A later resume reopens the same
            // durable review by runId, never a replacement execution.
            this.block(planId, 'RECEIPT_PENDING')
            return
          }
          // A superseded run was excluded above. If this very submission still
          // owns the node, a stale review reservation must not strand it forever.
          // Ask for help without rerunning or accepting the missing review.
          result = manual(
            '成品检查未能完成或引用无法核实。',
            '请核实本轮正文和上游材料，选择补充或重新开始。',
          )
        }
        apply(result)
      })
      .catch(() => {
        if (!this.closed) this.block(planId, 'REVIEW_REQUIRED')
      })
      .finally(() => {
        this.checking.delete(runId)
        if (this.reviewTail.get(planId) === task) this.reviewTail.delete(planId)
        if (!this.closed) {
          try {
            this.advance(planId)
          } catch {
            this.block(planId, 'REVIEW_REQUIRED')
          }
        }
      })
    this.checking.set(runId, task)
    this.reviewTail.set(planId, task)
  }
}
