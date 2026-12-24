import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { RuleError } from '../types.js'
import { fold } from './engine.js'
import { canDeliver, computeExclusiveBranches, isCheck } from './graph.js'
import { project, type PlanView } from './projection.js'
import { verifyRecordedRecoveryApproval } from './recovery.js'
import type {
  DraftMaterial,
  Event,
  IsolatedPlanView,
  PlanInput,
  ReplayOptions,
  State,
  Task,
  VerifiableHistory,
  VerifiableHistoryRound,
} from './types.js'

/**
 * Computes what R3's broad fallback rule would have selected as implicit signoff
 * targets for an unversioned legacy plan without explicit `purpose` markers.
 */
function r3FallbackTargets(s: State): string[] {
  const signed = new Set(s.signed.flatMap(receipt => receipt.manifest.map(item => item.runId)))
  const pending = (n: Task) => canDeliver(n) && n.current && !signed.has(n.current)
  const declared = s.nodes.filter(n => n.purpose === 'deliverable')
  if (declared.length) return declared.filter(pending).map(n => n.id)
  if (s.mode && s.mode !== 'delivery') return []
  const consumed = new Set<string>()
  const targets: string[] = []
  for (const n of s.nodes.toReversed()) {
    if (!consumed.has(n.id) && pending(n)) targets.push(n.id)
    if (consumed.has(n.id) || n.kind === 'signoff' || n.kind === 'ai' || (n.kind === 'tool' && !isCheck(n))) {
      for (const dep of n.dependsOn) consumed.add(dep)
    }
  }
  return targets.reverse()
}

/**
 * Computes R2's conservative fallback rule for an unversioned legacy plan.
 */
function r2FallbackTargets(s: State): string[] {
  const signed = new Set(s.signed.flatMap(receipt => receipt.manifest.map(item => item.runId)))
  const pending = (n: Task) => canDeliver(n) && n.current && !signed.has(n.current)
  const declared = s.nodes.filter(n => n.purpose === 'deliverable')
  if (declared.length) return declared.filter(pending).map(n => n.id)
  if (s.mode && s.mode !== 'delivery') return []
  const parents = new Set(s.nodes.flatMap(n => n.dependsOn))
  const reviewed = new Set(s.nodes.filter(isCheck).flatMap(n => n.dependsOn))
  const consumed = new Set<string>()
  const targets: string[] = []
  for (const n of s.nodes.toReversed()) {
    const eligible = !parents.has(n.id) || n.policy === '交付' || reviewed.has(n.id)
    if (eligible && !consumed.has(n.id) && pending(n)) targets.push(n.id)
    if (consumed.has(n.id) || n.kind === 'signoff' || n.kind === 'ai' || (n.kind === 'tool' && !isCheck(n))) {
      for (const dep of n.dependsOn) consumed.add(dep)
    }
  }
  return targets.reverse()
}

/**
 * Detects whether an unversioned legacy stream has reached an undecided signoff/completion
 * point where R2 and R3 rules disagree on what should be signed (without committed events
 * disambiguating which legacy rule produced it).
 */
export function hasAmbiguousLegacyRules(_events: Event[], state: State): boolean {
  // Versioned plans (hive-v1 or explicit trusted legacy marker) are never ambiguous.
  if (state.ruleVersion) return false
  // Explicit deliverable declarations override legacy heuristics identically in R2 and R3.
  // Note: having only `material` alongside unlabeled deliverable-capable nodes still diverges between R2 and R3.
  if (state.nodes.some(n => n.purpose === 'deliverable')) return false
  // Only an already-committed implicit final signoff (not merely an intermediate explicit signoff node)
  // identifies this graph's rule. An earlier graph's rejection says nothing about this one.
  const explicitSignoffCardIds = new Set(
    state.nodes.filter(n => n.kind === 'signoff' && n.signedCardId).map(n => n.signedCardId!),
  )
  if (state.signed.some(r => !explicitSignoffCardIds.has(r.cardId))) return false
  if (!state.nodes.every(n => n.phase === 'done')) return false
  const r2 = r2FallbackTargets(state)
  const r3 = r3FallbackTargets(state)
  return !isDeepStrictEqual(r2, r3)
}

function materialDedupeKey(m: DraftMaterial): string {
  if (m.id && m.sha256) return `id_sha:${m.id}:${m.sha256}`
  if (m.id) return `id:${m.id}`
  if (m.sha256) return `sha:${m.sha256}`
  return `name:${m.name}:${m.source ?? ''}`
}

