/** 【模拟】计划、证据和回执。真实核心、SQLite 事务、重放及重启。 */
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, expect } from 'vitest'
import {
  Progress, replay, project, auditMerge, copyReplanSeed, extractVerifiableHistory, inspectEvents,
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
    tools:[{id:'opaque',tags:['purchase']},{id:'verify.review',tags:[]},{id:'plain',tags:[]}]}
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
        trace.end={stage:v.stage,dispatchable:v.dispatchable,summary:v.summary,revision:v.revision,
          signatures:v.signed.length,limit:v.autoCorrectionLimit,corrections:v.corrections,history:v.decisionHistory,
          nodes:v.nodes.map(n=>[n.id,n.phase,n.version,n.status,n.branchId,n.correctionChainId])}
      }
      db.close()
    }}
}
function sample(key:string,title:string,run:(h:ReturnType<typeof rig>)=>void) {
  // A04 已按 2026-12-24 用户裁决作废，原因：与不覆盖人决规则冲突
  test.skipIf(key === 'A04')(key+' '+title,()=>{
    const temp=mkdtempSync(join(tmpdir(),'hive-trial-'))
    const trace:Record<string,unknown>={key,title,source:'【模拟】模型、任务、执行与快照，真实核心 SQLite'}
    const h=rig(join(temp,'p.db'),trace)
    try {run(h); trace.ok=true}
    catch(e){trace.ok=false;trace.error=(e as Error).message;throw e}
    finally {
      h.close()
      if(process.env.HIVE_TRIAL_TRACE) writeFileSync(join(process.env.HIVE_TRIAL_TRACE,key+'.json'),JSON.stringify(trace)+'\n')
      rmSync(temp,{recursive:true,force:true})
    }
  })
}

