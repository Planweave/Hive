/** 【模拟】计划、证据和回执。真实核心、SQLite 事务、重放及重启。 */
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect } from 'vitest'
import {
  Progress, replay, project, auditMerge, copyReplanSeed, extractVerifiableHistory,
  type MaterialRef, type DraftMaterial,
  type NodeInput, type PlanInput, type Request, type DecisionSpec, type Card,
  type RecoverySnapshot, type CorrectionInput, type CorrectionProposal,
} from '../src/progress/index.js'

type SystemCommand = Extract<Request, {actor:'system'}>['command']
type UserCommand = Extract<Request, {actor:'user'}>['command']
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const node = (id: string, dependsOn: string[] = [], extra: Partial<NodeInput> = {}): NodeInput => ({
  id, title: '【模拟】' + id, dependsOn, why: '【模拟】准备内容', gate: '【模拟】核对依据',
  policy: '交付', kind: 'ai', minutes: 2, ...(!(extra.kind && extra.kind !== 'ai') && {purpose:'material' as const}), ...extra,
})
const product = (id = 'draft', deps: string[] = []) => node(id, deps, {purpose:'deliverable'})
const plan = (nodes: NodeInput[], extra: Partial<PlanInput> = {}): PlanInput => ({
  id: 'p', ruleVersion: 'hive-v1', name: '【模拟】双人朗读', mode: 'delivery', origin:'new',
  goal: '【模拟】写一篇双人朗读的童话', success: '【模拟】可排练的全文', nodes, ...extra,
})
const result = (key: string) => ({summary: '【模拟】' + key, artifacts:[{path:'sim/' + key + '.md',sha256:sha(key)}]})
const approve = (c: Card, extra: Partial<Extract<UserCommand,{type:'decide'}>> = {}): UserCommand =>
  ({type:'decide', approve:true, cardId:c.id, version:c.version, ...extra})
const spec = (ev='1', winner?:string): DecisionSpec => ({
  scope:'plan', prompt:'【模拟】比较两个方案', questionVersion:1, evidenceVersion:ev, allowFreeReply:true,
  options:['A','B'].map((id,i)=>({id,label:'【模拟】'+id,note:id, preferenceDimension:i?'speed':'cost', metrics:{days:i+1},
    ranks:winner ? {cost:id===winner?1:2,speed:id===winner?1:2} : {cost:i+1,speed:2-i}})),
  basis:{summary:'【模拟】已核对 '+ev,columns:['方案'],rows:[['A'],['B']],sources:['【模拟】记录 '+ev]},
})
const decision = () => node('choice', [], {kind:'decision',decision:spec()})
function rig(path:string, trace:Record<string,unknown>) {
  const options = {workspaceId:'simulation',deviceId:'dev1',requireRecoverySnapshots:true, now:()=> '2026-12-23T09:00:00Z',
    tools:[{id:'opaque',tags:['purchase']},{id:'verify.review',tags:[]},{id:'send',tags:['external_write']}]}
  let db = new Progress(path, options)
  const events = () => db.events('p')
  const view = () => db.show('p')
  const card = (kind:Card['kind']) => view().cards.find(c=>c.kind===kind)!
  const get = (id:string) => view().nodes.find(n=>n.id===id)!
  let seq=0
  const calls:unknown[]=[]
  trace.calls=calls
  function apply(request:Request, key='req-'+ ++seq, snaps?:RecoverySnapshot[], writer=db) {
    const input=structuredClone({key,request,snaps})
    try {
      const r=writer.apply('p',key,request,snaps && {recoverySnapshots:snaps})
      calls.push({...input,eventId:r.eventId, duplicate:r.duplicate})
      return r
    } catch(e) {
      calls.push({...input,error:(e as Error).message})
      throw e
    }
  }
  const system=(command:SystemCommand,key?:string)=>apply({actor:'system',command},key)
  const user=(command:UserCommand,key?:string,snaps?:RecoverySnapshot[])=>apply({actor:'user',command},key,snaps)
  const create=(p:PlanInput)=>apply({actor:'chief',command:{type:'create',plan:p}})
  const start=(p:PlanInput)=>{create(p); user(approve(card('plan')))}
  const dispatch=(nodeId:string)=>system({type:'dispatch',nodeId,revision:view().revision}).eventId
  const submit=(nodeId:string,runId=dispatch(nodeId))=>{
    apply({actor:'worker',command:{type:'submit',nodeId,runId,result:result(nodeId+'-'+runId)}})
    return runId
  }
  const finish=(nodeId:string,runId=submit(nodeId))=>system({type:'verify',nodeId,runId,ok:true,reason:'【模拟】通过'})
  const reject=(nodeId:string,correction?:CorrectionProposal,runId=submit(nodeId),key?:string)=>
    system({type:'verify',nodeId,runId,ok:false,reason:'【模拟】未回应开头',...(correction && {correction})},key)
  const sign=(c=card('signoff'))=>user(approve(c,{previewed:c.manifest!}))
  const update=(d:DecisionSpec)=>system({type:'updateEvidence',nodeId:'choice',decision:d,
    expectedPhase:get('choice').phase,expectedRevision:view().revision})
  const answer=(c=card('decision'))=>user(approve(c,{note:'A',questionVersion:c.decision!.questionVersion,evidenceVersion:c.decision!.evidenceVersion}))
  const meta=(nodeId:string,extra:Partial<CorrectionInput>={}):CorrectionInput=>({nodeId,revision:view().revision,action:'restart',...extra})
  const preview=(input:CorrectionInput)=>db.previewCorrection('p',input)
  const branch=(input:CorrectionInput,key?:string)=>user({type:'correctBranch',...input},key)
  const reopen=()=>{
    const base=view()
    db.close()
    db=new Progress(path,options)
    expect(view()).toEqual(base)
    expect(project(replay(events()))).toEqual(base)
    expect(auditMerge(events(),events()).conflicts).toEqual([])
    trace.restarts=Number(trace.restarts??0)+1
  }
  return {path,options,apply,user,system,create,start,dispatch,submit,finish,reject,sign,update,answer,meta,preview,branch,reopen,events,view,get,card,trace,
    get db(){return db},
    close(){
      const log=events()
      trace.events=log
      trace.dispatch=log.flatMap(e=>e.command.type==='dispatch'?[e.command.nodeId]:[])
      if(log.length){
        const v=view()
        trace.end={stage:v.stage,dispatchable:v.dispatchable,summary:v.summary,revision:v.revision,executionCount:v.executionCount,
          signatures:v.signed.length,limit:v.autoCorrectionLimit,corrections:v.corrections,history:v.decisionHistory,
          nodes:v.nodes.map(n=>[n.id,n.phase,n.version,n.status,n.branchId,n.correctionChainId])}
      }
      db.close()
    }}
}
function sample(key:string,title:string,run:(h:ReturnType<typeof rig>)=>void) {
  test(key+' '+title,()=>{
    const temp=mkdtempSync(join(tmpdir(),'hive-combo2-'))
    const trace:Record<string,unknown>={key,title,source:'【模拟】模型、任务、执行与快照，真实核心 SQLite'}
    const h=rig(join(temp,'p.db'),trace)
    try {run(h); trace.ok=true}
    catch(e){trace.ok=false;trace.error=(e as Error).message;throw e}
    finally {
      h.close()
      if(process.env.HIVE_COMBO2_TRACE) writeFileSync(join(process.env.HIVE_COMBO2_TRACE,key+'.json'),JSON.stringify(trace)+'\n')
      rmSync(temp,{recursive:true,force:true})
    }
  })
}

