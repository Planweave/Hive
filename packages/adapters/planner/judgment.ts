import { createHash, randomUUID } from 'node:crypto'
import type { Model, Tier } from './model.ts'
import type {
  CallRecord,
  CallTrace,
  CoreDecisionSpec,
  DecisionBasis,
  DecisionOptionItem,
  DecisionPayload,
  DecisionProfile,
  EvidenceBundle,
  EvidenceRecord,
  PriorityLens,
  ExcludedOptionRecord,
  JudgmentOutcome,
  PlanHardConstraint,
  PreferenceRankResult,
  ReusableDependency,
  WithdrawalPayload,
} from './types.ts'

const str = { type: 'string' }
const bool = { type: 'boolean' }
const list = (items: object) => ({ type: 'array', items })
const obj = (properties: Record<string, object>) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
})

const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const now = () => new Date().toISOString()

function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason)
}

function filled(x: unknown): x is string {
  return typeof x === 'string' && x.trim().length > 0
}

export const judgmentSchema = obj({
  evidenceComparable: bool,
  missingEvidence: list(str),
  conflicts: list(str),
  usedHardConstraints: list(str),
  usedPreferences: list(str),
  excludedOptions: list(
    obj({
      optionId: str,
      constraintId: str,
      evidenceIds: list(str),
      reason: str,
    }),
  ),
  preferenceComparisons: list(
    obj({
      priorityId: str,
      topOptionId: str,
      ranking: list(str),
      reason: str,
    }),
  ),
  recommendedOptionId: str,
  conditionalConclusion: str,
  basis: obj({
    summary: str,
    columns: list(str),
    rows: list(list(str)),
    sourceIds: list(str),
  }),
  tradeoffQuestion: obj({
    prompt: str,
    recommendation: str,
    hint: str,
    options: list(
      obj({
        id: str,
        label: str,
        tradeoff: str,
      }),
    ),
  }),
  withdrawalReason: str,
  nodeAssessments: list(
    obj({
      nodeId: str,
      category: {
        type: 'string',
        enum: ['shared_material', 'decision_dependent', 'option_exclusive', 'uncertain'],
      },
      reusable: bool,
      reason: str,
      partialFactSplit: str,
    }),
  ),
})

export type RawJudgment = {
  evidenceComparable: boolean
  missingEvidence: string[]
  conflicts: string[]
  usedHardConstraints: string[]
  usedPreferences: string[]
  excludedOptions?: Array<{
    optionId: string
    constraintId: string
    evidenceIds: string[]
    reason: string
  }>
  preferenceComparisons: Array<{
    priorityId: string
    topOptionId: string
    ranking: string[]
    reason: string
  }>
  recommendedOptionId: string
  conditionalConclusion: string
  basis: {
    summary: string
    columns: string[]
    rows: string[][]
    sourceIds: string[]
  }
  tradeoffQuestion: {
    prompt: string
    recommendation: string
    hint: string
    options: Array<{ id: string; label: string; tradeoff: string }>
  }
  withdrawalReason: string
  nodeAssessments: Array<{
    nodeId: string
    category: 'shared_material' | 'decision_dependent' | 'option_exclusive' | 'uncertain'
    reusable: boolean
    reason: string
    partialFactSplit: string
  }>
}

const JUDGMENT_INSTRUCTIONS = [
  '你是 Hive 调研判断评估器。只输出中文 JSON，不调用外部工具，不虚构任何数字、指标、来源或比较结论。',
  '1. 仅依据提供的 evidence 记录分析。basis.sourceIds 须引用每个参与比较的候选的证据编号，只能填写实际出现的 evidence.id。未标 verified=true、appliesToPlan=true 的材料不能作为自动推荐或撤回依据。',
  '2. 先检查证据是否缺失关键可比字段、口径是否不一致或存在冲突。若不可比或有冲突，设 evidenceComparable=false，如实列出 missingEvidence 和 conflicts，并在 conditionalConclusion 中说明缺口或条件结论，绝不虚构排名或让用户猜偏好。',
  '3. 若证据可比，先按 hardConstraints 过滤淘汰不合格候选方案，再结合本次计划已有的 knownPreferences；在 usedHardConstraints 和 usedPreferences 中填写实际命中的 ID，并在 excludedOptions 中逐条列出被硬约束淘汰的 optionId、对应的 constraintId、证据 evidenceIds 与淘汰理由（无淘汰时填 []）。',
  '4. 用同一组证据，分别按 priorities 中的每个优先级视角对全部未被排除的合格候选方案排序，输出 preferenceComparisons（覆盖每个 priorityId、首选 topOptionId、完整 ranking 和理由；禁止静默遗漏任何未被硬约束排除的主要候选）。',
  '5. 即使硬约束已淘汰部分候选或引用了旧偏好，只要剩余合格方案在不同优先级视角下的第一推荐 topOptionId 仍然不同（或 requireUserDecision=true），就必须填写 tradeoffQuestion（options[].id 必须使用对应的候选方案 id，给出具体得失、建议和各选项 tradeoff，禁止编造候选外的选项）。仅当主要候选均已完整比较或可核实排除、证据适用于本次计划且各视角第一推荐收敛为同一方案、且 requireUserDecision=false 时才不提偏好问题（仅靠后名次变化不提问）。',
  'basis.rows 第一列逐行写候选原名，须覆盖所有合格候选。其他列用原文指标名并逐一按实测值填写。不得调换候选标签。撤回时必须基于原问题中可逐条对照且发生实质变化的事实。',
  '6. 若存在 open 状态的 previousQuestion，且新证据适用于本次计划、主要选项已比较、无冲突缺口、且各视角第一推荐收敛到同一方案，填写 withdrawalReason 说明变化依据。',
  '7. 对 nodes 中每个节点判断是否可原样复用：仅当节点明确 reusable=true 且切换用户选择后仍能原样复用并获授权才标 shared_material（reusable=true）；依赖本次判断结论的标 decision_dependent（reusable=false）；仅服务于某一选项或对外购买/提交申请的标 option_exclusive（reusable=false）；无法确定标 uncertain（reusable=false），如含事实与判断混合则在 partialFactSplit 说明可拆分的事实部分。',
].join('\n')

/** Compute all nodes transitively downstream of rootNodeId. */
export function computeAffectedBranch(
  nodes: NonNullable<EvidenceBundle['nodes']>,
  rootNodeId: string,
): string[] {
  const affected = new Set<string>([rootNodeId])
  let changed = true
  while (changed) {
    changed = false
    for (const node of nodes) {
      if (!affected.has(node.id) && node.dependsOn.some((dep) => affected.has(dep))) {
        affected.add(node.id)
        changed = true
      }
    }
  }
  return nodes.filter((n) => affected.has(n.id)).map((n) => n.id)
}

/**
 * Deterministically classify node reusability & wait-time eligibility.
 * Model assessment is strictly bounded by explicit node.reusable=true, graph dependency,
 * authorization, budget, precondition, and option-exclusivity invariants.
 */
