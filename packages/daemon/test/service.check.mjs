import { test as nodeTest } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { fixture, retryMeta, meta, decision, reviewedMock as mock, v1Node as node, sign } from './fixture.mjs'
import { graph, validatePreview } from '../../../dist/connect/app/daemon/boundary.js'
import { Service } from '../../../dist/connect/app/daemon/service.js'

const test = (name, fn) => nodeTest(name, { timeout: 30_000 }, fn)
const goal = '【模拟】读书会邀请函'
const start = async (t, model) => {
  const f = await fixture(model)
  t.after(() => f.close())
  return f
}
const drafts = async (f) => f.ui.plan(goal, meta())
const confirm = async (f) => f.ui.confirm(await drafts(f), meta())
const review = (p) => p.cards.some((c) => c.kind === 'signoff')

test('01 localhost, bearer, origin, actions and single writer', async (t) => {
  const f = await start(t, mock([node('写')]))
  assert.match(f.url, /^http:\/\/127\.0\.0\.1:\d+$/)
  for (const override of [
    { authorization: '' },
    { authorization: 'Bearer wrong' },
    { origin: 'null' },
    { origin: 'https://other.invalid' },
  ]) {
    const r = await fetch(f.url + '/api/plan', {
      method: 'POST',
      headers: { ...f.headers, ...override },
      body: '{}',
    })
    assert.equal(r.status, 403)
  }
  for (const path of [
    '/daemon.json',
    '/api/dispatch',
    '/api/submit',
    '/api/packet',
    '/api/recover',
    '/api/pause',
  ]) {
    assert.equal(
      (await fetch(f.url + path, { method: 'POST', headers: f.headers, body: '{}' })).status,
      403,
    )
  }
  assert.throws(() => new Service(f.dir, () => {}, '【模拟】'), /已有写入/)
  assert.deepEqual(await f.post('drafts'), [])
})

test('02 revise invalidates G0, repeated confirm stable across restart, forged draft blocked', async (t) => {
  let calls = 0
  const model = mock([node('写')], async () => {
    calls++
    return { text: '【模拟】一次' }
  })
  const f = await start(t, model)
  const d = await drafts(f)
  const next = await f.ui.revise('【模拟】更短', { planId: d.id, ...meta(d.revision) })
  assert.equal(next.revision, 2)
  await assert.rejects(f.ui.confirm(d, meta()), /STALE_DRAFT/)
  await assert.rejects(f.ui.confirm({ ...next, success: 'x' }, meta()), /STALE_DRAFT/)
  assert.equal(calls, 0)
  const m = meta()
  const receipt = await f.ui.confirm(next, m)
  assert.deepEqual(await f.ui.confirm(next, m), receipt)
  await assert.rejects(f.ui.confirm(next, meta()), /STALE_DRAFT/)
  await f.wait(review)
  f.close()
  const g = await fixture(model, f.ui.source, f.dir)
  t.after(() => g.close())
  assert.deepEqual(await g.ui.confirm(next, m), receipt)
  assert.equal((await g.read()).nodes[0].runs.length, 1)
  assert.equal(calls, 1)
})

