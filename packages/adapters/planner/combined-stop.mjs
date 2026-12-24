// 【模拟】Stopping one branch must fence its old packet without hiding another delivery.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
const [folder,core]=process.argv.slice(2)
const load=f=>import(pathToFileURL(resolve(f)))
const {planner,toProgress}=await load(join(folder,'planner.ts'))
const {Progress}=await load(core)
const f=JSON.parse(readFileSync(new URL('test/fixtures/hive-trial-combined/input/mid.json',import.meta.url),'utf8'))
const {examples,...plan}=f
plan.nodes=plan.nodes.map(({id,dependsOn,kind,type,status,executor,...n})=>({...n,depends:dependsOn.map(x=>+x.slice(1))}))
const tmp=mkdtempSync(join(tmpdir(),'stop-'))
for(const mode of ['sole','another-work','another-card']){
 const d=structuredClone(plan)
 if(mode==='sole')d.nodes.pop()
 const model=async(prompt,schema)=>{
   const value=schema.properties.nodes?d:{text:examples[d.nodes.findIndex(n=>n.instruction===JSON.parse(prompt.split('\n').at(-1)).instruction)]}
   return {model:'【模拟】生成器',session:null,usage:null,cost:null,value}
 }
 let p,g
 const reopen=()=>{
   p?.close();g?.close()
   g=new Progress(join(tmp,mode+'-core.db'),{workspaceId:'test',deviceId:'mock',tools:[]})
   p=planner(model,[],{progress:g,file:join(tmp,mode+'-planner.db')})
 }
 try{
   reopen()
   const draft=await p.plan(d.goal)
   const {id}=draft,approval=p.confirm(draft)
   const view=()=>g.show(id)
   const send=(actor,command)=>g.apply(id,randomUUID(),{actor,command}).view
   const card=send('chief',{type:'create',plan:toProgress(draft)}).cards[0]
   send('user',{type:'decide',cardId:card.id,version:card.version,approve:true})
   const run=async nodeId=>{
     send('system',{type:'dispatch',nodeId,revision:view().revision})
     const packet=g.packet(id,nodeId)
     const inputs=nodeId==='n1'?{}:{n1:examples[0]}
     const s=await p.execute(packet,inputs)
     send('worker',{type:'submit',nodeId,runId:s.runId,result:{summary:'【模拟】交付',artifacts:[{path:nodeId+'.txt',sha256:s.artifact.sha256}]}})
     send('system',{type:'verify',nodeId,runId:s.runId,ok:nodeId!=='n2',reason:'【模拟】检查桩的核验结果',
       ...(nodeId==='n2'?{correction:{needsHuman:true,help:'【模拟】缺少原文，请确认是否停止。'}}:{})})
     return {packet,s,inputs}
   }
   await run('n1')
   const {packet,s,inputs}=await run('n2')
   if(mode==='another-card')await run('n3')
   const original=view().cards.find(c=>c.kind==='signoff')
   const cmd={action:'stop',nodeId:'n2',revision:view().revision}
   assert.ok(g.previewCorrection(id,cmd).blockers.includes('STALE_CORRECTION'))
   cmd.correctionId=view().corrections.at(-1).id
   assert.equal(g.previewCorrection(id,cmd).allowed,true)
   send('user',{type:'correctBranch',...cmd})
   reopen()
   const v=view(),prior=p.counts()
   assert.ok(v.stoppedNodeIds.includes('n2')&&v.nodes[1].branchStopped)
   assert.equal(v.stage,mode==='sole'?'stopped':'active')
   if(mode==='sole')assert.ok(v.eta==='已停止'&&v.summary.includes('没有待执行工作')&&!v.cards.length)
   if(mode==='another-work'){assert.deepEqual(v.dispatchable,['n3']);await run('n3')}
   assert.ok(!original||!v.cards.some(c=>c.id===original.id))
   const sign=view().cards.find(c=>c.kind==='signoff')
   if(mode!=='sole'){
     assert.ok(sign)
     assert.ok(JSON.stringify(sign.manifest).includes('n3')&&!JSON.stringify(sign.manifest).includes('n2'))
   }
   const before=p.counts()
   await assert.rejects(p.execute(packet,inputs))
   assert.throws(()=>p.recover(packet,approval,s))
   await assert.rejects(p.reviewOutput({nodeId:'n2',version:packet.version,runId:packet.runId}),/STALE_REVIEW/)
   assert.throws(()=>send('system',{type:'dispatch',nodeId:'n2',revision:view().revision}))
   assert.deepEqual(p.counts(),before)
   console.log(JSON.stringify({mode,stage:v.stage,eta:v.eta,summary:v.summary,stopped:v.stoppedNodeIds,
      manifest:sign?.manifest,prior,counts:p.counts(),source:'【模拟】固定核心停止后重启',ok:true}))
 }finally{p.close();g.close()}
}
rmSync(tmp,{recursive:true,force:true})
