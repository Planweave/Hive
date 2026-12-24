import { correctionHold, correctionLimit } from './corrections.js'
import { isDeepStrictEqual } from 'node:util'
import { hasBindings, inheritRefs, materialIssues, materialScopeApproved } from './materials.js'
import { RuleError } from '../types.js'
import { validateDecisionSpec } from './decision.js'
import {
  policies,
  type Budget,
  type BudgetInput,
  type DecisionWithdrawal,
  type DraftAuthorization,
  type DraftDeliverable,
  type DraftValidation,
  type DraftValidationMissing,
  type PlanInput,
  type Kind,
  type NodeInput,
  type State,
  type Strategy,
  type Task,
  type Tool,
  type TrustedLegacyRuleVersion,
} from './types.js'

export class ProgressError extends RuleError {
  readonly withdrawal?: DecisionWithdrawal
  constructor(code: string, message = code, extra?: { withdrawal?: DecisionWithdrawal }) {
    super(code, message)
    if (extra?.withdrawal) this.withdrawal = extra.withdrawal
  }
}

export function check(value: unknown, code: string): asserts value {
  if (!value) throw new RuleError(code, code)
}

export function isHiveV1(p: Pick<PlanInput, 'ruleVersion' | 'origin'>): boolean {
  return p.ruleVersion === 'hive-v1' || p.origin === 'new' || p.origin === 'revise' || p.origin === 'replan'
}

export function rejectForgedSource(p: PlanInput): void {
  check(
    p.clientProvidedOrigin === undefined &&
      p.clientProvidedRuleVersion === undefined &&
      (p.origin === undefined || p.origin === 'new' || p.origin === 'revise' || p.origin === 'replan') &&
      (p.ruleVersion === undefined || p.ruleVersion === 'hive-v1'),
    'FORBIDDEN_SOURCE',
  )
  if (p.fromSummary && 'inheritedApproval' in p.fromSummary) {
    check(p.fromSummary.inheritedApproval === false || p.fromSummary.inheritedApproval === undefined, 'FORBIDDEN_SOURCE')
  }
}

export function normalizeBudget(raw?: BudgetInput): Partial<Budget> {
  if (!raw) return {}
  check(typeof raw === 'object' && !Array.isArray(raw), 'BAD_BUDGET')
  const out: Partial<Budget> = {}
  for (const [k, value] of Object.entries(raw)) {
    check(k === 'tokens' || k === 'usd' || k === 'activeMinutes', 'BAD_BUDGET')
    if (value === undefined || value === null) continue
    check(typeof value === 'number' && Number.isFinite(value) && value > 0, 'BAD_BUDGET')
    out[k] = value
  }
  return out
}

/**
 * Merges a revised budget over a previous draft budget while preserving unchanged dimensions.
 * Explicit `null` clears a dimension; `undefined` leaves the previous value intact.
 */
export function mergeBudget(prev: Partial<Budget>, next?: BudgetInput): Partial<Budget> {
  if (next === undefined) return { ...prev }
  check(typeof next === 'object' && !Array.isArray(next), 'BAD_BUDGET')
  const out: Partial<Budget> = { ...prev }
  for (const [k, value] of Object.entries(next)) {
    check(k === 'tokens' || k === 'usd' || k === 'activeMinutes', 'BAD_BUDGET')
    if (value === undefined) continue
    if (value === null) {
      delete out[k]
      continue
    }
    check(typeof value === 'number' && Number.isFinite(value) && value > 0, 'BAD_BUDGET')
    out[k] = value
  }
  return out
}

export interface NormalizedAuthorization {
  capabilities: string[]
  denyToolTags: string[]
  scope: string
  allowExternalActions: boolean
  allowPurchase: boolean
  requiresExplicitConfirmation: boolean
}

export function normalizeAuthorization(auth: DraftAuthorization): NormalizedAuthorization {
  check(auth && typeof auth === 'object' && Array.isArray(auth.capabilities) && Array.isArray(auth.denyToolTags), 'SCOPE_MISMATCH')
  nonempty(auth.scope)
  for (const flag of [auth.allowExternalActions, auth.externalActionsAllowed, auth.allowPurchase, auth.requiresExplicitConfirmation]) {
    check(flag === undefined || typeof flag === 'boolean', 'SCOPE_MISMATCH')
  }
  if (auth.allowExternalActions !== undefined && auth.externalActionsAllowed !== undefined) {
    check(auth.allowExternalActions === auth.externalActionsAllowed, 'SCOPE_MISMATCH')
  }
  const externalExplicitlyDenied = auth.allowExternalActions === false || auth.externalActionsAllowed === false
  const externalExplicitlyAllowed = auth.allowExternalActions === true || auth.externalActionsAllowed === true
  if (externalExplicitlyDenied && auth.allowPurchase === true) {
    check(false, 'SCOPE_MISMATCH')
  }
  if (auth.denyToolTags.includes('purchase') && auth.allowPurchase === true) {
    check(false, 'SCOPE_MISMATCH')
  }
  if (auth.denyToolTags.includes('external_write') && externalExplicitlyAllowed) {
    check(false, 'SCOPE_MISMATCH')
  }
  return {
    capabilities: [...auth.capabilities],
    denyToolTags: [...auth.denyToolTags],
    scope: auth.scope,
    allowExternalActions: Boolean(auth.allowExternalActions ?? auth.externalActionsAllowed),
    allowPurchase: Boolean(auth.allowPurchase),
    requiresExplicitConfirmation: auth.requiresExplicitConfirmation ?? true,
  }
}

