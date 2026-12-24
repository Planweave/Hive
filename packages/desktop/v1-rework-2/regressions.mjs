// Copy original tests without edits, since older suites write into their own directories.
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'

const root = import.meta.dirname
const cwd = path.dirname(root)
const stage = process.env.BASELINE === '1' ? 'before' : 'after'
const source = stage === 'before' ? path.join(root, 'before-snapshot') : cwd
const out = path.join(root, 'existing', stage)
const hive = path.resolve(cwd, '../../..')
const p04 = hive + '/hive-evidence/fixtures/multi-policy'
const inputs = ['index.html', 'desktop.js', 'projection.js', 'desktop.css', 'timeline/timeline.css', 'timeline/timeline.js']
const oldChecks = ['check', 'review-check', 'recovery-check', 'limited-check', 'round3-check']
const copies = [...oldChecks.map(x => x + '.cjs'), 'policy-check.cjs', 'v1/projection.test.mjs',
  'v1/v1-browser-check.mjs', 'v1-rework-1/rework1.test.mjs', 'v1-rework-1/rework1-browser-check.mjs']
const digest = p => createHash('sha256').update(fs.readFileSync(p)).digest('hex')
const sources = []
for (const rel of [...inputs, ...copies]) {
  const from = path.join(inputs.includes(rel) ? source : cwd, rel)
  const dest = path.join(out,rel)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.copyFileSync(from,dest)
  if (digest(dest) !== digest(from)) throw Error(rel)
  sources.push(digest(dest) + '  ' + rel)
}
fs.writeFileSync(path.join(out,'inputs.sha256'), sources.join('\n') + '\n')
const logs = []
async function run(name,...args) {
  const log = fs.createWriteStream(path.join(out, name + '.log'))
  const proc = spawn(process.execPath, args, { cwd, stdio: ['ignore','pipe','pipe'] })
  proc.stdout.pipe(log, { end:false })
  proc.stderr.pipe(log, { end:false })
  const [exit,signal] = await once(proc, 'close')
  log.end()
  await once(log, 'finish')
  logs.push({ name, args, exit, signal })
  console.log(stage, name, exit, signal)
  fs.writeFileSync(path.join(out,'results.json'), JSON.stringify(logs,null,2) + '\n')
}
const server = http.createServer((req,res) => {
  const file = req.url === '/' ? 'index.html' : req.url.slice(1)
  if (!inputs.includes(file)) return res.writeHead(404).end()
  res.writeHead(200, { 'Content-Type': file.endsWith('html') ? 'text/html' : file.endsWith('css') ? 'text/css' : 'text/javascript',
    'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" })
  res.end(fs.readFileSync(path.join(out,file)))
})
server.listen(5185,'127.0.0.1')
await once(server, 'listening')
try {
  await run('v1-unit','--test',out + '/v1/projection.test.mjs')
  await run('rework1-unit','--test',out + '/v1-rework-1/rework1.test.mjs')
  await run('p04-replay',p04 + '/p04-replay.mjs',hive + '/hive-progress/packages/core/dist/progress-v1/src/progress/index.js',out)
  await run('v1-browser',out + '/v1/v1-browser-check.mjs')
  await run('rework1-browser',out + '/v1-rework-1/rework1-browser-check.mjs')
  await run('check-policy',out + '/check.cjs',out + '/check-policy',p04)
  for (const name of oldChecks) await run(name,out + '/' + name + '.cjs',out + '/' + name)
} finally {
  server.close()
}
if (logs.some(l => l.exit !== 0)) process.exitCode = 1