function collectRoundMaterials(plan: PlanInput | undefined, roundEvents: Event[]): DraftMaterial[] {
  const materials: DraftMaterial[] = []
  const seen = new Set<string>()
  const push = (m: DraftMaterial) => {
    const key = materialDedupeKey(m)
    if (seen.has(key)) return
    seen.add(key)
    materials.push(structuredClone(m))
  }
  const graphNodeIds = Array.isArray(plan?.nodes) ? new Set(plan.nodes.map(n => n?.id)) : undefined

  for (const file of Array.isArray(plan?.contextFiles) ? plan.contextFiles : []) {
    if (typeof file === 'string' && file.trim()) {
      push({ name: file, source: 'history_context' })
    }
  }
  for (const m of Array.isArray(plan?.materials) ? plan.materials : []) {
    if (typeof m?.name === 'string' && m.name.trim()) {
      // Preserve material provenance & verified flag faithfully; never promote verified purely by filename.
      push({ ...m, source: m.source ?? 'history_material' })
    }
  }

  // Include only artifacts verified with ok=true within this graph round for nodes in this round's graph.
  const verifiedRuns = new Set<string>()
  for (const e of roundEvents) {
    if (e.actor === 'system' && e.command.type === 'verify' && e.command.ok === true) {
      verifiedRuns.add(`${e.command.nodeId}:${e.command.runId}`)
    }
  }
  for (const e of roundEvents) {
    if (
      ((e.actor === 'worker' && e.command.type === 'submit') ||
        (e.actor === 'system' && e.command.type === 'reconcile')) &&
      verifiedRuns.has(`${e.command.nodeId}:${e.command.runId}`) &&
      (!graphNodeIds || graphNodeIds.has(e.command.nodeId))
    ) {
      for (const a of e.command.result.artifacts ?? []) {
        if (a.path?.trim() && /^[a-f0-9]{64}$/.test(a.sha256)) {
          push({ name: a.path, sha256: a.sha256, source: `verified_run:${e.command.nodeId}`, verified: true })
        }
      }
    }
    if (
      e.actor === 'user' &&
      e.command.type === 'done' &&
      e.command.note?.trim() &&
      (!graphNodeIds || graphNodeIds.has(e.command.nodeId))
    ) {
      push({ name: `${e.command.nodeId}:${e.command.note.trim()}`, kind: 'user_note', source: 'user_done' })
    }
  }
  return materials
}