export function computeDeliverables(nodes: Task[]): DraftDeliverable[] {
  return nodes
    .filter(n => n.purpose === 'deliverable')
    .map(n => ({
      nodeId: n.id,
      title: n.title,
      purpose: 'deliverable' as const,
      kind: n.kind,
      ...(n.capability && { capability: n.capability }),
    }))
}

export function deliverablesMatch(provided: DraftDeliverable[], computed: DraftDeliverable[]): boolean {
  if (!Array.isArray(provided) || provided.length !== computed.length) return false
  const byId = new Map<string, DraftDeliverable>()
  for (const item of provided) {
    if (!item || typeof item !== 'object' || typeof item.nodeId !== 'string' || byId.has(item.nodeId)) {
      return false
    }
    byId.set(item.nodeId, item)
  }
  return computed.every(expected => isDeepStrictEqual(byId.get(expected.nodeId), expected))
}

const NON_CONFIRMABLE_STATUS: Partial<Record<DraftValidation['status'], true>> = {
  needs_repair: true,
  needs_clarification: true,
  needs_revision: true,
  unavailable: true,
  invalid: true,
}

const HARD_BLOCKED_VALIDATION_STATUS: Partial<Record<DraftValidation['status'], true>> = {
  needs_clarification: true,
  needs_revision: true,
  unavailable: true,
  invalid: true,
}

