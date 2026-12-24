import { originalsFor, hasUnscopedFiles } from './materials.js'
import { isDeepStrictEqual } from 'node:util'
import {
  toProgress,
  type Draft,
  type PriorDecisionRef,
  type DraftMaterial,
} from '../adapters/planner/planner.js'
import type { PlanInput, ManifestItem, HardConstraint } from '../core/src/progress/index.js'
import { check } from './store.js'

export const enabled = new Set(['ai.compose', 'human.choose', 'human.signoff', 'verify.review'])

export const normalizedBudget = (value: PlanInput['budget'] | Draft['budget']) =>
  Object.fromEntries(Object.entries(value ?? {}).filter(([, v]) => v != null))

export function draftConstraints(draft: Draft): HardConstraint[] {
  const input = (draft as Draft & { hardConstraints?: HardConstraint[] }).hardConstraints
  if (input === undefined) return []
  const scalar = (x: unknown) =>
    typeof x === 'boolean' || Number.isFinite(x) || (typeof x === 'string' && x.trim().length > 0)
  check(
    Array.isArray(input) &&
      input.every(
        (c) =>
          c &&
          typeof c === 'object' &&
          Object.keys(c).length === 5 &&
          [c.id, c.field, c.label].every((s) => typeof s === 'string' && s.trim()) &&
          (c.operator === 'eq'
            ? scalar(c.value)
            : c.operator === 'gte' || c.operator === 'lte'
              ? Number.isFinite(c.value)
              : (c.operator === 'in' || c.operator === 'not_in') &&
                Array.isArray(c.value) &&
                c.value.length > 0 &&
                c.value.every(scalar)),
      ) &&
      new Set(input.map((c) => c.id)).size === input.length,
    'INCOMPLETE_TO_PROGRESS',
  )
  return input
}

export function verifyConstraintSource(draft: Draft, original: string, previous?: Draft) {
  // Active restrictions must remain traceable to a user utterance, including zero-valued thresholds.
  for (const c of draftConstraints(draft)) {
    check(
      original.includes(c.label) ||
        (previous && !('hardConstraints' in previous) && previous.sourceGoal.includes(c.label)) ||
        (previous && draftConstraints(previous).some((old) => isDeepStrictEqual(old, c))),
      'CONSTRAINT_SOURCE_MISMATCH',
    )
  }
}

/**
 * Validates that toProgress(draft) directly emitted complete Hive v1 semantics
 * without host-side backfilling or masking dropped planner fields.
 */
export function verifyProgressPlan(plan: PlanInput, d: Draft): PlanInput {
  return comparePlan(plan, d, true)
}

// A previously saved draft is part of the revision stream even when it
// could not be approved. Only the final revision may enter graph().
export function historicalDraft(d: Draft): PlanInput {
  if (d.validation?.canConfirm === true) return graph(d)
  check(d.validation?.canConfirm === false, 'INVALID_DRAFT_HISTORY')
  return comparePlan(toProgress(d) as PlanInput, d, false)
}

function comparePlan(plan: PlanInput, d: Draft, canConfirm: boolean): PlanInput {
  const equal = (left: unknown, right: unknown) =>
    isDeepStrictEqual(JSON.parse(JSON.stringify([left])), JSON.parse(JSON.stringify([right])))
  const auth = (
    value:
      | (NonNullable<PlanInput['authorization']> & {
          externalActionsAllowed?: boolean
          requiresExplicitConfirmation?: boolean
        })
      | undefined,
  ) => {
    check(
      value &&
        Array.isArray(value.capabilities) &&
        Array.isArray(value.denyToolTags) &&
        typeof value.scope === 'string' &&
        value.scope.trim() &&
        [value.externalActionsAllowed, value.allowExternalActions, value.allowPurchase].every(
          (v) => v === undefined || typeof v === 'boolean',
        ) &&
        (value.externalActionsAllowed === undefined ||
          value.allowExternalActions === undefined ||
          value.allowExternalActions === value.externalActionsAllowed) &&
        value.requiresExplicitConfirmation !== false,
      'INCOMPLETE_TO_PROGRESS',
    )
    return {
      capabilities: value.capabilities,
      denyToolTags: value.denyToolTags,
      scope: value.scope,
      allowExternalActions: value.allowExternalActions ?? value.externalActionsAllowed ?? false,
      allowPurchase: value.allowPurchase ?? false,
      requiresExplicitConfirmation: value.requiresExplicitConfirmation ?? true,
    }
  }
  const materials = (items: PlanInput['materials'] | DraftMaterial[]) => {
    check(items === undefined || Array.isArray(items), 'INCOMPLETE_TO_PROGRESS')
    return (items ?? []).map((item) => {
      if (item.size === undefined) return item
      check(
        (typeof item.size === 'number' && Number.isSafeInteger(item.size) && item.size >= 0) ||
          (typeof item.size === 'string' && item.size.trim()),
        'INCOMPLETE_TO_PROGRESS',
      )
      return { ...item, size: String(item.size) }
    })
  }
  const summary = (
    value:
      | PlanInput['fromSummary']
      | Draft['fromSummary']
      | { priorDecisions: PriorDecisionRef[]; materials?: DraftMaterial[] },
  ) => (value === undefined ? undefined : { ...value, materials: materials(value.materials) })
  const prior = (d as Draft & { priorDecisions?: PriorDecisionRef[] }).priorDecisions
  const expectedSummary =
    d.fromSummary ??
    (prior?.length
      ? {
          priorDecisions: prior,
          inheritedApproval: false as const,
          decisions: prior.map((item) => ({
            nodeId: item.nodeId ?? item.question!,
            answer: item.answer,
            status: item.status,
          })),
        }
      : undefined)
  const fields = [
    'id',
    'name',
    'goal',
    'success',
    'mode',
    'origin',
    'fromPlanId',
    'fromRevision',
    'startAt',
    'endAt',
    'deadline',
    'deliverables',
    'planningCalls',
    'validation',
  ] as const
  check(
    (!('autoCorrectionLimit' in d) ||
      (Number.isSafeInteger(d.autoCorrectionLimit) &&
        Number(d.autoCorrectionLimit) >= 0 &&
        'autoCorrectionLimit' in plan &&
        plan.autoCorrectionLimit === d.autoCorrectionLimit)) &&
      d.ruleVersion === 'hive-v1' &&
      plan.ruleVersion === d.ruleVersion &&
      plan.draftId === d.id &&
      plan.draftRevision === d.revision &&
      d.validation?.canConfirm === canConfirm &&
      d.authorization?.capabilities?.length &&
      d.authorization.requiresExplicitConfirmation === true &&
      d.authorization.externalActionsAllowed === false &&
      plan.authorization?.allowExternalActions === false &&
      plan.authorization.allowPurchase === false &&
      Array.isArray(d.deliverables) &&
      fields.every((k) => equal(plan[k], d[k])) &&
      equal(auth(plan.authorization), auth(d.authorization)) &&
      equal(plan.hardConstraints === undefined ? [] : plan.hardConstraints, draftConstraints(d)) &&
      (!('hardConstraints' in d) || Array.isArray(plan.hardConstraints)) &&
      equal(summary(plan.fromSummary), summary(expectedSummary)) &&
      (!('priorDecisions' in plan) || equal(plan.priorDecisions, prior)) &&
      equal(materials(plan.materials), materials(d.materials)) &&
      equal(normalizedBudget(plan.budget), normalizedBudget(d.budget)) &&
      equal(plan.denyToolTags ?? [], d.authorization.denyToolTags ?? []) &&
      plan.nodes?.length === d.nodes.length &&
      plan.nodes.every((node, i) => {
        const original = d.nodes[i]!
        if (original.capability !== 'human.signoff' || node.capability !== undefined)
          return equal(node, original)
        const { capability: _mappedByKind, ...rest } = original
        return equal(node, rest)
      }),
    'INCOMPLETE_TO_PROGRESS',
  )
  return plan
}

