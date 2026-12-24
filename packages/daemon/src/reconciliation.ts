import {
  extractReconciliationProof,
  replay,
  verifyReconciliationProof,
  type Event,
  type ReconciliationProof,
  type RecoverySnapshot,
  type Task,
} from '../core/src/progress/index.js'
import { validateReconciliationProof, type Snapshot } from '../adapters/planner/planner.js'
import { isDeepStrictEqual } from 'node:util'
import { toPlannerPacket } from './planning.js'
import { digest, type Store, type Approval, type Packet } from './store.js'

export { verifyReconciliationProof }
export type { ReconciliationProof }

export function toRecoverySnapshot(snapshot: Snapshot): RecoverySnapshot {
  return {
    runId: snapshot.runId,
    planId: snapshot.planId,
    nodeId: snapshot.nodeId,
    version: snapshot.version,
    state: snapshot.state,
    ...(snapshot.call.id?.trim() ? { callId: snapshot.call.id } : {}),
    ...(snapshot.artifact?.sha256 ? { sha256: snapshot.artifact.sha256 } : {}),
    ...(snapshot.approvalCardId ? { approvalCardId: snapshot.approvalCardId } : {}),
    ...(snapshot.retirement ? { retirement: snapshot.retirement } : {}),
  }
}

// The core and planner validate the proof independently. The host also
// binds each approval transition to the actual dispatch packets and to
// the state immediately after that event (never a later merged handoff).
export function verifySuccessorApproval(
  events: Event[],
  proof: ReconciliationProof,
  first: Packet,
  next: Packet,
): boolean {
  if (
    !first.approvalCardId ||
    !next.approvalCardId ||
    first.planId !== proof.planId ||
    next.planId !== proof.planId ||
    first.nodeId !== next.nodeId ||
    first.runId !== proof.runId ||
    next.runId !== proof.successorRunId ||
    first.version !== proof.version ||
    next.version !== proof.successorVersion ||
    next.version <= first.version
  )
    return false
  const steps = 'versionSteps' in proof ? proof.versionSteps : undefined
  if (next.version === first.version + 1 && next.approvalCardId === first.approvalCardId)
    return steps === undefined
  if (!Array.isArray(steps) || steps.length !== next.version - first.version) return false
  let currentVersion = first.version,
    currentApproval = first.approvalCardId
  let stepIndex = 0
  const left = events.findIndex((e) => e.id === proof.verifyEventId)
  const right = events.findIndex((e) => e.id === next.runId)
  if (
    left <= 0 ||
    right <= left ||
    events[left]?.revision !== proof.verifyRevision ||
    events[right]?.revision !== proof.successorDispatchRevision
  )
    return false
  try {
    for (let i = left; i < right; i++) {
      const e = events[i]!
      const c = e.command
      if (e.planId !== first.planId || (c.type === 'dispatch' && c.nodeId === first.nodeId)) return false
      const state = replay(events.slice(0, i + 1))
      const node = state.nodes.find((n) => n.id === first.nodeId)
      if (!node) return false
      if (node.version === currentVersion) {
        if (node.approvalCardId !== currentApproval) return false
        continue
      }
      const step = steps[stepIndex++]
      const fork = state.corrections?.find((r) => r.id === e.id)
      if (
        !step ||
        node.version !== currentVersion + 1 ||
        !fork ||
        fork.status !== 'applied' ||
        !fork.affectedNodeIds.includes(first.nodeId) ||
        fork.actor !== e.actor
      )
        return false
      let source: string
      if (c.type === 'verify' && e.actor === 'system' && !c.ok) source = c.correction?.nodeId ?? c.nodeId
      else if (
        c.type === 'correctBranch' &&
        e.actor === 'user' &&
        c.action !== 'stop' &&
        c.revision === e.revision - 1
      )
        source = c.nodeId
      else return false
      const approved = e.actor === 'user' ? e.id : currentApproval
      if (
        fork.nodeId !== source ||
        step.sourceNodeId !== source ||
        step.nodeId !== first.nodeId ||
        step.command !== c.type ||
        step.actor !== e.actor ||
        step.eventId !== e.id ||
        step.revision !== e.revision ||
        step.fromVersion !== currentVersion ||
        step.toVersion !== node.version ||
        step.fromApprovalCardId !== currentApproval ||
        step.toApprovalCardId !== approved ||
        node.approvalCardId !== approved ||
        digest(step.affectedNodeIds) !== digest(fork.affectedNodeIds)
      )
        return false
      currentVersion = node.version
      currentApproval = approved
    }
  } catch {
    return false
  }
  return (
    stepIndex === steps.length && currentVersion === next.version && currentApproval === next.approvalCardId
  )
}

