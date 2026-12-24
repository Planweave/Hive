import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { fold } from './engine.js'
import { check, computeExclusiveBranches, isOptionExclusiveNode, resolveGoverningDecision, resolvedSelectedOptionId } from './graph.js'
import { packet } from './projection.js'
import type {
  Event,
  ReconciliationEventRef,
  ReconciliationProof,
  RecoveryAudit,
  RecoveryEvidence,
  RecoverySnapshot,
  RecoveryVersionStep,
  Request,
  State,
  Task,
} from './types.js'


function replayPrefix(events: Event[], endIndex: number): State {
  let state: State | undefined
  for (let i = 0; i <= endIndex; i++) {
    state = fold(state, structuredClone(events[i]!))
  }
  return state!
}

function packetAtDispatch(events: Event[], nodeId: string, runId: string) {
  const index = events.findIndex(
    e => e.id === runId && e.actor === 'system' && e.command.type === 'dispatch' && e.command.nodeId === nodeId,
  )
  if (index < 0) return null
  try {
    const pkt = packet(replayPrefix(events, index), nodeId)
    return pkt?.runId === runId ? { index, event: events[index]!, packet: pkt } : null
  } catch {
    return null
  }
}

function contiguousEvents(events: Event[]): { ok: boolean; planId?: string; reason?: string } {
  if (!events.length) return { ok: false, reason: '事件流为空' }
  const planId = events[0]!.planId
  const workspaceId = events[0]!.workspaceId
  const ids = new Set<string>()
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!
    if (!e.id?.trim() || ids.has(e.id)) return { ok: false, reason: '事件编号缺失或重复' }
    ids.add(e.id)
    if (e.planId !== planId || e.workspaceId !== workspaceId) {
      return { ok: false, reason: '事件流包含不同计划或工作区记录' }
    }
    if (e.revision !== i + 1) {
      return { ok: false, reason: `事件顺序存在缺口或错序：位置 ${i + 1} 实际为 revision=${e.revision}` }
    }
  }
  return { ok: true, planId }
}

/** Follow the actual input and option-owner edges from this dispatch.
 * Upstream products may legitimately be rebuilt; their node identities,
 * the active edges and the governing decisions must stay on the same route. */
function inputRoute(state: State, target: string) {
  const { unselectedIds } = computeExclusiveBranches(state)
  const byId = new Map(state.nodes.map(n => [n.id, n]))
  const path = new Set([target])
  for (const id of path) {
    const n = byId.get(id)!
    for (const dep of n.dependsOn) if (!unselectedIds.has(dep)) path.add(dep)
    if (isOptionExclusiveNode(n)) {
      const owner = resolveGoverningDecision(state, n)
      if (owner) path.add(owner.id)
    }
  }
  return state.nodes.filter(n => path.has(n.id) && !unselectedIds.has(n.id)).map(n =>
    n.kind === 'decision' ? [n.id, n.phase, n.version, resolvedSelectedOptionId(n), n.answer] : [n.id])
}

/** Inspect each historical transition at its own revision. An earlier
 * handoff may acquire additional roots before approval, so neither its
 * initial nor its final shape proves what the approval actually changed. */
function versionSteps(
  events: Event[], nodeId: string, a: number, b: number, verification: number,
): RecoveryVersionStep[] | undefined {
  let state = replayPrefix(events, a)
  const steps: RecoveryVersionStep[] = []
  // A downstream task may still be pending after a fork. Its version will
  // not move again if an upstream choice changes before the next dispatch.
  const route = inputRoute(state, nodeId)
  for (let i = a + 1; i < b; i++) {
    const e = events[i]!
    if (e.command.type === 'dispatch' && e.command.nodeId === nodeId) return undefined
    const before = state.nodes.find(n => n.id === nodeId)
    if (!before?.approvalCardId) return undefined
    const { version: fromVersion, approvalCardId: fromApprovalCardId } = before
    state = fold(state, structuredClone(e))
    if (!isDeepStrictEqual(route, inputRoute(state, nodeId))) return undefined
    const after = state.nodes.find(n => n.id === nodeId)
    if (!after?.approvalCardId) return undefined
    const { version: toVersion, approvalCardId: toApprovalCardId } = after
    if (fromVersion === toVersion && fromApprovalCardId === toApprovalCardId) continue
    if (e.revision < verification || toVersion !== fromVersion + 1 || after.branchId !== e.id) return undefined

    const applied = state.corrections?.at(-1)
    if (!applied || applied.id !== e.id || applied.actor !== e.actor || applied.status !== 'applied' ||
      applied.revision !== e.revision || !applied.affectedNodeIds.includes(nodeId) ||
      !applied.previous.some(n => n.nodeId === nodeId && n.version === fromVersion)) return undefined
    if (e.actor === 'user' && e.command.type === 'correctBranch') {
      if (e.command.action === 'stop' || e.command.revision !== e.revision - 1 ||
        e.command.nodeId !== applied.nodeId || toApprovalCardId !== e.id) return undefined
    } else if (e.actor === 'system' && e.command.type === 'verify') {
      if (e.command.ok !== false || e.command.nodeId !== applied.failedNodeId ||
        (e.command.correction?.nodeId ?? e.command.nodeId) !== applied.nodeId ||
        toApprovalCardId !== fromApprovalCardId) return undefined
    } else return undefined
    steps.push({
      revision: e.revision, eventId: e.id, actor: e.actor, command: e.command.type,
      nodeId, fromVersion, toVersion, fromApprovalCardId, toApprovalCardId,
      sourceNodeId: applied.nodeId, affectedNodeIds: [...applied.affectedNodeIds],
    })
  }
  return steps
}