type Rig=ReturnType<typeof rig>
function attempt(f:()=>unknown) {
  try { f(); return 'accepted' } catch(error) { return (error as Error).message }
}
const pending = (h:Rig) => h.view().corrections!.find(r=>r.status==='needs_user')!
function complete(h:Rig) {
  h.sign()
  h.reopen()
  expect(h.view().stage).toBe('signed')
  expect(h.view().dispatchable).toEqual([])
}
function correction(h:Rig,id:string):CorrectionProposal {
  const n=h.get(id)
  const output=n.outputs.find(o=>o.runId===n.current)!
  return {nodeId:id,help:'【模拟】补充 '+id,instruction:'【模拟】修正 '+id,
    evidence:[{nodeId:id,runId:output.runId,version:n.version,sha256:output.artifacts[0]!.sha256,quote:output.summary}]}
}
const frozenFixture=()=>JSON.parse(readFileSync(new URL('fixtures/hive-trial-core-v3/inputs/planner-material-v3.json',import.meta.url),'utf8')) as {
  materials:DraftMaterial[]
  nodes:NodeInput[]
  cases:{nodeId:string;name:string;refs:MaterialRef[];ok:boolean}[]
}
const refs=()=>frozenFixture().nodes[1]!.materialRefs!
function attachmentPlan() {
  const fixture=frozenFixture()
  return plan(fixture.nodes.map(n=>node(n.id,n.dependsOn,{
    ...n,...(n.id==='n1'||n.id==='n4'?{kind:'decision',capability:'human.choose',choices:n.choices??['A','B']}:{}),
    ...(n.id==='n5'?{purpose:'deliverable'}:{}),
  })),{name:'【模拟】比较两条路线',materials:fixture.materials,contextFiles:['east-quote','west-quote','shared','【模拟】旧路径']})
}

