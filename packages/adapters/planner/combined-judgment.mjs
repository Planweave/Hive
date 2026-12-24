// 【模拟】The four-row source and both one-variable variants are the retained provider values.
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {pathToFileURL} from 'node:url'
const [folder,core,bridge,stage]=process.argv.slice(2)
const load=f=>import(pathToFileURL(resolve(f)))
const {planner,toProgress,parseResearchMaterial}=await load(join(folder,'planner.ts'))
const {supportsMeasurement}=await load(join(folder,'judgment.ts'))
const {Progress}=await load(core)
const {outcomeToDecisionSpec}=await load(bridge)
const fixture=mode=>JSON.parse(readFileSync(new URL('test/fixtures/hive-trial-combined/input/extra-q09-before-'+mode+'.json',import.meta.url)))
const sim=value=>({model:'【模拟】原始响应回放',usage:{input_tokens:3,output_tokens:2},cost:0.2,value:structuredClone(value),session:null})
const sha=s=>createHash('sha256').update(s).digest('hex')
const tmp=mkdtempSync(join(tmpdir(),'offline-judgment-')),wrong=[]
for(const mode of ['reverse-control','fee-string','alternate-order','forward','forward-string','neutral','missing-option','missing-reason','judge-invalid','judge-unknown']){
 const original=['fee-string','alternate-order','reverse-control'].includes(mode)
 const fixtureData=fixture(original?mode:'reverse-control'),{goal,materials,calls}=fixtureData
 const [raw,body,judge]=calls.map(c=>c.value)
 if(mode.startsWith('forward')||mode==='neutral'){
   judge.preferenceComparisons[0].topOptionId='A'
   judge.preferenceComparisons[0].ranking=['A','B']
   judge.preferenceComparisons[0].reason='综合同口径数据。'
 }
 if(mode==='neutral')raw.nodes[0].instruction='只提取原文，甲乙两项比较，方向未指定。'
 if(mode==='forward-string')body.evidence[0].value='100'
 if(mode==='missing-option')raw.nodes[1].choices.push('工具C')
 if(mode==='missing-reason')judge.preferenceComparisons[0].reason='据计算得出。'
 if(mode==='judge-invalid')judge.preferenceComparisons[0].ranking=['no-such-option']
 for(const [i,n] of raw.nodes.entries())n.materialRefs=i?[]:materials.map(({id,sha256})=>({id,sha256}))
 const file=join(tmp,mode+'.db'),db=join(tmp,mode+'-core.db'),options={workspaceId:'mock',deviceId:'local',tools:[]}
 let g,p,write=0
 const model=async(prompt,schema)=>{
   if(schema.properties.nodes)return sim(raw)
   if(schema.properties.evidenceComparable){
     if(mode==='judge-unknown')throw Error('TIMEOUT')
     return sim(judge)
   }
   if(schema.properties.evidence)return sim(body)
   write++;throw Error('no writing before answer')
 }
 const restart=()=>{p?.close();g?.close();g=new Progress(db,options);p=planner(model,[],{file,progress:g})}
 const record={mode,stage,source:'【模拟】宿主原题与判断值，规划增加可见原件引用',original}
 try{
   restart()
   const d=await p.plan(goal,{materials}),approval=p.confirm(d),id=d.id
   const send=(actor,command)=>g.apply(id,randomUUID(),{actor,command}).view
   const card=send('chief',{type:'create',plan:toProgress(d)}).cards[0]
   const active=send('user',{type:'decide',cardId:card.id,version:card.version,approve:true})
   send('system',{type:'dispatch',nodeId:'n1',revision:active.revision})
   const packet=g.packet(id,'n1'),r=await p.execute(packet,{})
   send('worker',{type:'submit',nodeId:'n1',runId:r.runId,result:{summary:'【模拟】核实',artifacts:[{path:'data.json',sha256:r.artifact.sha256}]}})
   const v=send('system',{type:'verify',nodeId:'n1',runId:r.runId,ok:true,reason:'【模拟】原件一致'})
   const data=parseResearchMaterial(r.artifact.text)
   Object.assign(record,{rows:judge.basis.rows,order:judge.preferenceComparisons[0],sourceInstruction:raw.nodes[0].instruction,
     originalValue:body.evidence[0].value,accepted:data.evidence.length,directions:data.priorities})
   if(data.evidence.length){
     const b={...data,goal:d.goal,planId:id,nodeId:'n2',knownPreferences:[],hardConstraints:[],requireUserDecision:true,
       evidenceVersion:sha(JSON.stringify([approval.approved,'n2',[['n1',r.version,r.runId,r.call.id,r.artifact.sha256]]])),
       evidence:data.evidence.map(e=>{
         const m=materials.find(m=>m.id===e.source)
         assert.ok(m&&sha(m.content)===m.sha256&&m.content.includes(e.summary))
         return {...e,verified:true,appliesToPlan:true}
       })}
     try{
       const result=await p.evaluateJudgment(b)
       record.outcome=result.kind;record.gap=result.coreDecision.basis.gap
       const decision=outcomeToDecisionSpec(b,result,v,'n2')
       send('system',{type:'updateEvidence',nodeId:'n2',decision,expectedPhase:'waiting_external',expectedRevision:v.revision})
     }catch(e){
       if(!mode.startsWith('judge-'))throw e
       record.error=e.message
     }
   }
   restart()
   const after=g.show(id)
   record.cards=after.cards.filter(c=>c.kind==='decision').length
   record.writes=after.nodes[2].runs.length
   record.log=p.callLog().find(x=>x.kind==='judge')
   record.ok=record.writes===0&&write===0&&record.cards===(mode.startsWith('forward')?1:0)&&
     (mode==='missing-option'?record.accepted===0:mode.startsWith('judge-')?record.log.state==='failed'&&record.log.id===record.log.call.id&&
       (mode==='judge-invalid'?record.log.call.cost===0.2&&record.log.call.usage.input_tokens===3:record.log.call.cost===null&&record.log.call.usage===null):
       record.outcome===(mode.startsWith('forward')?'ask_preference':'insufficient_evidence'))
 }catch(e){record.unexpected=e.message;record.where=e.stack.split('\n').slice(1,3)}
 finally{if(!record.ok)wrong.push(mode);console.log(JSON.stringify(record));p.close();g.close()}
}
for(const optionId of ['A','B']){
 const row={id:'row',source:'quote',optionId,metric:'月费',value:300,unit:'元',definition:'含税',summary:'工具A 开户费100元（一次性）、工具B开户费10元（一次性）、月费300元（含税）'}
 const actual=supportsMeasurement(row,'工具'+optionId,['工具A','工具B']),ok=actual===(optionId==='B')
 if(!ok)wrong.push('owner-'+optionId)
 console.log(JSON.stringify({stage,mode:'owner-'+optionId,actual,ok,row}))
}
rmSync(tmp,{recursive:true,force:true})
if(stage==='after')assert.deepEqual(wrong,[])
