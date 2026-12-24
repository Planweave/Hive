import { createHash } from 'node:crypto'
import type { PlanView, Progress, Request, CorrectionInput } from '../core/src/progress/index.js'
import type { ReviewResult as Review } from '../adapters/planner/types.js'
import type { Snapshot } from '../adapters/planner/planner.js'
import { check, type Store } from './store.js'

export type Settings = { autoCorrectionLimit: number; revision: number }
export type Limit = { autoCorrectionLimit?: number }
export type { CorrectionInput }
export type SystemCheck = { actor: 'system'; command: Extract<Request['command'], { type: 'verify' }> }

export function limit(value: unknown): number {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0, 'BAD_CORRECTION_LIMIT')
  return value
}

export function correctionInput(meta: CorrectionInput, write: boolean): CorrectionInput {
  check(
    meta &&
      Object.keys(meta).every(
        (k) =>
          ['nodeId', 'revision', 'action', 'correctionId', 'instruction', 'reason'].includes(k) ||
          (write && k === 'requestId'),
      ),
    'BAD_CORRECTION',
  )
  check(
    typeof meta.nodeId === 'string' && meta.nodeId.trim() && Number.isSafeInteger(meta.revision),
    'BAD_CORRECTION',
  )
  check(['restart', 'retry', 'stop', 'revise', 'supplement'].includes(meta.action), 'BAD_CORRECTION')
  for (const key of ['correctionId', 'reason', 'instruction'] as const) {
    const s = meta[key]
    if (s !== undefined) check(typeof s === 'string' && s.trim() && s.length <= 8000, 'BAD_CORRECTION')
  }
  if (['revise', 'supplement'].includes(meta.action)) check(meta.instruction, 'INSTRUCTION_REQUIRED')
  if (['retry', 'supplement', 'stop'].includes(meta.action)) check(meta.correctionId, 'CORRECTION_REQUIRED')
  return {
    nodeId: meta.nodeId,
    revision: meta.revision,
    action: meta.action,
    ...(meta.correctionId ? { correctionId: meta.correctionId } : {}),
    ...(meta.instruction ? { instruction: meta.instruction } : {}),
    ...(meta.reason ? { reason: meta.reason } : {}),
  }
}

// Associate only an actual decision event. An automatic comparison that retained
// a person's earlier selection must never become a second user answer.
export function decisionReceipts(view: PlanView, events: ReturnType<Progress['events']>) {
  return view.decisionHistory?.map((record) => {
    if (record.actor !== 'user') return record
    const matches = events.filter((e) => {
      const c = e.command
      if (e.actor !== 'user' || e.at !== record.at || !e.requestId.startsWith('user-')) return false
      if (c.type === 'correctDecision')
        return (
          record.outcome === 'corrected' &&
          c.nodeId === record.nodeId &&
          c.note === record.note &&
          c.questionVersion === record.questionVersion
        )
      return (
        c.type === 'decide' &&
        c.cardId === record.cardId &&
        c.approve &&
        c.note === record.note &&
        c.questionVersion === record.questionVersion
      )
    })
    return matches.length === 1
      ? { ...record, eventId: matches[0]!.id, requestId: matches[0]!.requestId.slice(5) }
      : record
  })
}

export function currentSubmitted(store: Store, ready: Snapshot) {
  const n = store.progress.show(ready.planId).nodes.find((n) => n.id === ready.nodeId)
  return Boolean(
    n &&
    !n.branchStopped &&
    n.phase === 'submitted' &&
    n.current === ready.runId &&
    n.version === ready.version &&
    n.outputs.some(
      (o) =>
        o.runId === ready.runId &&
        !o.check &&
        o.version === ready.version &&
        o.artifacts[0]?.sha256 === ready.artifact?.sha256,
    ),
  )
}

export function verifyReview(store: Store, snapshot: Snapshot, review: Review): SystemCheck {
  const { planId, nodeId, runId, version } = snapshot
  check(
    currentSubmitted(store, snapshot) &&
      review.runId === runId &&
      review.nodeId === nodeId &&
      review.version === version,
    'STALE_REVIEW',
  )
  const { approval } = store.latest(planId)
  check(approval, 'UNCONFIRMED')
  const view = store.progress.show(planId)
  const nodes = new Map(view.nodes.map((n) => [n.id, n]))
  // Ignore a dependency not present in the actual, approved execution packet.
  const allowed = new Map([[nodeId, runId]])
  for (const [, rid] of allowed) {
    const rec = store.call(rid)
    check(rec?.packet.planId === planId && rec.binding.approved === approval.approved, 'INVALID_REVIEW')
    for (const i of rec.packet.inputs) {
      if (i.output && nodes.get(i.id)?.kind === 'ai' && !allowed.has(i.id)) allowed.set(i.id, i.output.runId)
    }
  }
  check(
    ['pass', 'correct', 'needs_human'].includes(review.status) &&
      review.reason?.trim() &&
      Array.isArray(review.evidence),
    'INVALID_REVIEW',
  )
  const evidence = review.evidence.map((x) => {
    const n = nodes.get(x.nodeId)
    const artifact = n?.outputs
      .find((o) => o.runId === x.runId && o.version === x.version)
      ?.artifacts.find((a) => a.sha256 === x.sha256)
    check(
      n && n.version === x.version && allowed.get(n.id) === x.runId && artifact && x.quote?.trim(),
      'INVALID_REVIEW',
    )
    const body = store.text(artifact.sha256),
      actual = store.call(x.runId)
    check(
      body.includes(x.quote) &&
        createHash('sha256').update(body).digest('hex') === artifact.sha256 &&
        actual?.snapshot.artifact?.sha256 === artifact.sha256 &&
        actual.binding.approved === approval.approved,
      'INVALID_REVIEW',
    )
    return { nodeId: n.id, version: n.version, runId: x.runId, sha256: artifact.sha256, quote: x.quote }
  })
  const target = review.sourceNodeId
  if (target) check(allowed.has(target) && evidence.some((e) => e.nodeId === target), 'INVALID_REVIEW')
  if (review.status === 'correct') check(target && review.instruction?.trim(), 'INVALID_REVIEW')
  if (review.status === 'pass') check(!target && evidence.some((e) => e.nodeId === nodeId), 'INVALID_REVIEW')
  const help = review.help?.trim()
  const command: SystemCheck['command'] = {
    type: 'verify',
    nodeId,
    runId,
    ok: review.status === 'pass',
    reason: review.reason,
  }
  if (!command.ok)
    command.correction = {
      ...(target ? { nodeId: target } : {}),
      ...(review.instruction?.trim() ? { instruction: review.instruction } : {}),
      ...(review.status === 'needs_human' ? { needsHuman: true } : {}),
      ...(help ? { help } : {}),
      evidence,
    }
  return { actor: 'system', command }
}
