import { check, nonempty } from './graph.js'
import type {
  DecisionBasis,
  DecisionOption,
  DecisionSpec,
  HardConstraint,
  PlanPreference,
  State,
  Task,
} from './types.js'

export interface DecisionEvaluation {
  outcome: 'auto_resolve' | 'ask' | 'gap' | 'conflict'
  winnerOptionId?: string
  winnersByProfile: Record<string, string>
  eligibleOptionIds: string[]
  reason: string
  appliedConstraintIds: string[]
  appliedPreferenceIds: string[]
  gap?: string
  conflict?: string
}

export function satisfiesConstraint(option: DecisionOption, constraint: HardConstraint): boolean {
  if (option.satisfies && Object.hasOwn(option.satisfies, constraint.id)) {
    return option.satisfies[constraint.id] === true
  }
  const actual = option.metrics?.[constraint.field]
  if (actual === undefined || actual === null) return false
  switch (constraint.operator) {
    case 'eq':
      return actual === constraint.value
    case 'lte':
      return typeof actual === 'number' && typeof constraint.value === 'number' && actual <= constraint.value
    case 'gte':
      return typeof actual === 'number' && typeof constraint.value === 'number' && actual >= constraint.value
    case 'in':
      return Array.isArray(constraint.value) && constraint.value.includes(actual as never)
    case 'not_in':
      return Array.isArray(constraint.value) && !constraint.value.includes(actual as never)
    default:
      return false
  }
}

export function validateDecisionBasis(basis: DecisionBasis): void {
  check(basis && typeof basis === 'object', 'BAD_DECISION')
  nonempty(basis.summary)
  check(Array.isArray(basis.columns) && Array.isArray(basis.rows) && Array.isArray(basis.sources), 'BAD_DECISION')
  basis.columns.forEach(nonempty)
  for (const row of basis.rows) {
    check(Array.isArray(row) && row.length === basis.columns.length, 'BAD_DECISION')
  }
  basis.sources.forEach(nonempty)
}

export function validateDecisionSpec(spec: DecisionSpec): void {
  check(spec && typeof spec === 'object', 'BAD_DECISION')
  check(Number.isInteger(spec.questionVersion) && spec.questionVersion >= 1, 'BAD_DECISION')
  nonempty(spec.evidenceVersion)
  nonempty(spec.prompt)
  check(spec.scope === 'plan', 'BAD_DECISION')
  check(Array.isArray(spec.options) && spec.options.length >= 1, 'BAD_DECISION')
  const ids = new Set<string>()
  for (const opt of spec.options) {
    nonempty(opt.id)
    nonempty(opt.label)
    nonempty(opt.note)
    check(!ids.has(opt.id), 'BAD_DECISION')
    ids.add(opt.id)
  }
  if (spec.recommendedOptionId !== undefined) {
    check(ids.has(spec.recommendedOptionId), 'BAD_DECISION')
  }
  if (spec.profiles !== undefined) {
    check(Array.isArray(spec.profiles), 'BAD_DECISION')
    for (const p of spec.profiles) {
      nonempty(p.id)
      nonempty(p.label)
      check(ids.has(p.winnerOptionId), 'BAD_DECISION')
    }
  }
  validateDecisionBasis(spec.basis)
}

function bestByRank(options: DecisionOption[], profileId: string): string | undefined {
  let bestId: string | undefined
  let bestRank = Number.POSITIVE_INFINITY
  for (const opt of options) {
    const rank = opt.ranks?.[profileId]
    if (typeof rank !== 'number' || !Number.isFinite(rank)) return undefined
    if (rank < bestRank) {
      bestRank = rank
      bestId = opt.id
    }
  }
  return bestId
}

