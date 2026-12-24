import { isDeepStrictEqual } from 'node:util'
import { satisfiesConstraint } from '../core/src/progress/index.js'
import type {
  DecisionBasis as CoreDecisionBasis,
  DecisionOption as CoreDecisionOption,
  DecisionSpec as CoreDecisionSpec,
  PlanView,
} from '../core/src/progress/index.js'
import type { EvidenceBundle, JudgmentOutcome } from '../adapters/planner/planner.js'

/**
 * Single-point adapter translating hive-planner's advisory JudgmentOutcome into
 * hive-progress's authoritative DecisionSpec.
 *
 * Architectural invariant (single durable source of truth):
 * - hive-planner ONLY runs model evaluation & deterministic Q01-Q10 verification.
 * - hive-progress (events.db) is the SOLE durable state machine for open decision
 *   cards, questionVersion/evidenceVersion checks, plan preferences, waiting
 *   parallelism, and system withdrawals.
 * - Daemon NEVER lets planner's local question ledger diverge from Progress.
 */
export function outcomeToDecisionSpec(
  bundle: EvidenceBundle,
  outcome: JudgmentOutcome,
  currentView: PlanView,
  nodeId: string,
): CoreDecisionSpec {
  const canonical = (outcome as JudgmentOutcome & { coreDecision?: CoreDecisionSpec }).coreDecision
  if (canonical) {
    const spec = structuredClone(canonical)
    if (
      spec.evidenceVersion !== bundle.evidenceVersion ||
      outcome.planId !== bundle.planId ||
      outcome.nodeId !== nodeId
    )
      throw Error('STALE_EVIDENCE_VERSION')
    const excluded = new Set(
      (
        outcome as JudgmentOutcome & {
          excludedOptions?: { optionId: string }[]
        }
      ).excludedOptions?.map((e) => e.optionId),
    )
    const constraints = currentView.hardConstraints ?? []
    const measures = bundle.options.map((option) => {
      const metrics = Object.fromEntries(
        bundle.evidence
          .filter(
            (e) => e.optionId === option.id && e.metric && e.verified && e.appliesToPlan && e.value != null,
          )
          .map((e) => [e.metric!, e.value!]),
      )
      const candidate = { id: option.id, label: option.label, note: option.label, metrics }
      return {
        ...candidate,
        satisfies: Object.fromEntries(constraints.map((c) => [c.id, satisfiesConstraint(candidate, c)])),
      }
    })
    const missing = constraints.some((c) => measures.some((o) => !Object.hasOwn(o.metrics, c.field)))
    const noMatch =
      constraints.length > 0 && !missing && measures.every((o) => constraints.some((c) => !o.satisfies[c.id]))
    const sameConstraints =
      constraints.length === bundle.hardConstraints.length &&
      constraints.every((c) =>
        bundle.hardConstraints.some(
          (b) =>
            b.id === c.id &&
            ('description' in b
              ? b.source === 'plan' &&
                b.mustSatisfy === true &&
                b.label === c.label &&
                b.description === JSON.stringify(c)
              : isDeepStrictEqual(b, c)),
        ),
      )
    if (!sameConstraints || missing || noMatch) {
      // Keep all observed candidates as evidence of non-eligibility, without presenting a choice.
      spec.options = measures
      spec.profiles = []
      delete spec.recommendedOptionId
      delete spec.recommendation
      spec.basis.gap =
        noMatch && sameConstraints
          ? '现有候选均不满足已确认要求：' + constraints.map((c) => c.label).join('、')
          : '缺少同一计划已确认的约束或同口径证据'
      spec.basis.summary = spec.basis.gap
      return spec
    }
    if (!spec.basis.gap && !spec.basis.conflict) {
      spec.options = spec.options.filter((o) => !excluded.has(o.id))
    }
    if (!spec.options.length) throw Error('MISSING_EVIDENCE')
    // The native decision already incorporates all constraint exclusions and profile rankings.
    // Only enrich surviving IDs with measurements from this evidence version.
    for (const option of spec.options) {
      const source = bundle.options.find((o) => o.id === option.id) as Partial<CoreDecisionOption> | undefined
      const metrics = Object.fromEntries(
        bundle.evidence
          .filter(
            (e) =>
              e.optionId === option.id &&
              e.metric &&
              e.value !== undefined &&
              e.verified === true &&
              e.appliesToPlan === true,
          )
          .map((e) => [e.metric!, e.value!]),
      )
      if (source?.metrics || option.metrics || Object.keys(metrics).length) {
        option.metrics = { ...source?.metrics, ...metrics, ...option.metrics }
      }
      if (source?.satisfies && !option.satisfies) option.satisfies = structuredClone(source.satisfies)
      const measured = measures.find((item) => item.id === option.id)
      if (measured && constraints.length) {
        option.metrics = { ...option.metrics, ...measured.metrics }
        option.satisfies = { ...option.satisfies, ...measured.satisfies }
      }
      if (source?.preferenceDimension && !option.preferenceDimension)
        option.preferenceDimension = source.preferenceDimension
    }
    return spec
  }
  const existingNode = currentView.nodes.find((n) => n.id === nodeId)
  const openCard = currentView.cards.find((c) => c.kind === 'decision' && c.nodeId === nodeId)
  const baseQV =
    outcome.decision?.questionVersion ??
    outcome.withdrawal?.questionVersion ??
    openCard?.decision?.questionVersion ??
    existingNode?.decisionRecord?.questionVersion ??
    existingNode?.decision?.questionVersion ??
    1
  const questionVersion = Math.max(1, baseQV)

  const summaryText =
    outcome.basis.summary || outcome.withdrawal?.reason || outcome.conditionalConclusion || '调研依据汇总'
  const basis: CoreDecisionBasis = {
    summary: summaryText,
    columns: outcome.basis.columns.length ? [...outcome.basis.columns] : ['方案', '说明'],
    rows: outcome.basis.rows.length
      ? outcome.basis.rows.map((r) => [...r])
      : bundle.options.map((o) => [o.label, o.summary ?? o.tradeoff ?? '候选方案']),
    sources: outcome.basis.sources.length
      ? [...outcome.basis.sources]
      : bundle.evidence.map((e) => e.source).filter((s) => s.trim().length > 0),
    ...(outcome.basis.gap ? { gap: outcome.basis.gap } : {}),
    ...(outcome.basis.conflict ? { conflict: outcome.basis.conflict } : {}),
  }
  if (
    !basis.sources.length ||
    outcome.kind === 'gather_evidence' ||
    outcome.kind === 'insufficient_evidence'
  ) {
    basis.gap ??= outcome.missingEvidence?.join('、') || '缺少可核实的比较依据'
  }

  // Build rank map per option from planner's preferenceComparisons
  const rankMap = new Map<string, Record<string, number>>()
  for (const pr of outcome.preferenceComparisons) {
    pr.ranking.forEach((optId, idx) => {
      const rec = rankMap.get(optId) ?? {}
      rec[pr.priorityId] = idx + 1
      rankMap.set(optId, rec)
    })
  }

  // Keep the planner's eligible pool. Excluded candidates must not be reintroduced by the adapter.
  const native = outcome as JudgmentOutcome & { options?: CoreDecisionOption[]; eligibleOptionIds?: string[] }
  const selected = outcome.decision?.options ?? native.options
  const ids = native.eligibleOptionIds ?? (rankMap.size ? [...rankMap.keys()] : undefined)
  const candidates = selected?.length ? selected : bundle.options
  const options: CoreDecisionOption[] = candidates
    .filter((o) => !ids || ids.includes(o.id))
    .map((candidate) => {
      const original = bundle.options.find((x) => x.id === candidate.id)
      const opt = { ...original, ...candidate } as Partial<CoreDecisionOption>
      const ranks = opt.ranks ?? rankMap.get(candidate.id)
      return {
        id: candidate.id,
        label: candidate.label,
        note: opt.note || candidate.label,
        ...(ranks && { ranks: structuredClone(ranks) }),
        ...(opt.metrics && { metrics: structuredClone(opt.metrics) }),
        ...(opt.satisfies && { satisfies: structuredClone(opt.satisfies) }),
        ...(opt.preferenceDimension && { preferenceDimension: opt.preferenceDimension }),
      }
    })

  const optionIds = new Set(options.map((o) => o.id))
  const profiles = outcome.preferenceComparisons
    .filter((pr) => optionIds.has(pr.topOptionId))
    .map((pr) => ({
      id: pr.priorityId,
      label:
        pr.priorityLabel || bundle.priorities.find((p) => p.id === pr.priorityId)?.label || pr.priorityId,
      winnerOptionId: pr.topOptionId,
    }))

  const recommendedOptionId =
    outcome.recommendedOptionId && optionIds.has(outcome.recommendedOptionId)
      ? outcome.recommendedOptionId
      : undefined
  const recommendationText =
    outcome.decision?.recommendation ?? outcome.recommendedLabel ?? outcome.conditionalConclusion ?? undefined

  return {
    questionVersion,
    evidenceVersion: bundle.evidenceVersion,
    prompt:
      outcome.decision?.prompt ||
      outcome.withdrawal?.originalQuestion ||
      existingNode?.decision?.prompt ||
      summaryText ||
      '请根据调研依据选择方案',
    ...(recommendationText ? { recommendation: recommendationText } : {}),
    ...(recommendedOptionId ? { recommendedOptionId } : {}),
    ...(outcome.decision?.hint ? { hint: outcome.decision.hint } : {}),
    scope: 'plan',
    allowFreeReply: outcome.decision?.allowFreeReply ?? true,
    allowCorrection: outcome.decision?.allowCorrection ?? true,
    ...(bundle.requireUserDecision ? { requireUserDecision: true } : {}),
    options,
    ...(profiles.length ? { profiles } : {}),
    basis,
  }
}
