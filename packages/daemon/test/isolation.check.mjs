import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { statSync, existsSync } from 'node:fs'
import { join } from 'node:path'

test('两个独立本机正式入口、P04 回放和模型桩使用各自新目录和端口', async (t) => {
  const processes = []
  t.after(async () => {
    for (const child of processes) {
      if (child.exitCode !== null || child.signalCode !== null) continue
      const exit = once(child, 'exit')
      child.kill('SIGTERM')
      await exit
    }
  })
  async function open(...args) {
    const child = spawn(process.execPath, args, {
      stdio: ['ignore', 'pipe', 'inherit'],
      timeout: 15000,
    })
    processes.push(child)
    const lines = createInterface({ input: child.stdout })
    let dir
    for await (const line of lines) {
      if (line.startsWith('模拟目录 ')) dir = line.slice(5)
      if (!line.startsWith('http://')) continue
      const { origin, hash, port, hostname } = new URL(line)
      assert.equal(hostname, '127.0.0.1')
      assert.equal(statSync(dir).mode & 0o777, 0o700)
      assert.equal((await fetch(origin)).status, 200)
      const post = async (path, token = hash.slice(1)) => {
        const res = await fetch(origin + '/api/' + path, {
          method: 'POST',
          headers: { origin, authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          body: '{}',
        })
        return res.ok ? res.json() : res.status
      }
      const { source } = await post('info')
      assert.match(source, /【模拟】/)
      const plans = await post('list')
      console.log(args.at(-1), port, source, plans.length)
      return { dir, port, post, plans, source, token: hash.slice(1), child }
    }
    throw Error('未启动')
  }
  const real = () => open('dist/connect/app/daemon/main.js', '--isolated')
  const a = await real(),
    b = await real()
  const p = await open('packages/daemon/test/isolated.mjs', 'p04')
  const m = await open('packages/daemon/test/isolated.mjs', 'review')
  const hosts = [a, b, p, m]
  for (const key of ['dir', 'port', 'token'])
    assert.equal(new Set(hosts.map((h) => h[key])).size, hosts.length)
  assert.equal(await a.post('list', b.token), 403)
  assert.equal(p.plans[0].strategies.length, 4)
  assert.equal(p.plans[0].readOnly, true)
  assert.match(m.source, /模型桩/)
  for (const h of [a, b]) {
    assert.deepEqual(h.plans, [])
    assert.match(h.source, /Hermes|环境未安装/)
    const file = join(h.dir, 'daemon.json')
    assert.equal(statSync(file).mode & 0o777, 0o600)
    const exit = once(h.child, 'exit')
    h.child.kill('SIGTERM')
    await exit
    assert(!existsSync(file))
  }
})