function applyPreference(
  options: DecisionOption[],
  pref: PlanPreference,
): { pool: DecisionOption[]; applied: boolean; conditionUnmatched: boolean } {
  let pool = options
  if (pref.condition) {
    const matched = pool.filter(opt => satisfiesConstraint(opt, pref.condition!))
    if (matched.length === 0) {
      // Condition satisfied by no candidate: never fall through to apply pref.dimension unconditionally.
      return { pool: options, applied: false, conditionUnmatched: true }
    }
    pool = matched
  }
  if (pref.dimension) {
    // Check explicit profile rank match first
    const ranked = pool
      .filter(opt => typeof opt.ranks?.[pref.dimension] === 'number')
      .sort((a, b) => a.ranks![pref.dimension]! - b.ranks![pref.dimension]!)
    if (ranked.length === pool.length && ranked.length > 0) {
      const topRank = ranked[0]!.ranks![pref.dimension]!
      const winners = ranked.filter(opt => opt.ranks![pref.dimension] === topRank)
      return {
        pool: winners,
        applied: winners.length < options.length || (winners.length === 1 && options.length > 1),
        conditionUnmatched: false,
      }
    }
    // Check direct metric comparison
    const withMetric = pool.filter(opt => opt.metrics && opt.metrics[pref.dimension] !== undefined && opt.metrics[pref.dimension] !== null)
    if (withMetric.length === pool.length && withMetric.length > 0) {
      if (pref.direction === 'eq' && pref.target !== undefined) {
        const matched = withMetric.filter(opt => opt.metrics![pref.dimension] === pref.target)
        if (matched.length) {
          return {
            pool: matched,
            applied: matched.length < options.length || (matched.length === 1 && options.length > 1),
            conditionUnmatched: false,
          }
        }
      } else if (pref.direction === 'asc' || pref.direction === 'desc') {
        const numeric = withMetric.every(opt => typeof opt.metrics![pref.dimension] === 'number')
        if (numeric) {
          const bestVal = withMetric.reduce(
            (acc, opt) =>
              pref.direction === 'asc'
                ? Math.min(acc, opt.metrics![pref.dimension] as number)
                : Math.max(acc, opt.metrics![pref.dimension] as number),
            pref.direction === 'asc' ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY,
          )
          const winners = withMetric.filter(opt => opt.metrics![pref.dimension] === bestVal)
          return {
            pool: winners,
            applied: winners.length < options.length || (winners.length === 1 && options.length > 1),
            conditionUnmatched: false,
          }
        }
      }
    }
    const direct = pool.filter(opt => opt.id === pref.dimension || opt.preferenceDimension === pref.dimension)
    if (direct.length > 0 && direct.length < pool.length) {
      return { pool: direct, applied: true, conditionUnmatched: false }
    }
  }
  return { pool, applied: pool.length < options.length, conditionUnmatched: false }
}

/**
 * Evaluates a structured decision against current evidence, hard constraints,
 * and plan-scoped preferences without fabricating missing comparisons.
 */
