// 【模拟】五项计划和交流会，使用候选的 HTTP、SQLite、桌面和 Chrome。
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from '../../../dist/connect/browser/node_modules/playwright/index.mjs'
import { fixture, mock, meta, v1Node, sign } from './fixture.mjs'
import { save, waitUntil, signedReady } from './candidate-fixture.mjs'
const subjects = ['收款工具调研', '冷链评估', '周末读书会', '露营物资', '预算复查']
const targets = ['核对时效', '核对费用', '确定范围', '整理反馈', '补充说明']
const fields = ['时间', '指标', '探索', '反馈', '反馈']
const goal = '【模拟】筹备一场 40 人交流会'
const change = '改成 5 天，增加预算审批步骤，交付预算表和执行清单'
// Also preserve the unjoined response and original 409. The second model response
// explicitly uses the budget table as input to its execution checklist.
const parallel = process.argv.includes('--parallel')
const makeStep = (title, policy = '反馈') => v1Node(title, [], policy, [], 'none')
const budgetText = '【模拟】B-040 场地 1200 元，B-041 茶歇 400 元，合计 1600 元'
const execution = []
const plans = []
const model = mock([], async (prompt) => {
  const packet = JSON.parse(prompt.split('\n').at(-1))
  execution.push(packet)
  if (packet.instruction.includes('按已核定的预算行号')) {
    assert(JSON.stringify(packet.inputs).includes(budgetText))
    return { text: '【模拟】首日确认场地 B-040，第三日确认茶歇 B-041，第五日举办交流会' }
  }
  if (packet.instruction.includes('给每笔支出分配行号')) return { text: budgetText }
  return { text: '【模拟】结果' }
})
let count = 0
const serviceModel = async (prompt, schema, ...rest) => {
  const r = await model(prompt, schema, ...rest)
  if (schema.properties.nodes) {
    const idx = count++
    const input = idx < 5 ? '【模拟】' + subjects[idx] : goal
    const nodes =
      idx === 0
        ? [...targets.map((t, i) => makeStep(t, fields[i])), v1Node('调研结论', [1, 2, 3, 4, 5])]
        : idx === 4
          ? [v1Node('预算复查清单')]
          : idx < 5
            ? [makeStep(subjects[idx] + '资料'), v1Node('交付稿', [1])]
            : idx === 5
              ? [makeStep('确认参会名单'), v1Node('活动方案', [1])]
              : [
                  makeStep('确认参会名单'),
                  v1Node('预算审批', [1], '反馈', ['批准', '暂缓'], 'none'),
                  parallel
                    ? v1Node('预算表', [2])
                    : {
                        ...v1Node('预算表', [2]),
                        instruction: '按本人审批的上限，给每笔支出分配行号，列出场地和茶歇费用。',
                      },
                  parallel
                    ? v1Node('执行清单', [2])
                    : {
                        ...v1Node('执行清单', [3]),
                        instruction: '按已核定的预算行号列出五天内的执行事项，逐项标注对应支出。',
                      },
                ]
    r.value = {
      ...r.value,
      name: idx === 6 ? '【模拟】5 天交流会' : input,
      goal: idx === 6 ? goal + '，' + change : input,
      minutes: idx === 6 ? 7200 : 30,
      nodes,
    }
    plans.push({ input: prompt, output: structuredClone(r.value) })
  }
  return r
}
const browser = await chromium.launch({ channel: 'chrome' })
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
const row = {
  execution,
  plans,
  parallel,
  source: '【模拟】计划、目标、文件名与模型响应。真实本机 HTTP、SQLite、Chrome 和正式页面',
  chrome: browser.version(),
  errors: [],
  steps: [],
  requests: [],
  layouts: [],
}
const f = await fixture(serviceModel, row.source)
const scoped = f.service.planning.openScoped.bind(f.service.planning)
f.service.planning.openScoped = (...args) => {
  const engine = scoped(...args)
  const original = engine.revise.bind(engine)
  engine.revise = async (...params) => {
    try {
      return await original(...params)
    } catch (error) {
      row.plannerError = error.stack
      throw error
    }
  }
  return engine
}
page.on('pageerror', (e) => row.errors.push(e.message))
page.setDefaultTimeout(4000)
const q = (s) => page.locator(s).first()
const shot = async (label) => {
  await page.screenshot({ path: join(process.env.HIVE_REPORT, 'portfolio-' + label + '.png') })
  row.steps.push({ label, text: await q('#hive').innerText() })
}
async function submit(path, selector) {
  const res = page.waitForResponse((r) => r.url() === f.url + '/api/' + path)
  await q(selector).click()
  const reply = await res
  const entry = {
    path,
    status: reply.status(),
    request: reply.request().postDataJSON(),
    body: await reply.json(),
  }
  row.requests.push(entry)
  assert.equal(entry.status, 200, JSON.stringify(entry.body))
  return entry.body
}
const layout = async (tag) => {
  await q('.p-row-cell').waitFor()
  await delay(270)
  const measured = await q('.portfolio').evaluate((chart) => {
    const tw = chart.querySelector('.timewrap'),
      r = tw.getBoundingClientRect(),
      line = tw.querySelector('.gridline.current').getBoundingClientRect()
    return {
      width: innerWidth,
      offset: tw.scrollLeft,
      line: line.left,
      bounds: [r.left, r.right],
      today: line.left >= r.left && line.left <= r.right,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      rows: [...chart.querySelectorAll('.p-row-cell')].map((el, i) => {
        const tr = chart.querySelectorAll('.p-track')[i]
        return {
          id: el.dataset.rowPlan,
          track: tr.dataset.rowPlan,
          delta: Math.abs(el.getBoundingClientRect().top - tr.getBoundingClientRect().top),
          title: el.innerText,
          bar: tr.innerText,
        }
      }),
    }
  })
  row.layouts.push({ tag, ...measured })
  assert(measured.rows.every((r) => r.id === r.track && r.delta < 2))
  assert.equal(measured.overflow, 0)
  await shot(tag)
  return measured
}
try {
  const ids = []
  for (let i = 0; i < 5; i++) {
    const draft = await f.ui.plan('【模拟】' + subjects[i], {
      ...meta(),
      materials: [{ name: '【模拟】附件' + i, id: 'quote' + i }],
    })
    assert(draft.validation.canConfirm, JSON.stringify(draft.validation))
    await f.ui.confirm(draft, meta())
    ids.push(draft.id)
  }
  const ready = await waitUntil(async () => {
    const p = (await f.ui.list()).find((p) => p.id === ids[4])
    return signedReady(p) && p
  })
  await f.ui.decide(ready.id, sign(ready), meta(ready.revision))
  row.initial = await f.ui.list()
  const active = row.initial.find((p) => p.id === ids[0])
  assert.equal(active.strategies.length, 4)
  assert.equal(active.strategies.flatMap((s) => s.targets).length, 5)
  const response = await page.goto(f.url + '/#' + f.token)
  row.csp = response.headers()['content-security-policy']
  assert(row.csp.includes("script-src 'self';"))
  const home = await layout('01-home')
  assert.equal(home.rows.length, 5)
  assert(home.today)
  await q('[data-filter="waiting"]').click()
  const waiting = await layout('02-filter')
  assert.equal(waiting.rows.length, 4)
  assert(!waiting.rows.some((r) => r.id === ready.id))
  const first = '.p-row-cell[data-row-plan="' + ids[0] + '"]'
  await q(first + ' .badge').click()
  const tip = q(first + ' .tip')
  await tip.waitFor()
  row.tip = await tip.innerText()
  for (const t of [...fields, ...targets]) assert(row.tip.includes(t), row.tip)
  assert((await q(first + ' .badge').innerText()).includes('+2'))
  await shot('03-strategy')
  await q(first + ' .badge').click()
  await q('[data-filter="all"]').click()
  await q('#create').click()
  assert.equal(await q('#createInput').inputValue(), '')
  await shot('04-empty')
  await q('[data-a="createBack"]').click()
  assert.deepEqual(await f.ui.drafts(), [])
  await q(first).click()
  await q('[data-a="node"][data-node-id="n1"]').click()
  await q('#drawer').waitFor()
  await shot('05-detail')
  await q('#drawer [data-a="closeDrawer"]').click()
  await q('[data-a="toggleSwitcher"]').click()
  await q('.sw-create').click()
  assert.equal(await q('#createInput').inputValue(), '')
  assert.equal(await page.locator('[data-node-id]').count(), 0)
  await q('#createInput').fill(goal)
  await q('#localFileInput').setInputFiles({
    name: '【模拟】参会名单.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('【模拟】只提供元数据'),
  })
  await q('.composer-materials').waitFor()
  await shot('06-input')
  const draft = await submit('plan', '#submitGoalBtn')
  assert.equal(draft.materials.length, 1)
  assert(!draft.materials[0].content)
  assert.equal(draft.executionCount, 0)
  await q('#refineInput').waitFor()
  await shot('07-first')
  await q('#refineInput').fill(change)
  const revised = await submit('revise', '#reviseBtn')
  assert.equal(revised.executionCount, 0)
  assert.deepEqual(revised.materials, draft.materials)
  assert.deepEqual(
    revised.deliverables.map((x) => x.title),
    ['预算表', '执行清单'],
  )
  assert(revised.validation.canConfirm, JSON.stringify(revised.validation))
  await q('#confirm').waitFor()
  await shot('08-revised')
  await q('[data-a="createBack"]').click()
  await page.reload()
  await q('[data-a="toggleSwitcher"]').click()
  await q('[data-a="openDraft"][data-draft-id="' + draft.id + '"]').click()
  await q('#confirm').waitFor()
  assert.deepEqual(await f.ui.drafts(), [revised])
  assert.deepEqual(await f.ui.list(), row.initial)
  await shot('09-restored')
  const approval = await submit('confirm', '#confirm')
  const req = row.requests.at(-1).request
  row.duplicate = await f.ui.confirm(req.draft, req.meta)
  assert.deepEqual(row.duplicate, approval)
  await q('[data-card-kind="material"]').waitFor()
  await shot('10-confirmed')
  await q('.brand-btn').click()
  const after = await layout('11-after')
  assert.equal(after.rows.length, 6)
  assert.equal(after.rows.filter((r) => r.id === draft.id).length, 1)
  for (const width of [390, 360, 1440, 360]) {
    await page.setViewportSize({ width, height: 844 })
    const direct = width === 360 && row.layouts.length >= 6
    if (direct) await page.reload()
    const state = await layout('12-' + width + (direct ? '-direct' : ''))
    assert(state.today)
  }
  const old = await q('.hive-app').getAttribute('data-theme')
  await q('[data-drawer="settings"]').click()
  await q('#drawer [data-a="setTheme"][data-theme="' + (old === 'light' ? 'dark' : 'light') + '"]').click()
  await q('#drawer [data-a="closeDrawer"]').click()
  assert.notEqual(await q('.hive-app').getAttribute('data-theme'), old)
  const themed = await layout('13-theme')
  await q('.portfolio .timewrap').hover()
  await page.mouse.wheel(themed.offset > 100 ? -95 : 95, 0)
  const moved = await layout('14-scroll')
  assert(Math.abs(moved.offset - themed.offset) > 10)
  await q('.p-track[data-row-plan="' + draft.id + '"] .p-bar').click()
  await q('[data-card-kind="material"]').waitFor()
  await shot('15-edge')
  await q('.brand-btn').click()
  const returned = await layout('16-back')
  assert(Math.abs(returned.offset - moved.offset) < 3)
  await q('.p-row-cell[data-row-plan="' + draft.id + '"]').click()
  await q('[data-card-kind="material"]').click()
  await q('#materialInput').fill('【模拟】40 位参会人，场地及茶歇费用上限 1600 元')
  await submit('done', '#submitMaterialBtn')
  await q('[data-card-kind="decision"]').click()
  await q('#drawer .choice').click()
  await submit('decide', '#submitDecisionBtn')
  const readyToSign = await waitUntil(async () => {
    const p = (await f.ui.list()).find((p) => p.id === draft.id)
    return signedReady(p) && p
  })
  assert.deepEqual(
    readyToSign.cards[0].manifest.map((x) => x.nodeId),
    ['n3', 'n4'],
  )
  if (parallel) {
    const products = execution.filter((p) => ['预算表', '执行清单'].includes(p.instruction))
    assert.equal(products.length, 2)
    for (const product of products) assert.deepEqual(Object.keys(product.inputs), ['n2'])
  } else assert(JSON.stringify(execution.at(-1).inputs).includes(budgetText))
  await page.reload()
  await q('[data-card-kind="signoff"]').click()
  const files = page.locator('#drawer .openFile')
  assert.equal(await files.count(), 2)
  for (let index = 0; index < 2; index++) {
    await files.nth(index).click()
    await q('#previewDlg').waitFor()
    await shot('17-preview-' + index)
    await q('#previewDlg [data-a="closePreview"]').click()
  }
  await submit('decide', '#submitSignoffBtn')
  const end = (await f.ui.list()).find((p) => p.id === draft.id)
  assert.equal(end.stage, 'signed')
  assert.deepEqual(end.signed[0].manifest, readyToSign.cards[0].manifest)
  await shot('18-signed')
  assert.deepEqual(row.errors, [])
  row.completedAt = new Date().toISOString()
  console.log(
    'PASS',
    row.steps.map((s) => s.label),
  )
} catch (e) {
  row.error = e.message
  await shot('failure').catch(() => {})
  console.error('FAIL', e.stack.slice(0, 660))
  process.exitCode = 1
} finally {
  row.final = await f.ui.list()
  row.drafts = await f.ui.drafts()
  row.events = row.final.map((p) => f.service.store.progress.events(p.id))
  save('portfolio', row)
  f.close()
  await browser.close()
}
