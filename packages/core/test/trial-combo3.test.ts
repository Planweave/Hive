/** 【模拟】计划、证据和回执。真实核心、SQLite 事务、重放及重启。 */
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, expect } from 'vitest'
import {
  Progress, replay, project, auditMerge, copyReplanSeed, extractVerifiableHistory,
  type MaterialRef, type DraftMaterial, type Event, type UsageCommand,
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
  function apply(request:Request, key='combo3-'+ ++seq, snaps?:RecoverySnapshot[], writer=db) {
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
        trace.end={usage:v.usage,unknown:v.usageUnknown,stage:v.stage,dispatchable:v.dispatchable,summary:v.summary,revision:v.revision,executionCount:v.executionCount,
          signatures:v.signed.length,limit:v.autoCorrectionLimit,corrections:v.corrections,history:v.decisionHistory,
          nodes:v.nodes.map(n=>[n.id,n.phase,n.version,n.status,n.branchId,n.correctionChainId])}
      }
      db.close()
    }}
}
function sample(key:string,title:string,run:(h:ReturnType<typeof rig>)=>void) {
  test(key+' '+title,()=>{
    const temp=mkdtempSync(join(tmpdir(),'hive-combo3-'))
    const trace:Record<string,unknown>={key,title,source:'【模拟】模型、任务、执行与快照，真实核心 SQLite'}
    const h=rig(join(temp,'p.db'),trace)
    try {run(h); trace.ok=true}
    catch(e){trace.ok=false;trace.error=(e as Error).message;throw e}
    finally {
      h.close()
      if(process.env.HIVE_COMBO3_TRACE) writeFileSync(join(process.env.HIVE_COMBO3_TRACE,key+'.json'),JSON.stringify(trace)+'\n')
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
const review=(id='review',source='story')=>node(id,[source],{kind:'tool',purpose:'check',toolId:'verify.review',capability:'verify.review'})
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

function previous(key:string,legacy=false):Event[] {
  const path=key==='C02'?'fixtures/hive-trial-combo2/trial34.jsonl':
    legacy?'fixtures/hive-trial-core-v3/before-material.jsonl':'fixtures/hive-trial-combo2/after.jsonl'
  const row=readFileSync(new URL(path,import.meta.url),'utf8').trim().split('\n').map(s=>JSON.parse(s)).find(r=>r.key===key)
  expect(row).toBeDefined()
  return row.events
}
function prefix(h:Rig,key:string,count:number,legacy=false){
  const events=previous(key,legacy).slice(0,count)
  const db=new DatabaseSync(h.path)
  try{
    const insert=db.prepare('INSERT INTO progress_events VALUES (?,?,?,?,?,?)')
    for(const e of events)insert.run(e.workspaceId,e.planId,e.revision,e.id,e.requestId,JSON.stringify(e))
  }finally{db.close()}
  expect(h.events()).toEqual(events)
  h.trace.prefix={key,count,legacy,sha256:sha(JSON.stringify(events))}
  h.reopen()
}
function sourcePlan(key:string){
  const first=previous(key)[0]!.command
  if(first.type!=='create')throw Error('Expected create')
  return structuredClone(first.plan)
}
for(const [id,phase] of [['G01','done'],['G02','ready'],['G03','running'],['G04','submitted']] as const){
  sample(id,'⑥ G05 原图重新选择乙，原稿 '+phase,h=>{
    prefix(h,'G05',{done:10,ready:7,running:8,submitted:9}[phase])
    const before=h.get('draft'),old=h.card('signoff')
    const original=before.runs[0]?.id
    const meta=h.meta('choice'),preview=h.preview(meta)
    const changed=attempt(()=>h.branch(meta))
    h.trace.change={preview,changed,before,old}
    h.reopen()
    if(phase==='running'||phase==='submitted'){
      expect(changed).toBe('REVIEW_REQUIRED')
      expect(preview.blockers).toContain('REVIEW_REQUIRED')
      if(phase==='running')h.submit('draft',original)
      h.finish('draft',original)
      complete(h)
      return
    }
    expect(changed).toBe('accepted')
    choose(h,'B')
    const first=checkpoint(h)
    const early=phase==='ready'?attempt(()=>h.dispatch('draft')):undefined
    h.trace.route={first,early}
    if(early==='accepted')h.trace.premature=h.db.packet('p','draft')
    expect(early).not.toBe('accepted')
    h.finish('only')
    const stale=h.card('signoff')
    if(stale&&old)h.trace.unsafe=attempt(()=>h.user(approve(stale,{previewed:old.manifest!})))
    expect(h.trace.unsafe).not.toBe('accepted')
    expect(h.view().dispatchable).toEqual(['draft'])
    if(old)expect(()=>h.sign(old)).toThrow('STALE_CARD')
    const r=h.dispatch('draft')
    const packet=h.db.packet('p','draft')!
    h.trace.packet=packet
    expect(packet.inputs.map(i=>i.id)).toEqual(['common','only'])
    expect(packet.inputs[1]!.output?.runId).toBe(h.get('only').current)
    expect(packet.version).toBeGreaterThan(before.version)
    expect(preview.affectedNodeIds).toContain('draft')
    expect(preview.reusedNodeIds).toContain('common')
    if(original)expect(()=>h.submit('draft',original)).toThrow('STALE_RUN')
    h.finish('draft',h.submit('draft',r))
    if(old)expect(()=>h.user(approve(h.card('signoff'),{previewed:old.manifest!}))).toThrow('PREVIEW_MISMATCH')
    complete(h)
    expect(h.get('common').runs).toHaveLength(1)
  })
}
for(const [id,root] of [['G05','side'],['G06','choice']] as const)sample(id,'⑥ 已选乙，重开 '+root+' 核对实际输入与独立件',h=>{
  const p=sourcePlan('G05')
  p.nodes.push(product('independent'))
  h.start(p)
  choose(h,'B');choose(h,'A','side')
  h.finish('common');h.finish('only');h.finish('draft');h.finish('independent')
  const independent=h.get('independent').current, old=h.card('signoff')
  h.trace.preview=h.preview(h.meta(root))
  h.branch(h.meta(root))
  choose(h,'A',root)
  h.reopen()
  if(h.view().dispatchable.includes('only'))h.finish('only')
  const r=h.dispatch('draft'),pkt=h.db.packet('p','draft')!
  h.trace.packet=pkt
  expect(pkt.inputs.map(i=>i.id)).toEqual(root==='choice'?['common']:['common','only'])
  h.finish('draft',h.submit('draft',r))
  expect(h.get('independent').current).toBe(independent)
  expect(()=>h.sign(old)).toThrow('STALE_CARD')
  complete(h)
})
sample('G07','⑥ 经另一决定的落选路径重开 side 时复用稿件',h=>{
  prefix(h,'G05',10)
  const before=h.get('draft').current
  const meta=h.meta('side')
  h.trace.preview=h.preview(meta)
  h.branch(meta);choose(h,'B','side');h.reopen()
  expect(h.get('draft').current).toBe(before)
  complete(h)
})
sample('G08','⑥ 重开判断的上游后再选乙，新增间接输入',h=>{
  const p=sourcePlan('G05')
  p.nodes.unshift(node('source'))
  p.nodes.find(n=>n.id==='choice')!.dependsOn=['source']
  p.nodes.find(n=>n.id==='choice')!.requireUserDecision=true
  p.nodes.push(product('final',['draft']))
  h.start(p)
  choose(h,'A','side')
  h.finish('source');choose(h,'A')
  h.finish('common');h.finish('draft');h.finish('final')
  const meta=h.meta('source')
  h.trace.preview=h.preview(meta)
  h.branch(meta);h.finish('source');choose(h,'B');h.finish('only');h.reopen()
  h.trace.before=checkpoint(h)
  expect(h.view().dispatchable).toEqual(['draft'])
  h.finish('draft');h.finish('final');complete(h)
  expect(h.get('draft').runs).toHaveLength(2)
  expect(h.get('final').runs).toHaveLength(2)
})

function siblings(extra=false){
  const p=sourcePlan('V01')
  p.nodes.find(n=>n.id==='sign')!.dependsOn=['story']
  if(extra)p.nodes.push(product('other'))
  return p
}
for(const [id,scenario] of [['V01','early'],['V02','stop'],['V03','other'],['V04','pass'],['V05','recheck'],['V06','reject']] as const){
  sample(id,'⑤ 显式签收与专门检查平级 '+scenario,h=>{
    h.start(siblings(scenario==='other'));h.finish('story')
    const early=h.card('signoff')
    h.trace.initial=checkpoint(h)
    if(scenario==='early'&&early){
      h.trace.premature=attempt(()=>h.sign(early))
      h.reopen()
    }
    if(scenario==='stop'||scenario==='other'){
      if(scenario==='other')h.finish('other')
      h.reject('review');h.reopen()
      h.trace.failed=checkpoint(h)
      resolveIssue(h,'review','stop')
      h.reopen()
      const final=checkpoint(h)
      const story=h.get('story'), output=story.outputs[0]!
      const attempted=output.artifacts.map(a=>({...a,nodeId:story.id,version:story.version,runId:output.runId}))
      const direct=attempt(()=>h.user({type:'decide',cardId:'p:2',version:2,approve:true,previewed:attempted}))
      h.trace.afterStop={final,direct}
      expect(direct).toBe(scenario==='other'?'PREVIEW_MISMATCH':'STALE_CARD')
      if(scenario==='other'){
        expect(h.card('signoff').targets).toEqual(['other'])
        h.sign()
      }
      h.reopen()
      expect(h.view().stage).toBe('stopped')
      expect(h.view().signed.flatMap(r=>r.manifest.map(m=>m.nodeId))).toEqual(scenario==='other'?['other']:[])
      return
    }
    if(scenario==='early'){
      expect(early).toBeUndefined()
      expect(h.view().signed).toEqual([])
    }
    h.finish('review')
    const valid=h.card('signoff')
    expect(valid.targets).toEqual(['story'])
    if(scenario==='recheck'){
      h.branch(h.meta('review'));h.reopen()
      h.trace.reopened=checkpoint(h)
      expect(()=>h.sign(valid)).toThrow('STALE_CARD')
      expect(h.view().inbox.signoffs).toEqual([])
      h.finish('review')
    }
    if(scenario==='reject'){
      h.user(approve(valid,{approve:false,note:'【模拟】重新写'}))
      h.finish('story')
      expect(h.view().inbox.signoffs).toEqual([])
      h.finish('review')
    }
    complete(h)
    expect(early).toBeUndefined()
  })
}
sample('V07','⑤ 一件两次适用检查，必须都通过',h=>{
  const p=siblings()
  p.nodes.push(review('second'))
  h.start(p);h.finish('story');h.finish('review')
  h.trace.partial=checkpoint(h)
  expect(h.view().inbox.signoffs).toEqual([])
  h.finish('second');complete(h)
})
sample('V08','⑤ 落选支的检查不阻止显签',h=>{
  const p=siblings()
  p.nodes.unshift(decision())
  Object.assign(p.nodes.find(n=>n.id==='review')!,{exclusiveDecisionNodeId:'choice',exclusiveForOptionId:'B'})
  h.start(p);choose(h,'A');h.finish('story');complete(h)
  expect(h.get('review').runs).toEqual([])
})
sample('V09','⑤ 原本已出卡，改选后新增该稿适用的检查',h=>{
  const p=siblings()
  p.nodes.unshift(decision())
  Object.assign(p.nodes.find(n=>n.id==='review')!,{exclusiveDecisionNodeId:'choice',exclusiveForOptionId:'B'})
  h.start(p);choose(h,'A');h.finish('story')
  const old=h.card('signoff')
  switchTo(h,'B');h.reopen()
  h.trace.changed=checkpoint(h)
  expect(()=>h.sign(old)).toThrow('STALE_CARD')
  expect(h.view().inbox.signoffs).toEqual([])
  h.finish('review');complete(h)
  expect(h.get('story').runs).toHaveLength(1)
})
sample('V10','⑤ 一个显式合签门，一件检查停用后只签独立件',h=>{
  const p=siblings(true)
  p.nodes.find(n=>n.id==='sign')!.dependsOn.push('other')
  h.start(p);h.finish('story');h.finish('other')
  h.reject('review');resolveIssue(h,'review','stop');h.reopen()
  h.trace.remaining=checkpoint(h)
  expect(h.card('signoff').targets).toEqual(['other'])
  h.sign();h.reopen()
  expect(h.view().stage).toBe('stopped')
})
sample('H01','⑥ B01 第十四事件后停止 S，重拟仅复制 T',h=>{
  prefix(h,'B01',14)
  h.trace.before=checkpoint(h)
  resolveIssue(h,'S','stop')
  h.reopen()
  const seed=copyReplanSeed(h.events(),'new')
  const history=extractVerifiableHistory(h.events(),'copy')
  h.trace.copy={seed,history}
  expect(h.get('b').outputs[0]!.check?.ok).toBe(true)
  expect(h.get('S').outputs[0]!.check?.ok).toBe(true)
  expect(history.materials.map(m=>m.source)).toEqual(['verified_run:T'])
  expect(seed.ok&&seed.seed.materials).toEqual(history.materials)
  expect(h.view().stage).toBe('stopped')
})
sample('H02','⑥ 对称停止 T，保留 S 和独立已签交付',h=>{
  const p=sourcePlan('B01')
  p.nodes.push(product('other'))
  h.start(p);h.finish('S');h.finish('T');h.finish('other')
  const a=h.dispatch('a'),b=h.dispatch('b')
  h.reject('b',{...correction(h,'T'),needsHuman:true},h.submit('b',b))
  h.finish('a',h.submit('a',a))
  resolveIssue(h,'T','stop');h.sign();h.reopen()
  const seed=copyReplanSeed(h.events(),'new')
  h.trace.copy=seed
  expect(seed.ok&&seed.seed.materials.map(m=>m.source)).toEqual(['verified_run:S','verified_run:other'])
})

for(const [id,kind] of [['U01','prefill'],['U02','update'],['U03','withdraw']] as const)sample(id,'② 删除原件并移除来源字段后 '+kind,h=>{
  const p=clearPlan(),first=attachmentPlan()
  const stale=entry('old','west-quote','A')
  first.nodes[3]!.decision=stale
  p.nodes[3]!.decision=kind==='prefill'?stale:entry('fresh','【模拟】现场观察')
  delete p.nodes[3]!.researchEvidenceNodeIds
  h.create(first);revise(h,p);h.reopen()
  exerciseMaterial(h,p)
  if(kind==='update')h.trace.answer=attempt(()=>updateSource(h,'west-quote','after'))
  if(kind==='withdraw'){
    const card=h.card('decision')
    h.trace.answer=attempt(()=>h.system({type:'withdrawDecision',cardId:card.id,version:card.version,questionVersion:card.decision!.questionVersion,
      evidenceVersion:stale.evidenceVersion,reason:'【模拟】交叉补证',recommendation:'A',recommendedOptionId:'A',decision:stale,basis:stale.basis}))
  }
  h.trace.result={view:checkpoint(h),direct:attempt(()=>h.dispatch('n5'))}
  expect(h.view().dispatchable).toEqual([])
  expect(h.get('n5').runs).toHaveLength(0)
  if(kind!=='prefill')expect(h.trace.answer).toBe('MATERIAL_SOURCE_MISMATCH')
  expect(h.get('n4').phase).toBe('waiting_human')
  choose(h,'B','n4');h.finish('n5');complete(h)
})
for(const [id,ref] of [['U04','id'],['U05','sha'],['U06','prefill']] as const)sample(id,'② 删除后只恢复旧元数据 '+ref,h=>{
  h.create(attachmentPlan())
  const p=clearPlan()
  revise(h,p)
  const m=frozenFixture().materials[1]!
  const {content:_,...meta}=m
  p.materials=[{...meta,verified:false}]
  if(ref==='prefill')p.nodes[3]!.decision=entry('old',m.id!,'A')
  revise(h,p);h.reopen()
  const actual=exerciseMaterial(h,p)
  if(ref!=='prefill')h.trace.answer=attempt(()=>updateSource(h,ref==='id'?m.id!:m.sha256!,'stale'))
  h.trace.result={view:checkpoint(h),direct:attempt(()=>h.dispatch('n5'))}
  expect(h.get('n5').runs).toHaveLength(0)
  expect(h.get('n4').phase).toBe('waiting_external')
  if(ref!=='prefill')expect(h.trace.answer).toBe('MATERIAL_SOURCE_MISMATCH')
  updateSource(h,actual.sha,'active')
  h.finish('n5');complete(h)
})
for(const id of ['U07','U08'])sample(id,'② 旧 F20 已删前缀升级修订 '+id,h=>{
  prefix(h,'F20',2,true)
  expect(h.view().materials).toEqual([])
  const p=clearPlan()
  if(id==='U08'){
    const m={...frozenFixture().materials[0]!,id:'new-east'}
    p.materials=[m]
    p.nodes[1]!.materialRefs=[{id:m.id,sha256:m.sha256!}]
  }
  revise(h,p);h.reopen()
  const cur=exerciseMaterial(h,p)
  const result=attempt(()=>updateSource(h,'east-quote','old'))
  h.trace.result={result,view:checkpoint(h)}
  expect(result).toBe('MATERIAL_SOURCE_MISMATCH')
  updateSource(h,id==='U08'?frozenFixture().materials[0]!.sha256!:cur.sha,'current')
  h.finish('n5');complete(h)
})
sample('U09','② 重新上传相同 ID 与正文，明确批准后允许使用',h=>{
  h.create(attachmentPlan());revise(h,clearPlan())
  const fresh=attachmentPlan()
  revise(h,fresh);h.reopen()
  const c=h.card('plan')
  h.user(approve(c));choose(h,'甲','n1')
  const r=h.dispatch('n2')
  const pkt=h.db.packet('p','n2')!
  h.trace.packet=pkt
  expect(pkt.materialRefs).toEqual(refs())
  h.finish('n2',h.submit('n2',r))
  updateSource(h,'east-quote','approved')
  h.finish('n5');complete(h)
})

type Cost=UsageCommand['usage']
const debit=(callId:string,nodeId:string,runId:string,usage:Cost,phase:'execution'|'review'='execution'):UsageCommand=>
  ({type:'recordUsage',callId,nodeId,runId,phase,usage})
const judgment=(callId:string,nodeId:string,usage:Cost):Extract<UsageCommand,{phase:'judgment'}>=>({type:'recordUsage',callId,nodeId,phase:'judgment',usage})
function budgetState(h:Rig){
  const v=h.view()
  return {revision:v.revision,stage:v.stage,checks:v.inbox.checks,dispatchable:v.dispatchable,
    usage:v.usage,unknown:v.usageUnknown,cards:v.cards.map(c=>[c.kind,c.id,c.nodeId]),
    nodes:v.nodes.map(n=>[n.id,n.phase,n.status,n.runId,n.current]),count:v.executionCount}
}
function extend(h:Rig,tokens:number,usd=0){
  const c=h.card('budget')
  const command=approve(c,{extend:{tokens,usd}})
  const r=h.user(command,'extend-'+c.id)
  expect(h.user(command,'extend-'+c.id)).toMatchObject({duplicate:true,eventId:r.eventId})
  h.reopen()
}
function once(h:Rig,c:UsageCommand){
  const v=h.view(),rev=v.revision
  const r=h.system(c,'first-'+c.callId)
  expect(r.duplicate).toBe(false)
  expect(h.system(c,'first-'+c.callId)).toMatchObject({duplicate:true,eventId:r.eventId})
  h.reopen()
  expect(h.system(c,'second-'+c.callId)).toMatchObject({duplicate:true,eventId:r.eventId})
  expect(h.view().revision).toBe(rev+1)
  expect(h.view().executionCount).toBe(v.executionCount)
  return r
}
sample('M01','执行与成品检查按实际调用各计一次，核验不重复收费',h=>{
  h.start(plan([product()],{budget:{tokens:7,usd:0.75}}))
  const r=h.dispatch('draft')
  once(h,debit('execution','draft',r,{tokens:3,usd:0.25}))
  h.submit('draft',r)
  once(h,debit('review','draft',r,{tokens:4,usd:0.5},'review'))
  h.trace.limit=budgetState(h)
  expect(h.view()).toMatchObject({stage:'tripped',usage:{tokens:7,usd:0.75},dispatchable:[],inbox:{checks:[]}})
  expect(h.get('draft')).toMatchObject({phase:'submitted',current:r})
  expect(()=>h.finish('draft',r)).toThrow('NOT_ACTIVE')
  expect(()=>h.user(approve(h.card('budget'),{extend:{tokens:1}}))).toThrow('BUDGET_EXHAUSTED')
  extend(h,1,0.1)
  expect(h.view().inbox.checks).toEqual(['draft'])
  expect(()=>h.system({type:'verify',nodeId:'draft',runId:r,usage:{tokens:7,usd:0.75},reason:'【模拟】旧合并',ok:true})).toThrow('USAGE_CONFLICT')
  h.finish('draft',r);complete(h)
  expect(h.view().usage).toMatchObject({tokens:7,usd:0.75})
  expect(h.view().executionCount).toBe(1)
})
for(const [id,phase] of [['M02','running'],['M03','submitted'],['M04','mixed']] as const)sample(id,'并行各 3 Token，预算 5，入账时 '+phase,h=>{
  h.start(plan([product('a'),product('b'),product('next',['a','b'])],{budget:{tokens:5}}))
  const a=h.dispatch('a'),b=h.dispatch('b'),packets=['a','b'].map(k=>h.db.packet('p',k)!)
  const first=phase==='running'?'b':'a',last=first==='a'?'b':'a'
  const runs={a,b}
  if(phase!=='running')h.submit('a',a)
  if(phase==='submitted')h.submit('b',b)
  once(h,debit('one',first,runs[first],{tokens:3,usd:0}))
  once(h,debit('two',last,runs[last],{tokens:3,usd:0}))
  h.trace.limit=budgetState(h)
  expect(h.view().stage).toBe('tripped')
  expect(h.view().usage.tokens).toBe(6)
  expect(h.view().inbox.checks).toEqual([])
  expect(h.view().cards.map(c=>c.kind)).toEqual(['budget'])
  expect(()=>h.dispatch('next')).toThrow('NOT_ACTIVE')
  for(const pkt of packets){
    if(h.get(pkt.nodeId).phase==='running'){
      expect(h.db.matchesPacket('p',pkt)).toBe(true)
      expect(h.get(pkt.nodeId).status).toBe('running')
      expect(()=>h.submit(pkt.nodeId,'foreign')).toThrow('STALE_RUN')
      h.submit(pkt.nodeId,pkt.runId)
    }
    expect(h.db.packet('p',pkt.nodeId)).toBeNull()
    expect(h.get(pkt.nodeId).phase).toBe('submitted')
    expect(()=>h.finish(pkt.nodeId,pkt.runId)).toThrow('NOT_ACTIVE')
  }
  h.reopen()
  h.trace.collected=budgetState(h)
  expect(h.view().inbox.checks).toEqual([])
  expect(()=>h.user(approve(h.card('budget'),{extend:{tokens:1}}))).toThrow('BUDGET_EXHAUSTED')
  extend(h,8)
  expect(h.view().inbox.checks).toEqual(['a','b'])
  for(const k of ['a','b'] as const) {
    once(h,debit('review-'+k,k,runs[k],{tokens:1,usd:0},'review'))
    h.finish(k,runs[k])
  }
  h.finish('next');complete(h)
  expect(h.view().usage.tokens).toBe(8)
  expect(h.get('a').runs).toHaveLength(1)
  expect(h.get('b').runs).toHaveLength(1)
})
for(const [id,first] of [['M05','charge'],['M06','fail']] as const)sample(id,'空响应或提取失败，先 '+first+' 后重启',h=>{
  h.start(plan([product()],{budget:{tokens:3}}))
  const r=h.dispatch('draft')
  const failure=()=>h.apply({actor:'worker',command:{type:'fail',nodeId:'draft',runId:r,reason:'【模拟】返回正文为空'}})
  if(first==='fail')failure()
  once(h,debit('empty','draft',r,{tokens:3,usd:0.35}))
  if(first==='charge')failure()
  h.reopen()
  h.trace.failed=budgetState(h)
  expect(h.view().usage).toMatchObject({tokens:3,usd:0.35})
  expect(h.view().cards.map(c=>c.kind).sort()).toEqual(['budget','failure'])
  expect(()=>h.user(approve(h.card('failure')))).toThrow('TRIPPED')
  extend(h,4)
  expect(h.view().dispatchable).toEqual([])
  h.user(approve(h.card('failure')))
  const next=h.dispatch('draft')
  once(h,debit('fresh','draft',next,{tokens:2,usd:0}))
  h.finish('draft',h.submit('draft',next));complete(h)
  expect(h.view().usage.tokens).toBe(5)
})
sample('M07','判断及补证分别计量，触顶不代答，扩额后复用原结果',h=>{
  h.start(plan([node('source'),node('choice',['source'],{kind:'decision',capability:'human.choose',choices:['A','B'],
    researchEvidenceNodeIds:['source']}),product('draft',['choice'])],{budget:{tokens:6}}))
  h.finish('source')
  const c=judgment('first','choice',{tokens:2,usd:0.05})
  const r=once(h,c)
  expect(h.system({...c,runId:null},'read').eventId).toBe(r.eventId)
  const gap=spec('gap');gap.basis.gap='【模拟】缺少视角'
  h.update(gap)
  expect(h.get('choice').phase).toBe('waiting_external')
  const revision=h.view().revision
  once(h,{...judgment('supplement','choice',{tokens:4,usd:0.1}),runId:null})
  h.trace.limit=budgetState(h)
  expect(h.view().stage).toBe('tripped')
  expect(h.get('choice').decisionRecord?.outcome).toBe('gap_blocked')
  expect(()=>h.update(spec('ok','A'))).toThrow('NOT_ACTIVE')
  expect(h.view().dispatchable).toEqual([])
  extend(h,2)
  expect(()=>h.system({type:'updateEvidence',nodeId:'choice',decision:spec('ok','A'),expectedRevision:revision})).toThrow('STALE_REVISION')
  h.update(spec('ok','A'))
  expect(h.get('choice').decisionRecord?.actor).toBe('system')
  h.finish('draft');complete(h)
  expect(h.view().usage.tokens).toBe(6)
})
sample('M08','指标未知与已知零分别保留',h=>{
  h.start(plan([product()]))
  const r=h.dispatch('draft')
  once(h,debit('zero','draft',r,{tokens:0,usd:0}))
  expect(h.view().usageUnknown).toBeUndefined()
  once(h,debit('unpriced','draft',r,{tokens:2}))
  expect(h.view().usageUnknown).toEqual({tokens:0,usd:1})
  once(h,debit('partial','draft',r,{usd:0}))
  once(h,debit('unknown','draft',r,{}))
  h.trace.partial=budgetState(h)
  expect(h.view().usageUnknown).toEqual({tokens:2,usd:2})
  expect(()=>h.system(debit('unknown','draft',r,{usd:0}))).toThrow('USAGE_CONFLICT')
  h.finish('draft',h.submit('draft',r));complete(h)
  expect(h.view().usage).toMatchObject({tokens:2,usd:0})
})
sample('M09','调用归属、载荷冲突、错误来源与非法数值',h=>{
  h.start(plan([product('a'),product('b')]))
  const a=h.dispatch('a'),b=h.dispatch('b')
  const charge=debit('single','a',a,{tokens:8,usd:2})
  once(h,charge)
  const rev=h.view().revision
  for(const actor of ['chief','worker','user'])expect(()=>h.apply({actor,command:charge} as Request)).toThrow('FORBIDDEN')
  for(const change of [{phase:'review'},{nodeId:'b',runId:b},{runId:b},{usage:{tokens:7,usd:2}},{usage:{tokens:8}}])
    expect(()=>h.system({...charge,...change} as UsageCommand)).toThrow('USAGE_CONFLICT')
  expect(()=>h.system({...charge,usage:{usd:1}},'first-single')).toThrow('REQUEST_COLLISION')
  for(const c of [debit('bad','a',b,{}),debit('bad','a','other',{}),judgment('bad','a',{}),{...charge,callId:'bad',runId:null}])
    expect(()=>h.system(c as UsageCommand)).toThrow('USAGE_SOURCE_MISMATCH')
  for(const usage of [{tokens:-1},{tokens:1.1},{tokens:Infinity},{usd:NaN},{usd:-1},{usd:'3'},{unknown:3},null,[]])
    expect(()=>h.system(debit('bad','a',a,usage as Cost))).toThrow('BAD_USAGE')
  expect(h.view().revision).toBe(rev)
  h.finish('a',h.submit('a',a));h.finish('b',h.submit('b',b));complete(h)
})
sample('M10','旧 verify.usage 照旧记账，同运行不允许再补扣',h=>{
  h.start(plan([product()]))
  const runId=h.submit('draft')
  const legacy={type:'verify' as const,nodeId:'draft',runId,ok:true,reason:'【模拟】旧日志',usage:{tokens:5,usd:0.3}}
  const first=h.system(legacy,'legacy');h.reopen()
  expect(h.system(legacy,'legacy').eventId).toBe(first.eventId)
  for(const p of ['execution','review'] as const)
    expect(()=>h.system(debit('legacy-'+p,'draft',runId,{tokens:5,usd:0.3},p))).toThrow('USAGE_CONFLICT')
  complete(h)
  expect(h.view().usage).toMatchObject({tokens:5,usd:0.3})
})
sample('M11','迟到旧运行入账不能复活旧包或影响已作决定',h=>{
  h.start(plan([decision(),product('draft',['choice'])],{budget:{tokens:2}}));choose(h,'A')
  const a=h.dispatch('draft'),original=h.db.packet('p','draft')!
  h.finish('draft',h.submit('draft',a))
  switchTo(h,'B')
  const before=h.get('choice').decisionRecord
  const b=h.dispatch('draft'),active=h.db.packet('p','draft')!
  once(h,debit('late','draft',a,{tokens:2,usd:1},'review'))
  expect(h.db.matchesPacket('p',original)).toBe(false)
  expect(h.db.matchesPacket('p',active)).toBe(true)
  expect(h.get('choice').decisionRecord).toEqual(before)
  expect(()=>h.submit('draft',a)).toThrow('STALE_RUN')
  h.submit('draft',b)
  once(h,debit('another','draft',b,{tokens:2,usd:0}))
  h.trace.limit=budgetState(h)
  expect(h.view().cards.filter(c=>c.kind==='budget')).toHaveLength(1)
  expect(()=>h.user(approve(h.card('budget'),{extend:{tokens:2}}))).toThrow('BUDGET_EXHAUSTED')
  extend(h,3)
  h.finish('draft',b);complete(h)
  expect(h.view().executionCount).toBe(2)
})
sample('M12','签收后补回已发生检查费用，保持历史签收',h=>{
  h.start(plan([product()],{budget:{tokens:1}}))
  const r=h.submit('draft');h.finish('draft',r);complete(h)
  const signed=h.view().signed
  once(h,debit('late','draft',r,{tokens:3,usd:0.12},'review'))
  expect(h.view()).toMatchObject({stage:'signed',usage:{tokens:3,usd:0.12},signed,cards:[],dispatchable:[]})
})
sample('M13','SQLite 中断回滚，重启按同一调用补回',h=>{
  h.start(plan([product()],{budget:{tokens:3}}))
  const r=h.dispatch('draft'),command=debit('already-billed','draft',r,{tokens:3,usd:0})
  const sql=new DatabaseSync(h.path)
  try{
    sql.exec("CREATE TRIGGER simulate_abort BEFORE INSERT ON progress_events WHEN json_extract(NEW.body,'$.command.type')='recordUsage' BEGIN SELECT RAISE(ABORT,'SIMULATED_ABORT'); END")
    expect(()=>h.system(command,'persist')).toThrow('SIMULATED_ABORT')
    h.reopen()
    h.trace.rolledBack=budgetState(h)
    expect(h.view().usage.tokens).toBe(0)
    expect(h.view().cards).toEqual([])
    sql.exec('DROP TRIGGER simulate_abort')
  }finally{sql.close()}
  const saved=h.system(command,'persist')
  h.reopen()
  expect(h.system(command,'recover-log').eventId).toBe(saved.eventId)
  expect(h.view().stage).toBe('tripped')
  h.submit('draft',r)
  extend(h,1);h.finish('draft',r);complete(h)
  expect(h.view().executionCount).toBe(1)
})
sample('M14','预算暂停后真实失联，扩额仍需原运行核回',h=>{
  h.start(plan([product()],{budget:{tokens:3}}))
  const r=h.dispatch('draft'),packet=h.db.packet('p','draft')!
  once(h,debit('uncertain','draft',r,{tokens:3,usd:0}))
  expect(h.get('draft').phase).toBe('running')
  expect(h.db.matchesPacket('p',packet)).toBe(true)
  h.system({type:'recover'});h.reopen()
  expect(h.get('draft').phase).toBe('unresolved')
  expect(h.db.matchesPacket('p',packet)).toBe(false)
  expect(()=>h.submit('draft',r)).toThrow('STALE_RUN')
  extend(h,4)
  expect(h.get('draft').phase).toBe('unresolved')
  expect(()=>h.dispatch('draft')).toThrow('NOT_READY')
  const snaps:RecoverySnapshot[]=[{planId:'p',nodeId:'draft',runId:r,callId:'uncertain',state:'running',version:1,approvalCardId:packet.approvalCardId!}]
  const audit=h.db.auditRecovery('p','draft',snaps)
  const cmd=approve(h.card('recovery'),{confirmedStopped:true,oldRunId:r,stoppedRunIds:[r],evidenceDigest:audit.evidence!.evidenceDigest})
  expect(()=>h.user(cmd)).toThrow('REVIEW_REQUIRED')
  h.user(cmd,'confirm',snaps)
  h.finish('draft');complete(h)
  expect(h.view().executionCount).toBe(2)
})
sample('M15','两个小额费用恰好触及美元上限',h=>{
  h.start(plan([product()],{budget:{usd:0.8}}))
  const r=h.dispatch('draft')
  once(h,debit('a','draft',r,{tokens:0,usd:0.1}))
  once(h,debit('b','draft',r,{tokens:0,usd:0.7}))
  h.trace.limit=budgetState(h)
  expect(h.view().stage).toBe('tripped')
  h.submit('draft',r);extend(h,0,0.2);h.finish('draft',r);complete(h)
})

sample('M16','美元实际略低于限额时不提前暂停',h=>{
  h.start(plan([product()],{budget:{usd:0.8}}))
  const r=h.dispatch('draft')
  once(h,debit('first','draft',r,{tokens:0,usd:0.2}))
  once(h,debit('near','draft',r,{tokens:0,usd:0.5999999999999999}))
  h.trace.near=budgetState(h)
  expect(h.view().usage.usd).toBe(0.7999999999999999)
  expect(h.view().stage).toBe('active')
  once(h,debit('unit','draft',r,{tokens:0,usd:1e-16}))
  expect(h.view().usage.usd).toBe(0.8)
  expect(h.view().stage).toBe('tripped')
  h.submit('draft',r);extend(h,0,0.1)
  expect(h.view().budget.usd).toBe(0.9)
  h.finish('draft',r);complete(h)
})
sample('M17','扩额恰等已知费用仍不能恢复',h=>{
  h.start(plan([product()],{budget:{usd:0.1}}))
  const r=h.dispatch('draft')
  once(h,debit('bill','draft',r,{tokens:0,usd:0.3}))
  h.submit('draft',r)
  expect(()=>h.user(approve(h.card('budget'),{extend:{usd:0.2}}))).toThrow('BUDGET_EXHAUSTED')
  expect(h.view().stage).toBe('tripped')
  extend(h,0,0.21);h.finish('draft',r);complete(h)
})
sample('M18','原 C02 已结算事件升级，不补扣旧日志',h=>{
  prefix(h,'C02',11)
  const events=h.events(), legacy=events[4]!
  expect(events.every(e=>e.usageVersion===undefined)).toBe(true)
  expect(legacy.command).toMatchObject({type:'verify',usage:{tokens:120,usd:0.5}})
  expect(h.view().stage).toBe('signed')
  expect(h.view().usage).toMatchObject({tokens:120,usd:0.5})
  expect(h.apply(legacy,legacy.requestId)).toMatchObject({duplicate:true,eventId:legacy.id})
  expect(()=>h.system(debit('old','draft',events[2]!.id,{tokens:120,usd:0.5}))).toThrow('USAGE_CONFLICT')
  h.reopen()
  expect(h.events()).toEqual(events)
})
sample('M19','取消后的已发生费用可归回，不能恢复已取消任务',h=>{
  h.start(plan([product()],{budget:{tokens:1}}))
  const r=h.dispatch('draft')
  once(h,debit('exec','draft',r,{tokens:1,usd:0}))
  h.user(approve(h.card('budget'),{approve:false}))
  once(h,debit('post','draft',r,{tokens:2,usd:0.1}))
  expect(h.view()).toMatchObject({stage:'cancelled',usage:{tokens:3,usd:0.1},dispatchable:[],cards:[]})
  expect(h.db.packet('p','draft')).toBeNull()
  expect(()=>h.submit('draft',r)).toThrow('NOT_ACTIVE')
})
sample('M20','检查失败和一次自动纠正，入账不消耗纠错次数',h=>{
  h.start(plan([product()]))
  for(let i=0;i<2;i++){
    const r=h.dispatch('draft')
    once(h,debit('execute-'+i,'draft',r,{tokens:1,usd:0.01}))
    h.submit('draft',r)
    once(h,debit('check-'+i,'draft',r,{tokens:2,usd:0.02},'review'))
    expect(h.view().corrections).toHaveLength(i)
    h.reject('draft',undefined,r)
  }
  expect(pending(h).attempt).toBe(1)
  expect(h.view().executionCount).toBe(2)
  expect(h.view().usage).toMatchObject({tokens:6,usd:0.06})
  expect(h.view().dispatchable).toEqual([])
  resolveIssue(h,'draft','retry')
  h.finish('draft');complete(h)
  expect(h.get('draft').runs.length).toBe(3)
})
sample('M21','迟到判断和补证已发生费用，不改变本人决定',h=>{
  h.start(plan([decision(),product('draft',['choice'])]))
  choose(h,'A')
  const original=h.get('choice').decisionRecord
  const before=h.view().revision
  once(h,judgment('late','choice',{tokens:0,usd:0}))
  once(h,judgment('late-extra','choice',{tokens:3}))
  expect(h.get('choice').decisionRecord).toEqual(original)
  expect(h.view().decisionHistory).toHaveLength(1)
  expect(h.view().inbox.decisions).toEqual([])
  expect(h.view().executionCount).toBe(0)
  expect(()=>h.system({type:'dispatch',nodeId:'draft',revision:before})).toThrow('STALE_REVISION')
  h.finish('draft');complete(h)
})
sample('M22','触顶时等待回执不丢失，扩额前不唤醒',h=>{
  h.start(plan([product()],{budget:{tokens:1}}))
  const r=h.dispatch('draft')
  once(h,debit('wait','draft',r,{tokens:1,usd:0}))
  h.apply({actor:'worker',command:{type:'wait',nodeId:'draft',runId:r,reason:'【模拟】等待信息'}})
  h.reopen()
  expect(h.get('draft').phase).toBe('waiting_external')
  expect(()=>h.user({type:'resume',nodeId:'draft'})).toThrow('NOT_ACTIVE')
  extend(h,2)
  h.user({type:'resume',nodeId:'draft'})
  h.finish('draft');complete(h)
})
