import assert from 'node:assert/strict'
import test from 'node:test'
import { fixture, mock, node } from '../fixture.mjs'
import { interrupted } from './scenarios.mjs'
import { reconciliation } from '../../../../dist/connect/app/daemon/reconciliation.js'
import { dispatchAt } from '../../../../dist/connect/app/daemon/recovery.js'

test('核回凭据必须来自同轮相邻版本、相同调用及可核验的原文', async (t) => {
  const f = await fixture(mock([node('写')]), undefined, interrupted())
  t.after(() => f.close())
  const { store } = f.service
  const p = await f.read()
  const { approval, key } = store.latest(p.id)
  const events = store.progress.events(p.id)
  const n = store.progress.show(p.id).nodes[0]
  const a = n.runs[0]
  const snapshot = f.service.planning.open(key).snapshot(a.id)
  const packet = (id) => dispatchAt(events, n.id, id)
  const verify = (e = events, task = n, s = snapshot, mirror = store, dispatch = packet) =>
    reconciliation(e, task, 0, s, mirror, approval, dispatch)
  const proof = verify()
  assert.equal(proof.runId, a.id)
  assert.equal(proof.eventId, events.find((e) => e.command.type === 'reconcile').id)
  assert.equal(proof.verifyEventId, events.find((e) => e.command.type === 'verify').id)
  assert.deepEqual(proof, p.nodes[0].executions[0].reconciliation)
  for (const type of ['reconcile', 'verify'])
    assert.equal(verify(events.filter((e) => e.command.type !== type)), undefined)
  assert.equal(
    verify(events, n, { ...snapshot, call: { ...snapshot.call, id: 'wrong' } }),
    undefined,
  )
  assert.equal(verify(events, n, snapshot, { call: () => undefined }), undefined)
  assert.equal(
    verify(events, n, snapshot, { call: (id) => store.call(id), text: () => '' }),
    undefined,
  )
  const bad = structuredClone(n)
  bad.runs[1].version++
  assert.equal(verify(events, bad), undefined)
  assert.equal(
    verify(events, n, snapshot, store, (id) =>
      id === a.id ? packet(id) : { ...packet(id), approvalCardId: undefined },
    ),
    undefined,
  )
  assert.equal(verify(events, { ...n, outputs: [] }), undefined)
})
