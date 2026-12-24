import { correctionHold, previewCorrection } from './corrections.js'
import { hasBindings, hasOriginals, materialScopeApproved } from './materials.js'
import { createHash } from 'node:crypto'
import {
  check,
  computeExclusiveBranches,
  hasExplicitExternalAuth,
  isOptionExclusiveNode,
  paused,
  requiredInputs,
  schedule,
  task,
  validateDraft,
} from './graph.js'
import { currentOutput, stoppedIds } from './flow.js'
import type { Card, ManifestItem, MaterialRef, Output, Policy, State, Status, Task } from './types.js'

export interface ProjectedNode extends Task {
  status: Status
  executor: 'ai' | 'script' | 'user'
  blockedBy: string[]
  saving: boolean
  branchStopped?: boolean
  runId?: string
}

export interface PlanView extends Omit<State, 'nodes'> {
  stoppedNodeIds?: string[]
  nodes: ProjectedNode[]
  strategies: { policy: Policy; targets: Pick<Task, 'id' | 'title' | 'why' | 'gate'>[] }[]
  dispatchable: string[]
  inbox: {
    todos: string[]
    observations: string[]
    checks: string[]
    decisions: Card[]
    signoffs: Card[]
  }
  summary?: string
  eta?: string
  deadlineAtRisk?: boolean
  readOnly?: boolean
  isolated?: boolean
}

export interface TaskPacket {
  planId: string
  goal: string
  success: string
  contextFiles: string[] | undefined
  nodeId: string
  kind: Task['kind']
  capability: string | undefined
  toolId: string | undefined
  runId: string
  version: number
  modelTier: Task['modelTier']
  instruction: string
  policy: Policy
  why: string
  gate: string
  feedback: string | undefined
  checkpoint: string | undefined
  checkpointVersion: number | undefined
  approvalCardId: string | undefined
  inputs: { id: string; answer: string | undefined; output: Output | undefined }[]
  inputDigest: string
  materialRefs?: MaterialRef[]
  purpose: Task['purpose'] | undefined
  signedManifest: ManifestItem[] | undefined
  choices: string[] | undefined
}

function status(s: State, n: Task, unselectedIds: Set<string>): Status {
  if (n.phase === 'done' || n.phase === 'failed') return n.phase
  if (n.phase === 'running' && s.stage === 'tripped') return 'running'
  if (
    paused(s, n) ||
    s.stage === 'cancelled' ||
    unselectedIds.has(n.id) ||
    ((n.phase === 'ready' || n.phase === 'needs_rework') && !hasExplicitExternalAuth(s, n))
  ) {
    return 'paused'
  }
  if (n.phase === 'running') return 'running'
  if (n.phase.startsWith('waiting_') || n.phase === 'submitted') return 'waiting'
  return 'planned'
}

type Target = Pick<Task, 'id' | 'title' | 'why' | 'gate'>

function estimateRemainingMinutes(
  s: State,
  excludeWaitingDecision: boolean,
  unselectedIds: Set<string>,
): number | undefined {
  // Explicitly unselected exclusive branches do not enter remaining duration;
  // selected nodes awaiting explicit authorization stay incomplete and count toward remaining work.
  const incomplete = s.nodes.filter(n => n.phase !== 'done' && !unselectedIds.has(n.id))
  if (!incomplete.length) return 0
  const executableIncomplete = incomplete.filter(n => n.kind === 'ai' || n.kind === 'tool')
  if (!executableIncomplete.length) {
    return incomplete.every(n => n.minutes !== undefined)
      ? incomplete.reduce((sum, n) => sum + (n.minutes ?? 0), 0)
      : undefined
  }
  if (executableIncomplete.some(n => n.minutes === undefined)) return undefined
  // Critical-path remaining duration over active incomplete nodes
  const memo = new Map<string, number>()
  const doneSet = new Set(s.nodes.filter(n => n.phase === 'done').map(n => n.id))
  const byId = new Map(s.nodes.map(n => [n.id, n]))
  function dist(id: string): number {
    if (doneSet.has(id) || unselectedIds.has(id)) return 0
    if (memo.has(id)) return memo.get(id)!
    const n = byId.get(id)!
    const prev = n.dependsOn.reduce((max, dep) => Math.max(max, dist(dep)), 0)
    const self =
      excludeWaitingDecision && n.kind === 'decision' && (n.phase === 'waiting_human' || n.phase === 'waiting_external')
        ? 0
        : (n.minutes ?? 0)
    const total = prev + self
    memo.set(id, total)
    return total
  }
  return incomplete.reduce((max, n) => Math.max(max, dist(n.id)), 0)
}

function correctionSummary(corrections: State['corrections'], nodes: ProjectedNode[]) {
  const pending = corrections?.filter(c => c.status === 'needs_user')
  if (!pending?.length) return undefined
  if (pending.some(c => c.actions.length)) return '自动纠正已暂停，等你处理'
  const held = new Set(pending.flatMap(c => c.affectedNodeIds))
  const related = nodes.filter(n => held.has(n.id))
  const checking = related.some(n => n.phase === 'submitted' && n.status === 'waiting')
  const running = related.some(n => n.phase === 'running')
  if (checking && running) return '正在等待并行任务返回，系统正在检查已提交的结果'
  if (checking) return '系统正在检查并行任务的结果'
  if (running) return '正在等待并行任务返回结果'
  if (related.some(n => n.phase === 'unresolved')) return '并行任务已中断，待核实执行状态'
  return undefined
}