function checkpoint(h:Rig) {
  const v=h.view()
  return {revision:v.revision,stage:v.stage,eta:v.eta,active:v.dispatchable,stopped:v.stoppedNodeIds,
    cards:v.cards.map(c=>({id:c.id,kind:c.kind,targets:c.targets,manifest:c.manifest})),
    nodes:v.nodes.map(n=>({id:n.id,phase:n.phase,current:n.current,version:n.version,status:n.status,
      inputs:n.dependsOn,refs:n.materialRefs,research:n.researchEvidenceNodeIds,decision:n.decisionRecord})),
    signed:v.signed.map(s=>s.manifest),corrections:v.corrections}
}
const revise=(h:Rig,p:PlanInput)=>h.apply({actor:'chief',command:{type:'reviseDraft',baseDraftRevision:h.view().draftRevision!,plan:p}})
const entry=(id:string,source:string,winner?:string)=>{
  const decision=spec(id,winner)
  decision.basis.sources=[source]
  return decision
}
function updateSource(h:Rig,source:string,ev='new',winner:string|undefined='A'){
  return h.system({type:'updateEvidence',nodeId:'n4',decision:entry(ev,source,winner),expectedPhase:h.get('n4').phase,
    expectedRevision:h.view().revision})
}
function clearPlan(){
  const p=attachmentPlan()
  p.materials=[];p.contextFiles=[]
  for(const n of p.nodes)n.materialRefs=[]
  return p
}
function choose(h:Rig,note:string,id='choice'){
  const c=h.view().cards.find(c=>c.kind==='decision'&&c.nodeId===id)!
  return h.user(approve(c,{note,...(c.decision&&{questionVersion:c.decision.questionVersion,evidenceVersion:c.decision.evidenceVersion})}))
}
function switchTo(h:Rig,note:string,id='choice'){
  const d=h.get(id).decision!
  return h.user({type:'correctDecision',nodeId:id,revision:h.view().revision,
    questionVersion:d.questionVersion,evidenceVersion:d.evidenceVersion,note})
}
function exerciseMaterial(h:Rig,p:PlanInput,option='甲'){
  h.user(approve(h.card('plan'),{draftRevision:h.view().draftRevision!}))
  choose(h,option,'n1')
  const id=option==='甲'?'n2':'n3'
  const run=h.dispatch(id)
  const packet=h.db.packet('p',id)!
  h.trace.packet=packet
  expect(packet.contextFiles).toEqual([])
  expect(packet.materialRefs).toEqual(p.nodes.find(n=>n.id===id)!.materialRefs)
  h.finish(id,h.submit(id,run))
  h.reopen()
  h.trace.beforeEvidence=checkpoint(h)
  return {id,sha:h.get(id).outputs[0]!.artifacts[0]!.sha256}
}
function oldReference(key:string){
  const m=frozenFixture().materials[1]!
  return key==='sha'?m.sha256!:m.id!
}
for(const [id,how,key] of [
  ['U01','预填','id'],['U02','预填','sha'],['U03','补证','id'],['U04','补证','sha'],['U05','再次修订省略','id'],
] as const)sample(id,'二 删除全部原件后以 '+key+' '+how,h=>{
  const source=oldReference(key)
  const first=attachmentPlan(),p=clearPlan()
  if(how==='预填') {
    first.nodes[3]!.decision=entry('prefilled',source,'A')
    p.nodes[3]!.decision=entry('prefilled',source,'A')
  }
  h.create(first);revise(h,p)
  if(how==='再次修订省略') {
    delete p.materials;delete p.contextFiles
    for(const n of p.nodes)delete n.materialRefs
    revise(h,p)
    for(const n of p.nodes)n.materialRefs=[]
  }
  h.reopen()
  const {sha}=exerciseMaterial(h,p)
  const stale=how==='预填'?h.get('n4').phase:attempt(()=>updateSource(h,source,'deleted'))
  const direct=attempt(()=>h.dispatch('n5'))
  h.trace.deleted={source,stale,direct,view:checkpoint(h)}
  expect(direct).toBe('NOT_READY')
  expect(stale).toBe(how==='预填'?'waiting_external':'MATERIAL_SOURCE_MISMATCH')
  expect(h.get('n4').decisionRecord).toBeUndefined()
  expect(h.view().inbox.signoffs).toEqual([])
  h.reopen()
  updateSource(h,sha,'current')
  h.finish('n5');complete(h)
})
sample('U06','二 清空后原问题不得被已删原件撤回',h=>{
  const p=clearPlan()
  h.create(attachmentPlan());revise(h,p)
  const {sha}=exerciseMaterial(h,p)
  h.system({type:'updateEvidence',nodeId:'n4',decision:entry('ask',sha),expectedPhase:'waiting_external',expectedRevision:h.view().revision})
  const c=h.card('decision'), bad=entry('wrong',oldReference('id'),'A')
  const result=attempt(()=>h.system({type:'withdrawDecision',cardId:c.id,version:c.version,questionVersion:c.decision!.questionVersion,
    evidenceVersion:bad.evidenceVersion,decision:bad,basis:bad.basis,reason:'【模拟】声明一致',recommendation:'【模拟】A',recommendedOptionId:'A'}))
  h.trace.withdraw={result,view:checkpoint(h)}
  expect(result).toBe('MATERIAL_SOURCE_MISMATCH')
  h.reopen()
  choose(h,'B','n4');h.finish('n5');complete(h)
})
for(const [id,source] of [['U07','id'],['U08','sha']] as const)sample(id,'二 同正文新 ID 重新授权后以 '+source+' 核对',h=>{
  h.create(attachmentPlan())
  const old=h.card('plan')
  const p=clearPlan();revise(h,p)
  const m={...frozenFixture().materials[1]!,id:'new-quote'}
  p.materials=[m]
  p.nodes[1]!.materialRefs=[{id:m.id,sha256:m.sha256!}]
  revise(h,p);h.reopen()
  expect(()=>h.user(approve(old))).toThrow('STALE_CARD')
  exerciseMaterial(h,p)
  expect(()=>updateSource(h,oldReference('id'),'retired')).toThrow('MATERIAL_SOURCE_MISMATCH')
  updateSource(h,source==='id'?m.id:m.sha256!,'fresh')
  h.finish('n5');complete(h)
})
sample('U09','二 同名换正文不能继承旧声明或批准',h=>{
  h.create(attachmentPlan())
  const card=h.card('plan')
  const p=clearPlan();revise(h,p)
  const m={...frozenFixture().materials[1]!,content:'【模拟】换了原文'}
  p.materials=[m]
  p.nodes[1]!.materialRefs=[{id:m.id!,sha256:m.sha256!}]
  revise(h,p);h.reopen()
  expect(()=>h.user(approve(card))).toThrow('STALE_CARD')
  expect(()=>h.user(approve(h.card('plan')))).toThrow('VALIDATION_REQUIRED')
  expect(h.view().dispatchable).toEqual([])
  m.sha256=sha(m.content);p.nodes[1]!.materialRefs=[{id:m.id!,sha256:m.sha256!}]
  revise(h,p)
  exerciseMaterial(h,p)
  updateSource(h,m.sha256,'current')
  h.finish('n5');complete(h)
})
for(const [id,declare] of [['U10',true],['U11',false]] as const)sample(id,'二 从未上传的调研可用合法依据 '+(declare?'空数组':'省略'),h=>{
  const p=clearPlan()
  if(!declare)for(const n of p.nodes)delete n.materialRefs
  h.create(p)
  exerciseMaterial(h,p)
  updateSource(h,'【模拟】当前观察','fresh')
  h.finish('n5');complete(h)
})

