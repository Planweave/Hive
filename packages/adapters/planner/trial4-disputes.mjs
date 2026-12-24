// 【模拟】Test plan-scoped disputes through removal, reopen, legacy receipts and fresh uploads.
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {resolve,join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'
const [src,core,oldDir,stage]=process.argv.slice(2)
const load=f=>import(pathToFileURL(resolve(f)))
const now=await load(join(src,'planner.ts')),old=await load(join(oldDir,'planner.ts'))
const {Progress}=await load(core)
const input=JSON.parse(readFileSync(new URL('test/fixtures/hive-trial-combined/input/uploads1-replace.json',import.meta.url)))
const tmp=mkdtempSync(join(tmpdir(),'r4-disputes-')),bad=[]
for(const mode of ['same','no-hash','old-missing-hash','unkeyed','legacy-receipt','new-id','new-version','reuploaded','unrelated','metadata','asserted','double-edit']){
 const [a,b]=input.requests.map(q=>structuredClone(q.meta.materials[0]))
 const first={...a,verified:false}
 let chosen={...a}
 if(mode==='new-id')chosen.id='fresh'
 if(mode==='new-version')chosen={...b,id:a.id}
 if(mode==='no-hash')delete chosen.sha256
 if(mode==='old-missing-hash')delete first.sha256
 if(mode==='reuploaded')delete first.verified
 if(mode==='metadata')delete chosen.content
 if(mode==='asserted')chosen.verified=true
 const allow=['new-id','new-version','reuploaded','unrelated'].includes(mode)
 if(mode==='unrelated')chosen={...b}
 const file=join(tmp,mode+'.db'),coreDb=join(tmp,mode+'-g.db')
 const ref=({id,sha256})=>({id,sha256})
 const original=structuredClone(input.calls[0].value)
 let p,g,text,write=0,call=0
 const model=async(prompt,schema)=>{
   const sim=value=>({value,model:'【模拟】隔离模型',cost:null,usage:null,session:null})
   if(schema.properties.nodes){
     call++
     assert.ok(!prompt.includes('纸券云雀')&&!prompt.includes('纸券白鹭'))
     return sim(structuredClone(original))
   }
   const context=JSON.parse(prompt.split('\n').at(-1))
   write++;text=context.materials[0].content
   return sim({text:'【模拟】本次核对已完成。'})
 }
 const open=(api=now)=>{
   p?.close();g?.close()
   g=new Progress(coreDb,{workspaceId:'sim',deviceId:'test',tools:[]})
   p=api.planner(model,[],{file,progress:g})
 }
 const key=()=>mode==='unkeyed'?{}:{requestId:randomUUID()}
 const prior=mode==='legacy-receipt'?old:now
 const r={stage,mode,allow,source:'【模拟】v1 上传、v2 删除、v3 重新声明'}
 try{
   open(prior)
   const firstReq={...key(),materials:[first]}
   const one=await p.plan(original.goal,firstReq)
   r.first=one.validation.status
   open(prior)
   original.nodes[0].materialRefs=[]
   const two=await p.revise('【模拟】删除全部附件，暂不使用原件。',{...key(),materials:[]})
   assert.deepEqual(two.materials,[])
   r.cleared=two.validation.status
   open()
   if(mode==='double-edit')await p.revise('【模拟】修改名称。')
   original.nodes[0].materialRefs=[ref({...chosen,sha256:chosen.sha256??a.sha256})]
   const final=await p.revise('【模拟】本轮使用重新上传的文件。',{...key(),materials:[chosen]})
   r.final=final.validation.status;r.files=final.materials.map(m=>({...ref(m),verified:m.verified??null}))
   open()
   if(firstReq.requestId)assert.deepEqual(await p.plan(original.goal,firstReq),one)
   assert.deepEqual(p.current().draft,final)
   if(!final.validation.canConfirm){assert.throws(()=>p.confirm(final));r.ok=!allow&&final.validation.errorCode==='MATERIAL_SCOPE_REQUIRED';continue}
   const app=p.confirm(final)
   const send=(actor,command)=>g.apply(final.id,randomUUID(),{actor,command}).view
   const card=send('chief',{type:'create',plan:now.toProgress(final)}).cards[0]
   const active=send('user',{type:'decide',cardId:card.id,version:card.version,approve:true})
   send('system',{type:'dispatch',nodeId:'n1',revision:active.revision})
   const pkt=g.packet(final.id,'n1')
   const result=await p.execute(pkt,{})
   assert.equal(p.recover(pkt,app,result).action,'review')
   r.packet=pkt.materialRefs
   r.ok=allow&&chosen.content===text&&write===1&&!final.materials[0].verified
 }catch(e){r.error=e.message}
 finally{if(!r.ok)bad.push(mode);Object.assign(r,{write,call});console.log(JSON.stringify(r));p.close();g.close()}
}
rmSync(tmp,{recursive:true,force:true})
if(stage==='after')assert.deepEqual(bad,[])
