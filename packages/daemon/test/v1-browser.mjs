// 【模拟】真实 Chrome、正式桌面、宿主 HTTP 与隔离 SQLite。只用模型桩及历史数据库副本。
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { chromium } from '../../../dist/connect/browser/node_modules/playwright/index.mjs'
import { fixture, meta, mock, node, v1Node, legacyCore2, rejectOrdinaryResearch } from './fixture.mjs'
import { interrupt } from './restart.mjs'
import { interrupted } from './r4/scenarios.mjs'

const out = process.env.HIVE_BROWSER_EVIDENCE || 'dist/v1-evidence/browser'
mkdirSync(out, { recursive: true })
const browser = await chromium.launch({ channel: 'chrome' })
const rows = []
const screenshot = async (page, name) => page.screenshot({ path: join(out, name + '.png') })
const choices = () => v1Node('选择方案', [], '反馈', ['工具A', '工具B'], 'none')
const normal = () =>
  mock([choices(), v1Node('撰写建议', [1])], async () => ({ text: '【模拟】真实预览正文' }))
async function scenario(name, setup, run) {
  const row = {
    name,
    at: new Date().toISOString(),
    source: '【模拟】模型桩，本机正式 HTTP、SQLite 与 Chrome',
    responses: [],
    external: [],
    errors: [],
  }
  rows.push(row)
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 } })
  page.setDefaultTimeout(4000)
  const q = (s) => page.locator(s).first()
  let f
  try {
    f = await setup()
    page.on('request', (req) => {
      if (!req.url().startsWith(f.url) && !req.url().startsWith('data:'))
        row.external.push(req.url().split('#')[0])
    })
    page.on('pageerror', (e) => row.errors.push(e.message))
    page.on('response', (r) => {
      if (r.url().includes('/api/'))
        row.responses.push({ route: new URL(r.url()).pathname, status: r.status() })
    })
    const res = await page.goto(f.url + '/#' + f.token)
    row.csp = res.headers()['content-security-policy']
    assert(row.csp.includes("script-src 'self';"))
    await q('#refresh').waitFor()
    const submit = async (method, selector) => {
      const pending = page.waitForResponse((r) => r.url() === f.url + '/api/' + method, { timeout: 4000 })
      await q(selector).click()
      const response = await pending
      const body = await response.json()
      assert.equal(response.status(), 200, JSON.stringify(body))
      return { request: response.request().postDataJSON(), body }
    }
    await run({ page, q, f, row, submit })
    assert.deepEqual(row.external, [])
    assert.deepEqual(row.errors, [])
    row.completedAt = new Date().toISOString()
    console.log('PASS', name)
  } catch (error) {
    row.error = error.message
    row.visible = await q('#hive')
      .innerText()
      .catch(() => null)
    await screenshot(page, name + '-failed')
    console.error('FAIL', name, error.message.slice(0, 280))
    process.exitCode = 1
  } finally {
    if (f) {
      row.plans = await f.ui.list()
      row.events = row.plans.map((p) => f.service.store.progress.events(p.id))
      f.close()
    }
    await page.close()
    writeFileSync(join(out, 'results.json'), JSON.stringify({ chrome: browser.version(), rows }, null, 2))
  }
}
const open = async (q, id) => q('.p-row-cell[data-row-plan="' + id + '"]').click()
const signoff = (p) => p.cards.some((c) => c.kind === 'signoff')
try {
  await scenario(
    '01-create-choice-sign',
    () => fixture(normal()),
    async ({ page, q, f, row, submit }) => {
      await q('#create').click()
      await q('#createInput').fill('【模拟】给我一份方案')
      const { body: d } = await submit('plan', '#submitGoalBtn')
      assert.equal(f.service.store.progress.events(d.id).length, 0)
      await submit('confirm', '#confirm')
      const initial = await f.read()
      const card = initial.cards.find((c) => c.kind === 'decision')
      assert(card.id.includes(':'))
      const chip = '[data-card-kind="decision"][data-card-id="' + card.id + '"]'
      await q(chip).waitFor()
      await page.reload()
      await q(chip).waitFor()
      await screenshot(page, '01-plan-after-reload')
      await q(chip).click()
      await q('#drawer .choice').click()
      row.answer = await submit('decide', '#submitDecisionBtn')
      assert.equal(row.answer.request.request.command.cardId, card.id)
      const ready = await f.wait(signoff)
      assert.equal(ready.nodes[1].runs.length, 1)
      await q('[data-card-kind="signoff"]').click()
      assert(await q('#submitSignoffBtn').isDisabled())
      await q('#drawer .openFile').click()
      await q('#previewDlg').waitFor()
      assert.match(await q('#previewDlg').innerText(), /真实预览正文/)
      await screenshot(page, '02-preview')
      await q('#previewDlg [data-a="closePreview"]').click()
      row.signature = await submit('decide', '#submitSignoffBtn')
      assert.deepEqual(row.signature.request.request.command.previewed, ready.cards[0].manifest)
      const signed = await f.read()
      assert.equal(signed.stage, 'signed')
      assert.equal(signed.signed.length, 1)
      await page.setViewportSize({ width: 390, height: 844 })
      await page.reload()
      await q('[data-a="node"][data-node-id="n1"]:visible').waitFor()
      row.overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      )
      assert.equal(row.overflow, 0)
      await screenshot(page, '03-signed-narrow')
    },
  )
  await scenario(
    legacyCore2 ? '02-withdraw-correct' : '02-ordinary-rejected',
    async () => {
      const f = await fixture(normal())
      const d = await f.ui.plan('【模拟】系统撤回与纠正', meta())
      await f.ui.confirm(d, meta())
      const initial = {
        questionVersion: 1,
        evidenceVersion: 'ev1',
        prompt: '费用还是速度？',
        scope: 'plan',
        allowCorrection: true,
        options: [
          { id: 'A', label: '工具A', note: '工具A', ranks: { cost: 1, speed: 2 } },
          { id: 'B', label: '工具B', note: '工具B', ranks: { cost: 2, speed: 1 } },
        ],
        profiles: [
          { id: 'cost', label: '费用', winnerOptionId: 'A' },
          { id: 'speed', label: '速度', winnerOptionId: 'B' },
        ],
        basis: {
          summary: '费用与速度各有优势',
          columns: ['工具'],
          rows: [['工具A'], ['工具B']],
          sources: ['【模拟】原始报价'],
        },
      }
      f.spec = initial
      try {
        if (legacyCore2) f.service.updateEvidence(d.id, 'n1', initial)
        else await rejectOrdinaryResearch(f, d.id, 'n1', () => f.service.updateEvidence(d.id, 'n1', initial))
        return f
      } catch (error) {
        f.close()
        throw error
      }
    },
    async ({ page, q, f, row, submit }) => {
      row.source += '，系统证据由服务端模拟提供，未声称自动调研首评'
      const p = await f.read()
      await open(q, p.id)
      const card = p.cards[0]
      await q('[data-card-kind="decision"]').waitFor()
      if (!legacyCore2) {
        row.source += '，旧普通选择样本被 BAD_DECISION 拦截，实际系统撤回另见 candidate-supplement'
        row.rejected = { nodeId: 'n1', decision: f.spec }
        assert.equal(card.decision, undefined)
        await q('[data-card-kind="decision"]').click()
        await q('#drawer .choice').click()
        await submit('decide', '#submitDecisionBtn')
        await f.wait(signoff)
        assert.equal(
          f.service.store.progress.events(p.id).some((e) => e.command.type === 'updateEvidence'),
          false,
        )
        await screenshot(page, '04-ordinary-kept')
        return
      }
      const next = structuredClone(f.spec)
      next.evidenceVersion = 'ev2'
      next.recommendedOptionId = 'A'
      next.profiles[1].winnerOptionId = 'A'
      next.options[0].ranks.speed = 1
      next.options[1].ranks.speed = 2
      next.basis.summary = 'A 两项都占优'
      f.service.withdrawDecision(p.id, {
        cardId: card.id,
        version: card.version,
        questionVersion: 1,
        expectedEvidenceVersion: 'ev1',
        evidenceVersion: 'ev2',
        reason: next.basis.summary,
        recommendation: '工具A',
        recommendedOptionId: 'A',
        basis: next.basis,
        decision: next,
      })
      await f.wait(signoff)
      await q('#refresh').click()
      await q('[data-card-kind="signoff"]').waitFor()
      assert.equal(await page.locator('[data-card-kind="decision"]').count(), 0)
      await q('[data-a="node"][data-node-id="n1"]').click()
      await q('#correctionNoteInput').waitFor()
      assert.match(await q('#drawer').innerText(), /系统撤回/)
      await screenshot(page, '04-withdrawn')
      await q('#correctionNoteInput').fill('工具B')
      row.correction = await submit('correctDecision', '#submitCorrectionBtn')
      const after = await f.wait(signoff)
      assert.equal(after.nodes[1].runs.length, 2)
      assert.equal(after.nodes[0].decisionRecord.actor, 'user')
      assert.equal(after.withdrawals.length, 1)
      assert.equal(after.withdrawals[0].actor, 'system')
      await page.reload()
      await q('[data-card-kind="signoff"]').waitFor()
      await screenshot(page, '05-corrected')
    },
  )
  await scenario(
    '03-recovery',
    () => fixture(mock([v1Node('成稿')]), undefined, interrupted()),
    async ({ page, q, f, row, submit }) => {
      const before = await f.read()
      await open(q, before.id)
      await q('[data-card-kind="recovery"]').click()
      assert(await q('#approveRecoveryBtn').isDisabled())
      await q('#drawer .rec-check').check()
      await screenshot(page, '06-recovery')
      row.recovery = await submit('decide', '#approveRecoveryBtn')
      assert.equal(row.recovery.request.meta.evidenceDigest, before.cards[0].recoveryEvidence.evidenceDigest)
      const after = await f.wait(signoff)
      assert.equal(after.nodes[0].runs.length, before.nodes[0].runs.length + 1)
      await page.reload()
      await q('[data-card-kind="signoff"]').waitFor()
      assert.equal((await f.read()).nodes[0].runs.length, after.nodes[0].runs.length)
    },
  )
  await scenario(
    '04-isolated-history',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'browser-r3-'))
      copyFileSync(
        join(import.meta.dirname, '../fixtures/regression/samples/r3-mixed.db'),
        join(dir, 'events.db'),
      )
      return fixture(normal(), undefined, dir, { workspaceId: 'offline' })
    },
    async ({ page, q, f, row }) => {
      row.source += '，R3 原事件库副本，不含关联草稿行'
      const p = await f.read()
      assert(p.isolated && p.readOnly)
      await open(q, p.id)
      await q('[data-verifiable-history="true"]').waitFor()
      assert.equal(await page.locator('[data-a="openCard"]').count(), 0)
      await q('[data-drawer="log"]').click()
      await q('#drawer').waitFor()
      await screenshot(page, '07-isolated-log')
      assert.equal(row.responses.filter((x) => x.route === '/api/decide').length, 0)
    },
  )
  await scenario(
    '05-validation',
    async () => {
      let repairs = 0
      const base = mock([node('【模拟】未标用途的稿件')])
      const model = async (prompt, schema) => {
        if (!schema.properties.patches) return base(prompt, schema)
        if (++repairs === 1) throw Error('TIMEOUT')
        return {
          model: 'mock',
          session: null,
          cost: null,
          usage: null,
          value: {
            ambiguous: false,
            question: '',
            choices: [],
            suggestions: [],
            patches: [{ nodeIndex: 1, purpose: 'deliverable' }],
            reason: '交付',
          },
        }
      }
      return fixture(model)
    },
    async ({ page, q, f, row, submit }) => {
      await q('#create').click()
      await q('#createInput').fill('【模拟】超时后继续核对')
      const { body: d } = await submit('plan', '#submitGoalBtn')
      assert.equal(d.validation.status, 'unavailable')
      const retry = '[data-a="retryDraftValidation"]'
      await q(retry).waitFor()
      assert(await q('#confirm').isDisabled())
      assert.equal(f.service.store.progress.events(d.id).length, 0)
      await q('#refineInput').fill('【模拟】尚未发送的补充说明')
      await screenshot(page, '08-validation-timeout')
      row.retry = await submit('retryValidation', retry)
      assert.equal(row.retry.request.planId, d.id)
      assert.equal(row.retry.request.meta.revision, d.revision)
      assert.equal(row.retry.body.id, d.id)
      assert.equal(row.retry.body.revision, d.revision)
      assert.equal(row.retry.body.validation.canConfirm, true)
      const discard = q('[data-a="discardRefine"]')
      if (await discard.count()) {
        await q('#confirmTop[data-a="reviewRefine"]:enabled').waitFor()
        await discard.waitFor()
        assert(await q('#confirm').isDisabled())
        row.pendingEdit = await q('#refineNotice').innerText()
        await q('#confirmTop').click()
        assert(await q('#refineInput').evaluate((el) => el.getRootNode().activeElement === el))
      } else await q('#confirm:enabled').waitFor()
      assert.equal(await q('#refineInput').inputValue(), '【模拟】尚未发送的补充说明')
      assert.equal(f.service.store.progress.events(d.id).length, 0)
      await screenshot(page, '09-validation-restored')
      if (row.pendingEdit) await discard.click()
      else await q('#refineInput').fill('')
      assert.equal(await q('#refineInput').inputValue(), '')
      await q('#confirm:enabled').waitFor()
      await submit('confirm', '#confirm')
      const p = await f.wait(signoff)
      assert.equal(p.executionCount, 1)
    },
  )
  await scenario(
    '06-missing-evidence',
    async () => {
      const { dir } = interrupt('missing')
      return fixture(mock([v1Node('成品')]), undefined, dir)
    },
    async ({ page, q, f, row }) => {
      const before = await f.read()
      await open(q, before.id)
      await q('[data-card-kind="recovery"]').click()
      await q('#drawer').waitFor()
      assert.match(await q('#drawer').innerText(), /暂时无法确认上次执行状态/)
      assert.equal(await page.locator('#approveRecoveryBtn:enabled').count(), 0)
      await screenshot(page, '10-frozen')
      assert.equal(row.responses.filter((r) => r.route === '/api/decide').length, 0)
      assert.equal((await f.read()).revision, before.revision)
    },
  )
} finally {
  await browser.close()
}
