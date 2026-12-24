// Frozen sample oracle and real core replay. No synthetic permission from a proof under test.
import assert from 'node:assert/strict'
import {readFileSync,readdirSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {isDeepStrictEqual} from 'node:util'
const [folder,core,stage]=process.argv.slice(2)
const load=f=>import(pathToFileURL(resolve(f)))
const {validateReconciliationProof,buildReconciliationProof,toRecoverySnapshot}=await load(join(folder,'planner.ts'))
const {replay,packet,extractReconciliationProof}=await load(core)
const dir=join(import.meta.dirname,'test/fixtures/hive-trial-combined/input')
const fixtures=JSON.parse(readFileSync(join(dir,'core-v3-step-samples.json')))
const bad=[]
const runFixture=(key,events,packets,oracle,snapshots,host)=>{
  const result={key,stage,kind:host?'【模拟】宿主实包':'【模拟】核心冻结样例',rejections:[]}
  try{
    const [a,b]=packets
    const [first,second]=snapshots
    const nodeId=a.nodeId,planId=a.planId
    for(const expected of packets){
      const state=replay(events.slice(0,events.findIndex(e=>e.id===expected.runId)+1))
      const actual=JSON.parse(JSON.stringify(packet(state,nodeId)))
      assert.deepEqual(actual,expected)
    }
    const target=replay(events).nodes.find(n=>n.id===nodeId)
    const external=host?toRecoverySnapshot(first):first
    const coreProof=extractReconciliationProof(events,nodeId,0,external)
    result.core=coreProof
    if(stage==='after'&&oracle)assert.deepEqual(coreProof,oracle)
    const trusted=oracle??coreProof
    const expected={nodeId,planId,runId:a.runId,version:a.version,callId:external.callId,sha256:external.sha256,
      outputCheckReason:target.outputs[0].check.reason,events,originalPacket:a,successorPacket:b,trustedProof:trusted}
    const reported=host?buildReconciliationProof({nodeId,planId,runs:target.runs,outputs:target.outputs,index:0,events,snapshot:first,
      expectedCallId:first.call.id,successor:second,trustedProof:coreProof}):oracle
    result.proof=reported
    result.valid=validateReconciliationProof(reported,expected)
    if(!reported||!result.valid.ok){bad.push(key);return}
    const reject=(label,change)=>{
      const proof=structuredClone(reported),ctx=structuredClone(expected)
      change(proof,ctx)
      const v=validateReconciliationProof(proof,ctx)
      result.rejections.push({label,...v})
      if(v.ok)bad.push(key+'-'+label)
    }
    reject('wrong-call',p=>p.callId='x')
    reject('wrong-hash',p=>p.sha256='a'.repeat(64))
    reject('wrong-approval',(_,c)=>c.successorPacket.approvalCardId='x')
    reject('forged-successor',(_,c)=>c.successorPacket.runId='x')
    reject('missing-dispatch',(_,c)=>{c.events.find(e=>e.command.type==='recover').command={type:'dispatch',nodeId}})
    if(reported.versionSteps){
      reject('missing',p=>delete p.versionSteps)
      reject('short',p=>p.versionSteps.shift())
      reject('skip-version',p=>p.versionSteps[0].toVersion++)
      reject('forged-actor',p=>p.versionSteps[0].actor=p.versionSteps[0].actor==='system'?'user':'system')
      reject('wrong-card',p=>p.versionSteps[0].toApprovalCardId='other')
      reject('other-scope',p=>p.versionSteps.at(-1).affectedNodeIds=['other'])
      reject('later-expanded-scope',p=>p.versionSteps[0].affectedNodeIds.push('extra'))
      reject('no-authority',(_,c)=>delete c.trustedProof)
      reject('wrong-source',p=>p.versionSteps[0].sourceNodeId='outside')
      reject('stopped', (p,c)=>c.events[p.versionSteps.at(-1).revision-1].command.action='stop')
      reject('path-change', (p,c)=>c.successorPacket.inputs.push({id:'other',answer:'x'}))
      if(reported.versionSteps.length>1)reject('swapped',p=>p.versionSteps.reverse())
      if(reported.versionSteps[0].actor==='system')reject('handoff-only',(p,c)=>c.events[p.versionSteps[0].revision-1].command.correction={needsHuman:true})
    }else{
      assert.equal(reported.events.length,4)
      reject('spurious',p=>p.versionSteps=[])
    }
    if(stage==='after'&&(!isDeepStrictEqual(reported,trusted)||!isDeepStrictEqual(reported,coreProof)))bad.push(key+'-mismatch')
  }catch(e){bad.push(key);result.error=e.message.slice(0,390)}
  finally{console.log(JSON.stringify(result))}
}
for(const f of fixtures)runFixture(f.key,f.events,[f.packets.original,f.packets.current],f.proof,f.snapshots,false)
for(const name of readdirSync(dir).filter(n=>n.startsWith('proof-'))){
  const item=JSON.parse(readFileSync(join(dir,name)))
  runFixture(item.mode,item.events,item.packets,null,item.snapshots,true)
}
if(stage==='after')assert.deepEqual(bad,[])
