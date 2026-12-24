import { createHash } from 'node:crypto'
import type { Draft, Packet, ProgressSource } from './planner.ts'
// Test-only stand-in for Progress. Never use for service authorization.
export function simulated() {
  let current: Packet | null = null
  const progress: ProgressSource = {
    packet: () => current,
    show: () => ({
      stage: 'active',
      nodes: current ? [{ id: current.nodeId, status: 'running', ...current }] : [],
    }),
  }
  return {
    progress,
    set(p: Packet | null) {
      current = p
    },
    dispatch(d: Draft, id = 'n1') {
      const n = d.nodes.find((n) => n.id === id)!
      const inputs = n.dependsOn.map((id) => ({ id, answer: '材料' }))
      current = {
        approvalCardId: 'mock-card',
        capability: n.capability,
        inputDigest: createHash('sha256').update(JSON.stringify({ inputs })).digest('hex'),
        planId: d.id,
        nodeId: id,
        kind: n.kind,
        version: 1,
        runId: 'mock-run',
        goal: d.goal,
        success: d.success,
        modelTier: n.modelTier,
        instruction: n.instruction,
        inputs,
      }
      return current
    },
  }
}
