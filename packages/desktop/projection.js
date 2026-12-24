// Formal service projection and validation layer for Hive Desktop (v1).
// Pure module: zero DOM access, zero network calls, zero offline simulation.
// Preserves R4 primitives (planId, revision, requestId, nodeId, runId, card.version,
// card.manifest, command.previewed) and extends with coordinated v1 fields.

const VALID_STATUSES = new Set([
  'planned',
  'running',
  'waiting',
  'paused',
  'done',
  'failed',
])

const MANIFEST_FIELDS = ['nodeId', 'runId', 'version', 'path', 'sha256']

const CARD_KIND_LABELS = {
  recovery: '中断待核对',
  decision: '决策',
  signoff: '签收',
  plan: '计划确认',
  change: '策略或指令变更',
  budget: '预算',
  timeout: '超时',
  failure: '执行失败',
}

const TERMINAL_PROGRESS = {
  completed: '已完成，无需签收',
  cancelled: '计划已取消',
  stopped: '已停止，无待执行工作',
  redraft: '缺少交付物，需重新规划',
  isolated: '历史记录异常已隔离（只读）',
}

const VALID_DRAFT_OK = new Set(['ok', 'valid', 'repaired'])
const VALID_DRAFT_AMBIGUOUS = new Set(['ambiguous', 'needs_clarification'])
const VALID_DRAFT_TIMEOUT = new Set(['timeout', 'unavailable'])
const VALID_DRAFT_REVISION = new Set(['missing_deliverable', 'needs_revision', 'needs_repair'])
const BLOCKED_LEGACY_ORIGINS = new Set(['legacy', 'history', 'legacy_event'])

function validId(v) {
  return typeof v === 'string' && v.trim().length > 0
}

function isHex64(v) {
  return typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)
}

function normalizeWithdrawal(w, nodeId) {
  if (!w || typeof w !== 'object') return null
  const reason = validId(w.reason) ? w.reason.trim() : ''
  const originalQuestion = validId(w.originalQuestion)
    ? w.originalQuestion.trim()
    : ''
  if (!reason && !originalQuestion) return null
  const basisObj =
    w.basis && typeof w.basis === 'object' ? normalizeBasis(w.basis) : null
  const basisText = validId(w.basis)
    ? w.basis.trim()
    : basisObj?.summary ?? ''
  return {
    nodeId: w.nodeId ?? nodeId ?? null,
    cardId: validId(w.cardId) ? w.cardId.trim() : null,
    cardVersion: Number.isInteger(w.cardVersion) ? w.cardVersion : null,
    questionVersion: w.questionVersion ?? null,
    originalQuestion,
    reason,
    recommendation: validId(w.recommendation) ? w.recommendation.trim() : '',
    recommendedOptionId: validId(w.recommendedOptionId)
      ? w.recommendedOptionId.trim()
      : null,
    evidenceVersion: w.evidenceVersion ?? null,
    basis: basisText,
    basisDetail: basisObj,
    at: validId(w.at) ? w.at : '',
    actor: 'system',
  }
}

// Single source of truth for attribution: separates system recommendation,
// system withdrawal, user choice/correction, user material, and user signoff.
// Never infer user approval/decision from bare presence of node.answer.
export function classifyNodeOutcome(n) {
  if (!n || typeof n !== 'object') return null
  if (n.research?.checking || n.decisionRecord?.outcome === 'gap_blocked') return null
  if (n.kind === 'signoff') {
    return {
      kind: 'user_signoff',
      label: '本人签收',
      shortTag: '已签收',
      isUserDecision: false,
      isSystem: false,
    }
  }
  if (n.kind === 'user') {
    return {
      kind: 'user_material',
      label: '本人材料',
      shortTag: '已提供材料',
      isUserDecision: false,
      isSystem: false,
    }
  }
  const rec = n.decisionRecord
  if (rec?.actor === 'user') {
    if (rec.outcome === 'corrected') {
      return {
        kind: 'user_corrected',
        label: '本人纠正决定',
        shortTag: '已纠正',
        isUserDecision: true,
        isSystem: false,
      }
    }
    return {
      kind: 'user_decision',
      label: '本人选择',
      shortTag: '已选',
      isUserDecision: true,
      isSystem: false,
    }
  }
  if (n.withdrawal || rec?.outcome === 'withdrawn') {
    return {
      kind: 'system_withdrawn',
      label: '系统撤回',
      shortTag: '系统撤回',
      isUserDecision: false,
      isSystem: true,
    }
  }
  if (rec?.actor === 'system') {
    return {
      kind: 'system_recommended',
      label: '系统推荐',
      shortTag: '系统推荐',
      isUserDecision: false,
      isSystem: true,
    }
  }
  if (n.kind === 'decision' && validId(n.answer)) {
    return {
      kind: 'user_decision',
      label: '本人选择',
      shortTag: '已选',
      isUserDecision: true,
      isSystem: false,
    }
  }
  return null
}

// A background observation is not itself a question or a request for evidence.
function needsEvidence(n) {
  return !n.branchStopped && n.status === 'waiting' && !n.research?.checking && Boolean(
    n.decision?.basis?.gap || n.decision?.basis?.conflict || n.research?.issue ||
    n.decisionRecord?.outcome === 'gap_blocked' ||
    (n.kind === 'decision' && n.phase === 'waiting_external' && !n.withdrawal))
}

export function hasEvidenceGapOrConflict(plan) {
  const issue = plan?.nodes?.find(needsEvidence)
  return issue?.decision?.basis?.conflict ? 'conflict' : issue ? 'gap' : ''
}

// Compute original-node correction eligibility and currently bound question/evidence versions
// (aligned with hive-progress engine.ts & hive-connect PROTOCOL.md /api/correctDecision).
export function canCorrectDecisionNode(plan, node) {
  if (!validId(plan?.id) || !validId(node?.id))
    return { allowed: false, reason: '缺少计划或节点标识，请刷新核对' }
  if (!Number.isSafeInteger(plan.revision) || plan.revision < 1)
    return { allowed: false, reason: '缺少当前有效计划版本，请刷新核对' }
  if (plan.isolated || plan.readOnly)
    return { allowed: false, reason: '只读或隔离历史计划禁止纠正判断' }
  if (plan.stage !== 'active' || plan.needsReview || node.branchStopped)
    return { allowed: false, reason: '当前计划非进行中或存在待核对中断，暂不可纠正' }
  if (node.kind !== 'decision' || node.phase !== 'done')
    return { allowed: false, reason: '仅已完成或已系统撤回的决策节点支持原节点纠正' }
  if (node.decision?.allowCorrection === false)
    return { allowed: false, reason: '该决策节点已禁止纠正（allowCorrection=false）' }

  // A withdrawal or answer describes a past choice. Only the live spec can
  // bind the two versions together after subsequent evidence updates.
  const { questionVersion, evidenceVersion } = node.decision ?? {}
  if (!Number.isSafeInteger(questionVersion) || questionVersion < 1 || !validId(evidenceVersion)) {
    return {
      allowed: false,
      reason: '缺少当前有效问题版本或证据版本，请刷新核对后再决定',
    }
  }
  return {
    allowed: true,
    reason: '',
    questionVersion,
    evidenceVersion,
  }
}

export function buildCorrectDecisionRequest(plan, node, note, condition = null) {
  const check = canCorrectDecisionNode(plan, node)
  if (!check.allowed) throw Error(check.reason)
  const cleanNote = String(note ?? '').trim()
  if (!cleanNote || cleanNote.length > 8000)
    throw Error('纠正意见不能为空且不能超过 8000 字')
  const command = {
    type: 'correctDecision',
    nodeId: node.id,
    questionVersion: check.questionVersion,
    evidenceVersion: check.evidenceVersion,
    note: cleanNote,
  }
  if (condition && typeof condition === 'object') {
    command.condition = structuredClone(condition)
  }
  return { actor: 'user', command }
}

function normalizeBasis(basis) {
  if (!basis || typeof basis !== 'object') return null
  const columns = Array.isArray(basis.columns)
    ? basis.columns.map((c) => String(c ?? ''))
    : []
  const rows = Array.isArray(basis.rows)
    ? basis.rows
        .filter((r) => Array.isArray(r))
        .map((r) => r.map((c) => String(c ?? '')))
    : []
  const sources = Array.isArray(basis.sources)
    ? basis.sources
        .map((s) => {
          if (typeof s === 'string') return { title: s, ref: '', verifiedAt: '' }
          if (s && typeof s === 'object' && validId(s.title || s.ref)) {
            return {
              title: String(s.title ?? s.ref),
              ref: String(s.ref ?? ''),
              verifiedAt: String(s.verifiedAt ?? ''),
            }
          }
          return null
        })
        .filter(Boolean)
    : []
  return {
    summary: validId(basis.summary) ? basis.summary.trim() : '',
    columns,
    rows,
    sources,
    gap: validId(basis.gap) ? basis.gap.trim() : '',
    conflict: validId(basis.conflict) ? basis.conflict.trim() : '',
  }
}