function deriveV1Meta(s: State, nodes: ProjectedNode[], unselectedIds: Set<string>, corrections: State['corrections']) {
  const waitingDecision = nodes.find(n => n.kind === 'decision' && n.phase === 'waiting_human' && !correctionHold(s, n.id))
  const waitingGap = nodes.find(n => n.kind === 'decision' && n.phase === 'waiting_external' && !correctionHold(s, n.id))
  const remaining = estimateRemainingMinutes(s, Boolean(waitingDecision || waitingGap), unselectedIds)
  const runningReusable = nodes.some(
    n =>
      n.phase === 'running' &&
      n.reusable === true &&
      !isOptionExclusiveNode(n) &&
      !n.requiresExplicitAuthorization,
  )
  const reusablePendingOrRunning = nodes.some(
    n =>
      n.phase !== 'done' &&
      !unselectedIds.has(n.id) &&
      n.reusable === true &&
      !isOptionExclusiveNode(n) &&
      !n.requiresExplicitAuthorization &&
      hasExplicitExternalAuth(s, n) &&
      !n.toolTags?.some(tag => tag === 'purchase' || tag === 'external_write'),
  )
  const awaitingAuthNode = nodes.find(
    n =>
      (n.phase === 'ready' || n.phase === 'needs_rework') &&
      !unselectedIds.has(n.id) &&
      !hasExplicitExternalAuth(s, n),
  )

  let eta: string | undefined
  if (s.stage === 'stopped') eta = '已停止'
  else if (s.stage === 'signed' || s.stage === 'completed') eta = '已完成'
  else if (waitingDecision || waitingGap) {
    eta = !reusablePendingOrRunning && remaining !== undefined ? `选择后约 ${remaining} 分钟` : '待选择后更新'
  } else if (remaining !== undefined) {
    eta = remaining === 0 ? '已完成' : `约 ${remaining} 分钟`
  } else if (s.stage === 'active') {
    eta = '待选择后更新'
  }

  const activeNodes = nodes.filter(n => !unselectedIds.has(n.id))
  const correction = correctionSummary(corrections, nodes)
  let summary: string
  if (s.stage === 'draft') summary = s.validation?.canConfirm ? '草稿校验通过，待确认启动' : (s.validation?.message ?? '草稿待核对')
  else if (s.stage === 'redraft') summary = s.feedback ?? '缺少交付物，需重新规划'
  else if (s.stage === 'completed') summary = '已完成，无需签收'
  else if (s.stage === 'signed') summary = '已签收'
  else if (s.stage === 'stopped') summary = '分支已停止，没有待执行工作'
  else if (s.stage === 'cancelled') summary = '计划已取消'
  else if (s.stage === 'tripped') summary = '已触及预算或轮次上限'
  else if (!materialScopeApproved(s)) summary = '原件用途未核实，请本人核对材料并重新建稿'
  else if (correction) summary = correction
  else if (waitingGap) summary = waitingGap.waiting?.reason ?? '缺少可比证据'
  else if (waitingDecision && activeNodes.some(n => n.reusable && n.phase !== 'done' && !hasExplicitExternalAuth(s, n))) {
    summary = '等你选择 · 共用材料待授权'
  } else if (waitingDecision) {
    summary = runningReusable
      ? '等你选择 · 正在推进共用材料'
      : !reusablePendingOrRunning && activeNodes.some(n => n.reusable && n.phase === 'done')
        ? `共用材料已备好 · ${eta ?? '待选择后继续'}`
        : '等你选择'
  } else if (s.cards.some(c => c.kind === 'signoff')) summary = '待逐件预览并签收'
  else if (nodes.some(n => n.phase === 'running')) {
    const active = nodes.find(n => n.phase === 'running')!
    summary = `正在执行「${active.title}」`
  } else if (awaitingAuthNode) {
    summary = `待显式授权后继续「${awaitingAuthNode.title}」`
  } else summary = `${activeNodes.filter(n => n.phase === 'done').length}/${activeNodes.length} 步完成`

  let deadlineAtRisk: boolean | undefined
  if (s.deadline && s.stage !== 'stopped') {
    const deadlineMs = Date.parse(s.deadline.includes('T') ? s.deadline : `${s.deadline}T23:59:59Z`)
    const nowMs = Date.parse(s.updatedAt)
    if (Number.isFinite(deadlineMs) && Number.isFinite(nowMs)) {
      const projectedEnd = nowMs + (remaining ?? 0) * 60000
      deadlineAtRisk = projectedEnd > deadlineMs
    }
  }

  return {
    summary,
    ...(eta !== undefined && { eta }),
    ...(deadlineAtRisk !== undefined && { deadlineAtRisk }),
    readOnly: false,
    isolated: false,
  }
}

