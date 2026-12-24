// Unit checks only. The synthetic pair is never written to the core or sent to a model.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { verifyProgressPlan, verifyConstraintSource } from '../../../dist/connect/app/daemon/boundary.js'
import { verifyCitations } from '../../../dist/connect/app/daemon/research.js'
import { outcomeToDecisionSpec } from '../../../dist/connect/app/daemon/judgment-bridge.js'
import { parseResearchMaterial } from '../../../dist/connect/app/adapters/planner/planner.js'
import { caseData, save } from './candidate-fixture.mjs'
const [pair] = JSON.parse(readFileSync(join(process.env.HIVE_DATA, 'research-pairs.json'), 'utf8'))
const c = { id: 'hc-arrival-days', field: '到账天数', operator: 'lte', value: 0, label: '必须当天到账' }
const d = { ...pair.draft, hardConstraints: [c] }
const p = { ...pair.toProgress, hardConstraints: [{ ...c }] }
const rejects = []
assert.equal(verifyProgressPlan(p, d), p)
verifyConstraintSource(d, '【模拟】比较工具，必须当天到账。')
assert.throws(
  () => verifyConstraintSource(d, '【模拟】比较工具，优先尽早到账。'),
  /CONSTRAINT_SOURCE_MISMATCH/,
)
for (const key of Object.keys(c)) {
  const copy = structuredClone(p)
  delete copy.hardConstraints[0][key]
  assert.throws(() => verifyProgressPlan(copy, d), /INCOMPLETE_TO_PROGRESS/)
  rejects.push(key)
}
const altered = { ...p, hardConstraints: [{ ...c, value: 1 }] }
assert.throws(() => verifyProgressPlan(altered, d), /INCOMPLETE_TO_PROGRESS/)
const material = parseResearchMaterial(pair.artifact.text)
const verified = verifyCitations(material, pair.draft)
const bundle = {
  ...material,
  evidence: verified,
  planId: d.id,
  nodeId: 'n2',
  evidenceVersion: 'unit',
  hardConstraints: [
    { id: c.id, label: c.label, description: JSON.stringify(c), source: 'plan', mustSatisfy: true },
  ],
}
const outcome = {
  planId: d.id,
  nodeId: 'n2',
  evidenceVersion: 'unit',
  excludedOptions: [{ optionId: 'A' }, { optionId: 'B' }],
  coreDecision: {
    prompt: '【模拟】仅检查桥接结构',
    questionVersion: 1,
    evidenceVersion: 'unit',
    options: [],
    profiles: [],
    recommendedOptionId: 'A',
    recommendation: '工具A',
    basis: { summary: '无匹配', gap: '无匹配', columns: [], rows: [], sources: ['quote-A', 'quote-B'] },
  },
}
const gap = outcomeToDecisionSpec(bundle, outcome, { hardConstraints: [c] }, 'n2')
assert(gap.basis.gap.includes('均不满足'))
assert.equal(gap.options.length, 2)
assert(gap.options.every((option) => option.satisfies[c.id] === false))
assert.equal(gap.recommendedOptionId, undefined)
const mismatch = outcomeToDecisionSpec(bundle, outcome, {}, 'n2')
assert.match(mismatch.basis.gap, /缺少/)
assert.equal(mismatch.recommendedOptionId, undefined)
save('constraint-unit', {
  data: '【模拟】纯函数边界与桥接结构断言，未写核心或调用评估器，不作同版 Q03 通过证据',
  rejects,
  c,
  gap,
  mismatch,
})
console.log('PASS constraint unit', rejects.join(','), gap.basis.gap, mismatch.basis.gap)