export function validateDraft(
  s: State,
  repairCount = s.validation?.repairCount ?? 0,
  options?: { fromRepair?: boolean; legacyMaterials?: boolean; changedMaterials?: DraftValidationMissing[] },
): DraftValidation {
  const missing: DraftValidationMissing[] = []
  for (const n of s.nodes) {
    if (n.kind === 'user' || n.kind === 'decision' || n.kind === 'signoff' || n.kind === 'observation') continue
    if (isCheck(n)) {
      if (n.purpose !== 'check') {
        missing.push({ nodeId: n.id, field: 'purpose', reason: '检查节点须明确标注 purpose=check' })
      }
      const parent = s.nodes.find(t => t.id === n.dependsOn[0])
      if (!parent || parent.purpose !== 'deliverable') {
        missing.push({ nodeId: n.id, field: 'dependsOn', reason: '检查节点须直接指向单个明确成品' })
      }
      continue
    }
    if (n.purpose === 'export') {
      const parent = s.nodes.find(t => t.id === n.dependsOn[0])
      if (n.dependsOn.length !== 1 || parent?.kind !== 'signoff') {
        missing.push({ nodeId: n.id, field: 'dependsOn', reason: '导出节点须引用已签收节点' })
      }
      continue
    }
    if (n.capability === 'web.search' || n.capability === 'browser.read' || n.toolId === 'web.search' || n.toolId === 'browser.read') {
      if (n.purpose === undefined) {
        missing.push({ nodeId: n.id, field: 'purpose', reason: '检索/网页步骤须标明 purpose=material' })
      }
      continue
    }
    if (n.purpose === undefined) {
      missing.push({ nodeId: n.id, field: 'purpose', reason: '需明确为成品(deliverable)或素材(material)' })
    }
  }

  // Non-repairable validation failures (unavailable / invalid / needs_revision / needs_clarification
  // or explicit canConfirm:false outside needs_repair) can NEVER be downgraded to needs_repair
  // or laundered via partial purpose patches.
  const prev = s.validation
  if (prev) {
    const hardBlocked =
      HARD_BLOCKED_VALIDATION_STATUS[prev.status] === true ||
      (prev.canConfirm === false && prev.status !== 'needs_repair')
    if (hardBlocked) {
      const mergedMissing = missing.length
        ? prev.missing?.length
          ? [
              ...structuredClone(prev.missing),
              ...missing.filter(m => !prev.missing!.some(pm => pm.nodeId === m.nodeId && pm.field === m.field)),
            ]
          : missing
        : prev.missing
          ? structuredClone(prev.missing)
          : undefined
      return {
        ...structuredClone(prev),
        status: NON_CONFIRMABLE_STATUS[prev.status] === true ? prev.status : 'invalid',
        repairCount,
        canConfirm: false,
        ...(mergedMissing?.length && { missing: mergedMissing }),
      }
    }
  }

  const materialMissing = options?.legacyMaterials && !hasBindings(s) ? [] :
    [...options?.changedMaterials ?? [], ...materialIssues(s)]
  if (materialMissing.length) {
    return {
      status: 'needs_clarification', repairCount, canConfirm: false, missing: [...materialMissing, ...missing],
      message: '请核对每个步骤使用的材料和原件摘要，确认后再开始',
      question: '哪些步骤可以直接读取哪些原件？',
    }
  }
  if (missing.length) {
    return {
      status: 'needs_repair',
      repairCount,
      message: '存在未标明用途或关联的步骤，确认前须补齐并重新校验',
      missing,
      canConfirm: false,
    }
  }
  const deliverables = computeDeliverables(s.nodes)
  if (s.mode === 'delivery' && deliverables.length === 0) {
    return {
      status: 'needs_clarification',
      repairCount,
      message: '交付型计划缺少明确成品，请确认交付范围后再开始',
      question: '本次最终需要签收交付哪些文件？',
      choices: ['补充明确成品步骤', '改为无需交付文件的计划'],
      canConfirm: false,
    }
  }
  if (prev?.status === 'needs_repair' && options?.fromRepair !== true) {
    return {
      ...structuredClone(prev),
      status: 'needs_repair',
      repairCount,
      canConfirm: false,
    }
  }
  // Preserve planner-provided 'repaired' status when validation passes with canConfirm:true.
  if (prev?.status === 'repaired' && prev.canConfirm === true && options?.fromRepair !== true) {
    return {
      ...structuredClone(prev),
      status: 'repaired',
      repairCount,
      canConfirm: true,
    }
  }
  return {
    status: 'valid',
    repairCount,
    message: deliverables.length
      ? `校验通过，已锁定 ${deliverables.length} 件成品与授权范围，可确认并开始`
      : '校验通过，无需文件交付，可确认并开始',
    canConfirm: true,
  }
}
export function nonempty(value: unknown): asserts value is string {
  check(typeof value === 'string' && value.trim(), 'REQUIRED')
}
export function time(value: string) {
  const ms = Date.parse(value)
  check(/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(ms), 'BAD_TIME')
  return ms
}
export function strategy(s: Strategy) {
  check(policies.includes(s.policy), 'BAD_POLICY')
  nonempty(s.why)
  nonempty(s.gate)
}
export function task(s: State, id: string): Task {
  const n = s.nodes.find(n => n.id === id)
  check(n, 'UNKNOWN_NODE')
  return n
}
export function affected(s: State, ids: string[]) {
  const set = new Set(ids)
  // build() stores nodes in topological order.
  for (const n of s.nodes) if (n.dependsOn.some(id => set.has(id))) set.add(n.id)
  return [...set]
}
/** Planner discriminants must agree. Unknown or missing execution types cannot imply AI. */
function executionKind(n: NodeInput): Kind {
  const choices = n.choices ?? []
  check(Array.isArray(choices) && new Set(choices).size === choices.length, 'BAD_CHOICE')
  choices.forEach(nonempty)
  let mapped: Kind | undefined
  let type = n.type
  if (n.capability !== undefined) {
    const registry: Record<string, string> = {
      'ai.compose': 'ai', 'human.choose': 'decision', 'timer.delay': 'wait',
      'skill.compare': 'skill', 'tool.count': 'tool', 'program.unique': 'program',
      'verify.review': 'verify', 'web.search': 'tool', 'browser.read': 'tool',
    }
    check(typeof n.capability === 'string' && Object.hasOwn(registry, n.capability) && (type === undefined || type === registry[n.capability]), 'BAD_KIND')
    type = registry[n.capability]
    if (n.capability === 'human.choose') mapped = choices.length ? 'decision' : 'user'
    else if (n.capability === 'timer.delay') {
      check(Number.isSafeInteger(n.seconds) && n.seconds! > 0 && !n.until, 'BAD_WAIT')
      mapped = 'observation'
    } else if (n.capability === 'ai.compose') mapped = 'ai'
    else {
      check(!n.toolId || n.toolId === n.capability, 'BAD_TOOL')
      mapped = 'tool'
    }
  } else if (type !== undefined) {
    check(['ai', 'tool', 'user', 'decision', 'signoff', 'observation', 'wait'].includes(type), 'BAD_KIND')
    mapped = type === 'wait' ? 'observation' : type as Kind
  }
  check(n.kind === undefined || !mapped || n.kind === mapped, 'BAD_KIND')
  const kind = n.kind ?? mapped ?? (n.executor === 'script' ? 'tool' : n.executor)
  check(kind && kind !== 'staff' && ['ai', 'user', 'observation', 'decision', 'signoff', 'tool'].includes(kind), 'BAD_KIND')
  check(n.executor === undefined || n.executor === (kind === 'tool' ? 'script' : kind === 'ai' ? 'ai' : 'user'), 'BAD_EXECUTOR')
  check(!choices.length || kind === 'decision' || n.capability === 'browser.read', 'BAD_CHOICE')
  const worker = kind === 'ai' || kind === 'tool'
  if (n.capability === 'verify.review' || n.toolId === 'verify.review') {
    check(kind === 'tool' && (n.purpose === undefined ||
      (n.purpose === 'check' && n.capability === 'verify.review' && n.toolId === 'verify.review')), 'BAD_PURPOSE')
  } else {
    check(n.purpose === undefined || (worker && n.purpose === 'material') ||
      (worker && n.purpose === 'deliverable' && !isSource(n)) ||
      (kind === 'tool' && n.purpose === 'export'), 'BAD_PURPOSE')
  }
  if (n.seconds) check(kind === 'observation' && Number.isSafeInteger(n.seconds) && n.seconds > 0 && !n.until, 'BAD_WAIT')
  return kind
}

function isSource(n: NodeInput) {
  const capability = n.capability ?? n.toolId
  return capability === 'web.search' || capability === 'browser.read'
}

export function isCheck(n: Task) {
  // Older events omitted purpose. Tool IDs are normalized and checked at build time.
  return n.kind === 'tool' && n.toolId === 'verify.review'
}

