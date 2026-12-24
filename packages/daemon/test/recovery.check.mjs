import { DatabaseSync } from 'node:sqlite'
import { test as nodeTest } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fixture, meta, reviewedMock as mock, v1Node as node, retryMeta, decision, sign } from './fixture.mjs'
import { interrupt } from './restart.mjs'
const test = (name, fn) => nodeTest(name, { timeout: 30_000 }, fn)
const dest = 'dist/connect/r3-evidence'
mkdirSync(dest, { recursive: true })
const save = (file, value) =>
  writeFileSync(join(dest, file + '.json'), JSON.stringify(value, null, 2))

for (const point of ['gap', 'model'])
  test('恢复卡逐轮本人核实并在重启后防重 ' + point, async (t) => {
    const { dir, exits } = interrupt(point)
    const first = JSON.parse(readFileSync(join(dir, 'first.json'), 'utf8'))
    const calls = readFileSync(join(dir, 'calls.log'), 'utf8').trim().split('\n')
    assert.deepEqual(calls, point === 'gap' ? ['A'] : ['A', 'B'])
    const model = mock([node('写邀请')], async () => {
      calls.push('C')
      return { text: '【模拟】第三轮结果' }
    })
    let f = await fixture(model, undefined, dir)
    t.after(() => f.close())
    const before = await f.read()
    const { id, revision } = before
    const card = before.cards[0]
    assert.equal(before.needsReview, true)
    assert.equal(card.kind, 'recovery')
    assert.deepEqual(before.inbox.decisions, [card])
    const [a, b] = before.nodes[0].executions
    assert.equal(a.state, point === 'gap' ? 'running' : 'failed')
    assert.equal(b.snapshotAvailable, point !== 'gap')
    assert.equal(b.approvalCardId,first.before.cards[0].id)
    if(point==='model')assert.equal(a.retirement.approvalCardId,b.approvalCardId)
    else assert.equal(b.call,undefined)
    assert.equal(b.state, point === 'gap' ? undefined : 'running')
    assert.deepEqual(first.before.cards[0].recovery.runIds, [a.id])
    const ids = point === 'gap' ? [a.id, b.id] : [b.id]
    assert.deepEqual(card.recovery, {
      action: 'manual',
      oldRunId: ids[0],
      callId: point === 'gap' ? a.call.id : b.call.id,
      runIds: ids,
      stopSource: 'user',
    })
    const request = decision(card)
    const m = retryMeta(before)
    const rejected = []
    async function reject(req, opts, code) {
      await assert.rejects(f.ui.decide(id, req, opts), (e) => {
        rejected.push({ req, opts, error: e.message })
        return code.test(e.message)
      })
    }
    // The first approval committed before the forced exit. Fetch its original receipt, without another dispatch.
    const original = f.service.store.progress.events(id).find(e => e.requestId === 'user-' + first.approval.requestId)
    assert.deepEqual(await f.ui.decide(id, first.request, first.approval), {
      requestId: first.approval.requestId, planId: id, revision: original.revision, eventId: original.id,
    })
    assert.deepEqual(await f.read(), before)
    await reject(first.request, { ...m, ...meta(revision) }, /STALE_CARD/)
    await reject(request, { ...m, ...meta(revision - 1) }, /STALE_REVISION/)
    await reject(decision({ ...card, version: card.version + 1 }), m, /STALE_CARD/)
    for (const bad of [
      { confirmedStopped: false },
      { oldRunId: 'other' },
      { oldRunId: undefined },
      { stoppedRunIds: undefined },
      { stoppedRunIds: ids.slice(1) },
      { stoppedRunIds: [...ids, ids[0]] },
      { stoppedRunIds: [a.id, a.id] },
      { stoppedRunIds: ['unknown'] },
      ...(ids.length === 2 ? [{ stoppedRunIds: [b.id, a.id] }, { stoppedRunIds: [a.id] }] : []),
    ])
      await reject(request, { ...m, ...meta(revision), ...bad }, /STOP_CONFIRMATION_REQUIRED/)
    assert.deepEqual(await f.read(), before)
    const receipt = await f.ui.decide(id, request, m)
    const result = await f.wait((p) => p.cards.some((c) => c.kind === 'signoff'))
    assert.equal(result.nodes[0].runs.length, 3)
    const runs = result.nodes[0].executions
    const retired = runs.find((r) => r.id === ids[0])
    assert.deepEqual(retired.retirement, {
      stoppedRunIds: ids,
      nextRunId: runs[2].id,
      approvalCardId: card.id,
    })
    assert.equal(runs[2].state, 'ready')
    if (point === 'model') assert.deepEqual(runs[0].retirement.stoppedRunIds, [a.id])
    f.close()
    f = await fixture(model, undefined, dir)
    assert.deepEqual(await f.ui.decide(id, request, m), receipt)
    await reject(request, { ...m, ...meta(revision) }, /STALE_REVISION/)
    const reopened = await f.read()
    assert.deepEqual(reopened, result)
    assert.deepEqual(calls, point === 'gap' ? ['A', 'C'] : ['A', 'B', 'C'])
    save('retry-' + point, {
      source: f.ui.source,
      exits,
      first,
      before,
      rejected,
      request,
      m,
      receipt,
      reopened,
      calls,
    })
  })

