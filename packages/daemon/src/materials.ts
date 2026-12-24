import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Draft, DraftMaterial } from '../adapters/planner/planner.js'
import { normalizeAuthorization, normalizeBudget, type PlanView } from '../core/src/progress/index.js'
import { check, digest, type Approval, type Packet } from './store.js'

export type MaterialRef = { id: string; sha256: string }
const mismatch = 'MATERIAL_SCOPE_MISMATCH'
const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

// Preserve the distinction between a legacy omission and a deliberate empty declaration.
export function materialRefs(node: object): MaterialRef[] | undefined {
  const refs = 'materialRefs' in node ? node.materialRefs : undefined
  if (refs == null) return undefined
  check(Array.isArray(refs), mismatch)
  const seen = new Set<string>()
  return refs.map((ref) => {
    check(
      ref &&
        typeof ref.id === 'string' &&
        ref.id.trim() &&
        typeof ref.sha256 === 'string' &&
        /^[0-9a-f]{64}$/.test(ref.sha256) &&
        Object.keys(ref).length === 2,
      mismatch,
    )
    const identity = JSON.stringify([ref.id, ref.sha256])
    check(!seen.has(identity), mismatch)
    seen.add(identity)
    return { id: ref.id, sha256: ref.sha256 }
  })
}

export function originalsFor(draft: Draft, nodeId: string): DraftMaterial[] {
  const node = draft.nodes.find((n) => n.id === nodeId)
  check(node, mismatch)
  const refs = materialRefs(node)
  if (!refs?.length) return []
  check(
    (node.kind === 'ai' || node.kind === 'tool') &&
      (node.purpose === 'material' || node.purpose === 'deliverable'),
    mismatch,
  )
  return refs.map((ref) => {
    const matches = draft.materials.filter((m) => m.id === ref.id && m.sha256 === ref.sha256)
    const file = matches[0]
    check(
      matches.length === 1 &&
        file &&
        file.verified !== false &&
        file.content?.trim() &&
        sha(file.content) === ref.sha256,
      mismatch,
    )
    return file
  })
}

export function hasUnscopedFiles(draft: Draft) {
  return (
    draft.materials?.some((m) => m.content !== undefined) &&
    draft.nodes.every((n) => materialRefs(n) === undefined)
  )
}

// Compare approved original bytes, ordered declarations and the core's own scope digest.
// User-approved budget increases and later edits do not change the original confirmation.
export function verifyMaterials(view: PlanView, draft: Draft, approval?: Approval) {
  const declared = view.nodes.flatMap((n) => {
    const original = draft.nodes.find((d) => d.id === n.id)
    check(original, mismatch)
    const refs = materialRefs(original)
    check(isDeepStrictEqual(refs, materialRefs(n)), mismatch)
    if (refs === undefined) return []
    originalsFor(draft, n.id)
    return [{ nodeId: n.id, materialRefs: refs }]
  })
  const ids = new Set(view.nodes.map((n) => n.id))
  check(ids.size === draft.nodes.length && draft.nodes.every((n) => ids.has(n.id)), mismatch)
  const normalize = (items: DraftMaterial[]) =>
    items.map((m) => ({ ...m, ...(m.size === undefined ? {} : { size: String(m.size) }) }))
  check(isDeepStrictEqual(normalize(view.materials ?? []), normalize(draft.materials ?? [])), mismatch)
  if (!approval) return
  const c = view.confirmation
  check(
    c &&
      c.draftId === draft.id &&
      c.draftRevision === draft.revision &&
      approval.planId === draft.id &&
      approval.revision === draft.revision &&
      approval.approved === digest(draft),
    mismatch,
  )
  if (!declared.length) return
  const expected = digest({
    draftId: draft.id,
    draftRevision: draft.revision,
    deliverables: c.deliverables,
    budget: normalizeBudget(c.budget),
    ...(c.autoCorrectionLimit !== undefined && { autoCorrectionLimit: c.autoCorrectionLimit }),
    authorization: c.authorization ? normalizeAuthorization(c.authorization) : undefined,
    materialRefs: declared,
  })
  check(c.scopeDigest === expected, mismatch)
}

export function verifyMaterialPacket(view: PlanView, draft: Draft, approval: Approval, packet: Packet) {
  verifyMaterials(view, draft, approval)
  const node = view.nodes.find((n) => n.id === packet.nodeId)
  const refs = materialRefs(packet)
  check(
    node &&
      !node.branchStopped &&
      node.version === packet.version &&
      packet.planId === draft.id &&
      isDeepStrictEqual(refs, materialRefs(node)),
    mismatch,
  )
  if (draft.materials?.length || draft.nodes.some((n) => materialRefs(n) !== undefined))
    check(!packet.contextFiles?.length, mismatch)
  check(
    packet.inputDigest ===
      digest({
        inputs: packet.inputs,
        signedManifest: packet.signedManifest,
        ...(refs === undefined ? {} : { materialRefs: refs }),
      }),
    mismatch,
  )
  return originalsFor(draft, packet.nodeId)
}

// Sources must be actual, currently effective material ancestors. Files from
// the other choice or a stopped source grant no rights to a supplement.
export function evidenceFiles(draft: Draft, view: PlanView, nodeId: string, supplementId?: string) {
  const target = view.nodes.find((n) => n.id === nodeId)
  check(
    view.id === draft.id &&
      view.draftRevision === draft.revision &&
      target &&
      !target.branchStopped &&
      target.researchEvidenceNodeIds?.length,
    mismatch,
  )
  const files = new Set<DraftMaterial>()
  for (const id of target.researchEvidenceNodeIds) {
    const active = view.nodes.find((n) => n.id === id)
    check(
      active &&
        !active.branchStopped &&
        active.phase === 'done' &&
        active.current &&
        active.purpose === 'material',
      mismatch,
    )
    const items = originalsFor(draft, id)
    if (supplementId === undefined || items.some((item) => item.id === supplementId))
      for (const item of items) files.add(item)
  }
  return [...files]
}

// Active drafts can refer back to their own exact upload. No historical
// name matching or client-supplied assertion of verification is involved.
export function activeUploads(
  items: DraftMaterial[],
  prior: DraftMaterial[] = [],
  disputed = new Set<string>(),
): DraftMaterial[] {
  check(Array.isArray(items), 'BAD_MATERIALS')
  return items.map(({ verified, ...item }) => {
    const version = typeof item.content === 'string' ? sha(item.content) : item.sha256
    const same = prior.filter(
      (old) =>
        old.id &&
        old.id === item.id &&
        version &&
        (typeof old.content === 'string' ? sha(old.content) : old.sha256) === version,
    )
    const original = same.length === 1 ? same[0] : undefined
    const withheld =
      verified === false ||
      original?.verified === false ||
      (!!item.id && disputed.has(JSON.stringify([item.id, version])))
    if (item.content === undefined) {
      if (withheld) return { ...item, verified: false }
      if (original?.content && original.sha256 === sha(original.content) && original.name === item.name)
        return { ...original }
      return item
    }
    check(
      typeof item.content === 'string' && Buffer.from(item.content, 'utf8').toString('utf8') === item.content,
      'BAD_MATERIALS',
    )
    if (item.sha256 !== undefined) check(item.sha256 === sha(item.content), 'MATERIAL_DIGEST_MISMATCH')
    if (typeof item.size === 'number')
      check(item.size === Buffer.byteLength(item.content, 'utf8'), 'MATERIAL_SIZE_MISMATCH')
    return withheld ? { ...item, verified: false } : item
  })
}
