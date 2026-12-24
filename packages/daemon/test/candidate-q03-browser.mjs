import { chromium } from '../../../dist/connect/browser/node_modules/playwright/index.mjs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { fixture, meta } from './fixture.mjs'
import { caseData, save, waitUntil, snapshot, signedReady } from './candidate-fixture.mjs'
const browser = await chromium.launch({ channel: 'chrome' })
try {
  for (const [name, opts] of [
    ['only-b', { different: true }],
    ['edit', { different: true, revision: true }],
    ['no-match', {}],
    ['unclear', {}],
  ]) {
    const { row, model } = caseData('核对硬性条件' + name, { ...opts, hard: true, oldResponse: true })
    if (name === 'unclear') row.goal = row.goal.replace('必须当天到账', '必须最快到账')
    const page = await browser.newPage({ viewport: { width: 1440, height: 940 } })
    page.setDefaultTimeout(5000)
    const q = (sel) => page.locator(sel).first()
    const shot = (label) =>
      page.screenshot({ path: join(process.env.HIVE_REPORT, name + '-' + label + '.png') })
    const f = await fixture(model, row.source)
    try {
      const pm = { ...meta(), materials: row.materials }
      row.requests.push(['plan', row.goal, pm])
      row.draft = await f.ui.plan(row.goal, pm)
      const entry = await page.goto(f.url + '/#' + f.token)
      row.csp = entry.headers()['content-security-policy']
      assert(row.csp.includes("script-src 'self';"))
      await q('[data-a="toggleSwitcher"]').click()
      await q('[data-a="openDraft"][data-draft-id="' + row.draft.id + '"]').click()
      await q('#refineInput').waitFor()
      if (opts.revision) {
        await q('#refineInput').fill(row.feedback)
        const response = page.waitForResponse((r) => r.url() === f.url + '/api/revise')
        await q('#reviseBtn').click()
        const r = await response
        row.requests.push(['revise', r.request().postDataJSON()])
        assert.equal(r.status(), 200)
        row.draft = await r.json()
      }
      const d = row.draft
      const text = async () =>
        q('#hive').evaluate(
          (e) =>
            e.shadowRoot.innerText ??
            e.shadowRoot.querySelector('main')?.innerText ??
            e.shadowRoot.textContent,
        )
      await q('#confirm').waitFor()
      await page.waitForTimeout(150)
      row.beforeExpand = await text()
      await q('details summary:has-text("确认前校验详情")').click()
      row.draftText = await text()
      assert(row.draftText.includes(d.validation.message))
      await shot('draft')
      if (name === 'unclear') {
        assert.equal(d.validation.errorCode, 'HARD_CONSTRAINT_REQUIRED')
        assert(await q('#confirm').isDisabled())
        assert.equal(f.service.store.progress.events(d.id).length, 0)
      } else {
        assert.equal(d.hardConstraints[0].value, 0)
        assert.equal(d.hardConstraints[0].label, '必须当天到账')
        const pending = page.waitForResponse((r) => r.url() === f.url + '/api/confirm')
        await q('#confirm').click()
        const res = await pending
        row.requests.push(['confirm', res.request().postDataJSON()])
        assert.equal(res.status(), 200)
        assert.deepEqual(res.request().postDataJSON().draft, d)
        const current = await waitUntil(async () => {
          const p = await f.read()
          return p.nodes[1].decisionRecord && (name === 'no-match' || signedReady(p)) && p
        })
        await page.reload()
        await q('[data-a="node"][data-node-id="n2"]').click()
        await q('#drawer').waitFor()
        row.nodeText = await q('#drawer').innerText()
        await shot('result')
        if (name === 'no-match') {
          assert.equal(current.nodes[2].runs.length, 0)
          assert.equal(current.nodes[1].decisionRecord.outcome, 'gap_blocked')
          assert.match(row.nodeText, /均不满足|没有候选满足/)
        } else {
          assert.equal(current.nodes[1].decisionRecord.selectedOptionId, 'B')
          assert.equal(current.nodes[2].runs.length, 1)
          assert.match(row.nodeText, /工具B/)
          await q('#drawer [data-a="closeDrawer"]').click()
          await q('[data-card-kind="signoff"]').click()
          await q('#drawer .openFile').click()
          await q('#previewDlg [data-a="closePreview"]').click()
          const p = page.waitForResponse((r) => r.url() === f.url + '/api/decide')
          await q('#submitSignoffBtn').click()
          const signoff = await p
          row.requests.push(['decide', signoff.request().postDataJSON()])
          assert.equal(signoff.status(), 200)
          assert.equal((await f.read()).stage, 'signed')
        }
      }
      row.completedAt = new Date().toISOString()
      console.log('PASS', name)
    } catch (e) {
      row.error = e.message
      await shot('error')
      console.error('FAIL', name, e.stack?.slice(0, 560))
      process.exitCode = 1
    } finally {
      if (row.draft) await snapshot(f, row)
      save('q03-browser-' + name, row)
      f.close()
      await page.close()
    }
  }
} finally {
  await browser.close()
}
