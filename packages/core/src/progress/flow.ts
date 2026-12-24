import { correctionHold, reopenDecision } from './corrections.js'
import { validSources } from './materials.js'
import { evaluateDecision, rememberComparisons } from './decision.js'
import {
  affected,
  assertReplayable,
  canDeliver,
  check,
  computeExclusiveBranches,
  decisionChangeScope,
  isCheck,
  isOptionExclusiveNode,
  nonempty,
  paused,
  requiredInputs,
  signoffTargets,
  strategy,
  task,
  time,
} from './graph.js'
import type { Card, Change, DecisionSpec, PlanLog, State, Task, Output, ManifestItem } from './types.js'

export function addLog(s: State, entry: PlanLog) {
  s.logs ??= []
  s.logs.push(entry)
}

export function manifest(s: State, targets: string[]): ManifestItem[] {
  check(targets.length, 'MISSING_DELIVERABLE')
  return targets.flatMap(nodeId => {
    const n = task(s, nodeId)
    const o = currentOutput(n)
    check(canDeliver(n) && n.phase === 'done' && o?.check?.ok && o.artifacts.length && o.version === n.version, 'STALE_INPUT')
    return o.artifacts.map(({ path, sha256 }) => ({ nodeId, runId: o.runId, version: o.version, path, sha256 }))
  })
}

export function issue(s: State, kind: Card['kind'], targets: string[], nodeId?: string, decision?: DecisionSpec) {
  const version = ++s.issued
  const card: Card = {
    id: s.id + ':' + version, version, kind, targets,
    ...(nodeId && { nodeId }),
    ...(decision && { decision: structuredClone(decision) }),
  }
  if (kind === 'decision' && nodeId && decision) rememberComparisons(task(s, nodeId), decision)
  if (kind === 'signoff') card.manifest = manifest(s, targets)
  if (nodeId && (kind === 'recovery' || kind === 'failure')) card.runId = task(s, nodeId).runs.at(-1)!.id
  s.cards.push(card)
  return card
}

export function checkedDownstream(s: State, rootId: string, next?: string) {
  const scope = decisionChangeScope(s, rootId, next)
  scope.delete(rootId)
  for (const id of scope) {
    const node = task(s, id)
    check(!correctionHold(s, id), 'CORRECTION_PENDING')
    // Recomputing an input cannot stop a process, retire a run or stand in for verification.
    check(node.phase !== 'running' && node.phase !== 'unresolved' && node.phase !== 'submitted', 'REVIEW_REQUIRED')
    assertReplayable(s, node)
    check(
      !node.signedCardId && !s.signed.some(receipt => receipt.outputs.some(o => o.runId === node.current)),
      'SIGNED',
    )
  }
  return scope
}

export function reopenDownstream(s: State, rootId: string, next?: string) {
  const scope = checkedDownstream(s, rootId, next)
  for (const id of scope) {
    const node = task(s, id)
    if (node.phase === 'pending') continue
    reopenDecision(s, node, `decision:${rootId}:${s.revision + 1}`)
    node.phase = 'pending'
    node.version++
    delete node.current
    delete node.answer
    delete node.startedAt
    delete node.endedAt
    delete node.waiting
    delete node.signedCardId
    s.cards = s.cards.filter(c => c.nodeId !== node.id)
  }
  // A new branch can ADD a target that was absent from the old implicit manifest.
  s.cards = s.cards.filter(c => c.kind !== 'signoff' || c.nodeId !== undefined)
}
export function stopRun(n: Task, at: string, reason: string) {
  const run = n.runs.at(-1)
  check(n.phase === 'running' && run && !run.end, 'STALE_RUN')
  run.end = at
  run.reason = reason
  n.phase = 'ready'
}
export function interrupt(s: State, n: Task, at: string, reason: string) {
  stopRun(n, at, reason)
  if (s.ruleVersion === 'hive-v1' || n.kind === 'ai' || n.purpose === 'export') {
    n.phase = 'unresolved'
    issue(s, 'recovery', [n.id], n.id)
  }
}

export function finish(n: Task, at: string) {
  delete n.comparisonScope
  n.phase = 'done'
  n.endedAt = at
  delete n.waiting
}
export function trip(s: State, at: string, nodeId?: string) {
  for (const n of s.nodes) if (n.phase === 'running') interrupt(s, n, at, 'budget')
  if (s.proposal?.saving.length) withdraw(s)
  s.stage = 'tripped'
  issue(s, 'budget', [], nodeId)
}
function bumpVersion(n: Task) {
  n.version++
  delete n.checkpoint
  delete n.checkpointVersion
}