export function evaluateDecision(
  spec: DecisionSpec,
  hardConstraints: HardConstraint[] = [],
  preferences: PlanPreference[] = [],
  requireUserDecision = false,
): DecisionEvaluation {
  const mustAskUser = requireUserDecision || spec.requireUserDecision === true
  const eligibleIds = spec.options.map(o => o.id)

  if (spec.basis.gap && spec.basis.gap.trim()) {
    return {
      outcome: 'gap',
      winnersByProfile: {},
      eligibleOptionIds: eligibleIds,
      reason: `证据不足：${spec.basis.gap}`,
      appliedConstraintIds: [],
      appliedPreferenceIds: [],
      gap: spec.basis.gap,
    }
  }

  if (spec.basis.conflict && spec.basis.conflict.trim()) {
    return {
      outcome: 'conflict',
      winnersByProfile: {},
      eligibleOptionIds: eligibleIds,
      reason: `证据存在冲突：${spec.basis.conflict}`,
      appliedConstraintIds: [],
      appliedPreferenceIds: [],
      conflict: spec.basis.conflict,
    }
  }

  // 1. Apply hard constraints
  let pool = [...spec.options]
  const appliedConstraintIds: string[] = []
  for (const constraint of hardConstraints) {
    const filtered = pool.filter(opt => satisfiesConstraint(opt, constraint))
    if (filtered.length < pool.length) appliedConstraintIds.push(constraint.id)
    pool = filtered
  }
  if (pool.length === 0) {
    return {
      outcome: 'gap',
      winnersByProfile: {},
      eligibleOptionIds: [],
      reason: '现有候选均不满足已声明的硬性要求，需补充证据或确认条件',
      appliedConstraintIds,
      appliedPreferenceIds: [],
      gap: '现有候选均不满足硬性要求',
    }
  }

  // If any candidate supplies ranks for a perspective, the comparison needs
  // ranks for every eligible candidate. A declared winner cannot fill a hole.
  const dimensions = new Set(pool.flatMap(o => Object.keys(o.ranks ?? {})))
  if (pool.length > 1) for (const key of dimensions) {
    if (pool.some(o => !Number.isFinite(o.ranks?.[key]))) {
      const gap = `候选缺少「${key}」视角的可比名次`
      return { outcome: 'gap', winnersByProfile: {}, eligibleOptionIds: pool.map(o => o.id),
        reason: gap, gap, appliedConstraintIds, appliedPreferenceIds: [] }
    }
    const declared = spec.profiles?.find(p => p.id === key)
    const top = pool.find(o => o.id === declared?.winnerOptionId)
    if (top && pool.some(o => o.ranks![key]! < top.ranks![key]!)) {
      const conflict = `「${key}」视角的首选与排序冲突`
      return { outcome: 'conflict', winnersByProfile: {}, eligibleOptionIds: pool.map(o => o.id),
        reason: conflict, conflict, appliedConstraintIds, appliedPreferenceIds: [] }
    }
  }
  // Compute profile winners across the eligible pool
  const winnersByProfile: Record<string, string> = {}
  const eligibleSet = new Set(pool.map(o => o.id))
  if (spec.profiles?.length) {
    for (const profile of spec.profiles) {
      if (eligibleSet.has(profile.winnerOptionId)) {
        winnersByProfile[profile.id] = profile.winnerOptionId
      } else {
        const fallback = bestByRank(pool, profile.id)
        if (fallback) winnersByProfile[profile.id] = fallback
      }
    }
  } else {
    const profileKeys = new Set<string>()
    for (const opt of pool) {
      for (const k of Object.keys(opt.ranks ?? {})) profileKeys.add(k)
    }
    for (const key of profileKeys) {
      const winner = bestByRank(pool, key)
      if (winner) winnersByProfile[key] = winner
    }
  }

  // If user explicitly required personal decision, never auto-resolve.
  if (mustAskUser) {
    return {
      outcome: 'ask',
      ...(spec.recommendedOptionId !== undefined && { winnerOptionId: spec.recommendedOptionId }),
      winnersByProfile,
      eligibleOptionIds: pool.map(o => o.id),
      reason: '该节点要求本人亲自决定，继续等待本人确认',
      appliedConstraintIds,
      appliedPreferenceIds: [],
    }
  }

  const activePrefs = preferences.filter(p => p.scope === 'plan' && p.active !== false && !p.supersededBy)
  // A sole survivor still has to satisfy the current conditional preference.
  if (pool.length === 1 && !activePrefs.at(-1)?.condition) {
    const winner = pool[0]!
    return {
      outcome: 'auto_resolve',
      winnerOptionId: winner.id,
      winnersByProfile,
      eligibleOptionIds: [winner.id],
      reason: appliedConstraintIds.length
        ? `按既有硬性要求筛选后唯一满足项为「${winner.label}」`
        : `唯一候选为「${winner.label}」`,
      appliedConstraintIds,
      appliedPreferenceIds: [],
    }
  }

  // 2. Apply active plan-scoped preferences in reverse chronological order (latest overrides older).
  const appliedPreferenceIds: string[] = []
  let prefPool = pool
  let unmatchedConditionalPref: PlanPreference | undefined
  for (const pref of activePrefs.toReversed()) {
    const res = applyPreference(prefPool, pref)
    if (res.conditionUnmatched) {
      // Latest conditional preference no longer matches any candidate -> ask user rather than falling back to older preferences.
      unmatchedConditionalPref = pref
      break
    }
    if (res.applied && res.pool.length > 0) {
      appliedPreferenceIds.push(pref.id)
      prefPool = res.pool
    }
    if (prefPool.length === 1) break
  }
  if (unmatchedConditionalPref) {
    return {
      outcome: 'ask',
      ...(spec.recommendedOptionId !== undefined && { winnerOptionId: spec.recommendedOptionId }),
      winnersByProfile,
      eligibleOptionIds: pool.map(o => o.id),
      reason: `现有候选均不满足原条件「${unmatchedConditionalPref.condition!.label}」，原条件偏好不再适用，需本人重新确认`,
      appliedConstraintIds,
      appliedPreferenceIds,
    }
  }
  if (prefPool.length === 1) {
    const winner = prefPool[0]!
    return {
      outcome: 'auto_resolve',
      winnerOptionId: winner.id,
      winnersByProfile,
      eligibleOptionIds: [winner.id],
      reason: `结合本次计划内偏好筛选，推荐「${winner.label}」`,
      appliedConstraintIds,
      appliedPreferenceIds,
    }
  }

  // 3. Compare top winners across preference profiles (Q01 vs Q02)
  const uniqueWinners = [...new Set(Object.values(winnersByProfile))]
  if (uniqueWinners.length === 1) {
    const winner = pool.find(o => o.id === uniqueWinners[0])!
    return {
      outcome: 'auto_resolve',
      winnerOptionId: winner.id,
      winnersByProfile,
      eligibleOptionIds: pool.map(o => o.id),
      reason: `不同偏好下的首选方案一致，均推荐「${winner.label}」`,
      appliedConstraintIds,
      appliedPreferenceIds,
    }
  }

  return {
    outcome: 'ask',
    ...(spec.recommendedOptionId !== undefined && { winnerOptionId: spec.recommendedOptionId }),
    winnersByProfile,
    eligibleOptionIds: pool.map(o => o.id),
    reason: '不同偏好下首选方案存在取舍，等待本人选择',
    appliedConstraintIds,
    appliedPreferenceIds,
  }
}