test('03 interrupted AI remains unresolved, old callbacks cannot publish', async (t) => {
  const latch = Promise.withResolvers()
  let calls = 0
  const model = mock([node('写')], () => {
    calls++
    return latch.promise
  })
  const f = await start(t, model)
  const run = f.service.run.bind(f.service)
  let originalRun
  f.service.run = (...args) => (originalRun = run(...args))
  const draft = await drafts(f)
  const key = meta()
  const receipt = await f.ui.confirm(draft, key)
  const before = await f.read()
  assert.equal(before.nodes[0].phase, 'running')
  f.close()
  const g = await fixture(model, f.ui.source, f.dir)
  t.after(() => g.close())
  const interrupted = await g.read()
  const retry = decision(interrupted.cards.find((c) => c.kind === 'recovery'))
  const approval = retryMeta(interrupted)
  await assert.rejects(
    g.ui.decide(interrupted.id, retry, { ...meta(interrupted.revision), evidenceDigest: approval.evidenceDigest }),
    /STOP_CONFIRMATION_REQUIRED/,
  )
  // The old planner can still commit a late result. Its running snapshot
  // no longer proves that retrying is safe, even with the old approval.
  latch.resolve({ text: '【模拟】迟来的回执' })
  await assert.rejects(originalRun)
  const p = await g.read()
  assert.equal(p.needsReview, true)
  assert.equal(p.nodes[0].status, 'waiting')
  assert.deepEqual(p.strategies, [])
  assert.deepEqual(p.nodes[0].outputs, [])
  assert.equal(p.nodes[0].executions[0].call.id, before.nodes[0].executions[0].call.id)
  assert.deepEqual(await g.ui.confirm(draft, key), receipt)
  assert.equal(calls, 1)
  assert.equal(p.nodes[0].phase, 'unresolved')
  const card = p.cards.find((c) => c.kind === 'recovery')
  assert.ok(card.recoveryError)
  assert.equal(card.recoveryEvidence, undefined)
  await assert.rejects(g.ui.decide(p.id, retry, approval), /REVIEW_REQUIRED/)
  assert.equal((await g.read()).nodes[0].runs.length, 1)
  assert.equal(calls, 1)
})

test('04 human material and exact choice never delegated, input versions bound', async (t) => {
  const calls = []
  const f = await start(
    t,
    mock(
      [
        node('提供材料', [], '反馈', []),
        node('选主题', [1], '探索', ['读书会', '散步']),
        node('成文', [1, 2]),
      ],
      async (prompt) => {
        calls.push(prompt)
        return { text: '【模拟】邀请' }
      },
    ),
  )
  await confirm(f)
  const todo = await f.read()
  assert.deepEqual(todo.inbox.todos, ['n1'])
  assert.deepEqual(todo.cards, [])
  assert.equal(calls.length, 0)
  const done = {
    actor: 'user',
    command: { type: 'done', nodeId: 'n1', version: 1, note: '【模拟】秋日' },
  }
  await assert.rejects(
    f.ui.done(todo.id, { ...done, command: { ...done.command, version: 0 } }, meta(todo.revision)),
    /STALE_TODO/,
  )
  await f.ui.done(todo.id, done, meta(todo.revision))
  const p = await f.read()
  assert.equal(p.nodes[1].phase, 'waiting_human')
  assert.equal(p.nodes[1].kind, 'decision')
  for (const answer of ['随意', ' 读书会', '阅读']) {
    await assert.rejects(
      f.ui.decide(p.id, decision(p.cards[0], true, answer), meta(p.revision)),
      /INVALID_CHOICE/,
    )
  }
  assert.equal(calls.length, 0)
  const req = decision(p.cards[0], true, '读书会')
  await f.ui.decide(p.id, req, meta(p.revision))
  const after = await f.wait(review)
  await assert.rejects(f.ui.decide(p.id, req, meta(after.revision)), /STALE_CARD/)
  assert.equal(calls.length, 1)
  assert.match(calls[0], /秋日/)
  assert.match(calls[0], /读书会/)
  assert.deepEqual(
    after.nodes[2].executions[0].binding.inputs.map((i) => [i.nodeId, i.version]),
    [
      ['n1', 1],
      ['n2', 1],
    ],
  )
  assert.deepEqual(
    after.nodes.map((n) => n.runs.length),
    [0, 0, 1],
  )
})

test('05 fail closed for unregistered or inconsistent capability and malformed choices', async () => {
  for (const invalid of [
    { type: 'ai', capability: 'other' },
    { capability: 'timer.delay' },
    { capability: 'tool.count' },
    { capability: 'verify.review' },
    { capability: 'web.search' },
    { type: 'ai', capability: 'human.choose' },
    { type: 'ai', capability: 'ai.compose', kind: 'user' },
    { type: 'decision', capability: 'human.choose', choices: ['a', 'a'] },
    { type: 'decision', capability: 'human.choose', choices: ['a', ' '] },
    { type: 'decision', capability: 'human.choose', choices: ['a', 'b', 'c', 'd'] },
  ]) {
    assert.throws(() => graph({ nodes: [{ ...node('写'), ...invalid }] }))
  }
})