const reviewAuth={capabilities:['ai.compose','verify.review'],scope:'simulation',denyToolTags:[]}
const review=(id='review',source='story')=>node(id,[source],{kind:'tool',purpose:'check',toolId:'verify.review',capability:'verify.review'})
const gate=(deps:string[])=>node('sign',deps,{kind:'signoff'})
function resolveIssue(h:Rig,id:string,action:'stop'|'retry') {
  const held=h.view().corrections!.find(c=>c.status==='needs_user'&&c.nodeId===id)!
  const input=h.meta(id,{action,correctionId:held.id})
  const preview=h.preview(input)
  const log=(h.trace.actions??=[]) as unknown[]
  log.push({input,preview})
  expect(preview.allowed).toBe(true)
  const r=h.branch(input,'resolve-'+held.id)
  expect(h.branch(input,'resolve-'+held.id)).toMatchObject({duplicate:true,eventId:r.eventId})
  return {r,preview}
}
for(const [id,mode,another] of [
  ['V01','显签','无'],['V02','显签','已完成'],['V03','显签','在途'],['V04','隐签','已完成'],['V05','合签','已完成'],
] as const)sample(id,'五 专门检查失败后停止，'+mode+'，独立件'+another,h=>{
  const hasOther=another!=='无'
  h.start(plan([product('story'),review(),...(hasOther?[product('other')]:[]),
    ...(mode==='隐签'?[]:[gate(mode==='合签'?['review','other']:['review'])])],{autoCorrectionLimit:0,authorization:reviewAuth}))
  h.finish('story')
  const other=hasOther?h.dispatch('other'):undefined
  if(another==='已完成')h.finish('other',h.submit('other',other))
  h.reject('review')
  h.trace.failed=checkpoint(h)
  expect(h.view().inbox.signoffs).toEqual([])
  resolveIssue(h,'review','stop')
  h.trace.stop=checkpoint(h)
  h.reopen()
  if(another==='在途')h.finish('other',h.submit('other',other))
  const cards=h.view().inbox.signoffs
  h.trace.beforeSign=checkpoint(h)
  // Exercise any wrongly offered implicit card through the real signing command.
  if(cards.some(c=>c.targets.includes('story'))){
    h.trace.unsafe=attempt(()=>h.sign(cards.find(c=>c.targets.includes('story'))))
    h.reopen()
  }
  expect(cards.map(c=>c.targets)).toEqual(hasOther?[['other']]:[])
  if(hasOther) {
    const c=cards[0]!
    expect(()=>h.user(approve(c,{previewed:c.manifest!.map(m=>({...m,nodeId:'story'}))}))).toThrow('PREVIEW_MISMATCH')
    h.sign(c)
  }
  h.reopen()
  expect(h.view().signed.flatMap(c=>c.manifest.map(m=>m.nodeId))).toEqual(hasOther?['other']:[])
  expect(h.view()).toMatchObject({stage:'stopped',eta:'已停止',dispatchable:[],cards:[]})
})
sample('V06','五 原稿本身失败时停支，专门检查未运行',h=>{
  h.start(plan([product('story'),review(),gate(['review'])]))
  h.reject('story',{needsHuman:true});resolveIssue(h,'story','stop');h.reopen()
  expect(h.get('review').runs).toHaveLength(0)
  expect(h.view()).toMatchObject({stage:'stopped',signed:[],cards:[]})
})
sample('V07','五 专门检查重试通过后正常签原稿',h=>{
  h.start(plan([product('story'),review(),gate(['review'])],{authorization:reviewAuth}))
  h.finish('story');h.reject('review');h.reopen()
  expect(h.view().dispatchable).toEqual(['review'])
  h.reject('review')
  expect(pending(h).attempt).toBe(1)
  resolveIssue(h,'review','retry')
  h.finish('review')
  expect(h.card('signoff').targets).toEqual(['story'])
  expect(h.get('story').runs).toHaveLength(1)
  complete(h)
})