for(const direct of [false,true]) sample(direct?'A02':'A01','连续缩减比较范围后'+(direct?'显式撤回':'更新证据'),h=>{
  h.start(choicePlan())
  const original=h.card('decision')
  const partial=spec('2','A')
  for(const o of partial.options) delete o.ranks!.speed
  partial.basis.conflict='【模拟】口径待核'
  h.update(partial)
  h.reopen()
  const reduced=structuredClone(partial)
  delete reduced.basis.conflict
  reduced.evidenceVersion='3'
  const c=h.card('decision')
  if(direct) expect(()=>h.system({type:'withdrawDecision',cardId:c.id,version:c.version,questionVersion:c.decision!.questionVersion,
    evidenceVersion:'3',decision:reduced,reason:'【模拟】声称一致',recommendation:'A',basis:reduced.basis})).toThrow('WITHDRAWAL_NOT_ALLOWED')
  else h.update(reduced)
  expect(h.view().withdrawals??[]).toEqual([])
  expect(h.view().dispatchable).toEqual([])
  h.reopen()
  expect(()=>h.answer(original)).toThrow()
  h.update(spec('4','A'))
  expect(h.view().withdrawals).toHaveLength(1)
  h.finish('draft'); h.sign(); h.reopen()
  expect(h.get('draft').runs).toHaveLength(1)
})
sample('A03','无人满足新条件后更新相同取舍',h=>{
  h.start(choicePlan());h.answer()
  h.user({type:'correctDecision',nodeId:'choice',questionVersion:1,evidenceVersion:'1',note:'【模拟】仅限当天',revision:h.view().revision,
    condition:{id:'now',field:'days',operator:'lte',value:0,label:'当天'}})
  h.reopen();h.update(spec('2'))
  expect(h.get('choice').phase).toBe('waiting_human')
  expect(h.view().dispatchable).toEqual([])
  expect(h.view().preferences!.find(p=>p.source==='user_decision')?.active).toBe(false)
})
sample('A04','系统改荐与原答复分别归属',h=>{
  h.start(choicePlan())
  const c=h.card('decision')
  h.answer(c)
  const next=spec('2','B')
  expect(()=>h.system({type:'withdrawDecision',cardId:c.id,version:c.version,questionVersion:1,evidenceVersion:'2',
    reason:'【模拟】先答后撤',basis:next.basis,decision:next,recommendation:'B'})).toThrow('ALREADY_DECIDED')
  h.update(next)
  expect(h.view().withdrawals??[]).toEqual([])
  expect(h.view().decisionHistory!.map(r=>r.actor)).toEqual(['user','system'])
  expect(h.get('choice').decisionRecord).toMatchObject({actor:'system',selectedOptionId:'B'})
  h.finish('draft');h.sign();h.reopen()
  expect(h.get('draft').runs).toHaveLength(1)
})
sample('A04R','系统改荐重新出卡，原答复仍归用户',h=>{
  h.start(choicePlan())
  h.answer()
  const prior=h.get('choice').decisionRecord
  h.update(spec('2','B'))
  h.reopen()
  expect(h.get('choice').decisionRecord).toEqual(prior)
  expect(h.view().decisionHistory!.map(r=>r.actor)).toEqual(['user'])
  expect(h.view().withdrawals??[]).toEqual([])
  const card=h.card('decision')
  expect(card.decision).toMatchObject({questionVersion:2,evidenceVersion:'2'})
  expect(h.view().dispatchable).toEqual([])
  h.answer(card)
  expect(h.get('choice').decisionRecord).toMatchObject({actor:'user',selectedOptionId:'A'})
  h.finish('draft');h.sign();h.reopen()
  expect(h.get('draft').runs).toHaveLength(1)
})
sample('A05','落选来源和共用材料汇合',h=>{
  const research=node('research',['common','onlyB'],{kind:'decision',capability:'human.choose',choices:['A','B'],researchEvidenceNodeIds:['common','onlyB']})
  h.start(plan([decision(),node('common',[],{reusable:true}),node('onlyB',['choice'],{exclusiveForOptionId:'B'}),research,product('draft',['research'])]))
  h.answer();h.finish('common')
  h.trace.projected=h.get('research').researchEvidenceNodeIds
  h.system({type:'updateEvidence',nodeId:'research',expectedPhase:'waiting_external',expectedRevision:h.view().revision,decision:spec('new','A')})
  expect(h.get('research').researchEvidenceNodeIds).toEqual(['common'])
  h.finish('draft');h.sign();h.reopen()
  expect(h.get('onlyB').runs).toHaveLength(0)
})
for (const granted of [true,false]) sample(granted?'A06':'A07',granted?'无关键词购买工具只获购买授权':'共用工具待授权不可报已备好',h=>{
  h.start(plan([node('opaque',[],{kind:'tool',toolId:'opaque',purpose:'material',...(granted?{requiresExplicitAuthorization:true}:{reusable:true})}),
    decision(),product('draft',['choice'])],{authorization:{capabilities:['opaque','ai.compose'],denyToolTags:[],scope:'simulation',allowPurchase:granted}}))
  h.trace.waiting=h.view().summary
  if(granted){h.answer();h.finish('opaque');expect(h.get('opaque').phase).toBe('done');expect(h.get('opaque').runs).toHaveLength(1)}
  else {expect(h.view().summary).not.toContain('已备好');expect(h.view().dispatchable).toEqual([])}
})
sample('A08','历史事件计划号与正文不符',h=>{
  h.create(plan([product()],{materials:[{name:'【模拟】不应跨计划'}]}))
  const e=h.events()[0]!
  if(e.command.type==='create') e.command.plan.id='q'
  const v=extractVerifiableHistory([e],'WRONG_PLAN')
  h.trace.extracted=v
  expect(inspectEvents([e]).ok).toBe(false)
  expect(copyReplanSeed([e],'new').ok).toBe(false)
  expect(v.materials).toEqual([])
})
sample('A09','退役核回身份和两次批准快照独立留存',h=>{
  h.start(plan([product()]))
  const first=h.dispatch('draft');h.system({type:'recover'})
  const card=h.card('recovery')
  const a:RecoverySnapshot={runId:first,planId:'p',nodeId:'draft',state:'running',callId:'call-a',version:1}
  const request=(snaps:RecoverySnapshot[])=>{
    const audit=h.db.auditRecovery('p','draft',snaps)
    return approve(h.card('recovery'),{confirmedStopped:true,oldRunId:audit.oldRunId!,stoppedRunIds:audit.requiredRunIds,evidenceDigest:audit.evidence!.evidenceDigest})
  }
  h.user(request([a]),'first',[a])
  const second=h.dispatch('draft');h.system({type:'recover'})
  const retired:RecoverySnapshot={...a,state:'failed',retirement:{stoppedRunIds:[first],approvalCardId:card.id,nextRunId:second}}
  const b:RecoverySnapshot={...a,runId:second,callId:'call-b'}
  const bad=[{...retired,callId:'other'},b]
  const good=[retired,b]
  const cmd=request(good)
  const badAudit=h.db.auditRecovery('p','draft',bad)
  h.trace.bad=badAudit
  const direct=badAudit.ok ? request(bad) : cmd
  expect(()=>h.user(direct,'wrong',bad)).toThrow('REVIEW_REQUIRED')
  expect(h.trace.bad).toMatchObject({frozen:true})
  h.user(cmd,'second',good)
  expect(h.events().find(e=>e.requestId==='first')!.recoverySnapshots).toEqual([a])
  h.finish('draft');h.sign();h.reopen()
  expect(h.get('draft').runs).toHaveLength(3)
})