/**
 * Extracts a strictly verified ReconciliationProof for a reconciled-then-failed-verify
 * run `runs[runIndex]` followed by rework run `runs[runIndex + 1]`.
 */
export function extractReconciliationProof(
  events: Event[],
  nodeId: string,
  runIndex: number,
  external?: RecoverySnapshot,
): ReconciliationProof | undefined {
  try {
    return extractCheckedProof(events, nodeId, runIndex, external)
  } catch {
    // An unreplayable stream cannot supply a proof.
    return undefined
  }
}

function extractCheckedProof(events: Event[], nodeId: string, runIndex: number, external?: RecoverySnapshot): ReconciliationProof | undefined {
  const stream = contiguousEvents(events)
  if (!stream.ok || !stream.planId) return undefined
  const state = replayPrefix(events, events.length - 1)
  const task = state.nodes.find(n => n.id === nodeId)
  if (!task) return undefined
  const run = task.runs[runIndex]
  const next = task.runs[runIndex + 1]
  if (!run?.end || !['interrupted', 'budget'].includes(run.reason ?? '') || !next || next.version <= run.version) {
    return undefined
  }

  const dispatchA = packetAtDispatch(events, nodeId, run.id)
  const dispatchB = packetAtDispatch(events, nodeId, next.id)
  if (!dispatchA || !dispatchB) return undefined
  if (dispatchA.event.revision >= dispatchB.event.revision) return undefined
  if (!dispatchA.packet.approvalCardId || !dispatchB.packet.approvalCardId) return undefined
  if (dispatchA.packet.version !== run.version || dispatchB.packet.version !== next.version) return undefined

  const window = events.slice(dispatchA.index + 1, dispatchB.index)
  const reconciles = window.filter(
    e => e.actor === 'system' && e.command.type === 'reconcile' && e.command.nodeId === nodeId && e.command.runId === run.id,
  )
  const verifies = window.filter(
    e => e.actor === 'system' && e.command.type === 'verify' && e.command.nodeId === nodeId && e.command.runId === run.id,
  )
  if (reconciles.length !== 1 || verifies.length !== 1) return undefined
  const recEvent = reconciles[0]!
  const verEvent = verifies[0]!
  if (recEvent.command.type !== 'reconcile' || verEvent.command.type !== 'verify') return undefined
  if (recEvent.command.version !== run.version) return undefined
  if (!recEvent.command.reason?.trim() || !verEvent.command.reason?.trim()) return undefined
  if (verEvent.command.ok !== false) return undefined
  let steps: RecoveryVersionStep[] | undefined
  const includeSteps = next.version !== run.version + 1 || dispatchB.packet.approvalCardId !== dispatchA.packet.approvalCardId
  if (includeSteps || (state.ruleVersion === 'hive-v1' && verEvent.correctionVersion === 1)) {
    steps = versionSteps(events, nodeId, dispatchA.index, dispatchB.index, verEvent.revision)
    if (!steps || steps.length !== next.version - run.version ||
        steps[0]?.fromVersion !== run.version || steps[0]?.fromApprovalCardId !== dispatchA.packet.approvalCardId ||
        steps.at(-1)?.toVersion !== next.version || steps.at(-1)?.toApprovalCardId !== dispatchB.packet.approvalCardId) {
      return undefined
    }
  }
  if (
    recEvent.id === verEvent.id ||
    !(dispatchA.event.revision < recEvent.revision && recEvent.revision < verEvent.revision && verEvent.revision < dispatchB.event.revision)
  ) {
    return undefined
  }

  const outputs = task.outputs.filter(o => o.runId === run.id && o.version === run.version)
  if (outputs.length !== 1) return undefined
  const output = outputs[0]!
  if (
    output.check?.ok !== false ||
    output.check.reason !== verEvent.command.reason ||
    !output.artifacts.length ||
    !isDeepStrictEqual(output.artifacts, recEvent.command.result.artifacts)
  ) {
    return undefined
  }
  const sha256 = output.artifacts[0]!.sha256

  if (external) {
    if (
      external.planId !== stream.planId ||
      external.nodeId !== nodeId ||
      external.runId !== run.id ||
      external.version !== run.version ||
      external.state !== 'ready' ||
      external.retirement ||
      !external.callId?.trim() ||
      ((includeSteps || external.sha256 !== undefined) && external.sha256 !== sha256) ||
      (external.approvalCardId && external.approvalCardId !== dispatchA.packet.approvalCardId)
    ) {
      return undefined
    }
  }

  const refEvents: ReconciliationEventRef[] = [
    {
      revision: dispatchA.event.revision,
      eventId: dispatchA.event.id,
      type: 'dispatch',
      nodeId,
      runId: run.id,
      version: run.version,
    },
    {
      revision: recEvent.revision,
      eventId: recEvent.id,
      type: 'reconcile',
      nodeId,
      runId: run.id,
      version: run.version,
      reason: recEvent.command.reason,
      sha256,
    },
    {
      revision: verEvent.revision,
      eventId: verEvent.id,
      type: 'verify',
      nodeId,
      runId: run.id,
      version: run.version,
      ok: false,
      reason: verEvent.command.reason,
    },
    {
      revision: dispatchB.event.revision,
      eventId: dispatchB.event.id,
      type: 'dispatch',
      nodeId,
      runId: next.id,
      version: next.version,
    },
  ]

  return {
    planId: stream.planId,
    eventId: recEvent.id,
    runId: run.id,
    version: run.version,
    ...(external?.callId && { callId: external.callId }),
    sha256,
    verifyEventId: verEvent.id,
    ok: false,
    dispatchRevision: dispatchA.event.revision,
    reconcileRevision: recEvent.revision,
    verifyRevision: verEvent.revision,
    successorRunId: next.id,
    successorVersion: next.version,
    successorDispatchRevision: dispatchB.event.revision,
    reason: recEvent.command.reason,
    verifyReason: verEvent.command.reason,
    events: refEvents,
    ...(includeSteps && steps && { versionSteps: steps }),
  }
}