test('无快照且无可核对旧调用，保持未决', async (t) => {
  const { dir } = interrupt('missing')
  const f = await fixture(mock([node('写邀请')]), undefined, dir)
  t.after(() => f.close())
  const p = await f.read()
  const card = p.cards[0]
  assert.equal(card.recovery, undefined)
  assert.match(card.recoveryError, /无法核对/)
  await assert.rejects(
    f.ui.decide(p.id, decision(card), {
      ...meta(p.revision),
      confirmedStopped: true,
      oldRunId: card.runId,
      stoppedRunIds: [card.runId],
    }),
    /REVIEW_REQUIRED/,
  )
  assert.deepEqual(await f.read(), p)
  save('retry-missing', p)
})

for (const variant of ['delivery', 'outcome', 'human-last'])
  test('人工终态 ' + variant, async (t) => {
    const mode = variant === 'outcome' ? 'outcome' : 'delivery'
    const nodes =
      variant === 'human-last'
        ? [node('写邀请'), node('本人确认日期', [1], '反馈', [])]
        : [node('本人补材料', [], '反馈', [])]
    let calls = 0
    const f = await fixture(
      mock(
        nodes,
        async () => {
          calls++
          return { text: '【模拟】成品' }
        },
        mode,
      ),
    )
    t.after(() => f.close())
    const draft = await f.ui.plan('【模拟】本人补材料', meta())
    if (variant === 'delivery') {
      // Hive v1 D03: 交付型计划无成品时必须在确认前拦截，执行次数为零，不进入运行态空签或事后重拟
      assert.equal(draft.validation.canConfirm, false)
      assert.equal(draft.executionCount, 0)
      await assert.rejects(f.ui.confirm(draft, meta()), /VALIDATION_REQUIRED/)
      assert.equal(calls, 0)
      assert.deepEqual(await f.ui.list(), [])
      assert.deepEqual(await f.post('drafts'), [draft])
      save('mode-' + variant, { source: f.ui.source, draft, calls })
      return
    }
    await f.ui.confirm(draft, meta())
    const p = await f.wait((p) => p.nodes.at(-1).phase === 'waiting_user')
    const task = p.nodes.at(-1)
    await f.ui.done(
      p.id,
      {
        actor: 'user',
        command: {
          type: 'done',
          nodeId: task.id,
          version: task.version,
          note: '【模拟】本人已核对',
        },
      },
      meta(p.revision),
    )
    const result = await f.read()
    assert.equal(result.mode, mode)
    assert.equal(result.signed.length, 0)
    assert.equal(calls, variant === 'human-last' ? 1 : 0)
    let next
    if (variant === 'human-last') {
      assert.deepEqual(
        result.cards[0].manifest.map((x) => x.nodeId),
        ['n1'],
      )
      await f.ui.decide(p.id, sign(result), meta(result.revision))
      next = await f.read()
      assert.equal(next.stage, 'signed')
    } else {
      assert.deepEqual(result.cards, [])
      assert.deepEqual(result.inbox.signoffs, [])
      assert.equal(result.stage, mode === 'delivery' ? 'redraft' : 'completed')
      const text = '【模拟】补生成成品步骤'
      await assert.rejects(f.ui.plan(text, { planId: p.id, ...meta(p.revision) }), /STALE_REVISION/)
      const options = { planId: p.id, ...meta(result.revision) }
      if (mode === 'delivery') {
        assert.match(result.feedback, /缺少交付物/)
        next = await f.ui.plan(text, options)
        assert.notEqual(next.id, p.id)
        assert.deepEqual(await f.ui.plan(text, options), next)
        assert.deepEqual(await f.post('drafts'), [next])
      } else await assert.rejects(f.ui.plan(text, options), /STALE_REVISION/)
      assert.deepEqual(await f.ui.list(), [result])
    }
    save('mode-' + variant, { source: f.ui.source, draft, result, next, calls })
  })

