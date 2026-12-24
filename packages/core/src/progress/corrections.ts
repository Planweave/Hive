import { budgetReached } from './usage.js'
import { materialScopeApproved } from './materials.js'
import { check, computeExclusiveBranches, decisionAffected, decisionChangeScope, hasExplicitExternalAuth, isExternalAction, nonempty, task } from './graph.js'
import type {
  Correction, CorrectionAction, CorrectionInput, CorrectionIssue, CorrectionPreview, CorrectionProposal, Event, State, Task,
} from './types.js'

const actions: CorrectionAction[] = ['retry', 'supplement', 'restart', 'revise', 'stop']
export function correctionLimit(value: number | undefined) {
  if (value === undefined) return 1
  check(Number.isSafeInteger(value) && value >= 0, 'BAD_CORRECTION_LIMIT')
  return value
}

export function correctionHold(s: State, id: string) {
  return s.corrections?.find(r =>
    (r.status === 'needs_user' || r.status === 'stopped') && r.affectedNodeIds.includes(id))
}

/** Follow all participating chains, not just the last writer at a join.
 * A shared future consumer does not couple two independent producers. */
function lineage(s: State, roots: Set<string>, affected: Task[], failed?: Task) {
  const ids = new Set(affected.map(n => n.id))
  const origins = new Set(roots)
  if (failed) origins.add(failed.id)
  const history = s.corrections ?? []
  const chains = new Set<string>()
  for (const id of origins) {
    const chain = task(s, id).correctionChainId
    if (chain) chains.add(chain)
  }
  for (const r of history) {
    if (ids.has(r.nodeId) || (r.failedNodeId && ids.has(r.failedNodeId)) ||
        r.affectedNodeIds.some(id => origins.has(id))) {
      for (const id of r.chainIds ?? [r.chainId]) chains.add(id)
    }
  }
  const counts = new Map<string, number>()
  const oneOff = new Set<string>()
  for (const r of history) {
    for (const id of r.chainIds ?? [r.chainId]) {
      if (!chains.has(id)) continue
      if (r.status === 'resolved') oneOff.add(id)
      if (r.status === 'applied' && r.actor === 'system') counts.set(id, (counts.get(id) ?? 0) + 1)
    }
  }
  const chainIds = [...chains]
  chainIds.sort((a,b) => Number(oneOff.has(b)) - Number(oneOff.has(a)) ||
    (counts.get(b) ?? 0) - (counts.get(a) ?? 0))
  const chainId = chainIds[0]
  return { ...(chainId && { chainId }), ...(chainIds.length > 1 && { chainIds }),
    attempt: chainId ? counts.get(chainId) ?? 0 : 0 }
}

function impact(s: State, root: Task, pending?: Correction, failed?: Task, stopping = false) {
  const { unselectedIds } = computeExclusiveBranches(s)
  const roots = new Set([root.id, ...(pending?.issues ?? []).map(i => i.nodeId)])
  const held = new Set<string>()
  for (const n of s.nodes) {
    // A held join need not be restarted by the other producer. A stop,
    // however, removes a required input even if somebody else holds the join.
    // An existing stop takes precedence over any earlier pending handoff.
    if (n.phase !== 'pending' || roots.has(n.id)) continue
    if (s.corrections?.some(r => r !== pending && r.affectedNodeIds.includes(n.id) &&
      (r.status === 'stopped' || (!stopping && r.status === 'needs_user')))) held.add(n.id)
  }
  const excluded = new Set([...unselectedIds, ...held])
  const descendants = new Set<string>()
  for (const id of roots) for (const child of decisionAffected(s, id, excluded)) descendants.add(child)
  // Reopening a choice lifts its old exclusion. A live join beyond an
  // inactive input may now require that input. Never cross a separate hold.
  if (!stopping) {
    for (const id of descendants) {
      if (task(s, id).kind !== 'decision' || excluded.has(id)) continue
      for (const child of decisionChangeScope(s, id, undefined, held)) descendants.add(child)
    }
  }
  const active = s.nodes.filter(n => !excluded.has(n.id))
  const affected = active.filter(n => descendants.has(n.id))
  const reused = active.filter(n => !descendants.has(n.id) && n.phase === 'done' && !correctionHold(s, n.id))
  const minutes = new Map<string, number>()
  let estimatedMinutes: number | null = 0
  for (const n of affected) {
    const worker = n.kind === 'ai' || n.kind === 'tool'
    if (worker && n.minutes === undefined) {
      estimatedMinutes = null
      break
    }
    const end = n.dependsOn.reduce((a, id) => Math.max(a, minutes.get(id) ?? 0), 0) + (worker ? n.minutes! : 0)
    minutes.set(n.id, end)
    estimatedMinutes = Math.max(estimatedMinutes, end)
  }
  return { affected, reused, ...lineage(s, roots, affected, failed), estimatedMinutes, unselectedIds }
}

