import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import { tiers, type Tier } from './model.ts'
import type { Draft } from './planner.ts'
import type { CoreDecisionSpec, DraftMaterial, MaterialRef, PlanHardConstraint, ReconciliationEventEntry, ReconciliationProof, RecoverySnapshot, Snapshot } from './types.ts'

export interface Packet {
  approvalCardId: string
  inputDigest: string
  capability?: string | undefined
  signedManifest?: unknown
  materialRefs?: MaterialRef[]
  planId: string
  goal: string
  success: string
  nodeId: string
  runId: string
  kind: string
  version: number
  instruction: string
  modelTier: Tier
  feedback?: string | undefined
  toolId?: string | undefined
  checkpoint?: string | undefined
  contextFiles?: string[] | undefined
  inputs: Array<{
    id: string
    answer?: string | undefined
    output?:
      | {
          runId: string
          version: number
          artifacts: { path: string; sha256: string }[]
          check?: { ok: boolean; reason: string }
        }
      | undefined
  }>
}

interface ResearchDecision {
  questionVersion: number
  evidenceVersion: string
  recommendedOptionId?: string
  recommendation?: string
  basis: CoreDecisionSpec['basis']
  profiles?: CoreDecisionSpec['profiles']
  options: Array<{ id: string; label: string; note?: string; metrics?: Record<string, number | string | boolean | null>
    satisfies?: Record<string, boolean> }>
}

export interface ProgressEventRecord {
  id: string
  planId?: string
  workspaceId?: string
  revision?: number
  recoverySnapshots?: RecoverySnapshot[]
  at?: string
  actor: string
  usageVersion?: number
  correctionVersion?: number
  requestId?: string
  command: {
    type: string
    expectedPhase?: string
    action?: string
    correction?: { nodeId?: string; needsHuman?: boolean }
    instruction?: string
    decision?: ResearchDecision
    recommendation?: string
    recommendedOptionId?: string
    note?: string
    revision?: number
    proposalId?: string
    approve?: boolean
    cardId?: string
    nodeId?: string
    runId?: string | null
    callId?: string
    phase?: string
    version?: number
    reason?: string
    ok?: boolean
    confirmedStopped?: boolean
    oldRunId?: string
    stoppedRunIds?: string[]
    evidenceDigest?: string
    previewed?: unknown
    targets?: string[]
    questionVersion?: number
    evidenceVersion?: string
    checkpoint?: string
    usage?: { tokens?: number; usd?: number }
    extend?: { tokens?: number | null; usd?: number | null; activeMinutes?: number | null }
    extraRounds?: number
    result?: {
      summary?: string
      artifacts?: Array<{ path: string; sha256: string }>
    }
  }
}

export interface ProgressNodeOutput {
  runId: string
  version: number
  summary?: string
  artifacts: Array<{ path: string; sha256: string }>
  check?: { ok: boolean; reason: string }
}

// The host delegates to Progress.reconciliationProof. This must always
// replay the journal, not copy the object being checked from the client.
type CoreProof = Omit<ReconciliationProof, 'callId'> & { callId?: string }
export interface ProgressSource {
  reconciliationProof?(planId: string, nodeId: string, runIndex: number, snapshot: RecoverySnapshot): CoreProof | undefined
  events?(planId: string): ProgressEventRecord[]
  matchesPacket?(planId: string, candidate: unknown): boolean
  packet(planId: string, nodeId: string): Packet | null
  show(planId: string): {
    stage: string
    id?: string
    ruleVersion?: string
    draftRevision?: number
    materials?: DraftMaterial[]
    hardConstraints?: PlanHardConstraint[]
    revision?: number
    confirmation?: { cardId: string; draftId: string; draftRevision: number; scopeDigest: string }
    stoppedNodeIds?: string[]
    versionFloor?: Array<{ id: string; version: number }>
    corrections?: Array<{ id: string; nodeId: string; failedNodeId?: string; revision: number; affectedNodeIds: string[]; actor: string; status: string
      issues?: Array<{ nodeId: string; failedNodeId: string; eventId: string; revision: number; reason: string }>
      previous?: Array<{ nodeId: string; version: number }> }>
    decisionHistory?: Array<{ nodeId: string; cardId: string; at: string; evidenceVersion: string
      questionVersion: number; actor: string; outcome: string; selectedOptionId?: string; recommendedOptionId?: string }>
    usage?: { tokens: number; usd: number; activeMinutes: number }
    recoveryAttestations?: Array<{
      cardId: string
      cardVersion: number
      nodeId: string
      runId: string
      oldRunId: string
      stoppedRunIds: string[]
      evidenceDigest?: string
      at: string
    }>
    nodes: Array<{
      id: string
      kind: string
      status: string
      runId?: string | undefined
      version: number
      rounds?: number
      maxRounds?: number
      phase?: string
      current?: string
      instruction?: string
      branchId?: string
      branchStopped?: boolean
      purpose?: string
      answer?: string
      materialRefs?: MaterialRef[] | null
      researchEvidenceNodeIds?: string[] | null
      decision?: ResearchDecision
      withdrawal?: { nodeId: string; cardId?: string; at: string; questionVersion: number; evidenceVersion: string
        actor: string; recommendation?: string; recommendedOptionId?: string }
      decisionRecord?: {
        nodeId: string; scope: string; cardId: string; at: string
        actor: string; outcome: string; questionVersion: number; evidenceVersion: string
        selectedOptionId?: string; recommendedOptionId?: string; note?: string
        basis: CoreDecisionSpec['basis']
      }
      approvalCardId?: string | undefined
      dependsOn?: string[]
      exclusiveDecisionNodeId?: string
      runs?: Array<{ id: string; reason?: string; start?: string; end?: string; version?: number }>
      outputs?: ProgressNodeOutput[]
    }>
  }
}