/**
 * Verifies a ReconciliationProof against the real event stream.
 * Rejects swapped eventIds, missing reasons, cross-plan proofs, and sequence gaps.
 */
export function verifyReconciliationProof(
  events: Event[],
  proof: ReconciliationProof,
  external?: RecoverySnapshot,
): { ok: true } | { ok: false; code: 'MISSING_REASON' | 'ORDER_INVALID' | 'SOURCE_MISMATCH'; reason: string } {
  const stream = contiguousEvents(events)
  if (!stream.ok) {
    return { ok: false, code: 'ORDER_INVALID', reason: stream.reason ?? '事件顺序不可核实' }
  }
  if (!proof || proof.planId !== stream.planId) {
    return { ok: false, code: 'SOURCE_MISMATCH', reason: '核回证据与当前计划来源不一致' }
  }
  if (!proof.reason?.trim() || !proof.verifyReason?.trim()) {
    return { ok: false, code: 'MISSING_REASON', reason: '缺少核回或检查失败原因' }
  }
  if (
    !Number.isInteger(proof.dispatchRevision) ||
    !Number.isInteger(proof.reconcileRevision) ||
    !Number.isInteger(proof.verifyRevision) ||
    !Number.isInteger(proof.successorDispatchRevision) ||
    !(
      proof.dispatchRevision < proof.reconcileRevision &&
      proof.reconcileRevision < proof.verifyRevision &&
      proof.verifyRevision < proof.successorDispatchRevision
    )
  ) {
    return { ok: false, code: 'ORDER_INVALID', reason: '事件顺序不满足 dispatch < reconcile < verify < successorDispatch' }
  }
  if (proof.eventId === proof.verifyEventId || proof.ok !== false) {
    return { ok: false, code: 'ORDER_INVALID', reason: '核回与检查事件编号冲突或检查结果不合法' }
  }

  let state: State
  try {
    state = replayPrefix(events, events.length - 1)
  } catch {
    return { ok: false, code: 'ORDER_INVALID', reason: '无法重放核回事件流' }
  }
  if (!Array.isArray(proof.events)) return { ok: false, code: 'ORDER_INVALID', reason: '缺少证明事件' }
  const nodeId = proof.events.find(e => e.type === 'reconcile')?.nodeId
  const task = nodeId ? state.nodes.find(n => n.id === nodeId) : undefined
  if (!task || !nodeId) {
    return { ok: false, code: 'SOURCE_MISMATCH', reason: '核回证据找不到对应节点' }
  }
  const runIndex = task.runs.findIndex(r => r.id === proof.runId)
  if (runIndex < 0) {
    return { ok: false, code: 'SOURCE_MISMATCH', reason: '核回证据找不到对应运行轮次' }
  }
  const expected = extractReconciliationProof(events, nodeId, runIndex, external)
  if (!expected) {
    return { ok: false, code: 'ORDER_INVALID', reason: '事件流无法构造匹配的前序核回证明' }
  }
  if (!isDeepStrictEqual(proof, expected)) {
    return { ok: false, code: 'SOURCE_MISMATCH', reason: '核回证据字段、事件编号或顺序与真实事件流不一致' }
  }
  return { ok: true }
}

