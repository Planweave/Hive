import { reconciliation, toRecoverySnapshot } from './reconciliation.js'
import { isDeepStrictEqual } from 'node:util'
import {
  replay,
  packet,
  type Event,
  type Card,
  type RecoveryEvidence,
  type RecoverySnapshot,
  type Task,
} from '../core/src/progress/index.js'
import type { PlannerEngine } from './planning.js'
import { check, digest, type Approval, type Store } from './store.js'

export interface Review {
  action: 'manual'
  oldRunId: string
  callId: string
  runIds: string[]
  stopSource: 'user'
}

export type ReviewCard = Card & {
  recovery?: Review
  recoveryEvidence?: RecoveryEvidence
  recoveryError?: string
}

export type Attestation = Review & {
  planId: string
  nodeId: string
  version: number
  cardId: string
  cardVersion: number
  revision: number
  evidenceDigest?: string
}

// Recreate the packet at dispatch time. The current task may have a different
// approval, and a crash before planner registration leaves no planner packet.
export function dispatchAt(events: Event[], nodeId: string, runId: string) {
  const end = events.findIndex(
    (e) =>
      e.id === runId && e.actor === 'system' && e.command.type === 'dispatch' && e.command.nodeId === nodeId,
  )
  check(end >= 0, 'MISSING_DISPATCH')
  const p = packet(replay(events.slice(0, end + 1)), nodeId)
  check(p?.runId === runId, 'STALE_RUN')
  return p
}

export function collectRecoverySnapshots(engine: PlannerEngine, task: Task): RecoverySnapshot[] {
  const snaps: RecoverySnapshot[] = []
  for (const run of task.runs) {
    const s = engine.snapshot(run.id)
    if (s) snaps.push(toRecoverySnapshot(s))
  }
  return snaps
}

function verifyHistory(store: Store, engine: PlannerEngine, approval: Approval, task: Task, first: number) {
  const events = store.progress.events(approval.planId)
  const runs = task.runs
  const history = runs.map((run, index) => {
    const p = dispatchAt(events, task.id, run.id)
    const actual = engine.snapshot(run.id)
    const mirror = store.call(run.id)
    check(run.version === p.version && p.planId === approval.planId, 'STALE_RUN')
    if (actual) {
      check(
        actual.planId === approval.planId &&
          actual.nodeId === task.id &&
          actual.runId === run.id &&
          actual.version === p.version &&
          actual.call.id?.trim() &&
          actual.approvalHash === digest(approval) &&
          actual.packetHash === digest(p) &&
          actual.packetHash === digest(actual.packet) &&
          actual.approvalCardId === p.approvalCardId &&
          (!mirror ||
            (mirror.snapshot.call.id === actual.call.id && digest(mirror.packet) === actual.packetHash)),
        'SNAPSHOT_CONFLICT',
      )
    } else check(!mirror, 'SNAPSHOT_CONFLICT')
    const proof = reconciliation(events, task, index, actual, store, approval, (id) =>
      id === run.id ? p : dispatchAt(events, task.id, id),
    )
    return { run, packet: p, actual, proof }
  })
  // Every unresolved run followed by a dispatch must have its own user
  // approval in the journal and host attestation, including gaps before SQLite claim.
  for (let i = 1; i < history.length; i++) {
    const prev = history[i - 1]!
    if (prev.proof || !['interrupted', 'budget'].includes(prev.run.reason ?? '')) continue
    const next = history[i]!
    const left = events.findIndex((e) => e.id === prev.run.id)
    const right = events.findIndex((e) => e.id === next.run.id)
    const e = events
      .slice(left + 1, right)
      .find(
        (ev) =>
          ev.actor === 'user' &&
          ev.command.type === 'decide' &&
          ev.command.approve &&
          ev.command.cardId === next.packet.approvalCardId,
      )
    check(e && e.command.type === 'decide', 'MISSING_RECOVERY_APPROVAL')
    const a = store.attestation(e.requestId)
    check(
      a &&
        a.planId === approval.planId &&
        a.nodeId === task.id &&
        a.version === prev.run.version &&
        a.cardId === next.packet.approvalCardId &&
        a.cardVersion === e.command.version &&
        a.revision + 1 === e.revision &&
        a.evidenceDigest === e.command.evidenceDigest &&
        typeof a.evidenceDigest === 'string' &&
        /^[a-f0-9]{64}$/.test(a.evidenceDigest) &&
        e.command.oldRunId === a.oldRunId &&
        isDeepStrictEqual(e.command.stoppedRunIds, a.runIds) &&
        a.stopSource === 'user' &&
        a.action === 'manual' &&
        a.runIds.at(-1) === prev.run.id,
      'MISSING_RECOVERY_APPROVAL',
    )
    const start = i - a.runIds.length
    const old = history[start]?.actual
    check(
      old &&
        a.oldRunId === old.runId &&
        a.callId === old.call.id &&
        a.runIds.every((id, k) => history[start + k]?.run.id === id),
      'MISSING_RECOVERY_APPROVAL',
    )
  }
  for (let i = 0; i < first;) {
    const { run, actual, proof } = history[i]!
    check(actual && run.end && ['ready', 'failed'].includes(actual.state), 'PREFIX_UNVERIFIED')
    const retired = actual.retirement
    if (!retired) {
      check(proof || !['interrupted', 'budget'].includes(run.reason ?? ''), 'PREFIX_UNVERIFIED')
      i++
      continue
    }
    const ids = retired.stoppedRunIds
    check(
      actual.state === 'failed' &&
        Array.isArray(ids) &&
        ids.length &&
        i + ids.length <= first &&
        ids.every((id, j) => {
          const x = history[i + j]!
          return (
            x.run.id === id &&
            x.run.version === run.version &&
            x.run.end &&
            ['interrupted', 'budget'].includes(x.run.reason ?? '') &&
            (!j || !x.actual)
          )
        }),
      'PREFIX_UNVERIFIED',
    )
    i += ids.length
    const successor = history[i]!
    check(
      successor.run.id === retired.nextRunId && successor.packet.approvalCardId === retired.approvalCardId,
      'PREFIX_UNVERIFIED',
    )
  }
}

