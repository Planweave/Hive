// 【模拟】首候选的原始报价和缺字段模型响应。只有 HTTP 的用户原话带有约束。
import { simulatedConclusion } from './candidate-fixture.mjs'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fixture, meta } from './fixture.mjs'
import {
  result,
  save,
  logView,
  chosen,
  waitUntil,
  snapshot,
  signedReady,
  finalSign,
} from './candidate-fixture.mjs'
import { graph } from '../../../dist/connect/app/daemon/boundary.js'
const old = JSON.parse(readFileSync(join(process.env.HIVE_DATA, 'q03-edit.json')))
const main = '月费不超过200元并必须当天到账'
const split = '月费不超过200元，必须当天到账'
const removeChart = '取消月费对比图'
const conditions = [
  ['joined-goal', main],
  ['joined-revision', '', main],
  ['remove-chart', split, removeChart],
  ['separate-control', split],
  ['fee-chart', '月费不超过200元', removeChart],
]
const baseMaterial = old.modelCalls.find((c) => c.phase === 'material').value
const prices = baseMaterial.evidence.map((e) => [e.optionId, e.metric, e.value, e.unit])
assert.deepEqual(prices, [
  ['A', '月费', 100, '元'],
  ['A', '到账天数', 1, '天'],
  ['B', '月费', 300, '元'],
  ['B', '到账天数', 0, '天'],
])
const saved = []
for (const [name, suffix, feedback] of conditions) {
  const row = {
    name,
    source: '【模拟】原始报价、模型桩、真实 HTTP 和 SQLite，未填写 hardConstraints。',
    goal: old.goal + suffix,
    feedback,
    materials: old.materials,
    prices,
    requests: [],
    calls: [],
    samples: [],
  }
  const model = async (prompt, schema) => {
    const s = schema.properties
    const phase = s.nodes ? 'plan' : s.evidence ? 'material' : s.evidenceComparable ? 'judge' : 'compose'
    const value = structuredClone(
      old.modelCalls.find((c) => c.phase === phase)?.value ?? { text: '【模拟】结论稿' },
    )
    if (phase === 'compose')
      value.text = simulatedConclusion(JSON.parse(prompt.split('\n').at(-1)), value.text)
    if (phase === 'plan') {
      assert(!Object.hasOwn(value, 'hardConstraints'))
      const revision = row.calls.length > 0
      assert(prompt.includes(revision ? feedback : row.goal))
      value.goal = row.goal + (revision ? '。' + feedback : '')
    }
    if (phase === 'material') assert.deepEqual(value, baseMaterial)
    row.calls.push({ phase, at: new Date().toISOString(), prompt, value })
    return result(value)
  }
  let f = await fixture(model, row.source)
  const post = async (path, body) => {
    const res = await fetch(f.url + '/api/' + path, {
      method: 'POST',
      headers: f.headers,
      body: JSON.stringify(body),
    })
    const response = await res.json()
    row.requests.push({ path, body, status: res.status, response })
    assert.equal(res.status, 200, JSON.stringify(response).slice(0, 160))
    return response
  }
  try {
    row.initial = await post('plan', { text: row.goal, meta: { ...meta(), materials: row.materials } })
    row.draft = feedback
      ? await post('revise', {
          text: feedback,
          meta: { planId: row.initial.id, ...meta(row.initial.revision) },
        })
      : row.initial
    const d = row.draft
    assert.equal(d.sourceGoal, row.goal)
    if (feedback) assert.equal(d.feedback, feedback)
    row.persisted = f.service.planning.open(f.service.store.latest(d.id).key).current().draft
    assert.deepEqual(row.persisted, d)
    row.mapped = graph(d)
    const request = { draft: d, meta: meta() }
    row.approval = await post('confirm', request)
    assert.deepEqual(await post('confirm', request), row.approval)
    const p = await waitUntil(async () => {
      const p = await f.read()
      return (
        (chosen(p) ||
          signedReady(p) ||
          p.nodes[1].researchError ||
          p.nodes[1].decisionRecord?.outcome === 'gap_blocked') &&
        p
      )
    })
    row.first = logView(row, p, '首评后')
    const view = p.nodes[1],
      ev = f.service.store.progress.events(d.id)
    const judge = row.calls.find((c) => c.phase === 'judge')
    row.layers = {
      initial: row.initial.hardConstraints ?? null,
      draft: d.hardConstraints ?? null,
      persisted: row.persisted.hardConstraints ?? null,
      plan: row.mapped.hardConstraints ?? null,
      event: ev[0].command.plan.hardConstraints ?? null,
      view: p.hardConstraints ?? null,
      judgment: judge ? JSON.parse(judge.prompt.split('\n').at(-1)).hardConstraints : null,
      validation: d.validation.message,
      result: view.decisionRecord ?? view.decision ?? null,
    }
    row.businessResult = {
      name,
      fields: row.layers.draft?.map((c) => [c.field, c.operator, c.value]) ?? [],
      outcome: view.decisionRecord?.outcome,
      selected: view.decisionRecord?.selectedOptionId,
      questions: row.samples[0].questions,
      conclusions: row.samples[0].conclusion,
      stage: p.stage,
    }
    if (signedReady(p)) await finalSign(f, row)
    const previous = await f.read()
    const count = row.calls.length
    f.close()
    f = await fixture(model, row.source, f.dir)
    const reopened = logView(row, await f.read(), '重启后')
    assert.equal(reopened.revision, previous.revision)
    assert.equal(row.calls.length, count)
    assert.deepEqual(row.layers.plan, row.layers.draft)
    assert.deepEqual(row.layers.view, row.layers.draft)
    assert.deepEqual(row.layers.event, row.layers.draft)
    assert.deepEqual(
      row.layers.judgment,
      (d.hardConstraints ?? []).map((c) => ({
        id: c.id,
        label: c.label,
        description: JSON.stringify(c),
        mustSatisfy: true,
        source: 'plan',
      })),
    )
    const conditions = row.layers.draft ?? []
    assert(
      conditions.some((c) => c.field === '月费' && c.value === 200 && c.operator === 'lte'),
      '月费上限缺失',
    )
    if (name === 'fee-chart') {
      assert.equal(row.businessResult.selected, 'A')
      assert.equal(row.businessResult.conclusions, 1)
    } else {
      assert(
        conditions.some((c) => c.field === '到账天数' && c.value === 0 && c.operator === 'lte'),
        '当天要求缺失',
      )
      assert.equal(row.businessResult.outcome, 'gap_blocked')
      assert.match(view.decision.basis.gap, /均不满足|没有候选满足/)
      assert.equal(view.decision.recommendedOptionId, undefined)
      assert.equal(row.businessResult.conclusions, 0)
      assert.equal(row.businessResult.questions, 0)
      assert.equal(reopened.nodes[2].runs.length, 0)
    }
    row.completedAt = new Date().toISOString()
  } catch (e) {
    row.error = e.message
    row.stack = e.stack
    process.exitCode = 1
  } finally {
    if (row.draft) await snapshot(f, row)
    f.close()
    save('multi-' + name, row)
    const summary = { name, ...row.businessResult, error: row.error }
    saved.push(summary)
    console.log(row.error ? 'FAIL' : 'PASS', JSON.stringify(summary))
  }
}
save('multi-results', saved)