function normalizeDecisionSpec(spec, node) {
  if (!spec || typeof spec !== 'object') return null
  const options = Array.isArray(spec.options)
    ? spec.options
        .map((opt, idx) => {
          if (typeof opt === 'string') {
            return {
              key: String.fromCharCode(65 + idx),
              label: opt,
              value: opt,
              detail: '',
            }
          }
          if (
            opt &&
            typeof opt === 'object' &&
            validId(opt.label || opt.note || opt.value)
          ) {
            const value = String(opt.note ?? opt.value ?? opt.label)
            const label = String(opt.label ?? opt.note ?? opt.value)
            return {
              id: validId(opt.id) ? opt.id.trim() : String(idx),
              key: validId(opt.key)
                ? opt.key.trim()
                : String.fromCharCode(65 + idx),
              label,
              value,
              detail: validId(opt.detail)
                ? opt.detail.trim()
                : validId(opt.tradeoff)
                  ? opt.tradeoff.trim()
                  : '',
            }
          }
          return null
        })
        .filter(Boolean)
    : Array.isArray(node?.choices)
      ? node.choices.map((c, idx) => ({
          key: String.fromCharCode(65 + idx),
          label: c,
          value: c,
          detail: '',
        }))
      : []

  return {
    questionVersion: spec.questionVersion ?? null,
    evidenceVersion: spec.evidenceVersion ?? null,
    prompt: validId(spec.prompt)
      ? spec.prompt.trim()
      : validId(node?.instruction)
        ? node.instruction.trim()
        : node?.title ?? '',
    recommendation: validId(spec.recommendation)
      ? spec.recommendation.trim()
      : '',
    hint: validId(spec.hint) ? spec.hint.trim() : '',
    scope:
      spec.scope === 'plan'
        ? '仅本次计划有效'
        : validId(spec.scope)
          ? spec.scope.trim()
          : '仅本次计划有效',
    allowFreeReply: spec.allowFreeReply === true,
    allowCorrection: spec.allowCorrection !== false,
    manualRequired:
      spec.manualRequired === true ||
      spec.requireUserDecision === true ||
      node?.manual === true ||
      node?.requireUserDecision === true,
    options,
    basis: normalizeBasis(spec.basis),
    answeredAt: validId(spec.answeredAt) ? spec.answeredAt : '',
    answeredEvidenceVersion: spec.answeredEvidenceVersion ?? null,
  }
}

function normalizeMaterials(materials, contextFiles) {
  const list = []
  const seen = new Set()
  function add(m, legacyName = false) {
    if (!validId(m?.name)) return
    const name = m.name.trim()
    const id = validId(m.id) ? m.id : null
    const sha256 = validId(m.sha256) ? m.sha256 : null
    // Anonymous files can have the same name and different origins. Never
    // carry a verification mark across such rows or persist their bodies.
    const key = JSON.stringify(id || sha256 ? [id, sha256] :
      [null, null, name, legacyName ? null : [m.source, m.content, m.kind, m.size]])
    if (seen.has(key)) return
    seen.add(key)
    // Whitelist metadata. File bodies and invented verification flags never
    // enter local draft storage or a subsequent copy request.
    list.push({
      name,
      ...(id && { id }),
      ...(sha256 && { sha256 }),
      ...(typeof m.source === 'string' && { source: m.source }),
      ...(typeof m.verified === 'boolean' && { verified: Boolean(id || sha256) && m.verified }),
      ...((typeof m.size === 'string' || Number.isFinite(m.size)) && { size: m.size }),
      ...(validId(m.kind) && { kind: m.kind }),
    })
  }
  if (Array.isArray(materials))
    for (const m of materials) add(typeof m === 'string' ? { name: m, kind: '材料' } : m, typeof m === 'string')
  if (Array.isArray(contextFiles)) {
    for (const name of contextFiles) add({ name, kind: '上下文' }, true)
  }
  return list
}

function currentMaterials(item) {
  const replan = item.origin === 'replan' || item.fromPlanId || item.fromSummary
  const explicit = Array.isArray(item.materials) && replan
  return normalizeMaterials(item.materials, explicit ? null : item.contextFiles)
}

// Hash the exact supplied bytes once per returned snapshot. A digest is
// evidence of a match only inside this snapshot, never an authorization.
export async function checkedOriginals(raw) {
  const checked = new Set()
  if (!Array.isArray(raw?.materials) || !Array.isArray(raw.nodes)) return checked
  const requested = new Set(raw.nodes.flatMap(n => Array.isArray(n.materialRefs)
    ? n.materialRefs.map(ref=>JSON.stringify([ref?.id,ref?.sha256])) : []))
  if (!requested.size) return checked
  await Promise.all(raw.materials.map(async m=>{
    if (typeof m?.content!=='string' || !m.content.trim() || m.verified===false ||
        !requested.has(JSON.stringify([m.id,m.sha256]))) return
    try {
      const bytes = new TextEncoder().encode(m.content)
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))
      if (Array.from(digest,b=>b.toString(16).padStart(2,'0')).join('')===m.sha256) checked.add(m)
    } catch {
      // Missing Web Crypto or unavailable original content fails closed.
    }
  }))
  return checked
}

function materialScope(node,materials,checked) {
  const refs=node.materialRefs
  const items=[]
  const eligible=['ai','tool'].includes(node.kind) && node.toolId!=='verify.review' &&
    ['material','deliverable'].includes(node.purpose)
  if (refs==null) return {state:'undeclared',items,eligible}
  const invalid={state:'invalid',items:[],eligible}
  if (!Array.isArray(refs)) return invalid
  if (!refs.length) return {state:'empty',items,eligible}
  if (!eligible || !Array.isArray(materials)) return invalid
  const seen=new Set()
  for (const ref of refs) {
    if (!validId(ref?.id) || typeof ref.sha256!=='string' || !/^[a-f0-9]{64}$/.test(ref.sha256) ||
        Object.keys(ref).length!==2) return invalid
    const matches=materials.filter(m=>m?.id===ref.id && m.sha256===ref.sha256)
    const [m]=matches
    if (matches.length!==1 || seen.has(m) || !checked?.has?.(m) || m.verified===false) return invalid
    seen.add(m)
    items.push({name:m.name || m.id,id:m.id,sha256:m.sha256})
  }
  return {state:'declared',items,eligible}
}

// Source links are explanatory. They never supply a decision, authorization
// or verification result, and never change the draft sent for confirmation.
function researchContext(node, nodes, materials, checked, stoppedIds) {
  const refs = node.researchEvidenceNodeIds
  if (refs == null || (Array.isArray(refs) && !refs.length)) return null
  const invalid = { invalid: true, links: [], documents: [] }
  if (!Array.isArray(refs) || node.kind !== 'decision' || node.capability !== 'human.choose')
    return invalid
  const byId = new Map(nodes.map(n => [n.id, n]))
  const ancestors = new Set(Array.isArray(node.dependsOn) ? node.dependsOn : [])
  for (const id of ancestors) {
    const parents = byId.get(id)?.dependsOn
    if (Array.isArray(parents)) for (const parent of parents) ancestors.add(parent)
  }
  const links = []
  const documents = []
  for (const id of new Set(refs)) {
    const source = byId.get(id)
    if (!validId(id) || id === node.id || !ancestors.has(id) ||
        source?.purpose !== 'material' || !['ai', 'tool'].includes(source.kind))
      return invalid
    links.push({ id, title: source.title })
    if (source.branchStopped || stoppedIds?.has(id) || source.status!=='done' || source.phase!=='done') continue
    const scope=materialScope(source,materials,checked)
    for (const item of scope.items) {
      const m=materials.find(x=>x?.id===item.id && x.sha256===item.sha256)
      if (!documents.includes(m)) documents.push(m)
    }
    // Only an effective tool result can be a direct primary source. An AI
    // summary or the checking step never grants access to another original.
    if (source.kind!=='tool' || source.toolId==='verify.review') continue
    for (const output of source.outputs ?? []) {
      if (!source.current || output.runId !== source.current || output.version !== source.version || !output.check?.ok) continue
      for (const a of output.artifacts ?? []) {
        documents.push({ id: a.id, name: a.path || source.title, sha256: a.sha256, content: a.text })
      }
    }
  }
  const waiting = node.phase === 'waiting_external' && !node.decision && !node.decisionRecord
  return {
    links,
    documents,
    checking: waiting && !node.researchError,
    issue: waiting && node.researchError ? node.blocker || '调研依据待核实' : '',
  }
}

function deriveSummary(p, nodes, cards, todos, isolated, readOnly, isolationReason, withdrawals) {
  if (p.stage === 'stopped') return p.summary || '已停止，无待执行工作'
  if (!readOnly && p.stage === 'active' && !p.needsReview && !cards.length && !todos.length) {
    const issue = nodes.find(n => n.research?.issue)
    if (issue) return issue.research.issue
    const checking = nodes.find(n => n.research?.checking)
    if (checking) return '调研依据核验中 · ' + checking.title
  }
  if (validId(p.summary)) return p.summary.trim()
  if (isolated) {
    return '已隔离只读 · ' + (isolationReason || '历史记录存在歧义，不可补签')
  }
  if (readOnly) {
    return '只读历史 · ' + (validId(p.progress) ? p.progress : '未绑定规划器')
  }
  if (p.stage === 'redraft') {
    return '缺少交付物 · ' + (validId(p.feedback) ? p.feedback : '需重新规划')
  }
  if (p.stage === 'completed') return '已完成，无需签收'
  if (p.stage === 'cancelled') return '计划已取消'
  if (p.stage === 'signed') {
    const count = (p.signed ?? []).reduce(
      (acc, s) => acc + (s.manifest?.length ?? s.outputs?.length ?? 0),
      0,
    )
    return count > 0 ? `已签收 · ${count} 件成品` : '已签收'
  }

  const name = (id) => nodes.find((n) => n.id === id)?.title ?? id
  const recovery = cards.find((c) => c.kind === 'recovery')
  if (recovery) return '待核对中断执行 · ' + name(recovery.nodeId)

  const signoff = cards.find((c) => c.kind === 'signoff')
  if (signoff) {
    if (!signoff.manifest?.length) return '交付清单待核对'
    return `已完成检查 · ${signoff.manifest.length} 件成品待签收`
  }

  const decision = cards.find((c) => c.kind === 'decision')
  if (decision) {
    const dNode = nodes.find((n) => n.id === decision.nodeId)
    const spec = normalizeDecisionSpec(decision.decision ?? dNode?.decision, dNode)
    if (spec?.basis?.gap) return '缺少可比证据 · 待核实'
    if (spec?.basis?.conflict) return '证据存在冲突 · 待核实'
    const shared = nodes.filter(
      (n) => n.purpose === 'material' || n.reusable === true,
    )
    const sharedRunning = shared.some((n) => n.status === 'running')
    const sharedReady =
      shared.length > 0 && shared.every((n) => n.status === 'done')
    if (sharedRunning) return '等你选择 · 共用材料整理中'
    if (sharedReady) {
      return (
        '共用材料已备好 · ' +
        (validId(p.eta) ? p.eta.trim() : '待选择后更新')
      )
    }
    // Old cards provide only targets. Use them for the label without
    // inventing an answerable node or a missing version.
    const label = decision.nodeId ? name(decision.nodeId) : decision.targets?.map(name).join('、')
    return label ? '等你选择 · ' + label : '等你选择'
  }

  const gapNode = nodes.find(needsEvidence)
  if (gapNode) {
    return gapNode.decision?.basis?.conflict
      ? '证据存在冲突 · 待核实'
      : '缺少可比证据 · 待核实'
  }

  if (todos.length > 0) return '待本人补材料 · ' + name(todos[0].nodeId)

  const change = cards.find((c) => c.kind === 'change')
  if (change) return '策略或指令变更待确认'

  if (validId(p.progress)) return p.progress.trim()

  const running = nodes.find((n) => n.status === 'running')
  if (running) {
    if (withdrawals.length > 0) {
      return `已撤回旧问题 · 推进中：${running.title}`
    }
    return `推进中 · ${running.title}`
  }

  const done = nodes.filter((n) => n.status === 'done').length
  return `${done}/${nodes.length} 步完成`
}

