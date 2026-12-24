// The older unretired execution must never be excluded by the ready-result exception.
import { chromium } from '../../../../dist/connect/browser/node_modules/playwright/index.mjs'
import { fixture, mock, node, decision, retryMeta } from '../fixture.mjs'
import { interrupt } from '../restart.mjs'
import { mkdirSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
const dest = 'evidence/pending'
mkdirSync(dest, { recursive: true })
const browser = await chromium.launch({ channel: 'chrome' })
try {
  const page = await browser.newPage({ viewport: { width: 1340, height: 940 } })
  page.setDefaultTimeout(4500)
  for (const point of ['gap', 'model', 'retired']) {
    const { dir, exits } = interrupt(point)
    let calls = 0
    const f = await fixture(
      mock([node('成稿')], async () => {
        calls++
        return { text: '【模拟】不得执行' }
      }),
      undefined,
      dir,
    )
    try {
      const before = await f.read()
      const [a, b] = before.nodes[0].executions
      const expected = point === 'gap' ? [a.id, b.id] : point === 'model' ? [b.id] : []
      assert.deepEqual(before.cards[0].recovery?.runIds ?? [], expected)
      assert.equal(a.reconciliation, undefined)
      await page.goto(f.url + '/#' + f.token)
      await page.locator('[role=status]').filter({ hasText: '已读取' }).waitFor()
      await page.locator('.review').click()
      const checks = page.locator('aside input[type=checkbox]')
      assert.equal(await checks.count(), expected.length)
      for (const [i, id] of expected.entries())
        assert((await checks.nth(i).locator('..').innerText()).includes(id))
      if (point === 'gap') {
        await checks.last().check()
        await assert.rejects(
          f.ui.decide(before.id, decision(before.cards[0]), {
            ...retryMeta(before),
            stoppedRunIds: [b.id],
          }),
          /STOP_CONFIRMATION_REQUIRED/,
        )
      }
      assert(await page.locator('.retry').isDisabled())
      assert.equal(calls, 0)
      assert.deepEqual(await f.read(), before)
      await page.screenshot({ path: dest + '/' + point + '.png' })
      writeFileSync(
        dest + '/' + point + '.json',
        JSON.stringify({ source: f.ui.source, exits, before, calls }, null, 2),
      )
      console.log('PASS Chrome', point, 'pending rounds', expected.length, 'new calls', calls)
    } finally {
      f.close()
    }
  }
} finally {
  await browser.close()
}
