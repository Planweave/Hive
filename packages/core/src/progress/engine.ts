import { correctBranch, correctionHold, correctionLimit, failedCheck, recordReturn, reopenDecision } from './corrections.js'
import { addAmount, addElapsed, budgetReached, carryUsage, recordUsage, registerDecisions, registerDispatch, registerLegacyUsage } from './usage.js'
import { scopeDigest, trackRemovedSources, validSources } from './materials.js'
import { isDeepStrictEqual } from 'node:util'
import { canWithdrawDecision, evaluateDecision, matchUserDecision, satisfiesConstraint, rememberComparisons, validateDecisionBasis, validateDecisionSpec } from './decision.js'
import { ProgressError, affected, assertReplayable, build, canDeliver, check, computeDeliverables, computeExclusiveBranches, deliverablesMatch, isCheck, isExternalAction, isHiveV1, mergeBudget, nonempty, normalizeAuthorization, normalizeBudget, paused, rejectForgedSource, dispatchCandidates, requiredInputs, task, time, validateDraft } from './graph.js'
import { addLog, advance, checkedDownstream, currentOutput, currentSignoffTargets, finish, interrupt, issue, manifest, propose, reopenDownstream, resolveChange, retry, stoppedIds, stopRun, trip, wake, withdraw } from './flow.js'
import { validateSnapshotsForNode } from './recovery.js'
import type { Actor, Artifact, DecisionWithdrawal, Event, RecoverySnapshot, ReplayOptions, Request, State, Task, ManifestItem } from './types.js'

type Command = Request['command']
const allowed: Record<Actor, string[]> = {
  user: ['decide', 'propose', 'withdraw', 'pause', 'resume', 'done', 'correctDecision', 'correctBranch'],
  chief: ['create', 'redraft', 'propose', 'reviseDraft', 'repairDraft'],
  worker: ['submit', 'wait', 'fail'],
  system: ['recordUsage', 'dispatch', 'save', 'saveFailed', 'verify', 'reconcile', 'tick', 'recover', 'updateEvidence', 'withdrawDecision'],
}

function artifacts(s: State, items: Artifact[]) {
  check(Array.isArray(items) && items.length, 'MISSING_ARTIFACT')
  const paths = new Map<string, string>()
  for (const n of s.nodes) for (const o of n.outputs) {
    for (const a of o.artifacts) paths.set(a.path, a.sha256)
  }
  const submitted = new Set<string>()
  for (const item of items) {
    nonempty(item.path)
    check(typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/.test(item.sha256), 'BAD_DIGEST')
    check(!s.signed.some(receipt => receipt.outputs.some(o =>
      o.artifacts.some(a => a.path === item.path && a.sha256 !== item.sha256))), 'SIGNED_PATH')
    check(!paths.has(item.path) || paths.get(item.path) === item.sha256, 'PATH_CONFLICT')
    check(!submitted.has(item.path), 'DUPLICATE_ARTIFACT')
    submitted.add(item.path)
    paths.set(item.path, item.sha256)
  }
}

function matchPreview(expected: ManifestItem[], previewed?: ManifestItem[]): asserts previewed is ManifestItem[] {
  check(expected.length > 0 && Array.isArray(previewed) && expected.length === previewed.length, 'PREVIEW_MISMATCH')
  const pending = [...expected]
  for (const item of previewed) {
    const index = pending.findIndex(entry => isDeepStrictEqual(entry, item))
    check(index >= 0, 'PREVIEW_MISMATCH')
    pending.splice(index, 1)
  }
}

function cancel(s: State) {
  for (const n of s.nodes) if (n.phase === 'running') stopRun(n, s.updatedAt, 'cancelled')
  withdraw(s)
  s.stage = 'cancelled'
  s.cards = []
}

const limits = ['tokens', 'usd', 'activeMinutes'] as const
function exhausted(s: State) {
  return budgetReached(s)
    || s.nodes.some(n => n.rounds >= n.maxRounds!)
}

