// Playwright drives Chromium in fresh contexts. All URLs end at a local route fixture.
// shell=host uses the unmodified daemon web/index.html + client.js snapshot.
// shell=standalone uses the desktop index and an injected, HTTP-backed adapter.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createRequire } from 'node:module'
import { source, singleName, materials, archive, decisionPlan, draft, recovery } from './fixtures.mjs'

const require = createRequire(import.meta.url)
const { chromium } = require('playwright')
const root = import.meta.dirname
const before = process.env.BASELINE === '1'
const desktop = before ? path.join(root, 'before-snapshot') : path.dirname(root)
const origin = 'http://127.0.0.1:49154'
const csp = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
const executablePath = process.env.CHROMIUM || path.join(os.homedir(),
  'Library/Caches/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell')
const browser = await chromium.launch(fs.existsSync(executablePath) ? { executablePath } : {})
const out = path.join(root, before ? 'before' : 'after')
const json = (p, data) => fs.writeFileSync(p, JSON.stringify(data, null, 2) + '\n')
const results = []
const copy = structuredClone
const writes = (t, name) => t.log.calls.filter(x => x.path === name)
const delay = ms => new Promise(r => setTimeout(r, ms))
async function until(condition, msg = '等待回执') {
  const end = Date.now() + 3800
  while (!(await condition())) {
    if (Date.now() > end) throw Error(msg)
    await delay(30)
  }
}
function gate() {
  let release
  const promise = new Promise(r => { release = r })
  return { release, promise }
}
const info = { source, capabilities: [{ id: 'ai.compose', available: true, description: '【模拟】文稿规划' }] }
const reject = code => ({ status: 409, value: { code, error: code } })
async function handle(t, path, body) {
  const { server } = t
  if (path === 'info') return { value: info }
  if (path === 'list' || path === 'drafts') {
    const value = copy(path === 'list' ? server.plans : server.drafts)
    if (path === 'drafts' && t.holdRead) await t.holdRead.promise
    return { value }
  }
  if (t.action) return await t.action(path, body)
  return reject('UNEXPECTED_WRITE')
}

async function run(shell, spec) {
  const [id, title, setup, steps, opts = {}] = spec
  const dir = path.join(out, shell)
  fs.mkdirSync(dir, { recursive: true })
  const log = {
    id, title, shell, source, before, csp, chromium: browser.version(),
    calls: [], snapshots: [], errors: [], cspViolations: [], outside: [], console: [],
  }
  const t = { log, server: { plans: [], drafts: [] }, block: gate() }
  const context = await browser.newContext({
    viewport: { width: opts.width || 1360, height: opts.width ? 820 : 972 },
    colorScheme: opts.theme || 'light', serviceWorkers: 'block',
  })
  const page = await context.newPage()
  page.setDefaultTimeout(3500)
  const loc = s => page.locator(s).first()
  const state = () => page.evaluate(() => window.__hiveDesktop?.getState())
  const ready = () => page.waitForFunction(() => window.__hiveDesktop?.getState().online)
  const settle = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => r())))))
  const snap = async (name, more = {}) => {
    await settle()
    const image = id + '-' + name + '.png'
    const ui = await state()
    const screen = await page.evaluate(() => {
      const r = document.querySelector('#hive')?.shadowRoot
      const q = s => r?.querySelector(s)
      return { title: q('h1')?.innerText, text: q('main')?.innerText, drawer: q('#drawer[open]')?.innerText,
        create: q('#createInput')?.value, note: q('#correctionNoteInput')?.value, refine: q('#refineInput')?.value,
        approveDisabled: q('#approveRecoveryBtn')?.disabled, confirmDisabled: q('#confirmTop')?.disabled,
        retryDisabled: q('[data-a=retryDraftValidation]')?.disabled, checked: q('.rec-check')?.checked }
    })
    await page.screenshot({ path: path.join(dir, image), animations: 'disabled' })
    log.snapshots.push({ image, calls: log.calls.length, ui, screen, ...more })
  }
  const refresh = async () => {
    const n = writes(t, 'drafts').length
    await loc('#refresh').click()
    await until(async () => writes(t, 'drafts').length > n && !(await state()).busy)
    await settle()
  }
  const open = async key => {
    await loc('.p-row-cell[data-row-plan="' + key + '"]').click()
    await settle()
  }
  Object.assign(t, { page, loc, state, snap, open, ready, settle, refresh,
    click: s => loc(s).click(), calls: method => writes(t, method) })
  page.on('pageerror', e => log.errors.push(e.message))
  page.on('console', m => {
    if (m.type() === 'error' || m.type() === 'warning') log.console.push(m.text())
  })
  await page.exposeFunction('recordPolicyViolation', text => log.cspViolations.push(text))
  await page.addInitScript(({ info, standalone, legacy }) => {
    document.addEventListener('securitypolicyviolation', e => window.recordPolicyViolation(e.violatedDirective))
    if (!standalone) return
    const post = async (method, body = {}) => {
      const res = await fetch('/api/' + method, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      const data = await res.json()
      if (!res.ok) throw Object.assign(Error(data.error), { code: data.code })
      return data
    }
    window.hiveService = {
      ...info, info: () => post('info'), list: () => post('list'), drafts: () => post('drafts'),
      plan: (text, meta) => post('plan', { text, meta }), revise: (text, meta) => post('revise', { text, meta }),
      confirm: (draft, meta) => post('confirm', { draft, meta }),
      decide: (planId, request, meta) => post('decide', { planId, request, meta }),
      correctDecision: (planId, request, meta) => post('correctDecision', { planId, request, meta }),
      ...(!legacy && { retryValidation: (planId, meta) => post('retryValidation', { planId, meta }) }),
    }
  }, { info, standalone: shell === 'standalone', legacy: !!opts.legacy })
  await context.route('**/*', async route => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== origin) {
      log.outside.push(url.origin)
      return route.abort()
    }
    if (url.pathname.startsWith('/api/')) {
      const call = { path: url.pathname.slice(5), method: req.method(), body: req.postDataJSON() }
      log.calls.push(call)
      try {
        const response = await handle(t, call.path, copy(call.body))
        call.response = copy(response)
        if (response.lost) return await route.abort('connectionreset')
        await route.fulfill({ status: response.status || 200, json: response.value })
      } catch (e) {
        if (!page.isClosed()) log.errors.push(e.message)
        await route.abort().catch(() => {})
      }
      return
    }
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1)
    if (!['index.html','client.js','desktop.js','projection.js','desktop.css','timeline/timeline.js','timeline/timeline.css'].includes(file)) {
      log.errors.push('未知资源 ' + file)
      return route.abort()
    }
    const base = shell === 'host' && ['index.html','client.js'].includes(file)
      ? path.join(root, opts.legacy ? 'host-legacy' : 'host') : desktop
    await route.fulfill({
      path: path.join(base, file), headers: { 'Content-Security-Policy': csp, 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin' },
    })
  })
  try {
    setup(t)
    await page.goto(origin + (shell === 'host' ? '/#demo-fixture' : '/'))
    await ready()
    await settle()
    assert.equal((await state()).source, source)
    await steps(t)
    assert.deepEqual(log.errors, [])
    assert.deepEqual(log.cspViolations, [])
    assert.deepEqual(log.outside, [])
    assert.equal(writes(t, 'confirm').length, opts.confirm ? 1 : 0)
    log.pass = true
  } catch (e) {
    log.pass = false
    log.failure = e.stack
    await snap('observed').catch(() => {})
  } finally {
    t.block.release()
    await context.close()
    log.readback = copy(t.server)
    json(path.join(dir, id + '.json'), log)
    const counts = Object.fromEntries([...new Set(log.calls.map(c => c.path))].map(k => [k, writes(t,k).length]))
    results.push({ shell, id, title, pass: log.pass, counts, shots: log.snapshots.length,
      errors: log.errors, violations: log.cspViolations, outside: log.outside, error: log.failure?.split('\n')[0] })
    console.log(shell, id, log.pass ? '通过' : log.failure?.split('\n').slice(0, 3).join(' '))
  }
}

