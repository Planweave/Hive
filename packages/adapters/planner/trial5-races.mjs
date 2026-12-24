// 【模拟】Replay the isolated host graphs, original response values and controlled scheduling cuts.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {resolve,join} from 'node:path'
import {pathToFileURL} from 'node:url'
const [src,core,stage]=process.argv.slice(2)
const load=f=>import(pathToFileURL(resolve(f)))
const {planner,toProgress}=await load(join(src,'planner.ts'))
const {Progress}=await load(core)
const dir=mkdtempSync(join(tmpdir(),'trial5-race-'))
const failures=[]
const wait=()=>Promise.withResolvers()
const result=op=>op.then(value=>({value}),err=>({error:err.message}))
const cuts=['ledger-first','after-saved','before-run','both-entered','ledger-first-no-hook']
const late=['early-ready','early-failed','early-scoped','late-ready','late-failed','late-scoped','retired','during-save','queued-review']
for(const mode of [...cuts,...late]){
 const multi=cuts.includes(mode)
 const input=JSON.parse(readFileSync(new URL('test/fixtures/hive-trial-combined3/input/host-'+(multi?'':'close-')+mode.replace('-no-hook','')+'.json',import.meta.url)))
 const x={mode,stage,source:'【模拟】宿主冻结图与断点，真实核心和规划器，两库隔离，模型及外层为桩',original:input.sha256,order:[],calls:[]}
 const f=join(dir,mode)
 const base=multi?input.events[0].command.plan:input.initialPlan
 const {goal,success,name,nodes}=base
 const plan={name,goal,success,minutes:nodes.length,mode:'delivery',limitation:'',
   nodes:nodes.map(({id,status,type,kind,executor,dependsOn,...n})=>({...n,depends:dependsOn.map(x=>Number(x.slice(1)))}))}
 const firstGate=wait(),firstStart=wait(),secondGate=wait(),secondStart=wait(),savePause=wait(),saved=wait(),firstSave=wait(),firstSaved=wait()
 let p,g,id,app,mirror={},count=0,active=true
 const send=(actor,command,ctx)=>g.apply(id,randomUUID(),{actor,command},ctx).view
 const view=()=>g.show(id)
 const mark=label=>{x.order.push({label,rev:view().revision,stage:view().stage,usage:view().usage.tokens,phase:view().nodes.map(n=>n.phase),checks:view().inbox.checks})}
 const logs=()=>p.callLog().filter(c=>c.phase!=='planning')
 const settle=()=>{
   for(const {id:callId,call,nodeId,runId,phase} of logs()){
     assert.equal(callId,call.id)
     const usage={tokens:call.usage.input_tokens+call.usage.output_tokens,usd:call.cost}
     const cmd={type:'recordUsage',phase,callId,runId,nodeId,usage}
     const a=g.apply(id,randomUUID(),{actor:'system',command:cmd})
     const b=g.apply(id,randomUUID(),{actor:'system',command:cmd})
     assert.ok(b.duplicate);assert.equal(a.eventId,b.eventId)
   }
 }
 const enter=({phase,nodeId})=>{settle();mark('核账-'+phase+'-'+nodeId)}
 const close=()=>{p.close();g.close();active=false}
 const open=()=>{
   if(active&&g)close()
   active=true
   g=new Progress(f+'.c',{workspaceId:'sim',deviceId:'local',tools:[],requireRecoverySnapshots:true})
   p=planner(model,[],{file:f+'.db',progress:g,...(mode.endsWith('-no-hook')?{}:{beforeModelCall:enter})})
 }
 const answer=(value,tokens)=>({value,model:'【模拟】隔离输出',usage:{input_tokens:Math.max(0,tokens-1),output_tokens:tokens?1:0},session:null,cost:multi?0:0.25})
 const model=async(prompt,schema)=>{
   if(schema.properties.nodes)return answer(plan,0)
   const q=JSON.parse(prompt.split('\n').at(-1))
   if(schema.properties.sourceNodeId){
     x.calls.push('review-'+q.targetNodeId);mark('检查-'+q.targetNodeId)
     return answer({status:'pass',sourceNodeId:null,reason:'【模拟】核实',help:null,instruction:null,
       evidence:[{nodeId:q.targetNodeId,quote:multi?q.candidates[0].text:'活动说明'}]},multi?1:3)
   }
   const who=q.instruction
   x.calls.push(who);mark('进入-'+who)
   if(!multi){
     const i=count++
     if(!i&&mode!=='queued-review'&&mode!=='during-save'){firstStart.resolve();await firstGate.promise}
     return answer(input.calls[i]?.value??{text:'【模拟】非预期进入'},3)
   }
   if(who==='甲'){firstStart.resolve();await firstGate.promise;mark('返回-甲')}
   if(who==='乙'){secondStart.resolve();await secondGate.promise;mark('返回-乙')}
   return answer({text:'【模拟】'+who+'稿'},who==='甲'?5:who==='乙'?3:0)
 }
 const dispatch=nodeId=>{send('system',{type:'dispatch',nodeId,revision:view().revision});return g.packet(id,nodeId)}
 const write=pkt=>result(p.execute(pkt,Object.fromEntries(pkt.inputs.map(i=>[i.id,p.snapshot(i.output.runId).artifact.text])),
   async snap=>{
     mirror[snap.runId]=snap
     mark('镜像-'+snap.nodeId+'-'+snap.state)
     if(snap.state==='running'&&((multi&&snap.nodeId==='n3'&&mode!=='both-entered')||mode==='during-save')){
       saved.resolve();await savePause.promise
     }
     if(snap.state==='ready'&&multi&&snap.nodeId==='n2'){
       firstSaved.resolve()
       if(mode.startsWith('ledger-first'))await firstSave.promise
     }
   }))
 const ref=({nodeId,runId,version})=>({nodeId,runId,version})
 const submit=(s,recover=false)=>send(recover?'system':'worker',{type:recover?'reconcile':'submit',nodeId:s.nodeId,runId:s.runId,
   ...(recover?{version:s.version,reason:'【模拟】原回执核回'}:{}),result:{summary:s.artifact.text,artifacts:[{path:s.runId+'.txt',sha256:s.artifact.sha256}]}})
 const check=async s=>{
   const receipt=await p.reviewOutput(ref(s))
   assert.equal(receipt.status,'pass')
   settle()
   send('system',{type:'verify',nodeId:s.nodeId,runId:s.runId,reason:receipt.reason,ok:true})
 }
 try{
   open()
   const d=await p.plan(goal,base.budget?{budget:base.budget}:undefined);id=d.id;app=p.confirm(d)
   const graph=toProgress(d)
   assert.deepEqual(graph.nodes.map(n=>[n.id,n.dependsOn,n.materialRefs]),nodes.map(n=>[n.id,n.dependsOn,n.materialRefs]))
   const card=send('chief',{type:'create',plan:graph}).cards[0]
   send('user',{type:'decide',cardId:card.id,version:card.version,approve:true})
   const one=dispatch('n1')
   if(multi){
     const common=(await write(one)).value
     settle();submit(common)
     send('system',{type:'verify',nodeId:'n1',runId:one.runId,ok:true,reason:'【模拟】核对素材'})
     const a=dispatch('n2'),b=dispatch('n3')
     x.packets=[a,b]
     const wa=write(a)
     const wb=mode==='before-run'?null:write(b)
     await firstStart.promise
     if(mode==='both-entered')await secondStart.promise
     else if(wb)await saved.promise
     firstGate.resolve();await firstSaved.promise
     assert.ok(logs().some(c=>c.nodeId==='n2'))
     if(!mode.startsWith('ledger-first')){await wa;settle()}
     mark('甲已落库')
     savePause.resolve();secondGate.resolve()
     const br=await(wb??write(b));mark('乙返回')
     firstSave.resolve()
     const ar=await wa
     x.bError=br.error;x.mirror=mirror[b.runId];x.before=x.calls.filter(s=>s==='乙').length
     settle()
     const submittedB=p.snapshot(b.runId)
     submit(ar.value);if(submittedB)submit(submittedB)
     open();settle()
     mark('触顶重启');x.reopened=x.calls.filter(s=>s==='乙').length
     x.cancelled=x.mirror&&p.cancelledBeforeStart?.(x.mirror)
     assert.equal(view().stage,'tripped')
     assert.deepEqual(view().inbox.checks,[])
     assert.equal(x.before,x.reopened)
     const c=view().cards.find(c=>c.kind==='budget')
     send('user',{type:'decide',cardId:c.id,version:c.version,approve:true,extend:{tokens:20}})
     open();mark('扩额重启')
     assert.equal(x.before,x.calls.filter(s=>s==='乙').length)
     const already=mode==='both-entered'||mode==='ledger-first-no-hook'
     assert.equal(x.before,already?1:0)
     if(!already){
       assert.ok(br.error)
       assert.equal(submittedB,undefined)
       if(wb)assert.equal(x.cancelled,true)
       // Deliberate human retry on the same still-live packet, only after a new budget decision.
       mark('手动继续')
       const retry=await write(b)
       assert.equal(retry.value?.state,'ready')
       if(wb){assert.equal(p.cancelledBeforeStart(x.mirror),false);assert.notEqual(x.mirror.call.id,retry.value.call.id)}
       settle();submit(retry.value)
     }
     for(const pkt of [a,b])await check(pkt)
     const sign=view().cards.find(c=>c.kind==='signoff')
     assert.ok(sign)
     send('user',{type:'decide',cardId:sign.id,version:sign.version,previewed:sign.manifest,approve:true})
     open();settle();mark('再次重启')
     assert.equal(view().usage.tokens,10);assert.equal(view().stage,'signed')
     assert.equal(x.calls.filter(s=>s==='乙').length,1);assert.equal(logs().length,5)
   }else{
     const action=write(one)
     if(mode==='during-save'){
       await saved.promise;close();savePause.resolve();x.returned=(await action).error;open()
       x.cancelled=p.cancelledBeforeStart?.(mirror[one.runId])
       assert.equal(x.cancelled,true);assert.equal(x.calls.length,0);assert.equal(p.snapshot(one.runId),undefined)
     }else if(mode==='queued-review'){
       const s=(await action).value;settle();submit(s)
       const q=result(p.reviewOutput(ref(s)));p.close();x.returned=(await q).error
       open();assert.equal(x.calls.length,1);assert.equal(x.returned,'PLANNER_CLOSED')
       await check(s);assert.equal(x.calls.length,2)
     }else{
       await firstStart.promise
       close()
       const early=mode.startsWith('early')
       if(!early){
         open();send('system',{type:'recover'});mark('先重开核回')
         const inspected=p.reviewInterrupted('n1')
         assert.equal(inspected.callId,mirror[one.runId].call.id)
         if(mode==='retired'){
           const snaps=p.recoverySnapshots('n1'),audit=g.auditRecovery(id,'n1',snaps)
           assert.ok(audit.ok)
           const r=view().cards.find(c=>c.kind==='recovery')
           send('user',{type:'decide',cardId:r.id,version:r.version,approve:true,confirmedStopped:true,oldRunId:one.runId,
             stoppedRunIds:[one.runId],evidenceDigest:audit.evidence.evidenceDigest},{recoverySnapshots:snaps})
           const next=dispatch('n1')
           p.retireInterrupted(one.runId,next)
           x.retired=p.snapshot(one.runId)
           const fresh=(await write(next)).value
           settle();submit(fresh);await check(fresh);x.winner=fresh.runId;mark('新稿已完成')
         }
       }
       firstGate.resolve()
       x.returned=(await action).error
       open()
       const current=p.snapshot(one.runId)
       x.snapshot=current;x.mirror=mirror[one.runId]
       assert.throws(()=>p.recover(one,app,x.mirror))
       settle();mark('旧调用已收')
       if(mode==='retired'){
         assert.deepEqual(current,x.retired);assert.equal(view().nodes[0].current,x.winner)
         assert.throws(()=>p.recover(one,app,current))
         assert.equal(logs().length,3)
         assert.equal(view().usage.tokens,9)
       }else if(mode.endsWith('failed')){
         assert.equal(current.state,'failed');assert.equal(p.recover(one,app,current).action,'manual')
         if(early)send('worker',{type:'fail',nodeId:'n1',runId:one.runId,reason:'【模拟】已拒绝无效响应'})
         else{
           assert.throws(()=>p.reviewInterrupted('n1'))
           assert.throws(()=>send('worker',{type:'fail',nodeId:'n1',runId:one.runId,reason:'【模拟】已中断'}))
           assert.equal(view().nodes[0].phase,'unresolved')
         }
         assert.equal(view().usage.tokens,3)
       }else{
         assert.equal(current.state,'ready')
         assert.equal(p.recover(one,app,current).action,'review')
         submit(current,!early);await check(current)
         assert.equal(view().usage.tokens,6)
       }
     }
     open();settle();mark('再次重启')
   }
   assert.equal(g.events(id).filter(e=>e.command.type==='recordUsage').length,logs().length)
   x.ok=true
 }catch(e){x.error=e.message;x.where=e.stack.split('\n').filter(s=>s.includes('at ')).slice(0,3);failures.push(mode)}
 finally{
   try{x.log=logs();x.final=view().nodes.map(n=>[n.id,n.phase,n.runId]);x.cost=view().usage}catch{}
   console.log(JSON.stringify(x));if(active)close()
 }
}
rmSync(dir,{recursive:true,force:true})
if(stage==='after')assert.deepEqual(failures,[])
