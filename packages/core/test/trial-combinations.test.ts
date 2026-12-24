/** 【模拟】计划、证据和回执。真实核心、SQLite 事务、重放及重启。 */
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect } from 'vitest'
import {
  Progress, replay, project, auditMerge, copyReplanSeed, extractVerifiableHistory, verifyReconciliationProof,
  normalizeRecoverySnapshots, normalizeAuthorization, packet, extractReconciliationProof, type ReconciliationProof, type Event, type MaterialRef, type DraftMaterial,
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
const choicePlan = () => plan([decision(), product('draft',['choice'])])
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
    const temp=mkdtempSync(join(tmpdir(),'hive-trial-'))
    const trace:Record<string,unknown>={key,title,source:'【模拟】模型、任务、执行与快照，真实核心 SQLite'}
    const h=rig(join(temp,'p.db'),trace)
    try {run(h); trace.ok=true}
    catch(e){trace.ok=false;trace.error=(e as Error).message;throw e}
    finally {
      h.close()
      if(process.env.HIVE_COMBINATION_TRACE) writeFileSync(join(process.env.HIVE_COMBINATION_TRACE,key+'.json'),JSON.stringify(trace)+'\n')
      rmSync(temp,{recursive:true,force:true})
    }
  })
}

type Rig=ReturnType<typeof rig>
function attempt(f:()=>unknown) {
  try { f(); return 'accepted' } catch(error) { return (error as Error).message }
}
const pending = (h:Rig) => h.view().corrections!.find(r=>r.status==='needs_user')!
function approvePending(h:Rig) {
  const r=pending(h)
  const meta=h.meta(r.nodeId,{action:'retry',correctionId:r.id})
  expect(h.preview(meta).allowed).toBe(true)
  const grant=h.branch(meta,'grant-'+r.id)
  expect(h.branch(meta,'grant-'+r.id)).toMatchObject({duplicate:true,eventId:grant.eventId})
  expect(()=>h.branch(meta)).toThrow('STALE_REVISION')
  return grant
}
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
function siblings(h:Rig) {
  h.start(plan([node('S'),node('T'),product('a',['S']),product('b',['S','T'])]))
  h.finish('S');h.finish('T')
  const a=h.dispatch('a'), b=h.dispatch('b')
  const packet=h.db.packet('p','b')!
  h.submit('a',a)
  h.reject('a',correction(h,'S'),a)
  h.trace.inFlight={status:h.get('b').status,phase:h.get('b').phase,runId:b,packetValid:h.db.matchesPacket('p',packet),
    dispatchable:h.view().dispatchable, pending:pending(h)}
  h.reopen()
  return {b,packet}
}
function finishSiblings(h:Rig,changedT:boolean) {
  const grant=approvePending(h)
  h.reopen()
  h.finish('S')
  if(changedT) h.finish('T')
  h.finish('a'); h.finish('b')
  expect(h.get('T').runs.length).toBe(changedT?2:1)
  expect(h.get('b').approvalCardId).toBe(grant.eventId)
  complete(h)
}
sample('P01','③ 并行在途结果仍可提交和核验',h=>{
  const {b,packet}=siblings(h)
  expect(h.get('b')).toMatchObject({status:'running',runId:b,version:1})
  expect(h.db.matchesPacket('p',packet)).toBe(true)
  expect(h.db.matchesPacket('p',{...packet,version:2})).toBe(false)
  expect(()=>h.dispatch('b')).toThrow('NOT_READY')
  expect(()=>h.submit('b','foreign')).toThrow('STALE_RUN')
  h.submit('b',b)
  h.trace.submitted=h.view().inbox.checks
  h.reopen()
  expect(h.view().inbox.checks).toEqual(['b'])
  h.finish('b',b)
  expect(h.view().inbox.checks).toEqual([])
  finishSiblings(h,false)
  expect(h.db.matchesPacket('p',packet)).toBe(false)
})
sample('P02','③ 平行普通失败与业务接手分别批准',h=>{
  const {b}=siblings(h)
  h.apply({actor:'worker',command:{type:'fail',nodeId:'b',runId:b,reason:'【模拟】执行器错误'}})
  h.reopen()
  const failure=h.card('failure')
  const r=pending(h)
  const meta=h.meta(r.nodeId,{action:'retry',correctionId:r.id})
  const blocked=h.preview(meta)
  const failResult=attempt(()=>h.user(approve(failure),'failure'))
  h.trace.interlock={blocked,failResult,actions:r.actions}
  expect(blocked.blockers).toContain('FAILURE_REQUIRED')
  expect(failResult).toBe('accepted')
  expect(h.user(approve(failure),'failure').duplicate).toBe(true)
  expect(h.view().dispatchable).toEqual([])
  expect(()=>h.dispatch('b')).toThrow('NOT_READY')
  finishSiblings(h,false)
})
sample('P03','③ 合并不同纠错起点、证据和两份指令',h=>{
  const {b}=siblings(h)
  const early=pending(h)
  const old=h.meta('S',{action:'retry',correctionId:early.id})
  h.submit('b',b)
  h.trace.submitted=h.view().inbox.checks
  h.reject('b',correction(h,'T'),b)
  h.reopen()
  const merged=pending(h), preview=h.preview({...old,revision:h.view().revision})
  h.trace.merged={merged,preview}
  expect(()=>h.branch(old)).toThrow('STALE_REVISION')
  expect(merged.id).toBe(early.id)
  expect(merged.affectedNodeIds).toEqual(['S','T','a','b'])
  expect(merged.reusedNodeIds).toEqual([])
  expect(merged.evidence?.map(x=>x.nodeId)).toEqual(['S','T'])
  expect(merged.help).toContain('补充 S')
  expect(merged.help).toContain('补充 T')
  expect(preview.affectedNodeIds).toEqual(merged.affectedNodeIds)
  expect(preview.reusedNodeIds).toEqual([])
  expect(merged.previous.map(p=>p.nodeId)).toEqual(merged.affectedNodeIds)
  finishSiblings(h,true)
  expect(h.get('S').instruction).toBe('【模拟】修正 S')
  expect(h.get('T').instruction).toBe('【模拟】修正 T')
})
sample('P04','③ 宿主仅按 inbox.checks 核验同源问题',h=>{
  const {b}=siblings(h)
  h.submit('b',b)
  h.trace.submitted={checks:h.view().inbox.checks,status:h.get('b').status}
  h.reopen()
  expect(h.view().inbox.checks).toEqual(['b'])
  const [id]=h.view().inbox.checks
  h.reject(id!,correction(h,'S'),b)
  expect(h.view().corrections!.filter(c=>c.status==='needs_user')).toHaveLength(1)
  expect(()=>h.reject('b',undefined,b)).toThrow('STALE_RUN')
  finishSiblings(h,false)
})

