import { chromium } from '../../../dist/connect/browser/node_modules/playwright/index.mjs'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fixture, meta, sign, mock, v1Node } from './fixture.mjs'
import { purposeModel } from './purpose.mjs'
import { save, waitUntil, signedReady } from './candidate-fixture.mjs'
const browser = await chromium.launch({ channel: 'chrome' })
const run = async (name, model, fn) => {
  const row = {
    name,
    requests: [],
    errors: [],
    source: '【模拟】本机 HTTP、SQLite、正式桌面、Chrome 与模型桩',
    version: browser.version(),
  }
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.setDefaultTimeout(4000)
  const q = (s) => page.locator(s).first()
  const f = await fixture(model)
  const go = async () => {
    page.on('pageerror', (e) => row.errors.push(e.message))
    const res = await page.goto(f.url + '/#' + f.token)
    row.csp = res.headers()['content-security-policy']
    assert(row.csp.includes("script-src 'self';"))
    await q('#refresh').waitFor()
  }
  const submit = async (path, sel) => {
    const response = page.waitForResponse((r) => r.url() === f.url + '/api/' + path)
    await q(sel).click()
    const r = await response,
      request = r.request().postDataJSON(),
      body = await r.json()
    row.requests.push({ path, request, body, status: r.status() })
    assert.equal(r.status(), 200, JSON.stringify(body))
    return body
  }
  const shot = async (n) => page.screenshot({ path: join(process.env.HIVE_REPORT, name + '-' + n + '.png') })
  try {
    await fn({ f, page, q, row, go, submit, shot })
    assert.deepEqual(row.errors, [])
    row.completedAt = new Date().toISOString()
    console.log('PASS', name)
  } catch (e) {
    row.error = e.message
    row.visible = await q('#hive')
      .innerText()
      .catch(() => null)
    await shot('error')
    console.error('FAIL', name, e.stack?.slice(0, 650))
    process.exitCode = 1
  } finally {
    row.views = await f.ui.list()
    row.drafts = await f.ui.drafts()
    row.events = row.views.map((p) => f.service.store.progress.events(p.id))
    save(name, row)
    f.close()
    await page.close()
  }
}
try {
  const model = mock([v1Node('本人补充', [], '反馈', [], 'none'), v1Node('第一稿', [1])])
  let i = 0
  const plans = async (prompt, schema, ...args) => {
    const out = await model(prompt, schema, ...args)
    if (schema.properties.nodes) {
      out.value.name = '【模拟】第' + ++i + '项独立计划'
      if (i === 4) out.value.nodes = [v1Node('本人补充', [], '反馈', [], 'none'), v1Node('修改后的清单', [1])]
    }
    return out
  }
  await run('u01-u07-desktop', plans, async ({ f, page, q, row, go, submit, shot }) => {
    const ids = []
    for (let j = 0; j < 2; j++) {
      const d = await f.ui.plan('【模拟】计划' + j, {
        ...meta(),
        materials: [{ name: '【模拟】材料' + j, id: 'm' + j, content: '【模拟】材料' + j }],
      })
      await f.ui.confirm(d, meta())
      ids.push(d.id)
    }
    const original = await f.ui.list()
    await go()
    await q('.p-row-cell').waitFor()
    assert.equal(await page.locator('.p-row-cell').count(), 2)
    assert.equal(await page.locator('.portfolio-time .head').count(), 1)
    const layout = async () =>
      q('.portfolio').evaluate((chart) => {
        const w = chart.querySelector('.timewrap'),
          bounds = w.getBoundingClientRect(),
          today = chart.querySelector('.gridline.current').getBoundingClientRect()
        return {
          offset: w.scrollLeft,
          width: w.scrollWidth - w.clientWidth,
          today: today.left >= bounds.left && today.left <= bounds.right,
          rows: [...chart.querySelectorAll('.p-row-cell')].map((item, i) => {
            const left = item.getBoundingClientRect()
            const track = chart.querySelectorAll('.p-track')[i],
              right = track.getBoundingClientRect()
            return {
              id: item.dataset.rowPlan,
              track: track.dataset.rowPlan,
              text: item.innerText,
              diff: Math.abs(left.top - right.top),
            }
          }),
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        }
      })
    await delay(200)
    row.layout = await layout()
    assert(row.layout.rows.every((r) => r.id === r.track && r.diff < 2))
    assert(row.layout.today)
    await shot('home')
    await q('#create').click()
    assert.equal(await q('#createInput').inputValue(), '')
    await q('[data-a="createBack"]').click()
    assert.equal((await f.ui.drafts()).length, 0)
    const open = (id) => q('.p-row-cell[data-row-plan="' + id + '"]').click()
    await open(ids[0])
    await q('[data-a="toggleSwitcher"]').click()
    await q('.sw-create').click()
    assert.equal(await q('#createInput').inputValue(), '')
    assert.equal(await page.locator('[data-node-id]').count(), 0)
    await q('#createInput').fill('【模拟】独立第三项计划')
    await shot('new')
    const draft = await submit('plan', '#submitGoalBtn')
    assert.deepEqual(draft.materials, [])
    assert.equal(draft.executionCount, 0)
    await q('#refineInput').fill('把第一稿调整为新的清单')
    const updated = await submit('revise', '#reviseBtn')
    assert.equal(updated.revision, 2)
    assert.equal(updated.deliverables[0].title, '修改后的清单')
    assert.equal(updated.executionCount, 0)
    await q('[data-a="createBack"]').click()
    assert.deepEqual(await f.ui.list(), original)
    assert.deepEqual(await f.ui.drafts(), [updated])
    await page.reload()
    await q('[data-a="toggleSwitcher"]').click()
    await q('[data-a="openDraft"][data-draft-id="' + draft.id + '"]').click()
    await q('#confirm').waitFor()
    await shot('restored')
    await submit('confirm', '#confirm')
    await q('[data-card-kind="material"]').click()
    await q('#materialInput').fill('【模拟】仅第三项的输入')
    await q('#drawer [data-a="closeDrawer"]').click()
    await q('[data-a="toggleSwitcher"]').click()
    await q('[data-a="openPlan"][data-plan-id="' + ids[0] + '"]').click()
    await q('[data-card-kind="material"]').click()
    assert.equal(await q('#materialInput').inputValue(), '')
    await q('#drawer [data-a="closeDrawer"]').click()
    await q('[data-a="toggleSwitcher"]').click()
    await q('[data-a="openPlan"][data-plan-id="' + draft.id + '"]').click()
    await page.reload()
    await q('[data-card-kind="material"]').click()
    row.restored = await q('#materialInput').inputValue()
    assert.equal(row.restored, '【模拟】仅第三项的输入')
    await submit('done', '#submitMaterialBtn')
    const ready = await waitUntil(async () => {
      const p = (await f.ui.list()).find((p) => p.id === draft.id)
      return signedReady(p) && p
    })
    await f.ui.decide(draft.id, sign(ready), meta(ready.revision))
    assert.equal((await f.ui.list()).find((p) => p.id === draft.id).stage, 'signed')
    await q('.brand-btn').click()
    await page.setViewportSize({ width: 390, height: 844 })
    await page.reload()
    await q('.p-row-cell').waitFor()
    await delay(300)
    row.narrow = await layout()
    await shot('narrow')
    assert.equal(row.narrow.overflow, 0)
    assert(row.narrow.today)
    assert(row.narrow.rows.every((r) => r.id === r.track && r.diff < 2))
    await q('.portfolio .timewrap').hover()
    await page.mouse.wheel(row.narrow.offset > 100 ? -95 : 95, 0)
    await delay(280)
    row.moved = await layout()
    assert(Math.abs(row.moved.offset - row.narrow.offset) > 10)
    await q('#refresh').click()
    await delay(300)
    row.afterRefresh = await layout()
    assert(Math.abs(row.afterRefresh.offset - row.moved.offset) < 3)
    assert.equal(
      (await f.ui.list()).filter((p) => ids.includes(p.id)).every((p) => p.nodes[0].phase === 'waiting_user'),
      true,
    )
  })
  await run('d02-partial', purposeModel('parallel'), async ({ f, page, q, row, go, submit, shot }) => {
    const d = await f.ui.plan('【模拟】双稿局部打回', meta())
    await f.ui.confirm(d, meta())
    const before = await f.wait(signedReady)
    assert.deepEqual(
      before.cards[0].manifest.map((m) => m.nodeId),
      ['n2', 'n3'],
    )
    await go()
    await q('.p-row-cell').click()
    await q('[data-card-kind="signoff"]').click()
    await q('#drawer details:has(.reject-target) summary').click()
    const target = before.cards[0].targets[0]
    await q('#drawer .reject-target[value="' + target + '"]').check()
    await q('#rejectNoteInput').fill('【模拟】仅打回甲稿，保留乙稿')
    await shot('reject-one')
    await submit('decide', '#submitRejectBtn')
    const ready = await f.wait((p) => signedReady(p) && p.cards[0].id !== before.cards[0].id)
    row.original = before.cards[0]
    row.current = ready.cards[0]
    assert.deepEqual(
      ready.nodes.map((n) => n.runs.length),
      [1, 2, 1, 2, 1, 0],
    )
    assert.deepEqual(ready.cards[0].manifest[1], before.cards[0].manifest[1])
    await assert.rejects(f.ui.decide(d.id, sign(before), meta(ready.revision)), /STALE_CARD/)
    const missing = sign(ready)
    missing.command.previewed.pop()
    await assert.rejects(f.ui.decide(d.id, missing, meta(ready.revision)), /PREVIEW_REQUIRED/)
    const extra = sign(ready)
    extra.command.previewed.push(before.cards[0].manifest[0])
    await assert.rejects(f.ui.decide(d.id, extra, meta(ready.revision)), /PREVIEW_REQUIRED/)
    await page.reload()
    await q('[data-card-kind="signoff"]').click()
    const buttons = page.locator('#drawer .openFile')
    assert.equal(await buttons.count(), 2)
    for (let j = 0; j < 2; j++) {
      assert(await q('#submitSignoffBtn').isDisabled())
      await buttons.nth(j).click()
      await q('#previewDlg').waitFor()
      await shot('preview-' + j)
      await q('#previewDlg [data-a="closePreview"]').click()
    }
    await submit('decide', '#submitSignoffBtn')
    const final = await f.read()
    assert.equal(final.stage, 'signed')
    assert.deepEqual(final.signed[0].manifest, ready.cards[0].manifest)
  })
} finally {
  await browser.close()
}