/** Keep the union of required comparisons until this question actually closes.
 * Conflict and gap updates can describe a subset without replacing the scope. */
export function rememberComparisons(n: Task, spec: DecisionSpec) {
  const previous = n.comparisonScope
  const ranked = new Set(previous?.ranked)
  for (const option of spec.options) for (const key of Object.keys(option.ranks ?? {})) ranked.add(key)
  n.comparisonScope = {
    optionIds: [...new Set([...(previous?.optionIds ?? []), ...spec.options.map(o => o.id)])],
    dimensions: [...new Set([...(previous?.dimensions ?? []), ...ranked, ...(spec.profiles ?? []).map(p => p.id)])],
    ranked: [...ranked],
  }
}

/**
 * Checks strict Hive v1 eligibility for system withdrawal of an open decision question.
 */
export function canWithdrawDecision(
  node: Task,
  spec: DecisionSpec,
  state: State,
  previousSpec?: DecisionSpec,
): { eligible: boolean; evaluation: DecisionEvaluation; reason: string } {
  if (node.requireUserDecision || previousSpec?.requireUserDecision || spec.requireUserDecision) {
    return {
      eligible: false,
      evaluation: evaluateDecision(spec, state.hardConstraints, state.preferences, true),
      reason: '该节点要求本人亲自决定，禁止系统自动撤回',
    }
  }
  if (spec.scope !== 'plan') {
    return {
      eligible: false,
      evaluation: evaluateDecision(spec, state.hardConstraints, state.preferences, false),
      reason: '证据不适用于本次计划',
    }
  }
  if (spec.options.length < 2 || previousSpec?.options.some(old => !spec.options.some(o => o.id === old.id)) ||
    node.comparisonScope?.optionIds.some(id => !spec.options.some(o => o.id === id))) {
    return {
      eligible: false,
      evaluation: evaluateDecision(spec, state.hardConstraints, state.preferences, false),
      reason: '主要选项未完整比较，不能自动撤回',
    }
  }
  const evaluation = evaluateDecision(spec, state.hardConstraints, state.preferences, false)
  if (evaluation.outcome === 'gap' || evaluation.outcome === 'conflict') {
    return { eligible: false, evaluation, reason: evaluation.reason }
  }
  if (evaluation.outcome !== 'auto_resolve' || !evaluation.winnerOptionId) {
    return { eligible: false, evaluation, reason: '原取舍仍然存在，继续等待本人判断' }
  }
  const eligible = spec.options.filter(o => (state.hardConstraints ?? []).every(c => satisfiesConstraint(o, c)))
  if (node.comparisonScope && eligible.length >= 2) {
    const missing = node.comparisonScope.dimensions.find(key => !Object.hasOwn(evaluation.winnersByProfile, key)) ??
      node.comparisonScope.ranked.find(key => eligible.some(o => !Number.isFinite(o.ranks?.[key])))
    if (missing) {
      return { eligible: false, evaluation, reason: `仍需核实原问题的「${missing}」比较依据` }
    }
  }
  // Reject internal contradictions between recommendedOptionId and computed winner.
  if (spec.recommendedOptionId !== undefined && spec.recommendedOptionId !== evaluation.winnerOptionId) {
    return {
      eligible: false,
      evaluation,
      reason: '撤回依据的推荐项与证据比较胜出项相矛盾，禁止自动撤回',
    }
  }
  // Reject contradictions between declared profiles[].winnerOptionId and options[].ranks.
  if (spec.profiles?.length) {
    const eligibleSet = new Set(evaluation.eligibleOptionIds)
    const eligibleOpts = spec.options.filter(o => eligibleSet.has(o.id))
    for (const profile of spec.profiles) {
      const ranked = eligibleOpts.filter(o => typeof o.ranks?.[profile.id] === 'number' && Number.isFinite(o.ranks[profile.id]))
      if (ranked.length >= 2 && eligibleSet.has(profile.winnerOptionId)) {
        const winnerOpt = ranked.find(o => o.id === profile.winnerOptionId)
        const minRank = ranked.reduce((min, o) => Math.min(min, o.ranks![profile.id]!), Number.POSITIVE_INFINITY)
        if (!winnerOpt || winnerOpt.ranks![profile.id]! > minRank) {
          return {
            eligible: false,
            evaluation,
            reason: `比较视角「${profile.label}」声明的胜出项与选项排序依据相矛盾，禁止自动撤回`,
          }
        }
      }
    }
  }
  // When convergence relies on profile consensus (eligible pool still has >= 2 candidates),
  // every comparison perspective from the open question (both profiles and options[].ranks keys)
  // must still be evaluated and agree.
  if (previousSpec && evaluation.eligibleOptionIds.length >= 2) {
    const prevDimensions = new Map<string, string>()
    for (const p of previousSpec.profiles ?? []) prevDimensions.set(p.id, p.label)
    for (const opt of previousSpec.options ?? []) {
      for (const key of Object.keys(opt.ranks ?? {})) {
        if (!prevDimensions.has(key)) prevDimensions.set(key, key)
      }
    }
    for (const [dimId, dimLabel] of prevDimensions) {
      if (!Object.hasOwn(evaluation.winnersByProfile, dimId)) {
        return {
          eligible: false,
          evaluation,
          reason: `撤回证据遗漏原有比较视角「${dimLabel}」，无法确认取舍已消失`,
        }
      }
    }
  }
  return { eligible: true, evaluation, reason: evaluation.reason }
}

