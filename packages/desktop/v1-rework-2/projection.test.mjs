import test from 'node:test'
import assert from 'node:assert/strict'
import { decisionPlan, archive, materials, draft, recovery } from './fixtures.mjs'
const before = process.env.BASELINE === '1'
const { toTimeline, toDraftView, buildCorrectDecisionRequest, canCorrectDecisionNode, reviewCard } =
  await import(before ? './before-snapshot/projection.js' : '../projection.js')

for (const withdrawn of [true, false]) {
  test((withdrawn ? '系统撤回' : '本人已答') + '后仅 decision 更新，问题与证据须成对取最新值', () => {
    const p = decisionPlan(withdrawn)
    Object.assign(p.nodes[0].decision, { questionVersion: 4, evidenceVersion: 'ev-3' })
    const view = toTimeline(p)
    const req = buildCorrectDecisionRequest(view, view.nodes[0], '改选 B')
    assert.deepEqual([req.command.questionVersion, req.command.evidenceVersion], [4, 'ev-3'])
    assert.equal(view.nodes[0].decisionRecord.evidenceVersion, 'ev-2')
  })
}
test('当前节点版本缺失时不借用历史记录拼接提交', () => {
  for (const changes of [{ questionVersion: undefined }, { questionVersion: 0 }, { evidenceVersion: undefined }, null]) {
    const p = decisionPlan(true)
    const n = p.nodes[0]
    n.decision = changes && { ...n.decision, ...changes }
    assert.equal(canCorrectDecisionNode(p, n).allowed, false)
  }
})
test('计划、隔离历史与草稿按四种身份分组，保留核实状态与来源', () => {
  const inputs = [toTimeline(archive(true)), toTimeline(archive(false)),
    toDraftView({ ...draft(), materials: [...materials, ...materials] })]
  for (const view of inputs) assert.deepEqual(view.materials, materials)
})
test('已删空草稿及重拟计划即使有旧资料也不回填', () => {
  const old = { origin: 'replan', fromSummary: { materials }, contextFiles: ['报价.xlsx'], materials: [] }
  assert.deepEqual(toDraftView({ ...draft(), ...old }).materials, [])
  assert.deepEqual(toTimeline({ ...archive(false), ...old, verifiableHistory: { materials } }).materials, [])
})
test('仅名称或上下文中的材料不产生身份和核实标记', () => {
  const { materials: rows } = toTimeline({ ...decisionPlan(), materials: ['名称', '名称'], contextFiles: ['名称', '上下文'] })
  assert.deepEqual(rows.map(m => [m.name, 'id' in m, 'verified' in m]), [['名称', false, false], ['上下文', false, false]])
})
for (const kind of ['missing', 'empty', 'nonhex', 'short', 'noProof', 'normal', 'r4']) {
  test('恢复卡核对 ' + kind, () => {
    const p = toTimeline(recovery(kind))
    const review = reviewCard(p, p.cards[0])
    const pass = kind === 'normal' || kind === 'r4'
    assert.equal(review.available, pass)
    assert.deepEqual(review.runIds, pass ? ['B'] : [])
    if (!pass) {
      assert.equal(review.canCancel, false)
      assert.match(review.recoveryReason, /暂时无法确认/)
    } else if (kind === 'normal') assert.equal(review.evidenceDigest, 'aB10'.repeat(16))
  })
}
test('拒绝空格、带尾换行的摘要及过期来源，禁止先修剪再发', () => {
  for (const change of [{ evidenceDigest: ' ' + 'a'.repeat(64) }, { evidenceDigest: 'f'.repeat(64) + '\n' },
    { evidenceDigest: null }, { planId: 'other' }, { revision: 7 }, { requiredRunIds: ['A'] }]) {
    const p = toTimeline(recovery())
    Object.assign(p.cards[0].recoveryEvidence, change)
    assert.equal(reviewCard(p, p.cards[0]).available, false)
  }
})
import { researchPlan } from './fixtures.mjs'

test('调研来源仅限同计划依赖链中的 AI 或工具材料，按 ID 去重', () => {
  const path = toTimeline(researchPlan('waiting',['lookup','quotes','quotes']))
  assert.deepEqual(path.nodes[2].research.links.map(n => n.id), ['lookup','quotes'])
  assert.equal(path.nodes[2].research.checking, true)
  assert.equal(path.isWaiting, false)
  for (const ref of ['select', 'anotherPlan', 'unrelated', 'deliverable', 'user']) {
    const p = researchPlan('ask',[ref])
    p.nodes.push({ ...p.nodes[0], id:'unrelated' })
    if (ref === 'deliverable' || ref === 'user') {
      Object.assign(p.nodes[0], { id:ref, ...(ref === 'user' ? {kind:'user'} : {purpose:'deliverable'}) })
      p.nodes[1].dependsOn = [ref]
    }
    const v = toTimeline(p)
    assert.equal(v.nodes[2].research.invalid,true,ref)
    assert.deepEqual(v.nodes[2].research.links,[])
    assert.equal(v.cards.length,0)
  }
})
test('缺省、null 与 [] 不从 choices 或上游猜测调研', () => {
  for (const value of [undefined,null,[]]) {
    const p = researchPlan('legacy')
    p.nodes[2].researchEvidenceNodeIds = value
    const v = toTimeline(p)
    assert.ok(!v.nodes[2].research)
    assert.equal(reviewCard(v,v.cards[0]).available,true)
  }
})
test('主动首评等待不生成普通选择，材料正文不混入重拟元数据', () => {
  const p = toTimeline(researchPlan('phantom'))
  assert.equal(p.cards.length,0)
  assert.equal('content' in p.materials[0],false)
  const d = researchPlan('draft')
  const original = structuredClone(d)
  const view = toDraftView(d)
  assert.deepEqual(view.raw,original)
  assert.equal(view.nodes[2].requireUserDecision,true)
})
test('中断链内的无快照轮次仍须核对结束原因', () => {
  const p = recovery()
  const n = p.nodes[0]
  const gap = { ...n.runs[1],id:'C' }
  n.runs.push(gap)
  n.executions.push({ ...gap,snapshotAvailable:false })
  n.runId = p.cards[0].runId = 'C'
  p.cards[0].recovery.runIds.push('C')
  p.cards[0].recoveryEvidence.requiredRunIds.push('C')
  const v = toTimeline(p)
  assert.deepEqual(reviewCard(v,v.cards[0]).runIds,['B','C'])
  delete v.nodes[0].executions.at(-1).reason
  assert.equal(reviewCard(v,v.cards[0]).available,false)
})