export function canDeliver(n: Task) {
  return (n.kind === 'ai' || n.kind === 'tool') && !isCheck(n) && !isSource(n) &&
    (n.purpose === undefined || n.purpose === 'deliverable')
}

/** A review log is evidence about one document, never a replacement for that document. */
export function signoffTargets(parents: Task[]) {
  check(parents.length && parents.every(n => canDeliver(n) || isCheck(n)), 'MISSING_DELIVERABLE')
  return [...new Set(parents.map(n => isCheck(n) ? n.dependsOn[0]! : n.id))]
}

/** A gate also depends on dedicated reviews of its deliverables, including
 * parallel reviews that were not written as direct edges in the draft. */
export function requiredInputs(s: State, n: Task, excluded?: ReadonlySet<string>) {
  const deps = n.dependsOn.filter(id => !excluded?.has(id))
  if (n.kind !== 'signoff' || s.ruleVersion !== 'hive-v1' || !deps.length) return deps
  const targets = new Set(signoffTargets(deps.map(id => task(s, id))))
  for (const review of s.nodes) {
    if (isCheck(review) && targets.has(review.dependsOn[0]!) && !excluded?.has(review.id) &&
        !deps.includes(review.id)) deps.push(review.id)
  }
  return deps
}

export function build(p: PlanInput, tools: Tool[], at: string, trustedRuleVersion?: TrustedLegacyRuleVersion,
  prior?: State, legacyMaterials = false): State {
  rejectForgedSource(p)
  for (const field of [p.id, p.name, p.goal, p.success, ...p.contextFiles ?? []]) nonempty(field)
  check(p.mode === undefined || ['delivery', 'outcome', 'explore', 'practice'].includes(p.mode), 'BAD_MODE')
  check(Array.isArray(p.nodes) && p.nodes.length, 'EMPTY_GRAPH')
  const v1 = isHiveV1(p)
  if (trustedRuleVersion !== undefined) {
    check(!v1, 'FORBIDDEN_SOURCE')
  }
  if (p.startAt !== undefined) nonempty(p.startAt)
  if (p.endAt !== undefined) nonempty(p.endAt)
  if (p.deadline !== undefined) nonempty(p.deadline)
  const scopes = p.scopes ?? [{ id: 'main', title: p.name }]
  check(scopes.length >= 1 && scopes.length <= 5 && new Set(scopes.map(s => s.id)).size === scopes.length, 'SCOPE_COUNT')
  for (const scope of scopes) { nonempty(scope.id); nonempty(scope.title) }
  if (p.maxWaitDays !== undefined) check(Number.isFinite(p.maxWaitDays) && p.maxWaitDays > 0, 'BAD_WAIT')
  const denied = p.denyToolTags ?? []
  const normalizedBudget = normalizeBudget(p.budget)
  let authDenied: string[] = []
  if (p.authorization !== undefined) {
    const normAuth = normalizeAuthorization(p.authorization)
    authDenied = normAuth.denyToolTags
    if (denied.includes('purchase') && normAuth.allowPurchase) check(false, 'REDLINE_RELAXED')
    if (denied.includes('external_write') && normAuth.allowExternalActions) check(false, 'REDLINE_RELAXED')
  }

  const byId = new Map(p.nodes.map(n => [n.id, n]))
  check(byId.size === p.nodes.length, 'DUPLICATE_NODE')
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const nodes: Task[] = []
  const claimed = new Set<string>()
  function visit(id: string) {
    if (visited.has(id)) return
    check(!visiting.has(id), 'CYCLE')
    visiting.add(id)
    const n = byId.get(id)
    check(n, 'UNKNOWN_NODE')
    nonempty(id)
    nonempty(n.title)
    strategy(n)
    check(n.status === undefined || n.status === 'planned', 'NOT_PENDING')
    check(Array.isArray(n.dependsOn) && new Set(n.dependsOn).size === n.dependsOn.length, 'BAD_DEPS')
    n.dependsOn.forEach(visit)
    const scopeId = n.scopeId ?? scopes[0]!.id
    check(scopes.some(s => s.id === scopeId), 'UNKNOWN_SCOPE')
    check(n.executor !== 'staff', 'STAFF_UNSUPPORTED')
    const kind = executionKind(n)
    if (kind === 'signoff') {
      const targets = signoffTargets(n.dependsOn.map(id => nodes.find(t => t.id === id)!))
      for (const target of targets) {
        check(!claimed.has(target), 'DUPLICATE_SIGNOFF')
        claimed.add(target)
      }
    }
    if (n.purpose === 'export') {
      check(n.dependsOn.length === 1 && nodes.some(t => t.id === n.dependsOn[0] && t.kind === 'signoff'), 'BAD_EXPORT')
    }
    const modelTier = n.modelTier ?? 'medium'
    check(['cheap', 'medium', 'strong'].includes(modelTier), 'BAD_TIER')
    // Preserve explicit per-node limits. A configured larger trial allowance
    // must not unexpectedly trip the implicit legacy three-round guard.
    const maxRounds = n.maxRounds ?? (v1 && p.autoCorrectionLimit !== undefined
      ? Math.max(3, Math.min(Number.MAX_SAFE_INTEGER, correctionLimit(p.autoCorrectionLimit) + 1)) : 3)
    check(Number.isInteger(maxRounds) && maxRounds > 0, 'BAD_ROUNDS')
    const tags = n.denyToolTags ?? [...new Set([...denied, ...authDenied])]
    check(denied.every(tag => tags.includes(tag)), 'REDLINE_RELAXED')
    if (n.denyToolTags !== undefined && authDenied.length) {
      check(authDenied.every(tag => tags.includes(tag)), 'REDLINE_RELAXED')
    }
    const toolId = n.toolId ?? (kind === 'tool' ? n.capability : undefined)
    if (toolId === 'verify.review') {
      const source = nodes.find(t => t.id === n.dependsOn[0])
      check(n.dependsOn.length === 1 && source && canDeliver(source) &&
        (source.purpose === 'deliverable' || n.purpose === undefined), 'BAD_CHECK_TARGET')
    }
    const tool = kind === 'tool' ? tools.find(t => t.id === toolId) : undefined
    if (kind === 'tool') {
      check(tool, 'UNKNOWN_TOOL')
      check(!tool.tags.some(t => tags.includes(t)), 'DENIED_TOOL')
    } else check(n.toolId === undefined, 'BAD_TOOL')
    // Earlier writers persisted the raw command, including unknown properties.
    // The original graph and approval did not include any of those references.
    const materialRefs = legacyMaterials ? undefined : n.materialRefs
    if (materialRefs != null) {
      check(v1 && Array.isArray(materialRefs) && materialRefs.every(r =>
        r && typeof r.id === 'string' && typeof r.sha256 === 'string' &&
        Object.keys(r).every(k => k === 'id' || k === 'sha256')), 'BAD_MATERIAL_REF')
    }
    const sources = n.researchEvidenceNodeIds
    if (sources != null) {
      check(Array.isArray(sources), 'BAD_RESEARCH_SOURCE')
      if (sources.length) {
        check(v1 && kind === 'decision' && n.capability === 'human.choose' && n.choices?.length &&
          new Set(sources).size === sources.length, 'BAD_RESEARCH_SOURCE')
        const ancestors = new Set(n.dependsOn)
        for (const dep of ancestors) {
          for (const parent of byId.get(dep)!.dependsOn) ancestors.add(parent)
        }
        for (const ref of sources) {
          const source = nodes.find(t => t.id === ref)
          check(ancestors.has(ref) && source?.purpose === 'material' &&
            (source.kind === 'ai' || source.kind === 'tool'), 'BAD_RESEARCH_SOURCE')
        }
      }
    }
    if (n.until !== undefined) time(n.until)
    const locks = n.locks ?? []
    check(locks.every(l => /^(read|write):.+/.test(l)), 'BAD_LOCK')
    if (n.minutes !== undefined) check(Number.isSafeInteger(n.minutes) && n.minutes > 0, 'BAD_TIME')
    if (n.decision !== undefined) {
      check(kind === 'decision', 'BAD_DECISION')
      validateDecisionSpec(n.decision)
    }
    if (n.exclusiveForOptionId !== undefined) nonempty(n.exclusiveForOptionId)
    if (n.exclusiveDecisionNodeId !== undefined) nonempty(n.exclusiveDecisionNodeId)
    const hasExclusiveMeta =
      n.optionExclusive === true || n.exclusiveForOptionId !== undefined || n.exclusiveDecisionNodeId !== undefined
    if (n.optionExclusive === false && (n.exclusiveForOptionId !== undefined || n.exclusiveDecisionNodeId !== undefined)) {
      check(false, 'SCOPE_MISMATCH')
    }
    if (hasExclusiveMeta && n.reusable === true) {
      check(false, 'SCOPE_MISMATCH')
    }
    if (n.authorizationKind !== undefined) {
      check(n.authorizationKind === 'external_action' || n.authorizationKind === 'purchase', 'SCOPE_MISMATCH')
      check(n.requiresExplicitAuthorization !== false, 'SCOPE_MISMATCH')
    }
    const requiresExplicitAuth = n.requiresExplicitAuthorization ?? (n.authorizationKind !== undefined ? true : undefined)
    if (requiresExplicitAuth === true && n.reusable === true) {
      check(false, 'SCOPE_MISMATCH')
    }
    const instruction = n.instruction ?? n.title
    nonempty(instruction)
    nodes.push({
      id, title: n.title, scopeId, policy: n.policy, why: n.why, gate: n.gate, kind, instruction,
      dependsOn: n.dependsOn, locks, modelTier, maxRounds, denyToolTags: tags,
      ...(n.capability && { capability: n.capability }), ...(n.type && { type: n.type }),
      ...(n.choices && { choices: n.choices }), ...(n.seconds && { seconds: n.seconds }),
      ...(n.minutes !== undefined && { minutes: n.minutes }),
      ...(n.purpose && { purpose: n.purpose }), ...(toolId && { toolId }), ...(n.until && { until: n.until }),
      ...(n.reusable !== undefined && { reusable: n.reusable }),
      ...(n.optionExclusive !== undefined && { optionExclusive: n.optionExclusive }),
      ...(n.exclusiveForOptionId !== undefined && { exclusiveForOptionId: n.exclusiveForOptionId }),
      ...(n.exclusiveDecisionNodeId !== undefined && { exclusiveDecisionNodeId: n.exclusiveDecisionNodeId }),
      ...(requiresExplicitAuth !== undefined && { requiresExplicitAuthorization: requiresExplicitAuth }),
      ...(n.authorizationKind !== undefined && { authorizationKind: n.authorizationKind }),
      ...(n.requireUserDecision !== undefined && { requireUserDecision: n.requireUserDecision }),
      ...(n.decision && { decision: structuredClone(n.decision) }),
      ...(sources?.length && { researchEvidenceNodeIds: [...sources] }),
      ...(materialRefs != null && { materialRefs: materialRefs.map(({ id, sha256 }) => ({ id, sha256 })) }),
      ...(v1 && tool && { toolTags: [...tool.tags] }),
      phase: 'pending', version: 1, rounds: 0, runs: [], outputs: [],
    })
    visiting.delete(id)
    visited.add(id)
  }
  p.nodes.forEach(n => visit(n.id))
  for (const n of nodes) {
    if (n.exclusiveDecisionNodeId !== undefined) {
      const target = nodes.find(t => t.id === n.exclusiveDecisionNodeId)
      check(target && target.kind === 'decision', 'BAD_DECISION')
    }
  }
  const computedDeliverables = computeDeliverables(nodes)
  if (p.deliverables !== undefined) {
    check(deliverablesMatch(p.deliverables, computedDeliverables), 'SCOPE_MISMATCH')
  }
  const state: State = {
    id: p.id, name: p.name, goal: p.goal, success: p.success, nodes, scopes, denyToolTags: denied,
    ...(p.mode && { mode: p.mode }),
    contextFiles: p.contextFiles ?? [], maxWaitDays: p.maxWaitDays ?? 30, budget: normalizedBudget, stage: 'draft', revision: 0,
    cards: [], issued: 0, usage: { tokens: 0, usd: 0, activeMinutes: 0 }, signed: [], updatedAt: at,
    ...(p.startAt !== undefined && { startAt: p.startAt }),
    ...(p.endAt !== undefined && { endAt: p.endAt }),
    ...(p.deadline !== undefined && { deadline: p.deadline }),
    ...(p.fromPlanId !== undefined && { fromPlanId: p.fromPlanId }),
    ...(p.fromRevision !== undefined && { fromRevision: p.fromRevision }),
    ...(p.fromSummary && { fromSummary: structuredClone(p.fromSummary) }),
    ...(p.authorization && { authorization: structuredClone(p.authorization) }),
    ...(p.materials && { materials: structuredClone(p.materials) }),
    ...(p.hardConstraints && { hardConstraints: structuredClone(p.hardConstraints) }),
    ...(p.preferences && { preferences: structuredClone(p.preferences) }),
    ...(trustedRuleVersion !== undefined && {
      origin: 'history' as const,
      ruleVersion: trustedRuleVersion,
    }),
    ...(v1 && {
      ...(p.autoCorrectionLimit !== undefined && { autoCorrectionLimit: correctionLimit(p.autoCorrectionLimit), corrections: [] }),
      draftId: p.draftId ?? p.id,
      draftRevision: p.draftRevision ?? 1,
      origin: p.origin ?? 'new',
      ruleVersion: 'hive-v1' as const,
      planningCalls: p.planningCalls ?? 1,
      executionCount: 0,
      waitMinutes: 0,
      deliverables: computeDeliverables(nodes),
      ...(p.validation && { validation: structuredClone(p.validation) }),
    }),
  }
  if (v1) {
    const omitted = new Set(p.nodes.filter(n => n.materialRefs === undefined).map(n => n.id))
    const changedMaterials = prior && !legacyMaterials ? inheritRefs(prior, state, omitted) : []
    state.validation = validateDraft(state, p.validation?.repairCount ?? 0, { legacyMaterials, changedMaterials })
    state.deliverables = computeDeliverables(state.nodes)
  }
  return state
}