test('A 已退役、B 在规划库登记前中断，不能推断 B 已停', async (t) => {
  const { dir, exits } = interrupt('retired')
  let calls = 0
  const f = await fixture(
    mock([node('写邀请')], async () => {
      calls++
      return { text: '【模拟】不应派发' }
    }),
    undefined,
    dir,
  )
  t.after(() => f.close())
  const p = await f.read()
  const card = p.cards[0]
  const [a, b] = p.nodes[0].executions
  assert.equal(a.state, 'failed')
  assert.deepEqual(a.retirement.stoppedRunIds, [a.id])
  assert.equal(a.retirement.nextRunId, b.id)
  assert.equal(a.retirement.approvalCardId,b.approvalCardId)
  assert.equal(b.snapshotAvailable, false)
  assert.equal(card.runId, b.id)
  assert.equal(card.recovery, undefined)
  assert.match(card.recoveryError, /无法核对/)
  for (const ids of [[b.id], [a.id, b.id]])
    await assert.rejects(
      f.ui.decide(p.id, decision(card), {
        ...meta(p.revision),
        confirmedStopped: true,
        oldRunId: ids[0],
        stoppedRunIds: ids,
      }),
      /REVIEW_REQUIRED/,
    )
  assert.deepEqual(await f.read(), p)
  assert.equal(calls, 0)
  save('retry-retired', { source: f.ui.source, exits, p, calls })
})

test('编译核心同一 ID 的 redraft 独立对照，不替代宿主新计划', async (t) => {
  const { Progress } = await import('../../../dist/connect/app/core/src/progress/index.js')
  const core = new Progress(':memory:', { workspaceId: 'simulation', deviceId: 'local' })
  t.after(() => core.close())
  // 直接在编译核心构造 delivery + 仅本人步骤的历史事件流，对照原生 chief/redraft（宿主新计划已在确认前拦截无成品交付）
  const planId = 'core-redraft-demo'
  const created = core.apply(planId, 'create', {
    actor: 'chief',
    command: {
      type: 'create',
      plan: {
        id: planId,
        name: '【模拟】原计划',
        goal: '【模拟】原计划',
        success: '可预览',
        mode: 'delivery',
        nodes: [
          {
            id: 'n1',
            title: '本人补材料',
            kind: 'user',
            executor: 'user',
            capability: 'human.choose',
            instruction: '本人补材料',
            policy: '反馈',
            why: '需验证',
            gate: '本人审核',
            dependsOn: [],
            choices: [],
            status: 'planned',
          },
        ],
      },
    },
  })
  core.apply(planId, 'approve', decision(created.view.cards[0]))
  core.apply(planId, 'done-1', {
    actor: 'user',
    command: { type: 'done', nodeId: 'n1', version: 1, note: '【模拟】材料' },
  })
  const p = core.show(planId)
  const events = core.events(planId)
  const before = core.show(p.id)
  const plan = structuredClone(events[0].command.plan)
  delete plan.mode
  const { view: draft } = core.apply(p.id, 'replan', {
    actor: 'chief',
    command: { type: 'redraft', plan },
  })
  assert.equal(before.stage, 'redraft')
  assert.equal(draft.stage, 'draft')
  assert.equal(draft.mode, 'delivery')
  assert.deepEqual(draft.usage, before.usage)
  assert.equal(draft.nodes[0].version, 2)
  assert.equal(draft.nodes[0].answer, undefined)
  const { view: confirmed } = core.apply(p.id, 'confirm-new', decision(draft.cards[0]))
  assert.equal(confirmed.nodes[0].phase, 'waiting_user')
  assert.throws(
    () => core.apply(p.id, 'stale', { actor: 'user', command: events.at(-1).command }),
    /NOT_TODO/,
  )
  const redraft=(nodes)=>core.apply(p.id,crypto.randomUUID(),{actor:'chief',command:{type:'redraft',plan:{...plan,nodes}}}).view
  const v2={...events.at(-1).command,version:2}
  core.apply(p.id,'new-done',{actor:'user',command:v2})
  const removed=redraft([{...plan.nodes[0],id:'other'}])
  core.apply(p.id,'reject-draft',decision(removed.cards[0],false,'【模拟】保留原步骤'))
  const reuse=redraft(plan.nodes)
  assert.equal(reuse.nodes[0].version,3)
  assert.equal(reuse.nodes[0].answer,undefined)
  const again=core.apply(p.id,'reconfirm',decision(reuse.cards[0])).view
  assert.equal(again.nodes[0].phase,'waiting_user')
  for(const version of [1,2])assert.throws(()=>core.apply(p.id,'stale-'+version,{actor:'user',command:{...v2,version}}),/NOT_TODO/)
  const accepted=core.apply(p.id,'v3',{actor:'user',command:{...v2,version:3}}).view
  assert.equal(accepted.stage,'redraft')
  save('core-redraft', {removed,reuse,again,accepted,
    source: '【模拟】同一编译核心内存库事件对照，宿主使用不同 ID',
    before,
    draft,
    confirmed,
  })
})