/** A target is the active short-term objective (one graph node), never a pending suggestion. */
export function project(s: State): PlanView {
  if (s.stage === 'draft' && hasOriginals(s) && !hasBindings(s)) s = { ...s, validation: validateDraft(s) }
  const { unselectedIds } = computeExclusiveBranches(s)
  const stopped = stoppedIds(s)
  const inactive = new Set([...unselectedIds, ...stopped])
  const groups = new Map<Policy, Target[]>()
  const nodes: ProjectedNode[] = s.nodes.map(n => {
    const state: Status = stopped.has(n.id) ? 'paused' : status(s, n, unselectedIds)
    if (s.stage === 'active' && (state === 'running' || state === 'waiting')) {
      const group = groups.get(n.policy) ?? []
      group.push({ id: n.id, title: n.title, why: n.why, gate: n.gate })
      groups.set(n.policy, group)
    }
    const executor = n.kind === 'ai' ? 'ai' : n.kind === 'tool' ? 'script' : 'user'
    const { suspendedQuestion: _suspendedQuestion, ...visible } = n
    return {
      ...visible, status: state, executor,
      ...(stopped.has(n.id) && { branchStopped: true }),
      ...(n.researchEvidenceNodeIds && { researchEvidenceNodeIds: n.researchEvidenceNodeIds.filter(id => !unselectedIds.has(id)) }),
      blockedBy: requiredInputs(s, n, unselectedIds).filter(id => task(s, id).phase !== 'done'),
      saving: s.proposal?.saving.includes(n.id) ?? false,
      ...((n.phase === 'running' || n.phase === 'unresolved') && { runId: n.runs.at(-1)!.id }),
    }
  })
  const strategies = [...groups].map(([policy, targets]) => ({ policy, targets }))
  const ids = (kind: Task['phase']) => nodes.filter(n => n.phase === kind && n.status === 'waiting').map(n => n.id)
  // Use the same available actions for both the list summary and the handoff.
  const corrections = s.corrections?.map(c => {
    if (c.status !== 'needs_user') return c
    const input = { nodeId: c.nodeId, correctionId: c.id, revision: s.revision }
    if (previewCorrection(s, input).allowed) return c
    const canStop = previewCorrection(s, { ...input, action: 'stop' }).allowed
    return { ...c, actions: canStop ? ['stop' as const] : [] }
  })
  const v1Meta = s.ruleVersion === 'hive-v1' ? deriveV1Meta(s, nodes, inactive, corrections) : {}
  return structuredClone({
    ...s, ...v1Meta, nodes, strategies, dispatchable: schedule(s),
    ...(s.ruleVersion === 'hive-v1' && { stoppedNodeIds: [...stopped] }),
    ...(corrections && { corrections }),
    inbox: {
      todos: ids('waiting_user'), observations: ids('waiting_external'), checks: ids('submitted'),
      decisions: s.cards.filter(c => c.kind !== 'signoff'),
      signoffs: s.cards.filter(c => c.kind === 'signoff'),
    },
  })
}

export function packet(s: State, id: string): TaskPacket | null {
  const n = task(s, id)
  if (n.phase !== 'running' || (s.stage !== 'active' && s.stage !== 'tripped')) return null
  const run = n.runs.at(-1)!
  check(n.approvalCardId && run.version === n.version, 'UNAPPROVED_PACKET')
  const { unselectedIds } = computeExclusiveBranches(s)
  const inputs = n.dependsOn.filter(dep => !unselectedIds.has(dep)).map(dep => {
    const d = task(s, dep)
    return { id: dep, answer: d.answer, output: currentOutput(d) }
  })
  const signedManifest = n.purpose === 'export'
    ? s.signed.find(r => r.cardId === task(s, n.dependsOn[0]!).signedCardId)?.manifest
    : undefined
  check(n.purpose !== 'export' || signedManifest, 'UNSIGNED_EXPORT')
  // Legacy packet reconstruction must retain the original contextFiles exactly.
  const scoped = hasBindings(s)
  check(!scoped || materialScopeApproved(s), 'MATERIAL_AUTHORIZATION_REQUIRED')
  const binding = n.materialRefs == null ? {} : { materialRefs: n.materialRefs }
  const inputDigest = createHash('sha256').update(JSON.stringify({ inputs, signedManifest, ...binding })).digest('hex')
  return structuredClone({
    planId: s.id, goal: s.goal, success: s.success, contextFiles: scoped ? [] : s.contextFiles, ...binding,
    nodeId: n.id, kind: n.kind, capability: n.capability, toolId: n.toolId, runId: run.id,
    version: n.version, modelTier: n.modelTier, instruction: n.instruction,
    policy: n.policy, why: n.why, gate: n.gate, feedback: n.feedback,
    checkpoint: n.checkpointVersion === n.version ? n.checkpoint : undefined,
    checkpointVersion: n.checkpointVersion, approvalCardId: n.approvalCardId, inputs, inputDigest,
    purpose: n.purpose, signedManifest, choices: n.choices,
  })
}
