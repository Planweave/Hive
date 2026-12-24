import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync, writeFileSync} from 'node:fs'
import {fixture,meta,mock,decision,sign} from './fixture.mjs'
import {purposeModel,item,scenarios} from './purpose.mjs'
const dest='dist/connect/r3-evidence'
mkdirSync(dest,{recursive:true})
const save=(name,data)=>writeFileSync(dest+'/purpose-'+name+'.json',JSON.stringify(data,null,2))
const hasCard=p=>p.cards.some(c=>c.kind==='signoff')
const finish=(f,p)=>{
  const n=p.nodes.find(n=>n.phase==='waiting_user')
  return f.ui.done(p.id,{actor:'user',command:{type:'done',nodeId:n.id,version:n.version,note:'【模拟】本人补充'}},meta(p.revision))
}
for(const scenario of Object.keys(scenarios))test('用途 · '+scenario,async t=>{
  const calls=[]
  const model=purposeModel(scenario,calls)
  let f=await fixture(model)
  t.after(()=>f.close())
  const draft=await f.ui.plan('【模拟】'+scenario,meta())
  if(scenario==='material'){
    // Hive v1 D03: 交付型计划仅含素材无成品时，确认前拦截，执行次数为零；修改草稿补成品后确认签收
    assert.equal(draft.validation.canConfirm,false)
    assert.equal(draft.executionCount,0)
    await assert.rejects(f.ui.confirm(draft,meta()),/VALIDATION_REQUIRED/)
    assert.equal(calls.length,0)
    const next=await f.ui.revise('【模拟】增加成品',{planId:draft.id,...meta(draft.revision)})
    assert.equal(next.validation.canConfirm,true)
    await f.ui.confirm(next,meta())
    const confirmed=await f.wait(hasCard)
    assert.deepEqual(confirmed.cards[0].targets,['n1'])
    assert.equal(calls.length,1)
    return save(scenario,{source:f.ui.source,draft,next,confirmed,calls})
  }
  await f.ui.confirm(draft,meta())
  const initial=await f.wait(p=>hasCard(p)||p.nodes.some(n=>n.phase==='waiting_user'))
  const proof={source:f.ui.source,initial,calls}
  if(initial.nodes.some(n=>n.phase==='waiting_user'))await finish(f,initial)
  let p=await f.read()
  const id=p.id
  if(scenario==='noDelivery'){
    assert.deepEqual(p.cards,[])
    assert.deepEqual(p.signed,[])
    assert.equal(p.stage,'completed')
    proof.after=p
    return save(scenario,proof)
  }
  const targets=scenario==='parallel'?['n2','n3']:scenario==='gate'?['n1']:['n2']
  assert.deepEqual(p.cards[0].targets,targets)
  assert.deepEqual(p.cards[0].manifest.map(m=>m.nodeId),targets)
  assert(p.cards[0].manifest.every(m=>p.nodes.find(n=>n.id===m.nodeId).purpose==='deliverable'))
  for(const n of p.nodes.filter(n=>n.purpose==='check')){
    const receipt=JSON.parse(n.outputs[0].artifacts[0].text)
    assert.equal(n.dependsOn.length,1)
    assert.equal(receipt.subject.nodeId,n.dependsOn[0])
    assert.equal(receipt.subject.runId,p.nodes.find(x=>x.id===n.dependsOn[0]).current)
    const wrong=sign(p)
    wrong.command.previewed[0]={nodeId:n.id,runId:n.current,version:n.version,path:n.outputs[0].artifacts[0].path,sha256:n.outputs[0].artifacts[0].sha256}
    await assert.rejects(f.ui.decide(id,wrong,meta(p.revision)),/PREVIEW_REQUIRED/)
  }
  if(scenario==='parallel'){
    const stale=sign(p)
    const original=p
    const card=p.cards[0]
    await f.ui.decide(id,decision(card,false,'【模拟】只改甲',['n2']),meta(p.revision))
    p=await f.wait(hasCard)
    assert.deepEqual(p.nodes.map(n=>n.runs.length),[1,2,1,2,1,0])
    assert.deepEqual(p.cards[0].manifest.map(m=>m.version),[2,1])
    assert.deepEqual(original.cards[0].manifest[1],p.cards[0].manifest[1])
    assert.deepEqual(original.nodes[4].outputs,p.nodes[4].outputs)
    assert.equal(JSON.parse(p.nodes[3].outputs[1].artifacts[0].text).subject.runId,p.nodes[1].current)
    assert.equal(calls.length,4)
    await assert.rejects(f.ui.decide(id,stale,meta(p.revision)),/STALE_CARD/)
    const wrong=sign(p)
    wrong.command.previewed=stale.command.previewed
    await assert.rejects(f.ui.decide(id,wrong,meta(p.revision)),/PREVIEW_REQUIRED/)
    proof.rework=p
  }
  const request=sign(p), options=meta(p.revision)
  const receipt=await f.ui.decide(id,request,options)
  f.close()
  f=await fixture(model,undefined,f.dir)
  assert.deepEqual(await f.ui.decide(id,request,options),receipt)
  const after=await f.read()
  proof.reopened=after
  if(scenario==='gate'){
    assert.equal(after.stage,'active')
    assert.equal(after.nodes[1].signedCardId,p.cards[0].id)
    assert.equal(after.nodes[2].phase,'waiting_user')
    await finish(f,after)
  }
  const result=await f.read()
  assert.equal(result.stage,'signed')
  assert.equal(result.signed.length,1)
  assert.deepEqual(result.signed[0].manifest,p.cards[0].manifest)
  assert.deepEqual(result.cards,[])
  save(scenario,{...proof,result})
})

