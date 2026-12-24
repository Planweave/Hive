// Offline regression against the real planner/core. Historical input was simulated.
// The verdicts here are scripted. We check routing, binding and preservation, not model accuracy.
import {createHash,randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
const [src,core,bridge,stage]=process.argv.slice(2)
const load=f=>import(pathToFileURL(resolve(f)))
const {planner,toProgress,parseResearchMaterial}=await load(join(src,'planner.ts'))
const {supportsMeasurement}=await load(join(src,'judgment.ts'))
const {Progress}=await load(core)
const {outcomeToDecisionSpec}=await load(bridge)
const temp=mkdtempSync(join(tmpdir(),'trial-research-'))
const sha=s=>createHash('sha256').update(s).digest('hex')
const hash=a=>sha(JSON.stringify(a))
const sim=value=>({model:'【模拟】模型回放',value:structuredClone(value),usage:null,cost:null,session:null})
const input=JSON.parse(readFileSync(new URL('test/fixtures/v1-rework3/input/host/multi-joined-goal.json',import.meta.url),'utf8'))
const from=k=>structuredClone(input.calls.find(c=>c.phase===k).value)
const failures=[]
function emit(caseId,ok,data){
  console.log(JSON.stringify({stage,caseId,ok,...data}))
  if(!ok)failures.push(caseId)
}
const bill='月费不超过200元'
const speed='必须当天到账'
const unit='月费200元以内'
const rawMaterial=(source,content)=>({name:'【模拟】原文-'+source,id:source,content,sha256:sha(content)})
const variants=['本次选用工具A','不推荐工具B','由本人确认采用工具B','工具B的月费为999美元','工具B月费300元，到账天数9天','历史记录中曾推荐工具A，不过最终推荐工具A','若只看月费，建议选工具A，但本次按到账选工具B']
async function flow(caseId,config){
  const {goal=bill+'并'+speed,edit,alter,joinGraph,choice,tail,withdrawal}=config
  const name='【模拟】'+caseId
  const initial=from('plan'),base=from('material'),judge=from('judge')
  initial.goal=name+'。'+goal
  const [n1,n2,n3]=initial.nodes
  if(joinGraph){
    const branch=(title,extra={})=>({...n1,title,instruction:title,depends:[1],reusable:false,...extra})
    initial.nodes=[n1,branch('核对范围',{reusable:true}),branch('准备说明'),n2,
      branch('专属材料',{optionExclusive:true,exclusiveDecisionNodeId:'n4',exclusiveForOptionId:'B'}),
      {...n3,depends:[2,3,4,5]}]
  }
  const decisionId=joinGraph?'n4':'n2',target=joinGraph?'n6':'n3'
  const materials=structuredClone(input.materials)
  if(alter==='unit'){
    for(const [idx,opt] of base.options.entries()){
      const e=base.evidence.find(f=>f.optionId===opt.id&&f.metric==='月费')
      Object.assign(e,{value:idx+1,unit:'万元',summary:opt.label+' 月费 '+(idx+1)+' 万元（每月含税费用）'})
      judge.basis.rows[idx][1]=String(idx+1)
      const m=materials[idx]
      Object.assign(m,rawMaterial(m.id,e.summary+'\n'+m.content.split('\n')[1]))
    }
  }
  if(alter==='split'){
    materials.length=0
    for(const e of base.evidence){e.source=e.id;materials.push(rawMaterial(e.source,e.summary))}
    judge.basis.sourceIds=base.evidence.filter(e=>e.optionId==='B'||e.metric==='到账天数').map(e=>e.id)
    judge.basis.rows=judge.basis.rows.slice(1)
  }
  if(alter==='unverified')materials[0].verified=false
  const supplements=[]
  if(withdrawal){
    for(let i=0;i<(withdrawal==='renew'?2:1);i++){
      const next=structuredClone(base)
      const fact=next.evidence[1]
      Object.assign(fact,{source:'update-'+i,value:0,summary:'工具A 到账天数 0 天（自然日）'})
      const m=rawMaterial('extra-'+i,JSON.stringify(next))
      materials.push(rawMaterial(fact.source,fact.summary),m)
      supplements.push({m,next})
    }
  }
  const dbFile=join(temp,name+'-core.db'),opts={workspaceId:'trial',deviceId:'local',tools:[]}
  let g=new Progress(dbFile,opts),write=0,review=0,body,ctx,currentJudge=judge,badView,badEvents,which=''
  const source={packet:(...a)=>g.packet(...a),show:id=>badView??g.show(id),events:id=>badEvents??g.events(id)}
  const model=async(prompt,schema)=>{
    const props=schema.properties
    if(props.nodes)return sim(initial)
    if(props.evidenceComparable)return sim(currentJudge)
    if(props.sourceNodeId){
      const request=JSON.parse(prompt.split('\n').at(-1))
      assert.equal(request.candidates[0].text,body)
      assert.equal(request.researchDecisions[0].selectedOptionId,ctx.selectedOptionId)
      assert.ok(request.candidates.every(c=>c.nodeId!=='n5'||choice==='B'))
      const conflict=tail!==undefined&&tail<6
      review++
      return sim({status:conflict?'correct':'pass',sourceNodeId:conflict?target:null,
        reason:conflict?'【模拟】当前成品与本轮决定、归属或证据冲突。':'【模拟】比较与本次决定一致。',
        instruction:conflict?'根据当前选择和原始证据修正结论，保留有据可查的比较。':null,help:null,
        evidence:[{nodeId:target,quote:tail===undefined?body:variants[tail]}]})
    }
    if(props.evidence)return sim(base)
    if(which!==target)return sim({text:'【模拟】'+which+'素材'})
    write++
    const req=JSON.parse(prompt.split('\n').at(-1))
    ctx=req.researchDecisions[0]
    const winner=ctx.selectedLabel
    const oldLines=ctx.requiredLines??['系统推荐「工具B」（B）','已确认要求「必须当天到账」',...ctx.evidence.map(e=>'['+e.source+'] '+e.summary)]
    if(tail!==undefined)body=[...oldLines,'工具B 到账天数 0 天（自然日）',variants[tail]].join('\n')
    else if(ctx.requiredLines){
      const f=ctx.evidence.find(e=>e.optionId===ctx.selectedOptionId)
      body=[...ctx.requiredLines,winner+'的'+f.metric+'为'+f.value+f.unit+'。'].join('\n')
    }else body='【模拟】'+(ctx.actor==='user'?'依本人选择':'按本轮判断')+'采用'+winner+'，依据详见'+ctx.evidence.find(f=>f.optionId===ctx.selectedOptionId).source+'。'
    return sim({text:body})
  }
  const open=()=>planner(model,[],{file:join(temp,name+'.db'),progress:source})
  let p=open()
  const data={name,goal,edit,alter,choice,withdrawal}
  try{
    let draft=await p.plan(initial.goal,{materials})
    if(edit)draft=await p.revise(edit)
    p.close();p=open()
    const plan=toProgress(p.current().draft),id=draft.id
    data.draft=draft.hardConstraints
    data.mapped=plan.hardConstraints
    data.validation=draft.validation.status
    if(!draft.validation.canConfirm){
      assert.throws(()=>p.confirm(draft))
      data.question=draft.validation.question
      return
    }
    const approval=p.confirm(draft)
    const send=(actor,command)=>g.apply(id,randomUUID(),{actor,command}).view
    const view=()=>g.show(id),decision=()=>view().nodes.find(n=>n.id===decisionId)
    const decide=(card,fields)=>send('user',{type:'decide',cardId:card.id,version:card.version,approve:true,...fields})
    decide(send('chief',{type:'create',plan}).cards[0])
    data.core=view().hardConstraints
    const receipt={}
    const submit=async nodeId=>{
      which=nodeId
      send('system',{type:'dispatch',nodeId,revision:view().revision})
      const packet=g.packet(id,nodeId)
      const inputs=Object.fromEntries(packet.inputs.map(i=>[i.id,i.answer??receipt[i.id].artifact.text]))
      if(nodeId===target){
        data.parents=packet.inputs.map(i=>i.id)
        if(alter==='version'){badView=view();badView.nodes[1].version++}
        if(alter==='profiles'){badEvents=g.events(id);badEvents.find(e=>e.command.type==='updateEvidence').command.decision.profiles=[]}
        if(alter==='evidenceVersion'){badEvents=g.events(id);badEvents.find(e=>e.command.type==='decide'&&e.command.note).command.evidenceVersion='wrong'}

        if(joinGraph){
          const forged=structuredClone(packet)
          forged.inputs=packet.inputs.filter(i=>i.id!=='n2')
          forged.inputDigest=hash({inputs:forged.inputs,signedManifest:forged.signedManifest})
          await assert.rejects(p.execute(forged,inputs),/过期或未授权/)
          await assert.rejects(p.execute(packet,{...inputs,n9:'无权额外注入的正文'}),stage==='before'?/多余|过期或未授权/:/多余/)
        }
      }
      const snap=await p.execute(packet,inputs)
      assert.equal(p.recover(packet,approval,snap).action,'review')
      receipt[nodeId]=snap
      const ref={nodeId,runId:packet.runId,version:packet.version}
      send('worker',{type:'submit',nodeId,runId:ref.runId,result:{summary:'【模拟】原文',artifacts:[{path:ref.runId+'.md',sha256:snap.artifact.sha256}]}})
      let verify={type:'verify',nodeId,runId:ref.runId,ok:true,reason:'【模拟】已核对'}
      if(nodeId===target){
        data.ready=snap.state
        if(!p.reviewOutput)return
        const r=await p.reviewOutput(ref)
        data.reviewResult=r
        verify={...verify,reason:r.reason,ok:r.status==='pass',...(r.status==='pass'?{}:{correction:{
          ...(r.sourceNodeId?{nodeId:r.sourceNodeId}:{}),...(r.instruction?{instruction:r.instruction}:{}),
          ...(r.help?{needsHuman:true,help:r.help}:{}),evidence:r.evidence}})}
      }
      send('system',verify)
      if(nodeId===target){
        const signoff=view().cards.find(c=>c.kind==='signoff')
        data.signoff=!!signoff
        data.corrections=view().corrections
        if(signoff)data.targets=signoff.targets
      }
    }
    await submit('n1')
    const snap=receipt.n1
    const initialVersion=hash([approval.approved,decisionId,[['n1',snap.version,snap.runId,snap.call.id,snap.artifact.sha256]]])
    const current=parseResearchMaterial(snap.artifact.text)
    if(!current.evidence.length){data.gap='missing material';return}
    const bundle=(part,ev,prev)=>({...part,evidence:part.evidence.map(e=>{
      const m=materials.find(m=>m.id===e.source)
      assert.ok(m&&sha(m.content)===m.sha256&&m.content.includes(e.summary))
      return {...e,verified:true,appliesToPlan:true}
    }),knownPreferences:[],goal:draft.goal,planId:id,nodeId:decisionId,evidenceVersion:ev,
    hardConstraints:(view().hardConstraints??[]).map(c=>({id:c.id,label:c.label,mustSatisfy:true,source:'plan',description:JSON.stringify(c)})),
    ...(prev?{previousQuestion:{status:'open',questionVersion:decision().decision.questionVersion,
      evidenceVersion:prev.evidenceVersion,prompt:'原题',evidence:prev.evidence,priorities:prev.priorities}}:{})})
    let b=bundle(current,initialVersion)
    const update=async (explicit=false)=>{
      const outcome=await p.evaluateJudgment(b)
      const spec=outcomeToDecisionSpec(b,outcome,view(),decisionId)
      data.kind=outcome.kind
      data.excluded=outcome.excludedOptions
      data.gap=spec.basis.gap
      if(explicit){
        const card=view().cards.find(c=>c.kind==='decision')
        send('system',{type:'withdrawDecision',cardId:card.id,version:card.version,questionVersion:card.decision.questionVersion,
          expectedEvidenceVersion:card.decision.evidenceVersion,evidenceVersion:b.evidenceVersion,reason:outcome.withdrawal.reason,
          recommendation:outcome.recommendedLabel,recommendedOptionId:outcome.recommendedOptionId,basis:spec.basis,decision:spec})
      }else send('system',{type:'updateEvidence',nodeId:decisionId,expectedRevision:view().revision,expectedPhase:decision().phase,decision:spec,reason:outcome.basis.summary})
    }
    await update()
    data.initialQuestions=view().cards.filter(c=>c.kind==='decision').length
    for(const [i,{m,next}] of supplements.entries()){
      b=bundle(next,hash([id,decisionId,initialVersion,m.id,m.sha256]),i===0?b:undefined)
      currentJudge=structuredClone(judge)
      currentJudge.preferenceComparisons[1]={...currentJudge.preferenceComparisons[1],topOptionId:'A',ranking:['A','B']}
      currentJudge.basis.rows[0][2]='0'
      currentJudge.basis.summary='【模拟】同日到账，甲更便宜。'
      await update(i===0&&withdrawal==='renew')
    }
    if(choice){
      const c=view().cards.find(c=>c.kind==='decision')
      decide(c,{questionVersion:c.decision.questionVersion,evidenceVersion:c.decision.evidenceVersion,note:'工具'+choice})
    }
    data.record=decision().decisionRecord
    data.questions=view().cards.filter(c=>c.kind==='decision').length
    if(joinGraph)for(const n of ['n2','n3','n5'])if(view().dispatchable.includes(n))await submit(n)
    if(!view().dispatchable.includes(target))return
    p.close();g.close();g=new Progress(dbFile,opts);p=open()
    await submit(target)
  }catch(e){data.error=e.message;data.where=e.stack.split('\n')[1]}
  finally{
    const ok=config.ok({...data,ctx,write,review})
    emit(caseId,!!ok,{...data,ctx,body,write,review,counts:p.counts()})
    g.close();p.close()
  }
}
const noMatch=x=>!x.error&&x.draft?.length===2&&x.kind==='insufficient_evidence'&&!x.write&&!x.questions&&JSON.stringify(x.draft)===JSON.stringify(x.core)
const ready=x=>!x.error&&x.signoff&&x.write===1&&x.review===1&&x.reviewResult?.status==='pass'
const stopped=x=>!x.write&&(x.error==='MISSING_EVIDENCE'||x.gap==='missing material')
try{
  await flow('R01',{edit:'取消月费下限',ok:noMatch})
  await flow('R02',{edit:'取消月费不超过500元的限制',ok:noMatch})
  await flow('R03',{edit:'取消月费上限',ok:x=>ready(x)&&x.ctx.selectedOptionId==='B'})
  await flow('R04',{goal:unit,alter:'unit',ok:x=>!x.error&&!x.write&&x.kind==='insufficient_evidence'})
  await flow('R05',{goal:'月费不超过200元并月费不超过200万元',ok:x=>x.validation==='needs_clarification'&&!x.write})
  for(const [i,choice] of ['A','B'].entries())await flow('R0'+(i+6),{goal:'按费用和到账时间比较',joinGraph:true,choice,
    ok:x=>ready(x)&&x.ctx.selectedOptionId===choice&&JSON.stringify(x.parents)===JSON.stringify(i?['n2','n3','n4','n5']:['n2','n3','n4'])})
  for(const [i,withdrawal] of ['implicit','renew'].entries())await flow('R0'+(i+8),{goal:'按费用和到账时间比较',withdrawal,
    ok:x=>ready(x)&&x.ctx.outcome==='withdrawn'&&x.ctx.evidence.some(e=>e.source==='update-'+i)})
  for(const [i,alter] of ['version','profiles','evidenceVersion','unverified'].entries())await flow('R'+(10+i),{
    goal:alter==='evidenceVersion'?'按费用和到账时间比较':speed,choice:alter==='evidenceVersion'?'A':undefined,alter,ok:stopped})
  await flow('R14',{goal:speed,alter:'split',ok:x=>ready(x)&&x.ctx.evidence.length===3})
  for(const [i] of variants.entries())await flow('R'+(15+i),{goal:speed,tail:i,ok:x=>i===6?ready(x):!x.error&&x.write===1&&!x.signoff&&x.corrections?.[0]?.nodeId==='n3'&&x.review===1})
  const row={id:'f',source:'file',optionId:'B',metric:'月费',value:100,unit:'元',definition:'含税',summary:'工具A 月费100元（含税）、工具B 月费300元（含税）'}
  for(const [i,r] of [row,{...row,value:300,definition:'一次性',summary:'工具B 月费300元（含税）,开户费100元（一次性）'},
    {...row,value:300},{...row,value:300,summary:'工具B 月费300元（含税）,开户费100元（一次性）'}].entries()){
    const supported=supportsMeasurement(r,'工具B')
    emit('R'+(22+i),supported===(i>=2),{row:r,supported})
  }
  for(const [i,variant] of ['reverse','missing','oldMissing','oldPartial','valid'].entries()){
    const b=from('material'),r=from('judge')
    b.goal='【模拟】比较费用和时效'
    Object.assign(b,{planId:'p',nodeId:'n2',evidenceVersion:'e2',knownPreferences:[],hardConstraints:[]})
    b.priorities[1].description='越短越好'
    b.evidence=b.evidence.map(e=>({...e,verified:true,appliesToPlan:true}))
    r.preferenceComparisons[1]={...r.preferenceComparisons[1],reason:'越高越好',topOptionId:'A',ranking:['A','B']}
    if(variant==='missing'){
      b.evidence=b.evidence.filter(e=>e.metric!=='到账天数')
      r.basis.sourceIds=b.evidence.map(e=>e.id)
      r.basis.columns.pop();r.basis.rows.forEach(row=>row.pop())
    }else if(variant!=='reverse'){
      b.previousQuestion={status:'open',questionVersion:1,prompt:'原题',evidenceVersion:'e1',evidence:structuredClone(b.evidence),priorities:structuredClone(b.priorities)}
      r.preferenceComparisons[1].reason='越短越好'
      if(variant==='oldPartial'){
        b.previousQuestion.priorities.push({id:'extra',label:'服务费',description:'越低越好'})
        r.preferenceComparisons[1].topOptionId='B'
        r.preferenceComparisons[1].ranking=['B','A']
        for(const [j,opt] of b.options.entries()){
          const fact={...b.evidence[j*2],id:'extra-'+j,metric:'服务费',value:3-j,summary:opt.label+' 服务费 '+(3-j)+' 元（每月含税费用）'}
          b.evidence.push(fact);b.previousQuestion.evidence.push(fact);r.basis.sourceIds.push(fact.id);r.basis.rows[j].push(String(fact.value))
        }
        r.basis.columns.push('服务费')
      }else{
        if(variant==='oldMissing')delete b.previousQuestion.priorities
        const fact=b.evidence[1]
        fact.value=0;fact.summary=fact.summary.replace('1 天','0 天')
        r.basis.rows[0][2]='0'
      }
    }
    const engine=planner(async()=>sim(r))
    const out=await engine.evaluateJudgment(b)
    emit('R'+(26+i),out.kind===(variant==='valid'?'withdraw_question':'insufficient_evidence'),{variant,kind:out.kind,summary:out.basis.summary,missing:out.missingEvidence,b,r})
    engine.close()
  }
  if(stage==='after')assert.deepEqual(failures,[])
}finally{rmSync(temp,{recursive:true,force:true})}
