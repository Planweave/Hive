import { isDeepStrictEqual } from 'node:util'
import type { PlannerEngine } from './planning.js'
import type { Store } from './store.js'
import { check, digest } from './store.js'
import type { Request } from '../core/src/progress/index.js'

type Entry = ReturnType<PlannerEngine['callLog']>[number]
type Charge = Extract<Request['command'], { type: 'recordUsage' }>

function usage({ usage, cost }: Entry['call']): Charge['usage'] {
  const input = usage?.input_tokens,
    output = usage?.output_tokens
  const amount: Charge['usage'] = {}
  if (input != null && output != null) {
    check(
      Number.isSafeInteger(input) && input >= 0 && Number.isSafeInteger(output) && output >= 0,
      'INVALID_USAGE',
    )
    amount.tokens = input + output
  } else if (usage?.total_tokens != null) amount.tokens = usage.total_tokens
  if (cost != null) amount.usd = cost
  return amount
}

// The only debit source is the planner bound to the approved draft. A planner
// transaction may have finished before its corresponding journal append.
export function syncUsage(store: Store, plan: string, engine: PlannerEngine) {
  const { key, approval } = store.latest(plan)
  const bound = engine.current()
  check(
    approval &&
      bound.approval &&
      approval.planId === plan &&
      digest(bound.approval) === digest(approval) &&
      bound.draft &&
      digest(bound.draft) === approval.approved,
    'INVALID_APPROVAL',
  )
  const events = store.progress.events(plan)
  const registered = new Map<string, Charge>()
  const runs = new Map<string, string>()
  const legacy = new Set<string>()
  for (const e of events) {
    const c = e.command
    if (c.type === 'recordUsage') registered.set(c.callId, c)
    if (c.type === 'dispatch') runs.set(e.id, c.nodeId)
    if (c.type === 'verify' && c.usage) legacy.add(c.runId)
  }
  const rows = engine.callLog().filter((row) => row.phase !== 'planning')
  // Establish the migration watermark under the host writer lock, before
  // opening any new work. Never infer the identity of an old aggregate debit.
  const fresh = events.some((e) => e.usageVersion === 1 && e.command.type === 'decide' && e.command.approve)
  // An in-flight legacy run can still own a returned call. It is provably
  // unsettled only while the exact dispatch remains current with no verification.
  const outstanding = new Set<string>()
  if (!fresh) {
    for (const task of store.progress.show(plan).nodes) {
      if (!['running', 'unresolved', 'submitted'].includes(task.phase)) continue
      const run = task.runs.at(-1)?.id
      if (
        run &&
        runs.get(run) === task.id &&
        !legacy.has(run) &&
        !events.some((e) => e.command.type === 'verify' && e.command.runId === run)
      )
        outstanding.add(run)
    }
  }
  const skip = store.usageBaseline(
    plan,
    key,
    fresh ? [] : rows.filter((r) => !r.runId || !outstanding.has(r.runId)).map((r) => r.id),
  )
  for (const row of rows) {
    if (skip.has(row.id)) continue
    const { id: callId, nodeId, runId, phase, call } = row
    check(nodeId && callId && call.id === callId && call.finishedAt, 'USAGE_SOURCE_MISMATCH')
    const amount = usage(call)
    let command: Charge
    if (phase === 'judgment') {
      check(
        !runId &&
          row.kind === 'judge' &&
          bound.draft.nodes.some((n) => n.id === nodeId && n.kind === 'decision'),
        'USAGE_SOURCE_MISMATCH',
      )
      command = { type: 'recordUsage', phase, callId, nodeId, usage: amount }
    } else {
      check(
        (phase === 'execution' || phase === 'review') && runId && runs.get(runId) === nodeId,
        'USAGE_SOURCE_MISMATCH',
      )
      check(!legacy.has(runId), 'USAGE_CONFLICT')
      const snapshot = engine.snapshot(runId)
      check(
        snapshot &&
          snapshot.approvalHash === digest(approval) &&
          snapshot.nodeId === nodeId &&
          snapshot.planId === plan &&
          snapshot.runId === runId &&
          (phase === 'execution'
            ? snapshot.call.id === callId && row.kind === 'compose'
            : row.kind === 'review'),
        'USAGE_SOURCE_MISMATCH',
      )
      command = { type: 'recordUsage', phase, callId, nodeId, runId, usage: amount }
    }
    const recorded = registered.get(callId)
    if (recorded) check(isDeepStrictEqual(command, recorded), 'USAGE_CONFLICT')
    else store.progress.apply(plan, 'usage-' + digest([plan, callId]), { actor: 'system', command })
  }
}