// A change card approves the entire proposal. Its version is independent
// of the plan revision and can change when a prerequisite is answered.
function projectChange(p, nodes, cards, readOnly, stopped) {
  const proposal=p.proposal
  const tickets=cards.filter(c=>c.kind==='change')
  if (!proposal && !tickets.length) return null
  const card=tickets.length===1 ? tickets[0] : null
  const affected=Array.isArray(proposal?.affected) ? proposal.affected : []
  const entries=Array.isArray(proposal?.changes) ? proposal.changes : []
  const current=id=>nodes.find(n=>n.id===id)
  const unique=ids=>Array.isArray(ids) && ids.length>0 && new Set(ids).size===ids.length &&
    ids.every(id=>validId(id) && nodes.filter(n=>n.id===id).length===1)
  const exactTargets=ids=>unique(ids) && ids.length===affected.length && ids.every(id=>affected.includes(id))
  const inbox=p.inbox?.decisions
  const listed=Array.isArray(inbox) ? inbox.filter(c=>c.kind==='change') : []
  const targets=entries.map(e=>e?.nodeId)
  const rows=entries.map(e=>{
    const n=current(e?.nodeId)
    return {nodeId:e?.nodeId,title:n?.title,version:n?.version,
      original:n?.instruction, instruction:e?.instruction,
      policy:n?.policy, why:n?.why, gate:n?.gate, strategy:e?.strategy}
  })
  const available=!readOnly && p.stage==='active' && !p.needsReview &&
    validId(p.id) && Number.isSafeInteger(p.revision) && p.revision>0 &&
    validId(proposal?.id) && (!proposal.planId || proposal.planId===p.id) &&
    !proposal.saving?.length && !proposal.saveErrors?.length &&
    unique(affected) && unique(targets) && affected.every(id=>!stopped.has(id) && !current(id).needsReview) &&
    rows.every((r,i)=>affected.includes(r.nodeId) &&
      (entries[i].version==null || entries[i].version===r.version) &&
      (entries[i].nodeVersion==null || entries[i].nodeVersion===r.version) &&
      (p.ruleVersion!=='hive-v1' || (Number.isSafeInteger(r.version) && r.version>0 &&
        (r.instruction==null || validId(r.original)))) &&
      (r.instruction!=null || r.strategy!=null) &&
      (r.instruction==null || validId(r.instruction)) &&
      (r.strategy==null || validId(r.strategy.policy))) &&
    validId(card?.id) && cards.filter(c=>c.id===card.id).length===1 &&
    (!card.planId || card.planId===p.id) && (!card.proposalId || card.proposalId===proposal.id) &&
    (!card.nodeId || affected.includes(card.nodeId)) &&
    (!Number.isSafeInteger(p.issued) || card.version<=p.issued) &&
    Number.isSafeInteger(card.version) && card.version>0 && exactTargets(card.targets) &&
    (inbox==null || (listed.length===1 && listed[0].id===card.id &&
      listed[0].version===card.version && exactTargets(listed[0].targets)))
  const binding=available ? JSON.stringify([p.id,p.revision,card.id,card.version,card.targets,
    proposal.id,proposal.reason,proposal.inputs,affected,rows]) : null
  return {id:proposal?.id,reason:proposal?.reason,affected,rows,card,binding,locked:!available}
}

