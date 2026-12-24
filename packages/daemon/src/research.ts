import { verifyMaterialPacket, evidenceFiles } from './materials.js'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import * as planner from '../adapters/planner/planner.js'
import type { Draft, EvidenceBundle } from '../adapters/planner/planner.js'
import { supportsMeasurement } from '../adapters/planner/judgment.js'
import { computeExclusiveBranches, type PlanView, type Task } from '../core/src/progress/index.js'
import type { PlannerEngine } from './planning.js'
import { check, digest, type Approval, type Store } from './store.js'
import { draftConstraints } from './boundary.js'
import { dispatchAt } from './recovery.js'

type Research = Pick<EvidenceBundle, 'options' | 'priorities' | 'evidence'>
const parseResearchMaterial = (
  planner as typeof planner & {
    parseResearchMaterial?: (text: string) => Research
  }
).parseResearchMaterial
const sha = (body: string) => createHash('sha256').update(body).digest('hex')

export function parseComparison(text: string) {
  check(parseResearchMaterial, 'RESEARCH_PARSER_UNAVAILABLE')
  return parseResearchMaterial(text)
}

export function researchSources(node: object | undefined) {
  const refs = (node as { researchEvidenceNodeIds?: string[] } | undefined)?.researchEvidenceNodeIds
  return Array.isArray(refs) ? refs : []
}

// Model flags cannot establish provenance. Resolve the original bytes in the approved plan.
function cited(e: Research['evidence'][number], options: Research['options'], materials: Draft['materials']) {
  if (!e.source?.trim() || !e.summary?.trim()) return false
  const matches = materials.filter(
    (m) =>
      m.id === e.source || (m.content !== undefined && sha(m.content) === e.source) || m.sha256 === e.source,
  )
  if (matches.length !== 1) return false
  const m = matches[0]!
  if (
    m.verified === false ||
    !m.content ||
    (m.sha256 !== undefined && m.sha256 !== sha(m.content)) ||
    !m.content.includes(e.summary)
  )
    return false
  const option = options.find((o) => o.id === e.optionId)
  if (
    !option ||
    !e.summary.includes(option.label) ||
    options.some((o) => o.id !== option.id && e.summary.includes(o.label))
  )
    return false
  if (!e.metric || !e.definition || !supportsMeasurement(e, option.label)) return false
  const segment = e.summary.slice(e.summary.indexOf(e.metric) + e.metric.length).split(/[，,、；;。\n]/u)[0]!
  return segment.includes(e.definition) && e.summary.indexOf(option.label) < e.summary.indexOf(e.metric)
}

export function researchBundle(
  view: PlanView,
  node: Task,
  draft: Draft,
  approval: Approval,
  engine: PlannerEngine,
  store: Store,
  // An approved replacement can repair a missing initial comparison. Its identity
  // is always derived from the original verified upstream execution.
  context?: { supplement: true } | { activeVersion: string },
): EvidenceBundle {
  const spec = draft.nodes.find((n) => n.id === node.id)
  // Only the core's verified option selection can remove an approved source.
  // Never infer an inactive route from a missing artifact or an unfinished task.
  const { unselectedIds } = computeExclusiveBranches(view)
  const refs = researchSources(spec).filter((id) => !unselectedIds.has(id))
  const constraints = view.hardConstraints ?? []
  check(isDeepStrictEqual(constraints, draftConstraints(draft)), 'SCOPE_MISMATCH')
  check(
    refs.length &&
      node.kind === 'decision' &&
      spec?.kind === 'decision' &&
      spec.choices.length &&
      approval.approved === digest(draft) &&
      view.draftRevision === draft.revision &&
      isDeepStrictEqual(refs, researchSources(node)),
    'INVALID_RESEARCH_SOURCE',
  )
  const sources = []
  let comparison: Research | undefined
  for (const id of refs) {
    const source = view.nodes.find((n) => n.id === id)
    check(source?.phase === 'done' && source.current && source.purpose === 'material', 'MISSING_EVIDENCE')
    const run = source.current
    const output = source.outputs.find((o) => o.runId === run && o.version === source.version)
    const record = store.call(run)
    const actual = engine.snapshot(run)
    const packet = dispatchAt(store.progress.events(view.id), id, run)
    check(
      output?.check?.ok &&
        output.artifacts.length === 1 &&
        record &&
        actual?.state === 'ready' &&
        actual.artifact &&
        actual.planId === view.id &&
        actual.version === source.version &&
        actual.nodeId === id &&
        actual.runId === run &&
        actual.approvalHash === digest(approval) &&
        actual.packetHash === digest(packet) &&
        actual.packetHash === digest(record.packet) &&
        digest(record.snapshot) === digest(actual) &&
        record.binding.approved === approval.approved &&
        actual.artifact.sha256 === output.artifacts[0]!.sha256 &&
        actual.call.finishedAt &&
        'outputHash' in actual.call &&
        actual.call.outputHash === digest({ text: actual.artifact.text }),
      'SOURCE_MISMATCH',
    )
    const body = store.text(actual.artifact.sha256)
    check(body === actual.artifact.text && sha(body) === actual.artifact.sha256, 'SOURCE_MISMATCH')
    sources.push([id, source.version, run, actual.call.id, actual.artifact.sha256])
    const part = parseComparison(body)
    const originals = verifyMaterialPacket(view, draft, approval, packet)
    // A sibling source must never lend its authorization to this extraction.
    check(
      part.evidence.every((e) => cited(e, part.options, originals)),
      'MISSING_EVIDENCE',
    )
    if (!comparison) comparison = structuredClone(part)
    else {
      check(
        isDeepStrictEqual(comparison.options, part.options) &&
          isDeepStrictEqual(comparison.priorities, part.priorities),
        'EVIDENCE_CONFLICT',
      )
      comparison.evidence.push(...part.evidence)
    }
  }
  check(comparison, 'MISSING_EVIDENCE')
  const { options, priorities } = comparison
  const labels = options.map((o) => o.label)
  check(
    labels.length === spec.choices.length &&
      new Set(labels).size === labels.length &&
      spec.choices.every((choice) => labels.includes(choice)),
    'MISSING_EVIDENCE',
  )
  // A complete replacement can recover a missing comparison, but only with
  // the original verified execution identity and confirmed candidate set.
  const evidenceVersion = digest([approval.approved, node.id, sources])
  const replacing = context && ('supplement' in context || context.activeVersion !== evidenceVersion)
  const verified = replacing ? [] : verifyCitations(comparison, evidenceFiles(draft, view, node.id))
  if (!replacing) verifyConstraints(verified, options, draft)
  return {
    planId: view.id,
    nodeId: node.id,
    goal: draft.goal,
    options,
    priorities,
    evidence: verified,
    evidenceVersion,
    requireUserDecision: node.requireUserDecision === true,
    authorizedCapabilities: [...draft.authorization.capabilities],
    hardConstraints: constraints.map((c) => ({
      id: c.id,
      label: c.label,
      description: JSON.stringify(c),
      mustSatisfy: true,
      source: 'plan',
    })),
    knownPreferences: [],
  }
}

