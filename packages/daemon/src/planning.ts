import { syncUsage } from './metering.js'
import { demoModel } from './demos.js'
import { join } from 'node:path'
import { planner, type Packet as PlannerPacket, type ProgressSource } from '../adapters/planner/planner.js'
import type { Model } from '../adapters/planner/model.js'
import { check, type Packet, type Store } from './store.js'

export type PlannerEngine = ReturnType<typeof planner>

/** Single-point adapter bridging core TaskPacket (optional approvalCardId) to planner Packet. */
export function toPlannerPacket(p: Packet): PlannerPacket {
  check(typeof p.approvalCardId === 'string' && p.approvalCardId.trim(), 'UNAPPROVED_PACKET')
  return { ...p, approvalCardId: p.approvalCardId }
}

function asProgressSource(store: Store): ProgressSource {
  const progress = store.progress
  return {
    events: (planId) =>
      progress.events(planId).map((e) => ({
        ...e,
        command: e.command as { type: string; [key: string]: unknown },
      })),
    // Forward the core's native replay proof. Never build steps from the latest projection.
    reconciliationProof: (planId, nodeId, runIndex, snapshot) =>
      progress.reconciliationProof(planId, nodeId, runIndex, snapshot),
    matchesPacket: (planId, candidate) => progress.matchesPacket(planId, candidate),
    packet: (planId, nodeId) => {
      const p = progress.packet(planId, nodeId)
      return p ? toPlannerPacket(p) : null
    },
    show: (planId) => progress.show(planId),
  }
}

export class Planning {
  private handles = new Map<string, PlannerEngine>()
  private source: ProgressSource
  constructor(
    private store: Store,
    private model: Model,
  ) {
    this.source = asProgressSource(store)
  }
  private modelFor(key: string, model: Model) {
    const id = this.store.demo(key)
    return id ? demoModel(id) : model
  }
  open(key: string): PlannerEngine {
    check(/^[0-9a-f-]{36}$/.test(key), 'INVALID_FILE_KEY')
    if (!this.handles.has(key)) {
      const file = join(this.store.directory, 'planner-' + key + '.db')
      this.handles.set(
        key,
        planner(this.modelFor(key, this.model), ['human.signoff', 'verify.review'], {
          file,
          progress: this.source,
          beforeModelCall: ({ phase, nodeId, runId }) => {
            // This closure belongs to one approved database, even when two
            // plans reach a model at the same time. No await before the gate.
            const instance = this.handles.get(key)
            const receipt = instance?.current().approval
            check(instance && receipt && this.store.latest(receipt.planId).key === key, 'INVALID_APPROVAL')
            const id = receipt.planId
            syncUsage(this.store, id, instance)
            const view = this.store.progress.show(id)
            const task = view.nodes.find((n) => n.id === nodeId)
            check(view.stage === 'active', 'BUDGET_REQUIRED')
            check(
              task &&
                !task.branchStopped &&
                (phase === 'judgment'
                  ? task.kind === 'decision' && runId == null
                  : phase === 'review'
                    ? task.phase === 'submitted' && task.current === runId
                    : phase === 'execution' && task.phase === 'running' && task.runId === runId),
              'STALE_RUN',
            )
          },
        }),
      )
    }
    return this.handles.get(key)!
  }
  openScoped(key: string, scopedModel: Model): PlannerEngine {
    check(/^[0-9a-f-]{36}$/.test(key), 'INVALID_FILE_KEY')
    const file = join(this.store.directory, 'planner-' + key + '.db')
    return planner(this.modelFor(key, scopedModel), ['human.signoff', 'verify.review'], {
      file,
      progress: this.source,
    })
  }
  close() {
    for (const p of this.handles.values()) p.close()
    this.handles.clear()
  }
}
