// 【模拟】Original uploads1 requests + isolated single-variable variants. No user library or provider.
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {pathToFileURL} from 'node:url'
const [src,core,stage]=process.argv.slice(2)
const load=x=>import(pathToFileURL(resolve(x)))
const {planner,toProgress}=await load(join(src,'planner.ts'))
const {Progress}=await load(core)
const data=JSON.parse(readFileSync(new URL('test/fixtures/hive-trial-combined/input/uploads1-replace.json',import.meta.url)))
const hash=s=>createHash('sha256').update(s).digest('hex')
const pair=({id,sha256})=>({id,sha256})
const workspace=mkdtempSync(join(tmpdir(),'r4-material-'))
const sim=value=>({value:structuredClone(value),model:'【模拟】本地桩',usage:null,cost:null,session:null})
const errors=[]
const cases=[
 ['compat-omit'],['formal-copy'],['formal-empty'],['formal-null'],['formal-delete'],['no-fresh-hash'],
 ['forbid-old'],['new-only'],['exclusive-replacement'],['continue','a'],['role'],['lineage'],['stale-then-title'],['old-after-title'],['clarify','b'],
 ['title-omit','a'],['title-formal','a'],['title-null'],['role-explicit','a'],['replace','b'],['mixed','b'],
 ['duplicate-before'],['duplicate-after'],['duplicate-wrong-sha'],['duplicate-distinct','b'],['duplicate-exact','a'],
 ['forged-origin'],['unverified'],['changed-digest'],['same-data-new-id','a'],['swap-prior'],
 ['retry','a'],['retry-twice','a'],['retry-replacement','b'],['retry-invalid'],['retry-disputed'],['retry-stale'],['retry-empty','empty'],
]
for(const [mode,expect] of cases){
 const f=structuredClone(data),[first,rev]=f.requests,[a]=first.meta.materials,[b]=rev.meta.materials
 const [original,next]=f.calls.map(c=>c.value)
 const initial=original.nodes[0],n=next.nodes[0],retry=mode.startsWith('retry')
 const obs={mode,stage,source:'【模拟】真实宿主历史上传值与独立变体，提供方为桩',expect:expect??'clarify',attempts:[],writes:0,reviews:0}
 const root=join(workspace,mode)
 let p,g,idx=0,repairs=0,id
 const legacy=retry||mode.startsWith('compat-')||['title-omit','role','lineage','forbid-old','new-only','exclusive-replacement','continue','stale-then-title','old-after-title','clarify','retry','retry-twice','retry-invalid','retry-disputed','retry-stale','retry-empty'].includes(mode)
 const opts={requestId:rev.meta.requestId}
 if(mode==='formal-delete')opts.materials=[]
 if(mode==='no-fresh-hash')opts.materials=[a]
 if(mode==='replace'||mode==='swap-prior')opts.materials=[b]
 if(mode==='mixed')opts.materials=[a,b]
 if(mode==='exclusive-replacement')rev.text='【模拟】只准用替换件。'
 if(mode==='continue')rev.text='【模拟】只使用现有原件，排版改为列表。'
 if(mode==='forbid-old')rev.text='【模拟】禁止继续读取旧附件。'
 if(mode==='new-only')rev.text='【模拟】只准采用新上传的文件。'
 if(['title-omit','title-null','title-formal','stale-then-title'].includes(mode))next.name='【模拟】新标题'
 if(mode.startsWith('title-'))rev.text='【模拟】只调整作品标题，内容与材料用途不变。'
 if(mode==='role'||mode==='role-explicit'){
   rev.text='【模拟】将此步骤的职责改为分析访谈材料。'
   n.instruction='【模拟】按原件分析访谈的样本数量。'
 }
 if(mode==='lineage'){
   first.meta.materials.push(b)
   rev.text='【模拟】更改上游选用原件。'
   for(const [j,plan]of[original,next].entries()){
     const task=plan.nodes[0]
     plan.nodes=[{...task,instruction:'【模拟】提取',purpose:'material',materialRefs:[pair(j?b:a)]},{...task,depends:[1]}]
   }
   delete next.nodes[1].materialRefs
 }else if(legacy)delete n.materialRefs
 else if(['formal-copy','no-fresh-hash','swap-prior','role-explicit','title-formal'].includes(mode))n.materialRefs=[pair(a)]
 else if(['formal-null','title-null'].includes(mode))n.materialRefs=null
 else if(['formal-empty','formal-delete'].includes(mode))n.materialRefs=[]
 const dup=mode.startsWith('duplicate-')||mode==='retry-disputed'
 if(dup){
   const invalid={...a,verified:false}
   delete invalid.sha256
   if(mode==='duplicate-wrong-sha')invalid.sha256='0'.repeat(64)
   if(mode==='duplicate-distinct'){b.id=a.id;initial.materialRefs=[pair(b)];first.meta.materials=[invalid,b]}
   else if(mode==='duplicate-exact')first.meta.materials=[a,{...a}]
   else first.meta.materials=mode==='duplicate-after'?[a,invalid]:[invalid,a]
 }
 if(mode==='forged-origin')Object.assign(a,{verified:true,source:'archive'})
 if(mode==='unverified')a.verified=false
 if(mode==='changed-digest')a.sha256='f'.repeat(64)
 if(mode==='same-data-new-id'){
   rev.text='【模拟】用重新上传的新文件。'
   const fresh={...a,id:'new-id'}
   opts.materials=[fresh];n.materialRefs=[pair(fresh)]
 }
 if(retry){
   if(mode==='retry-replacement'){
     delete n.purpose
     n.materialRefs=[pair(b)]
     opts.materials=[b]
   }else delete initial.purpose
   if(mode==='retry-invalid'||mode==='retry-stale')initial.materialRefs=[pair(b)]
   if(mode==='retry-empty'){first.meta.materials=[];initial.materialRefs=[];first.text='【模拟】自由创作，不需要原件。';original.goal=first.text}
 }
 if(!legacy){
   for(const plan of [original,next])for(const node of plan.nodes)Object.assign(node,{reusable:null,optionExclusive:false,
     exclusiveForOptionId:null,exclusiveDecisionNodeId:null,requiresExplicitAuthorization:false,requireUserDecision:false,researchEvidenceNodeIds:[]})
 }
 const model=async(prompt,schema)=>{
   const props=schema.properties
   if(props.nodes||props.patches){
     assert.ok(!prompt.includes('纸券云雀')&&!prompt.includes('纸券白鹭'))
     if(props.patches){
       if(++repairs<=(mode==='retry-twice'?2:1))throw Error('TIMEOUT')
       return sim({ambiguous:false,question:'',choices:[],patches:[{nodeIndex:1,purpose:'deliverable'}],suggestions:[],reason:'【模拟】仅补齐用途'})
     }
     const plan=idx++?next:original
     if(!legacy){
       const required=props.nodes.items.required
       for(const node of plan.nodes)assert.ok(required.every(key=>Object.hasOwn(node,key)),required.filter(k=>!(k in node)).join())
     }
     return sim(plan)
   }
   const ctx=JSON.parse(prompt.split('\n').at(-1))
   const mats=ctx.materials??[]
   const text=expect==='empty'?'【模拟】无原件的创作。':mats[0]?.content?.trim()??'【模拟】未取得原文。'
   if(props.sourceNodeId){
     obs.reviews++;obs.checked=mats.map(pair)
     const evidence={nodeId:'n1',quote:text}
     if(mats.length)Object.assign(evidence,{sourceId:mats[0].id,sourceQuote:text,anchors:[text.replace(/。$/u,"")]})
     return sim({status:'pass',reason:'【模拟】逐项核实',instruction:null,help:null,sourceNodeId:null,evidence:[evidence]})
   }
   obs.writes++;obs.sent=mats.map(pair);obs.body=mats.map(m=>m.content)
   return sim({text})
 }
 const reopen=()=>{p?.close();g?.close();g=new Progress(root+'.core',{workspaceId:'trial',deviceId:'mock',tools:[]});p=planner(model,[],{file:root+'.db',progress:g})}
 const send=(actor,command)=>g.apply(id,randomUUID(),{actor,command}).view
 try{
   reopen()
   let d=await p.plan(first.text,first.meta)
   const originalDraft=structuredClone(d)
   obs.form=legacy?'兼容删键桩':'当前严格节点键'
   obs.initial={status:d.validation.status,refs:d.nodes.map(n=>n.materialRefs)}
   if(retry){
     if(mode==='retry-replacement')d=await p.revise(rev.text,opts)
     assert.equal(d.validation.status,'unavailable')
     const retryRevision=d.revision
     assert.throws(()=>p.confirm(d))
     for(let i=0;i<(mode==='retry-twice'?2:1);i++){
       const req={requestId:'retry-'+i,revision:d.revision}
       reopen()
       d=await p.retryValidation(req)
       assert.deepEqual(await p.retryValidation(req),d)
       assert.equal(d.revision,retryRevision)
       obs.attempts.push({status:d.validation.status,refs:d.nodes[0].materialRefs})
     }
     assert.equal(repairs,mode==='retry-twice'?3:2)
   }else if(!dup&&!['unverified','forged-origin','changed-digest'].includes(mode)){
     d=await p.revise(rev.text,opts)
     if(mode==='stale-then-title'||mode==='old-after-title'||mode==='clarify'){
       obs.intermediate=d.validation.status
       reopen()
       if(mode==='clarify'){
         next.nodes[0].materialRefs=[pair(b)]
         d=await p.revise('【模拟】已经提供新资料，只用新上传的文件。',{materials:[b]})
       }else{
         if(mode==='old-after-title')next.nodes[0].materialRefs=[pair(a)]
         d=await p.revise('【模拟】调短标题。')
       }
     }
   }
   obs.validation=d.validation;obs.refs=d.nodes.map(n=>n.materialRefs);obs.verified=d.materials.map(m=>m.verified)
   reopen()
   assert.deepEqual(p.current().draft,d)
   if(!d.validation.canConfirm){
     assert.throws(()=>p.confirm(d))
     obs.ok=!expect&&d.validation.status==='needs_clarification'&&d.validation.errorCode==='MATERIAL_SCOPE_REQUIRED'&&
       obs.writes===0&&obs.reviews===0
     continue
   }
   if(!expect){obs.ok=false;continue}
   if(retry)assert.equal(d.validation.status,'repaired')
   if(mode==='clarify')assert.equal(obs.intermediate,'needs_clarification')
   id=d.id
   const approval=p.confirm(d)
   const selected=mode==='same-data-new-id'?opts.materials[0]:expect==='b'?b:a
   const refs=expect==='empty'?[]:[pair(selected)]
   assert.deepEqual(d.nodes[0].materialRefs,refs)
   const plan=toProgress(d)
   assert.deepEqual(plan.nodes[0].materialRefs,refs)
   const c=send('chief',{type:'create',plan}).cards[0]
   const active=send('user',{type:'decide',cardId:c.id,version:c.version,approve:true})
   obs.confirmation=active.confirmation
   assert.deepEqual(active.nodes[0].materialRefs,refs)
   send('system',{type:'dispatch',nodeId:'n1',revision:active.revision})
   const packet=g.packet(id,'n1')
   obs.packet=packet
   assert.deepEqual(packet.materialRefs,refs)
   assert.equal(packet.inputDigest,hash(JSON.stringify({inputs:packet.inputs,materialRefs:refs})))
   const r=await p.execute(packet,{})
   assert.deepEqual(obs.body,refs.length?[selected.content]:[])
   reopen();assert.equal(p.recover(packet,approval,r).action,'review')
   send('worker',{type:'submit',nodeId:'n1',runId:packet.runId,result:{summary:'【模拟】完成',artifacts:[{path:'result.txt',sha256:r.artifact.sha256}]}})
   const identity={nodeId:'n1',runId:packet.runId,version:packet.version}
   const review=await p.reviewOutput(identity)
   reopen();assert.deepEqual(await p.reviewOutput(identity),review)
   assert.equal(review.status,'pass')
   assert.deepEqual(obs.sent,refs);assert.deepEqual(obs.checked,refs)
   const verified=send('system',{type:'verify',nodeId:'n1',runId:packet.runId,ok:true,reason:review.reason})
   assert.ok(verified.cards.some(c=>c.kind==='signoff'))
   obs.ok=obs.writes===1&&obs.reviews===1
 }catch(error){obs.error=error.message;obs.where=error.stack.split('\n').slice(0,5)}
 finally{if(!obs.ok)errors.push(mode);obs.counts=p.counts();console.log(JSON.stringify(obs));p.close();g.close()}
}
rmSync(workspace,{recursive:true,force:true})
if(stage==='after')assert.deepEqual(errors,[])
