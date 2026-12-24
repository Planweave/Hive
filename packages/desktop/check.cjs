const { chromium } = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const dest = process.argv[2] || 'evidence'
const fixture = process.argv[3]
fs.mkdirSync(dest, { recursive: true })
;(async () => {
  const browser = await chromium.launch({ channel: 'chrome' })
  try {
    const page = await browser.newPage({
      viewport: { width: 1340, height: 980 },
    })
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(3000)
    const q = (s) => page.locator(s)
    const click = (s) => q(s).click()
    const shot = (s) => page.screenshot({ path: dest + '/' + s + '.png' })
    const wait = (s) => q('[role=status]').filter({ hasText: s }).waitFor()
    const url = 'http://127.0.0.1:5185/'
    await page.goto(url)
    await wait('未接入')
    assert(await q('#create').isDisabled())
    await shot('offline')
    if (fixture) await require('./policy-check.cjs')(page, fixture, dest)
    await page.addInitScript(() => {
      const start = new Date(Date.now() - 3600000).toISOString()
      const nodes = [
        '核对资料目录',
        '试验检索方式',
        '统计命中率',
        '邀请读者试用',
        '生成归档清单',
      ].map((title, i) => ({
        id: 'n' + i,
        title: '【模拟】' + title,
        policy: ['交付', '探索', '指标', '反馈', '交付'][i],
        minutes: 15,
        gate: '保留校验记录',
        why: '核对资料可用性',
        dependsOn: [],
      }))
      const draft = {
        id: 'demo',
        revision: 1,
        goal: '整理资料',
        success: '产出可检索的清单',
        name: '【模拟】整理研究资料',
        minutes: 75,
        nodes,
      }
      let plans = [],
        first = true,
        fail = true
      window.calls = []
      window.propose = () => {
        const p = plans[0]
        p.nodes[0].status = 'paused'
        p.proposal = {
          id: 'proposal' + p.revision,
          changes: [
            {
              nodeId: 'n0',
              strategy: { policy: '结果', why: '按可检索性验收' },
              instruction: '核对检索结果',
            },
          ],
          affected: ['n0'],
          reason: '目录已齐全',
        }
        p.cards.push({
          kind: 'change',
          id: 'c' + p.revision,
          version: 1,
          targets: ['n0'],
        })
      }
      window.hiveService = {
        source: '组件自测 · 全部为模拟数据',
        async list() {
          return structuredClone(plans)
        },
        async plan(goal) {
          return { ...draft, goal }
        },
        async revise(text) {
          if (first) {
            first = false
            throw Error('重拆失败，请重试')
          }
          return { ...draft, revision: 2, goal: text }
        },
        async confirm(view, meta) {
          window.confirmAttempts = (window.confirmAttempts ?? 0) + 1
          if (window.confirmAttempts === 1) throw Error('确认失败，请重试')
          await new Promise((resolve) => (window.completeConfirm = resolve))
          calls.push(['confirm', meta])
          plans = [
            {
              ...view,
              stage: 'active',
              revision: 4,
              cards: [{ kind: 'decision', id: 'd', targets: ['n3'] }],
              nodes: view.nodes.map((n, i) => ({
                ...n,
                status: i === 3 ? 'waiting' : 'running',
                observing: i === 3,
                startedAt: start,
                outputs: i
                  ? []
                  : [
                      {
                        summary: '已整理目录',
                        version: 1,
                        artifacts: [{ path: '清单.md', sha256: '仅模拟' }],
                      },
                    ],
              })),
            },
          ]
          propose()
          return { planId: view.id, revision: view.revision, approved: 'test' }
        },
        async decide(planId, { command }, meta) {
          calls.push([command, meta])
          if (fail) {
            fail = false
            throw Error('写入失败，请重试')
          }
          const p = plans[0]
          const revision = p.revision + 1
          window.sync = () => {
            p.nodes[0].status = 'running'
            p.revision = revision
            p.cards = p.cards.filter((c) => c.id !== command.cardId)
            delete p.proposal
            if (command.approve) p.nodes[0].policy = '结果'
          }
          if (command.approve) sync()
          return command.approve
            ? { eventId: 'test', view: structuredClone(p) }
            : { planId, revision, requestId: meta.requestId }
        },
      }
    })
    await page.reload()
    await wait('已读取')
    await shot('empty')
    await click('#create')
    await q('#input').fill('【模拟】帮我整理研究资料')
    await click('#generate')
    await q('#confirm').waitFor()
    await q('#input').fill('【模拟】先检查目录，再验证能否检索')
    assert(await q('#confirm').isDisabled())
    await click('#generate')
    await wait('重拆失败')
    assert.match(await q('#input').inputValue(), /先检查/)
    await click('#generate')
    await wait('草稿待确认')
    assert.match(await q('form section').innerText(), /第 2 版/)
    assert.deepEqual(await page.evaluate(() => calls), [])
    await shot('draft')
    await click('#confirm')
    await wait('确认失败')
    assert.match(await q('form section').innerText(), /第 2 版/)
    await click('#confirm')
    assert(await q('#confirm').isDisabled())
    await q('#confirm').evaluate((b) => b.click())
    assert.equal(await page.evaluate(() => window.confirmAttempts), 2)
    await page.evaluate(() => completeConfirm())
    await wait('已核对')
    assert.match(await q('main article').innerText(), /当前目标[\s\S]*等待处理/)
    assert.match(await q('main article').innerText(), /清单.md/)
    await shot('active')
    await click('#back')
    assert.equal(await q('.badge').innerText(), '+2')
    await click('.name')
    await click('main article button:not(.review)')
    await q('aside article textarea').fill('保留原策略')
    await click('aside article button:last-child')
    await wait('写入失败')
    assert.equal(await q('aside article textarea').inputValue(), '保留原策略')
    await shot('retry')
    await click('aside article button:last-child')
    await wait('回读未确认')
    const calls = await page.evaluate(() => window.calls)
    assert.equal(calls[1][1].requestId, calls[2][1].requestId)
    assert.equal(calls[2][0].note, '保留原策略')
    assert(await q('#board').evaluate((b) => b.inert))
    await page.evaluate(() => sync())
    await click('#refresh')
    await wait('已核对')
    assert.equal(await page.evaluate(() => calls.length), 3)
    assert.match(await q('.badge').first().getAttribute('aria-label'), /交付/)
    await page.evaluate(() => propose())
    await click('#refresh')
    await wait('已读取')
    await click('main article button:not(.review)')
    await click('aside article .primary')
    await wait('已核对')
    assert.match(await q('.badge').first().getAttribute('aria-label'), /结果/)
    assert.deepEqual(errors, [])
    console.log(
      'PASS disconnected, empty, create, revise/retry, confirm, projection, reject/retry, stale read, accept',
    )
  } finally {
    await browser.close()
  }
})()
