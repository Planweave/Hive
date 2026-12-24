import { prepareP04 } from './p04.mjs'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { chromium } from '../../../dist/connect/browser/node_modules/playwright/index.mjs'
import { fixture, meta, decision, mock, node, sign } from './fixture.mjs'

const dest = 'dist/connect/r3-evidence'
mkdirSync(dest, { recursive: true })
const save = (file, data) =>
  writeFileSync(dest + '/' + file + '.json', JSON.stringify(data, null, 2))
const browser = await chromium.launch({ channel: 'chrome' })
const page = await browser.newPage({ viewport: { width: 1340, height: 930 } })
const errors = []
page.on('pageerror', (e) => errors.push(e.message))
page.setDefaultTimeout(6000)
const q = (selector) => page.locator(selector)
const click = (selector) => q(selector).click()
const wait = (text) => q('[role=status]').filter({ hasText: text }).waitFor()
const shot = (name) => page.screenshot({ path: dest + '/' + name + '.png' })
async function open(f) {
  await page.goto(f.url + '/#' + f.token)
  await wait('已读取')
}

async function p04() {
  const { f, id, events, report, before } = await prepareP04()
  save('adapter', report)
  try {
    const stream = () => f.service.store.progress.events(id)
    const after = await f.read()
    assert.equal(after.readOnly, true)
    assert.deepEqual(
      stream().map((e) => [e.actor, e.command.type, e.command.nodeId]),
      events.map((e) => [e.actor, e.command.type, e.command.nodeId]),
    )
    const groups = Object.fromEntries(
      after.strategies.map((g) => [g.policy, g.targets.map((t) => t.id)]),
    )
    assert.deepEqual(groups, report.stages.replayEffective)
    assert.deepEqual(
      after.nodes.filter((n) => n.status === 'running').map((n) => n.id),
      ['restore', 'sample', 'format'],
    )
    await open(f)
    await click('#back')
    assert.equal(await q('.badge svg').count(), 2)
    assert.equal(await q('.badge').innerText(), '+2')
    await q('.badge').hover()
    await q('#tip').waitFor()
    const titles = await q('#tip').evaluate((el) => [...el.children].map((n) => n.textContent))
    assert.deepEqual(
      titles,
      after.strategies.flatMap((g) => [g.policy, ...g.targets.map((t) => t.title)]),
    )
    await shot('p04')
    save('p04-http', { source: f.ui.source, before, events: stream(), after, titles })
    console.log('PASS P04 HTTP', titles)
  } finally {
    f.close()
  }
}