export function paused(s: State, n: Task) {
  // An active run keeps its receipt channel. Holding its branch blocks
  // future scheduling, not collection and verification of the current run.
  const held = n.phase !== 'running' && n.phase !== 'submitted' && !!correctionHold(s, n.id)
  return held || n.phase === 'unresolved' || !!n.manual || (s.stage === 'tripped' && n.phase !== 'done') ||
    (!!s.proposal?.affected.includes(n.id) && !s.proposal.saving.includes(n.id))
}

function conflicts(a: Task, b: Task) {
  return a.locks?.some(x => b.locks?.some(y =>
    x.slice(x.indexOf(':')) === y.slice(y.indexOf(':')) && (x.startsWith('write:') || y.startsWith('write:'))))
}

const PURCHASE_HINT_RE = /\b(purchase|buy|pay|order|checkout)\b|购买|采购|下单|付款|付费/i

export function isOptionExclusiveNode(n: Task): boolean {
  return Boolean(n.optionExclusive || n.exclusiveForOptionId !== undefined || n.exclusiveDecisionNodeId !== undefined)
}

export function resolveGoverningDecision(s: State, n: Task): Task | undefined {
  const decisions = s.nodes.filter(x => x.kind === 'decision')
  if (n.exclusiveDecisionNodeId) {
    return decisions.find(d => d.id === n.exclusiveDecisionNodeId)
  }
  const upstream = new Set<string>()
  const queue = [...n.dependsOn]
  while (queue.length) {
    const dep = queue.pop()!
    if (upstream.has(dep)) continue
    upstream.add(dep)
    const depNode = s.nodes.find(x => x.id === dep)
    if (depNode && depNode.kind !== 'decision') queue.push(...depNode.dependsOn)
  }
  const upstreamDecisions = decisions.filter(d => upstream.has(d.id))
  if (upstreamDecisions.length === 1) return upstreamDecisions[0]
  if (upstreamDecisions.length === 0 && decisions.length === 1) return decisions[0]
  return undefined
}