function decide(s: State, c: Extract<Command, { type: 'decide' }>, event: Event) {
  const { recoverySnapshots } = event
  check(!('recoverySnapshots' in c) && !('snapshots' in c), 'FORBIDDEN_SOURCE')
  const card = s.cards.find(x => x.id === c.cardId && x.version === c.version)
  if (!card) {
    const withdrawn = s.withdrawals?.find(
      w =>
        w.cardId === c.cardId &&
        (w.cardVersion === undefined || w.cardVersion === c.version) &&
        (c.questionVersion === undefined || w.questionVersion === c.questionVersion),
    )
    if (withdrawn) {
      throw new ProgressError('QUESTION_WITHDRAWN', withdrawn.reason, { withdrawal: structuredClone(withdrawn) })
    }
    if (c.questionVersion !== undefined) {
      const openSameCard = s.cards.find(x => x.id === c.cardId && x.kind === 'decision')
      if (openSameCard?.decision && openSameCard.decision.questionVersion !== c.questionVersion) {
        check(false, 'STALE_QUESTION_VERSION')
      }
      if (s.withdrawals?.some(w => w.cardId === c.cardId && w.questionVersion !== c.questionVersion)) {
        check(false, 'STALE_QUESTION_VERSION')
      }
    }
    check(false, 'STALE_CARD')
  }
  check(typeof c.approve === 'boolean', 'BAD_DECISION')
  const n = card.nodeId ? task(s, card.nodeId) : undefined
  const resolvingFailure = card.kind === 'failure' && n && !n.manual &&
    !s.proposal?.affected.includes(n.id) && correctionHold(s, n.id)?.status === 'needs_user'
  check(card.kind === 'budget' || card.kind === 'recovery' || resolvingFailure || !n || !paused(s, n), 'PAUSED')
  const at = s.updatedAt
  switch (card.kind) {
    case 'plan': {
      if (!c.approve) {
        nonempty(c.note)
        s.feedback = c.note
        s.cards = s.cards.filter(x => x !== card)
        s.stage = 'redraft'
        return
      }
      if (s.ruleVersion === 'hive-v1') {
        // A writer predating attachment scopes could not approve these fields.
        if (event.materialScopeVersion !== 1) for (const node of s.nodes) delete node.materialRefs
        const validation = validateDraft(s, undefined, { legacyMaterials: event.materialScopeVersion !== 1 })
        s.validation = validation
        if (!validation.canConfirm && card.clarification) {
          s.cards = s.cards.filter(x => x !== card)
          issue(s, 'plan', []).clarification = card.clarification
          return
        }
        check(validation.canConfirm === true, 'VALIDATION_REQUIRED')
        const deliverables = computeDeliverables(s.nodes)
        s.deliverables = deliverables
        const draftId = s.draftId ?? s.id
        const draftRevision = s.draftRevision ?? 1
        if (c.draftId !== undefined) check(c.draftId === draftId, 'STALE_DRAFT')
        if (c.draftRevision !== undefined) check(c.draftRevision === draftRevision, 'STALE_DRAFT')
        if (c.autoCorrectionLimit !== undefined) check(correctionLimit(c.autoCorrectionLimit) === s.autoCorrectionLimit, 'SCOPE_MISMATCH')
        const normalizedStateBudget = normalizeBudget(s.budget)
        if (c.deliverables !== undefined) check(deliverablesMatch(c.deliverables, deliverables), 'SCOPE_MISMATCH')
        if (c.budget !== undefined) check(isDeepStrictEqual(normalizeBudget(c.budget), normalizedStateBudget), 'SCOPE_MISMATCH')
        if (c.authorization !== undefined) {
          check(
            s.authorization !== undefined &&
              isDeepStrictEqual(normalizeAuthorization(c.authorization), normalizeAuthorization(s.authorization)),
            'SCOPE_MISMATCH',
          )
        }
        const lock = {
          cardId: card.id,
          cardVersion: card.version,
          draftId,
          draftRevision,
          confirmedAt: at,
          ...(s.autoCorrectionLimit !== undefined && { autoCorrectionLimit: s.autoCorrectionLimit }),
          deliverables,
          budget: structuredClone(s.budget ?? {}),
          ...(s.authorization && { authorization: structuredClone(s.authorization) }),
        }
        s.confirmation = { ...lock, scopeDigest: scopeDigest(s.nodes, lock) }
        addLog(s, { at, kind: 'plan_confirmed', message: `已锁定第 ${draftRevision} 版草稿范围与授权并启动` })
      }
      s.cards = s.cards.filter(x => x !== card)
      for (const node of s.nodes) node.approvalCardId = card.id
      registerDecisions(s)
      s.stage = 'active'
      return
    }
    case 'change':
      s.cards = s.cards.filter(x => x !== card)
      return resolveChange(s, c.approve, card.id)
    case 'failure':
    case 'recovery': {
      check(n && n.phase === (card.kind === 'failure' ? 'failed' : 'unresolved') &&
        n.runs.at(-1)?.id === card.runId, 'STALE_RUN')
      if (!c.approve) {
        s.cards = s.cards.filter(x => x !== card)
        return cancel(s)
      }
      if (
        card.kind === 'recovery' &&
        (s.ruleVersion === 'hive-v1' ||
          recoverySnapshots !== undefined ||
          c.confirmedStopped !== undefined ||
          c.oldRunId !== undefined ||
          c.stoppedRunIds !== undefined ||
          c.evidenceDigest !== undefined)
      ) {
        check(
          c.confirmedStopped === true &&
            typeof c.oldRunId === 'string' &&
            c.oldRunId.trim() &&
            Array.isArray(c.stoppedRunIds) &&
            c.stoppedRunIds.length > 0 &&
            new Set(c.stoppedRunIds).size === c.stoppedRunIds.length,
          'STOP_CONFIRMATION_REQUIRED',
        )
        const startIdx = n.runs.findIndex(r => r.id === c.oldRunId)
        check(startIdx >= 0, 'STOP_CONFIRMATION_REQUIRED')
        const suffix = n.runs.slice(startIdx)
        check(
          suffix.length === c.stoppedRunIds.length &&
            suffix.every(
              (r, i) =>
                r.id === c.stoppedRunIds![i] &&
                r.version === n.version &&
                Boolean(r.end) &&
                ['interrupted', 'budget'].includes(r.reason ?? ''),
            ),
          'STOP_CONFIRMATION_REQUIRED',
        )
        if (recoverySnapshots !== undefined) {
          const validatedSnaps = validateSnapshotsForNode(s, n, recoverySnapshots)
          check(validatedSnaps.ok && validatedSnaps.canonical !== undefined, 'REVIEW_REQUIRED')
          const runningSnaps = validatedSnaps.canonical.filter(
            snap => snap.state === 'running' && !snap.retirement,
          )
          check(
            runningSnaps.length === 1 &&
              runningSnaps[0]!.runId === c.oldRunId &&
              runningSnaps[0]!.version === n.version &&
              Boolean(runningSnaps[0]!.callId?.trim()),
            'STOP_CONFIRMATION_REQUIRED',
          )
        } else {
          // Without trusted retirement snapshots, startIdx cannot skip an earlier same-version interrupted run.
          check(
            startIdx === 0 ||
              n.runs[startIdx - 1]!.version !== n.version ||
              !['interrupted', 'budget'].includes(n.runs[startIdx - 1]!.reason ?? ''),
            'STOP_CONFIRMATION_REQUIRED',
          )
          check(
            n.runs.slice(0, startIdx).every(
              r =>
                !['interrupted', 'budget'].includes(r.reason ?? '') ||
                n.outputs.some(o => o.runId === r.id && o.version === r.version && o.check?.ok === false),
            ),
            'REVIEW_REQUIRED',
          )
        }
        if (s.ruleVersion === 'hive-v1' || recoverySnapshots !== undefined || c.evidenceDigest !== undefined) {
          check(typeof c.evidenceDigest === 'string' && /^[a-f0-9]{64}$/.test(c.evidenceDigest), 'REVIEW_REQUIRED')
        }
        s.recoveryAttestations ??= []
        s.recoveryAttestations.push({
          cardId: card.id,
          cardVersion: card.version,
          nodeId: n.id,
          runId: card.runId!,
          oldRunId: c.oldRunId,
          stoppedRunIds: [...c.stoppedRunIds],
          ...(c.evidenceDigest && { evidenceDigest: c.evidenceDigest }),
          at,
        })
      }
      s.cards = s.cards.filter(x => x !== card)
      n.phase = 'ready'
      n.approvalCardId = card.id
      if (s.ruleVersion === 'hive-v1' && isExternalAction(n)) n.retryOfRunId = n.runs.at(-1)!.id
      delete n.endedAt
      return
    }
    case 'budget':
      s.cards = s.cards.filter(x => x !== card)
      if (!c.approve) return cancel(s)
      for (const k of limits) {
        const add = c.extend?.[k] ?? 0
        check(Number.isFinite(add) && add >= 0, 'BAD_BUDGET')
        if (add && s.budget?.[k] !== undefined) {
          s.budget[k] = k === 'tokens' ? s.budget[k] + add : addAmount(s, k === 'usd' ? 'limit' : 'minutes', add)
        }
      }
      for (const node of s.nodes.filter(x => x.rounds >= x.maxRounds!)) {
        check(Number.isInteger(c.extraRounds) && c.extraRounds! > 0, 'BAD_ROUNDS')
        node.maxRounds! += c.extraRounds!
      }
      check(!exhausted(s), 'BUDGET_EXHAUSTED')
      s.stage = 'active'
      return
    case 'timeout':
      s.cards = s.cards.filter(x => x !== card)
      if (c.approve) n!.waiting!.since = at
      else cancel(s)
      return
    case 'signoff':
    case 'decision':
      if (card.kind === 'signoff') check(isDeepStrictEqual(card.targets, currentSignoffTargets(s, n)), 'STALE_INPUT')
      if (!c.approve) {
        nonempty(c.note)
        const ids = c.targets ?? card.targets
        check(ids.length && new Set(ids).size === ids.length && ids.every(id => card.targets.includes(id)), 'BAD_TARGET')
        const reopen = new Set<Task>()
        for (const id of ids) {
          const upstream = task(s, id)
          check(upstream.phase === 'done' && !s.proposal?.affected.includes(id), 'STALE_INPUT')
          check(!s.signed.some(receipt => receipt.outputs.some(o => o.runId === upstream.current)), 'SIGNED')
          for (const dep of affected(s, [id])) {
            const child = task(s, dep)
            if (child === upstream || child === n || child.phase === 'pending') continue
            // Recheck only the affected draft. Never reuse a check for an older version.
            const checkedHere = isCheck(child) && (!n || requiredInputs(s, n).includes(child.id))
            const personal = !n && ['decision', 'user', 'observation'].includes(child.kind)
            check(card.kind === 'signoff' && child.phase === 'done' && (checkedHere || personal), 'SHARED_INPUT')
            reopen.add(child)
          }
          assertReplayable(s, upstream)
        }
        if (n) reopen.add(n)
        for (const child of reopen) assertReplayable(s, child)
        recordReturn(s, event, ids, [...reopen], c.note)
        for (const id of ids) {
          const upstream = task(s, id)
          upstream.approvalCardId = card.id
          retry(s, upstream, c.note, at)
        }
        for (const child of reopen) {
          reopenDecision(s, child, event.id)
          child.phase = 'pending'
          child.version++
          child.approvalCardId = card.id
          delete child.current
          delete child.answer
          delete child.startedAt
          delete child.endedAt
        }
        s.cards = s.cards.filter(x => x !== card)
        return
      }
      if (card.kind === 'decision') {
        nonempty(c.note)
        if (card.decision) {
          check(c.questionVersion !== undefined && c.evidenceVersion !== undefined, 'DECISION_VERSION_REQUIRED')
          check(c.questionVersion === card.decision.questionVersion, 'STALE_QUESTION_VERSION')
          check(c.evidenceVersion === card.decision.evidenceVersion, 'STALE_EVIDENCE_VERSION')
          const matched = matchUserDecision(card.decision, c.note, c.condition, s.hardConstraints)
          check(matched.resolvedOptionId || (matched.freeReply && !c.condition), 'CONDITION_UNMET')
          s.cards = s.cards.filter(x => x !== card)
          if (n) {
            if (n.decisionRecord?.actor === 'user' &&
              (!matched.resolvedOptionId || n.decisionRecord.selectedOptionId !== matched.resolvedOptionId)) {
              reopenDownstream(s, n.id, matched.resolvedOptionId)
              n.version++
            }
            n.answer = c.note
            n.decisionRecord = {
              nodeId: n.id,
              cardId: card.id,
              questionVersion: card.decision.questionVersion,
              evidenceVersion: card.decision.evidenceVersion,
              actor: 'user',
              outcome: 'answered',
              note: c.note,
              ...(matched.resolvedOptionId && { selectedOptionId: matched.resolvedOptionId }),
              ...(c.condition && { condition: structuredClone(c.condition) }),
              basis: structuredClone(card.decision.basis),
              at,
              scope: 'plan',
            }
            s.decisionHistory ??= []
            s.decisionHistory.push(structuredClone(n.decisionRecord))
            s.preferences ??= []
            const matchedOpt = matched.option ?? (matched.resolvedOptionId ? card.decision.options.find(o => o.id === matched.resolvedOptionId) : undefined)
            const newPrefId = `pref:${n.id}:q${card.decision.questionVersion}`
            for (const prior of s.preferences) {
              if (prior.scope === 'plan' && prior.active !== false && prior.nodeId === n.id) {
                prior.active = false
                prior.supersededBy = newPrefId
              }
            }
            s.preferences.push({
              id: newPrefId,
              nodeId: n.id,
              active: true,
              dimension: matchedOpt?.preferenceDimension ?? matched.resolvedOptionId ?? 'custom',
              label: c.note,
              source: 'user_decision',
              scope: 'plan',
              at,
              evidenceVersion: card.decision.evidenceVersion,
              questionVersion: card.decision.questionVersion,
              ...(c.condition && { condition: structuredClone(c.condition) }),
            })
            addLog(s, {
              at,
              kind: 'decision_answered',
              nodeId: n.id,
              message: `本人已答复第 ${card.decision.questionVersion} 版判断：${c.note}`,
              evidenceVersion: card.decision.evidenceVersion,
              questionVersion: card.decision.questionVersion,
            })
            finish(n, at)
          }
          return
        }
        if (n?.choices?.length) check(n.choices.includes(c.note), 'BAD_CHOICE')
      }
      s.cards = s.cards.filter(x => x !== card)
      if (n) { n.answer = c.note ?? '签收'; finish(n, at) }
      if (card.kind === 'signoff') {
        check(!c.targets && card.manifest && isDeepStrictEqual(card.manifest, manifest(s, card.targets)), 'STALE_INPUT')
        matchPreview(card.manifest, c.previewed)
        const outputs = card.targets.map(id => currentOutput(task(s, id))!)
        s.signed.push({
          cardId: card.id, version: card.version, at, outputs: structuredClone(outputs),
          manifest: card.manifest, previewed: c.previewed,
        })
        if (n) n.signedCardId = card.id
        else s.stage = stoppedIds(s).size ? 'stopped' : 'signed'
      }
  }
}

