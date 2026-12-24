import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { chromium } from '../../../../dist/connect/browser/node_modules/playwright/index.mjs'
import { fixture, meta, sign } from '../fixture.mjs'
import { legacy, reference } from './scenarios.mjs'
const dest = 'evidence/legacy'
mkdirSync(dest, { recursive: true })
function save(name, value) {
  writeFileSync(dest + '/' + name + '.json', JSON.stringify(value, null, 2))
}
for (const kind of ['signed', 'redraft']) {
  const { dir, ...result } = legacy(kind)
  save('events-' + kind, result)
  const { show, retry, original, after } = result
  assert.equal(show.stage, kind === 'signed' ? 'signed' : 'draft')
  assert.equal(retry.duplicate, true)
  assert.deepEqual(show, retry.view)
  assert.equal(original, after)
  if (kind === 'signed')
    assert.deepEqual(
      show.signed[0].manifest.map((m) => m.nodeId),
      ['left', 'right'],
    )
  const f = await fixture(
    async () => {
      throw Error('禁止调用')
    },
    '【模拟】旧版核心事件回读 · 无规划库绑定',
    dir,
  )
  try {
    const list = await f.ui.list()
    if (kind === 'signed') assert.deepEqual(list[0].signed, show.signed)
    else assert.equal(list.length, 0) // an unbound draft is not an approved desktop plan
    console.log('PASS old journal', kind, show.stage, original)
  } finally {
    f.close()
  }
}
const browser = await chromium.launch({ channel: 'chrome' })
try {
  const page = await browser.newPage({ viewport: { width: 1340, height: 940 } })
  page.setDefaultTimeout(4500)
  const q = (sel) => page.locator(sel)
  const wait = (text) => q('[role=status]').filter({ hasText: text }).waitFor()
  const shot = (name) => page.screenshot({ path: dest + '/' + name + '.png' })
  for (const kind of ['only', 'mixed', 'explicit']) {
    const f = await reference(kind)
    try {
      const before = await f.read()
      await page.goto(f.url + '/#' + f.token)
      await wait('已读取')
      await shot(kind + '-initial')
      if (kind === 'only') {
        assert.equal(before.stage, 'redraft')
        assert.equal(before.cards.length, 0)
        assert.equal(await q('.review').count(), 0)
        assert.equal(before.signed.length, 0)
      } else {
        const card = before.cards[0]
        assert.deepEqual(card.targets, ['n1', 'n2'])
        assert.deepEqual(
          card.manifest.map((i) => i.nodeId),
          card.targets,
        )
        const invalid = sign(before)
        const ref = before.nodes[2],
          file = ref.outputs[0].artifacts[0]
        invalid.command.previewed.push({
          nodeId: ref.id,
          runId: ref.current,
          version: ref.version,
          path: file.path,
          sha256: file.sha256,
        })
        await assert.rejects(
          f.ui.decide(before.id, invalid, meta(before.revision)),
          /PREVIEW_REQUIRED/,
        )
        await q('.review').click()
        assert.equal(await q('.openFile').count(), 2)
        for (const [i, m] of card.manifest.entries()) {
          assert(await q('.approve').isDisabled())
          await q('.openFile').nth(i).click()
          assert((await q('dialog[open]').innerText()).includes(m.path))
          await page.keyboard.press('Escape')
          await q('.openFile').nth(i).filter({ hasText: '已查看' }).waitFor()
        }
        await shot(kind + '-preview')
        await q('.approve').click()
        await wait('已核对')
        await page.reload()
        await wait('已读取')
        await shot(kind + '-signed')
      }
      const after = await f.read()
      if (kind !== 'only') {
        assert.equal(after.stage, 'signed')
        assert.equal(after.signed.length, 1)
        assert.deepEqual(after.signed[0].manifest, before.cards[0].manifest)
      }
      save(kind, { source: f.ui.source, before, after })
      console.log(
        'PASS HTTP Chrome',
        kind,
        after.stage,
        after.signed[0]?.manifest.map((m) => m.nodeId),
      )
    } finally {
      f.close()
    }
  }
} finally {
  await browser.close()
}