// project(state) is authoritative about active targets. An unqualified waiting
// status in a minimal JSON response does not by itself imply observation.
export function toTimeline(p, checked) {
  const isolated =
    p?.stage === 'isolated' ||
    p?.isolated === true ||
    p?.quarantined === true ||
    p?.legacyStatus === 'isolated'
  if (!p?.id || !p.name || (!isolated && !Array.isArray(p.nodes)))
    throw Error('缺少计划标识、名称或阶段')
  const rawNodes = Array.isArray(p.nodes) ? p.nodes : []
  const readOnly =
    isolated || p.readOnly === true || p.legacyStatus === 'readonly'
  const verifiableHistory =
    p.verifiableHistory && typeof p.verifiableHistory === 'object'
      ? {
          eventCount: Number.isInteger(p.verifiableHistory.eventCount)
            ? p.verifiableHistory.eventCount
            : null,
          errorCode: validId(p.verifiableHistory.errorCode)
            ? p.verifiableHistory.errorCode.trim()
            : '',
          materials: normalizeMaterials(p.verifiableHistory.materials, []),
          decisions: Array.isArray(p.verifiableHistory.decisions)
            ? p.verifiableHistory.decisions
            : [],
          canReplanCopy: p.verifiableHistory.canReplanCopy !== false,
          insufficientReason: validId(p.verifiableHistory.insufficientReason)
            ? p.verifiableHistory.insufficientReason.trim()
            : '',
          rawEventsSha256: validId(p.verifiableHistory.rawEventsSha256)
            ? p.verifiableHistory.rawEventsSha256.trim()
            : '',
        }
      : null
  const isolationReason = validId(p.isolationReason)
    ? p.isolationReason.trim()
    : isolated
      ? validId(p.progress)
        ? p.progress.trim()
        : '历史记录存在签收或规则歧义，已隔离为只读，禁止补签或重派'
      : ''

  const rawCards =
    p.cards ?? [...(p.inbox?.decisions ?? []), ...(p.inbox?.signoffs ?? [])]

  const withdrawals = []
  const seenWithdrawal = new Set()
  const addWithdrawal = (w, nodeId) => {
    const nw = normalizeWithdrawal(w, nodeId)
    if (!nw) return
    const key = JSON.stringify([
      nw.nodeId,
      nw.cardId,
      nw.cardVersion,
      nw.questionVersion,
      nw.evidenceVersion,
      nw.originalQuestion,
      nw.reason,
      nw.at,
    ])
    if (!seenWithdrawal.has(key)) {
      seenWithdrawal.add(key)
      withdrawals.push(nw)
    }
  }

  if (Array.isArray(p.withdrawals)) {
    for (const w of p.withdrawals) addWithdrawal(w, w?.nodeId)
  }

  const corrections = Array.isArray(p.corrections) ? p.corrections.filter(c => c && validId(c.id)) : []
  const stoppedIds = new Set(Array.isArray(p.stoppedNodeIds) ? p.stoppedNodeIds : [])
  for (const n of rawNodes) if (n.branchStopped === true) stoppedIds.add(n.id)
  const research = new Map(rawNodes.map(n => [n.id, researchContext(n,rawNodes,p.materials,checked,stoppedIds)]))
  const handoffs = readOnly || p.stage !== 'active' ? [] : corrections.filter(c =>
    !stoppedIds.has(c.nodeId) &&
    c.status === 'needs_user' && Array.isArray(c.actions) &&
    c.actions.some(a => ['restart', 'revise', 'retry', 'supplement', 'stop'].includes(a)) &&
    rawNodes.some(n => n.id === c.nodeId))
  // A pending correction does not imply a user action. Some older summaries
  // were written before the parallel runs or their checks had finished.
  const pending = readOnly || p.stage !== 'active' ? [] : corrections.filter(c =>
    c.status==='needs_user' && !stoppedIds.has(c.nodeId) && !handoffs.includes(c))
  const pendingIds = new Set(pending.flatMap(c=>Array.isArray(c.affectedNodeIds)?c.affectedNodeIds:[]))
  const checks = new Set(Array.isArray(p.inbox?.checks) ? p.inbox.checks : [])
  const activeCards =
    readOnly ||
    ['redraft', 'completed', 'cancelled', 'isolated', 'stopped'].includes(p.stage)
      ? []
      : rawCards.filter((c) => {
          if (stoppedIds.has(c.nodeId)) return false
          if (c?.status === 'withdrawn' || c?.withdrawal) {
            const wRaw = c.withdrawal ?? {
              originalQuestion: c.prompt ?? '',
              reason: c.withdrawReason ?? '系统已撤回该问题',
              questionVersion: c.questionVersion ?? c.version,
              evidenceVersion: c.evidenceVersion,
            }
            addWithdrawal(
              {
                ...wRaw,
                cardId: wRaw.cardId ?? c.id,
                cardVersion: wRaw.cardVersion ?? c.version,
              },
              c.nodeId,
            )
            return false
          }
          if (c.kind === 'decision' && research.get(c.nodeId)) {
            const n = rawNodes.find(n => n.id === c.nodeId)
            if (research.get(c.nodeId).invalid || n.phase !== 'waiting_human' || !(n.decision || c.decision))
              return false
          }
          return true
        })

  const changeReview = projectChange(p,rawNodes,activeCards,readOnly,stoppedIds)
  const name = (id) => rawNodes.find((n) => n.id === id)?.title ?? id

  const nodes = rawNodes.map((n, idx) => {
    if (!isolated && (!n.id || !n.title || !VALID_STATUSES.has(n.status)))
      throw Error('阶段缺少标识、名称或有效状态，请返回 project(state)')
    const safeStatus = VALID_STATUSES.has(n?.status) ? n.status : 'paused'
    const safeId = validId(n?.id) ? n.id : 'legacy-node-' + idx
    const safeTitle = validId(n?.title) ? n.title : '历史阶段 ' + (idx + 1)
    n = { ...n, id: safeId, title: safeTitle, status: safeStatus }

    if (n.withdrawal) addWithdrawal(n.withdrawal, n.id)
    const nodeWithdrawals = withdrawals.filter((w) => w.nodeId === n.id)
    const nodeWithdrawal =
      normalizeWithdrawal(n.withdrawal, n.id) ??
      nodeWithdrawals.at(-1) ??
      null

    const item = changeReview?.rows.find(c=>c.nodeId===n.id)
    const suggestion = item
      ? {
          id: changeReview.id,
          status: 'pending',
          policy: item.strategy?.policy,
          instruction: item.instruction,
          why: [changeReview.reason, item.strategy?.why].filter(Boolean).join(' · '),
          locked: changeReview.locked,
        }
      : n.suggestion
        ? { ...n.suggestion, locked: true }
        : undefined

    const artifacts =
      n.artifacts ??
      (n.outputs ?? []).flatMap((o) =>
        (o.artifacts ?? []).map((a) => ({
          name: a.path,
          path: a.path,
          sha256: a.sha256,
          runId: o.runId,
          historical: o.runId !== n.current,
          version: o.version,
          check: o.check,
          summary: o.summary,
          at: o.at,
          text:
            a.text ??
            [o.summary, a.path, a.sha256, '服务未返回正文'].join('\n'),
        })),
      )

    const cardForNode = activeCards.find(
      (c) => c.kind === 'decision' && c.nodeId === n.id,
    )
    const decision = normalizeDecisionSpec(
      n.phase === 'done' ? n.decision : (cardForNode?.decision ?? n.decision),
      n,
    )

    return {
      ...n,
      branchStopped: stoppedIds.has(n.id),
      submittedStatus: n.phase==='submitted' && !stoppedIds.has(n.id) && !n.needsReview
        ? p.stage==='tripped' ? '已提交，扩额后核验' : checks.has(n.id) ? '等待系统核验' : '已提交' : '',
      materialScope: materialScope(n,p.materials,checked),
      handoff: handoffs.find(c => c.nodeId === n.id),
      suggestion,
      artifacts,
      research: research.get(n.id),
      decision,
      decisionRecord: n.decisionRecord ?? null,
      withdrawal: nodeWithdrawal,
      withdrawals: nodeWithdrawals,
      reusable:
        (n.reusable === true || n.purpose === 'material') &&
        n.optionExclusive !== true,
      optionExclusive: n.optionExclusive === true,
      requiresExplicitAuthorization: n.requiresExplicitAuthorization === true,
      actor: n.actor ?? n.executor,
      input: n.input ?? n.instruction,
      round: n.round ?? n.rounds,
      blocker: n.blocker ?? n.waiting?.reason,
      status: n.needsReview ? 'waiting' : n.status,
      startAt: n.startAt ?? n.startedAt,
      endAt: n.endAt ?? n.endedAt,
      confirmed: n.confirmed !== false && (!p.stage || p.stage === 'active'),
      activeTarget:
        n.status === 'waiting' &&
        p.strategies?.some(
          (g) => g.policy === n.policy && g.targets.some((t) => t.id === n.id),
        ),
      observing:
        n.observing ??
        (n.phase === 'waiting_external' ||
          p.inbox?.observations?.includes(n.id)),
    }
  })

  const waiting = activeCards.map(
    (c) =>
      (c.kind === 'signoff' && !c.manifest?.length
        ? '交付清单待核对'
        : (CARD_KIND_LABELS[c.kind] ?? c.kind)) +
      ' · ' +
      (c.nodeId ? name(c.nodeId) : c.targets?.map(name).join('、') || p.name),
  )

  const todos = readOnly || p.stage==='tripped'
    ? []
    : nodes
        .filter((n) => n.phase === 'waiting_user' && !n.branchStopped && p.stage !== 'stopped')
        .map((n) => ({
          kind: 'material',
          nodeId: n.id,
          version: n.version,
          targets: [],
        }))

  waiting.push(...todos.map((t) => '本人补材料 · ' + name(t.nodeId)))

  const outputs = nodes.flatMap((n) =>
    n.artifacts.map((a) => a.name + ' v' + a.version),
  )

  const missingManifest = activeCards.some(
    (c) => c.kind === 'signoff' && !c.manifest?.length,
  )
  const progress =
    TERMINAL_PROGRESS[p.stage] ??
    (isolated
      ? isolationReason
      : missingManifest
        ? '交付清单待核对'
        : p.progress)

  const doneCount = nodes.filter((n) => n.status === 'done').length
  const totalCount = Math.max(1, nodes.length)
  const progressStats = {
    done: doneCount,
    total: nodes.length,
    pct: Math.round((doneCount / totalCount) * 100),
  }

  const sharedMaterials = nodes.filter((n) => n.reusable)
  const sharedMaterialState = {
    count: sharedMaterials.length,
    done: sharedMaterials.filter((n) => n.status === 'done').length,
    running: sharedMaterials.some((n) => n.status === 'running'),
    ready:
      sharedMaterials.length > 0 &&
      sharedMaterials.every((n) => n.status === 'done'),
  }

  const pendingNodes = nodes.filter(n=>pendingIds.has(n.id) && !n.branchStopped)
  const inFlight = nodes.filter(n=>!n.branchStopped && n.phase==='running').map(n=>n.title)
  const submitted = nodes.filter(n=>n.submittedStatus).map(n=>n.title)
  const budgetWait = p.stage==='tripped' ? [
    inFlight.length && '在途任务仍可返回 · '+inFlight.join('、'),
    submitted.length && '已提交，扩额后核验 · '+submitted.join('、'),
  ].filter(Boolean).join('。') : ''
  const running = pendingNodes.filter(n=>n.phase==='running').map(n=>n.title)
  const reviewing = pendingNodes.filter(n=>n.submittedStatus && checks.has(n.id)).map(n=>n.title)
  // A successful budget extension can reopen checks without any correction
  // or decision card. Only count live submissions in the actual check queue.
  const activeChecks = !readOnly && p.stage==='active'
    ? nodes.filter(n=>n.submittedStatus && checks.has(n.id)).map(n=>n.title) : []
  const checksOnly = activeChecks.length && !pending.length && !handoffs.length &&
    !waiting.length && !p.needsReview && !nodes.some(n=>n.needsReview || needsEvidence(n) ||
      n.suggestion?.status==='pending' || n.research?.issue)
  const waitingOnSystem = pending.length ? [
    running.length && '等待并行任务返回 · '+running.join('、'),
    reviewing.length && '等待系统核验 · '+reviewing.join('、'),
  ].filter(Boolean).join('。') || '纠错已暂停，等待状态更新'
    : checksOnly ? '等待系统核验 · '+activeChecks.join('、') : ''
  const attention = activeCards.find(c => c.kind === 'budget' || c.kind === 'failure')
  const summary = handoffs.length ? '待你接手 · ' + (handoffs[0].reason || name(handoffs[0].nodeId))
    : attention ? (attention.kind === 'budget' ? '预算待确认' : '执行失败 · 可重试')
    : changeReview && !readOnly && p.stage==='active' && !todos.length && activeCards.every(c=>c.kind==='change')
      ? (changeReview.locked ? '变更提案待核对' : '变更提案待你处理') + ' · ' +
        (changeReview.rows.map(r=>r.title).filter(Boolean).join('、') || p.name)
    : waitingOnSystem ? waiting[0] || waitingOnSystem
    : deriveSummary(
    p,
    nodes,
    activeCards,
    todos,
    isolated,
    readOnly,
    isolationReason,
    withdrawals,
  )

  const isWaiting =
    !readOnly && p.stage !== 'stopped' &&
    (p.stage === 'redraft' ||
      missingManifest ||
      activeCards.length > 0 ||
      todos.length > 0 ||
      nodes.some((n) => !n.branchStopped && n.suggestion?.status === 'pending') ||
      handoffs.length > 0 ||
      nodes.some(needsEvidence))

  // An isolated listing may have only a placeholder []. A replan's own
  // materials array, including [], is authoritative over historical context.
  const materials = isolated && !p.materials?.length && verifiableHistory?.materials.length
    ? verifiableHistory.materials
    : currentMaterials(p)
  const logs = Array.isArray(p.logs) ? p.logs : []

  return {
    ...p,
    changeReview,
    corrections,
    handoffs,
    waitingOnSystem,
    budgetWait,
    hasActiveChecks: activeChecks.length>0,
    correctionWaitLabel: reviewing.length || checksOnly ? '等待系统核验' : running.length ? '等待并行任务' : pending.length ? '等待状态更新' : '',
    evidenceIssue: hasEvidenceGapOrConflict({ nodes }),
    readOnly,
    isolated,
    isolationReason,
    verifiableHistory,
    materials,
    withdrawals,
    logs,
    summary,
    progress: waitingOnSystem && !handoffs.length ? summary : progress,
    progressStats,
    sharedMaterialState,
    isWaiting,
    status:
      p.stage === 'redraft' || missingManifest
        ? 'waiting'
        : p.stage === 'signed' || p.stage === 'completed'
          ? 'done'
          : p.status,
    cards: activeCards,
    nodes,
    waiting,
    outputs,
    todos,
  }
}