function freeze(
  code: NonNullable<RecoveryAudit['code']>,
  reason: string,
  reconciliations: Record<string, ReconciliationProof> = {},
): RecoveryAudit {
  return { ok: false, frozen: true, code, reason, requiredRunIds: [], reconciliations }
}

const VALID_SNAPSHOT_STATES: Record<RecoverySnapshot['state'], true> = {
  running: true,
  ready: true,
  failed: true,
}

/**
 * Validates every external snapshot against the target plan, node, registered runs,
 * and run versions. Shared identically by preview (`auditRecovery`), approval
 * (`verifyRecoveryApproval`), replay, and direct `fold()` checks.
 */
export function validateSnapshotsForNode(
  state: State,
  task: Task,
  snapshots?: RecoverySnapshot[] | Record<string, RecoverySnapshot>,
):
  | { ok: true; canonical?: RecoverySnapshot[]; snapMap: Map<string, RecoverySnapshot> }
  | { ok: false; code: 'SOURCE_MISMATCH' | 'PREFIX_UNVERIFIED'; reason: string } {
  const snapMap = new Map<string, RecoverySnapshot>()
  if (snapshots === undefined) return { ok: true, snapMap }
  if (snapshots === null || typeof snapshots !== 'object') {
    return { ok: false, code: 'SOURCE_MISMATCH', reason: '外部快照格式非法' }
  }
  const rawList = Array.isArray(snapshots) ? snapshots : Object.values(snapshots)
  const runsById = new Map(task.runs.map(r => [r.id, r]))
  const canonical: RecoverySnapshot[] = []
  for (const s of rawList) {
    if (!s || typeof s !== 'object') {
      return { ok: false, code: 'SOURCE_MISMATCH', reason: '外部快照包含非法空项' }
    }
    if (
      typeof s.runId !== 'string' ||
      !s.runId.trim() ||
      typeof s.planId !== 'string' ||
      typeof s.nodeId !== 'string' ||
      !Number.isInteger(s.version) ||
      s.version < 1 ||
      typeof s.state !== 'string' ||
      !Object.hasOwn(VALID_SNAPSHOT_STATES, s.state)
    ) {
      return { ok: false, code: 'SOURCE_MISMATCH', reason: `外部快照 ${String(s.runId ?? '')} 缺少合法字段或状态` }
    }
    if (s.planId !== state.id || s.nodeId !== task.id) {
      return { ok: false, code: 'SOURCE_MISMATCH', reason: `外部快照 ${s.runId} 与计划或节点不匹配` }
    }
    if (snapMap.has(s.runId)) {
      return { ok: false, code: 'PREFIX_UNVERIFIED', reason: `外部快照包含重复轮次 ${s.runId}` }
    }
    const matchedRun = runsById.get(s.runId)
    if (!matchedRun) {
      return { ok: false, code: 'PREFIX_UNVERIFIED', reason: `外部快照 ${s.runId} 未在当前节点运行记录中登记` }
    }
    if (s.version !== matchedRun.version) {
      return {
        ok: false,
        code: 'SOURCE_MISMATCH',
        reason: `外部快照 ${s.runId} 版本(${s.version})与运行记录版本(${matchedRun.version})不一致`,
      }
    }
    if ((s.callId !== undefined && typeof s.callId !== 'string') ||
      (s.retirement !== undefined && (!s.retirement || !Array.isArray(s.retirement.stoppedRunIds)))) {
      return { ok: false, code: 'SOURCE_MISMATCH', reason: '调用凭据或退役记录格式不正确' }
    }
    const norm: RecoverySnapshot = {
      runId: s.runId,
      planId: s.planId,
      nodeId: s.nodeId,
      version: s.version,
      state: s.state,
      ...(s.callId !== undefined && { callId: s.callId }),
      ...(s.sha256 !== undefined && { sha256: s.sha256 }),
      ...(s.approvalCardId !== undefined && { approvalCardId: s.approvalCardId }),
      ...(s.retirement !== undefined && {
        retirement: {
          stoppedRunIds: [...s.retirement.stoppedRunIds],
          nextRunId: s.retirement.nextRunId,
          approvalCardId: s.retirement.approvalCardId,
        },
      }),
    }
    snapMap.set(norm.runId, norm)
    canonical.push(norm)
  }
  canonical.sort((a, b) => a.runId.localeCompare(b.runId))
  return { ok: true, canonical, snapMap }
}