function releaseSave(s: State, n: Task) {
  if (!s.proposal) return
  s.proposal.saving = s.proposal.saving.filter(id => id !== n.id)
  s.proposal.saveErrors = s.proposal.saveErrors.filter(x => x.nodeId !== n.id)
}

function failure(s: State, n: Task, reason: string) {
  if (s.proposal?.affected.includes(n.id)) withdraw(s)
  issue(s, 'failure', [n.id], n.id)
  delete n.current
  n.feedback = reason
  n.phase = 'failed'
  n.endedAt = s.updatedAt
}

function repairDraft(s: State, c: Extract<Command, { type: 'repairDraft' }>, at: string, legacyMaterials: boolean) {
  check(s.stage === 'draft' && s.ruleVersion === 'hive-v1', 'STRUCTURE_LOCKED')
  const currentRev = s.draftRevision ?? 1
  check(c.baseDraftRevision === currentRev, 'STALE_DRAFT')
  check((s.validation?.repairCount ?? 0) < 1, 'REPAIR_LIMIT_EXCEEDED')
  check(s.validation?.status === 'needs_repair', 'VALIDATION_REQUIRED')
  check(Array.isArray(c.patches), 'NO_CHANGES')
  const seen = new Set<string>()
  for (const patch of c.patches) {
    check(!seen.has(patch.nodeId), 'DUPLICATE_NODE')
    seen.add(patch.nodeId)
    const node = task(s, patch.nodeId)
    if (patch.purpose !== undefined) {
      check(node.purpose === undefined || node.purpose === patch.purpose, 'REPAIR_SCOPE_VIOLATION')
      if (isCheck(node)) {
        check(patch.purpose === 'check', 'BAD_PURPOSE')
      } else if (node.kind === 'ai' || node.kind === 'tool') {
        const isWeb = node.capability === 'web.search' || node.capability === 'browser.read' || node.toolId === 'web.search' || node.toolId === 'browser.read'
        check(
          patch.purpose === 'material' ||
            (patch.purpose === 'deliverable' && !isWeb) ||
            (patch.purpose === 'export' && node.kind === 'tool'),
          'BAD_PURPOSE',
        )
      } else {
        check(false, 'BAD_PURPOSE')
      }
      node.purpose = patch.purpose
    }
    if (patch.dependsOn !== undefined) {
      // Repair may only establish missing check/export references, never alter other task dependencies.
      check((isCheck(node) || node.purpose === 'export') && node.dependsOn.length === 0, 'REPAIR_SCOPE_VIOLATION')
      check(patch.dependsOn.length === 1 && s.nodes.some(t => t.id === patch.dependsOn![0]), 'BAD_DEPS')
      node.dependsOn = [...patch.dependsOn]
    }
    if (patch.capability !== undefined || patch.toolId !== undefined) {
      check(false, 'REPAIR_SCOPE_VIOLATION')
    }
  }
  // Re-validate check & export invariants after patching
  for (const node of s.nodes) {
    if (isCheck(node)) {
      const parent = s.nodes.find(t => t.id === node.dependsOn[0])
      check(node.dependsOn.length === 1 && parent && canDeliver(parent) && (parent.purpose === 'deliverable' || node.purpose === undefined), 'BAD_CHECK_TARGET')
    }
    if (node.purpose === 'export') {
      check(node.dependsOn.length === 1 && s.nodes.some(t => t.id === node.dependsOn[0] && t.kind === 'signoff'), 'BAD_EXPORT')
    }
  }
  s.planningCalls = (s.planningCalls ?? 1) + 1
  s.deliverables = computeDeliverables(s.nodes)
  if (c.clarification) {
    nonempty(c.clarification.question)
    check(Array.isArray(c.clarification.choices) && c.clarification.choices.length >= 2, 'BAD_CHOICE')
    c.clarification.choices.forEach(nonempty)
    s.validation = {
      status: 'needs_clarification',
      repairCount: 1,
      message: '补齐后交付范围仍有两种解释，请确认后再开始',
      question: c.clarification.question,
      choices: [...c.clarification.choices],
      ...(c.clarification.missing && { missing: structuredClone(c.clarification.missing) }),
      canConfirm: false,
    }
  } else {
    s.validation = validateDraft(s, 1, { fromRepair: true, legacyMaterials })
  }
  s.cards = s.cards.filter(card => card.kind !== 'plan')
  issue(s, 'plan', [])
  addLog(s, { at, kind: 'draft_repaired', message: `已完成第 ${currentRev} 版草稿自动补齐与重新校验（状态：${s.validation.status}）` })
}

function decisionInputs(s: State, n: Task): string[] {
  const { unselectedIds } = computeExclusiveBranches(s)
  return n.dependsOn.filter(id => !unselectedIds.has(id) &&
    ['ai', 'tool'].includes(task(s, id).kind) && task(s, id).purpose !== 'export')
}

