const { chromium } = require('playwright')
const fs = require('node:fs')
const assert = require('node:assert/strict')
const dest = process.argv[2] || 'evidence'
fs.mkdirSync(dest, { recursive: true })
;(async () => {
  const browser = await chromium.launch({ channel: 'chrome' })
  try {
    const page = await browser.newPage({
      viewport: { width: 1340, height: 940 },
    })
    page.setDefaultTimeout(3500)
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    const q = (s) => page.locator(s)
    const click = (s) => q(s).click()
    const key = (k) => page.keyboard.press(k)
    const wait = (s) => q('[role=status]').filter({ hasText: s }).waitFor()
    const shot = (name) =>
      page.screenshot({ path: dest + '/mock-' + name + '.png' })
    await page.addInitScript(() => {
      window.digest = async (text) =>
        Array.from(
          new Uint8Array(
            await crypto.subtle.digest(
              'SHA-256',
              new TextEncoder().encode(text),
            ),
          ),
          (b) => b.toString(16).padStart(2, '0'),
        ).join('')
      window.manifest = (o, nodeId = 'letter') =>
        o.artifacts.map((a) => ({
          nodeId,
          runId: o.runId,
          version: o.version,
          path: a.path,
          sha256: a.sha256,
        }))

      const output = (v, title) => ({
        runId: 'run-' + v,
        version: v,
        artifacts: [
          { path: '邀请函.md', sha256: '模拟摘要-' + v, text: title },
        ],
      })
      const a = output(1, '已过期的第一版')
      const b = output(
        2,
        '【模拟】欢迎参加周六的读书会，带一本想分享的书，一起聊聊阅读中的发现。',
      )
      const t = new Date(Date.now() - 3900000).toISOString()
      window.calls = []
      window.p = {
        id: 'book',
        revision: 8,
        stage: 'active',
        name: '【模拟】准备读书会邀请函',
        goal: '写一封读书会邀请函',
        success: '确认主题并签收邀请函',
        cards: [
          {
            id: 'd',
            kind: 'decision',
            nodeId: 'choose',
            version: 3,
            targets: [],
          },
        ],
        nodes: [
          {
            id: 'choose',
            title: '【模拟】确定活动形式',
            policy: '结果',
            status: 'waiting',
            instruction: '选择本周读书会的活动形式',
            choices: ['自由  交流', '主题共读'],
            kind: 'decision',
            phase: 'waiting_human',
            capability: 'human.choose',
            dependsOn: [],
          },
          {
            id: 'letter',
            title: '【模拟】撰写邀请函',
            policy: '交付',
            status: 'planned',
            dependsOn: ['choose'],
          },
        ],
      }
      window.hiveService = {
        source: '【模拟】决策与签收 · 浏览器注入数据',
        async list() {
          if (window.disconnected) throw Error('服务连接中断')
          return [p]
        },
        async decide(id, { command: c }, meta) {
          calls.push({ c, meta })
          if (meta.revision !== p.revision || p.cards[0]?.version !== c.version)
            throw Error('STALE_REVISION')
          if (window.unknown) {
            window.unknown = false
            throw Error('连接中断')
          }
          b.artifacts[0].sha256 = await digest(b.artifacts[0].text)
          const revision = meta.revision + 1
          window.applyResult = () => {
            p.revision = revision
            p.cards = []
            if (c.cardId === 'd') {
              Object.assign(p.nodes[0], { status: 'done', answer: c.note })
              Object.assign(p.nodes[1], {
                status: 'done',
                current: b.runId,
                version: b.version,
                outputs: [a, b],
                startedAt: t,
                endedAt: new Date().toISOString(),
              })
              p.cards = [
                {
                  id: 's',
                  kind: 'signoff',
                  version: 4,
                  targets: ['letter'],
                  manifest: manifest(b),
                },
              ]
            } else if (!c.approve) {
              Object.assign(p.nodes[1], { status: 'planned', feedback: c.note })
            } else {
              p.stage = 'signed'
              p.signed = [
                {
                  cardId: c.cardId,
                  version: c.version,
                  manifest: c.previewed,
                  previewed: c.previewed,
                  outputs: [structuredClone(p.nodes[1].outputs.at(-1))],
                },
              ]
            }
          }
          if (!window.stale) applyResult()
          return { planId: id, requestId: meta.requestId, revision }
        },
      }
    })
    const refresh = async () => {
      await click('#refresh')
      await wait('已读取')
    }
    const openSign = async () => {
      await click('.review')
      assert(await q('.approve').isDisabled())
      assert.equal(await q('.openFile').count(), 1)
      await click('.openFile')
      await q('dialog[open]').waitFor()
    }
    await page.goto('http://127.0.0.1:5185/')
    await wait('已读取')
    await q('.review').focus()
    await key('Enter')
    assert.equal(await q('.reject').count(), 0)
    assert(await q('.approve').isDisabled())
    assert.match(await q('aside').innerText(), /影响范围.*撰写邀请函/)
    await q('.choice').first().click()
    await shot('decision')
    await page.evaluate(() => (window.unknown = true))
    await click('.approve')
    await wait('请求结果未知')
    assert.equal(
      await q('.choice').first().getAttribute('aria-pressed'),
      'true',
    )
    await click('.approve')
    await wait('已核对')
    const first = await page.evaluate(() => calls)
    assert.equal(first.length, 2)
    assert.deepEqual(first[0], first[1])
    assert.equal(first[0].c.note, '自由  交流')
    await page.evaluate(() => (window.original = structuredClone(p)))
    await q('.tools nav button').last().click()
    const geom = () =>
      q('main').evaluate((m) => [
        m.scrollTop,
        m.querySelector('.tools b').textContent,
        m.querySelector('.bar').getBoundingClientRect().toJSON(),
      ])
    const before = await geom()
    await openSign()
    assert.match(await q('dialog[open]').innerText(), /v2[\s\S]*欢迎参加/)
    await shot('preview-v2')
    await key('Escape')
    await q('dialog[open]').waitFor({ state: 'hidden' })
    assert(await q('.openFile').evaluate((b) => b.matches(':focus')))
    await q('.openFile').filter({ hasText: '已查看' }).waitFor()
    assert(await q('.approve').isEnabled())
    await shot('signoff')
    await key('Escape')
    assert(await q('.review').evaluate((b) => b.matches(':focus')))
    assert.deepEqual(await geom(), before)
    await openSign()
    await key('Escape')
    await page.evaluate(async () => {
      p.revision++
      p.cards[0].version++
      p.nodes[1].current = 'run-3'
      p.nodes[1].version = 3
      p.nodes[1].outputs.push({
        runId: 'run-3',
        version: 3,
        artifacts: [
          {
            path: '邀请函.md',
            sha256: await digest('【模拟】第三版，已更换内容。'),
            text: '【模拟】第三版，已更换内容。',
          },
        ],
      })
      p.cards[0].manifest = manifest(p.nodes[1].outputs.at(-1))
    })
    await click('.approve')
    await wait('版本冲突')
    assert.equal(await page.evaluate(() => calls.at(-1).meta.revision), 9)
    assert.equal(await page.evaluate(() => calls.at(-1).c.version), 4)
    await shot('conflict')
    await refresh()
    await openSign()
    assert.match(await q('dialog[open]').innerText(), /第三版/)
    await key('Escape')
    await page.evaluate(() => (window.stale = true))
    await click('.approve')
    await wait('回读未确认')
    assert(await q('#board').evaluate((b) => b.inert))
    await page.evaluate(() => (window.disconnected = true))
    await click('#refresh')
    await wait('连接中断')
    await page.evaluate(() => {
      window.disconnected = false
      applyResult()
      p.signed[0].outputs[0].artifacts[0].sha256 = '替换'
    })
    await click('#refresh')
    await wait('回读未确认')
    await shot('wrong-output')
    await page.evaluate(() => {
      applyResult()
      delete p.signed[0].previewed
    })
    await click('#refresh')
    await wait('回读未确认')
    await page.evaluate(() => applyResult())
    await click('#refresh')
    await wait('已核对')
    assert.equal(await page.evaluate(() => calls.length), 4)
    assert.equal(await q('.review').count(), 0)
    await page.reload()
    await wait('已读取')
    await page.evaluate(() => (p.needsReview = true))
    await refresh()
    await click('.review')
    await q('.choice').last().click()
    assert(await q('.approve').isDisabled())
    await page.evaluate(() => (p.needsReview = false))
    await refresh()
    await click('.review')
    await q('.choice').last().click()
    await click('.approve')
    await wait('已核对')
    await click('.review')
    await q('aside input').check()
    await q('aside textarea').fill('请缩短首段')
    await click('.reject')
    await wait('已核对')
    assert.deepEqual(await page.evaluate(() => calls.at(-1).c.targets), [
      'letter',
    ])
    assert(!(await page.evaluate(() => 'previewed' in calls.at(-1).c)))
    await extraTests({ page, q, click, wait, shot, refresh, key })
    assert.deepEqual(errors, [])
    console.log(
      'PASS decision, impact, unknown retry, current v2 only, keyboard and geometry, stale card and replaced body, stale read, offline, mismatched signed output, v3 signoff, unresolved lock, targeted rework',
    )
  } finally {
    await browser.close()
  }
})()

