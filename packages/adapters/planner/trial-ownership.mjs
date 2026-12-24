// 【模拟】Offline crash, contention, stale results, invalid settings and unverified input.
import assert from 'node:assert/strict'
import {fork} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {appendFileSync,mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {DatabaseSync} from 'node:sqlite'
const [src,core,childMode,root,request]=process.argv.slice(2)
const load=f=>import(pathToFileURL(resolve(f)))
const {planner,toProgress}=await load(join(src,'planner.ts'))
const {Progress}=await load(core)
const sim=value=>({value,model:'【模拟】审阅',usage:{tokens:11},cost:null,session:null})
const base={goal:'【模拟】写一首关于海浪的短诗。',name:'【模拟】海边',mode:'delivery',success:'短诗',limitation:'',minutes:1,
  nodes:[{title:'写短诗',instruction:'以海浪为题',minutes:1,depends:[],policy:'交付',why:'写诗',gate:'成稿',capability:'ai.compose',purpose:'deliverable',choices:[],seconds:0,modelTier:'cheap'}]}
const text='【模拟】浪头在脚印上盖章。'
const pass={status:'pass',reason:'【模拟】已围绕海浪成诗。',sourceNodeId:null,instruction:null,help:null,evidence:[{nodeId:'n1',quote:'浪头在脚印上盖章。'}]}
const openCore=dir=>new Progress(join(dir,'events.db'),{workspaceId:'trial',deviceId:'local',tools:[]})
const open=(dir,progress,model)=>planner(model,[],{file:join(dir,'planner.db'),progress})
const record=(id,data)=>console.log(JSON.stringify({id,...data}))
if(childMode){
  const g=openCore(root)
  const p=open(root,g,async()=>{
    appendFileSync(join(root,'entries'),'called\n')
    if(childMode==='crash')process.exit(63)
    process.send('inside')
    await once(process,'message')
    return sim(pass)
  })
  const r=await p.reviewOutput(JSON.parse(request))
  process.send(r)
  p.close();g.close();process.disconnect()
}else{
  for(const [i,mode] of ['crash','live','tamper','stale','invalid','plain','boundary','oversized'].entries()){
    const dir=mkdtempSync(join(tmpdir(),'review-owner-'))
    const g=openCore(dir)
    let p,checks=0,prompts=[],child
    const id='P0'+(i+1)
    const model=async(prompt,schema)=>{
      const props=schema.properties
      if(props.nodes){
        const raw=structuredClone(base)
        if(mode==='plain')raw.name='海边'
        return sim(raw)
      }
      if(!props.sourceNodeId)return sim({text:mode==='oversized'?text.repeat(6400):text})
      checks++
      prompts.push(JSON.parse(prompt.split('\n').at(-1)))
      if(mode==='boundary')return sim({...pass,sourceNodeId:'n1',status:'correct',instruction:'【模拟】重写。',evidence:[{nodeId:'n1',quote:'浪',version:100}]})
      if(mode==='stale') {
        const d=p.current().draft
        g.apply(d.id,randomUUID(),{actor:'system',command:{type:'verify',nodeId:'n1',runId:g.show(d.id).nodes[0].current,ok:true,reason:'【模拟】另一回执先到'}})
      }
      return sim(pass)
    }
    try{
      p=open(dir,g,model)
      if(mode==='invalid'){
        const invalid=[-1,1.2,null,'0',Number.MAX_SAFE_INTEGER+1,NaN,Infinity]
        for(const amount of invalid)await assert.rejects(p.plan(base.goal,{autoCorrectionLimit:amount}),/BAD_CORRECTION_LIMIT/)
        assert.equal(p.counts().totalModelCalls,0)
        const a=await p.plan(base.goal,{autoCorrectionLimit:0})
        assert.equal(a.autoCorrectionLimit,0)
        const b=await p.revise('【模拟】修改标题')
        assert.equal(toProgress(b).autoCorrectionLimit,0)
        for(const amount of invalid)await assert.rejects(p.revise('',{autoCorrectionLimit:amount}),/BAD_CORRECTION_LIMIT/)
        const setting={autoCorrectionLimit:Number.MAX_SAFE_INTEGER,requestId:'limit'}
        const c=await p.revise('',setting)
        assert.equal(c.autoCorrectionLimit,Number.MAX_SAFE_INTEGER)
        assert.equal(c.revision,3)
        await assert.rejects(p.revise('',{...setting,autoCorrectionLimit:0}),/REQUEST_COLLISION/)
        await assert.rejects(p.revise('',{autoCorrectionLimit:0,allowPurchase:true}))
        assert.deepEqual(p.current().draft,c)
        p.confirm(c)
        await assert.rejects(p.revise('',{autoCorrectionLimit:0}),/STALE_DRAFT/)
        assert.equal(p.counts().totalModelCalls,2)
        record(id,{mode,rejected:invalid.length*2,limits:[a.autoCorrectionLimit,b.autoCorrectionLimit,c.autoCorrectionLimit],counts:p.counts()})
        continue
      }
      const draft=await p.plan(base.goal,{autoCorrectionLimit:0})
      if(mode==='plain')assert.equal(draft.name,'海边')
      p.confirm(draft)
      const send=(actor,command)=>g.apply(draft.id,randomUUID(),{actor,command}).view
      const card=send('chief',{type:'create',plan:toProgress(draft)}).cards[0]
      const accepted=send('user',{type:'decide',cardId:card.id,version:card.version,approve:true})
      send('system',{type:'dispatch',nodeId:'n1',revision:accepted.revision})
      const packet=g.packet(draft.id,'n1'),snap=await p.execute(packet,{})
      const ref={nodeId:'n1',runId:packet.runId,version:packet.version}
      await assert.rejects(p.reviewOutput(ref),/STALE_REVIEW/)
      send('worker',{type:'submit',nodeId:ref.nodeId,runId:ref.runId,
        result:{summary:'【模拟】成品',artifacts:[{path:'poem.txt',sha256:snap.artifact.sha256}]}})
      let extra={}
      if(mode==='crash'||mode==='live'){
        child=fork(import.meta.filename,[src,core,mode,dir,JSON.stringify(ref)],{stdio:['ignore','ignore','inherit','ipc']})
        const exit=once(child,'exit')
        if(mode==='crash')assert.equal((await exit)[0],63)
        else{
          assert.equal((await Promise.race([once(child,'message'),exit]))[0],'inside')
          const same=p.reviewOutput(ref),reply=once(child,'message')
          child.send('release')
          const actual=await same
          assert.deepEqual(actual,(await reply)[0])
          assert.equal((await exit)[0],0)
        }
        const entries=readFileSync(join(dir,'entries'),'utf8').trim().split('\n')
        assert.equal(entries.length,1)
        extra={childEntries:entries.length,exit:(await exit)[0]}
      }else if(mode==='tamper'){
        const db=new DatabaseSync(join(dir,'planner.db'))
        const altered=structuredClone(snap)
        altered.artifact.text+='【模拟】外来文字'
        db.prepare('UPDATE calls SET body=? WHERE run=?').run(JSON.stringify(altered),ref.runId)
        db.close()
      }
      if(mode==='stale'){
        await assert.rejects(p.reviewOutput(ref),/STALE_REVIEW/)
        assert.equal(checks,1)
        record(id,{mode,checks,rejected:'STALE_REVIEW',counts:p.counts()})
        continue
      }
      const out=await p.reviewOutput(ref)
      p.close();p=open(dir,g,model)
      assert.deepEqual(await p.reviewOutput(ref),out)
      assert.equal(out.status,['live','plain'].includes(mode)?'pass':'needs_human')
      assert.equal(checks,['plain','boundary'].includes(mode)?1:0)
      if(mode==='plain'){
        assert.equal(prompts[0].candidates.length,1)
        assert.deepEqual(prompts[0].researchDecisions,[])
      }
      if(out.status==='needs_human'){
        const after=send('system',{type:'verify',nodeId:'n1',runId:ref.runId,ok:false,reason:out.reason,correction:{needsHuman:true,help:out.help,evidence:out.evidence}})
        assert.equal(after.corrections[0].status,'needs_user')
        assert.equal(after.corrections[0].attempt,0)
        assert.deepEqual(after.dispatchable,[])
      }
      record(id,{mode,...extra,checks,review:out,counts:p.counts()})
    }finally{p?.close();g.close();if(child&&!child.killed&&child.exitCode===null)child.kill();rmSync(dir,{recursive:true,force:true})}
  }
}
