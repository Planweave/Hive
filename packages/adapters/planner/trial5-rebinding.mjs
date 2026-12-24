// 【模拟】Restrict to a replacement, edit again, and reopen the two SQLite stores before confirmation.
import assert from 'node:assert/strict'
import {readFileSync,mkdtempSync,rmSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {randomUUID} from 'node:crypto'
import {tmpdir} from 'node:os'
const [src,core,stage]=process.argv.slice(2)
const load=f=>import(pathToFileURL(resolve(f)))
const {planner,toProgress}=await load(join(src,'planner.ts'))
const {Progress}=await load(core)
const dir=mkdtempSync(join(tmpdir(),'trial5-rebind-')),errors=[]
const sample=JSON.parse(readFileSync(new URL('test/fixtures/hive-trial-combined/input/uploads1-replace.json',import.meta.url)))
const ref=({id,sha256})=>({id,sha256})
const modes=['title','title-short-veto','title-quoted','title-quoted-denial','repeat','settings','title-new-instruction','title-explicit-all','title-empty','title-both',
 'title-omit','title-valid','title-after-denial','explicit-change','free','free-alt','free-after-gap','free-title','forbid-only','delete-only',
 'ambiguous','negative','title-creative','free-wrong-ref','free-retain','replace-only','bad-same-claimed-hash']
for(const mode of modes){
 const base=join(dir,mode),gap=mode==='free-after-gap'
 const {calls,requests}=structuredClone(sample)
 const [first,rev]=requests,[a]=first.meta.materials,[b]=rev.meta.materials
 const [initial,replacement]=calls.map(c=>c.value)
 const title=structuredClone(replacement),n=title.nodes[0]
 for(const draft of [initial,replacement,title])Object.assign(draft.nodes[0],{reusable:null,optionExclusive:false,
     exclusiveForOptionId:null,exclusiveDecisionNodeId:null,requiresExplicitAuthorization:false,requireUserDecision:false,researchEvidenceNodeIds:[]})
 title.name='【模拟】短标题'
 const x={stage,mode,source:'【模拟】原上传 A 及 B，独立改稿与重启对照，当前节点键或明确删键',changes:[],sent:[]}
 let p,g,plan=initial,id,enabled
 const mock=value=>({value:structuredClone(value),model:'【模拟】本地',session:null,usage:null,cost:null})
 const model=async(prompt,schema)=>{
   if(schema.properties.nodes){
     const keys=schema.properties.nodes.items.required
     if(mode!=='title-omit')assert.ok(keys.every(k=>Object.hasOwn(plan.nodes[0],k)))
     assert.ok(!prompt.includes('纸券云雀')&&!prompt.includes('纸券白鹭'))
     return mock(plan)
   }
   const q=JSON.parse(prompt.split('\n').at(-1)),m=q.materials??[]
   const text=m.length?m[0].content.trim():'【模拟】燕子衔着春天归来。'
   x.sent.push({phase:schema.properties.sourceNodeId?'review':'write',ids:m.map(ref),bytes:m.map(x=>x.content),goal:q.goal})
   if(schema.properties.sourceNodeId){
     const e={nodeId:'n1',quote:text}
     if(m.length)Object.assign(e,{sourceId:m[0].id,sourceQuote:text,anchors:[text]})
     return mock({status:'pass',reason:'【模拟】核对',instruction:null,sourceNodeId:null,help:null,evidence:[e]})
   }
   return mock({text})
 }
 const open=()=>{
   p?.close();g?.close()
   g=new Progress(base+'.core',{workspaceId:'trial',deviceId:'isolated',tools:[]})
   p=planner(model,[],{file:base+'.db',progress:g})
 }
 const remember=d=>{x.changes.push({revision:d.revision,canConfirm:d.validation.canConfirm,code:d.validation.errorCode,
   feedback:d.feedback,goal:d.goal,refs:d.nodes[0].materialRefs,listed:d.materials.map(ref)});return d}
 const revise=async(feedback,opts={})=>{
   const args={requestId:randomUUID(),...opts}
   const draft=remember(await p.revise(feedback,args))
   open()
   assert.deepEqual(p.current().draft,draft)
   assert.deepEqual(await p.revise(feedback,args),draft)
   return draft
 }
 const send=(actor,command)=>g.apply(id,randomUUID(),{actor,command}).view
 try{
   open()
   if(mode==='bad-same-claimed-hash'){
     first.meta.materials=[a,{...a,content:b.content,size:b.size,verified:false}]
   }
   let d=remember(await p.plan(first.text,first.meta))
   id=d.id
   if(mode==='bad-same-claimed-hash'){
     x.boundary='同一 ID 和申报摘要有两份冲突记录，暂不自动挑一份。'
   }else{
     assert.ok(d.validation.canConfirm)
     if(mode.startsWith('title')&&mode!=='title-creative'||['settings','repeat','explicit-change','replace-only'].includes(mode)||gap){
       plan=replacement
       if(mode==='title-short-veto')rev.text='【模拟】禁用 A，只用 B。'
       d=await revise(rev.text,gap?{materials:[]}:{materials:[a,b]})
       if(!gap){assert.ok(d.validation.canConfirm);assert.deepEqual(d.nodes[0].materialRefs,[ref(b)])}
       if(mode==='settings')d=await revise('',{autoCorrectionLimit:0})
       if(mode==='repeat')d=await revise('【模拟】调整排版。')
     }
     plan=title
     let text='【模拟】只改标题，其他要求不变。',opts={}
     if(mode==='replace-only'){enabled=[b]}
     else{
       if((mode.startsWith('title')&&mode!=='title-creative')||['settings','repeat','explicit-change'].includes(mode)){
         n.materialRefs=[ref(a)]
         if(mode==='title-quoted')text='【模拟】标题改为《替换资料》。'
         if(mode==='title-quoted-denial')text='【模拟】禁止更换附件，只改标题。'
         if(mode==='title-new-instruction')n.instruction='【模拟】按调整后的标题写作。'
         if(mode==='title-empty')n.materialRefs=[]
         if(mode==='title-both')n.materialRefs=[ref(a),ref(b)]
         if(mode==='title-explicit-all')opts={materials:[a,b]}
         if(mode==='title-valid'){n.materialRefs=[ref(b)];enabled=[b]}
         if(mode==='title-omit'){delete n.materialRefs;enabled=[b]}
         if(mode==='title-after-denial'){
           d=await revise(text)
           text='【模拟】只调整字数。'
         }
         if(mode==='explicit-change'){
           text='【模拟】切换原件，只使用本次重新指定的入场资料。'
           opts={materials:[a]};enabled=[a]
         }
       }else{
         n.materialRefs=[];opts={materials:[]}
         text='【模拟】不要使用附件，改成无资料创作。'
         if(mode==='free-alt')text='【模拟】取消原件要求，改为自由创作。'
         if(mode==='forbid-only')text='【模拟】不要使用附件。'
         if(mode==='delete-only')text='【模拟】移除原件，说明要求不变。'
         if(mode==='ambiguous')text='【模拟】不要使用原件，是否改成自由创作？'
         if(mode==='negative')text='【模拟】不要使用附件，不要改成自由创作。'
         if(mode==='title-creative')text='【模拟】不要使用附件，标题改为《自由创作》。'
         if(mode==='free-wrong-ref')n.materialRefs=[ref(a)]
         if(mode==='free-retain')opts={}
         if(['free','free-alt','free-after-gap','free-title'].includes(mode)){
           title.goal='【模拟】不依据资料自由创作一段故事。'
           n.instruction=title.goal;enabled=[]
         }
       }
       d=await revise(text,opts)
       if(mode==='free-title')d=await revise('【模拟】只缩短标题。')
     }
   }
   if(!enabled){
     if(d.validation.canConfirm){
       x.wouldConfirm=true
       p.confirm(d)
     }
     assert.equal(d.validation.canConfirm,false)
     assert.equal(d.validation.errorCode,'MATERIAL_SCOPE_REQUIRED')
     assert.throws(()=>p.confirm(d));assert.equal(x.sent.length,0)
   }else{
     assert.equal(d.validation.canConfirm,true)
     const a=p.confirm(d)
     const c=send('chief',{type:'create',plan:toProgress(d)}).cards[0]
     const v=send('user',{type:'decide',cardId:c.id,version:c.version,approve:true})
     send('system',{type:'dispatch',revision:v.revision,nodeId:'n1'})
     const pkt=g.packet(id,'n1');x.packetRefs=pkt.materialRefs
     assert.deepEqual(pkt.materialRefs,enabled.map(ref))
     const ready=await p.execute(pkt,{})
     open();assert.equal(p.recover(pkt,a,ready).action,'review')
     send('worker',{type:'submit',nodeId:'n1',runId:ready.runId,result:{summary:'【模拟】实例',artifacts:[{path:'x',sha256:ready.artifact.sha256}]}})
     const r=await p.reviewOutput({nodeId:'n1',runId:pkt.runId,version:pkt.version})
     assert.equal(r.status,'pass')
     assert.ok(send('system',{type:'verify',nodeId:'n1',runId:pkt.runId,ok:true,reason:r.reason}).cards.some(c=>c.kind==='signoff'))
     assert.equal(x.sent.length,2)
     for(const call of x.sent)assert.deepEqual(call.bytes,enabled.map(e=>e.content))
   }
   x.ok=true
 }catch(e){x.error=e.message;x.where=e.stack.split('\n').filter(t=>t.includes('at ')).slice(0,2);errors.push(mode)}
 finally{x.counts=p.counts();console.log(JSON.stringify(x));p.close();g.close()}
}
rmSync(dir,{recursive:true,force:true})
if(stage==='after')assert.deepEqual(errors,[])