async function review() {
  const calls = []
  const f = await fixture(
    mock(
      [
        node('提供材料', [], '反馈', []),
        node('选活动', [1], '探索', ['读书会', '散步']),
        node('整理素材', [1, 2]),
        node('短邀请', [3]),
        node('长邀请', [3]),
        { ...node('本人签收', [4, 5]), capability: 'human.signoff' },
      ],
      async (prompt, i) => {
        calls.push(prompt)
        return { text: '【模拟】邀请函第' + i + '次生成 · 一起读书吧' }
      },
    ),
  )
  const errors = []
  try {
    await open(f)
    await click('#create')
    await q('#input').fill('【模拟】写邀请函')
    await click('#generate')
    await wait('草稿待确认')
    await q('#input').fill('【模拟】补材料后再选择活动')
    await click('#generate')
    await q('form section').filter({ hasText: '第 2 版' }).waitFor()
    await shot('draft')
    await click('#confirm')
    await wait('已核对')
    await click('.review')
    assert(await q('.approve').isDisabled())
    await q('aside textarea').fill('【模拟】秋日主题')
    await shot('material')
    await click('.approve')
    await wait('已核对')
    const material = await f.read()
    assert.equal(material.nodes[0].answer, '【模拟】秋日主题')
    await click('.review')
    assert(await q('.approve').isDisabled())
    await q('.choice').first().click()
    await shot('decision')
    assert.equal(calls.length, 0)
    await click('.approve')
    await wait('已核对')
    const before = await f.wait((p) => p.cards.some((c) => c.kind === 'signoff'))
    assert.equal(before.nodes[1].answer, '读书会')
    assert.equal(calls.length, 3)
    assert.deepEqual(
      before.cards[0].manifest.map((i) => i.nodeId),
      ['n4', 'n5'],
    )
    const preview = async (p) => {
      await click('#refresh')
      await wait('已读取')
      await click('.review')
      assert.equal(await q('.openFile').count(), 2)
      for (const [i, entry] of p.cards[0].manifest.entries()) {
        assert(await q('.approve').isDisabled())
        await q('.openFile').nth(i).click()
        const body = await q('dialog[open]').innerText()
        const file = p.nodes
          .find((n) => n.id === entry.nodeId)
          .outputs.find((o) => o.runId === entry.runId).artifacts[0]
        assert(body.includes(file.text))
        assert(body.includes(entry.path))
        await shot('preview-' + p.revision + '-' + i)
        await page.keyboard.press('Escape')
        await q('dialog[open]').waitFor({ state: 'hidden' })
        await q('.openFile').nth(i).filter({ hasText: '已查看' }).waitFor()
        if (i === 0) {
          assert(await q('.approve').isDisabled())
          const partial = decision(p.cards[0])
          partial.command.previewed = [entry]
          await assert.rejects(f.ui.decide(p.id, partial, meta(p.revision)), /PREVIEW_REQUIRED/)
          await shot('partial-' + p.revision)
        }
      }
      await q('.approve:enabled').waitFor()
    }
    await preview(before)
    for (const modify of [
      (m) => {
        m[0].sha256 = m[1].sha256
      },
      (m) => {
        m[0].nodeId = 'n3'
      },
      (m) => {
        m.push(m[0])
      },
    ]) {
      const request = sign(before)
      modify(request.command.previewed)
      await assert.rejects(f.ui.decide(before.id, request, meta(before.revision)), (e) => {
        errors.push(e.message)
        return e.message === 'PREVIEW_REQUIRED'
      })
    }
    await f.ui.decide(
      before.id,
      decision(before.cards[0], false, '请缩短', ['n4']),
      meta(before.revision),
    )
    const after = await f.wait((p) => p.cards.some((c) => c.kind === 'signoff'))
    const rejected = page.waitForResponse((r) => r.url().endsWith('/api/decide'))
    await click('.approve')
    await wait('版本冲突')
    const error = await (await rejected).json()
    assert.equal(error.error, 'STALE_REVISION')
    assert.equal((await f.read()).signed.length, 0)
    assert.equal(after.nodes[4].current, before.nodes[4].current)
    assert.notEqual(after.cards[0].manifest[0].path, before.cards[0].manifest[0].path)
    await shot('conflict')
    await preview(after)
    await click('.approve')
    await wait('已核对')
    await page.reload()
    await wait('已读取')
    assert.equal(await q('.review').count(), 0)
    const signed = await f.read()
    assert.equal(signed.stage, 'signed')
    assert.deepEqual(signed.signed[0].manifest, after.cards[0].manifest)
    assert.deepEqual(signed.signed[0].previewed, after.cards[0].manifest)
    assert.deepEqual(
      signed.signed[0].outputs.map((o) => o.version),
      [2, 1],
    )
    assert.equal(calls.length, 4)
    await shot('signed')
    save('review-http', {
      source: f.ui.source,
      material,
      before,
      errors,
      after,
      error,
      signed,
      events: f.service.store.progress.events(signed.id),
    })
    console.log(
      'PASS HTTP+Chrome draft v2, material, decision, partial preview, wrong bytes, stale v1, sign [2,1], refresh',
    )
  } finally {
    f.close()
  }
}
try {
  await p04()
  await review()
  assert.deepEqual(errors, [])
} catch (e) {
  console.error(
    errors,
    await q('[role=status]')
      .first()
      .textContent({ timeout: 500 })
      .catch(() => null),
  )
  await shot('failure')
  throw e
} finally {
  await browser.close()
}