export function retry(s: State, n: Task, note: string, at: string) {
  assertReplayable(s, n)
  n.feedback = note
  n.phase = 'needs_rework'
  delete n.endedAt
  delete n.current
  bumpVersion(n)
  n.rounds++
  if (n.rounds >= 2) n.modelTier = n.modelTier === 'cheap' ? 'medium' : 'strong'
  if (n.rounds >= n.maxRounds! && s.stage !== 'tripped') trip(s, at, n.id)
}

export function propose(s: State, changes: Change[], reason: string, id: string) {
  nonempty(reason)
  check(Array.isArray(changes) && changes.length, 'NO_CHANGES')
  const ids = changes.map(c => c.nodeId)
  check(new Set(ids).size === ids.length, 'DUPLICATE_NODE')
  check(!s.proposal || s.proposal.changes.every(c => ids.includes(c.nodeId)), 'REJECT_FIRST')
  for (const c of changes) {
    check(Object.keys(c).every(k => ['nodeId', 'strategy', 'instruction'].includes(k)), 'STRUCTURE_LOCKED')
    const n = task(s, c.nodeId)
    check(!['done', 'failed', 'unresolved'].includes(n.phase), 'IMMUTABLE')
    nonempty(c.instruction)
    if (c.strategy) strategy(c.strategy)
  }
  const scope = affected(s, ids)
  for (const id of scope) assertReplayable(s, task(s, id))
  check(!scope.some(id => task(s, id).phase === 'unresolved'), 'REVIEW_REQUIRED')
  check(!scope.some(id => correctionHold(s, id)), 'CORRECTION_PENDING')
  const saving = scope.filter(id => {
    const n = task(s, id)
    return n.phase === 'running' || (n.phase === 'submitted' && !currentOutput(n)?.check)
  })
  s.cards = s.cards.filter(c => c.kind !== 'change')
  const saveErrors = s.proposal?.saveErrors.filter(x => saving.includes(x.nodeId)) ?? []
  s.proposal = { id, changes, affected: scope, saving, saveErrors, reason, inputs: '' }
}

export function resolveChange(s: State, approve: boolean, cardId: string) {
  const p = s.proposal
  check(p && !p.saving.length && p.inputs === inputVersions(s, p.affected), 'STALE_CHANGE')
  if (approve) {
    for (const c of p.changes) {
      const n = task(s, c.nodeId)
      check(!['failed', 'done', 'unresolved', 'running'].includes(n.phase), 'STALE_CHANGE')
      assertReplayable(s, n)
      n.approvalCardId = cardId
      n.instruction = c.instruction
      if (n.kind === 'observation' && n.waiting) n.waiting.reason = c.instruction
      if (c.strategy) {
        n.policy = c.strategy.policy
        n.why = c.strategy.why
        n.gate = c.strategy.gate
      }
      bumpVersion(n)
      if (n.phase === 'submitted') n.phase = 'ready'
      delete n.current
      if (n.phase === 'waiting_external' && (n.kind === 'ai' || n.kind === 'tool')) {
        delete n.waiting
        n.phase = 'ready'
      }
    }
    // Invalidate existing UI actions even if a downstream gate keeps its instruction.
    s.cards = s.cards.filter(c => !c.nodeId || !p.affected.includes(c.nodeId))
    for (const id of p.affected) {
      const n = task(s, id)
      if (n.phase === 'waiting_human') n.phase = 'pending'
    }
  }
  withdraw(s)
}

export function withdraw(s: State) {
  if (!s.proposal) return
  s.cards = s.cards.filter(x => x.kind !== 'change')
  for (const id of s.proposal.affected) {
    const n = task(s, id)
    if (n.phase === 'submitted' && currentOutput(n)?.check?.ok) finish(n, s.updatedAt)
  }
  delete s.proposal
}

function inputVersions(s: State, scope: string[]) {
  return JSON.stringify(scope.map(id => task(s, id).dependsOn.map(dep => {
    const n = task(s, dep)
    return [n.id, n.version, n.phase, n.current, n.answer]
  })))
}

export function currentOutput(n: Task): Output | undefined {
  return n.outputs.find(o => o.runId === n.current)
}

function executable(s: State, ids: string[]) {
  return ids.filter(id => {
    const n = task(s, id)
    return (n.kind === 'ai' || n.kind === 'tool') && n.purpose !== 'export'
  })
}