test('检查仅绑定一件成品，拒绝素材与多件，缺失检查用途自动补齐',async()=>{
 const product=item('成品',[],'deliverable')
 const check=item('核实',[1],'check','verify.review')
 // 多件成品直接拒绝构图
 {
  const f=await fixture(mock([product,product,{...check,depends:[1,2]}]))
  try{
    await assert.rejects(f.ui.plan('【模拟】多件检查',meta()),/检查/)
    assert.deepEqual(await f.post('drafts'),[])
  }finally{f.close()}
 }
 // 检查指向素材：原生规划器不允许确认（且拒绝篡改显式 material 为 deliverable）
 {
  const f=await fixture(mock([item('素材',[],'material'),check]))
  try{
    const blocked=await f.ui.plan('【模拟】素材检查',meta())
    assert.equal(blocked.validation.canConfirm,false)
    await assert.rejects(f.ui.confirm(blocked,meta()),/VALIDATION_REQUIRED/)
  }finally{f.close()}
 }
 // Hive v1 P01: verify.review 可由节点类型唯一确定用途，原生规划器直接确定性补齐为 check 并通过校验
 const f=await fixture(mock([product,{...check,purpose:undefined}]))
 try{
  const repaired=await f.ui.plan('【模拟】补齐检查用途',meta())
  assert.equal(repaired.validation.canConfirm,true)
  assert.equal(repaired.nodes[1].purpose,'check')
 }finally{f.close()}
})

test('新草稿全漏 purpose 不切入历史流程，确认前暂停',async t=>{
 const nodes=scenarios.material.map(({purpose,...node})=>node)
 const f=await fixture(mock(nodes))
 t.after(()=>f.close())
 const d=await f.ui.plan('【模拟】新草稿漏用途',meta())
 assert.equal(d.origin,'new')
 assert.equal(d.ruleVersion,'hive-v1')
 assert.equal(d.validation.repairCount,1)
 assert.equal(d.validation.canConfirm,false)
 assert.equal(d.executionCount,0)
 await assert.rejects(f.ui.confirm(d,meta()),/VALIDATION_REQUIRED/)
 assert.deepEqual(await f.ui.list(),[])
 save('legacy',d)
})