function inspect(s: State, input: CorrectionInput, failed?: Task): CorrectionPreview {
  const { action, nodeId, revision, instruction, correctionId } = input
  check(revision === s.revision, 'STALE_REVISION')
  check(actions.includes(action), 'BAD_CORRECTION_ACTION')
  if (action === 'revise' || action === 'supplement' || instruction !== undefined) nonempty(instruction)
  if (input.reason !== undefined) nonempty(input.reason)
  const root = task(s, nodeId)
  const pending = correctionId === undefined ? undefined : s.corrections?.find(r =>
    r.id === correctionId && r.nodeId === nodeId && r.status === 'needs_user')
  const { affected, reused, chainId, chainIds, attempt, estimatedMinutes, unselectedIds } = impact(s, root, pending, failed, action === 'stop')
  const blockers = new Set<string>()
  if (s.stage !== 'active' || !s.confirmation || s.ruleVersion !== 'hive-v1') blockers.add('NOT_ACTIVE')
  if (unselectedIds.has(nodeId)) blockers.add('INACTIVE_BRANCH')
  if (correctionId !== undefined && !pending) blockers.add('STALE_CORRECTION')
  if (action === 'retry' || action === 'supplement' || action === 'stop') {
    if (!pending) blockers.add('STALE_CORRECTION')
  }
  if (root.kind === 'signoff') blockers.add('BAD_CORRECTION_SOURCE')
  for (const n of affected) {
    if (n.phase === 'running' || n.phase === 'unresolved' || (n.phase === 'submitted' && n !== failed)) {
      blockers.add('REVIEW_REQUIRED')
    }
  }
  if (action !== 'stop') {
    for (const n of affected) {
      const held = correctionHold(s, n.id)
      if (held && held !== pending) blockers.add('CORRECTION_PENDING')
      if (n.phase === 'failed' && s.cards.some(c => c.kind === 'failure' && c.nodeId === n.id)) blockers.add('FAILURE_REQUIRED')
      if (n.signedCardId || s.signed.some(r => r.manifest.some(m => m.runId === n.current))) blockers.add('SIGNED')
      if (isExternalAction(n) && n.runs.length) blockers.add('EXTERNAL_ACTION')
      if (s.proposal?.affected.includes(n.id)) blockers.add('STALE_CHANGE')
      if (failed && (n.decisionRecord?.actor === 'user' ||
        (n.answer && (n.kind === 'user' || (n.kind === 'decision' && !n.decisionRecord))))) {
        blockers.add('USER_DECISION_REQUIRED')
      }
      if (failed && isExternalAction(n)) blockers.add('EXTERNAL_ACTION')
    }
    if (!hasExplicitExternalAuth(s, root) || pending?.issues?.some(i => !hasExplicitExternalAuth(s, task(s, i.nodeId)))) {
      blockers.add('AUTHORIZATION_REQUIRED')
    }
  }
  return {
    planId: s.id, nodeId, revision, action,
    reason: input.reason ?? pending?.reason ?? '从此节点重新开始',
    affectedNodeIds: affected.map(n => n.id), reusedNodeIds: reused.map(n => n.id),
    ...(chainId && { chainId }), ...(chainIds && { chainIds }), attempt, limit: correctionLimit(s.autoCorrectionLimit),
    blockers: [...blockers], allowed: !blockers.size, estimatedMinutes: action === 'stop' ? 0 : estimatedMinutes,
  }
}

export function previewCorrection(s: State, input: Omit<CorrectionInput, 'action'> & { action?: CorrectionAction }) {
  const result = inspect(s, { ...input, action: input.action ?? 'restart' })
  if (s.stage === 'active' && input.action !== 'stop' && !materialScopeApproved(s)) {
    result.allowed = false
    result.blockers.push('MATERIAL_AUTHORIZATION_REQUIRED')
  }
  return result
}

function snapshot(n: Task): Correction['previous'][number] {
  return {
    nodeId: n.id, version: n.version, instruction: n.instruction, phase: n.phase,
    ...(n.current && { runId: n.current }), ...(n.answer && { answer: n.answer }),
    ...(n.phase === 'running' && { runId: n.runs.at(-1)!.id }),
  }
}

function record(s: State, event: Event, preview: CorrectionPreview, status: Correction['status'],
  instruction?: string, failed?: Task, help?: string, evidence?: CorrectionProposal['evidence']) {
  const { nodeId, affectedNodeIds, reusedNodeIds, reason, attempt, limit } = preview
  const chainId = preview.chainId ?? event.id
  const r: Correction = {
    id: event.id, chainId, nodeId, revision: event.revision, at: event.at, actor: failed ? 'system' : 'user',
    ...(preview.chainIds && { chainIds: [...preview.chainIds] }),
    affectedNodeIds, reusedNodeIds, reason, attempt: attempt + Number(!!failed && status === 'applied'),
    limit, status, actions: status === 'needs_user' ? [...actions] : [],
    previous: affectedNodeIds.map(id => snapshot(task(s, id))),
    ...(instruction && { instruction }), ...(failed && { failedNodeId: failed.id }),
    ...(help && { help }), ...(evidence && { evidence: structuredClone(evidence) }),
  }
  s.corrections ??= []
  s.corrections.push(r)
  return r
}

