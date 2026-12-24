// Offline replay of recorded synthetic quotes. No credentials or live model.
import {createHash,randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {resolve,join} from 'node:path'
import {pathToFileURL} from 'node:url'
const [src,core,bridge,dir,stage]=process.argv.slice(2)
const load=f=>import(pathToFileURL(resolve(f)))
const {planner,toProgress,parseResearchMaterial}=await load(join(src,'planner.ts'))
const {Progress}=await load(core)
const {outcomeToDecisionSpec}=await load(bridge)
const tmp=mkdtempSync(join(tmpdir(),'writing-'))
const read=n=>JSON.parse(readFileSync(join(dir || join(import.meta.dirname, 'test/fixtures/v1-rework3-compose/input'),n+'.json'),'utf8'))
const sha=t=>createHash('sha256').update(t).digest('hex'), hash=t=>sha(JSON.stringify(t))
const emit=r=>console.log(JSON.stringify({stage,...r}))
const checks=stage==='after',failures=[]
const sampleCall=(s,key)=>structuredClone(s.calls.find(c=>c.phase===key)?.value)
const version=(id,snap,approval)=>hash([approval.approved,id,[[snap.nodeId,snap.version,snap.runId,snap.call.id,snap.artifact.sha256]]])
const supplement=(s,material,base)=>hash([s,'n2',base,material.id,sha(material.content)])
const raw=value=>({value,model:'replay',session:null,cost:null,usage:null})

function reply(prompt,mode,s) {
  const request=JSON.parse(prompt.split('\n').at(-1)),d=request.researchDecisions?.[0]
  if(mode==='original')return {text:s.body}
  if(!d)return {text:'【模拟】离线占位，不作正文通过凭据'}
  const selected=d.evidence.find(e=>e.optionId===d.selectedOptionId&&e.metric==='到账天数')
  const other=d.evidence.find(e=>e.optionId!==d.selectedOptionId&&e.metric==='月费')
  const label=d.options.find(o=>o.id===other.optionId).label
  const facts=d.requiredLines.join('\n')
  const explanation=d.selectedLabel+'的'+selected.metric+'为'+selected.value+selected.unit+'，符合本次选型要求。'
  const additions={
    'opposite':'最终推荐'+label+'。',
    'no-result':'暂无法推荐。',
    'wrong-actor':(d.actor==='system'?'本人选择':'系统推荐')+d.selectedLabel+'。',
    'wrong-number':d.selectedLabel+'的到账天数为9天。',
    'comparison':label+'的月费为'+other.value+'元，可以作为费用比较依据。',
    'history':'历史记录中曾推荐'+label+'。此前暂无法推荐。本次已按更新后的证据核实。',
  }
  return {text:[facts,mode==='lines-only'?'':explanation,additions[mode]??''].filter(Boolean).join('\n')}
}
function compare(b) {
  return {evidenceComparable:true,missingEvidence:[],conflicts:[],usedPreferences:[],usedHardConstraints:[],excludedOptions:[],
    preferenceComparisons:b.priorities.map(l=>{const values=id=>b.evidence.find(e=>e.metric===l.label&&e.optionId===id).value
      const ranking=['A','B'].sort((a,c)=>values(a)-values(c))
      return {priorityId:l.id,topOptionId:ranking[0],ranking,reason:l.description}}),
    recommendedOptionId:'A',conditionalConclusion:'',nodeAssessments:[],withdrawalReason:'【模拟】新报价同日到账且甲收费低',
    basis:{summary:'【模拟】按两项已核实报价比较',columns:['工具','月费','到账天数'],rows:b.options.map(o=>[
      o.label,...b.evidence.filter(e=>e.optionId===o.id).map(e=>String(e.value))]),sourceIds:b.evidence.map(e=>e.id)},
    tradeoffQuestion:{prompt:'选择哪项？',recommendation:'',hint:'',options:b.options.map(o=>({...o,tradeoff:o.label}))}}
}
function modifyTable(row,mode){
  const rows=row.basis.rows
  if(mode==='missing-cell')rows.pop()
  if(mode==='duplicate-cell')rows[3]=rows[2]
  if(mode==='unit')rows[2][2]='300天'
  if(mode==='source')rows[2][4]='quote-A'
  if(mode==='definition')rows[3][3]='工作日'
  if(mode==='value')rows[1][2]='2天'
  if(mode==='metric')rows[0][1]='开户费'
  if(mode==='missing-lens')row.preferenceComparisons.pop()
  if(mode==='reversed-rank'){
    row.preferenceComparisons[0].ranking.reverse()
    row.preferenceComparisons[0].topOptionId='B'
  }
}
const tableFaults=['missing-cell','duplicate-cell','unit','source','definition','value','metric','missing-lens','reversed-rank']
const contextFaults=['stale-version','no-source','missing-content','unverified','changed-actor','wrong-decision','tampered-event','removed-material','stale-run']
const rejectedBodies=['original','opposite','no-result','wrong-actor','wrong-number','lines-only']
async function run(file,mode='good'){
  const s=read(file),name=file+'-'+mode
  const first=sampleCall(s,'plan'),facts=sampleCall(s,'material'),judge=sampleCall(s,'judge')
  if(tableFaults.includes(mode))modifyTable(judge,mode)
  const originalFile=join(tmp,name+'.db'),coreFile=join(tmp,name+'-core.db')
  const opts={workspaceId:'mock',deviceId:'local',tools:[]}
  let progress=new Progress(coreFile,opts)
  let proxy, eventOverride, capture, extra, callCount=0, late, pending
  const source={show:id=>proxy??progress.show(id),events:id=>eventOverride??progress.events(id),
    packet:(...a)=>progress.packet(...a),matchesPacket:(...a)=>progress.matchesPacket(...a)}
  const model=async(prompt,schema)=>{
    if(schema.properties.nodes)return raw(first)
    if(schema.properties.evidence)return raw(facts)
    if(schema.properties.evidenceComparable){
      if(extra==='failed')throw Error('TIMEOUT')
      if(late) {pending.resolve();await late.promise}
      return raw(extra??judge)
    }
    const value=reply(prompt,mode,s)
    if(mode==='changed-while-writing') {
      proxy=progress.show(currentId)
      proxy.nodes[1].version++
    }
    ++callCount
    capture={prompt,hash:sha(prompt),request:JSON.parse(prompt.split('\n').at(-1)),response:value,
      originalHash:s.calls.find(c=>c.phase==='compose')?.oldHash}
    return raw(value)
  }
  let currentId
  const open=()=>planner(model,[],{file:originalFile,progress:source})
  let p=open()
  const result={name,origin:file.startsWith('q')?'Hermes history replay':'host fixture replay',mode,stage}
  try{
    if(mode==='two-updates'){
      const firstExtra=structuredClone(facts)
      const material={...s.materials[0],id:'quote-A-extra',content:s.materials[0].content.replace('100 元','150 元')}
      material.sha256=sha(material.content)
      for(const e of firstExtra.evidence.filter(e=>e.optionId==='A')){
        e.source=material.id
        if(e.metric==='月费'){e.summary=e.summary.replace('100 元','150 元');e.value=150}
      }
      const content=JSON.stringify(firstExtra)
      s.materials.push(material,{id:'extra',name:'【模拟】补证一',content,sha256:sha(content)})
    }
    const d=await p.plan(s.goal,{materials:s.materials})
    const approval=p.confirm(d),plan=toProgress(d),id=d.id
    currentId=id
    const view=()=>progress.show(id)
    const send=(actor,command)=>progress.apply(id,randomUUID(),{actor,command}).view
    const decide=(card,fields={})=>send('user',{type:'decide',cardId:card.id,version:card.version,approve:true,...fields})
    const dispatch=nodeId=>{send('system',{type:'dispatch',nodeId,revision:view().revision});return progress.packet(id,nodeId)}
    const restart=()=>{p.close();progress.close();progress=new Progress(coreFile,opts);p=open()}
    decide(send('chief',{type:'create',plan}).cards[0])
    const n1=dispatch('n1'),snap=await p.execute(n1,{})
    send('worker',{type:'submit',nodeId:'n1',runId:n1.runId,result:{summary:'【模拟】原文',artifacts:[{path:'quote.json',sha256:snap.artifact.sha256}]}})
    send('system',{type:'verify',nodeId:'n1',runId:n1.runId,ok:true,reason:'【模拟】逐条核对'})
    const initial=version('n2',snap,approval),body=parseResearchMaterial(snap.artifact.text)
    const bundle=(part,ev,prev)=>{
      const evidence=part.evidence.map(e=>{
        const m=d.materials.find(m=>m.id===e.source)
        assert.equal(m.sha256,sha(m.content))
        assert.ok(m.content.includes(e.summary))
        return {...e,verified:true,appliesToPlan:true}
      })
      const spec=view().nodes[1].decision
      return {...part,planId:id,nodeId:'n2',goal:d.goal,evidenceVersion:ev,evidence,knownPreferences:[],
        ...(prev?{previousQuestion:{status:'open',questionVersion:spec.questionVersion,evidenceVersion:spec.evidenceVersion,prompt:spec.prompt,evidence:prev.evidence,priorities:prev.priorities}}:{}),
        requireUserDecision:!!d.nodes[1].requireUserDecision,hardConstraints:(view().hardConstraints??[]).map(c=>({
          id:c.id,label:c.label,mustSatisfy:true,source:'plan',description:JSON.stringify(c)}))}
    }
    const update=(b,a)=>{
      const v=view(),node=v.nodes[1]
      const decision=outcomeToDecisionSpec(b,a,v,'n2')
      if(a.kind==='withdraw_question'){
        const card=v.cards.find(c=>c.kind==='decision')
        return send('system',{type:'withdrawDecision',cardId:card.id,version:card.version,questionVersion:card.decision.questionVersion,
          expectedEvidenceVersion:card.decision.evidenceVersion,evidenceVersion:b.evidenceVersion,reason:a.withdrawal.reason,recommendation:a.recommendedLabel,
          recommendedOptionId:a.recommendedOptionId,basis:decision.basis,decision})
      }
      return send('system',{type:'updateEvidence',nodeId:'n2',decision,expectedRevision:v.revision,
        expectedPhase:node.phase,reason:a.basis.summary,...(node.decision?{expectedQuestionVersion:node.decision.questionVersion,expectedEvidenceVersion:node.decision.evidenceVersion}:{})})
    }
    result.initial=initial
    if(file==='q03-alias'){
      Object.assign(result,{alias:body.evidence.map(e=>e.metric),outcome:'waiting_external'})
      if(checks)assert.equal(body.evidence.length,0)
      return
    }
    let b=bundle(body,initial),a=await p.evaluateJudgment(b)
    const projected=update(b,a)
    Object.assign(result,{initialOutcome:a.kind,questionsBefore:projected.cards.filter(c=>c.kind==='decision').length,
      writingBefore:projected.nodes[2].runs.length,initialBasis:a.coreDecision.basis})
    assert.equal(result.writingBefore,0)
    if(file==='q09-live'&&checks)assert.equal(result.questionsBefore,tableFaults.includes(mode)?0:1)
    if(tableFaults.includes(mode)){
      if(checks)assert.equal(a.kind,'insufficient_evidence')
      return
    }
    if(a.kind==='insufficient_evidence')return
    const choose=note=>{
      const card=view().cards.find(c=>c.kind==='decision')
      decide(card,{questionVersion:card.decision.questionVersion,evidenceVersion:card.decision.evidenceVersion,note})
    }
    if(file.startsWith('lens-')&&file!=='lens-initial'){
      restart()
      if(mode==='two-updates'){
        const m=d.materials.find(m=>m.id==='extra')
        const more=bundle(JSON.parse(m.content),supplement(id,m,initial),b)
        extra=compare(more)
        a=await p.evaluateJudgment(more);update(more,a);b=more
        result.firstUpdate=more.evidenceVersion
        restart()
      }
      const m=d.materials.find(m=>m.id==='second')
      const more=bundle(JSON.parse(m.content),supplement(id,m,initial),b)
      result.pending=more.evidenceVersion
      extra=file==='lens-failed-evaluation'?'failed':compare(more)
      if(extra==='failed'){
        await assert.rejects(p.evaluateJudgment(more),/TIMEOUT/)
        assert.equal(view().cards.filter(c=>c.kind==='decision').length,1)
        assert.equal(view().nodes[2].runs.length,0)
        result.outcome='preserved-question'
        return
      }
      if(file==='lens-user-first'){
        late=Promise.withResolvers();pending=Promise.withResolvers()
        const evaluating=p.evaluateJudgment(more)
        await pending.promise
        const previously=view().revision
        choose('工具B')
        late.resolve()
        const next=await evaluating
        assert.throws(()=>send('system',{type:'updateEvidence',nodeId:'n2',expectedRevision:previously,expectedPhase:'waiting_human',
          decision:next.coreDecision,reason:'【模拟】迟到'}),/STALE_REVISION/)
        assert.equal(view().nodes[1].decisionRecord.evidenceVersion,initial)
        result.lateNotAdopted=next.kind
      }else{
        const next=await p.evaluateJudgment(more)
        update(more,next)
        if(mode==='two-updates')assert.equal(more.evidenceVersion,supplement(id,m,initial))
      }
    }else if(a.kind==='ask_preference')choose(s.decision?.note??'工具A')
    if(mode==='correct'){
      const current=view().nodes[1].decisionRecord
      send('user',{type:'correctDecision',revision:view().revision,nodeId:'n2',questionVersion:current.questionVersion,evidenceVersion:current.evidenceVersion,note:'工具B'})
    }
    restart()
    const packet=dispatch('n3')
    const record=view().nodes[1].decisionRecord
    result.adopted=record
    const inputs={n2:packet.inputs[0].answer}
    assert.equal(packet.inputs.length,1)
    if(contextFaults.includes(mode)){
      proxy=view()
      const [n,choice]=proxy.nodes
      if(mode==='stale-version')n.version++
      if(mode==='no-source')n.outputs=[]
      if(mode==='missing-content')delete proxy.materials[0].content
      if(mode==='unverified')n.outputs[0].check.ok=false
      if(mode==='changed-actor')choice.decisionRecord.actor='user'
      if(mode==='wrong-decision')choice.decisionRecord.evidenceVersion='wrong'
      if(mode==='removed-material')proxy.materials.shift()
      if(mode==='stale-run')n.current='old'
      if(mode==='tampered-event'){
        eventOverride=progress.events(id)
        eventOverride.find(e=>e.command.type==='verify').command.ok=false
      }
    }
    const prior=p.counts().totalModelCalls
    try{
      const ready=await p.execute(packet,inputs)
      assert.equal(p.recover(packet,approval,ready).action,'review')
      result.output=ready.state
      result.outputHash=ready.artifact.sha256
    }catch(e){result.error=e.message}
    result.callDelta=p.counts().totalModelCalls-prior
    result.snapshot=p.snapshot(packet.runId)?.state??null
    if(!checks)return
    if(contextFaults.includes(mode)){
      assert.equal(result.error,'MISSING_EVIDENCE')
      assert.equal(callCount,0)
      assert.equal(result.callDelta,0)
      return
    }
    assert.equal(callCount,1)
    const c=capture.request.researchDecisions[0]
    assert.equal(c.evidenceVersion,record.evidenceVersion)
    assert.equal(c.actor,record.actor)
    assert.equal(c.outcome,record.outcome)
    assert.equal(c.selectedOptionId,record.selectedOptionId??record.recommendedOptionId)
    assert.deepEqual(c.hardConstraints,d.hardConstraints??[])
    if(s.sourceRows)assert.deepEqual(c.evidence.map(e=>[e.source,e.metric,e.value]),s.sourceRows)
    assert.equal(c.evidence.length,4)
    if(mode==='two-updates')assert.ok(!capture.prompt.includes('quote-A-extra'))
    if(file==='lens-user-first')assert.ok(!capture.prompt.includes('quote-A-second'))
    if(mode==='changed-while-writing'){
      assert.equal(result.error,'MISSING_EVIDENCE')
      assert.equal(result.snapshot,'failed')
    }else if(rejectedBodies.includes(mode)){
      assert.equal(result.error,'RESEARCH_CONCLUSION_MISMATCH')
      assert.equal(result.snapshot,'failed')
      assert.equal(result.output,undefined)
    }else{
      assert.equal(result.output,'ready')
      assert.equal(result.outputHash,sha(capture.response.text))
    }
  }catch(e){
    failures.push([name,e.message]);result.failure=String(e.stack)
  }finally{
    emit({...result,capture,writeCalls:callCount,counts:p.counts()})
    p.close();progress.close()
  }
}
try{
  for(const key of ['q01-live','q02-live','q03-live','q03-earlier','q09-live']){
    await run(key,'original')
    await run(key,'good')
  }
  await run('q03-alias')
  for(const key of ['lens-initial','lens-supplement','lens-user-first','lens-failed-evaluation'])await run(key)
  await run('lens-supplement','two-updates')
  await run('q02-live','correct')
  for(const mode of ['lines-only','opposite','no-result','wrong-actor','wrong-number','comparison','history','changed-while-writing',...contextFaults])await run('q03-live',mode)
  for(const mode of tableFaults)await run('q09-live',mode)
  assert.deepEqual(failures,[])
}finally{rmSync(tmp,{recursive:true,force:true})}
