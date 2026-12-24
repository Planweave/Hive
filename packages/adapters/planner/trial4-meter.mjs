// 【模拟】real per-call Progress ledger and local planner. Only the provider and trusted service loop are doubles.
import {randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {pathToFileURL} from 'node:url'
import {DatabaseSync} from 'node:sqlite'
const [src,core,stage]=process.argv.slice(2)
const load=f=>import(pathToFileURL(resolve(f)))
const {planner,toProgress}=await load(join(src,'planner.ts'))
const {Progress}=await load(core)
const read=k=>JSON.parse(readFileSync(new URL(k+'.json',import.meta.url)))
const quotes=read('test/fixtures/v1-rework3/samples/Q08')
const raw=read('test/fixtures/hive-trial-combined/input/plain-before-plain').calls[0].value
const common={...raw.nodes[0],title:'【模拟】确定主题',capability:'human.choose',purpose:'none',materialRefs:[]}
const documents=['甲','乙'].map(k=>({...raw.nodes[0],title:'【模拟】寓言'+k,instruction:'【模拟】撰写'+k,depends:[1],materialRefs:[]}))
const normal={...raw,nodes:[common,...documents]}
const research=read('test/fixtures/v1-rework3-compose/input/q02-live').calls[0].value
for(const node of research.nodes)node.materialRefs=[]
const testroot=mkdtempSync(join(tmpdir(),'r4-usage-')),bad=[]
const readState=v=>({revision:v.revision,stage:v.stage,usage:v.usage,unknown:v.usageUnknown,checks:v.inbox.checks,
  runs:v.nodes.map(n=>[n.id,n.phase,n.status,n.runs.length]),dispatchable:v.dispatchable,cards:v.cards.map(c=>c.kind)})
const cases=['both-returned','inflight','invalid','undefined','timeout','zero','new-start','pre-reservation','review-late','review-preflight',
  'stale-review','closing-worker','mirror-error','restart-before-charge','judgment','judgment-invalid',
  'judgment-undefined','judgment-timeout','judgment-zero','judgment-late','judgment-close','judgment-tamper']
for(const mode of cases){
 const j=mode.startsWith('judgment'),file=join(testroot,mode+'.p'),db=join(testroot,mode+'.c')
 const out={mode,stage,source:'【模拟】core-v5-usage 或同契约后续固定版，真实计量与双库，模型回包及宿主调度为桩',phases:[],saved:[],steps:[]}
 const gate=Promise.withResolvers(),entered=Promise.withResolvers()
 let g,p,id,issuance=0,unknown=false
 const mock=(value,tokens=3,cost=0)=>({value,model:'【模拟】受控提供方',usage:tokens===null?null:{tokens},session:null,cost})
 const model=async(prompt,schema)=>{
   if(schema.properties.nodes)return mock(j?research:normal)
   const req=JSON.parse(prompt.split('\n').at(-1))
   if(schema.properties.evidenceComparable){
     out.phases.push('judge')
     issuance++
     if(issuance===2){
       if(mode==='judgment-late'||mode==='judgment-close'){entered.resolve();await gate.promise}
       if(mode==='judgment-timeout')throw Error('TIMEOUT')
       if(mode==='judgment-invalid')return mock({},3,0.3)
       if(mode==='judgment-undefined')return mock(undefined,3,0.3)
     }
     const item=issuance===1?quotes[0]:quotes.at(-1)
     return mock(item.modelResponse,issuance===1?2:mode==='judgment-zero'?0:3,issuance===1?0:0.3)
   }
   if(schema.properties.sourceNodeId){
     out.phases.push('review-'+req.targetNodeId)
     if(req.targetNodeId==='n2'&&['review-late','stale-review'].includes(mode)){entered.resolve();await gate.promise}
     return mock({status:'pass',sourceNodeId:null,instruction:null,help:null,reason:'【模拟】符合要求',
       evidence:[{nodeId:req.targetNodeId,quote:req.candidates[0].text}]},1,req.targetNodeId==='n2'?0.01:null)
   }
   out.phases.push(req.instruction)
   if(req.instruction===documents[1].instruction){
     if(['inflight','invalid','undefined','timeout','closing-worker'].includes(mode)){entered.resolve();await gate.promise}
     if(mode==='timeout')throw Error('TIMEOUT')
     if(mode==='invalid')return mock({text:''},3,0.2)
     if(mode==='undefined')return mock(undefined,3,0.2)
   }
   return mock({text:req.instruction+'。'},mode==='zero'?0:
     req.instruction===documents[0].instruction&&['inflight','invalid','undefined','timeout','new-start','pre-reservation','closing-worker'].includes(mode)?5:3,0)
 }
 const open=()=>{
   p?.close();g?.close()
   g=new Progress(db,{workspaceId:'trial',deviceId:'local',tools:[]})
   p=planner(model,[],{progress:g,file})
 }
 const view=()=>g.show(id),apply=(actor,command,req=randomUUID())=>g.apply(id,req,{actor,command})
 const mark=name=>{const v=view();out.steps.push({name,...readState(v)});return v}
 const take=prom=>prom.then(value=>({value}),err=>({error:err.message}))
 const logs=()=>p.callLog().filter(x=>x.phase!=='planning')
 const post=entry=>{
   assert.equal(entry.id,entry.call.id)
   const {call,runId,nodeId,phase}=entry
   const usage={...(call.usage?.tokens!=null?{tokens:call.usage.tokens}:{}),...(call.cost!=null?{usd:call.cost}:{})}
   const command={type:'recordUsage',callId:entry.id,nodeId,phase,runId,usage}
   const result=apply('system',command)
   const duplicate=apply('system',command)
   assert.equal(duplicate.eventId,result.eventId);assert.equal(duplicate.duplicate,true)
   return command
 }
 const settle=()=>logs().forEach(post)
 const dispatch=nodeId=>{
   apply('system',{type:'dispatch',nodeId,revision:view().revision})
   return g.packet(id,nodeId)
 }
 const submit=r=>apply('worker',{type:'submit',nodeId:r.nodeId,runId:r.runId,result:{summary:'【模拟】已提交',artifacts:[{path:r.nodeId+'.txt',sha256:r.artifact.sha256}]}})
 const ref=({nodeId,runId,version})=>({nodeId,runId,version})
 const verify=r=>apply('system',{type:'verify',nodeId:r.nodeId,runId:r.runId,ok:true,reason:'【模拟】收到本次检查'})
 const expand=()=>{
   const c=view().cards.find(c=>c.kind==='budget')
   assert.ok(c);apply('user',{type:'decide',cardId:c.id,version:c.version,approve:true,extend:{tokens:10}})
 }
 const execute=(pkt,hook)=>p.execute(pkt,{n1:'【模拟】探索'},async s=>{
   out.saved.push([s.nodeId,s.state])
   if(hook)await hook(s)
 })
 try{
   open()
   const plan=j?research:normal
   const d=await p.plan(plan.goal,{budget:{tokens:5}})
   id=d.id
   const app=p.confirm(d)
   const c=apply('chief',{type:'create',plan:toProgress(d)}).view.cards[0]
   apply('user',{type:'decide',cardId:c.id,version:c.version,approve:true})
   if(j){
     const first={...quotes[0].bundle,planId:id},second={...quotes.at(-1).bundle,planId:id}
     const original=await p.evaluateJudgment(first)
     if(mode!=='judgment-late')settle()
     const result=take(p.evaluateJudgment(second))
     if(mode==='judgment-close'||mode==='judgment-late'){
       await entered.promise
       if(mode==='judgment-close')p.close()
       else {
         // A real charge arrives during the later proposal and advances revision.
         settle();out.revisionDuring=view().revision
       }
       gate.resolve()
     }
     const returned=await result
     out.returned=returned.error??returned.value?.kind
     open()
     const entries=logs()
     out.log=entries
     assert.equal(entries.length,2)
     for(const e of entries){assert.equal(e.nodeId,'n2');assert.equal(e.runId,null)}
     assert.equal(entries[0].id,original.call.id)
     settle()
     const before=mark('charged')
     const fails=['judgment-invalid','judgment-undefined','judgment-timeout'].includes(mode)
     if(fails)assert.ok(returned.error)
     if(mode==='judgment-timeout')assert.deepEqual(before.usageUnknown,{tokens:1,usd:1})
     else if(mode==='judgment-zero'){assert.equal(before.usage.tokens,2);assert.equal(before.usageUnknown?.tokens??0,0)}
     else {
       assert.equal(before.stage,'tripped');assert.equal(before.usage.tokens,5)
       const blocked=await take(p.evaluateJudgment(first))
       out.atLimit=blocked.error
       assert.equal(issuance,2)
       expand()
     }
     assert.equal(typeof p.judgmentReceipt,'function')
     open()
     const originalReceipt=p.judgmentReceipt(entries[0].id,first)
     assert.equal(originalReceipt.kind,'ask_preference')
     assert.equal(p.judgmentReceipt(entries[0].id,second),null)
     assert.equal(p.judgmentReceipt('missing'),null)
     assert.equal(p.judgmentReceipt(entries[1].id,{...second,knownPreferences:[{id:'fake'}]}),null)
     const got=p.judgmentReceipt(entries[1].id,Object.fromEntries(Object.entries(second).reverse()))
     out.recovered=got?.kind??null
     if(fails)assert.equal(got,null)
     else{
       assert.deepEqual(got,JSON.parse(JSON.stringify(returned.value)))
       assert.equal(got.kind,'withdraw_question')
       assert.equal(got.evidenceVersion,second.evidenceVersion)
       if(mode==='judgment-tamper'){
         const disk=new DatabaseSync(file)
         disk.prepare('UPDATE judgment_receipts SET body=? WHERE call_id=?').run(JSON.stringify({...got,kind:'recommend'}),entries[1].id)
         disk.close()
         assert.equal(p.judgmentReceipt(entries[1].id),null)
       }
     }
     settle()
     assert.equal(issuance,2);assert.equal(view().nodes[1].decisionRecord,undefined)
     assert.equal(g.events(id).filter(e=>e.command.type==='recordUsage').length,2)
     out.ok=true;continue
   }
   apply('user',{type:'done',nodeId:'n1',version:1,note:'【模拟】探索'})
   const a=dispatch('n2'),b=dispatch('n3')
   const ready=await execute(a)
   const failure=['invalid','timeout','undefined'].includes(mode)
   let delayed,lateReview,claimed
   if(['inflight','invalid','undefined','timeout','closing-worker'].includes(mode)){
     delayed=take(execute(b));await entered.promise
     if(mode==='closing-worker')p.close()
     const other=planner(model,[],{file,progress:g})
     post(other.callLog().find(e=>e.runId===a.runId))
     other.close();mark('inflight');gate.resolve()
   }else if(['new-start','pre-reservation'].includes(mode)){
     if(mode==='new-start')settle()
     const rejected=await take(execute(b,()=>{settle()}))
     out.blocked=rejected.error
     assert.equal(out.phases.length,1);assert.equal(p.snapshot(b.runId),undefined)
     assert.equal(mark('blocked').stage,'tripped')
     expand()
   }else if(mode==='review-preflight'){
     submit(ready)
   }else if(['review-late','stale-review'].includes(mode)){
     settle();submit(ready)
     lateReview=take(p.reviewOutput(ref(a)));await entered.promise
     if(mode==='stale-review')verify(ready)
   }
   const done=await (delayed??take(execute(b,s=>{
     if(s.state==='running')return
     if(mode==='both-returned')settle()
     if(mode==='mirror-error')throw Error('MIRROR_OFFLINE')
   })))
   if(mode==='closing-worker')open()
   if(mode==='restart-before-charge'||mode==='mirror-error')open()
   out.returned=done.error??done.value?.state
   out.log=logs()
   assert.equal(out.log.length,2)
   if(mode==='review-preflight'){
     const pre=take(p.reviewOutput(ref(a)))
     settle()
     out.beforeStart=await pre
     assert.equal(out.beforeStart.error,'TRIPPED')
     assert.equal(out.phases.length,2)
   }else settle()
   const collected=mark('returned')
   if(lateReview){gate.resolve();claimed=await lateReview;out.late=claimed.value?.status??claimed.error;settle()}
   open()
   const snap=p.snapshot(b.runId)
   out.recovered=p.recover(b,app,snap).action
   assert.equal(out.recovered,failure?'manual':'review')
   assert.deepEqual(g.packet(id,'n3'),b)
   if(!['pre-reservation','new-start','zero'].includes(mode))assert.equal(collected.stage,'tripped')
   if(mode==='mirror-error')assert.equal(done.error,'MIRROR_OFFLINE')
   else if(failure)assert.ok(done.error)
   else assert.equal(done.value?.state,'ready')
   if(mode!=='mirror-error')assert.ok(out.saved.some(([id,state])=>id==='n3'&&state===snap.state))
   if(!lateReview&&mode!=='review-preflight')submit(ready)
   if(failure)apply('worker',{type:'fail',nodeId:b.nodeId,runId:b.runId,reason:'【模拟】正文无效'})
   else submit(snap)
   const submitted=mark('submitted')
   if(submitted.stage==='tripped'){
     assert.deepEqual(submitted.inbox.checks,[])
     const n=out.phases.length
     await assert.rejects(p.reviewOutput(ref(b)))
     assert.equal(out.phases.length,n)
     expand()
   }
   open()
   const later=mark('expanded')
   for(const current of [a,b]){
     if((current===b&&failure)||(current===a&&mode==='stale-review'))continue
     const response=await p.reviewOutput(ref(current))
     if(current===a&&mode==='review-late'&&claimed?.value)assert.equal(response.call.id,claimed.value.call.id)
     assert.equal(response.status,'pass')
     settle()
     assert.throws(()=>apply('system',{type:'verify',nodeId:current.nodeId,runId:current.runId,ok:true,reason:'【模拟】重复计费',usage:{tokens:1}}),/USAGE_CONFLICT/)
     verify(current)
   }
   if(!failure){
     const card=view().cards.find(c=>c.kind==='signoff')
     assert.ok(card)
     apply('user',{type:'decide',cardId:card.id,version:card.version,approve:true,previewed:card.manifest})
   }
   open();settle();mark('reopened')
   assert.equal(logs().length,failure?3:4)
   assert.equal(out.phases.length,failure?3:4)
   const total=logs().reduce((sum,e)=>sum+(e.call.usage?.tokens??0),0)
   assert.equal(view().usage.tokens,total)
   assert.equal(view().usageUnknown?.tokens??0,mode==='timeout'?1:0)
   if(mode==='undefined'||mode==='invalid')assert.equal(snap.call.usage.tokens,3)
   assert.equal(view().usageUnknown?.usd??0,failure?(mode==='timeout'?1:0):1)
   if(!failure)assert.equal(view().stage,'signed')
   out.ok=true
 }catch(e){out.error=e.message;out.where=e.stack.split('\n').slice(1,4)}
 finally{
    gate.resolve()
    try{out.log=logs();out.charges=g.events(id).filter(e=>e.command.type==='recordUsage').map(e=>e.command)}catch{}
    if(!out.ok)bad.push(mode)
    console.log(JSON.stringify(out));try{p.close()}catch{};g.close()
 }
}
rmSync(testroot,{recursive:true,force:true})
if(stage==='after')assert.deepEqual(bad,[])