test('旧恢复批准事件缺少逐轮核实凭据，重开仍冻结', async (t) => {
  const { dir } = interrupt('gap')
  const model = mock([node('写邀请')])
  const f = await fixture(model, undefined, dir)
  const p = await f.read()
  t.after(() => f.close())
  assert.throws(() => f.service.store.progress.apply(p.id, 'legacy', decision(p.cards[0])), /REVIEW_REQUIRED/)
  // Seed an actual incompatible historical event in this disposable copy. New core blocks such writes.
  const previous = f.service.store.progress.events(p.id).at(-1)
  const event = { ...previous, id: crypto.randomUUID(), requestId: 'legacy', revision: previous.revision + 1,
    ...decision(p.cards[0]), at: new Date().toISOString() }
  delete event.recoverySnapshots
  const sql = new DatabaseSync(join(dir,'events.db'))
  sql.prepare('INSERT INTO progress_events VALUES(?,?,?,?,?,?)').run(event.workspaceId,p.id,event.revision,event.id,event.requestId,JSON.stringify(event))
  sql.close()
  f.close()
  const g = await fixture(model, undefined, dir)
  t.after(() => g.close())
  const current = await g.read()
  assert.equal(current.isolated, true)
  assert.equal(current.readOnly, true)
  assert.deepEqual(current.dispatchable, [])
  assert.equal(g.service.store.progress.events(p.id).filter(e => e.command.type === 'dispatch').length, 2)
  save('legacy-recovery', current)
})

for(const fault of ['missing','wrong-card','broken','overlap','running'])
test('失去前序证明后禁用旧批准 '+fault,async t=>{
 const {damagePrefix}=await import('./history.mjs')
 const {dir}=interrupt('model')
 let calls=0
 const f=await fixture(mock([node('写邀请')],async()=>{calls++;return {text:'【模拟】不应派发'}}),undefined,dir)
 t.after(()=>f.close())
 const before=await f.read()
 const request=decision(before.cards[0])
 const opts=retryMeta(before)
 await damagePrefix(f,fault)
 const after=await f.read()
 assert.equal(after.cards[0].recovery,undefined)
 assert.match(after.cards[0].recoveryError,/无法核对/)
 await assert.rejects(f.ui.decide(before.id,request,opts),/REVIEW_REQUIRED/)
 assert.deepEqual(await f.read(),after)
 assert.equal(calls,0)
 save('prefix-'+fault,{source:f.ui.source,before,after,calls})
})
