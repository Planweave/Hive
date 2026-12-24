import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { existsSync, mkdtempSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { hermes } from '../adapters/planner/model.js'
import { killChildren } from './children.js'
import { listen } from './http.js'
import { Service } from './service.js'
import { check } from './store.js'

process.umask(0o077)
const root = resolve(import.meta.dirname, '../../../..')
const args = process.argv.slice(2)
check(!args.length || (args.length === 1 && args[0] === '--isolated'), '启动参数无效')
const directory = args.length
  ? mkdtempSync(join(tmpdir(), 'hive-simulation-'))
  : join(root, '.hive-simulation')
mkdirSync(directory, { recursive: true, mode: 0o700 })
const info = lstatSync(directory)
check(info.isDirectory() && info.uid === process.getuid?.() && !(info.mode & 0o077), '模拟目录须为本人专用')
const python = join(root, '.hive-python/bin/python')
const source =
  '【模拟】隔离空间 · ' +
  (existsSync(python) ? '本机 Hermes / Codex 文本调用' : 'AI 环境未安装') +
  ' · 无联网检索和外部操作'
const service = new Service(directory, hermes({}, python), source, existsSync(python), { simulation: true })
const { url, token, close } = await listen(service)
const file = join(directory, 'daemon.json')
const tmp = file + '.' + process.pid
writeFileSync(tmp, JSON.stringify({ url, token }), { mode: 0o600, flag: 'wx' })
renameSync(tmp, file)
console.log(
  '模拟目录 ' + directory + '\n' + source + '\n仅本人使用，勿分享带口令的本机链接。\n' + url + '/#' + token,
)
let stopping = false
async function stop() {
  if (stopping) return
  stopping = true
  rmSync(file, { force: true })
  // Refuse new model calls first, then end the ones in flight.
  close()
  killChildren()
  // Let the planner record the interrupted calls and remove their temporary files.
  for (const end = Date.now() + 2000; service.isBusy() && Date.now() < end; ) await delay(20)
  process.exit()
}
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(name, stop)