test('06 versioned signoff, two clients, immutable outputs, stale run rejected', async (t) => {
  const f = await start(
    t,
    mock([node('写')], async (prompt, i) => ({ text: '【模拟】邀请第' + i + '版' })),
  )
  await confirm(f)
  const first = await f.wait(review)
  const old = sign(first)
  const run = f.service.store.call(first.nodes[0].current)
  await assert.rejects(
    f.ui.decide(first.id, decision(first.cards[0]), meta(first.revision)),
    /PREVIEW_REQUIRED/,
  )
  await f.ui.decide(first.id, decision(first.cards[0], false, '更短', ['n1']), meta(first.revision))
  const second = await f.wait(review)
  assert.throws(() => f.service.store.snapshot(run.packet, run.snapshot), /STALE_RUN/)
  assert.equal(second.nodes[0].outputs.length, 2)
  assert.equal(second.nodes[0].outputs[0].artifacts[0].text, '【模拟】邀请第1版')
  await assert.rejects(f.ui.decide(first.id, old, meta(first.revision)), /STALE_REVISION/)
  await assert.rejects(f.ui.decide(first.id, old, meta(second.revision)), /STALE_CARD/)
  for (const invalid of [
    [],
    old.command.previewed,
    [...old.command.previewed, ...sign(second).command.previewed],
  ]) {
    const changed = sign(second)
    changed.command.previewed = invalid
    await assert.rejects(f.ui.decide(first.id, changed, meta(second.revision)), /PREVIEW_REQUIRED/)
  }
  const request = sign(second)
  const m = meta(second.revision)
  const receipt = await f.ui.decide(second.id, request, m)
  assert.deepEqual(await f.ui.decide(second.id, request, m), receipt)
  const p = await f.read()
  assert.equal(p.stage, 'signed')
  assert.deepEqual(
    p.signed.map((s) => s.outputs.map((o) => o.version)),
    [[2]],
  )
  assert.equal(p.signed[0].outputs[0].runId, p.nodes[0].current)
})

test('07 signoff rejects partial, extra source and same path different bytes', () => {
  const list = ['left', 'right'].map((id) => ({
    nodeId: id,
    runId: id,
    version: 1,
    path: id,
    sha256: id,
  }))
  const read = (x) => x
  validatePreview(list, structuredClone(list), read)
  assert.throws(() => validatePreview(list, list.slice(0, 1), read), /PREVIEW_REQUIRED/)
  assert.throws(
    () => validatePreview(list, [...list, { ...list[0], nodeId: 'src' }], read),
    /PREVIEW_REQUIRED/,
  )
  const alias = list.map((o) => ({ ...o, path: 'same' }))
  assert.throws(() => validatePreview(alias, alias, read), /PATH_COLLISION/)
})

test('08 reject corrupted bytes on read and signoff', async (t) => {
  const f = await start(t, mock([node('写')]))
  await confirm(f)
  const p = await f.wait(review)
  const db = new DatabaseSync(join(f.dir, 'simulation.db'))
  db.prepare('UPDATE artifacts SET body=?').run('【模拟】替换')
  db.close()
  await assert.rejects(f.ui.decide(p.id, sign(p), meta(p.revision)), /INVALID_ARTIFACT/)
  assert.equal(f.service.store.progress.show(p.id).signed.length, 0)
})

