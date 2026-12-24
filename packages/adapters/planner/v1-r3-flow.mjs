// Offline reproduction only. Host and Hermes records contain synthetic user data.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join,resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
const [src, core, files, stage, bridge] = process.argv.slice(2)
const load = file => import(pathToFileURL(resolve(file)))
const { planner, toProgress, parseResearchMaterial } = await load(join(src,'planner.ts'))
const { Progress } = await load(core)
const { outcomeToDecisionSpec } = await load(bridge)
const fixture = key => JSON.parse(readFileSync(join(files || join(import.meta.dirname, 'test/fixtures/v1-rework3/input/host'), key+'.json'),'utf8'))
const sha = text => createHash('sha256').update(text).digest('hex')
const sim = value => ({model:'offline',value:structuredClone(value), cost:null, session:null, usage:null})
const tmp = mkdtempSync(join(tmpdir(),'hive-flow-'))
const db = name => new Progress(join(tmp,name+'-core.db'),{workspaceId:'mock',deviceId:'local',tools:[]})
const checks = stage==='after'
const emit = row => console.log(JSON.stringify({stage,...row}))
const fee = {id:'hc-monthly-fee',field:'月费',operator:'lte',value:200,label:'月费不超过200元'}
const time = {id:'hc-arrival-days',field:'到账天数',operator:'lte',value:0,label:'必须当天到账'}
async function research(sample, complete=false, feedback, mutation) {
  const name=mutation || feedback || sample+(complete?'-complete':'')
  const item=fixture(sample), calls=item.modelCalls ?? item.calls
  const first=calls.find(c=>c.phase==='plan').value
  const plans=calls.filter(c=>c.phase==='plan').map(c=>structuredClone(c.value))
  let feedbackText=feedback ?? item.feedback
  const isLive=!sample.startsWith('multi-')
  const from = mutation?'synthetic_mutation':isLive?'saved_Hermes_response_offline':'saved_host_mock_response_offline'
  if(mutation){
    const row=calls.find(c=>c.phase==='material').value.evidence[0]
    if(mutation==='wrong-source')row.source='quote-B'
    if(mutation==='wrong-unit')row.unit='美元'
    if(mutation==='wrong-definition')row.definition='不含税'
    if(mutation==='wrong-value')row.value=10
    if(mutation==='wrong-quote')row.summary='工具A 月费 100 元（未税）'
  }
  let ix=0, turn, judgeInput, extraction
  const model=async (prompt,schema)=>{
    if (schema.properties.nodes) {
      const raw=plans[ix++] ?? structuredClone(first)
      const ctx=JSON.parse(prompt.split('\n').at(-1))
      assert.equal(ctx.goal,item.goal)
      if (ix===2) assert.equal(ctx.feedback,feedbackText)
      if (complete) raw.hardConstraints=ix===1 && feedbackText?[]:[fee,time]
      return sim(raw)
    }
    if (schema.properties.evidence) {
      turn=JSON.parse(prompt.split('\n').at(-1))
      const metrics=schema.properties.evidence.items.properties.metric
      extraction={fields:turn.hardConstraints,definitions:turn.metricDefinitions,metricSchema:metrics}
      return sim(calls.find(c=>c.phase==='material').value)
    }
    if (schema.properties.evidenceComparable) {
      judgeInput=JSON.parse(prompt.split('\n').at(-1)).hardConstraints
      return sim(calls.find(c=>c.phase==='judge').value)
    }
    return sim(calls.find(c=>c.phase==='compose')?.value ?? {text:'【模拟】已撰写'})
  }
  const coreDb=db(name)
  const file=join(tmp,name+'.db')
  const create=()=>planner(model,[],{file,progress:coreDb})
  let p=create()
  try {
    const initial=await p.plan(item.goal,{materials:item.materials, requestId:'plan'})
    const draft=feedbackText?await p.revise(feedbackText,{requestId:'edit'}):initial
    p.close();p=create()
    const saved=p.current().draft
    assert.deepEqual(saved,draft)
    assert.equal(p.counts().executionCount,0)
    const plan=toProgress(saved), id=plan.id
    const approval=p.confirm(draft,{requestId:'confirm'})
    const send=(actor,command)=>coreDb.apply(id,randomUUID(),{actor,command}).view
    const card=send('chief',{type:'create',plan}).cards[0]
    const approved=send('user',{type:'decide',cardId:card.id,version:card.version,approve:true})
    const event=coreDb.events(id)[0].command.plan
    send('system',{type:'dispatch',nodeId:'n1',revision:approved.revision})
    const packet=coreDb.packet(id,'n1'),ready=await p.execute(packet,{})
    const {artifact}=p.recover(packet,approval,ready)
    assert.equal(sha(artifact.text),artifact.sha256)
    send('worker',{type:'submit',nodeId:'n1',runId:packet.runId,result:{summary:'【模拟】报价',artifacts:[{path:'quotes.json',sha256:artifact.sha256}]}})
    const view=send('system',{type:'verify',nodeId:'n1',runId:packet.runId,ok:true,reason:'【模拟】提交'})
    assert.equal(view.nodes[1].phase,'waiting_external')
    const parsed=parseResearchMaterial(artifact.text)
    const claims=parsed.evidence
    // Mirror only the host's citation checks for these simple quote fixtures.
    const supported=claims.length===4 && claims.every(e=>{
      const matches=view.materials.filter(m=>m.id===e.source)
      const m=matches[0], label=parsed.options.find(o=>o.id===e.optionId).label
      return matches.length===1 && sha(m.content)===m.sha256 && m.content.includes(e.summary) &&
        [label,e.metric,e.unit,e.definition].every(key=>key && e.summary.includes(key)) &&
        e.summary.match(/\d+(?:\.\d+)?/g)?.some(v=>Number(v)===e.value)
    })
    const rules=view.hardConstraints ?? []
    const hardConstraints=rules.map(c=>({id:c.id,label:c.label,description:JSON.stringify(c),mustSatisfy:true,source:'plan'}))
    let result=view, evaluation, material=claims.map(e=>e.metric)
    if (supported) {
      const evidence=claims.map(e=>({...e,verified:true,appliesToPlan:true}))
      const bundle={...parsed,evidence,hardConstraints,knownPreferences:[],planId:id,nodeId:'n2',goal:draft.goal,evidenceVersion:artifact.sha256}
      evaluation=await p.evaluateJudgment(bundle)
      const decision=outcomeToDecisionSpec(bundle,evaluation,view,'n2')
      result=send('system',{type:'updateEvidence',nodeId:'n2',decision,expectedPhase:'waiting_external',expectedRevision:view.revision,reason:evaluation.basis.summary})
    }
    const record=result.nodes[1].decisionRecord
    if (result.dispatchable.includes('n3')) {
      send('system',{type:'dispatch',nodeId:'n3',revision:result.revision})
      const pkt=coreDb.packet(id,'n3')
      await p.execute(pkt,{n2:pkt.inputs[0].answer})
    }
    const observed={name,from,feedback:feedbackText,initial:initial.hardConstraints??[],draft:draft.hardConstraints??[],saved:saved.hardConstraints??[],
      mapped:plan.hardConstraints??[],event:event.hardConstraints??[],view:rules,judge:judgeInput?.map(c=>JSON.parse(c.description))??null,
      validation:draft.validation.message,extraction,material,supported,kind:evaluation?.kind,excluded:evaluation?.excludedOptions,
      result:record?.outcome??result.nodes[1].phase, selected:record?.selectedOptionId??null,questions:result.cards.filter(c=>c.kind==='decision').length,
      conclusions:coreDb.show(id).nodes[2].runs.length,counts:p.counts()}
    emit(observed)
    for (const layer of ['draft','saved','mapped','event','view',...(supported?['judge']:[])]) assert.deepEqual(observed[layer],rules)
    if (checks && mutation) {
      assert.deepEqual(material,[])
      assert.equal(observed.questions,0)
      assert.equal(observed.conclusions,0)
      assert.equal(observed.result,'waiting_external')
      assert.equal(p.counts().judgmentCalls,0)
    } else if (checks) {
      const alias=sample==='alias-metrics'||sample.endsWith('-1')&&isLive
      const singleA=sample==='multi-fee-chart'&&!feedback
      const singleB=isLive||feedback==='取消月费上限'
      const selected=alias?null:singleB?'B':singleA?'A':null
      assert.deepEqual(rules,singleB?[time]:singleA?[fee]:[fee,time])
      assert.deepEqual(extraction.fields,rules)
      assert.deepEqual([...extraction.metricSchema.enum].sort(),['到账天数','月费'])
      assert.equal(extraction.definitions.length,2)
      assert.equal(observed.selected,selected)
      assert.equal(observed.questions,0)
      assert.equal(observed.conclusions,selected?1:0)
      assert.equal(observed.result,alias?'waiting_external':selected?'auto_resolved':'gap_blocked')
      if (alias) { assert.deepEqual(material,[]); assert.equal(p.counts().judgmentCalls,0) }
      if (!isLive && !complete && !feedback) assert.match(draft.validation.message,/补核/)
    }
  } finally {p.close();coreDb.close()}
}
async function delivery(edit) {
  const [sample]=fixture('u04-comparison')
  const raw=sample.modelOutput, first=sample.retainedDraft
  const goal=first.sourceGoal, feedback=sample.request.request.text
  const init={...raw,name:first.name,goal:first.goal,minutes:first.minutes,nodes:first.nodes.map(n=>({
    title:n.title,instruction:n.instruction,capability:n.capability,minutes:n.minutes,depends:n.dependsOn.map(id=>Number(id.slice(1))),
    choices:n.choices,policy:n.policy,why:n.why,gate:n.gate,purpose:n.purpose??'none',seconds:0,modelTier:n.modelTier,
  }))}
  const name=edit?'U04-edit':'U04-plan'
  const progress=db(name)
  let n=0
  const p=planner(async (_,s)=>s.properties.nodes?sim(edit&&!n++?init:raw):sim({text:'【模拟】交付文件'}),[],{file:join(tmp,name+'.db'),progress})
  try {
    const initial=await p.plan(edit?goal:raw.goal)
    const draft=edit?await p.revise(feedback):initial
    assert.deepEqual(draft.nodes.map(n=>n.dependsOn),[[],['n1'],['n2'],['n2']])
    assert.equal(p.counts().executionCount,0)
    const plan=toProgress(draft),id=plan.id
    p.confirm(draft)
    const send=(actor,command)=>progress.apply(id,randomUUID(),{actor,command}).view
    const view=()=>progress.show(id)
    const decide=(card,args)=>send('user',{type:'decide',cardId:card.id,version:card.version,...args})
    const initialCard=send('chief',{type:'create',plan}).cards[0]
    decide(initialCard,{approve:true})
    send('user',{type:'done',nodeId:'n1',version:1,note:'【模拟】已核对'})
    const manual=view().cards[0]
    assert.equal(manual.nodeId,'n2')
    decide(manual,{approve:true,note:'批准'})
    assert.deepEqual(view().dispatchable.sort(),['n3','n4'])
    async function run(nodeId) {
      send('system',{type:'dispatch',nodeId,revision:view().revision})
      const pkt=progress.packet(id,nodeId)
      const result=await p.execute(pkt,{n2:'批准'})
      send('worker',{type:'submit',nodeId,runId:pkt.runId,result:{summary:'【模拟】文件',artifacts:[{path:nodeId+'-'+pkt.version+'.txt',sha256:result.artifact.sha256}]}})
      send('system',{type:'verify',nodeId,runId:pkt.runId,ok:true,reason:'【模拟】核实'})
    }
    await run('n3');await run('n4')
    const firstSign=view().cards.find(c=>c.kind==='signoff')
    assert.deepEqual(firstSign.manifest.map(m=>m.nodeId).sort(),['n3','n4'])
    decide(firstSign,{approve:false,note:'【模拟】只改执行清单',targets:['n4']})
    assert.deepEqual(view().dispatchable,['n4'])
    await run('n4')
    const last=view().cards.find(c=>c.kind==='signoff')
    decide(last,{approve:true,previewed:last.manifest})
    assert.equal(view().stage,'signed')
    assert.deepEqual(view().nodes.slice(2).map(n=>n.runs.length),[1,2])
    emit({name,source:'offline_host_fixture_real_planner_core',recordedOrigin:sample.data,revision:draft.revision,deliverables:draft.deliverables,edges:draft.nodes.map(n=>n.dependsOn),
      before:firstSign.manifest,after:last.manifest,result:view().stage,runs:view().nodes.map(n=>n.runs.length),counts:p.counts()})
  } catch(e) {
    emit({name,error:e.message,counts:p.counts()})
    if (checks||e.message!=='存在未汇总分支') throw e
  } finally {p.close();progress.close()}
}
try {
  for (const s of ['multi-joined-goal','multi-joined-revision','multi-separate-control','multi-fee-chart','multi-remove-chart']) await research(s)
  for (const s of ['multi-joined-goal','multi-joined-revision']) await research(s,true)
  await research('multi-remove-chart',false,'取消月费上限')
  for (const s of ['original-metrics','alias-metrics','hermes-replay-0-0','hermes-replay-0-1','hermes-replay-1-0','hermes-replay-1-1']) await research(s)
  await delivery(true);await delivery(false)
  for (const key of ['wrong-source','wrong-unit','wrong-definition','wrong-value','wrong-quote']) {
    await research('multi-joined-goal',false,undefined,key)
  }
} finally {rmSync(tmp,{recursive:true,force:true})}