export function resolvedSelectedOptionId(target: Task): string | undefined {
  if (target.phase !== 'done') return undefined
  if (target.decisionRecord) {
    return target.decisionRecord.selectedOptionId ?? target.decisionRecord.recommendedOptionId
  }
  if (!target.answer) return undefined
  if (target.decision?.options?.length) {
    const trimmed = target.answer.trim()
    const matched = target.decision.options.find(o => o.id === trimmed || o.label === trimmed || o.note === trimmed)
    return matched?.id
  }
  return target.answer
}

export type OptionExclusiveState =
  | 'not_exclusive'
  | 'unowned'
  | 'pending_decision'
  | 'unknown_selection'
  | 'selected'
  | 'unselected'

export interface ExclusiveBranchMap {
  unselectedIds: Set<string>
  states: Map<string, OptionExclusiveState>
}

/** A join is skipped only when all of its inputs are skipped. A selector can
 * also govern a node without being listed as a data dependency. Propagate
 * exclusion over both kinds of edge, including nested decisions. */
export function computeExclusiveBranches(s: State): ExclusiveBranchMap {
  return branchesFor(s)
}

function branchesFor(s: State, changes?: ReadonlyMap<string, string | undefined>): ExclusiveBranchMap {
  const unselectedIds = new Set<string>()
  const states = new Map<string, OptionExclusiveState>()
  const dependents = new Map<string, Task[]>()
  const owned = new Map<string, Task[]>()
  const remaining = new Map<string, number>()
  const add = (index: Map<string, Task[]>, key: string, n: Task) => {
    const list = index.get(key) ?? []
    list.push(n)
    index.set(key, list)
  }
  for (const n of s.nodes) {
    for (const id of n.dependsOn) add(dependents, id, n)
    remaining.set(n.id, n.dependsOn.length)
    let state: OptionExclusiveState = 'not_exclusive'
    if (isOptionExclusiveNode(n)) {
      const owner = resolveGoverningDecision(s, n)
      const opt = n.exclusiveForOptionId?.trim()
      if (owner) add(owned, owner.id, n)
      if (!owner || !opt) state = 'unowned'
      else if (owner.phase !== 'done' && !changes?.has(owner.id)) state = 'pending_decision'
      else {
        const winner = changes?.has(owner.id) ? changes.get(owner.id) : resolvedSelectedOptionId(owner)
        state = !winner ? 'unknown_selection' : winner === opt ? 'selected' : 'unselected'
      }
    }
    states.set(n.id, state)
    if (state === 'unselected') unselectedIds.add(n.id)
  }
  // Set iteration visits newly added ids once, independent of graph declaration order.
  for (const id of unselectedIds) {
    states.set(id, 'unselected')
    for (const child of owned.get(id) ?? []) unselectedIds.add(child.id)
    for (const child of dependents.get(id) ?? []) {
      const count = remaining.get(child.id)! - 1
      remaining.set(child.id, count)
      if (!count) unselectedIds.add(child.id)
    }
  }
  return { unselectedIds, states }
}

