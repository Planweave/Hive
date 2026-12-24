// Real progress, planner and SQLite in fresh directories. Only model responses are scripted.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {resolve,join} from 'node:path'
import {pathToFileURL} from 'node:url'
const [src,core]=process.argv.slice(2)
const load=f=>import(pathToFileURL(resolve(f)))
const {planner,toProgress}=await load(join(src,'planner.ts'))
const {Progress}=await load(core)
const root=mkdtempSync(join(tmpdir(),'trial-review-'))
const story={name:'【模拟】门缝里的信',goal:'【模拟】写给孩子的睡前故事，交代来信属于谁，最后小猫回信。',success:'交代来信和回信。',source:'门缝里有封信，落款待定。',fixed:'奶奶从远方来信。',bad:'小猫捡到一封信。',good:'奶奶的信到了。小猫把回信塞进门缝。',fix:'交代奶奶是写信人，保留小猫回信。',reason:'未交代来信人。',help:'请指定写信人。'}
const analysis={name:'【模拟】馆藏分析',goal:'【模拟】比较两县馆藏的变化并说明样本范围。',success:'使用同一年度并说明样本。',source:'甲县新增两百册，乙县缺少调查年份。',fixed:'甲乙两县同年分别新增两百册和三百册。',bad:'乙县增量更大。',good:'本年度乙县新增三百册，比甲县多一百册，样本仅含两县。',fix:'注明年份并比较两县的增量。',reason:'样本年份不可比。',help:'请补充乙县调查年份。'}
const sim=value=>({model:'【模拟】检查',session:null,cost:0,usage:{tokens:9},value})
const brief=(s,n)=>({title:n===1?'归纳读者需求':n===2?'独立附录':n===3?'准备素材':'交付正文',instruction:n===1?'归纳受众范围':n===2?'写独立附录':n===3?'整理素材':s.goal,
  minutes:2,policy:'交付',why:'按目标交付',gate:s.success,capability:'ai.compose',choices:[],
  seconds:0,modelTier:'cheap',depends:n===4?[3]:n===1?[]:[1],purpose:n===1||n===3?'material':'deliverable'})
const plan=s=>({name:s.name,goal:s.goal,success:s.success,mode:'delivery',limitation:'',minutes:6,hardConstraints:[],nodes:[1,2,3,4].map(n=>brief(s,n))})
const response=(status,sourceNodeId,reason,instruction,help,evidence)=>({status,sourceNodeId,reason,instruction,help,evidence})
const checkCommand=r=>({type:'verify',nodeId:r.nodeId,runId:r.runId,ok:r.status==='pass',reason:r.reason,
  ...(r.status==='pass'?{}:{correction:{...(r.sourceNodeId?{nodeId:r.sourceNodeId}:{}),
    ...(r.instruction?{instruction:r.instruction}:{}),...(r.status==='needs_human'?{needsHuman:true,help:r.help}:{}),evidence:r.evidence}})})
