// 【模拟】Use the immutable event prefixes from the core owners. A separate repair uses a new local SQLite file.
import assert from 'node:assert/strict'
import {readFileSync,mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
const [src,core,which]=process.argv.slice(2)
const load=f=>import(pathToFileURL(resolve(f)))
const {Progress,packet,replay,project}=await load(core)
const {packetDigest}=await load(join(src,'packet.ts'))
const read=f=>JSON.parse(readFileSync(new URL('test/fixtures/hive-trial-combined2/input/'+f+'.json',import.meta.url)))
const sample=read('combination-samples')
const emit=o=>console.log(JSON.stringify({which,source:'【模拟】核心原事件回放，按真实派发点复原包',...o,ok:true}))
const clean=x=>JSON.parse(JSON.stringify(x))
const prefix=(events,n)=>replay(events.slice(0,n))
for(const item of sample.cases){
 const {events,key}=item
 const results=[]
 for(const event of events.filter(e=>e.command.type==='dispatch')){
   const k=event.command.nodeId
   const pkt=clean(packet(prefix(events,event.revision),k))
   assert.equal(packetDigest(pkt),pkt.inputDigest)
   assert.equal(pkt.runId,event.id);results.push(pkt)
 }
 assert.deepEqual(results.map(p=>p.nodeId),item.dispatch)
 const view=project(replay(events))
 assert.equal(view.stage,item.end.stage)
 assert.equal(view.revision,item.end.revision)
 if(item.packet)assert.deepEqual(results.find(p=>p.runId===item.packet.runId),item.packet)
 let probes
 if(key==='T03'){
   for(const turn of [item.packets.first,item.packets.last]){
     for(const expected of [turn.sourcePacket,turn.packet])assert.deepEqual(results.find(p=>p.runId===expected.runId),expected)
   }
   assert.equal(item.packets.first.packet.inputDigest,item.packets.last.packet.inputDigest)
   assert.notEqual(item.packets.first.packet.runId,item.packets.last.packet.runId)
   assert.notEqual(item.packets.first.packet.version,item.packets.last.packet.version)
 }
 if(key==='B02'){
   probes=[12,13,14].map(n=>{
     const v=project(prefix(events,n))
     const needs=v.corrections.filter(x=>x.status==='needs_user').map(c=>({id:c.id,nodeId:c.nodeId,actions:c.actions,scope:c.affectedNodeIds}))
     return {summary:v.summary,dispatchable:v.dispatchable,checks:v.inbox.checks,stage:v.stage,needs,nodes:v.nodes.map(n=>[n.id,n.phase,n.status,n.runId??null])}
   })
   assert.deepEqual(probes,Object.values(item.stages))
 }
 emit({key,probes,stage:view.stage,revision:view.revision,packets:results.map(p=>[p.nodeId,p.runId,p.version,p.approvalCardId,p.inputDigest])})
}
const legacy=sample.old.find(c=>c.key==='O05')
assert.equal(legacy.retried,'duplicate');assert.equal(legacy.direct,'VALIDATION_REQUIRED')
emit({key:'O05',source:'【模拟】核对旧补齐快照的只读字段，未重建旧库',duplicate:legacy.retried,direct:legacy.direct})
const dir=mkdtempSync(join(tmpdir(),'r4-purpose-')),file=join(dir,'core.db')
const opts={workspaceId:'sim',deviceId:'local',tools:[]}
let g=new Progress(file,opts)
try{
 const plan={id:'p',ruleVersion:'hive-v1',mode:'delivery',name:'【模拟】补用途',goal:'【模拟】一份提纲',success:'可供预览',
   nodes:[{id:'draft',title:'【模拟】提纲',instruction:'【模拟】创作',dependsOn:[],kind:'ai',capability:'ai.compose',policy:'交付',why:'成品',gate:'审核'}]}
 const receipt=g.apply('p','first',{actor:'chief',command:{type:'create',plan}})
 assert.equal(receipt.view.validation.status,'needs_repair')
 const original=legacy.calls.find(c=>c.command.type==='repairDraft')
 const request={actor:original.actor,command:original.command}
 const updated=g.apply('p','repair',request)
 assert.equal(g.events('p').at(-1).materialScopeVersion,1)
 g.close();g=new Progress(file,opts)
 const retry=g.apply('p','repair',request)
 assert.equal(retry.duplicate,true);assert.equal(retry.eventId,updated.eventId)
 assert.equal(g.show('p').validation.canConfirm,true)
 emit({key:'repairDraft',source:'【模拟】真实新库和旧样例的补用途请求结构',old:legacy.direct,flag:g.events('p').at(-1).materialScopeVersion,
   same:retry.eventId===updated.eventId,validation:g.show('p').validation})
}finally{g.close();rmSync(dir,{force:true,recursive:true})}
if(which!=='v4'){
 const u=read('usage-events')
 for(const state of u.states){
   const s=prefix(u.events,state.revision),v=project(s)
   for(const k of ['stage','dispatchable','usage','usageUnknown'])assert.deepEqual(v[k],state[k])
   assert.deepEqual(v.inbox.checks,state.checks)
   if(state.revision===6)for(const expected of u.packets){
     const pkt=clean(packet(s,expected.nodeId))
     assert.deepEqual(pkt,expected);assert.equal(packetDigest(pkt),pkt.inputDigest)
   }
   emit({key:'usage-'+state.revision,stage:v.stage,usage:v.usage,unknown:v.usageUnknown,checks:v.inbox.checks})
 }
}
