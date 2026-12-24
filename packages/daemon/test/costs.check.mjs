import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fixture, meta, mock, v1Node } from './fixture.mjs'

const material = (title, depends = []) => v1Node(title, depends, '探索', null, 'material')

// Codex reports tokens but never a price, as recorded in every real turn.
function priced(tokens) {
  const base = mock([material('甲'), material('乙', [1]), v1Node('成品', [2])])
  let calls = 0
  const model = async (prompt, schema, tier) => {
    const answer = await base(prompt, schema, tier)
    if (!schema.properties.text) return answer
    calls++
    return { ...answer, usage: { input_tokens: tokens, output_tokens: 0 } }
  }
  return { model, calls: () => calls }
}

async function open(t, model) {
  const f = await fixture(model)
  t.after(() => f.close())
  return f
}

test('美元上限无法计量时在调用模型前拒绝，不留草稿', async (t) => {
  let calls = 0
  const base = mock([v1Node('成品')])
  const f = await open(t, (...args) => (calls++, base(...args)))
  await assert.rejects(f.ui.plan('【模拟】美元上限', { ...meta(), budget: { usd: 5 } }), /美元/)
  await assert.rejects(f.ui.plan('【模拟】双重上限', { ...meta(), budget: { usd: 5, tokens: 100 } }), /美元/)
  assert.equal(calls, 0)
  assert.deepEqual(await f.ui.drafts(), [])

  const draft = await f.ui.plan('【模拟】未设美元', { ...meta(), budget: { usd: null, tokens: 100 } })
  const before = calls
  await assert.rejects(
    f.ui.revise('改短', { ...meta(draft.revision), planId: draft.id, budget: { usd: 5 } }),
    /美元/,
  )
  assert.equal(calls, before)
  assert.deepEqual(await f.ui.drafts(), [draft])
})

test('未指定 Token 上限时默认限额生效，超出后停止派发', async (t) => {
  const { model, calls } = priced(300_000)
  const f = await open(t, model)
  const draft = await f.ui.plan('【模拟】默认上限', meta())
  assert.equal(draft.budget.tokens, 300_000)
  await f.ui.confirm(draft, meta())
  const tripped = await f.wait((p) => p.stage === 'tripped')
  assert.equal(calls(), 1)
  assert(tripped.cards.some((c) => c.kind === 'budget'))
})

test('明确指定的上限优先，null 表示本人不设 Token 上限', async (t) => {
  const f = await open(t, mock([v1Node('成品')]))
  const budget = async (value) =>
    (await f.ui.plan('【模拟】上限 ' + JSON.stringify(value), { ...meta(), budget: value })).budget
  assert.deepEqual(await budget({ tokens: 100 }), { tokens: 100 })
  assert.deepEqual(await budget({ tokens: null }), { tokens: null })
  assert.deepEqual(await budget({ activeMinutes: 60 }), { tokens: 300_000, activeMinutes: 60 })
})

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
async function until(ok, message) {
  for (const end = Date.now() + 5000; Date.now() < end; await delay(20)) if (ok()) return
  throw Error(message)
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'])
  test('收到 ' + signal + ' 后结束模型进程及其子进程，再退出服务', async (t) => {
    // The entry resolves its root from its own location. A copy keeps the stand-in
    // interpreter and all data away from the workspace's real environment.
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'hive-stop-')))
    const app = join(root, 'dist/connect/app')
    cpSync('dist/connect/app', app, { recursive: true })
    const bin = join(root, '.hive-python/bin')
    mkdirSync(bin, { recursive: true })
    // Like hermes.py: the interpreter waits on a child which ignores a polite stop.
    writeFileSync(
      join(bin, 'python'),
      `#!/bin/sh\nsh -c 'trap "" TERM INT HUP; echo $$ > "$HOME/child"; while :; do sleep 1; done' &\necho $$ > "$HOME/parent"\nwait\n`,
    )
    chmodSync(join(bin, 'python'), 0o755)
    const pids = () => ['parent', 'child'].map((name) => Number(readFileSync(join(root, name), 'utf8')))
    const host = spawn(process.execPath, [join(app, 'daemon/main.js')], {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, HOME: root },
    })
    t.after(() => {
      host.kill('SIGKILL')
      for (const name of ['parent', 'child'])
        if (existsSync(join(root, name))) {
          const pid = Number(readFileSync(join(root, name), 'utf8'))
          if (pid && alive(pid)) process.kill(pid, 'SIGKILL')
        }
      rmSync(root, { recursive: true, force: true })
    })
    let link
    for await (const line of createInterface({ input: host.stdout }))
      if (line.startsWith('http://')) {
        link = new URL(line)
        break
      }
    const request = fetch(link.origin + '/api/plan', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + link.hash.slice(1), 'content-type': 'application/json' },
      body: JSON.stringify({ text: '【模拟】停止', meta: { requestId: 'stop' } }),
    }).catch(() => {})
    await until(
      () => ['parent', 'child'].every((n) => existsSync(join(root, n)) && readFileSync(join(root, n), 'utf8').trim()),
      '模型进程未启动',
    )
    const running = pids()
    assert(running.every(alive))
    const exit = once(host, 'exit')
    host.kill(signal)
    const [code] = await exit
    await request
    assert.equal(code, 0)
    await until(() => !running.some(alive), '模型进程仍在运行 ' + running.filter(alive))
    assert(!existsSync(join(root, '.hive-simulation/daemon.json')))
  })