/**
 * Normalizes trusted external recovery snapshots into a deterministic, sorted,
 * canonical array suitable for both single-context digest hashing and event-envelope replay.
 */
export function normalizeRecoverySnapshots(
  snapshots?: RecoverySnapshot[] | Record<string, RecoverySnapshot>,
): RecoverySnapshot[] | undefined {
  if (snapshots === undefined) return undefined
  const rawList = Array.isArray(snapshots) ? snapshots : Object.values(snapshots)
  const canonical: RecoverySnapshot[] = []
  for (const s of rawList) {
    if (!s || typeof s !== 'object') continue
    canonical.push({
      runId: s.runId,
      planId: s.planId,
      nodeId: s.nodeId,
      version: s.version,
      state: s.state,
      ...(s.callId !== undefined && { callId: s.callId }),
      ...(s.sha256 !== undefined && { sha256: s.sha256 }),
      ...(s.approvalCardId !== undefined && { approvalCardId: s.approvalCardId }),
      ...(s.retirement !== undefined && {
        retirement: {
          stoppedRunIds: [...s.retirement.stoppedRunIds],
          nextRunId: s.retirement.nextRunId,
          approvalCardId: s.retirement.approvalCardId,
        },
      }),
    })
  }
  canonical.sort((a, b) => a.runId.localeCompare(b.runId))
  return canonical
}

/**
 * Full recovery audit over real events + optional external planner snapshots.
 * Handles R01 (reconciled A -> only B; pending A -> A,B), R02 (missing reason/credentials,
 * swapped event IDs, sequence gaps -> freeze with zero dispatch), and R03 (evidenceDigest binding).
 */