test('09 distinct plan handles, keys, executions and inputs', async (t) => {
  const f = await start(
    t,
    mock([node('写')], async (_, i) => ({ text: '【模拟】' + i })),
  )
  await confirm(f)
  await f.wait(review)
  await confirm(f)
  const [a, b] = await f.ui.list()
  assert.notEqual(f.service.store.latest(a.id).key, f.service.store.latest(b.id).key)
  assert.notEqual(a.nodes[0].current, b.nodes[0].current)
  assert.notEqual(a.nodes[0].executions[0].call.id, b.nodes[0].executions[0].call.id)
  await assert.rejects(f.ui.decide(b.id, sign(a), meta(b.revision)), /STALE_CARD/)
  await f.ui.decide(a.id, sign(a), meta(a.revision))
  assert.equal((await f.ui.list()).find((p) => p.id === b.id).stage, 'active')
})

test('10 network/tool unavailability never synthesizes text', async (t) => {
  const f = await start(
    t,
    mock([node('写')], async () => {
      throw Error('HERMES_UNAVAILABLE')
    }),
  )
  const info = await f.post('info')
  assert.deepEqual(
    info.capabilities.filter((c) => c.available).map((c) => c.id),
    ['ai.compose', 'human.signoff', 'human.choose','verify.review'],
  )
  await confirm(f)
  const p = await f.wait((p) => p.nodes[0].phase === 'failed')
  assert.equal(p.nodes[0].blocker, 'HERMES_UNAVAILABLE')
  assert.deepEqual(
    p.cards.map((c) => c.kind),
    ['failure'],
  )
  assert.deepEqual(p.nodes[0].outputs, [])
})

test('11 approved v2 instruction and v3 rework are bound to the right packets', async (t) => {
  const calls = []
  const f = await start(
    t,
    mock([node('先选', [], '反馈', ['甲', '乙']), node('原文', [1])], async (prompt) => {
      calls.push(prompt)
      return { text: '【模拟】结果' + calls.length }
    }),
  )
  await confirm(f)
  const p = await f.read()
  await f.ui.propose(
    p.id,
    {
      actor: 'user',
      command: {
        type: 'propose',
        revision: p.revision,
        reason: '【模拟】调整',
        changes: [{ nodeId: 'n2', instruction: '使用新要求' }],
      },
    },
    meta(p.revision),
  )
  const pending = await f.read()
  await f.ui.decide(
    p.id,
    decision(pending.cards.find((c) => c.kind === 'change')),
    meta(pending.revision),
  )
  const changed = await f.read()
  await f.ui.decide(
    p.id,
    decision(
      changed.cards.find((c) => c.kind === 'decision'),
      true,
      '甲',
    ),
    meta(changed.revision),
  )
  const v2 = await f.wait(review)
  assert.match(calls[0], /使用新要求/)
  assert.equal(v2.nodes[1].outputs[0].version, 2)
  await f.ui.decide(p.id, decision(v2.cards[0], false, '请缩短', ['n2']), meta(v2.revision))
  const v3 = await f.wait(review)
  assert.equal(v3.nodes[1].outputs[1].version, 3)
  assert.match(calls[1], /请缩短/)
  assert.match(calls[1], /使用新要求/)
  assert.notEqual(v2.nodes[1].current, v3.nodes[1].current)
  assert.equal(calls.length, 2)
})

test('12 verified ready result reconciles after an interrupted host mirror without rerun', async (t) => {
  let calls = 0
  const model = mock([node('写')], async () => {
    calls++
    return { text: '【模拟】可恢复' }
  })
  const f = await start(t, model)
  const save = f.service.store.snapshot.bind(f.service.store)
  f.service.store.snapshot = (packet, s) => {
    if (s.state === 'ready') throw Error('【模拟】镜像中断')
    save(packet, s)
  }
  await confirm(f)
  const p = await f.wait((v) => v.needsReview)
  f.close()
  const g = await fixture(model, f.ui.source, f.dir)
  t.after(() => g.close())
  const after = await g.read()
  assert.equal(after.nodes[0].current, p.nodes[0].runId)
  assert.equal(after.nodes[0].outputs[0].artifacts[0].text, '【模拟】可恢复')
  assert.equal(calls, 1)
  assert.equal(
    g.service.store.progress.events(p.id).filter((e) => e.command.type === 'reconcile').length,
    1,
  )
})