export function isUnselectedBranch(s: State, n: Task): boolean {
  return computeExclusiveBranches(s).unselectedIds.has(n.id)
}

/**
 * Returns all nodes affected when a decision changes: both `dependsOn` descendants and
 * any option-exclusive nodes governed by `rootId` (via `exclusiveDecisionNodeId` or
 * single-decision implicit binding) plus their transitive downstream.
 */
export function decisionAffected(s: State, rootId: string, excluded?: ReadonlySet<string>): string[] {
  if (excluded?.has(rootId)) return []
  const scope = new Set([rootId])
  const children = new Map<string, string[]>()
  for (const n of s.nodes) {
    const owner = isOptionExclusiveNode(n) ? resolveGoverningDecision(s, n) : undefined
    const deps = requiredInputs(s, n, excluded)
    if (owner) deps.push(owner.id)
    for (const dep of deps) {
      const ids = children.get(dep) ?? []
      ids.push(n.id)
      children.set(dep, ids)
    }
  }
  for (const id of scope) {
    for (const child of children.get(id) ?? []) if (!excluded?.has(child)) scope.add(child)
  }
  return [...scope]
}

/** Invalidate both the path that loses its input and the path that gains it.
 * Decisions reached by this change have to be evaluated again, so their old
 * winners cannot mask a potentially active edge at a downstream join. */