export function auditRecovery(
  events: Event[],
  state: State,
  nodeId: string,
  snapshots?: RecoverySnapshot[] | Record<string, RecoverySnapshot>,
): RecoveryAudit {
  const stream = contiguousEvents(events)
  if (!stream.ok || stream.planId !== state.id) {
    return freeze('ORDER_INVALID', stream.reason ?? '事件流顺序缺口或计划来源不一致')
  }
  const task: Task | undefined = state.nodes.find(n => n.id === nodeId)
  if (!task || task.phase !== 'unresolved') {
    return freeze('NOT_UNRESOLVED', '节点不处于未决恢复状态')
  }
  const card = state.cards.find(c => c.kind === 'recovery' && c.nodeId === nodeId)
  const latestRun = task.runs.at(-1)
  if (!card || !latestRun || card.runId !== latestRun.id) {
    return freeze('PREFIX_UNVERIFIED', '缺少匹配的未决恢复卡片或最新轮次记录')
  }

  // Every historical run must have an end timestamp and non-empty reason
  for (const run of task.runs) {
    if (!run.end || !run.reason?.trim()) {
      return freeze('MISSING_REASON', `轮次 ${run.id} 缺少结束时间或原因，无法确认上次执行状态`)
    }
  }

  const checkedSnaps = validateSnapshotsForNode(state, task, snapshots)
  if (!checkedSnaps.ok) {
    return freeze(checkedSnaps.code, checkedSnaps.reason)
  }
  const canonicalSnapshots = checkedSnaps.canonical
  const snapMap = checkedSnaps.snapMap
  for (const snap of snapMap.values()) {
    // Retirement may change state, never the identity of an approved call.
    if (events.some(e => e.recoverySnapshots?.some(approved =>
      approved.nodeId === nodeId && approved.runId === snap.runId && approved.callId && approved.callId !== snap.callId))) {
      return freeze('SOURCE_MISMATCH', '快照的运行调用标识与原批准事件不一致')
    }
    if (snap.approvalCardId !== undefined &&
      packetAtDispatch(events, nodeId, snap.runId)?.packet.approvalCardId !== snap.approvalCardId) {
      return freeze('SOURCE_MISMATCH', '执行快照的批准卡与原派发不一致')
    }
  }

  const reconciliations: Record<string, ReconciliationProof> = {}
  const verifiedPrefix: RecoveryEvidence['verifiedPrefix'] = []

  // Determine start index `first` of the currently unresolved chain
  let first = -1
  if (canonicalSnapshots !== undefined) {
    const runningIndices = task.runs
      .map((run, idx) => ({ run, idx, snap: snapMap.get(run.id) }))
      .filter(entry => entry.snap?.state === 'running' && !entry.snap.retirement)
    if (runningIndices.length !== 1) {
      return freeze('MISSING_SNAPSHOT', '缺少唯一占用中的执行快照（可能已退役或登记前中断），暂时无法确认上次执行状态')
    }
    const candidate = runningIndices[0]!
    if (
      !candidate.snap!.callId?.trim() ||
      candidate.run.version !== task.version ||
      candidate.snap!.version !== task.version
    ) {
      return freeze('MISSING_SNAPSHOT', '占用中执行快照缺少调用凭据或版本不一致')
    }
    first = candidate.idx
    // Verify suffix from `first` to end: all same version, interrupted/budget, no snapshot after `first`
    for (let i = first; i < task.runs.length; i++) {
      const r = task.runs[i]!
      if (r.version !== task.version || !['interrupted', 'budget'].includes(r.reason ?? '')) {
        return freeze('PREFIX_UNVERIFIED', `待核对链中轮次 ${r.id} 版本或中断原因异常`)
      }
      if (i > first && snapMap.has(r.id)) {
        return freeze('PREFIX_UNVERIFIED', `后继轮次 ${r.id} 存在未预期的快照，中断链不一致`)
      }
    }
  } else {
    // Pure core mode (without external snapshots): find earliest interrupted/budget run of current version
    first = task.runs.length - 1
    while (first > 0) {
      const prev = task.runs[first - 1]!
      if (prev.version !== task.version || !['interrupted', 'budget'].includes(prev.reason ?? '')) break
      // Stop if prev was actually retired or reconciled (only same-version unretired gap belongs to current chain)
      first--
    }
    if (!['interrupted', 'budget'].includes(task.runs[first]!.reason ?? '')) {
      return freeze('MISSING_REASON', '最新未决轮次缺少中断原因')
    }
  }

  // Verify every run in prefix [0, first)
  for (let i = 0; i < first; ) {
    const run = task.runs[i]!
    const snap = snapMap.get(run.id)
    if (canonicalSnapshots !== undefined && !snap) {
      return freeze('MISSING_SNAPSHOT', `前序轮次 ${run.id} 缺少外部执行快照`, reconciliations)
    }
    if (snap && !snap.callId?.trim()) {
      return freeze('MISSING_SNAPSHOT', `前序轮次 ${run.id} 缺少调用凭据`, reconciliations)
    }
    if (snap && snap.version !== run.version) {
      return freeze('SOURCE_MISMATCH', `前序轮次 ${run.id} 快照版本与运行版本不一致`, reconciliations)
    }
    if (snap?.retirement) {
      const ids = snap.retirement.stoppedRunIds
      if (snap.state !== 'failed' || !Array.isArray(ids) || !ids.length || i + ids.length > first) {
        return freeze('PREFIX_UNVERIFIED', `前序退役记录 ${run.id} 范围越界或状态异常`, reconciliations)
      }
      for (let j = 0; j < ids.length; j++) {
        const covered = task.runs[i + j]!
        if (
          covered.id !== ids[j] ||
          covered.version !== run.version ||
          !['interrupted', 'budget'].includes(covered.reason ?? '') ||
          (j > 0 && snapMap.has(covered.id))
        ) {
          return freeze('PREFIX_UNVERIFIED', `前序退役记录未覆盖连续中断轮次 ${covered.id}`, reconciliations)
        }
      }
      const nextIdx = i + ids.length
      const successor = task.runs[nextIdx]
      if (!successor || successor.id !== snap.retirement.nextRunId) {
        return freeze('PREFIX_UNVERIFIED', '前序退役后继轮次不匹配', reconciliations)
      }
      const dispatchNext = packetAtDispatch(events, nodeId, successor.id)
      const prevEndIdx = events.findIndex(e => e.id === task.runs[nextIdx - 1]!.id)
      if (
        !dispatchNext ||
        !snap.retirement.approvalCardId ||
        dispatchNext.packet.approvalCardId !== snap.retirement.approvalCardId ||
        prevEndIdx < 0 ||
        !events
          .slice(prevEndIdx + 1, dispatchNext.index)
          .some(
            e =>
              e.actor === 'user' &&
              e.command.type === 'decide' &&
              e.command.approve &&
              e.command.cardId === snap.retirement!.approvalCardId,
          )
      ) {
        return freeze('PREFIX_UNVERIFIED', '前序退役缺少匹配的本人批准事件', reconciliations)
      }
      for (let j = 0; j < ids.length; j++) {
        verifiedPrefix.push({ runId: ids[j]!, kind: 'retired' })
      }
      i = nextIdx
      continue
    }

    if (['interrupted', 'budget'].includes(run.reason ?? '')) {
      const proof = extractReconciliationProof(events, nodeId, i, snap)
      if (!proof || proof.runId !== run.id || proof.version !== run.version ||
        proof.successorRunId !== task.runs[i+1]?.id || proof.successorVersion !== task.runs[i+1]?.version) {
        return freeze('PREFIX_UNVERIFIED', `前序中断轮次 ${run.id} 既未退役也缺少可验证的核回与失败检查证据`, reconciliations)
      }
      reconciliations[run.id] = proof
      verifiedPrefix.push({ runId: run.id, kind: 'reconciled_rework', reconciliation: proof })
      i++
      continue
    }

    if (snap && run.reason === 'submit' && snap.sha256) {
      const out = task.outputs.find(o => o.runId === run.id && o.version === run.version)
      if (!out || !out.artifacts.some(a => a.sha256 === snap.sha256)) {
        return freeze('SOURCE_MISMATCH', `前序正常轮次 ${run.id} 快照摘要与产出不一致`, reconciliations)
      }
    }
    verifiedPrefix.push({ runId: run.id, kind: 'normal' })
    i++
  }

  // Verify every gap inside [first, runs.length) has an explicit user approval event between dispatches
  for (let i = first + 1; i < task.runs.length; i++) {
    const prevRun = task.runs[i - 1]!
    const nextRun = task.runs[i]!
    const left = events.findIndex(e => e.id === prevRun.id)
    const right = events.findIndex(e => e.id === nextRun.id)
    const dispatchNext = packetAtDispatch(events, nodeId, nextRun.id)
    const approved =
      left >= 0 &&
      right > left &&
      dispatchNext &&
      events
        .slice(left + 1, right)
        .some(
          e =>
            e.actor === 'user' &&
            e.command.type === 'decide' &&
            e.command.approve &&
            e.command.cardId === dispatchNext.packet.approvalCardId,
        )
    if (!approved) {
      return freeze('GAP_UNVERIFIED', `未决链中轮次 ${prevRun.id} → ${nextRun.id} 缺少本人批准事件`, reconciliations)
    }
  }

  const requiredRunIds = task.runs.slice(first).map(r => r.id)
  const oldRunId = requiredRunIds[0]!
  const callId = snapMap.get(oldRunId)?.callId
  const payload = {
    planId: state.id,
    nodeId,
    version: task.version,
    revision: state.revision,
    requiredRunIds,
    verifiedPrefix,
  }
  // Bind canonical snapshots into the digest when present so snapshot-verified digests
  // and pure-event digests can never be substituted for each other.
  const digestInput = canonicalSnapshots !== undefined
    ? { ...payload, snapshots: canonicalSnapshots }
    : payload
  const evidence: RecoveryEvidence = {
    ...payload,
    evidenceDigest: createHash('sha256').update(JSON.stringify(digestInput)).digest('hex'),
  }
  return {
    ok: true,
    frozen: false,
    oldRunId,
    ...(callId && { callId }),
    requiredRunIds,
    reconciliations,
    evidence,
  }
}

