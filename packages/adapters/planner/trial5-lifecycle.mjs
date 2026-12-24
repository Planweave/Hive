// 【模拟】Use distinct file-backed planner, core and mirror handles. All provider delays are explicit gates.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFileSync,mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {resolve,join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {DatabaseSync} from 'node:sqlite'
const [src,core,stage]=process.argv.slice(2)
const load=f=>import(pathToFileURL(resolve(f)))
const {planner,toProgress}=await load(join(src,'planner.ts'))
const {Progress}=await load(core)
const read=n=>JSON.parse(readFileSync(new URL('test/fixtures/hive-trial-combined/input/'+n+'.json',import.meta.url)))
const dir=mkdtempSync(join(tmpdir(),'trial5-close-'))
const fail=[]
const modes=['queued-write','queued-all','queued-check','close-ok','close-invalid','close-timeout',
 'reopen-first','close-with-file','progress-only','close-review','close-review-invalid','review-superseded',
 'recover-first','recover-failed','retired-ok','retired-failed','retired-closed','budget-close','mirror-offline',
 'hook-close','hook-throw','hook-review','hook-judgment','hook-async','queued-plan']
const result=x=>x.then(v=>({value:v}),e=>({error:e.message}))
for(const mode of modes){
 const out={stage,mode,source:'【模拟】固定核心、规划器、镜像各自 SQLite，提供方用本地门闩控制',events:[],entered:[],saved:[]}
 const base=join(dir,mode),file=base+'.plan'
 const closed=['queued-all','close-ok','close-invalid','close-timeout','close-with-file','close-review','close-review-invalid','reopen-first','recover-first','recover-failed','retired-closed','budget-close'].includes(mode)
 const review=['queued-check','close-review','close-review-invalid','review-superseded','hook-review'].includes(mode)
 const retired=mode.startsWith('retired-'),interrupted=retired||mode.startsWith('recover-')
 const queue=['queued-write','queued-all'].includes(mode),hook=mode.startsWith('hook-')
 const forceClose=mode==='close-with-file'
 const plan=read(forceClose?'uploads1-replace':'plain-before-plain').calls[0].value
 if(!forceClose)plan.nodes[0].materialRefs=[]
 const meta=forceClose?read('uploads1-replace').requests[0].meta:mode==='budget-close'?{budget:{tokens:5}}:{}
 const gate=Promise.withResolvers(),pending=Promise.withResolvers()
 let p,g,m,id,approval,packet,old,superseded,closedP=false,closedG=false
 const log=n=>out.events.push(n)
 const raw=(value,tokens=5)=>({value,model:'【模拟】受控回包',session:null,cost:0.2,usage:{tokens}})
 const model=async(prompt,schema)=>{
   const step=schema.properties.nodes?'plan':schema.properties.sourceNodeId?'review':schema.properties.evidenceComparable?'judge':'write'
   out.entered.push(step);log('enter-'+step)
   if(step==='plan')return raw(plan)
   if(step==='judge')throw Error('NO_JUDGMENT_EXPECTED')
   if(step===(review?'review':'write')&&!queue&&!hook&&mode!=='queued-check'&&mode!=='mirror-offline'){
     pending.resolve();await gate.promise
   }
   log('return-'+step)
   if(step==='review'){
     if(mode==='close-review-invalid')return raw({},1)
     const req=JSON.parse(prompt.split('\n').at(-1))
     return raw({status:'pass',reason:'【模拟】核对',sourceNodeId:null,instruction:null,help:null,
       evidence:[{nodeId:'n1',quote:req.candidates[0].text}]},1)
   }
   if(mode==='close-timeout')throw Error('TIMEOUT')
   return raw({text:['close-invalid','recover-failed','retired-failed'].includes(mode)?'':'【模拟】一首小诗。'})
 }
 const closeP=()=>{if(!closedP){p.close();closedP=true;log('close-planner')}}
 const closeG=()=>{if(!closedG){g.close();m.close();closedG=true;log('close-core-mirror')}}
 const open=()=>{
   if(p)closeP()
   if(g)closeG()
   closedP=closedG=false
   g=new Progress(base+'.core',{workspaceId:'trial',deviceId:'sim',tools:[],requireRecoverySnapshots:true})
   m=new DatabaseSync(base+'.mirror')
   m.exec('CREATE TABLE IF NOT EXISTS outputs (id TEXT PRIMARY KEY, body TEXT)')
   const hookGate=({phase,nodeId,runId})=>{
     log('preflight-'+phase)
     if(phase==='judgment'&&mode==='hook-judgment'){assert.equal(runId,null);throw Error('NO_START')}
     if(phase==='review'&&mode==='hook-review')throw Error('NO_START')
     if(phase==='execution'){
       assert.equal(nodeId,'n1');assert.equal(runId,packet.runId)
       if(mode==='hook-close')closeP()
       if(mode==='hook-throw')throw Error('NO_START')
       if(mode==='hook-async')return Promise.resolve()
     }
   }
   p=planner(model,[],{file,progress:g,...(hook?{beforeModelCall:hookGate}:{})});log('open')
 }
 const view=()=>g.show(id)
 const send=(actor,command,ctx)=>g.apply(id,randomUUID(),{actor,command},ctx).view
 const dispatch=()=>{send('system',{type:'dispatch',nodeId:'n1',revision:view().revision});return g.packet(id,'n1')}
 const ref=({nodeId,runId,version})=>({nodeId,runId,version})
 const collect=(s,recover=false)=>send(recover?'system':'worker',{type:recover?'reconcile':'submit',nodeId:s.nodeId,runId:s.runId,
   ...(recover?{version:s.version,reason:'【模拟】核回本次原件'}:{}),
   result:{summary:'【模拟】交件',artifacts:[{path:s.runId+'.txt',sha256:s.artifact.sha256}]}})
 const verify=(s,ok)=>send('system',{type:'verify',nodeId:s.nodeId,runId:s.runId,ok,reason:'【模拟】检查',...(!ok?{correction:{nodeId:s.nodeId,instruction:'【模拟】加入情节'}}:{})})
 const readMirror=()=>JSON.parse(m.prepare('SELECT body FROM outputs WHERE id=?').get(packet.runId)?.body??'null')
 const entries=()=>p.callLog().filter(x=>x.phase!=='planning')
 const settle=()=>{
   for(const x of entries()){
     assert.equal(x.id,x.call.id)
     const usage=x.call.usage?{tokens:x.call.usage.tokens,usd:x.call.cost}:{}
     const c={type:'recordUsage',phase:x.phase,nodeId:x.nodeId,runId:x.runId,callId:x.id,usage}
     const once=g.apply(id,randomUUID(),{actor:'system',command:c})
     const twice=g.apply(id,randomUUID(),{actor:'system',command:c})
     assert.equal(twice.eventId,once.eventId)
     assert.equal(twice.duplicate,true)
   }
 }
 try{
   open()
   const draftOp=p.plan(plan.goal,meta)
   if(mode==='queued-plan'){
     closeP();out.returned=(await result(draftOp)).error;open()
     assert.equal(out.entered.length,0);assert.equal(p.callLog().length,0)
     assert.equal(out.returned,'PLANNER_CLOSED');out.ok=true;continue
   }
   const draft=await draftOp
   id=draft.id;approval=p.confirm(draft)
   const c=send('chief',{type:'create',plan:toProgress(draft)}).cards[0]
   send('user',{type:'decide',cardId:c.id,version:c.version,approve:true})
   if(mode==='hook-judgment'){
     const entry=JSON.parse(readFileSync(new URL('test/fixtures/v1-rework3/samples/Q08.json',import.meta.url)))[0].bundle
     out.returned=(await result(p.evaluateJudgment({...entry,planId:id}))).error
     assert.equal(out.returned,'NO_START');assert.equal(entries().length,0);out.ok=true;continue
   }
   packet=dispatch()
   const mirror=m
   const save=async s=>{
     if(mode==='mirror-offline'&&s.state==='ready')throw Error('MIRROR_OFFLINE')
     mirror.prepare('INSERT OR REPLACE INTO outputs VALUES(?,?)').run(s.runId,JSON.stringify(s))
     out.saved.push(s.state);log('save-'+s.state)
     if(s.state==='running'){
       old=structuredClone(s)
       if(queue){pending.resolve();await gate.promise}
     }
   }
   let work=result(p.execute(packet,{},save))
   let ready
   if(review){
     ready=(await work).value
     collect(ready)
     work=result(p.reviewOutput(ref(ready)))
     if(mode==='queued-check')closeP()
   }
   if(mode==='queued-write'||mode==='queued-all'){await pending.promise;closeP()}
   if(!hook&&!queue&&mode!=='queued-check'&&mode!=='mirror-offline')await pending.promise
   if(closed){closeP();closeG()}
   if(mode==='progress-only')closeG()
   if(mode==='reopen-first'||interrupted){
     if(closed)open()
     out.pending=p.snapshot(packet.runId)
     assert.equal(out.pending.state,'running')
     await assert.rejects(p.execute(packet,{}))
     if(interrupted){
       send('system',{type:'recover'});log('recover')
       out.before=p.reviewInterrupted('n1')
       if(retired){
         const snapshots=p.recoverySnapshots('n1'),audit=g.auditRecovery(id,'n1',snapshots)
         assert.equal(audit.ok,true)
         const r=view().cards.find(c=>c.kind==='recovery')
         // Fault injection. A host claimed the run stopped while a provider response is still outstanding.
         send('user',{type:'decide',cardId:r.id,version:r.version,approve:true,confirmedStopped:true,
           oldRunId:packet.runId,stoppedRunIds:[packet.runId],evidenceDigest:audit.evidence.evidenceDigest},{recoverySnapshots:snapshots})
         superseded=dispatch()
         p.retireInterrupted(packet.runId,superseded)
         out.retirement=p.snapshot(packet.runId);log('retire')
       }
     }
   }
   if(mode==='review-superseded'){
     const v=verify(ready,false)
     out.superseded=v.nodes[0].version
     assert.equal(out.superseded,2)
   }
   gate.resolve()
   const answer=await work
   out.returned=answer.error??answer.value?.state??answer.value?.status
   open()
   const latest=p.snapshot(packet.runId)
   out.log=entries();out.latest=latest;out.mirror=readMirror()
   const cancelled=p.cancelledBeforeStart?.(old)
   out.cancelled=cancelled
   if(queue||['hook-close','hook-throw','hook-async'].includes(mode)){
     assert.equal(out.entered.length,1);assert.equal(latest,undefined)
     assert.equal(cancelled,true);assert.equal(p.cancelledBeforeStart({...old,call:{...old.call,id:'wrong'}}),false)
     assert.equal(p.cancelledBeforeStart({...old,approvalCardId:'other'}),false)
     assert.equal(entries().length,0);assert.deepEqual(readMirror(),JSON.parse(JSON.stringify(old)));assert.equal(p.cancelledBeforeStart(readMirror()),true)
     assert.throws(()=>p.recover(packet,approval,old))
     assert.equal(view().nodes[0].phase,'running')
   }else if(review){
     const unstarted=mode==='queued-check'||mode==='hook-review'
     assert.equal(entries().length,unstarted?1:2)
     assert.equal(out.entered.filter(s=>s==='review').length,unstarted?0:1)
     if(unstarted){
       assert.ok(answer.error)
       const sql=new DatabaseSync(file,{readOnly:true})
       assert.equal(sql.prepare('SELECT count(*) AS n FROM output_reviews').get().n,0);sql.close()
     }else if(mode==='review-superseded'){
       assert.equal(answer.error,'STALE_REVIEW')
       await assert.rejects(p.reviewOutput(ref(ready)),/STALE_REVIEW/)
     }else{
       const receipt=await p.reviewOutput(ref(ready))
       assert.equal(receipt.status,mode==='close-review-invalid'?'needs_human':'pass')
       assert.equal(receipt.call.id,entries()[1].id)
       assert.equal(out.entered.filter(x=>x==='review').length,1)
       out.replay=receipt.status
     }
     settle()
   }else{
     assert.equal(out.entered.filter(s=>s==='write').length,1)
     assert.equal(entries().length,1)
     assert.equal(entries()[0].id,old.call.id)
     assert.equal(entries()[0].call.usage?.tokens,mode==='close-timeout'?undefined:5)
     assert.throws(()=>p.recover(packet,approval,old))
     assert.throws(()=>p.recover({...packet,version:2},approval,latest))
     assert.throws(()=>p.recover(packet,{...approval,approved:'fake'},latest))
     if(retired){
       assert.ok(answer.error);assert.deepEqual(latest,out.retirement)
       assert.equal(p.recoverySnapshots('n1')[0].retirement.nextRunId,superseded.runId)
       assert.equal(p.snapshot(superseded.runId),undefined)
       assert.throws(()=>p.recover(packet,approval,latest))
       assert.equal(view().nodes[0].runId,superseded.runId)
     }else{
       const failed=['close-invalid','close-timeout','recover-failed'].includes(mode)
       assert.equal(latest.state,failed?'failed':'ready')
       if(failed)assert.equal(answer.error,mode==='close-timeout'?'TIMEOUT':'模型未返回唯一文本')
       if(mode==='mirror-offline')assert.equal(answer.error,'MIRROR_OFFLINE')
       if(interrupted)assert.throws(()=>p.reviewInterrupted('n1'))
       if(mode==='budget-close'){
         settle();open();assert.equal(view().stage,'tripped')
         assert.deepEqual(g.packet(id,'n1'),packet)
       }
       const replay=p.recover(packet,approval,latest)
       out.replay=replay.action
       assert.equal(replay.action,failed?'manual':'review')
       await assert.rejects(p.execute(packet,{}))
       if(failed&&!interrupted)send('worker',{type:'fail',nodeId:'n1',runId:packet.runId,reason:'【模拟】无效回包'})
       if(!failed){
         collect(latest,interrupted)
         if(mode==='budget-close'){
           assert.deepEqual(view().inbox.checks,[])
           await assert.rejects(p.reviewOutput(ref(latest)),/TRIPPED/)
           const c=view().cards.find(x=>x.kind==='budget')
           send('user',{type:'decide',approve:true,version:c.version,cardId:c.id,extend:{tokens:5}})
           assert.deepEqual(view().inbox.checks,['n1'])
         }
       }
     }
     settle();open();settle()
     assert.equal(entries().length,1);assert.equal(g.events(id).filter(x=>x.command.type==='recordUsage').length,1)
     assert.equal(view().usage.tokens,mode==='close-timeout'?0:5)
   }
   out.ok=true
 }catch(error){out.error=error.message;out.where=error.stack.split('\n').filter(t=>t.includes('at ')).slice(0,2);fail.push(mode)}
 finally{
   gate.resolve()
   try{out.phase=view().nodes[0].phase;out.usage=view().usage;out.unknown=view().usageUnknown}catch{}
   console.log(JSON.stringify(out));closeP();closeG()
 }
}
rmSync(dir,{recursive:true,force:true})
if(stage==='after')assert.deepEqual(fail,[])
