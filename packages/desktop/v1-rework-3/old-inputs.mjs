// Unmodified fixture/functions copied from the archived suites. Keep raw input paths separate
// from the new, explicitly versioned variants in browser.mjs and matrix.test.mjs.
import fs from 'node:fs'
import vm from 'node:vm'
import {createHash} from 'node:crypto'
const read = file => fs.readFileSync(new URL('./inputs/'+file,import.meta.url),'utf8')
export const sample = name => JSON.parse(read(name+'.json'))
const sandbox = {createHash,structuredClone,TextEncoder,crypto,Date,sha:s=>createHash('sha256').update(s).digest('hex')}
const extract = (file,expr) => vm.runInNewContext(read(file)+'\n'+expr,{...sandbox,window:{}})
const proof = extract('reconciliation.js','makeReconciledPlan')
const old = extract('round3.js','window.sample')
export const originalProof = () => structuredClone(proof())
export const retired = mode => structuredClone(old(mode))
export const originalNegatives = extract('mutations.js','mutations')
export const limitedNegatives = extract('limited-mutations.js','cases')

export const frozenGap = () => structuredClone(vm.runInNewContext(read('old-gap.js')+'\nunresolved',{makeReconciledPlan:proof}))
export const saved = mode => {
  const r=sample('retry-'+(['reverse','omit'].includes(mode)?'gap':mode))
  const p=r.before??r.p??r
  if(mode==='reverse') p.cards[0].recovery.runIds.reverse()
  if(mode==='omit') p.cards[0].recovery.runIds.pop()
  return p
}
