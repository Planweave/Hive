import {chromium} from '../../../dist/connect/browser/node_modules/playwright/index.mjs'
import {fixture,meta} from './fixture.mjs'
import {purposeModel,scenarios} from './purpose.mjs'
import {mkdirSync,writeFileSync} from 'node:fs'
import assert from 'node:assert/strict'
const dest='dist/connect/r3-evidence'
mkdirSync(dest,{recursive:true})
const browser=await chromium.launch({channel:'chrome'})
const page=await browser.newPage({viewport:{width:1340,height:930}})
page.setDefaultTimeout(5000)
const q=sel=>page.locator(sel)
const click=sel=>q(sel).click()
const shot=name=>page.screenshot({path:dest+'/'+name+'.png'})
const wait=text=>q('[role=status]').filter({hasText:text}).waitFor()
const reload=async()=>{await page.reload();await wait('已读取')}
const requests=[]
const errors=[]
page.on('pageerror',e=>errors.push(e.message))
page.on('request',r=>{if(/\/api\/(decide|done|confirm|plan)$/.test(r.url()))requests.push(r.postDataJSON())})
async function personal(){
 await click('.review')
 await q('aside textarea').fill('【模拟】本人补充')
 await click('.approve')
 await wait('已核对')
}
async function run(scenario){
  const calls=[]
  requests.length=0
  const f=await fixture(purposeModel(scenario,calls))
  try{
    await page.goto(f.url+'/#'+f.token)
    await wait('已读取')
    await click('#create')
    await q('#input').fill('【模拟】'+scenario)
    await click('#generate')
    await wait('草稿待确认')
    await click('#confirm')
    await wait('已核对')
    const initial=await f.wait(p=>p.cards.length||p.nodes.some(n=>n.phase==='waiting_user'))
    await reload()
    if(initial.nodes.some(n=>n.phase==='waiting_user'))await personal()
    let p=await f.read()
    const proof={initial,source:f.ui.source,requests,calls}
    if(scenario==='material'||scenario==='noDelivery'){
      await reload()
      assert.equal(await q('.review').count(),0)
      assert.equal(p.stage,scenario==='material'?'redraft':'completed')
      await shot('purpose-'+scenario)
      proof.after=p
      if(scenario==='material'){
        await page.getByRole('button',{name:'重新规划'}).click()
        const input=await q('#input').inputValue()
        assert(input.includes(p.feedback)&&input.includes('【模拟】本人补充'))
        await click('#generate')
        await wait('草稿待确认')
        assert.deepEqual(await f.ui.list(),[p])
        assert.equal(calls.length,1)
        await shot('purpose-redraft')
        await click('#confirm')
        await wait('已核对')
        const next=(await f.ui.list()).find(x=>x.id!==p.id)
        assert.equal(next.cards[0].kind,'signoff')
        assert.equal(calls.length,2)
        proof.next=next
        await shot('purpose-reconfirmed')
      }
    }else{
      if(scenario==='parallel'){
        await click('.review')
        assert.equal(await q('.openFile').count(),2)
        await q('aside input[value=n2]').check()
        await q('aside textarea').fill('【模拟】只改甲')
        await shot('purpose-return')
        await click('.reject')
        await wait('已核对')
        p=await f.wait(p=>p.cards.some(c=>c.kind==='signoff'))
        assert.deepEqual(p.nodes.map(n=>n.runs.length),[1,2,1,2,1,0])
        assert.deepEqual(p.cards[0].manifest.map(m=>m.version),[2,1])
        assert.equal(calls.length,4)
        await reload()
      }
      proof.beforeSign=p
      await click('.review')
      const files=p.cards[0].manifest
      assert.equal(await q('.openFile').count(),files.length)
      for(const [i,file] of files.entries()){
        const n=p.nodes.find(n=>n.id===file.nodeId)
        assert.equal(n.purpose,'deliverable')
        assert(await q('.approve').isDisabled())
        await q('.openFile').nth(i).click()
        const preview=await q('dialog[open]').innerText()
        const expected=n.outputs.find(o=>o.runId===file.runId).artifacts[0]
        assert(preview.includes(expected.text)&&preview.includes(file.path))
        if(i===0)await shot('purpose-'+scenario+'-preview')
        await page.keyboard.press('Escape')
        await q('.openFile').nth(i).filter({hasText:'已查看'}).waitFor()
      }
      await click('.approve')
      await wait('已核对')
      await reload()
      const signed=await f.read()
      assert.equal(signed.signed.length,1)
      assert.deepEqual(signed.signed[0].manifest,files)
      proof.signed=signed
      if(scenario==='gate'){
        assert.equal(signed.stage,'active')
        assert.equal(signed.nodes[2].phase,'waiting_user')
        await shot('gate-after-refresh')
        await personal()
        await reload()
        assert.equal(requests.filter(r=>r.request?.command.type==='done').length,1)
      }
      const result=await f.read()
      assert.equal(result.stage,'signed')
      assert.deepEqual(result.signed,signed.signed)
      assert.equal(requests.filter(r=>r.request?.command.approve).length,1)
      assert.equal(await q('.review').count(),0)
      await shot('purpose-'+scenario+'-signed')
      proof.result=result
    }
    writeFileSync(dest+'/chrome-purpose-'+scenario+'.json',JSON.stringify(proof,null,2))
    console.log('PASS Chrome',scenario,calls)
  }catch(e){
    console.error(scenario,await q('body').innerText())
    await shot('purpose-failure')
    throw e
  }finally{f.close()}
}
try{
 for(const scenario of Object.keys(scenarios))await run(scenario)
 assert.deepEqual(errors,[])
}finally{await browser.close()}