async function scenario(name,s,limit,steps) {
  const opts={workspaceId:'trial',deviceId:'local',tools:[]}
  let p,g,id,program,write,checks=0,execs=0,latest,expectedInput
  const log={name,goal:s.goal,limit,outputs:[],reviews:[],events:[]}
  const source={packet:(...a)=>g.packet(...a),show:id=>g.show(id),events:id=>g.events(id)}
  const view=()=>g.show(id)
  const model=async(prompt,schema)=>{
    if(schema.properties.nodes)return sim(plan(s))
    const input=JSON.parse(prompt.split('\n').at(-1))
    if(!schema.properties.sourceNodeId){
      assert.deepEqual(input.inputs,expectedInput)
      execs++
      return sim({text:write})
    }
    checks++
    assert.deepEqual(input.candidates.map(c=>c.nodeId),['n4','n3','n1'])
    assert.equal(input.candidates[1].text,latest.n3)
    assert.equal(input.candidates[0].text,latest.n4)
    assert.ok(!prompt.includes('旁支签名'))
    await new Promise(resolve=>setTimeout(resolve,2))
    return sim(program(input))
  }
  const open=()=>planner(model,[],{file:join(root,name+'-p.db'),progress:source})
  const restart=()=>{p?.close();g?.close();g=new Progress(join(root,name+'-g.db'),opts);p=open()}
  const send=(actor,command)=>g.apply(id,randomUUID(),{actor,command}).view
  const node=k=>view().nodes.find(n=>n.id===k)
  const dispatch=async(nodeId,text,submit=true)=>{
    const {revision}=view()
    send('system',{type:'dispatch',nodeId,revision})
    const packet=g.packet(id,nodeId)
    assert.equal(packet.approvalCardId,node(nodeId).approvalCardId)
    if(node(nodeId).branchId){
      const b=view().corrections.find(r=>r.id===node(nodeId).branchId)
      if(b.actor==='user') assert.equal(packet.approvalCardId,b.id)
    }
    expectedInput=Object.fromEntries(packet.inputs.map(i=>[i.id,latest[i.id]]))
    write=text
    const snap=await p.execute(packet,expectedInput)
    assert.equal(snap.state,'ready')
    latest[nodeId]=text
    log.outputs.push({nodeId,version:packet.version,runId:packet.runId,approval:packet.approvalCardId,
      instruction:packet.instruction,feedback:packet.feedback,inputs:expectedInput,text})
    const ref={nodeId,version:packet.version,runId:packet.runId}
    if(!submit)return ref
    send('worker',{type:'submit',nodeId,runId:packet.runId,result:{summary:'【模拟】产物',artifacts:[{path:packet.runId+'.md',sha256:snap.artifact.sha256}]}})
    if(nodeId!=='n4')send('system',{type:'verify',nodeId,runId:packet.runId,ok:true,reason:'【模拟】原文已核实'})
    return ref
  }
  try {
    restart()
    const initial=await p.plan(s.goal,{requestId:'draft'})
    assert.equal(initial.autoCorrectionLimit,1)
    const settings={requestId:'limit',autoCorrectionLimit:limit}
    const d=await p.revise('',settings)
    assert.deepEqual(d,{...initial,autoCorrectionLimit:limit,revision:2})
    assert.deepEqual(await p.revise('',settings),d)
    assert.equal(p.counts().totalModelCalls,1)
    id=d.id
    p.confirm(d)
    const card=send('chief',{type:'create',plan:toProgress(d)}).cards[0]
    send('user',{type:'decide',cardId:card.id,version:card.version,approve:true})
    assert.equal(view().autoCorrectionLimit,limit)
    latest={}
    await dispatch('n1','【模拟】归纳后的受众要求')
    const other=await dispatch('n2','【模拟】旁支签名')
    for(const [i,step] of steps.entries()){
      const {mode,expected,action}=step
      if(node('n3').phase!=='done')await dispatch('n3',i?s.fixed:s.source)
      const ref=await dispatch('n4',mode==='pass'?s.good:s.bad)
      const blame=step.blame??'n3'
      const quote=latest[blame]
      program=()=> {
        if(mode==='pass')return response('pass',null,'【模拟】成品符合目标。',null,null,[{nodeId:'n4',quote:latest.n4}])
        if(mode==='human')return response('needs_human',null,s.reason,null,s.help,[])
        if(mode==='timeout')throw Error('TIMEOUT')
        const raw=response('correct',blame,s.reason,s.fix,null,[{nodeId:blame,quote}])
        if(mode==='wrong-quote')raw.evidence[0].quote='不存在的原句'
        if(mode==='rights')raw.action='restart'
        if(mode==='unrelated')raw.sourceNodeId='n2'
        return raw
      }
      const b=open()
      const before=checks
      try {
        await assert.rejects(p.reviewOutput({...ref,version:ref.version+1}),/STALE_REVIEW/)
        const [a,dup]=await Promise.all([p.reviewOutput(ref),b.reviewOutput(ref)])
        assert.deepEqual(a,dup)
        restart()
        const reviewed=await p.reviewOutput(ref)
        assert.deepEqual(reviewed,a)
        assert.equal(checks,before+1)
        assert.equal(p.counts().executionCount,execs)
        assert.equal(p.counts().reviewCalls,checks)
        assert.equal(reviewed.status,expected,JSON.stringify(reviewed))
        for(const e of reviewed.evidence)assert.equal(e.sha256,p.snapshot(e.runId).artifact.sha256)
        const cmd=checkCommand(reviewed)
        const result=send('system',cmd)
        log.reviews.push({reviewed,cmd})
        if(expected!=='pass'){
          const record=result.corrections.at(-1)
          assert.equal(record.status,step.state)
          assert.equal(record.attempt,step.attempt)
          assert.ok(!record.affectedNodeIds.includes('n2'))
          if(expected==='correct')assert.equal(record.nodeId,blame)
          if(expected==='needs_human')assert.ok(record.help)
          log.events.push(record)
          if(action){
            const manual={nodeId:record.nodeId,revision:result.revision,action,correctionId:record.id,
              ...(['supplement','revise'].includes(action)?{instruction:'【模拟】'+s.fix}:{})}
            const preview=g.previewCorrection(id,manual)
            assert.equal(preview.allowed,true)
            const evt=send('user',{type:'correctBranch',...manual}).corrections.at(-1)
            assert.equal(evt.attempt,record.attempt)
            log.events.push(evt)
            assert.throws(()=>g.previewCorrection(id,manual),/STALE_REVISION/)
          }
        }else assert.ok(result.cards.find(c=>c.kind==='signoff'))
        await assert.rejects(p.reviewOutput(ref),/STALE_REVIEW/)
        assert.equal(node('n2').current,other.runId)
        assert.equal(node('n2').runs.length,1)
        restart()
      }finally{b.close()}
    }
    log.counts=p.counts()
    assert.equal(log.counts.totalModelCalls,1+checks+execs)
    console.log(JSON.stringify(log))
  }finally{p?.close();g?.close()}
}
const correct=(attempt,state='applied',action,blame)=>({mode:'correct',expected:'correct',attempt,state,action,blame})
const pass={mode:'pass',expected:'pass'}
const human=(mode,action)=>({mode,expected:'needs_human',state:'needs_user',attempt:0,action})
try {
  await scenario('T01',story,1,[correct(1),pass])
  await scenario('T02',analysis,0,[correct(0,'needs_user','retry'),pass])
  await scenario('T03',story,1,[correct(1),correct(1,'needs_user','supplement','n4'),pass])
  await scenario('T04',analysis,2,[correct(1),correct(2,'applied',undefined,'n4'),correct(2,'needs_user','stop','n4')])
  await scenario('T05',analysis,2,[human('human','revise'),pass])
  for(const [i,mode] of ['unrelated','wrong-quote','rights','timeout'].entries())
    await scenario('T0'+(i+6),story,1,[human(mode,i===0?'restart':'stop')])
}finally{rmSync(root,{recursive:true,force:true})}