/** Invalidation never turns an open evidence gap into a fresh, answerable
 * comparison. A prior personal requirement survives removal of the spec. */
export function reopenDecision(s: State, n: Task, supersededBy: string) {
  if (n.kind !== 'decision') return
  if (n.decisionRecord?.actor === 'user' || n.decision?.requireUserDecision) n.requireUserDecision = true
  if (n.phase === 'done') {
    for (const pref of s.preferences ?? []) if (pref.nodeId === n.id && pref.active !== false) {
      pref.active = false
      pref.supersededBy = supersededBy
    }
  }
  if (n.researchEvidenceNodeIds?.length) {
    const card = s.cards.find(c => c.nodeId === n.id && c.kind === 'decision' && c.decision)
    if (card) n.suspendedQuestion = structuredClone(card)
    delete n.decision
  } else if (n.decision) {
    n.decision = { ...n.decision, questionVersion: n.decision.questionVersion + 1 }
  }
  delete n.decisionRecord
  delete n.withdrawal
}

export function recordReturn(s: State, event: Event, roots: string[], reopened: Task[], reason: string) {
  if (s.ruleVersion !== 'hive-v1') return
  const ids = new Set([...roots, ...reopened.map(n => n.id)])
  const affected = s.nodes.filter(n => ids.has(n.id))
  const { unselectedIds } = computeExclusiveBranches(s)
  const preview: CorrectionPreview = {
    planId: s.id, action: 'restart', nodeId: roots[0]!, revision: s.revision,
    reason, affectedNodeIds: affected.map(n => n.id),
    reusedNodeIds: s.nodes.filter(n => n.phase === 'done' && !ids.has(n.id) && !unselectedIds.has(n.id)).map(n => n.id),
    ...lineage(s, new Set(roots), affected), limit: correctionLimit(s.autoCorrectionLimit),
    allowed: true, blockers: [], estimatedMinutes: null,
  }
  const r = record(s, event, preview, 'applied')
  for (const n of affected) {
    n.branchId = r.id
    n.correctionChainId = r.chainId
  }
}

function fork(s: State, r: Correction) {
  const scope = new Set(r.affectedNodeIds)
  for (const id of scope) {
    const n = task(s, id)
    n.version++
    n.branchId = r.id
    n.correctionChainId = r.chainId
    if (r.actor === 'user') n.approvalCardId = r.id
    reopenDecision(s, n, r.id)
    delete n.current
    delete n.checkpoint
    delete n.checkpointVersion
    delete n.answer
    delete n.waiting
    delete n.startedAt
    delete n.endedAt
    delete n.feedback
    n.phase = 'pending'
    const issue = r.issues?.findLast(i => i.nodeId === id)
    if (issue) {
      n.feedback = issue.reason
      if (issue.instruction) n.instruction = issue.instruction
    }
    if (id === r.nodeId) {
      if (r.instruction) n.instruction = r.instruction
      n.feedback = r.reason
      if (r.actor === 'system') {
        n.rounds++
        n.phase = 'needs_rework'
        if (n.rounds >= 2) n.modelTier = n.modelTier === 'cheap' ? 'medium' : 'strong'
      }
    }
  }
  // Remove actions only after saving the identity of any suspended question.
  s.cards = s.cards.filter(c => !(c.nodeId && scope.has(c.nodeId)) &&
    !(c.kind === 'signoff' && (!c.nodeId || c.targets.some(id => scope.has(id)))))
}

export function correctBranch(s: State, event: Event, input: CorrectionInput) {
  const preview = inspect(s, input)
  check(preview.allowed, preview.blockers[0] ?? 'BAD_CORRECTION')
  const pending = s.corrections?.find(c => c.id === input.correctionId)
  if (pending) {
    pending.status = 'resolved'
    pending.actions = []
  }
  const stop = input.action === 'stop'
  const supplement = input.action === 'supplement' || input.action === 'retry'
  const instruction = supplement && input.instruction
    ? [task(s, input.nodeId).instruction, input.instruction].join('\n')
    : input.instruction ?? pending?.instruction
  const r = record(s, event, preview, stop ? 'stopped' : 'applied', instruction)
  if (pending?.issues) r.issues = structuredClone(pending.issues)
  if (pending?.evidence) r.evidence = structuredClone(pending.evidence)
  if (!stop) fork(s, r)
  else {
    const scope = new Set(r.affectedNodeIds)
    s.cards = s.cards.filter(c => !c.nodeId || !scope.has(c.nodeId) ||
      c.kind === 'recovery' || c.kind === 'budget')
  }
}

