// Offline two-by-two replay. Frozen Hermes responses for fictional quotes. No network or model provider.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { fixture } from './fixture.mjs'
import {
  startCase,
  waitUntil,
  result,
  finalSign,
  logView,
  signedReady,
  save,
  snapshot,
} from './candidate-fixture.mjs'
const dir = process.argv[2]
const hash = (x) => createHash('sha256').update(x).digest('hex')
const read = (file, checksum) => {
  const input = readFileSync(join(dir, file))
  assert.equal(hash(input), checksum)
  return JSON.parse(input)
}
const frozen = [
  read('original-metrics.json', 'd1dda42e00f7227e06dea22088f0e9e68ed3997dab937ba0f3bc38fc07e95e88'),
  read('alias-metrics.json', 'e17067368b1020cf3ce1e364818c6a88e1179210a1009e603a650604c71bbb19'),
]
assert.equal(frozen[0].goal, frozen[1].goal)
assert.deepEqual(frozen[0].materials, frozen[1].materials)
for (const plan of [0, 1])
  for (const material of [0, 1]) {
    const label = 'hermes-replay-' + plan + '-' + material
    const row = {
      label,
      plan,
      material,
      source:
        '【模拟】虚构报价，离线原样回放两次真实 Hermes 输出。0 中文指标，1 英文标识。混合组若进入判断与撰写，使用中文指标组的冻结响应。',
      goal: frozen[plan].goal,
      materials: frozen[plan].materials,
      requests: [],
      samples: [],
      calls: [],
    }
    const model = async (prompt, schema) => {
      const fields = schema.properties
      const phase = fields.nodes
        ? 'plan'
        : fields.evidence
          ? 'material'
          : fields.evidenceComparable
            ? 'judge'
            : fields.text
              ? 'compose'
              : 'unexpected'
      const sample = phase === 'plan' ? plan : phase === 'material' ? material : 0
      const original = frozen[sample].modelCalls.find((c) => c.phase === phase)
      assert(original, phase)
      row.calls.push({
        phase,
        sample,
        at: new Date().toISOString(),
        promptHash: hash(prompt),
        originalResponseHash: hash(JSON.stringify(original.value)),
        value: original.value,
      })
      return result(structuredClone(original.value))
    }
    let f
    try {
      f = await startCase({ row, model })
      assert.deepEqual(row.draft.hardConstraints, frozen[plan].draft.hardConstraints)
      const before = await waitUntil(async () => {
        const p = await f.read()
        return (signedReady(p) || p.nodes[1].researchError || p.cards.some((c) => c.kind === 'decision')) && p
      })
      logView(row, before, '首评后')
      assert.equal(row.samples[0].questions, 0)
      if (material === 1) {
        assert.equal(before.nodes[1].researchError, 'MISSING_EVIDENCE')
        assert.equal(before.nodes[1].phase, 'waiting_external')
        assert.equal(row.samples[0].conclusion, 0)
        assert.deepEqual(
          row.calls.map((c) => c.phase),
          ['plan', 'material'],
        )
      } else {
        assert.equal(before.nodes[1].decisionRecord.actor, 'system')
        assert.equal(before.nodes[1].decisionRecord.selectedOptionId, 'B')
        assert.equal(row.samples[0].conclusion, 1)
        await finalSign(f, row)
        assert.deepEqual(
          row.calls.map((c) => c.phase),
          ['plan', 'material', 'judge', 'compose'],
        )
      }
      const end = await f.read()
      f.close()
      const count = row.calls.length
      f = await fixture(model, row.source, f.dir)
      const reopened = logView(row, await f.read(), '重启后')
      assert.equal(row.calls.length, count)
      assert.equal(reopened.revision, end.revision)
      assert.equal(row.samples.at(-1).conclusion, material === 1 ? 0 : 1)
      if (material === 1) assert.equal(reopened.nodes[1].researchError, 'MISSING_EVIDENCE')
      else assert.equal(reopened.stage, 'signed')
      row.completedAt = new Date().toISOString()
      console.log(
        'PASS',
        label,
        row.calls.map((c) => c.phase),
        row.samples.at(-1).issue ?? reopened.stage,
      )
    } catch (e) {
      row.error = e.stack
      process.exitCode = 1
      console.error('FAIL', label, e.message.slice(0, 180))
    } finally {
      if (f) {
        await snapshot(f, row)
        f.close()
      }
      save(label, row)
    }
  }
