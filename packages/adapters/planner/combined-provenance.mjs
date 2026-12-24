// 【模拟】Check verified status and ineligible repeats before an attachment reaches execution.
import assert from 'node:assert/strict'
import {join,resolve} from 'node:path'
import {readFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
const [src,stage]=process.argv.slice(2)
const {planner}=await import(pathToFileURL(resolve(join(src,'planner.ts'))))
const seed=JSON.parse(readFileSync(new URL('test/fixtures/hive-trial-combined/input/uploads1-replace.json',import.meta.url)))
const ref=({id,sha256})=>({id,sha256})
const errors=[]
for(const mode of ['declared-origin','revoked-resend','revoked-omitted-sha','revoked-replaced','quoted-id','name-only','revoked-duplicate']){
 const original=structuredClone(seed.requests[0].meta.materials[0])
 const next=structuredClone(original)
 const value=structuredClone(seed.calls[0].value)
 const list=[original]
 if(mode==='declared-origin')Object.assign(original,{source:'archive',verified:true})
 if(mode.startsWith('revoked'))original.verified=false
 if(mode==='revoked-omitted-sha')delete next.sha256
 if(mode==='revoked-replaced'){
   Object.assign(next,structuredClone(seed.requests[1].meta.materials[0]),{id:original.id})
 }
 if(mode==='revoked-duplicate')list.push({...original,verified:true})
 if(mode==='quoted-id'){delete original.content;original.verified=true}
 if(mode==='name-only'){delete original.id;original.verified=true}
 const p=planner(async()=>({value,model:'【模拟】离线',session:null,cost:null,usage:null}))
 const r={stage,mode,source:'【模拟】声明与旧原件的两个同版变体'}
 try{
   const d=await p.plan(seed.requests[0].text,{materials:list})
   r.initial=d.validation.status;r.verified=d.materials.map(m=>m.verified)
   assert.ok(!d.materials.some(m=>m.verified===true))
   if(mode!=='declared-origin')assert.equal(d.validation.canConfirm,false)
   if(mode.startsWith('revoked-')&&mode!=='revoked-duplicate'){
     value.nodes[0].materialRefs=[ref(mode==='revoked-replaced'?next:original)]
     const changed=await p.revise('【模拟】重新核对原件',{materials:[next]})
     r.after=changed.validation.status;r.newVerified=changed.materials.map(m=>m.verified)
     assert.equal(changed.validation.canConfirm,mode==='revoked-replaced')
     assert.ok(!changed.materials.some(m=>m.verified===true))
   }
   r.ok=true
 }catch(e){r.error=e.message;errors.push(mode)}
 finally{p.close();console.log(JSON.stringify(r))}
}
if(stage==='after')assert.deepEqual(errors,[])