// Validate and project an unconfirmed Draft returned by service.plan / service.revise / service.drafts.
// Preserves the untouched raw Draft object so confirm() sends identical bytes and key order.
export function toDraftView(draft, checked) {
  if (!draft || typeof draft !== 'object') throw Error('草稿对象无效')
  if (!validId(draft.id) || !validId(draft.name) || !validId(draft.goal))
    throw Error('草稿缺少标识、标题或目标')
  if (!Number.isInteger(draft.revision) || draft.revision < 1)
    throw Error('草稿版本号无效')
  const v = draft.validation
  const isTimeout = VALID_DRAFT_TIMEOUT.has(v?.status)
  const nodes = Array.isArray(draft.nodes) ? draft.nodes : []
  if (!isTimeout && (!nodes.length || nodes.some((n) => !n?.id || !n?.title)))
    throw Error('草稿缺少有效阶段列表')

  const origin = validId(draft.origin) ? draft.origin.trim() : ''
  const ruleVersion = validId(draft.ruleVersion)
    ? draft.ruleVersion.trim()
    : validId(v?.ruleVersion)
      ? v.ruleVersion.trim()
      : ''

  let validationStatus = 'missing'
  let canConfirm = false
  let blockReason = ''

  if (BLOCKED_LEGACY_ORIGINS.has(origin)) {
    validationStatus = 'legacy_blocked'
    canConfirm = false
    blockReason = '历史来源记录不可直接按新草稿确认，请先复制为独立新草稿'
  } else if (!v || typeof v !== 'object') {
    validationStatus = 'missing'
    canConfirm = false
    blockReason = '草案缺少服务校验结果（validation），暂不可确认，请核对或重试'
  } else {
    validationStatus = validId(v.status) ? v.status.trim() : 'error'
    if (v.errorCode === 'HARD_CONSTRAINT_REQUIRED') {
      validationStatus = 'ambiguous'
      canConfirm = false
      blockReason = v.question || v.message || '请先核对硬性要求'
    } else if (VALID_DRAFT_TIMEOUT.has(validationStatus)) {
      validationStatus = 'timeout'
      canConfirm = false
      blockReason = validId(v.message)
        ? v.message.trim()
        : '计划已保留，暂时没能核对交付内容'
    } else if (VALID_DRAFT_AMBIGUOUS.has(validationStatus)) {
      validationStatus = 'ambiguous'
      canConfirm = false
      blockReason = validId(v.question)
        ? v.question.trim()
        : validId(v.message)
          ? v.message.trim()
          : '交付范围存在歧义，请先澄清后再确认'
    } else if (VALID_DRAFT_REVISION.has(validationStatus)) {
      validationStatus = 'missing_deliverable'
      canConfirm = false
      blockReason = validId(v.message)
        ? v.message.trim()
        : '计划缺少明确可交付成品或待修订项，请先补齐或改为仅判断'
    } else if (VALID_DRAFT_OK.has(validationStatus) && v.canConfirm === true) {
      validationStatus = 'ok'
      canConfirm = nodes.length > 0 && nodes.every((n) => n?.id && n?.title)
      if (!canConfirm) blockReason = '草稿缺少有效阶段，暂不可确认'
    } else {
      canConfirm = false
      blockReason = validId(v.message)
        ? v.message.trim()
        : '草案尚未通过服务确认前校验，暂不可启动执行'
    }
  }

  const deliverables = Array.isArray(draft.deliverables)
    ? draft.deliverables
        .map((d) =>
          typeof d === 'string'
            ? { nodeId: '', title: d, purpose: 'deliverable' }
            : d && typeof d === 'object' && validId(d.title)
              ? {
                  nodeId: d.nodeId ?? '',
                  title: d.title.trim(),
                  purpose: d.purpose ?? 'deliverable',
                }
              : null,
        )
        .filter(Boolean)
    : nodes
        .filter((n) => n.purpose === 'deliverable')
        .map((n) => ({
          nodeId: n.id,
          title: n.title,
          purpose: 'deliverable',
        }))

  const zeroDeliverable =
    deliverables.length === 0 &&
    (draft.mode === 'outcome' ||
      draft.mode === 'explore' ||
      draft.mode === 'practice' ||
      (validationStatus === 'ok' && canConfirm))

  const materials = currentMaterials(draft)
  const strategies = []
  const seenPolicy = new Set()
  for (const n of nodes) {
    if (validId(n.policy) && !seenPolicy.has(n.policy)) {
      seenPolicy.add(n.policy)
      strategies.push({
        policy: n.policy,
        targets: nodes
          .filter((x) => x.policy === n.policy)
          .map((x) => ({
            id: x.id,
            title: x.title,
            why: x.why ?? '',
            gate: x.gate ?? '',
          })),
      })
    }
  }

  const scopes = nodes.map(n=>materialScope(n,draft.materials,checked))
  const uploaded = Boolean(draft.contextFiles?.length) ||
    (Array.isArray(draft.materials) && draft.materials.some(m=>typeof m?.content==='string'))
  const unspecified = [], invalid = []
  scopes.forEach((scope,i)=>{
    if (scope.state==='invalid') invalid.push(nodes[i].title)
    else if (scope.eligible && scope.state==='undeclared' && uploaded) unspecified.push(nodes[i].title)
  })
  const materialPrompt = v?.errorCode==='MATERIAL_SCOPE_REQUIRED' ||
    (Array.isArray(v?.missing) && v.missing.some(m=>m?.field==='materialRefs'))
  const needsScope = invalid.length>0 || unspecified.length>0 || materialPrompt
  if (needsScope && canConfirm) {
    canConfirm = false
    validationStatus = 'materials'
    blockReason = [
      '请先核对每个步骤可用的附件。',
      unspecified.length && `「${unspecified.join('」、「')}」尚未指定附件用途。`,
      invalid.length && `「${invalid.join('」、「')}」的原件或授权范围无法核实，请检查附件和版本。`,
      materialPrompt && !unspecified.length && !invalid.length && v?.question,
    ].filter(Boolean).join('')
  }
  return {
    id: draft.id,
    revision: draft.revision,
    name: draft.name,
    goal: draft.goal,
    success: draft.success ?? '',
    minutes: draft.minutes,
    mode: draft.mode ?? 'delivery',
    limitation: draft.limitation ?? '',
    origin,
    ruleVersion,
    fromPlanId: draft.fromPlanId ?? '',
    fromRevision: Number.isInteger(draft.fromRevision)
      ? draft.fromRevision
      : null,
    fromSummary: draft.fromSummary ?? '',
    startAt: draft.startAt ?? '',
    endAt: draft.endAt ?? '',
    deadline: draft.deadline ?? '',
    budget: draft.budget ?? null,
    authorization: draft.authorization ?? null,
    deliverables,
    zeroDeliverable,
    materials,
    planningCalls: Number.isInteger(draft.planningCalls)
      ? draft.planningCalls
      : draft.revision,
    executionCount: Number.isInteger(draft.executionCount)
      ? draft.executionCount
      : 0,
    notes: Array.isArray(draft.notes) ? draft.notes : [],
    strategies,
    validation: {
      status: validationStatus,
      needsScope: validationStatus==='materials' || (validationStatus==='ambiguous' && materialPrompt),
      repairCount: Number.isInteger(v?.repairCount) ? v.repairCount : 0,
      message: validId(v?.message) ? v.message.trim() : '',
      question: validId(v?.question) ? v.question.trim() : '',
      choices: v?.errorCode !== 'HARD_CONSTRAINT_REQUIRED' && Array.isArray(v?.choices)
        ? v.choices.filter((c) => validId(c)).map((c) => c.trim())
        : [],
      missing: Array.isArray(v?.missing)
        ? v.missing
            .map((m) => {
              if (validId(m)) return m.trim()
              if (m && typeof m === 'object') {
                return [m.nodeId, m.field, m.reason].filter(validId).join(' · ')
              }
              return ''
            })
            .filter(Boolean)
        : [],
      suggestions: Array.isArray(v?.suggestions)
        ? v.suggestions
            .filter((s) => s && typeof s === 'object' && validId(s.summary))
            .map((s) => ({
              action: validId(s.action) ? s.action.trim() : 'add',
              summary: s.summary.trim(),
              reason: validId(s.reason) ? s.reason.trim() : '',
            }))
        : [],
      canConfirm,
      blockReason,
    },
    canConfirm,
    nodes: nodes.map((n,i) => ({
      ...n,
      materialScope: scopes[i],
      research: researchContext(n, nodes),
      status: 'planned',
      dependsOn: Array.isArray(n.dependsOn) ? n.dependsOn : [],
      startAt: n.startAt ?? n.startedAt,
      endAt: n.endAt ?? n.endedAt,
    })),
    raw: draft,
  }
}

export function decisionRequest(plan, event) {
  const review=plan.changeReview
  if (
    !review?.binding || plan.readOnly || plan.needsReview || plan.stage!=='active' ||
    event.planId!==plan.id || event.suggestionId!==review.id ||
    event.binding!==review.binding || !['accept','reject'].includes(event.decision)
  )
    throw Error('缺少变更卡或版本，请刷新')
  const card=review.card
  return {
    actor: 'user',
    command: {
      type: 'decide',
      cardId: card.id,
      version: card.version,
      approve: event.decision === 'accept',
      ...(event.note?.trim() ? { note: event.note.trim() } : {}),
    },
  }
}

export function buildProposeRequest(plan, nodeId, instruction, reason, strategy) {
  if (!plan || !Number.isInteger(plan.revision))
    throw Error('缺少计划版本，请刷新')
  const node = plan.nodes.find((n) => n.id === nodeId)
  if (
    !node ||
    node.kind !== 'ai' ||
    !['pending', 'ready'].includes(node.phase) ||
    (node.runs?.length ?? 0) > 0
  )
    throw Error('仅支持未开始的 AI 文本任务，运行中节点无法安全暂停调整')
  if (!validId(instruction) || !validId(reason))
    throw Error('请填写调整后的指令和修改原因')
  return {
    actor: 'user',
    command: {
      type: 'propose',
      revision: plan.revision,
      reason: reason.trim(),
      changes: [
        {
          nodeId,
          instruction: instruction.trim(),
          ...(strategy ? { strategy } : {}),
        },
      ],
    },
  }
}