/**
 * Matches a user decision answer against a structured DecisionSpec.
 * Supports exact option matches and (when allowFreeReply=true) natural-language conditional replies.
 */
export function matchUserDecision(
  spec: DecisionSpec,
  note: string,
  condition?: HardConstraint,
  hardConstraints: HardConstraint[] = [],
): { option?: DecisionOption; freeReply: boolean; resolvedOptionId?: string } {
  const trimmed = note.trim()
  const exact = spec.options.find(o => o.note === trimmed || o.label === trimmed || o.id === trimmed)
  const allowed = (option: DecisionOption) => hardConstraints.every(c => satisfiesConstraint(option, c)) &&
    (!condition || satisfiesConstraint(option, condition))
  if (exact) {
    if (!allowed(exact)) return { freeReply: false }
    return { option: exact, freeReply: false, resolvedOptionId: exact.id }
  }
  check(spec.allowFreeReply === true, 'BAD_CHOICE')
  let resolvedOptionId: string | undefined
  if (condition) {
    const matched = spec.options.filter(allowed)
    if (matched.length === 1) resolvedOptionId = matched[0]!.id
    else if (matched.length > 1) {
      // Pick best by cost/primary numeric rank if available
      const ranked = bestByRank(matched, 'cost') ?? matched[0]!.id
      resolvedOptionId = ranked
    }
  }
  return { freeReply: true, ...(resolvedOptionId !== undefined && { resolvedOptionId }) }
}