sample('V08','五 只注册检查工具，未批准使用',h=>{
  h.start(plan([product('story'),review(),gate(['review'])]))
  h.finish('story')
  expect(()=>h.dispatch('review')).toThrow('NOT_READY')
  h.reopen()
  expect(h.get('review').status).toBe('paused')
  expect(h.view().inbox.signoffs).toEqual([])
})

const branchNode=(id:string,owner:string,option:string,dependsOn:string[],deliverable=false):NodeInput=>
  node(id,dependsOn,{optionExclusive:true,exclusiveDecisionNodeId:owner,exclusiveForOptionId:option,
    purpose:deliverable?'deliverable':'material'})
const selector=(id:string)=>node(id,[],{kind:'decision',decision:spec()})
function recoveredJoin(h:Rig,initial:string,route:'gain'|'loss'|'roundtrip'|'same'|'unrelated'|'nested') {
  const opposite=initial==='A'?'B':'A'
  const selected=route==='loss'?initial:opposite
  const linked=route!=='unrelated'
  const extra=branchNode('X','choice',selected,['choice'])
  const nested=route==='nested'
  h.start(plan([decision(),node('S'),extra,...(nested?[node('M',['S','X'])]:[]),
    product('draft',nested?['M']:linked?['S','X']:['S'])]))
  choose(h,initial);h.finish('S')
  if(route==='loss')h.finish('X')
  if(nested)h.finish('M')
  const a=h.dispatch('draft'), first=h.db.packet('p','draft')!
  h.system({type:'recover'})
  const body=result('recovered')
  h.system({type:'reconcile',nodeId:'draft',runId:a,version:first.version,reason:'【模拟】核回原稿',result:body})
  h.reject('draft',correction(h,'S'),a)
  expect(h.get('draft').phase).toBe('pending')
  h.reopen()
  if(route!=='same')switchTo(h,opposite)
  if(route==='roundtrip')switchTo(h,initial)
  if(h.view().dispatchable.includes('X'))h.finish('X')
  h.finish('S')
  if(nested)h.finish('M')
  const b=h.dispatch('draft'), last=h.db.packet('p','draft')!
  h.system({type:'recover'})
  h.reopen()
  const snaps:RecoverySnapshot[]=[
    {planId:'p',nodeId:'draft',runId:a,version:first.version,callId:'origin',state:'ready',
      sha256:body.artifacts[0]!.sha256,approvalCardId:first.approvalCardId!},
    {planId:'p',nodeId:'draft',runId:b,version:last.version,callId:'current',state:'running',approvalCardId:last.approvalCardId!},
  ]
  const audit=h.db.auditRecovery('p','draft',snaps)
  const proof=h.db.reconciliationProof('p','draft',0,snaps[0])
  const cmd=approve(h.card('recovery'),{oldRunId:b,stoppedRunIds:[b],confirmedStopped:true,
    evidenceDigest:audit.evidence?.evidenceDigest??'0'.repeat(64)})
  const denied=attempt(()=>h.user(cmd,'no-snapshot'))
  const before=attempt(()=>h.dispatch('draft'))
  const direct=attempt(()=>h.user(cmd,'live',snaps))
  h.trace.recovery={first,last,snaps,audit,proof:proof??null,direct,before,denied,view:checkpoint(h)}
  expect(denied).toBe('REVIEW_REQUIRED')
  expect(before).toBe('NOT_READY')
  expect(last.version).toBe(first.version+1)
  if(route==='same'||route==='unrelated'){
    expect(audit.requiredRunIds).toEqual([b])
    expect(audit.reconciliations[a]).toEqual(proof)
    expect(direct).toBe('accepted')
    h.reopen()
    expect(h.user(cmd,'live',snaps).duplicate).toBe(true)
    h.finish('draft');complete(h)
    expect(h.get('draft').runs).toHaveLength(3)
  } else {
    expect(direct).toBe('REVIEW_REQUIRED')
    expect(audit).toMatchObject({ok:false,frozen:true,code:'PREFIX_UNVERIFIED'})
    expect(proof).toBeUndefined()
    h.reopen()
    expect(()=>h.dispatch('draft')).toThrow('NOT_READY')
    expect(h.get('draft').runs).toHaveLength(2)
  }
}
for(const [id,initial,route] of [
  ['R01','A','gain'],['R02','B','gain'],['R03','A','loss'],['R04','A','roundtrip'],
  ['R05','A','same'],['R06','A','unrelated'],['R07','A','nested'],
] as const)sample(id,'三 核回 A 后改选 '+initial+' '+route,h=>recoveredJoin(h,initial,route))

