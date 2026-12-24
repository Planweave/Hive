// The R2 suite writes next to its own sources. Only run byte-identical copies.
import fs from 'node:fs'
import path from 'node:path'
import {spawnSync} from 'node:child_process'
const root = import.meta.dirname
const baseline = process.env.BASELINE === '1'
const phase = baseline ? 'before' : 'after'
const prod = baseline ? root + '/before-snapshot' : path.dirname(root)
const src = path.dirname(root) + '/v1-rework-2'
const dir = root + '/previous/' + phase
const tests = dir + '/v1-rework-2'
for(const [base, dst, files] of [
  [prod,dir,['index.html','desktop.css','projection.js','desktop.js','timeline/timeline.css','timeline/timeline.js']],
  [src,tests,['fixtures.mjs','browser.mjs','projection.test.mjs','host/client.js','host/index.html','host-legacy/client.js','host-legacy/index.html','planner-research/pairs.json']],
]) for(const f of files){
  fs.mkdirSync(path.dirname(dst+'/'+f),{recursive:true})
  if(!fs.existsSync(dst+'/'+f)||!fs.readFileSync(base+'/'+f).equals(fs.readFileSync(dst+'/'+f)))
    fs.copyFileSync(base+'/'+f,dst+'/'+f)
  if(!fs.readFileSync(base+'/'+f).equals(fs.readFileSync(dst+'/'+f))) throw Error(f)
}
for (const args of [['--test','projection.test.mjs'],['browser.mjs']]){
  const proc=spawnSync(process.execPath,args,{cwd:tests,env:{...process.env,BASELINE:'0'},encoding:'utf8'})
  const name=args.at(-1).replace('.mjs','.log')
  fs.writeFileSync(dir+'/'+name,proc.stdout + proc.stderr)
  console.log(phase,name,proc.status,proc.stdout.slice(-150))
  if(proc.status) process.exitCode=1
}
