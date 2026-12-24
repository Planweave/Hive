// 【模拟】Use the original Q02 historical values for extraction and judgment, and the real local core.
import {createHash,randomUUID} from 'node:crypto'
import {readFileSync,mkdtempSync,rmSync} from 'node:fs'
import {resolve,join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'
const [src,core,bridge,stage]=process.argv.slice(2)
const load=f=>import(pathToFileURL(resolve(f)))
const {planner,toProgress,parseResearchMaterial}=await load(join(src,'planner.ts'))
const {Progress}=await load(core)
const {outcomeToDecisionSpec}=await load(bridge)
const q02=JSON.parse(readFileSync(new URL('test/fixtures/v1-rework3-compose/input/q02-live.json',import.meta.url)))
const plain=JSON.parse(readFileSync(new URL('test/fixtures/hive-trial-combined/input/plain-before-poem.json',import.meta.url)))
const sim=value=>({value:structuredClone(value),model:'【模拟】历史回放',usage:null,cost:null,session:null})
const work=mkdtempSync(join(tmpdir(),'v4-requirements-')),fails=[]
const sha=s=>createHash('sha256').update(s).digest('hex')
const act=(g,id,actor,command)=>g.apply(id,randomUUID(),{actor,command}).view
const name='【模拟】比较。'
const original='月费不超过200元（含税）并必须当天到账'
const requirements=[
 ['different-definition',original,'取消月费不超过200元（未税）的限制',[200,0]],
 ['matching-definition',original,'取消月费不超过200元（含税）的限制',[0]],
 ['cancel-unspecified',original,'取消月费上限',[0]],
 ['different-denominator','工期不超过3天（工作日）','取消工期不超过3天（自然日）的限制',[3]],
 ['mixed-preference','必须当天到账 低价优先',null,[0]],
 ['paired','月费不超过200元并必须当天到账 低价优先',null,[200,0]],
 ['adjacent','必须当天到账低价优先',null,[0]],
 ['preference-only','希望当天到账 低价优先',null,[]],
 ['prefixed-preference','希望月费不超过200元',null,[]],
 ['negation','不要求必须当天到账',null,[]],
 ['general-mix','工期不超过3天 质量优先',null,[3]],
 ['change-to-soft','工期不超过3天','把工期不超过3天改为偏好',[]],
 ['titles','以《门票不超过100元》《门票不超过200元》为题各写一首诗',null,[]],
 ['one-title','写诗，题目为《门票不超过100元》',null,[]],
 ['plain-real','写一封信，限时不超过3分钟',null,[3]],
 ['title-plus-limit','以《门票不超过100元》《门票不超过200元》为题写两首诗，朗读时长不超过3分钟',null,[3]],
 ['genuine-conflict','工期不超过3天，工期不超过5天',null,'clarify'],
]
for(const [mode,text,edit,expected]of requirements){
  const ordinary=['titles','one-title','plain-real','title-plus-limit'].includes(mode)
  const plan=structuredClone(ordinary?plain.calls[0].value:q02.calls[0].value)
  const goal=ordinary?'【模拟】'+text:name+text
  plan.goal=goal;plan.hardConstraints=[]
  const p=planner(async()=>sim(plan)),r={stage,mode,source:'【模拟】目标原文与改口，模型门槛留空',goal,edit,expected}
  try{
    let d=await p.plan(goal)
    r.original=d.hardConstraints??[]
    if(edit)d=await p.revise(edit)
    const mapped=toProgress(d)
    r.rules=d.hardConstraints??[];r.validation=d.validation
    assert.deepEqual(r.rules,mapped.hardConstraints??[])
    if(d.validation.canConfirm)p.confirm(d)
    else assert.throws(()=>p.confirm(d))
    r.ok=expected==='clarify'?!d.validation.canConfirm:d.validation.canConfirm&&JSON.stringify(r.rules.map(x=>x.value))===JSON.stringify(expected)
  }catch(e){r.error=e.message}
  finally{if(!r.ok)fails.push(mode);console.log(JSON.stringify(r));p.close()}
}
for(const mode of ['full','missing-lens','missing-first','missing-both','explicit-personal','extra-facts','comparison-order','false-lens','changed-names']){
 const f=structuredClone(q02),[plan,data,judge]=f.calls.map(c=>c.value)
 const direct=mode==='extra-facts', user=mode==='explicit-personal'
 const rawGoals={full:f.goal}
 plan.nodes.forEach((n,i)=>n.materialRefs=i?[]:f.materials.map(({id,sha256})=>({id,sha256})))
 if(direct){
   plan.goal=f.goal='【模拟】只按月费排序，另保留资料供查阅。'
   plan.nodes[0].instruction='按月费从低到高提取费用，另记录到账天数供参考。'
   plan.nodes[1].instruction='按月费排序。'
 }
 if(mode==='comparison-order'){
   plan.goal=f.goal='【模拟】比较到账天数和月费。'
   plan.nodes[0].instruction='提取到账天数和月费。'
   plan.nodes[1].instruction='逐项核实。'
 }
 if(mode==='changed-names'){
   const repl=s=>s.replaceAll('月费','能耗').replaceAll('到账天数','时延').replaceAll('元','度').replaceAll('自然日','标准秒')
   for(const x of [plan,data,judge])Object.assign(x,JSON.parse(repl(JSON.stringify(x))))
   for(const m of f.materials){m.content=repl(m.content);m.sha256=sha(m.content);m.size=Buffer.byteLength(m.content)}
   f.goal='【模拟】分别比较能耗与时延。';plan.goal=f.goal
   plan.nodes[0].materialRefs=f.materials.map(({id,sha256})=>({id,sha256}))
 }
 if(user)plan.nodes[1].requireUserDecision=true
 if(mode!=='full'){
   const i=mode==='missing-first'?0:1
   data.priorities.splice(i,1)
   judge.preferenceComparisons.splice(i,1)
   if(mode==='false-lens'){
     data.priorities.push({...data.priorities[0],id:'another'})
     judge.preferenceComparisons.push({...judge.preferenceComparisons[0],priorityId:'another'})
   }
   if(mode==='missing-both'){
     data.evidence=data.evidence.filter(e=>e.metric==='月费')
     judge.basis.sourceIds=data.evidence.map(e=>e.id)
     judge.basis.columns.pop();judge.basis.rows.forEach(row=>row.pop())
   }
 }
 let g,p,writing=0
 const record={mode,stage,source:'【模拟】Q02 曾用 Hermes 响应，按场景删改，当前判断与执行均为桩',goal:f.goal,
    planned:plan.nodes.slice(0,2).map(n=>n.instruction),metrics:data.evidence.map(e=>e.metric),priorities:data.priorities,compared:judge.preferenceComparisons}
 const simModel=async(prompt,schema)=>{
   if(schema.properties.nodes)return sim(plan)
   if(schema.properties.evidenceComparable)return sim(judge)
   if(schema.properties.evidence)return sim(data)
   writing++;return sim({text:'【模拟】据现有判断生成建议。'})
 }
 const reopen=()=>{
   p?.close();g?.close()
   g=new Progress(join(work,mode+'-c.db'),{workspaceId:'trial',deviceId:'mock',tools:[]})
   p=planner(simModel,[],{file:join(work,mode+'-p.db'),progress:g})
 }
 try{
   reopen()
   const d=await p.plan(f.goal,{materials:f.materials})
   const app=p.confirm(d),id=d.id
   const send=(a,c)=>act(g,id,a,c)
   const card=send('chief',{type:'create',plan:toProgress(d)}).cards[0]
   const v=send('user',{type:'decide',cardId:card.id,version:card.version,approve:true})
   send('system',{type:'dispatch',nodeId:'n1',revision:v.revision})
   const n1=g.packet(id,'n1'),snap=await p.execute(n1,{})
   send('worker',{type:'submit',nodeId:'n1',runId:n1.runId,result:{summary:'【模拟】提取',artifacts:[{path:'facts.json',sha256:snap.artifact.sha256}]}})
   const live=send('system',{type:'verify',nodeId:'n1',runId:n1.runId,ok:true,reason:'【模拟】按原文逐项核验'})
   const part=parseResearchMaterial(snap.artifact.text)
   record.accepted=part.evidence.length
   const bundle=part=>({...part,evidence:part.evidence.map(e=>{
     const orig=f.materials.find(m=>m.id===e.source)
     assert.ok(orig&&sha(orig.content)===orig.sha256&&orig.content.includes(e.summary))
     return {...e,verified:true,appliesToPlan:true}
   }),planId:id,nodeId:'n2',goal:d.goal,knownPreferences:[],hardConstraints:[],requireUserDecision:user,
     evidenceVersion:sha(JSON.stringify([app.approved,'n2',[['n1',n1.version,n1.runId,snap.call.id,snap.artifact.sha256]]]))})
   const standalone=planner(simModel)
   try{record.explicit=(await standalone.evaluateJudgment(bundle(data))).kind}finally{standalone.close()}
   if(part.evidence.length){
     const b=bundle(part),a=await p.evaluateJudgment(b)
     record.outcome=a.kind
     const decision=outcomeToDecisionSpec(b,a,live,'n2')
     send('system',{type:'updateEvidence',nodeId:'n2',expectedRevision:live.revision,expectedPhase:'waiting_external',decision})
   }
   reopen()
   const viewed=g.show(id)
   record.cards=viewed.cards.filter(c=>c.kind==='decision').length
   record.winner=viewed.nodes[1].decisionRecord?.selectedOptionId??null
   record.dispatchable=viewed.dispatchable
   if(viewed.dispatchable.includes('n3')){
     send('system',{type:'dispatch',nodeId:'n3',revision:viewed.revision})
     const n3=g.packet(id,'n3')
     try{await p.execute(n3,{n2:viewed.nodes[1].answer})}catch(e){record.writeBlocked=e.message}
   }
   record.writes=writing
   record.ok=mode==='full'?record.outcome==='ask_preference'&&record.cards===1&&!writing:
     direct?record.outcome==='recommend'&&record.winner==='A'&&writing===1:
     !record.winner&&!record.cards&&!writing&&(!part.evidence.length||record.outcome==='insufficient_evidence')&&record.explicit==='insufficient_evidence'
 }catch(error){record.error=error.message;record.where=error.stack.split('\n').slice(1,4)}
 finally{record.counts=p.counts();if(!record.ok)fails.push(mode);console.log(JSON.stringify(record));p.close();g.close()}
}
rmSync(work,{recursive:true,force:true})
if(stage==='after')assert.deepEqual(fails,[])