const cases = []
const add = (...spec) => cases.push(spec)
const done = (plan, meta) => ({ value: { planId: plan.id, revision: ++plan.revision, requestId: meta.requestId, eventId: 'action:1' } })
const choose = '[data-a=node][data-node-id="n:choose"]'
for (const withdrawn of [false, true]) {
  add(withdrawn ? 'C02' : 'C01', withdrawn ? '系统撤回后纠正' : '本人已答后纠正', t => {
    const p = decisionPlan(withdrawn)
    t.server.plans = [p]
    t.action = (path, { planId, request: { command }, meta }) => {
      const node = p.nodes[0]
      if (path !== 'correctDecision' || p.id !== planId || command.nodeId !== node.id) return reject('BAD_DECISION')
      if (command.evidenceVersion !== node.decision.evidenceVersion) return reject('STALE_EVIDENCE_VERSION')
      if (command.questionVersion !== node.decision.questionVersion) return reject('STALE_QUESTION_VERSION')
      if (meta.revision !== p.revision) return reject('STALE_REVISION')
      node.answer = command.note
      node.version++
      p.decisionHistory = [copy(node.decisionRecord)]
      node.decisionRecord = { ...command, outcome: 'corrected', actor: 'user' }
      return done(p, meta)
    }
  }, async t => {
    const p = t.server.plans[0]
    const note = '【模拟】改选 B，需要当天到账'
    await t.open(p.id)
    await t.click(choose)
    await t.loc('#correctionNoteInput').fill(note)
    p.nodes[0].decision.evidenceVersion = 'ev-3'
    await t.click('#submitCorrectionBtn')
    await t.loc('#correctionSection [role=alert]').waitFor()
    assert.equal(await t.loc('#correctionNoteInput').inputValue(), note)
    await t.snap('stale')
    await t.click('#correctionSection [data-a=refresh]')
    await until(async () => t.calls('list').length === 2 && !(await t.state()).busy)
    assert.equal(await t.loc('#correctionNoteInput').inputValue(), note)
    assert.equal(p.nodes[0].decisionRecord.evidenceVersion, 'ev-2')
    await t.snap('rebound')
    await t.click('#submitCorrectionBtn')
    await until(async () => t.calls('correctDecision').length === 2 && !(await t.state()).busy)
    const calls = t.calls('correctDecision')
    assert.deepEqual(calls.map(c => c.body.request.command.evidenceVersion), ['ev-2', 'ev-3'])
    assert.equal(calls[0].response.status, 409)
    assert.equal(t.calls('list').at(-1).response.value[0].decisionHistory[0].evidenceVersion, 'ev-2')
    assert.match(await t.loc('#drawer').innerText(), /本人纠正决定/)
    assert.equal(await t.loc('#correctionNoteInput').inputValue(), '')
    await t.snap('readback')
  })
}

// A separate server record backs each scenario. Inputs are captured before the response.
function planHandler(t, slow) {
  t.action = async (path, { text, meta }) => {
    if (path !== 'plan') return reject('UNEXPECTED_WRITE')
    if (slow) await t.block.promise
    const origin = meta.fromPlanId
    const d = { ...draft('valid'), revision: 1, name: '【模拟】整理结果', goal: text,
      materials: copy(meta.materials ?? (origin ? materials : [])) }
    if (origin) Object.assign(d, { origin: 'replan', fromSummary: { materials: copy(materials) },
      fromPlanId: origin, fromRevision: meta.fromRevision })
    t.server.drafts.push(d)
    return { value: d }
  }
}
const remove = '[data-a=rmCreateMat]'
const attach = async t => t.loc('#localFileInput').setInputFiles({
  name: singleName, mimeType: 'application/octet-stream', buffer: Buffer.from('【模拟】本地同名文件') })
