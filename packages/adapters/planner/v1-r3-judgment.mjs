import assert from 'node:assert/strict'
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join,resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
const [dir,build,stage,out] = process.argv.slice(2)
const {planner,classifyDependencies}=await import(pathToFileURL(resolve(dir,'planner.ts')))
const {matchUserDecision,canWithdrawDecision,validateDecisionSpec}=await import(pathToFileURL(resolve(build)))
const checks=stage==='after', samples=[], failures=[]
const options=['A','B','C'].map(id=>({id,label:'工具'+id}))
const priorities=[{id:'price',label:'月费',description:'按元从低到高，越低越好'},{id:'time',label:'到账天数',description:'按自然日比较，越短越好'}]
const make=(speed=1)=>({
  planId:'mock-original',nodeId:'n2',evidenceVersion:'v1',goal:'【模拟】比较三家报价，月费和到账分别越少越好',
  options:structuredClone(options),priorities:structuredClone(priorities),knownPreferences:[],hardConstraints:[],
  evidence:options.flatMap(({id,label},i)=>priorities.map(({id:key,label:metric},j)=>{
    const unit=j?'天':'元',definition=j?'自然日':'每月含税费用',value=(j?[speed,0,2]:[100,300,400])[i]
    return {id:id+'-'+key,optionId:id,source:'quote-'+id,metric,value,unit,definition,verified:true,appliesToPlan:true,
      summary:label+' '+metric+' '+value+' '+unit+'（'+definition+'）'}
  })),
})
const raw=(b,converge=false)=>({
  evidenceComparable:true,missingEvidence:[],conflicts:[],usedPreferences:[],usedHardConstraints:[],excludedOptions:[],
  preferenceComparisons:b.priorities.map(({id},i)=>{const ranking=converge||!i?['A','B','C']:['B','A','C']
    return {priorityId:id,topOptionId:ranking[0],ranking,reason:'依据同口径原价和时限排序'}}),
  recommendedOptionId:'A',conditionalConclusion:'',nodeAssessments:[],
  basis:{summary:'【模拟】按逐项报价比较',columns:['工具','月费','到账天数'],sourceIds:b.evidence.map(e=>e.id),
    rows:b.options.map(o=>[o.label,...b.evidence.filter(e=>e.optionId===o.id).map(e=>String(e.value))])},
  tradeoffQuestion:{prompt:'费用优先还是到账优先？',recommendation:'',hint:'只影响本计划',options:b.options.map(o=>({...o,tradeoff:o.label}))},
  withdrawalReason:'【模拟】A 提速且月费仍较低',
})
const previous={status:'open',questionVersion:1,evidenceVersion:'v1',prompt:'费用优先还是到账优先？',
  evidence:make().evidence,priorities:structuredClone(priorities)}