// reviewInterrupted is only valid before the core consumes the recovery card.
// Immediately before dispatch we can still check every run against the durable attestation.
export function verifyChain(engine: PlannerEngine, store: Store, approval: Approval, task: Task, r: Review) {
  const { oldRunId, callId, runIds } = r
  const prior = engine.snapshot(oldRunId)
  const current = engine.current()
  check(
    r.action === 'manual' &&
      r.stopSource === 'user' &&
      typeof callId === 'string' &&
      callId.trim() &&
      current.approval &&
      digest(current.approval) === digest(approval) &&
      digest(current.draft) === approval.approved &&
      prior?.state === 'running' &&
      prior.call.id === callId &&
      prior.planId === approval.planId &&
      prior.nodeId === task.id &&
      prior.version === task.version &&
      prior.approvalHash === digest(approval) &&
      prior.runId === oldRunId &&
      prior.packetHash === digest(prior.packet),
    'REVIEW_REQUIRED',
  )
  const start = task.runs.findIndex((run) => run.id === oldRunId)
  const runs = task.runs.slice(start)
  check(
    start >= 0 &&
      new Set(runIds).size === runs.length &&
      isDeepStrictEqual(
        runIds,
        runs.map((run) => run.id),
      ),
    'STALE_RUN',
  )
  check(
    !prior.retirement &&
      runs.every(
        (run, i) =>
          run.version === task.version &&
          run.end &&
          ['interrupted', 'budget'].includes(run.reason ?? '') &&
          (!i || !engine.snapshot(run.id)),
      ),
    'STALE_RUN',
  )
  verifyHistory(store, engine, approval, task, start)
}

export function reviewCard(
  card: Card,
  task: Task | undefined,
  engine: PlannerEngine,
  store: Store,
  approval: Approval,
): ReviewCard {
  try {
    check(
      task?.kind === 'ai' && task.phase === 'unresolved' && card.runId && task.runs.at(-1)?.id === card.runId,
      'STALE_RUN',
    )
    const latest = engine.snapshot(card.runId)
    if (latest?.state === 'failed' && !latest.retirement) {
      const saved = store.call(card.runId)
      if (
        saved &&
        digest(saved.snapshot) === digest(latest) &&
        saved.binding.approved === approval.approved &&
        engine.recover(latest.packet, approval, latest).action === 'manual'
      ) {
        return { ...card, recoveryError: '已核实旧调用失败。原中断记录仍冻结，请人工核对，不能重复执行。' }
      }
    }
    // 1. Native core auditRecovery with real planner snapshots
    const snapshots = collectRecoverySnapshots(engine, task)
    const audit = store.progress.auditRecovery(approval.planId, task.id, snapshots)
    check(audit.ok && !audit.frozen && audit.oldRunId && audit.evidence, audit.code ?? 'PREFIX_UNVERIFIED')

    const evidence = audit.evidence
    check(
      evidence.planId === approval.planId &&
        evidence.nodeId === task.id &&
        evidence.version === task.version &&
        evidence.revision === store.progress.show(approval.planId).revision &&
        typeof evidence.evidenceDigest === 'string' &&
        /^[a-f0-9]{64}$/i.test(evidence.evidenceDigest) &&
        isDeepStrictEqual(evidence.requiredRunIds, audit.requiredRunIds) &&
        Array.isArray(evidence.verifiedPrefix) &&
        audit.requiredRunIds.length > 0 &&
        isDeepStrictEqual(
          [...evidence.verifiedPrefix.map((p) => p.runId), ...evidence.requiredRunIds],
          task.runs.map((r) => r.id),
        ) &&
        evidence.verifiedPrefix.every((item) =>
          item.kind === 'reconciled_rework'
            ? Boolean(
                item.reconciliation &&
                isDeepStrictEqual(item.reconciliation, audit.reconciliations[item.runId]),
              )
            : ['normal', 'retired'].includes(item.kind) && !item.reconciliation,
        ),
      'REVIEW_REQUIRED',
    )

    // 2. Native planner reviewInterrupted cross-check
    const reviewed = engine.reviewInterrupted(task.id)
    const recovery: Review = {
      action: reviewed.action,
      oldRunId: reviewed.oldRunId,
      callId: reviewed.callId,
      runIds: reviewed.runIds,
      stopSource: 'user',
    }
    check(
      recovery.oldRunId === audit.oldRunId && isDeepStrictEqual(recovery.runIds, audit.requiredRunIds),
      'PREFIX_UNVERIFIED',
    )

    // 3. Host mirror, attestation & byte verification
    verifyChain(engine, store, approval, task, recovery)
    return { ...card, recovery, recoveryEvidence: audit.evidence }
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    const reason =
      message === 'PREFIX_UNVERIFIED' || message === 'ORDER_INVALID' || message === 'MISSING_REASON'
        ? '前序退役范围、核回顺序或后继批准不一致'
        : message === 'SNAPSHOT_CONFLICT' || message === 'SOURCE_MISMATCH'
          ? '执行快照与派发记录不一致'
          : message === 'MISSING_RECOVERY_APPROVAL' || message === 'GAP_UNVERIFIED'
            ? '缺少匹配的逐轮批准记录'
            : '缺少可信运行记录或中断链不完整'
    return {
      ...card,
      recoveryError: '暂时无法确认上次执行状态：' + reason + '，无法核对，暂不能批准重试',
    }
  }
}