for(const [id,first,stop,retryFirst] of [
  ['J01','A','B',false],['J02','B','A',false],['J03','A','A',false],['J04','B','B',false],
  ['J05','A','B',true],['J06','B','A',true],
] as const)sample(id,'四 先报 '+first+' 停止 '+stop+' '+(retryFirst?'先批后停':'先停后批'),h=>{
  const keep=stop==='A'?'B':'A'
  h.start(plan([product('A'),product('B'),product('J',['A','B']),node('note',['J'])]))
  const a=h.dispatch('A'),b=h.dispatch('B')
  const second=first==='A'?'B':'A'
  h.reject(first,{needsHuman:true},h.submit(first,first==='A'?a:b))
  h.reject(second,{needsHuman:true},h.submit(second,second==='A'?a:b))
  h.reopen()
  h.trace.held=checkpoint(h)
  expect(h.view().corrections!.filter(c=>c.status==='needs_user')).toHaveLength(2)
  expect(h.view().dispatchable).toEqual([])
  if(retryFirst){
    resolveIssue(h,keep,'retry')
    h.finish(keep)
    h.reopen()
  }
  const {preview}=resolveIssue(h,stop,'stop')
  h.reopen()
  if(!retryFirst){
    resolveIssue(h,keep,'retry')
    h.finish(keep)
    h.reopen()
  }
  h.trace.beforeSign=checkpoint(h)
  expect(h.view().inbox.signoffs.map(c=>c.targets)).toEqual([[keep]])
  expect(preview.affectedNodeIds).toEqual([stop,'J','note'])
  expect(h.view().stoppedNodeIds).toEqual([stop,'J','note'])
  expect(h.get('J').runs).toEqual([])
  expect(h.get('note').runs).toEqual([])
  expect(h.get(stop).runs).toHaveLength(1)
  expect(h.get(keep).runs).toHaveLength(2)
  h.sign();h.reopen()
  expect(h.view().stage).toBe('stopped')
  expect(h.view().signed.flatMap(s=>s.manifest.map(m=>m.nodeId))).toEqual([keep])
})
for(const first of ['A','B'] as const)sample(first==='A'?'J07':'J08','四 双上游均批准，先批准 '+first,h=>{
  h.start(plan([node('A'),node('B'),product('J',['A','B'])]))
  h.reject('A',{needsHuman:true});h.reject('B',{needsHuman:true})
  const other=first==='A'?'B':'A'
  resolveIssue(h,first,'retry')
  h.finish(first);h.reopen()
  expect(h.view().dispatchable).toEqual([])
  resolveIssue(h,other,'retry')
  h.finish(other);h.finish('J');complete(h)
  expect(h.get('J').runs).toHaveLength(1)
})

for(const [id,initial,who,mode] of [
  ['G01','A','side','done'],['G02','B','side','done'],['G03','A','side','running'],
  ['G04','A','side','update'],['G05','A','choice','gain'],['G06','B','choice','loss'],['G07','B','side','active'],
] as const)sample(id,'六 混合汇合 '+initial+' 改 '+who+' '+mode,h=>{
  const target=mode==='loss'||mode==='active'?initial:initial==='A'?'B':'A'
  const side=selector('side')
  if(mode==='update')side.decision=spec('1','A')
  h.start(plan([decision(),side,node('common'),branchNode('only','choice',target,['choice','side']),product('draft',['common','only'])]))
  choose(h,initial)
  if(mode!=='update')choose(h,'A','side')
  h.finish('common')
  if(h.view().dispatchable.includes('only'))h.finish('only')
  const run=h.dispatch('draft'),original=h.db.packet('p','draft')!
  if(mode!=='running')h.finish('draft',h.submit('draft',run))
  const old=h.card('signoff')
  const change=attempt(()=>{
    if(mode==='update')h.system({type:'updateEvidence',nodeId:'side',decision:spec('2','B'),expectedPhase:'done',expectedRevision:h.view().revision})
    else switchTo(h,who==='choice'&&initial==='B'?'A':'B',who)
  })
  h.reopen()
  h.trace.impact={original,change,view:checkpoint(h)}
  expect(change).toBe('accepted')
  let actual
  if(h.view().dispatchable.includes('only'))h.finish('only')
  if(h.view().dispatchable.includes('draft')){
    const newRun=h.dispatch('draft')
    actual=h.db.packet('p','draft')!
    h.finish('draft',h.submit('draft',newRun))
  }else if(mode==='running'){
    expect(h.db.matchesPacket('p',original)).toBe(true)
    h.finish('draft',h.submit('draft',run))
  }
  h.trace.changedPacket=actual
  if(old&&old.id!==h.card('signoff').id)expect(()=>h.sign(old)).toThrow('STALE_CARD')
  complete(h)
  const affected=['gain','loss','active'].includes(mode)
  expect(h.get('draft').runs).toHaveLength(affected?2:1)
  expect(h.get('common').runs).toHaveLength(1)
  if(affected)expect(actual?.inputs.map(i=>i.id)).toEqual(mode==='loss'?['common']:['common','only'])
  else expect(h.get('draft').current).toBe(run)
})
for(const [id,initial,mode] of [
  ['H01','A','user'],['H02','B','user'],['H03','A','system'],['H04','A','return'],
] as const)sample(id,'六 改选后复制有效产物 '+initial+' '+mode,h=>{
  const root=decision()
  if(mode==='system')root.decision=spec('1',initial)
  const other=initial==='A'?'B':'A'
  h.start(plan([root,product('common'),branchNode('A','choice','A',['choice'],true),branchNode('B','choice','B',['choice'],true)]))
  if(mode!=='system')choose(h,initial)
  h.finish('common');h.finish(initial)
  const stale=h.card('signoff'), original=h.get(initial).current
  if(mode==='system')h.update(spec('2',other))
  else switchTo(h,other)
  h.reopen()
  const interim=copyReplanSeed(h.events(),'interim')
  expect(()=>h.sign(stale)).toThrow('STALE_CARD')
  h.finish(other)
  if(mode==='return'){switchTo(h,initial);h.finish(initial)}
  const current=mode==='return'?initial:other
  expect(h.card('signoff').targets).toEqual(['common',current])
  complete(h)
  const seed=copyReplanSeed(h.events(),'new')
  const history=extractVerifiableHistory(h.events(),'historical')
  h.trace.copy={interim,seed,history,original}
  expect(h.get(initial).outputs.some(o=>o.runId===original)).toBe(true)
  const wanted=['common',current].map(id=>h.get(id).outputs.find(o=>o.runId===h.get(id).current)!.artifacts[0]!.path)
  expect(history.materials.map(m=>m.name)).toEqual(wanted)
  expect(interim.ok&&interim.seed.materials.map(m=>m.name)).toEqual(wanted.slice(0,1))
  expect(seed.ok&&seed.seed.materials.map(m=>m.name)).toEqual(wanted)
})