let answer
const tmp=mkdtempSync(join(tmpdir(),'p3-judgment-')),file=join(tmp,'state.db')
const open=()=>planner(async()=>({value:structuredClone(answer),model:'simulated',usage:null,cost:null,session:null}),[],{file})
let p=open()
function record(name,ok,detail) {
  console.log(JSON.stringify({stage,name,ok,...detail}))
  if(!ok)failures.push(name)
}
async function scenario(name,expected,{change,old=false,converge=true,speed=0}={}) {
  const b=make(speed)
  if(old){b.previousQuestion=structuredClone(previous);b.evidenceVersion='v2'}
  const r=raw(b,converge)
  if(change)change(b,r)
  answer=r
  const result=await p.evaluateJudgment(b)
  const decision=result.coreDecision
  validateDecisionSpec(decision)
  const aligned=decision.options.every(o=>b.options.some(c=>c.id===o.id&&c.label===o.label&&o.note===o.label)&&
    matchUserDecision(decision,o.label).resolvedOptionId===o.id)
  const ok=result.kind===expected&&(expected!=='insufficient_evidence'||(!result.withdrawal&&!result.decision&&!result.recommendedOptionId))&&
    (expected!=='ask_preference'||aligned)&&(!old||expected==='withdraw_question'||!result.withdrawal)
  record(name,ok,{expected,actual:result.kind,selected:result.recommendedOptionId,gap:decision.basis.gap,
    conflict:decision.basis.conflict,aligned,questions:p.allQuestions().length,execution:p.counts().executionCount})
  if(old||name==='original-open') samples.push({name,source:'【模拟】宿主核实标志及模型输出，固定核心与正式规划器',bundle:b,modelResponse:r,
    expected,result:{kind:result.kind,decision,withdrawal:result.withdrawal}})
  return result
}
const gap='insufficient_evidence'
try {
  const first=await scenario('original-open','ask_preference',{converge:false,speed:1})
  await scenario('Q01-verified','recommend')
  await scenario('4-R1-uncited-C',gap,{change:(_,r)=>{r.basis.sourceIds.splice(4)}})
  await scenario('4-R1-missing-C-row',gap,{change:(_,r)=>{r.basis.rows.pop()}})
  await scenario('4-R1-flipped-values',gap,{change:(_,r)=>{r.basis.rows[0][2]='1'}})
  await scenario('4-R1-reversed-rank',gap,{speed:1})
  await scenario('4-R1-unrelated-exclusion',gap,{change:(b,r)=>{
    b.hardConstraints=[{id:'license',label:'必须持牌',description:'必须持牌',mustSatisfy:true,source:'user'}]
    r.usedHardConstraints=['license'];r.excludedOptions=[{optionId:'C',constraintId:'license',evidenceIds:['C-price'],reason:'C 无牌'}]
    r.preferenceComparisons.forEach(c=>c.ranking.pop())
  }})
  await scenario('4-R2-labels','ask_preference',{converge:false,speed:1,change:(_,r)=>{
    r.tradeoffQuestion.options[0].label='工具B';r.tradeoffQuestion.options[1].label='工具A'
  }})
  await scenario('4-R2-personal-unverified',gap,{change:b=>{b.requireUserDecision=true;b.evidence[3].verified=false}})
  await scenario('Q09-personal','ask_preference',{change:b=>{b.requireUserDecision=true}})
  await scenario('Q08-no-original',gap,{old:true,change:b=>{delete b.previousQuestion.evidence}})
  await scenario('Q08-only-version',gap,{old:true,change:b=>{b.previousQuestion.evidence=structuredClone(b.evidence)}})
  await scenario('Q08-reworded',gap,{old:true,change:b=>{b.previousQuestion.evidence=b.evidence.map(e=>({...e,id:'other-'+e.id,source:'again',summary:'原 '+e.summary}))}})
  await scenario('Q08-dropped-priority',gap,{old:true,change:(b,r)=>{b.priorities.pop();r.preferenceComparisons.pop()}})
  await scenario('Q08-changed-definition',gap,{old:true,change:b=>{b.previousQuestion.evidence[1].definition='工作日'}})
  await scenario('Q08-unrelated-change',gap,{old:true,change:b=>{
    b.previousQuestion.evidence=structuredClone(b.evidence)
    b.previousQuestion.evidence[4].value=500;b.previousQuestion.evidence[4].summary='工具C 月费 500 元（每月含税费用）'
  }})
  await scenario('Q08-unverified-before',gap,{old:true,change:b=>{b.previousQuestion.evidence[1].verified=false}})
  await scenario('Q08-original-metrics','withdraw_question',{old:true,change:b=>{delete b.previousQuestion.priorities}})
  const next=await scenario('Q08-changed','withdraw_question',{old:true})
  assert.equal(canWithdrawDecision({},next.coreDecision,{preferences:[],hardConstraints:[]}).eligible,true)
  assert.equal(p.allQuestions().length,0)
  if(out) writeFileSync(out,JSON.stringify(samples,null,2)+'\n',{flag:'wx'})
  p.openQuestion('mock-original','n2',first.decision)
  const w=next.withdrawal
  const bad={...w};delete bad.decision
  let rejected=false
  try {p.withdrawQuestion({nodeId:'n2',questionVersion:1,withdrawal:bad})} catch(e){rejected=e.message==='INVALID_WITHDRAWAL'}
  record('11-R3-no-comparison',rejected,{rejected})
  if(rejected) p.withdrawQuestion({nodeId:'n2',questionVersion:1,withdrawal:w})
  let late=false
  try {p.answerQuestion({nodeId:'n2',questionVersion:1,evidenceVersion:'v1',choiceId:'B',requestId:'late'})}
  catch(e){late=e.message==='QUESTION_WITHDRAWN'}
  p.close();p=open()
  const history=p.questionHistory('n2').map(e=>e.event)
  record('11-R1-late-history',late&&history.includes('late_answer_rejected')&&p.preferences().length===0,{late,history})
  for(const reusable of [undefined,false,true]){
    const node={id:'m',title:'原文核对',dependsOn:[],purpose:'material',authorized:true,withinBudget:true,preconditionsMet:true,reusable}
    const result=classifyDependencies({...make(),nodes:[node]},[{nodeId:'m',category:'shared_material',reusable:true,reason:'可复用'}])
    record('5-P1-reuse-'+String(reusable),result.dependencies[0].canContinueWhileWaiting===(reusable===true),result.dependencies[0])
  }
  const locked={id:'m',title:'核对',dependsOn:[],purpose:'material',reusable:true,capability:'tool.count',
    authorized:true,withinBudget:true,preconditionsMet:true}
  const [advice]=classifyDependencies({...make(),nodes:[locked],authorizedCapabilities:['ai.compose']},
    [{nodeId:'m',reusable:true,category:'shared_material',reason:'提议复用'}]).dependencies
  record('5-P1-denied-capability',!advice.canContinueWhileWaiting,advice)
  if(checks) {
    const common={nodeId:'n2',requiredSharedNodeIds:['original'],completedNodeIds:['original']}
    const corrections={nodeId:'n2',statement:'【模拟】采用 B',questionVersion:1,evidenceVersion:'v2',requestId:'correction'}
    assert.throws(()=>p.correctDecision({...corrections,evidenceVersion:'v1'}),/STALE_EVIDENCE_VERSION/)
    assert.equal(p.claimConclusionStart({...common,conclusionRunId:'first'}).started,true)
    const choice=p.correctDecision(corrections)
    assert.equal(p.claimConclusionStart({...common,conclusionRunId:'next'}).started,true)
    p.close();p=open()
    assert.deepEqual(p.correctDecision(corrections),choice)
    assert.equal(p.claimConclusionStart({...common,conclusionRunId:'duplicate'}).started,false)
    assert.equal(p.preferences().length,1)
    record('11-R1-correct-after-withdrawal',true,{history:p.questionHistory('n2').map(e=>e.event),active:p.preferences().length})
    const other=planner(async()=>{throw Error('NOT_CALLED')})
    try {
      other.openQuestion('mock-original','n2',first.decision)
      other.answerQuestion({nodeId:'n2',choiceId:'B',questionVersion:1,evidenceVersion:'v1'})
      const receipt=other.withdrawQuestion({nodeId:'n2',questionVersion:1,withdrawal:w})
      assert.equal(receipt.winner,'user_answer')
      assert.equal(receipt.recompareRequired,true)
      assert.equal(other.claimConclusionStart({...common,completedNodeIds:[],conclusionRunId:'early'}).started,false)
      assert.equal(other.claimConclusionStart({...common,conclusionRunId:'one'}).started,true)
      assert.equal(other.claimConclusionStart({...common,conclusionRunId:'two'}).started,false)
      record('Q10-user-before-withdrawal',true,{history:other.questionHistory('n2').map(e=>e.event),winner:receipt.winner})
    }finally{other.close()}
    assert.deepEqual(failures,[])
  }
} finally {p.close();rmSync(tmp,{recursive:true,force:true})}
