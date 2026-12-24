// The archived preview has its own fixed URL. Serve only isolated, unchanged copies.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'

const root = import.meta.dirname
const desktop = path.dirname(root)
const counts = []
for (const stage of ['before', 'after']) {
  const dir = path.join(root,'existing',stage,'timeline')
  for (const file of ['index.html','preview.js','check.cjs'])
    fs.copyFileSync(path.join(desktop,'timeline',file),path.join(dir,file))
  const server = http.createServer((req,res) => {
    const file = req.url === '/' ? 'index.html' : req.url.slice(1)
    if (!['index.html','preview.js','timeline.css','timeline.js'].includes(file)) return res.writeHead(404).end()
    const type = file.endsWith('.html') ? 'text/html' : file.endsWith('.css') ? 'text/css' : 'text/javascript'
    res.writeHead(200,{ 'Content-Type': type, 'Cache-Control':'no-store' })
    res.end(fs.readFileSync(path.join(dir,file)))
  })
  server.listen(5184,'127.0.0.1')
  await once(server,'listening')
  try {
    const log = fs.openSync(path.join(dir,'check.log'),'w')
    const child = spawn(process.execPath,['check.cjs','evidence'],{cwd:dir,stdio:['ignore',log,log]})
    const [exit,signal] = await once(child,'close')
    fs.closeSync(log)
    counts.push({ stage, exit, signal })
  } finally {
    server.close()
  }
}
console.log(JSON.stringify(counts))
if (counts.some(r => r.exit !== 0)) process.exitCode = 1