function updateEvidence(s: State, c: Extract<Command, { type: 'updateEvidence' }>, at: string) {
  validateDecisionSpec(c.decision)
  const n = task(s, c.nodeId)
  check(n.kind === 'decision', 'BAD_DECISION')
  if (!n.decision) {
    // Only a confirmed research choice can receive its first asynchronous evaluation.
    check(n.researchEvidenceNodeIds?.length && s.confirmation, 'BAD_DECISION')
    check(c.expectedRevision !== undefined, 'STALE_REVISION')
    check(c.expectedPhase === 'waiting_external' && n.phase === 'waiting_external', 'STALE_DECISION_STATE')
  }
  if (n.researchEvidenceNodeIds?.length) {
    const { unselectedIds } = computeExclusiveBranches(s)
    const activeSources = n.researchEvidenceNodeIds.filter(ref => !unselectedIds.has(ref))
    check(!unselectedIds.has(n.id) && activeSources.length && activeSources.every(ref => {
      const source = task(s, ref)
      const output = currentOutput(source)
      return source.phase === 'done' && output?.version === source.version && output.check?.ok
    }), 'STALE_DECISION_STATE')
    const basis = c.decision.basis
    check((basis.gap && !basis.sources.length) ||
      validSources(s, activeSources.map(id => task(s, id)), basis.sources), 'MATERIAL_SOURCE_MISMATCH')
  } else check(validSources(s, undefined, c.decision.basis.sources), 'MATERIAL_SOURCE_MISMATCH')
  if (c.expectedRevision !== undefined) check(s.revision === c.expectedRevision, 'STALE_REVISION')
  if (c.expectedPhase !== undefined) {
    if (c.expectedPhase === 'waiting_human' && n.phase === 'done' && n.decisionRecord?.actor === 'user') {
      check(false, 'ALREADY_DECIDED')
    }
    check(n.phase === c.expectedPhase, 'STALE_DECISION_STATE')
  }
  const openDecisionCard = n.phase === 'waiting_human'
    ? s.cards.find(card => card.kind === 'decision' && card.nodeId === n.id)
    : undefined
  if (c.expectedQuestionVersion !== undefined) {
    const currentQV = n.phase === 'done'
      ? (n.decisionRecord?.questionVersion ?? n.decision?.questionVersion)
      : (openDecisionCard?.decision?.questionVersion ?? n.decision?.questionVersion ?? n.decisionRecord?.questionVersion)
    check(currentQV === c.expectedQuestionVersion, 'STALE_QUESTION_VERSION')
  }
  if (c.expectedEvidenceVersion !== undefined) {
    const currentEV = n.phase === 'done'
      ? (n.decisionRecord?.evidenceVersion ?? n.decision?.evidenceVersion)
      : (openDecisionCard?.decision?.evidenceVersion ?? n.decision?.evidenceVersion ?? n.decisionRecord?.evidenceVersion)
    check(currentEV === c.expectedEvidenceVersion, 'STALE_EVIDENCE_VERSION')
  }
  const prevSpec = n.decision
  if (prevSpec && prevSpec.evidenceVersion === c.decision.evidenceVersion) {
    check(false, 'STALE_EVIDENCE_VERSION')
  }
  const nextSpec = structuredClone(c.decision)
  if (n.requireUserDecision || prevSpec?.requireUserDecision) nextSpec.requireUserDecision = true

  const evalResult = evaluateDecision(nextSpec, s.hardConstraints, s.preferences, n.requireUserDecision)
  if (n.phase === 'waiting_external') {
    if (prevSpec) nextSpec.questionVersion = Math.max(prevSpec.questionVersion, nextSpec.questionVersion)
    s.cards = s.cards.filter(card => card.nodeId !== n.id || card.kind !== 'timeout')
  }
  // An answered question cannot be withdrawn, even after repeated evidence updates.
  const prior = n.phase === 'waiting_external' && n.answer && n.decisionRecord?.outcome === 'gap_blocked'
    ? s.decisionHistory?.findLast(r => r.nodeId === n.id && r.outcome !== 'gap_blocked')
    : n.decisionRecord
  if (prior?.actor === 'user' && ['done', 'waiting_human', 'waiting_external'].includes(n.phase)) {
    if (evalResult.outcome !== 'gap') delete n.waiting
    n.decisionRecord = structuredClone(prior)
    const chosen = nextSpec.options.find(o => o.id === prior.selectedOptionId)
    const previousChoice = prevSpec?.options.find(o => o.id === chosen?.id)
    // A standing recommendation that the user already declined (Q10)
    // does not override an unchanged, still eligible selection.
    const applicable = chosen && evalResult.outcome === 'auto_resolve' &&
      (chosen.id === evalResult.winnerOptionId ||
        (prevSpec?.recommendedOptionId === nextSpec.recommendedOptionId &&
          nextSpec.recommendedOptionId === evalResult.winnerOptionId &&
          chosen.metrics && isDeepStrictEqual(chosen.metrics, previousChoice?.metrics))) &&
      (s.hardConstraints ?? []).every(c => satisfiesConstraint(chosen, c)) &&
      (!prior.condition || satisfiesConstraint(chosen, prior.condition))
    if (n.phase !== 'waiting_human' && applicable) {
      n.phase = 'done'
      // Updated comparisons may invalidate a report even when the choice stands.
      if (chosen.id !== evalResult.winnerOptionId && !isDeepStrictEqual(prevSpec?.options, nextSpec.options)) {
        reopenDownstream(s, n.id, chosen.id)
      }
      nextSpec.questionVersion = prior.questionVersion
      n.decision = nextSpec
      n.decisionRecord.evidenceVersion = nextSpec.evidenceVersion
      n.decisionRecord.basis = structuredClone(nextSpec.basis)
    } else {
      const scope = checkedDownstream(s, n.id, evalResult.winnerOptionId)
      s.cards = s.cards.filter(card => {
        if (card.kind !== 'signoff') return card !== openDecisionCard
        if (!card.nodeId) return false
        if (!scope.has(card.nodeId)) return true
        task(s, card.nodeId).phase = 'pending'
        return false
      })
      n.decision = nextSpec
      if (evalResult.outcome === 'gap') {
        nextSpec.questionVersion = Math.max(nextSpec.questionVersion, prior.questionVersion)
        n.phase = 'waiting_external'
      } else {
        nextSpec.questionVersion = Math.max(nextSpec.questionVersion, (prevSpec?.questionVersion ?? prior.questionVersion) + 1)
        n.phase = 'waiting_human'
        issue(s, 'decision', decisionInputs(s, n), n.id, nextSpec)
      }
    }
    // Missing evidence uses the existing gap handling below. The saved
    // answer stays available for re-evaluation when evidence returns.
    if (evalResult.outcome !== 'gap') {
      addLog(s, { at, kind: 'evidence_updated', nodeId: n.id, evidenceVersion: nextSpec.evidenceVersion,
        questionVersion: nextSpec.questionVersion, message: c.reason ?? (n.phase === 'done' ? '沿用本人选择' : '新证据需要本人重新确认') })
      return
    }
  }
  // Only a previously presented question can be withdrawn. Keep its identity
  // across evidence gaps without keeping the action in the inbox.
  const question = openDecisionCard ?? n.suspendedQuestion
  if (question?.decision && evalResult.outcome === 'auto_resolve' && evalResult.winnerOptionId) {
    const eligibility = canWithdrawDecision(n, nextSpec, s, question.decision)
    if (eligibility.eligible) {
      const winner = nextSpec.options.find(o => o.id === evalResult.winnerOptionId)!
      return withdrawDecision(s, {
        type: 'withdrawDecision', cardId: question.id, version: question.version,
        questionVersion: question.decision.questionVersion, evidenceVersion: nextSpec.evidenceVersion,
        reason: c.reason || eligibility.reason, recommendation: nextSpec.recommendation || winner.label,
        recommendedOptionId: winner.id, basis: nextSpec.basis, decision: nextSpec,
      }, at, n.suspendedQuestion)
    }
    evalResult.outcome = 'gap'
    evalResult.gap = eligibility.reason
    evalResult.reason = eligibility.reason
  }

  if (n.phase === 'waiting_external') {
    n.decision = nextSpec
    if (evalResult.outcome === 'gap') {
      n.waiting = { since: n.waiting?.since ?? at, reason: `缺少可比证据：${evalResult.gap ?? evalResult.reason}` }
      n.decisionRecord = {
        nodeId: n.id,
        cardId: '',
        questionVersion: nextSpec.questionVersion,
        evidenceVersion: nextSpec.evidenceVersion,
        actor: 'system',
        outcome: 'gap_blocked',
        reason: evalResult.reason,
        basis: structuredClone(nextSpec.basis),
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
        evidenceVersion: nextSpec.evidenceVersion,
        questionVersion: nextSpec.questionVersion,
      })
      return
    }
    delete n.waiting
    delete n.suspendedQuestion
    if (evalResult.outcome === 'auto_resolve' && evalResult.winnerOptionId) {
      const winner = nextSpec.options.find(o => o.id === evalResult.winnerOptionId)!
      n.answer = winner.label
      n.decisionRecord = {
        nodeId: n.id,
        cardId: '',
        questionVersion: nextSpec.questionVersion,
        evidenceVersion: nextSpec.evidenceVersion,
        actor: 'system',
        outcome: 'auto_resolved',
        selectedOptionId: winner.id,
        recommendedOptionId: winner.id,
        reason: evalResult.reason,
        basis: structuredClone(nextSpec.basis),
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
        evidenceVersion: nextSpec.evidenceVersion,
        questionVersion: nextSpec.questionVersion,
      })
      finish(n, at)
      return
    }
    n.phase = 'waiting_human'
    delete n.decisionRecord
    issue(s, 'decision', decisionInputs(s, n), n.id, nextSpec)
    addLog(s, {
      at,
      kind: 'decision_asked',
      nodeId: n.id,
      message: evalResult.reason,
      evidenceVersion: nextSpec.evidenceVersion,
      questionVersion: nextSpec.questionVersion,
    })
    return
  }

  if (n.phase === 'waiting_human') {
    if (evalResult.outcome === 'gap') {
      if (openDecisionCard?.decision) n.suspendedQuestion = openDecisionCard
      s.cards = s.cards.filter(card => !(card.kind === 'decision' && card.nodeId === n.id))
      n.decision = nextSpec
      n.phase = 'waiting_external'
      n.waiting = { since: at, reason: `缺少可比证据：${evalResult.gap ?? evalResult.reason}` }
      n.decisionRecord = {
        nodeId: n.id,
        cardId: '',
        questionVersion: nextSpec.questionVersion,
        evidenceVersion: nextSpec.evidenceVersion,
        actor: 'system',
        outcome: 'gap_blocked',
        reason: evalResult.reason,
        basis: structuredClone(nextSpec.basis),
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
        evidenceVersion: nextSpec.evidenceVersion,
        questionVersion: nextSpec.questionVersion,
      })
      return
    }
    rememberComparisons(n, nextSpec)
    const openCard = s.cards.find(card => card.kind === 'decision' && card.nodeId === n.id)
    delete n.decisionRecord
    const nextQV = Math.max(nextSpec.questionVersion, (openCard?.decision?.questionVersion ?? prevSpec?.questionVersion ?? 0) + 1)
    nextSpec.questionVersion = nextQV
    n.decision = nextSpec
    if (openCard) {
      // Reuse the original node & single pending card (no duplicate todo), bumping version so stale answers fail.
      openCard.version = ++s.issued
      openCard.decision = structuredClone(nextSpec)
    } else {
      issue(s, 'decision', decisionInputs(s, n), n.id, nextSpec)
    }
    addLog(s, {
      at,
      kind: 'evidence_updated',
      nodeId: n.id,
      message: c.reason ?? `证据更新至 ${nextSpec.evidenceVersion}，已更新原判断节点（第 ${nextQV} 版）`,
      evidenceVersion: nextSpec.evidenceVersion,
      questionVersion: nextQV,
    })
    return
  }

  if (n.phase === 'done') {
    const prevWinner = n.decisionRecord?.selectedOptionId ?? n.decisionRecord?.recommendedOptionId
    const prevQV = n.decisionRecord?.questionVersion ?? prevSpec?.questionVersion ?? nextSpec.questionVersion
    if (evalResult.outcome === 'auto_resolve' && evalResult.winnerOptionId) {
      const winner = nextSpec.options.find(o => o.id === evalResult.winnerOptionId)!
      if (prevWinner && evalResult.winnerOptionId === prevWinner) {
        // Same winner retained without opening a new question: keep questionVersion synchronized across decision and decisionRecord.
        nextSpec.questionVersion = prevQV
        n.decision = nextSpec
        if (n.decisionRecord) {
          n.decisionRecord.questionVersion = prevQV
          n.decisionRecord.evidenceVersion = nextSpec.evidenceVersion
          n.decisionRecord.basis = structuredClone(nextSpec.basis)
        }
        addLog(s, {
          at,
          kind: 'evidence_updated',
          nodeId: n.id,
          message: `证据更新至 ${nextSpec.evidenceVersion}，原选择仍适用，沿用推荐「${winner.label}」`,
          evidenceVersion: nextSpec.evidenceVersion,
          questionVersion: prevQV,
        })
        return
      }
      // Winner changed under existing choice/constraints -> recompute ONLY affected downstream branch.
      reopenDownstream(s, n.id, winner.id)
      const resolvedQV = Math.max(prevQV, nextSpec.questionVersion)
      nextSpec.questionVersion = resolvedQV
      n.decision = nextSpec
      n.version++
      n.answer = winner.label
      n.decisionRecord = {
        nodeId: n.id,
        cardId: n.decisionRecord?.cardId ?? '',
        questionVersion: resolvedQV,
        evidenceVersion: nextSpec.evidenceVersion,
        actor: 'system',
        outcome: 'auto_resolved',
        selectedOptionId: winner.id,
        recommendedOptionId: winner.id,
        reason: c.reason ?? evalResult.reason,
        basis: structuredClone(nextSpec.basis),
        at,
        scope: 'plan',
      }
      s.decisionHistory ??= []
      s.decisionHistory.push(structuredClone(n.decisionRecord))
      addLog(s, {
        at,
        kind: 'evidence_updated',
        nodeId: n.id,
        message: `证据更新至 ${nextSpec.evidenceVersion}，结合原偏好重算推荐为「${winner.label}」，仅重算受影响分支`,
        evidenceVersion: nextSpec.evidenceVersion,
        questionVersion: resolvedQV,
      })
      return
    }

    // New trade-off exceeds prior choice, or conflict/gap emerged -> reopen ONLY affected branch.
    reopenDownstream(s, n.id)
    n.version++
    delete n.answer
    delete n.endedAt
    if (evalResult.outcome === 'gap') {
      const gapQV = Math.max(prevQV, nextSpec.questionVersion)
      nextSpec.questionVersion = gapQV
      n.decision = nextSpec
      n.phase = 'waiting_external'
      n.waiting = { since: at, reason: `缺少可比证据：${evalResult.gap ?? evalResult.reason}` }
      n.decisionRecord = {
        nodeId: n.id,
        cardId: '',
        questionVersion: gapQV,
        evidenceVersion: nextSpec.evidenceVersion,
        actor: 'system',
        outcome: 'gap_blocked',
        reason: evalResult.reason,
        basis: structuredClone(nextSpec.basis),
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
        evidenceVersion: nextSpec.evidenceVersion,
        questionVersion: gapQV,
      })
      return
    }
    const nextQV = Math.max(nextSpec.questionVersion, (prevSpec?.questionVersion ?? n.decisionRecord?.questionVersion ?? 0) + 1)
    nextSpec.questionVersion = nextQV
    n.decision = nextSpec
    delete n.decisionRecord
    n.phase = 'waiting_human'
    issue(s, 'decision', decisionInputs(s, n), n.id, nextSpec)
    addLog(s, {
      at,
      kind: 'evidence_updated',
      nodeId: n.id,
      message: c.reason ?? `新证据超出原选择范围，已重新提出第 ${nextQV} 版问题并仅重算受影响分支`,
      evidenceVersion: nextSpec.evidenceVersion,
      questionVersion: nextQV,
    })
    return
  }

  // Pending node: attach updated evidence spec before activation.
  n.decision = nextSpec
}