test('13 concurrent decisions and duplicate policy targets retain identity', async (t) => {
  const latch = Promise.withResolvers()
  const f = await start(
    t,
    mock(
      [
        { ...node('写甲', [], '交付', null, 'material'), reusable: true },
        { ...node('写乙', [], '交付', null, 'material'), reusable: true },
        node('拍板', [], '反馈', ['甲']),
        node('汇总', [1, 2, 3]),
      ],
      () => latch.promise,
    ),
  )
  await confirm(f)
  const p = await f.read()
  assert.deepEqual(
    p.strategies.map((g) => [g.policy, g.targets.map((t) => t.id)]),
    [
      ['交付', ['n1', 'n2']],
      ['反馈', ['n3']],
    ],
  )
  const results = await Promise.allSettled(
    [1, 2].map(() => f.ui.decide(p.id, decision(p.cards[0], true, '甲'), meta(p.revision))),
  )
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  assert.equal((await f.read()).nodes[2].answer, '甲')
  latch.resolve({ text: '【模拟】汇总' })
  const after = await f.wait(review)
  assert.equal(after.nodes[3].executions[0].binding.inputs.length, 3)
  assert.deepEqual(
    after.cards[0].manifest.map((r) => r.nodeId),
    ['n4'],
  )
  await assert.rejects(
    f.ui.decide(p.id, decision(after.cards[0]), meta(after.revision)),
    /PREVIEW_REQUIRED/,
  )
})

test('14 altered approval never issues work', async (t) => {
  let called = 0
  const f = await start(
    t,
    mock([node('本人材料', [], '反馈', []), node('写', [1])], async () => {
      called++
      return { text: '【模拟】结果' }
    }),
  )
  await confirm(f)
  const p = await f.read()
  const db = new DatabaseSync(join(f.dir, 'simulation.db'))
  db.prepare('UPDATE drafts SET approval=?').run(JSON.stringify({ ...p.approval, approved: 'bad' }))
  db.close()
  await assert.rejects(
    f.ui.done(
      p.id,
      { actor: 'user', command: { type: 'done', nodeId: 'n1', version: 1, note: '【模拟】材料' } },
      meta(p.revision),
    ),
    /INVALID_APPROVAL/,
  )
  assert.equal(called, 0)
})

for (const reason of ['RECEIPT_PENDING', 'REVIEW_REQUIRED']) {
  test(`${reason} blocks dispatch and recovery approval across restart`, async (t) => {
    const lost = Promise.withResolvers()
    const pending = Promise.withResolvers()
    let calls = 0
    const model = mock([node('写')], () => {
      calls++
      return pending.promise
    })
    const f = await fixture(model)
    // Drop the delivery channel while the planner still owns a real running reservation.
    const run = f.service.run.bind(f.service)
    f.service.run = (...args) => Promise.race([run(...args), lost.promise])
    const checkBlocked = async (host) => {
      const p = await host.read()
      assert.equal(host.service.store.planBlocks().get(p.id), reason)
      assert.equal(p.needsReview, true)
      assert.deepEqual(p.dispatchable, [])
      assert.equal(p.cards.some((card) => card.kind === 'recovery'), false)
      const events = host.service.store.progress.events(p.id)
      assert.deepEqual(
        events.map((e) => e.command.type).filter((type) => ['dispatch', 'recover'].includes(type)),
        ['dispatch'],
      )
      assert.equal(calls, 1)
    }
    try {
      await confirm(f)
      assert.equal(calls, 1)
      lost.reject(Error(reason))
      await new Promise((resolve) => setImmediate(resolve))
      await checkBlocked(f)
    } finally {
      f.close()
    }
    const g = await fixture(model, f.ui.source, f.dir)
    t.after(() => g.close())
    pending.resolve({ text: '【模拟】迟到的回执' })
    await checkBlocked(g)
  })
}
