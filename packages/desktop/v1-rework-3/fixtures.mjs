// Isolated test inputs. No agent, file contents or live plans.
export const source = '【模拟】桌面返工三轮 · 隔离回归'
export const singleName = '报价.xlsx'
export const materials = [
  { id: 'q:1', sha256: 'a'.repeat(64), source: 'archive', verified: true },
  { id: 'q:1', sha256: 'b'.repeat(64), source: 'archive', verified: false },
  { id: 'q:1', source: 'original', verified: true },
  { id: 'q:2', source: 'original', verified: false },
  { sha256: 'a'.repeat(64), source: 'paper', verified: false },
  { sha256: 'c'.repeat(64), source: 'paper', verified: true },
  { source: 'anonymous' },
].map((m) => ({ name: singleName, kind: '表格', size: '12 KB', ...m }))

export function decisionPlan(withdrawn = false) {
  const id = withdrawn ? 'withdrawn' : 'answered'
  const version = { questionVersion: 2, evidenceVersion: 'ev-2' }
  const node = {
    id: 'n:choose', title: '核对收款工具', kind: 'decision',
    status: 'done', phase: 'done', version: 2, answer: '工具 A',
    decision: { ...version, prompt: '费用与时效哪个优先？', allowCorrection: true },
    decisionRecord: {
      ...version, nodeId: 'n:choose', cardId: id + ':4',
      actor: withdrawn ? 'system' : 'user', outcome: withdrawn ? 'withdrawn' : 'answered',
    },
  }
  if (withdrawn) node.withdrawal = {
    ...version, actor: 'system', reason: '工具 A 已经支持当天到账',
    originalQuestion: node.decision.prompt, cardId: id + ':4', nodeId: node.id, cardVersion: 1,
  }
  return {
    id, name: '【模拟】' + (withdrawn ? '系统撤回' : '已回答') + ' · 收款工具',
    goal: '【模拟】根据费用和时效评估收款工具', stage: 'active', revision: 10,
    ruleVersion: 'hive-v1', nodes: [node], cards: [],
  }
}

export function archive(isolated) {
  const plan = decisionPlan()
  plan.id = 'archive'
  plan.name = '【模拟】' + (isolated ? '隔离历史' : '复制重拟') + ' · 同名材料'
  const list = structuredClone([...materials, ...materials])
  if (isolated) Object.assign(plan, {
    stage: 'isolated', isolated: true, readOnly: true, isolationReason: '历史签收需核实',
    materials: [], verifiableHistory: { materials: list, decisions: [], canReplanCopy: true },
    nodes: [],
  })
  else plan.materials = list
  return plan
}

export function draft(status = 'unavailable') {
  return {
    id: 'draft:1', revision: 3, name: '【模拟】冷链调研草稿', goal: '【模拟】评估运输费用',
    ruleVersion: 'hive-v1', origin: 'new', planningCalls: 3, executionCount: 0,
    validation: { status, canConfirm: status === 'valid', repairCount: 0 },
    nodes: [{ id: 'd:1', title: '整理冷链建议', purpose: 'deliverable', kind: 'ai', minutes: 12 }],
    materials: [],
  }
}

export function recovery(kind = 'normal') {
  const id = 'p:recovery'
  const nodeId = 'node:write'
  const runA = { id: 'A', version: 1, end: '2026-12-01T07:00:00Z', reason: 'submit' }
  const runB = { id: 'B', version: 2, end: '2026-12-02T08:00:00Z', reason: 'interrupted' }
  const node = {
    id: nodeId, title: '撰写方案', kind: 'ai', status: 'waiting', phase: 'unresolved', runId: 'B',
    version: 2, needsReview: true, runs: [runA, runB],
    executions: [
      { ...runA, call: { id: 'callA' }, state: 'ready', snapshotAvailable: true, artifact: { sha256: 'a'.repeat(64) } },
      { ...runB, call: { id: 'callB' }, state: 'running', snapshotAvailable: true },
    ],
    outputs: [{ runId: 'A', version: 1, check: { ok: false, reason: '补充费用明细' },
      artifacts: [{ path: '方案.md', sha256: 'a'.repeat(64) }] }],
  }
  const evidence = {
    planId: id, nodeId, version: 2, revision: 8, evidenceDigest: 'aB10'.repeat(16),
    requiredRunIds: ['B'], verifiedPrefix: [{ runId: 'A', kind: 'normal' }],
  }
  const card = {
    id: id + ':9', kind: 'recovery', nodeId, version: 3, runId: 'B',
    recovery: { action: 'manual', stopSource: 'user', oldRunId: 'B', callId: 'callB', runIds: ['B'] },
    recoveryEvidence: evidence,
  }
  if (kind === 'missing' || kind === 'r4') delete card.recoveryEvidence
  if (kind === 'empty') delete evidence.evidenceDigest
  if (kind === 'short') evidence.evidenceDigest = 'a'.repeat(63)
  if (kind === 'nonhex') evidence.evidenceDigest = 'Z'.repeat(64)
  if (kind === 'noProof') {
    node.executions[0].reason = runA.reason = 'interrupted'
    evidence.verifiedPrefix[0].kind = 'reconciled_rework'
  }
  return {
    id, name: '【模拟】中断核对 · ' + kind, goal: '【模拟】核对执行状态',
    ...(kind !== 'r4' && { ruleVersion: 'hive-v1' }),
    revision: 8, stage: 'active', needsReview: true, nodes: [node], cards: [card],
  }
}