const externalPlan = (tag:'purchase'|'external_write', role:'material'|'deliverable'='material')=>{
  const toolId=tag==='purchase'?'opaque':'send'
  return plan([decision(),node('effect',['choice'],{kind:'tool',purpose:role,toolId}),
    ...(role==='material'?[product('draft',['effect'])]:[])],{
    name:'【模拟】仅登记动作，不执行外部操作',
    authorization:{capabilities:['ai.compose',toolId],scope:'simulation',denyToolTags:[],
      ...(tag==='purchase'?{allowPurchase:true}:{allowExternalActions:true})}})
}
for(const [key,tag,route] of [
  ['E01','purchase','updateEvidence'],['E02','external_write','correctDecision'],
  ['E03','purchase','signoff'],['E04','external_write','correctBranch'],
] as const) sample(key,'① '+tag+' 已执行后通过 '+route+' 重开',h=>{
  h.start(externalPlan(tag,route==='signoff'?'deliverable':'material'))
  h.answer();h.finish('effect');h.reopen()
  const before=h.view()
  const change=attempt(()=>{
    if(route==='updateEvidence') return h.update(spec('2','B'))
    if(route==='correctDecision') return h.user({type:'correctDecision',nodeId:'choice',questionVersion:1,evidenceVersion:'1',note:'B',revision:before.revision})
    if(route==='signoff')return h.user(approve(h.card('signoff'),{approve:false,note:'【模拟】打回'}))
    return h.branch(h.meta('choice'))
  })
  const redispatch=attempt(()=>h.dispatch('effect'))
  h.trace.effect={change,redispatch,order:h.get('effect').runs.map(r=>r.id)}
  expect(redispatch).toBe('NOT_READY')
  expect(change).toBe('EXTERNAL_ACTION')
  expect(h.view()).toEqual(before)
  if(route!=='signoff')h.finish('draft')
  complete(h)
  expect(h.get('effect').runs).toHaveLength(1)
})

sample('M01','② 多上游汇合不得覆盖 A 的一次授权',h=>{
  h.start(plan([node('A'),node('B'),product('J',['A','B'])],{autoCorrectionLimit:2}))
  h.reject('A',{needsHuman:true,help:'【模拟】需本人'})
  const a=pending(h)
  approvePending(h);h.finish('A')
  h.reject('B');h.finish('B')
  h.reopen()
  h.reject('J',correction(h,'A'))
  h.trace.join={dispatchable:h.view().dispatchable,records:h.view().corrections}
  h.reopen()
  const automatic=attempt(()=>h.dispatch('A'))
  expect(automatic).toBe('NOT_READY')
  expect(pending(h).chainId).toBe(a.chainId)
  expect(pending(h).attempt).toBe(0)
  approvePending(h);h.finish('A');h.finish('J');complete(h)
  expect(h.get('B').runs).toHaveLength(2)
})
sample('M02','② 后到的独立链不能重置先到链的额度',h=>{
  h.start(plan([node('A'),node('B'),product('J',['A','B'])],{autoCorrectionLimit:2}))
  h.reject('A');h.reject('A');h.finish('A')
  h.reject('B');h.finish('B');h.reopen()
  h.reject('J',correction(h,'A'))
  expect(pending(h).attempt).toBe(2)
  expect(h.view().dispatchable).toEqual([])
  approvePending(h);h.finish('A');h.finish('J');complete(h)
})

for(const stopped of [true,false]) sample(stopped?'S01':'S02','④ 共用未来汇合，A '+(stopped?'停止':'待处理')+' 时独立 B 可纠正',h=>{
  h.start(plan([node('A'),product('B'),node('gate',['B'],{kind:'signoff'}),product('J',['A','B'])]))
  h.reject('A',{needsHuman:true})
  const held=pending(h)
  if(stopped)h.branch(h.meta('A',{action:'stop',correctionId:held.id}))
  h.reject('B')
  h.trace.afterB={all:h.view().corrections,ready:h.view().dispatchable}
  expect(h.view().dispatchable).toEqual(['B'])
  h.finish('B');h.sign();h.reopen()
  expect(h.view().signed).toHaveLength(1)
  expect(h.get('J').runs).toHaveLength(0)
  if(!stopped){approvePending(h);h.finish('A');h.finish('J');complete(h)}
  else expect(h.view().dispatchable).toEqual([])
})

function costOnly(ev:string) {
  const partial=spec(ev,'A')
  for(const o of partial.options) delete o.ranks!.speed
  return partial
}
sample('D01','⑤ 缺速度挂起后直接重开原问题',h=>{
  h.start(choicePlan())
  const old=h.card('decision')
  h.update(costOnly('2'))
  expect(h.get('choice').phase).toBe('waiting_external')
  h.reopen();h.branch(h.meta('choice'))
  h.trace.afterRestart={choice:h.get('choice'),ready:h.view().dispatchable}
  expect(h.view().dispatchable).toEqual([])
  expect(h.get('choice').phase).toBe('waiting_external')
  h.reopen()
  h.update(costOnly('3'))
  expect(h.view().dispatchable).toEqual([])
  expect(()=>h.answer(old)).toThrow()
  h.update(spec('4','A'))
  expect(h.get('choice').decisionRecord?.actor).toBe('system')
  h.finish('draft');complete(h)
})
sample('D02','⑤ 亲决只在调研首评标明，重开后不得代答',h=>{
  h.start(plan([node('material'),node('choice',['material'],{kind:'decision',capability:'human.choose',
    choices:['A','B'],researchEvidenceNodeIds:['material']}),product('draft',['choice'])]))
  h.finish('material')
  h.update({...spec('1','A'),requireUserDecision:true})
  const old=h.card('decision')
  h.branch(h.meta('choice'))
  h.update(spec('2','A'))
  h.reopen()
  expect(h.get('choice').phase).toBe('waiting_human')
  expect(()=>h.answer(old)).toThrow()
  h.answer();h.finish('draft');complete(h)
})
sample('D03','⑤ 上游改选后须重问已明确回答的下游判断',h=>{
  h.start(plan([decision(),node('nested',['choice'],{kind:'decision',decision:{...spec('inner'),requireUserDecision:true}}),
    product('draft',['nested'])]))
  h.answer();h.answer()
  h.user({type:'correctDecision',nodeId:'choice',revision:h.view().revision,questionVersion:1,evidenceVersion:'1',note:'B'})
  h.reopen()
  expect(h.get('nested').phase).toBe('waiting_human')
  h.answer();h.finish('draft');complete(h)
})
sample('G01','⑥ 只有落选通路的 S 不影响共用稿',h=>{
  const onlyB=node('onlyB',['S','choice'],{exclusiveForOptionId:'B',exclusiveDecisionNodeId:'choice'})
  h.start(plan([decision(),node('S'),node('common'),onlyB,product('draft',['common','onlyB'])]))
  h.answer();h.finish('S');h.finish('common')
  const draftRun=h.dispatch('draft')
  expect(h.db.packet('p','draft')!.inputs.map(i=>i.id)).toEqual(['common'])
  h.submit('draft',draftRun);h.finish('draft',draftRun)
  const old=h.card('signoff')
  const meta=h.meta('S')
  h.trace.preview=h.preview(meta)
  h.branch(meta);h.finish('S')
  h.trace.after={draft:h.get('draft').current,ready:h.view().dispatchable}
  expect(h.trace.preview).toMatchObject({affectedNodeIds:['S'],reusedNodeIds:expect.arrayContaining(['draft']),estimatedMinutes:2})
  expect(h.get('draft').current).toBe(draftRun)
  expect(h.get('draft').runs).toHaveLength(1)
  expect(h.get('onlyB').runs).toHaveLength(0)
  expect(()=>h.sign(old)).toThrow('STALE_CARD')
  complete(h)
})
function approvalChain(h:Rig,extra:number,limit=1,input?:PlanInput) {
  h.start(input??plan([product()],{autoCorrectionLimit:limit}))
  const a=h.dispatch('draft')
  const original=h.db.packet('p','draft')!
  h.system({type:'recover'})
  const body=result('recovered')
  h.system({type:'reconcile',nodeId:'draft',runId:a,version:1,reason:'【模拟】核回稿件 A',result:body})
  h.reject('draft',undefined,a)
  if(!limit)approvePending(h)
  for(let i=0;i<extra;i++)h.branch(h.meta('draft',{action:'revise',instruction:'【模拟】修改 '+i}))
  const b=h.dispatch('draft')
  const current=h.db.packet('p','draft')!
  h.system({type:'recover'})
  const snaps:RecoverySnapshot[]=[
    {planId:'p',nodeId:'draft',runId:a,version:1,callId:'call-a',state:'ready',sha256:body.artifacts[0]!.sha256,approvalCardId:original.approvalCardId!},
    {planId:'p',nodeId:'draft',runId:b,version:current.version,callId:'call-b',state:'running',approvalCardId:current.approvalCardId!},
  ]
  h.trace.packets={original,current}
  return {a,b,snaps}
}
function recoverOnlyB(h:Rig,a:string,b:string,snaps:RecoverySnapshot[]) {
  const audit=h.db.auditRecovery('p','draft',snaps)
  h.trace.audit=audit
  const cmd=approve(h.card('recovery'),{oldRunId:b,stoppedRunIds:[b],confirmedStopped:true,evidenceDigest:audit.evidence?.evidenceDigest??'0'.repeat(64)})
  if(!audit.ok)h.trace.direct=attempt(()=>h.user(cmd,'blocked',snaps))
  expect(audit.requiredRunIds).toEqual([b])
  const proof=audit.reconciliations[a]!
  const direct=h.db.reconciliationProof('p','draft',0,snaps[0])
  h.trace.proof=direct
  expect(direct).toEqual(proof)
  expect(verifyReconciliationProof(h.events(),proof,snaps[0]).ok).toBe(true)
  expect(proof.events.map(e=>e.type)).toEqual(['dispatch','reconcile','verify','dispatch'])
  const bad=[{...snaps[0]!,version:2},snaps[1]!]
  expect(h.db.auditRecovery('p','draft',bad).frozen).toBe(true)
  expect(()=>h.user(cmd,'wrong',bad)).toThrow('REVIEW_REQUIRED')
  expect(()=>h.dispatch('draft')).toThrow('NOT_READY')
  h.reopen()
  const approved=h.user(cmd,'approve-b',snaps)
  h.finish('draft');complete(h)
  expect(h.user(cmd,'approve-b').eventId).toBe(approved.eventId)
  expect(h.get('draft').runs).toHaveLength(3)
  return proof
}
for(const [id,extra,limit] of [['R01',1,1],['R02',0,0],['R03',2,1],['R04',0,1]] as const) {
  sample(id,'⑦ A 核回至 B，派发前改版 '+extra+' 次，自动限额 '+limit,h=>{
    const {a,b,snaps}=approvalChain(h,extra,limit)
    const proof=recoverOnlyB(h,a,b,snaps)
    if(extra||!limit){
      expect(proof.versionSteps?.length).toBe(extra+1)
      expect(proof.versionSteps!.at(-1)!.toApprovalCardId).toBe(snaps[1]!.approvalCardId)
    } else expect(proof.versionSteps).toBeUndefined()
  })
}