function story(limit?:number) {
  return plan([node('notes'),node('outline'),product('draft',['outline','notes']),node('check',['draft'],{kind:'tool',purpose:'check',toolId:'verify.review',capability:'verify.review'})],
    {authorization:{capabilities:['ai.compose','verify.review'],denyToolTags:[],scope:'simulation'},...(limit!==undefined&&{autoCorrectionLimit:limit})})
}
for(const limit of [0,1,2,undefined]) sample('B'+(limit===undefined?'D':limit),'创作分叉上限 '+String(limit??'默认'),h=>{
  const cap=limit??1
  h.start(story(limit));h.finish('notes');h.finish('outline')
  const stable=h.get('notes').current
  expect(h.view().autoCorrectionLimit).toBe(cap)
  for(let i=0;i<=cap;i++){
    const runId=h.submit('draft')
    const target=i===0?'outline':'draft'
    const source=h.get(target)
    const verify=h.reject('draft',{nodeId:target,instruction:'【模拟】回应开头',evidence:[{
      nodeId:target,runId:source.current!,version:source.version,
      sha256:source.outputs.at(-1)!.artifacts[0]!.sha256,quote:'【模拟】',
    }]},runId,'verify-'+i)
    const current=h.view().corrections!.at(-1)!
    expect(current.id).toBe(verify.eventId)
    expect(current.chainId).toBe(h.view().corrections![0]!.chainId)
    expect(current.attempt).toBe(Math.min(i+1,cap))
    h.reopen()
    if(i<cap){
      expect(current.status).toBe('applied')
      if(!i){
        expect(current.affectedNodeIds).toEqual(['outline','draft','check'])
        expect(current.reusedNodeIds).toEqual(['notes'])
        h.finish('outline')
      }
    }
  }
  const waiting=h.view().corrections!.at(-1)!
  expect(waiting.status).toBe('needs_user')
  expect(h.view().dispatchable).toEqual([])
  const meta=h.meta(waiting.nodeId,{action:'retry',correctionId:waiting.id,instruction:'【模拟】把结尾改成对白'})
  h.trace.preview=h.preview(meta)
  const grant=h.branch(meta,'once')
  expect(h.branch(meta,'once')).toMatchObject({eventId:grant.eventId,duplicate:true})
  expect(()=>h.branch(meta,'twice')).toThrow('STALE_REVISION')
  h.reopen()
  if(!cap) h.finish('outline')
  const draftRun=h.dispatch('draft')
  expect(h.db.packet('p','draft')!.approvalCardId).toBe(grant.eventId)
  h.submit('draft',draftRun); h.finish('draft',draftRun);h.finish('check');h.sign()
  expect(h.get('notes').current).toBe(stable)
  expect(h.view().stage).toBe('signed')
  expect(h.get('draft').runs).toHaveLength(cap+2)
  h.reopen()
})
sample('B3','活动清单一次成功及用户预览后重来',h=>{
  h.start(plan([node('venue'),product('list',['venue'])],{name:'【模拟】交流会', goal:'【模拟】为交流会做物料清单'}))
  h.finish('venue');h.reject('list');h.finish('list')
  const old=h.card('signoff'), meta=h.meta('list',{action:'revise',instruction:'【模拟】补充无障碍指引'})
  const before=h.events()
  const preview=h.preview(meta)
  h.trace.preview=preview
  expect(preview).toMatchObject({allowed:true,attempt:1,limit:1,affectedNodeIds:['list'],reusedNodeIds:['venue'],estimatedMinutes:2})
  expect(h.events()).toEqual(before)
  const issue=h.branch(meta)
  expect(h.view().corrections!.at(-1)!.previous[0]!.runId).toBe(old.manifest![0]!.runId)
  expect(()=>h.sign(old)).toThrow('STALE_CARD')
  const run=h.dispatch('list')
  expect(h.db.packet('p','list')).toMatchObject({version:3,instruction:meta.instruction,approvalCardId:issue.eventId})
  h.submit('list',run);h.finish('list',run)
  expect(()=>h.user(approve(h.card('signoff'),{previewed:old.manifest!}))).toThrow('PREVIEW_MISMATCH')
  h.sign();h.reopen()
  expect(h.get('venue').runs).toHaveLength(1)
  expect(h.get('list').outputs).toHaveLength(3)
})
sample('B4','明确转交人和停止单支',h=>{
  h.start(plan([product('one'),product('other')]))
  h.reject('one',{needsHuman:true,help:'【模拟】请补充日期',evidence:[]})
  const waiting=h.view().corrections![0]!
  expect(waiting).toMatchObject({status:'needs_user',help:'【模拟】请补充日期',attempt:0})
  expect(h.view().dispatchable).toEqual(['other'])
  h.branch(h.meta('one',{action:'stop',correctionId:waiting.id}))
  h.finish('other')
  expect(h.view().dispatchable).toEqual([])
  expect(h.view().corrections!.at(-1)!.status).toBe('stopped')
  expect(()=>h.user({type:'resume',nodeId:'one'})).toThrow('CORRECTION_PENDING')
  h.reopen()
})

