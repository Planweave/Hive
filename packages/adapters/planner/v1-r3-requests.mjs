import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync,rmSync,appendFileSync,readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join,resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
const [dir,stage,childFile] = process.argv.slice(2)
const {planner}=await import(pathToFileURL(resolve(dir,'planner.ts')))
const base={name:'【模拟】重试',goal:'【模拟】草稿',success:'交付',mode:'delivery',minutes:2,limitation:'',
  nodes:[{title:'【模拟】成品',instruction:'写稿',minutes:2,policy:'交付',why:'用户要求',gate:'签收',seconds:0,modelTier:'cheap',depends:[],capability:'ai.compose',choices:[]}]}
const raw=value=>({value,model:'mock',cost:null,usage:null,session:null})
const repair=raw({ambiguous:false,reason:'【模拟】补齐',patches:[{nodeIndex:1,purpose:'deliverable'}],suggestions:[],choices:[],question:''})
const req=requestId=>({requestId,revision:1})
const act=(p,key)=>p.retryValidation(req(key))
const status=p=>p.then(d=>d.validation.status,e=>e.message)
if(childFile) {
  const p=planner(async()=>{
    appendFileSync(childFile+'.log','X\n')
    process.send('in-model',()=>process.exit(62))
    return new Promise(()=>{})
  },[],{file:childFile})
  await act(p,'X')
} else {
  const tmp=mkdtempSync(join(tmpdir(),'requests-'))
  try {
    for(const op of ['X-before-Y','revise-before-retry','unkeyed-revise-before-retry']) {
      const file=join(tmp,op+'.db'), calls=file+'.log'
      let p=planner(async (_,s)=>{if(s.properties.nodes)return raw(base);throw Error('TIMEOUT')},[],{file})
      const initial=await p.plan(base.goal,{requestId:'initial'})
      assert.equal(initial.validation.status,'unavailable');p.close()
      const crashed=op==='X-before-Y'
      if(crashed) {
        const c=fork(import.meta.filename,[dir,stage,file],{stdio:['ignore','ignore','inherit','ipc']})
        const exit=once(c,'exit')
        assert.equal((await Promise.race([once(c,'message'),exit]))[0],'in-model')
        assert.equal((await exit)[0],62)
      }
      const gate=Promise.withResolvers(),entered=Promise.withResolvers()
      if(crashed&&stage==='after') {
        const same=planner(async()=>{throw Error('MUST_NOT_RESEND')},[],{file})
        assert.equal(await status(act(same,'X')),'REQUEST_IN_PROGRESS')
        assert.equal(same.counts().planningCalls,2)
        same.close()
      }
      let n=0
      p=planner(async(_,s)=>{
        appendFileSync(calls,(n?'X-replayed':crashed?'Y':'edit')+'\n')
        if(!n++) {entered.resolve();await gate.promise}
        return s.properties.nodes?raw({...base,nodes:[{...base.nodes[0],purpose:'deliverable'}]}):repair
      },[],{file})
      const edit=()=>p.revise('【模拟】只改标题',op.startsWith('unkeyed')?{}:{requestId:'edit'})
      const primary=status(crashed?act(p,'Y'):edit())
      await entered.promise
      const secondary=await status(act(p,'X'))
      gate.resolve()
      const leader=await primary
      const latest=p.current().draft,counts=p.counts()
      p.close()
      let replayCalls=0
      p=planner(async()=>{replayCalls++;throw Error('DUPLICATE')},[],{file})
      assert.deepEqual(await p.plan(base.goal,{requestId:'initial'}),initial)
      if(stage==='after') {
        if(crashed)assert.deepEqual(await act(p,'Y'),latest)
        else if(!op.startsWith('unkeyed'))assert.deepEqual(await edit(),latest)
        assert.deepEqual(p.current().draft,latest)
      }
      const history=readFileSync(calls,'utf8').trim().split('\n')
      const old=await status(act(p,'X'))
      console.log(JSON.stringify({op,stage,leader,secondary,old,history,replayCalls,revision:latest.revision,counts}))
      if(stage==='after'){
        assert.equal(secondary,'REQUEST_IN_PROGRESS')
        assert.equal(leader,crashed?'repaired':'valid')
        assert.equal(old,crashed?'REPAIR_LIMIT_REACHED':'STALE_DRAFT')
        assert.deepEqual(history,crashed?['X','Y']:['edit'])
        assert.equal(counts.executionCount,0)
        assert.equal(replayCalls,0)
      }
      p.close()
    }
  }finally {rmSync(tmp,{recursive:true,force:true})}
}