export function graph(d: Draft): PlanInput {
  check(!hasUnscopedFiles(d), 'MATERIAL_SCOPE_REQUIRED')
  for (const n of d.nodes) {
    originalsFor(d, n.id)
    check(enabled.has(n.capability), '能力未接通')
    check(
      Array.isArray(n.choices) &&
        n.choices.length <= 3 &&
        n.choices.every((c) => typeof c === 'string' && c.trim() && c === c.trim() && c.length <= 8000) &&
        new Set(n.choices).size === n.choices.length,
      'INVALID_CHOICES',
    )
    const refs = (n as { researchEvidenceNodeIds?: unknown }).researchEvidenceNodeIds
    if (refs != null) {
      check(
        Array.isArray(refs) &&
          refs.every((id) => typeof id === 'string' && id.trim()) &&
          new Set(refs).size === refs.length,
        'INVALID_RESEARCH_SOURCE',
      )
      if (refs.length) {
        check(
          n.kind === 'decision' && n.capability === 'human.choose' && n.choices.length,
          'INVALID_RESEARCH_SOURCE',
        )
        const ancestors = new Set(n.dependsOn)
        for (const id of ancestors) {
          for (const parent of d.nodes.find((node) => node.id === id)?.dependsOn ?? []) ancestors.add(parent)
        }
        for (const id of refs) {
          const node = d.nodes.find((other) => other.id === id)
          check(
            id !== n.id &&
              ancestors.has(id) &&
              node?.purpose === 'material' &&
              ((node.kind === 'ai' && node.capability === 'ai.compose') || node.kind === 'tool'),
            'INVALID_RESEARCH_SOURCE',
          )
        }
      }
    }
    const expected = n.kind === 'ai' ? 'ai' : n.kind === 'tool' ? 'script' : 'user'
    check(n.executor === expected, 'INVALID_EXECUTOR')
    const parents = n.dependsOn.map((id) => d.nodes.find((parent) => parent.id === id))
    if (n.kind === 'tool') {
      check(
        n.capability === 'verify.review' &&
          n.toolId === 'verify.review' &&
          n.purpose === 'check' &&
          parents.length === 1 &&
          parents[0]?.capability === 'ai.compose' &&
          parents[0].purpose === 'deliverable',
        'BAD_CHECK_TARGET',
      )
    }
    if (n.kind === 'signoff')
      check(
        parents.length &&
          parents.every(
            (parent) =>
              (parent?.kind === 'ai' && parent.purpose === 'deliverable') ||
              parent?.capability === 'verify.review',
          ),
        '签收仅支持成品或关联检查',
      )
  }
  const plan = toProgress(d) as PlanInput
  return verifyProgressPlan(plan, d)
}

export function validatePreview(
  manifest: ManifestItem[] | undefined,
  previewed: unknown,
  read: (sha: string) => string,
) {
  check(
    manifest?.length && Array.isArray(previewed) && manifest.length === previewed.length,
    'PREVIEW_REQUIRED',
  )
  const paths = new Set<string>()
  for (const ref of manifest) {
    check(ref.path && !paths.has(ref.path), 'PATH_COLLISION')
    paths.add(ref.path)
    check(
      previewed.some((item) => isDeepStrictEqual(ref, item)),
      'PREVIEW_REQUIRED',
    )
    check(read(ref.sha256).trim(), 'MISSING_ARTIFACT')
  }
}