function filled(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * Verify that an event stream belongs to a single planId and has strictly
 * contiguous 1..N revisions with no gaps, missing revisions, or missing planIds.
 */
export function verifyEventStream(
  events: ProgressEventRecord[] | undefined,
  planId: string,
): { ok: true } | { ok: false; reason: string } {
  if (!Array.isArray(events) || events.length === 0) {
    return { ok: false, reason: '事件流为空' }
  }
  if (!filled(planId)) {
    return { ok: false, reason: '缺少计划标识' }
  }
  const seenIds = new Set<string>()
  for (let i = 0; i < events.length; i++) {
    const e = events[i]
    if (!e || !filled(e.id) || !filled(e.actor) || !e.command || !filled(e.command.type)) {
      return { ok: false, reason: `事件记录不完整：位置 ${i + 1}` }
    }
    if (seenIds.has(e.id)) {
      return { ok: false, reason: `事件编号重复：${e.id}` }
    }
    seenIds.add(e.id)
    if (e.workspaceId !== events[0]!.workspaceId) {
      return { ok: false, reason: '事件来自不同工作区' }
    }
    if (e.at !== undefined && (!Number.isFinite(Date.parse(e.at)) ||
        (i > 0 && events[i - 1]!.at && Date.parse(e.at) < Date.parse(events[i - 1]!.at!)))) {
      return { ok: false, reason: '事件时间无效或倒序' }
    }
    if (e.planId !== planId) {
      return { ok: false, reason: `事件计划标识缺失或不一致：位置 ${i + 1}` }
    }
    if (e.revision !== i + 1) {
      return {
        ok: false,
        reason: `事件流 revision 不连续：位置 ${i + 1} 实际为 ${String(e.revision)}`,
      }
    }
  }
  return { ok: true }
}

// Progress charges each elapsed interval once while at least one worker is
// running. A submit on a parallel node can therefore interrupt this node.
// Reconstruct the prefix at the actual trigger, before later extensions.
export function budgetStopVerified(
  view: ReturnType<ProgressSource['show']>,
  events: ProgressEventRecord[],
  budget: Draft['budget'],
  stop: ProgressEventRecord,
  approval: ProgressEventRecord,
) {
  if (!stop.at || !stop.revision || approval.revision! <= stop.revision) return false
  const keys = ['tokens', 'usd', 'activeMinutes'] as const
  const limits = { ...budget }
  const usage = { tokens: 0, usd: 0, activeMinutes: 0 }
  const rounds = new Map<string, number>()
  const maximum = new Map<string, number>()
  const verified = new Set<string>()
  const nodes = new Map(view.nodes.map(n => [n.id, n]))
  const runs = new Map(view.nodes.flatMap(n => (n.runs ?? []).map(r => [r.id, { node: n, run: r }] as const)))
  const active = new Set<string>()
  const exhaustedNodes = () => [...rounds].filter(([id, count]) => count >= (maximum.get(id) ?? 3))
  const exhaustedKeys = () => keys.filter(k => typeof limits[k] === 'number' && usage[k] >= limits[k]!)
  const increase = (c: ProgressEventRecord['command']) => {
    for (const key of keys) {
      const amount = c.extend?.[key] ?? 0
      if (!Number.isFinite(amount) || amount < 0) return false
      if (limits[key] != null) limits[key]! += amount
    }
    for (const [id] of exhaustedNodes()) {
      if (!Number.isSafeInteger(c.extraRounds) || c.extraRounds! <= 0) return false
      maximum.set(id, (maximum.get(id) ?? 3) + c.extraRounds!)
    }
    return !exhaustedNodes().length && !exhaustedKeys().length
  }

  // Initial limits come from the approved draft. Progress defaults to three
  // rounds when a node's plan input does not specify a maxRounds.
  for (let i = 0; i < stop.revision; i++) {
    const e = events[i]!, c = e.command
    if (active.size) {
      const prior = events[i - 1]
      if (!prior?.at || !e.at) return false
      const elapsed = Date.parse(e.at) - Date.parse(prior.at)
      if (!Number.isFinite(elapsed) || elapsed < 0) return false
      usage.activeMinutes += elapsed / 60000
    }
    if (c.type === 'create' || c.type === 'redraft' || c.type === 'reviseDraft') {
      const input = (c as { plan?: { nodes?: Array<{ id: string; maxRounds?: number }> } }).plan
      for (const node of input?.nodes ?? []) {
        if (node.maxRounds !== undefined) {
          if (!Number.isSafeInteger(node.maxRounds) || node.maxRounds <= 0) return false
          maximum.set(node.id, node.maxRounds)
        }
      }
    }
    if (c.type === 'dispatch') {
      const entry = runs.get(e.id)
      if (e.actor !== 'system' || !entry || c.nodeId !== entry.node.id || !e.at || entry.run.start !== e.at ||
          (c.version !== undefined && c.version !== entry.run.version)) return false
      active.add(e.id)
    }
    if (c.type === 'verify') {
      if (e.actor !== 'system' || !c.runId || !c.nodeId || verified.has(c.runId)) return false
      const output = nodes.get(c.nodeId)?.outputs?.find(o => o.runId === c.runId)
      const entry = runs.get(c.runId)
      if (!output?.check || !entry || entry.node.id !== c.nodeId || entry.run.version !== output.version ||
          output.check.ok !== c.ok || !filled(c.reason) || output.check.reason !== c.reason) return false
      if (!events.slice(0, i).some(prior => prior.command.nodeId === c.nodeId &&
          prior.command.runId === c.runId && (
            (prior.actor === 'worker' && prior.command.type === 'submit') ||
            (prior.actor === 'system' && prior.command.type === 'reconcile')) &&
          JSON.stringify(prior.command.result?.artifacts) === JSON.stringify(output.artifacts))) return false
      verified.add(c.runId)
      for (const key of ['tokens', 'usd'] as const) {
        const amount = c.usage?.[key] ?? 0
        if (!Number.isFinite(amount) || amount < 0) return false
        usage[key] += amount
      }
      if (!c.ok) {
        // A correction handoff consumes usage, but no retry. Trial forks
        // have a separate chain limit that only Progress may adjudicate.
        const system = (view.corrections ?? []).filter(r => r.actor === 'system')
        const issues = system.flatMap(r => (r.issues ?? []).filter(v => v.eventId === e.id))
        const update = system.find(r => r.id === e.id)
        if (issues.length) {
          const issue = issues[0]!
          if (issues.length !== 1 || issue.nodeId !== (c.correction?.nodeId ?? c.nodeId) ||
              issue.failedNodeId !== c.nodeId || issue.revision !== e.revision || issue.reason !== c.reason) return false
        } else if (update) {
          if (update.failedNodeId !== c.nodeId || update.revision !== e.revision ||
              !update.affectedNodeIds.includes(c.nodeId) || update.issues?.length) return false
        } else if (e.correctionVersion === 1) {
          // A handoff may absorb another failure under its original id.
          // Without the actual issue do not count it as a legacy round.
          return false
        } else rounds.set(c.nodeId, (rounds.get(c.nodeId) ?? 0) + 1)
      }
    }
    if (e.actor === 'user' && c.type === 'decide') {
      if (c.approve === false && c.targets) {
        for (const id of c.targets) rounds.set(id, (rounds.get(id) ?? 0) + 1)
      }
      if (c.approve === true && (c.extend || c.extraRounds)) {
        if (!filled(c.cardId) || !increase(c)) return false
      }
    }
    if (c.type === 'submit' || c.type === 'fail' || c.type === 'wait' || c.type === 'save') {
      const entry = c.runId && runs.get(c.runId)
      if (!entry || !c.runId || !active.has(c.runId) || entry.node.id !== c.nodeId ||
          entry.run.reason !== (c.type === 'save' ? 'saved' : c.type) ||
          entry.run.end !== e.at || e.actor !== (c.type === 'save' ? 'system' : 'worker')) return false
      if (c.type === 'submit') {
        const output = entry.node.outputs?.find(o => o.runId === c.runId && o.version === entry.run.version)
        if (!output || !c.result?.artifacts?.length ||
            JSON.stringify(output.artifacts) !== JSON.stringify(c.result.artifacts)) return false
      }
      active.delete(c.runId)
    }
    if (e === stop) break
    // Remove runs stopped by global events only at their own end time.
    for (const id of active) {
      const { run } = runs.get(id)!
      if (run.end === e.at && (run.reason === 'interrupted' && c.type === 'recover' ||
          run.reason === 'budget' && (exhaustedKeys().length || exhaustedNodes().length) ||
          run.reason === 'recomputed' && (c.type === 'correctDecision' || c.type === 'updateEvidence'))) {
        active.delete(id)
      }
    }
  }
  if (view.usage && keys.some(key => usage[key] > view.usage![key] + 1e-9)) return false
  for (const [id, count] of rounds) {
    const node = nodes.get(id)
    if (!node || (node.rounds !== undefined && node.rounds < count)) return false
  }
  if (!exhaustedKeys().length && !exhaustedNodes().length) return false
  return increase(approval.command)
}

// Only an explicitly resolved option can remove an edge from the approved
// input list. Paused, pending or failed nodes alone are not proof of exclusion.
export function activeParents(draft: Draft, view: ReturnType<ProgressSource['show']>, id: string) {
  const nodes = new Map(draft.nodes.map(n => [n.id, n]))
  const selected = new Map(view.nodes.filter(n => n.kind === 'decision').map(n => [n.id, n]))
  const excluded = new Set<string>()
  const owners = new Map<string, string>()
  for (const n of draft.nodes) {
    if (!n.exclusiveForOptionId) continue
    let owner = n.exclusiveDecisionNodeId
    if (!owner) {
      const paths = new Set(n.dependsOn)
      for (const dep of paths) {
        if (!selected.has(dep)) for (const parent of nodes.get(dep)?.dependsOn ?? []) paths.add(parent)
      }
      const found = [...paths].filter(dep => selected.has(dep))
      if (found.length === 1) owner = found[0]
      else if (!found.length && selected.size === 1) owner = [...selected.keys()][0]
    }
    if (!owner) continue
    owners.set(n.id, owner)
    const choice = selected.get(owner)
    if (choice?.phase !== 'done') continue
    const record = choice.decisionRecord
    const answer = choice.answer?.trim()
    const winner = record ? record.selectedOptionId ?? record.recommendedOptionId :
      choice.decision?.options.length ? choice.decision.options.find(o =>
        o.id === answer || o.label === answer || o.note === answer)?.id : answer
    if (winner && winner !== n.exclusiveForOptionId) excluded.add(n.id)
  }
  // A join with any live input remains live, including nested selectors.
  for (const branch of excluded) {
    for (const n of draft.nodes) {
      if (owners.get(n.id) === branch || (n.dependsOn.length && n.dependsOn.every(dep => excluded.has(dep)))) {
        excluded.add(n.id)
      }
    }
  }
  if (!nodes.has(id) || excluded.has(id)) throw new Error('任务单过期或未授权')
  return nodes.get(id)!.dependsOn.filter(dep => !excluded.has(dep))
}

export function packetDigest(p: Packet) {
  const payload = { inputs: p.inputs, signedManifest: p.signedManifest,
    ...(p.materialRefs === undefined ? {} : { materialRefs: p.materialRefs }) }
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

export function authorize(
  source: ProgressSource | undefined,
  draft: Draft,
  p: Packet,
  recovery = false,
  terminalReceipt = false,
) {
  const node = draft.nodes.find((n) => n.id === p?.nodeId)
  if (
    !source ||
    !node ||
    node.capability !== 'ai.compose' ||
    node.kind !== 'ai' ||
    p.kind !== 'ai' ||
    p.toolId !== undefined ||
    p.capability !== 'ai.compose'
  )
    throw Error('仅支持已授权 AI 文本任务单')
  const view = source.show(draft.id)
  const active = view.nodes.find((n) => n.id === node.id)
  const live = source.packet(draft.id, node.id)
  const unresolved = recovery && active?.phase === 'unresolved' && !live
  const held = view.corrections?.some(c => c.status === 'needs_user' && c.affectedNodeIds.includes(node.id))
  // Dispatch and receipt are different permissions. Only the immutable
  // terminal call already bound by the ledger can be collected on a hold.
  const run = active?.runs?.at(-1)
  const collecting = terminalReceipt && active?.phase === 'running' &&
    run?.id === p.runId && run.version === p.version && !run.end && !run.reason
  if (terminalReceipt && !unresolved && view.ruleVersion === 'hive-v1') {
    const dispatch = source.events?.(draft.id).find(e => e.id === p.runId)
    if (!collecting || !dispatch || dispatch.planId !== draft.id || dispatch.actor !== 'system' ||
        dispatch.command.type !== 'dispatch' || dispatch.command.nodeId !== p.nodeId ||
        dispatch.at !== run.start || dispatch.command.revision !== dispatch.revision! - 1) {
      throw Error('任务单过期或未授权')
    }
  }
  // Call-based metering can trip the budget while this provider is
  // returning. The original live packet identifies a receipt, never a start.
  const budgetReceipt = collecting && view.stage === 'tripped' && view.ruleVersion === 'hive-v1' &&
    active.status === 'running' && !!live
  const digest = packetDigest(p)
  if (
    (view.stage !== 'active' && !budgetReceipt) ||
    active?.kind !== 'ai' ||
    active.branchStopped || view.stoppedNodeIds?.includes(node.id) ||
    (!unresolved && ((!collecting && held) ||
      (active.status !== 'running' && !(collecting && active.status === 'paused' && held)))) ||
    active.runId !== p.runId ||
    active.version !== p.version ||
    (!unresolved && (!live || JSON.stringify(live) !== JSON.stringify(p))) ||
    !p.approvalCardId?.trim() ||
    p.approvalCardId !== active.approvalCardId ||
    digest !== p.inputDigest ||
    !isDeepStrictEqual(p.materialRefs, node.materialRefs) ||
    !isDeepStrictEqual(active.materialRefs ?? undefined, node.materialRefs) ||
    p.planId !== draft.id ||
    p.goal !== draft.goal ||
    p.success !== draft.success ||
    !p.runId?.trim() ||
    !Number.isSafeInteger(p.version) ||
    p.version < 1 ||
    !p.instruction?.trim() ||
    (p.version === 1 && p.instruction !== node.instruction) ||
    (active.instruction !== undefined && active.instruction !== p.instruction) ||
    !tiers.includes(p.modelTier) ||
    JSON.stringify(p.inputs.map((i) => i.id)) !== JSON.stringify(activeParents(draft, view, node.id))
  )
    throw Error('任务单过期或未授权')
  if (view.ruleVersion === 'hive-v1') {
    if (view.id !== draft.id || view.draftRevision !== draft.revision) throw Error('任务单过期或未授权')
    for (const input of p.inputs) {
      const parent = view.nodes.find(n => n.id === input.id)
      if (!parent || parent.phase !== 'done') throw Error('任务单过期或未授权')
      if (!input.output) {
        if (!filled(input.answer) || parent.answer !== input.answer) throw Error('上游人工回执不匹配')
        continue
      }
      const out = input.output
      if (parent.current !== out.runId || parent.version !== out.version || !out.check?.ok ||
          !parent.outputs?.some(item => item.runId === out.runId && item.version === out.version &&
            item.check?.ok && item.check.reason === out.check?.reason &&
            JSON.stringify(item.artifacts) === JSON.stringify(out.artifacts))) {
        throw Error('上游产物尚未核实或版本不匹配')
      }
    }
  }
  if (active.branchId) {
    const branch = view.corrections?.find(c => c.id === active.branchId)
    const events = source.events?.(draft.id)
    const dispatch = events?.find(e => e.id === p.runId && e.actor === 'system' &&
      e.command.type === 'dispatch' && e.command.nodeId === node.id)
    const invalid = '任务单过期或未授权'
    if (!events || !dispatch?.revision || !branch?.affectedNodeIds.includes(node.id) ||
        branch.status !== 'applied' || branch.revision >= dispatch.revision) throw Error(invalid)
    let grant = view.confirmation?.cardId
    let grantedAt = 0
    for (const step of view.corrections ?? []) {
      if (step.status !== 'applied' || !step.affectedNodeIds.includes(node.id) ||
          step.revision > branch.revision) continue
      const event = events[step.revision - 1], cmd = event?.command
      if (!event || event.id !== step.id || event.actor !== step.actor || !cmd ||
          !step.previous?.some(n => n.nodeId === node.id && n.version < p.version)) throw Error(invalid)
      if (step.actor === 'system') {
        if (cmd.type !== 'verify' || cmd.ok !== false || cmd.correction?.needsHuman ||
            step.failedNodeId !== cmd.nodeId || (cmd.correction?.nodeId ?? cmd.nodeId) !== step.nodeId) throw Error(invalid)
      } else {
        if (cmd.type === 'correctBranch' && cmd.action !== 'stop' && cmd.nodeId === step.nodeId &&
            cmd.revision === step.revision - 1) grant = event.id
        else if (cmd.type === 'decide' && cmd.approve === false) grant = cmd.cardId
        else throw Error(invalid)
        grantedAt = step.revision
      }
    }
    // Recovery, an approved proposal or a failure retry can supersede the
    // preceding grant. An unrelated user's answer cannot.
    if (grant !== p.approvalCardId && !events.some(e => {
      if (e.actor !== 'user' || e.command.type !== 'decide' || e.command.approve !== true ||
          e.command.cardId !== p.approvalCardId || e.revision! <= grantedAt || e.revision! >= dispatch.revision!) return false
      return view.recoveryAttestations?.some(a => a.nodeId === node.id && a.cardId === p.approvalCardId) ||
        active.runs?.at(-2)?.reason === 'fail' || !!e.command.proposalId
    })) throw Error(invalid)
  }
  if (p.contextFiles?.length || p.checkpoint) throw Error('未支持上下文文件或中途续写')
}

export function validateInputs(packet: Packet, inputs: Record<string, string>) {
  if (Object.keys(inputs).length !== packet.inputs.length) throw Error('缺少或多余上游产物')
  for (const { id, answer, output } of packet.inputs) {
    const text = inputs[id]
    if (!Object.hasOwn(inputs, id) || typeof text !== 'string' || !text.trim())
      throw Error('缺少上游产物')
    if (output) {
      if (
        answer !== undefined ||
        !output.runId ||
        !Number.isInteger(output.version) ||
        output.version < 1 ||
        output.artifacts.length !== 1 ||
        output.artifacts[0]!.sha256 !== createHash('sha256').update(text).digest('hex')
      )
        throw Error('上游产物不唯一或摘要不匹配')
    } else if (answer !== text) throw Error('上游人工回执不匹配')
  }
}

/**
 * Derive a verifiable reconciliation proof for an interrupted/budget run A that was
 * reconciled and failed verification before successor run B was dispatched.
 * Strictly binds contiguous event stream, planId, nodeId, actor, revisions
 * (dispatch < reconcile < verify < successor), reasons, artifact sha256, and output.check.reason.
 */
export function buildReconciliationProof(args: {
  planId: string
  nodeId: string
  events: ProgressEventRecord[]
  runs: Array<{ id: string; reason?: string; end?: string; version?: number }>
  outputs?: ProgressNodeOutput[]
  index: number
  snapshot: Snapshot | undefined
  expectedCallId?: string
  successor?: Snapshot
  trustedProof?: CoreProof
}): ReconciliationProof | null {
  const { planId, nodeId, events, runs, outputs, index, snapshot } = args
  if (!verifyEventStream(events, planId).ok) return null
  const run = runs[index]
  const next = runs[index + 1]
  if (
    !run?.end ||
    !filled(run.reason) ||
    !['interrupted', 'budget'].includes(run.reason) ||
    !Number.isSafeInteger(run.version) || !run.version || run.version < 1 ||
    !next?.version || !Number.isSafeInteger(next.version) || next.version <= run.version ||
    (!args.successor && next.version !== run.version + 1) ||
    snapshot?.state !== 'ready' ||
    snapshot.retirement ||
    !snapshot.artifact ||
    !filled(snapshot.call?.id) ||
    (args.expectedCallId !== undefined && snapshot.call.id !== args.expectedCallId) ||
    snapshot.planId !== planId ||
    snapshot.nodeId !== nodeId ||
    snapshot.runId !== run.id ||
    snapshot.version !== run.version
  ) {
    return null
  }
  const successor = args.successor
  if (successor) {
    const hash = (data: string) => createHash('sha256').update(data).digest('hex')
    if (successor.runId !== next.id || successor.version !== next.version ||
        !filled(successor.call?.id) || successor.call.id === snapshot.call.id ||
        !filled(snapshot.artifact.text) || hash(snapshot.artifact.text) !== snapshot.artifact.sha256 ||
        snapshot.call.outputHash !== hash(JSON.stringify({ text: snapshot.artifact.text })) ||
        [snapshot, successor].some(s => !s.packet || s.planId !== planId || s.nodeId !== nodeId ||
          s.packetHash !== hash(JSON.stringify(s.packet)) || s.inputDigest !== s.packet.inputDigest ||
          s.approvalCardId !== s.packet.approvalCardId || s.approvalHash !== snapshot.approvalHash ||
          s.revision !== snapshot.revision || s.instructionHash !== hash(JSON.stringify(s.packet.instruction)))) return null
  }
  const dispatchIdx = events.findIndex(
    (e) =>
      e.id === run.id &&
      e.planId === planId &&
      e.actor === 'system' &&
      e.command.type === 'dispatch' &&
      e.command.nodeId === nodeId,
  )
  const successorIdx = events.findIndex(
    (e) =>
      e.id === next.id &&
      e.planId === planId &&
      e.actor === 'system' &&
      e.command.type === 'dispatch' &&
      e.command.nodeId === nodeId,
  )
  if (dispatchIdx < 0 || successorIdx <= dispatchIdx) return null
  if ((events[dispatchIdx]!.command.version ?? run.version) !== run.version ||
      (events[successorIdx]!.command.version ?? next.version) !== next.version) return null
  const dispatchEvent = events[dispatchIdx]!
  const successorEvent = events[successorIdx]!
  const window = events.slice(dispatchIdx + 1, successorIdx)
  if (window.some(e => e.command.type === 'dispatch' && e.command.nodeId === nodeId)) return null
  const reconcileMatches = window.filter(
    (e) =>
      e.planId === planId &&
      e.actor === 'system' &&
      e.command.type === 'reconcile' &&
      e.command.nodeId === nodeId &&
      e.command.runId === run.id &&
      e.command.version === run.version,
  )
  if (reconcileMatches.length !== 1 || window.filter(e =>
    e.command.type === 'reconcile' && e.command.runId === run.id).length !== 1) return null
  const reconcileEvent = reconcileMatches[0]!
  const reconcileIdx = events.indexOf(reconcileEvent)
  const verifyMatches = window.filter(
    (e) =>
      e.planId === planId &&
      e.actor === 'system' &&
      e.command.type === 'verify' &&
      e.command.nodeId === nodeId &&
      e.command.runId === run.id,
  )
  if (verifyMatches.length !== 1 || (verifyMatches[0]!.command.version ?? run.version) !== run.version ||
      window.filter(e => e.command.type === 'verify' && e.command.runId === run.id).length !== 1) return null
  const verifyEvent = verifyMatches[0]!
  const verifyIdx = events.indexOf(verifyEvent)
  if (verifyIdx <= reconcileIdx) return null

  const dispatchRev = dispatchEvent.revision!
  const reconcileRev = reconcileEvent.revision!
  const verifyRev = verifyEvent.revision!
  const successorRev = successorEvent.revision!
  if (!(dispatchRev < reconcileRev && reconcileRev < verifyRev && verifyRev < successorRev)) {
    return null
  }
  const reason = reconcileEvent.command.reason
  const verifyReason = verifyEvent.command.reason
  if (!filled(reason) || !filled(verifyReason) || verifyEvent.command.ok !== false) return null
  const recArtifacts = reconcileEvent.command.result?.artifacts
  if (
    !Array.isArray(recArtifacts) ||
    recArtifacts.length !== 1 ||
    recArtifacts[0]?.sha256 !== snapshot.artifact.sha256
  ) {
    return null
  }
  if (outputs) {
    const matching = outputs.filter((o) => o.runId === run.id && o.version === run.version)
    if (matching.length !== 1) return null
    const output = matching[0]
    if (
      !output ||
      output.check?.ok !== false ||
      output.check.reason !== verifyReason ||
      output.artifacts.length !== 1 ||
      output.artifacts[0]?.path !== recArtifacts[0]?.path ||
      output.artifacts[0]?.sha256 !== snapshot.artifact.sha256
    ) {
      return null
    }
  }
  const orderedEvents: ReconciliationEventEntry[] = [
    {
      revision: dispatchRev,
      eventId: dispatchEvent.id,
      type: 'dispatch',
      nodeId,
      runId: run.id,
      version: run.version,
    },
    {
      revision: reconcileRev,
      eventId: reconcileEvent.id,
      type: 'reconcile',
      nodeId,
      runId: run.id,
      version: run.version,
      reason,
      sha256: snapshot.artifact.sha256,
    },
    {
      revision: verifyRev,
      eventId: verifyEvent.id,
      type: 'verify',
      nodeId,
      runId: run.id,
      version: run.version,
      ok: false,
      reason: verifyReason,
    },
    {
      revision: successorRev,
      eventId: successorEvent.id,
      type: 'dispatch',
      nodeId,
      runId: next.id,
      version: next.version,
    },
  ]
  const proof: ReconciliationProof = {
    planId,
    eventId: reconcileEvent.id,
    runId: run.id,
    version: run.version,
    callId: snapshot.call.id,
    sha256: snapshot.artifact.sha256,
    verifyEventId: verifyEvent.id,
    ok: false,
    dispatchRevision: dispatchRev,
    reconcileRevision: reconcileRev,
    verifyRevision: verifyRev,
    successorRunId: next.id,
    successorVersion: next.version,
    successorDispatchRevision: successorRev,
    reason,
    verifyReason,
    events: orderedEvents,
    ...(args.trustedProof?.versionSteps && { versionSteps: structuredClone(args.trustedProof.versionSteps) }),
  }
  return validateReconciliationProof(proof, {
    planId, nodeId, runId: run.id, version: run.version, events, callId: snapshot.call.id,
    sha256: snapshot.artifact.sha256, outputCheckReason: verifyReason,
    ...(successor && { originalPacket: snapshot.packet, successorPacket: successor.packet }),
    ...(args.trustedProof && { trustedProof: args.trustedProof }),
  }).ok ? proof : null
}

/**
 * Independently verify a reconciliation proof object (catches event stream gaps,
 * missing revision/planId, swapped eventIds, cross-node substitution, wrong actor,
 * missing reasons, wrong planId, non-monotonic revisions, or mismatched check reasons).
 */
export function validateReconciliationProof(
  proof: ReconciliationProof | null | undefined,
  expected: {
    planId: string
    nodeId: string
    runId: string
    version: number
    outputCheckReason?: string
    callId?: string
    sha256?: string
    events?: ProgressEventRecord[]
    originalPacket?: Packet
    successorPacket?: Packet
    trustedProof?: CoreProof
  },
): { ok: true } | { ok: false; reason: string } {
  if (!proof) return { ok: false, reason: '缺少核回证明' }
  if (proof.planId !== expected.planId) return { ok: false, reason: '核回证明计划标识不一致' }
  if (proof.runId !== expected.runId || proof.version !== expected.version) {
    return { ok: false, reason: '核回证明轮次或版本不一致' }
  }
  if (!filled(proof.reason) || !filled(proof.verifyReason)) {
    return { ok: false, reason: '缺少核回原因或失败检查原因' }
  }
  if (!filled(proof.eventId) || !filled(proof.verifyEventId) || proof.eventId === proof.verifyEventId) {
    return { ok: false, reason: '核回事件标识缺失或重复' }
  }
  if (proof.ok !== false || !filled(proof.callId) || !filled(proof.sha256)) {
    return { ok: false, reason: '核回凭据不完整' }
  }
  if (expected.callId !== undefined && proof.callId !== expected.callId) {
    return { ok: false, reason: '核回调用与持久化记录不一致' }
  }
  if (expected.sha256 && proof.sha256 !== expected.sha256) {
    return { ok: false, reason: '核回摘要与原输出不一致' }
  }
  if (expected.outputCheckReason !== undefined && proof.verifyReason !== expected.outputCheckReason) {
    return { ok: false, reason: '失败检查原因与输出记录不一致' }
  }
  if (
    !(
      Number.isSafeInteger(proof.dispatchRevision) &&
      Number.isSafeInteger(proof.reconcileRevision) &&
      Number.isSafeInteger(proof.verifyRevision) &&
      Number.isSafeInteger(proof.successorDispatchRevision) &&
      proof.dispatchRevision < proof.reconcileRevision &&
      proof.reconcileRevision < proof.verifyRevision &&
      proof.verifyRevision < proof.successorDispatchRevision
    )
  ) {
    return { ok: false, reason: '核回与检查事件顺序无效' }
  }
  if (!Array.isArray(proof.events) || proof.events.length !== 4) {
    return { ok: false, reason: '缺少完整的核回事件对应表' }
  }
  const [e0, e1, e2, e3] = proof.events
  if (
    !e0 ||
    !e1 ||
    !e2 ||
    !e3 ||
    e0.type !== 'dispatch' ||
    e0.eventId !== proof.runId ||
    e0.revision !== proof.dispatchRevision ||
    e0.nodeId !== expected.nodeId ||
    e0.runId !== proof.runId ||
    e0.version !== proof.version ||
    e1.type !== 'reconcile' ||
    e1.eventId !== proof.eventId ||
    e1.revision !== proof.reconcileRevision ||
    e1.nodeId !== expected.nodeId ||
    e1.runId !== proof.runId ||
    e1.version !== proof.version ||
    e1.reason !== proof.reason ||
    e1.sha256 !== proof.sha256 ||
    e2.type !== 'verify' ||
    e2.eventId !== proof.verifyEventId ||
    e2.revision !== proof.verifyRevision ||
    e2.nodeId !== expected.nodeId ||
    e2.runId !== proof.runId ||
    e2.version !== proof.version ||
    e2.ok !== false ||
    e2.reason !== proof.verifyReason ||
    e3.type !== 'dispatch' ||
    e3.eventId !== proof.successorRunId ||
    e3.revision !== proof.successorDispatchRevision ||
    e3.nodeId !== expected.nodeId ||
    e3.runId !== proof.successorRunId ||
    e3.version !== proof.successorVersion ||
    !Number.isSafeInteger(proof.successorVersion) || proof.successorVersion <= proof.version
  ) {
    return { ok: false, reason: '核回事件绑定与类型或顺序不匹配' }
  }
  const { originalPacket: a, successorPacket: b, trustedProof: replayed } = expected
  if (replayed && !isDeepStrictEqual(proof, replayed)) return { ok: false, reason: '与核心历史回放不符' }
  if (a || b) {
    if (!a || !b || [a, b].some(p => p.planId !== proof.planId || p.nodeId !== expected.nodeId ||
        !filled(p.approvalCardId) || !Array.isArray(p.inputs) || packetDigest(p) !== p.inputDigest) ||
        a.runId !== proof.runId || b.runId !== proof.successorRunId ||
        a.version !== proof.version || b.version !== proof.successorVersion ||
        !isDeepStrictEqual(a.inputs.map(i => [i.id, i.answer]), b.inputs.map(i => [i.id, i.answer])) ||
        !isDeepStrictEqual(a.materialRefs, b.materialRefs)) {
      return { ok: false, reason: '两次派发包的身份或有效路径不一致' }
    }
  }
  const extended = proof.successorVersion !== proof.version + 1 || a?.approvalCardId !== b?.approvalCardId
  if (extended) {
    const steps = proof.versionSteps
    if (!a || !b || !expected.events || !replayed || !Array.isArray(steps) ||
        steps.length !== b.version - a.version) return { ok: false, reason: '缺少逐跳回放依据' }
    let revision = proof.verifyRevision - 1
    let version = a.version
    let approval = a.approvalCardId
    for (const step of steps) {
      const event = step && expected.events[step.revision - 1]
      const cmd = event?.command
      if (!event || !cmd || event.revision !== step.revision || step.revision <= revision ||
          step.revision >= proof.successorDispatchRevision || event.actor !== step.actor ||
          event.id !== step.eventId || cmd.type !== step.command || step.nodeId !== expected.nodeId ||
          step.fromVersion !== version || step.toVersion !== version + 1 || step.fromApprovalCardId !== approval ||
          !Array.isArray(step.affectedNodeIds) || !step.affectedNodeIds.includes(expected.nodeId) ||
          !step.affectedNodeIds.includes(step.sourceNodeId) ||
          new Set(step.affectedNodeIds).size !== step.affectedNodeIds.length) {
        return { ok: false, reason: '逐跳版本或影响范围不符' }
      }
      if (event.actor === 'system' && cmd.type === 'verify' && cmd.ok === false &&
          !cmd.correction?.needsHuman && (cmd.correction?.nodeId ?? cmd.nodeId) === step.sourceNodeId) {
        if (step.toApprovalCardId !== approval) return { ok: false, reason: '自动修正不能换批准' }
      } else if (event.actor === 'user' && cmd.type === 'correctBranch' &&
          cmd.revision === step.revision - 1 && cmd.nodeId === step.sourceNodeId &&
          ['restart', 'retry', 'revise', 'supplement'].includes(cmd.action ?? '') &&
          step.toApprovalCardId === event.id) approval = event.id
      else return { ok: false, reason: '缺少有效改版事件' }
      version++
      revision = step.revision
    }
    if (approval !== b.approvalCardId || version !== b.version) return { ok: false, reason: '后继授权或版本不匹配' }
  } else if (proof.versionSteps !== undefined) return { ok: false, reason: '普通相邻同批准不应附带改版记录' }
  if (expected.events) {
    const streamCheck = verifyEventStream(expected.events, expected.planId)
    if (!streamCheck.ok) return streamCheck
    const dispIdx = expected.events.findIndex((e) => e.id === proof.runId)
    const recIdx = expected.events.findIndex((e) => e.id === proof.eventId)
    const verIdx = expected.events.findIndex((e) => e.id === proof.verifyEventId)
    const succIdx = expected.events.findIndex((e) => e.id === proof.successorRunId)
    if (dispIdx < 0 || recIdx < 0 || verIdx < 0 || succIdx < 0) {
      return { ok: false, reason: '核回事件在可信事件流中缺失' }
    }
    if (!(dispIdx < recIdx && recIdx < verIdx && verIdx < succIdx)) {
      return { ok: false, reason: '核回事件在可信事件流中的顺序无效或编号互换' }
    }
    const disp = expected.events[dispIdx]!
    const rec = expected.events[recIdx]!
    const ver = expected.events[verIdx]!
    const succ = expected.events[succIdx]!
    if (
      disp.actor !== 'system' ||
      disp.command.type !== 'dispatch' ||
      disp.command.nodeId !== expected.nodeId ||
      (disp.command.version ?? proof.version) !== proof.version ||
      disp.revision !== proof.dispatchRevision
    ) {
      return { ok: false, reason: '原轮次派发事件与节点或版本不匹配' }
    }
    const recArtifacts = rec.command.result?.artifacts
    if (
      rec.actor !== 'system' ||
      rec.command.type !== 'reconcile' ||
      rec.command.nodeId !== expected.nodeId ||
      rec.command.runId !== proof.runId ||
      rec.command.version !== proof.version ||
      rec.command.reason !== proof.reason ||
      rec.revision !== proof.reconcileRevision ||
      !Array.isArray(recArtifacts) ||
      recArtifacts.length !== 1 ||
      recArtifacts[0]?.sha256 !== proof.sha256
    ) {
      return { ok: false, reason: '核回事件与节点、轮次、版本、原因或摘要不匹配' }
    }
    if (
      ver.actor !== 'system' ||
      ver.command.type !== 'verify' ||
      ver.command.nodeId !== expected.nodeId ||
      ver.command.runId !== proof.runId ||
      (ver.command.version ?? proof.version) !== proof.version ||
      ver.command.ok !== false ||
      ver.command.reason !== proof.verifyReason ||
      ver.revision !== proof.verifyRevision
    ) {
      return { ok: false, reason: '失败检查事件与节点、轮次或原因不匹配' }
    }
    if (
      succ.actor !== 'system' ||
      succ.command.type !== 'dispatch' ||
      succ.command.nodeId !== expected.nodeId ||
      (succ.command.version ?? proof.successorVersion) !== proof.successorVersion ||
      succ.revision !== proof.successorDispatchRevision
    ) {
      return { ok: false, reason: '后继派发事件与节点或版本不匹配' }
    }
    const window = expected.events.slice(dispIdx + 1, succIdx)
    if (window.some(e => e.command.type === 'dispatch' && e.command.nodeId === expected.nodeId) ||
        (!extended && ver.command.correction?.needsHuman) ||
        (ver.correctionVersion === 1 && !replayed && window.some(e =>
          e.command.type === 'correctBranch' && e.command.action !== 'stop' && e.command.nodeId === expected.nodeId))) {
      return { ok: false, reason: '遗漏派发或未证明的批准变更' }
    }
    const recCount = window.filter(
      (e) =>
        e.actor === 'system' &&
        e.command.type === 'reconcile' &&
        e.command.nodeId === expected.nodeId &&
        e.command.runId === proof.runId,
    ).length
    const verCount = window.filter(
      (e) =>
        e.actor === 'system' &&
        e.command.type === 'verify' &&
        e.command.nodeId === expected.nodeId &&
        e.command.runId === proof.runId,
    ).length
    if (recCount !== 1 || verCount !== 1) {
      return { ok: false, reason: '核回或检查事件在同轮次区间内不唯一' }
    }
  }
  return { ok: true }
}