function activate(s: State, n: Task, at: string, unselectedIds: Set<string>): boolean {
  if (n.phase !== 'pending') return false
  if (unselectedIds.has(n.id)) return false
  if (!requiredInputs(s, n, unselectedIds).every(id => task(s, id).phase === 'done')) return false
  if (n.kind === 'ai' || n.kind === 'tool') {
    n.phase = 'ready'
    return false
  }
  n.startedAt = at
  const activeDeps = n.dependsOn.filter(id => !unselectedIds.has(id))
  if (n.kind === 'decision' && n.decision) {
    const sources = n.researchEvidenceNodeIds?.filter(id => !unselectedIds.has(id)).map(id => task(s, id))
    if (!validSources(s, sources, n.decision.basis.sources)) {
      if (n.decision.requireUserDecision) n.requireUserDecision = true
      delete n.decision
    }
  }
  if (n.kind === 'user') n.phase = 'waiting_user'
  else if (n.kind === 'observation') {
    n.phase = 'waiting_external'
    const until = n.seconds ? new Date(time(at) + n.seconds * 1000).toISOString() : n.until
    n.waiting = { since: at, reason: n.instruction, ...(until && { until }) }
  } else if (n.kind === 'decision' && n.suspendedQuestion) {
    n.phase = 'waiting_external'
    n.waiting = { since: at, reason: '等待补齐原问题的比较依据' }
  } else if (n.kind === 'decision' && n.researchEvidenceNodeIds?.length && !n.decision) {
    n.phase = 'waiting_external'
    n.waiting = { since: at, reason: '等待核验调研证据' }
  } else if (n.kind === 'decision' && n.decision) {
    const evalResult = evaluateDecision(n.decision, s.hardConstraints, s.preferences, n.requireUserDecision)
    if (evalResult.outcome === 'auto_resolve' && evalResult.winnerOptionId && !n.comparisonScope) {
      const winner = n.decision.options.find(o => o.id === evalResult.winnerOptionId)!
      n.answer = winner.label
      n.decisionRecord = {
        nodeId: n.id,
        cardId: '',
        questionVersion: n.decision.questionVersion,
        evidenceVersion: n.decision.evidenceVersion,
        actor: 'system',
        outcome: 'auto_resolved',
        selectedOptionId: winner.id,
        recommendedOptionId: winner.id,
        reason: evalResult.reason,
        basis: structuredClone(n.decision.basis),
        at,
        scope: 'plan',
      }
      s.decisionHistory ??= []
      s.decisionHistory.push(structuredClone(n.decisionRecord))
      addLog(s, {
        at,
        kind: 'decision_auto',
        nodeId: n.id,
        message: evalResult.reason,
        evidenceVersion: n.decision.evidenceVersion,
        questionVersion: n.decision.questionVersion,
      })
      finish(n, at)
      return true
    }
    if (evalResult.outcome === 'gap') {
      n.phase = 'waiting_external'
      n.waiting = { since: at, reason: `缺少可比证据：${evalResult.gap ?? evalResult.reason}` }
      n.decisionRecord = {
        nodeId: n.id,
        cardId: '',
        questionVersion: n.decision.questionVersion,
        evidenceVersion: n.decision.evidenceVersion,
        actor: 'system',
        outcome: 'gap_blocked',
        reason: evalResult.reason,
        basis: structuredClone(n.decision.basis),
        at,
        scope: 'plan',
      }
      s.decisionHistory ??= []
      s.decisionHistory.push(structuredClone(n.decisionRecord))
      addLog(s, {
        at,
        kind: 'evidence_gap',
        nodeId: n.id,
        message: evalResult.reason,
        evidenceVersion: n.decision.evidenceVersion,
        questionVersion: n.decision.questionVersion,
      })
      return false
    }
    n.phase = 'waiting_human'
    const targets = executable(s, activeDeps)
    issue(s, 'decision', targets, n.id, n.decision)
    addLog(s, {
      at,
      kind: 'decision_asked',
      nodeId: n.id,
      message: evalResult.reason,
      evidenceVersion: n.decision.evidenceVersion,
      questionVersion: n.decision.questionVersion,
    })
  } else {
    n.phase = 'waiting_human'
    const targets = n.kind === 'signoff'
      ? signoffTargets(activeDeps.map(id => task(s, id)))
      : executable(s, activeDeps)
    issue(s, n.kind, targets, n.id)
  }
  return false
}

export function wake(n: Task, at: string) {
  check(n.kind !== 'decision', 'NOT_WAITING')
  delete n.waiting
  if (n.kind === 'observation') finish(n, at)
  else n.phase = 'ready'
}

