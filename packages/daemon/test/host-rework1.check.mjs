import { legacyCore2, oldChoiceTitle, rejectOrdinaryResearch } from './fixture.mjs'
// 【模拟】隔离 SQLite 工作区与本机 HTTP。模型为可控桩，所有派发、回执、核回与重启均走真实服务。
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { copyFileSync, mkdtempSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { fixture, meta, mock, v1Node, node, decision, retryMeta, sign } from './fixture.mjs'
import { interrupt } from './restart.mjs'
import { digest } from '../../../dist/connect/app/daemon/store.js'
import { outcomeToDecisionSpec } from '../../../dist/connect/app/daemon/judgment-bridge.js'
import { mergeReplanMaterials } from '../../../dist/connect/app/daemon/service.js'

const dir = 'dist/host-rework1'
mkdirSync(dir, { recursive: true })
const sha = (x) => createHash('sha256').update(x).digest('hex')
const record = (id, data) =>
  writeFileSync(
    join(dir, id + '.json'),
    JSON.stringify(
      {
        at: new Date().toISOString(),
        data: '【模拟】隔离 SQLite，真实事件与本机 HTTP，模拟模型',
        ...data,
      },
      null,
      2,
    ),
  )
const signoff = (p) => p.cards.some((c) => c.kind === 'signoff')
const events = (f, id) => f.service.store.progress.events(id)
const dispatch = (f, id) => events(f, id).filter((e) => e.command.type === 'dispatch')
const gate = () => Promise.withResolvers()
const choose = () => v1Node('选择方案', [], '反馈', ['工具A', '工具B'], 'none')
const output = (value, usage = null) => ({ value, usage, model: 'mock', session: null, cost: null })
export const spec = (ev = 'ev1', converged = false) => ({
  questionVersion: 1,
  evidenceVersion: ev,
  prompt: '费用还是时效？',
  scope: 'plan',
  allowFreeReply: true,
  allowCorrection: true,
  options: [
    { id: 'A', label: '工具A', note: '工具A', ranks: { cost: 1, speed: converged ? 1 : 2 } },
    { id: 'B', label: '工具B', note: '工具B', ranks: { cost: 2, speed: converged ? 2 : 1 } },
  ],
  profiles: [
    { id: 'cost', label: '费用', winnerOptionId: 'A' },
    { id: 'speed', label: '速度', winnerOptionId: converged ? 'A' : 'B' },
  ],
  basis: { summary: ev, columns: ['工具'], rows: [['工具A'], ['工具B']], sources: ['【模拟】核实记录'] },
  ...(converged && { recommendedOptionId: 'A', recommendation: '工具A' }),
})
const answer = (f, p) =>
  f.ui.decide(
    p.id,
    decision(
      p.cards.find((c) => c.kind === 'decision'),
      true,
      '工具A',
    ),
    { ...meta(p.revision), questionVersion: 1, evidenceVersion: 'ev1' },
  )
const correct = {
  actor: 'user',
  command: {
    type: 'correctDecision',
    nodeId: 'n1',
    questionVersion: 1,
    evidenceVersion: 'ev1',
    note: '工具B',
  },
}
const bundle = (planId, evidenceVersion) => ({
  planId,
  nodeId: 'n1',
  evidenceVersion,
  goal: '【模拟】测试',
  options: [
    { id: 'A', label: '工具A' },
    { id: 'B', label: '工具B' },
  ],
  priorities: [
    { id: 'cost', label: '费用', description: '越低越好' },
    { id: 'speed', label: '时效', description: '越快越好' },
  ],
  hardConstraints: [],
  knownPreferences: [],
  evidence: ['A', 'B'].map((id, i) => ({
    id,
    source: '【模拟】材料' + id,
    optionId: id,
    summary: '工具' + id,
    metric: 'days',
    value: i + 1,
    verified: true,
    appliesToPlan: true,
  })),
})
const judgment = (ev, agree = true) =>
  output({
    evidenceComparable: true,
    missingEvidence: [],
    conflicts: [],
    usedHardConstraints: [],
    usedPreferences: [],
    excludedOptions: [],
    preferenceComparisons: ['cost', 'speed'].map((k) => ({
      priorityId: k,
      topOptionId: agree || k === 'cost' ? 'A' : 'B',
      ranking: agree || k === 'cost' ? ['A', 'B'] : ['B', 'A'],
      reason: '核对原文',
    })),
    recommendedOptionId: 'A',
    conditionalConclusion: '',
    basis: { summary: ev, columns: ['工具'], rows: [['工具A'], ['工具B']], sourceIds: ['A', 'B'] },
    tradeoffQuestion: {
      prompt: '费用还是时效？',
      recommendation: '工具A',
      hint: '本次有效',
      options: ['A', 'B'].map((id) => ({ id, label: '工具' + id, tradeoff: id })),
    },
    withdrawalReason: '费用更低且更快',
    nodeAssessments: [],
  })

test(oldChoiceTitle('01 运行中改判只归档旧调用，双端旧版仅一次，重启不重算'), async (t) => {
  const slow = gate(),
    started = gate(),
    calls = []
  const model = mock(
    [
      choose(),
      { ...v1Node('独立材料', [], '探索', null, 'material'), reusable: true },
      v1Node('撰写', [1, 2]),
    ],
    async (prompt) => {
      const input = JSON.parse(prompt.split('\n').at(-1))
      calls.push(input)
      if (input.instruction === '撰写' && calls.filter((x) => x.instruction === '撰写').length === 1) {
        started.resolve()
        await slow.promise
        return { text: '【模拟】旧稿' }
      }
      return { text: '【模拟】新版' + input.instruction }
    },
  )
  let f = await fixture(model)
  t.after(() => {
    slow.resolve()
    f.close()
  })
  const d = await f.ui.plan('【模拟】运行中改判', meta())
  await f.ui.confirm(d, meta())
  await f.wait((p) => p.nodes[1].phase === 'done')
  if (!legacyCore2)
    return rejectOrdinaryResearch(f, d.id, 'n1', () => f.service.updateEvidence(d.id, 'n1', spec()))
  const before = f.service.updateEvidence(d.id, 'n1', spec()).view
  await answer(f, before)
  await started.promise
  await delay(20)
  const running = await f.read()
  const oldId = running.nodes[2].runs[0].id
  const cm = meta(running.revision)
  const receipt = await f.ui.correctDecision(d.id, correct, cm)
  await assert.rejects(f.ui.correctDecision(d.id, correct, meta(running.revision)), /STALE_REVISION/)
  const held = await f.read()
  assert.equal(held.nodes[2].runs.length, 1)
  assert.equal(held.nodes[2].runs[0].reason, 'recomputed')
  assert.equal(f.service.store.call(oldId).snapshot.state, 'running')
  assert.equal(held.nodes[2].executions[0].state, 'running')
  assert.equal(held.needsReview, true)
  slow.resolve()
  for (let i = 0; i < 100 && !signoff(await f.read()); i++) await delay(10)
  const done = await f.read()
  assert.equal(done.nodes[2].runs.length, 2)
  assert.equal(done.nodes[2].outputs.length, 1)
  assert.equal(done.nodes[2].outputs[0].version, 2)
  assert.equal(done.nodes[1].runs.length, 1)
  assert.equal(f.service.store.call(oldId).snapshot.state, 'ready')
  assert.equal(f.service.store.call(oldId).snapshot.artifact.text, '【模拟】旧稿')
  assert.equal(signoff(done), true)
  assert.equal(calls.filter((x) => x.instruction === '撰写').length, 2)
  assert.equal(
    events(f, d.id).find((e) => e.command.type === 'correctDecision').command.revision,
    running.revision,
  )
  f.close()
  f = await fixture(model, undefined, f.dir)
  assert.deepEqual(await f.ui.correctDecision(d.id, correct, cm), receipt)
  assert.equal(dispatch(f, d.id).length, 3)
  record('01-in-flight', { running, held, done, calls, events: events(f, d.id) })
})

test('01b 登记失败转人工失败卡，不遗留 running，明确重试仅一次', async (t) => {
  let calls = 0
  const f = await fixture(
    mock([v1Node('登记')], async () => {
      calls++
      return { text: '【模拟】完成' }
    }),
  )
  t.after(() => f.close())
  const d = await f.ui.plan('【模拟】登记失败', meta())
  const save = f.service.store.snapshot.bind(f.service.store)
  f.service.store.snapshot = () => {
    throw Error('INJECTED_REGISTRATION_FAILURE')
  }
  await f.ui.confirm(d, meta())
  const failed = await f.read()
  assert.equal(failed.nodes[0].phase, 'failed')
  assert.equal(calls, 0)
  assert.equal(failed.cards[0].kind, 'failure')
  f.service.store.snapshot = save
  await f.ui.decide(d.id, decision(failed.cards[0]), meta(failed.revision))
  const after = await f.wait(signoff)
  assert.equal(calls, 1)
  record('01-registration', { failed, after, calls, events: events(f, d.id) })
})

for (const name of ['r2-mixed', 'r2-only', 'r3-mixed', 'r3-only'])
  test('02/10 原工作区与关联草稿共存 ' + name, async (t) => {
    const path = join(import.meta.dirname, '../fixtures/regression/samples', name + '.db')
    const base = mkdtempSync(join(tmpdir(), 'history-original-'))
    const original = sha(readFileSync(path))
    const file = join(base, 'events.db')
    copyFileSync(path, file)
    const rows = () => {
      const db = new DatabaseSync(file, { readOnly: true })
      try {
        return db.prepare("SELECT * FROM progress_events WHERE plan='p' ORDER BY revision").all()
      } finally {
        db.close()
      }
    }
    const input = rows()
    const workspaceId = input[0].workspace
    const historical = JSON.parse(input[0].body).command.plan
    const model = mock([v1Node('健康成品')])
    let f = await fixture(model, undefined, base, { workspaceId })
    t.after(() => f.close())
    const d = await f.ui.plan('【模拟】健康计划', meta())
    await f.ui.confirm(d, meta())
    const sql = new DatabaseSync(join(base, 'simulation.db'))
    const linked = { ...d, id: 'p', name: historical.name, goal: historical.goal }
    const receipt = { ...f.service.store.latest(d.id).approval, planId: 'p', approved: digest(linked) }
    sql.prepare('INSERT INTO handles VALUES(?,?)').run('p', crypto.randomUUID())
    sql
      .prepare('INSERT INTO drafts VALUES(?,?,?,?)')
      .run('p', d.revision, JSON.stringify(linked), JSON.stringify(receipt))
    sql.close()
    const before = await f.ui.list()
    f.close()
    f = await fixture(model, undefined, base, { workspaceId })
    const plans = await f.ui.list()
    const history = plans.find((p) => p.id === 'p')
    const healthy = plans.find((p) => p.id === d.id)
    assert.equal(healthy.readOnly, false)
    assert.equal(history.readOnly, true)
    assert.equal(history.isolated, name.startsWith('r3'))
    if (history.isolated) assert.deepEqual(history.signed, [])
    assert.deepEqual(history.cards, [])
    assert.equal(f.service.show('p').readOnly, true)
    assert.equal(
      (await f.ui.drafts()).some((x) => x.id === 'p'),
      false,
    )
    const rejected = []
    const bad = /ISOLATED_PLAN|READ_ONLY_HISTORY/
    const reject = async (action) =>
      assert.rejects(Promise.resolve().then(action), (e) => {
        rejected.push(e.message)
        return bad.test(e.message)
      })
    for (const op of ['decide', 'done', 'propose', 'correctDecision']) {
      await reject(() => f.ui[op]('p', {}, meta(1)))
      await assert.rejects(f.ui[op]('p', {}, { ...meta(1), origin: 'history' }), /FORBIDDEN_SOURCE/)
    }
    await reject(() => f.ui.revise('改', { ...meta(1), planId: 'p' }))
    await reject(() => f.ui.retryValidation('p', meta(1)))
    await reject(() => f.ui.confirm(linked, meta()))
    await reject(() => f.service.updateEvidence('p', 'n1', spec()))
    await reject(() => f.service.evaluateJudgment('p', 'n1', bundle('p', 'ev1')))
    await reject(() => f.service.withdrawDecision('p', {}))
    await f.ui.decide(d.id, sign(healthy), meta(healthy.revision))
    assert.equal(f.service.show(d.id).stage, 'signed')
    const copied = await f.ui.plan('【模拟】从历史复制', {
      ...meta(),
      fromPlanId: 'p',
      fromRevision: history.revision,
    })
    assert.notEqual(copied.id, 'p')
    assert.equal(copied.fromSummary.inheritedApproval, false)
    const after = rows()
    assert.deepEqual(after, input)
    assert.equal(sha(readFileSync(path)), original)
    record('02-' + name, {
      original,
      workspaceId,
      linked,
      receipt,
      before,
      plans,
      rejected,
      copied,
      events: input,
      rowsBefore: digest(input),
      rowsAfter: digest(after),
    })
  })

for (const point of ['apply', 'beforeAdvance', 'afterAdvance', 'finish'])
  test('03/04/11 跨库恢复断点 ' + point, async (t) => {
    const { dir: base } = interrupt('model')
    let calls = 0
    const model = mock([v1Node('恢复')], async () => {
      calls++
      return { text: '【模拟】新稿' }
    })
    let f = await fixture(model, undefined, base)
    t.after(() => f.close())
    const p = await f.read()
    const req = decision(p.cards[0]),
      m = retryMeta(p)
    const count = dispatch(f, p.id).length
    assert.match(m.evidenceDigest, /^[a-f0-9]{64}$/)
    for (const bad of [undefined, '', 'a'.repeat(63), '0'.repeat(64)]) {
      await assert.rejects(
        f.ui.decide(p.id, req, { ...m, requestId: crypto.randomUUID(), evidenceDigest: bad }),
        /REVIEW_REQUIRED/,
      )
    }
    assert.equal(dispatch(f, p.id).length, count)
    assert.equal(calls, 0)
    const store = f.service.store
    if (point === 'apply') {
      const apply = store.progress.apply.bind(store.progress)
      store.progress.apply = () => {
        throw Error('INJECTED_APPLY')
      }
      await assert.rejects(f.ui.decide(p.id, req, m), /INJECTED_APPLY/)
      assert.equal(store.attestation('user-' + m.requestId), undefined)
      assert.equal(store.pending().length, 0)
      store.progress.apply = apply
      await f.ui.decide(p.id, req, m)
    } else {
      const advance = f.service.advance.bind(f.service)
      if (point === 'finish')
        store.finish = () => {
          throw Error('INJECTED_FINISH')
        }
      else
        f.service.advance = (id) => {
          if (point === 'afterAdvance') advance(id)
          throw Error('INJECTED_ADVANCE')
        }
      await assert.rejects(f.ui.decide(p.id, req, m), /INJECTED_/)
      if (point === 'afterAdvance') await delay(30)
    }
    const committed = events(f, p.id).find((e) => e.requestId === 'user-' + m.requestId)
    assert.equal(committed.command.evidenceDigest, m.evidenceDigest)
    if (['beforeAdvance', 'finish'].includes(point)) {
      assert.equal(store.progress.show(p.id).nodes[0].phase, 'ready')
      assert.equal(calls, 0)
    }
    f.close()
    f = await fixture(model, undefined, base)
    const receipt = await f.ui.decide(p.id, req, m)
    assert.equal(receipt.eventId, committed.id)
    assert.equal(receipt.revision, committed.revision)
    const done = await f.wait(signoff)
    assert.equal(calls, 1)
    assert.equal(dispatch(f, p.id).length, count + 1)
    assert.equal(f.service.store.attestation('user-' + m.requestId).evidenceDigest, m.evidenceDigest)
    assert.deepEqual(await f.ui.decide(p.id, req, m), receipt)
    assert.equal(calls, 1)
    record('03-' + point, { p, m, done, receipt, calls, events: events(f, p.id) })
  })

for (const point of ['approve', 'hostFinish', 'beforeAdvance'])
  test('04 半确认断点 ' + point, async (t) => {
    let calls = 0
    const model = mock([v1Node('确认稿')], async () => {
      calls++
      return { text: '【模拟】确认稿' }
    })
    let f = await fixture(model)
    t.after(() => f.close())
    const d = await f.ui.plan('【模拟】半确认', meta()),
      m = meta()
    const store = f.service.store
    if (point === 'approve') {
      const apply = store.progress.apply.bind(store.progress)
      store.progress.apply = (id, request, cmd, ...args) => {
        if (cmd.command.type === 'decide') throw Error('INJECTED_APPROVE')
        return apply(id, request, cmd, ...args)
      }
    } else if (point === 'hostFinish')
      store.finish = () => {
        throw Error('INJECTED_FINISH')
      }
    else
      f.service.advance = () => {
        throw Error('INJECTED_ADVANCE')
      }
    await assert.rejects(f.ui.confirm(d, m), /INJECTED_/)
    assert.equal(calls, 0)
    const saved = store.latest(d.id)
    if (point === 'approve') {
      assert.deepEqual(await f.ui.drafts(), [d])
      assert(!saved.approval)
      assert(!f.service.planning.open(saved.key).current().approval)
      assert.deepEqual(await f.ui.list(), [])
    }
    f.close()
    f = await fixture(model, undefined, f.dir)
    const receipt = await f.ui.confirm(d, m)
    assert.deepEqual(await f.ui.confirm(d, m), receipt)
    const active = await f.wait(signoff)
    assert.equal(calls, 1)
    assert.equal(events(f, d.id).filter((e) => e.command.type === 'create').length, 1)
    assert.equal(events(f, d.id).filter((e) => e.actor === 'user').length, 1)
    assert.equal(dispatch(f, d.id).length, 1)
    record('04-' + point, { saved, receipt, active, calls, events: events(f, d.id) })
  })

test('05 同版 retryValidation，重发、改版、确认后及重启均只读原回执', async (t) => {
  let plans = 0,
    repairs = 0,
    calls = 0
  const model = async (_p, schema) => {
    if (schema.properties.nodes) {
      plans++
      return output({
        name: '【模拟】规划' + plans,
        goal: '【模拟】核验',
        minutes: 3,
        success: '签收',
        mode: 'delivery',
        limitation: '',
        nodes: [plans === 1 ? node('待补齐') : v1Node('新版')],
      })
    }
    if (schema.properties.patches) {
      if (++repairs === 1) throw Error('TIMEOUT')
      return output({
        ambiguous: false,
        question: '',
        choices: [],
        suggestions: [],
        patches: [{ nodeIndex: 1, purpose: 'deliverable' }],
        reason: '交付',
      })
    }
    calls++
    return output({ text: '【模拟】正文' })
  }
  let f = await fixture(model)
  t.after(() => f.close())
  const d = await f.ui.plan('【模拟】重试核验', meta())
  assert.equal(d.validation.status, 'unavailable')
  const m = meta(1)
  await assert.rejects(f.ui.retryValidation(d.id, meta(2)), /STALE_DRAFT/)
  await assert.rejects(f.ui.retryValidation(d.id, meta()), /STALE_DRAFT/)
  const [r, again] = await Promise.all([f.ui.retryValidation(d.id, m), f.ui.retryValidation(d.id, m)])
  assert.deepEqual(r, again)
  assert.equal(r.revision, 1)
  assert(r.validation.canConfirm)
  assert.equal(calls, 0)
  await assert.rejects(f.ui.retryValidation(d.id, { ...m, revision: 2 }), /REQUEST_COLLISION/)
  await assert.rejects(f.ui.retryValidation(d.id, meta(1)), /REPAIR_LIMIT_REACHED/)
  const next = await f.ui.revise('换成新版', { ...meta(1), planId: d.id })
  assert.equal(next.revision, 2)
  assert.deepEqual(await f.ui.retryValidation(d.id, m), r)
  assert.deepEqual((await f.ui.drafts())[0], next)
  const approval = await f.ui.confirm(next, meta())
  await f.wait(signoff)
  f.close()
  f = await fixture(model, undefined, f.dir)
  assert.deepEqual(await f.ui.retryValidation(d.id, m), r)
  await assert.rejects(f.ui.retryValidation(d.id, meta(2)), /STALE_DRAFT/)
  const latest = f.service.store.latest(d.id)
  const engine = f.service.planning.open(latest.key)
  assert.deepEqual(engine.current().draft, next)
  assert.deepEqual(engine.current().approval, approval)
  assert.deepEqual(await f.ui.drafts(), [])
  assert.deepEqual([plans, repairs, calls], [2, 2, 1])
  assert.equal(engine.counts().executionCount, 1)
  record('05-retry', {
    d,
    r,
    next,
    latest,
    counts: engine.counts(),
    plans,
    repairs,
    calls,
    events: events(f, d.id),
  })
})

test('05b 改稿落盘失败与迟到返回不分叉，仍可确认同版', async (t) => {
  let attempts = 0
  const wait = gate(),
    started = gate()
  const model = async (_p, schema) => {
    if (schema.properties.nodes) {
      const i = ++attempts
      if (i === 3) {
        started.resolve()
        await wait.promise
      }
      return output({
        name: i === 2 ? '无前缀' : '【模拟】原稿' + i,
        goal: '【模拟】核验',
        minutes: 3,
        success: '签收',
        mode: 'delivery',
        limitation: '',
        nodes: [v1Node('成品')],
      })
    }
    return output({ text: '【模拟】正文' })
  }
  const f = await fixture(model)
  t.after(() => {
    wait.resolve()
    f.close()
  })
  const d = await f.ui.plan('【模拟】核验', meta())
  const original = f.service.store.latest(d.id)
  await assert.rejects(f.ui.revise('无前缀', { ...meta(1), planId: d.id }), /模拟目标缺少标识/)
  assert.deepEqual(f.service.store.latest(d.id), original)
  assert.deepEqual(f.service.planning.open(original.key).current().draft, d)
  const late = f.ui.revise('慢请求', { ...meta(1), planId: d.id })
  await started.promise
  const approval = await f.ui.confirm(d, meta())
  wait.resolve()
  await assert.rejects(late, /STALE_DRAFT/)
  const latest = f.service.store.latest(d.id)
  assert.deepEqual(f.service.planning.open(latest.key).current().draft, d)
  assert.deepEqual(latest.approval, approval)
  record('05-edit', { original, latest, events: events(f, d.id) })
})

test('07 正式 plan(fromPlanId) 材料同名删一、清空、匿名、未核实及篡改', async (t) => {
  const f = await fixture(mock([v1Node('正文')]))
  t.after(() => f.close())
  const good = {
    id: 'quote',
    name: '【模拟】报价',
    source: '档案',
    content: '正文',
    sha256: sha('正文'),
    verified: true,
  }
  const other = { ...good, id: 'other', content: '第二份', sha256: sha('第二份') }
  const noId = {
    name: '【模拟】匿名报价',
    source: '原件',
    content: '匿名原件',
    sha256: sha('匿名原件'),
    verified: true,
  }
  const unverified = { name: '【模拟】不明', source: '档案', id: 'unverified', verified: false }
  const source = {
    id: 'old',
    name: '【模拟】历史报价',
    goal: '【模拟】历史报价',
    success: '交付',
    mode: 'delivery',
    contextFiles: ['【模拟】只有名称'],
    materials: [good, other, noId, unverified],
    nodes: [
      {
        id: 'n1',
        title: '【模拟】历史成品',
        kind: 'ai',
        capability: 'ai.compose',
        executor: 'ai',
        instruction: '处理',
        purpose: 'deliverable',
        policy: '交付',
        why: '核对',
        gate: '核对',
        dependsOn: [],
      },
    ],
  }
  const progress = f.service.store.progress
  const raw = progress.apply('old', 'creation', { actor: 'chief', command: { type: 'create', plan: source } })
  const seen = []
  const orig = f.service.planning.openScoped.bind(f.service.planning)
  f.service.planning.openScoped = (...args) => {
    const scoped = orig(...args),
      plan = scoped.plan.bind(scoped)
    scoped.plan = (goal, options) => {
      seen.push(structuredClone(options))
      return plan(goal, options)
    }
    return scoped
  }
  const copies = []
  const original = events(f, 'old')
  for (const materials of [
    undefined,
    [other],
    [],
    [noId, unverified],
    [
      { name: good.name, id: good.id, verified: true },
      { ...other, content: '篡改' },
      { ...good, name: '错名' },
      { name: '【模拟】只有名称', verified: true },
    ],
  ]) {
    const d = await f.ui.plan('【模拟】复制报价', {
      ...meta(),
      fromPlanId: 'old',
      fromRevision: raw.view.revision,
      materials,
    })
    const persisted = f.service.store.latest(d.id)
    assert.deepEqual(f.service.planning.open(persisted.key).current().draft, d)
    assert(!d.materials.some((m) => m.id?.startsWith('hist_')))
    if (materials !== undefined) assert.equal(d.materials.length, materials.length)
    copies.push(d)
  }
  const anonymous = await f.ui.plan('【模拟】显式只保留同名文字', {
    ...meta(),
    fromPlanId: 'old',
    fromRevision: raw.view.revision,
    materials: [
      { name: good.name, verified: true },
      { name: noId.name, verified: true },
    ],
  })
  const roundTrip = (await f.ui.drafts()).find((x) => x.id === anonymous.id)
  assert.deepEqual(roundTrip, anonymous)
  assert.equal(anonymous.materials.length, 2)
  for (const m of anonymous.materials) {
    assert.equal(m.verified, false)
    assert.equal(m.id, undefined)
    assert.equal(m.content, undefined)
    assert.equal(m.sha256, undefined)
  }
  assert.equal(copies[0].materials.length, 5)
  assert.equal(copies[0].materials.find((m) => m.name === '【模拟】只有名称').verified, false)
  assert.equal(copies[1].materials[0].id, 'other')
  assert.equal(copies[1].materials[0].verified, true)
  assert.equal(copies[1].materials[0].content, '第二份')
  assert.deepEqual(copies[2].materials, [])
  assert.equal(seen[2].fromSummary.materials.length, 5)
  // The planner keeps only verified source references in the read-only summary.
  assert.deepEqual(
    copies[2].fromSummary.materials.map((m) => m.name),
    [good.name, other.name, noId.name],
  )
  assert(copies[2].fromSummary.materials.every((m) => m.verified && !('content' in m)))
  assert.equal(copies[3].materials[0].id, undefined)
  assert.equal(copies[3].materials[0].verified, true)
  assert.equal(copies[3].materials[1].verified, false)
  assert(copies[4].materials.every((m) => !m.verified))
  assert.equal(mergeReplanMaterials([good], [{ id: good.id, name: '错名' }])[0].sha256, undefined)
  assert.deepEqual(events(f, 'old'), original)
  record('07-materials', { original, seen, copies, anonymous, roundTrip })
})

test(oldChoiceTitle('08 先到 ev3 胜出，迟到 ev2 不覆盖；只保留真实候选、排名、条件与指标'), async (t) => {
  const wait = gate(),
    started = gate()
  const base = mock([choose(), v1Node('本人后续', [1], '反馈', [], 'none')], undefined, 'outcome')
  const model = async (prompt, schema) => {
    if (!schema.properties.evidenceComparable) return base(prompt, schema)
    const { evidenceVersion: ev } = JSON.parse(prompt.split('\n').at(-1))
    if (ev === 'ev2') {
      started.resolve()
      await wait.promise
    }
    return judgment(ev)
  }
  const f = await fixture(model)
  t.after(() => {
    wait.resolve()
    f.close()
  })
  const d = await f.ui.plan('【模拟】并发', meta())
  await f.ui.confirm(d, meta())
  if (!legacyCore2)
    return rejectOrdinaryResearch(f, d.id, 'n1', () => f.service.updateEvidence(d.id, 'n1', spec()))
  const initial = f.service.updateEvidence(d.id, 'n1', spec()).view
  await answer(f, initial)
  const old = f.service.evaluateJudgment(d.id, 'n1', bundle(d.id, 'ev2'))
  await started.promise
  const latest = await f.service.evaluateJudgment(d.id, 'n1', bundle(d.id, 'ev3'))
  wait.resolve()
  const delayed = await old
  assert.equal(delayed.action, 'stale_discarded')
  assert.equal((await f.read()).nodes[0].decisionRecord.evidenceVersion, 'ev3')
  const filtered = structuredClone(latest.outcome)
  filtered.coreDecision.options.splice(1)
  Object.assign(filtered.coreDecision.options[0], {
    ranks: { cost: 7, speed: 8 },
    satisfies: { c: true },
    preferenceDimension: 'cost',
  })
  const result = outcomeToDecisionSpec(bundle(d.id, 'ev3'), filtered, latest.view, 'n1')
  assert.equal(result.options.length, 1)
  assert.deepEqual(result.options[0].ranks, { cost: 7, speed: 8 })
  assert.deepEqual(result.options[0].satisfies, { c: true })
  assert.equal(result.options[0].metrics.days, 1)
  assert.equal(result.options[0].preferenceDimension, 'cost')
  record('08-late', { result, latest, delayed, events: events(f, d.id) })
})

test(oldChoiceTitle('08b 并行共用材料完成不影响无关判断，相关偏好变化则丢弃'), async (t) => {
  const work = gate(),
    judge = gate(),
    started = gate()
  const base = mock(
    [choose(), { ...v1Node('共用', [], '探索', null, 'material'), reusable: true }, v1Node('结论', [1, 2])],
    async () => {
      await work.promise
      return { text: '【模拟】已完成' }
    },
  )
  const model = async (prompt, schema) => {
    if (!schema.properties.evidenceComparable) return base(prompt, schema)
    started.resolve()
    await judge.promise
    return judgment('ev1', false)
  }
  const f = await fixture(model)
  t.after(() => {
    work.resolve()
    judge.resolve()
    f.close()
  })
  const d = await f.ui.plan('【模拟】并行判断', meta())
  await f.ui.confirm(d, meta())
  const first = await f.read()
  if (!legacyCore2) {
    judge.resolve()
    return rejectOrdinaryResearch(f, d.id, 'n1', () =>
      f.service.evaluateJudgment(d.id, 'n1', bundle(d.id, 'ev1')),
    )
  }
  const pending = f.service.evaluateJudgment(d.id, 'n1', bundle(d.id, 'ev1'))
  await started.promise
  work.resolve()
  const done = await f.wait((p) => p.nodes[1].phase === 'done')
  judge.resolve()
  const compared = await pending
  assert.equal(compared.action, 'updated')
  const last = events(f, d.id).at(-1)
  assert.equal(last.command.expectedRevision, done.revision)
  assert(done.revision > first.revision)
  assert.equal(compared.view.nodes[2].runs.length, 0)
  assert.equal(compared.view.cards.length, 1)
  record('08-parallel', { first, done, compared, events: events(f, d.id) })
})

test(oldChoiceTitle('09 撤回只认相同卡与问题版本；无条件代填或迟到双写均拒绝'), async (t) => {
  const f = await fixture(mock([choose(), v1Node('后续', [1])]))
  t.after(() => f.close())
  const d = await f.ui.plan('【模拟】撤回错版', meta())
  await f.ui.confirm(d, meta())
  if (!legacyCore2)
    return rejectOrdinaryResearch(f, d.id, 'n1', () => f.service.updateEvidence(d.id, 'n1', spec()))
  const c1 = f.service.updateEvidence(d.id, 'n1', spec()).view.cards[0]
  const c2 = f.service.updateEvidence(d.id, 'n1', spec('ev2')).view.cards[0]
  assert.notEqual(c1.version, c2.version)
  const converge = spec('ev3', true)
  const pre = {
    cardId: c2.id,
    version: c2.version,
    questionVersion: c2.decision.questionVersion,
    evidenceVersion: 'ev3',
    reason: '同一首选',
    recommendation: '工具A',
    recommendedOptionId: 'A',
    basis: converge.basis,
    decision: converge,
  }
  assert.throws(
    () => f.service.withdrawDecision(d.id, { ...pre, expectedEvidenceVersion: 'ev1' }),
    /STALE_EVIDENCE_VERSION/,
  )
  f.service.withdrawDecision(d.id, pre)
  const after = await f.wait(signoff)
  const failures = []
  for (const [card, qv, ok, code] of [
    [c1, 1, true, 'STALE_QUESTION_VERSION'],
    [c2, undefined, true, 'DECISION_VERSION_REQUIRED'],
    [{ ...c2, version: 999 }, 2, true, 'STALE_CARD'],
    [c2, 2, false, 'STALE_CARD'],
    [c2, 2, true, 'QUESTION_WITHDRAWN'],
  ]) {
    await assert.rejects(
      f.ui.decide(d.id, decision(card, ok, '工具A'), {
        ...meta(after.revision),
        questionVersion: qv,
        evidenceVersion: 'ev2',
      }),
      (e) => {
        failures.push(e.message)
        return e.message === code
      },
    )
  }
  assert.equal(dispatch(f, d.id).length, 1)
  assert.equal(
    events(f, d.id).find((e) => e.command.type === 'withdrawDecision').command.expectedEvidenceVersion,
    'ev2',
  )
  record('09-withdrawal', { c1, c2, after, failures, events: events(f, d.id) })
})

test('11 实际预算中断，未授权不扩额，批准后核回旧稿不重派', async (t) => {
  const hold = gate(),
    calls = []
  const base = mock([
    v1Node('旧甲', [], '探索', null, 'material'),
    v1Node('旧乙', [], '探索', null, 'material'),
    v1Node('建议', [1, 2]),
  ])
  const model = async (prompt, schema) => {
    if (!schema.properties.text) return base(prompt, schema)
    const { instruction } = JSON.parse(prompt.split('\n').at(-1))
    calls.push(instruction)
    if (instruction === '旧乙') await hold.promise
    return output(
      { text: '【模拟】' + instruction },
      { input_tokens: instruction === '旧甲' ? 105 : 2, output_tokens: 1 },
    )
  }
  const f = await fixture(model)
  t.after(() => {
    hold.resolve()
    f.close()
  })
  const d = await f.ui.plan('【模拟】预算中断', { ...meta(), budget: { tokens: 100 } })
  await f.ui.confirm(d, meta())
  const trip = await f.read()
  assert.equal(trip.stage, 'tripped')
  const card = trip.cards.find((c) => c.kind === 'budget')
  const request = decision(card)
  await assert.rejects(f.ui.decide(d.id, request, meta(trip.revision)), /BAD_BUDGET/)
  assert.equal((await f.read()).budget.tokens, 100)
  assert.equal(dispatch(f, d.id).length, 2)
  hold.resolve()
  await delay(25)
  const held = await f.read()
  assert.equal(held.stage, 'tripped')
  assert.equal(held.budget.tokens, 100)
  request.command.extend = { tokens: 500 }
  const m = meta(held.revision)
  const receipt = await f.ui.decide(d.id, request, m)
  assert.deepEqual(await f.ui.decide(d.id, request, m), receipt)
  const after = await f.wait(signoff)
  assert.equal(after.budget.tokens, 600)
  assert.deepEqual(calls, ['旧甲', '旧乙', '建议'])
  const journal = events(f, d.id)
  assert.equal(journal.filter((e) => e.command.type === 'reconcile').length, 1)
  assert.equal(journal.filter((e) => e.command.extend).length, 1)
  assert(journal.every((e, i) => !i || Date.parse(e.at) >= Date.parse(journal[i - 1].at)))
  record('11-budget', { trip, held, receipt, after, calls, events: journal })
})

for (const point of ['unknown', 'terminal', 'interrupted'])
  test(oldChoiceTitle('01/08 纠正断点 ' + point), async (t) => {
    const gate1 = gate(),
      started = gate()
    let calls = 0
    const model = mock([choose(), v1Node('成品', [1])], async () => {
      if (++calls === 1) {
        started.resolve()
        await gate1.promise
      }
      return { text: '【模拟】第' + calls + '稿' }
    })
    let f = await fixture(model)
    t.after(() => {
      gate1.resolve()
      f.close()
    })
    const d = await f.ui.plan('【模拟】纠正断点', meta())
    await f.ui.confirm(d, meta())
    if (!legacyCore2)
      return rejectOrdinaryResearch(f, d.id, 'n1', () => f.service.updateEvidence(d.id, 'n1', spec()))
    const first = f.service.updateEvidence(d.id, 'n1', spec()).view
    await answer(f, first)
    await started.promise
    const running = await f.read()
    const run = running.nodes[1].runId
    if (point !== 'interrupted') await f.ui.correctDecision(d.id, correct, meta(running.revision))
    if (point === 'terminal') {
      // The planner commits the terminal call, then the host cannot save its mirror before restart.
      f.service.store.archive = () => {
        throw Error('INJECTED_MIRROR_FAILURE')
      }
      gate1.resolve()
      const engine = f.service.planning.open(f.service.store.latest(d.id).key)
      for (let i = 0; i < 80 && engine.snapshot(run).state === 'running'; i++) await delay(5)
      assert.equal(engine.snapshot(run).state, 'ready')
      assert.equal(f.service.store.call(run).snapshot.state, 'running')
    }
    f.close()
    gate1.resolve()
    f = await fixture(model, undefined, f.dir)
    const resumed = await f.read()
    if (point === 'terminal') {
      const done = await f.wait(signoff)
      assert.equal(done.nodes[1].outputs.length, 1)
      assert.equal(done.nodes[1].outputs[0].version, 2)
      assert.equal(f.service.store.call(run).snapshot.state, 'ready')
      assert.equal(calls, 2)
    } else {
      assert.equal(calls, 1)
      assert.equal(resumed.needsReview, true)
      assert.equal(dispatch(f, d.id).length, 1)
      assert.equal(f.service.store.call(run).snapshot.state, 'running')
      const count = events(f, d.id).length
      await assert.rejects(f.ui.correctDecision(d.id, correct, meta(resumed.revision)), /STALE_REVISION/)
      assert.throws(() => f.service.updateEvidence(d.id, 'n1', spec('ev2', true)), /REVIEW_REQUIRED/)
      assert.equal(events(f, d.id).length, count)
      if (point === 'interrupted') {
        assert.equal(resumed.cards.find((c) => c.kind === 'recovery').runId, run)
        assert.deepEqual((await f.read()).cards, resumed.cards)
      }
    }
    record('01-checkpoint-' + point, { running, resumed, calls, events: events(f, d.id) })
  })

test('04 同会话 advance 失败后原请求返回原批准且恢复执行一次', async (t) => {
  let calls = 0
  const f = await fixture(
    mock([v1Node('确认')], async () => {
      calls++
      return { text: '【模拟】恢复' }
    }),
  )
  t.after(() => f.close())
  const d = await f.ui.plan('【模拟】确认重发', meta()),
    m = meta()
  const advance = f.service.advance.bind(f.service)
  f.service.advance = () => {
    throw Error('INJECTED_ADVANCE')
  }
  await assert.rejects(f.ui.confirm(d, m), /INJECTED_ADVANCE/)
  const saved = f.service.store.latest(d.id)
  assert.equal(calls, 0)
  f.service.advance = advance
  assert.deepEqual(await f.ui.confirm(d, m), saved.approval)
  await f.wait(signoff)
  assert.deepEqual(await f.ui.confirm(d, m), saved.approval)
  assert.equal(calls, 1)
  record('04-replay-live', { saved, calls, events: events(f, d.id) })
})

test('05c 核验期间改稿并确认，旧响应不可替换最新草稿或清除批准', async (t) => {
  const busy = gate(),
    started = gate()
  let repairs = 0,
    plans = 0,
    calls = 0
  const model = async (prompt, schema) => {
    if (schema.properties.nodes)
      return output({
        name: '【模拟】第' + (+plans + 1) + '版',
        goal: '【模拟】重试并发',
        minutes: 2,
        success: '交付',
        mode: 'delivery',
        limitation: '',
        nodes: [++plans === 1 ? node('未定稿') : v1Node('新成品')],
      })
    if (schema.properties.patches) {
      if (++repairs === 1) throw Error('TIMEOUT')
      started.resolve()
      await busy.promise
      return output({
        ambiguous: false,
        question: '',
        choices: [],
        suggestions: [],
        patches: [{ nodeIndex: 1, purpose: 'deliverable' }],
        reason: '交付',
      })
    }
    calls++
    return output({ text: '【模拟】新成品' })
  }
  const f = await fixture(model)
  t.after(() => {
    busy.resolve()
    f.close()
  })
  const d = await f.ui.plan('【模拟】核验并发', meta())
  const delayed = f.ui.retryValidation(d.id, meta(1))
  await started.promise
  const next = await f.ui.revise('换新成品', { ...meta(1), planId: d.id })
  const approval = await f.ui.confirm(next, meta())
  busy.resolve()
  await assert.rejects(delayed, /STALE_DRAFT/)
  await f.wait(signoff)
  const stored = f.service.store.latest(d.id)
  assert.deepEqual(stored.draft, next)
  assert.deepEqual(stored.approval, approval)
  const current = f.service.planning.open(stored.key).current()
  assert.deepEqual(current.draft, next)
  assert.deepEqual(current.approval, approval)
  assert.equal(calls, 1)
  record('05-retry-race', { d, next, approval, current, plans, repairs, calls, events: events(f, d.id) })
})

test(oldChoiceTitle('08c 用户先答时旧撤回判断丢弃，基于新选择重评，保留条件一次'), async (t) => {
  const slow = gate(),
    started = gate()
  let judgments = 0,
    calls = 0
  const base = mock([choose(), v1Node('交付', [1])], async () => {
    calls++
    return { text: '【模拟】只写一次' }
  })
  const model = async (prompt, schema) => {
    if (!schema.properties.evidenceComparable) return base(prompt, schema)
    if (++judgments === 1) {
      started.resolve()
      await slow.promise
    }
    return judgment('ev2')
  }
  const f = await fixture(model)
  t.after(() => {
    slow.resolve()
    f.close()
  })
  const d = await f.ui.plan('【模拟】先答后比', meta())
  await f.ui.confirm(d, meta())
  if (!legacyCore2)
    return rejectOrdinaryResearch(f, d.id, 'n1', () => f.service.updateEvidence(d.id, 'n1', spec()))
  const initial = f.service.updateEvidence(d.id, 'n1', spec()).view
  const pending = f.service.evaluateJudgment(d.id, 'n1', bundle(d.id, 'ev2'))
  await started.promise
  const condition = { id: 'byFriday', label: '周五前', field: 'days', operator: 'lte', value: 2 }
  const req = decision(initial.cards[0], true, '工具A')
  await assert.rejects(
    f.ui.decide(d.id, req, {
      ...meta(initial.revision),
      questionVersion: 1,
      evidenceVersion: 'ev1',
      condition: { ...condition, value: {} },
    }),
    /BAD_DECISION/,
  )
  await f.ui.decide(d.id, req, {
    ...meta(initial.revision),
    questionVersion: 1,
    evidenceVersion: 'ev1',
    condition,
  })
  await f.wait(signoff)
  slow.resolve()
  const discarded = await pending
  assert.equal(discarded.action, 'stale_discarded')
  const fresh = await f.service.evaluateJudgment(d.id, 'n1', bundle(d.id, 'ev2'))
  assert.equal(fresh.view.nodes[0].decisionRecord.actor, 'user')
  assert.deepEqual(fresh.view.nodes[0].decisionRecord.condition, condition)
  assert.equal(fresh.view.nodes[0].decisionRecord.evidenceVersion, 'ev2')
  assert.equal(fresh.view.withdrawals?.length ?? 0, 0)
  assert.equal(calls, 1)
  assert.equal(judgments, 2)
  record('08-reply-race', { initial, discarded, fresh, calls, judgments, events: events(f, d.id) })
})
