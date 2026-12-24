import { isDeepStrictEqual } from 'node:util'
import { check } from './graph.js'
import type { State, UsageCommand } from './types.js'

// Rebuild from the journal only. Keep the original dispatch identity even
// after a branch is superseded or a later draft replaces the graph.
interface Ledger {
  calls: Map<string, { eventId: string; command: UsageCommand }>
  runs: Map<string, { nodeId: string; mode?: 'legacy' | 'calls' }>
  decisions: Set<string>
  spent?: Decimal
  limit?: Decimal
  elapsedMs?: bigint
  minutes?: Decimal
}
const usageLedger = Symbol('usage ledger')
type MeteredState = State & { [usageLedger]?: Ledger }

function ledger(s: MeteredState): Ledger {
  if (!s[usageLedger]) Object.defineProperty(s, usageLedger, {
    value: { calls: new Map(), runs: new Map(), decisions: new Set() },
  })
  return s[usageLedger]!
}

// Journal replay retains integer units at the finest decimal scale seen.
// Only the public state is rounded to a JSON number.
interface Decimal { units: bigint; exponent: number }
function decimal(value: number): Decimal {
  const [base, exp = '0'] = String(value).split('e')
  const [whole, fraction = ''] = base!.split('.')
  return { units: BigInt(whole! + fraction), exponent: Number(exp) - fraction.length }
}
function sum(a: Decimal, b: Decimal): Decimal {
  const exponent = Math.min(a.exponent, b.exponent)
  const units = a.units * 10n ** BigInt(a.exponent - exponent) + b.units * 10n ** BigInt(b.exponent - exponent)
  return { units, exponent }
}
function reached(a: Decimal, b: Decimal) {
  return sum(a, { ...b, units: -b.units }).units >= 0n
}
export function addAmount(s: State, key: 'spent' | 'limit' | 'minutes', amount: number) {
  const index = ledger(s)
  const current = key === 'spent' ? s.usage.usd : key === 'limit' ? s.budget.usd! : s.budget.activeMinutes!
  const total = sum(index[key] ?? decimal(current), decimal(amount))
  const value = Number(total.units + 'e' + total.exponent)
  check(Number.isFinite(value), key === 'spent' ? 'BAD_USAGE' : 'BAD_BUDGET')
  index[key] = total
  return value
}

export function addElapsed(s: State, elapsed: number) {
  const index = ledger(s)
  index.elapsedMs = (index.elapsedMs ?? 0n) + BigInt(elapsed)
  s.usage.activeMinutes = Number(index.elapsedMs) / 60000
}

export function budgetReached(s: State) {
  const index = ledger(s)
  const { tokens, usd, activeMinutes } = s.budget
  if (tokens !== undefined && s.usage.tokens >= tokens) return true
  if (usd !== undefined && reached(index.spent ?? decimal(s.usage.usd), index.limit ?? decimal(usd))) return true
  if (activeMinutes === undefined) return false
  const limit = index.minutes ?? decimal(activeMinutes)
  return reached({ units: index.elapsedMs ?? 0n, exponent: 0 }, { ...limit, units: limit.units * 60000n })
}

export function carryUsage(source: MeteredState, draft: MeteredState) {
  draft.usage = source.usage
  if (source.usageUnknown) draft.usageUnknown = source.usageUnknown
  const index = source[usageLedger]
  if (index) {
    if (draft.budget.usd !== source.budget.usd) delete index.limit
    if (draft.budget.activeMinutes !== source.budget.activeMinutes) delete index.minutes
    Object.defineProperty(draft, usageLedger, { value: index })
  }
}

export function registerDecisions(s: State) {
  for (const n of s.nodes) if (n.kind === 'decision') ledger(s).decisions.add(n.id)
}

export function registerDispatch(s: State, nodeId: string, runId: string) {
  ledger(s).runs.set(runId, { nodeId })
}

export function registerLegacyUsage(s: State, runId: string) {
  const run = ledger(s).runs.get(runId)
  check(run && run.mode !== 'calls', 'USAGE_CONFLICT')
  run.mode = 'legacy'
}

export function sameUsage(a: UsageCommand, b: UsageCommand) {
  return isDeepStrictEqual({ ...a, runId: a.runId ?? null }, { ...b, runId: b.runId ?? null })
}

export function usageReceipt(s: State, c: UsageCommand) {
  const prior = ledger(s).calls.get(c.callId)
  if (!prior) return undefined
  check(sameUsage(prior.command, c), 'USAGE_CONFLICT')
  return prior.eventId
}

/** The service validates provider provenance. The core validates the
 * journal identity, charges once and never treats payment as an approval. */
export function recordUsage(s: State, c: UsageCommand, eventId: string) {
  const { callId, nodeId, phase, runId, usage } = c
  check(typeof callId === 'string' && callId.trim() && typeof nodeId === 'string' && nodeId.trim(), 'BAD_USAGE')
  check(Object.keys(c).every(key => ['type','callId','nodeId','phase','runId','usage'].includes(key)) &&
    usage && typeof usage === 'object' && !Array.isArray(usage) &&
    Object.keys(usage).every(key => key === 'tokens' || key === 'usd'), 'BAD_USAGE')
  if (usageReceipt(s, c)) return
  const index = ledger(s)
  if (phase === 'judgment') {
    check(runId == null && index.decisions.has(nodeId), 'USAGE_SOURCE_MISMATCH')
  } else {
    check(phase === 'execution' || phase === 'review', 'BAD_USAGE')
    const run = index.runs.get(runId)
    check(run && run.nodeId === nodeId, 'USAGE_SOURCE_MISMATCH')
    check(run.mode !== 'legacy', 'USAGE_CONFLICT')
    run.mode = 'calls'
  }
  for (const metric of ['tokens', 'usd'] as const) {
    const amount = usage[metric]
    if (amount === undefined) {
      s.usageUnknown ??= { tokens: 0, usd: 0 }
      s.usageUnknown[metric]++
    } else {
      check(Number.isFinite(amount) && amount >= 0, 'BAD_USAGE')
      const sum = metric === 'usd' ? addAmount(s, 'spent', amount) : s.usage.tokens + amount
      check(Number.isFinite(sum) && (metric !== 'tokens' ||
        (Number.isSafeInteger(amount) && Number.isSafeInteger(sum))), 'BAD_USAGE')
      s.usage[metric] = sum
    }
  }
  index.calls.set(callId, { eventId, command: c })
}