// Keep the identity of the exact outputs visible when a card was opened.
// Historical versions and summaries without a body cannot authorize signoff.
export function reviewCard(plan, card) {
  const node = plan.nodes.find((n) => n.id === card.nodeId)
  const targets = card.targets ?? []
  const impact = new Set([...targets, ...(node ? [node.id] : [])])
  for (let size = -1; size !== impact.size;) {
    size = impact.size
    for (const n of plan.nodes)
      if (n.dependsOn?.some((id) => impact.has(id))) impact.add(n.id)
  }

  const lockedByReadOnly = plan.readOnly === true || plan.isolated === true

  if (card.kind === 'budget' || card.kind === 'failure') {
    // Exhaustion can interrupt a running node. The budget card must be
    // resolved first, without approving or replaying any interrupted work.
    const budget = card.kind === 'budget'
    const applicable = budget
      ? plan.stage === 'tripped' || plan.stage === 'active'
      : plan.stage === 'active' && !plan.needsReview && !node?.needsReview &&
        node?.phase === 'failed' && validId(card.runId) && node.runs?.at(-1)?.id === card.runId
    const available = !lockedByReadOnly && applicable && validId(card.id) &&
      Number.isSafeInteger(plan.revision) && plan.revision > 0 &&
      Number.isSafeInteger(card.version) && card.version > 0 && (!card.nodeId || Boolean(node))
    return {card, node, available, budget: plan.budget,
      exhausted:plan.nodes.filter(n=>Number.isFinite(n.maxRounds) && n.rounds >= n.maxRounds),
      impact: plan.nodes.filter(n => impact.has(n.id)).map(n => n.title)}
  }

  if (card.kind === 'recovery') {
    const run = node?.runs?.at(-1)
    const available =
      !lockedByReadOnly &&
      plan.stage === 'active' &&
      !!card.id &&
      Number.isInteger(plan.revision) &&
      Number.isInteger(card.version) &&
      card.version > 0 &&
      Number.isInteger(node?.version) &&
      node?.kind === 'ai' &&
      node.phase === 'unresolved' &&
      !!card.runId &&
      run?.id === card.runId &&
      node.runId === card.runId &&
      run.version === node.version
    const recCheck = available
      ? recoveryRuns(plan, node, card)
      : {
          runIds: [],
          reason:
            card.recoveryError ||
            '暂时无法确认上次执行状态：当前卡片或计划处于只读/不可核实状态',
        }
    return {
      card,
      node,
      available: available && recCheck.runIds.length > 0,
      canCancel: available && (plan.ruleVersion !== 'hive-v1' || recCheck.runIds.length > 0),
      impact: plan.nodes.filter((n) => impact.has(n.id)).map((n) => n.title),
      runIds: recCheck.runIds,
      recoveryReason: recCheck.reason,
      evidenceDigest: recCheck.runIds.length ? card.recoveryEvidence?.evidenceDigest ?? null : null,
    }
  }

  const material = card.kind === 'material'
  const choices = node?.choices
  const spec =
    card.kind === 'decision'
      ? normalizeDecisionSpec(card.decision ?? node?.decision, node)
      : null
  const questionVersion =
    card.questionVersion ?? spec?.questionVersion ?? null
  const evidenceVersion =
    card.evidenceVersion ?? spec?.evidenceVersion ?? null
  const isVersionedPreference =
    card.kind === 'decision' &&
    Boolean(
      card.decision ||
        node?.decision ||
        card.questionVersion != null ||
        card.evidenceVersion != null,
    )
  const versionedMetaComplete =
    !isVersionedPreference ||
    (questionVersion != null &&
      evidenceVersion != null &&
      String(questionVersion).trim() !== '' &&
      String(evidenceVersion).trim() !== '')
  const blockedByEvidence = Boolean(
    spec?.basis?.gap || spec?.basis?.conflict,
  )

  const humanBase =
    node?.capability === 'human.choose' &&
    node.status === 'waiting' &&
    !node.needsReview
  const choiceListValid =
    Array.isArray(choices) &&
    choices.length > 0 &&
    choices.length <= 3 &&
    choices.every(
      (c) =>
        typeof c === 'string' && c.trim() && c === c.trim() && c.length <= 8000,
    ) &&
    new Set(choices).size === choices.length
  const versionedOptions = Array.isArray(spec?.options) ? spec.options : []
  const versionedOptionsValid =
    versionedOptions.length > 0 &&
    versionedOptions.every(
      (o) => validId(o?.value) && o.value === o.value.trim() && o.value.length <= 8000,
    ) &&
    new Set(versionedOptions.map((o) => o.value)).size === versionedOptions.length
  const choiceValid =
    humanBase &&
    node.kind === 'decision' &&
    node.phase === 'waiting_human' &&
    (!node.research || (!node.research.invalid && spec)) &&
    (isVersionedPreference
      ? versionedOptionsValid || spec?.allowFreeReply === true
      : choiceListValid)
  // A core-authored user step may have no planner capability. Require the
  // explicit user executor and the current todo entry in that representation.
  const coreTodo = material && plan.ruleVersion==='hive-v1' &&
    node?.capability===undefined && node?.executor==='user' && node.actor==='user' && validId(node.id) &&
    (node.type===undefined || node.type==='user') && node.status==='waiting' &&
    !node.needsReview && !node.branchStopped && node.version===card.version &&
    Array.isArray(plan.inbox?.todos) && plan.inbox.todos.includes(node.id)
  const materialValid =
    (humanBase || coreTodo) &&
    node.kind === 'user' &&
    node.phase === 'waiting_user' &&
    (!choices || (Array.isArray(choices) && choices.length === 0))

  const available =
    !lockedByReadOnly &&
    !plan.needsReview &&
    plan.stage === 'active' &&
    Number.isInteger(plan.revision) &&
    Number.isInteger(card.version) &&
    card.version > 0 &&
    (material
      ? materialValid
      : !!card.id &&
        (!card.nodeId || !!node) &&
        node?.status !== 'paused' &&
        (card.kind === 'signoff' ||
          (choiceValid && versionedMetaComplete && !blockedByEvidence)))

  const { outputs, files, complete } = resolveManifest(plan, card)

  // Strictly separate non-deliverable references & historical outputs from signoff manifest.
  const manifestNodeIds = new Set((card.manifest ?? []).map((m) => m.nodeId))
  const referenceMaterials = []
  const checkLogs = []
  const exportsList = []
  const historicalOutputs = []
  if (card.kind === 'signoff') {
    for (const n of plan.nodes) {
      if (n.kind === 'user' && validId(n.answer)) {
        referenceMaterials.push({
          nodeId: n.id,
          title: n.title,
          kind: '本人材料',
          text: n.answer,
        })
      }
      for (const o of n.outputs ?? []) {
        const isCurrent = o.runId === n.current
        for (const a of o.artifacts ?? []) {
          const entry = {
            nodeId: n.id,
            title: n.title,
            runId: o.runId,
            version: o.version,
            path: a.path,
            sha256: a.sha256,
            summary: o.summary,
            check: o.check,
            text: a.text ?? o.summary ?? '',
          }
          if (!isCurrent) {
            historicalOutputs.push(entry)
          } else if (n.purpose === 'check') {
            checkLogs.push(entry)
          } else if (n.purpose === 'export') {
            exportsList.push(entry)
          } else if (n.purpose === 'material' || !manifestNodeIds.has(n.id)) {
            referenceMaterials.push({ ...entry, kind: '参考素材' })
          }
        }
      }
    }
  }

  const effectiveChoices = choiceValid
    ? isVersionedPreference && versionedOptionsValid
      ? versionedOptions.map((o) => o.value)
      : Array.isArray(choices)
        ? choices
        : []
    : []

  return {
    card,
    node,
    choices: effectiveChoices,
    decision: spec,
    isVersionedPreference,
    versionedMetaComplete,
    blockedByEvidence,
    submitMeta:
      isVersionedPreference && versionedMetaComplete
        ? { questionVersion, evidenceVersion }
        : null,
    files,
    outputs,
    referenceMaterials,
    checkLogs,
    exportsList,
    historicalOutputs,
    available,
    complete,
    targets,
    impact: plan.nodes.filter((n) => impact.has(n.id)).map((n) => n.title),
  }
}

export function matchesReview(next, review, command) {
  const { card, outputs } = review
  if (command.type === 'done') {
    const n = next.nodes.find((n) => n.id === command.nodeId)
    return (
      n?.kind === 'user' && n.status === 'done' && n.answer === command.note
    )
  }
  if (next.cards.some((c) => c.id === card.id && c.version === card.version))
    return false
  if (card.kind === 'budget' || card.kind === 'failure') {
    if (!command.approve) return next.stage === 'cancelled'
    if (next.stage === 'cancelled') return false
    const n = next.nodes.find(n => n.id === card.nodeId)
    if (card.kind === 'failure') return n?.approvalCardId === card.id ||
      Boolean(n?.executions?.some(e => e.approvalCardId === card.id))
    return Object.entries(command.extend ?? {}).every(([k,add]) =>
      next.budget?.[k] >= review.budget[k] + add) && review.exhausted.every(old =>
      next.nodes.find(x=>x.id===old.id)?.maxRounds >= old.maxRounds + command.extraRounds)
  }
  if (card.kind === 'recovery') {
    if (!command.approve) return next.stage === 'cancelled'
    const n = next.nodes.find((n) => n.id === card.nodeId)
    const index = n?.runs?.findIndex((r) => r.id === card.runId)
    if (
      !(index >= 0) ||
      n.version !== review.node.version ||
      n.approvalCardId !== card.id
    )
      return false
    const following = n.runs[index + 1]
    return following
      ? following.id !== card.runId && following.version === n.version
      : n.phase === 'ready'
  }
  if (!command.approve)
    return command.targets.every((id) => {
      const n = next.nodes.find((n) => n.id === id)
      return n?.feedback === command.note
    })
  if (card.kind === 'decision') {
    const n = next.nodes.find((n) => n.id === card.nodeId)
    return (
      n?.status === 'done' &&
      (n.answer === command.note ||
        (review.decision?.allowFreeReply === true && validId(n.answer)))
    )
  }
  // An explicit signoff can unlock later work. Only the implicit final
  // signoff has to terminate the whole plan.
  const receipts = next.signed?.filter((s) => s.cardId === card.id)
  if (receipts?.length !== 1) return false
  const [signed] = receipts
  if (card.nodeId) {
    const gate = next.nodes.find((n) => n.id === card.nodeId)
    if (
      gate?.kind !== 'signoff' ||
      gate.status !== 'done' ||
      gate.signedCardId !== card.id
    )
      return false
  } else if (next.stage !== 'signed' &&
      !(next.stage === 'stopped' && next.nodes.some(n=>n.branchStopped))) return false
  if (
    signed?.outputs?.length !== outputs.length ||
    signed.version !== card.version ||
    !sameManifest(card.manifest, signed.manifest) ||
    !sameManifest(command.previewed, signed.previewed)
  )
    return false
  function sameOutputs(observed, requireText) {
    return (
      observed.length === outputs.length &&
      outputs.every((o) => {
        const match = observed.find(
          (x) =>
            x.runId === o.runId &&
            x.version === o.version &&
            (!requireText || x.nodeId === o.nodeId),
        )
        return (
          match?.artifacts?.length === o.artifacts.length &&
          o.artifacts.every((a) =>
            match.artifacts.some(
              (b) =>
                a.path === b.path &&
                a.sha256 === b.sha256 &&
                ((!requireText && b.text == null) || b.text === a.text),
            ),
          )
        )
      })
    )
  }
  const current = reviewCard(next, card)
  return (
    current.complete &&
    sameOutputs(signed.outputs, false) &&
    sameOutputs(current.outputs, true)
  )
}

