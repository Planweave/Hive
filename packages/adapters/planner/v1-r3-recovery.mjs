import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join,resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
const [dir,build,stage]=process.argv.slice(2)
const {planner,toProgress}=await import(pathToFileURL(resolve(dir,'planner.ts')))
const {Progress}=await import(pathToFileURL(resolve(build)))
const tmp=mkdtempSync(join(tmpdir(),'recovery-p3-')),failures=[]
async function test(mode) {
  let clock=Date.parse('2026-12-22T12:00:00Z'),history,projection,blocking=false
  const core=new Progress(join(tmp,mode+'-core.db'),{workspaceId:'mock',deviceId:'local',tools:[],requireRecoverySnapshots:true,now:()=>new Date(clock).toISOString()})
  const file=join(tmp,mode+'.db')
  const source={show:id=>projection??core.show(id),events:id=>history??core.events(id),packet:(...a)=>core.packet(...a),matchesPacket:(...a)=>core.matchesPacket(...a)}
  const gate=Promise.withResolvers(),entered=Promise.withResolvers()
  const goal='【模拟】预算与调用 '+mode
  const raw=value=>({value,model:'offline',usage:null,cost:null,session:null})
  const node={title:'【模拟】并行甲',instruction:'写甲',depends:[],policy:'交付',why:'依据',gate:'核实',minutes:1,seconds:0,choices:[],purpose:'material',capability:'ai.compose',modelTier:'cheap'}
  const model=async(prompt,schema)=>{
    if(schema.properties.nodes)return raw({name:goal,goal,success:'成品',minutes:3,mode:'delivery',limitation:'',
      nodes:[node,{...node,title:'【模拟】并行乙',instruction:'写乙'},{...node,title:'【模拟】成品',instruction:'写结论',purpose:'deliverable',depends:[1,2]}]})
    if(blocking&&prompt.includes('写甲')) {entered.resolve();await gate.promise}
    return raw({text:'【模拟】材料正文'})
  }
  let p=planner(model,[],{file,progress:source})
  const db=new DatabaseSync(file)
  let running
  try {
    const draft=await p.plan(goal,{budget:{activeMinutes:1,tokens:1000}})
    p.confirm(draft)
    const id=draft.id,view=()=>core.show(id)
    const send=(actor,command,ctx)=>{clock+=100;return core.apply(id,randomUUID(),{actor,command},ctx).view}
    const approve=(kind,extra={},ctx)=>{
      const c=view().cards.find(c=>c.kind===kind)
      assert.ok(c,kind)
      send('user',{type:'decide',cardId:c.id,version:c.version,approve:true,...extra},ctx)
    }
    const dispatch=nodeId=>{
      send('system',{type:'dispatch',nodeId,revision:view().revision})
      return core.packet(id,nodeId)
    }
    const post=(r,mode='submit')=>send(mode==='submit'?'worker':'system',{type:mode,runId:r.runId,nodeId:r.nodeId,
      ...(mode==='submit'?{}:{version:r.version,reason:'【模拟】核回'}),
      result:{summary:'【模拟】提交',artifacts:[{path:r.runId+'.txt',sha256:r.artifact.sha256}]}})
    const verify=(r,usage)=>send('system',{type:'verify',nodeId:r.nodeId,runId:r.runId,ok:false,reason:'【模拟】核对未通过',...(usage?{usage}:{})})
    send('chief',{type:'create',plan:toProgress(draft)})
    approve('plan')
    const a=dispatch('n1')
    if(mode==='ready') {
      const r=await p.execute(a,{})
      send('system',{type:'recover'})
      post(r,'reconcile')
      verify(r)
      p.close();p=planner(model,[],{file,progress:source})
    }
    blocking=true
    const active=mode==='ready'?dispatch('n1'):a
    running=p.execute(active,{}).catch(e=>e.message)
    await entered.promise
    if(mode==='ready')send('system',{type:'recover'})
    else if(mode==='retired') {
      send('system',{type:'recover'})
      const recoverySnapshots=p.recoverySnapshots('n1')
      const audit=core.auditRecovery(id,'n1',recoverySnapshots)
      assert.ok(audit.ok)
      approve('recovery',{confirmedStopped:true,stoppedRunIds:[a.runId],oldRunId:a.runId,evidenceDigest:audit.evidence.evidenceDigest},{recoverySnapshots})
      const b=dispatch('n1')
      p.retireInterrupted(a.runId,b)
      const started=Promise.withResolvers()
      const second=planner(async()=>{started.resolve();await gate.promise;return raw({text:'【模拟】乙'})},[],{file,progress:source})
      const another=second.execute(b,{}).catch(e=>e.message).finally(()=>second.close())
      running=Promise.all([running,another]);await started.promise
      send('system',{type:'recover'})
    } else {
      if(mode==='tick') {clock+=61000;send('system',{type:'tick'})}
      else for(let i=0;i<(mode==='rounds'?3:1);i++) {
        const b=dispatch('n2'),ready=await p.execute(b,{})
        if(mode==='submit')clock+=61000
        post(ready)
        if(mode!=='submit')verify(ready,mode==='usage'?{tokens:1000}:undefined)
      }
      assert.equal(view().stage,'tripped')
      approve('budget',mode==='rounds'?{extraRounds:1}:mode==='usage'?{extend:{tokens:500}}:{extend:{activeMinutes:2}})
    }
    const inspect=(label,expected)=>{
      const reopened=planner(model,[],{file,progress:source})
      let actual=false,error,proof
      try {
        try {reopened.reviewInterrupted('n1');actual=true} catch(e) {error=e.message}
        if(mode==='ready')proof=reopened.reconciliation('n1',a.runId)?.callId??null
        const ok=actual===expected&&(mode!=='ready'||expected===Boolean(proof))
        if(!ok)failures.push(mode+'-'+label)
        console.log(JSON.stringify({stage,mode,label,expected,actual,error,proof,ok,usage:source.show(id).usage,
          rounds:source.show(id).nodes[1].rounds,events:source.events(id).map(e=>[e.actor,e.command.type,e.command.nodeId]),
          executions:view().executionCount,calls:reopened.counts()}))
      }finally{reopened.close()}
    }
    inspect('valid',true)
    const original=p.snapshot(a.runId)
    const write=s=>db.prepare('UPDATE calls SET body=? WHERE run=?').run(JSON.stringify(s),a.runId)
    if(mode==='ready'||mode==='retired'){
      const bad=structuredClone(original)
      bad.call.id=randomUUID()
      write(bad)
      if(mode==='retired'){
        history=core.events(id)
        delete history.find(e=>e.command.confirmedStopped).recoverySnapshots
      }
      inspect('different-call',false)
      write(original)
      if(mode==='retired')inspect('missing-snapshot',false)
      if(mode==='ready') {
        const stored = db.prepare('SELECT id FROM model_calls WHERE run_id=?').get(a.runId)
        db.prepare('UPDATE model_calls SET id=? WHERE run_id=?').run(randomUUID(),a.runId)
        inspect('changed-model-log',false)
        db.prepare('UPDATE model_calls SET id=? WHERE run_id=?').run(stored.id,a.runId)
      }
    }
    if(mode==='submit'||mode==='tick'){
      history=core.events(id);projection=view()
      const stop=history.find(e=>e.command.type===mode)
      const shifted=new Date(Date.parse(stop.at)-60500).toISOString()
      stop.at=shifted
      for(const n of projection.nodes)for(const r of n.runs)if(r.reason==='budget'||r.reason==='submit')r.end=shifted
      inspect('early',false)
    }
    if(mode==='usage'){
      history=core.events(id)
      delete history.find(e=>e.command.type==='verify').command.usage
      const budget=history.find(e=>e.command.extend).command
      delete budget.extend;budget.extraRounds=1
      inspect('not-at-round-limit',false)
    }
    if(mode==='rounds'){
      history=core.events(id)
      history.find(e=>e.command.type==='verify').command.ok=true
      inspect('wrong-round-prefix',false)
      history=core.events(id)
      history[0].command.plan.nodes[1].maxRounds=4
      inspect('higher-round-limit',false)
    }
    history=projection=undefined
    inspect('restored',true)
  }finally{
    gate.resolve();await running
    db.close();p.close();core.close()
  }
}
try{
  for(const m of ['ready','retired','submit','tick','usage','rounds'])await test(m)
  if(stage==='after')assert.deepEqual(failures,[])
}finally{rmSync(tmp,{recursive:true,force:true})}