async function extraTests({ page, q, click, wait, shot, refresh, key }) {
  await page.reload()
  await wait('已读取')
  await click('.review')
  await q('.choice').first().click()
  await click('.approve')
  await wait('已核对')
  await page.evaluate(async () => {
    const source = structuredClone(p.nodes[1])
    source.id = 'src'
    source.title = '【模拟】只读素材'
    source.current = 'ref'
    source.outputs = [
      {
        runId: 'ref',
        version: 2,
        artifacts: [
          {
            path: '素材.md',
            text: '原始参考',
            sha256: await digest('原始参考'),
          },
        ],
      },
    ]
    p.nodes.push(source)
    const current = p.nodes[1].outputs[1]
    current.artifacts.push({
      path: '议程.md',
      text: '【模拟】议程全文',
      sha256: await digest('【模拟】议程全文'),
    })
    p.cards[0].manifest = manifest(current)
    window.base = structuredClone(p)
  })
  for (const mode of [
    'legacy',
    'duplicate',
    'missing',
    'extra',
    'old',
    'collision',
    'text',
  ]) {
    await page.evaluate(async (mode) => {
      window.p = structuredClone(base)
      const card = p.cards[0],
        a = p.nodes[1].outputs[1].artifacts
      if (mode === 'legacy') delete card.manifest
      if (mode === 'duplicate') card.manifest.push(card.manifest[0])
      if (mode === 'missing') card.manifest.pop()
      if (mode === 'extra')
        card.manifest.push(...manifest(p.nodes[2].outputs[0], 'src'))
      if (mode === 'old') card.manifest[0].version--
      if (mode === 'collision') card.manifest[1].path = a[1].path = a[0].path
      if (mode === 'text') a[0].text = '同一版号下替换了正文'
    }, mode)
    await refresh()
    await click('.review')
    if (mode === 'text') await q('.openFile').first().click()
    await q('aside p').filter({ hasText: '重新核对' }).waitFor()
    assert(await q('.approve').isDisabled())
    if (mode === 'legacy') await shot('legacy')
  }
  await page.evaluate(() => (window.p = structuredClone(base)))
  await refresh()
  const see = async (i) => {
    await q('.openFile').nth(i).click()
    await q('dialog[open]').waitFor()
    await key('Escape')
    await q('dialog[open]').waitFor({ state: 'hidden' })
    await q('.openFile').nth(i).filter({ hasText: '已查看' }).waitFor()
  }
  await click('.review')
  assert.equal(await q('.openFile').count(), 2)
  await see(0)
  assert(await q('.approve').isDisabled())
  await shot('partial')
  await page.evaluate(() => {
    p.cards[0].id = 's2'
    p.revision++
    p.cards[0].version++
  })
  await refresh()
  await click('.review')
  await see(1)
  assert(await q('.approve').isDisabled())
  await see(0)
  await shot('manifest')
  await click('.approve')
  await wait('已核对')
  assert.deepEqual(
    await page.evaluate(() => calls.at(-1).c.previewed),
    await page.evaluate(() => base.cards[0].manifest),
  )
  await page.reload()
  await wait('已读取')
  await page.evaluate(() => {
    p.nodes[0].choices = ['重复', '重复']
  })
  await refresh()
  await click('.review')
  assert.equal(await q('.choice').count(), 0)
  assert(await q('.approve').isDisabled())
  await page.evaluate(() => {
    p.cards = []
    Object.assign(p.nodes[0], {
      kind: 'user',
      phase: 'waiting_user',
      version: 7,
      choices: [],
      instruction: '请提供读书会地点',
    })
    hiveService.done = async (id, { command: c }, meta) => {
      calls.push({ c, meta })
      if (calls.length === 1) throw Error('断线')
      await new Promise((r) => (window.release = r))
      window.publish = () => {
        p.revision++
        Object.assign(p.nodes[0], {
          phase: 'done',
          status: 'done',
          answer: c.note,
        })
      }
      return { requestId: meta.requestId, planId: id, revision: p.revision + 1 }
    }
  })
  await refresh()
  await click('.review')
  assert(await q('.approve').isDisabled())
  await key('Escape')
  // Re-mount so service.done is present at connection time.
  await page.evaluate(async () => {
    const { mountDesktop } = await import('./desktop.js')
    const host = document.createElement('div')
    document.body.replaceChildren(host)
    await mountDesktop(host, hiveService).ready
  })
  await click('.review')
  assert.equal(await q('.choice').count(), 0)
  await q('aside textarea').fill('【模拟】活动室')
  await click('.approve')
  await wait('请求结果未知')
  assert.equal(await q('aside textarea').inputValue(), '【模拟】活动室')
  await shot('material')
  await q('.approve').evaluate((b) => {
    b.click()
    b.click()
  })
  await page.waitForFunction(() => !!window.release)
  await page.evaluate(() => release())
  await wait('回读未确认')
  const writes = await page.evaluate(() => calls)
  assert.equal(writes.length, 2)
  assert.deepEqual(writes[0], writes[1])
  assert.deepEqual(writes[0].c, {
    type: 'done',
    nodeId: 'choose',
    version: 7,
    note: '【模拟】活动室',
  })
  await page.evaluate(() => publish())
  await click('#refresh')
  await wait('已核对')
  assert.equal(await q('.review').count(), 0)
  console.log(
    'PASS missing/duplicate/extra/stale manifest, path collision, digest mismatch, partial, cross-card, exact previewed, done routing, retry and old read',
  )
}