for(const explicit of [false,true])sample(explicit?'H02':'H01','⑧ '+(explicit?'显式':'隐式')+'签收只打回 A 后复制材料',h=>{
  h.start(plan([product('A'),product('B'),...(explicit?[node('gate',['A','B'],{kind:'signoff'})]:[])]))
  h.finish('A');h.finish('B')
  const old=h.card('signoff'),revoked=h.get('A').outputs[0]!.artifacts[0]!.path,b=h.get('B').current
  const rejected=h.user(approve(old,{approve:false,targets:['A'],note:'【模拟】重写 A'}))
  const interim=extractVerifiableHistory(h.events(),'pending')
  h.finish('A')
  expect(()=>h.sign(old)).toThrow('STALE_CARD')
  expect(()=>h.user(approve(h.card('signoff'),{previewed:old.manifest!}))).toThrow('PREVIEW_MISMATCH')
  complete(h)
  const seed=copyReplanSeed(h.events(),'new')
  h.trace.materials={interim:interim.materials,seed}
  expect(seed.ok).toBe(true)
  if(seed.ok){
    expect(seed.seed.materials.map(m=>m.name)).not.toContain(revoked)
    expect(seed.seed.materials).toHaveLength(2)
  }
  expect(interim.materials.map(m=>m.name)).not.toContain(revoked)
  expect(h.get('B').current).toBe(b)
  expect(h.view().corrections!.some(c=>c.id===rejected.eventId&&c.previous.some(p=>p.nodeId==='A'))).toBe(true)
})

sample('S03','④ 唯一交付支停止，独立工作完成后不计时',h=>{
  h.start(plan([product(),node('other')]))
  h.reject('draft',{needsHuman:true})
  const meta=h.meta('draft',{action:'stop',correctionId:pending(h).id})
  expect(h.preview(meta).estimatedMinutes).toBe(0)
  h.branch(meta)
  h.trace.beforeOther={stage:h.view().stage,eta:h.view().eta,dispatchable:h.view().dispatchable}
  h.finish('other');h.reopen()
  expect(h.view()).toMatchObject({stage:'stopped',eta:'已停止',cards:[],dispatchable:[],signed:[],stoppedNodeIds:['draft']})
  expect(h.get('draft').branchStopped).toBe(true)
  expect(h.trace.beforeOther).toEqual({stage:'active',eta:'约 2 分钟',dispatchable:['other']})
})
sample('S04','④ 停止 A 后独立成品仍可单独签收',h=>{
  h.start(plan([product('A'),product('B')]))
  h.reject('A',{needsHuman:true})
  h.branch(h.meta('A',{action:'stop',correctionId:pending(h).id}))
  h.finish('B')
  expect(h.card('signoff')?.targets).toEqual(['B'])
  h.sign();h.reopen()
  expect(h.view().stage).toBe('stopped')
  expect(h.view().signed[0]!.manifest.map(m=>m.nodeId)).toEqual(['B'])
})

