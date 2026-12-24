import test from 'node:test'
import assert from 'node:assert/strict'
import {originalProof, originalNegatives, limitedNegatives, frozenGap, saved, retired, sample} from './old-inputs.mjs'
import {decisionPlan} from './fixtures.mjs'
const root = process.env.BASELINE==='1'?'./before-snapshot/':'../'
const {toTimeline,reviewCard,canCorrectDecisionNode,buildCorrectDecisionRequest}=await import(root+'projection.js')
const {activeGroups}=await import(root+'timeline/timeline.js')
function review(p){
  const v=toTimeline(p)
  return reviewCard(v,v.cards[0])
}
test('原始核回 A 只核 B',()=>{
  const p=originalProof()
  assert.deepEqual(review(p).runIds,[p.nodes[0].runs[1].id])
})
test('保留原 gap 样本，execution.reason 缺失冻结',()=>{
  const p=frozenGap()
  assert.equal(review(p).available,false)
  assert.match(review(p).recoveryReason,/原因/)
})
test('独立变体，完整 gap 允许按序核实 A、B',()=>{
  const p=frozenGap()
  p.nodes[0].executions[1].reason=p.nodes[0].runs[1].reason
  assert.deepEqual(review(p).runIds,p.cards[0].recovery.runIds)
})
test('limited 原事件号样本缺核回证明冻结',()=>{
  const p=sample('limited-before').plan
  assert.equal(review(p).available,false)
  assert.deepEqual(review(p).runIds,[])
})
for(const [name,mutate] of originalNegatives) test('v1 R02 '+name,()=>{
  const p=originalProof()
  mutate(p)
  const rev=review(p)
  assert.equal(rev.available,false)
  assert.deepEqual(rev.runIds,[])
  assert.match(rev.recoveryReason,/暂时无法确认上次执行状态/)
})
for (const [name,mutate] of Object.entries(limitedNegatives)) test('limited '+name,()=>{
  const p=originalProof(),n=p.nodes[0]
  assert.ok(review(p).available)
  mutate(n.executions[0],n,p.cards[0])
  assert.deepEqual(review(p).runIds,[])
  assert.equal(review(p).available,false)
})
for(const mode of ['running','unknown','broken','retired']) test('round3 '+mode,()=>{
  const x=review(retired(mode))
  assert.equal(x.available,mode==='retired')
  assert.deepEqual(x.runIds,mode==='retired'?['last']:[])
})
for(const mode of ['gap','model','retired','missing','reverse','omit']) test('R2 保存样本 '+mode,()=>{
  const p=saved(mode)
  const ids=p.nodes[0].runs.map(r=>r.id)
  assert.deepEqual(review(p).runIds,mode==='gap'?ids:mode==='model'?ids.slice(-1):[])
})
test('跳过未开始、过期和未确认策略；保留真实观察项',()=>{
  const n={policy:'时间',status:'running'}
  assert.deepEqual([...activeGroups([n,
    ...['planned','paused','done','failed','waiting'].map(status=>({...n,status})),
    {...n,confirmed:false},{...n,startAt:'2030-01-01T00:00:00Z'},{...n,endAt:'2020-01-01T00:00:00Z'},
    {...n,observing:true,status:'waiting',policy:'指标'}],Date.parse('2026-01-01')).values()].map(g=>g.length),[1,1])
})
for(const revision of [undefined,null,0,-1,2.5,'10',Number.MAX_SAFE_INTEGER+1]) test('拒绝无效计划版号 '+JSON.stringify(revision),()=>{
  const p=decisionPlan()
  p.revision=revision
  assert.equal(canCorrectDecisionNode(p,p.nodes[0]).allowed,false)
  assert.throws(()=>buildCorrectDecisionRequest(p,p.nodes[0],'改选'))
})
test('缺计划或节点标识禁止纠正',()=>{
  for(const who of ['plan','node']){
    const p=decisionPlan()
    delete (who==='plan'?p:p.nodes[0]).id
    assert.equal(canCorrectDecisionNode(p,p.nodes[0]).allowed,false)
  }
})
