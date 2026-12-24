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
const out = path.join(root, process.env.OUT || (before ? 'before' : 'after'))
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
    if (path === 'list' && t.failList) return {lost:true}
    if (path === 'drafts' && t.failDrafts) return reject('NOT_READABLE')
    const value = copy(path === 'list' ? server.plans : server.drafts)
    if (path === 'list' && t.holdList) await t.holdList.promise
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
  page.setDefaultTimeout(2600)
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
  Object.assign(t, { context, page, loc, state, snap, open, ready, settle, refresh,
    click: s => loc(s).click(), calls: method => writes(t, method) })
  page.on('pageerror', e => log.errors.push(e.message))
  page.on('console', m => {
    if (m.type() === 'error' || m.type() === 'warning') log.console.push(m.text())
  })
  await context.exposeFunction('recordPolicyViolation', text => log.cspViolations.push(text))
  await context.addInitScript(({ info, standalone, legacy }) => {
    document.addEventListener('securitypolicyviolation', e => window.recordPolicyViolation(e.violatedDirective))
    if (!standalone) return
    const post = async (method, body = {}) => {
      const res = await fetch('/api/' + method, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      const data = await res.json()
      if (!res.ok) throw Object.assign(Error(data.error), data)
      return data
    }
    window.hiveService = {
      ...info, info: () => post('info'), list: () => post('list'), drafts: () => post('drafts'),
      plan: (text, meta) => post('plan', { text, meta }), revise: (text, meta) => post('revise', { text, meta }),
      confirm: (draft, meta) => post('confirm', { draft, meta }),
      decide: (planId, request, meta) => post('decide', { planId, request, meta }),
      propose: (planId,request,meta) => post("propose",{planId,request,meta}),
      done: (planId,request,meta) => post('done',{planId,request,meta}),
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
        call.finishedOrder = log.calls.filter(c => c.response).length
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
      ? path.join(root, opts.legacy ? 'host-legacy' : 'host') : t.upgrade ? path.join(root, '../v1-rework-2/before-snapshot') : desktop
    await route.fulfill({
      path: path.join(base, file), headers: { 'Content-Security-Policy': csp, 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin' },
    })
  })
  try {
    await setup(t)
    await page.goto(origin + (shell === 'host' ? '/#demo-fixture' : '/'))
    await ready()
    await settle()
    assert.equal((await state()).source, source)
    await steps(t)
    assert.deepEqual(log.errors, [])
    assert.deepEqual(log.cspViolations, [])
    assert.deepEqual(log.outside, [])
    assert.equal(writes(t, 'confirm').length, opts.confirm ?? 0)
    log.pass = true
  } catch (e) {
    log.pass = false
    log.failure = e.stack
    await snap('observed').catch(() => {})
  } finally {
    t.block.release()
    t.holdRead?.release()
    t.holdList?.release()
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
const remove = '[data-a=rmCreateMat]'
const attach = async t => t.loc('#localFileInput').setInputFiles({
  name: singleName, mimeType: 'application/octet-stream', buffer: Buffer.from('【模拟】本地同名文件') })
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

import { researchPlan } from './fixtures.mjs'
import vm from 'node:vm'
import { createHash } from 'node:crypto'
import { originalProof, retired, sample, saved, frozenGap } from './old-inputs.mjs'
const hash = text => createHash('sha256').update(text).digest('hex')
const input = name => fs.readFileSync(path.join(root,'inputs',name),'utf8')
const frozen = name => JSON.parse(input(name))
const retry = '[data-a=retryDraftValidation]'
const submit = '#submitCorrectionBtn'
const note = '#correctionNoteInput'
const close = '#drawer [data-a=closeDrawer]'
const revise = '#reviseBtn'
const text = '【模拟】仅本人看见的修改'
const first = '【模拟】改选 B'
const second = '【模拟】改选 C'
const choice = '.node-btn[data-node-id="n:choose"]'
const summary = t => t.loc('main').innerText()
const writeCount = t => t.log.calls.filter(x=>!['info','list','drafts'].includes(x.path)).length
const key = async(t,k) => { await t.page.keyboard.press(k); await t.settle() }
const click = async (t,loc) => { await t.click(loc); await t.settle() }
const resolved = async(t,path,count=1) => {
  await until(() => t.calls(path).length >= count && t.calls(path)[count-1].response,path+' 缺少回执')
  await until(async()=>!(await t.state()).busy)
  await t.settle()
}
const hit = async (t,selector) => {
  const el=t.loc(selector)
  await el.scrollIntoViewIfNeeded()
  const b=await el.boundingBox()
  await t.page.mouse.click(b.x+b.width/2,b.y+b.height/2)
  await t.settle()
}
const reload = async t => {
  await t.page.reload()
  await t.ready()
  await t.settle()
  assert.equal(await t.page.evaluate(()=>performance.getEntriesByType('navigation')[0].type),'reload')
}
const switchTo = async (t,id,kind='draft') => {
  await t.click('[data-a=toggleSwitcher]')
  await click(t,'.sw-item[data-'+kind+'-id="'+id+'"]')
}
const openLog = async t => {
  if(await t.loc('#drawer').isVisible()) await click(t,close)
  await click(t,'[data-drawer=log]')
  return await t.loc('#drawer').innerText()
}
const d1 = (status='valid',revision=1) => ({...draft(status),name:'【模拟】草稿 v'+revision,revision})
function approve(t,d){
  t.server.drafts=t.server.drafts.filter(x=>x.id!==d.id)
  t.server.plans.push({...decisionPlan(),id:d.id,revision:8,name:d.name+' 已确认',draftRevision:d.revision})
  return {value:{planId:d.id,revision:d.revision,approved:true}}
}
function idConfirm(t, expected) {
  assert.equal(t.calls('confirm').length,1)
  assert.deepEqual(t.calls('confirm')[0].body.draft,expected)
}
const target='【模拟】旧请求已落盘'
async function startDelayed(t){
  await t.click('#create')
  await t.loc('#createInput').fill(target)
  await t.click('#submitGoalBtn')
  await until(()=>t.calls('plan').length)
}
function slowCreate(t){
  t.action=async (path,b)=>{
    if(path==='plan'){
      const saved=d1()
      t.server.drafts=[saved]
      await t.block.promise
      return {value:saved}
    }
    if(path==='revise'){
      const d={...d1('valid',2),goal:b.text}
      t.server.drafts=[d]
      return {value:d}
    }
    if(path==='confirm') return approve(t,b.draft)
    return reject('BAD_REQUEST')
  }
}
for(const [id,title] of [['A01','迟到的 plan v1 与当前 v2'],['A02','已转计划后收到旧稿'],['A03','刷新发现同版已核对'],['A04','更新列表移除失效稿']]){
  add(id,title,slowCreate,async t=>{
    await startDelayed(t)
    if(id==='A03') t.server.drafts=[{...d1(),name:'【模拟】同版新清单'}]
    await t.refresh()
    await switchTo(t,'draft:1')
    if(id==='A01'){
      await t.loc('#refineInput').fill(text)
      await t.click(revise)
      await resolved(t,'revise')
    } else if(id==='A02'){
      approve(t,d1())
      await t.refresh()
    } else if(id==='A04') {
      t.server.drafts=[]
      await t.refresh()
      assert.equal((await t.state()).route.draftId,null)
    }
    await t.snap('newer')
    t.block.release()
    await resolved(t,'plan')
    await t.snap('late')
    const state=await t.state()
    if(id==='A02'||id==='A04') {
      assert.equal(state.drafts.length,0)
      if(id==='A02') assert.equal(state.route.planId,'draft:1')
      else assert.equal(state.route.draftId,null)
      await reload(t)
      assert.equal((await t.state()).drafts.length,0)
    } else {
      const expected=copy(t.server.drafts[0])
      assert.equal(state.drafts[0].revision,expected.revision)
      assert.equal(await t.loc('h1').innerText(),expected.name)
      await t.click('#confirmTop')
      await resolved(t,'confirm')
      idConfirm(t,expected)
      await reload(t)
      assert.equal((await t.state()).route.planId,expected.id)
    }
    await t.snap('reloaded')
  },{confirm:['A01','A03'].includes(id)?1:0})
}
add('A05','慢 drafts 空快照与新建交错',t=>{
  t.action=async()=>{await t.block.promise; t.server.drafts=[d1()];return {value:d1()}}
},async t=>{
  await startDelayed(t)
  t.holdRead=gate()
  await t.click('#refresh')
  await until(()=>t.calls('drafts').length===2)
  t.block.release()
  await until(async()=>(await t.state()).drafts.length===1)
  await t.snap('new')
  t.holdRead.release()
  await resolved(t,'drafts',2)
  await t.snap('old-list')
  assert.equal((await t.state()).route.draftId,'draft:1')
  assert.equal(await t.loc('#confirmTop').isEnabled(),true)
  await t.click('[data-a=createBack]')
  await t.open('draft:1')
  await reload(t)
  assert.equal((await t.state()).drafts.length,1)
  t.server.drafts=[]
  await t.refresh()
  assert.equal((await t.state()).drafts.length,0)
  await t.snap('current-removes')
})
for(const id of ['A06','A07']) add(id,id==='A06'?'同版待澄清与慢列表':'只更新校验与慢计划列表',t=>{
  t.server.drafts=[d1('unavailable')]
  t.action=async(path,b)=>{
    if(path==='retryValidation'){
      await t.block.promise
      const d=d1('needs_clarification')
      Object.assign(d.validation,{question:'交付一件还是两件？',choices:['两件','一件']})
      return {value:t.server.drafts[0]=d}
    }
    if(path==='revise') return {value:t.server.drafts[0]=d1('valid',2)}
    return reject('BAD_REQUEST')
  }
},async t=>{
  await t.open('draft:1')
  await t.click(retry)
  await until(()=>t.calls('retryValidation').length)
  const prop=id==='A06'?'holdRead':'holdList'
  t[prop]=gate()
  await t.click('#refresh')
  await until(()=>t.calls(prop==='holdList'?'list':'drafts').length===2)
  t.block.release()
  await until(async()=>(await t.state()).drafts[0].status==='ambiguous')
  await t.snap('question')
  t[prop].release()
  await resolved(t,'drafts',2)
  await t.snap('settled')
  assert.match(await summary(t),/交付一件还是两件/)
  await reload(t)
  assert.ok(await t.loc('#confirmTop').isDisabled())
  await t.click('[data-a=clarifyDraft]')
  await resolved(t,'revise')
  assert.equal(t.calls('revise')[0].body.meta.revision,1)
  assert.ok(await t.loc('#confirmTop').isEnabled())
  await t.snap('v2')
})
add('A08','新鲜列表移除旧稿不丢其他草稿',t=>{
  t.server.drafts=[d1(),{...d1(),id:'draft:2',name:'【模拟】另外一份'}]
},async t=>{
  await t.open('draft:1')
  t.server.drafts.shift()
  await t.refresh()
  await t.snap('removed')
  assert.equal((await t.state()).route.draftId,null)
  assert.deepEqual((await t.state()).drafts.map(d=>d.id),['draft:2'])
  await switchTo(t,'draft:2')
  await reload(t)
  assert.equal((await t.state()).route.draftId,'draft:2')
  await t.snap('restored')
})
for(const [id,code] of [['B01','STALE_DRAFT'],['B02','REPAIR_LIMIT_REACHED']]) add(id,'失效锁 '+code,t=>{
  t.server.drafts=[d1('unavailable')]
  t.action=async()=> t.conflicting!==false?reject(code):{value:t.server.drafts[0]=d1('valid',id==='B01'?2:1)}
},async t=>{
  await t.open('draft:1')
  await t.loc('#refineInput').fill(text)
  await t.click(retry)
  await resolved(t,'retryValidation')
  await t.snap('conflict')
  await hit(t,retry)
  await hit(t,retry)
  assert.equal(writeCount(t),1)
  assert.ok(await t.loc(retry).isDisabled())
  await t.click('[data-a=createBack]')
  await t.open('draft:1')
  assert.ok(await t.loc(retry).isDisabled())
  t.failDrafts=true
  await t.click('#refresh')
  await resolved(t,'drafts',2)
  await t.snap('failed-read')
  assert.ok(await t.loc(retry).isDisabled())
  t.failDrafts=false; t.conflicting=false
  if(id==='B01')t.server.drafts=[d1('unavailable',2)]
  await t.refresh()
  assert.equal(writeCount(t),1)
  assert.ok(await t.loc(retry).isEnabled())
  await t.click(retry)
  await resolved(t,'retryValidation',2)
  assert.notEqual(t.calls('retryValidation')[1].body.meta.requestId,t.calls('retryValidation')[0].body.meta.requestId)
  assert.equal(await t.loc('#refineInput').inputValue(),text)
  await t.snap('retried')
})
add('B03','核对期间打开节点再关闭',t=>{
  t.server.drafts=[d1('unavailable')]
  t.action=async()=>{await t.block.promise;return {value:t.server.drafts[0]=d1()}}
},async t=>{
  await t.open('draft:1')
  await t.click(retry)
  await t.click('.node-btn[data-a=draftNode]')
  t.block.release()
  await resolved(t,'retryValidation')
  await t.snap('drawer')
  assert.ok(await t.loc('#drawer').isVisible())
  await key(t,'Escape')
  await t.snap('closed')
  assert.ok(await t.loc('#confirmTop').isEnabled())
  assert.equal(await t.loc(retry).count(),0)
})
add('B04','断连重载后主动重试原请求',t=>{
  t.server.drafts=[d1('unavailable')]
  const seen=new Map()
  t.action=async(path,{meta})=>{
    if(!seen.has(meta.requestId)) seen.set(meta.requestId,d1('unavailable'))
    t.log.checks=seen.size
    if(t.calls(path).length===1)return {lost:true}
    return {value:seen.get(meta.requestId)}
  }
},async t=>{
  await t.open('draft:1')
  await t.loc('#refineInput').fill(text)
  await t.click(retry)
  await resolved(t,'retryValidation')
  await t.snap('disconnect')
  await reload(t)
  assert.equal(writeCount(t),1)
  await click(t,retry)
  await resolved(t,'retryValidation',2)
  assert.deepEqual(t.calls('retryValidation')[0].body,t.calls('retryValidation')[1].body)
  assert.equal(t.log.checks,1)
  await click(t,retry)
  await resolved(t,'retryValidation',3)
  assert.equal(t.log.checks,2)
  assert.equal(await t.loc('#refineInput').inputValue(),text)
  await t.snap('new-number')
})
for(const [id,action] of [['B05','先更新再确认'],['B06','放弃改口再确认']])add(id,action,t=>{
  t.server.drafts=[d1('unavailable')]
  t.action=async(path,b)=>{
    if(path==='retryValidation')return {value:t.server.drafts[0]=d1()}
    if(path==='revise')return {value:t.server.drafts[0]={...d1('valid',2),goal:b.text}}
    return approve(t,b.draft)
  }
},async t=>{
  await t.open('draft:1')
  await t.loc('#refineInput').fill(text)
  await click(t,retry)
  await resolved(t,'retryValidation')
  await t.snap('unsent')
  await hit(t,'#confirmTop')
  assert.equal(t.calls('confirm').length,0)
  assert.match(await summary(t),/未应用|尚未应用/)
  assert.ok(await t.loc('#confirm').isDisabled())
  assert.equal(await t.loc('#refineInput').inputValue(),text)
  if(id==='B05'){await t.click(revise);await resolved(t,'revise')}
  else await click(t,'[data-a=discardRefine]')
  assert.equal(await t.loc('#refineInput').inputValue(),'')
  const expected=copy(t.server.drafts[0])
  await t.snap('clear')
  await t.click('#confirm')
  await resolved(t,'confirm')
  idConfirm(t,expected)
  assert.equal(expected.revision,id==='B05'?2:1)
  await t.snap('confirmed')
},{confirm:1})


function correct(t,withdrawn=false){
  const p=decisionPlan(withdrawn)
  t.server.plans=[p]
  t.action=async(path,{planId,request,meta})=>{
    const n=p.nodes[0], c=request.command
    if(t.blocked) return reject('REVIEW_REQUIRED')
    if(meta.revision!==p.revision || planId!==p.id)return reject('STALE_REVISION')
    if(c.questionVersion!==n.decision.questionVersion)return reject('STALE_QUESTION_VERSION')
    if(c.evidenceVersion!==n.decision.evidenceVersion)return reject('STALE_EVIDENCE_VERSION')
    p.decisionHistory=[...p.decisionHistory||[],copy(n.decisionRecord)]
    Object.assign(n,{version:n.version+1,answer:c.note,decisionRecord:{...c,actor:'user',outcome:'corrected'}})
    return done(p,meta)
  }
}
async function correctionForm(t){
  await t.open(t.server.plans[0].id)
  await t.click(choice)
  await t.loc(note).fill(first)
}
async function rebind(t){
  const n=t.calls('list').length
  await click(t,'#correctionSection [data-a=refresh]')
  await resolved(t,'list',n+1)
}
add('C01','已交 A 后慢回读期间输入 B',t=>correct(t),async t=>{
  await correctionForm(t)
  t.holdList=gate()
  await t.click(submit)
  await until(()=>t.calls('list').length===2)
  await t.loc(note).fill(second)
  await t.snap('typing')
  t.holdList.release()
  await resolved(t,'list',2)
  await t.snap('returned')
  assert.equal(await t.loc(note).inputValue(),second)
  assert.equal(t.calls('correctDecision')[0].body.request.command.note,first)
  await reload(t)
  await t.click(choice)
  assert.equal(await t.loc(note).inputValue(),second)
  await t.snap('reloaded')
  await t.click(submit)
  await resolved(t,'correctDecision',2)
  assert.equal(t.server.plans[0].nodes[0].answer,second)
  assert.equal(await t.loc(note).inputValue(),'')
  await t.snap('sent')
})
for(const [id,mode,title] of [['C02','peer','双页纠正，仅计划版号变化'],['C03','review','运行中 REVIEW_REQUIRED'],['C04','question','仅问题换版'],['C05','evidence','系统撤回后换证并查记录']]){
  add(id,title,t=>correct(t,id==='C05'),async t=>{
    const p=t.server.plans[0], n=p.nodes[0]
    await correctionForm(t)
    if(mode==='peer'){
      const other=await t.context.newPage()
      other.on('pageerror',error=>t.log.errors.push(error.message))
      await other.goto(origin+'/#demo-fixture')
      await other.waitForFunction(()=>window.__hiveDesktop?.getState().online)
      await other.locator(choice).click()
      await other.locator(note).fill(second)
      await other.locator(submit).click()
      await other.waitForFunction(()=>window.__hiveDesktop.getState().plans[0].revision===11)
      t.log.peer='C02-peer.png'
      await other.screenshot({path:path.join(out,t.log.shell,t.log.peer)})
      await other.close()
    }
    if(mode==='question') n.decision.questionVersion=3
    if(mode==='evidence') n.decision.evidenceVersion='ev-3'
    if(mode==='review') t.blocked=true
    const start=writeCount(t)
    await t.snap('preview')
    await t.click(submit)
    await resolved(t,'correctDecision',start+1)
    const stale=t.calls('correctDecision').at(-1)
    assert.equal(stale.response.status,409)
    assert.equal(stale.body.meta.revision,10)
    assert.equal(await t.loc(note).inputValue(),first)
    await t.snap('rejected')
    const locked=await t.loc(submit).isDisabled()
    if(locked)await hit(t,submit)
    assert.equal(writeCount(t),start+1)
    t.blocked=false
    await rebind(t)
    assert.equal(await t.loc(note).inputValue(),first)
    await t.snap('rebound')
    assert.equal(writeCount(t),start+1)
    const rev=p.revision
    await t.click(submit)
    await resolved(t,'correctDecision',start+2)
    const current=t.calls('correctDecision').at(-1).body
    assert.equal(current.meta.revision,rev)
    assert.equal(current.request.command.questionVersion,n.decision.questionVersion)
    assert.equal(current.request.command.evidenceVersion,n.decision.evidenceVersion)
    assert.notEqual(stale.body.meta.requestId,current.meta.requestId)
    assert.equal(await t.loc(note).inputValue(),'')
    const history=await openLog(t)
    await t.snap('history')
    assert.match(history,/本人纠正决定/)
    assert.ok(history.includes(first))
    if(mode==='evidence'){
      assert.match(history,/ev-2/)
      assert.match(history,/ev-3/)
      assert.equal(await t.page.locator('#drawer .log').filter({hasText:'系统撤回'}).count(),1)
    }
    if(mode==='peer'){
      assert.deepEqual(t.calls('correctDecision').map(c=>c.body.meta.revision),[10,10,11])
      assert.ok(history.includes(second))
    }
    assert.ok(locked,'过期后应锁定，不能再次提交')
  })
}
for(const [id,field,bad] of [['C06','revision',undefined],['C07','revision',0],['C08','questionVersion',undefined],['C09','evidenceVersion','']]){
  add(id,'预览缺少有效 '+field+(bad===0?'（零）':''),t=>{
    correct(t)
    const p=t.server.plans[0]
    if(field==='revision')p.revision=bad
    else p.nodes[0].decision[field]=bad
  },async t=>{
    await t.open('answered')
    await click(t,choice)
    if(await t.loc(note).count()){
      await t.loc(note).fill(first)
      await hit(t,submit)
    }
    await t.snap('blocked')
    assert.equal(writeCount(t),0)
    assert.match(await t.loc('#drawer').innerText(),/版本|版号/)
  })
}
add('C10','历史与当前同事件去重，不合并不同事件',t=>{
  const p=decisionPlan(),n=p.nodes[0]
  const rec={...n.decisionRecord,outcome:'corrected',note:first,at:'2026-12-22T10:00:00Z',eventId:'event:1'}
  n.decisionRecord={...rec,eventId:'event:2',note:second}
  n.answer=second
  p.decisionHistory=[rec,copy(n.decisionRecord)]
  t.server.plans=[p]
},async t=>{
  await t.open('answered')
  const history=await openLog(t)
  assert.ok(history.includes(first)&&history.includes(second))
  assert.equal(await t.page.locator('#drawer .log').filter({hasText:'本人纠正决定'}).count(),2)
  await t.snap('deduplicated')
})
for(const [id,op] of [['M01','未改材料'],['M02','已编辑清单'],['M03','显式删空'],['M04','来源版本已变化']]){
  add(id,'旧版重拟升级 · '+op,t=>{
    t.upgrade=true
    t.server.plans=[archive(false)]
    t.server.plans[0].materials.push({id:'remove',name:'去掉.csv'})
    t.action=async(path,{meta})=>({value:t.server.drafts[0]={...d1(),materials:copy(meta.materials??[])}})
  },async t=>{
    const p=t.server.plans[0]
    await t.open(p.id)
    await click(t,'[data-a=replanCurrent]')
    await t.loc('#createInput').fill(text)
    if(id==='M02')await t.page.locator(remove).last().click()
    if(id==='M03')while(await t.loc(remove).count())await t.click(remove)
    const old=await t.state()
    const oldRows=old.unsentCreate[old.route.contextKey].materials
    assert.equal(oldRows.length,id==='M03'?0:id==='M02'?1:2)
    await t.snap('legacy')
    if(id==='M01')await click(t,'[data-a=createBack]')
    if(id==='M04') p.revision++
    t.upgrade=false
    await reload(t)
    if(id==='M01') await click(t,'[data-a=replanCurrent]')
    await t.snap('updated')
    assert.equal(await t.loc('#createInput').inputValue(),text)
    const after=await t.state(),u=after.unsentCreate[after.route.contextKey]
    if(id==='M01'){
      assert.equal(u.materials.length,8)
      assert.deepEqual(u.materials.slice(0,7),materials)
      await attach(t)
    }
    if(id==='M02'||id==='M04'){
      assert.deepEqual(u.materials,oldRows)
      assert.match(await summary(t),/旧版|来源版本|重新核对/)
      assert.ok(await t.loc('#submitGoalBtn').isDisabled())
      await hit(t,'#submitGoalBtn')
      assert.equal(writeCount(t),0)
      if(id==='M04')return
      await t.click('[data-a=reviewMaterials]')
      assert.equal(await t.page.locator(remove).count(),8)
      assert.equal(await t.loc('#createInput').inputValue(),text)
      await t.page.locator(remove).last().click()
    }
    await t.click('#submitGoalBtn')
    await t.loc('#confirmTop').waitFor()
    const meta=t.calls('plan')[0].body.meta
    assert.equal(meta.fromRevision,10)
    assert.equal(meta.materials.length,id==='M01'?9:id==='M03'?0:7)
    if(id!=='M03')assert.deepEqual(meta.materials.slice(0,7),materials)
    await t.refresh()
    assert.equal(await t.page.locator('.draft-head .mat-chip').count(),meta.materials.length)
    await t.snap('readback')
  })
}
for(const [id,mode,title] of [['J01','auto','调研系统推荐与原定人工角色'],['J02','issue','首评待补证'],['J03','gap','gap_blocked 的记录归属']]){
  add(id,title,t=>{
    const p=researchPlan(mode==='gap'?'gap':'waiting')
    const n=p.nodes[2]
    n.executor='user'
    if(mode==='issue')Object.assign(n,{researchError:'MISSING_EVIDENCE',blocker:'调研依据不足或冲突，待补证'})
    if(mode==='auto')Object.assign(n,{requireUserDecision:false,phase:'done',status:'done',answer:'工具 A',
      decisionRecord:{nodeId:n.id,actor:'system',outcome:'auto_resolved',note:'工具 A',evidenceVersion:'ev-3'}})
    if(mode==='gap')p.decisionHistory=[{...n.decisionRecord,nodeId:n.id,questionVersion:2,evidenceVersion:'ev-3'}]
    t.server.plans=[p]
  },async t=>{
    await t.open('study')
    const bar=await t.loc('.track[data-node-id=select]').innerText()
    await t.snap('gantt')
    await click(t,'.node-btn[data-node-id=select]')
    const detail=await t.loc('#drawer').innerText()
    await t.snap('detail')
    const history=await openLog(t)
    await t.snap('log')
    assert.equal(writeCount(t),0)
    if(mode==='auto'){
      assert.match(detail,/判断人.*系统/)
      assert.match(detail,/计划执行角色.*本人/)
      assert.match(history,/系统推荐/)
      assert.doesNotMatch(detail,/执行者：user/)
    }else{
      assert.match(bar,/待补证|缺少证据/)
      assert.match(history,/待补证|缺少证据|证据缺口/)
      assert.doesNotMatch(history,/系统推荐|本人选择/)
      assert.match(detail,/待补证|证据缺口/)
    }
  })
}
for(const delta of [1,2]){
  add('S0'+delta,'夹紧后立即回移 '+delta+' px',portfolio,async t=>{
    await wheelTo(t,370)
    await t.page.evaluate(()=>window.startClamp=Date.now())
    await t.page.setViewportSize({width:640,height:820})
    const tw=t.loc('.timewrap')
    await t.settle()
    const x=await tw.evaluate(e=>e.scrollWidth-e.clientWidth)
    assert.ok(x>delta&&x<370)
    const b=await tw.boundingBox()
    await t.page.mouse.move(b.x+b.width/2,b.y+20)
    await t.page.mouse.wheel(-delta,0)
    await until(async()=>await tw.evaluate(e=>e.scrollLeft)===x-delta,'实际横移没有达到目标')
    const ms=await tw.evaluate(e=>Date.now()-window.startClamp)
    t.log.move={x,delta,ms}
    const adjusted=await geo(t,'adjusted')
    await width(t,390)
    const returned=await geo(t,'return')
    assert.ok(ms<320,'需在 320 毫秒内手移')
    assert.equal(adjusted.x,x-delta)
    assert.equal(returned.x,x-delta)
    assert.equal(returned.saved,x-delta)
  },{width:390})
}
const hc = {id:'hc-arrival-days',field:'到账天数',operator:'lte',value:0,label:'必须当天到账'}
for(const [id,mode] of [['H01','提交原稿'],['H02','改稿后换门槛'],['H03','只给目标文字']]){
  add(id,'硬性要求 · '+mode,t=>{
    const d=d1()
    d.goal='【模拟】收款工具研究'
    if(id==='H03')d.goal+='，必须当天到账'
    else d.hardConstraints=[hc]
    t.server.drafts=[d]
    t.action=async(path,b)=>{
      if(path==='revise') return {value:t.server.drafts[0]={...d1('valid',2),
        hardConstraints:[{...hc,value:2,label:'最晚两天到账'}]}}
      return approve(t,b.draft)
    }
  },async t=>{
    await t.open('draft:1')
    const initial=await summary(t)
    await t.snap('original')
    if(id==='H02'){
      await t.loc('#refineInput').fill('【模拟】调整到最晚两天到账')
      await t.click(revise)
      await resolved(t,'revise')
      await t.refresh()
      await reload(t)
      await t.snap('updated')
      assert.doesNotMatch(await summary(t),/必须当天到账/)
      assert.match(await summary(t),/最晚两天到账.{0,6}到账天数\s*≤\s*2/)
    }
    const expected=copy(t.server.drafts[0])
    await t.click('#confirmTop')
    await resolved(t,'confirm')
    idConfirm(t,expected)
    if(id==='H03')assert.doesNotMatch(initial,/到账天数/)
    else assert.match(initial,/必须当天到账.{0,6}到账天数\s*≤\s*0/)
    await t.snap('confirmed')
  },{confirm:1})
}


function useService(t,world){
  const api = world.hiveService
  t.world=world
  t.sync=async()=>{
    t.server.plans=copy(await api.list())
    t.server.drafts=api.drafts?copy(await api.drafts()):[]
  }
  t.action=async(method,b)=>{
    try{
      const args=method==='plan'||method==='revise'?[b.text,b.meta]:method==='confirm'?[b.draft,b.meta]:[b.planId,b.request,b.meta]
      const value=await api[method](...args)
      await t.sync()
      return {value:copy(value)}
    }catch(e){
      await t.sync()
      if(/断线|连接中断/.test(e.message))return {lost:true}
      return {status:409,value:{error:e.message,code:e.code||e.message,withdrawal:e.withdrawal}}
    }
  }
  return t.sync()
}
const makeV1=vm.runInNewContext(input('v1-model.js')+'\nbuildMockServiceScript',{sha:hash})
function v1(t){
  const world={structuredClone, Date}
  world.window=world
  vm.runInNewContext(makeV1(),world)
  return useService(t,world)
}
const top='.next .review'
const sign='#submitSignoffBtn'
const closePreview=async t=>{await key(t,'Escape');await t.loc('#previewDlg').waitFor({state:'hidden'})}
async function preview(t,i,pattern){
  const btn=t.page.locator('#drawer .openFile').nth(i)
  await btn.click()
  await t.loc('#previewBodyText').waitFor()
  assert.match(await t.loc('#previewBodyText').innerText(),pattern)
  await closePreview(t)
  await until(async()=> (await btn.innerText()).includes('已预览'))
}
async function selectTheme(t,theme){
  await t.click('[data-drawer=settings]')
  await t.click('[data-a=setTheme][data-theme='+theme+']')
  await click(t,close)
  assert.equal(await t.loc('.hive-app').getAttribute('data-theme'),theme)
}
add('U01','主题、筛选、两种新建入口与未发恢复',v1,async t=>{
  const rows=t.page.locator('.p-row-cell')
  assert.equal(await rows.count(),8)
  const badge=t.loc('.p-row-cell[data-row-plan=plan-pay] .wide-strat .badge')
  assert.equal(await badge.locator('svg').count(),2)
  assert.equal(await badge.innerText(),'+2')
  await badge.hover()
  const tip=await t.loc('.p-row-cell[data-row-plan=plan-pay] .wide-strat .tip').innerText()
  for(const item of ['探索','反馈','指标','交付','同步整理合规引用目录','核对历史账单口径'])assert.ok(tip.includes(item))
  await t.snap('tip')
  await selectTheme(t,'dark')
  await click(t,'[data-filter=waiting]')
  assert.equal(await rows.count(),4)
  await t.snap('dark')
  await selectTheme(t,'light')
  await click(t,'[data-filter=all]')
  await t.click('#create')
  assert.equal(await t.loc('.create-heading').innerText(),'这一次，你想完成什么？')
  assert.equal(await t.loc('#createInput').inputValue(),'')
  assert.equal(await t.loc('.chart').count(),0)
  assert.equal(await t.loc('#drawer[open]').count(),0)
  await t.snap('blank')
  await t.click('[data-a=createBack]')
  assert.equal(await rows.count(),8)
  await t.open('plan-pay')
  await t.click('.node-btn[data-node-id=n3]')
  await key(t,'Escape')
  await t.click('[data-a=toggleSwitcher]')
  await t.click('.sw-create')
  assert.equal(await t.loc('.create-heading').innerText(),'这一次，你想完成什么？')
  assert.equal(await t.loc('[data-a=createBack]').innerText(),'返回原计划')
  assert.equal(await t.loc('#createInput').inputValue(),'')
  assert.equal(await t.loc('.mat-chip').count(),0)
  assert.equal(await t.loc('.chart').count(),0)
  const goal='【模拟】筹备一场 40 人交流会',name='交流会嘉宾名单_模拟.xlsx'
  await t.loc('#createInput').fill(goal)
  await t.loc('#localFileInput').setInputFiles({name,mimeType:'application/octet-stream',buffer:Buffer.from('mock')})
  await t.click('[data-a=createBack]')
  assert.equal((await t.state()).route.planId,'plan-pay')
  assert.equal((await t.state()).viewState['plan-pay'].selectedNodeId,'n3')
  await reload(t)
  await t.click('[data-a=toggleSwitcher]')
  await t.click('[data-a=resumeUnsent]')
  assert.equal(await t.loc('#createInput').inputValue(),goal)
  assert.equal(await t.loc('.mat-chip').count(),1)
  assert.equal(await t.loc('.mat-name').innerText(),name)
  assert.equal(writeCount(t),0)
  await t.snap('restored')
})
add('U02','跨计划草稿与回答撤回交错',v1,async t=>{
  const text='只要周五前能到账就选便宜的'
  const a=t.loc('#decisionReply')
  await t.open('plan-pay')
  await t.click('.node-btn[data-node-id=n3]')
  await a.fill(text)
  await key(t,'Escape')
  await switchTo(t,'plan-pkg','plan')
  await t.click('.node-btn[data-node-id=p-doc1]')
  await key(t,'Escape')
  await reload(t)
  assert.equal((await t.state()).viewState['plan-pkg'].selectedNodeId,'p-doc1')
  await switchTo(t,'plan-pay','plan')
  assert.equal((await t.state()).viewState['plan-pay'].selectedNodeId,'n3')
  await t.click('.node-btn[data-node-id=n3]')
  assert.equal(await a.inputValue(),text)
  await t.snap('reply')
  t.world.__mockState.failDecisionWithWithdrawn=true
  await t.click('#submitDecisionBtn')
  await resolved(t,'decide')
  const c=t.calls('decide')[0].body
  assert.deepEqual(Object.keys(c.request.command).sort(),['approve','cardId','note','type','version'])
  assert.deepEqual([c.meta.questionVersion,c.meta.evidenceVersion],[1,'ev-1'])
  assert.match(await summary(t),/系统已撤回旧选择/)
  assert.match(await summary(t),/并发核实新证据 E2/)
  await t.click('.node-btn[data-node-id=n3]')
  assert.match(await t.loc('#drawer').innerText(),/永不记作本人偏好或批准/)
  await t.snap('withdrawn')
  await reload(t)
  assert.equal(await t.loc('[data-card-kind=decision]').count(),0)
  assert.equal(writeCount(t),1)
})
add('U03','原 v1 五天修订、失败原号重发与双击确认',async t=>{
  await v1(t)
  const api=t.action
  t.action=async(method,b)=>{
    if(['confirm','revise'].includes(method)&&t.calls(method).length===1)return {lost:true}
    if(method==='confirm')await t.block.promise
    return api(method,b)
  }
},async t=>{
  await t.click('#create')
  await t.loc('#createInput').fill('【模拟】筹备一场 40 人交流会')
  await t.click('#submitGoalBtn')
  await resolved(t,'plan')
  assert.equal(await t.page.locator('.node-btn').count(),3)
  assert.match(await t.loc('h1').innerText(),/40 人交流会/)
  assert.equal(t.world.__mockState.confirmCount,0)
  await t.snap('initial')
  const rev='改成 5 天，增加预算审批步骤，交付预算表和执行清单'
  await t.loc('#refineInput').fill(rev)
  assert.ok(await t.loc('#confirm').isDisabled())
  await t.click(revise)
  await resolved(t,'revise')
  assert.equal(await t.loc('#refineInput').inputValue(),rev)
  await t.click(revise)
  await resolved(t,'revise',2)
  assert.deepEqual(...t.calls('revise').map(c=>c.body))
  const d=t.server.drafts[0]
  assert.equal(d.revision,2)
  assert.equal(d.nodes.length,5)
  assert.equal(Date.parse(d.endAt)-Date.parse(d.startAt),4*86400000)
  assert.deepEqual(d.deliverables.map(m=>m.title),['预算表','执行清单'])
  assert.equal(d.executionCount,0)
  assert.equal(await t.page.locator('.node-btn').count(),5)
  assert.equal(t.world.__mockState.confirmCount,0)
  const rendered=await summary(t)
  for(const item of ['草稿 v2','交付 2 件','预算表','执行清单'])assert.ok(rendered.includes(item))
  await t.snap('rev2')
  await t.click('#confirm')
  await resolved(t,'confirm')
  assert.equal((await t.state()).drafts[0].revision,2)
  assert.ok(await t.loc('#confirm').isEnabled())
  await t.loc('#confirm').dblclick()
  await until(()=>t.calls('confirm').length>=2)
  assert.equal(t.calls('confirm').length,2)
  assert.deepEqual(...t.calls('confirm').map(c=>c.body))
  t.block.release()
  await resolved(t,'confirm',2)
  assert.equal(t.world.__mockState.confirmCount,1)
  assert.equal((await t.state()).route.planId,d.id)
  await t.click('[data-a=goHome]')
  assert.equal(await t.page.locator('.p-row-cell[data-row-plan="'+d.id+'"]').count(),1)
  await t.snap('single')
},{confirm:2})
add('U04','歧义、超时、无校验、并发两次改稿',v1,async t=>{
  for(const target of ['触发缺校验','触发超时','触发歧义']){
    await t.click('#create')
    await t.loc('#createInput').fill('【模拟】'+target)
    await t.click('#submitGoalBtn')
    await t.loc('#confirm').waitFor()
    assert.ok(await t.loc('#confirmTop').isDisabled())
    await t.snap('gate-'+t.calls('plan').length)
    await reload(t)
    assert.equal(t.calls('revise').length,0)
    if(target!=='触发歧义')await t.click('[data-a=createBack]')
  }
  assert.equal(await t.page.locator('[data-a=clarifyDraft]').count(),2)
  t.world.__mockState.slowNextRevise=true
  await t.click('[data-a=clarifyDraft]')
  await until(()=>!!t.world.__mockState.slowResolve)
  await t.page.locator('[data-a=clarifyDraft]').last().click()
  await resolved(t,'revise',2)
  t.world.__mockState.slowResolve()
  await resolved(t,'revise')
  assert.equal((await t.state()).drafts[0].revision,2)
  assert.doesNotMatch(await summary(t),/迟到旧响应/)
  assert.match(await summary(t),/预算表/)
  await t.snap('fast-wins')
})
add('D01','双稿局部打回、两件重看再签、签后补材料',v1,async t=>{
  await t.open('plan-pkg')
  await t.click(top)
  assert.equal(await t.page.locator('.openFile').count(),2)
  assert.match(await t.loc('#drawer').innerText(),/非签收只读参考/)
  assert.ok(await t.loc(sign).isDisabled())
  await preview(t,0,/选型建议正文 v1/)
  assert.ok(await t.loc(sign).isDisabled())
  await t.snap('partial')
  await t.page.locator('#drawer details').filter({hasText:'局部打回'}).locator('summary').click()
  await t.loc('[value=p-doc1]').check()
  await t.loc('#rejectNoteInput').fill('补充押金与年费条款')
  await t.click('#submitRejectBtn')
  await resolved(t,'decide')
  const rej=t.calls('decide')[0].body.request.command
  assert.deepEqual(rej.targets,['p-doc1'])
  assert.ok(!rej.approve&&!('previewed' in rej))
  await t.click(top)
  const manifest=copy(t.server.plans.find(p=>p.id==='plan-pkg').cards[0].manifest)
  assert.deepEqual(manifest.map(m=>m.version),[2,1])
  assert.match(await t.loc('#signoffFiles').innerText(),/包装选型建议\.md · v2/)
  assert.match(await t.loc('#signoffFiles').innerText(),/包装比价表\.md · v1/)
  await preview(t,1,/比价表正文 v1/)
  assert.ok(await t.loc(sign).isDisabled())
  await t.snap('new-card')
  await preview(t,0,/选型建议正文 v2/)
  assert.ok(await t.loc(sign).isEnabled())
  await t.click(sign)
  await resolved(t,'decide',2)
  assert.deepEqual(t.calls('decide')[1].body.request.command.previewed,manifest)
  assert.equal((await t.state()).pendingRead,false)
  const p=t.server.plans.find(p=>p.id==='plan-pkg')
  assert.equal(p.stage,'active')
  assert.equal(p.signed.length,1)
  assert.equal(p.nodes.at(-1).phase,'waiting_user')
  await t.snap('signed')
  await t.click(top)
  const value='【模拟】已确认签约归档编号 PKG-2026-01'
  await t.loc('#materialInput').fill(value)
  await t.click('#submitMaterialBtn')
  await resolved(t,'done')
  assert.equal(t.calls('list').at(-1).response.value.find(x=>x.id==='plan-pkg').nodes.at(-1).answer,value)
  assert.equal(t.world.__mockState.doneCount,1)
  assert.equal((await t.state()).pendingRead,false)
  assert.deepEqual(t.log.calls.map(c=>c.path).filter(p=>['decide','done'].includes(p)),['decide','decide','done'])
  await t.snap('done')
})
add('D02','空清单保护、零件完成、重拟与隔离复制',async t=>{
  await v1(t)
  const empty=sample('observations').empty.plan
  t.world.__mockState.plans.push(empty)
  await t.sync()
},async t=>{
  const empty=t.server.plans.at(-1)
  await t.open(empty.id)
  assert.match(await summary(t),/清单为空/)
  assert.equal(await t.loc(top).count(),0)
  await t.snap('empty')
  await switchTo(t,'plan-done-zero','plan')
  assert.match(await summary(t),/已完成，无需签收/)
  assert.equal(await t.loc(top).count(),0)
  await t.snap('completed')
  const p=t.world.__mockState.plans.at(-1)
  Object.assign(p,{stage:'redraft',cards:[],feedback:'计划缺少邀请函成品，请增加撰写步骤'})
  await t.sync()
  await t.refresh()
  await switchTo(t,p.id,'plan')
  await t.click('.node-btn')
  assert.match(await t.loc('#drawer').innerText(),/本人材料/)
  await key(t,'Escape')
  await t.click('[data-a=replanCurrent]')
  const val=await t.loc('#createInput').inputValue()
  for(const str of [p.goal,'本人材料','缺少邀请函'])assert.ok(val.includes(str))
  assert.equal(writeCount(t),0)
  await t.click('#submitGoalBtn')
  await resolved(t,'plan')
  const meta=t.calls('plan')[0].body.meta
  assert.deepEqual([meta.planId,meta.revision],[p.id,p.revision])
  const id=(await t.state()).route.draftId
  assert.notEqual(id,p.id)
  await t.click('#confirmTop')
  await resolved(t,'confirm')
  assert.equal((await t.state()).route.planId,id)
  await t.click('[data-a=goHome]')
  for(const planId of [p.id,id]) assert.ok(await t.loc('.p-row-cell[data-row-plan="'+planId+'"]').isVisible())
  await t.open('plan-isolated-r3')
  assert.equal(await t.loc(top).count(),0)
  await t.click('[data-a=replanCurrent]')
  await t.click('#submitGoalBtn')
  await resolved(t,'plan',2)
  assert.equal(t.calls('plan')[1].body.meta.fromPlanId,'plan-isolated-r3')
  await t.snap('isolated-copy')
},{confirm:1})


const pairs=sample('q03')
assert.equal(hash(input('q03.json')),'31bdda5a42e5bc4a3acdd25134aae5a90dcd51bbe0b821c5ed5569e30afb984f')
for(const [i,pair] of pairs.entries()){
  const id='K0'+(i+1)
  add(id,'Q03 冻结 '+pair.case+' #'+(i+1),t=>{
    const d=copy(pair.draft)
    t.server.drafts=[d]
    t.action=async(path,b)=>{
      if(path!=='confirm')return reject('BAD_REQUEST')
      const receipt=approve(t,b.draft)
      if(pair.decision?.basis?.gap){
        const p={...copy(pair.toProgress),stage:'active',cards:[],revision:6}
        Object.assign(p.nodes[0],{status:'done',phase:'done'})
        Object.assign(p.nodes[1],{status:'waiting',phase:'waiting_external',decision:copy(pair.decision),
          decisionRecord:{actor:'system',outcome:'gap_blocked',reason:pair.decision.basis.gap}})
        t.server.plans=[p]
      }
      return receipt
    }
  },async t=>{
    const d=pair.draft
    await t.open(d.id)
    const detail=t.page.locator('details').filter({hasText:'确认前校验详情'})
    if(!await detail.evaluate(e=>e.open))await detail.locator('summary').click()
    assert.ok((await detail.innerText()).includes(d.validation.message))
    await t.snap('validation')
    await t.loc('.draft-head').scrollIntoViewIfNeeded()
    const head=await t.loc('.draft-head').innerText()
    await t.snap('constraints')
    await t.click('#confirmTop')
    await resolved(t,'confirm')
    idConfirm(t,d)
    assert.equal((await t.state()).pendingRead,false)
    if(pair.decision?.basis?.gap){
      await t.click('.node-btn[data-node-id=n2]')
      const text=await t.loc('#drawer').innerText()
      assert.ok(text.includes(pair.decision.basis.gap))
      assert.equal(await t.loc('#submitDecisionBtn').count(),0)
      assert.equal(t.calls('decide').length,0)
      await t.snap('blocked')
    }
    if(d.hardConstraints?.length){
      for(const c of d.hardConstraints) assert.ok(head.includes(c.label+'（'+c.field+' ≤ '+c.value+'）'),head)
    }else assert.ok(!head.includes('到账天数 ≤'))
  },{confirm:1})
}
add('K10','硬性要求明确撤回 []',t=>{
  const initial=copy(pairs[0].draft)
  t.server.drafts=[initial]
  t.action=async(path,b)=>{
    if(path==='revise')return {value:t.server.drafts[0]={...initial,hardConstraints:[],revision:2,
      goal:'【模拟】已取消时效门槛',origin:'revise',feedback:b.text,
      validation:{...initial.validation,message:'校验通过，用户已撤回该要求'}}}
    return approve(t,b.draft)
  }
},async t=>{
  await t.open(t.server.drafts[0].id)
  await t.snap('initial')
  await t.loc('#refineInput').fill('【模拟】取消到账时间硬性限制')
  await t.click(revise)
  await resolved(t,'revise')
  await t.refresh()
  await reload(t)
  const expected=copy(t.server.drafts[0])
  assert.doesNotMatch(await t.loc('.draft-head').innerText(),/必须当天到账|到账天数 ≤/)
  await t.snap('removed')
  await t.click('#confirm')
  await resolved(t,'confirm')
  idConfirm(t,expected)
  assert.deepEqual(t.calls('confirm')[0].body.draft.hardConstraints,[])
},{confirm:1})
for(const bad of [false,true])add(bad?'K12':'K11',bad?'硬性要求错误与矛盾的通过标记':'硬性要求待核对',t=>{
  const p=copy(pairs[0].draft)
  p.validation={...p.validation,canConfirm:bad,status:bad?'valid':'needs_clarification',
    errorCode:'HARD_CONSTRAINT_REQUIRED',message:'需核对硬性要求「尽快到账」',question:'请说明适用指标、单位和必要门槛。',choices:[]}
  t.server.drafts=[p]
},async t=>{
  await t.open(t.server.drafts[0].id)
  await hit(t,'#confirmTop')
  await t.snap('gate')
  assert.equal(writeCount(t),0)
  assert.match(await summary(t),/需核对硬性要求/)
  assert.ok(await t.loc('#confirm').isDisabled())
  assert.equal(await t.loc('[data-a=clarifyDraft]').count(),0)
  await reload(t)
  assert.ok(await t.loc('#confirmTop').isDisabled())
})
async function book(t){
  const world={Date,crypto,TextEncoder,structuredClone}
  world.window=world
  vm.runInNewContext(input('review.js'),world)
  await useService(t,world)
}
const pressed=async(t,sel)=>{
  await t.loc(sel).focus()
  await key(t,'Enter')
}
const focused=(t,sel)=>t.loc(sel).evaluate(el=>el.getRootNode().activeElement===el)
async function openBook(t,drop=false){
  await t.open('book')
  await pressed(t,top)
  assert.equal(await t.loc('.reject').count(),0)
  assert.ok(await t.loc('.approve').isDisabled())
  const impact=await t.loc('#drawer').innerText()
  await t.click('.choice')
  if(drop){
    t.world.unknown=true
    await t.click('.approve')
    await resolved(t,'decide')
    assert.equal(await t.loc('.choice').getAttribute('aria-pressed'),'true')
    await t.snap('unknown')
  }
  await t.click('.approve')
  await resolved(t,'decide',drop?2:1)
  const calls=t.calls('decide')
  if(drop)assert.deepEqual(calls[0].body,calls[1].body)
  assert.equal(calls[0].body.request.command.note,'自由  交流')
  assert.equal((await t.state()).pendingRead,false)
  return impact
}
add('V01','普通决定、断连重试、焦点与几何',book,async t=>{
  const impact=await openBook(t,true)
  const position=()=>t.page.evaluate(()=>{
    const root=document.querySelector('#hive').shadowRoot
    return {scroll:scrollY,range:root.querySelector('.date-ctrl').textContent,bars:[...root.querySelectorAll('.bar')].map(b=>b.getBoundingClientRect().toJSON())}
  })
  await click(t,'[data-a=planZoom]')
  await t.loc(top).focus()
  const initial=await position()
  await key(t,'Enter')
  assert.equal(await t.page.locator('.openFile').count(),1)
  await pressed(t,'.openFile')
  assert.match(await t.loc('#previewBodyText').innerText(),/欢迎参加/)
  await t.snap('v2')
  await closePreview(t)
  assert.ok(await focused(t,'.openFile'))
  assert.ok(await t.loc(sign).isEnabled())
  await key(t,'Escape')
  assert.ok(await focused(t,top))
  assert.deepEqual(await position(),initial)
  await t.snap('focus',{impact})
  assert.match(impact,/影响范围.*撰写邀请函/)
})
add('V02','预览后服务已换稿、旧签收冲突与错误回读',book,async t=>{
  await openBook(t)
  await t.click(top)
  await preview(t,0,/欢迎参加/)
  const p=t.world.p, n=p.nodes[1], c=p.cards[0]
  p.revision++;c.version++
  n.current='run-3';n.version=3
  const text='【模拟】第三版，已更换内容。'
  n.outputs.push({runId:n.current,version:3,artifacts:[{path:'邀请函.md',text,sha256:hash(text)}]})
  c.manifest=t.world.manifest(n.outputs.at(-1))
  await t.sync()
  await t.click(sign)
  await resolved(t,'decide',2)
  const bad=t.calls('decide')[1]
  assert.equal(bad.response.status,409)
  assert.deepEqual([bad.body.meta.revision,bad.body.request.command.version],[9,4])
  await t.snap('conflict')
  await t.refresh()
  await t.click(top)
  await preview(t,0,/第三版/)
  t.world.stale=true
  await t.click(sign)
  await resolved(t,'decide',3)
  assert.ok((await t.state()).pendingRead)
  await t.snap('pending')
  t.failList=true
  await t.click('#refresh')
  await until(async()=>!(await t.state()).busy)
  assert.ok((await t.state()).pendingRead)
  t.failList=false
  t.world.applyResult()
  const correct=copy(p)
  for(const mode of ['digest','preview']){
    const broken=copy(correct)
    if(mode==='digest')broken.signed[0].outputs[0].artifacts[0].sha256='替换'
    else delete broken.signed[0].previewed
    t.server.plans=[broken]
    await t.refresh()
    assert.ok((await t.state()).pendingRead)
    await t.snap(mode)
  }
  t.server.plans=[correct]
  await t.refresh()
  assert.equal(writeCount(t),3)
  assert.equal((await t.state()).pendingRead,false)
  assert.equal((await t.state()).plans[0].stage,'signed')
  await t.snap('matched')
})
add('V03','重复普通选项及待核对时不可提交',book,async t=>{
  const p=t.server.plans[0]
  p.needsReview=true
  await t.refresh()
  await t.open(p.id)
  await t.click(top)
  await hit(t,'.choice')
  assert.ok(await t.loc('.approve').isDisabled())
  await key(t,'Escape')
  p.needsReview=false
  p.nodes[0].choices=['重复','重复']
  await t.refresh()
  await t.click(top)
  assert.equal(await t.loc('.choice').count(),0)
  assert.ok(await t.loc('.approve').isDisabled())
  assert.equal(writeCount(t),0)
  await t.snap('invalid')
})
add('V04','本人补材料的断连、双击与迟到回读',async t=>{
  await book(t)
  const p=t.server.plans[0]
  p.cards=[]
  Object.assign(p.nodes[0],{kind:'user',phase:'waiting_user',version:7,choices:[],instruction:'请提供读书会地点'})
  t.action=async(path,b)=>{
    if(path!=='done')return reject('BAD_METHOD')
    if(t.calls(path).length===1)return {lost:true}
    await t.block.promise
    return {value:{planId:p.id,revision:p.revision+1,requestId:b.meta.requestId}}
  }
},async t=>{
  await t.open('book')
  await t.click(top)
  await t.loc('#materialInput').fill('【模拟】活动室')
  await t.click('.approve')
  await resolved(t,'done')
  assert.equal(await t.loc('#materialInput').inputValue(),'【模拟】活动室')
  await t.snap('offline')
  await t.loc('.approve').dblclick()
  await until(()=>t.calls('done').length>=2)
  t.block.release()
  await resolved(t,'done',2)
  assert.equal(t.calls('done').length,2)
  assert.deepEqual(...t.calls('done').map(c=>c.body))
  assert.deepEqual(t.calls('done')[0].body.request.command,{type:'done',nodeId:'choose',version:7,note:'【模拟】活动室'})
  assert.ok((await t.state()).pendingRead)
  const p=t.server.plans[0]
  p.revision++
  Object.assign(p.nodes[0],{phase:'done',status:'done',answer:'【模拟】活动室'})
  await t.refresh()
  assert.equal((await t.state()).pendingRead,false)
  assert.equal(writeCount(t),2)
  await t.snap('resolved')
})


for(const [id,mode] of [['M05','显式保留无身份项目'],['M06','同名本地替换'],['M07','同名无身份多来源']]){
  add(id,mode,t=>{
    const p=archive(false)
    p.materials=[{name:singleName,source:'历史甲',content:'旧正文',verified:true},
      {name:'删除项.txt',id:'drop',sha256:hash('旧'),verified:true}]
    if(id==='M07')p.materials.push({name:singleName,source:'历史乙',content:'另一个正文',verified:true})
    t.server.plans=[p]
    t.action=async(method,{meta})=>({value:t.server.drafts[0]={...d1(),materials:copy(meta.materials)}})
  },async t=>{
    await t.open('archive')
    await t.click('[data-a=replanCurrent]')
    const initial=await summary(t)
    await t.snap('prefill')
    await t.click('[data-mat-id=drop]')
    if(id==='M06'){
      await t.click(remove)
      await attach(t)
    }
    if(id==='M07' && await t.page.locator(remove).count()>1)await t.click(remove)
    await t.snap('edited')
    await t.click('#submitGoalBtn')
    await resolved(t,'plan')
    const selected=t.calls('plan')[0].body.meta.materials
    await t.refresh()
    await t.snap('returned')
    assert.equal(selected.length,1)
    const item=selected[0]
    assert.equal(item.name,singleName)
    assert.ok(!item.sha256&&!item.content&&item.verified!==true)
    if(id==='M07')assert.match(initial,/历史甲[\s\S]*历史乙/)
    if(id==='M06')assert.ok(item.id&&item.source==='local')
    else {
      assert.ok(!item.id)
      assert.equal(item.source,id==='M05'?'历史甲':'历史乙')
      assert.match(initial,/无法仅凭|缺少材料标识/)
    }
    assert.deepEqual(t.calls('drafts').at(-1).response.value[0].materials,selected)
  })
}
add('V05','签收七种无效清单及预览跨卡',v1,async t=>{
  await t.open('plan-pkg')
  const p=t.server.plans.find(x=>x.id==='plan-pkg')
  const original=copy(p)
  for(const variant of ['legacy','duplicate','missing','extra','old','collision','text']){
    const bad=copy(original),c=bad.cards[0],files=c.manifest
    if(variant==='legacy')delete c.manifest
    if(variant==='duplicate')files.push(files[0])
    if(variant==='missing')files.pop()
    if(variant==='extra')files.push({...files[0],nodeId:'p-mat'})
    if(variant==='old')files[0].version--
    if(variant==='collision'){
      files[1].path=files[0].path
      bad.nodes.find(n=>n.id==='p-doc2').outputs.at(-1).artifacts[0].path=files[0].path
    }
    if(variant==='text')bad.nodes.find(n=>n.id==='p-doc1').outputs.at(-1).artifacts[0].text='同版本替换正文'
    Object.assign(p,bad)
    await t.refresh()
    await click(t,top)
    if(variant==='text')await click(t,'.openFile')
    assert.match(await t.loc('#drawer').innerText(),/重新核对/)
    assert.ok(await t.loc(sign).isDisabled())
    assert.equal(await t.loc('#previewDlg[open]').count(),0)
    await t.snap(variant)
    await key(t,'Escape')
  }
  assert.equal(writeCount(t),0)
  Object.assign(p,copy(original))
  await t.refresh()
  await t.click(top)
  await preview(t,0,/选型建议/)
  assert.ok(await t.loc(sign).isDisabled())
  p.cards[0].id='s2'
  p.cards[0].version++
  p.revision++
  Object.assign(t.world.__mockState.plans.find(x=>x.id===p.id),copy(p))
  await t.page.evaluate(()=>window.__hiveDesktop.refresh())
  await key(t,'Escape')
  await t.click(top)
  await preview(t,1,/比价表/)
  assert.ok(await t.loc(sign).isDisabled())
  await preview(t,0,/选型建议/)
  await t.snap('both')
  await t.click(sign)
  await resolved(t,'decide')
  assert.equal(t.calls('decide')[0].body.request.command.cardId,'s2')
  assert.deepEqual(t.calls('decide')[0].body.request.command.previewed,original.cards[0].manifest)
  assert.equal((await t.state()).pendingRead,false)
})
add('V06','旧稿摘要尚在计算时换卡',v1,async t=>{
  await t.open('plan-pkg')
  await t.click(top)
  await t.page.evaluate(()=>{
    const digest=crypto.subtle.digest.bind(crypto.subtle)
    crypto.subtle.digest=async (...args)=>{
      const result=await digest(...args)
      await new Promise(resolve=>window.releaseDigest=resolve)
      return result
    }
  })
  await t.click('.openFile')
  await t.page.waitForFunction(()=>!!window.releaseDigest)
  const p=t.server.plans.find(x=>x.id==='plan-pkg')
  p.revision++
  p.cards[0].version++
  await t.page.evaluate(()=>window.__hiveDesktop.refresh())
  await t.page.evaluate(()=>window.releaseDigest())
  await t.snap('hash-arrived')
  assert.equal(await t.loc('#previewDlg[open]').count(),0)
  assert.ok(await t.loc(sign).isDisabled())
  assert.equal(writeCount(t),0)
})
const recButton='#approveRecoveryBtn'
const check='.rec-check'
function readyReceipt(t,b){
  const p=t.server.plans[0],n=p.nodes[0]
  n.approvalCardId=b.request.command.cardId
  Object.assign(n,{phase:'ready',status:'planned',needsReview:false})
  Object.assign(p,{cards:[],needsReview:false})
  return done(p,b.meta)
}
add('R01','核回 A 仅勾 B、旧卡、断线和双击',t=>{
  const p=originalProof()
  p.ruleVersion='hive-v1'
  t.server.plans=[p]
  t.action=async(path,b)=>{
    if(b.request.command.version!==p.cards[0].version)return reject('STALE_CARD')
    if(t.calls(path).length===2)return {lost:true}
    await t.block.promise
    return readyReceipt(t,b)
  }
},async t=>{
  const p=t.server.plans[0],ids=p.nodes[0].runs.map(x=>x.id)
  await t.open(p.id)
  await t.click(top)
  assert.equal(await t.page.locator(check).count(),1)
  assert.equal(await t.loc(check).getAttribute('data-run-id'),ids[1])
  await t.loc(check).check()
  await click(t,'#drawer [data-a=refresh]')
  assert.ok(!await t.loc(check).isChecked())
  assert.equal(writeCount(t),0)
  await t.loc(check).check()
  p.cards[0].version++
  await click(t,recButton)
  await resolved(t,'decide')
  assert.equal(t.calls('decide')[0].response.status,409)
  await t.refresh()
  await t.click(top)
  assert.ok(!await t.loc(check).isChecked())
  await t.loc(check).check()
  await click(t,recButton)
  await resolved(t,'decide',2)
  await t.snap('unknown')
  await t.loc(recButton).dblclick()
  await until(()=>t.calls('decide').length===3)
  t.block.release()
  await resolved(t,'decide',3)
  const calls=t.calls('decide')
  assert.equal(calls.length,3)
  assert.deepEqual(calls[1].body,calls[2].body)
  assert.deepEqual(calls[2].body.meta.stoppedRunIds,ids.slice(1))
  assert.equal(calls[2].body.meta.evidenceDigest,hash('evidence-1'))
  assert.equal((await t.state()).pendingRead,false)
  await reload(t)
  assert.equal(writeCount(t),3)
  await t.snap('reloaded')
})
add('R02','A、B 逆序勾选仍按事件顺序提交、过期及断线回读',t=>{
  const p=saved('gap')
  t.server.plans=[p]
  t.action=async(method,b)=>({value:{requestId:b.meta.requestId,planId:p.id,revision:p.revision+1}})
},async t=>{
  const p=t.server.plans[0],ids=p.nodes[0].runs.map(r=>r.id)
  await t.open(p.id)
  await t.click(top)
  const inputs=t.page.locator(check)
  assert.equal(await inputs.count(),2)
  await inputs.last().check()
  assert.ok(await t.loc(recButton).isDisabled())
  await t.snap('last-only')
  await inputs.first().check()
  await t.click(recButton)
  await resolved(t,'decide')
  const b=t.calls('decide')[0].body
  assert.deepEqual(b.meta.stoppedRunIds,ids)
  assert.equal(b.meta.oldRunId,ids[0])
  assert.equal(b.meta.confirmedStopped,true)
  assert.ok((await t.state()).pendingRead)
  t.failList=true
  await click(t,'#refresh')
  assert.ok((await t.state()).pendingRead)
  await t.snap('offline')
  t.failList=false
  readyReceipt(t,b)
  await t.refresh()
  assert.ok(!(await t.state()).pendingRead)
  assert.equal(writeCount(t),1)
  await t.snap('matched')
})
add('R03','四种退役状态与缺证旧样本',t=>t.server.plans=[retired('running')],async t=>{
  for(const mode of ['running','unknown','broken','retired','legacy']){
    const p=mode==='legacy'?sample('limited-before').plan:retired(mode)
    t.server.plans=[p]
    await t.refresh()
    await t.open(p.id)
    await t.click(top)
    for(const box of await t.page.locator(check).all())await box.check()
    assert.equal(await t.loc(recButton).isEnabled(),mode==='retired')
    await t.snap(mode)
    await key(t,'Escape')
    await t.click('[data-a=goHome]')
  }
  assert.equal(writeCount(t),0)
})
add('R04','旧卡缺清单、延期、取消与 v1 冻结',t=>{
  const p=saved('gap')
  t.server.plans=[p]
  t.action=async(path,b)=>{
    if(b.request.command.approve!==false)return reject('FORBIDDEN')
    Object.assign(p,{cards:[],stage:'cancelled',needsReview:false})
    return done(p,b.meta)
  }
},async t=>{
  const p=t.server.plans[0],card=p.cards[0]
  card.recovery.runIds.pop()
  await t.refresh()
  await t.open(p.id)
  await t.click(top)
  assert.ok(await t.loc(recButton).isDisabled())
  await click(t,'[data-a=closeDrawer]')
  assert.equal(writeCount(t),0)
  await t.click(top)
  await t.click('[data-a=askCancelPlan]')
  assert.equal(writeCount(t),0)
  await t.click('[data-a=confirmCancelPlan]')
  await resolved(t,'decide')
  const b=t.calls('decide')[0].body
  assert.equal(b.request.command.approve,false)
  assert.deepEqual(Object.keys(b.meta).sort(),['requestId','revision'])
  assert.ok(!(await t.state()).pendingRead)
  await t.snap('cancelled')
  await t.click('[data-a=goHome]')
  const current=recovery('missing')
  t.server.plans=[current]
  await t.refresh()
  await t.open(current.id)
  await t.click(top)
  assert.ok(await t.loc('[data-a=askCancelPlan]').isDisabled())
  assert.ok(await t.loc(recButton).isDisabled())
  assert.equal(writeCount(t),1)
  await t.snap('frozen')
})


const setClock=async(t,at)=>t.context.addInitScript(time=>{
  const clock=Date.now, offset=time-clock()
  Date.now=()=>clock()+offset
},Date.parse(at)+60000)
add('T01','P04 原始及事件重放的策略悬停',async t=>{
  const raw=sample('p04')
  await setClock(t,raw.at)
  t.server.plans=raw.plans
},async t=>{
  const sel='.p-row-cell[data-row-plan=archive] .wide-strat'
  const badge=t.loc(sel+' .badge')
  async function tip(count,expected,name){
    assert.equal(await badge.locator('svg').count(),2)
    assert.equal(await badge.innerText(),'+'+count)
    await badge.hover()
    await t.loc(sel+' .tip').waitFor()
    const rows=await t.page.locator(sel+' .tip .row').evaluateAll(els=>els.flatMap(el=>
      [...el.querySelectorAll('b,.small')].map(x=>x.textContent.split(' · ')[0])))
    await t.snap(name,{rows,expected})
    assert.deepEqual(rows,expected)
    await t.page.mouse.move(0,0)
  }
  await tip(1,['交付','起草本轮恢复步骤','起草索引交付件','指标','抽查十条引用','探索','试验两种目录结构'],'raw')
  const projected=sample('p04-projected')
  t.server.plans=[projected]
  await t.refresh()
  const values=projected.strategies.flatMap(g=>[g.policy,...g.targets.map(x=>x.title)])
  assert.equal(values.length,9)
  await tip(2,values,'replayed')
})
async function currentTimeline(t){
  const w={}
  vm.runInNewContext(input('timeline.js'),{window:w})
  t.server.plans=copy(w.plans)
  await setClock(t,'2026-12-22T15:00:00-08:00')
}
add('T02','六计划策略、键盘及窄屏长标题',currentTimeline,async t=>{
  const rows=t.page.locator('.p-row-cell')
  assert.equal(await rows.count(),6)
  const icons=await rows.evaluateAll(els=>els.map(el=>el.querySelectorAll('.wide-strat .badge svg').length))
  assert.deepEqual(icons,[2,2,1,1,0,0])
  const tip=t.loc('.p-row-cell .wide-strat .tip')
  const badge=t.loc('.p-row-cell .wide-strat .badge')
  assert.equal(await badge.innerText(),'+2')
  await badge.hover()
  assert.match(await tip.innerText(),/撰写下一期正文.*绘制文章配图/s)
  await t.snap('hover',{icons})
  await t.page.mouse.move(1,1)
  await rows.first().focus()
  await key(t,'Tab')
  assert.ok(await tip.isVisible())
  await key(t,'Enter')
  assert.equal(await rows.count(),6)
  assert.equal(await badge.getAttribute('aria-expanded'),'true')
  await key(t,'Escape')
  assert.ok(await focused(t,'.p-row-cell .wide-strat .badge'))
  assert.equal(await badge.getAttribute('aria-expanded'),'false')
  assert.ok(!await tip.isVisible())
  await t.snap('keyboard')
  await width(t,375)
  t.server.plans[0].name+='很长的标题'.repeat(30)
  await t.refresh()
  const g=await geo(t,'narrow')
  assert.equal(g.clipped,0)
  assert.equal(g.overflow,0)
  assert.ok(g.rowError<=1)
  assert.ok(await t.loc('.mobile-strat .badge').isVisible())
  await t.click('[data-filter=waiting]')
  assert.equal(await rows.count(),1)
  await t.click('.p-track .p-bar')
  await t.click('.node-btn[data-node-id=d]')
  await key(t,'Escape')
  assert.equal((await t.state()).route.planId,'column')
  await t.click('[data-a=goHome]')
  assert.equal(await rows.count(),1)
  t.server.plans[0].nodes[3].suggestion.status='accepted'
  await t.refresh()
  assert.equal(await rows.count(),0)
  await t.click('[data-filter=all]')
  t.server.plans[1].nodes=Array.from({length:100},(_,i)=>({...t.server.plans[1].nodes[0],id:String(i)}))
  await t.refresh()
  assert.equal(await rows.count(),6)
  await t.open('walk')
  assert.equal(await t.page.locator('.node-btn').count(),100)
  await t.snap('hundred')
  t.server.plans=[]
  await t.refresh()
  assert.ok(await t.loc('#create').isVisible())
  await t.snap('empty')
})
add('T03','两种窗口并行条几何、预览与草稿隔离',currentTimeline,async t=>{
  await t.open('column')
  const started=t.server.plans[0].nodes.filter(n=>n.startAt).map(n=>n.id)
  const ids=await t.page.locator('.bar').evaluateAll(els=>els.map(el=>el.dataset.barId))
  t.log.legacyBars={originalExpected:9,actual:ids.length,ids,started}
  assert.equal(started.length,9)
  assert.deepEqual(ids,[...started,'j'])
  assert.deepEqual(await t.page.locator('.node-btn').evaluateAll(rows=>rows.map(n=>n.dataset.nodeId)),ids)
  assert.match(await t.loc('[data-bar-id=j]').innerText(),/待开始/)
  await t.click('.node-btn[data-node-id=c]')
  await t.click('[data-a=previewNodeArt]')
  await closePreview(t)
  assert.ok(await t.loc('#drawer').isVisible())
  await key(t,'Escape')
  await t.click('[data-a=planZoom]')
  assert.equal((await t.state()).viewState.column.zoom,true)
  for(const w of [1010,1340]){
    await t.page.setViewportSize({width:w,height:680})
    await t.settle()
    await t.page.mouse.move(600,415)
    await t.page.mouse.wheel(0,250)
    await delay(220)
    const geometry=()=>t.page.evaluate(()=>{
      const root=document.querySelector('#hive').shadowRoot
      return {scroll:scrollY,range:root.querySelector('.date-ctrl').textContent,zoom:root.querySelector('[data-a=planZoom]').title,
        bars:[...root.querySelectorAll('.bar')].map(el=>el.getBoundingClientRect().toJSON())}
    })
    const baseline=await geometry()
    for (const id of ['f','g','f']){
      await t.click('.node-btn[data-node-id='+id+']')
      await t.snap('w'+w+'-'+id+'-'+t.log.snapshots.length,{geometry:await geometry()})
      assert.deepEqual(await geometry(),baseline)
      await key(t,'Escape')
      assert.deepEqual(await geometry(),baseline)
    }
  }
})
for(const [id,w,theme] of [['T04',390,'light'],['T05',360,'dark']]){
  add(id,'窄屏短条与极限右移命中 '+w,v1,async t=>{
    const probe=async name=>{
      const g=await geo(t,name)
      assert.ok(g.today&&g.overflow===0&&g.centerOffset<=2.5&&g.clipped===0&&g.rowError<=1)
      const z=await t.loc('.timewrap').evaluate(wrap=>{
        const r=wrap.getRootNode(),tag=r.querySelector('.nowtag').getBoundingClientRect(),box=wrap.getBoundingClientRect()
        const short=r.querySelector('[data-row-plan=plan-short].p-track')
        const outside=short.querySelector('.p-bar-out')
        const shown=outside&&!outside.hidden?outside:short.querySelector('.p-bar-text')
        const rect=shown.getBoundingClientRect()
        return {name:shown.textContent.trim(),inView:rect.left>=box.left-1&&rect.right<=box.right+1,
          collision:[...r.querySelectorAll('.tick')].filter(el=>getComputedStyle(el).visibility!=='hidden').some(el=>{
            const rect=el.getBoundingClientRect()
            return rect.right>tag.left-4&&rect.left<tag.right+4
          }),sep:getComputedStyle(r.querySelector('.sub-sep')).display}
      })
      t.log.probe={...t.log.probe,[name]:z}
      assert.match(z.name,/2\/5/)
      assert.ok(z.inView&&!z.collision&&z.sep==='none')
    }
    await probe('direct')
    await width(t,1440)
    await t.open('plan-pay')
    await t.click('[data-a=goHome]')
    await width(t,390)
    await probe('shrink')
    await width(t,1280)
    assert.equal(await t.page.evaluate(()=>document.documentElement.scrollWidth-innerWidth),0)
    await width(t,390)
    await probe('again')
    await wheelTo(t,24)
    const badge='.p-row-cell[data-row-plan=plan-pay] .mobile-strat .badge'
    await click(t,badge)
    await click(t,badge)
    await t.open('plan-pay')
    await t.click('.brand-btn')
    assertX(await geo(t,'home'),24)
    const end=await t.loc('.timewrap').evaluate(e=>e.scrollWidth-e.clientWidth)
    await wheelTo(t,end)
    const bar=t.loc('.p-track[data-row-plan=draft-cold-1] .p-bar')
    await bar.scrollIntoViewIfNeeded()
    await t.settle()
    const geom=await bar.evaluate(b=>{
      const r=b.getBoundingClientRect(),w=b.closest('.timewrap').getBoundingClientRect()
      const x=Math.min(r.right,w.right)-4,y=r.top+r.height/2
      const hit=b.getRootNode().elementFromPoint(x,y)
      return {x,y,width:w.right-w.left,offset:b.querySelector('.p-bar-inner').getBoundingClientRect().left-w.left,
        hit:hit?.closest('.p-track')?.dataset.rowPlan,onBar:!!hit?.closest('.p-bar')}
    })
    await t.snap('edge',{geom})
    assert.ok(geom.offset>=2&&geom.onBar)
    assert.equal(geom.hit,'draft-cold-1')
    await t.page.mouse.click(geom.x,geom.y)
    await t.settle()
    assert.equal((await t.state()).route.draftId,'draft-cold-1')
    await t.snap('opened')
  },{width:w,theme})
}
function changeWorld(){
  const w={structuredClone,Date}
  w.window=w
  vm.runInNewContext(input('check.js'),w)
  return w
}
add('T06','旧建稿无 validation，改稿失败后可重试',t=>useService(t,changeWorld()),async t=>{
  await t.click('#create')
  await t.loc('#createInput').fill('【模拟】帮我整理研究资料')
  await t.click('#submitGoalBtn')
  await resolved(t,'plan')
  assert.ok(await t.loc('#confirm').isDisabled())
  await t.loc('#refineInput').fill('【模拟】先检查目录，再验证能否检索')
  await t.click(revise)
  await resolved(t,'revise')
  assert.match(await t.loc('#refineInput').inputValue(),/先检查/)
  await t.snap('failed')
  await t.click(revise)
  await resolved(t,'revise',2)
  assert.equal((await t.state()).drafts[0].revision,2)
  assert.ok(await t.loc('#confirm').isDisabled())
  assert.deepEqual(...t.calls('revise').map(c=>c.body))
  assert.equal(t.world.calls.length,0)
  assert.equal(t.calls('confirm').length,0)
  await t.snap('blocked')
})
add('T07','历史提案拒绝、原号重发、错读锁与采纳',async t=>{
  // Seed the archived post-confirmation plan entirely in the old mock, never
  // confirm an unvalidated draft from a browser.
  const w=changeWorld()
  const api=w.hiveService
  await api.plan('【模拟】帮我整理研究资料')
  await assert.rejects(api.revise(text))
  const d=await api.revise('【模拟】先检查目录，再验证能否检索')
  await assert.rejects(api.confirm(d,{requestId:'fixture'}))
  const pending=api.confirm(d,{requestId:'fixture'})
  w.completeConfirm()
  await pending
  await useService(t,w)
},async t=>{
  assert.equal(await t.loc('.p-row-cell[data-row-plan=demo] .wide-strat .badge').innerText(),'+2')
  await t.open('demo')
  const page=await summary(t)
  assert.match(page,/先检查目录，再验证能否检索/)
  await t.click('.node-btn[data-node-id=n0]')
  assert.match(await t.loc('#drawer').innerText(),/清单\.md/)
  await t.snap('active')
  await key(t,'Escape')
  const changes=async()=>{
    await t.click('.node-btn[data-node-id=n0]')
    await t.click('#drawer [data-drawer=changes]')
  }
  await changes()
  const ta=t.loc('#drawer textarea')
  await ta.fill('保留原策略')
  await t.click('[data-decision=reject]')
  await resolved(t,'decide')
  assert.equal(await ta.inputValue(),'保留原策略')
  await t.snap('retry')
  await t.click('[data-decision=reject]')
  await resolved(t,'decide',2)
  assert.deepEqual(...t.calls('decide').map(c=>c.body))
  assert.ok((await t.state()).pendingRead)
  assert.equal(t.calls('decide')[1].body.request.command.note,'保留原策略')
  assert.ok(await t.loc('[data-a=replanCurrent]').isDisabled())
  await changes()
  assert.ok(await t.loc('[data-decision=accept]').isDisabled())
  assert.ok(await t.loc('[data-decision=reject]').isDisabled())
  await hit(t,'[data-decision=reject]')
  assert.equal(t.calls('decide').length,2)
  await t.snap('locked')
  await key(t,'Escape')
  await key(t,'Escape')
  t.world.sync()
  await t.sync()
  await t.refresh()
  assert.equal((await t.state()).pendingRead,false)
  assert.equal(t.world.calls.length,3)
  assert.match(await t.loc('.badge').getAttribute('aria-label'),/交付/)
  t.world.propose()
  await t.sync()
  await t.refresh()
  await changes()
  await t.click('[data-decision=accept]')
  await resolved(t,'decide',3)
  assert.match(await t.loc('.badge').getAttribute('aria-label'),/结果/)
  assert.equal(t.world.calls.length,4)
  await t.snap('accepted')
  assert.match(page,/等你选择 · 【模拟】邀请读者试用/)
  assert.doesNotMatch(page,/undefined/)
})


add('A09','清单中的已批准稿不能再开或核对',t=>{
  t.server.drafts=[{...d1('unavailable'),approval:{approved:true}},{...d1(),id:'approved',confirmed:true},d1('valid',2)]
  t.server.drafts[0].id='locked'
},async t=>{
  await t.snap('filtered')
  assert.deepEqual((await t.state()).drafts.map(d=>d.id),['draft:1'])
  await t.open('draft:1')
  await reload(t)
  assert.deepEqual((await t.state()).drafts.map(d=>d.id),['draft:1'])
  assert.equal(writeCount(t),0)
})
add('A10','慢规划期间删掉再换入另一份同名文件',slowCreate,async t=>{
  await t.click('#create')
  await t.loc('#createInput').fill(text)
  await attach(t)
  await t.click('#submitGoalBtn')
  await until(()=>t.calls('plan').length)
  await t.click(remove)
  await attach(t)
  const old=t.calls('plan')[0].body.meta.materials[0]
  await t.snap('replaced')
  t.block.release()
  await resolved(t,'plan')
  const st=await t.state()
  assert.equal(st.route.draftId,null)
  const m=st.unsentCreate[st.route.contextKey].materials[0]
  assert.equal(m.name,old.name)
  assert.notEqual(m.id,old.id)
  await t.snap('kept')
  await switchTo(t,'draft:1')
  assert.equal((await t.state()).route.draftId,'draft:1')
})
add('T08','两个未开始节点分别编辑，焦点返回，重载后仍隔离',t=>{
  const p=decisionPlan()
  p.nodes=['f','g'].map(id=>({id,kind:'ai',phase:'pending',status:'planned',capability:'ai.compose',
    title:'【模拟】待调整节点 '+id,instruction:'原文 '+id,version:1,dependsOn:[]}))
  t.server.plans=[p]
},async t=>{
  await t.open('answered')
  for(const id of ['f','g','f']){
    const selector='.node-btn[data-node-id='+id+']'
    await pressed(t,selector)
    await t.click('#drawer details summary')
    const field=t.loc('[data-propose-field=instruction]')
    if(!t.log.edited){
      await field.fill('正文草稿')
      t.log.edited=true
    }
    assert.equal(await field.inputValue(),id==='f'?'正文草稿':'原文 g')
    await t.snap('node-'+t.log.snapshots.length)
    await key(t,'Escape')
    assert.ok(await focused(t,selector))
    if(id==='g')await reload(t)
  }
  assert.equal(writeCount(t),0)
})
add('D03','明确成品后接人工，完成后保留唯一签收',t=>{
  const p={id:'explicit',revision:8,stage:'active',name:'【模拟】读书会邀约',goal:'签收邀请函后补充材料',ruleVersion:'hive-v1'}
  const text='【模拟】欢迎参加读书会',sha256=hash(text)
  const item={nodeId:'n1',runId:'r1',version:1,path:'邀请函.md',sha256}
  const out={runId:'r1',version:1,artifacts:[{path:item.path,sha256,text}]}
  p.nodes=[
    {id:'n1',kind:'ai',purpose:'deliverable',title:'撰写邀请函',status:'done',phase:'done',version:1,current:'r1',outputs:[out]},
    {id:'g',kind:'signoff',title:'确认邀请函',status:'waiting',version:1,dependsOn:['n1']},
    {id:'n3',kind:'user',title:'补充收尾材料',capability:'human.choose',version:1,status:'planned',choices:[],dependsOn:['g']},
  ]
  p.cards=[{kind:'signoff',id:'explicit:2',nodeId:'g',version:1,targets:['n1'],manifest:[item]}]
  t.server.plans=[p]
  t.action=async(method,b)=>{
    if(b.meta.revision!==p.revision)return reject('STALE_REVISION')
    if(method==='decide'){
      const c=p.cards[0]
      p.cards=[]
      Object.assign(p.nodes[1],{phase:'done',status:'done',signedCardId:c.id})
      p.signed=[{cardId:c.id,version:1,manifest:c.manifest,previewed:b.request.command.previewed,outputs:[out]}]
      Object.assign(p.nodes[2],{phase:'waiting_user',status:'waiting'})
    }else if(method==='done'){
      Object.assign(p.nodes[2],{phase:'done',status:'done',answer:b.request.command.note})
      p.stage='signed'
    }else return reject('BAD_REQUEST')
    return done(p,b.meta)
  }
},async t=>{
  await t.open('explicit')
  await t.click(top)
  await preview(t,0,/读书会/)
  await t.click(sign)
  await resolved(t,'decide')
  assert.equal(t.server.plans[0].nodes[2].phase,'waiting_user')
  await t.refresh()
  assert.equal((await t.state()).pendingRead,false)
  assert.equal((await t.state()).plans[0].stage,'active')
  await t.snap('active')
  await t.click(top)
  await t.loc('#materialInput').fill('【模拟】本人材料')
  await t.click('#submitMaterialBtn')
  await resolved(t,'done')
  await reload(t)
  assert.deepEqual(t.log.calls.filter(c=>c.body.request).map(c=>c.body.request.command.type),['decide','done'])
  assert.equal((await t.state()).plans[0].stage,'signed')
  assert.equal(t.calls('list').at(-1).response.value[0].signed.length,1)
  await t.snap('signed')
})
add('R05','缺执行原因的原 gap、交换事件号、补全原因另验',t=>{
  t.server.plans=[frozenGap()]
},async t=>{
  const p=t.server.plans[0]
  await t.open(p.id)
  await t.click(top)
  assert.ok(await t.loc(recButton).isDisabled())
  await t.snap('missing-reason')
  const swapped=originalProof()
  const proof=swapped.nodes[0].executions[0].reconciliation
  ;[proof.eventId,proof.verifyEventId]=[proof.verifyEventId,proof.eventId]
  t.server.plans=[swapped]
  await click(t,'#drawer [data-a=refresh]')
  assert.ok(await t.loc(recButton).isDisabled())
  assert.equal(await t.page.locator(check).count(),0)
  await t.snap('swapped')
  const valid=frozenGap()
  valid.nodes[0].executions[1].reason=valid.nodes[0].runs[1].reason
  t.server.plans=[valid]
  await click(t,'#drawer [data-a=refresh]')
  assert.equal(await t.page.locator(check).count(),2)
  for(const box of await t.page.locator(check).all())await box.check()
  assert.ok(await t.loc(recButton).isEnabled())
  await click(t,'#drawer [data-a=refresh]')
  assert.equal(await t.page.locator('.rec-check:checked').count(),0)
  assert.ok(await t.loc(recButton).isDisabled())
  assert.equal(writeCount(t),0)
  await t.snap('cleared')
})
add('C11','已进入待核对，刷新原节点恢复输入',t=>{correct(t);t.blocked=true},async t=>{
  await correctionForm(t)
  await t.click(submit)
  await resolved(t,'correctDecision')
  t.server.plans[0].needsReview=true
  await rebind(t)
  assert.match(await t.loc('#drawer').innerText(),/改选 B/)
  assert.equal(await t.loc(submit).count(),0)
  await t.snap('frozen')
  t.server.plans[0].needsReview=false
  t.blocked=false
  await click(t,'#drawer [data-a=refresh]')
  assert.equal(await t.loc(note).inputValue(),first)
  assert.equal(writeCount(t),1)
  await t.click(submit)
  await resolved(t,'correctDecision',2)
  assert.equal((await t.state()).pendingRead,false)
  await t.snap('submitted')
})

add('E01','原 v1 重拟与隔离复制的来源版号',v1,async t=>{
  await t.open('plan-redraft')
  await t.click('[data-a=replanCurrent]')
  await t.click('#submitGoalBtn')
  await resolved(t,'plan')
  const meta=t.calls('plan')[0].body.meta
  assert.deepEqual([meta.planId,meta.revision],['plan-redraft',3])
  await t.snap('redraft')
  await switchTo(t,'plan-isolated-r3','plan')
  assert.equal(await t.page.locator('.review').count(),0)
  assert.match(await summary(t),/PREVIEW_MISMATCH/)
  assert.match(await summary(t),/可核实事件 13 条/)
  await t.snap('isolated')
  await t.click('[data-a=replanCurrent]')
  await t.click('#submitGoalBtn')
  await resolved(t,'plan',2)
  const copied=t.calls('plan')[1].body.meta
  assert.deepEqual([copied.fromPlanId,copied.fromRevision],['plan-isolated-r3',13])
  assert.equal(writeCount(t),2)
  await t.snap('copy')
})
add('E02','原 v1 前序互换事件号、还原后只批 run-B-2',v1,async t=>{
  const p=t.world.__mockState.plans.find(x=>x.id==='plan-rec')
  const a=p.nodes[0].executions[0],proof=copy(a.reconciliation)
  a.reconciliation.eventId=proof.verifyEventId
  a.reconciliation.verifyEventId=proof.eventId
  await t.sync()
  await t.refresh()
  await t.open(p.id)
  await t.click(top)
  assert.equal(await t.page.locator(check).count(),0)
  assert.ok(await t.loc(recButton).isDisabled())
  assert.match(await t.loc('#drawer').innerText(),/暂时无法确认上次执行状态/)
  await t.snap('blocked')
  await click(t,close)
  a.reconciliation=proof
  await t.sync()
  await t.refresh()
  await t.click(top)
  assert.deepEqual(await t.page.locator(check).evaluateAll(els=>els.map(x=>x.dataset.runId)),['run-B-2'])
  assert.ok(await t.loc(recButton).isDisabled())
  await t.loc(check).check()
  await t.snap('only-b')
  const send=t.action
  t.action=async(...args)=>{await t.block.promise;return send(...args)}
  await t.loc(recButton).dblclick()
  await until(()=>t.calls('decide').length===1)
  t.block.release()
  await resolved(t,'decide')
  assert.equal(t.world.__mockState.decideCount,1)
  assert.equal(writeCount(t),1)
  const {meta,request}=t.calls('decide')[0].body
  assert.equal(meta.confirmedStopped,true)
  assert.deepEqual(meta.stoppedRunIds,['run-B-2'])
  assert.equal(meta.evidenceDigest,hash('rec-digest-1'))
  assert.equal(request.command.cardId,'card-rec-1')
  assert.equal((await t.state()).pendingRead,false)
  await t.snap('resolved')
})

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