for (const [id, op] of [['M01','保留'], ['M02','按行删'], ['M03','本地同名'], ['M04','删空'], ['M05','隔离历史']]) {
  add(id, '同名材料 · ' + op, t => {
    t.server.plans = [archive(id === 'M05')]
    planHandler(t, false)
  }, async t => {
    await t.open('archive')
    await t.click('[data-a=replanCurrent]')
    const rows = t.page.locator(remove)
    const prefill = (await t.state()).unsentCreate
    await t.snap('prefill')
    const expected = copy(materials)
    if (id === 'M02' || id === 'M05') {
      const index = id === 'M02' ? 0 : 4
      if (await rows.count() > index) await rows.nth(index).click()
      expected.splice(index, 1)
      await t.click('[data-a=createBack]')
      await t.click('[data-a=replanCurrent]')
    } else if (id === 'M03') {
      await attach(t)
    } else if (id === 'M04') {
      while (await rows.count()) await rows.first().click()
      expected.length = 0
    }
    const state = await t.state()
    const edited = state.unsentCreate[state.route.contextKey].materials
    await t.snap('edited')
    await t.click('#submitGoalBtn')
    await t.loc('#confirmTop').waitFor()
    await t.refresh()
    await t.snap('readback')
    const meta = t.calls('plan')[0].body.meta
    assert.equal(meta.fromPlanId, 'archive')
    assert.equal(meta.fromRevision, 10)
    assert.deepEqual(Object.values(prefill)[0].materials, materials)
    if (id === 'M03') {
      const local = edited.at(-1)
      assert.equal(local.name, singleName)
      assert.ok(local.id && local.id !== singleName && !materials.some(m => m.id === local.id))
      assert.ok(!local.sha256 && local.verified !== true)
      expected.push(local)
    }
    assert.deepEqual(edited, expected)
    if (id === 'M01') assert.ok(!Object.hasOwn(meta,'materials'))
    else assert.deepEqual(meta.materials, expected)
    assert.deepEqual(t.calls('drafts').at(-1).response.value[0].materials, expected)
    assert.equal(await t.page.locator('.draft-head .mat-chip').count(), expected.length)
    const titles = await t.page.locator('.draft-head .mat-chip').evaluateAll(chips => chips.map(c => c.title))
    assert.deepEqual(titles, expected.map(m => [m.name,m.id,m.sha256,m.source,
      m.verified === true ? '已核实' : m.verified === false ? '未核实' : ''].filter(Boolean).join(' · ')))
    assert.equal(t.calls('plan').length, 1)
    assert.equal(t.server.drafts[0].executionCount, 0)
  })
}

for (const [id, op] of [['P01','键盘全删'], ['P02','清空内容'], ['P03','新加材料'],
  ['P04','移除材料'], ['P05','双击并切计划开抽屉'], ['P06','双击留在新建页'], ['P07','纯文字清空按钮']]) {
  add(id, '慢规划 · ' + op, t => {
    t.server.plans = [decisionPlan()]
    planHandler(t, true)
  }, async t => {
    await t.click('#create')
    const target = '【模拟】慢速调研'
    await t.loc('#createInput').fill(target)
    if (id === 'P02' || id === 'P04') await attach(t)
    const initial = await t.state()
    if (id === 'P05' || id === 'P06') await t.loc('#submitGoalBtn').dblclick()
    else await t.click('#submitGoalBtn')
    await until(() => t.calls('plan').length)
    if (id === 'P01') {
      await t.loc('#createInput').selectText()
      await t.page.keyboard.press('Backspace')
    }
    if (id === 'P02' || id === 'P07') await t.click('[data-a=clearUnsent]')
    if (id === 'P03') await attach(t)
    if (id === 'P04') await t.click(remove)
    if (id === 'P05') {
      await t.click('[data-a=toggleSwitcher]')
      await t.click('.sw-item[data-plan-id=answered]')
      await t.click(choose)
      await t.loc('#correctionNoteInput').fill('【模拟】不应丢失的抽屉输入')
    }
    await t.snap('waiting')
    t.block.release()
    await until(async () => (await t.state()).drafts.length > 0)
    const sent = t.calls('plan')
    assert.equal(sent.length, 1)
    assert.equal(sent[0].body.text, target)
    await t.snap('returned')
    const state = await t.state()
    if (id === 'P05') {
      assert.equal(state.route.planId, 'answered')
      assert.equal(await t.loc('#correctionNoteInput').inputValue(), '【模拟】不应丢失的抽屉输入')
      await t.click('#drawer [data-a=closeDrawer]')
    } else if (id !== 'P06') {
      assert.deepEqual(state.route, initial.route)
      assert.equal(await t.loc('#createInput').inputValue(), ['P01','P02','P07'].includes(id) ? '' : target)
      assert.equal(await t.page.locator(remove).count(), id === 'P03' ? 1 : 0)
    }
    if (id !== 'P06') {
      await t.click('[data-a=toggleSwitcher]')
      await t.click('.sw-item[data-draft-id="draft:1"]')
    }
    await t.refresh()
    assert.equal((await t.state()).route.draftId, 'draft:1')
    assert.equal(t.calls('drafts').at(-1).response.value[0].goal, target)
    assert.equal(t.calls('drafts').at(-1).response.value[0].materials.length, ['P02','P04'].includes(id) ? 1 : 0)
    assert.equal(t.calls('plan').length, 1)
    await t.snap('found')
  })
}

