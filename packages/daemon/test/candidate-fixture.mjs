// Data for the sealed v1 candidate. Only model responses and failure points are simulated.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { fixture, meta, sign, decision, v1Node } from './fixture.mjs'
import { hermes } from '../../../dist/connect/app/adapters/planner/model.js'

const source = (name) => JSON.parse(readFileSync(join(process.env.HIVE_DATA, name + '.json'), 'utf8'))
const shared = source('live-personal')
const quote = source('live-research')
const fixed = source('research-pairs')[0]
const hash = (text) => createHash('sha256').update(text).digest('hex')
const out = process.env.HIVE_REPORT
mkdirSync(out, { recursive: true })
export const save = (name, data) => writeFileSync(join(out, name + '.json'), JSON.stringify(data, null, 2))
export const pause = () => Promise.withResolvers()
export const result = (value) => ({
  model: 'mock-source-bound',
  session: null,
  usage: null,
  cost: null,
  value,
})
// Synthetic response for the fixed A/B quote fixtures only. The recomputed
// decision, sources, literal values and signed bytes are checked separately.
export function simulatedConclusion(input, fallback) {
  const active = input.researchDecisions?.[0]
  if (!active) return fallback
  assert.equal(input.researchDecisions.length, 1)
  const line =
    active.selectedOptionId === 'A'
      ? '工具A月费100元，每月开支较低。'
      : '工具B月费300元，已按该月费核算选择。'
  return ['【模拟】' + line, ...active.requiredLines].join('\n')
}
export const waitUntil = async (fn, ms = 5000) => {
  const until = Date.now() + ms
  for (;;) {
    const r = await fn()
    if (r) return r
    if (Date.now() > until) throw Error('等待已超时')
    await delay(ms > 10000 ? 350 : 20)
  }
}
export const logView = (row, p, label) => {
  const n = p.nodes.find((x) => x.kind === 'decision')
  row.samples.push({
    label,
    revision: p.revision,
    stage: p.stage,
    phase: n?.phase,
    questions: p.cards.filter((c) => c.kind === 'decision').length,
    todos: p.inbox.decisions.filter((c) => c.kind === 'decision').length,
    decision: n?.decisionRecord,
    issue: n?.researchError,
    blocker: n?.blocker,
    executions: p.nodes.map((x) => x.runs.length),
    conclusion: p.nodes.filter((n) => n.purpose === 'deliverable').reduce((a, n) => a + n.runs.length, 0),
  })
  return p
}
export const chosen = (p) => p.cards.find((c) => c.kind === 'decision')
export const signedReady = (p) => p.cards.some((c) => c.kind === 'signoff')
export const chooseRequest = (p, id = 'A') => {
  const c = chosen(p),
    o = c.decision?.options.find((x) => x.id === id) ?? c.decision?.options[0]
  return [
    p.id,
    decision(c, true, o?.note ?? p.nodes.find((x) => x.id === c.nodeId).choices[0]),
    {
      ...meta(p.revision),
      questionVersion: c.decision?.questionVersion,
      evidenceVersion: c.decision?.evidenceVersion,
    },
  ]
}
export const correction = (p, note = '工具B') => {
  const n = p.nodes.find((n) => n.kind === 'decision')
  const current = n.decisionRecord ?? n.decision
  return [
    p.id,
    {
      actor: 'user',
      command: {
        type: 'correctDecision',
        nodeId: n.id,
        questionVersion: current.questionVersion,
        evidenceVersion: current.evidenceVersion,
        note,
      },
    },
    meta(p.revision),
  ]
}
export const snapshot = async (f, row) => {
  row.last = await f.read()
  row.events = f.service.store.progress.events(row.draft.id)
  const latest = f.service.store.latest(row.draft.id)
  row.counts = f.service.planning.open(latest.key).counts()
}
export function caseData(name, options = {}) {
  const {
    personal = false,
    different = false,
    live = false,
    fault,
    ordinary = false,
    hard = false,
    parallel = false,
    revision = false,
  } = options
  const original = JSON.parse(quote.artifact.text)
  const materials = structuredClone(fixed.draft.materials)
  for (const m of materials) assert.equal(hash(m.content), shared.materials.find((x) => x.id === m.id).sha256)
  const goal = ordinary
    ? '【模拟】只需本人选室内或室外，再交付建议'
    : personal
      ? shared.goal
      : shared.baseline
  const extra = hard ? ' 必须当天到账。' : ''
  if (different) {
    const b = materials[1]
    b.content = b.content.replace('到账天数 2 天', '到账天数 0 天')
    b.sha256 = hash(b.content)
    const e = original.evidence.find((e) => e.optionId === 'B' && e.metric === '到账天数')
    e.value = 0
    e.summary = e.summary.replace('到账天数 2 天', '到账天数 0 天')
  }
  if (fault === 'source') original.evidence[0].source = '不存在的原始材料'
  if (fault === 'conflict' || fault === 'unit') {
    const e = original.evidence.find((x) => x.optionId === 'B' && x.metric === '到账天数')
    const from = fault === 'unit' ? ' 天' : '自然日',
      to = fault === 'unit' ? ' 小时' : '工作日'
    e.summary = e.summary.replace(from, to)
    if (fault === 'unit') e.unit = '小时'
    else e.definition = '工作日'
    materials[1].content = materials[1].content.replace(from, to)
    materials[1].sha256 = hash(materials[1].content)
  }
  if (fault === 'empty') original.evidence = []
  const row = {
    name,
    source: live
      ? '本机真实 Hermes，用户目标和报价为【模拟】'
      : '【模拟】报价、模型桩，真实 HTTP、规划器、进度库与宿主',
    goal: goal + (revision ? '' : extra),
    feedback: revision ? extra.trim() : undefined,
    materials,
    requests: [],
    samples: [],
    modelCalls: [],
    judgeInputs: [],
  }
  const real = live ? hermes({}, process.env.HIVE_TEST_PYTHON) : null
  const model = async (prompt, schema, tier) => {
    const fields = schema.properties
    const phase = fields.nodes
      ? 'plan'
      : fields.patches
        ? 'repair'
        : fields.evidenceComparable
          ? 'judge'
          : fields.evidence
            ? 'material'
            : 'compose'
    const trace = { phase, hash: hash(prompt), at: new Date().toISOString() }
    const reply = (value) => {
      trace.value = structuredClone(value)
      return result(value)
    }
    if (phase === 'plan') {
      trace.originalGoal = prompt.includes(row.goal)
      trace.userThreshold = prompt.includes('必须当天到账')
    }
    if (phase === 'judge') {
      const input = JSON.parse(prompt.split('\n').at(-1))
      row.judgeInputs.push(input)
    }
    row.modelCalls.push(trace)
    if (real) {
      const response = await real(prompt, schema, tier)
      Object.assign(trace, { model: response.model, usage: response.usage, value: response.value })
      return response
    }
    if (phase === 'plan') {
      const nodes = ordinary
        ? [v1Node('选择地点', [], '反馈', ['室内', '室外'], 'none'), v1Node('编制建议', [1])]
        : [
            { ...v1Node('提取报价', [], '探索', null, 'material'), reusable: true },
            {
              ...v1Node('确定建议', [1], '反馈', ['工具A', '工具B'], 'none'),
              researchEvidenceNodeIds: ['n1'],
              requireUserDecision: personal,
            },
            ...(parallel
              ? [{ ...v1Node('核对共用材料', [], '探索', null, 'material'), reusable: true }]
              : []),
            v1Node('编制建议', parallel ? [2, 3] : [2]),
          ]
      const value = {
        name: '【模拟】' + name,
        goal: row.goal + (revision && trace.userThreshold ? extra : ''),
        success: '签收一页建议',
        minutes: 10,
        mode: 'delivery',
        limitation: '',
        nodes,
      }
      if (fields.hardConstraints && !options.oldResponse)
        value.hardConstraints = trace.userThreshold
          ? [{ id: 'hc-arrival-days', field: '到账天数', operator: 'lte', value: 0, label: '必须当天到账' }]
          : []
      return reply(value)
    }
    if (phase === 'material') {
      if (options.materialGate) await options.materialGate.promise
      return reply(original)
    }
    if (phase === 'judge') {
      if (options.judgeGate) await options.judgeGate.promise
      const input = row.judgeInputs.at(-1)
      const constraint = input.hardConstraints?.find((c) => c.label.includes('必须当天到账'))
      const eligible = constraint
        ? original.evidence.filter((e) => e.metric === '到账天数' && e.value === 0).map((e) => e.optionId)
        : ['A', 'B']
      const excludes = constraint
        ? original.evidence
            .filter((e) => e.metric === '到账天数' && e.value !== 0)
            .map((e) => ({
              optionId: e.optionId,
              constraintId: constraint.id,
              evidenceIds: [e.id],
              reason: e.summary,
            }))
        : []
      return reply({
        evidenceComparable: true,
        missingEvidence: [],
        conflicts: [],
        usedHardConstraints: constraint ? [constraint.id] : [],
        usedPreferences: [],
        excludedOptions: excludes,
        preferenceComparisons: eligible.length
          ? original.priorities.map((p, i) => {
              const ranking =
                eligible.length === 1 ? eligible : different && i === 1 ? ['B', 'A'] : ['A', 'B']
              return { priorityId: p.id, topOptionId: ranking[0], ranking, reason: p.description }
            })
          : [],
        recommendedOptionId: eligible[0] ?? '',
        conditionalConclusion: '',
        basis: {
          summary: different ? '工具A费用低，工具B到账快' : '工具A费用更低且更快',
          columns: ['工具', '月费', '到账天数'],
          rows: [
            ['工具A', '100', '1'],
            ['工具B', '300', different ? '0' : '2'],
          ],
          sourceIds: original.evidence.map((e) => e.id),
        },
        tradeoffQuestion: {
          prompt: personal ? '请本人选择工具' : '更在意费用还是到账时间？',
          recommendation: '工具A月费低',
          hint: '仅本计划',
          options: original.options.map((o) => ({ ...o, tradeoff: o.id === 'A' ? '费用低' : '到账时间' })),
        },
        withdrawalReason: '新的原文说明费用与速度首选一致',
        nodeAssessments: [],
      })
    }
    const input = JSON.parse(prompt.split('\n').at(-1))
    trace.instruction = input.instruction
    trace.inputs = input.inputs
    if (input.instruction === '核对共用材料') {
      if (options.sharedGate) await options.sharedGate.promise
      return reply({ text: '【模拟】共用材料' })
    }
    if (options.conclusionGate) await options.conclusionGate.promise
    trace.researchDecisions = input.researchDecisions
    return reply({ text: simulatedConclusion(input, '【模拟】建议 ' + JSON.stringify(input.inputs)) })
  }
  return { row, model }
}
export async function startCase(data) {
  const { row, model } = data
  const f = await fixture(model, row.source)
  try {
    const m = { ...meta(), materials: row.materials }
    row.requests.push(['plan', row.goal, m])
    row.draft = await f.ui.plan(row.goal, m)
    if (row.feedback) {
      row.initialDraft = row.draft
      const edit = { planId: row.draft.id, ...meta(row.draft.revision) }
      row.requests.push(['revise', row.feedback, edit])
      row.draft = await f.ui.revise(row.feedback, edit)
    }
    assert(row.draft.validation.canConfirm)
    const cm = meta()
    row.requests.push(['confirm', row.draft.id, cm])
    row.approval = await f.ui.confirm(row.draft, cm)
    assert.deepEqual(await f.ui.confirm(row.draft, cm), row.approval)
    return f
  } catch (error) {
    f.close()
    throw error
  }
}
export async function finalSign(f, row) {
  const ready = await waitUntil(async () => {
    const p = await f.read()
    return signedReady(p) && p
  }, 120000)
  logView(row, ready, '签收前')
  const args = [ready.id, sign(ready), meta(ready.revision)]
  row.requests.push(['decide', ...args])
  const receipt = await f.ui.decide(...args)
  assert.deepEqual(await f.ui.decide(...args), receipt)
  const done = logView(row, await f.read(), '签收后')
  assert.equal(done.stage, 'signed')
  assert.equal(done.signed.length, 1)
  return done
}
