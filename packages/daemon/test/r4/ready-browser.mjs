import { chromium } from '../../../../dist/connect/browser/node_modules/playwright/index.mjs'
import { fixture, mock, node, decision, meta, retryMeta } from '../fixture.mjs'
import { interrupted } from './scenarios.mjs'
import { mkdirSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
const dir = interrupted()
const dest = 'evidence/ready'
mkdirSync(dest, { recursive: true })
const browser = await chromium.launch({ channel: 'chrome' })
const page = await browser.newPage({ viewport: { width: 1340, height: 940 } })
page.setDefaultTimeout(4500)
const errors = []
page.on('pageerror', (e) => errors.push(e.message))
let calls = 0
const model = mock([node('写稿')], async () => {
  calls++
  return { text: '【模拟】第二稿经核对后重试' }
})
const source = '【模拟】模型桩及失败门禁 · 本机 HTTP · 核回 A 后 B 中断'
let f = await fixture(model, source, dir)
const q = (s) => page.locator(s)
const wait = (text) => q('[role=status]').filter({ hasText: text }).waitFor()
const shot = (name) => page.screenshot({ path: dest + '/' + name + '.png' })
const open = async () => {
  await page.goto(f.url + '/#' + f.token)
  await wait('已读取')
}
const reload = async () => {
  await page.reload()
  await wait('已读取')
}
const show = async () => {
  await q('.review').click()
  await q('.retry').waitFor()
}
const boxes = q('aside input[type=checkbox]')
try {
  const before = await f.read()
  const [a, b] = before.nodes[0].executions
  const planner = f.service.planning
    .open(f.service.store.latest(before.id).key)
    .reviewInterrupted('n1')
  await open()
  await show()
  await shot('pending')
  if (process.argv.includes('--before')) {
    assert.deepEqual(planner.runIds, [b.id])
    assert.equal(await boxes.count(), 0)
    console.log('BEFORE', before.cards[0].recoveryError)
  } else {
    const r = before.cards[0].recovery
    assert.deepEqual(r.runIds, [b.id])
    assert.deepEqual(r, { ...planner, stopSource: 'user' })
    assert.equal(a.reconciliation.sha256, a.artifact.sha256)
    assert.equal(a.retirement, undefined)
    assert.equal(a.approvalCardId, b.approvalCardId)
    assert.equal(before.nodes[0].outputs[0].check.ok, false)
    const assertOnlyB = async () => {
      assert.equal(await boxes.count(), 1)
      assert((await boxes.locator('..').innerText()).includes(b.id))
      assert(!(await boxes.isChecked()))
      assert(await q('.retry').isDisabled())
    }
    await assertOnlyB()
    const request = decision(before.cards[0])
    await assert.rejects(
      f.ui.decide(before.id, request, meta(before.revision)),
      /STOP_CONFIRMATION_REQUIRED/,
    )
    await assert.rejects(
      f.ui.decide(before.id, request, { ...retryMeta(before), stoppedRunIds: [a.id, b.id] }),
      /STOP_CONFIRMATION_REQUIRED/,
    )
    await boxes.check()
    await reload()
    await show()
    await assertOnlyB()
    await shot('refreshed')
    // Fault injection is confined to browser responses in these two negative controls.
    for (const fault of ['missing', 'wrong-call']) {
      await page.route('**/api/list', async (route) => {
        const response = await route.fetch()
        const json = await response.json()
        const prev = json[0].nodes[0].executions[0]
        if (fault === 'missing') delete prev.reconciliation
        else prev.reconciliation.callId = b.call.id
        await route.fulfill({ response, json })
      })
      await reload()
      await show()
      assert.equal(await boxes.count(), 0)
      assert(await q('.retry').isDisabled())
      await shot('injected-' + fault)
      await page.unroute('**/api/list')
    }
    assert.deepEqual(await f.read(), before)
    assert.equal(calls, 0)
    await reload()
    await show()
    await assertOnlyB()
    await boxes.check()
    await shot('checked')
    const res = page.waitForResponse((x) => x.url().endsWith('/api/decide'))
    await q('.retry').click()
    const response = await res
    const sent = response.request().postDataJSON()
    assert.deepEqual(sent.meta.stoppedRunIds, [b.id])
    assert.equal(sent.meta.oldRunId, b.id)
    const receipt = await response.json()
    await wait('已核对')
    const result = await f.wait((p) => p.cards.some((c) => c.kind === 'signoff'))
    const runs = result.nodes[0].executions
    assert.equal(runs.length, 3)
    assert.equal(runs[0].retirement, undefined)
    assert.deepEqual(runs[1].retirement.stoppedRunIds, [b.id])
    assert.equal(runs[1].retirement.nextRunId, runs[2].id)
    assert.equal(calls, 1)
    f.close()
    f = await fixture(model, source, dir)
    await open()
    await shot('reopened')
    assert.deepEqual(await f.ui.decide(sent.planId, sent.request, sent.meta), receipt)
    await assert.rejects(
      f.ui.decide(sent.planId, sent.request, retryMeta(before)),
      /STALE_REVISION/,
    )
    assert.deepEqual(await f.read(), result)
    assert.equal(calls, 1)
    assert.deepEqual(errors, [])
    const events = f.service.store.progress.events(before.id)
    assert.equal(events.filter((e) => e.command.type === 'dispatch').length, 3)
    assert.equal(
      events.filter((e) => e.command.type === 'decide' && e.command.cardId === before.cards[0].id)
        .length,
      1,
    )
    writeFileSync(
      dest + '/http.json',
      JSON.stringify(
        { source, events, planner, before, sent, receipt, result, postApprovalCalls: calls },
        null,
        2,
      ),
    )
    console.log(
      'PASS Chrome A ready v1, B only v2, refresh, missing + wrong call blocked, one retry after approval, duplicate and restart',
    )
  }
} finally {
  f.close()
  await browser.close()
}
