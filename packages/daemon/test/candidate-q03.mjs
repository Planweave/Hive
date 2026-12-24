// Immutable input replays. Only the fictional model's response changes in the complete-output arm.
// The client supplies goal, feedback and quotes only; no hardConstraints field or core test hook.
import { simulatedConclusion } from './candidate-fixture.mjs'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { fixture, meta } from './fixture.mjs'
import { graph, verifyProgressPlan } from '../../../dist/connect/app/daemon/boundary.js'
import {
  result,
  save,
  chosen,
  chooseRequest,
  finalSign,
  logView,
  waitUntil,
  snapshot,
} from './candidate-fixture.mjs'
const read = (name) => readFileSync(join(process.env.HIVE_DATA, name + '.json'))
const finalPlanner = process.argv.includes('--final-planner')
const pairs = read(finalPlanner ? 'final-pairs' : 'q03-pairs')
assert.equal(
  createHash('sha256').update(pairs).digest('hex'),
  finalPlanner
    ? '54a23af49a96f4c3c91bc765ec71b985e7d71573e83e56ebf8978a82665dc413'
    : '31bdda5a42e5bc4a3acdd25134aae5a90dcd51bbe0b821c5ed5569e30afb984f',
)
const samples = JSON.parse(pairs)
const raw = (name) => JSON.parse(read('q03-' + name))
const checked = []
for (const sample of samples) {
  assert.deepEqual(graph(sample.draft), sample.toProgress)
  if (sample.draft.hardConstraints?.length) {
    for (const key of ['id', 'field', 'operator', 'label', 'value']) {
      const changed = structuredClone(sample.toProgress)
      delete changed.hardConstraints[0][key]
      assert.throws(() => verifyProgressPlan(changed, sample.draft), /INCOMPLETE_TO_PROGRESS/)
    }
  }
  checked.push({
    case: sample.case,
    modelOutput: sample.modelOutput,
    sourceGoal: sample.draft.sourceGoal,
    feedback: sample.draft.feedback,
    rules: sample.draft.hardConstraints,
    validation: sample.draft.validation.message,
  })
}
save('q03-fixed-pairs', { sha256: createHash('sha256').update(pairs).digest('hex'), checked })
const cases = samples.map((x) => ({ name: x.case, mode: x.modelOutput, sample: x }))
cases.push(
  { name: 'release', mode: 'omitted', edit: '取消当天到账要求。' },
  { name: 'conflict', mode: 'omitted', edit: '必须当天到账，必须在2天内到账。' },
  { name: 'unclear', mode: 'omitted', edit: '必须最快到账。' },
  { name: 'unit', mode: 'omitted' },
  { name: 'definition', mode: 'omitted' },
)
for (const entry of cases) {
  const { name, mode, sample } = entry
  const old = raw(['only-b', 'edit', 'no-match'].includes(name) ? name : 'only-b')
  const edits = sample?.draft.feedback || entry.edit
  const row = {
    name,
    mode,
    source: '【模拟】首候选虚构报价与冻结模型桩，实际 HTTP、SQLite、宿主、规划和核心',
    goal: sample?.draft.sourceGoal ?? old.goal,
    feedback: edits,
    materials: old.materials,
    modelCalls: [],
    samples: [],
    requests: [],
  }
  const scenario = 'q03-' + name + '-' + mode
  const original = ['only-b', 'edit', 'no-match'].includes(name)
  if (original) {
    assert.equal(row.goal, old.goal)
    assert.equal(row.feedback, old.feedback)
    assert.deepEqual(sample.draft.materials, row.materials)
  }
  let plans = 0
  const model = async (prompt, schema) => {
    const s = schema.properties
    const phase = s.nodes ? 'plan' : s.evidence ? 'material' : s.evidenceComparable ? 'judge' : 'compose'
    const prev = old.modelCalls.filter((c) => c.phase === phase)
    const value = structuredClone(
      prev[phase === 'plan' ? Math.min(plans++, prev.length - 1) : 0]?.value ?? {
        text: '【模拟】保留真实首选的一页建议',
      },
    )
    if (phase === 'compose')
      value.text = simulatedConclusion(JSON.parse(prompt.split('\n').at(-1)), value.text)
    if (phase === 'plan') {
      assert(Object.hasOwn(s, 'hardConstraints'))
      if (mode === 'complete')
        value.hardConstraints = prompt.includes('必须当天到账')
          ? [
              {
                id: 'hc-arrival-days',
                field: '到账天数',
                operator: 'lte',
                value: 0,
                label: '必须当天到账',
              },
            ]
          : []
      if (!original) value.goal = row.goal + (plans > 1 ? (row.feedback ?? '') : '')
      if (plans === 1) assert(prompt.includes(row.goal))
      else assert(prompt.includes(row.feedback))
    }
    if (phase === 'material' && name === 'unverified') value.evidence[0].source = 'unknown-source'
    if (phase === 'material' && (name === 'unit' || name === 'definition')) {
      const e = value.evidence.find((e) => e.optionId === 'B' && e.metric === '到账天数')
      const term = name === 'unit' ? '小时' : '工作日'
      const prior = name === 'unit' ? '天' : '自然日'
      if (name === 'unit') {
        e.unit = term
        e.summary = e.summary.replace('0 天', '0 小时')
      } else {
        e.definition = term
        e.summary = e.summary.replace(prior, term)
      }
    }
    const input = phase === 'judge' ? JSON.parse(prompt.split('\n').at(-1)) : undefined
    if (phase === 'judge') assert.deepEqual(value.preferenceComparisons, prev[0].value.preferenceComparisons)
    row.modelCalls.push({
      phase,
      input,
      value,
      at: new Date().toISOString(),
      promptHash: createHash('sha256').update(prompt).digest('hex'),
    })
    return result(value)
  }
  if (name === 'unit' || name === 'definition') {
    const source = row.materials[1]
    source.content =
      name === 'unit' ? source.content.replace('0 天', '0 小时') : source.content.replace('自然日', '工作日')
    source.sha256 = createHash('sha256').update(source.content).digest('hex')
  }
  let f = await fixture(model, row.source)
  try {
    const pm = { ...meta(), materials: row.materials }
    row.requests.push(['plan', row.goal, pm])
    row.draft = await f.ui.plan(row.goal, pm)
    if (row.feedback) {
      row.previous = row.draft
      const rm = { planId: row.previous.id, ...meta(row.previous.revision) }
      row.requests.push(['revise', row.feedback, rm])
      row.draft = await f.ui.revise(row.feedback, rm)
      assert.equal(row.draft.revision, 2)
      assert.equal(row.draft.feedback, row.feedback)
    }
    const d = row.draft
    assert.equal(d.sourceGoal, row.goal)
    assert.equal(d.executionCount, 0)
    const cm = meta()
    row.requests.push(['confirm', d.id, cm])
    if (name === 'unclear' || name === 'conflict') {
      assert.equal(d.validation.errorCode, 'HARD_CONSTRAINT_REQUIRED')
      assert.equal(d.validation.canConfirm, false)
      const rejected = await fetch(f.url + '/api/confirm', {
        method: 'POST',
        headers: f.headers,
        body: JSON.stringify({ draft: d, meta: cm }),
      })
      row.rejection = { status: rejected.status, body: await rejected.json() }
      assert.equal(row.rejection.status, 409)
      assert.equal(row.rejection.body.error, 'HARD_CONSTRAINT_REQUIRED')
      assert.equal(f.service.store.progress.events(d.id).length, 0)
      f.close()
      f = await fixture(model, row.source, f.dir)
      assert.deepEqual((await f.ui.drafts())[0], d)
      assert.equal((await f.ui.list()).length, 0)
    } else {
      if (sample) {
        assert.deepEqual(d.hardConstraints, sample.draft.hardConstraints)
        assert.equal(d.validation.message, sample.draft.validation.message)
      }
      if (name === 'release') {
        assert.equal(row.previous.hardConstraints[0].value, 0)
        assert.deepEqual(d.hardConstraints, [])
        assert.deepEqual(graph(d).hardConstraints, [])
        const lost = graph(d)
        delete lost.hardConstraints
        assert.throws(() => verifyProgressPlan(lost, d), /INCOMPLETE_TO_PROGRESS/)
      }
      row.approval = await f.ui.confirm(d, cm)
      assert.deepEqual(await f.ui.confirm(d, cm), row.approval)
      const p = await waitUntil(async () => {
        const current = await f.read()
        return (
          (chosen(current) || current.nodes[1].researchError || current.nodes[1].decisionRecord) && current
        )
      })
      logView(row, p, '首评后')
      const events = f.service.store.progress.events(d.id)
      const input = row.modelCalls.find((c) => c.phase === 'judge')?.input
      const view = p.hardConstraints
      row.layers = {
        draft: d.hardConstraints ?? null,
        plan: graph(d).hardConstraints ?? null,
        event: events[0].command.plan.hardConstraints ?? null,
        view: view ?? null,
        judge: input?.hardConstraints ?? null,
        validation: d.validation.message,
      }
      assert.deepEqual(row.layers.event, row.layers.draft)
      assert.deepEqual(row.layers.view, row.layers.draft)
      assert.equal(row.layers.plan?.length, row.layers.draft?.length)
      if (input)
        assert.deepEqual(
          input.hardConstraints,
          (d.hardConstraints ?? []).map((c) => ({
            id: c.id,
            label: c.label,
            description: JSON.stringify(c),
            mustSatisfy: true,
            source: 'plan',
          })),
        )
      if (name === 'unverified' || name === 'unit' || name === 'definition' || name === 'no-match') {
        assert.equal(p.nodes[1].phase, 'waiting_external')
        assert.equal(p.nodes[2].runs.length, 0)
        assert(!chosen(p))
        if (name === 'no-match') {
          assert.match(p.nodes[1].decision.basis.gap, /均不满足|没有候选满足/)
          assert.equal(p.nodes[1].decision.recommendedOptionId, undefined)
          assert.equal(p.nodes[1].decision.options.length, 2)
          assert(p.nodes[1].decision.options.every((o) => o.satisfies['hc-arrival-days'] === false))
        } else assert.match(p.nodes[1].researchError, /MISSING_EVIDENCE|EVIDENCE_CONFLICT/)
      } else {
        if (name === 'only-b' || name === 'edit') {
          const record = p.nodes[1].decisionRecord
          assert.equal(d.hardConstraints[0].value, 0)
          assert.equal(record.actor, 'system')
          assert.equal(record.outcome, 'auto_resolved')
          assert.equal(record.selectedOptionId, 'B')
          assert.match(record.basis.summary, /必须当天到账/)
          assert(!chosen(p))
        } else {
          assert.equal(p.inbox.decisions.length, 1)
          assert.equal(p.nodes[2].runs.length, 0)
          const choose = chooseRequest(p)
          row.requests.push(['decide', ...choose])
          await f.ui.decide(...choose)
        }
        await finalSign(f, row)
      }
      const before = await f.read(),
        count = row.modelCalls.length
      assert.deepEqual(await f.read(), before)
      f.close()
      f = await fixture(model, row.source, f.dir)
      const reopened = logView(row, await f.read(), '重启后')
      assert.equal(reopened.revision, before.revision)
      assert.equal(row.modelCalls.length, count)
      assert.equal(reopened.nodes[2].runs.length, reopened.stage === 'signed' ? 1 : 0)
      if (name === 'no-match') assert.equal(reopened.nodes[1].decisionRecord.outcome, 'gap_blocked')
    }
    row.finishedAt = new Date().toISOString()
    console.log(
      'PASS',
      scenario,
      row.draft.validation.message,
      row.samples.map((s) => [s.label, s.questions, s.conclusion]),
    )
  } catch (error) {
    row.error = error.message
    console.error('FAIL', scenario, error.stack?.slice(0, 470))
    process.exitCode = 1
  } finally {
    if (row.draft) await snapshot(f, row)
    f.close()
    save(scenario, row)
  }
}