function withdrawDecision(s: State, c: Extract<Command, { type: 'withdrawDecision' }>, at: string, suspended?: State['cards'][number]) {
  const card = suspended ?? s.cards.find(x => x.id === c.cardId && x.version === c.version && x.kind === 'decision')
  if (!card) {
    // Concurrency Q10: if user already answered this question version, reject withdrawal cleanly.
    const answered = s.decisionHistory?.find(
      r => r.cardId === c.cardId && r.actor === 'user' && r.outcome === 'answered',
    )
    check(!answered, 'ALREADY_DECIDED')
    check(false, 'STALE_CARD')
  }
  const n = card.nodeId ? task(s, card.nodeId) : undefined
  check(n && n.kind === 'decision' &&
    (suspended ? n.phase === 'waiting_external' && n.suspendedQuestion === card : n.phase === 'waiting_human'), 'STALE_CARD')
  check(n.decisionRecord?.actor !== 'user', 'USER_DECISION_REQUIRED')
  const activeSpec = card.decision ?? n.decision
  check(activeSpec, 'BAD_DECISION')
  check(c.questionVersion === activeSpec.questionVersion, 'STALE_QUESTION_VERSION')
  if (c.expectedEvidenceVersion !== undefined) {
    check(activeSpec.evidenceVersion === c.expectedEvidenceVersion, 'STALE_EVIDENCE_VERSION')
  }
  nonempty(c.evidenceVersion)
  nonempty(c.reason)
  nonempty(c.recommendation)
  validateDecisionBasis(c.basis)
  const { unselectedIds } = computeExclusiveBranches(s)
  const sources = n.researchEvidenceNodeIds?.filter(id => !unselectedIds.has(id)).map(id => task(s, id))
  check(validSources(s, sources, c.basis.sources), 'MATERIAL_SOURCE_MISMATCH')
  check(!n.requireUserDecision && !activeSpec.requireUserDecision, 'USER_DECISION_REQUIRED')
  check(!c.basis.gap && !c.basis.conflict, 'WITHDRAWAL_NOT_ALLOWED')
  check(c.evidenceVersion !== activeSpec.evidenceVersion, 'STALE_EVIDENCE_VERSION')
  check(c.decision !== undefined, 'WITHDRAWAL_NOT_ALLOWED')
  validateDecisionSpec(c.decision)
  check(c.decision.evidenceVersion === c.evidenceVersion, 'STALE_EVIDENCE_VERSION')
  check(isDeepStrictEqual(c.basis, c.decision.basis), 'WITHDRAWAL_NOT_ALLOWED')
  const eligibility = canWithdrawDecision(n, c.decision, s, activeSpec)
  check(
    eligibility.eligible,
    n.requireUserDecision || c.decision.requireUserDecision ? 'USER_DECISION_REQUIRED' : 'WITHDRAWAL_NOT_ALLOWED',
  )
  const resolvedWinner = c.recommendedOptionId ?? eligibility.evaluation.winnerOptionId
  check(Boolean(resolvedWinner) && resolvedWinner === eligibility.evaluation.winnerOptionId, 'WITHDRAWAL_NOT_ALLOWED')

  const withdrawal: DecisionWithdrawal = {
    nodeId: n.id,
    cardId: card.id,
    cardVersion: card.version,
    questionVersion: c.questionVersion,
    originalQuestion: activeSpec.prompt,
    reason: c.reason,
    evidenceVersion: c.evidenceVersion,
    recommendation: c.recommendation,
    ...(resolvedWinner && { recommendedOptionId: resolvedWinner }),
    basis: structuredClone(c.basis),
    at,
    actor: 'system',
  }
  s.cards = s.cards.filter(x => x !== card)
  const updatedDecision = structuredClone(c.decision)
  updatedDecision.questionVersion = c.questionVersion
  if (resolvedWinner) updatedDecision.recommendedOptionId = resolvedWinner
  n.decision = updatedDecision
  delete n.suspendedQuestion
  n.withdrawal = withdrawal
  n.answer = c.recommendation
  const withdrawnRecord = {
    nodeId: n.id,
    cardId: card.id,
    questionVersion: c.questionVersion,
    evidenceVersion: c.evidenceVersion,
    actor: 'system' as const,
    outcome: 'withdrawn' as const,
    ...(resolvedWinner !== undefined && { recommendedOptionId: resolvedWinner }),
    reason: c.reason,
    basis: structuredClone(c.basis),
    at,
    scope: 'plan' as const,
  }
  n.decisionRecord = withdrawnRecord
  s.withdrawals ??= []
  s.withdrawals.push(structuredClone(withdrawal))
  s.decisionHistory ??= []
  s.decisionHistory.push(structuredClone(withdrawnRecord))
  // Never add system withdrawal to s.preferences and never expand authorization.
  addLog(s, {
    at,
    kind: 'system_withdrawn',
    nodeId: n.id,
    message: `系统撤回第 ${c.questionVersion} 版偏好问题：${c.reason}`,
    evidenceVersion: c.evidenceVersion,
    questionVersion: c.questionVersion,
  })
  finish(n, at)
}