export function verifyConstraints(
  verified: Research['evidence'],
  options: Research['options'],
  draft: Draft,
) {
  const constraints = draftConstraints(draft)
  for (const c of constraints) {
    const rows = verified.filter((e) => e.metric === c.field)
    const unit = c.field === '到账天数' ? '天' : c.label.match(/(万元|元|天|小时|分钟|秒|人|件|%)$/)?.[0]
    check(
      rows.every(
        (e) =>
          e.definition?.trim() && (!unit || e.unit === unit) && (typeof e.value !== 'number' || e.value >= 0),
      ),
      'MISSING_EVIDENCE',
    )
    check(
      options.every((o) =>
        rows.some((e) => e.optionId === o.id && (typeof c.value !== 'number' || typeof e.value === 'number')),
      ),
      'MISSING_EVIDENCE',
    )
    check(new Set(rows.map((e) => JSON.stringify([e.unit, e.definition]))).size === 1, 'EVIDENCE_CONFLICT')
  }
}

export function verifyCitations(comparison: Research, materials: Draft['materials']) {
  check(
    comparison.evidence.length && comparison.options.length >= 2 && comparison.priorities.length,
    'MISSING_EVIDENCE',
  )
  const { options, evidence } = comparison
  const metrics = new Map<string, string>()
  const definitions = new Map<string, string>()
  const verified = evidence.map((e) => {
    check(cited(e, options, materials), 'MISSING_EVIDENCE')
    const definition = JSON.stringify([e.unit, e.definition])
    check(!definitions.has(e.metric!) || definitions.get(e.metric!) === definition, 'EVIDENCE_CONFLICT')
    definitions.set(e.metric!, definition)
    const key = JSON.stringify([e.optionId, e.metric])
    const value = JSON.stringify(e.value)
    check(!metrics.has(key) || metrics.get(key) === value, 'EVIDENCE_CONFLICT')
    metrics.set(key, value)
    return { ...e, verified: true, appliesToPlan: true }
  })
  check(new Set(evidence.map((e) => e.id)).size === evidence.length, 'EVIDENCE_CONFLICT')
  check(
    options.every((o) =>
      [...definitions.keys()].every((metric) => metrics.has(JSON.stringify([o.id, metric]))),
    ),
    'MISSING_EVIDENCE',
  )
  return verified
}

export function decisionState(view: PlanView, nodeId: string) {
  const node = view.nodes.find((n) => n.id === nodeId)
  check(node?.kind === 'decision', 'BAD_DECISION')
  const card = view.cards.find((c) => c.nodeId === nodeId && c.kind === 'decision')
  const current =
    node.phase === 'done'
      ? (node.decisionRecord ?? node.decision)
      : (card?.decision ?? node.decision ?? node.decisionRecord)
  const refs = new Set([...node.dependsOn, ...researchSources(node)])
  for (const id of refs) for (const dep of view.nodes.find((n) => n.id === id)?.dependsOn ?? []) refs.add(dep)
  const inputs = digest([
    node.version,
    node.decision,
    node.decisionRecord,
    node.requireUserDecision,
    node.answer,
    node.instruction,
    node.choices,
    card,
    view.preferences,
    view.hardConstraints,
    view.draftRevision,
    view.materials,
    view.authorization,
    view.budget,
    view.deadline,
    view.goal,
    view.proposal,
    view.nodes
      .filter((n) => refs.has(n.id))
      .map((n) => [n.id, n.phase, n.version, n.current, n.answer, n.outputs]),
  ])
  return { node, card, inputs, qv: current?.questionVersion, ev: current?.evidenceVersion }
}
