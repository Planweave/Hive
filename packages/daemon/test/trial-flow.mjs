// 【模拟】真实回环服务与隔离 SQLite。仅模型响应是本地桩。
import assert from 'node:assert/strict'
import { writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fixture, meta, sign, decision, mock, v1Node } from './fixture.mjs'
const out = process.argv[2]
mkdirSync(out)
const source = '【模拟】真实 HTTP 与隔离 SQLite、规划器、核心。无真实模型或外部操作。'
const save = (name, x) => writeFileSync(join(out, name + '.json'), JSON.stringify(x, null, 2))
const totals = []
const cases = [
  'settings',
  'review-ok',
  'review-needs',
  'review-bad',
  'review-error',
  'charged',
  'preempt',
  'one-grant',
  'concurrent',
  'zero',
  'twice',
  'retry',
  'revise',
  'restart',
  'supplement',
  'stop',
  'event',
  'old-card',
]
for (const mode of cases.filter((n) => process.argv.length < 4 || process.argv.slice(3).includes(n))) {
  const row = { mode, source, requests: [], calls: [], states: [] }
  let f
  const parallel = mode === 'concurrent'
  const nodes = parallel
    ? [
        v1Node('【模拟】活动大纲', [], '探索', null, 'material'),
        v1Node('【模拟】现场稿', [1]),
        v1Node('【模拟】邀请函', [1]),
      ]
    : [v1Node('【模拟】活动说明')]
  const prepare = mock(nodes)
  const gate = Promise.withResolvers()
  const model = async (prompt, schema, tier) => {
    const s = schema.properties
    const phase = s.nodes ? 'plan' : s.sourceNodeId ? 'review' : s.patches ? 'repair' : 'execute'
    const call = { phase, prompt, tier }
    row.calls.push(call)
    if (phase === 'plan' || phase === 'repair') return prepare(prompt, schema, tier)
    const packet = JSON.parse(prompt.split('\n').at(-1))
    const result = (value, n, usd) => {
      call.output = value
      return { value, model: 'mock', session: null, usage: { input_tokens: n, output_tokens: 1 }, cost: usd }
    }
    if (phase === 'execute') {
      if (parallel && packet.instruction.includes('邀请函')) await gate.promise
      return result({ text: '【模拟】' + packet.instruction + ' 的活动说明。' }, 2, 0.25)
    }
    const target = packet.candidates.find((x) => x.nodeId === packet.targetNodeId)
    const root = parallel ? packet.candidates.find((x) => x.nodeId === 'n1') : target
    const first = row.calls.filter((c) => c.phase === 'review').length === 1
    if (mode === 'review-error') throw Error('MOCK_INTERRUPTION')
    if (parallel && first) {
      gate.resolve()
      await wait(100)
    }
    if (mode === 'review-needs' || (mode === 'one-grant' && first))
      return result(
        {
          status: 'needs_human',
          sourceNodeId: null,
          instruction: null,
          reason: '【模拟】未指定场地',
          help: '【模拟】请本人确定场地。',
          evidence: [],
        },
        3,
        0.5,
      )
    if (parallel || mode === 'one-grant')
      return result(
        {
          status: 'correct',
          sourceNodeId: root.nodeId,
          instruction: '【模拟】把场地写入日程。',
          reason: '【模拟】缺少场地安排。',
          help: null,
          evidence: [{ nodeId: root.nodeId, quote: root.text }],
        },
        3,
        0.5,
      )
    return result(
      {
        status: 'pass',
        sourceNodeId: null,
        instruction: null,
        help: null,
        reason: '【模拟】已核对。',
        evidence: [{ nodeId: target.nodeId, quote: mode === 'review-bad' ? '伪造引用' : target.text }],
      },
      3,
      0.5,
    )
  }
  const open = async (directory) => {
    f = await fixture(model, source, directory)
  }
  const restart = async () => {
    const dir = f.dir
    f.close()
    await open(dir)
  }
  const post = async (route, body, code = 200) => {
    const r = await fetch(f.url + '/api/' + route, {
      method: 'POST',
      headers: f.headers,
      body: JSON.stringify(body),
    })
    const v = await r.json()
    row.requests.push({ route, body, code: r.status, value: v })
    if (typeof code === 'string') {
      assert.equal(r.status, 409)
      assert.equal(v.error, code)
    } else assert.equal(r.status, code, JSON.stringify(v).slice(0, 120))
    return v
  }
  const view = async (label) => {
    const p = await f.read()
    const { key } = f.service.store.latest(p.id)
    const engine = f.service.planning.open(key)
    const events = f.service.store.progress.events(p.id)
    assert.deepEqual(events, f.service.planning.source.events(p.id))
    const state = { label, p, events, counts: engine.counts(), log: engine.callLog() }
    row.states.push(state)
    return p
  }
  const until = async (cond, label) => {
    const start = Date.now()
    for (;;) {
      const p = await f.read()
      if (cond(p) && !f.service.isBusy()) return view(label)
      if (Date.now() - start > 18000) {
        await view('timeout')
        throw Error(label + ' 超时 ' + p.progress)
      }
      await wait(35)
    }
  }
  const hand = (p) => p.corrections?.find((c) => c.status === 'needs_user')
  const ready = (p) => p.cards.some((c) => c.kind === 'signoff')
  const choose = async (p, action, n = 'n3', note) => {
    const h = hand(p)
    const base = {
      nodeId: h?.nodeId ?? n,
      revision: p.revision,
      action,
      ...(h ? { correctionId: h.id } : {}),
      ...(note ? { instruction: note } : {}),
    }
    const preview = await post('previewCorrection', { planId: p.id, meta: base })
    assert(preview.allowed, JSON.stringify(preview))
    const args = { planId: p.id, meta: { ...base, requestId: crypto.randomUUID() } }
    const [a, b] = await Promise.all([post('correctBranch', args), post('correctBranch', args)])
    assert.deepEqual(a, b)
    assert((await f.read()).corrections.some((c) => c.id === a.eventId))
    await post(
      'correctBranch',
      { ...args, meta: { ...args.meta, instruction: '【模拟】同号改要求' } },
      'REQUEST_COLLISION',
    )
    await post(
      'correctBranch',
      { ...args, meta: { ...args.meta, requestId: crypto.randomUUID() } },
      'STALE_REVISION',
    )
    row.branch = { args, a }
    return a
  }
  try {
    await open()
    if (mode === 'settings') {
      const first = await f.ui.getSettings()
      assert.deepEqual(first, { autoCorrectionLimit: 1, revision: 0 })
      for (const bad of [-1, 1.5, null, '1', Number.MAX_SAFE_INTEGER + 1]) {
        await post(
          'updateSettings',
          { meta: { ...meta(0), autoCorrectionLimit: bad } },
          'BAD_CORRECTION_LIMIT',
        )
        await post(
          'plan',
          { text: '【模拟】非法值', meta: { ...meta(), autoCorrectionLimit: bad } },
          'BAD_CORRECTION_LIMIT',
        )
      }
      assert.equal(row.calls.length, 0)
      const save = { meta: { ...meta(0), autoCorrectionLimit: 0 } }
      const cfg = await post('updateSettings', save)
      assert.deepEqual(cfg, { autoCorrectionLimit: 0, revision: 1 })
      await post('updateSettings', { meta: { ...meta(0), autoCorrectionLimit: 1 } }, 'STALE_REVISION')
      await post('updateSettings', { meta: { ...save.meta, autoCorrectionLimit: 1 } }, 'REQUEST_COLLISION')
      await restart()
      assert.deepEqual(await post('updateSettings', save), cfg)
      assert.deepEqual(await f.ui.getSettings(), cfg)
      const d = await f.ui.plan('【模拟】活动', { ...meta(), autoCorrectionLimit: 2 })
      assert.equal(d.autoCorrectionLimit, 2)
      const next = { text: '', meta: { planId: d.id, ...meta(1), autoCorrectionLimit: 0 } }
      const updated = await post('revise', next)
      assert.equal(updated.autoCorrectionLimit, 0)
      assert.equal(updated.revision, 2)
      assert.deepEqual(updated.nodes, d.nodes)
      assert.deepEqual(updated.materials, d.materials)
      assert.equal(row.calls.length, 1)
      await restart()
      assert.deepEqual(await post('revise', next), updated)
      assert.equal(row.calls.length, 1)
      const fresh = await f.ui.plan('【模拟】第二个活动', meta())
      assert.equal(fresh.autoCorrectionLimit, 0)
      await f.ui.updateSettings({ ...meta(1), autoCorrectionLimit: 2 })
      assert((await f.ui.drafts()).every((x) => x.autoCorrectionLimit === 0))
      for (const [path, h] of [
        ['getSettings', {}],
        ['correctBranch', { ...f.headers, origin: 'http://outside.invalid' }],
        ['previewCorrection', { ...f.headers, authorization: 'Bearer wrong' }],
      ]) {
        const r = await fetch(f.url + '/api/' + path, { method: 'POST', headers: h, body: '{}' })
        assert.equal(r.status, 403)
      }
      row.final = await f.ui.getSettings()
    } else if (
      mode.startsWith('review-') ||
      ['charged', 'preempt', 'one-grant', 'concurrent'].includes(mode)
    ) {
      const budget =
        mode === 'charged' ? { tokens: 7 } : mode === 'preempt' ? { tokens: 3 } : { tokens: 700, usd: 150 }
      const d = await post('plan', {
        text: '【模拟】活动说明',
        meta: { ...meta(), budget, autoCorrectionLimit: 2 },
      })
      row.draft = d
      await post('confirm', { draft: d, meta: meta() })
      let p = await until((p) => ready(p) || hand(p) || p.stage === 'tripped', '首次检查后')
      const last = row.states.at(-1)
      const verified = last.events.filter((e) => e.command.type === 'verify')
      const count = mode === 'preempt' ? 0 : parallel ? 2 : 1
      assert.equal(last.counts.reviewCalls ?? 0, count)
      assert.equal(last.counts.executionCount, parallel ? 3 : 1)
      if (mode === 'review-ok' || mode === 'charged') {
        assert.equal(last.p.usage.tokens, 7)
        assert.equal(last.p.usage.usd, 0.75)
        assert.equal(verified.length, 1)
        assert.deepEqual(verified[0].command.usage, { tokens: 7, usd: 0.75 })
        const prev = verified[0],
          req = { actor: 'system', command: prev.command }
        const applied = f.service.store.progress.apply(d.id, prev.requestId, req)
        assert.equal(applied.eventId, prev.id)
        assert.throws(
          () => f.service.store.progress.apply(d.id, crypto.randomUUID(), req),
          /STALE_RUN|NOT_ACTIVE/,
        )
      }
      if (mode === 'charged' || mode === 'preempt') {
        assert.equal(p.stage, 'tripped')
        assert.equal(p.usage.tokens, mode === 'charged' ? 7 : 3)
        if (mode === 'preempt') assert(hand(p))
      } else if (mode !== 'review-ok') {
        assert(hand(p))
        assert.equal(p.corrections.filter((c) => c.status === 'needs_user').length, 1)
        assert.equal(hand(p).attempt, 0)
        if (!parallel)
          assert(verified[0].command.correction.needsHuman && verified[0].command.correction.help)
      }
      await restart()
      p = await view('初次重启')
      assert.deepEqual(p.usage, last.p.usage)
      assert.deepEqual(row.states.at(-1).counts, last.counts)
      assert.deepEqual(row.states.at(-1).events, last.events)
      if (mode === 'one-grant' || parallel) {
        await choose(p, 'retry')
        p = await until(hand, '单次授权后')
        assert.equal(hand(p).attempt, 0)
        assert.equal(p.corrections.filter((c) => c.actor === 'system' && c.status === 'applied').length, 0)
        assert.equal(row.states.at(-1).counts.executionCount, parallel ? 6 : 2)
        await restart()
        const reloaded = await view('再次重启')
        assert.deepEqual(reloaded.corrections, p.corrections)
      }
    } else {
      const demo = (await f.ui.info()).demos[mode === 'event' ? 1 : 0]
      const limit = mode === 'zero' ? 0 : mode === 'twice' ? 2 : 1
      const d = (row.draft = await post('plan', {
        text: demo.goal,
        meta: { ...meta(), autoCorrectionLimit: limit, demoId: demo.id },
      }))
      assert.equal(d.autoCorrectionLimit, limit)
      await post('confirm', { draft: d, meta: meta() })
      let p = await until((p) => ready(p) || hand(p), '首次暂停或预览')
      assert.equal(p.autoCorrectionLimit, limit)
      assert.equal(p.corrections.filter((c) => c.actor === 'system' && c.status === 'applied').length, limit)
      const before = row.states.at(-1)
      await restart()
      p = await view('首次重启')
      assert.deepEqual(row.states.at(-1).counts, before.counts)
      assert.equal(p.revision, before.p.revision)
      if (hand(p)) {
        const action = ['zero', 'old-card'].includes(mode) ? 'retry' : mode
        const note = ['revise', 'supplement'].includes(action) ? '【模拟】寄信人是小兔阿棠。' : undefined
        assert.equal(hand(p).attempt, limit)
        assert.deepEqual(hand(p).affectedNodeIds, ['n3', 'n4'])
        const receipt = await choose(p, action, 'n3', note)
        p = await until((p) => ready(p) || p.corrections.at(-1).status === 'stopped', '本人处理后')
        if (action !== 'stop') {
          assert.equal(p.nodes[2].executions.at(-1).approvalCardId, receipt.eventId)
          assert.equal(p.nodes[3].executions.at(-1).approvalCardId, receipt.eventId)
          if (note) assert(p.nodes[2].instruction.includes(note))
        }
      }
      if (mode === 'stop') {
        assert.equal(p.corrections.at(-1).status, 'stopped')
        // core-v3 retains independently completed illustration n2 for individual signoff.
        assert.equal(p.stage, 'active')
        assert.deepEqual(p.stoppedNodeIds, ['n3', 'n4'])
        assert.deepEqual(
          p.nodes.filter((n) => n.branchStopped).map((n) => n.id),
          ['n3', 'n4'],
        )
        assert.deepEqual(
          p.cards.map((c) => c.kind),
          ['signoff'],
        )
        assert.deepEqual(
          p.cards[0].manifest.map((m) => m.nodeId),
          ['n2'],
        )
        row.independent = await f.ui.decide(d.id, sign(p), meta(p.revision))
        assert.deepEqual(
          p.nodes.map((n) => n.runs.length),
          [1, 1, 2, 2],
        )
      } else {
        assert(ready(p), '未到签收')
        if (mode === 'old-card') {
          const old = p,
            oldSign = sign(p)
          await choose(p, 'revise', 'n3', '【模拟】改为用回信的方式收尾。')
          p = await until(ready, '改要求后')
          assert.notEqual(old.cards[0].id, p.cards[0].id)
          await assert.rejects(f.ui.decide(d.id, oldSign, meta(p.revision)), /STALE_CARD/)
          const mixed = sign(p)
          mixed.command.previewed = oldSign.command.previewed
          await assert.rejects(f.ui.decide(d.id, mixed, meta(p.revision)))
        }
        const expected = mode === 'old-card' ? 4 : ['zero', 'event'].includes(mode) ? 2 : 3
        assert.deepEqual(
          p.nodes.map((n) => n.runs.length),
          [1, 1, expected, expected],
        )
        const args = [d.id, sign(p), meta(p.revision)]
        row.signoff = await f.ui.decide(...args)
      }
      const final = await view('终态')
      await restart()
      if (row.branch) assert.deepEqual(await post('correctBranch', row.branch.args), row.branch.a)
      const reopened = await view('终态重启')
      if (mode === 'stop') {
        assert.equal(final.stage, 'stopped')
        assert.equal(reopened.stage, 'stopped')
        assert.equal(reopened.eta, '已停止')
        assert.deepEqual(
          reopened.signed[0].manifest.map((m) => m.nodeId),
          ['n2'],
        )
        assert.deepEqual(
          reopened.nodes.map((n) => n.runs.length),
          [1, 1, 2, 2],
        )
      }
      assert.equal(final.revision, reopened.revision)
      assert.deepEqual(final.corrections, reopened.corrections)
      assert.equal(row.calls.length, 0, '模拟任务误用常规模型')
    }
    row.ok = true
  } catch (e) {
    row.error = e.stack
    process.exitCode = 1
    await view('异常').catch(() => {})
  } finally {
    gate.resolve()
    f?.close()
    const last = row.states.at(-1)
    const summary = {
      mode,
      ok: row.ok ?? false,
      calls: row.calls.map((c) => c.phase),
      stage: last?.p.stage,
      attempts: last?.p.corrections?.map((c) => [c.status, c.attempt]),
      runs: last?.p.nodes.map((n) => n.runs.length),
      usage: last?.p.usage,
      error: row.error?.slice(0, 170),
    }
    save(mode, row)
    totals.push(summary)
    console.log(JSON.stringify(summary))
  }
}
save('summary', totals)