function correctDecision(s: State, c: Extract<Command, { type: 'correctDecision' }>, at: string) {
  const n = task(s, c.nodeId)
  check(n.kind === 'decision' && n.phase === 'done', 'BAD_DECISION')
  check(n.decision?.allowCorrection !== false, 'FORBIDDEN')
  nonempty(c.note)
  const expectedQV = n.decision?.questionVersion ?? n.decisionRecord?.questionVersion ?? n.withdrawal?.questionVersion
  const expectedEV = n.decision?.evidenceVersion ?? n.decisionRecord?.evidenceVersion ?? n.withdrawal?.evidenceVersion
  check(expectedQV !== undefined && c.questionVersion === expectedQV, 'STALE_QUESTION_VERSION')
  check(expectedEV !== undefined && c.evidenceVersion === expectedEV, 'STALE_EVIDENCE_VERSION')
  // Request-id retries were handled by the journal before this transaction's CAS.
  // An unversioned legacy request can correct a given question/evidence pair once.
  if (c.revision !== undefined) check(c.revision === s.revision, 'STALE_REVISION')
  else check(!s.decisionHistory?.some(r => r.nodeId === n.id && r.outcome === 'corrected' &&
    r.questionVersion === expectedQV && r.evidenceVersion === expectedEV), 'STALE_REVISION')
  const matched = n.decision ? matchUserDecision({ ...n.decision, allowFreeReply: true }, c.note, c.condition, s.hardConstraints) : undefined
  reopenDownstream(s, n.id, matched?.resolvedOptionId)
  n.version++
  // Retire the previous preference even when the new condition requires clarification.
  s.preferences ??= []
  const corrPrefId = `pref:${n.id}:corr:${s.revision}`
  const matchedOpt =
    matched?.option ??
    (matched?.resolvedOptionId ? n.decision?.options.find(o => o.id === matched.resolvedOptionId) : undefined)
  const corrDimension = matchedOpt?.preferenceDimension ?? matched?.resolvedOptionId ?? 'custom'
  const decisionDimensions = new Set<string>([corrDimension])
  for (const p of n.decision?.profiles ?? []) decisionDimensions.add(p.id)
  for (const opt of n.decision?.options ?? []) {
    decisionDimensions.add(opt.id)
    if (opt.preferenceDimension) decisionDimensions.add(opt.preferenceDimension)
    for (const key of Object.keys(opt.ranks ?? {})) decisionDimensions.add(key)
  }
  for (const prior of s.preferences) {
    if (
      prior.scope === 'plan' &&
      prior.active !== false &&
      (prior.nodeId === n.id || (!prior.nodeId && decisionDimensions.has(prior.dimension)))
    ) {
      prior.active = false
      prior.supersededBy = corrPrefId
    }
  }
  s.preferences.push({
    id: corrPrefId,
    nodeId: n.id,
    active: true,
    dimension: corrDimension,
    label: c.note,
    source: 'user_correction',
    scope: 'plan',
    at,
    evidenceVersion: c.evidenceVersion,
    questionVersion: c.questionVersion,
    ...(c.condition && { condition: structuredClone(c.condition) }),
  })
  if (n.decision && !matched?.resolvedOptionId && (c.condition || matched?.freeReply === false)) {
    // The user supplied a condition, but no eligible answer. Do not record a winner.
    n.phase = 'waiting_human'
    delete n.answer
    delete n.endedAt
    delete n.decisionRecord
    n.decision = { ...n.decision, questionVersion: expectedQV + 1 }
    issue(s, 'decision', decisionInputs(s, n), n.id, n.decision)
    addLog(s, { at, kind: 'decision_asked', nodeId: n.id, message: '当前候选不满足所选条件，请重新确认',
      evidenceVersion: expectedEV, questionVersion: n.decision.questionVersion })
    return
  }
  n.answer = c.note
  n.decisionRecord = {
    nodeId: n.id,
    cardId: n.decisionRecord?.cardId ?? n.withdrawal?.cardId ?? '',
    questionVersion: c.questionVersion,
    evidenceVersion: c.evidenceVersion,
    actor: 'user',
    outcome: 'corrected',
    note: c.note,
    ...(matched?.resolvedOptionId && { selectedOptionId: matched.resolvedOptionId }),
    ...(c.condition && { condition: structuredClone(c.condition) }),
    basis: structuredClone(n.decision?.basis ?? n.withdrawal?.basis ?? { summary: c.note, columns: [], rows: [], sources: [] }),
    at,
    scope: 'plan',
  }
  s.decisionHistory ??= []
  s.decisionHistory.push(structuredClone(n.decisionRecord))
  addLog(s, {
    at,
    kind: 'decision_corrected',
    nodeId: n.id,
    message: `本人纠正判断为：${c.note}，仅重算受影响分支`,
    evidenceVersion: c.evidenceVersion,
    questionVersion: c.questionVersion,
  })
}

