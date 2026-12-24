// 【模拟】Exit immediately after planner judgment settles, before writing any service-side cache.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
const [src,old,stage,mode,file]=process.argv.slice(2)
const load=f=>import(pathToFileURL(resolve(join(f,'planner.ts'))))
const now=await load(src)
const rows=JSON.parse(readFileSync(new URL('test/fixtures/v1-rework3/samples/Q08.json',import.meta.url)))
if(mode){
  const api=mode==='legacy'?await load(old):now
  const sample=mode==='first'?rows[0]:rows.at(-1)
  const p=api.planner(async()=>({value:mode==='failure'?{}:sample.modelResponse,model:'【模拟】中断',
    session:null,cost:0,usage:{input_tokens:5,output_tokens:3}}),[],{file})
  try{
    await p.evaluateJudgment(sample.bundle)
    process.exit(71)
  }catch{process.exit(72)}
}else{
 const temp=mkdtempSync(join(tmpdir(),'r4-receipt-')),bad=[]
 for(const name of ['first','supplement','failure','legacy']){
  const path=join(temp,name+'.db')
  const child=spawnSync(process.execPath,['--experimental-strip-types',import.meta.filename,src,old,stage,name,path],{encoding:'utf8'})
  const sample=name==='first'?rows[0]:rows.at(-1)
  const result={mode:name,stage,source:'【模拟】子进程在判断落库与宿主缓存之间退出',exit:child.status}
  let calls=0
  const p=now.planner(async()=>{calls++;throw Error('No duplicate evaluation')},[],{file:path})
  try{
    assert.equal(child.status,name==='failure'?72:71)
    const records=p.callLog()
    assert.equal(records.length,1)
    const [entry]=records
    assert.equal(entry.id,entry.call.id)
    assert.equal(entry.call.cost,0)
    assert.deepEqual(entry.call.usage,{input_tokens:5,output_tokens:3})
    result.log=entry
    if(typeof p.judgmentReceipt!=='function')throw Error('No receipt reader')
    const original=p.judgmentReceipt(entry.id,sample.bundle)
    if(name==='failure'||name==='legacy')assert.equal(original,null)
    else{
      assert.ok(original)
      assert.equal(original.kind,name==='first'?'ask_preference':'withdraw_question')
      assert.deepEqual(original.call,entry.call)
      assert.deepEqual(p.judgmentReceipt(entry.id),original)
      for(const patch of [{planId:'other'},{nodeId:'other'},{evidenceVersion:'changed'},{priorities:[]},{previousQuestion:{questionVersion:2}}]){
        assert.equal(p.judgmentReceipt(entry.id,{...sample.bundle,...patch}),null)
      }
      original.kind='fake'
      assert.notEqual(p.judgmentReceipt(entry.id,sample.bundle).kind,original.kind)
    }
    assert.equal(calls,0)
    assert.equal(p.counts().judgmentCalls,1)
    result.replay=p.judgmentReceipt(entry.id,sample.bundle)?.kind??null
    result.ok=true
  }catch(e){result.error=e.message;bad.push(name)}
  finally{result.newAttempts=calls;console.log(JSON.stringify(result));p.close()}
 }
 rmSync(temp,{recursive:true,force:true})
 if(stage==='after')assert.deepEqual(bad,[])
}
