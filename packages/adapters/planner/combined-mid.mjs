// 【模拟】Faithful timings from the host's mid-details-before traces. Distinct core connections.
import {randomUUID} from 'node:crypto'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {resolve,join} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
const [dir,core,stage,legacy]=process.argv.slice(2)
const load=f=>import(pathToFileURL(resolve(f)))
const api=await load(join(dir,'planner.ts')),old=await load(join(legacy,'planner.ts')),{Progress}=await load(core)
const raw=JSON.parse(readFileSync(new URL('test/fixtures/hive-trial-combined/input/mid.json',import.meta.url)))
const {examples,...plan}=raw
plan.nodes=plan.nodes.map(({id,dependsOn,kind,type,status,executor,...row})=>({...row,depends:dependsOn.map(x=>+x.slice(1))}))
const opts={workspaceId:'mock',deviceId:'machine',tools:[]}
const failed=[]
for(const mode of ['between-reads','concurrent','recover-old']){
 const out={source:'【模拟】原拓扑与正文，实际两库，核验用量为脚本值',mode,stage,seen:[]}
 const root=mkdtempSync(join(tmpdir(),'check-race-')),db=join(root,'c.db'),file=join(root,'p.db')
 const sim=(value,review=false)=>({value,model:'【模拟】离线',usage:{input_tokens:review?3:2,output_tokens:1},cost:0.25,session:null})
 let g=new Progress(db,opts),other=new Progress(db,opts),p,id,hook
 const started=Promise.withResolvers(),gate=Promise.withResolvers()
 const model=async(prompt,schema)=>{
   if(schema.properties.nodes)return sim(plan)
   const payload=JSON.parse(prompt.split('\n').at(-1))
   if(!schema.properties.sourceNodeId)return sim({text:examples[plan.nodes.findIndex(n=>n.instruction===payload.instruction)]})
   const nodeId=payload.targetNodeId
   assert.deepEqual(payload.candidates.map(c=>c.nodeId),[nodeId,'n1'])
   out.seen.push(nodeId)
   if(mode==='concurrent'&&nodeId==='n2'){started.resolve();await gate.promise}
   return sim({status:'pass',sourceNodeId:null,reason:'【模拟】验收通过',help:null,instruction:null,evidence:[{nodeId,quote:payload.candidates[0].text}]},true)
 }
 const source={show:key=>{const v=g.show(key);if(hook){const insert=hook;hook=null;insert()}return v},events:key=>g.events(key),packet:(...a)=>g.packet(...a)}
 const open=f=>f.planner(model,[],{file,progress:source})
 const restart=()=>{p.close();g.close();g=new Progress(db,opts);p=open(api)}
 const view=()=>g.show(id),apply=(actor,command,key=randomUUID(),conn=g)=>conn.apply(id,key,{actor,command}).view
 const dispatch=async nodeId=>{apply('system',{type:'dispatch',nodeId,revision:view().revision});return p.execute(g.packet(id,nodeId),nodeId==='n1'?{}:{n1:examples[0]})}
 const submit=(s,conn=g)=>apply('worker',{type:'submit',nodeId:s.nodeId,runId:s.runId,result:{summary:s.artifact.text,artifacts:[{path:s.runId+'.txt',sha256:s.artifact.sha256}]}},randomUUID(),conn)
 const ref=({nodeId,runId,version})=>({nodeId,runId,version})
 const verify=(snap,review)=>{
   const trace=[snap.call,...(review?.call?[review.call]:[])]
   const usage={tokens:trace.reduce((n,c)=>n+c.usage.input_tokens+c.usage.output_tokens,0),usd:trace.reduce((n,c)=>n+c.cost,0)}
   const ok=!review||review.status==='pass'
   const command={type:'verify',nodeId:snap.nodeId,runId:snap.runId,reason:review?.reason??'【模拟】核验',ok,usage,
    ...(!ok?{correction:{needsHuman:true,help:review.help}}:{})}
   const key='check-'+snap.runId
   const before=view().usage.tokens
   apply('system',command,key);apply('system',command,key)
   assert.equal(view().usage.tokens,before+usage.tokens)
 }
 try{
   p=open(mode==='recover-old'?old:api)
   const d=await p.plan(plan.goal);p.confirm(d);id=d.id
   const card=apply('chief',{type:'create',plan:api.toProgress(d)}).cards[0]
   apply('user',{type:'decide',cardId:card.id,version:card.version,approve:true})
   const shared=await dispatch('n1');submit(shared);verify(shared)
   const a=await dispatch('n2'),b=await dispatch('n3')
   submit(a)
   out.before=view().revision
   const insert=()=>{submit(b,other);out.inserted=view().revision}
   const review=r=>p.reviewOutput(ref(r)).catch(e=>e.message)
   if(mode!=='concurrent')hook=insert
   const ra=review(a)
   if(mode==='concurrent'){await started.promise;insert();gate.resolve()}
   const first=await ra
   const rb=await review(b)
   verify(b,rb)
   out.first=first?.status??first
   restart()
   const next=await review(a)
   out.reopened=next?.status??next
   if(next?.status){
     if(mode==='recover-old'){
       assert.equal(out.first,'STALE_REVIEW')
       assert.equal(next.status,'needs_human')
       assert.equal(next.call,null)
       assert.deepEqual(out.seen,['n3'])
     }else assert.deepEqual(next,first)
     verify(a,next)
   }
   if(view().cards.some(c=>c.kind==='signoff')){
     const c=view().cards.find(c=>c.kind==='signoff')
     apply('user',{type:'decide',cardId:c.id,version:c.version,approve:true,previewed:c.manifest})
   }
   restart()
   out.usage=view().usage;out.state=view().stage;out.counts=p.counts();out.corrections=view().corrections
   out.ok=out.before===8&&out.inserted===9&&(mode==='recover-old'?
     out.usage.tokens===13&&out.corrections?.[0]?.status==='needs_user':
     out.usage.tokens===17&&out.usage.usd===1.25&&out.state==='signed'&&out.seen.join()==='n2,n3')
 }catch(e){out.error=e.message;out.where=e.stack.split('\n').slice(1,4)}
 finally{if(!out.ok)failed.push(mode);console.log(JSON.stringify(out));p?.close();g.close();other.close();rmSync(root,{recursive:true,force:true})}
}
if(stage==='after')assert.deepEqual(failed,[])