/** A failed check, the automatic attempt or handoff, and its affected versions
 * are folded from one journal event under BEGIN IMMEDIATE. */
export function failedCheck(s: State, event: Event, failed: Task, reason: string, proposal: CorrectionProposal = {}) {
  const nodeId = proposal.nodeId ?? failed.id
  if (proposal.instruction !== undefined) nonempty(proposal.instruction)
  if (proposal.help !== undefined) nonempty(proposal.help)
  check(proposal.needsHuman === undefined || typeof proposal.needsHuman === 'boolean', 'BAD_CORRECTION')
  const { unselectedIds } = computeExclusiveBranches(s)
  const ancestors = new Set([failed.id])
  for (const id of ancestors) for (const dep of task(s, id).dependsOn) if (!unselectedIds.has(dep)) ancestors.add(dep)
  const root = task(s, nodeId)
  check(ancestors.has(nodeId) && (root.kind === 'ai' || root.kind === 'tool') &&
    (root === failed || root.phase === 'done'), 'BAD_CORRECTION_SOURCE')
  if (proposal.evidence !== undefined) {
    check(Array.isArray(proposal.evidence), 'BAD_CORRECTION_EVIDENCE')
    for (const ref of proposal.evidence) {
      check(ref && ancestors.has(ref.nodeId), 'BAD_CORRECTION_EVIDENCE')
      const source = task(s, ref.nodeId)
      const output = source.outputs.find(o => o.runId === source.current)
      check(source.version === ref.version && source.current === ref.runId && output?.version === ref.version &&
        output.artifacts.some(a => a.sha256 === ref.sha256), 'STALE_REVIEW')
      nonempty(ref.quote)
    }
    check(proposal.needsHuman || proposal.evidence.some(ref => ref.nodeId === nodeId), 'BAD_CORRECTION_EVIDENCE')
  }
  const issue: CorrectionIssue = {
    ...structuredClone(proposal), nodeId, failedNodeId: failed.id, eventId: event.id, revision: event.revision, reason,
  }
  const held = correctionHold(s, failed.id)
  if (held?.status === 'needs_user') {
    // A sibling was already in flight when the first check asked for help.
    // Preserve both results under one actionable handoff, with no new grant.
    held.issues ??= []
    held.issues.push(issue)
    held.reason += '\n' + reason
    if (proposal.help) held.help = [held.help, proposal.help].filter(Boolean).join('\n')
    if (proposal.evidence) held.evidence = [...held.evidence ?? [], ...structuredClone(proposal.evidence)]
    const merged = inspect(s, { nodeId: held.nodeId, action: 'retry', correctionId: held.id, revision: s.revision }, failed)
    held.affectedNodeIds = merged.affectedNodeIds
    held.reusedNodeIds = merged.reusedNodeIds
    held.previous = merged.affectedNodeIds.map(id => snapshot(task(s, id)))
    held.attempt = merged.attempt
    if (merged.chainId) held.chainId = merged.chainId
    if (merged.chainIds) held.chainIds = merged.chainIds
    for (const id of held.affectedNodeIds) task(s, id).correctionChainId = held.chainId
    failed.phase = 'failed'
    failed.endedAt = event.at
    failed.feedback = reason
    return
  }
  const preview = inspect(s, { nodeId, revision: s.revision, action: 'restart', reason }, failed)
  const exhausted = preview.attempt >= preview.limit
  // A grant issued in response to a handoff is for that attempt only. This
  // applies even when the original handoff was early (e.g. missing input).
  const participants = new Set(preview.chainIds ?? [preview.chainId])
  const oneOff = s.corrections?.some(r => r.status === 'resolved' &&
    (r.chainIds ?? [r.chainId]).some(id => participants.has(id)))
  const budget = budgetReached(s)
  if (proposal.needsHuman || exhausted || oneOff || budget || !preview.allowed) {
    const help = proposal.help ?? (budget ? '请先核对预算' : oneOff ? '本次重试已结束，请确认下一步' :
      exhausted ? '自动纠正次数已用完，请补充要求或明确再试一次' :
      !preview.allowed ? '请先核对受影响的操作和批准' : '请补充必要信息')
    const r = record(s, event, preview, 'needs_user', proposal.instruction, failed, help, proposal.evidence)
    r.issues = [issue]
    failed.phase = 'failed'
    failed.endedAt = event.at
    failed.feedback = reason
    for (const id of r.affectedNodeIds) task(s, id).correctionChainId = r.chainId
    return
  }
  fork(s, record(s, event, preview, 'applied', proposal.instruction, failed, undefined, proposal.evidence))
}
