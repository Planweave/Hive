const { chromium } = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const dest = process.argv[2] || 'evidence'
fs.mkdirSync(dest, { recursive: true })
;(async () => {
  const browser = await chromium.launch({ channel: 'chrome' })
  try {
    const page = await browser.newPage({
      timezoneId: 'America/Los_Angeles',
      viewport: { width: 1340, height: 950 },
    })
    page.setDefaultTimeout(3500)
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    const q = (s) => page.locator(s)
    const key = (k) => page.keyboard.press(k)
    const shot = (name) => page.screenshot({ path: dest + '/' + name + '.png' })
    await page.goto('http://127.0.0.1:5184')
    await q('.row').first().waitFor()
    assert.deepEqual(
      await q('.row').evaluateAll((rows) =>
        rows.map((r) => r.querySelectorAll('svg').length),
      ),
      [2, 2, 1, 1, 0, 0],
    )
    const badge = q('.badge').first()
    assert.equal(await badge.innerText(), '+2')
    await shot('home')
    await badge.hover()
    assert.match(await q('#tip').innerText(), /撰写下一期正文.*绘制文章配图/s)
    await shot('hover')
    await page.mouse.move(0, 0)
    await q('.name').first().focus()
    await key('Tab')
    assert(await q('#tip').isVisible())
    await key('Enter')
    assert.equal(await q('.row').count(), 6)
    await q('article .primary').click()
    await q('article button').last().click()
    assert.deepEqual(await page.evaluate(() => events.map((e) => e.decision)), [
      'accept',
      'reject',
    ])
    await key('Escape')
    assert(await badge.evaluate((b) => b.matches(':focus')))
    await q('.name').first().click()
    await page.setViewportSize({ width: 1340, height: 1200 })
    await shot('parallel')
    assert.equal(await q('.bar').count(), 9)
    assert.equal(await q('.badge').count(), 5)
    const measurements = {}
    for (const width of [1010, 1340]) {
      await page.setViewportSize({ width, height: 680 })
      await q('main').evaluate((m) => (m.scrollTop = 250))
      const measure = () =>
        page.evaluate(() => {
          const r = document.querySelector('#timeline').shadowRoot
          return {
            scroll: r.querySelector('main').scrollTop,
            range: r.querySelector('.tools b').innerText,
            zoom: r.querySelector('.tools [aria-pressed=true]').innerText,
            bars: Array.from(r.querySelectorAll('.bar'), (b) =>
              b.getBoundingClientRect().toJSON(),
            ),
          }
        })
      const states = (measurements[width] = [await measure()])
      for (const i of [5, 6, 5]) {
        await q('.name').nth(i).click()
        if (i === 5 && states.length === 1) await q('textarea').fill('正文草稿')
        assert.equal(
          await q('textarea').inputValue(),
          i === 5 ? '正文草稿' : '',
        )
        states.push(await measure())
      }
      await key('Escape')
      states.push(await measure())
      for (const state of states) assert.deepEqual(state, states[0])
    }
    fs.writeFileSync(
      dest + '/geometry.json',
      JSON.stringify(measurements, null, 2),
    )
    await q('.name').nth(2).click()
    await q('section>button').click()
    await key('Escape')
    assert(await q('aside').isVisible())
    await key('Escape')
    await q('.tools nav button').last().click()
    assert.equal(await q('.tools [aria-pressed=true]').innerText(), '15 分钟')
    await key('Escape')
    await page.setViewportSize({ width: 375, height: 850 })
    await q('.row').first().waitFor()
    assert(await q('main').evaluate((m) => m.scrollWidth <= m.clientWidth))
    await shot('narrow')
    await page.evaluate(() => {
      plans[0].name += '很长的标题'.repeat(30)
      timelineView.update(plans)
    })
    assert(
      await q('.name')
        .first()
        .evaluate((b) => b.scrollWidth > b.clientWidth),
    )
    assert(await badge.isVisible())
    assert(await q('main').evaluate((m) => m.scrollWidth <= m.clientWidth))
    await q('main>nav button').last().click()
    assert.equal(await q('.row').count(), 1)
    await q('.chart').click()
    await key('Escape')
    assert.equal(await q('.row').count(), 1)
    assert.deepEqual(
      await page.evaluate(async () => {
        const { activeGroups } = await import('./timeline.js')
        const n = { policy: '时间', status: 'running' }
        return [
          ...activeGroups(
            [
              n,
              ...['planned', 'paused', 'done', 'failed', 'waiting'].map(
                (status) => ({ ...n, status }),
              ),
              { ...n, confirmed: false },
              { ...n, startAt: '2030-01-01T00:00:00Z' },
              { ...n, endAt: '2020-01-01T00:00:00Z' },
              { ...n, observing: true, status: 'waiting', policy: '指标' },
            ],
            Date.parse('2026-01-01'),
          ).values(),
        ].map((g) => g.length)
      }),
      [1, 1],
    )
    await page.evaluate(() => {
      plans[0].nodes[3].suggestion.status = 'accepted'
      timelineView.update(plans)
    })
    assert.equal(await q('.row').count(), 0)
    await q('main>nav button').first().click()
    await page.evaluate(() => {
      plans[1].nodes = Array.from({ length: 100 }, (_, i) => ({
        ...plans[1].nodes[0],
        id: String(i),
      }))
      timelineView.update(plans)
    })
    assert.equal(await q('.row').count(), 6)
    await page.evaluate(() => timelineView.update([plans[1]]))
    assert.equal(await q('.row').count(), 100)
    await page.evaluate(() => timelineView.update([]))
    assert(await q('#create').isVisible())
    assert.deepEqual(errors, [])
    console.log(
      'PASS: overview, policies, focus, decisions, stages, geometry, drafts, preview, zoom, narrow, filter, exclusions',
    )
  } finally {
    await browser.close()
  }
})()