for (const [id, kind] of [['R01','missing'],['R02','empty'],['R03','short'],['R04','nonhex'],
  ['R05','normal'],['R06','noProof'],['R07','r4']]) {
  add(id, '恢复 · ' + kind, t => {
    const p = recovery(kind)
    t.server.plans = [p]
    t.action = (path, { meta, request: { command } }) => {
      if (path !== 'decide' || !command.approve || command.cardId !== p.cards[0].id ||
        (kind !== 'r4' && (kind !== 'normal' || meta.evidenceDigest !== p.cards[0].recoveryEvidence.evidenceDigest)))
        return reject('REVIEW_REQUIRED')
      const n = p.nodes[0]
      Object.assign(n,{ phase: 'ready', status: 'planned', needsReview: false, approvalCardId: command.cardId })
      p.cards = []
      p.needsReview = false
      return done(p, meta)
    }
  }, async t => {
    await t.open('p:recovery')
    await t.click('.next .review')
    const approve = t.loc('#approveRecoveryBtn')
    const cb = t.loc('.rec-check')
    const p = t.server.plans[0]
    if (await cb.count()) await cb.check()
    await t.snap('preview')
    if (!['r4','normal'].includes(kind)) {
      const disabled = await approve.isDisabled()
      if (!disabled) await approve.click()
      else {
        const r = await approve.boundingBox()
        await t.page.mouse.click(r.x + r.width/2, r.y + r.height/2)
      }
      await t.settle()
      assert.equal(t.calls('decide').length, 0)
      assert.ok(disabled)
      assert.equal(await cb.count(), 0)
      assert.match(await t.loc('#drawer').innerText(), /暂时无法确认上次执行状态/)
      assert.ok(await t.loc('[data-a=askCancelPlan]').isDisabled())
      await t.click('#drawer [data-a=refresh]')
      await until(async () => t.calls('list').length === 2 && !(await t.state()).busy)
      assert.ok(await approve.isDisabled())
      await t.snap('frozen')
      return
    }
    if (kind === 'normal') {
      assert.equal(await approve.isDisabled(), false)
      p.cards[0].recoveryEvidence.evidenceDigest = 'cDeF'.repeat(16)
      await t.click('#drawer [data-a=refresh]')
      await until(async () => t.calls('list').length === 2 && !(await t.state()).busy)
      assert.equal(await cb.isChecked(), false)
      assert.ok(await approve.isDisabled())
      await t.snap('rebound')
      await cb.check()
    }
    await approve.click()
    await until(async () => t.calls('decide').length && !(await t.state()).busy)
    assert.equal(t.calls('decide').length, 1)
    const meta = t.calls('decide')[0].body.meta
    if (kind === 'r4') assert.ok(!Object.hasOwn(meta,'evidenceDigest'))
    else assert.equal(meta.evidenceDigest, 'cDeF'.repeat(16))
    assert.deepEqual(meta.stoppedRunIds, ['B'])
    assert.ok(meta.confirmedStopped && meta.oldRunId === 'B' && !Object.hasOwn(meta,'recoverySnapshots'))
    assert.equal(t.calls('list').at(-1).response.value[0].nodes[0].phase, 'ready')
    assert.equal((await t.state()).pendingRead, false)
    await t.snap('readback')
  })
}

const retry = '[data-a=retryDraftValidation]'
const pendingText = '【模拟】还没发送的改动，请保留'
const variants = [
  ['V01', '同版成功与双击去重'], ['V02', '仍不可用后主动再试'], ['V03', '结果未知后原号重发'],
  ['V04', '同版旧响应迟于成功回读'], ['V05', '错版返回 STALE_DRAFT'], ['V06', '服务未接入'],
  ['V07', '其他状态不可借道重试'], ['V08', '拒收错误标识'], ['V09', '拒收升版回执'],
  ['V10', '改稿成功后旧回执迟到'], ['V11', '不可重试冲突后刷新'],
  ['V12', '旧列表回读晚于同版核对成功'],
]
for (const [id, title] of variants) {
  add(id, title, t => {
    const base = draft(id === 'V07' ? 'timeout' : 'unavailable')
    t.server.drafts = [base]
    const history = new Map()
    t.log.validationRuns = 0
    t.action = async (path, body) => {
      const { planId, meta } = body
      if (path === 'revise' && id === 'V10' && body.text === '【模拟】用户主动修改')
        return { value: t.server.drafts[0] = { ...draft('valid'), revision: 4, name: '【模拟】用户的改稿' } }
      if (path !== 'retryValidation' || planId !== base.id || meta.revision !== base.revision) return reject('BAD_REQUEST')
      if (history.has(meta.requestId)) return { value: copy(history.get(meta.requestId)), replay: true }
      if (id === 'V05') {
        t.server.drafts[0] = { ...draft('valid'), revision: 4, name: '【模拟】新版草稿' }
        return reject('STALE_DRAFT')
      }
      if (id === 'V11') {
        t.server.drafts[0] = draft('needs_revision')
        return reject('REPAIR_LIMIT_REACHED')
      }
      if (['V01','V04','V10','V12'].includes(id)) await t.block.promise
      t.log.validationRuns++
      if (id === 'V08') return { value: { ...draft('valid'), id: 'different' } }
      if (id === 'V09') return { value: { ...draft('valid'), revision: 4 } }
      if (id === 'V04' || id === 'V10') return { value: copy(base) }
      const stillMissing = id === 'V02' && t.log.validationRuns === 1
      const next = draft(stillMissing ? 'unavailable' : 'valid')
      if (stillMissing) next.validation.message = '【模拟】本次核对仍不可用'
      t.server.drafts[0] = next
      history.set(meta.requestId, copy(next))
      return { value: next, lost: id === 'V03' }
    }
  }, async t => {
    await t.open('draft:1')
    const btn = t.loc(retry)
    const refine = t.loc('#refineInput')
    const confirm = t.loc('#confirmTop')
    const calls = () => t.calls('retryValidation')
    await refine.fill(pendingText)
    assert.ok(await confirm.isDisabled())
    assert.equal(calls().length, 0)
    if (id === 'V06' || id === 'V07') {
      if (await btn.count() && await btn.isEnabled()) await btn.click()
      else if (await btn.count()) {
        const r = await btn.boundingBox()
        await t.page.mouse.click(r.x + r.width/2, r.y + r.height/2)
      }
      await t.settle()
      await t.snap('blocked')
      assert.equal(t.calls('revise').length + calls().length, 0)
      if (id === 'V06') assert.match(await t.loc('.create-stage').innerText(), /未接入|不支持|重试核对暂不可用/)
      assert.equal(await refine.inputValue(), pendingText)
      return
    }
    if (id === 'V01') await btn.dblclick()
    else await btn.click()
    await until(() => calls().length || t.calls('revise').length)
    if (t.calls('revise').length) await t.settle()
    assert.equal(t.calls('revise').length, 0, '不应发送伪造的修改请求')
    assert.equal(calls().length, 1)
    if (['V04','V10','V01','V12'].includes(id)) {
      await t.snap('pending')
      if (id === 'V04') {
        t.server.drafts[0] = draft('valid')
        await t.refresh()
        assert.ok((await t.state()).drafts[0].canConfirm)
      }
      if (id === 'V10') {
        await refine.fill('【模拟】用户主动修改')
        await t.click('[data-a=reviseDraft]')
        await until(async () => (await t.state()).drafts[0].revision === 4)
        await refine.fill(pendingText)
      }
      if (id === 'V12') {
        t.holdRead = gate()
        await t.click('#refresh')
        await until(() => t.calls('drafts').length === 2)
        t.block.release()
        await until(async () => (await t.state()).drafts[0].canConfirm)
        t.holdRead.release()
        t.holdRead = null
        await until(async () => !(await t.state()).busy)
      } else t.block.release()
    }
    await until(() => !!calls()[0].response)
    await t.settle()
    if (['V02','V03'].includes(id)) {
      await until(async () => btn.isEnabled())
      if (id === 'V02') assert.match(await t.loc('.create-stage').innerText(), /仍不可用/)
      else await t.loc('[role=alert]').waitFor()
      await t.snap('first')
      assert.equal(calls().length, 1)
      assert.ok(await confirm.isDisabled())
      assert.equal(await refine.inputValue(), pendingText)
      await btn.click()
      await until(() => calls().length === 2 && !!calls()[1].response)
      if (id === 'V03') {
        assert.deepEqual(calls()[0].body, calls()[1].body)
        assert.ok(calls()[1].response.replay)
        assert.equal(t.log.validationRuns, 1)
      } else {
        assert.notEqual(calls()[0].body.meta.requestId, calls()[1].body.meta.requestId)
        assert.equal(t.log.validationRuns, 2)
      }
    }
    if (['V05','V08','V09','V11'].includes(id)) {
      await t.loc('.create-stage [role=alert]').waitFor()
      assert.ok(await confirm.isDisabled())
      assert.equal((await t.state()).drafts[0].revision, 3)
    } else {
      await until(async () => confirm.isEnabled(), '校验成功后仍禁用确认')
      assert.equal((await t.state()).drafts[0].revision, id === 'V10' ? 4 : 3)
    }
    assert.equal(await refine.inputValue(), pendingText)
    await t.snap('response')
    await t.refresh()
    const view = (await t.state()).drafts[0]
    const latest = t.calls('drafts').at(-1).response.value[0]
    assert.equal(view.id, 'draft:1')
    assert.equal(view.revision, latest.revision)
    assert.equal(view.canConfirm, latest.validation.canConfirm)
    assert.equal(latest.executionCount, 0)
    assert.equal(await refine.inputValue(), pendingText)
    assert.equal(t.calls('revise').length, id === 'V10' ? 1 : 0)
    assert.equal(calls().length, ['V02','V03'].includes(id) ? 2 : 1)
    for (const call of calls()) {
      assert.equal(call.method, 'POST')
      const requestId = call.body.meta.requestId
      assert.ok(requestId)
      assert.deepEqual(call.body, { planId: 'draft:1', meta: { requestId, revision: 3 } })
    }
    await t.snap('readback')
  }, { legacy: id === 'V06' })
}