// A recovered result can fail its gate. Its successor is a new version, not
// a user-authorized retry of a still outstanding call.
// Delegates proof extraction & order verification to native Progress + Planner,
// and cross-checks durable host call mirrors and artifact bytes.
export function reconciliation(
  events: Event[],
  task: Task,
  index: number,
  snapshot: Snapshot | undefined,
  store: Store,
  approval: Approval,
  dispatched: (id: string) => Packet,
): ReconciliationProof | undefined {
  const run = task.runs[index]
  const next = task.runs[index + 1]
  if (
    !run?.end ||
    !['interrupted', 'budget'].includes(run.reason ?? '') ||
    !next ||
    next.version <= run.version ||
    snapshot?.state !== 'ready' ||
    snapshot.retirement ||
    !snapshot.artifact
  )
    return

  const external = toRecoverySnapshot(snapshot)
  const proof = extractReconciliationProof(events, task.id, index, external)
  if (!proof) return
  if (!verifyReconciliationProof(events, proof, external).ok) return
  const trustedProof = store.progress?.reconciliationProof?.(approval.planId, task.id, index, external)
  if (!trustedProof || !isDeepStrictEqual(proof, trustedProof)) return

  const out = task.outputs.find((o) => o.runId === run.id && o.version === run.version)
  if (!out?.check || out.check.ok !== false) return

  // Cross-check with planner's reconciliation proof validator
  const packet = dispatched(run.id)
  const successor = dispatched(next.id)
  if (!packet.approvalCardId?.trim() || !successor.approvalCardId?.trim()) return
  const plannerCheck = validateReconciliationProof(
    {
      ...proof,
      callId: proof.callId ?? snapshot.call.id,
      events: proof.events.map((e) => ({
        revision: e.revision,
        eventId: e.eventId,
        type: e.type,
        nodeId: e.nodeId,
        runId: e.runId,
        version: e.version,
        ...(e.ok === false ? { ok: false as const } : {}),
        ...(e.reason !== undefined ? { reason: e.reason } : {}),
        ...(e.sha256 !== undefined ? { sha256: e.sha256 } : {}),
      })),
    },
    {
      planId: approval.planId,
      nodeId: task.id,
      runId: run.id,
      version: run.version,
      outputCheckReason: out.check.reason,
      callId: snapshot.call.id,
      trustedProof,
      originalPacket: toPlannerPacket(packet),
      successorPacket: toPlannerPacket(successor),
      sha256: snapshot.artifact.sha256,
      events: events.map((e) => ({
        ...e,
        command: e.command as { type: string; [key: string]: unknown },
      })),
    },
  )
  if (!plannerCheck.ok) return

  // Cross-check host SQLite mirror, packet/approval digests, and immutable artifact bytes
  const { sha256, text } = snapshot.artifact
  const mirror = store.call(run.id)
  if (
    proof.successorVersion !== next.version ||
    proof.successorRunId !== next.id ||
    !verifySuccessorApproval(events, proof, packet, successor)
  )
    return
  if (
    !mirror ||
    digest(mirror.snapshot) !== digest(snapshot) ||
    digest(mirror.packet) !== digest(packet) ||
    digest(snapshot.packet) !== digest(packet) ||
    snapshot.packetHash !== digest(packet) ||
    snapshot.approvalCardId !== packet.approvalCardId ||
    snapshot.planId !== approval.planId ||
    snapshot.approvalHash !== digest(approval) ||
    snapshot.nodeId !== task.id ||
    snapshot.version !== run.version ||
    snapshot.runId !== run.id ||
    mirror.binding.approved !== approval.approved ||
    !snapshot.call.id?.trim() ||
    !('outputHash' in snapshot.call) ||
    snapshot.call.outputHash !== digest({ text }) ||
    !text.trim() ||
    store.text(sha256) !== text
  )
    return

  return proof
}
