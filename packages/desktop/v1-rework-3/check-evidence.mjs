// Verify the attachments without running any browser or service.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
process.chdir(fileURLToPath(new URL('.',import.meta.url)))
const read=path=>fs.readFileSync(path,'utf8')
const json=path=>JSON.parse(read(path))
const digest=p=>createHash('sha256').update(fs.readFileSync(p)).digest('hex')
const same=(a,b)=>{assert.equal(digest(a),digest(b),a+' ≠ '+b)}
const spec={'v1-model.js':'v1/v1-browser-check.mjs','round3.js':'round3-check.cjs','reconciliation.js':'v1/projection.test.mjs','mutations.js':'v1/projection.test.mjs','old-gap.js':'v1/projection.test.mjs','limited-mutations.js':'limited-check.cjs','review.js':'review-check.cjs','check.js':'check.cjs','timeline.js':'timeline/preview.js'}
for(const [file,orig] of Object.entries(spec)){
  const a=read('../'+orig),b=read('inputs/'+file)
  const p=a.indexOf(b),s=a.slice(0,p).split('\n').length
  assert.ok(p>=0,file)
  console.log('unchanged excerpt',file,orig,s+'–'+(s+b.split('\n').length-2))
}
same('before.sha256','../v1-rework-2/desktop.sha256')
same('inputs/p04-replay.json','existing/before/p04-replay.log')
same('inputs/limited-before.json','../limited/before/sample.json')
assert.equal(digest('inputs/q03.json'),'31bdda5a42e5bc4a3acdd25134aae5a90dcd51bbe0b821c5ed5569e30afb984f')
assert.equal(digest('inputs/q03-sources.sha256'),'58d9f9582a47b886bb6936c67c42f48e3e27da87d3e378f96b72ff7c46c8a7d2')
const current=read('desktop.sha256').trim().split('\n').map(line=>line.split('  ')[1])
assert.equal(current.length,6)
for(const phase of ['before','after']){
  const a='existing/'+phase+'/',b='previous/'+phase+'/',prod=phase==='before'?'before-snapshot/':'../'
  for(const file of current){
    same(prod+file,a+file)
    same(prod+file,b+file)
  }
  for(const [hash,file] of read(a+'inputs.sha256').trim().split('\n').map(l=>l.split('  '))){
    assert.equal(hash,digest(a+file))
    if(!current.includes(file)) same('../'+file,a+file)
  }
  for(const file of ['timeline/index.html','timeline/preview.js','timeline/check.cjs'])same('../'+file,a+file)
  for(const file of ['fixtures.mjs','browser.mjs','projection.test.mjs','host/client.js','host/index.html','host-legacy/client.js','host-legacy/index.html','planner-research/pairs.json'])
    same('../v1-rework-2/'+file,b+'v1-rework-2/'+file)
  console.log(phase,'production 6/6 in each replay, unchanged tests, inputs and archived preview')
  if(process.env.INPUTS_ONLY) continue
  const results=json(phase+'/results.json')
  assert.equal(results.total,164)
  const previous=json(b+'v1-rework-2/after/results.json')
  assert.equal(previous.passed,112)
  let shots=0,calls=0,consoleMessages=new Set()
  for(const shell of ['host','standalone']){
    const suite=results.results.filter(r=>r.shell===shell)
    assert.equal(new Set(suite.map(r=>r.id)).size,82)
    const dir=phase+'/'+shell+'/'
    const images=new Set()
    for(const r of suite){
      const log=json(dir+r.id+'.json')
      assert.equal(log.before,phase==='before')
      assert.equal(log.id,r.id)
      assert.equal(log.shell,shell)
      assert.equal(log.pass,r.pass)
      assert.equal(log.csp,results.csp)
      assert.equal(log.snapshots.length,r.shots)
      assert.ok(r.shots>0)
      calls+=log.calls.length
      if(phase==='after'){
        assert.equal(log.pass,true,r.id)
        assert.deepEqual([log.errors,log.cspViolations,log.outside],[[],[],[]])
      }
      log.console.forEach(x=>consoleMessages.add(x))
      if(log.peer) images.add(log.peer)
      for(const s of log.snapshots) images.add(s.image)
    }
    const files=fs.readdirSync(dir).filter(f=>f.endsWith('.png'))
    assert.deepEqual(files.sort(),[...images].sort())
    for(const file of files) assert.ok(fs.statSync(dir+file).size>1000,file)
    shots+=images.size
    const prev=json(b+'v1-rework-2/after/'+shell+'/S07.json')
    const nav=prev.snapshots.at(-1).geometry.navigation
    assert.equal(nav,'reload')
    console.log(phase,shell,suite.filter(r=>r.pass).length+'/82',images.size+' PNG','R2 F5',prev.physicalF5Reloaded,'navigation',nav)
    for(const id of ['S01','S02'])console.log(shell,id,json(dir+id+'.json').move)
  }
  console.log(phase,shots+' PNG',calls+' calls','console', [...consoleMessages])
}
