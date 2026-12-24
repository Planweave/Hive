// Two independent Node processes, SQLite file, and a blocked fixture model.
// No external API. The peer must never reach the model on any replay.
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { planner } from './planner.ts'

const goal = '【模拟】跨进程原子重试'
const settings = { requestId: 'plan-1', budget: { tokens: 10000, usd: 10 } }
const edit = { requestId: 'edit-2' }
const retry = { requestId: 'retry-2', revision: 2 }
const raw = missing => ({
  name: goal, goal, success: '可签收', mode: 'delivery', limitation: '', minutes: 2,
  nodes: [{
    title: goal, instruction: '写一页建议', minutes: 2, depends: [], policy: '交付', why: '用户要求',
    gate: '本人签收', capability: 'ai.compose', choices: [], seconds: 0, modelTier: 'cheap',
    ...(missing ? {} : { purpose: 'deliverable' }),
  }],
})
const action = (p, op) => op === 'plan'
  ? p.plan(goal, { budget: { usd: 10, tokens: 10000 }, requestId: 'plan-1' })
  : op === 'revise' ? p.revise('【模拟】补充预算', edit) : p.retryValidation(retry)
const peerModel = async () => { throw Error('DUPLICATE_CALL') }
if (process.argv[2] === 'peer') {
  const p = planner(peerModel, [], { file: process.argv[3] })
  const op = process.argv[4]
  const conflict = op === 'plan' ? p.plan(goal + 'X', settings)
    : op === 'revise' ? p.revise('【模拟】其他意见', edit) : p.retryValidation({ ...retry, revision: 1 })
  await assert.rejects(conflict, /REQUEST_COLLISION/)
  const pending = action(p, op)
  process.send('waiting')
  const draft = await pending
  process.send(draft)
  p.close()
} else {
  const dir = mkdtempSync(join(tmpdir(), 'atomic-requests-'))
  const file = join(dir, 'requests.db')
  let plans = 0, repairs = 0
  let entered, release
  const model = async (_, schema) => {
    const isRepair = !!schema.properties.ambiguous
    if (isRepair) repairs++
    else plans++
    // Close while the last call of the operation is in flight. The second
    // plan still needs to enter its repair before closing can be requested.
    if (isRepair || plans !== 2) {
      entered.resolve()
      await release.promise
    }
    if (isRepair && repairs === 1) throw Error('TIMEOUT')
    return {
      model: 'mock-atomic', session: null, cost: null, usage: null,
      value: isRepair ? {
        ambiguous: false, question: '', choices: [], suggestions: [],
        patches: [{ nodeIndex: 1, purpose: 'deliverable' }], reason: '用途已补齐',
      } : raw(plans === 2),
    }
  }
  try {
    for (const op of ['plan', 'revise', 'retryValidation']) {
      entered = Promise.withResolvers()
      release = Promise.withResolvers()
      const p = planner(model, [], { file })
      const leader = op === 'plan' ? p.plan(goal, settings) : action(p, op)
      await entered.promise
      const child = fork(import.meta.filename, ['peer', file, op], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
      const exit = once(child, 'exit')
      try {
        const [status] = await Promise.race([once(child, 'message'), exit])
        assert.equal(status, 'waiting')
        const received = once(child, 'message')
        p.close() // an open request must keep its claim until the receipt commits
        release.resolve()
        const [draft, [other]] = await Promise.all([leader, Promise.race([received, exit])])
        assert.deepEqual(draft, other)
        assert.equal((await exit)[0], 0)
        const recovered = planner(peerModel, [], { file })
        assert.deepEqual(await action(recovered, op), draft)
        assert.deepEqual(recovered.current().draft, draft)
        assert.equal(recovered.counts().executionCount, 0)
        assert.equal(recovered.counts().planningCalls, plans + repairs)
        console.log(JSON.stringify({ op, sameDraft: true, collisionRejected: true, reopen: true, status: draft.validation.status,
          revision: draft.revision, source: 'simulated_model_real_processes', ...recovered.counts() }))
        recovered.close()
      } finally {
        release.resolve()
        if (child.exitCode == null) child.kill()
        p.close()
      }
    }
    assert.equal(plans, 2)
    assert.equal(repairs, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
