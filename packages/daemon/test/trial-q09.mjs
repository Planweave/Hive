// 【模拟】Hermes 的原虚构报价、建稿、材料、判断依次离线重放。仅合法稿的成品和检查为新增模拟响应。
import { fixture, meta, decision, sign } from './fixture.mjs'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { chromium } from '../../../dist/connect/browser/node_modules/playwright/index.mjs'
const hash = (s) => createHash('sha256').update(s).digest('hex')
const raw = readFileSync(process.argv[2]),
  old = JSON.parse(raw)
const out = process.argv[3]
mkdirSync(out)
const browser = await chromium.launch({ channel: 'chrome' })
for (const mode of ['valid', 'contradiction', 'not-verified']) {
  const row = {
    mode,
    source: '【模拟】已有 Hermes 虚构报价回复离线重放，真实 HTTP、SQLite、Chrome。新正文和 AI 检查均为模拟。',
    original: hash(raw),
    calls: [],
    states: [],
  }
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 } })
  page.setDefaultTimeout(4000)
  let f
  const model = async (prompt, schema) => {
    const s = schema.properties
    const phase = s.nodes
      ? 'plan'
      : s.sourceNodeId
        ? 'review'
        : s.evidenceComparable
          ? 'judge'
          : s.evidence
            ? 'material'
            : 'compose'
    const prior = old.modelCalls.find((c) => c.phase === phase)
    const entry = {
      phase,
      prompt,
      sha256: hash(prompt),
      oldHash: prior?.hash,
      exactRequest: prior?.hash === hash(prompt),
    }
    row.calls.push(entry)
    const response = (value) => {
      entry.value = value
      return { value, model: 'offline', cost: null, usage: null, session: null }
    }
    if (phase === 'review') {
      const required = '工具A月费100元，到账天数为1天。'
      return response({
        status: 'pass',
        sourceNodeId: null,
        reason: '【模拟】选择和报价一致。',
        instruction: null,
        help: null,
        evidence: [{ nodeId: 'n3', quote: required }],
      })
    }
    if (phase === 'compose') {
      const d = JSON.parse(prompt.split('\n').at(-1)).researchDecisions[0]
      assert.equal(d.actor, 'user')
      assert.equal(d.selectedOptionId, 'A')
      assert.equal(d.evidence.length, 4)
      for (const e of d.evidence)
        assert(old.materials.find((m) => m.id === e.source).content.includes(e.summary))
      return response({
        text: '【模拟】本人选择工具A。工具A月费100元，到账天数为1天。工具B月费300元，到账天数为2天。按原报价 A 每月节省 200 元。',
      })
    }
    const value = structuredClone(prior.value)
    if (phase === 'judge') {
      assert.equal(value.basis.rows.length, 4)
      if (mode === 'contradiction') {
        const fee = value.preferenceComparisons[0]
        assert.match(fee.reason, /从低到高/)
        fee.ranking.reverse()
        fee.topOptionId = fee.ranking[0]
      }
    }
    return response(value)
  }
  const snap = async (label) => {
    const p = await f.read(),
      events = f.service.store.progress.events(p.id)
    const engine = f.service.planning.open(f.service.store.latest(p.id).key)
    row.states.push({ label, p, events, counts: engine.counts(), callLog: engine.callLog() })
    return p
  }
  const settle = async (label) => {
    for (let i = 0; i < 180; i++) {
      if (!f.service.isBusy()) return snap(label)
      await delay(20)
    }
    throw Error('检查未结束')
  }
  try {
    f = await fixture(model, row.source)
    const materials = structuredClone(old.materials)
    if (mode === 'not-verified') materials[0].verified = false
    const d = (row.draft = await f.ui.plan(old.goal, { ...meta(), materials }))
    row.receipt = await f.ui.confirm(d, meta())
    const before = await settle('判断完成')
    assert.equal(before.nodes[2].runs.length, 0)
    f.close()
    f = await fixture(model, row.source, f.dir)
    const p = await settle('重启')
    assert.deepEqual(before.cards, p.cards)
    const res = await page.goto(f.url + '/#' + f.token)
    assert(res.headers()['content-security-policy'].includes("script-src 'self';"))
    const q = (s) => page.locator(s).first()
    await q('.p-row-cell').click()
    await page.waitForTimeout(150)
    row.visibleCards = await page.locator('[data-card-kind="decision"]:visible').count()
    row.page = await q('.hive-app').innerText()
    await page.screenshot({ path: join(out, mode + '-initial.png') })
    const cards = p.cards.filter((c) => c.kind === 'decision')
    if (mode === 'valid') {
      assert.equal(cards.length, 1)
      assert.equal(p.inbox.decisions.length, 1)
      assert.equal(p.nodes[1].requireUserDecision, true)
      assert.equal(row.visibleCards, 1)
      await q('[data-card-kind="decision"]').click()
      await q('#drawer .choice').waitFor()
      await page.screenshot({ path: join(out, mode + '-choice.png') })
      await q('#drawer .choice').click()
      const req = page.waitForResponse((r) => r.url() === f.url + '/api/decide')
      await q('#submitDecisionBtn').click()
      const r = await req
      row.reply = { request: r.request().postDataJSON(), status: r.status(), value: await r.json() }
      assert.equal(row.reply.status, 200)
      const end = await settle('答后')
      assert.equal(end.nodes[1].decisionRecord.actor, 'user')
      assert.equal(end.nodes[2].runs.length, 1)
      assert.equal(end.cards[0].kind, 'signoff')
      await page.reload()
      await q('[data-card-kind="signoff"]').click()
      await q('#drawer .openFile').click()
      await q('#previewDlg').waitFor()
      row.preview = await q('#previewDlg').innerText()
      assert(row.preview.includes(row.calls.find((c) => c.phase === 'compose').value.text))
      await page.screenshot({ path: join(out, mode + '-preview.png') })
      await q('#previewDlg [data-a="closePreview"]').click()
      const accepted = page.waitForResponse((r) => r.url() === f.url + '/api/decide')
      await q('#submitSignoffBtn').click()
      const a = await accepted
      assert.equal(a.status(), 200)
      row.accepted = await a.json()
      const done = await snap('签收')
      assert.equal(done.stage, 'signed')
      assert.equal(
        done.signed[0].manifest[0].sha256,
        hash(row.calls.find((c) => c.phase === 'compose').value.text),
      )
    } else {
      assert.equal(cards.length, 0)
      assert.equal(row.visibleCards, 0)
      assert.equal(p.nodes[2].runs.length, 0)
      assert.equal(row.calls.filter((c) => c.phase === 'compose' || c.phase === 'review').length, 0)
      assert.equal(row.calls.filter((c) => c.phase === 'judge').length, mode === 'not-verified' ? 0 : 1)
      assert(
        p.nodes[1].researchError || p.nodes[1].decision?.basis?.gap || p.nodes[1].decision?.basis?.conflict,
      )
    }
    row.ok = true
  } catch (e) {
    row.error = e.stack
    process.exitCode = 1
    await snap('异常').catch(() => {})
  } finally {
    f?.close()
    await page.close()
    writeFileSync(join(out, mode + '.json'), JSON.stringify(row, null, 2))
    console.log(
      mode,
      row.ok,
      row.visibleCards,
      row.calls.map((c) => c.phase),
      row.error?.slice(0, 145),
    )
  }
}
await browser.close()
