import type { Planning } from './planning.js'
import { check, digest, type Store, type Packet, type Approval } from './store.js'

// A local byte/provenance check, with no model calls or content-quality claims.
// The receipt is reproducible from the original dispatched input, even after rework.
export function reviewBody(store: Store, engine: ReturnType<Planning['open']>, approval: Approval, p: Packet) {
  const input = p.inputs[0]
  const output = input?.output
  const file = output?.artifacts[0]
  check(p.kind==='tool' && p.capability==='verify.review' && p.toolId==='verify.review' &&
    p.purpose==='check' && p.inputs.length===1 && input && !input.answer &&
    output?.check?.ok && file && output.artifacts.length===1,'BAD_CHECK_TARGET')
  const source=engine.snapshot(output.runId)
  const saved=store.call(output.runId)
  check(saved && source?.state==='ready' && digest(source)===digest(saved.snapshot) &&
    source.approvalHash===digest(approval) && source.packetHash===digest(saved.packet) &&
    source.planId===p.planId && source.nodeId===input.id && source.version===output.version &&
    saved.packet.purpose==='deliverable' && source.artifact?.sha256===file.sha256 &&
    source.artifact.text.trim() && source.artifact.text===store.text(file.sha256),'INVALID_RESULT')
  return JSON.stringify({
    check:'verify.review', scope:'仅核对非空正文、版本、已批准任务单与 SHA256，内容仍需本人验收',
    runId:p.runId,packetHash:digest(p),approvalCardId:p.approvalCardId,
    subject:{nodeId:input.id,version:output.version,runId:output.runId,...file}
  })
}

export function runReview(store:Store,engine:ReturnType<Planning['open']>,approval:Approval,p:Packet){
  const {planId,nodeId,runId}=p
  const progress=store.progress
  check(progress.matchesPacket(planId,p),'STALE_RUN')
  const body=reviewBody(store,engine,approval,p)
  const sha256=store.putText(body)
  const result={summary:'本机已核对原稿版本、非空正文与摘要，内容仍需本人验收',
    artifacts:[{path:nodeId+'-review-'+runId+'.json',sha256}]}
  progress.apply(planId,'submit-'+runId,{actor:'worker',command:{type:'submit',nodeId,runId,result}})
  progress.apply(planId,'verify-'+runId,{actor:'system',command:{
    type:'verify',nodeId,runId,ok:true,reason:'本机检查日志已写入并核验摘要'}})
}