export function classifyDependencies(
  bundle: EvidenceBundle,
  rawAssessments: RawJudgment['nodeAssessments'],
): { dependencies: ReusableDependency[]; affectedBranchNodeIds: string[] } {
  const nodes = bundle.nodes ?? []
  if (!nodes.length) return { dependencies: [], affectedBranchNodeIds: [bundle.nodeId] }
  const affectedBranchNodeIds = computeAffectedBranch(nodes, bundle.nodeId)
  const affectedSet = new Set(affectedBranchNodeIds)
  const byId = new Map(rawAssessments.map((a) => [a.nodeId, a]))
  const dependencies: ReusableDependency[] = nodes.map((node) => {
    const assessed = byId.get(node.id)
    const exclusiveForOptionId = filled(node.exclusiveForOptionId)
      ? node.exclusiveForOptionId.trim()
      : filled(node.optionSpecificTo)
        ? node.optionSpecificTo.trim()
        : null
    const isExclusive = Boolean(
      node.externalCommitment ||
        node.optionExclusive ||
        node.exclusiveDecisionNodeId ||
        exclusiveForOptionId ||
        node.requiresExplicitAuthorization,
    )
    const exclusiveDecisionNodeId = filled(node.exclusiveDecisionNodeId)
      ? node.exclusiveDecisionNodeId.trim()
      : isExclusive
        ? bundle.nodeId
        : null
    const requiresExplicitAuthorization = Boolean(
      node.requiresExplicitAuthorization || node.externalCommitment,
    )

    if (isExclusive) {
      return {
        nodeId: node.id,
        reusable: false,
        category: 'option_exclusive',
        canContinueWhileWaiting: false,
        optionExclusive: true,
        exclusiveForOptionId,
        exclusiveDecisionNodeId,
        requiresExplicitAuthorization,
        reason: requiresExplicitAuthorization
          ? '涉及选项专属外部动作或需显式授权，等待与偏好选择均不构成授权'
          : exclusiveForOptionId
            ? `仅适用于选项 ${exclusiveForOptionId}，等待期间不启动`
            : '选项专属工作，等待期间不启动',
        partialFactSplit: null,
      }
    }
    if (affectedSet.has(node.id)) {
      return {
        nodeId: node.id,
        reusable: false,
        category: 'decision_dependent',
        canContinueWhileWaiting: false,
        reason: assessed?.reason?.trim() || '依赖当前待定结论，等待期间暂停',
        partialFactSplit: filled(assessed?.partialFactSplit) ? assessed!.partialFactSplit : null,
      }
    }
    if (node.reusable !== true) {
      return {
        nodeId: node.id,
        reusable: false,
        category: assessed?.category === 'decision_dependent' ? 'decision_dependent' : 'uncertain',
        canContinueWhileWaiting: false,
        reason: '缺少明确的可复用标记，等待期间暂停',
        partialFactSplit: filled(assessed?.partialFactSplit) ? assessed!.partialFactSplit : null,
      }
    }
    if (!assessed || assessed.category !== 'shared_material' || !assessed.reusable) {
      const cat = assessed?.category ?? 'uncertain'
      return {
        nodeId: node.id,
        reusable: false,
        category: cat === 'shared_material' ? 'uncertain' : cat,
        canContinueWhileWaiting: false,
        reason: assessed?.reason?.trim() || '无法确认切换选项后是否可原样复用，暂停受影响部分',
        partialFactSplit: filled(assessed?.partialFactSplit) ? assessed!.partialFactSplit : null,
      }
    }
    const authorized = node.authorized === true && (!bundle.authorizedCapabilities ||
      (filled(node.capability) && bundle.authorizedCapabilities.includes(node.capability)))
    const withinBudget = node.withinBudget === true
    const preconditionsMet = node.preconditionsMet === true
    const canContinue = authorized && withinBudget && preconditionsMet
    const blockReasons: string[] = []
    if (!authorized) blockReasons.push('未获授权')
    if (!withinBudget) blockReasons.push('超出预算')
    if (!preconditionsMet) blockReasons.push('前置条件未满足')
    return {
      nodeId: node.id,
      reusable: true,
      category: 'shared_material',
      canContinueWhileWaiting: canContinue,
      reason: canContinue
        ? assessed.reason.trim() || '切换选项后可原样复用且满足授权、预算与前置条件'
        : `可复用但暂不能继续：${blockReasons.join('、')}`,
      partialFactSplit: filled(assessed.partialFactSplit) ? assessed.partialFactSplit : null,
    }
  })
  return { dependencies, affectedBranchNodeIds }
}

function buildCoreBasis(
  basis: DecisionBasis,
  bundle: EvidenceBundle,
): CoreDecisionSpec['basis'] {
  const columns = basis.columns.filter(filled)
  const rows =
    columns.length > 0 && basis.rows.every((r) => r.length === columns.length)
      ? basis.rows.map((r) => [...r])
      : []
  const sources = basis.sources.filter(filled)
  if (!sources.length) {
    for (const ev of bundle.evidence) {
      if (filled(ev.source)) sources.push(ev.source.trim())
    }
  }
  return {
    summary: filled(basis.summary) ? basis.summary.trim() : '基于当前已核实证据形成比较依据',
    columns,
    rows,
    sources,
    ...(basis.gap !== null ? { gap: basis.gap } : {}),
    ...(basis.conflict !== null ? { conflict: basis.conflict } : {}),
  }
}

function buildCoreOptionsWithRanks(
  bundle: EvidenceBundle,
  preferenceComparisons: PreferenceRankResult[],
  ranksByOption: Map<string, Record<string, number>>,
  satisfiesByOption: Map<string, Record<string, boolean>>,
): { options: CoreDecisionSpec['options']; profiles: DecisionProfile[] } {
  // All candidates are retained for core verification, including exclusions.
  const baseOptions: CoreDecisionSpec['options'] = []
  for (const o of bundle.options) {
    const ranks = ranksByOption.get(o.id)
    const satisfies = satisfiesByOption.get(o.id)
    baseOptions.push({
      id: o.id,
      label: o.label,
      note: o.label,
      ...(ranks ? { ranks: { ...ranks } } : {}),
      ...(satisfies ? { satisfies: { ...satisfies } } : {}),
    })
  }

  const validIds = new Set(baseOptions.map((o) => o.id))
  const profiles: DecisionProfile[] = preferenceComparisons
    .filter((c) => validIds.has(c.topOptionId))
    .map((c) => ({
      id: c.priorityId,
      label: c.priorityLabel,
      winnerOptionId: c.topOptionId,
    }))

  return { options: baseOptions, profiles }
}

/**
 * Evaluate a research evidence bundle using the real AI model, then enforce
 * all deterministic Hive v1 Q01–Q10 invariants on the returned structure.
 * Pure advisory/verifiable judgment: core controls all dispatch and node states.
 */
export async function evaluateResearch(
  model: Model,
  bundle: EvidenceBundle,
  tier: Tier = 'strong',
  onAttempt?: (record: CallRecord) => void,
): Promise<JudgmentOutcome> {
  bundle = structuredClone(bundle)
  check(filled(bundle.planId) && filled(bundle.nodeId) && filled(bundle.evidenceVersion), '缺少判断上下文')
  check(filled(bundle.goal), '缺少判断目标')
  check(Array.isArray(bundle.options) && bundle.options.length >= 2, '至少需要两个候选方案')
  check(Array.isArray(bundle.priorities) && bundle.priorities.length >= 1, '至少需要一个比较优先级视角')
  check(Array.isArray(bundle.evidence), '缺少证据集合')

  const prompt =
    JUDGMENT_INSTRUCTIONS +
    '\n' +
    JSON.stringify({
      planId: bundle.planId,
      nodeId: bundle.nodeId,
      evidenceVersion: bundle.evidenceVersion,
      goal: bundle.goal,
      options: bundle.options,
      priorities: bundle.priorities,
      hardConstraints: bundle.hardConstraints,
      knownPreferences: bundle.knownPreferences,
      evidence: bundle.evidence,
      requireUserDecision: Boolean(bundle.requireUserDecision),
      previousQuestion: bundle.previousQuestion ?? null,
      nodes: bundle.nodes ?? [],
    })

  const startedAt = now()
  const callId = randomUUID()
  const inputHash = hash(prompt)
  onAttempt?.({ id: callId, kind: 'judge', tier, startedAt, inputHash, cost: null, usage: null })
  const { value, model: name, session, cost, usage } = await model(prompt, judgmentSchema, tier)
  const call: CallTrace = {
    id: callId,
    kind: 'judge',
    tier,
    startedAt,
    inputHash,
    model: name, session, cost, usage,
    finishedAt: now(),
    outputHash: hash(value ?? null),
  }

  onAttempt?.(call)
  return verifyJudgmentOutput(bundle, value as RawJudgment, call)
}

// The unit belongs to the quoted quantity, even when the quote ends in
// an operator (e.g. "以内"). Never compare incompatible naked numbers.
export function constraintUnit(rule: PlanHardConstraint) {
  const stated = /\d+(?:\.\d+)?\s*([^\d\s]+?)(?:以内)?$/u.exec(rule.label.replace(/[（(][^()（）]+[)）]$/u, '').trim())
  if (stated && !stated[1]!.endsWith('到账')) return stated[1]
  return rule.field === '到账天数' ? '天' : undefined
}

export function constraintDefinition(rule: PlanHardConstraint) {
  return /[（(]([^()（）]+)[)）]$/u.exec(rule.label.trim())?.[1]?.trim()
}

