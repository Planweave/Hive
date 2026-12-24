import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync } from 'node:fs'
import { resolve } from 'node:path'
import { hermes } from '../../../dist/connect/app/adapters/planner/model.js'
import { fixture, meta, sign } from './fixture.mjs'

const dir = mkdtempSync('dist/connect/smoke-')
console.log(dir)
const save = (stage, data) => {
  appendFileSync(dir + '/http.jsonl', JSON.stringify({ stage, at: new Date(), data }) + '\n')
  console.log(stage)
}
const model = hermes({}, resolve('.hive-python/bin/python'))
const source = '【模拟】读书会目标与程序代点确认，真实 Hermes / Codex 文本调用，本机 HTTP 回读'
const f = await fixture(model, source, dir)
try {
  save('source', f.ui.source)
  const draft = await f.ui.plan(
    '【模拟】用一个 ai.compose 节点写一句不超过二十字的秋日读书会邀请语。只写文本，不发送，不联网，无其他步骤。',
    meta(),
  )
  save('draft', draft)
  assert.equal(draft.nodes.length, 1)
  assert.equal(draft.nodes[0].capability, 'ai.compose')
  assert.deepEqual(await f.ui.list(), [])
  const key = meta()
  const receipt = await f.ui.confirm(draft, key)
  save('confirm', receipt)
  assert.deepEqual(await f.ui.confirm(draft, key), receipt)
  save('running', await f.read())
  const p = await f.wait((p) => p.cards.some((c) => c.kind === 'signoff'), 235000)
  save('review', p)
  const n = p.nodes[0]
  assert.equal(n.runs.length, 1)
  assert(n.outputs[0].artifacts[0].text.trim())
  save('signoff', await f.ui.decide(p.id, sign(p), meta(p.revision)))
  const signed = await f.read()
  assert.equal(signed.stage, 'signed')
  assert.equal(signed.signed[0].outputs[0].runId, n.current)
  save('signed', signed)
  save('events', f.service.store.progress.events(p.id))
} finally {
  f.close()
}
const reopened = await fixture(
  async () => {
    throw Error('禁止重放')
  },
  source,
  dir,
)
try {
  const restored = await reopened.read()
  assert.equal(restored.stage, 'signed')
  assert.equal(restored.nodes[0].runs.length, 1)
  save('restored', restored)
} finally {
  reopened.close()
}
