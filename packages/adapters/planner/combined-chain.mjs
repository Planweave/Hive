// Real admission, recovery, failure, fork, new dispatch, process exit, recovery, retirement, delivery.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
const [folder,core,stage,child,base,planId,nodeId]=process.argv.slice(2)
const load=f=>import(pathToFileURL(resolve(f)))
const {Progress}=await load(core)
const {planner,toProgress}=await load(join(folder,'planner.ts'))
const opts={workspaceId:'test',deviceId:'local',tools:[],requireRecoverySnapshots:true}
const open=root=>new Progress(join(root,'events.db'),opts)
const file=root=>join(root,'planner.db')
const values=(p,pkt)=>Object.fromEntries(pkt.inputs.map(i=>[i.id,p.snapshot(i.output.runId).artifact.text]))
if(child){
 const g=open(base),pkt=g.packet(planId,nodeId)
 const p=planner(async()=>process.exit(62),[],{file:file(base),progress:g})
 await p.execute(pkt,values(p,pkt))
}else{
 const fail=[]
 for(const [mode,steps]of [['auto',0],['manual',1],['gap',2],['gap4',3],['merged',1]]){
   const temp=mkdtempSync(join(tmpdir(),'chain-'))
   const multi=mode==='merged',target=multi?'n4':'n1'
   const log={mode,stage,source:'【模拟】真实本地核心与两库，第二次运行的提供方子进程退出 62'}
   let g=open(temp),p,id
   const mock=val=>({model:'【模拟】正文',value:val,session:null,usage:{tokens:2},cost:null})
   const raw=JSON.parse(readFileSync(new URL('test/fixtures/hive-trial-combined/input/siblings.json',import.meta.url))).different
   const plan={name:raw.goal,goal:raw.goal,success:'【模拟】可签收',limitation:'',mode:'delivery',minutes:4,
     nodes:(multi?raw.nodes:raw.nodes.slice(-1)).map(({id,dependsOn,...node})=>({...node,seconds:0,depends:multi?dependsOn.map(s=>+s.slice(1)):[]}))}
   const model=async(prompt,schema)=>mock(schema.properties.nodes?plan:{text:'【模拟】本次交付内容。'})
   const conn=()=>planner(model,[],{file:file(temp),progress:g})
   const restart=()=>{p.close();g.close();g=open(temp);p=conn()}
   const view=()=>g.show(id)
   const send=(actor,command,context)=>g.apply(id,randomUUID(),{actor,command},context).view
   const dispatch=nodeId=>{send('system',{type:'dispatch',nodeId,revision:view().revision});return g.packet(id,nodeId)}
   const result=s=>({summary:'【模拟】原文',artifacts:[{path:s.runId+'.md',sha256:s.artifact.sha256}]})
   const receipt=({nodeId,runId})=>({nodeId,runId})
   const submit=s=>send('worker',{type:'submit',...receipt(s),result:result(s)})
   const verify=(s,correction)=>send('system',{type:'verify',...receipt(s),ok:!correction,reason:'【模拟】核对来源',
      ...(correction?{correction}:{})})
   const write=async pkt=>p.execute(pkt,values(p,pkt))
   try{
     p=conn()
     const draft=await p.plan(plan.goal,{autoCorrectionLimit:1});id=draft.id;p.confirm(draft)
     const card=send('chief',{type:'create',plan:toProgress(draft)}).cards[0]
     send('user',{type:'decide',approve:true,version:card.version,cardId:card.id})
     let sibling
     if(multi){
       for(const n of ['n1','n2']){const prior=await write(dispatch(n));submit(prior);verify(prior)}
       sibling=await write(dispatch('n3'));submit(sibling)
     }
     const one=dispatch(target),a=await write(one)
     send('system',{type:'recover'})
     send('system',{type:'reconcile',...receipt(a),version:a.version,result:result(a),reason:'【模拟】重启核回'})
     if(multi)verify(sibling,{nodeId:'n1',instruction:'【模拟】核对来源一'})
     const first=verify(a,mode==='manual'?{needsHuman:true,help:'【模拟】请提供日期'}:
       {nodeId:multi?'n2':target,instruction:'【模拟】核对来源二'})
     let rec=first.corrections.at(-1)
     log.first=rec
     if(mode==='manual'||multi){
       assert.equal(rec.status,'needs_user')
       if(multi)assert.deepEqual(rec.issues.map(i=>i.nodeId),['n1','n2'])
       const meta={nodeId:rec.nodeId,correctionId:rec.id,revision:view().revision,action:'retry'}
       assert.equal(g.previewCorrection(id,meta).allowed,true)
       log.applied=send('user',{type:'correctBranch',...meta}).corrections.at(-1)
       if(multi)for(const n of ['n1','n2','n3']){const r=await write(dispatch(n));submit(r);verify(r)}
     }else for(let i=1;i<steps;i++){
       send('system',{type:'tick'})
       send('user',{type:'correctBranch',nodeId:target,revision:view().revision,action:'revise',instruction:'【模拟】修改要求'+i})
     }
     const b=dispatch(target)
     log.packets={one,b}
     const child=spawnSync(process.execPath,['--experimental-strip-types',import.meta.filename,folder,core,stage,'B',temp,id,target],{encoding:'utf8'})
     assert.equal(child.status,62,child.stderr)
     restart()
     send('system',{type:'recover'})
     restart()
     const snapshots=p.recoverySnapshots(target)
     const audit=g.auditRecovery(id,target,snapshots)
     log.audit=audit
     assert.equal(audit.ok,true)
     const proof=p.reconciliation(target,a.runId),primary=g.reconciliationProof(id,target,0,snapshots[0])
     log.proof=proof
     const local=p.reviewInterrupted(target)
     assert.deepEqual(proof,primary)
     assert.deepEqual(local.verifiedPrefix,[proof])
     assert.equal(proof.versionSteps?.length??0,steps)
     assert.deepEqual(local.runIds,[b.runId])
     const c=view().cards.find(c=>c.kind==='recovery')
     send('user',{type:'decide',cardId:c.id,version:c.version,approve:true,confirmedStopped:true,oldRunId:b.runId,
       stoppedRunIds:[b.runId],evidenceDigest:audit.evidence.evidenceDigest},{recoverySnapshots:snapshots})
     const next=dispatch(target)
     p.retireInterrupted(b.runId,next)
     const done=await write(next);submit(done);verify(done)
     const sign=view().cards.find(c=>c.kind==='signoff')
     assert.ok(sign)
     send('user',{type:'decide',cardId:sign.id,version:sign.version,approve:true,previewed:sign.manifest})
     restart()
     log.stageAfter=view().stage;log.retired=p.snapshot(b.runId).retirement
     assert.equal(view().stage,'signed')
     log.ok=true
   }catch(e){log.error=e.message.slice(0,450);log.where=e.stack.split('\n').slice(1,3);fail.push(mode)}
   finally{console.log(JSON.stringify(log));p?.close();g.close();rmSync(temp,{recursive:true,force:true})}
 }
 if(stage==='after')assert.deepEqual(fail,[])
}