export function isStrictRecoveryApproval(
  state: State,
  request: Pick<Request, 'actor' | 'command'> & { recoverySnapshots?: RecoverySnapshot[] },
  options?: { trustedSnapshots?: RecoverySnapshot[] | Record<string, RecoverySnapshot>; requireRecoverySnapshots?: boolean },
): boolean {
  if (request.actor !== 'user' || request.command.type !== 'decide' || request.command.approve !== true) return false
  const cmd = request.command
  const recoveryCard = state.cards.find(c => c.id === cmd.cardId && c.version === cmd.version && c.kind === 'recovery')
  if (!recoveryCard?.nodeId) return false
  return (
    state.ruleVersion === 'hive-v1' ||
    options?.requireRecoverySnapshots === true ||
    options?.trustedSnapshots !== undefined ||
    request.recoverySnapshots !== undefined ||
    cmd.confirmedStopped !== undefined ||
    cmd.oldRunId !== undefined ||
    cmd.stoppedRunIds !== undefined ||
    cmd.evidenceDigest !== undefined
  )
}

type ApprovalRequest = Pick<Request, 'actor' | 'command'> & { recoverySnapshots?: RecoverySnapshot[] }
type ApprovalOptions = { trustedSnapshots?: RecoverySnapshot[] | Record<string, RecoverySnapshot>; requireRecoverySnapshots?: boolean }

