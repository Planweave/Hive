/** Local simulation only. No agent process, file export or network access. */
import { createHash } from 'node:crypto'
import { Progress, type Card, type NodeInput, type Request } from '../src/progress/index.js'

let time = Date.parse('2026-12-21T10:00:00+08:00')
const db = new Progress(':memory:', {
  workspaceId: 'simulation', deviceId: 'demo', now: () => new Date(time += 60000).toISOString(),
})
const id = 'trial'
const show = () => db.show(id)
const send = (request: Request) => db.apply(id, String(db.events(id).length + 1), request)
function approve(kind: Card['kind'], key: string, previewed?: Card['manifest']) {
  const card = show().cards.find(c => c.kind === kind)!
  const request: Request = { actor: 'user', command: {
    type: 'decide', cardId: card.id, version: card.version, approve: true, ...(previewed && { previewed }), note: '按样本反馈调整',
  } }
  db.apply(id, key, request)
  return request
}
function dispatch(nodeId: string) {
  send({ actor: 'system', command: { type: 'dispatch', nodeId, revision: show().revision } })
  return db.packet(id, nodeId)!
}
function report(nodeId: string, summary: string) {
  const { runId } = db.packet(id, nodeId)!
  const sha256 = createHash('sha256').update(summary).digest('hex')
  send({ actor: 'worker', command: {
    type: 'submit', nodeId, runId, result: {
      summary, artifacts: [{ path: 'mock/' + sha256, sha256 }],
      assessment: { verdict: 'unknown', finding: '未取得真实回复', basis: '仅使用模拟样本' },
    },
  } })
  send({ actor: 'system', command: { type: 'verify', nodeId, runId, ok: true, reason: '模拟门禁通过' } })
}

const nodes: NodeInput[] = [
  { id: 'ask', kind: 'ai', title: '【模拟】列问题', policy: '探索', why: '定位疑问', gate: '有三个问题', dependsOn: [] },
  { id: 'plan', kind: 'ai', title: '【模拟】写提纲', policy: '探索', why: '确定结构', gate: '说明论据', dependsOn: [] },
  { id: 'count', kind: 'ai', title: '【模拟】统计样本', policy: '指标', why: '明确基数', gate: '注明范围', dependsOn: [] },
  { id: 'accept', title: '【模拟】签收', policy: '结果', why: '核对交付', gate: '本人同意',
    kind: 'signoff', dependsOn: ['ask', 'plan', 'count'] },
]
send({ actor: 'chief', command: { type: 'create', plan: {
  id, name: '【模拟】读者回访', goal: '准备回访材料', success: '交付提纲、问题和统计说明', nodes,
} } })
approve('plan', 'g0')
const a = dispatch('ask')
const b = dispatch('plan')
dispatch('count')
const parallel = show().strategies
const proposalId = send({ actor: 'chief', command: {
  type: 'propose', revision: show().revision, reason: '读者在追问案例',
  changes: [
    { nodeId: 'ask', instruction: '只问案例', strategy: { policy: '反馈', why: '了解偏好', gate: '取得答复' } },
    { nodeId: 'plan', instruction: '示例优先', strategy: { policy: '交付', why: '补足案例', gate: '附提纲' } },
  ],
} }).eventId
for (const { nodeId, runId } of [a, b]) {
  send({ actor: 'system', command: { type: 'save', nodeId, runId, proposalId, checkpoint: 'mock/' + runId } })
}
const paused = show().nodes.map(({ id, status }) => ({ id, status }))
report('count', '演练 10 份样本')
approve('change', 'adjust')
dispatch('ask')
dispatch('plan')
const switched = show().strategies
report('ask', '演练回访问题')
report('plan', '演练案例提纲')
// Simulate individual preview actions against the mock body returned for each run.
const previewed = show().inbox.signoffs[0]!.manifest!.map(item => {
  const body = show().nodes.find(n => n.id === item.nodeId)!.outputs.find(o => o.runId === item.runId)!.summary
  const sha256 = createHash('sha256').update(body).digest('hex')
  if (sha256 !== item.sha256 || item.path !== 'mock/' + sha256) throw Error('模拟预览不匹配')
  return { ...item, sha256 }
})
const decision = approve('signoff', 'g2', previewed)
const duplicate = db.apply(id, 'g2', decision).duplicate
console.log(JSON.stringify({
  source: '【模拟】任务、AI 回执、检查点和门禁均为本地演练。事件由真实 SQLite 内存库生成，无外部导出。',
  parallel, paused, switched, duplicate, signatures: show().signed.length, exports: 0,
  final: show(), events: db.events(id),
}, null, 2))
db.close()
