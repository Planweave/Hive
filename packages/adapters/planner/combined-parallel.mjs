// 【模拟】Only the provider is scripted. Two real core connections, fresh planner DB per case.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
const [folder,core,stage]=process.argv.slice(2)
const load=f=>import(pathToFileURL(resolve(f)))
const {planner,toProgress}=await load(join(folder,'planner.ts'))
const {Progress}=await load(core)
const input=JSON.parse(readFileSync(new URL('test/fixtures/hive-trial-combined/input/siblings.json',import.meta.url),'utf8'))
const temp=mkdtempSync(join(tmpdir(),'parallel-')),failed=[]
const options={workspaceId:'simulated',deviceId:'unit',tools:[]}
const sim=(value,tokens=4)=>({model:'【模拟】离线模型',value,cost:tokens/1000,usage:{tokens},session:null})
const caught=fn=>{try{return fn()}catch(e){return e.message}}
const status=promise=>promise.catch(e=>e.message)
async function test(mode){
  const template=input[mode]??input.pass
  const planned={name:template.goal,goal:template.goal,mode:'delivery',limitation:'',success:template.success,minutes:4,
    nodes:template.nodes.map(({id,dependsOn,...n})=>({...n,depends:dependsOn.map(key=>Number(key.slice(1))),seconds:0}))}
  const res={mode,stage,source:'【模拟】宿主原拓扑，真实规划器 SQLite 和固定核心',mirrored:[],charges:[]}
  const db=join(temp,mode+'.db'),file=db+'-planner',k=new Progress(db,options)
  let g=new Progress(db,options),p,approval,id,hook,block,edit,forged,planCalls=0,reviewCalls=0,writes=0
  const view=()=>g.show(id),node=n=>view().nodes.find(x=>x.id===n)
  const begin=Promise.withResolvers(),end=Promise.withResolvers()
  const side={show:key=>{const v=g.show(key);if(forged)forged(v);return v},
    events:key=>{if(hook)hook();return g.events(key)},packet:(...a)=>g.packet(...a),matchesPacket:(...a)=>g.matchesPacket(...a),
    reconciliationProof:(...a)=>g.reconciliationProof(...a)}
  const model=async(prompt,schema)=>{
    if(schema.properties.nodes){planCalls++;return sim(planned)}
    const req=JSON.parse(prompt.split('\n').at(-1))
    if(schema.properties.sourceNodeId){
      reviewCalls++
      const bad=req.targetNodeId==='n3'?!mode.startsWith('race'):['same','different'].includes(mode)
      const target=bad?(req.targetNodeId==='n4'&&mode==='different'?'n2':'n1'):req.targetNodeId
      const cand=req.candidates.find(c=>c.nodeId===target)
      return sim({status:bad?'correct':'pass',reason:bad?'【模拟】需要核对上游日期。':'【模拟】关键条件已保留。',help:null,
        sourceNodeId:bad?target:null,instruction:bad?'补充日期。':null,evidence:[{nodeId:target,quote:cand.text}]},7)
    }
    writes++
    if(block&&req.instruction===planned.nodes[3].instruction){
      begin.resolve();await end.promise
      if(mode==='fail')throw Error('HERMES_UNAVAILABLE')
      if(mode==='invalid')return sim({text:''},13)
    }
    return sim({text:'【模拟】'+req.instruction+' 的内容。'},9)
  }
  const open=()=>planner(model,[],{file,progress:side})
  const reopen=()=>{p.close();g.close();g=new Progress(db,options);p=open()}
  const send=(actor,command)=>g.apply(id,randomUUID(),{actor,command}).view
  const dispatch=nodeId=>{send('system',{type:'dispatch',nodeId,revision:view().revision});return g.packet(id,nodeId)}
  const args=packet=>Object.fromEntries(packet.inputs.map(x=>[x.id,p.snapshot(x.output.runId).artifact.text]))
  const submit=(snap,conn=g)=>conn.apply(id,randomUUID(),{actor:'worker',command:{type:'submit',nodeId:snap.nodeId,runId:snap.runId,
    result:{summary:'【模拟】提交',artifacts:[{path:snap.runId+'.md',sha256:snap.artifact.sha256}]}}}).view
  const verify=(snap,r)=>{
    const tokens=snap.call.usage.tokens+(r?.call?.usage.tokens??0),usd=tokens/1000
    const cmd={type:'verify',nodeId:snap.nodeId,runId:snap.runId,reason:r?.reason??'【模拟】已核实',ok:!r||r.status==='pass',
      usage:{tokens,usd},...(r&&r.status!=='pass'?{correction:r.status==='correct'?{nodeId:r.sourceNodeId,instruction:r.instruction,evidence:r.evidence}:{needsHuman:true,help:r.help,evidence:r.evidence}}:{})}
    const key=randomUUID(),apply=()=>g.apply(id,key,{actor:'system',command:cmd})
    const before=view().usage.tokens
    const once=apply(),again=apply()
    assert.equal(once.eventId,again.eventId)
    assert.equal(view().usage.tokens,before+tokens)
    res.charges.push({node:snap.nodeId,tokens,usd})
    return view()
  }
  const review=({nodeId,runId,version})=>p.reviewOutput({nodeId,runId,version})
  try{
    p=open()
    const d=await p.plan(planned.goal,{autoCorrectionLimit:0})
    id=d.id;approval=p.confirm(d)
    const card=send('chief',{type:'create',plan:toProgress(d)}).cards[0]
    send('user',{type:'decide',cardId:card.id,version:card.version,approve:true})
    for(const n of ['n1','n2']){
      const pkt=dispatch(n),s=await p.execute(pkt,args(pkt))
      submit(s);verify(s)
    }
    const a=dispatch('n3'),b=dispatch('n4')
    const ready=await p.execute(a,args(a))
    submit(ready)
    if(mode.startsWith('race')){
      const other=await p.execute(b,args(b))
      let hits=0
      hook=()=>{
        hits++
        if(hits===1)submit(other,k)
        else if(mode==='race-repeat'&&hits===2)k.apply(id,randomUUID(),{actor:'system',command:{type:'tick'}})
      }
      const first=await status(review(a))
      hook=undefined;reopen()
      const again=await status(review(a))
      Object.assign(res,{first:first?.status??first,reopened:again?.status??again,readCount:hits})
      if(first?.status==='pass'&&again?.status==='pass'){
        assert.deepEqual(first,again)
        verify(ready,first)
      }
      res.ok=first?.status==='pass'&&again?.status==='pass'&&reviewCalls===1
      return
    }
    const hold=async()=>verify(ready,await review(a))
    if(mode==='preflight'){
      const error=await status(p.execute(b,args(b),async s=>{if(s.state==='running')await hold()}))
      res.blocked=error
      res.ok=typeof error==='string'&&!p.snapshot(b.runId)&&writes===3
      return
    }
    block=true
    const output=status(p.execute(b,args(b),async s=>{
      if(mode==='at-save'&&s.state==='ready')await hold()
      if(mode==='mirror-loss'&&s.state!=='running')throw Error('MIRROR_OFFLINE')
      res.mirrored.push(s.state)
    }))
    await begin.promise
    if(mode!=='at-save')await hold()
    res.atReturn={status:node('n4').status,phase:node('n4').phase}
    await assert.rejects(p.execute(b,args(b)))
    end.resolve()
    const value=await output,snap=p.snapshot(b.runId)
    res.returned=typeof value==='string'?value:value.state
    res.state=snap.state
    res.call=snap.call
    reopen()
    const recovered=caught(()=>p.recover(b,approval,snap))
    res.reopened=recovered?.action??recovered
    res.blocked=[]
    for(const mutate of [
      n=>{n.runs=[]},n=>{n.runs.at(-1).end='ended'},n=>{n.runId='old'},n=>{n.version++},
      n=>{n.approvalCardId='changed'},n=>{n.branchStopped=true},n=>{n.phase='submitted'},
    ]){
      forged=v=>mutate(v.nodes.find(n=>n.id===b.nodeId))
      res.blocked.push(typeof caught(()=>p.recover(b,approval,snap))==='string')
    }
    forged=undefined
    const tampered=structuredClone(b);tampered.inputs.pop()
    res.blocked.push(typeof caught(()=>p.recover(tampered,approval,snap))==='string')
    res.blocked.push(typeof caught(()=>p.recover(b,approval,{...snap,call:{...snap.call,id:'wrong'}}))==='string')
    if(recovered?.action==='review'){
      const posted=submit(snap)
      res.inbox=posted.inbox.checks
      const checked=await review(snap)
      res.review=checked.status
      const after=verify(snap,checked)
      res.holds=after.corrections.map(c=>({id:c.id,status:c.status,roots:c.sourceNodeIds,affected:c.affectedNodeIds}))
      res.blocked.push(typeof caught(()=>p.recover(b,approval,snap))==='string')
      const dupe=caught(()=>submit(snap))
      assert.equal(typeof dupe,'string')
    }else if(recovered?.action==='manual'){
      const failedView=send('worker',{type:'fail',nodeId:b.nodeId,runId:b.runId,reason:'【模拟】模型失败'})
      const c=failedView.corrections[0]
      const prev=g.previewCorrection(id,{action:'retry',nodeId:c.nodeId,revision:failedView.revision,correctionId:c.id})
      res.firstBlockers=prev.blockers
      res.failureCard=failedView.cards.find(x=>x.kind==='failure')?.nodeId
      assert.ok(res.failureCard==='n4'&&prev.blockers.includes('FAILURE_REQUIRED'))
    }
    res.ok=(snap.state==='failed'?
      recovered?.action==='manual'&&(mode==='fail'?res.returned==='HERMES_UNAVAILABLE':snap.call.usage?.tokens===13):
      recovered?.action==='review'&&(mode==='mirror-loss'?res.returned==='MIRROR_OFFLINE':res.returned==='ready'))&&
      writes===4&&res.blocked.every(Boolean)&&res.mirrored.includes('running')&&(mode==='mirror-loss'||res.mirrored.includes(snap.state))
  }catch(e){res.error=e.message;res.where=e.stack.split('\n').slice(1,4)}
  finally{
    end.resolve()
    Object.assign(res,{writes,reviewCalls,planCalls,usage:view().usage,counts:p.counts()})
    if(!res.ok)failed.push(mode)
    console.log(JSON.stringify(res))
    p.close();g.close();k.close()
  }
}
try{
  for(const mode of ['same','different','pass','fail','invalid','at-save','mirror-loss','preflight','race','race-repeat'])await test(mode)
  if(stage==='after')assert.deepEqual(failed,[])
}finally{rmSync(temp,{recursive:true,force:true})}