export function decisionChangeScope(s: State, rootId: string, next: string | undefined, held?: ReadonlySet<string>) {
  const reachable = (excluded: Set<string>) => {
    if (held) for (const id of held) excluded.add(id)
    return decisionAffected(s, rootId, excluded)
  }
  const affected = new Set(reachable(computeExclusiveBranches(s).unselectedIds))
  const changes = new Map([[rootId, next]])
  for (;;) {
    const { unselectedIds } = branchesFor(s, changes)
    for (const id of reachable(unselectedIds)) affected.add(id)
    const count = changes.size
    for (const n of s.nodes) {
      if (n.kind === 'decision' && n.id !== rootId && affected.has(n.id)) changes.set(n.id, undefined)
    }
    if (count === changes.size) return affected
  }
}

export function isExternalAction(n: Task): boolean {
  return n.purpose === 'export' || !!n.requiresExplicitAuthorization || n.authorizationKind !== undefined ||
    !!n.toolTags?.some(tag => tag === 'purchase' || tag === 'external_write')
}

export function assertReplayable(s: State, n: Task) {
  check(s.ruleVersion !== 'hive-v1' || !isExternalAction(n) || !n.runs.length, 'EXTERNAL_ACTION')
}

export function hasExplicitExternalAuth(s: State, n: Task): boolean {
  const auth = s.authorization
  if (s.ruleVersion === 'hive-v1') {
    const capability = n.kind === 'tool' ? n.toolId : n.kind === 'ai' ? (n.capability ?? 'ai.compose') : undefined
    if (capability && auth && !auth.capabilities.includes(capability)) return false
    if (n.kind === 'tool' && !auth) return false
    // Neither the planner's reusable flag nor its action label grants tool authority.
    if (n.toolTags?.includes('purchase') && auth?.allowPurchase !== true) return false
    if (n.toolTags?.includes('external_write') &&
      auth?.allowExternalActions !== true && auth?.externalActionsAllowed !== true) return false
  }
  if (!n.requiresExplicitAuthorization && n.authorizationKind === undefined) return true
  if (!auth) return false
  let norm: NormalizedAuthorization
  try {
    norm = normalizeAuthorization(auth)
  } catch {
    return false
  }
  const effectiveDenied = new Set<string>([
    ...(s.denyToolTags ?? []),
    ...norm.denyToolTags,
    ...(n.denyToolTags ?? []),
  ])
  const registeredPurchase = n.toolTags?.includes('purchase')
  const registeredExternal = n.toolTags?.includes('external_write')
  if (s.ruleVersion === 'hive-v1' && !n.authorizationKind && !registeredPurchase && !registeredExternal) return false
  const isPurchase = n.authorizationKind === 'purchase' ||
    (n.authorizationKind === undefined && (registeredPurchase ||
      (s.ruleVersion !== 'hive-v1' && PURCHASE_HINT_RE.test(`${n.id} ${n.title} ${n.instruction} ${n.toolId ?? ''}`))))
  if (isPurchase) {
    return norm.allowPurchase === true && !effectiveDenied.has('purchase')
  }
  return norm.allowExternalActions === true && !effectiveDenied.has('external_write')
}

/** Independent of wall clock. Tick before dispatch for deadlines and active budgets. */
export function schedule(s: State): string[] {
  return dispatchCandidates(s, false)
}

export function dispatchCandidates(s: State, legacyMaterials: boolean): string[] {
  if (s.stage !== 'active') return []
  if ((!legacyMaterials || hasBindings(s)) && !materialScopeApproved(s)) return []
  const busy = s.nodes.filter(n => n.phase === 'running')
  const waitingDecisionNodes = s.nodes.filter(
    n => n.kind === 'decision' && !correctionHold(s, n.id) && (n.phase === 'waiting_human' || n.phase === 'waiting_external'),
  )
  const hasWaitingDecision = waitingDecisionNodes.length > 0
  const strictDecisionGating =
    hasWaitingDecision && (s.ruleVersion === 'hive-v1' || waitingDecisionNodes.some(n => n.decision !== undefined))
  const branches = computeExclusiveBranches(s)
  const selected: string[] = []
  for (const n of s.nodes) {
    if (busy.length >= 3) break
    if (n.kind !== 'ai' && n.kind !== 'tool') continue
    if (n.phase !== 'ready' && n.phase !== 'needs_rework') continue
    if (paused(s, n) || (s.cards.length >= 5 && n.kind !== 'tool')) continue
    if (branches.unselectedIds.has(n.id)) continue
    if (s.ruleVersion === 'hive-v1' && n.dependsOn.some(id =>
      !branches.unselectedIds.has(id) && task(s, id).phase !== 'done')) continue
    // Option-exclusive actions never start during an unresolved decision or for a mismatched/unknown option,
    // and preference selection alone never grants external purchase/submission authorization.
    if (isOptionExclusiveNode(n)) {
      if (hasWaitingDecision) continue
      if (branches.states.get(n.id) !== 'selected') continue
    }
    if (!hasExplicitExternalAuth(s, n)) continue
    if (s.ruleVersion === 'hive-v1' && isExternalAction(n) && n.runs.length &&
      n.retryOfRunId !== n.runs.at(-1)!.id) continue
    if (hasWaitingDecision && n.reusable === false) continue
    // Strictly allow only explicitly marked reusable=true tasks while a decision is waiting.
    if (strictDecisionGating && (n.reusable !== true ||
      n.toolTags?.some(t => t === 'purchase' || t === 'external_write'))) continue
    if (busy.some(b => conflicts(n, b))) continue
    selected.push(n.id)
    busy.push(n)
  }
  return selected
}
