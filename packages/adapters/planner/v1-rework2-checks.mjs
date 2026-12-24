// Offline cross-check for the two frozen Progress builds and live recordings.
// No external calls. This never edits the four-pair or three-pair contracts.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseResearchMaterial, planner, toProgress } from './planner.ts'
const read = path => JSON.parse(readFileSync(new URL('./test/fixtures/v1-rework2/' + path, import.meta.url), 'utf8'))
const sha = text => createHash('sha256').update(text).digest('hex')
const sample = read('research/pairs.json')[0]
const conditional = read('live-research.json')
const personal = read('live-personal.json')
const claims = parseResearchMaterial(conditional.artifact.text)
assert.equal(sha(conditional.artifact.text), conditional.artifact.sha256)
assert.equal(claims.evidence.length, 4)
assert.equal(conditional.calls[0].nodes[1].requireUserDecision, false)
assert.deepEqual(conditional.calls[0].nodes[1].refs, ['n1'])
assert.equal(personal.calls.length, 1)
assert.equal(personal.goal, personal.baseline.replace('结论有分歧才让我选择', '无论推荐是否一致都由我亲自决定'))
assert.deepEqual(personal.draft, personal.toProgress)
assert.deepEqual(personal.draft[1], { kind: 'decision', researchEvidenceNodeIds: ['n1'], requireUserDecision: true })
assert.deepEqual(personal.materials, sample.draft.materials.map(({id, sha256}) => ({id, sha256})))
for (const e of claims.evidence) {
  const found = sample.draft.materials.filter(m => m.id === e.source || m.sha256 === e.source)
  assert.equal(found.length, 1)
  assert.equal(sha(found[0].content), found[0].sha256)
  assert.ok(found[0].content.includes(e.summary))
  const option = claims.options.find(o => o.id === e.optionId)
  for (const part of [option.label, e.metric, e.value, e.unit, e.definition]) assert.ok(e.summary.includes(part))
  assert.ok(!('verified' in e) && !('appliesToPlan' in e))
}
console.log(JSON.stringify({ source: 'offline_recheck_of_live_synthetic_quotes', matched: claims.evidence.length,
  requireUserDecision: [conditional.calls[0].nodes[1].requireUserDecision, personal.draft[1].requireUserDecision] }))

const prior = read('contract/pairs.json').find(p => p.case === 'prior')
const plan = toProgress(prior.draft)
assert.deepEqual(plan, prior.toProgress)
const comparison = parseResearchMaterial(sample.artifact.text)
// 【模拟】旧报价中 B 费低但晚到账，新报价使 B 超出既有上限。
const previous = comparison.evidence.map(e => ({
  ...e, verified: true, appliesToPlan: true,
  ...(e.id === 'e3' ? { value: 80, summary: '工具B 月费 80 元（每月含税费用）' } : {}),
}))
const bundle = {
  ...comparison, planId: sample.draft.id, nodeId: 'n2', goal: sample.draft.goal,
  previousQuestion: { status: 'open', questionVersion: 1, evidenceVersion: 'v1', prompt: '【模拟】如何取舍',
    evidence: previous, priorities: comparison.priorities },
  evidenceVersion: 'v2', knownPreferences: [],
  hardConstraints: [{ id: 'cap', label: '月费上限', mustSatisfy: true, description: '月费不超过200元', source: 'user' }],
  evidence: comparison.evidence.map(e => ({ ...e, verified: true, appliesToPlan: true })),
}
const raw = {
  evidenceComparable: true, missingEvidence: [], conflicts: [], usedHardConstraints: ['cap'], usedPreferences: [],
  preferenceComparisons: comparison.priorities.map(p => ({ priorityId: p.id, topOptionId: 'A', ranking: ['A'], reason: '仅工具A符合月费上限' })),
  recommendedOptionId: 'A', conditionalConclusion: '', nodeAssessments: [], withdrawalReason: '工具B超出月费上限',
  basis: { summary: '月费上限下仅A可选', columns: ['工具'], rows: [['A']], sourceIds: ['e1', 'e2'] },
  tradeoffQuestion: { prompt: '', recommendation: '', hint: '', options: [] },
}
const p = planner(async () => ({ value: raw, model: 'mock', session: null, usage: null, cost: null }))
const incomplete = await p.evaluateJudgment(bundle)
raw.excludedOptions = [{ optionId: 'B', constraintId: 'cap', evidenceIds: ['e3'], reason: '工具B月费300元超过上限200元' }]
const complete = await p.evaluateJudgment(bundle)
const required = await p.evaluateJudgment({ ...bundle, requireUserDecision: true })
assert.equal(incomplete.kind, 'insufficient_evidence')
assert.equal(complete.kind, 'withdraw_question')
assert.equal(required.kind, 'ask_preference')
assert.deepEqual(required.decision.options.map(o => o.id), ['A'])
assert.equal(p.allQuestions().length, 0)
p.close()
for (const [i, src] of process.argv.slice(2).entries()) {
  const { Progress, canWithdrawDecision, validateDecisionSpec, evaluateDecision } = await import(pathToFileURL(resolve(src)))
  const core = new Progress(':memory:', { workspaceId: 'mock-checks', deviceId: 'local', tools: [] })
  const created = core.apply(plan.id, 'new', { actor: 'chief', command: { type: 'create', plan } })
  assert.equal(plan.validation.status, 'repaired')
  assert.equal(core.events(plan.id)[0].command.plan.validation.status, 'repaired')
  const projected = created.view.validation.status
  assert.equal(projected, i === 0 ? 'valid' : 'repaired')
  assert.deepEqual(created.view.fromSummary.priorDecisions, prior.draft.priorDecisions)
  core.close()
  const state = { hardConstraints: [{ id: 'cap', field: '月费', operator: 'lte', value: 200, label: '月费上限' }], preferences: [] }
  for (const outcome of [incomplete, complete, required]) validateDecisionSpec(outcome.coreDecision)
  assert.equal(canWithdrawDecision({}, incomplete.coreDecision, state).eligible, false)
  assert.equal(canWithdrawDecision({}, complete.coreDecision, state).eligible, true)
  assert.equal(canWithdrawDecision({}, required.coreDecision, state).eligible, false)
  assert.equal(evaluateDecision(required.coreDecision, state.hardConstraints).outcome, 'ask')
  console.log(JSON.stringify({ source: 'simulated_model_real_core', core: src, plan: plan.validation.status, createEvent: 'repaired', projected,
    noExclusion: incomplete.kind, verifiedExclusion: complete.kind, requireUser: required.kind, personalOptions: required.decision.options.map(o => o.id) }))
}
