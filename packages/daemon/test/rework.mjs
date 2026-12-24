import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync } from 'node:fs'
import { resolve } from 'node:path'
import { hermes } from '../../../dist/connect/app/adapters/planner/model.js'
import { fixture, meta, decision, node, mock, sign } from './fixture.mjs'

const dir = mkdtempSync('dist/connect/rework-')
console.log(dir)
const source = '【模拟】固定草稿、程序代点改向和返工 · 真实 Hermes / Codex 执行两次 · 本机 HTTP'
const save = (stage, data) =>
  appendFileSync(dir + '/http.jsonl', JSON.stringify({ stage, data }) + '\n')
const plan = mock([node('季节', [], '反馈', ['秋天', '春天']), node('原始邀请', [1])])
const compose = hermes({}, resolve('.hive-python/bin/python'))
const calls = []
const f = await fixture(
  async (prompt, schema, tier) => {
    if (schema.properties.nodes) return plan(prompt, schema, tier)
    calls.push(prompt)
    return compose(prompt, schema, tier)
  },
  source,
  dir,
)
try {
  const d = await f.ui.plan('【模拟】读书会邀请，不发送', meta())
  const key = meta()
  const receipt = await f.ui.confirm(d, key)
  assert.deepEqual(await f.ui.confirm(d, key), receipt)
  const p = await f.read()
  save('initial', p)
  await f.ui.propose(
    p.id,
    {
      actor: 'user',
      command: {
        type: 'propose',
        revision: p.revision,
        reason: '【模拟】突出季节',
        changes: [
          { nodeId: 'n2', instruction: '只写一句含秋风二字的读书会邀请，最多二十字，不发送。' },
        ],
      },
    },
    meta(p.revision),
  )
  for (const kind of ['change', 'decision']) {
    const next = await f.read()
    const card = next.cards.find((c) => c.kind === kind)
    await f.ui.decide(
      p.id,
      decision(card, true, kind === 'decision' ? '秋天' : undefined),
      meta(next.revision),
    )
  }
  const review = (p) => p.cards.some((c) => c.kind === 'signoff')
  const v2 = await f.wait(review, 235000)
  save('v2', v2)
  assert.equal(v2.nodes[1].version, 2)
  assert.match(calls[0], /秋风/)
  await f.ui.decide(
    p.id,
    decision(v2.cards[0], false, '缩短至十个字内，保留秋风。', ['n2']),
    meta(v2.revision),
  )
  const v3 = await f.wait(review, 235000)
  save('v3', v3)
  save('prompts', calls)
  assert.equal(v3.nodes[1].version, 3)
  assert.equal(calls.length, 2)
  assert.match(calls[1], /缩短至十个字/)
  await assert.rejects(f.ui.decide(p.id, sign(v2), meta(v2.revision)), /STALE_REVISION/)
  await f.ui.decide(p.id, sign(v3), meta(v3.revision))
  const signed = await f.read()
  assert.equal(signed.signed[0].outputs[0].version, 3)
  save('signed', signed)
  save('events', f.service.store.progress.events(p.id))
  console.log(
    'PASS',
    signed.nodes[1].outputs.map((o) => o.artifacts[0].text),
  )
} finally {
  f.close()
}
