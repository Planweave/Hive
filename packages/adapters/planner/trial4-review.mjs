// 【模拟】The host's deliberately incomplete verdict and independent variants.
// The provider can misjudge semantics. Match the actual quotes and log what was previewable.
import {createHash,randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {resolve,join} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
const [src,core,old,stage]=process.argv.slice(2)
const load=f=>import(pathToFileURL(resolve(f)))
const current=await load(join(src,'planner.ts')),prior=await load(join(old,'planner.ts'))
const {Progress}=await load(core)
const fixture=JSON.parse(readFileSync(new URL('test/fixtures/hive-trial-combined/input/plain-upload3-extra-literal.json',import.meta.url)))
const hash=s=>createHash('sha256').update(s).digest('hex')
const tmp=mkdtempSync(join(tmpdir(),'r4-review-')),bad=[]
const pass=['rewrite','explicit-pair','numbered','bullets','markdown','long','long-sentence','five-rows','creative','stylistic','decimal']
for(const mode of ['extra-literal','extra-line','extra-semicolon','same-number','one-long-quote','cross-record','repeated-anchor','missing-middle','unsupported-total','changed-source','legacy-open','manual','feedback',...pass]){
 const f=structuredClone(fixture),[plan,compose,review]=f.calls.map(c=>c.value)
 const orig=f.request.meta.materials[0]
 const first=review.evidence[0].quote,extra=compose.text.slice(first.length)
 const entry=(quote,sourceQuote,anchors)=>({nodeId:'n1',quote,sourceId:orig.id,sourceQuote,anchors})
 const plain=quote=>({nodeId:'n1',quote,sourceId:null,sourceQuote:null,anchors:[]})
 const good=mode==='creative'?'【模拟】写一首短诗。':'【模拟】依所附记录写简报。'
 if(mode==='extra-line')compose.text=first+'\n'+extra
 if(mode==='extra-semicolon')compose.text=first.slice(0,-1)+'；'+extra
 if(mode==='same-number')compose.text+= '也可用相同代码 6138。'
 if(mode==='one-long-quote')review.evidence[0].quote=compose.text
 if(mode==='rewrite'){
   compose.text='【模拟】入场时请带好纸券云雀 6138，前往第七展厅。'
   review.evidence[0].quote=compose.text
 }
 if(['explicit-pair','numbered','bullets','markdown','long','long-sentence','five-rows','missing-middle','cross-record','repeated-anchor','unsupported-total','decimal'].includes(mode)){
   const n=mode==='five-rows'?5:mode==='long'?55:mode==='missing-middle'?3:2
   const records=[],lines=[];review.evidence=[]
   for(let i=0;i<n;i++){
     const value=mode==='decimal'?10+i+0.25:i+71
     const code='区'+String.fromCharCode(0x4e00+i),anchor=value+'件'
     const record=code+'审核数为'+anchor+'。'
     const statement=code+'合计已审核'+anchor+'。'
     const prefix=mode==='numbered'?(i+1)+'. ':mode==='bullets'?'- ':mode==='markdown'?'**':''
     records.push(record)
     lines.push(prefix+(mode==='long-sentence'?'按照已登记的记录'.repeat(40):'')+statement+(mode==='markdown'?'**':''))
     review.evidence.push(entry(statement,record,[code,anchor]))
   }
   if(mode==='missing-middle')review.evidence.splice(1,1)
   if(mode==='cross-record'){review.evidence[1].sourceQuote=records.join('');review.evidence[1].anchors=[lines[1].slice(0,2),'71件']}
   if(mode==='repeated-anchor'){
     lines[1]='无来源的另一组也已审核71件。';review.evidence=[entry('审核71件',records[0],['71件'])]
   }
   if(mode==='unsupported-total')lines.push('合计审核143件。')
   if(mode==='markdown'){lines.unshift('## 核查情况');review.evidence.push(plain(lines[0]))}
   orig.content=records.join('\n')
   orig.size=Buffer.byteLength(orig.content);orig.sha256=hash(orig.content)
   plan.goal=f.request.text=plan.nodes[0].instruction=good
   compose.text=lines.join(mode==='explicit-pair'?'':'\n')
 }
 if(mode==='creative'){
   f.request.text=plan.goal=plan.nodes[0].instruction=good
   f.request.meta.materials=[];plan.nodes[0].materialRefs=[]
   compose.text='一朵云说要去旅行。风把海浪卷成明信片。\n没有邮票也能抵达。'
   review.evidence=[{nodeId:'n1',quote:'一朵云说要去旅行。'}]
 }
 if(mode==='stylistic'){
   f.request.text=plan.goal=plan.nodes[0].instruction='【模拟】用附件里的意象写一首小诗。'
   compose.text='纸券云雀飞过长廊。\n晚风轻轻翻页。'
   review.evidence=[entry('纸券云雀飞过长廊。',orig.content,['纸券云雀']),plain('晚风轻轻翻页。')]
 }
 if(mode==='manual')Object.assign(review,{status:'needs_human',help:'【模拟】请提供另一凭据的来源。',evidence:[]})
 if(mode==='feedback')Object.assign(review,{status:'correct',sourceNodeId:'n1',instruction:'【模拟】删去无据补充。',evidence:[plain(extra)]})
 if(mode==='changed-source')review.evidence[0].sourceId='other'
 const expected=pass.includes(mode)?'pass':mode==='feedback'?'correct':'needs_human'
 const observed={mode,stage,source:'【模拟】宿主历史响应和同形受控变体',expected,text:compose.text,original:orig.content,proposal:review,phases:[]}
 const model=async(prompt,schema)=>{
   const data=JSON.parse(prompt.split('\n').at(-1))
   const phase=schema.properties.nodes?'plan':schema.properties.sourceNodeId?'review':'compose'
   observed.phases.push(phase)
   if(phase==='review'){
     assert.equal(data.candidates[0].text,compose.text)
     assert.equal(data.candidates[0].sha256,hash(compose.text))
     if(mode!=='creative')assert.equal(data.materials[0].content,orig.content)
     observed.sent={sha256:data.candidates[0].sha256,source:data.materials?.[0]?.sha256}
   }
   return {value:structuredClone({plan,review,compose}[phase]),model:'【模拟】检查',usage:{tokens:4},cost:0.2,session:null}
 }
 let g,p
 const open=api=>{
   p?.close();g?.close()
   g=new Progress(join(tmp,mode+'-g.db'),{workspaceId:'sim',deviceId:'local',tools:[]})
   p=api.planner(model,[],{progress:g,file:join(tmp,mode+'-p.db')})
 }
 try{
   open(mode==='legacy-open'?prior:current)
   const d=await p.plan(f.request.text,f.request.meta),id=d.id
   p.confirm(d)
   const act=(actor,command)=>g.apply(id,randomUUID(),{actor,command}).view
   const c=act('chief',{type:'create',plan:current.toProgress(d)}).cards[0]
   const v=act('user',{type:'decide',cardId:c.id,version:c.version,approve:true})
   act('system',{type:'dispatch',nodeId:'n1',revision:v.revision})
   const packet=g.packet(id,'n1'),{nodeId,runId,version}=packet
   const r=await p.execute(packet,{})
   act('worker',{type:'submit',nodeId,runId,result:{summary:'【模拟】供检查',artifacts:[{path:'draft.txt',sha256:r.artifact.sha256}]}})
   const key={nodeId,runId,version}
   const once=await p.reviewOutput(key)
   observed.originalVerdict=once.status
   open(current)
   const recheck=await p.reviewOutput(key)
   if(mode!=='legacy-open')assert.deepEqual(recheck,once)
   assert.equal(once.call?.id,recheck.call?.id)
   assert.equal(p.counts().reviewCalls,1)
   assert.deepEqual(observed.phases,['plan','compose','review'])
   const ok=recheck.status==='pass'
   const result=act('system',{type:'verify',nodeId,runId,ok,reason:recheck.reason,
     ...(ok?{}:{correction:recheck.status==='correct'?{nodeId:recheck.sourceNodeId,instruction:recheck.instruction,evidence:recheck.evidence}:
         {needsHuman:true,help:recheck.help}})})
   observed.verdict=recheck.status;observed.card=result.cards.some(c=>c.kind==='signoff')
   observed.recheck=recheck;observed.correction=result.corrections?.at(-1)?.status
   observed.ok=recheck.status===expected&&observed.card===(expected==='pass')&&
     (expected!=='needs_human'||observed.correction==='needs_user')
 }catch(e){observed.error=e.message;observed.where=e.stack.split('\n').slice(1,3)}
 finally{if(!observed.ok)bad.push(mode);console.log(JSON.stringify(observed));p?.close();g?.close()}
}
rmSync(tmp,{recursive:true,force:true})
if(stage==='after')assert.deepEqual(bad,[])