sample('C01','仅改次数、零值继承、旧确认和非法范围',h=>{
  for(const value of [-1,0.1,Number.MAX_SAFE_INTEGER+1,NaN,Infinity,null,'1']){
    expect(()=>h.create(story(value as number))).toThrow('BAD_CORRECTION_LIMIT')
  }
  h.create(story(2))
  const old=h.card('plan')
  h.apply({actor:'chief',command:{type:'reviseDraft',baseDraftRevision:1,plan:story(0)}})
  h.apply({actor:'chief',command:{type:'reviseDraft',baseDraftRevision:2,plan:story()}})
  expect(h.view().autoCorrectionLimit).toBe(0)
  expect(()=>h.user(approve(old))).toThrow('STALE_CARD')
  expect(()=>h.user(approve(h.card('plan'),{autoCorrectionLimit:1}))).toThrow('SCOPE_MISMATCH')
  h.user(approve(h.card('plan'),{autoCorrectionLimit:0}))
  h.reopen()
  expect(h.view().confirmation!.autoCorrectionLimit).toBe(0)
})
sample('C02','预算触顶与独立检查用量去重',h=>{
  h.start(plan([product()],{budget:{tokens:120,usd:0.5}}))
  const runId=h.submit('draft')
  const usage={tokens:100+20, usd:0.4+0.1}
  const check={type:'verify' as const,nodeId:'draft',runId,reason:'【模拟】成品检查需修正',ok:false,usage}
  const first=h.system(check,'verify')
  expect(h.view().stage).toBe('tripped')
  expect(h.view().corrections![0]).toMatchObject({status:'needs_user',attempt:0,actions:[]})
  expect(h.system(check,'verify')).toMatchObject({duplicate:true,eventId:first.eventId})
  expect(h.view().usage).toMatchObject(usage)
  expect(h.view().executionCount).toBe(1)
  h.reopen()
  h.user(approve(h.card('budget'),{extend:{tokens:20,usd:0.1}}))
  expect(()=>h.system(check,'again')).toThrow('STALE_RUN')
  expect(h.view().usage).toMatchObject(usage)
  expect(h.view().dispatchable).toEqual([])
  h.branch(h.meta('draft',{action:'retry',correctionId:first.eventId}))
  h.finish('draft');h.sign();h.reopen()
  expect(h.system(check,'verify').duplicate).toBe(true)
  expect(h.view().usage).toMatchObject(usage)
  expect(h.view().executionCount).toBe(2)
})
sample('C03','同一失败同时核验、两端批准和迟到执行',h=>{
  h.start(plan([product()]))
  const second=new Progress(h.path,{...h.options, deviceId:'dev2'})
  try {
    const runId=h.submit('draft')
    const req:Request={actor:'system',command:{type:'verify',nodeId:'draft',runId,ok:false,reason:'【模拟】返工'}}
    const once=h.apply(req,'verify')
    expect(h.apply(req,'verify',undefined,second)).toMatchObject({duplicate:true,eventId:once.eventId})
    expect(()=>h.apply(req,'v2',undefined,second)).toThrow('STALE_RUN')
    expect(h.view().corrections).toHaveLength(1)
    const next=h.dispatch('draft')
    expect(()=>h.apply({actor:'worker',command:{type:'submit',nodeId:'draft',runId,result:result('late')}})).toThrow('STALE_RUN')
    h.submit('draft',next);h.reject('draft',undefined,next)
    const waiting=h.view().corrections!.at(-1)!
    const input=h.meta('draft',{action:'supplement',correctionId:waiting.id,instruction:'【模拟】补充依据'})
    const req2:Request={actor:'user',command:{type:'correctBranch',...input}}
    const granted=h.apply(req2,'grant')
    expect(h.apply(req2,'grant',undefined,second)).toMatchObject({eventId:granted.eventId,duplicate:true})
    expect(()=>h.apply(req2,'other',undefined,second)).toThrow('STALE_REVISION')
    expect(()=>h.branch({...input,revision:h.view().revision})).toThrow('STALE_CORRECTION')
    expect(()=>h.branch({...input,instruction:'【模拟】串改'},'grant')).toThrow('REQUEST_COLLISION')
    expect(h.get('draft').instruction).toContain('补充依据')
    h.reopen()
    h.reject('draft')
    expect(h.view().corrections!.at(-1)).toMatchObject({status:'needs_user',attempt:1,chainId:once.eventId})
    expect(h.view().dispatchable).toEqual([])
    expect(h.get('draft').runs).toHaveLength(3)
  }finally{second.close()}
})
sample('C04','沿依赖换根、扩大范围、自定义三次',h=>{
  h.start(plan([node('a'),node('b',['a']),product('draft',['b'])],{autoCorrectionLimit:3}))
  h.finish('a');h.finish('b')
  for(const [i,id] of ['draft','b','a','draft'].entries()){
    h.reject('draft',{nodeId:id})
    expect(h.view().corrections!.at(-1)!.attempt).toBe(Math.min(i+1,3))
    h.reopen()
    if(id==='a') h.finish('a')
    if(id==='a'||id==='b')h.finish('b')
  }
  expect(new Set(h.view().corrections!.map(r=>r.chainId)).size).toBe(1)
  expect(h.view().corrections!.at(-1)!.status).toBe('needs_user')
  expect(h.view().dispatchable).toEqual([])
})
sample('C05','回溯不可跨越已明确的人决',h=>{
  h.start(plan([node('source'),node('choose',['source'],{kind:'decision',decision:spec()}),product('draft',['choose'])]))
  h.finish('source');const old=h.card('decision');h.answer(old)
  const fail=h.reject('draft',{nodeId:'source'})
  expect(h.view().corrections!.at(-1)).toMatchObject({status:'needs_user',attempt:0})
  expect(h.get('choose').decisionRecord!.actor).toBe('user')
  h.branch(h.meta('source',{action:'restart',correctionId:fail.eventId}))
  h.finish('source')
  expect(h.get('choose').phase).toBe('waiting_human')
  expect(()=>h.answer(old)).toThrow()
  h.answer();h.finish('draft');h.sign();h.reopen()
})
sample('C06','注册购买已执行不可从上游重放',h=>{
  h.start(plan([node('source'),node('purchase',['source'],{kind:'tool',purpose:'material',toolId:'opaque'}),product('draft',['purchase'])],
    {authorization:{capabilities:['ai.compose','opaque'],scope:'simulation',allowPurchase:true,denyToolTags:[]}}))
  h.finish('source');h.finish('purchase')
  h.reject('draft',{nodeId:'source'})
  const r=h.view().corrections!.at(-1)!
  expect(r).toMatchObject({status:'needs_user',attempt:0,actions:['stop']})
  const input=h.meta('source',{action:'retry',correctionId:r.id})
  expect(h.preview(input).blockers).toContain('EXTERNAL_ACTION')
  expect(()=>h.branch(input)).toThrow('EXTERNAL_ACTION')
  expect(h.get('purchase').runs).toHaveLength(1)
})
sample('C07','运行中及中断未核回不能重开',h=>{
  h.start(plan([node('source'),product('draft',['source'])]))
  h.finish('source');const runId=h.dispatch('draft')
  for(const interrupted of [false,true]){
    if(interrupted)h.system({type:'recover'})
    const meta=h.meta('source')
    expect(h.preview(meta).blockers).toContain('REVIEW_REQUIRED')
    expect(()=>h.branch(meta)).toThrow('REVIEW_REQUIRED')
  }
  expect(h.card('recovery').runId).toBe(runId)
  expect(h.view().dispatchable).toEqual([])
  h.reopen()
})
sample('C08','核回 A 后人工分叉，B 中断只核 B',h=>{
  h.start(plan([product()],{autoCorrectionLimit:0}))
  const first=h.dispatch('draft');h.system({type:'recover'})
  const out=result('reconciled')
  h.system({type:'reconcile',nodeId:'draft',runId:first,version:1,reason:'【模拟】已核回',result:out})
  const held=h.reject('draft',undefined,first)
  const grant=h.branch(h.meta('draft',{action:'retry',correctionId:held.eventId}))
  const second=h.dispatch('draft')
  expect(h.db.packet('p','draft')!.approvalCardId).toBe(grant.eventId)
  h.system({type:'recover'})
  const snaps:RecoverySnapshot[]=[
    {planId:'p',nodeId:'draft',runId:first,callId:'c1',version:1,state:'ready',sha256:out.artifacts[0]!.sha256},
    {planId:'p',nodeId:'draft',runId:second,callId:'c2',version:2,state:'running'},
  ]
  const audit=h.db.auditRecovery('p','draft',snaps)
  h.trace.audit=audit
  expect(audit.requiredRunIds).toEqual([second])
  h.user(approve(h.card('recovery'),{oldRunId:second,stoppedRunIds:[second],confirmedStopped:true,evidenceDigest:audit.evidence!.evidenceDigest}),'recover-b',snaps)
  h.finish('draft');h.sign();h.reopen()
})
sample('C09','越界来源、旧证据和旧执行包',h=>{
  h.start(plan([node('other'),product()]))
  h.finish('other')
  const runId=h.dispatch('draft'),packet=h.db.packet('p','draft')!
  h.submit('draft',runId)
  expect(()=>h.reject('draft',{nodeId:'other'},runId)).toThrow('BAD_CORRECTION_SOURCE')
  expect(()=>h.reject('draft',{nodeId:'draft',evidence:[{nodeId:'draft',runId,version:99,sha256:sha('bad'),quote:'【模拟】'}]},runId)).toThrow('STALE_REVIEW')
  expect(h.view().corrections).toEqual([])
  h.reject('draft',undefined,runId)
  expect(h.db.matchesPacket('p',packet)).toBe(false)
  expect(h.get('draft').outputs[0]!.check!.ok).toBe(false)
  h.finish('draft');h.sign()
})
sample('C10','旧产物可回看但重拟只带当前稿',h=>{
  h.start(plan([node('source'),product('draft',['source'])]))
  h.finish('source');h.finish('draft')
  const first=h.get('draft').outputs[0]!
  h.branch(h.meta('draft'));h.finish('draft')
  const latest=h.get('draft').outputs.at(-1)!
  const copy=copyReplanSeed(h.events(),'new')
  expect(copy.ok).toBe(true)
  if(copy.ok){
    const names=copy.seed.materials.map(m=>m.name)
    expect(names).not.toContain(first.artifacts[0]!.path)
    expect(names).toContain(latest.artifacts[0]!.path)
  }
  expect(h.view().corrections![0]!.previous[0]!.runId).toBe(first.runId)
  h.sign();h.reopen()
})
sample('C11','首次纠正后反复失败的周期上限',h=>{
  h.start(plan([product()],{autoCorrectionLimit:4}))
  for(let i=0;i<5;i++){h.reject('draft');h.reopen()}
  expect(h.view().stage).toBe('active')
  expect(h.get('draft').runs).toHaveLength(5)
  expect(h.view().corrections!.at(-1)).toMatchObject({status:'needs_user',attempt:4})
})
sample('C12','旧事件没有试用版标记时按原逻辑重放',h=>{
  h.start(plan([product()]))
  h.reject('draft')
  const legacy=h.events().map(e=>{delete e.correctionVersion;return e})
  const v=replay(legacy)
  expect(v.autoCorrectionLimit).toBeUndefined()
  expect(v.corrections).toBeUndefined()
  expect(v.nodes[0]).toMatchObject({phase:'needs_rework',version:2})
})
sample('C13','已签收节点拒绝分叉，不相关任务可继续',h=>{
  h.start(plan([product('a'),node('gate',['a'],{kind:'signoff'}),product('b')]))
  h.finish('a');h.sign()
  expect(h.preview(h.meta('a')).blockers).toContain('SIGNED')
  expect(()=>h.branch(h.meta('a'))).toThrow('SIGNED')
  h.finish('b');h.sign();h.reopen()
  expect(h.view().signed).toHaveLength(2)
})
sample('C14','真实事务中显式删空后修订省略仍为空',h=>{
  const file={name:'【模拟】清单.csv'}
  h.create(plan([product()],{materials:[file],fromSummary:{materials:[file],inheritedApproval:false}}))
  h.apply({actor:'chief',command:{type:'reviseDraft',baseDraftRevision:1,plan:plan([product()],{materials:[]})}})
  h.apply({actor:'chief',command:{type:'reviseDraft',baseDraftRevision:2,plan:plan([product()])}})
  h.reopen()
  expect(h.view().materials).toEqual([])
  expect(h.view().fromSummary!.materials).toEqual([file])
  expect(extractVerifiableHistory(h.events(),'test').materials).toEqual([])
})