export function numericMeasurement(value: EvidenceRecord['value']) {
  if (typeof value !== 'string' || !/^[+-]?\d+(?:\.\d+)?$/.test(value.trim())) return value
  const number = Number(value)
  return Number.isFinite(number) && Math.abs(number) <= Number.MAX_SAFE_INTEGER ? number : value
}

/** Host verifies source bytes. Bind a measurement within the quoted field,
 * not to the first number in a row or a definition from a neighboring field. */
export function supportsMeasurement(e: EvidenceRecord, label: string, labels: string[] = [label]) {
  if (!filled(label) || !filled(e.metric) || !filled(e.unit) || !filled(e.definition) || e.value == null ||
      !filled(e.summary) || /[\r\n]/u.test(e.summary)) return false
  const parts = e.summary.split(/[、，,；;。]/u)
  let owner = false
  let found = false
  for (const raw of parts) {
    const part = raw.trim()
    // Bind the closest named subject in the same record. A following
    // field may inherit a subject, but never across an intervening subject.
    const subject = labels.map(name => ({ name, pos: part.lastIndexOf(name) }))
      .filter(item => item.pos >= 0).sort((a,b) => b.pos - a.pos || b.name.length - a.name.length)[0]
    if (subject) owner = subject.name === label
    const entry = subject ? part.slice(subject.pos + subject.name.length).trimStart() : part
    if (!owner || !entry.startsWith(e.metric)) {
      if (!subject) owner = false
      continue
    }
    const fact = entry.slice(e.metric.length).trimStart().replace(/^(?:为|是|[：:=])\s*/, '')
    const number = /^-?\d+(?:\.\d+)?/.exec(fact)
    const value: string | undefined = typeof e.value === 'number' ? number?.[0] : String(e.value)
    if (!value || !fact.startsWith(value) || (typeof e.value === 'number' && Number(value) !== e.value)) return false
    const suffix = fact.slice(value.length).trimStart()
    if (!suffix.startsWith(e.unit)) return false
    const definition = suffix.slice(e.unit.length)
    if (!/^[\s（(：:]/u.test(definition) || !definition.includes(e.definition)) return false
    const parenthesized = /^\s*[（(]([^）)]+)[）)]/u.exec(definition)
    if (parenthesized && parenthesized[1]!.trim() !== e.definition) return false
    found = true
  }
  return found
}

type MeasurementTable = Map<string, Map<string, EvidenceRecord>>

function measurements(records: EvidenceRecord[], options: EvidenceBundle['options']) {
  const table: MeasurementTable = new Map()
  const units = new Map<string, string>()
  const ids = new Set<string>()
  for (const row of records) {
    const option = options.find(o => o.id === row.optionId)
    if (!option || !filled(row.metric) || !filled(row.id) || ids.has(row.id) ||
        !filled(row.source) || !filled(row.summary) || row.verified !== true || row.appliesToPlan !== true ||
        !supportsMeasurement(row, option.label, options.map(o => o.label))) return
    ids.add(row.id)
    const definition = JSON.stringify([row.unit, row.definition])
    if (units.has(row.metric) && units.get(row.metric) !== definition) return
    units.set(row.metric, definition)
    const facts = table.get(option.id) ?? new Map<string, EvidenceRecord>()
    const prior = facts.get(row.metric)
    if (prior && prior.value !== row.value) return
    facts.set(row.metric, row)
    table.set(option.id, facts)
  }
  if (units.size && options.every(o => table.get(o.id)?.size === units.size)) return table
}

export function direction(lens: PriorityLens): 1 | -1 | undefined {
  const text = lens.description + ' ' + lens.label
  let lower = /低者|短者|少者|小者|[更最较][低少短小快早]|越[低少短小快早]|[低少短小早快]优先|升序|优先降低/.test(text)
  let higher = /高者|长者|多者|大者|[更最较][高多长大]|越[高多长大]|[高多长大]优先|降序/.test(text)
  // Read the two endpoints as a pair. The surrounding preposition,
  // punctuation and the judge's explanation do not establish the order.
  const axes = ['低高', '少多', '短长', '小大', '早晚']
  for (const [, start, end] of text.matchAll(/([低高少多短长小大早晚])\s*(?:到|至|→)\s*([低高少多短长小大早晚])/gu)) {
    lower ||= axes.includes(start! + end!)
    higher ||= axes.includes(end! + start!)
  }
  if (lower !== higher) return lower ? 1 : -1
}

function metricFor(lens: PriorityLens, columns: string[]) {
  const labels = columns.filter(m => m === lens.label || m === lens.id)
  if (labels.length === 1) return labels[0]
  const fields = columns.filter(m => lens.label.includes(m) || lens.description.includes(m))
  if (fields.length === 1) return fields[0]
}

function measureFor(lens: PriorityLens, table: MeasurementTable) {
  return metricFor(lens, [...(table.values().next().value?.keys() ?? [])])
}

// Check independently supplied requirements against the returned lens set.
// Having a measurement in the source does not make it a ranking criterion.
// Only explicitly named comparisons can veto a reduced set. Never infer a
// new rank or order from an omitted lens or a model's explanation.
export function coversComparison(columns: string[], lenses: PriorityLens[], requirements: string[]) {
  const names = [...new Set(columns.filter(filled))]
  if (!names.length) return true
  const covered = new Set(lenses.map(l => metricFor(l, names)).filter(filled))
  const excluded = /(?:不再|不要|不|无需|无须|勿)(?:参与|参加|用于|纳入)?(?:比较|对比|排序|排名)/u
  for (const text of requirements) {
    // A comma may continue a list of metrics. Only join adjacent named
    // terms, never a new instruction or a metric explicitly set aside.
    const pieces = text.split(/([，,。；;！!?？\n])/u)
    let list = false
    for (let i = 0; i < pieces.length; i += 2) {
      const part = pieces[i]!.trim()
      const named = names.filter(name => part.includes(name))
      const continuing: boolean = list && named.some(name => part.startsWith(name) &&
        /^(?:[一二三四五六七八九十两\d]+[个项种]?(?:指标|维度|方面)?)?$/u.test(part.slice(name.length).trim()))
      list = false
      if (!named.length) continue
      if (excluded.test(part)) {
        if (named.some(name => covered.has(name))) return false
        continue
      }
      const compare: boolean = continuing || /比较|对比|排序|排名|首选|优先级/u.test(part)
      list = compare && /[，,]/u.test(pieces[i + 1] ?? '') && named.some(name => part.endsWith(name))
      if (compare && named.some(name => !covered.has(name))) return false
      for (const name of named) {
        const clause = part.split('、').find(c => c.includes(name)) ?? part
        if (!covered.has(name) && direction({ id: name, label: name, description: clause })) return false
        // If the other half of a requested pair disappeared even from the
        // measured table, there is no basis for treating one lens as all.
        if (compare && covered.size === 1) {
          const pos = part.indexOf(name)
          if (/[与和及、]\s*$/u.test(part.slice(0, pos)) ||
              /^\s*[与和及、]/u.test(part.slice(pos + name.length))) return false
        }
      }
    }
  }
  return true
}

function rankConsistent(table: MeasurementTable, lens: PriorityLens, ranking: string[]) {
  const metric = measureFor(lens, table)
  if (!metric) return false
  // Only the given comparison lens sets direction. A model explanation
  // is not authority to choose, negate or override it.
  const order = direction(lens)
  for (let i = 1; i < ranking.length; i++) {
    const a = numericMeasurement(table.get(ranking[i - 1]!)?.get(metric)?.value)
    const b = numericMeasurement(table.get(ranking[i]!)?.get(metric)?.value)
    if (a === b) continue
    if (!order || typeof a !== 'number' || typeof b !== 'number' || (a - b) * order > 0) return false
  }
  return true
}

