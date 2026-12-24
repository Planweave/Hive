const { chromium } = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const dest = process.argv[2] || 'evidence'
fs.mkdirSync(dest, { recursive: true })
const observations = JSON.parse(
  fs.readFileSync(
    process.argv[3] ||
      '../../../hive-connect/dist/connect/evidence/observations.json',
  ),
)
;(async () => {
  const browser = await chromium.launch({ channel: 'chrome' })
  try {
    const page = await browser.newPage({
      viewport: { width: 1340, height: 960 },
    })
    page.setDefaultTimeout(3000)
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    const q = (s) => page.locator(s)
    const click = (s) => q(s).click()
    const action = (name) =>
      page.getByRole('button', { name, exact: true }).click()
    const shot = (name) =>
      page.screenshot({ path: dest + '/mock-' + name + '.png' })
    const wait = (s) => q('[role=status]').filter({ hasText: s }).waitFor()
    await page.addInitScript(
      ({ empty, retries }) => {
        window.writes = []
        window.select = (index, mode) => {
          window.plans = [
            structuredClone(index === 'empty' ? empty : retries[index].before),
          ]
          window.p = plans[0]
          window.index = index
          if (index === 'empty') {
            if (mode) {
              p.stage = mode
              p.cards = []
              p.feedback = '计划缺少邀请函成品，请增加撰写步骤'
            }
            return
          }
          const c = p.cards[0],
            n = p.nodes[0]
          if (!mode) {
            delete c.recovery
            c.recoveryError = '没有完整的旧轮核对信息'
            return
          }
          for (const execution of n.executions)
            execution.snapshotAvailable = true
          if (mode === 'chain')
            n.executions[1] = { ...n.runs[1], snapshotAvailable: false }
          const ids = mode === 'chain' ? n.runs.map((r) => r.id) : [c.runId]
          c.recovery = {
            action: 'manual',
            stopSource: 'user',
            oldRunId: ids[0],
            callId: n.executions.find((x) => x.id === ids[0]).call.id,
            runIds: ids,
          }
        }
        select(0)
        window.hiveService = {
          source: '【模拟】中断与重新规划 · 观察样本和协议桩',
          async list() {
            if (window.down) throw Error('服务断开')
            return plans
          },
          async decide(id, { command }, meta) {
            writes.push({ id, command, meta })
            if (
              p.revision !== meta.revision ||
              p.cards[0].version !== command.version
            )
              throw Error('STALE_CARD')
            if (window.drop) {
              window.drop = false
              throw Error('请求超时')
            }
            const next = command.approve
              ? retries[index].after
              : {
                  ...p,
                  revision: p.revision + 1,
                  stage: 'cancelled',
                  cards: [],
                }
            if (window.hold) await new Promise((r) => (window.release = r))
            window.applyNext = () => {
              window.plans = [structuredClone(next)]
            }
            if (!window.stale) applyNext()
            return {
              planId: id,
              requestId: meta.requestId,
              revision: next.revision,
            }
          },
          async plan(text, meta) {
            writes.push({ text, meta })
            return {
              id: 'new',
              revision: 1,
              name: '【模拟】邀请函新计划',
              goal: text,
              success: '交付邀请函',
              nodes: [
                { id: 'write', title: '【模拟】撰写邀请函', status: 'planned' },
              ],
            }
          },
          async revise() {
            throw Error('不应修改旧草稿')
          },
          async confirm(draft, meta) {
            writes.push({ draft, meta })
            plans.push({ ...draft, stage: 'active', cards: [] })
            return {
              approved: 'mock',
              planId: draft.id,
              revision: draft.revision,
            }
          },
        }
      },
      { empty: observations.empty.plan, retries: observations.retries },
    )
    const load = async (i, mode) => {
      await page.evaluate(([i, m]) => select(i, m), [i, mode])
      await click('#refresh')
      await wait('已读取')
    }
    await page.goto('http://127.0.0.1:5185/')
    await wait('已读取')
    await click('.review')
    assert(await q('.retry').isDisabled())
    assert.match(await q('aside').innerText(), /没有完整/)
    await shot('no-chain')
    await action('暂不重试')
    await load(0, 'manual')
    await click('.review')
    await action('刷新并查看已有结果')
    await wait('已读取')
    assert.equal(await page.evaluate(() => writes.length), 0)
    await click('.review')
    await q('aside input').check()
    await page.evaluate(() => p.cards[0].version++)
    await click('.retry')
    await wait('版本冲突')
    await load(0, 'manual')
    await click('.review')
    assert(!(await q('aside input').isChecked()))
    await q('aside input').check()
    await page.evaluate(() => (window.drop = true))
    await click('.retry')
    await wait('请求结果未知')
    await page.evaluate(() => (window.hold = true))
    await q('.retry').evaluate((b) => {
      b.click()
      b.click()
    })
    await page.waitForFunction(() => !!window.release)
    await page.evaluate(() => {
      window.hold = false
      release()
    })
    await wait('已核对')
    const calls = await page.evaluate(() => writes)
    assert.equal(calls.length, 3)
    assert.deepEqual(calls[1], calls[2])
    await load(1, 'chain')
    await click('.review')
    const checks = q('aside input')
    assert.equal(await checks.count(), 2)
    await checks.last().check()
    assert(await q('.retry').isDisabled())
    await shot('recovery-partial')
    await checks.first().check()
    await shot('recovery-all')
    await page.evaluate(() => (window.stale = true))
    await click('.retry')
    await wait('回读未确认')
    const sent = await page.evaluate(() => writes.at(-1))
    assert.deepEqual(
      sent.meta.stoppedRunIds,
      observations.retries[1].before.nodes[0].runs.map((r) => r.id),
    )
    assert.equal(sent.meta.oldRunId, sent.meta.stoppedRunIds[0])
    assert.equal(sent.meta.confirmedStopped, true)
    await page.evaluate(() => (window.down = true))
    await click('#refresh')
    await wait('服务断开')
    await page.evaluate(() => {
      window.down = false
      window.stale = false
      applyNext()
    })
    await click('#refresh')
    await wait('已核对')
    assert.equal(await page.evaluate(() => writes.length), 4)
    await shot('recovery-result')
    await page.reload()
    await wait('已读取')
    await load(1, 'chain')
    await click('.review')
    await q('aside input').first().check()
    await click('#refresh')
    await wait('已读取')
    await click('.review')
    assert.equal(await q('aside input:checked').count(), 0)
    await page.evaluate(() => p.cards[0].recovery.runIds.pop())
    await click('#refresh')
    await click('.review')
    assert(await q('.retry').isDisabled())
    await action('取消整个计划')
    assert.equal(await page.evaluate(() => writes.length), 0)
    await action('确认取消整个计划')
    await wait('已核对')
    const cancel = await page.evaluate(() => writes.at(-1))
    assert.equal(cancel.command.approve, false)
    assert.deepEqual(Object.keys(cancel.meta).sort(), ['requestId', 'revision'])
    await page.reload()
    await wait('已读取')
    await load('empty')
    assert.equal(await q('.review').count(), 0)
    assert.match(await q('main article').innerText(), /清单为空/)
    await shot('empty-protected')
    await load('empty', 'completed')
    assert.match(await q('main article').innerText(), /已完成，无需签收/)
    assert.equal(await q('.review').count(), 0)
    await shot('completed')
    await load('empty', 'redraft')
    await shot('redraft')
    await click('.name')
    assert.match(await q('aside').innerText(), /【模拟】本人材料/)
    await page.keyboard.press('Escape')
    await action('重新规划')
    const text = await q('#input').inputValue()
    for (const value of [
      observations.empty.plan.goal,
      '本人材料',
      '缺少邀请函',
    ])
      assert(text.includes(value))
    assert.equal(await page.evaluate(() => writes.length), 0)
    await shot('redraft-input')
    await click('#generate')
    await wait('草稿待确认')
    const plan = await page.evaluate(() => writes)
    assert.equal(plan.length, 1)
    assert.equal(plan[0].meta.planId, observations.empty.plan.id)
    assert.equal(plan[0].meta.revision, observations.empty.plan.revision)
    await click('#confirm')
    await wait('已核对')
    assert.match(await q('h1').innerText(), /新计划/)
    await click('#back')
    assert.equal(await q('.row').count(), 2)
    assert.deepEqual(errors, [])
    console.log(
      'PASS missing/incomplete list, read-only refresh, defer, stale card, retry idempotency, double-click, two interruptions, ordered checks, stale and offline readback, cancellation, empty guard, completed, redraft with history',
    )
  } finally {
    await browser.close()
  }
})()
