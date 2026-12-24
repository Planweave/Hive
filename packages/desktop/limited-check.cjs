const { chromium } = require('playwright')
const fs = require('node:fs')
const assert = require('node:assert/strict')
const { randomUUID, createHash } = require('node:crypto')
const root = process.argv[3] || '/tmp/hive-r3-offline.xinpgcgY'
const dest = process.argv[2] || 'limited/after'
fs.mkdirSync(dest, { recursive: true })
// Use the frozen review's exact scenario. Only expose the local read model,
// plus the event-backed v2 host fields missing from the original probe.
async function scenario() {
  const { Progress } = await import(root + '/out/src/progress/index.js')
  const { planner, toProgress } = await import(
    root + '/packages/adapters/planner/planner.ts'
  )
  const progress = new Progress(':memory:', {
    workspaceId: 'mock',
    deviceId: 'test',
  })
  const name = '【模拟】原轮核回后返工再中断'
  const raw = {
    name,
    goal: name,
    mode: 'delivery',
    success: '本人签收',
    minutes: 1,
    limitation: '',
    nodes: [
      {
        title: name,
        instruction: '撰写成品',
        policy: '反馈',
        why: '本人核实',
        gate: '核对',
        capability: 'ai.compose',
        purpose: 'deliverable',
        modelTier: 'cheap',
        choices: [],
        seconds: 0,
        minutes: 1,
        depends: [],
      },
    ],
  }
  const started = Promise.withResolvers(),
    finish = Promise.withResolvers()
  let calls = 0
  const model = async (_, schema) => {
    if (schema.properties.nodes) return { value: raw }
    if (++calls === 2) {
      started.resolve()
      await finish.promise
    }
    return { value: { text: '【模拟】邀请' } }
  }
  const p = planner(model, [], { file: ':memory:', progress })
  const draft = await p.plan(name),
    approval = p.confirm(draft),
    id = draft.id,
    nodeId = 'n1'
  const view = () => progress.show(id)
  const send = (actor, command) =>
    progress.apply(id, randomUUID(), { actor, command })
  const dispatch = () => {
    send('system', { type: 'dispatch', nodeId, revision: view().revision })
    return progress.packet(id, nodeId)
  }
  send('chief', { type: 'create', plan: toProgress(draft) })
  const g = view().cards[0]
  send('user', {
    type: 'decide',
    cardId: g.id,
    version: g.version,
    approve: true,
  })
  const a = dispatch(),
    ready = await p.execute(a, {})
  send('system', { type: 'recover' })
  const verified = p.recover(a, approval, ready)
  send('system', {
    type: 'reconcile',
    nodeId,
    runId: a.runId,
    version: a.version,
    reason: '核对原轮',
    result: {
      summary: '【模拟】原稿',
      artifacts: [{ path: 'a.txt', sha256: verified.artifact.sha256 }],
    },
  })
  send('system', {
    type: 'verify',
    nodeId,
    runId: a.runId,
    ok: false,
    reason: '返工',
  })
  const b = dispatch(),
    pending = p.execute(b, {}).catch((e) => e.message)
  await started.promise
  send('system', { type: 'recover' })
  const plan = view(),
    node = plan.nodes[0],
    card = plan.cards[0]
  const events = progress.events(id)
  const [reconcile, verify] = events.filter((e) =>
    ['reconcile', 'verify'].includes(e.command.type),
  )
  const digest = verified.artifact.sha256
  assert.equal(reconcile.command.runId, a.runId)
  assert.equal(verify.command.runId, a.runId)
  assert.equal(verify.command.ok, false)
  assert.equal(reconcile.command.result.artifacts[0].sha256, digest)
  assert.equal(
    createHash('sha256').update(verified.artifact.text).digest('hex'),
    digest,
  )
  node.executions = node.runs.map((run) => {
    const s = p.snapshot(run.id)
    return {
      ...run,
      state: s.state,
      call: { id: s.call.id },
      approvalCardId: s.approvalCardId,
      snapshotAvailable: true,
    }
  })
  const x = node.executions[0]
  x.artifact = { sha256: ready.artifact.sha256 }
  x.reconciliation = {
    eventId: reconcile.id,
    runId: reconcile.command.runId,
    version: reconcile.command.version,
    callId: ready.call.id,
    sha256: digest,
    verifyEventId: verify.id,
    ok: verify.command.ok,
  }
  card.recovery = { ...p.reviewInterrupted(nodeId), stopSource: 'user' }
  assert.deepEqual(card.recovery.runIds, [b.runId])
  finish.resolve()
  const late = await pending
  p.close()
  progress.close()
  fs.writeFileSync(
    dest + '/sample.json',
    JSON.stringify({ plan, late }, null, 2),
  )
  return plan
}
;(async () => {
  const plan = process.argv[4]
    ? JSON.parse(fs.readFileSync(process.argv[4])).plan
    : await scenario()
  const browser = await chromium.launch({ channel: 'chrome' })
  try {
    const page = await browser.newPage({
      viewport: { width: 1340, height: 960 },
    })
    page.setDefaultTimeout(4000)
    await page.addInitScript((plan) => {
      window.calls = []
      window.hiveService = {
        source: '【模拟】核回后返工 · 离线核心与规划器，宿主协议桩',
        list: async () => [plan],
        decide: async (id, req, meta) => {
          calls.push({ id, req, meta })
          await new Promise((r) => (window.release = r))
          throw Error('【模拟】请求未落库')
        },
      }
    }, plan)
    await page.goto('http://127.0.0.1:5185/')
    const q = (s) => page.locator(s)
    const open = () => q('.review').click()
    await open()
    const data = await page.evaluate(async (plan) => {
      const { reviewCard, toTimeline } = await import('./projection.js')
      const range = (p) => reviewCard(toTimeline(p), p.cards[0]).runIds
      const result = {
        planner: plan.cards[0].recovery.runIds,
        desktop: range(plan),
      }
      const cases = {
        missingEvent: (x) => delete x.reconciliation.eventId,
        missingCall: (x) => delete x.call,
        missingSuccessor: (_, n) => delete n.executions[1].approvalCardId,
        missingCurrent: (_, n) => n.executions.pop(),
        missingItem: (_, n, c) => c.recovery.runIds.pop(),
        duplicateOutput: (_, n) => n.outputs.push(n.outputs[0]),
        wrongOutputVersion: (_, n) => n.outputs[0].version++,
        noProof: (x) => delete x.reconciliation,
        noSnapshot: (x) => (x.snapshotAvailable = false),
        unresolved: (x) => (x.state = 'running'),
        wrongDigest: (x) => (x.artifact.sha256 = 'b'.repeat(64)),
        wrongCall: (x) => (x.reconciliation.callId = 'unknown'),
        wrongVersion: (x) => x.reconciliation.version++,
        wrongRun: (x) => (x.reconciliation.runId = 'elsewhere'),
        wrongApproval: (x) => (x.approvalCardId = 'unknown'),
        noVerify: (x) => delete x.reconciliation.verifyEventId,
        reusedEvent: (x) =>
          (x.reconciliation.verifyEventId = x.reconciliation.eventId),
        passed: (x) => (x.reconciliation.ok = true),
        noOutput: (_, n) => (n.outputs = []),
        wrongCheck: (_, n) => (n.outputs[0].check.ok = true),
        outputDigest: (_, n) =>
          (n.outputs[0].artifacts[0].sha256 = '0'.repeat(64)),
        wrongCard: (_, n, c) => (c.runId = n.runs[0].id),
        wrongScope: (_, n, c) => c.recovery.runIds.unshift(n.runs[0].id),
        reversed: (_, n, c) => c.recovery.runIds.push(n.runs[0].id),
      }
      result.negative = {}
      for (const [key, mutate] of Object.entries(cases)) {
        const p = structuredClone(plan),
          n = p.nodes[0]
        mutate(n.executions[0], n, p.cards[0])
        result.negative[key] = range(p)
      }
      return result
    }, plan)
    data.checkboxes = await q('aside input').count()
    data.disabled = await q('.retry').isDisabled()
    const shot = (s) => page.screenshot({ path: dest + '/' + s + '.png' })
    await shot('scope')
    if (data.checkboxes === 1) {
      assert(
        await q('aside label').filter({ hasText: data.planner[0] }).isVisible(),
      )
      await q('aside input').check()
      await shot('confirmed')
      await q('#refresh').click()
      await open()
      assert(!(await q('aside input').isChecked()))
      assert(await q('.retry').isDisabled())
      assert.equal(await page.evaluate(() => calls.length), 0)
      await q('aside input').check()
      await q('.retry').evaluate((b) => {
        b.click()
        b.click()
      })
      await page.waitForFunction(() => !!window.release)
      const calls = await page.evaluate(() => {
        release()
        return window.calls
      })
      assert.equal(calls.length, 1)
      assert.deepEqual(calls[0].meta.stoppedRunIds, data.planner)
      assert.equal(calls[0].req.command.cardId, plan.cards[0].id)
      data.submissions = calls.length
    }
    const read = (mode) =>
      JSON.parse(
        fs.readFileSync(
          '../../../hive-connect/dist/connect/r2-evidence/retry-' +
            mode +
            '.json',
        ),
      )
    data.saved = {}
    for (const mode of [
      'gap',
      'model',
      'retired',
      'missing',
      'reverse',
      'omit',
    ]) {
      const record = read(['reverse', 'omit'].includes(mode) ? 'gap' : mode)
      const p = record.before ?? record.p ?? record
      if (mode === 'reverse') p.cards[0].recovery.runIds.reverse()
      if (mode === 'omit') p.cards[0].recovery.runIds.pop()
      const actual = await page.evaluate(async (p) => {
        const { toTimeline, reviewCard } = await import('./projection.js')
        const view = toTimeline(p)
        return reviewCard(view, view.cards[0]).runIds
      }, p)
      const ids = p.nodes[0].runs.map((r) => r.id)
      assert.deepEqual(
        actual,
        mode === 'gap' ? ids : mode === 'model' ? ids.slice(-1) : [],
      )
      data.saved[mode] = actual
    }
    fs.writeFileSync(dest + '/result.json', JSON.stringify(data, null, 2))
    console.log(data)
    assert.deepEqual(data.desktop, data.planner)
    assert(data.disabled)
    assert.equal(data.checkboxes, 1)
    for (const [key, ids] of Object.entries(data.negative))
      assert.deepEqual(ids, [], key)
  } finally {
    await browser.close()
  }
})()