// A version, receipt, source id or rewritten summary alone is not a change
// in a measurement. A withdrawal must explain how the old trade-off ended.
function changedComparison(bundle: EvidenceBundle, current: MeasurementTable | undefined,
  winner: string, exclusions: ExcludedOptionRecord[]) {
  const prior = bundle.previousQuestion
  if (!current || !prior?.evidence?.length || prior.evidenceVersion === bundle.evidenceVersion) return false
  const original = measurements(prior.evidence, bundle.options)
  if (!original) return false
  const oldPriorities = prior.priorities
  if (!oldPriorities?.length) return false
  const oldMetrics = original.get(winner)!
  for (const [id, before] of original) {
    const now = current.get(id)!
    if (before.size !== now.size) return false
    for (const [metric, fact] of before) {
      const next = now.get(metric)
      if (!next || fact.unit !== next.unit || fact.definition !== next.definition) return false
    }
  }
  let resolved = false
  for (const lens of bundle.priorities) {
    const field = measureFor(lens, current)
    const order = direction(lens)
    const old = oldPriorities?.find(p => p.id === lens.id)
    if (!field || !order || (old && (direction(old) !== order || measureFor(old, original) !== field))) return false
    const was = oldMetrics.get(field)?.value
    const is = current.get(winner)?.get(field)?.value
    if (typeof was !== 'number' || typeof is !== 'number') return false
    for (const option of bundle.options) {
      const before = original.get(option.id)?.get(field)?.value
      const after = current.get(option.id)?.get(field)?.value
      if (typeof before !== 'number' || typeof after !== 'number') return false
      const removed = exclusions.find(e => e.optionId === option.id)
      if (!removed && (is - after) * order > 0) return false
      if ((was - before) * order <= 0) continue
      if (!removed || (is - after) * order <= 0) resolved = true
      else {
        const ref = bundle.hardConstraints.find(c => c.id === removed.constraintId)
        if (!ref?.description.trim().startsWith('{')) return false
        const rule = JSON.parse(ref.description) as PlanHardConstraint
        const value = original.get(option.id)?.get(rule.field)?.value
        if (typeof value !== 'number' || typeof rule.value !== 'number') return false
        if (rule.operator === 'lte' ? value <= rule.value :
            rule.operator === 'gte' ? value >= rule.value : value === rule.value) resolved = true
      }
    }
  }
  return resolved
}

function tableAgrees(bundle: EvidenceBundle, basis: DecisionBasis, eligible: string[],
  table?: MeasurementTable): boolean {
  const seen = new Set<string>()
  const compact = (s: string) => s.replace(/\s+/gu, '')
  // Long-form comparison: one row per (candidate, metric), possibly a
  // separate unit column. A second metric is not a duplicate candidate.
  const index = (pattern: RegExp) => basis.columns.findIndex(c => pattern.test(c.trim()))
  const metric = index(/^(指标|指标名称|比较指标)$/)
  if (metric !== -1) {
    const candidate = index(/^(候选方案|候选|工具|方案|名称)$/)
    const value = index(/^(报价|值|指标值|数值)$/)
    const definition = index(/^(口径|定义|指标口径)$/)
    const source = index(/^(报价来源|来源|出处)$/)
    const unit = index(/^单位$/)
    if (!table || [candidate, value, definition, source].some(i => i < 0)) return false
    for (const row of basis.rows) {
      const match = bundle.options.filter(o =>
        [compact(o.id), compact(o.label)].includes(compact(row[candidate]!)))
      if (match.length !== 1) return false
      const id = match[0]!.id
      const field = row[metric]!.trim()
      const fact = table.get(id)?.get(field)
      const key = JSON.stringify([id, field])
      if (!fact || seen.has(key) || !basis.sourceIds?.includes(fact.id) ||
          fact.definition !== row[definition]!.trim() || fact.source !== row[source]!.trim() ||
          (unit >= 0 && row[unit]!.trim() !== fact.unit) ||
          compact(row[value]!) !== String(fact.value) + (unit >= 0 ? '' : fact.unit)) return false
      seen.add(key)
    }
    return eligible.every(id => table.has(id) && [...table.get(id)!.keys()].every(field =>
      seen.has(JSON.stringify([id, field]))))
  }
  for (const row of basis.rows) {
    const name = compact(row[0] ?? '')
    const matches = bundle.options.filter(o => o.id === name || compact(o.label) === name)
    if (matches.length !== 1 || seen.has(matches[0]!.id)) return false
    const id = matches[0]!.id
    seen.add(id)
    const facts = bundle.evidence.filter(e => e.optionId === id && basis.sourceIds?.includes(e.id))
    if (table && !facts.length) return false
    for (let i = 1; i < row.length; i++) {
      const cell = compact(row[i]!)
      const column = basis.columns[i]!
      const values = table?.get(id)
      const fields = values && [...values.keys()].filter(key => column.includes(key))
      if (fields?.length === 1) {
        const fact = values!.get(fields[0]!)!
        const columnUnit = /[（(]([^）)]+)[）)]\s*$/u.exec(column)?.[1]?.trim()
        if (columnUnit && columnUnit !== fact.unit && columnUnit !== fact.definition) return false
        const expected = String(fact.value)
        if (cell !== expected && cell !== expected + fact.unit &&
            !(typeof fact.value === 'number' && /^-?\d+(?:\.\d+)?$/.test(cell) && Number(cell) === fact.value)) return false
      } else if (/[0-9]/.test(cell)) {
        // Legacy rows have no measured column object. Match whole values in
        // that candidate's own cited text. "T+1" cannot support "T+0".
        const found = facts.some(e => {
          const text = compact(e.summary)
          const pos = text.indexOf(cell)
          return pos >= 0 && !/\d/.test(text[pos - 1] ?? '') && !/\d/.test(text[pos + cell.length] ?? '')
        })
        if (!found) return false
      }
    }
  }
  return eligible.every(id => seen.has(id))
}

function supportsLegacyExclusion(description: string, records: EvidenceRecord[]) {
  const requirement = description.trim().replace(/^(?:必须|须|要求)/, '')
  if (!requirement) return false
  const arrival = /^(?:支持)?\s*T\+(\d+)\s*到账$/i.exec(requirement)
  if (arrival) return records.some(e => {
    const observed = /T\+(\d+)\s*到账/i.exec(e.summary)
    return observed && Number(observed[1]) > Number(arrival[1])
  })
  const limit = /^(.+?)(不超过|至少|不低于)(\d+(?:\.\d+)?)(.+)$/.exec(requirement)
  if (limit) return records.some(e => e.metric === limit[1] && e.unit === limit[4] &&
    typeof e.value === 'number' && (limit[2] === '不超过' ? e.value > Number(limit[3]) : e.value < Number(limit[3])))
  return records.some(e => ['未', '不', '无法', '不符合'].some(no => e.summary.includes(no + requirement)))
}