function portfolio(t) {
  t.server.plans = [decisionPlan(), decisionPlan(true), archive(true), recovery()]
  for (const [i, p] of t.server.plans.entries()) {
    p.startAt = new Date(Date.now() - (i+1)*86400000).toISOString()
    p.endAt = new Date(Date.now() + (i+1)*86400000).toISOString()
  }
}
async function geo(t, name) {
  await t.settle()
  const g = await t.loc('.timewrap').evaluate(tw => {
    const r = tw.getRootNode()
    const cells = [...r.querySelectorAll('.p-row-cell')]
    const tracks = [...r.querySelectorAll('.p-track')]
    const box = tw.getBoundingClientRect()
    const tag = r.querySelector('.nowtag').getBoundingClientRect()
    const line = r.querySelector('.gridline.current').getBoundingClientRect()
    return {
      width: innerWidth, x: tw.scrollLeft, max: tw.scrollWidth - tw.clientWidth,
      saved: window.__hiveDesktop.getState().homeUI.scrollX,
      theme: r.querySelector('.hive-app').dataset.theme,
      today: tag.left >= box.left - 1 && tag.right <= box.right + 1 && line.left >= box.left && line.left <= box.right,
      centerOffset: Math.abs(tag.left + tag.width/2 - line.left),
      overflow: document.documentElement.scrollWidth - innerWidth,
      rowError: Math.max(...cells.map((c,i) => Math.max(Math.abs(c.offsetHeight-tracks[i].offsetHeight),
        Math.abs(c.getBoundingClientRect().top - tracks[i].getBoundingClientRect().top)))),
      clipped: [...r.querySelectorAll('.p-row-name')].filter(n => n.scrollWidth > n.clientWidth + 1).length,
      navigation: performance.getEntriesByType('navigation')[0].type,
    }
  })
  await t.snap(name, { geometry: g })
  return g
}
async function wheelTo(t, x) {
  const tw = t.loc('.timewrap')
  const current = await tw.evaluate(e => e.scrollLeft)
  await tw.hover()
  await t.page.mouse.wheel(x-current, 0)
  await until(async () => Math.abs((await t.state()).homeUI.scrollX - x) <= 1, '未记录用户横向滚动')
  await delay(170)
}
async function width(t, size) {
  await t.page.setViewportSize({ width: size, height: 820 })
  await t.settle()
  await delay(180)
}
const assertX = (g, x) => assert.ok(Math.abs(g.x-x)<=1 && Math.abs(g.saved-x)<=1, JSON.stringify({g,x}))
for (const [id, theme, w] of [['S01','light',360],['S02','dark',360],['S03','light',390],['S04','dark',390]]) {
  add(id, '直开 ' + w + ' ' + theme, portfolio, async t => {
    const g = await geo(t,'direct')
    assert.ok(g.today && g.centerOffset <= 2.5 && g.overflow === 0 && g.rowError <= 1 && g.clipped === 0)
    assert.equal(g.theme, theme)
    await t.click('.p-track[data-row-plan=answered]')
    assert.equal((await t.state()).route.planId,'answered')
    await t.snap('detail')
  }, { theme, width:w })
}
for (const [id, title] of [['S05','可滚区夹紧'],['S06','夹紧后手动横移'],['S07','宽窄往返与列表重载']]) {
  add(id, title, portfolio, async t => {
    await wheelTo(t, 370)
    assertX(await geo(t, 'manual'), 370)
    if (id !== 'S07') {
      await width(t, 640)
      const mid = await geo(t,'clamp')
      assert.ok(mid.max > 0 && mid.max < 370 && mid.max === mid.x, '中间宽度必须可滚且实际发生夹紧')
      if (id === 'S06') {
        await wheelTo(t, 75)
        assertX(await geo(t,'adjusted'), 75)
      }
      await width(t, 390)
      assertX(await geo(t,'return'), id === 'S06' ? 75 : 370)
      return
    }
    await width(t, 1440)
    assert.equal((await geo(t, 'wide')).max, 0)
    await width(t, 390)
    assertX(await geo(t, 'narrow'), 370)
    await t.click('[data-a=homeView][data-view=list]')
    await t.click('[data-a=homeView][data-view=gantt]')
    assertX(await geo(t,'gantt'),370)
    await t.refresh()
    assertX(await geo(t,'refresh'),370)
    const reads = t.calls('list').length
    await t.page.keyboard.press('F5')
    await delay(250)
    t.log.physicalF5Reloaded = t.calls('list').length > reads
    if (!t.log.physicalF5Reloaded) await t.page.reload()
    await t.ready()
    const g = await geo(t,'reload')
    assert.equal(g.navigation, 'reload')
    assertX(g,370)
  }, { width:390 })
}