function execute(s: State, e: Event) {
  const c = e.command
  const at = e.at
  if (c.type === 'repairDraft') return repairDraft(s, c, at, e.materialScopeVersion !== 1)
  if (c.type === 'decide') {
    check(s.stage !== 'tripped' || s.cards.some(x => x.kind === 'budget' && x.id === c.cardId), 'TRIPPED')
    return decide(s, c, e)
  }
  if (s.stage === 'signed' && 'runId' in c) check(false, 'STALE_RUN')
  const collecting = c.type === 'submit' || c.type === 'wait' || c.type === 'fail' ||
    c.type === 'save' || c.type === 'saveFailed' || c.type === 'recover'
  check(s.stage === 'active' || (s.stage === 'tripped' && collecting), 'NOT_ACTIVE')
  if (c.type === 'updateEvidence' || c.type === 'correctDecision' || c.type === 'resume') {
    check(!correctionHold(s, c.nodeId), 'CORRECTION_PENDING')
  }
  if (c.type === 'propose' || c.type === 'dispatch') check(c.revision === s.revision, 'STALE_REVISION')
  switch (c.type) {
    case 'correctBranch': return correctBranch(s, e, c)
    case 'tick': return
    case 'updateEvidence': return updateEvidence(s, c, at)
    case 'withdrawDecision': return withdrawDecision(s, c, at)
    case 'correctDecision': return correctDecision(s, c, at)
    case 'recover':
      // Only after the host has fenced old processes. Old receipts are no longer eligible.
      for (const n of s.nodes) if (n.phase === 'running') {
        interrupt(s, n, at, 'interrupted')
        if (s.proposal?.saving.includes(n.id)) {
          // No verified checkpoint was received. Keep work visible, cancel the unsafe change.
          withdraw(s)
        }
      }
      return
    case 'propose': return propose(s, c.changes, c.reason, e.id)
    case 'withdraw':
      check(s.proposal?.id === c.proposalId, 'STALE_CHANGE')
      return withdraw(s)
    case 'dispatch': {
      const n = task(s, c.nodeId)
      check(dispatchCandidates(s, e.materialScopeVersion !== 1).includes(n.id), 'NOT_READY')
      delete n.retryOfRunId
      n.phase = 'running'
      n.startedAt ??= at
      n.runs.push({ id: e.id, version: n.version, start: at })
      registerDispatch(s, n.id, e.id)
      if (s.ruleVersion === 'hive-v1') s.executionCount = (s.executionCount ?? 0) + 1
      return
    }
    case 'saveFailed':
    case 'save': {
      const n = task(s, c.nodeId)
      check(s.proposal?.id === c.proposalId && s.proposal.saving.includes(n.id), 'STALE_CHANGE')
      check(n.kind === 'ai' && n.runs.at(-1)?.id === c.runId, 'STALE_RUN')
      if (c.type === 'saveFailed') {
        nonempty(c.reason)
        s.proposal.saveErrors = s.proposal.saveErrors.filter(x => x.nodeId !== n.id)
        s.proposal.saveErrors.push({ nodeId: n.id, reason: c.reason })
        return
      }
      nonempty(c.checkpoint)
      stopRun(n, at, 'saved')
      n.checkpoint = c.checkpoint
      n.checkpointVersion = n.version
      releaseSave(s, n)
      return
    }
    case 'pause':
    case 'resume': {
      const n = task(s, c.nodeId)
      check(!['running', 'unresolved', 'submitted', 'done', 'failed'].includes(n.phase), 'NOT_PAUSABLE')
      if (c.type === 'pause') n.manual = true
      else if (n.manual) delete n.manual
      else {
        check(n.phase === 'waiting_external' && n.kind !== 'decision' && !paused(s, n), 'NOT_WAITING')
        s.cards = s.cards.filter(x => x.nodeId !== n.id || x.kind !== 'timeout')
        wake(n, at)
      }
      return
    }
    case 'done': {
      const n = task(s, c.nodeId)
      check(n.phase === 'waiting_user' && !paused(s, n) && c.version === n.version, 'NOT_TODO')
      nonempty(c.note)
      n.answer = c.note
      if (c.artifacts) {
        artifacts(s, c.artifacts)
        n.current = e.id
        n.outputs.push({ runId: e.id, version: n.version, summary: c.note, artifacts: c.artifacts, at })
      }
      finish(n, at)
      return
    }
    case 'reconcile':
    case 'submit':
    case 'fail':
    case 'wait': {
      const n = task(s, c.nodeId)
      const run = n.runs.at(-1)
      check(run && run.id === c.runId && run.version === n.version, 'STALE_RUN')
      if (c.type === 'reconcile') {
        check(n.phase === 'unresolved' && c.version === n.version, 'STALE_RUN')
        nonempty(c.reason)
        s.cards = s.cards.filter(card => card.kind !== 'recovery' || card.runId !== run.id)
      } else {
        check(n.phase === 'running', 'STALE_RUN')
        if (n.kind === 'ai' && s.proposal?.saving.includes(n.id)) {
          check(s.proposal.saveErrors.some(x => x.nodeId === n.id), 'SAVE_REQUIRED')
          withdraw(s)
        }
        stopRun(n, at, c.type)
      }
      if (c.type === 'submit' || c.type === 'reconcile') {
        nonempty(c.result.summary)
        artifacts(s, c.result.artifacts)
        if (c.result.assessment) {
          const a = c.result.assessment
          check(['unknown', 'supported', 'missed'].includes(a.verdict), 'BAD_VERDICT')
          nonempty(a.finding)
          nonempty(a.basis)
        }
        n.outputs.push({ summary: c.result.summary, artifacts: c.result.artifacts,
          ...(c.result.assessment && { assessment: c.result.assessment }), at, runId: c.runId, version: n.version })
        n.current = c.runId
        n.phase = 'submitted'
      } else {
        nonempty(c.reason)
        releaseSave(s, n)
        if (c.type === 'wait') {
          // Waiting is not authorization to repeat an external call on wake.
          if (s.ruleVersion === 'hive-v1' && isExternalAction(n)) return failure(s, n, c.reason)
          if (c.until !== undefined) time(c.until)
          n.phase = 'waiting_external'
          n.waiting = { since: at, reason: c.reason, ...(c.until && { until: c.until }) }
        } else failure(s, n, c.reason)
      }
      return
    }
    case 'verify': {
      const n = task(s, c.nodeId)
      const o = currentOutput(n)
      check(n.phase === 'submitted' && o && !o.check && o.runId === c.runId && o.version === n.version, 'STALE_RUN')
      nonempty(c.reason)
      check(typeof c.ok === 'boolean' && (!c.ok || c.correction === undefined), 'BAD_CHECK')
      if (c.usage !== undefined) registerLegacyUsage(s, c.runId)
      o.check = { ok: c.ok, reason: c.reason }
      for (const k of ['tokens', 'usd'] as const) {
        const value = c.usage?.[k] ?? 0
        check(Number.isFinite(value) && value >= 0, 'BAD_USAGE')
        s.usage[k] = k === 'usd' ? addAmount(s, 'spent', value) : s.usage[k] + value
      }
      releaseSave(s, n)
      if (!c.ok) {
        if (n.purpose === 'export') return failure(s, n, c.reason)
        if (s.proposal?.affected.includes(n.id)) withdraw(s)
        if (s.ruleVersion === 'hive-v1' && (e.correctionVersion === 1 || s.autoCorrectionLimit !== undefined)) {
          s.autoCorrectionLimit ??= 1
          return failedCheck(s, e, n, c.reason, c.correction)
        }
        retry(s, n, c.reason, at)
      } else if (!s.proposal?.affected.includes(n.id)) finish(n, at)
      else if (n.purpose === 'export') withdraw(s)
      return
    }
    default: check(false, 'UNKNOWN_COMMAND')
  }
}

