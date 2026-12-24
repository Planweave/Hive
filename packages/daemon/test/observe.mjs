import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { chromium } from '../../../dist/connect/browser/node_modules/playwright/index.mjs'
import { fixture, meta, mock, node } from './fixture.mjs'
import {damagePrefix} from './history.mjs'
import { interrupt } from './restart.mjs'

const dest = 'dist/connect/r3-evidence'
mkdirSync(dest, { recursive: true })
const browser = await chromium.launch({ channel: 'chrome' })
const page = await browser.newPage({ viewport: { width: 1340, height: 930 } })
page.setDefaultTimeout(4500)
const q = (selector) => page.locator(selector)
const wait = (text) => q('[role=status]').filter({ hasText: text }).waitFor()
const capture = (name) => page.screenshot({ path: dest + '/' + name + '.png' })
const save = (name, data) =>
  writeFileSync(dest + '/chrome-' + name + '.json', JSON.stringify(data, null, 2))
const errors = []
page.on('pageerror', (e) => errors.push(e.message))
async function open(f) {
  await page.goto('about:blank')
  await page.goto(f.url + '/#' + f.token)
  await wait('已读取')
}
async function recovery(point) {
  const { dir, exits } = interrupt(point==='broken'?'model':point)
  let calls = 0
  const f = await fixture(
    mock([node('写邀请')], async () => {
      calls++
      return { text: '【模拟】恢复后生成' }
    }),
    undefined,
    dir,
  )
  try {
    if(point==='broken')await damagePrefix(f,point)
    const before = await f.read()
    const { recovery } = before.cards[0]
    await open(f)
    await q('.review').click()
    const checks = q('aside input[type=checkbox]')
    const retry = q('.retry')
    await retry.waitFor()
    const expected = point === 'gap' ? 2 : point === 'model' ? 1 : 0
    assert.equal(await checks.count(), expected)
    assert(await retry.isDisabled())
    const copy = await q('aside').innerText()
    if (expected) assert.match(copy, /系统无法确认旧执行是否停止/)
    else assert.match(copy, /无法核对/)
    await capture(point + '-pending')
    for (let i = 0; i < expected; i++) {
      assert((await checks.nth(i).locator('..').innerText()).includes(recovery.runIds[i]))
      assert(!(await checks.nth(i).isChecked()))
      await checks.nth(i).check()
      assert.equal(await retry.isDisabled(), i + 1 !== expected)
      if (expected === 2 && !i) await capture(point + '-partial')
    }
    assert.equal(calls, 0)
    let request
    if (expected) {
      const sent = page.waitForRequest((r) => r.url().endsWith('/api/decide'))
      await retry.click()
      request = (await sent).postDataJSON()
      assert.deepEqual(request.meta.stoppedRunIds, recovery.runIds)
      assert.equal(request.meta.oldRunId, recovery.oldRunId)
      assert.equal(request.meta.confirmedStopped, true)
      await wait('已核对')
      await page.reload()
      await wait('已读取')
      assert.equal(calls, 1)
      await capture(point + '-result')
    }
    const after = await f.read()
    if (expected) assert.equal(after.cards[0].kind, 'signoff')
    else assert.deepEqual(before, after)
    save(point, { source: f.ui.source, exits, before, copy, request, after, calls })
    console.log('PASS Chrome', point, expected, 'checks,', calls, 'new calls')
  } finally {
    f.close()
  }
}
async function terminal(mode) {
  const f = await fixture(mock([node('本人补材料', [], '反馈', [])], undefined, mode))
  try {
    const draft = await f.ui.plan('【模拟】本人补材料', meta())
    await f.ui.confirm(draft, meta())
    await open(f)
    await q('.review').click()
    await q('aside textarea').fill('【模拟】本人已完成')
    await q('.approve').click()
    await wait('已核对')
    const after = await f.read()
    const text = await q('main article').innerText()
    assert.deepEqual(after.cards, [])
    assert.equal(await q('.review').count(), 0)
    await capture(mode)
    let next
    if (mode === 'delivery') {
      assert.equal(after.stage, 'redraft')
      assert(text.includes(after.feedback))
      await page.getByRole('button', { name: '重新规划' }).click()
      const input = await q('#input').inputValue()
      assert(input.includes(after.feedback))
      assert(input.includes(after.goal))
      assert(input.includes(after.success))
      assert(input.includes(after.nodes[0].answer))
      await q('#generate').click()
      await wait('草稿待确认')
      next = (await f.post('drafts'))[0]
      assert.notEqual(next.id, after.id)
      assert.deepEqual(await f.ui.list(), [after])
      assert.equal(next.sourceGoal, input)
      await capture('new-draft')
      await q('#confirm').click()
      await wait('已核对')
      const plans = await f.ui.list()
      const confirmed = plans.find((p) => p.id === next.id)
      assert.deepEqual(
        plans.find((p) => p.id === after.id),
        after,
      )
      assert.equal(confirmed.stage, 'active')
      assert.equal(confirmed.nodes[0].phase, 'waiting_user')
      assert.equal(confirmed.nodes[0].answer, undefined)
      assert.notEqual(confirmed.approval.planId, after.approval.planId)
      save('redraft-confirmed', { source: f.ui.source, input, next, plans })
      await capture('new-confirmed')
    } else {
      assert.equal(after.stage, 'completed')
      assert.match(text, /已完成，无需签收/)
    }
    save(mode, { source: f.ui.source, after, text, next })
    console.log('PASS Chrome', mode, after.stage)
  } finally {
    f.close()
  }
}
try {
  for (const point of ['gap', 'model', 'missing', 'retired','broken']) await recovery(point)
  for (const mode of ['delivery', 'outcome']) await terminal(mode)
  assert.deepEqual(errors, [])
} catch (e) {
  console.error(errors, await q('body').innerText())
  await capture('observe-error')
  throw e
} finally {
  await browser.close()
}