// Original material id + content-bound artifact on a transitive prerequisite.
export function researchPlan(stage = 'waiting', refs = ['lookup', 'quotes']) {
  const input = { id:'quote:orig', name:'原始报价单.xlsx', content:'【模拟】月费按 30 天计。', verified: false }
  const artifact = { path:'到账核对.md', text:'【模拟】周五下午到账，节假日顺延。',
    sha256: createHash('sha256').update('【模拟】周五下午到账，节假日顺延。').digest('hex') }
  const choice = {
    id:'select', title:'收款工具建议', kind:'decision', capability:'human.choose', minutes:2,
    choices:['优先费用','优先到账'], dependsOn:['lookup'], requireUserDecision:true,
    researchEvidenceNodeIds:refs, phase:'waiting_external', status:'waiting', version:1,
  }
  const p = {
    id:'study', name:'【模拟】核对收款工具来源', goal:'【模拟】按相同口径比较', stage:'active', revision:9,
    ruleVersion:'hive-v1', materials:[input], cards:[],
    nodes:[
      { id:'quotes', title:'供应商报价整理', kind:'ai', capability:'ai.compose', purpose:'material', dependsOn:[],
        version:1, status:'done', phase:'done', minutes:2 },
      { id:'lookup', title:'到账条款核对', kind:'tool', purpose:'material', dependsOn:['quotes'], minutes:3,
        version:1, status:'done', phase:'done', current:'read:1',
        outputs:[{ runId:'read:1', version:1, artifacts:[artifact] }] },
      choice,
    ],
  }
  if (stage === 'draft') {
    const ordinary = { ...choice, id:'ordinary', title:'选择报告格式', researchEvidenceNodeIds:[], requireUserDecision:false }
    const nodes = [...p.nodes,ordinary].map(({ phase,status,current,outputs,...n }) => n)
    return { ...draft('valid'), id:p.id, name:p.name, goal:p.goal, nodes, materials:[input] }
  }
  if (stage === 'legacy' || stage === 'phantom') {
    if (stage === 'legacy') choice.phase = 'waiting_human'
    p.cards.push({ id:'study:2', version:1, nodeId:choice.id, kind:'decision', targets:[] })
  }
  if (stage === 'ask' || stage === 'gap') {
    choice.decision = {
      questionVersion:1, evidenceVersion:'ev-7', prompt:'费用和时效更重视哪项？',
      scope:'plan', requireUserDecision:true, options:choice.choices.map(v => ({ id:v,label:v,note:v })),
      basis:{ summary:'按月费和到账日期比较', columns:[], rows:[], sources:[input.id,artifact.sha256] },
    }
    if (stage === 'gap') {
      choice.decision.basis.gap = '另一家报价未说明节假日口径'
      choice.decisionRecord = { actor:'system', outcome:'gap_blocked', reason:choice.decision.basis.gap }
    } else {
      choice.phase = 'waiting_human'
      p.cards.push({ id:'study:3', version:2, nodeId:choice.id, kind:'decision', targets:[], decision:copyDecision(choice) })
    }
  }
  return p
}
import { createHash } from 'node:crypto'
function copyDecision(node) { return structuredClone(node.decision) }
