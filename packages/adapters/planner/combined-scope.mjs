// 【模拟】Core confirmation packets, original host upload and deliberately wrong reviews.
import {createHash,randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
const [src,core]=process.argv.slice(2)
const load=f=>import(pathToFileURL(resolve(f)))
const {planner,toProgress}=await load(join(src,'planner.ts'))
const {packetDigest}=await load(join(src,'packet.ts'))
const {Progress}=await load(core)
const read=k=>JSON.parse(readFileSync(new URL('test/fixtures/hive-trial-combined/input/'+k+'.json',import.meta.url)))
const hash=text=>createHash('sha256').update(text).digest('hex')
const digest=x=>hash(JSON.stringify(x))
const last=prompt=>JSON.parse(prompt.split('\n').at(-1))
const emit=x=>console.log(JSON.stringify({source:'【模拟】冻结输入、真实核心与规划器，模型为回放或桩',...x}))
for(const s of read('material-samples')){
 if(s.confirmation){
   const {body,scopeDigest}=s.confirmation
   assert.equal(digest(body),scopeDigest)
   const digests=[]
   for(const {body:b,packet:p} of s.packets){
     assert.equal(digest(b),p.inputDigest)
     assert.equal(packetDigest(p),p.inputDigest)
     const refs=body.materialRefs?.find(o=>o.nodeId===p.nodeId)?.materialRefs
     assert.deepEqual(p.materialRefs,refs)
     if(refs!==undefined)assert.deepEqual(p.contextFiles,[])
     assert.notEqual(packetDigest({...p,materialRefs:refs===undefined?[]:undefined}),p.inputDigest)
     if(refs?.length>1)assert.notEqual(packetDigest({...p,materialRefs:[...refs].reverse()}),p.inputDigest)
     digests.push(p.inputDigest)
   }
   emit({mode:s.id,scopeDigest,digests,ok:true})
 }else{
   assert.deepEqual(s.original,s.current)
   assert.equal(packetDigest(s.current),s.original.inputDigest)
   assert.equal(s.preview.allowed,false)
   emit({mode:s.id,hash:s.original.inputDigest,blocked:s.preview.blockers,ok:true})
 }
}
const work=mkdtempSync(join(tmpdir(),'scope-'))
const rt={workspaceId:'mock',deviceId:'local',tools:[]}
const statuses=[]
const f=read('plain-upload3-extra-literal')
const [plan,compose,review]=f.calls
const orig=f.request.meta.materials[0],pair={id:orig.id,sha256:orig.sha256}
assert.equal(hash(orig.content),orig.sha256)
assert.equal(Buffer.byteLength(orig.content),orig.size)
assert.equal(last(compose.prompt).materials[0].content,orig.content)
assert.deepEqual(last(review.prompt).materials,last(compose.prompt).materials)
assert.equal(last(review.prompt).candidates[0].text,compose.value.text)
assert.equal(last(review.prompt).candidates[0].sha256,hash(compose.value.text))
assert.equal(f.previews[0],compose.value.text)
assert.ok(f.incorrectPreview.includes(compose.value.text))
const plain=read('plain-before-plain')
for(const mode of ['omitted','null','empty','foreign-null','old-hash','bad-bytes','bad-approval','bad-refs','duplicate','changed-projection','unverified','extra-literal','extra-digit','unrelated-source','structured-review','unsupported-year','supported-rewrite']){
 const general=['omitted','null','empty'].includes(mode)
 const raw=structuredClone(general?plain.calls[0].value:plan.value)
 const request=general?{text:plain.goal,meta:{materials:[]}}:structuredClone(f.request)
 const r={mode,expected:'pass',calls:[]}
 if(mode==='empty')raw.nodes[0].materialRefs=[]
 if(mode==='null'||mode==='foreign-null')raw.nodes[0].materialRefs=null
 if(mode==='old-hash')raw.nodes[0].materialRefs=[{...pair,sha256:'0'.repeat(64)}]
 if(mode==='bad-refs')raw.nodes[0].materialRefs=[{...pair,verified:true}]
 if(mode==='duplicate')raw.nodes[0].materialRefs=[pair,pair]
 if(mode==='unverified')request.meta.materials[0].verified=false
 if(mode==='unsupported-year'){
   const y=read('plain-before-missing-year')
   request.text=y.goal;request.meta.materials=y.materials
   Object.assign(raw,y.calls[0].value)
 }
 const model=async(prompt,schema)=>{
   const p=last(prompt)
   let value
   if(schema.properties.nodes){
     assert.ok(!prompt.includes(orig.content))
     r.calls.push('plan')
     value=raw
   }else if(schema.properties.sourceNodeId){
     r.calls.push('review')
     const candidate=p.candidates[0]
     r.review={text:candidate.text,sha256:candidate.sha256,materials:p.materials}
     assert.equal(candidate.sha256,hash(candidate.text))
     assert.deepEqual(p.materials,r.materials)
     value=structuredClone(general?plain.calls[2].value:review.value)
     if(mode==='extra-literal'){
       const original=last(review.prompt)
       original.candidates[0].runId=candidate.runId
       assert.deepEqual(p,original)
       assert.equal(candidate.text,f.previews[0])
     }
     if(mode==='unrelated-source')value.evidence[0].sourceId='not-authorized'
     if(mode==='structured-review'){
       Object.assign(value,{status:'needs_human',reason:'【模拟】存在原件未提到的替代凭据。',help:'【模拟】请提供依据或删除新增事实。'})
     }
     if(mode==='unsupported-year'){
       const m=request.meta.materials[0]
       value.evidence=[{nodeId:'n1',quote:candidate.text,sourceId:m.id,sourceQuote:m.content,anchors:['乙县','2025','三百册']}]
     }
     if(mode==='supported-rewrite')value.evidence[0].quote=candidate.text
     r.checker=value
   }else{
     r.calls.push('compose')
     r.materials=p.materials
     if(!general)assert.equal(r.materials[0].content,request.meta.materials[0].content)
     if(mode==='extra-literal')assert.deepEqual(p,last(compose.prompt))
     value=structuredClone(general?plain.calls[1].value:compose.value)
     if(mode==='extra-digit')value.text+='请出示 8934。'
     if(mode==='unsupported-year')value=read('plain-before-missing-year').calls[1].value
     if(mode==='supported-rewrite')value.text='【模拟】前往第七展厅参加夜场时，请带好纸券云雀 6138。'
   }
   return {value,model:'【模拟】离线',usage:null,cost:null,session:null}
 }
 const g=new Progress(join(work,mode+'-c.db'),rt)
 const source={packet:(...a)=>g.packet(...a),events:k=>g.events(k),show:k=>{
   const v=g.show(k)
   if(mode==='null')v.nodes[0].materialRefs=null
   if(mode==='changed-projection')v.nodes[0].materialRefs=null
   if(mode==='bad-approval')v.confirmation.scopeDigest='f'.repeat(64)
   if(mode==='bad-bytes')v.materials[0].content+=' '
   return v
 }}
 const p=planner(model,[],{file:join(work,mode+'-p.db'),progress:source})
 try{
   const d=await p.plan(request.text,request.meta)
   const apply=(actor,command)=>g.apply(d.id,randomUUID(),{actor,command}).view
   r.validation=d.validation.status
   if(['foreign-null','old-hash','bad-refs','duplicate','unverified'].includes(mode)){
     r.expected='needs_clarification'
     assert.equal(d.validation.errorCode,'MATERIAL_SCOPE_REQUIRED')
     assert.throws(()=>p.confirm(d))
     assert.deepEqual(r.calls,['plan']);r.ok=true;continue
   }
   p.confirm(d)
   const card=apply('chief',{type:'create',plan:toProgress(d)}).cards[0]
   const v=apply('user',{type:'decide',cardId:card.id,version:card.version,approve:true})
   r.scopeDigest=v.confirmation.scopeDigest
   apply('system',{type:'dispatch',nodeId:'n1',revision:v.revision})
   const pkt=g.packet(d.id,'n1')
   assert.equal(packetDigest(pkt),pkt.inputDigest)
   r.inputDigest=pkt.inputDigest;r.refs=pkt.materialRefs
   if(general){
     assert.deepEqual(pkt.materialRefs,mode==='empty'?[]:undefined)
     statuses.push(pkt.inputDigest)
   }
   if(['changed-projection','bad-approval','bad-bytes'].includes(mode)){
     r.expected='blocked'
     await assert.rejects(p.execute(pkt,{}),e=>{r.blocked=e.message;return true})
     assert.deepEqual(r.calls,['plan']);r.ok=true;continue
   }
   const s=await p.execute(pkt,{})
   const {nodeId,version,runId}=pkt
   apply('worker',{type:'submit',nodeId,runId,result:{summary:'【模拟】供检查',artifacts:[{path:'doc.txt',sha256:s.artifact.sha256}]}})
   const checked=await p.reviewOutput({nodeId,version,runId})
   const ok=checked.status==='pass'
   const after=apply('system',{type:'verify',nodeId,runId,ok,reason:checked.reason,...(ok?{}:{correction:{needsHuman:true,help:checked.help}})})
   r.status=checked.status;r.card=after.cards.some(c=>c.kind==='signoff')
   assert.equal(after.stage,'active')
   if(['extra-literal','extra-digit','unrelated-source','structured-review','unsupported-year'].includes(mode))r.expected='needs_human'
   r.ok=r.status===r.expected&&r.card===(r.expected==='pass')
   if(mode==='extra-literal'){
     r.limitation='故意判通过的检查只覆盖首句，额外非数字事实进入预览，未签收。'
   }else assert.ok(r.ok)
   assert.deepEqual(r.calls,['plan','compose','review'])
 }finally{p.close();g.close();emit(r)}
}
assert.equal(statuses[0],statuses[1]);assert.notEqual(statuses[0],statuses[2])
rmSync(work,{recursive:true,force:true})