for(const [id,scenario] of [['S05','running'],['S06','pending'],['S07','alone']] as const) {
  sample(id,'④ 共享活动时间场地，停日程，地图 '+scenario,h=>{
    const withMap=scenario!=='alone'
    h.start(plan([node('n1',[],{title:'【模拟】核定活动时间和场地'}),
      product('n2',['n1']),...(withMap?[product('n3',['n1'])]:[])],{name:'【模拟】邀请函'}))
    h.finish('n1')
    const day=h.dispatch('n2')
    const map=withMap?h.dispatch('n3'):undefined
    const orig=map?h.db.packet('p','n3'):undefined
    if(scenario==='pending') h.finish('n3',h.submit('n3',map))
    h.reject('n2',{needsHuman:true},h.submit('n2',day))
    const meta=h.meta('n2',{action:'stop',correctionId:pending(h).id})
    h.trace.preview=h.preview(meta)
    h.branch(meta)
    const state=()=>({stage:h.view().stage,eta:h.view().eta,summary:h.view().summary,stopped:h.view().stoppedNodeIds,
      cards:h.view().cards,dispatchable:h.view().dispatchable,nodes:h.view().nodes.map(n=>[n.id,n.status,n.phase,n.current,n.branchStopped])})
    h.trace.afterStop=state()
    h.reopen()
    if(scenario==='running'){
      expect(h.db.matchesPacket('p',orig)).toBe(true)
      expect(h.view().stage).toBe('active')
      expect(h.view().cards).toEqual([])
      h.finish('n3',h.submit('n3',map))
    }
    h.reopen()
    h.trace.afterReceipt=state()
    expect(h.trace.preview).toMatchObject({affectedNodeIds:['n2'],reusedNodeIds:expect.arrayContaining(['n1']),estimatedMinutes:0})
    if(withMap) {
      expect(h.view().cards).toHaveLength(1)
      const sign=h.card('signoff')
      expect(sign.targets).toEqual(['n3'])
      expect(sign.manifest!.map(m=>m.nodeId)).toEqual(['n3'])
      expect(()=>h.user(approve(sign,{previewed:sign.manifest!.map(m=>({...m,nodeId:'n2'}))}))).toThrow('PREVIEW_MISMATCH')
      h.sign()
      expect(()=>h.sign(sign)).toThrow('STALE_CARD')
    }
    h.reopen()
    h.trace.afterSign=state()
    expect(h.get('n2')).toMatchObject({branchStopped:true,status:'paused'})
    expect(h.view()).toMatchObject({stage:'stopped',eta:'已停止',cards:[],dispatchable:[],stoppedNodeIds:['n2']})
    expect(h.view().signed.flatMap(c=>c.manifest.map(m=>m.nodeId))).toEqual(withMap?['n3']:[])
    expect(h.view().nodes.every(n=>n.runs.length===1)).toBe(true)
  })
}

function pausedApproval(h:Rig,id:string,b:string,evidenceDigest:string) {
  const card=h.view().cards.find(c=>c.kind==='recovery' && c.nodeId===id)!
  return approve(card,{confirmedStopped:true,oldRunId:b,stoppedRunIds:[b],evidenceDigest})
}
function mutateDigest(h:Rig,id:string,snaps:RecoverySnapshot[],modify:(proof:ReconciliationProof)=>void) {
  const audit=h.db.auditRecovery('p',id,snaps)
  const {evidenceDigest:original,...payload}=structuredClone(audit.evidence!)
  const proof=payload.verifiedPrefix[0]!.reconciliation!
  const calculate=()=>sha(JSON.stringify({...payload,snapshots:normalizeRecoverySnapshots(snaps)}))
  expect(calculate()).toBe(original)
  modify(proof)
  return calculate()
}