/** Explicit deliverables take precedence over inference across the entire plan. */
function finalTargets(s: State, unselectedIds: Set<string>) {
  const signed = new Set(s.signed.flatMap(receipt => receipt.manifest.map(item => item.runId)))
  // Stopping a dedicated document check removes its gate, not its requirement.
  // Rebuild the same exclusion both at card creation and at approval.
  const stopped = stoppedIds(s)
  const unchecked = new Set(s.nodes.filter(n => isCheck(n) && stopped.has(n.id)).map(n => n.dependsOn[0]!))
  const pending = (n: Task) => canDeliver(n) && !unselectedIds.has(n.id) && !unchecked.has(n.id) &&
    n.current && !signed.has(n.current)
  const declared = s.nodes.filter(n => n.purpose === 'deliverable' && !unselectedIds.has(n.id))
  if (declared.length) return declared.filter(pending).map(n => n.id)
  // Hive v1 plans never fall back to legacy unlabeled heuristics even if purpose was omitted.
  if (s.ruleVersion === 'hive-v1') return []
  if (s.mode && s.mode !== 'delivery') return []

  // Trusted legacy-r3 replay branch: broad fallback without R2's parent/policy filter.
  if (s.ruleVersion === 'legacy-r3') {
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

  // Without purpose (legacy-r2 or unversioned default), retain the original delivery
  // contract: a leaf output or a delivery-policy producer. A human dependency alone may
  // be reference material. A validated review explicitly identifies its single source.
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

export function stoppedIds(s: State) {
  return new Set((s.corrections ?? []).flatMap(r => r.status === 'stopped' ? r.affectedNodeIds : []))
}

/** Rebuild the active signing scope at the approval boundary as well as when issuing the card. */
export function currentSignoffTargets(s: State, gate?: Task): string[] {
  const { unselectedIds } = computeExclusiveBranches(s)
  const stopped = stoppedIds(s)
  if (gate) {
    check(gate.kind === 'signoff' && gate.phase === 'waiting_human' &&
      !unselectedIds.has(gate.id) && !stopped.has(gate.id), 'STALE_INPUT')
    const active = requiredInputs(s, gate, unselectedIds).map(id => task(s, id))
    check(active.length && active.every(n => n.phase === 'done' && !stopped.has(n.id)), 'STALE_INPUT')
    return signoffTargets(active)
  }
  for (const id of stopped) unselectedIds.add(id)
  check(s.nodes.every(n => n.phase === 'done' || unselectedIds.has(n.id)), 'STALE_INPUT')
  return finalTargets(s, unselectedIds)
}

/** Derive automatic transitions once, in dependency order, at the event's persisted time. */
export function advance(s: State, at: string) {
  if (s.stage !== 'active') return
  let branches = computeExclusiveBranches(s)
  for (const n of s.nodes) {
    if (paused(s, n) || branches.unselectedIds.has(n.id)) continue
    if (isOptionExclusiveNode(n) && n.kind !== 'ai' && n.kind !== 'tool' && branches.states.get(n.id) !== 'selected') continue
    if (activate(s, n, at, branches.unselectedIds)) branches = computeExclusiveBranches(s)
    if (!n.waiting || s.cards.some(c => c.kind === 'timeout' && c.nodeId === n.id)) continue
    if (n.waiting.until && time(n.waiting.until) <= time(at)) wake(n, at)
    else if (time(at) - time(n.waiting.since) >= (s.maxWaitDays ?? 30) * 86400000) issue(s, 'timeout', [], n.id)
  }
  const p = s.proposal
  if (p && !p.saving.length) {
    const inputs = inputVersions(s, p.affected)
    if (inputs !== p.inputs) {
      s.cards = s.cards.filter(c => c.kind !== 'change')
      p.inputs = inputs
      issue(s, 'change', p.affected)
    }
  }
  const { unselectedIds } = branches
  const stopped = stoppedIds(s)
  for (const id of stopped) unselectedIds.add(id)
  // Explicitly unselected exclusive branches never block completion or signoff,
  // while selected nodes awaiting explicit authorization stay non-done and continue blocking.
  if (!s.nodes.every(n => n.phase === 'done' || unselectedIds.has(n.id))) return
  if (s.cards.some(c => c.kind === 'signoff')) return
  const targets = finalTargets(s, unselectedIds)
  if (targets.length) issue(s, 'signoff', targets)
  else if (stopped.size) s.stage = 'stopped'
  else if (s.signed.length) s.stage = 'signed'
  else if (s.mode === 'delivery' || s.nodes.some(n => n.purpose === 'deliverable' && !unselectedIds.has(n.id))) {
    s.stage = 'redraft'
    s.feedback = '缺少交付物，请重新规划生成成品的步骤，确认后再执行。'
  } else s.stage = 'completed'
}