function sameManifest(expected, actual) {
  return (
    Array.isArray(actual) &&
    expected.length === actual.length &&
    expected.every((e) =>
      actual.some((a) => MANIFEST_FIELDS.every((k) => a?.[k] === e[k])),
    )
  )
}

// Resolve only the frozen deliverables. No fallback to every current output.
function resolveManifest(plan, card) {
  const invalid = { complete: false, outputs: [], files: [] }
  const manifest = card.manifest
  if (
    !Array.isArray(manifest) ||
    !manifest.length ||
    manifest.some(
      (item) => !item || Object.keys(item).length !== MANIFEST_FIELDS.length,
    ) ||
    !Array.isArray(card.targets)
  )
    return invalid
  const paths = new Set(),
    outputs = [],
    files = []
  for (const id of new Set(card.targets)) {
    const candidates = plan.nodes.filter((n) => n.id === id)
    if (candidates.length !== 1 || candidates[0].status !== 'done')
      return invalid
    const n = candidates[0]
    if (n.branchStopped) return invalid
    if (plan.ruleVersion === 'hive-v1' && ['material', 'check', 'export'].includes(n.purpose))
      return invalid
    const current = n.outputs?.filter((o) => o.runId === n.current)
    if (!n.current || current?.length !== 1) return invalid
    const o = current[0]
    if (
      o.check?.ok === false ||
      !Number.isInteger(o.version) ||
      o.version < 1 ||
      n.version !== o.version ||
      !o.artifacts?.length
    )
      return invalid
    outputs.push({ ...o, nodeId: id })
    for (const a of o.artifacts) {
      if (
        !a.path ||
        paths.has(a.path) ||
        typeof a.text !== 'string' ||
        !a.text.trim() ||
        !isHex64(a.sha256)
      )
        return invalid
      paths.add(a.path)
      files.push({
        nodeId: id,
        runId: o.runId,
        version: o.version,
        path: a.path,
        sha256: a.sha256,
        text: a.text,
      })
    }
  }
  if (
    new Set(card.targets).size !== card.targets.length ||
    !sameManifest(files, manifest) ||
    new Set(outputs.map((o) => o.runId)).size !== outputs.length
  )
    return invalid
  return {
    complete: true,
    outputs,
    files: manifest.map((item) => ({
      ...files.find((f) => f.path === item.path),
      item,
    })),
  }
}

// Verify strict event-stream order and 1-to-1 binding for reconciliation proof
// (dispatch -> reconcile -> verify(ok=false) -> successor dispatch) per PROTOCOL.md v1.
function verifyEventBinding(plan, node, run, successor, proof) {
  const events = Array.isArray(proof.events)
    ? proof.events
    : Array.isArray(plan.events)
      ? plan.events
      : null
  if (!events || events.length < 4)
    return { ok: false, reason: '缺少可核对的完整核回事件链（events）' }

  // Revisions in events[] must be strictly increasing positive integers.
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]
    if (!ev || !Number.isInteger(ev.revision) || ev.revision < 1)
      return { ok: false, reason: '事件记录缺少合法 revision' }
    if (i > 0 && ev.revision <= events[i - 1].revision)
      return { ok: false, reason: '事件流 revision 非严格递增' }
    if (ev.planId && ev.planId !== plan.id)
      return { ok: false, reason: '事件记录来源计划不一致' }
  }

  const getId = (e) => e.eventId ?? e.id
  const getCmd = (e) => e.command ?? e
  const getType = (e) => getCmd(e).type ?? e.type
  if (events.some(e=>e.revision>proof.dispatchRevision && e.revision<proof.successorDispatchRevision &&
      getType(e)==='dispatch' && getCmd(e).nodeId===node.id))
    return {ok:false,reason:'两次派发之间存在未核对的目标轮次'}

  const recMatches = events.filter((e) => getId(e) === proof.eventId)
  const verMatches = events.filter((e) => getId(e) === proof.verifyEventId)
  const dispMatches = events.filter(
    (e) =>
      getType(e) === 'dispatch' &&
      getCmd(e).runId === run.id &&
      e.revision === proof.dispatchRevision,
  )
  const succMatches = events.filter(
    (e) =>
      getType(e) === 'dispatch' &&
      getCmd(e).runId === successor.id &&
      e.revision === proof.successorDispatchRevision,
  )

  if (
    recMatches.length !== 1 ||
    verMatches.length !== 1 ||
    dispMatches.length !== 1 ||
    succMatches.length !== 1
  )
    return { ok: false, reason: '核回事件链未能唯一绑定原派发、核回、失败检查和后继派发' }

  const [dispEv] = dispMatches
  const [recEv] = recMatches
  const [verEv] = verMatches
  const [succEv] = succMatches

  const dispCmd = getCmd(dispEv)
  const recCmd = getCmd(recEv)
  const verCmd = getCmd(verEv)
  const succCmd = getCmd(succEv)

  if (getType(recEv) !== 'reconcile' || getType(verEv) !== 'verify')
    return { ok: false, reason: '事件编号与事件类型不匹配（可能存在互换）' }
  if (
    (recEv.actor && recEv.actor !== 'system') ||
    (verEv.actor && verEv.actor !== 'system')
  )
    return { ok: false, reason: '核回或检查事件操作人非法' }

  if (
    dispEv.revision !== proof.dispatchRevision ||
    recEv.revision !== proof.reconcileRevision ||
    verEv.revision !== proof.verifyRevision ||
    succEv.revision !== proof.successorDispatchRevision ||
    !(
      dispEv.revision < recEv.revision &&
      recEv.revision < verEv.revision &&
      verEv.revision < succEv.revision
    )
  )
    return { ok: false, reason: '事件流版本顺序不满足 dispatch < reconcile < verify < successor' }

  if (
    !(
      events.indexOf(dispEv) < events.indexOf(recEv) &&
      events.indexOf(recEv) < events.indexOf(verEv) &&
      events.indexOf(verEv) < events.indexOf(succEv)
    )
  )
    return { ok: false, reason: '事件数组顺序倒置' }

  if (
    (dispCmd.nodeId && dispCmd.nodeId !== node.id) ||
    (recCmd.nodeId && recCmd.nodeId !== node.id) ||
    (verCmd.nodeId && verCmd.nodeId !== node.id) ||
    (succCmd.nodeId && succCmd.nodeId !== node.id)
  )
    return { ok: false, reason: '事件记录节点标识不匹配' }

  if (
    dispCmd.runId !== run.id ||
    recCmd.runId !== run.id ||
    verCmd.runId !== run.id ||
    succCmd.runId !== successor.id
  )
    return { ok: false, reason: '事件记录轮次标识不匹配' }

  if (
    (dispCmd.version !== undefined && dispCmd.version !== run.version) ||
    (recCmd.version !== undefined && recCmd.version !== run.version) ||
    (verCmd.version !== undefined && verCmd.version !== run.version) ||
    (succCmd.version !== undefined && succCmd.version !== successor.version)
  )
    return { ok: false, reason: '事件记录版本号不匹配' }

  if (
    !validId(recCmd.reason) ||
    recCmd.reason.trim() !== proof.reason.trim() ||
    verCmd.ok !== false ||
    !validId(verCmd.reason) ||
    verCmd.reason.trim() !== proof.verifyReason.trim()
  )
    return { ok: false, reason: '事件记录中的核回或失败检查原因不一致' }

  const recSha =
    recCmd.sha256 ??
    (Array.isArray(recCmd.result?.artifacts) &&
    recCmd.result.artifacts.length === 1
      ? recCmd.result.artifacts[0]?.sha256
      : null)
  if (!isHex64(recSha) || recSha !== proof.sha256)
    return { ok: false, reason: '核回事件产物摘要不匹配' }

  return { ok: true }
}