sample('R05','⑦ 每跳的身份、范围、版本和摘要均要通过真实批准',h=>{
  const {a,b,snaps}=approvalChain(h,1)
  const proof=h.db.reconciliationProof('p','draft',0,snaps[0])!
  h.trace.initialProof=proof??null
  expect(proof?.versionSteps).toHaveLength(2)
  const edits:Record<string,(proof:ReconciliationProof)=>void>={
    missing:p=>{delete p.versionSteps},
    first:p=>{p.versionSteps!.shift()},
    last:p=>{p.versionSteps!.pop()},
    order:p=>{p.versionSteps!.reverse()},
    id:p=>{p.versionSteps![1]!.eventId=a},
    actor:p=>{p.versionSteps![1]!.actor='system'},
    command:p=>{p.versionSteps![0]!.command='correctBranch'},
    node:p=>{p.versionSteps![0]!.nodeId='other'},
    source:p=>{p.versionSteps![1]!.sourceNodeId='other'},
    coverage:p=>{p.versionSteps![1]!.affectedNodeIds=[]},
    from:p=>{p.versionSteps![1]!.fromVersion=1},
    to:p=>{p.versionSteps![0]!.toVersion=3},
    revision:p=>{p.versionSteps![1]!.revision--},
    grant:p=>{p.versionSteps![0]!.toApprovalCardId=b},
    previous:p=>{p.versionSteps![1]!.fromApprovalCardId=b},
    next:p=>{p.versionSteps![1]!.toApprovalCardId=a},
    swap:p=>{p.events[1]!.eventId=p.verifyEventId},
    reason:p=>{p.reason=''},
    call:p=>{p.callId='different'},
    hash:p=>{p.sha256=sha('changed')},
  }
  const revision=h.view().revision
  const checks=[] as unknown[]
  h.trace.negatives=checks
  for(const [key,change] of Object.entries(edits)) {
    const fake=structuredClone(proof)
    change(fake)
    const verify=verifyReconciliationProof(h.events(),fake,snaps[0])
    const digest=mutateDigest(h,'draft',snaps,change)
    const result=attempt(()=>h.user(pausedApproval(h,'draft',b,digest),'bad-'+key,snaps))
    checks.push({key,verify,result,digest})
    expect(verify.ok).toBe(false)
    expect(result).toBe('REVIEW_REQUIRED')
    expect(h.view().revision).toBe(revision)
    expect(h.view().dispatchable).toEqual([])
  }
  for(const drop of ['sha256','callId'] as const){
    const incomplete=structuredClone(snaps)
    delete incomplete[0]![drop]
    expect(h.db.reconciliationProof('p','draft',0,incomplete[0])).toBeUndefined()
    const digest=h.db.auditRecovery('p','draft',snaps).evidence!.evidenceDigest
    expect(()=>h.user(pausedApproval(h,'draft',b,digest),'incomplete-'+drop,incomplete)).toThrow('REVIEW_REQUIRED')
  }
  recoverOnlyB(h,a,b,snaps)
})
sample('R06','⑦ 非法事件流不构成换批准凭据',h=>{
  const {a,b,snaps}=approvalChain(h,1)
  const proof=h.db.reconciliationProof('p','draft',0,snaps[0])!
  h.trace.initialProof=proof??null
  expect(proof?.versionSteps).toHaveLength(2)
  const mutations:Record<string,(list:Event[],item:Event)=>void>={
    actor:(_,e)=>{Object.assign(e,{actor:'system'})},
    stop:(_,e)=>{Object.assign(e.command,{action:'stop'})},
    other:(_,e)=>{Object.assign(e.command,{nodeId:'other'})},
    revision:(_,e)=>{Object.assign(e.command,{revision:e.revision-2})},
    omitted:(es,e)=>{es.splice(e.revision-1,1)},
    duplicate:(es,e)=>{e.id=es[0]!.id},
    unapproved:(_,e)=>{Object.assign(e,{actor:'system',command:{type:'tick'}})},
    intermediate:(es,e)=>{
      es.splice(e.revision,0,{...structuredClone(es[2]!),id:'other-run',requestId:'other',revision:e.revision+1,
        actor:'system',command:{type:'dispatch',nodeId:'draft',revision:e.revision}})
      es.forEach((item,i)=>{item.revision=i+1;if(item.command.type==='dispatch')item.command.revision=i})
    },
  }
  const failures=[] as unknown[]
  for(const [key,change] of Object.entries(mutations)){
    const list=h.events()
    change(list,list.find(e=>e.command.type==='correctBranch')!)
    const verify=verifyReconciliationProof(list,proof,snaps[0])
    failures.push({key,verify})
    expect(verify.ok).toBe(false)
    if(key!=='unapproved') expect(extractReconciliationProof(list,'draft',0,snaps[0])).toBeUndefined()
  }
  h.trace.eventMutations=failures
  expect(h.db.reconciliationProof('p','draft',1,snaps[0])).toBeUndefined()
  expect(h.db.reconciliationProof('p','other',0,snaps[0])).toBeUndefined()
  recoverOnlyB(h,a,b,snaps)
})
sample('R07','⑦ 旧相邻换批准摘要不能提交至新批准入口',h=>{
  const {a,b,snaps}=approvalChain(h,0,0)
  const legacy=mutateDigest(h,'draft',snaps,p=>{delete p.versionSteps})
  const cmd=pausedApproval(h,'draft',b,legacy)
  expect(()=>h.user(cmd,'legacy',snaps)).toThrow('REVIEW_REQUIRED')
  expect(h.view().dispatchable).toEqual([])
  recoverOnlyB(h,a,b,snaps)
  const log=h.events()
  const approved=log.find(e=>e.requestId==='approve-b')!
  expect(approved.recoveryProofVersion).toBe(1)
  Object.assign(approved.command,{evidenceDigest:legacy})
  expect(()=>replay(log)).toThrow('REVIEW_REQUIRED')
  delete approved.recoveryProofVersion
  expect(replay(log).stage).toBe('signed')
  Object.assign(approved.command,{evidenceDigest:'0'.repeat(64)})
  expect(()=>replay(log)).toThrow('REVIEW_REQUIRED')
})
sample('R08','⑦ A 与 B 间改选不得伪装为纠错链',h=>{
  h.start(choicePlan());h.answer()
  const a=h.dispatch('draft')
  const original=h.db.packet('p','draft')!
  h.system({type:'recover'})
  const body=result('changed')
  h.system({type:'reconcile',nodeId:'draft',runId:a,version:1,reason:'【模拟】核回 A',result:body})
  h.reject('draft',undefined,a)
  h.user({type:'correctDecision',nodeId:'choice',revision:h.view().revision,questionVersion:1,evidenceVersion:'1',note:'B'})
  const b=h.dispatch('draft')
  const current=h.db.packet('p','draft')!
  h.system({type:'recover'})
  const snaps:RecoverySnapshot[]=[
    {planId:'p',nodeId:'draft',runId:a,version:1,callId:'call-a',state:'ready',sha256:body.artifacts[0]!.sha256,approvalCardId:original.approvalCardId!},
    {planId:'p',nodeId:'draft',runId:b,version:current.version,callId:'call-b',state:'running',approvalCardId:current.approvalCardId!},
  ]
  const audit=h.db.auditRecovery('p','draft',snaps)
  h.trace.changed={audit,original,current,snaps}
  expect(audit).toMatchObject({code:'PREFIX_UNVERIFIED',frozen:true})
  expect(h.db.reconciliationProof('p','draft',0,snaps[0])).toBeUndefined()
  expect(()=>h.user(pausedApproval(h,'draft',b,'0'.repeat(64)),'blocked',snaps)).toThrow('REVIEW_REQUIRED')
  h.reopen()
  expect(()=>h.dispatch('draft')).toThrow('NOT_READY')
  expect(h.get('draft').runs).toHaveLength(2)
})
sample('R09','⑦ 两根范围合并后按实际批准版本核验',h=>{
  h.start(plan([node('S'),node('T'),product('a',['S']),product('b',['S','T'])]))
  h.finish('S');h.finish('T')
  const first=h.dispatch('b'),original=h.db.packet('p','b')!
  h.system({type:'recover'})
  const body=result('recovered-b')
  h.system({type:'reconcile',nodeId:'b',runId:first,version:1,reason:'【模拟】核回 b',result:body})
  h.reject('a',correction(h,'S'))
  const early=pending(h)
  const earlyMeta=h.meta('S',{action:'retry',correctionId:early.id})
  h.reject('b',correction(h,'T'),first)
  h.reopen()
  expect(()=>h.branch(earlyMeta)).toThrow('STALE_REVISION')
  const granted=approvePending(h)
  h.finish('S');h.finish('T')
  const second=h.dispatch('b'),current=h.db.packet('p','b')!
  h.system({type:'recover'})
  const snaps:RecoverySnapshot[]=[
    {planId:'p',nodeId:'b',runId:first,version:1,callId:'call-a',state:'ready',sha256:body.artifacts[0]!.sha256,approvalCardId:original.approvalCardId!},
    {planId:'p',nodeId:'b',runId:second,version:current.version,callId:'call-b',state:'running',approvalCardId:current.approvalCardId!},
  ]
  const proof=h.db.reconciliationProof('p','b',0,snaps[0])!
  const audit=h.db.auditRecovery('p','b',snaps)
  h.trace.merged={early,original,current,proof,audit}
  expect(proof).toEqual(audit.reconciliations[first])
  expect(proof.versionSteps).toMatchObject([{eventId:granted.eventId,sourceNodeId:'S',nodeId:'b',affectedNodeIds:['S','T','a','b']}])
  const wrong=mutateDigest(h,'b',snaps,p=>{p.versionSteps![0]!.affectedNodeIds=early.affectedNodeIds})
  expect(()=>h.user(pausedApproval(h,'b',second,wrong),'wrong',snaps)).toThrow('REVIEW_REQUIRED')
  expect(()=>h.dispatch('b')).toThrow('NOT_READY')
  expect(audit.requiredRunIds).toEqual([second])
  h.user(pausedApproval(h,'b',second,audit.evidence!.evidenceDigest),'real',snaps)
  h.finish('b');h.finish('a');complete(h)
  expect(h.get('b').runs).toHaveLength(3)
})

sample('R10','⑦ 目标尚未就绪期间改选，版本看似相邻也须冻结',h=>{
  h.start(plan([decision(),node('source'),product('draft',['choice','source'])]))
  h.answer();h.finish('source')
  const a=h.dispatch('draft'),original=h.db.packet('p','draft')!
  h.system({type:'recover'})
  const body=result('pending')
  h.system({type:'reconcile',nodeId:'draft',runId:a,version:1,reason:'【模拟】核回 A',result:body})
  h.reject('draft',correction(h,'source'),a)
  expect(h.get('draft').phase).toBe('pending')
  h.user({type:'correctDecision',nodeId:'choice',revision:h.view().revision,questionVersion:1,evidenceVersion:'1',note:'B'})
  h.finish('source')
  const b=h.dispatch('draft'),current=h.db.packet('p','draft')!
  expect(current.version).toBe(2)
  h.system({type:'recover'})
  const snaps:RecoverySnapshot[]=[
    {planId:'p',nodeId:'draft',runId:a,version:1,callId:'call-a',state:'ready',sha256:body.artifacts[0]!.sha256,approvalCardId:original.approvalCardId!},
    {planId:'p',nodeId:'draft',runId:b,version:current.version,callId:'call-b',state:'running',approvalCardId:current.approvalCardId!},
  ]
  const audit=h.db.auditRecovery('p','draft',snaps)
  h.trace.changed={audit,original,current,snaps}
  const direct=attempt(()=>h.user(pausedApproval(h,'draft',b,audit.evidence?.evidenceDigest??'0'.repeat(64)),'stale-input',snaps))
  h.trace.direct=direct
  expect(direct).toBe('REVIEW_REQUIRED')
  expect(audit).toMatchObject({code:'PREFIX_UNVERIFIED',frozen:true})
  h.reopen()
  expect(()=>h.dispatch('draft')).toThrow('NOT_READY')
})