/** Private mutable fold over a fresh state. Never persist a command rejected by the fold. */
export function fold(s: State | undefined, e: Event, options?: ReplayOptions): State {
  const c = e.command
  check(allowed[e.actor]?.includes(c.type), 'FORBIDDEN')
  check(e.revision === (s?.revision ?? 0) + 1, 'STALE_REVISION')
  time(e.at)
  if (c.type === 'create' || c.type === 'redraft' || c.type === 'reviseDraft') {
    if (c.type === 'reviseDraft') {
      check(s && s.stage === 'draft' && s.ruleVersion === 'hive-v1', 'STRUCTURE_LOCKED')
      check(c.baseDraftRevision === (s.draftRevision ?? 1), 'STALE_DRAFT')
    } else {
      check(c.type === 'create' ? !s : s?.stage === 'redraft', 'STRUCTURE_LOCKED')
    }
    check(c.plan.id === e.planId, 'WRONG_PLAN')
    rejectForgedSource(c.plan)
    const plan = { ...c.plan }
    let inheritedLegacyVersion = options?.trustedRuleVersion
    if (s) {
      check(time(e.at) >= time(s.updatedAt), 'CLOCK_REVERSED')
      if (c.type === 'reviseDraft') {
        // Explicit full-modify semantics: replace node graph and explicitly supplied fields,
        // retain omitted provenance/authorization/constraints/materials/schedule/unchanged budget dimensions,
        // and strictly forbid redline relaxation or provenance rewriting.
        if (!plan.mode && s.mode) plan.mode = s.mode
        plan.denyToolTags = plan.denyToolTags !== undefined ? [...plan.denyToolTags] : [...(s.denyToolTags ?? [])]
        check((s.denyToolTags ?? []).every(t => plan.denyToolTags!.includes(t)), 'REDLINE_RELAXED')
        if (plan.authorization === undefined && s.authorization !== undefined) {
          plan.authorization = structuredClone(s.authorization)
        } else if (plan.authorization !== undefined && s.authorization !== undefined) {
          check(
            s.authorization.denyToolTags.every(t => plan.authorization!.denyToolTags.includes(t)),
            'REDLINE_RELAXED',
          )
        }
        plan.budget = mergeBudget(s.budget, c.plan.budget)
        if (s.fromPlanId !== undefined) {
          if (plan.fromPlanId !== undefined) check(plan.fromPlanId === s.fromPlanId, 'FORBIDDEN_SOURCE')
          else plan.fromPlanId = s.fromPlanId
        }
        if (s.fromRevision !== undefined) {
          if (plan.fromRevision !== undefined) check(plan.fromRevision === s.fromRevision, 'FORBIDDEN_SOURCE')
          else plan.fromRevision = s.fromRevision
        }
        if (plan.fromSummary === undefined && s.fromSummary !== undefined) {
          plan.fromSummary = structuredClone(s.fromSummary)
        } else if (plan.fromSummary !== undefined && s.fromSummary !== undefined) {
          plan.fromSummary = {
            ...structuredClone(plan.fromSummary),
            ...(plan.fromSummary.decisions === undefined && s.fromSummary.decisions !== undefined
              ? { decisions: structuredClone(s.fromSummary.decisions) }
              : {}),
            ...(plan.fromSummary.priorDecisions === undefined && s.fromSummary.priorDecisions !== undefined
              ? { priorDecisions: structuredClone(s.fromSummary.priorDecisions) }
              : {}),
            ...(plan.fromSummary.materials === undefined && s.fromSummary.materials !== undefined
              ? { materials: structuredClone(s.fromSummary.materials) }
              : {}),
            inheritedApproval: false,
          }
        }
        if (plan.materials === undefined && s.materials !== undefined) {
          plan.materials = structuredClone(s.materials)
        }
        if (plan.startAt === undefined && s.startAt !== undefined) plan.startAt = s.startAt
        if (plan.endAt === undefined && s.endAt !== undefined) plan.endAt = s.endAt
        if (plan.deadline === undefined && s.deadline !== undefined) plan.deadline = s.deadline
        if (plan.hardConstraints === undefined && s.hardConstraints !== undefined) {
          plan.hardConstraints = structuredClone(s.hardConstraints)
        }
        if (plan.preferences === undefined && s.preferences !== undefined) {
          plan.preferences = structuredClone(s.preferences)
        }
        if (plan.contextFiles === undefined && s.contextFiles?.length) {
          plan.contextFiles = structuredClone(s.contextFiles)
        }
        if (plan.maxWaitDays === undefined && s.maxWaitDays !== undefined) {
          plan.maxWaitDays = s.maxWaitDays
        }
        plan.draftId = s.draftId ?? s.id
        plan.draftRevision = (s.draftRevision ?? 1) + 1
        plan.origin = 'revise'
        plan.ruleVersion = 'hive-v1'
        plan.planningCalls = (s.planningCalls ?? 1) + 1
        inheritedLegacyVersion = undefined
      } else {
        if (!plan.mode && s.mode) plan.mode = s.mode
        plan.denyToolTags ??= s.denyToolTags ?? []
        check(s.denyToolTags?.every(t => plan.denyToolTags!.includes(t)), 'REDLINE_RELAXED')
        plan.budget = { ...normalizeBudget(s.budget), ...normalizeBudget(plan.budget) }
        if (s.ruleVersion === 'hive-v1' || isHiveV1(plan)) {
          plan.ruleVersion = 'hive-v1'
          plan.origin = plan.origin ?? 'replan'
          plan.draftId = plan.draftId ?? s.draftId ?? s.id
          plan.draftRevision = (s.draftRevision ?? 1) + 1
          plan.planningCalls = (s.planningCalls ?? 1) + 1
          inheritedLegacyVersion = undefined
        } else if (s.ruleVersion === 'legacy-r2' || s.ruleVersion === 'legacy-r3') {
          inheritedLegacyVersion = s.ruleVersion
        }
      }
    }
    if (isHiveV1(plan) && (e.correctionVersion === 1 || s?.autoCorrectionLimit !== undefined)) {
      plan.autoCorrectionLimit = correctionLimit(plan.autoCorrectionLimit === undefined ? s?.autoCorrectionLimit : plan.autoCorrectionLimit)
    }
    const draft = build(plan, e.tools ?? [], e.at, inheritedLegacyVersion, c.type === 'reviseDraft' ? s : undefined,
      e.materialScopeVersion !== 1)
    if (s) {
      if (draft.ruleVersion === 'hive-v1') trackRemovedSources(s, draft)
      carryUsage(s, draft)
      if (s.ruleVersion === 'hive-v1') {
        draft.executionCount = s.executionCount ?? 0
        draft.waitMinutes = s.waitMinutes ?? 0
        if (s.logs?.length) draft.logs = structuredClone(s.logs)
      }
      if (c.type === 'redraft') {
        // Do not restore outputs, approvals or purposes from the old plan. Keep
        // version floors even if a rejected draft temporarily drops an ID.
        const floors = new Map(s.versionFloor?.map(n => [n.id, n.version]))
        for (const n of s.nodes) if (n.phase === 'done') floors.set(n.id, n.version + 1)
        if (floors.size) draft.versionFloor = Array.from(floors, ([id, version]) => ({ id, version }))
        for (const n of draft.nodes) n.version = floors.get(n.id) ?? n.version
      }
    }
    draft.issued = s?.issued ?? 0
    draft.revision = e.revision
    const planCard = issue(draft, 'plan', [])
    // A previously validated mapping may predate per-step attachment scopes.
    if (plan.validation?.canConfirm && draft.validation?.status === 'needs_clarification' &&
        draft.validation.missing?.length && draft.validation.missing.every(m => m.field === 'materialRefs') &&
        draft.nodes.every(n => n.materialRefs === undefined)) {
      planCard.clarification = draft.validation.question ?? "请核对材料范围后重新确认"
    }
    return draft
  }
  check(s && s.id === e.planId, 'WRONG_PLAN')
  const elapsed = time(e.at) - time(s.updatedAt)
  check(elapsed >= 0, 'CLOCK_REVERSED')
  const anyRunning = s.nodes.some(n => n.phase === 'running')
  if (anyRunning) addElapsed(s, elapsed)
  else if (
    s.ruleVersion === 'hive-v1' &&
    s.stage === 'active' &&
    s.nodes.some(n => n.phase === 'waiting_human' || n.phase === 'waiting_user' || n.phase === 'waiting_external')
  ) {
    s.waitMinutes = (s.waitMinutes ?? 0) + elapsed / 60000
  }
  s.updatedAt = e.at
  if (c.type === 'recordUsage') {
    recordUsage(s, c, e.id)
    // A charge can pause scheduling, never assert that an in-flight call
    // has stopped or advance an unrelated business decision.
    if (s.stage === 'active' && exhausted(s)) {
      s.stage = 'tripped'
      issue(s, 'budget', [])
    }
  } else {
    execute(s, e)
    if (s.stage === 'active' && exhausted(s)) trip(s, e.at)
    advance(s, e.at)
  }
  s.revision = e.revision
  return s
}
