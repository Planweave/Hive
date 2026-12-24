import { readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { chromium } from '../../../dist/connect/browser/node_modules/playwright/index.mjs'
import { fixture, mock, v1Node } from './fixture.mjs'
const sha = (body) => createHash('sha256').update(body).digest('hex')
const sourceRoot = join(import.meta.dirname, '../../../dist/connect/app/web')
const f = await fixture(mock([v1Node('【模拟】桌面资产')]))
const browser = await chromium.launch({ channel: 'chrome' })
try {
  const page = await browser.newPage()
  const captured = []
  page.on('response', (r) => {
    const url = new URL(r.url())
    if (url.origin !== f.url || url.pathname.startsWith('/api/')) return
    captured.push(
      r.body().then((body) => {
        const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1)
        const actual = sha(body)
        const disk = sha(readFileSync(join(sourceRoot, name)))
        assert.equal(actual, disk)
        return {
          name,
          status: r.status(),
          actual,
          disk,
          from: name === 'client.js' || name === 'index.html' ? 'daemon' : 'desktop',
        }
      }),
    )
  })
  const entry = await page.goto(f.url + '/#' + f.token, { waitUntil: 'networkidle' })
  const csp = entry.headers()['content-security-policy']
  assert(csp.includes("script-src 'self';"))
  const served = await Promise.all(captured)
  const source = readFileSync(process.argv[2], 'utf8')
    .trim()
    .split('\n')
    .map((line) => {
      const [expected, name] = line.split('  ')
      const runtime = served.find((e) => e.name === name)
      if (name !== 'index.html') assert.equal(runtime.actual, expected)
      else assert.notEqual(runtime.actual, expected)
      return { name, expected, servedBy: runtime.from, actual: runtime.actual }
    })
  assert.equal(source.length, 6)
  assert.equal(new Set(served.filter((r) => r.from === 'desktop').map((r) => r.name)).size, 5)
  assert.equal(new Set(served.filter((r) => r.from === 'daemon').map((r) => r.name)).size, 2)
  const result = { source, served, chrome: browser.version(), data: '【模拟】隔离空间，仅加载本机首页', csp }
  writeFileSync(process.argv[3], JSON.stringify(result, null, 2))
  console.log(served.map((x) => [x.name, x.from, x.actual]))
} finally {
  f.close()
  await browser.close()
}