const frozenFixture=()=>JSON.parse(readFileSync(new URL('fixtures/hive-trial-core-v3/inputs/planner-material-v3.json',import.meta.url),'utf8')) as {
  materials:DraftMaterial[]
  nodes:NodeInput[]
  cases:{nodeId:string;name:string;refs:MaterialRef[];ok:boolean}[]
}
const upload=()=>frozenFixture().materials[0]!
const refs=()=>frozenFixture().nodes[1]!.materialRefs!
function attachmentPlan() {
  const fixture=frozenFixture()
  return plan(fixture.nodes.map(n=>node(n.id,n.dependsOn,{
    ...n,...(n.id==='n1'||n.id==='n4'?{kind:'decision',capability:'human.choose',choices:n.choices??['A','B']}:{}),
    ...(n.id==='n5'?{purpose:'deliverable'}:{}),
  })),{name:'【模拟】比较两条路线',materials:fixture.materials,contextFiles:['east-quote','west-quote','shared','【模拟】旧路径']})
}
function scopeInput(h:Rig) {
  const v=h.view(), lock=v.confirmation!
  const materialRefs=v.nodes.flatMap(n=>n.materialRefs==null?[]:[{nodeId:n.id,materialRefs:n.materialRefs}])
  return {draftId:lock.draftId,draftRevision:lock.draftRevision,deliverables:lock.deliverables,
    budget:lock.budget,autoCorrectionLimit:lock.autoCorrectionLimit,
    authorization:lock.authorization?normalizeAuthorization(lock.authorization):undefined,
    ...(materialRefs.length&&{materialRefs})}
}
function proofPacket(h:Rig,nodeId:string) {
  const p=h.db.packet('p',nodeId)!
  const body={inputs:p.inputs,signedManifest:p.signedManifest,...(p.materialRefs!==undefined&&{materialRefs:p.materialRefs})}
  expect(sha(JSON.stringify(body))).toBe(p.inputDigest)
  expect(h.db.matchesPacket('p',p)).toBe(true)
  return {p,body}
}
function updateRoute(h:Rig,src:string[],ev:string,expectedRevision=h.view().revision) {
  const d=spec(ev,'A')
  d.basis.sources=src
  return h.system({type:'updateEvidence',nodeId:'n4',decision:d,expectedRevision,expectedPhase:'waiting_external'})
}
for(const start of ['甲','乙'])sample(start==='甲'?'F01':'F02','⑥ 原始规划器样例，从'+start+'换路并核对共享与签收',h=>{
  const fixture=frozenFixture()
  h.start(attachmentPlan())
  const body=scopeInput(h)
  const approved=h.view().confirmation!
  const steps:unknown[]=[]
  h.trace.material={body,approved,steps}
  expect(approved.scopeDigest).toBe(sha(JSON.stringify(body)))
  let oldPacket
  let oldSign
  let oldRev=0
  for(const option of [start,start==='甲'?'乙':'甲']){
    h.user(approve(h.card('decision'),{note:option}))
    const [id,other]=option==='甲'?['n2','n3'] as const:['n3','n2'] as const
    expect(h.view().dispatchable).toEqual([id])
    const run=h.dispatch(id)
    const checked=proofPacket(h,id)
    const p=checked.p
    const declared=fixture.nodes.find(n=>n.id===id)!.materialRefs!
    steps.push({option,id,checked,active:h.get('n4').researchEvidenceNodeIds})
    expect(p.materialRefs).toEqual(declared)
    expect(p.contextFiles).toEqual([])
    expect(p.materialRefs!.at(-1)!.id).toBe('shared')
    expect(h.get('n4').researchEvidenceNodeIds).toEqual([id])
    expect(h.db.packet('p',other)).toBeNull()
    expect(h.db.matchesPacket('p',{...p,materialRefs:p.materialRefs!.toReversed()})).toBe(false)
    expect(h.db.matchesPacket('p',{...p,contextFiles:['other']})).toBe(false)
    for(const item of fixture.cases.filter(c=>c.nodeId===id))expect(h.db.matchesPacket('p',{...p,materialRefs:item.refs})).toBe(item.ok)
    if(oldPacket)expect(h.db.matchesPacket('p',oldPacket)).toBe(false)
    oldPacket=p
    h.reopen()
    expect(h.db.packet('p',id)).toEqual(p)
    h.finish(id,h.submit(id,run))
    const inactive=fixture.nodes.find(n=>n.id===other)!.materialRefs![0]!
    expect(()=>updateRoute(h,[inactive.id],'wrong')).toThrow('MATERIAL_SOURCE_MISMATCH')
    expect(()=>updateRoute(h,[inactive.sha256],'wrong')).toThrow('MATERIAL_SOURCE_MISMATCH')
    expect(h.view().dispatchable).toEqual([])
    if(oldRev)expect(()=>updateRoute(h,[declared[0]!.id],'old',oldRev)).toThrow('STALE_REVISION')
    oldRev=h.view().revision
    updateRoute(h,[declared[0]!.id,declared[1]!.sha256],option)
    const out=h.dispatch('n5')
    const delivery=proofPacket(h,'n5')
    steps.push({option,delivery})
    expect(delivery.p.materialRefs).toEqual([])
    expect(delivery.p.contextFiles).toEqual([])
    expect(delivery.p.inputs.map(n=>n.id)).toEqual(['n4'])
    expect(h.db.matchesPacket('p',{...delivery.p,materialRefs:declared})).toBe(false)
    h.finish('n5',h.submit('n5',out))
    if(!oldSign) {
      oldSign=h.card('signoff')
      h.branch(h.meta('n1'))
      h.reopen()
      expect(()=>h.sign(oldSign!)).toThrow('STALE_CARD')
    } else {
      expect(()=>h.user(approve(h.card('signoff'),{previewed:oldSign!.manifest!}))).toThrow('PREVIEW_MISMATCH')
      complete(h)
    }
  }
  expect(h.get('n2').runs).toHaveLength(1)
  expect(h.get('n3').runs).toHaveLength(1)
})
const oneUpload=():PlanInput=>plan([{...product(),materialRefs:refs()}],{materials:frozenFixture().materials})
const revise=(h:Rig,p:PlanInput)=>h.apply({actor:'chief',command:{type:'reviseDraft',baseDraftRevision:h.view().draftRevision!,plan:p}})
const omitted=()=>{const p=oneUpload();delete p.nodes[0]!.materialRefs;return p}
sample('F03','⑥ 同归属省略保留，删空与再省略不复活材料',h=>{
  h.create(oneUpload())
  const old=h.card('plan')
  revise(h,omitted())
  h.trace.derived=h.get('draft').materialRefs
  expect(h.get('draft').materialRefs).toEqual(refs())
  const clear=oneUpload()
  clear.nodes[0]!.materialRefs=[]
  clear.materials=[]
  revise(h,clear)
  revise(h,plan([product()]))
  h.reopen()
  expect(h.view().materials).toEqual([])
  expect(h.get('draft').materialRefs).toEqual([])
  expect(()=>h.user(approve(old))).toThrow('STALE_CARD')
  const c=h.card('plan')
  expect(()=>h.user(approve(c,{draftRevision:2}))).toThrow('STALE_DRAFT')
  h.user(approve(c,{draftRevision:4}))
  expect(h.view().confirmation!.scopeDigest).toBe(sha(JSON.stringify(scopeInput(h))))
  const r=h.dispatch('draft')
  const checked=proofPacket(h,'draft')
  h.trace.cleared=checked
  expect(checked.p.materialRefs).toEqual([])
  expect(checked.p.inputDigest).not.toBe(sha(JSON.stringify({inputs:checked.p.inputs})))
  h.finish('draft',h.submit('draft',r));complete(h)
})