// The host serializes a confirmed Progress constraint in description. Keep
// legacy free-text bundles on their cited-exclusion path. For structured
// thresholds, bind the comparison to measurements before reading model ranks.
// The core receives the measured values and can apply its own constraint.
function bindMeasurements(bundle: EvidenceBundle, input: RawJudgment) {
  const metrics = new Map<string, Record<string, number>>()
  const structured = new Set<string>()
  const excluded = new Map<string, ExcludedOptionRecord>()
  const sourceIds = new Set<string>()
  const gaps: string[] = []
  const reasons: string[] = []
  for (const ref of bundle.hardConstraints) {
    if (ref.source !== 'plan' || !ref.description.trim().startsWith('{')) continue
    let rule: PlanHardConstraint
    try {
      rule = JSON.parse(ref.description)
    } catch {
      gaps.push('无法核对门槛「' + ref.label + '」')
      continue
    }
    if (rule?.id !== ref.id || rule.label !== ref.label || !filled(rule.field) ||
        !['eq', 'lte', 'gte'].includes(rule.operator) || typeof rule.value !== 'number' ||
        !Number.isFinite(rule.value)) {
      gaps.push('无法核对门槛「' + ref.label + '」')
      continue
    }
    structured.add(rule.id)
    const expectedUnit = constraintUnit(rule)
    const expectedDefinition = constraintDefinition(rule)
    const definitions = new Set<string>()
    for (const option of bundle.options) {
      const rows = bundle.evidence.filter(e => e.optionId === option.id && e.metric === rule.field)
      const value = rows[0]?.value
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 ||
          rows.some(e => !filled(e.id) || !filled(e.source) || !filled(e.summary) || !filled(e.definition) || e.verified !== true ||
            e.appliesToPlan !== true || e.value !== value || (expectedUnit && e.unit !== expectedUnit) ||
            (expectedDefinition && e.definition !== expectedDefinition))) {
        gaps.push('缺少「' + option.label + '」可核实且同口径的' + rule.field)
        continue
      }
      for (const row of rows) {
        sourceIds.add(row.id)
        definitions.add(JSON.stringify([row.unit, row.definition]))
      }
      metrics.set(option.id, { ...metrics.get(option.id), [rule.field]: value })
      const passes = rule.operator === 'lte' ? value <= rule.value :
        rule.operator === 'gte' ? value >= rule.value : value === rule.value
      if (!passes && !excluded.has(option.id)) {
        const reason = option.label + '的' + rule.field + '为' + value + (rows[0]?.unit ?? '') +
          '，不符合「' + rule.label + '」'
        reasons.push(reason)
        excluded.set(option.id, { optionId: option.id, constraintId: rule.id, evidenceIds: rows.map(e => e.id), reason })
      }
    }
    if (definitions.size > 1) gaps.push(rule.field + '口径不一致')
  }
  if (!structured.size && !gaps.length) return { raw: input, structured, metrics }
  const raw = structuredClone(input)
  check(raw.basis && typeof raw.basis === 'object', '缺少比较依据')
  raw.usedHardConstraints = [...new Set([...(raw.usedHardConstraints ?? []), ...structured])]
  raw.basis.sourceIds = [...new Set([...(raw.basis.sourceIds ?? []), ...sourceIds])]
  raw.excludedOptions = (raw.excludedOptions ?? []).filter(item => !structured.has(item.constraintId))
  if (excluded.size === bundle.options.length) gaps.push('没有候选满足已确认的硬性要求')
  if (gaps.length) {
    raw.evidenceComparable = false
    raw.missingEvidence = [...new Set([...(raw.missingEvidence ?? []), ...gaps])]
    raw.basis.summary = gaps.join('。')
    raw.conditionalConclusion = ''
    raw.excludedOptions = []
    return { raw, structured, metrics }
  }
  if (!excluded.size) return { raw, structured, metrics }
  raw.excludedOptions = [...raw.excludedOptions.filter(item => !excluded.has(item.optionId)), ...excluded.values()]
  const summary = reasons.join('。')
  raw.preferenceComparisons = (raw.preferenceComparisons ?? []).map(c => {
    if (!Array.isArray(c.ranking) || c.ranking[0] !== c.topOptionId) return c
    const ranking = c.ranking.filter(id => !excluded.has(id))
    return { ...c, ranking, topOptionId: ranking[0] ?? '', reason: ranking.length === 1 ? summary : c.reason }
  })
  if (excluded.has(raw.recommendedOptionId)) raw.recommendedOptionId = ''
  raw.basis.summary = summary
  raw.conditionalConclusion = ''
  raw.withdrawalReason = summary
  if (raw.tradeoffQuestion?.options?.some(o => excluded.has(o.id))) {
    raw.tradeoffQuestion = { prompt: '', recommendation: '', hint: '', options: [] }
  }
  return { raw, structured, metrics }
}

