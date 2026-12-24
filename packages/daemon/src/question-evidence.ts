import { evidenceFiles } from './materials.js'
import { createHash } from 'node:crypto'
import type { Draft, EvidenceBundle } from '../adapters/planner/planner.js'
import type { PlanView } from '../core/src/progress/index.js'
import { check, digest, type Store } from './store.js'
import { decisionState, parseComparison, verifyCitations, verifyConstraints } from './research.js'

type Comparison = Pick<EvidenceBundle, 'priorities' | 'evidence' | 'options'>
type Binding = Comparison & { approval: string; cardId: string; cardVersion: number; nodeVersion: number }
type Active = ReturnType<typeof decisionState>
const missing = 'ORIGINAL_EVIDENCE_UNAVAILABLE'
const bodyDigest = (s: string) => createHash('sha256').update(s).digest('hex')
const pairs = (rows: { id: string; label: string }[]) =>
  rows.map((r) => JSON.stringify([r.id, r.label])).sort()
const consistent = (a: { id: string; label: string }[], b: { id: string; label: string }[]) =>
  digest(pairs(a)) === digest(pairs(b))

export function rememberIssuedQuestion(
  store: Store,
  view: PlanView,
  nodeId: string,
  facts: EvidenceBundle,
  event: string,
) {
  const state = decisionState(view, nodeId)
  const card = state.card
  if (!card?.decision || !state.qv || state.ev !== facts.evidenceVersion) return
  const { approval } = store.latest(view.id)
  check(approval && facts.planId === view.id && facts.nodeId === nodeId, missing)
  const binding: Binding = {
    approval: approval.approved,
    cardId: card.id,
    cardVersion: card.version,
    nodeVersion: state.node.version,
    evidence: facts.evidence,
    priorities: facts.priorities,
    options: facts.options,
  }
  store.rememberQuestion(view.id, nodeId, state.qv, state.ev, event, binding)
}

// This is deliberately a lookup by the old card and actual core event, never by
// the pending input. Old workspaces can reconstruct an unchanged original run.
export function previousComparison(
  store: Store,
  state: Active,
  draft: Draft,
  loadOriginal: () => EvidenceBundle,
) {
  const { card, node, ev, qv } = state
  check(
    card?.decision &&
      ev &&
      qv &&
      card.nodeId === node.id &&
      card.decision.evidenceVersion === ev &&
      card.decision.questionVersion === qv,
    missing,
  )
  const issued = store.progress
    .events(draft.id)
    .findLast(
      (e) =>
        e.actor === 'system' &&
        e.command.type === 'updateEvidence' &&
        e.command.nodeId === node.id &&
        e.command.decision.evidenceVersion === ev,
    )
  check(issued && issued.planId === draft.id && issued.command.type === 'updateEvidence', missing)
  const spec = issued.command.decision
  const saved = store.questionFacts(draft.id, node.id, qv, ev, issued.id) as Binding | undefined
  let facts: Comparison
  if (saved) {
    check(
      saved.approval === digest(draft) &&
        saved.cardId === card.id &&
        saved.cardVersion === card.version &&
        saved.nodeVersion === node.version,
      missing,
    )
    facts = parseComparison(JSON.stringify(saved))
  } else {
    const original = loadOriginal()
    check(
      original.planId === draft.id && original.nodeId === node.id && original.evidenceVersion === ev,
      missing,
    )
    facts = original
  }
  check(
    facts.priorities.length &&
      spec.prompt === card.decision.prompt &&
      consistent(facts.priorities, card.decision.profiles ?? []) &&
      consistent(facts.priorities, spec.profiles ?? []) &&
      spec.options.every((o) => facts.options.some((x) => x.id === o.id && x.label === o.label)),
    missing,
  )
  return {
    priorities: facts.priorities,
    options: facts.options,
    evidence: verifyCitations(facts, evidenceFiles(draft, store.progress.show(draft.id), node.id)),
  }
}

// A new document, a different presentation or a newer run alone does not
// change an observed value. Every original dimension and unit must still exist.
export function compareQuestion(original: Comparison, next: Comparison) {
  check(
    consistent(original.priorities, next.priorities) && consistent(original.options, next.options),
    'INCOMPLETE_COMPARISON',
  )
  let changed = false
  for (const old of original.evidence) {
    const fresh = next.evidence.find((e) => e.optionId === old.optionId && e.metric === old.metric)
    check(
      fresh &&
        fresh.unit === old.unit &&
        fresh.definition === old.definition &&
        typeof fresh.value === typeof old.value,
      'INCOMPLETE_COMPARISON',
    )
    if (fresh.value !== old.value) changed = true
  }
  check(changed, 'UNCHANGED_FACTS')
  for (const lens of original.priorities) {
    const fresh = next.priorities.find((p) => p.id === lens.id)
    check(fresh?.description === lens.description, 'INCOMPLETE_COMPARISON')
  }
}

export function verifiedSupplement(sourceId: string, original: EvidenceBundle, draft: Draft, view: PlanView) {
  const authorized = evidenceFiles(draft, view, original.nodeId, sourceId)
  const matches = authorized.filter((m) => m.id === sourceId)
  const file = matches[0]
  check(
    typeof sourceId === 'string' &&
      sourceId.trim() &&
      matches.length === 1 &&
      file?.content &&
      file.verified !== false &&
      file.sha256 &&
      file.sha256 === bodyDigest(file.content),
    'SOURCE_MISMATCH',
  )
  const facts = parseComparison(file.content)
  check(
    consistent(original.options, facts.options) &&
      facts.evidence.every((e) => e.source !== sourceId && e.source !== file.sha256),
    'SOURCE_MISMATCH',
  )
  const evidence = verifyCitations(facts, authorized)
  verifyConstraints(evidence, facts.options, draft)
  return {
    ...original,
    ...facts,
    evidence,
    evidenceVersion: digest([
      original.planId,
      original.nodeId,
      original.evidenceVersion,
      file.id,
      file.sha256,
    ]),
  }
}

export function adoptedComparison(original: EvidenceBundle, version: string, draft: Draft, view: PlanView) {
  if (original.evidenceVersion === version) return original
  const files = evidenceFiles(draft, view, original.nodeId).filter(
    (m) =>
      m.id &&
      m.sha256 &&
      digest([draft.id, original.nodeId, original.evidenceVersion, m.id, m.sha256]) === version,
  )
  check(files.length === 1 && files[0]?.id, missing)
  return verifiedSupplement(files[0].id, original, draft, view)
}

export function adoptedFacts(original: EvidenceBundle, version: string, draft: Draft, view: PlanView) {
  const adopted = adoptedComparison(original, version, draft, view)
  return {
    options: adopted.options,
    priorities: adopted.priorities,
    evidence: verifyCitations(adopted, evidenceFiles(draft, view, original.nodeId)),
  }
}