for (const [id,label,edit] of [
  ['F04','内容换字',(p:PlanInput)=>{p.materials![0]!.content+='!'}],
  ['F05','冒用另一原件摘要',(p:PlanInput)=>{p.nodes[0]!.materialRefs![0]!.sha256=p.materials![1]!.sha256!}],
  ['F06','明确未核实',(p:PlanInput)=>{p.materials![0]!.verified=false}],
  ['F07','重复原件',(p:PlanInput)=>{p.materials!.push(upload())}],
  ['F08','重复引用',(p:PlanInput)=>{p.nodes[0]!.materialRefs!.push(refs()[0]!)}],
  ['F09','缺少声明',(p:PlanInput)=>{delete p.nodes[0]!.materialRefs}],
  ['F10','null 未声明',(p:PlanInput)=>{p.nodes[0]!.materialRefs=null}],
  ['F11','亲决节点越界',(p:PlanInput)=>{p.nodes.unshift({...decision(),materialRefs:refs()})}],
  ['F12','无正文只有 verified',(p:PlanInput)=>{delete p.materials![0]!.content;p.materials![0]!.verified=true}],
] as const)sample(id,'⑥ 草稿澄清，'+label,h=>{
  const p=oneUpload();edit(p);h.create(p);h.reopen()
  const validation=h.view().validation
  const actual=attempt(()=>h.user(approve(h.card('plan'))))
  h.trace.clarify={actual,validation}
  expect(actual).toBe('VALIDATION_REQUIRED')
  expect(validation).toMatchObject({status:'needs_clarification',canConfirm:false})
  expect(h.view().dispatchable).toEqual([])
  revise(h,oneUpload())
  h.user(approve(h.card('plan')))
  h.finish('draft');complete(h)
})
sample('F13','⑥ 改稿换件、换前置、显式未知均不得隐式沿用',h=>{
  h.create(oneUpload())
  const modified=omitted()
  const replacement={...upload(),content:'【模拟】更新\r\n'}
  replacement.sha256=sha(replacement.content)
  modified.materials![0]=replacement
  revise(h,modified)
  expect(h.view().validation?.status).toBe('needs_clarification')
  expect(h.get('draft').materialRefs).toBeUndefined()
  revise(h,oneUpload())
  const dependent=omitted()
  dependent.nodes.unshift({...node('prior'),materialRefs:[]})
  dependent.nodes[1]!.dependsOn=['prior']
  revise(h,dependent)
  expect(h.view().validation?.canConfirm).toBe(false)
  revise(h,oneUpload())
  const unknown=omitted()
  unknown.nodes[0]!.materialRefs=null
  revise(h,unknown)
  expect(h.view().validation?.canConfirm).toBe(false)
  modified.nodes[0]!.materialRefs=[{id:replacement.id!,sha256:replacement.sha256}]
  revise(h,modified)
  h.user(approve(h.card('plan')))
  const r=h.dispatch('draft')
  h.trace.replaced=proofPacket(h,'draft')
  expect(h.db.packet('p','draft')!.materialRefs).toEqual(modified.nodes[0]!.materialRefs)
  h.finish('draft',h.submit('draft',r));complete(h)
})
sample('F14','⑥ 无附件旧式创作不补材料字段和摘要',h=>{
  h.start(plan([product()]))
  expect(h.view().confirmation!.scopeDigest).toBe(sha(JSON.stringify(scopeInput(h))))
  const r=h.dispatch('draft')
  const checked=proofPacket(h,'draft')
  expect('materialRefs' in checked.p).toBe(false)
  expect('materialRefs' in h.get('draft')).toBe(false)
  h.trace.old=checked
  h.finish('draft',h.submit('draft',r));complete(h)
})