import { createHash } from 'node:crypto'
function signedCandidate(version) {
  const text = '【模拟】收款工具建议第 ' + version + ' 稿'
  const sha256 = createHash('sha256').update(text).digest('hex')
  const file = { path: '建议.md', sha256, text }
  const runId = 'result:' + version
  const output = { runId, version, check: { ok: true }, artifacts: [file] }
  const node = { id: 'result', title: '工具建议', kind: 'ai', purpose: 'deliverable', phase:'done', status:'done',
    current: runId, version, outputs: [output] }
  const p = decisionPlan()
  p.revision += version
  p.nodes.push(node)
  p.cards.push({ id: 'review:7', version, kind:'signoff', targets:[node.id],
    manifest: [{ nodeId: node.id, runId, version, path: file.path, sha256 }] })
  return p
}
for (const [id, title] of [['D01','签收卡消失'], ['D02','旧清单与当前稿不符'], ['D03','换版后重新预览']]) {
  add(id,title,t => {
    t.server.plans = [signedCandidate(1)]
    t.action = (method, {request,meta}) => {
      const p = t.server.plans[0], c = p.cards[0]
      if (method !== 'decide' || !c || request.command.version !== c.version || meta.revision !== p.revision)
        return reject('STALE_REVISION')
      p.stage = 'signed'
      p.signed = [{ cardId:c.id, version:c.version, manifest: c.manifest,
        previewed:request.command.previewed, outputs: [{ ...p.nodes[1].outputs[0], nodeId:'result' }] }]
      p.cards = []
      return done(p,meta)
    }
  },async t => {
    await t.open('answered')
    await t.click('.next .review')
    const approve = t.loc('#submitSignoffBtn')
    const preview = async ver => {
      await t.click('#drawer .openFile')
      assert.match(await t.loc('#previewBodyText').innerText(), new RegExp('第 ' + ver + ' 稿'))
      await t.snap('preview-' + ver)
      await t.click('#previewDlg .primary')
      await until(async () => approve.isEnabled())
    }
    await preview(1)
    const next = signedCandidate(2)
    if (id === 'D01') next.cards = []
    if (id === 'D02') next.cards = signedCandidate(1).cards
    t.server.plans = [next]
    // Host-initiated refresh while the modal is open, with real clicks on the review controls.
    await t.page.evaluate(() => window.__hiveDesktop.refresh())
    await t.snap('changed')
    if (id === 'D01') {
      assert.equal(await approve.count(),0)
      assert.match(await t.loc('#drawer').innerText(), /已不存在/)
      await t.click('#drawer [data-a=refresh]')
      await until(async () => !(await t.state()).busy)
      assert.equal(await approve.count(),0)
    } else {
      assert.ok(await approve.isDisabled())
      await approve.scrollIntoViewIfNeeded()
      const r = await approve.boundingBox()
      await t.page.mouse.click(r.x+r.width/2,r.y+r.height/2)
      if (id === 'D02') assert.match(await t.loc('#drawer').innerText(), /禁止签收/)
    }
    assert.equal(t.calls('decide').length,0)
    if (id === 'D03') {
      await preview(2)
      await approve.click()
      await until(async () => t.calls('decide').length && !(await t.state()).busy)
      assert.deepEqual(t.calls('decide')[0].body.request.command.previewed, signedCandidate(2).cards[0].manifest)
      assert.equal(t.calls('decide').length,1)
      assert.equal((await t.state()).pendingRead,false)
      assert.equal(t.calls('list').at(-1).response.value[0].stage,'signed')
    }
    await t.snap('readback')
  })
}
import { researchPlan } from './fixtures.mjs'
const researchNode = '.node-btn[data-node-id="select"]'
const researchCases = [
  ['Q01','draft','确认前区分调研推荐与手动选择'],
  ['Q02','waiting','等待首评，无决策卡'],
  ['Q03','phantom','首评未回，隔离旧普通卡'],
  ['Q04','gap','宿主明确证据缺口'],
  ['Q05','ask','手动选择与原始材料引用'],
  ['Q06','legacy','普通选择 · 缺省'],
  ['Q07','legacy','普通选择 · null'],
  ['Q08','legacy','普通选择 · 空数组'],
  ['Q09','missing','首评缺少证据，服务返回缺口'],
  ['Q10','ambiguous','同一引用指向两版材料时不猜测正文'],
]
for (const [id, mode, title] of researchCases) {
  add(id,title,t => {
    const p = researchPlan(mode,mode === 'legacy' ? (id === 'Q07' ? null : []) : undefined)
    if (id === 'Q06') delete p.nodes.at(-1).researchEvidenceNodeIds
    if (mode === 'missing') {
      p.summary = '1/3 步完成'
      Object.assign(p.nodes.at(-1),{ researchError:'MISSING_EVIDENCE', blocker:'调研依据不足或冲突，待补证', choices:[] })
    }
    if (mode === 'ambiguous') {
      Object.assign(p,researchPlan('ask'))
      p.materials.push({ id:p.materials[0].id, sha256:'e'.repeat(64), name:'版本二.xlsx',content:'【模拟】此版本不可自动选用' })
      p.cards[0].decision.prompt = p.cards[0].decision.basis.sources[1]
    }
    if (mode === 'draft') t.server.drafts = [p]
    else t.server.plans = [p]
    t.action = (method,body) => {
      if (method === 'confirm' && mode === 'draft') {
        t.server.drafts = []
        t.server.plans = [researchPlan()]
        return { value:{ planId:p.id, revision:p.revision, approved:true, requestId:body.meta.requestId } }
      }
      if (method !== 'decide' || !['legacy','ask'].includes(mode)) return reject('UNEXPECTED_WRITE')
      const c = body.request.command
      if (!p.cards.length || p.cards[0].id !== c.cardId || p.cards[0].version !== c.version) return reject('STALE_REVISION')
      Object.assign(p.nodes.at(-1),{ phase:'done', status:'done', answer:c.note,
        decisionRecord:{ actor:'user', outcome:'answered', note:c.note } })
      p.cards = []
      return done(p,body.meta)
    }
  }, async t => {
    await t.snap('home')
    await t.open('study')
    await t.snap('plan')
    const node = t.loc(researchNode)
    if (mode === 'ambiguous') {
      await node.click()
      const docs = t.page.locator('#drawer .evidence-source summary')
      for(let i=0;i<await docs.count();i++) await docs.nth(i).click()
      await t.snap('ambiguous')
      const detail = await t.loc('#drawer').innerText()
      assert.match(detail,/quote:orig/)
      assert.doesNotMatch(detail,/月费按 30 天计|此版本不可自动选用/)
      assert.doesNotMatch(await t.loc('#drawer h2').innerText(),/[a-f0-9]{64}/)
      assert.equal(t.calls('decide').length,0)
      return
    }
    if (mode === 'draft') {
      const study = await t.loc('.track[data-node-id=select]').innerText()
      const ordinary = await t.loc('.track[data-node-id=ordinary]').innerText()
      await node.click()
      const detail = await t.loc('#drawer').innerText()
      await t.snap('sources')
      await t.click('#drawer [data-a=closeDrawer]')
      await t.click('#confirmTop')
      await until(async () => (await t.state()).route.planId === 'study')
      assert.deepEqual(t.calls('confirm')[0].body.draft,researchPlan('draft'))
      await t.snap('first-evaluation')
      assert.match(study,/调研推荐/)
      assert.match(ordinary,/人工选择/)
      assert.match(detail,/供应商报价整理/)
      assert.match(detail,/到账条款核对/)
      assert.match(detail,/本人决定/)
    }
    if (mode === 'ask' || mode === 'legacy') {
      await t.click('.next .review')
      const detail = await t.loc('#drawer').innerText()
      const sources = t.page.locator('#drawer .evidence-source summary')
      for (let i=0;i<await sources.count();i++) await sources.nth(i).click()
      await t.snap('choices')
      const trace = await t.loc('#drawer').innerText()
      await t.click('[data-a=pickChoice][data-idx="1"]')
      await t.click('#submitDecisionBtn')
      await until(async () => t.calls('decide').length === 1 && !(await t.state()).busy)
      await t.snap('readback')
      const call = t.calls('decide')[0].body
      assert.equal(call.request.command.note,'优先到账')
      assert.equal(t.calls('list').at(-1).response.value[0].nodes.at(-1).decisionRecord.actor,'user')
      if (mode === 'ask') {
        assert.equal(call.meta.evidenceVersion,'ev-7')
        assert.match(detail,/本人亲自决定/)
        assert.match(detail,/原始报价单.xlsx/)
        assert.match(trace,/月费按 30 天计/)
        assert.match(trace,/到账核对.md/)
        assert.match(trace,/周五下午到账/)
        assert.match(trace,/quote:orig/)
        assert.match(trace,/[0-9a-f]{64}/)
      } else {
        assert.ok(!('evidenceVersion' in call.meta) && !('questionVersion' in call.meta))
        assert.doesNotMatch(detail,/调研推荐|调研依据核验中/)
      }
      return
    }
    const main = await t.loc('main').innerText()
    const actions = await t.page.locator('[data-card-kind=decision]').count()
    await node.click()
    const detail = await t.loc('#drawer').innerText()
    await t.snap('node')
    assert.equal(actions,0)
    assert.equal(await t.page.locator('#submitDecisionBtn, [data-a=pickChoice]').count(),0)
    assert.doesNotMatch(detail,/已记录本人|已选 ·|系统自动推荐/)
    if (mode === 'gap') assert.match(detail,/另一家报价未说明节假日口径/)
    else if (mode === 'missing') {
      assert.match(detail,/调研依据不足或冲突，待补证/)
      assert.match(main,/待补证/)
      assert.doesNotMatch(detail,/核验中|已记录本人/)
    }
    else {
      assert.match(main,/核验中/)
      assert.match(detail,/核验中/)
      assert.match(detail,/供应商报价整理/)
      assert.doesNotMatch(main,/缺少可比证据|等你选择|待本人选择/)
      assert.equal((await t.state()).plans[0].isWaiting,false)
    }
    assert.equal(t.calls('decide').length,0)
    await t.click('#drawer [data-a=closeDrawer]')
    await t.click('[data-a=planView][data-view=list]')
    if (mode === 'waiting') assert.match(await t.loc('[data-node-id=select].listItem').innerText(),/核验中/)
    await t.refresh()
    assert.equal(await t.page.locator('[data-card-kind=decision]').count(),0)
    await t.snap('readback')
  }, { confirm:mode === 'draft' })
}
// Frozen planning inputs. Everything after confirmation is an explicit UI fixture.
const pairBytes = fs.readFileSync(path.join(root,'planner-research/pairs.json'))
assert.equal(createHash('sha256').update(pairBytes).digest('hex'),'418a8cc30f7bd3761913cfa44499f0c5db7bfc974235d958a7fa7e463893a767')
for (const [i,pair] of JSON.parse(pairBytes).entries()) {
  const ordinary = pair.case === 'ordinary'
  const personal = pair.case === 'personal'
  const prompted = ordinary || personal
  add('F0' + (i+1),'冻结输入 ' + pair.case,t => {
    t.log.frozenInput = 'planner-research/pairs.json#' + pair.case
    t.server.drafts = [copy(pair.draft)]
    const plan = { ...copy(pair.toProgress), stage:'active', revision:6, cards:[] }
    const [first, choice] = plan.nodes
    Object.assign(first,{ phase:'done', status:'done', version:1, current:pair.runId,
      outputs:[{ runId:pair.runId, version:1, artifacts:[{ ...pair.artifact, path:'材料.txt' }] }] })
    Object.assign(choice,{ phase:ordinary ? 'waiting_human' : 'waiting_external', status:'waiting', version:1 })
    const card = { kind:'decision', id:plan.id + ':2', version:1, nodeId:choice.id, targets:[] }
    if (ordinary) plan.cards.push(card)
    t.publish = () => {
      plan.revision++
      choice.decision = {
        questionVersion:1, evidenceVersion:pair.outputHash, prompt:'你选哪款收款工具？', scope:'plan',
        requireUserDecision:personal, options:choice.choices.map(label => ({ id:label,label,note:label })),
        basis:{ summary:'工具A 月费 100 元，到账 1 天。工具B 月费 300 元，到账 2 天。',
          columns:[],rows:[],sources:[plan.materials[0].id,plan.materials[1].sha256] },
      }
      if (personal) {
        choice.phase = 'waiting_human'
        plan.cards.push({ ...card,decision:copy(choice.decision) })
      } else {
        Object.assign(choice,{ phase:'done', status:'done', answer:'工具A',
          decisionRecord:{ actor:'system', outcome:'auto_resolved', note:'工具A', evidenceVersion:pair.outputHash, questionVersion:1 } })
      }
    }
    t.action = (method,body) => {
      if (method === 'confirm') {
        t.server.drafts = []
        t.server.plans = [plan]
        return { value:{ approved:true, planId:plan.id, revision:pair.draft.revision, requestId:body.meta.requestId } }
      }
      if (!prompted || method !== 'decide' || !plan.cards.length) return reject('UNEXPECTED_WRITE')
      plan.cards = []
      Object.assign(choice,{ phase:'done',status:'done',answer:body.request.command.note,
        decisionRecord:{ actor:'user',outcome:'answered',note:body.request.command.note } })
      return done(plan, body.meta)
    }
  },async t => {
    await t.open(pair.draft.id)
    const label = await t.loc('.track[data-node-id=n2]').innerText()
    await t.snap('draft')
    await t.click('.node-btn[data-node-id=n2]')
    await t.snap('source')
    await t.click('#drawer [data-a=closeDrawer]')
    await t.click('#confirmTop')
    await until(async () => (await t.state()).route.planId === pair.draft.id)
    assert.deepEqual(t.calls('confirm')[0].body.draft,pair.draft)
    await t.snap('confirmed')
    const read = () => t.calls('list').at(-1).response.value[0]
    const waiting = await t.loc('main').innerText()
    if (!ordinary) {
      assert.equal(read().cards.length,0)
      assert.equal(await t.page.locator('[data-card-kind=decision]').count(),0)
      assert.equal(t.calls('decide').length,0)
      t.publish()
      await t.refresh()
    }
    await t.snap('result')
    assert.equal(read().cards.length,prompted ? 1 : 0)
    await t.click('.node-btn[data-node-id=n2]')
    const sources = t.page.locator('.evidence-source summary')
    for(let j=0;j<await sources.count();j++) await sources.nth(j).click()
    const detail = await t.loc('#drawer').innerText()
    await t.snap('basis')
    if (prompted) {
      await t.click('[data-a=pickChoice][data-idx="0"]')
      await t.click('#submitDecisionBtn')
      await until(async () => t.calls('decide').length === 1 && !(await t.state()).busy)
      assert.equal(read().nodes[1].decisionRecord.actor,'user')
      if (ordinary) assert.ok(!('evidenceVersion' in t.calls('decide')[0].body.meta))
      else assert.equal(t.calls('decide')[0].body.meta.evidenceVersion,pair.outputHash)
    } else {
      assert.equal(t.calls('decide').length,0)
      assert.match(detail,/系统自动推荐/)
      assert.doesNotMatch(detail,/已记录本人/)
    }
    await t.snap('readback')
    if (!ordinary) {
      assert.match(waiting,/核验中/)
      assert.doesNotMatch(waiting,/推荐工具A|已选 ·|等你选择/)
      assert.match(detail,/报价A.txt/)
      assert.match(detail,/报价B.txt/)
      assert.match(detail,/月费 100 元/)
      assert.ok(detail.includes(pair.toProgress.materials[1].sha256))
      if (personal) assert.match(detail,/本人亲自决定/)
    }
    assert.match(label, ordinary ? /人工选择/ : /调研推荐/)
  },{ confirm:true })
}
// BEGIN execution
try {
  const filter = new RegExp(process.env.ONLY || '.*')
  for (const shell of (process.env.SHELLS || 'host,standalone').split(',')) {
    for (const spec of cases) if (filter.test(spec[0])) await run(shell, spec)
  }
} finally {
  await browser.close()
}
const passed = results.filter(r => r.pass).length
if (!process.env.ONLY && !process.env.SHELLS)
  json(path.join(out,'results.json'), { source, chromium: browser.version(), csp, total: results.length, passed, results })
console.log('通过', passed, '/', results.length)
if (passed !== results.length) process.exitCode = 1
