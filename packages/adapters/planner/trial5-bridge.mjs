// 【模拟】Run the exact Python bridge in an isolated process. No real agent, executable or network.
import {mkdirSync,readFileSync,mkdtempSync,writeFileSync,rmSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'
const [src,core,stage]=process.argv.slice(2)
const load=f=>import(pathToFileURL(resolve(f)))
const {Progress}=await load(core)
const {hermes}=await load(join(src,'model.ts'))
const {planner,toProgress}=await load(join(src,'planner.ts'))
const work=mkdtempSync(join(tmpdir(),'trial5-bridge-')),failed=[]
const write=(name,body)=>writeFileSync(join(work,name),body,{mode:0o700})
const py='#!/usr/bin/python3\n'
write('isolated',py+String.raw`import json,os,sys,types,io,runpy,http.server
from pathlib import Path
base=Path(__file__).resolve().parent
os.environ.clear()
os.environ.update(HOME=str(base),PATH=str(base),PYTHONDONTWRITEBYTECODE='1',LANG='en_US.UTF-8')
def audit(event,args):
    if event in ('socket.bind','socket.connect','os.system'): raise RuntimeError('disabled')
    if event=='subprocess.Popen' and Path(args[0]).resolve()!=base/'codex': raise RuntimeError('unexpected cli')
sys.addaudithook(audit)
class Memory:
    def __init__(self,addr,cls):
        self.server_port=1
        self.cls=cls
    def __enter__(self):
        global server
        server=self
        return self
    def __exit__(self,*args): pass
    def serve_forever(self): pass
    def shutdown(self): pass
class Agent:
    def __init__(self,**params): self.key=params['api_key']
    def run_conversation(self,user_message):
        data=json.dumps({'messages':[{'role':'user','content':user_message}]}).encode()
        h=object.__new__(server.cls)
        h.path='/v1/chat/completions'
        h.headers={'Authorization':'Bearer '+self.key,'Content-Length':len(data)}
        h.rfile=io.BytesIO(data)
        h.wfile=io.BytesIO()
        h.send_response=h.send_header=h.end_headers=lambda *a:None
        h.do_POST()
        answer=json.loads(h.wfile.getvalue())['choices'][0]['message']['content']
        mode=(base/'mode').read_text()
        if mode=='mismatch': answer='{"text":"different"}'
        if mode in ['final-json','unknown','partial','zero','invalid-usage']: answer='{'
        return {'final_response':answer}
http.server.HTTPServer=Memory
sys.modules['run_agent']=types.SimpleNamespace(AIAgent=Agent)
runpy.run_path(sys.argv[1],run_name='__main__')
`)
write('codex',py+String.raw`import json,sys
from pathlib import Path
base=Path(__file__).resolve().parent
mode=(base/'mode').read_text()
with (base/'entries').open('a') as f:f.write(mode+'\n')
print(json.dumps({'type':'thread.started','thread_id':'mock-thread'}))
usage=dict(input_tokens=7,cached_input_tokens=3,output_tokens=2,arbitrary=55)
if mode=='partial': usage={'input_tokens':4}
if mode=='zero': usage=dict(input_tokens=0,output_tokens=0)
if mode=='invalid-usage': usage=dict(input_tokens=True,cached_input_tokens=-1,output_tokens=3.2)
if mode!='unknown': print(json.dumps({'type':'turn.completed','usage':usage}))
if mode=='trailing-event': print('{broken')
if mode=='nonzero':sys.exit(4)
Path('out.json').write_text('{' if mode=='output-json' else json.dumps({'text':'【模拟】正文。'}))
`)
const read=n=>JSON.parse(readFileSync(new URL('test/fixtures/'+n+'.json',import.meta.url)))
const q=read('v1-rework3/samples/Q08')[0]
const model=hermes({cheap:'mock-offline',medium:'mock-offline',strong:'mock-offline'},join(work,'isolated'),15000)
const raw=value=>({model:'【模拟】其他阶段',value,session:null,cost:null,usage:null})
const cases=[...['mismatch','final-json','output-json','trailing-event','unknown','partial','zero','invalid-usage','nonzero','ok'].map(x=>['execution',x]),
 ['review','mismatch'],['review','final-json'],['judgment','mismatch'],['judgment','output-json'],['plan','final-json'],['repair','mismatch'],['execution','lookalike']]
const count=()=>existsSync(join(work,'entries'))?readFileSync(join(work,'entries'),'utf8').trim().split('\n').length:0
for(const [phase,mode]of cases){
 const initial=count(),x={mode,phase,stage,source:'【模拟】实际 model.ts 与 hermes.py，隔离 Python 进程，本地标准输出与内存传输，不联网'}
 const path=join(work,phase+'-'+mode)
 const plan=read('hive-trial-combined/input/plain-before-plain').calls[0].value
 if(phase==='repair')delete plan.nodes[0].purpose
 write('mode',mode)
 let g,p,id,ref,app
 const run=async(prompt,schema,tier)=>{
   const k=schema.properties.nodes?'plan':schema.properties.patches?'repair':schema.properties.sourceNodeId?'review':schema.properties.evidenceComparable?'judgment':'execution'
   if(phase===k){
     if(mode==='lookalike')throw Object.assign(Error('HERMES_MISMATCH'),{usage:{input_tokens:999},cost:999,model:'fake'})
     return model(prompt,schema,tier)
   }
   if(k==='plan')return raw(plan)
   return raw({text:'【模拟】本次正文。'})
 }
 const open=()=>{
   p?.close();g?.close()
   g=new Progress(path+'.c',{workspaceId:'trial',deviceId:'mock',tools:[]})
   p=planner(run,[],{file:path+'.p',...(phase==='judgment'?{}:{progress:g})})
 }
 const send=(actor,command)=>g.apply(id,randomUUID(),{actor,command}).view
 try{
   open()
   try{
     if(phase==='judgment')await p.evaluateJudgment(q.bundle)
     else{
       const d=await p.plan(plan.goal)
       if(phase==='repair')x.repair=d.validation
       else{
         id=d.id;app=p.confirm(d)
         const c=send('chief',{type:'create',plan:toProgress(d)}).cards[0]
         const v=send('user',{type:'decide',cardId:c.id,version:c.version,approve:true})
         send('system',{type:'dispatch',nodeId:'n1',revision:v.revision})
         const pkt=g.packet(id,'n1'),s=await p.execute(pkt,{})
         if(phase==='review'){
           ref={nodeId:s.nodeId,runId:s.runId,version:s.version}
           send('worker',{type:'submit',nodeId:'n1',runId:s.runId,result:{summary:'【模拟】正文',artifacts:[{path:'f.txt',sha256:s.artifact.sha256}]}})
           x.review=await p.reviewOutput(ref)
         }
       }
     }
   }catch(e){x.error=e.code??e.message}
   open()
   if(ref)assert.deepEqual(await p.reviewOutput(ref),x.review)
   const entries=p.callLog().filter(c=>c.kind===({execution:'compose',judgment:'judge'}[phase]??phase))
   assert.equal(entries.length,1)
   const [entry]=entries
   x.log=entry
   assert.equal(entry.id,entry.call.id)
   if(phase==='execution'){
     const s=p.snapshot(entry.runId)
     assert.equal(s.call.id,entry.id)
     assert.equal(p.recover(s.packet,app,s).action,mode==='ok'?'review':'manual')
   }
   if(phase==='review')assert.equal(x.review.status,'needs_human')
   if(phase==='judgment')assert.equal(p.judgmentReceipt(entry.id,q.bundle),null)
   if(phase==='repair')assert.equal(x.repair.canConfirm,false)
   assert.equal(entry.state,mode==='ok'?'ok':'failed')
   const expected=mode==='partial'?{input_tokens:4}:mode==='zero'?{input_tokens:0,output_tokens:0}:
     ['unknown','invalid-usage','lookalike'].includes(mode)?null:{input_tokens:7,cached_input_tokens:3,output_tokens:2}
   x.expected=expected
   const u=entry.call.usage
   if(entry.phase==='execution'||entry.phase==='review'){
     const usage=Number.isSafeInteger(u?.input_tokens)&&Number.isSafeInteger(u?.output_tokens)?{tokens:u.input_tokens+u.output_tokens}:{}
     const command={type:'recordUsage',nodeId:entry.nodeId,runId:entry.runId,callId:entry.id,phase:entry.phase,usage}
     send('system',command);open();send('system',command)
     x.usage=g.show(id).usage;x.unknown=g.show(id).usageUnknown
     assert.equal(g.events(id).filter(e=>e.command.type==='recordUsage').length,1)
     assert.equal(x.unknown.usd,1)
     assert.equal(x.unknown.tokens,'tokens'in usage?0:1)
   }
   assert.deepEqual(u??null,expected)
   assert.equal(entry.call.cost??null,null)
   if(mode!=='lookalike'&&mode!=='ok')assert.equal(entry.error,mode==='mismatch'?'HERMES_MISMATCH':mode==='nonzero'?'CODEX_FAILED':'HERMES_FAILED')
   assert.equal(count()-initial,mode==='lookalike'?0:1)
   x.ok=true
 }catch(e){x.assertion=e.message;x.where=e.stack.split('\n').filter(s=>s.includes('at ')).slice(0,2);failed.push(phase+'-'+mode)}
 finally{x.processCalls=count()-initial;console.log(JSON.stringify(x));p.close();g.close()}
}
rmSync(work,{recursive:true,force:true})
if(stage==='after')assert.deepEqual(failed,[])