export function verifyJudgmentOutput(
  bundle: EvidenceBundle,
  raw: RawJudgment,
  call: CallTrace,
): JudgmentOutcome {
  check(raw && typeof raw === 'object', '判断结果格式无效')
  bundle = { ...bundle, evidence: bundle.evidence.map(e =>
    e.value === undefined ? e : { ...e, value: numericMeasurement(e.value)! }) }
  const screen = bindMeasurements(bundle, raw)
  raw = screen.raw
  const optionMap = new Map(bundle.options.map((o) => [o.id, o]))
  const priorityMap = new Map(bundle.priorities.map((p) => [p.id, p]))
  const evidenceMap = new Map(bundle.evidence.map((e) => [e.id, e]))
  check(optionMap.size === bundle.options.length && bundle.options.every(o => filled(o.id) && filled(o.label)), '候选标识或名称无效')
  check(priorityMap.size === bundle.priorities.length && bundle.priorities.every(p => filled(p.id) && filled(p.label)), '比较视角标识或名称无效')
  check(evidenceMap.size === bundle.evidence.length && bundle.evidence.every(e => filled(e.id)), '证据编号无效或重复')
  const verified = (id: string) => {
    const e = evidenceMap.get(id)
    return !!e && e.appliesToPlan === true && e.verified === true && filled(e.source) && filled(e.summary)
  }
  const constraintIds = new Set(bundle.hardConstraints.map((c) => c.id))
  const preferenceIds = new Set(bundle.knownPreferences.map((p) => p.id))

  const missingEvidence = (raw.missingEvidence ?? []).map((s) => s.trim()).filter(Boolean)
  const conflicts = (raw.conflicts ?? []).map((s) => s.trim()).filter(Boolean)
  const usedHardConstraintsSet = new Set<string>()
  for (const id of raw.usedHardConstraints ?? []) {
    check(constraintIds.has(id), '引用了不存在的硬性约束: ' + id)
    usedHardConstraintsSet.add(id)
  }
  const usedPreferences = (raw.usedPreferences ?? []).filter((id) => {
    check(preferenceIds.has(id), '引用了不存在的已知偏好: ' + id)
    return true
  })

  // Validate verifiable hard-constraint exclusions (must cite real option, constraint, and applicable verified evidence).
  const verifiedExcludedMap = new Map<string, ExcludedOptionRecord>()
  const unverifiedExclusionIssues: string[] = []
  if (raw.excludedOptions !== undefined) {
    check(Array.isArray(raw.excludedOptions), 'excludedOptions 格式无效')
    const seenExcluded = new Set<string>()
    for (const item of raw.excludedOptions) {
      check(item && typeof item === 'object', '排除记录格式无效')
      check(filled(item.optionId) && optionMap.has(item.optionId.trim()), '排除了不存在的候选方案: ' + String(item.optionId))
      const optId = item.optionId.trim()
      check(!seenExcluded.has(optId), '重复排除同一候选方案: ' + optId)
      seenExcluded.add(optId)
      check(filled(item.constraintId) && constraintIds.has(item.constraintId.trim()), '排除记录引用了不存在的硬性约束: ' + String(item.constraintId))
      const cid = item.constraintId.trim()
      check(Array.isArray(item.evidenceIds) && item.evidenceIds.length > 0, '排除候选缺少可核实证据编号: ' + optId)
      const evIds = [...new Set(item.evidenceIds.map((e) => (typeof e === 'string' ? e.trim() : '')).filter(Boolean))]
      check(evIds.length > 0, '排除候选缺少可核实证据编号: ' + optId)
      for (const evId of evIds) {
        check(evidenceMap.has(evId), '排除记录引用了不存在的证据编号: ' + evId)
      }
      check(filled(item.reason), '排除候选缺少原因说明: ' + optId)
      const allEvidenceValid = evIds.every((evId) => {
        const rec = evidenceMap.get(evId)!
        return verified(evId) && (rec.optionId === undefined || rec.optionId === optId)
      })
      if (!allEvidenceValid) {
        unverifiedExclusionIssues.push(`候选「${optionMap.get(optId)!.label}」(${optId}) 的排除证据未核实或不适用于本次计划`)
        continue
      }
      if (!evIds.some(id => evidenceMap.get(id)?.optionId === optId)) {
        unverifiedExclusionIssues.push('排除依据未绑定候选 ' + optId)
        continue
      }
      const ref = bundle.hardConstraints.find(c => c.id === cid)!
      if (!screen.structured.has(cid) && !supportsLegacyExclusion(ref.description,
          evIds.map(id => evidenceMap.get(id)!).filter(e => e.optionId === optId))) {
        unverifiedExclusionIssues.push('淘汰证据未证明该候选违反已声明的硬性要求')
        continue
      }
      usedHardConstraintsSet.add(cid)
      verifiedExcludedMap.set(optId, {
        optionId: optId,
        constraintId: cid,
        evidenceIds: evIds,
        reason: item.reason.trim(),
      })
    }
  }
  const usedHardConstraints = [...usedHardConstraintsSet]
  const excludedOptions = [...verifiedExcludedMap.values()]

  // Every cited evidence ID must exist in the provided bundle (no fabricated citations).
  check(raw.basis && typeof raw.basis === 'object', '缺少比较依据')
  const sourceIds = [...new Set([
    ...(raw.basis.sourceIds ?? []).filter(filled),
    ...excludedOptions.flatMap(item => item.evidenceIds),
  ])]
  for (const id of sourceIds) {
    check(evidenceMap.has(id), '引用了不存在的证据编号: ' + id)
  }
  const sourceLabel = (id: string) => {
    const e = evidenceMap.get(id)!
    return e.checkedAt ? `${e.source}（核对：${e.checkedAt}）` : e.source
  }
  const sources = sourceIds.map(sourceLabel)
  const columns = Array.isArray(raw.basis.columns) ? raw.basis.columns.map((c) => String(c)) : []
  const rows = Array.isArray(raw.basis.rows)
    ? raw.basis.rows.map((r) => (Array.isArray(r) ? r.map((cell) => String(cell)) : []))
    : []
  for (const row of rows) {
    if (columns.length > 0) check(row.length === columns.length, '依据表格列数与表头不一致')
  }

  const basis: DecisionBasis = {
    summary: filled(raw.basis.summary) ? raw.basis.summary.trim() : '基于当前已核实证据形成比较依据',
    columns,
    rows,
    sources,
    sourceIds,
    gap: missingEvidence.length ? missingEvidence.join('；') : null,
    conflict: conflicts.length ? conflicts.join('；') : null,
  }

  const { dependencies, affectedBranchNodeIds } = classifyDependencies(
    bundle,
    Array.isArray(raw.nodeAssessments) ? raw.nodeAssessments : [],
  )

  // Estimate conclusion time from affected branch nodes (never mutate deadline).
  const nodes = bundle.nodes ?? []
  const affectedMinutes = nodes
    .filter((n) => affectedBranchNodeIds.includes(n.id) && typeof n.minutes === 'number' && n.minutes > 0)
    .reduce((sum, n) => sum + (n.minutes ?? 0), 0)
  const estimatedConclusionMinutes = affectedMinutes > 0 ? affectedMinutes : null
  const etaDisplay =
    estimatedConclusionMinutes !== null
      ? `选择后约 ${estimatedConclusionMinutes} 分钟出建议`
      : '待选择后更新'
  const deadlineAtRisk = Boolean(
    bundle.deadline &&
      typeof bundle.elapsedMinutes === 'number' &&
      estimatedConclusionMinutes !== null &&
      Date.parse(bundle.deadline) > 0 &&
      Date.now() + estimatedConclusionMinutes * 60000 > Date.parse(bundle.deadline),
  )

  const baseFields = {
    planId: bundle.planId,
    nodeId: bundle.nodeId,
    evidenceVersion: bundle.evidenceVersion,
    usedHardConstraints,
    usedPreferences,
    excludedOptions,
    missingEvidence,
    conflicts,
    basis,
    dependencies,
    affectedBranchNodeIds,
    estimatedConclusionMinutes,
    etaDisplay,
    ...(bundle.deadline ? { deadline: bundle.deadline } : {}),
    deadlineAtRisk,
    call,
  }

  function buildIncompleteOutcome(
    extraMissing: string[] = [],
    extraConflicts: string[] = [],
  ): JudgmentOutcome {
    const mergedMissing = [...new Set([...missingEvidence, ...extraMissing].filter(filled))]
    const mergedConflicts = [...new Set([...conflicts, ...extraConflicts].filter(filled))]
    const mergedGap = mergedMissing.length
      ? mergedMissing.join('；')
      : mergedConflicts.length
        ? null
        : '证据尚不可比，需补充核实后再比较'
    const mergedConflict = mergedConflicts.length ? mergedConflicts.join('；') : null
    const updatedBasis: DecisionBasis = {
      ...basis,
      gap: mergedGap,
      conflict: mergedConflict,
    }
    const updatedCoreBasis: CoreDecisionSpec['basis'] = {
      ...buildCoreBasis(basis, bundle),
      ...(mergedGap !== null ? { gap: mergedGap } : {}),
      ...(mergedConflict !== null ? { conflict: mergedConflict } : {}),
    }
    // If there is an open question and evidence still has gaps or conflicts (Q09), NEVER auto-withdraw!
    const kind =
      bundle.canGatherMoreEvidence && !bundle.previousQuestion
        ? ('gather_evidence' as const)
        : ('insufficient_evidence' as const)
    const conditionalConclusion = !raw.evidenceComparable && filled(raw.conditionalConclusion)
      ? raw.conditionalConclusion.trim()
      : null
    const coreDecision: CoreDecisionSpec = {
      questionVersion: bundle.previousQuestion?.questionVersion ?? 1,
      evidenceVersion: bundle.evidenceVersion,
      prompt: bundle.previousQuestion?.prompt || updatedBasis.summary,
      ...(conditionalConclusion ? { recommendation: conditionalConclusion } : {}),
      hint: '当前证据存在缺口、冲突或主要候选未完整比较，禁止自动推荐或撤回',
      scope: 'plan',
      allowFreeReply: true,
      allowCorrection: true,
      ...(bundle.requireUserDecision ? { requireUserDecision: true } : {}),
      options: bundle.options.map((o) => ({ id: o.id, label: o.label, note: o.label })),
      profiles: [],
      basis: updatedCoreBasis,
    }
    return {
      ...baseFields,
      missingEvidence: mergedMissing,
      conflicts: mergedConflicts,
      basis: updatedBasis,
      kind,
      recommendedOptionId: null,
      recommendedLabel: null,
      conditionalConclusion,
      preferenceComparisons: [],
      profiles: [],
      recommendationDiverges: false,
      onlyLowerRanksDiffer: false,
      decision: null,
      coreDecision,
      withdrawal: null,
    }
  }

  // Q04 & Q09: Missing evidence, inconsistent definitions, unverified exclusions, or unresolved conflicts.
  if (
    !raw.evidenceComparable ||
    missingEvidence.length > 0 ||
    conflicts.length > 0 ||
    unverifiedExclusionIssues.length > 0
  ) {
    return buildIncompleteOutcome(unverifiedExclusionIssues)
  }

  const expectedEligibleIds = bundle.options
    .map((o) => o.id)
    .filter((id) => !verifiedExcludedMap.has(id))
  if (expectedEligibleIds.length === 0) {
    return buildIncompleteOutcome(['现有候选均不满足已声明的硬性要求，需补充证据或确认条件'])
  }

  // Validate per-priority comparisons on the same evidence set (dimension-complete).
  if (!Array.isArray(raw.preferenceComparisons) || !raw.preferenceComparisons.length ||
      raw.preferenceComparisons.some(c => !Array.isArray(c.ranking) || !c.ranking.length || !filled(c.reason))) {
    return buildIncompleteOutcome(['缺少优先级视角比较结果、排序或依据'])
  }
  const seenPriorities = new Set<string>()
  const preferenceComparisons: PreferenceRankResult[] = raw.preferenceComparisons.map((item) => {
    const lens = priorityMap.get(item.priorityId)
    check(lens && !seenPriorities.has(item.priorityId), '比较视角无效或重复: ' + item.priorityId)
    seenPriorities.add(item.priorityId)
    check(optionMap.has(item.topOptionId), '推荐方案不在候选列表中: ' + item.topOptionId)
    check(
      Array.isArray(item.ranking) &&
        item.ranking.length >= 1 &&
        item.ranking[0] === item.topOptionId &&
        new Set(item.ranking).size === item.ranking.length &&
        item.ranking.every((id) => optionMap.has(id)),
      '方案排序与首选项不一致',
    )
    check(filled(item.reason), '缺少视角比较理由')
    return {
      priorityId: item.priorityId,
      priorityLabel: lens.label,
      topOptionId: item.topOptionId,
      ranking: item.ranking,
      reason: item.reason.trim(),
    }
  })
  if (seenPriorities.size !== bundle.priorities.length) {
    return buildIncompleteOutcome(['未覆盖所有给定优先级视角'])
  }

  // Every priority lens must compare the exact same candidate set and MUST NOT silently omit
  // major candidates without a verifiable hard-constraint exclusion (4-R1).
  const firstRankedSet = new Set(preferenceComparisons[0]!.ranking)
  const rankingSetsConsistent = preferenceComparisons.every(
    (c) => c.ranking.length === firstRankedSet.size && c.ranking.every((id) => firstRankedSet.has(id)),
  )
  if (!rankingSetsConsistent) {
    return buildIncompleteOutcome(['各优先级视角比较的候选集合不一致，需补充完整比较'])
  }
  const rankedExcludedConflict = [...firstRankedSet].filter((id) => verifiedExcludedMap.has(id))
  if (rankedExcludedConflict.length > 0) {
    return buildIncompleteOutcome(
      [],
      [`被排除候选（${rankedExcludedConflict.join('、')}）同时出现在排序中，依据存在冲突`],
    )
  }
  const unexplainedMissingIds = expectedEligibleIds.filter((id) => !firstRankedSet.has(id))
  if (unexplainedMissingIds.length > 0) {
    const missingDesc = unexplainedMissingIds
      .map((id) => `${optionMap.get(id)!.label}(${id})`)
      .join('、')
    return buildIncompleteOutcome([
      `缺少对主要候选 ${missingDesc} 的完整比较或可核实排除依据，禁止跳过比较自动推荐或撤回`,
    ])
  }

  // Coverage of facts, citations and rankings is required for every
  // eligible candidate, including when the user has reserved the decision.
  const measured = bundle.evidence.some(e => e.metric !== undefined || e.value !== undefined)
  const table = measured ? measurements(bundle.evidence, bundle.options) : undefined
  // A short comparison may show only the contenders. Complete an omitted
  // runner-up from independently verified measurements, never from a rank
  // or a model summary. Validate all supplied rows and citations as usual.
  const winners = new Set(preferenceComparisons.map(c => c.topOptionId))
  const cited = new Set(sourceIds.map(id => evidenceMap.get(id)!.optionId))
  const displayed = expectedEligibleIds.filter(id => !table || winners.has(id) || cited.has(id))
  const evidenceComplete = sourceIds.length > 0 && sourceIds.every(verified) &&
    displayed.every(id => cited.has(id)) &&
    (!measured || (table && displayed.every(id =>
      [...table.get(id)!.values()].every(e => sourceIds.includes(e.id)))))
  if (!evidenceComplete || usedHardConstraints.length !== constraintIds.size) {
    return buildIncompleteOutcome(['缺少逐候选核实且适用于本次计划的同口径证据'])
  }
  if (new Set(bundle.options.map(o => o.label.trim())).size !== bundle.options.length ||
      bundle.options.some(o => optionMap.has(o.label) && o.id !== o.label) ||
      !tableAgrees(bundle, basis, displayed, table)) {
    return buildIncompleteOutcome(['候选、比较表与逐条出处不一致或不完整'])
  }
  if (table && !coversComparison([...table.values().next().value!.keys()], bundle.priorities, [bundle.goal])) {
    return buildIncompleteOutcome(['未覆盖目标中明确要求的比较视角，需重新核对原始指标'])
  }
  if (table && preferenceComparisons.some(c =>
    !rankConsistent(table, priorityMap.get(c.priorityId)!, c.ranking))) {
    return buildIncompleteOutcome(['比较视角缺少对应指标，或排序与核实指标的优先方向不一致'])
  }

  if (table) {
    // Project the verified measurements, including units. A model may give
    // an abbreviated table, but never supplies the facts shown in its place.
    const fields = [...table.values().next().value!.keys()]
    const abbreviated = displayed.length < expectedEligibleIds.length
    for (const id of expectedEligibleIds) {
      if (cited.has(id)) continue
      for (const fact of table.get(id)!.values()) {
        sourceIds.push(fact.id)
        sources.push(sourceLabel(fact.id))
      }
    }
    if (abbreviated || columns.length !== fields.length + 1 || !fields.every(key => columns.includes(key))) {
      const verifiedColumns = ['候选', ...fields.map(key =>
        key + '（' + table.values().next().value!.get(key)!.unit + '）')]
      const verifiedRows = bundle.options.map(o => [o.label, ...fields.map(key =>
        String(table.get(o.id)!.get(key)!.value))])
      basis.columns = verifiedColumns
      basis.rows = verifiedRows
    }
  }
  const coreBasis = buildCoreBasis(basis, bundle)

  const ranksByOption = new Map<string, Record<string, number>>()
  for (const comp of preferenceComparisons) {
    comp.ranking.forEach((optId, idx) => {
      const rec = ranksByOption.get(optId) ?? Object.create(null)
      rec[comp.priorityId] = idx + 1
      ranksByOption.set(optId, rec)
    })
  }

  const satisfiesByOption = new Map<string, Record<string, boolean>>()
  if (verifiedExcludedMap.size > 0) {
    const exclusionConstraintIds = new Set(excludedOptions.map(e => e.constraintId).filter(id => !screen.structured.has(id)))
    for (const o of bundle.options) {
      const excl = verifiedExcludedMap.get(o.id)
      const map: Record<string, boolean> = Object.create(null)
      for (const cid of exclusionConstraintIds) {
        map[cid] = excl?.constraintId === cid ? false : true
      }
      if (exclusionConstraintIds.size) satisfiesByOption.set(o.id, map)
    }
  }

  const topChoices = new Set(preferenceComparisons.map((c) => c.topOptionId))
  const fullRankings = new Set(preferenceComparisons.map((c) => c.ranking.join('>')))
  const recommendationDiverges = topChoices.size > 1
  const onlyLowerRanksDiffer = !recommendationDiverges && fullRankings.size > 1
  const previousOpen = bundle.previousQuestion?.status === 'open'

  if (previousOpen && (measured || !bundle.requireUserDecision || bundle.previousQuestion?.priorities)) {
    // A legacy non-numeric, explicitly human-only question remains
    // answerable. It cannot be withdrawn without the original facts.
    // Do not let an intermediate, still-divergent update silently shrink
    // the original comparison before a later withdrawal.
    const original = bundle.previousQuestion!
    const lenses = original.priorities
    if (!lenses?.length || lenses.length !== bundle.priorities.length ||
        !bundle.priorities.every(l => lenses.some(p => p.id === l.id && p.label === l.label &&
          direction(p) === direction(l) && (!table || measureFor(p, table) === measureFor(l, table)))) ||
        (measured && !measurements(original.evidence ?? [], bundle.options))) {
      return buildIncompleteOutcome(['原题事实或比较视角不完整，保留原题'])
    }
  }
  if (previousOpen && !recommendationDiverges && !bundle.requireUserDecision &&
      !changedComparison(bundle, table, preferenceComparisons[0]!.topOptionId, excludedOptions)) {
    return buildIncompleteOutcome(['原题事实、比较视角或导致取舍消失的新事实无法核实，保留原题'])
  }

  // Recommendations and withdrawals share a single comparison and core spec.
  if (!recommendationDiverges && !bundle.requireUserDecision) {
    const winnerId = preferenceComparisons[0]!.topOptionId
    const winner = optionMap.get(winnerId)!
    if (filled(raw.recommendedOptionId) && raw.recommendedOptionId !== winnerId) {
      return buildIncompleteOutcome([], ['推荐项与各视角首选不一致'])
    }
    const { options, profiles } = buildCoreOptionsWithRanks(
      bundle, preferenceComparisons, ranksByOption, satisfiesByOption,
    )
    for (const option of options) {
      const values = screen.metrics.get(option.id)
      if (values) option.metrics = values
    }
    const coreDecision: CoreDecisionSpec = {
      questionVersion: bundle.previousQuestion?.questionVersion ?? 1,
      evidenceVersion: bundle.evidenceVersion,
      prompt: bundle.previousQuestion?.prompt || basis.summary,
      recommendation: winner.label,
      recommendedOptionId: winner.id,
      hint: previousOpen ? '新证据下原取舍已消失' : '各优先级视角下首选方案一致，无须重复询问偏好',
      scope: 'plan',
      allowFreeReply: true,
      allowCorrection: true,
      options,
      profiles,
      basis: coreBasis,
    }
    const withdrawal: WithdrawalPayload | null = previousOpen ? {
      nodeId: bundle.nodeId,
      questionVersion: coreDecision.questionVersion,
      originalQuestion: coreDecision.prompt,
      reason: filled(raw.withdrawalReason) ? raw.withdrawalReason.trim()
        : basis.summary + '（各优先级视角均指向 ' + winner.label + '，原取舍已消失）',
      evidenceVersion: bundle.evidenceVersion,
      recommendedOptionId: winner.id,
      recommendation: winner.label,
      decision: coreDecision,
      basis,
      at: now(),
      actor: 'system',
      recordedAsUserApproval: false,
      recordedAsUserPreference: false,
      expandsAuthorization: false,
    } : null
    return {
      ...baseFields,
      kind: previousOpen ? 'withdraw_question' : 'recommend',
      recommendedOptionId: winnerId,
      recommendedLabel: winner.label,
      conditionalConclusion: null,
      preferenceComparisons,
      profiles,
      recommendationDiverges: false,
      onlyLowerRanksDiffer,
      decision: null,
      coreDecision,
      withdrawal,
    }
  }

  // Q02, Q04/Q05 residual divergence, and Q09 (requireUserDecision=true).
  // Keep requireUserDecision answerable without crashing or fabricating options, and ensure
  // decision.options, decision.profiles, and coreDecision.options share identical candidate IDs.
  const q = raw.tradeoffQuestion
  const defaultWinnerId = preferenceComparisons[0]!.topOptionId
  const defaultWinnerLabel = optionMap.get(defaultWinnerId)!.label
  const decisionPrompt = filled(q?.prompt)
    ? q.prompt.trim()
    : recommendationDiverges
      ? '不同优先级下的首选方案不同，请选择更符合你要求的一项。'
      : bundle.requireUserDecision
      ? `当前证据下各视角倾向 ${defaultWinnerLabel}，该节点要求由你亲自决定，请确认选择。`
      : ''
  check(filled(decisionPrompt), '存在取舍或需本人决定时必须提供明确问题')

  const priorityWinner = new Map(preferenceComparisons.map((c) => [c.priorityId, c.topOptionId]))
  const alignedOptions: DecisionOptionItem[] = []
  const usedCandidateIds = new Set<string>()

  const pushAlignedCandidate = (
    candidateId: string,
    tradeoff?: string,
    preferenceDimension?: string,
  ) => {
    if (usedCandidateIds.has(candidateId)) return
    const cand = optionMap.get(candidateId)
    if (!cand || verifiedExcludedMap.has(candidateId)) return
    // The core also matches free replies by label or note. Never let a model
    // attach another candidate's display name to this option's identity.
    const finalLabel = cand.label
    usedCandidateIds.add(candidateId)
    const ranks = ranksByOption.get(candidateId)
    const satisfies = satisfiesByOption.get(candidateId)
    const values = screen.metrics.get(candidateId)
    alignedOptions.push({
      id: candidateId,
      ...(values ? { metrics: values } : {}),
      label: finalLabel,
      note: finalLabel,
      ...(filled(tradeoff) ? { tradeoff: tradeoff.trim() } : cand.tradeoff ? { tradeoff: cand.tradeoff } : {}),
      ...(preferenceDimension ? { preferenceDimension } : {}),
      ...(ranks ? { ranks: { ...ranks } } : {}),
      ...(satisfies ? { satisfies: { ...satisfies } } : {}),
    })
  }

  if (Array.isArray(q?.options) && q.options.length > 0) {
    for (const opt of q.options) {
      if (bundle.requireUserDecision && (!filled(opt?.id) || !filled(opt?.label))) continue
      check(filled(opt?.id) && filled(opt?.label), '问题选项不能为空')
      const rawId = opt.id.trim()
      if (optionMap.has(rawId) && !verifiedExcludedMap.has(rawId)) {
        pushAlignedCandidate(rawId, opt.tradeoff)
      } else if (priorityWinner.has(rawId)) {
        const mappedId = priorityWinner.get(rawId)!
        pushAlignedCandidate(mappedId, opt.tradeoff, rawId)
      } else if (!bundle.requireUserDecision) {
        check(false, '问题选项标识不在有效候选或优先级视角中: ' + rawId)
      }
    }
  }

  // Ensure every profile winner exists in alignedOptions (preserving candidate ID correspondence).
  for (const comp of preferenceComparisons) {
    if (!usedCandidateIds.has(comp.topOptionId)) {
      const cand = optionMap.get(comp.topOptionId)!
      pushAlignedCandidate(cand.id, cand.tradeoff, comp.priorityId)
    }
  }

  // When requireUserDecision=true and all lenses converged on 1 winner, include real compared
  // runner-up candidates from ranking (up to 3 total) without fabricating fake options.
  if (alignedOptions.length < 2) {
    for (const optId of preferenceComparisons[0]!.ranking) {
      if (alignedOptions.length >= 3) break
      if (!usedCandidateIds.has(optId)) {
        const cand = optionMap.get(optId)!
        pushAlignedCandidate(cand.id, cand.tradeoff)
      }
    }
  }

  check(
    bundle.requireUserDecision ? alignedOptions.length >= 1 : alignedOptions.length >= 2,
    '偏好问题缺少可比较的有效候选选项',
  )

  const profiles: DecisionProfile[] = preferenceComparisons.map((c) => ({
    id: c.priorityId,
    label: c.priorityLabel,
    winnerOptionId: c.topOptionId,
  }))
  const coreOptions: CoreDecisionSpec['options'] = alignedOptions.map((opt) => ({
    id: opt.id,
    label: opt.label,
    note: opt.note,
    ...(opt.preferenceDimension ? { preferenceDimension: opt.preferenceDimension } : {}),
    ...(opt.ranks ? { ranks: { ...opt.ranks } } : {}),
    ...(opt.metrics ? { metrics: { ...opt.metrics } } : {}),
    ...(opt.satisfies ? { satisfies: { ...opt.satisfies } } : {}),
  }))

  const nextQuestionVersion = bundle.previousQuestion
    ? bundle.previousQuestion.questionVersion + 1
    : 1
  const resolvedRecommendedId =
    filled(raw.recommendedOptionId) && usedCandidateIds.has(raw.recommendedOptionId)
      ? raw.recommendedOptionId
      : !recommendationDiverges && usedCandidateIds.has(defaultWinnerId)
        ? defaultWinnerId
        : undefined
  const decisionRecommendation = filled(q?.recommendation) && !resolvedRecommendedId
    ? q.recommendation.trim()
    : resolvedRecommendedId
      ? `建议考虑 ${optionMap.get(resolvedRecommendedId)!.label}`
      : null
  const decisionHint = filled(q?.hint)
    ? q.hint.trim()
    : '仅记录本次计划内有效的偏好，不默认为长期偏好'

  const decision: DecisionPayload = {
    questionVersion: nextQuestionVersion,
    evidenceVersion: bundle.evidenceVersion,
    prompt: decisionPrompt,
    recommendation: decisionRecommendation,
    ...(resolvedRecommendedId ? { recommendedOptionId: resolvedRecommendedId } : {}),
    hint: decisionHint,
    scope: 'plan',
    allowFreeReply: true,
    allowCorrection: true,
    ...(bundle.requireUserDecision ? { requireUserDecision: true } : {}),
    options: alignedOptions,
    profiles,
    basis,
  }
  const coreDecision: CoreDecisionSpec = {
    questionVersion: nextQuestionVersion,
    evidenceVersion: bundle.evidenceVersion,
    prompt: decisionPrompt,
    ...(decisionRecommendation ? { recommendation: decisionRecommendation } : {}),
    ...(resolvedRecommendedId ? { recommendedOptionId: resolvedRecommendedId } : {}),
    hint: decisionHint,
    scope: 'plan',
    allowFreeReply: true,
    allowCorrection: true,
    ...(bundle.requireUserDecision ? { requireUserDecision: true } : {}),
    options: coreOptions,
    profiles,
    basis: coreBasis,
  }

  return {
    ...baseFields,
    kind: 'ask_preference',
    recommendedOptionId: resolvedRecommendedId ?? null,
    recommendedLabel: resolvedRecommendedId ? optionMap.get(resolvedRecommendedId)!.label : null,
    conditionalConclusion: filled(raw.conditionalConclusion)
      ? raw.conditionalConclusion.trim()
      : null,
    preferenceComparisons,
    profiles,
    recommendationDiverges,
    onlyLowerRanksDiffer,
    decision,
    coreDecision,
    withdrawal: null,
  }
}
