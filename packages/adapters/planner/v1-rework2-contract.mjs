// Generate once with --create. Subsequent runs verify the frozen pairs with
// the current adapter and the specified immutable core. No live user inputs.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { planner, toProgress } from './planner.ts'

const [build, file = new URL('./test/fixtures/v1-rework2/contract/pairs.json', import.meta.url), mode] = process.argv.slice(2)
const { Progress } = await import(pathToFileURL(resolve(build)))
const dir = mkdtempSync(join(tmpdir(), 'planner-contract-'))
const material = {
  name: '【模拟】报价单.csv', id: 'm1', size: 4200, kind: 'text/csv',
  content: 'SYNTHETIC_INLINE_ONLY', source: 'fixture:m1', verified: true,
}
const priorDecisions = [{ nodeId: 'n3', question: '【模拟】优先考虑什么', answer: '优先节省费用' }]
const cases = [
  ['empty', {}],
  ['sized', { materials: [material] }],
  ['prior', { priorDecisions }],
  ['replan-cleared', {
    fromPlanId: 'mock-source', fromRevision: 7,
    fromSummary: { planId: 'mock-source', revision: 7, materials: [material], priorDecisions },
    materials: [],
  }],
]

async function generate(name, options) {
  const goal = '【模拟】生成一页建议 ' + name
  const model = async (prompt, schema) => {
    assert.ok(!prompt.includes(material.content))
    const value = 'ambiguous' in schema.properties
      ? { ambiguous: false, question: '', choices: [], suggestions: [], patches: [{ nodeIndex: 1, purpose: 'deliverable' }], reason: '应交付建议' }
      : { name: goal, goal, success: '签收一页建议', minutes: 5, mode: 'delivery', limitation: '', nodes: [{
          title: '【模拟】一页建议', instruction: '生成可签收建议', minutes: 5, policy: '交付',
          why: '形成建议', gate: '预览签收', depends: [], capability: 'ai.compose',
          ...(name === 'prior' ? {} : { purpose: 'deliverable' }), choices: [], seconds: 0, modelTier: 'cheap',
          reusable: false, optionExclusive: false, exclusiveForOptionId: null, exclusiveDecisionNodeId: null,
          requiresExplicitAuthorization: false, requireUserDecision: false,
        }] }
    return { value, model: 'fixture-contract', session: null, usage: null, cost: null }
  }
  const p = planner(model, ['human.signoff', 'verify.review'], { file: join(dir, name + '.db') })
  try {
    const draft = await p.plan(goal, {
      ...options, budget: { tokens: 20000, activeMinutes: 30, usd: null },
      denyToolTags: ['external_write', 'purchase'], requestId: 'request-' + name,
    })
    const plan = toProgress(draft)
    assert.deepEqual(plan.validation, draft.validation)
    assert.equal(plan.validation.question, null)
    assert.deepEqual(plan.validation.choices, [])
    assert.deepEqual(plan.validation.missing, [])
    assert.ok(!JSON.stringify(plan.fromSummary ?? {}).includes(material.content))
    assert.equal(plan.authorization.allowExternalActions, false)
    assert.equal(plan.authorization.allowPurchase, false)
    assert.equal(draft.authorization.requiresExplicitConfirmation, true)
    if (name === 'sized') {
      assert.equal(draft.materials[0].size, 4200)
      assert.deepEqual(plan.materials[0], { ...material, size: '4200' })
    } else {
      assert.deepEqual(draft.materials, [])
      assert.ok(!Object.hasOwn(plan, 'materials'))
    }
    if (name === 'prior') {
      assert.equal(plan.validation.status, 'repaired')
      assert.equal(plan.fromPlanId, undefined)
      assert.equal(plan.fromSummary.planId, undefined)
      assert.deepEqual(plan.fromSummary.priorDecisions, draft.priorDecisions)
      assert.equal(plan.fromSummary.inheritedApproval, false)
    }
    if (name === 'replan-cleared') {
      assert.equal(plan.fromSummary.materials[0].size, '4200')
      assert.equal(plan.fromSummary.materials[0].verified, true)
    }
    assert.equal(p.counts().executionCount, 0)
    return { case: name, source: 'simulated_model_real_planner', draft, toProgress: plan }
  } finally {
    p.close()
  }
}

const progress = new Progress(join(dir, 'core.db'), { workspaceId: 'mock-contract', deviceId: 'local', tools: [{ id: 'verify.review', tags: [] }] })
try {
  const outputs = []
  for (const [name, options] of cases) outputs.push(await generate(name, options))
  if (mode === '--create') writeFileSync(file, JSON.stringify(outputs, null, 2) + '\n', { flag: 'wx' })
  const pairs = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(pairs.length, outputs.length)
  for (const [i, pair] of pairs.entries()) {
    const { draft, toProgress: plan } = pair
    const current = outputs[i]
    assert.equal(pair.case, current.case)
    assert.deepEqual(toProgress(draft), plan)
    // Compare regenerated drafts excluding only UUIDs, timestamps and prompt hashes.
    const stable = item => JSON.parse(JSON.stringify(item, (key, value) =>
      ['id', 'draftId', 'startedAt', 'finishedAt', 'inputHash'].includes(key) && typeof value === 'string'
        && (value.length === 36 || key === 'startedAt' || key === 'finishedAt' || key === 'inputHash') ? '<generated>' : value))
    assert.deepEqual(stable(current), stable(pair))
    const created = progress.apply(draft.id, 'create-' + i, { actor: 'chief', command: { type: 'create', plan } })
    const view = created.view
    assert.equal(view.validation.status, draft.validation.status)
    assert.deepEqual(view.fromSummary, plan.fromSummary)
    assert.deepEqual(view.materials ?? [], plan.materials ?? [])
    assert.equal(view.executionCount, 0)
    const card = view.cards[0]
    const confirmed = progress.apply(draft.id, 'approve-' + i, {
      actor: 'user', command: { type: 'decide', approve: true, cardId: card.id, version: card.version,
        draftId: draft.id, draftRevision: draft.revision, budget: plan.budget,
        authorization: plan.authorization, deliverables: plan.deliverables },
    })
    assert.equal(confirmed.view.stage, 'active')
    assert.equal(confirmed.view.executionCount, 0)
    console.log(JSON.stringify({ case: pair.case, id: draft.id, source: pair.source, validation: plan.validation.status,
      calls: draft.planningCalls, approved: true, executions: confirmed.view.executionCount }))
  }
} finally {
  progress.close()
  rmSync(dir, { recursive: true, force: true })
}
