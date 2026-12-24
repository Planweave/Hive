import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { normalizeAuthorization, resolveGoverningDecision } from './graph.js'
import type { ConfirmationLock, DraftMaterial, DraftValidationMissing, MaterialRef, State, Task } from './types.js'

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')
const key = (ref: MaterialRef) => JSON.stringify([ref.id, ref.sha256])

// Rebuilt from each plan's own draft events. This private replay state is
// neither a packet field nor material that can be copied into another plan.
const removed = Symbol('removed material identifiers')
type MaterialState = State & { [removed]?: Set<string> }

function identifiers(s: State, verifiedOnly = false) {
  const values = new Set<string>()
  for (const m of s.materials ?? []) {
    if (verifiedOnly && (m.verified === false || typeof m.content !== 'string' || digest(m.content) !== m.sha256)) continue
    if (typeof m.id === 'string') values.add(digest(m.id))
    if (typeof m.sha256 === 'string') values.add(digest(m.sha256))
    else if (typeof m.content === 'string') values.add(digest(digest(m.content)))
  }
  if (!verifiedOnly) for (const file of s.contextFiles ?? []) values.add(digest(file))
  return values
}

export function trackRemovedSources(prior: MaterialState, next: MaterialState) {
  const retired = new Set(prior[removed])
  const present = identifiers(next, true)
  // Restoring metadata alone cannot grant access. A new original is checked
  // against its approved, active source at the point of use.
  for (const id of identifiers(prior)) if (!present.has(id)) retired.add(id)
  if (retired.size) next[removed] = retired
}

export function hasBindings(s: State) {
  return s.nodes.some(n => n.materialRefs != null)
}

export function hasOriginals(s: State) {
  return s.ruleVersion === 'hive-v1' &&
    (!!s.contextFiles?.length || !!s.materials?.some(m => m.content !== undefined))
}

function original(materials: DraftMaterial[] | undefined, ref: MaterialRef) {
  if (!ref.id.trim() || !/^[0-9a-f]{64}$/.test(ref.sha256)) return undefined
  const files = materials?.filter(m => m.id === ref.id && m.sha256 === ref.sha256)
  if (files?.length !== 1) return undefined
  const m = files[0]!
  return m.verified !== false && typeof m.content === 'string' && digest(m.content) === ref.sha256 ? m : undefined
}

export function materialIssues(s: State): DraftValidationMissing[] {
  const issues: DraftValidationMissing[] = []
  const uploaded = hasOriginals(s)
  for (const n of s.nodes) {
    const add = (reason: string) => issues.push({ nodeId: n.id, field: 'materialRefs', reason })
    const eligible = (n.kind === 'ai' || n.kind === 'tool') && n.toolId !== 'verify.review' &&
      (n.purpose === 'material' || n.purpose === 'deliverable')
    if (n.materialRefs == null) {
      if (uploaded && eligible) add('请指定此步骤可读的原件，或明确不读取原件')
      continue
    }
    if (n.materialRefs.length && !eligible) add('这个步骤不能直接读取原件')
    const seen = new Set<string>()
    for (const ref of n.materialRefs) {
      if (seen.has(key(ref))) add('原件引用重复')
      else if (!original(s.materials, ref)) add('原件缺失、重复、未经核实或正文与摘要不符')
      seen.add(key(ref))
    }
  }
  return issues
}

/** Omitted fields can carry forward only within the same revision lineage.
 * Resolve actual ancestors, including option owners, before copying anything. */
export function inheritRefs(prior: State, next: State, omitted: Set<string>) {
  const describe = (n: Task) => [n.kind, n.scopeId, n.capability, n.toolId, n.purpose, n.dependsOn,
    n.optionExclusive, n.exclusiveDecisionNodeId, n.exclusiveForOptionId, n.choices, n.researchEvidenceNodeIds]
  const before = new Map(prior.nodes.map(n => [n.id, n]))
  const after = new Map(next.nodes.map(n => [n.id, n]))
  const changed: DraftValidationMissing[] = []
  for (const n of next.nodes) {
    if (!omitted.has(n.id)) continue
    const refs = before.get(n.id)?.materialRefs
    if (!refs) continue
    const path = new Set([n.id])
    let same = true
    for (const id of path) {
      const a = before.get(id), b = after.get(id)
      if (!a || !b || !isDeepStrictEqual(describe(a), describe(b))) { same = false; break }
      for (const dep of b.dependsOn) path.add(dep)
      if (b.optionExclusive || b.exclusiveDecisionNodeId || b.exclusiveForOptionId) {
        const owner = resolveGoverningDecision(next, b)
        if (!owner || owner.id !== resolveGoverningDecision(prior, a)?.id) { same = false; break }
        path.add(owner.id)
      }
    }
    if (same && refs.every(ref => original(prior.materials, ref) && original(next.materials, ref))) {
      n.materialRefs = structuredClone(refs)
    } else if (refs.length) {
      changed.push({ nodeId: n.id, field: 'materialRefs', reason: '节点归属、前置或原件已变化，请重新核对材料范围' })
    }
  }
  return changed
}

type Scope = Pick<ConfirmationLock, 'draftId'|'draftRevision'|'deliverables'|'budget'|'autoCorrectionLimit'|'authorization'>

export function scopeDigest(nodes: Task[], scope: Scope) {
  const materialRefs = nodes.flatMap(n => n.materialRefs == null ? [] : [{ nodeId: n.id, materialRefs: n.materialRefs }])
  const { draftId, draftRevision, deliverables, budget, autoCorrectionLimit, authorization } = scope
  return digest(JSON.stringify({ draftId, draftRevision, deliverables, budget, autoCorrectionLimit,
    authorization: authorization ? normalizeAuthorization(authorization) : undefined,
    ...(materialRefs.length && { materialRefs }) }))
}

export function materialScopeApproved(s: State) {
  if (!hasBindings(s)) return !hasOriginals(s)
  const lock = s.confirmation
  return !!lock && lock.draftId === (s.draftId ?? s.id) && lock.draftRevision === (s.draftRevision ?? 1) &&
    lock.scopeDigest === scopeDigest(s.nodes, lock) && !materialIssues(s).length
}

/** Only active, verified source runs contribute to the merged basis.
 * The adapter checks each extraction against its own originals before merging. */
export function validSources(s: MaterialState, nodes: Task[] | undefined, sources: string[]) {
  const retired = s[removed]
  const revoked = (source: string) => retired?.has(digest(source))
  // Dropping the research binding does not turn a deleted original into
  // ordinary evidence. Unrelated choices continue to work without uploads.
  if (!nodes || !hasBindings(s)) return !sources.some(revoked)
  if (!materialScopeApproved(s) || !nodes.length) return false
  const refs = new Map<string, MaterialRef>()
  const outputs = new Set<string>()
  for (const node of nodes) {
    const output = node.outputs.find(o => o.runId === node.current && o.version === node.version)
    if (node.phase !== 'done' || !output?.check?.ok) return false
    for (const ref of node.materialRefs ?? []) refs.set(key(ref), ref)
    if (!node.materialRefs?.length) for (const item of output.artifacts) {
      outputs.add(item.sha256)
      outputs.add(item.path)
    }
  }
  if (!hasOriginals(s) && !refs.size) return !sources.some(revoked)
  return sources.length > 0 && sources.every(source => {
    const matched = [...refs.values()].filter(ref => ref.id === source || ref.sha256 === source)
    if (matched.length) return matched.length === 1
    if (revoked(source) || s.materials?.some(m => m.id === source || m.sha256 === source)) return false
    return outputs.has(source)
  })
}