export function extractVerifiableHistory(events: Event[], errorCode: string): VerifiableHistory {
  const sorted = [...events].sort((a, b) => a.revision - b.revision)
  const rawEventsSha256 = createHash('sha256').update(JSON.stringify(sorted)).digest('hex')

  // Replay the valid prefix round-by-round (split at redraft) so only the current graph's
  // verifiable materials and decisions enter the active seed, while prior graph rounds remain
  // traceable read-only in `priorRounds` without polluting new drafts.
  interface MutableRound {
    round: number
    revision: number
    plan: PlanInput | undefined
    events: Event[]
    decisionByNode: Map<string, { nodeId: string; answer: string; status: 'needs_review' }>
  }

  let replayState: State | undefined
  const validEvents: Event[] = []
  const rounds: MutableRound[] = []
  let currentRound: MutableRound | undefined

  const first = sorted[0]
  for (const e of sorted) {
    if (first && (e.workspaceId !== first.workspaceId || e.planId !== first.planId)) break
    // Capture the active card BEFORE fold() mutates replayState in place.
    let preDecisionCard: State['cards'][number] | undefined
    if (
      replayState &&
      e.actor === 'user' &&
      e.command.type === 'decide' &&
      e.command.approve &&
      !e.command.previewed &&
      e.command.note?.trim()
    ) {
      const { cardId, version } = e.command
      preDecisionCard = replayState.cards.find(c => c.id === cardId && c.version === version)
    }
    try {
      if (replayState) verifyRecordedRecoveryApproval(validEvents, replayState, e)
      replayState = fold(replayState, structuredClone(e))
    } catch {
      break
    }
    validEvents.push(e)
    if (e.actor === 'chief' && (e.command.type === 'create' || e.command.type === 'redraft')) {
      currentRound = {
        round: rounds.length + 1,
        revision: e.revision,
        plan: e.command.plan,
        events: [e],
        decisionByNode: new Map(),
      }
      rounds.push(currentRound)
    } else if (e.actor === 'chief' && e.command.type === 'reviseDraft') {
      if (!currentRound) {
        currentRound = { round: 1, revision: e.revision, plan: e.command.plan, events: [e], decisionByNode: new Map() }
        rounds.push(currentRound)
      } else {
        // Use the effective revision, not the sparse command, for material inheritance.
        // fromSummary describes provenance only, including after an explicit materials: [].
        currentRound.plan = {
          ...e.command.plan,
          ...(replayState.materials && { materials: structuredClone(replayState.materials) }),
          ...(replayState.contextFiles && { contextFiles: [...replayState.contextFiles] }),
        }
        currentRound.events.push(e)
      }
    } else if (currentRound) {
      const branch = replayState.corrections?.at(-1)
      if (branch?.id === e.id && (branch.status === 'applied' || branch.status === 'stopped')) {
        // History remains available via the event stream and branch.previous,
        // but a copy for replanning should not resurrect obsolete artifacts.
        const affected = new Set(branch.affectedNodeIds)
        for (const id of affected) currentRound.decisionByNode.delete(id)
        currentRound.events = currentRound.events.filter(event => {
          const cmd = event.command
          return !((cmd.type === 'submit' || cmd.type === 'reconcile' || cmd.type === 'done') && affected.has(cmd.nodeId))
        })
      }
      if (e.command.type === 'correctDecision' || e.command.type === 'updateEvidence') {
        // A decision may retire a verified result without a correction record.
        // Filter the copy only, using the effective run after this exact event.
        const { unselectedIds } = computeExclusiveBranches(replayState)
        const active = new Map(replayState.nodes.filter(n => !unselectedIds.has(n.id)).map(n => [n.id, n]))
        currentRound.events = currentRound.events.filter(({ command }) => {
          if (command.type === 'submit' || command.type === 'reconcile') {
            return active.get(command.nodeId)?.current === command.runId
          }
          if (command.type === 'done') return active.get(command.nodeId)?.version === command.version
          return true
        })
        for (const id of currentRound.decisionByNode.keys()) {
          if (active.get(id)?.phase !== 'done') currentRound.decisionByNode.delete(id)
        }
      }
      currentRound.events.push(e)
      const currentNodeIds = currentRound.plan ? new Set(currentRound.plan.nodes.map(n => n.id)) : undefined
      if (
        preDecisionCard?.kind === 'decision' &&
        preDecisionCard.nodeId &&
        e.actor === 'user' &&
        e.command.type === 'decide' &&
        e.command.note?.trim() &&
        (!currentNodeIds || currentNodeIds.has(preDecisionCard.nodeId))
      ) {
        currentRound.decisionByNode.set(preDecisionCard.nodeId, {
          nodeId: preDecisionCard.nodeId,
          answer: e.command.note.trim(),
          status: 'needs_review',
        })
      } else if (
        e.actor === 'user' &&
        e.command.type === 'correctDecision' &&
        e.command.note?.trim() &&
        (!currentNodeIds || currentNodeIds.has(e.command.nodeId))
      ) {
        currentRound.decisionByNode.set(e.command.nodeId, {
          nodeId: e.command.nodeId,
          answer: e.command.note.trim(),
          status: 'needs_review',
        })
      }
    }
  }

  // Fallback for streams whose very first create event failed fold: inspect plan metadata only (never decisions/approvals).
  let fallbackPlan: PlanInput | undefined
  if (!currentRound?.plan && first?.revision === 1 && first.actor === 'chief' &&
    first.command.type === 'create' && first.command.plan?.id === first.planId) {
    fallbackPlan = first.command.plan
  }

  const latestPlan = currentRound?.plan ?? fallbackPlan
  const planId = sorted[0]?.planId ?? latestPlan?.id ?? 'unknown'
  const materials = collectRoundMaterials(latestPlan, currentRound?.events ?? [])
  const decisions = currentRound ? [...currentRound.decisionByNode.values()] : []
  const priorRounds: VerifiableHistoryRound[] = rounds.slice(0, -1).map(r => ({
    round: r.round,
    revision: r.revision,
    ...(r.plan?.name && { name: r.plan.name }),
    ...(r.plan?.goal && { goal: r.plan.goal }),
    materials: collectRoundMaterials(r.plan, r.events),
    decisions: [...r.decisionByNode.values()],
  }))

  const hasCoreInfo = typeof latestPlan?.name === 'string' && typeof latestPlan.goal === 'string' &&
    Boolean(latestPlan.name.trim() && latestPlan.goal.trim())
  return {
    planId,
    ...(latestPlan?.name && { name: latestPlan.name }),
    ...(latestPlan?.goal && { goal: latestPlan.goal }),
    ...(latestPlan?.mode && { mode: latestPlan.mode }),
    eventCount: sorted.length,
    errorCode,
    materials,
    decisions,
    ...(priorRounds.length > 0 && { priorRounds }),
    canReplanCopy: hasCoreInfo,
    ...(!hasCoreInfo && { insufficientReason: '历史资料不足，无法还原' }),
    rawEventsSha256,
  }
}