sample('C15','共同上游两次在途失败仅一张有效待办',h=>{
  h.start(plan([node('source'),product('a',['source']),product('b',['source'])]))
  h.finish('source')
  const a=h.dispatch('a'),b=h.dispatch('b')
  h.submit('a',a);h.reject('a',{nodeId:'source'},a)
  const first=h.view().corrections![0]!
  expect(first.actions).toEqual([])
  expect(h.preview(h.meta('source',{correctionId:first.id})).blockers).toContain('REVIEW_REQUIRED')
  h.submit('b',b);h.reject('b',{nodeId:'source'},b)
  expect(h.view().corrections!.filter(c=>c.status==='needs_user')).toHaveLength(1)
  h.branch(h.meta('source',{action:'retry',correctionId:first.id}))
  h.finish('source');h.finish('a');h.finish('b');h.sign()
  h.reopen()
  expect(h.view().corrections!.filter(c=>c.status==='needs_user')).toHaveLength(0)
})
sample('C16','两份独立材料共享后续汇合，分别纠正一次',h=>{
  h.start(plan([node('a'),node('b'),product('draft',['a','b'])]))
  h.reject('a');h.reject('b')
  const records=h.view().corrections!
  expect(new Set(records.map(c=>c.chainId)).size).toBe(2)
  expect(records.map(c=>c.attempt)).toEqual([1,1])
  h.finish('a');h.finish('b')
  expect(h.view().dispatchable).toEqual(['draft'])
  h.finish('draft');h.sign();h.reopen()
})
sample('C17','显签重开两稿只重跑选中稿',h=>{
  h.start(plan([product('a'),product('b'),node('sign',['a','b'],{kind:'signoff'})]))
  h.finish('a');h.finish('b')
  const old=h.card('signoff'), prior=h.get('b').current
  h.branch(h.meta('a'))
  expect(()=>h.sign(old)).toThrow('STALE_CARD')
  h.finish('a')
  expect(()=>h.user(approve(h.card('signoff'),{previewed:old.manifest!}))).toThrow('PREVIEW_MISMATCH')
  expect(h.get('b').current).toBe(prior)
  h.sign();h.reopen()
})
sample('C18','错计划历史实际写拦截和健康列表隔离',h=>{
  h.create(plan([product()]))
  const event=h.events()[0]!
  const invalid={...event,id:'bad',planId:'invalid'}
  const sql=new DatabaseSync(h.path)
  try{
    sql.prepare('INSERT INTO progress_events VALUES (?,?,?,?,?,?)').run(event.workspaceId,'invalid',1,'bad',event.requestId,JSON.stringify(invalid))
  }finally{sql.close()}
  const original=h.db.events('invalid')
  h.trace.isolated=h.db.inspect('invalid')
  expect(h.db.inspectAll().map(r=>r.ok)).toEqual([false,true])
  expect(()=>h.db.apply('invalid','wrong',{actor:'user',command:{type:'correctBranch',nodeId:'draft',revision:1,action:'restart'}})).toThrow('WRONG_PLAN')
  expect(h.db.events('invalid')).toEqual(original)
})

sample('C19','提前交人后一次授权不开放剩余额度',h=>{
  h.start(plan([product()],{autoCorrectionLimit:2}))
  const need=h.reject('draft',{needsHuman:true,help:'【模拟】请明确受众'})
  h.branch(h.meta('draft',{action:'retry',instruction:'【模拟】面向家庭',correctionId:need.eventId}))
  h.reject('draft')
  h.reopen()
  expect(h.view().corrections!.at(-1)).toMatchObject({status:'needs_user',attempt:0,chainId:need.eventId})
  expect(h.view().dispatchable).toEqual([])
  expect(h.view().executionCount).toBe(2)
})
