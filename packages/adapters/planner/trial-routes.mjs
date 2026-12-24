// 【模拟】A human source selector followed by a separately evaluated decision.
// Exercise both active parents and a real fork of the selected source.
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {createHash,randomUUID} from 'node:crypto'
import {tmpdir} from 'node:os'
import {resolve,join} from 'node:path'
import {pathToFileURL} from 'node:url'
const [folder,core,bridge,phase]=process.argv.slice(2)
const load=fn=>import(pathToFileURL(resolve(fn)))
const {planner,toProgress,parseResearchMaterial}=await load(join(folder,'planner.ts'))
const {Progress}=await load(core)
const {outcomeToDecisionSpec}=await load(bridge)
const hash=data=>createHash('sha256').update(JSON.stringify(data)).digest('hex')
const sample=JSON.parse(readFileSync(new URL('test/fixtures/v1-rework3/input/host/multi-joined-goal.json',import.meta.url),'utf8'))
const clip=phase=>structuredClone(sample.calls.find(c=>c.phase===phase).value)
const root=mkdtempSync(join(tmpdir(),'hive-routes-'))
const sim=value=>({model:'【模拟】分支测试',session:null,cost:null,usage:null,value})
const results=[]
async function run(name,choice,manual=false){
  const source=choice==='甲'?'n2':'n3',omitted=source==='n2'?'n3':'n2'
  const raw=clip('plan'),[material,human,finish]=raw.nodes
  raw.goal='【模拟】请我选择材料处理路线，再按实测时效和费用比较，必须当天到账'
  raw.name='【模拟】按选择的路线核实和撰写'
  const prep=attr=>({...material,reusable:false,title:'素材'+attr,instruction:'核对'+attr,depends:[1],
    optionExclusive:true,exclusiveForOptionId:attr,exclusiveDecisionNodeId:'n1'})
  raw.nodes=[{...human,instruction:'由我决定处理路线',choices:['甲','乙'],depends:[],researchEvidenceNodeIds:[],requireUserDecision:true},
    prep('甲'),prep('乙'),{...human,depends:[2,3],researchEvidenceNodeIds:['n2','n3']},{...finish,depends:[2,3,4]}]
  let g,p,id,attempt=0,reviewCalls=0
  const file=join(root,name+'.db')
  const detail={name,choice,manual,source,omitted,rounds:[]}
  const model=async(prompt,schema)=>{
    const props=schema.properties
    if(props.nodes)return sim(raw)
    if(props.evidenceComparable)return sim(clip('judge'))
    if(props.evidence&&!props.sourceNodeId)return sim(clip('material'))
    const req=JSON.parse(prompt.split('\n').at(-1))
    assert.equal(req.researchDecisions[0].selectedOptionId,'B')
    if(props.sourceNodeId){
      reviewCalls++
      const root=req.candidates.find(n=>n.nodeId==='n5')
      const parent=req.candidates.find(n=>n.nodeId===source)
      assert.ok(parent&&!req.candidates.some(n=>n.nodeId===omitted))
      const fix=!manual&&attempt===1
      return sim({status:fix?'correct':'pass',sourceNodeId:fix?source:null,reason:fix?'【模拟】上游还须核对原始单位。':'【模拟】核对通过。',
        instruction:fix?'【模拟】核实单位后重新提取。':null,help:null,
        evidence:[fix?{nodeId:source,quote:parent.text.slice(0,48)}:{nodeId:'n5',quote:root.text}]})
    }
    assert.deepEqual(Object.keys(req.inputs),['n4'])
    return sim({text:'【模拟】按已核实的当天到账门槛，推荐工具B。'})
  }
  const open=()=>{
    p?.close();g?.close()
    g=new Progress(join(root,name+'-core.db'),{workspaceId:'trial',deviceId:'local',tools:[]})
    p=planner(model,[],{file,progress:g})
  }
  const show=()=>g.show(id),node=k=>show().nodes.find(n=>n.id===k)
  const send=(actor,command)=>g.apply(id,randomUUID(),{actor,command}).view
  const decide=(card,extra={})=>send('user',{type:'decide',cardId:card.id,version:card.version,approve:true,...extra})
  const dispatch=nodeId=>{send('system',{type:'dispatch',nodeId,revision:show().revision});return g.packet(id,nodeId)}
  const submit=r=>send('worker',{type:'submit',nodeId:r.nodeId,runId:r.runId,
    result:{summary:'【模拟】提交',artifacts:[{path:r.runId+'.md',sha256:r.artifact.sha256}]}})
  try{
    open()
    const d=await p.plan(raw.goal,{materials:sample.materials}),approval=p.confirm(d)
    id=d.id
    const active=decide(send('chief',{type:'create',plan:toProgress(d)}).cards[0])
    const user=active.cards.find(c=>c.kind==='decision')
    assert.equal(user.nodeId,'n1')
    assert.equal(p.counts().judgmentCalls,0)
    assert.equal(p.counts().executionCount,0)
    decide(user,{note:choice})
    let expectedApproval=node(source).approvalCardId
    for(attempt=1;attempt<=2;attempt++){
      const prev=show(),round={attempt,effective:node('n4').researchEvidenceNodeIds,dispatchable:prev.dispatchable}
      detail.rounds.push(round)
      assert.deepEqual(prev.dispatchable,[source])
      assert.deepEqual(round.effective,[source])
      const pkt=dispatch(source)
      assert.equal(pkt.approvalCardId,expectedApproval)
      assert.deepEqual(pkt.inputs.map(i=>i.id),['n1'])
      assert.equal(pkt.inputs[0].answer,choice)
      const ref=await p.execute(pkt,{n1:choice})
      submit(ref)
      const verified=send('system',{type:'verify',nodeId:source,runId:ref.runId,ok:true,reason:'【模拟】核实'})
      const ev=hash([approval.approved,'n4',[[source,ref.version,ref.runId,ref.call.id,ref.artifact.sha256]]])
      const part=parseResearchMaterial(ref.artifact.text)
      const b={...part,evidence:part.evidence.map(e=>{
        const m=d.materials.find(m=>m.id===e.source)
        assert.ok(m.content.includes(e.summary))
        assert.equal(m.sha256,createHash('sha256').update(m.content).digest('hex'))
        return {...e,verified:true,appliesToPlan:true}
      }),goal:d.goal,planId:id,nodeId:'n4',knownPreferences:[],evidenceVersion:ev,
        hardConstraints:verified.hardConstraints.map(c=>({id:c.id,label:c.label,mustSatisfy:true,source:'plan',description:JSON.stringify(c)}))}
      const out=await p.evaluateJudgment(b)
      const spec=outcomeToDecisionSpec(b,out,verified,'n4')
      send('system',{type:'updateEvidence',nodeId:'n4',expectedPhase:'waiting_external',expectedRevision:verified.revision,decision:spec})
      open()
      const packet=dispatch('n5')
      Object.assign(round,{version:packet.version,sourceVersion:ref.version,evidenceVersion:ev,
        sourceRunId:ref.runId,approvalCardId:pkt.approvalCardId,deliveryApproval:packet.approvalCardId,branchId:node('n5').branchId,
        instruction:pkt.instruction,inputs:packet.inputs.map(i=>i.id)})
      assert.equal(packet.approvalCardId,expectedApproval)
      assert.deepEqual(round.inputs,[source,'n4'])
      assert.equal(node(omitted).runs.length,0)
      const ready=await p.execute(packet,{[source]:ref.artifact.text,n4:node('n4').answer})
      submit(ready)
      const identity={nodeId:'n5',runId:ready.runId,version:ready.version}
      const result=await p.reviewOutput(identity)
      round.checked=result
      assert.equal(result.status,manual||attempt===2?'pass':'correct')
      const review=send('system',{type:'verify',nodeId:'n5',runId:ready.runId,reason:result.reason,ok:result.status==='pass',
        ...(result.status==='pass'?{}:{correction:{nodeId:source,instruction:result.instruction,evidence:result.evidence}})})
      if(attempt===1){
        if(manual){
          assert.ok(review.cards.find(c=>c.kind==='signoff'))
          const cmd={nodeId:source,revision:review.revision,action:'revise',instruction:'【模拟】换个顺序，保持原文单位。'}
          const preview=g.previewCorrection(id,cmd)
          assert.ok(preview.allowed)
          const changed=send('user',{type:'correctBranch',...cmd})
          expectedApproval=changed.corrections.at(-1).id
          assert.equal(changed.cards.filter(c=>c.kind==='signoff').length,0)
        }
        assert.equal(show().corrections.at(-1).status,'applied')
        assert.equal(show().corrections.at(-1).attempt,manual?0:1)
        assert.equal(node(source).version,2)
        assert.equal(node('n1').version,1)
        assert.equal(node('n1').answer,choice)
        await assert.rejects(p.reviewOutput(identity),/STALE_REVIEW/)
        open()
      }else{
        assert.ok(review.cards.some(c=>c.kind==='signoff'&&c.targets.includes('n5')))
        assert.notEqual(detail.rounds[0].evidenceVersion,ev)
        assert.equal(reviewCalls,2)
        assert.equal(p.counts().executionCount,4)
      }
    }
    detail.ok=true
  }catch(e){detail.ok=false;detail.error=e.message;detail.where=e.stack.split('\n').slice(1,4)}
  finally{detail.counts=p?.counts();results.push(detail);console.log(JSON.stringify(detail));p?.close();g?.close()}
}
try{
  await run('A01','甲')
  await run('A02','乙',true)
  if(phase==='after')assert.ok(results.every(r=>r.ok))
}finally{rmSync(root,{recursive:true,force:true})}