for(const [id,mode] of [['O07','unbound'],['O08','spoofed'],['O09','scoped'],['O10','plain']] as const)sample(id,'一 新补用途后确认及派发 '+mode,h=>{
  const draft=product('draft',mode==='scoped'?['material']:[])
  delete draft.purpose
  if(mode==='scoped')draft.materialRefs=[]
  const nodes=mode==='scoped'?[node('material',[],{materialRefs:refs()}),draft]:[draft]
  h.create(plan(nodes,mode==='plain'?{}:{materials:frozenFixture().materials}))
  expect(h.view().validation?.status).toBe('needs_repair')
  const command={type:'repairDraft' as const,baseDraftRevision:1,patches:[{nodeId:'draft',purpose:'deliverable' as const}]}
  const forge=mode==='spoofed'?{materialScopeVersion:0}:{}
  const request={actor:'chief' as const,command:{...command,...forge},...forge}
  const receipt=h.apply(request,'repair')
  h.reopen()
  expect(h.apply(request,'repair')).toMatchObject({duplicate:true,eventId:receipt.eventId})
  const card=h.card('plan')
  const confirm={actor:'user',command:{...approve(card),...forge},...forge} as Request
  const outcome=attempt(()=>h.apply(confirm,'confirm'))
  h.trace.afterRepair={validation:h.view().validation,marker:h.events()[1]!.materialScopeVersion,outcome}
  if(mode==='scoped'||mode==='plain'){
    expect(outcome).toBe('accepted')
    if(mode==='scoped'){
      const r=h.dispatch('material')
      expect(h.db.packet('p','material')!.materialRefs).toEqual(refs())
      h.finish('material',h.submit('material',r))
    }
    const run=h.dispatch('draft')
    const pack=h.db.packet('p','draft')!
    h.trace.packet=pack
    expect(pack.materialRefs).toEqual(mode==='scoped'?[]:undefined)
    h.finish('draft',h.submit('draft',run));complete(h)
  }else {
    expect(outcome).toBe('VALIDATION_REQUIRED')
    expect(h.view().validation?.status).toBe('needs_clarification')
    expect(()=>h.dispatch('draft')).toThrow('NOT_ACTIVE')
    expect(h.events()).toHaveLength(2)
  }
  expect(h.events()[1]!.materialScopeVersion).toBe(1)
  expect(h.events().filter(e=>e.command.type==='repairDraft')).toHaveLength(1)
})
sample('U12','二 删除后改为 null，旧引用不因无声明恢复',h=>{
  const p=clearPlan()
  h.create(attachmentPlan());revise(h,p)
  for(const n of p.nodes)n.materialRefs=null
  revise(h,p)
  for(const n of p.nodes)delete n.materialRefs
  const {sha}=exerciseMaterial(h,p)
  expect(()=>updateSource(h,oldReference('id'),'retired')).toThrow('MATERIAL_SOURCE_MISMATCH')
  updateSource(h,sha,'fresh');h.finish('n5');complete(h)
})
for(const [id,start,method] of [['T01','甲','branch'],['T02','乙','branch'],['T03','甲','direct'],['T04','乙','direct']] as const){
  sample(id,'六 末稿输入摘要相同，换路 '+start+' '+method,h=>{
    const p=attachmentPlan()
    if(method==='direct'){
      const d=spec('choice')
      d.options.forEach((o,i)=>{o.id=o.label=o.note=i?'乙':'甲'})
      p.nodes[0]!.decision=d
    }
    h.start(p)
    choose(h,start,'n1')
    const next=start==='甲'?'乙':'甲'
    const issue=(option:string)=>{
      const ref=option==='甲'?'east-quote':'west-quote'
      const source=option==='甲'?'n2':'n3'
      const run=h.dispatch(source)
      const sourcePacket=h.db.packet('p',source)!
      h.finish(source,h.submit(source,run))
      expect(h.get('n4').researchEvidenceNodeIds).toEqual([source])
      updateSource(h,ref,'basis-'+option,'A')
      const out=h.dispatch('n5'),packet=h.db.packet('p','n5')!
      return {sourcePacket,out,packet}
    }
    const first=issue(start)
    h.finish('n5',h.submit('n5',first.out))
    const old=h.card('signoff')
    if(method==='direct')switchTo(h,next,'n1')
    else {
      expect(()=>h.user({type:'correctDecision',nodeId:'n1',questionVersion:1,evidenceVersion:'choice',revision:h.view().revision,note:next})).toThrow('STALE_QUESTION_VERSION')
      h.branch(h.meta('n1'))
      choose(h,next,'n1')
    }
    h.reopen()
    const last=issue(next)
    h.trace.packets={first,last,preview:old}
    expect(last.packet.inputDigest).toBe(first.packet.inputDigest)
    expect(last.packet.version).toBeGreaterThan(first.packet.version)
    expect(last.packet.runId).not.toBe(first.packet.runId)
    expect(h.db.matchesPacket('p',first.packet)).toBe(false)
    expect(h.db.matchesPacket('p',last.packet)).toBe(true)
    expect(()=>h.submit('n5',first.out)).toThrow('STALE_RUN')
    expect(()=>h.sign(old)).toThrow('STALE_CARD')
    h.finish('n5',h.submit('n5',last.out))
    expect(()=>h.user(approve(h.card('signoff'),{previewed:old.manifest!}))).toThrow('PREVIEW_MISMATCH')
    complete(h)
    const copy=copyReplanSeed(h.events(),'new')
    h.trace.seed=copy
    const verified=copy.ok?copy.seed.materials.filter(m=>m.source?.startsWith('verified_run:')):[]
    expect(verified.map(m=>m.name)).toEqual([last.sourcePacket,last.packet].map(p=>'sim/'+p.nodeId+'-'+p.runId+'.md'))
  })
}