/** Only the journal reader can select the historical serialization. A live
 * request can never opt out of the current proof, even by sending an Event. */
export function verifyRecoveryApproval(events: Event[], state: State, request: ApprovalRequest, options?: ApprovalOptions) {
  return checkApproval(events, state, request, false, options)
}

export function verifyRecordedRecoveryApproval(events: Event[], state: State, event: Event) {
  return checkApproval(events, state, event, event.recoveryProofVersion === undefined)
}

/** Reproduce v2 bytes only AFTER full current verification. v2 could not
 * have approved a skipped version or a non-user replacement of approval. */
function matchesV2Digest(evidence: RecoveryEvidence, snapshots: RecoverySnapshot[] | undefined, digest: string) {
  const { evidenceDigest: _, ...payload } = structuredClone(evidence)
  let changed = false
  for (const item of payload.verifiedPrefix) {
    const proof = item.reconciliation
    if (!proof?.versionSteps) continue
    const step = proof.versionSteps[0]
    if (proof.versionSteps.length !== 1 || !step || step.actor !== 'user' || step.command !== 'correctBranch' ||
      step.revision <= proof.verifyRevision || proof.successorVersion !== proof.version + 1) return false
    delete proof.versionSteps
    changed = true
  }
  const input = snapshots === undefined ? payload : { ...payload, snapshots }
  return changed && createHash('sha256').update(JSON.stringify(input)).digest('hex') === digest
}

function checkApproval(
  events: Event[], state: State, request: ApprovalRequest, recordedV2: boolean, options?: ApprovalOptions,
): { audit: RecoveryAudit; canonicalSnapshots?: RecoverySnapshot[] } | undefined {
  if (request.actor !== 'user' || request.command.type !== 'decide' || request.command.approve !== true) {
    return undefined
  }
  const cmd = request.command
  check(!('recoverySnapshots' in cmd) && !('snapshots' in cmd), 'FORBIDDEN_SOURCE')
  const recoveryCard = state.cards.find(c => c.id === cmd.cardId && c.version === cmd.version && c.kind === 'recovery')
  if (!recoveryCard?.nodeId) return undefined

  if (!isStrictRecoveryApproval(state, request, options)) return undefined

  const resolvedSnapshots = options?.trustedSnapshots !== undefined ? options.trustedSnapshots : request.recoverySnapshots
  if (options?.requireRecoverySnapshots === true) {
    check(resolvedSnapshots !== undefined, 'REVIEW_REQUIRED')
  }
  // Pass raw resolvedSnapshots into auditRecovery so malformed/null entries freeze instead of being dropped.
  const audit = auditRecovery(events, state, recoveryCard.nodeId, resolvedSnapshots)
  check(audit.ok && !audit.frozen && audit.oldRunId && audit.evidence, 'REVIEW_REQUIRED')
  const canonicalSnapshots = resolvedSnapshots !== undefined ? normalizeRecoverySnapshots(resolvedSnapshots) : undefined
  check(
    cmd.confirmedStopped === true &&
      typeof cmd.oldRunId === 'string' &&
      cmd.oldRunId === audit.oldRunId &&
      Array.isArray(cmd.stoppedRunIds) &&
      isDeepStrictEqual(cmd.stoppedRunIds, audit.requiredRunIds),
    'STOP_CONFIRMATION_REQUIRED',
  )
  const requireDigest =
    state.ruleVersion === 'hive-v1' ||
    cmd.evidenceDigest !== undefined ||
    canonicalSnapshots !== undefined ||
    options?.requireRecoverySnapshots === true
  if (requireDigest) {
    check(
      typeof cmd.evidenceDigest === 'string' &&
        /^[a-f0-9]{64}$/.test(cmd.evidenceDigest) &&
        (audit.evidence.evidenceDigest === cmd.evidenceDigest ||
          (recordedV2 && matchesV2Digest(audit.evidence, canonicalSnapshots, cmd.evidenceDigest))),
      'REVIEW_REQUIRED',
    )
  }
  return {
    audit,
    ...(canonicalSnapshots !== undefined && { canonicalSnapshots }),
  }
}