sample('F15','⑥ 节点声明顺序参与批准，指令改版不能换件',h=>{
  const p=oneUpload()
  p.nodes[0]!.materialRefs=refs().toReversed()
  p.authorization={capabilities:['ai.compose'],denyToolTags:[],scope:'simulation'}
  p.autoCorrectionLimit=0
  p.budget={tokens:200,usd:2}
  h.start(p)
  const body=scopeInput(h), approved=h.view().confirmation!
  expect(body.materialRefs).toHaveLength(1)
  const flipped=structuredClone(body)
  flipped.materialRefs![0]!.materialRefs.reverse()
  expect(approved.scopeDigest).toBe(sha(JSON.stringify(body)))
  expect(approved.scopeDigest).not.toBe(sha(JSON.stringify(flipped)))
  const first=h.dispatch('draft')
  const initial=proofPacket(h,'draft')
  const state=replay(h.events())
  state.nodes[0]!.materialRefs!.reverse()
  expect(()=>packet(state,'draft')).toThrow('MATERIAL_AUTHORIZATION_REQUIRED')
  h.finish('draft',h.submit('draft',first))
  const sign=h.card('signoff')
  const meta=h.meta('draft',{action:'revise',instruction:'【模拟】更新写作要求'})
  const grant=h.branch(meta)
  expect(()=>h.sign(sign)).toThrow('STALE_CARD')
  const next=h.dispatch('draft')
  const current=proofPacket(h,'draft')
  expect(current.p.approvalCardId).toBe(grant.eventId)
  expect(current.p.materialRefs).toEqual(initial.p.materialRefs)
  expect(h.db.matchesPacket('p',initial.p)).toBe(false)
  h.trace.order={body,approved,flipped,initial,current}
  h.finish('draft',h.submit('draft',next));complete(h)
})
sample('F16','⑥ 原件绑定随跳版核回和签收恢复',h=>{
  const {a,b,snaps}=approvalChain(h,1,1,oneUpload())
  const proof=recoverOnlyB(h,a,b,snaps)
  expect(proof.versionSteps).toHaveLength(2)
  for(const event of h.events().filter(e=>e.command.type==='dispatch')){
    expect(packet(replay(h.events().slice(0,event.revision)),'draft')!.materialRefs).toEqual(refs())
  }
})
sample('F17','⑥ 合并前校验两个活动来源，第三份未获批原件不可引用',h=>{
  const m=frozenFixture().materials
  const mref=(i:number)=>({id:m[i]!.id!,sha256:m[i]!.sha256!})
  h.start(plan([node('x',[],{materialRefs:[mref(0)]}),node('y',[],{materialRefs:[mref(1)]}),
    node('n4',['x','y'],{kind:'decision',capability:'human.choose',choices:['A','B'],
      researchEvidenceNodeIds:['x','y'],materialRefs:[]}),{...product('draft',['n4']),materialRefs:[]}],{materials:m}))
  for(const id of ['x','y']){
    const r=h.dispatch(id)
    const value=proofPacket(h,id)
    h.trace[id]=value
    expect(value.p.materialRefs).toEqual([mref(id==='x'?0:1)])
    h.finish(id,h.submit(id,r))
  }
  expect(()=>updateRoute(h,[mref(0).id,mref(2).sha256],'bad')).toThrow('MATERIAL_SOURCE_MISMATCH')
  expect(()=>updateRoute(h,[],'empty')).toThrow('MATERIAL_SOURCE_MISMATCH')
  expect(h.view().dispatchable).toEqual([])
  h.reopen()
  updateRoute(h,[mref(0).id,mref(1).sha256],'active')
  h.finish('draft');complete(h)
})
sample('F18','⑥ 同 ID 两版本仅精确原件生效，用名或缺摘要不得替代',h=>{
  const p=oneUpload()
  p.materials!.push({...upload(),content:'【模拟】旧版本',sha256:sha('【模拟】旧版本')})
  h.start(p)
  const r=h.dispatch('draft')
  const {p:packet}=proofPacket(h,'draft')
  h.trace.packet=packet
  expect(packet.materialRefs).toEqual(refs())
  for(const fake of [[{id:upload().name,sha256:upload().sha256}],[{id:upload().id}],
    [{id:upload().id,sha256:p.materials!.at(-1)!.sha256}]]){
    expect(h.db.matchesPacket('p',{...packet,materialRefs:fake})).toBe(false)
  }
  h.finish('draft',h.submit('draft',r));complete(h)
})
sample('F19','⑥ 调研旧路预填依据不能在换路后直接作答',h=>{
  const p=attachmentPlan(),wrong=spec('pre','B')
  wrong.basis.sources=['west-quote']
  p.nodes.find(n=>n.id==='n4')!.decision=wrong
  h.start(p);h.user(approve(h.card('decision'),{note:'甲'}))
  h.finish('n2');h.reopen()
  expect(h.get('n4').phase).toBe('waiting_external')
  expect(h.get('n4').decisionRecord).toBeUndefined()
  expect(h.view().dispatchable).toEqual([])
  updateRoute(h,['east-quote'],'new')
  h.finish('n5');complete(h)
})
sample('F20','⑥ 显式删除原件后省略旧引用需重新核准',h=>{
  h.create(oneUpload())
  revise(h,plan([product()],{materials:[]}))
  expect(h.view().validation?.status).toBe('needs_clarification')
  expect(h.get('draft').materialRefs).toBeUndefined()
  expect(()=>h.user(approve(h.card('plan')))).toThrow('VALIDATION_REQUIRED')
  revise(h,plan([{...product(),materialRefs:[]}]))
  h.user(approve(h.card('plan')))
  h.finish('draft');complete(h)
})
for(const trigger of ['wait','fail','recover'] as const)sample(trigger==='wait'?'E05':trigger==='fail'?'E06':'E07',
  '① '+trigger+' 后必须有新的本人授权且只可用一次',h=>{
    h.start(externalPlan('external_write'))
    h.answer()
    const runId=h.dispatch('effect'),initial=h.db.packet('p','effect')!
    let command:UserCommand,snaps:RecoverySnapshot[]|undefined
    if(trigger==='recover'){
      h.system({type:'recover'})
      snaps=[{runId,nodeId:'effect',planId:'p',version:1,state:'running',callId:'sim',approvalCardId:initial.approvalCardId!}]
      const audit=h.db.auditRecovery('p','effect',snaps)
      command=pausedApproval(h,'effect',runId,audit.evidence!.evidenceDigest)
      expect(()=>h.user(command)).toThrow('REVIEW_REQUIRED')
    }else {
      h.apply({actor:'worker',command:{type:trigger,nodeId:'effect',runId,reason:'【模拟】未执行'}})
      h.system({type:'tick'})
      h.trace.beforeGrant={phase:h.get('effect').phase,cards:h.view().cards,ready:h.view().dispatchable}
      expect(h.card('failure')).toBeDefined()
      command=approve(h.card('failure'))
    }
    expect(()=>h.dispatch('effect')).toThrow('NOT_READY')
    h.reopen()
    const receipt=h.user(command,'fresh',snaps)
    expect(h.user(command,'fresh',snaps).eventId).toBe(receipt.eventId)
    const next=h.dispatch('effect'),current=h.db.packet('p','effect')!
    h.trace.packets={initial,current}
    expect(current.approvalCardId).not.toBe(initial.approvalCardId)
    expect(h.get('effect').retryOfRunId).toBeUndefined()
    h.finish('effect',h.submit('effect',next))
    expect(()=>h.branch(h.meta('effect'))).toThrow('EXTERNAL_ACTION')
    expect(()=>h.dispatch('effect')).toThrow('NOT_READY')
    h.finish('draft');complete(h)
    expect(h.get('effect').runs).toHaveLength(2)
  })

for(const [id,option,nodeId,otherId] of [['F21','甲','n2','west-quote'],['F22','乙','n3','east-quote']] as const){
  sample(id,'⑥ 直接尝试从'+option+'引用另一条路线的原文',h=>{
    h.start(attachmentPlan());h.user(approve(h.card('decision'),{note:option}))
    const r=h.dispatch(nodeId)
    const initial=h.db.packet('p',nodeId)
    h.finish(nodeId,h.submit(nodeId,r))
    const wrong=attempt(()=>updateRoute(h,[otherId],'wrong'))
    const after=h.view()
    if(wrong==='accepted' && after.dispatchable.includes('n5'))h.finish('n5')
    h.trace.wrong={initial,result:wrong,decision:after.nodes.find(n=>n.id==='n4')?.decisionRecord,
      dispatchable:after.dispatchable,previews:h.view().inbox.signoffs.length}
    expect(wrong).toBe('MATERIAL_SOURCE_MISMATCH')
    expect(h.view().dispatchable).toEqual([])
    expect(h.view().inbox.signoffs).toEqual([])
    h.reopen()
    updateRoute(h,[option==='甲'?'east-quote':'west-quote'],'correct')
    h.finish('n5');complete(h)
  })
}
sample('F23','⑥ 原件未声明时不可借旧文件名授权或混入引用正文',h=>{
  const p=oneUpload()
  const invalid=Object.assign(refs()[0]!,{content:'【模拟】不允许夹带正文'})
  p.nodes[0]!.materialRefs=[invalid]
  expect(()=>h.create(p)).toThrow('BAD_MATERIAL_REF')
  const files=plan([product()],{contextFiles:['old/report.txt']})
  h.create(files)
  expect(h.view().validation?.status).toBe('needs_clarification')
  expect(()=>h.user(approve(h.card('plan')))).toThrow('VALIDATION_REQUIRED')
  files.nodes[0]!.materialRefs=[]
  revise(h,files)
  h.user(approve(h.card('plan')))
  const r=h.dispatch('draft')
  const {p:checked}=proofPacket(h,'draft')
  expect(checked.contextFiles).toEqual([])
  h.finish('draft',h.submit('draft',r));complete(h)
})
sample('F24','⑥ 换路归属不能从同节点名称继承旧材料',h=>{
  h.create(attachmentPlan())
  const next=attachmentPlan()
  const source=next.nodes[1]!
  source.exclusiveForOptionId='乙'
  delete source.materialRefs
  revise(h,next)
  h.reopen()
  expect(h.get('n2').materialRefs).toBeUndefined()
  expect(h.view().validation?.status).toBe('needs_clarification')
  expect(()=>h.user(approve(h.card('plan')))).toThrow('VALIDATION_REQUIRED')
})