function pendingStatus(h:Rig) {
  const v=h.view()
  return {summary:v.summary,dispatchable:v.dispatchable,checks:v.inbox.checks,stage:v.stage,
    needs:v.corrections!.filter(c=>c.status==='needs_user').map(c=>({id:c.id,nodeId:c.nodeId,actions:c.actions,scope:c.affectedNodeIds})),
    nodes:v.nodes.map(n=>[n.id,n.phase,n.status,n.runId])}
}
for(const [id,first,check] of [
  ['B01','a','pass'],['B02','a','fail'],['B03','b','fail'],['B04','a','independent'],
] as const)sample(id,'并行 '+first+' 转人后同源在途、交件、核验 '+check,h=>{
  const other=first==='a'?'b':'a'
  const source=first==='a'?'S':'T'
  const branch=source==='S'?'T':'S'
  const independent=check==='independent'
  h.start(plan([node('S'),node('T'),product('a',['S','T']),product('b',['S','T']),...(independent?[product('x')]:[])]))
  h.finish('S');h.finish('T')
  const a=h.dispatch('a'),b=h.dispatch('b'),foreign=first==='a'?b:a
  if(independent)h.reject('x',{needsHuman:true})
  h.reject(first,{...correction(h,source),needsHuman:true},h.submit(first,first==='a'?a:b))
  h.reopen()
  const waiting=pendingStatus(h)
  const old=h.meta(source,{action:'retry',correctionId:waiting.needs.find(c=>c.nodeId===source)!.id})
  expect(h.preview(old).allowed).toBe(false)
  expect(()=>h.branch(old)).toThrow('REVIEW_REQUIRED')
  h.submit(other,foreign);h.reopen()
  const checking=pendingStatus(h)
  if(check==='fail')h.reject(other,{...correction(h,branch),needsHuman:true},foreign)
  else h.finish(other,foreign)
  h.reopen()
  const ready=pendingStatus(h)
  h.trace.stages={waiting,checking,ready}
  expect(waiting.needs.find(c=>c.nodeId===source)!.actions).toEqual([])
  expect(checking.needs.find(c=>c.nodeId===source)!.actions).toEqual([])
  expect(waiting.dispatchable).toEqual([])
  expect(checking.dispatchable).toEqual([])
  expect(checking.checks).toEqual([other])
  expect(ready.needs.find(c=>c.nodeId===source)!.actions).toContain('retry')
  expect(ready.summary).toContain('等你处理')
  expect(()=>h.branch(old)).toThrow('STALE_REVISION')
  if(independent) {
    resolveIssue(h,'x','retry')
    h.finish('x')
  }
  const {preview,r}=resolveIssue(h,source,'retry')
  h.finish(source)
  if(check==='fail'){
    expect(preview.affectedNodeIds).toEqual(['S','T','a','b'])
    h.finish(branch)
    expect(h.get(branch).approvalCardId).toBe(r.eventId)
    expect(h.get(branch).instruction).toContain(branch)
  }
  h.finish('a');h.finish('b');complete(h)
  if(independent){
    expect(waiting.summary).toContain('等你处理')
    expect(checking.summary).toContain('等你处理')
  } else {
    expect(waiting.summary).toContain('等待并行任务')
    expect(checking.summary).toContain('系统正在检查')
    expect(waiting.summary).not.toContain('等你处理')
    expect(checking.summary).not.toContain('等你处理')
  }
})
