// Only the compatibility ledger uses this path. The host owns real decisions.
import assert from 'node:assert/strict'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {readFileSync} from 'node:fs'
const [src,core,stage]=process.argv.slice(2)
const load=f=>import(pathToFileURL(resolve(f)))
const {planner}=await load(join(src,'planner.ts'))
const {canWithdrawDecision}=await load(core)
const data=JSON.parse(readFileSync(new URL('test/fixtures/v1-rework3/samples/Q08.json',import.meta.url),'utf8'))
const valid=data.find(x=>x.name==='Q08-changed')
const current=valid.bundle
const before=data.find(x=>x.name==='original-open')
const mock=value=>({value,model:'【模拟】历史判断',cost:null,session:null,usage:null})
for(const mode of ['unchanged','changed']){
  let raw=before.modelResponse
  const p=planner(async()=>mock(raw))
  try{
    const first=await p.evaluateJudgment(before.bundle)
    assert.equal(first.kind,'ask_preference')
    p.openQuestion(before.bundle.planId,before.bundle.nodeId,first.decision)
    raw=valid.modelResponse
    const second=await p.evaluateJudgment(current)
    assert.equal(second.kind,'withdraw_question')
    assert.ok(canWithdrawDecision({},second.coreDecision,{preferences:[],hardConstraints:[]}).eligible)
    const w=structuredClone(second.withdrawal)
    if(mode==='unchanged'){
      w.basis.rows=structuredClone(first.decision.basis.rows)
      w.decision.basis.rows=structuredClone(first.decision.basis.rows)
    }
    let response,error
    try{response=p.withdrawQuestion({nodeId:before.bundle.nodeId,questionVersion:1,withdrawal:w})}catch(e){error=e.message}
    const q=p.questionState(before.bundle.nodeId)
    const ok=mode==='unchanged'?error==='INVALID_WITHDRAWAL'&&q.status==='open':response?.applied&&q.status==='withdrawn'
    console.log(JSON.stringify({stage,mode,ok,error,status:q.status,original:first.decision.basis.rows,next:w.basis.rows,counts:p.counts()}))
    if(stage==='after')assert.ok(ok)
  }finally{p.close()}
}
