const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const assert = require('node:assert/strict')
module.exports = async (page, fixture, dest) => {
  const dir = path.resolve(fixture)
  const progress = path.resolve(dir, '../../../hive-progress')
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-p04-'))
  try {
    execFileSync(progress + '/node_modules/.bin/tsc', [
      '--target',
      'es2023',
      '--module',
      'nodenext',
      '--types',
      'node',
      '--typeRoots',
      progress + '/node_modules/@types',
      '--strict',
      '--skipLibCheck',
      '--noEmitOnError',
      '--rootDir',
      progress + '/packages/core/src',
      '--outDir',
      temp,
      progress + '/packages/core/src/progress/index.ts',
    ])
    const engine = temp + '/progress/index.js'
    const report = JSON.parse(
      execFileSync(process.execPath, [
        dir + '/p04-replay.mjs',
        engine,
        __dirname,
      ]),
    )
    const { project, replay } = await import(engine)
    const raw = JSON.parse(fs.readFileSync(dir + '/input.json'))
    const projected = project(replay(report.events))
    const test = await page.context().browser().newPage()
    await test.addInitScript(
      ({ raw, projected }) => {
        Date.now = () => Date.parse(raw.at) + 60000
        window.hiveService = {
          source: '【模拟】P04 原始快照',
          list: async () => raw.plans,
        }
        window.projected = projected
      },
      { raw, projected },
    )
    await test.goto(page.url())
    const badge = test.locator('.badge').first()
    assert.equal(await badge.innerText(), '+1')
    await badge.hover()
    const tip = test.locator('#tip')
    const readTip = () =>
      tip.evaluate((t) => [...t.children].map((c) => c.textContent))
    assert.deepEqual(await readTip(), [
      '交付',
      '起草本轮恢复步骤',
      '起草索引交付件',
      '指标',
      '抽查十条引用',
      '探索',
      '试验两种目录结构',
    ])
    await test.screenshot({ path: dest + '/P04-raw.png' })
    await test.evaluate(async () => {
      const { mountDesktop } = await import('./desktop.js')
      const host = document.createElement('div')
      document.body.replaceChildren(host)
      await mountDesktop(host, {
        source: '【模拟】P04 Progress 事件重放',
        list: async () => [window.projected],
      }).ready
    })
    await test.locator('#back').click()
    assert.equal(await badge.locator('svg').count(), 2)
    assert.equal(await badge.innerText(), '+2')
    await badge.hover()
    const titles = await readTip()
    assert.deepEqual(
      titles,
      projected.strategies.flatMap((g) => [
        g.policy,
        ...g.targets.map((n) => n.title),
      ]),
    )
    assert.equal(titles.length, 9)
    await test.screenshot({ path: dest + '/P04-replay.png' })
    fs.writeFileSync(
      dest + '/p04.json',
      JSON.stringify({ ...report, browserTooltip: titles }, null, 2),
    )
    await test.close()
    console.log('PASS P04 raw 3, projected 4, two icons +2, five target titles')
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
}