// versionSteps is the host's projection of actual version changes at the
// time of each event. A later merged correction cannot establish that scope.
function verifiedVersionPath(plan, node, execution, successor, proof) {
  const distance = successor.version - execution.version
  const sameApproval = execution.approvalCardId === successor.approvalCardId
  if (distance === 1 && sameApproval) return proof.versionSteps === undefined
  const steps = proof.versionSteps
  if (!Number.isSafeInteger(distance) || distance < 1 || !Array.isArray(steps) ||
      steps.length !== distance || !validId(successor.approvalCardId)) return false
  const known = new Set(plan.nodes.map(n=>n.id))
  const seen = new Set([execution.id, successor.id, proof.eventId])
  let revision = proof.verifyRevision - 1
  let version = execution.version
  let approval = execution.approvalCardId
  for (const step of steps) {
    if (!step || !Number.isSafeInteger(step.revision) || step.revision <= revision ||
        step.revision >= proof.successorDispatchRevision || !validId(step.eventId) ||
        seen.has(step.eventId) || step.nodeId !== node.id ||
        step.fromVersion !== version || step.toVersion !== version + 1 ||
        step.fromApprovalCardId !== approval || !validId(step.sourceNodeId) ||
        !Array.isArray(step.affectedNodeIds) || !step.affectedNodeIds.includes(node.id) ||
        !step.affectedNodeIds.includes(step.sourceNodeId) ||
        !step.affectedNodeIds.every(id=>known.has(id)) ||
        new Set(step.affectedNodeIds).size !== step.affectedNodeIds.length) return false
    const event = proof.events?.find(e=>e.revision===step.revision) ??
      plan.events?.find(e=>e.revision===step.revision)
    const cmd = event?.command ?? event
    if (event && ((event.eventId ?? event.id)!==step.eventId || cmd.type!==step.command ||
        (event.actor && event.actor!==step.actor) || cmd.action==='stop' ||
        (step.command==='correctBranch' && (cmd.nodeId!==step.sourceNodeId ||
          (cmd.revision != null && event.command && cmd.revision!==step.revision-1))))) return false
    const record = plan.corrections?.find(c=>c.id===step.eventId)
    if (record && (record.actor!==step.actor || record.status!=='applied' ||
        record.nodeId!==step.sourceNodeId || record.revision!==step.revision ||
        !Array.isArray(record.affectedNodeIds) ||
        record.affectedNodeIds.length!==step.affectedNodeIds.length ||
        record.affectedNodeIds.some((id,i)=>id!==step.affectedNodeIds[i]))) return false
    if (step.command === 'verify' && step.actor === 'system') {
      if (step.revision === proof.verifyRevision) {
        if (step.eventId !== proof.verifyEventId) return false
      } else if (!record || step.eventId === proof.verifyEventId) return false
      if (step.toApprovalCardId !== approval) return false
    } else if (step.command === 'correctBranch' && step.actor === 'user') {
      if (step.action === 'stop' || step.revision <= proof.verifyRevision ||
          step.eventId === proof.verifyEventId || step.toApprovalCardId !== step.eventId) return false
      approval = step.eventId
    } else return false
    revision = step.revision
    version = step.toVersion
    seen.add(step.eventId)
  }
  return version === successor.version && approval === successor.approvalCardId
}

// A reconciled result is still marked interrupted in run history. The host
// attests the event order, plan identity, reasons, successor binding, and bytes.
// Two bare event IDs never prove order on their own.
function reconciledRework(plan, node, run, execution, successor) {
  const proof = execution.reconciliation
  if (
    !['interrupted', 'budget'].includes(run.reason) ||
    execution.reason !== run.reason ||
    execution.snapshotAvailable !== true ||
    execution.state !== 'ready' ||
    execution.retirement ||
    !validId(execution.approvalCardId) ||
    !Number.isInteger(run.version) ||
    run.version < 1 ||
    successor.version > node.version ||
    execution.id === successor.id ||
    (successor.call?.id &&
      execution.call?.id &&
      successor.call.id === execution.call.id)
  )
    return false

  if (
    !proof ||
    !validId(proof.planId) ||
    proof.planId !== plan.id ||
    !validId(proof.eventId) ||
    !validId(proof.verifyEventId) ||
    proof.eventId === proof.verifyEventId ||
    !Number.isInteger(proof.dispatchRevision) ||
    proof.dispatchRevision < 1 ||
    !Number.isInteger(proof.reconcileRevision) ||
    proof.reconcileRevision < 1 ||
    !Number.isInteger(proof.verifyRevision) ||
    proof.verifyRevision < 1 ||
    !Number.isInteger(proof.successorDispatchRevision) ||
    proof.successorDispatchRevision < 1 ||
    !(
      proof.dispatchRevision < proof.reconcileRevision &&
      proof.reconcileRevision < proof.verifyRevision &&
      proof.verifyRevision < proof.successorDispatchRevision
    ) ||
    (Number.isInteger(plan.revision) &&
      proof.successorDispatchRevision > plan.revision) ||
    proof.successorRunId !== successor.id ||
    proof.successorVersion !== successor.version ||
    !validId(proof.reason) ||
    !validId(proof.verifyReason) ||
    proof.runId !== run.id ||
    proof.version !== run.version ||
    !validId(proof.callId) ||
    proof.callId !== execution.call?.id ||
    proof.ok !== false ||
    !isHex64(proof.sha256) ||
    proof.sha256 !== execution.artifact?.sha256
  )
    return false

  const outputs = node.outputs?.filter((o) => o.runId === run.id)
  if (outputs?.length !== 1) return false
  const [output] = outputs
  if (
    output.version !== run.version ||
    output.check?.ok !== false ||
    !validId(output.check?.reason) ||
    output.check.reason.trim() !== proof.verifyReason.trim() ||
    output.artifacts?.length !== 1 ||
    output.artifacts[0]?.sha256 !== proof.sha256
  )
    return false

  const binding = verifyEventBinding(plan, node, run, successor, proof)
  return binding.ok && verifiedVersionPath(plan,node,execution,successor,proof)
}

// Only the host can identify the interrupted chain. Local history is used
// to reject incomplete or unverifiable lists, never to manufacture a missing confirmation.
function recoveryRuns(plan, node, card) {
  const fail = (detail) => ({
    runIds: [],
    reason:
      '暂时无法确认上次执行状态' + (detail ? '：' + detail : '，请刷新或查看记录'),
  })
  const r = card.recovery
  if (card.recoveryError) return fail(card.recoveryError)
  if (
    !r ||
    typeof r.callId !== 'string' ||
    !r.callId.trim() ||
    r.action !== 'manual' ||
    r.stopSource !== 'user' ||
    !r.oldRunId ||
    !Array.isArray(r.runIds) ||
    !r.runIds.length ||
    new Set(r.runIds).size !== r.runIds.length
  )
    return fail('缺少可核对的恢复清单或停止核实来源')

  const first = node.runs.findIndex((run) => run.id === r.oldRunId)
  if (first < 0 || node.runs.length - first !== r.runIds.length)
    return fail('恢复清单与节点运行记录不匹配')

  const byId = new Map((node.executions ?? []).map((x) => [x.id, x]))
  const runs = node.runs
  if (
    byId.size !== runs.length ||
    byId.size !== node.executions?.length ||
    new Set(runs.map((x) => x.id)).size !== runs.length
  )
    return fail('节点执行快照记录不完整')

  const records = runs.map((x) => byId.get(x.id))
  if (!records.every((x, i) => x && x.version === runs[i].version))
    return fail('执行记录版本与运行历史不一致')

  // PROTOCOL.md v1 invariant 3: every run must carry a non-empty end & reason,
  // and executions[i].reason must match runs[i].reason (fail-closed if missing or mismatched).
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i],
      x = records[i]
    if (!run.end || !validId(run.reason))
      return fail('轮次缺少结束时间或结束原因，无法确认上次执行状态')
    if (!validId(x.reason) || x.reason !== run.reason)
      return fail('执行记录结束原因缺失或与运行历史不一致')
  }

  const interrupted = (run) =>
    run.end && ['interrupted', 'budget'].includes(run.reason)
  const gap = (x) =>
    x.snapshotAvailable === false && !x.state && !x.call && !x.retirement

  // Account for the entire prefix. A retirement can cover snapshot-less
  // dispatches too, but must lead to the exact authorized successor.
  for (let i = 0; i < first;) {
    const x = records[i],
      retired = x.retirement
    if (!x.snapshotAvailable || !['failed', 'ready'].includes(x.state))
      return fail('前置轮次缺少有效快照或状态不可核实')
    if (!retired) {
      if (!runs[i].end || !validId(runs[i].reason))
        return fail('前置轮次未结束或缺少结束原因')
      if (interrupted(runs[i]) || x.reconciliation) {
        if (!reconciledRework(plan, node, runs[i], x, records[i + 1]))
          return fail(
            '前置核回凭据缺失、原因缺失、来源不一致或事件顺序无法核实',
          )
      }
      i++
      continue
    }
    if (x.reconciliation) return fail('退役记录与核回凭据冲突')
    const ids = retired.stoppedRunIds
    if (
      x.state !== 'failed' ||
      !Array.isArray(ids) ||
      !ids.length ||
      i + ids.length > first
    )
      return fail('前置退役清单不完整')
    if (
      !ids.every(
        (id, j) =>
          id === runs[i + j].id &&
          runs[i + j].version === x.version &&
          interrupted(runs[i + j]) &&
          (!j || gap(records[i + j])),
      )
    )
      return fail('前置退役轮次与历史不符')
    i += ids.length
    if (
      retired.nextRunId !== runs[i].id ||
      !retired.approvalCardId ||
      retired.approvalCardId !== records[i].approvalCardId
    )
      return fail('前置退役指向的后继轮次或批准标识不符')
  }

  const valid = r.runIds.every((id, i) => {
    const run = runs[first + i],
      x = records[first + i]
    return (
      typeof id === 'string' &&
      id &&
      id === run.id &&
      run.version === node.version &&
      interrupted(run) &&
      x.reason === run.reason &&
      (i
        ? gap(x)
        : x.snapshotAvailable === true &&
          x.state === 'running' &&
          !x.retirement &&
          x.call?.id === r.callId)
    )
  })
  if (!valid) return fail('待核实轮次与调用或快照状态不符')

  const ev = card.recoveryEvidence
  const v1 = plan.ruleVersion === 'hive-v1'
  if (v1 && !ev) return fail('缺少本次恢复的核对凭据，请刷新或查看记录')
  if (ev) {
    if (!validId(ev.evidenceDigest)) return fail('恢复凭据缺少核对摘要，请刷新或查看记录')
    if (v1 && !/^[0-9a-fA-F]{64}$/.test(ev.evidenceDigest))
      return fail('恢复凭据摘要应为 64 位十六进制，请刷新或查看记录')
    const req = ev.requiredRunIds
    if (
      ev.planId !== plan.id ||
      ev.nodeId !== node.id ||
      ev.version !== node.version ||
      ((v1 || ev.revision != null) && ev.revision !== plan.revision) ||
      !Array.isArray(req) ||
      req.length !== r.runIds.length ||
      !req.every((id, idx) => id === r.runIds[idx])
    )
      return fail('恢复卡证据摘要（recoveryEvidence）与计划状态不一致')
  }

  return { runIds: r.runIds.slice(), reason: '' }
}
