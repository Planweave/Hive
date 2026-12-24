import { fixture, meta, node, mock } from '../fixture.mjs'
import { join } from 'node:path'
import { appendFileSync } from 'node:fs'
import { Store } from '../../../../dist/connect/app/daemon/store.js'
import { Planning } from '../../../../dist/connect/app/daemon/planning.js'
import assert from 'node:assert/strict'
const [dir, step] = process.argv.slice(2)
const goal = '【模拟】核回原稿后门禁退回，再次中断'
const model = mock([{ ...node('成稿', [], '反馈'), purpose: 'deliverable' }], async () => {
  appendFileSync(join(dir, 'model.log'), step + '\n')
  if (step === 'B') process.exit(46)
  return { text: '【模拟】第一稿' }
})
if (step === 'A') {
  const f = await fixture(model, undefined, dir)
  // Exit after both real ready snapshots are durable, before the core gets the output.
  f.service.submit = () => process.exit(45)
  const d = await f.ui.plan(goal, meta())
  await f.ui.confirm(d, meta())
} else {
  // Use real planner and core APIs for the deterministic failing gate from ready-prefix.mjs.
  const store = new Store(dir)
  const planning = new Planning(store, model)
  const [{ draft, approval, key }] = store.all()
  const id = draft.id,
    nodeId = 'n1',
    engine = planning.open(key),
    db = store.progress
  const system = (command) => db.apply(id, crypto.randomUUID(), { actor: 'system', command })
  const view = () => db.show(id)
  const { runId, version } = view().nodes[0]
  const snapshot = engine.snapshot(runId)
  assert.deepEqual(snapshot, store.call(runId).snapshot)
  system({ type: 'recover' })
  const verified = engine.recover(snapshot.packet, approval, snapshot)
  assert.equal(verified.action, 'review')
  const { text, sha256 } = verified.artifact
  assert.equal(store.text(sha256), text)
  system({
    type: 'reconcile',
    nodeId,
    runId,
    version,
    reason: '【模拟】核对原稿',
    result: { summary: text, artifacts: [{ path: 'a.txt', sha256 }] },
  })
  system({ type: 'verify', nodeId, runId, ok: false, reason: '【模拟】未通过，返工' })
  assert.equal(view().nodes[0].version, 2)
  system({ type: 'dispatch', nodeId, revision: view().revision })
  const b = db.packet(id, nodeId)
  await engine.execute(b, {}, async (s) => store.snapshot(b, s))
}
throw Error('未命中断点')