export function buildIsolatedView(events: Event[], errorCode: string): IsolatedPlanView {
  const history = extractVerifiableHistory(events, errorCode)
  const latestRevision = events.reduce((max, e) => Math.max(max, e.revision), 0)
  return {
    id: history.planId,
    name: history.name ?? `【历史隔离】${history.planId}`,
    goal: history.goal ?? '历史资料不足，无法还原',
    stage: 'isolated',
    revision: latestRevision,
    origin: 'history',
    ruleVersion: 'unknown',
    readOnly: true,
    isolated: true,
    needsReview: true,
    isolationReason: errorCode,
    summary:
      errorCode === 'AMBIGUOUS_LEGACY_RULES'
        ? '历史记录缺少版本标记且不同规则会改变签收结果，已只读隔离'
        : '历史记录规则不兼容或存在误签，已只读隔离',
    signed: [],
    cards: [],
    nodes: [],
    strategies: [],
    dispatchable: [],
    inbox: { todos: [], observations: [], checks: [], decisions: [], signoffs: [] },
    verifiableHistory: history,
    progress: '历史记录异常已隔离（只读）',
  }
}

export interface InspectOptions extends ReplayOptions {
  /** Isolate unversioned legacy plans whose undecided signoff diverges between R2 and R3 rules. Default true. */
  isolateAmbiguousLegacy?: boolean
}

export type InspectResult =
  | { ok: true; view: PlanView }
  | { ok: false; isolated: IsolatedPlanView }

/**
 * Safely inspects an event stream without mutating it.
 * - Valid Hive v1 and unambiguous legacy streams (such as R2 archives) return `{ ok: true, view }`.
 * - Mis-signed R3 databases (`PREVIEW_MISMATCH` / `STALE_CARD`) or ambiguous unversioned records
 *   (`AMBIGUOUS_LEGACY_RULES`) are isolated into a read-only `IsolatedPlanView`.
 */
export function inspectEvents(events: Event[], options: InspectOptions = {}): InspectResult {
  const sorted = structuredClone(events).sort((a, b) => a.revision - b.revision)
  try {
    let state: State | undefined
    const first = sorted[0]
    const prefix: Event[] = []
    const replayOpts: ReplayOptions | undefined =
      options.trustedRuleVersion !== undefined ? { trustedRuleVersion: options.trustedRuleVersion } : undefined
    for (const e of sorted) {
      if (e.workspaceId !== first?.workspaceId || e.planId !== first.planId) {
        throw new RuleError('WRONG_PLAN', 'WRONG_PLAN')
      }
      if (state) verifyRecordedRecoveryApproval(prefix, state, e)
      state = fold(state, e, replayOpts)
      prefix.push(e)
    }
    if (!state) throw new RuleError('NO_PLAN', 'NO_PLAN')
    if (options.isolateAmbiguousLegacy !== false && hasAmbiguousLegacyRules(sorted, state)) {
      return { ok: false, isolated: buildIsolatedView(sorted, 'AMBIGUOUS_LEGACY_RULES') }
    }
    return { ok: true, view: project(state) }
  } catch (error) {
    if (options.trustedRuleVersion !== undefined && error instanceof RuleError && error.code === 'FORBIDDEN_SOURCE') {
      throw error
    }
    const code = error instanceof RuleError ? error.code : error instanceof Error ? error.message : 'UNKNOWN_ERROR'
    return { ok: false, isolated: buildIsolatedView(sorted, code) }
  }
}

/**
 * Copies verifiable goal, materials, and original decisions (marked `needs_review`)
 * from an existing or isolated history stream to seed a brand-new Hive v1 draft.
 * Never inherits prior approvals or modifies the original record.
 */
export function copyReplanSeed(events: Event[], newPlanId: string): {
  ok: true
  seed: {
    id: string
    draftId: string
    draftRevision: 1
    origin: 'replan'
    ruleVersion: 'hive-v1'
    fromPlanId: string
    fromRevision: number
    name: string
    goal: string
    mode?: PlanInput['mode']
    materials: DraftMaterial[]
    fromSummary: NonNullable<PlanInput['fromSummary']>
  }
} | {
  ok: false
  reason: string
  verifiableHistory: VerifiableHistory
} {
  const history = extractVerifiableHistory(events, 'REPLAN_COPY')
  if (!history.canReplanCopy || !history.name || !history.goal) {
    return {
      ok: false,
      reason: history.insufficientReason ?? '历史资料不足，无法还原',
      verifiableHistory: history,
    }
  }
  const fromRevision = events.reduce((max, e) => Math.max(max, e.revision), 0)
  return {
    ok: true,
    seed: {
      id: newPlanId,
      draftId: newPlanId,
      draftRevision: 1,
      origin: 'replan',
      ruleVersion: 'hive-v1',
      fromPlanId: history.planId,
      fromRevision,
      name: history.name,
      goal: history.goal,
      ...(history.mode && { mode: history.mode }),
      materials: history.materials,
      fromSummary: {
        goal: history.goal,
        materials: history.materials,
        decisions: history.decisions,
        inheritedApproval: false as const,
      },
    },
  }
}
