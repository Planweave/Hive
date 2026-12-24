// 【模拟】Frozen host provider values plus explicit new metadata and adversarial controls.
import {createHash,randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'
import {readFileSync,mkdtempSync,rmSync} from 'node:fs'
import {resolve,join} from 'node:path'
import {tmpdir} from 'node:os'
import {pathToFileURL} from 'node:url'
const [dir,core,bridge,stage]=process.argv.slice(2)
const load=f=>import(pathToFileURL(resolve(f)))
const {planner,toProgress,parseResearchMaterial}=await load(join(dir,'planner.ts'))
const {Progress}=await load(core)
const {outcomeToDecisionSpec}=await load(bridge)
const read=n=>JSON.parse(readFileSync(new URL('test/fixtures/hive-trial-combined/input/'+n+'.json',import.meta.url)))
const hash=s=>createHash('sha256').update(s).digest('hex')
const digest=o=>hash(JSON.stringify(o))
const ref=({id,sha256})=>({id,sha256})
const sim=value=>({value:structuredClone(value),model:'【模拟】离线',usage:{tokens:3},session:null,cost:0.25})
const tmp=mkdtempSync(join(tmpdir(),'material-flow-')),fails=[]
function record(out,ok){
  out.ok=!!ok
  if(!out.ok)fails.push(out.name)
  console.log(JSON.stringify(out))
}
function setup(name,model,external=[]){
  const opt={workspaceId:'mock',deviceId:'local',tools:external.map(id=>({id,tags:[]}))}
  let g,p,id,approval
  const reopen=()=>{g?.close();p?.close();g=new Progress(join(tmp,name+'.db'),opt);p=planner(model,external,{file:join(tmp,name+'-p.db'),progress:g})}
  reopen()
  const view=()=>g.show(id)
  const apply=(actor,command)=>g.apply(id,randomUUID(),{actor,command}).view
  const decide=(c,fields={})=>apply('user',{type:'decide',approve:true,cardId:c.id,version:c.version,...fields})
  const confirm=d=>{id=d.id;approval=p.confirm(d);return decide(apply('chief',{type:'create',plan:toProgress(d)}).cards[0])}
  const dispatch=nodeId=>{apply('system',{type:'dispatch',nodeId,revision:view().revision});return g.packet(id,nodeId)}
  const verify=(pkt,review)=>{
    const ok=!review||review.status==='pass'
    return apply('system',{type:'verify',nodeId:pkt.nodeId,runId:pkt.runId,ok,reason:review?.reason??'【模拟】已核对',
      ...(ok?{}:{correction:{needsHuman:true,help:review.help??'请核对原文'}})})
  }
  const submit=(pkt,text)=>apply('worker',{type:'submit',nodeId:pkt.nodeId,runId:pkt.runId,result:{summary:'【模拟】提交',artifacts:[{path:pkt.runId+'.txt',sha256:hash(text)}]}})
  const composed=async(pkt,inputs={})=>{const s=await p.execute(pkt,inputs);submit(pkt,s.artifact.text);return s}
  const review=async({nodeId,runId,version})=>{reopen();return p.reviewOutput({nodeId,runId,version})}
  return{get p(){return p},get id(){return id},get approval(){return approval},get g(){return g},view,apply,reopen,decide,confirm,dispatch,submit,verify,composed,review,close(){p.close();g.close()}}
}
async function plain(name,fixture,mode='recorded'){
  const f=read('plain-before-'+fixture),orig=f.materials?.[0],out={name,stage,fixture,mode,source:'【模拟】宿主原题、原件与离线提供方'}
  const initial=f.calls[0].value
  if(mode==='explicit')initial.nodes[0].materialRefs=[ref(orig)]
  const good='【模拟】夜场入场请带上纸券云雀 6138，前往第七展厅。'
  const body=good+(mode==='appended'?'另请凭 8945 入场。':'')
  let context,claim
  const model=async(prompt,schema)=>{
    const props=schema.properties,input=JSON.parse(prompt.split('\n').at(-1))
    if(props.nodes){out.planLeaked=orig?prompt.includes(orig.content):false;return sim(initial)}
    if(props.sourceNodeId){
      out.reviewSeen=orig?prompt.includes(orig.content):false
      out.effective=input.candidates.map(c=>[c.nodeId,c.canCorrect])
      const c=input.candidates[0]
      const evidence={nodeId:c.nodeId,quote:c.text}
      if(orig&&['recorded','explicit'].includes(mode)&&fixture!=='upload')return sim(f.calls.find(c=>c.phase==='review').value)
      if(orig)Object.assign(evidence,{quote:good,sourceId:orig.id,sourceQuote:orig.content,anchors:['纸券云雀','6138','第七展厅']})
      return sim({status:'pass',reason:'【模拟】检查意见',instruction:null,help:null,sourceNodeId:null,evidence:[evidence]})
    }
    context=input
    out.executionSeen=orig?prompt.includes(orig.content):false
    if(fixture==='tool')return sim(f.calls.filter(c=>c.phase==='compose')[Object.keys(input.inputs).length?1:0].value)
    if(fixture==='upload'&&out.executionSeen)return sim({text:body})
    if(fixture==='poem')return sim({text:'【模拟】风起在今天，云来在明天。'})
    return sim(f.calls.find(c=>c.phase==='compose').value)
  }
  const s=setup(name,model,fixture==='tool'?['verify.review']:[])
  try{
    const draft=await s.p.plan(f.goal,{materials:f.materials})
    out.validation=draft.validation.status
    out.refs=draft.nodes[0].materialRefs
    if(draft.validation.canConfirm){
      const v=s.confirm(draft)
      out.scopeDigest=v.confirmation.scopeDigest
      const pkt=s.dispatch('n1')
      out.packet=pkt
      const a=await s.composed(pkt)
      claim=await s.review(pkt);s.verify(pkt,claim)
      if(fixture==='tool'){
        const tool=s.dispatch('n2')
        const receipt=JSON.parse(f.tool)
        Object.assign(receipt,{runId:tool.runId,approvalCardId:tool.approvalCardId,packetHash:digest(tool)})
        Object.assign(receipt.subject,{runId:a.runId,path:a.runId+'.txt',sha256:a.artifact.sha256})
        if(mode==='forged-tool')receipt.subject.sha256='0'.repeat(64)
        const text=JSON.stringify(receipt)
        s.submit(tool,text);s.verify(tool)
        const packet=s.dispatch('n3')
        await s.composed(packet,{n1:a.artifact.text,n2:text})
        claim=await s.review(packet)
        s.verify(packet,claim)
      }
      out.review=claim.status;out.hasCard=s.view().cards.some(c=>c.kind==='signoff')
      out.compose=context
    }
  }catch(e){out.error=e.message;out.where=e.stack.split('\n').slice(1,3)}
  finally{
    out.counts=s.p.counts();s.close()
    const stop=['unverified','false-pass','short','missing-year'].includes(fixture)||['appended','forged-tool'].includes(mode)
    const ok=!out.error&&!out.planLeaked&&(stop?!out.hasCard&&(fixture==='unverified'?!out.executionSeen:out.review==='needs_human'):
      out.hasCard&&(!orig||out.executionSeen&&out.reviewSeen))
    record(out,ok)
  }
}
async function route(name,fixture){
  const f=read('conflict-before-'+fixture),raw=f.calls[0].value
  raw.goal=f.goal
  raw.nodes=f.nodes.map(({id,dependsOn,kind,type,status,executor,...n})=>({...n,depends:dependsOn.map(k=>+k.slice(1)),
    materialRefs:id==='n2'?[ref(f.materials[0])]:id==='n3'?[ref(f.materials[1])]:[]}))
  const out={name,stage,fixture,source:'【模拟】冲突报价，宿主原始材料与判断值，新增可见逐步绑定',samples:[]}
  let i=0,obs
  const model=async(prompt,schema)=>{
    const props=schema.properties,ctx=JSON.parse(prompt.split('\n').at(-1))
    if(props.nodes)return sim(raw)
    if(props.sourceNodeId){
      obs.checked=ctx.researchDecisions[0].evidence.map(e=>e.source)
      const c=ctx.candidates[0]
      return sim({status:'pass',sourceNodeId:null,reason:'【模拟】检查通过',instruction:null,help:null,evidence:[{nodeId:c.nodeId,quote:c.text}]})
    }
    if(props.evidenceComparable)return sim(f.calls[2+2*i].value)
    if(props.evidence){
      obs.sources=ctx.sources.map(s=>s.source)
      obs.answer=ctx.inputs?.n1
      return sim(f.calls[1+2*i].value)
    }
    const d=ctx.researchDecisions[0]
    obs.written=d.evidence.map(e=>e.source)
    return sim({text:'【模拟】'+d.selectedLabel+'，依据'+d.evidence[0].source+'。'})
  }
  const s=setup(name,model)
  try{
    const d=await s.p.plan(f.goal,{materials:f.materials})
    out.validation=d.validation
    const view=s.confirm(d)
    out.refs=view.nodes.map(n=>n.materialRefs)
    for(const choice of f.wrong?[f.start]:[f.start,f.start==='甲'?'乙':'甲']){
      obs={choice};out.samples.push(obs)
      if(i){
        const command={nodeId:'n1',revision:s.view().revision,action:'restart'}
        const prev=s.g.previewCorrection(s.id,command)
        assert.ok(prev.allowed)
        const branch=s.apply('user',{type:'correctBranch',...command})
        assert.equal(branch.cards.some(c=>c.kind==='signoff'),false)
        s.reopen()
      }
      const c=s.view().cards.find(c=>c.kind==='decision'&&c.nodeId==='n1')
      s.decide(c,{note:choice})
      const selected=choice==='甲'?'n2':'n3'
      const pkt=s.dispatch(selected)
      obs.packet=pkt;obs.active=s.view().nodes[3].researchEvidenceNodeIds
      const r=await s.composed(pkt,{n1:choice});s.verify(pkt)
      const data=parseResearchMaterial(r.artifact.text)
      obs.claims=data.evidence.map(e=>e.source)
      if(!data.evidence.length){obs.phase=s.view().nodes[3].phase;break}
      const v=s.view(),b={...data,evidence:data.evidence.map(e=>{
        const m=d.materials.find(m=>m.id===e.source)
        assert.ok(m&&hash(m.content)===m.sha256&&m.content.includes(e.summary))
        return {...e,verified:true,appliesToPlan:true}
      }),goal:d.goal,planId:s.id,nodeId:'n4',evidenceVersion:digest([s.approval.approved,'n4',[[selected,r.version,r.runId,r.call.id,r.artifact.sha256]]]),
      knownPreferences:[],hardConstraints:v.hardConstraints.map(c=>({id:c.id,label:c.label,mustSatisfy:true,source:'plan',description:JSON.stringify(c)}))}
      const result=await s.p.evaluateJudgment(b)
      const decision=outcomeToDecisionSpec(b,result,v,'n4')
      const after=s.apply('system',{type:'updateEvidence',nodeId:'n4',decision,expectedPhase:'waiting_external',expectedRevision:v.revision})
      obs.recommendation=after.nodes[3].decisionRecord?.selectedOptionId
      obs.version=b.evidenceVersion
      s.reopen()
      const target=s.dispatch('n5')
      obs.inputs=target.inputs.map(n=>n.id)
      await s.composed(target,{[selected]:r.artifact.text,n4:s.view().nodes[3].answer})
      const review=await s.review(target)
      s.verify(target,review)
      obs.status=review.status;obs.card=s.view().cards.some(c=>c.kind==='signoff')
      i++
    }
  }catch(e){out.error=e.message;out.where=e.stack.split('\n').slice(1,3)}
  finally{
    out.counts=s.p.counts();s.close()
    const ok=!out.error&&out.samples.length===(f.wrong?1:2)&&out.samples.every(x=>{
      const east=x.choice==='甲',id=east?'east-quote':'west-quote'
      return x.answer===x.choice&&x.sources?.length===1&&x.sources[0]===id&&(f.wrong?
        !x.claims.length&&!out.counts.judgmentCalls&&x.phase==='waiting_external':
        x.card&&x.recommendation===(east?'B':'A')&&x.written?.every(m=>m===id)&&x.checked?.every(m=>m===id))
    })
    record(out,ok)
  }
}
try{
  for(const name of ['plain','poem','tool','upload','false-pass','short','missing-year','unverified'])await plain(name,name)
  await plain('append-after-citation','upload','appended')
  await plain('tool-wrong-source','tool','forged-tool')
  for(const name of ['east','west','wrong-east','wrong-west'])await route(name,name)
  if(stage==='after')assert.deepEqual(fails,[])
}finally{rmSync(tmp,{recursive:true,force:true})}
