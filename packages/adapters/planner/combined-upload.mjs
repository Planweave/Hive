// 【模拟】Original plan + revise request bodies and planning replies from uploads1/replace.
// The execution and review provider below is scripted. No real browser, model or user files.
import assert from 'node:assert/strict'
import {randomUUID,createHash} from 'node:crypto'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {resolve,join} from 'node:path'
import {pathToFileURL} from 'node:url'
const [folder,core,stage]=process.argv.slice(2)
const load=f=>import(pathToFileURL(resolve(f)))
const {planner,toProgress}=await load(join(folder,'planner.ts'))
const {Progress}=await load(core)
const input=JSON.parse(readFileSync(new URL('test/fixtures/hive-trial-combined/input/uploads1-replace.json',import.meta.url)))
const ref=({id,sha256})=>({id,sha256})
const hash=s=>createHash('sha256').update(s).digest('hex')
const sim=value=>({value,model:'【模拟】本地回放',cost:null,session:null,usage:null})
const temp=mkdtempSync(join(tmpdir(),'replace-')),failed=[]
for(const mode of ['replace','same-name','mixed','omitted','deleted','unverified','digest','size','stale-ref','old-id-only','identity-only','self-report','same-id-new-version','wrong-scope','ambiguous','clarified']){
 const f=structuredClone(input),[initial,revision]=f.requests,[first,next]=f.calls.map(c=>c.value)
 const [a]=initial.meta.materials,[b]=revision.meta.materials
 const info={mode,stage,source:'【模拟】真实宿主旧请求，模拟模型',lengths:[a,b].map(m=>[m.size,Buffer.byteLength(m.content),m.sha256===hash(m.content)])}
 if(mode==='same-name')b.name=a.name
 if(mode==='mixed')revision.meta.materials=[a,b]
 if(mode==='omitted'){delete revision.meta.materials;delete next.nodes[0].materialRefs}
 if(mode==='deleted'){revision.meta.materials=[];next.nodes[0].materialRefs=[]}
 if(mode==='unverified')b.verified=false
 if(mode==='digest'){b.sha256='f'.repeat(64);next.nodes[0].materialRefs=[ref(b)]}
 if(mode==='size')b.size--
 if(mode==='stale-ref')next.nodes[0].materialRefs=[ref(a)]
 if(mode==='old-id-only'){revision.meta.materials=[ref(a),b];next.nodes[0].materialRefs=[ref(a)]}
 if(mode==='identity-only'){delete b.content;b.verified=true}
 if(mode==='self-report')b.verified=true
 if(mode==='same-id-new-version'||mode==='wrong-scope'){b.id=a.id;next.nodes[0].materialRefs=[ref(mode==='wrong-scope'?a:b)]}
 if(['ambiguous','clarified'].includes(mode)){initial.meta.materials=[a,b];delete first.nodes[0].materialRefs;delete revision.meta.materials}
 const allowed=['replace','same-name','mixed','omitted','deleted','self-report','same-id-new-version','clarified'].includes(mode)
 let p,g,id,ix=0,review=0,compose=0
 const options={workspaceId:'mock',deviceId:'local',tools:[]}
 const expected=mode==='deleted'?[]:mode==='omitted'?[a]:[b]
 const model=async(prompt,schema)=>{
   if(schema.properties.nodes){
     assert.ok(!prompt.includes('纸券云雀')&&!prompt.includes('纸券白鹭'))
     return sim(ix++?next:first)
   }
   const data=JSON.parse(prompt.split('\n').at(-1)),items=data.materials??[]
   assert.deepEqual(items.map(ref),expected.map(ref))
   assert.deepEqual(items.map(m=>m.content),expected.map(m=>m.content))
   if(mode!=='omitted')assert.ok(!prompt.includes('纸券云雀'))
   if(schema.properties.sourceNodeId){
     review++
     const c=data.candidates[0],original=items[0]
     return sim({status:'pass',sourceNodeId:null,reason:'【模拟】锚点已核对',instruction:null,help:null,evidence:[
       {nodeId:c.nodeId,quote:c.text,...(original?{sourceId:original.id,sourceQuote:original.content.trim(),anchors:mode==='omitted'?['第七展厅','6138']:['第三展厅','7249']}:{} )}]})
   }
   compose++;return sim({text:mode==='omitted'?'请前往第七展厅，凭纸券云雀 6138 入场。':mode==='deleted'?'【模拟】不使用原件的创作。':'请前往第三展厅，凭纸券白鹭 7249 入场。'})
 }
 const reopen=()=>{p?.close();g?.close();g=new Progress(join(temp,mode+'-g.db'),options);p=planner(model,[],{file:join(temp,mode+'-p.db'),progress:g})}
 const act=(actor,command)=>g.apply(id,randomUUID(),{actor,command}).view
 try{
   reopen()
   const start=await p.plan(initial.text,initial.meta)
   info.start=start.validation.status
   const {planId,revision:prev,...options}=revision.meta
   const d=mode==='ambiguous'?start:await p.revise(revision.text,options)
   info.validation=d.validation
   info.materials=d.materials.map(m=>({...ref(m),name:m.name,size:m.size,verified:m.verified??null}))
   info.refs=d.nodes[0].materialRefs
   if(!allowed){assert.equal(d.validation.canConfirm,false);assert.throws(()=>p.confirm(d));info.ok=true;continue}
   assert.equal(d.validation.canConfirm,true)
   assert.deepEqual(info.refs,expected.map(ref))
   if(mode==='self-report')assert.notEqual(d.materials[0].verified,true)
   if(mode==='clarified')assert.equal(start.validation.canConfirm,false)
   if(mode==='mixed')assert.equal(d.materials.length,2)
   assert.throws(()=>p.confirm(start))
   reopen()
   assert.deepEqual(p.current().draft,d)
   assert.deepEqual(await p.revise(revision.text,options),d)
   const approved=p.confirm(d);id=d.id
   const plan=toProgress(d),card=act('chief',{type:'create',plan}).cards[0]
   const v=act('user',{type:'decide',cardId:card.id,version:card.version,approve:true})
   act('system',{type:'dispatch',nodeId:'n1',revision:v.revision})
   const packet=g.packet(id,'n1')
   assert.deepEqual(packet.materialRefs,info.refs)
   const wrong=structuredClone(packet);wrong.materialRefs=mode==='omitted'?[]:[ref(a)]
   wrong.inputDigest=hash(JSON.stringify({inputs:wrong.inputs,materialRefs:wrong.materialRefs}))
   await assert.rejects(p.execute(wrong,{}))
   const snap=await p.execute(packet,{})
   reopen()
   assert.equal(p.recover(packet,approved,snap).action,'review')
   const ident={nodeId:'n1',version:packet.version,runId:packet.runId}
   act('worker',{type:'submit',nodeId:ident.nodeId,runId:ident.runId,result:{summary:'【模拟】完成',artifacts:[{path:'result.txt',sha256:snap.artifact.sha256}]}})
   const r=await p.reviewOutput(ident)
   assert.equal(r.status,'pass')
   const done=act('system',{type:'verify',nodeId:'n1',runId:packet.runId,ok:true,reason:r.reason})
   const c=done.cards.find(c=>c.kind==='signoff')
   act('user',{type:'decide',cardId:c.id,version:c.version,approve:true,previewed:c.manifest})
   reopen();info.result=g.show(id).stage;info.output=snap.artifact.text
   info.ok=info.result==='signed'&&compose===1&&review===1
 }catch(e){info.error=e.message;info.where=e.stack.split('\n').slice(1,3)}
 finally{info.counts={planning:ix,compose,review};if(!info.ok)failed.push(mode);console.log(JSON.stringify(info));g.close();p.close()}
}
rmSync(temp,{recursive:true,force:true})
if(stage==='after')assert.deepEqual(failed,[])
