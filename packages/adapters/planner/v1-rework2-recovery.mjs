// Real isolated Progress + planner SQLite. Only this script's synthetic copy
// is perturbed, one field at a time. No live data and no network calls.
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { planner, toProgress } from './planner.ts'
const { Progress } = await import(pathToFileURL(resolve(process.argv[2])))
const dir = mkdtempSync(join(tmpdir(), 'recovery-rw2-'))
const dbFile = join(dir, 'planner.db')
let clock = Date.parse('2026-12-22T12:00:00Z')
const core = new Progress(join(dir, 'core.db'), { workspaceId: 'mock', deviceId: 'local',
  tools: [], requireRecoverySnapshots: true, now: () => new Date(clock).toISOString() })
let events, release = Promise.withResolvers()
let entered = Promise.withResolvers()
const source = {
  packet: (...args) => core.packet(...args),
  show: id => core.show(id),
  events: id => events ?? core.events(id),
  matchesPacket: (...args) => core.matchesPacket(...args),
}
const goal = '【模拟】预算熔断且退役后再次中断'
const result = value => ({ model: 'fixture', session: null, usage: null, cost: null, value })
const model = async (_, schema) => {
  if (schema.properties.nodes) return result({
    name: goal, goal, success: '签收', mode: 'delivery', minutes: 5, limitation: '',
    nodes: [{ title: goal, instruction: '写一页', policy: '交付', why: '用户要求', gate: '预览签收',
      capability: 'ai.compose', purpose: 'deliverable', choices: [], seconds: 0, modelTier: 'cheap', depends: [], minutes: 5 }],
  })
  entered.resolve()
  await release.promise
  return result({ text: '【模拟】原稿' })
}
const p = planner(model, [], { file: dbFile, progress: source })
const db = new DatabaseSync(dbFile)
try {
  const draft = await p.plan(goal, { budget: { activeMinutes: 1 } })
  p.confirm(draft)
  const id = draft.id
  const view = () => core.show(id)
  const send = (actor, command, context) => {
    clock += 500
    return core.apply(id, randomUUID(), { actor, command }, context)
  }
  const approve = (kind, fields = {}, context) => {
    const card = view().cards.find(c => c.kind === kind)
    send('user', { type: 'decide', cardId: card.id, version: card.version, approve: true, ...fields }, context)
  }
  const dispatch = () => {
    send('system', { type: 'dispatch', nodeId: 'n1', revision: view().revision })
    return core.packet(id, 'n1')
  }
  send('chief', { type: 'create', plan: toProgress(draft) })
  approve('plan')
  const a = dispatch()
  const runA = p.execute(a, {})
  await entered.promise
  clock += 120000
  send('system', { type: 'tick' })
  assert.equal(view().nodes[0].runs[0].reason, 'budget')
  approve('budget', { extend: { activeMinutes: 60 } })
  const reviewA = p.reviewInterrupted('n1')
  assert.deepEqual(reviewA.runIds, [a.runId])
  const recoverySnapshots = p.recoverySnapshots('n1')
  const audit = core.auditRecovery(id, 'n1', recoverySnapshots)
  assert.ok(audit.ok)
  approve('recovery', { confirmedStopped: true, oldRunId: a.runId, stoppedRunIds: [a.runId],
    evidenceDigest: audit.evidence.evidenceDigest }, { recoverySnapshots })
  const b = dispatch()
  p.retireInterrupted(a.runId, b)
  release.resolve()
  await assert.rejects(runA)
  release = Promise.withResolvers()
  entered = Promise.withResolvers()
  const runB = p.execute(b, {})
  await entered.promise
  send('system', { type: 'recover' })
  const review = () => p.reviewInterrupted('n1')
  const ok = review()
  assert.deepEqual(ok.runIds, [b.runId])
  assert.deepEqual(core.auditRecovery(id, 'n1', p.recoverySnapshots('n1')).requiredRunIds, ok.runIds)
  const original = p.snapshot(a.runId)
  const failed = []
  const write = snap => db.prepare('UPDATE calls SET body=? WHERE run=?').run(JSON.stringify(snap), a.runId)
  for (const [key, patch] of Object.entries({
    plan: s => { s.planId = 'wrong' }, node: s => { s.nodeId = 'n2' }, version: s => { s.version++ },
    run: s => { s.runId = b.runId }, missingCall: s => { s.call.id = '' }, swappedCall: s => { s.call.id = 'swapped' },
    approval: s => { s.approvalCardId = b.approvalCardId }, packet: s => { s.packet.version++ },
    next: s => { s.retirement.nextRunId = 'wrong' }, retiredCard: s => { s.retirement.approvalCardId = 'wrong' },
  })) {
    const snap = structuredClone(original)
    patch(snap)
    write(snap)
    assert.throws(review, /PREFIX_UNVERIFIED/, key)
    failed.push(key)
    write(original)
  }
  for (const [key, patch] of Object.entries({
    missing: all => { all.length = 0 },
    duplicate: all => { all[2].id = all[0].id },
    foreign: all => { all[2].planId = 'wrong' },
    wrongDispatch: all => { all[2].command.nodeId = 'n2' },
    fakeTime: all => { delete all.find(e => e.command.type === 'tick').at },
    otherVerify: all => { all.find(e => e.command.type === 'tick').command = { type: 'verify', nodeId: 'n2', runId: 'wrong', ok: false, reason: '无关' } },
    missingBudgetIncrease: all => { delete all.find(e => e.command.extend).command.extend },
    stopped: (_, cmd) => { delete cmd.confirmedStopped },
    oldRun: (_, cmd) => { cmd.oldRunId = b.runId },
    missingRun: (_, cmd) => { cmd.stoppedRunIds = [] },
    cardVersion: (_, cmd) => { cmd.version++ },
    digest: (_, cmd) => { cmd.evidenceDigest = 'f'.repeat(64) },
    lastInterrupt: all => { all.at(-1).command.type = 'tick' },
  })) {
    events = core.events(id)
    patch(events, events.find(e => e.command.confirmedStopped).command)
    assert.throws(review, /PREFIX_UNVERIFIED/, key)
    failed.push(key)
    events = undefined
  }
  assert.deepEqual(review(), ok)
  assert.equal(view().executionCount, 2)
  assert.equal(p.snapshot(b.runId).state, 'running')
  console.log(JSON.stringify({ source: 'simulated_model_real_core_sqlite', scenario: goal,
    eligible: ok.runIds, retired: original.runId, rejected: failed, executionDelta: view().executionCount - 2 }))
  release.resolve()
  await assert.rejects(runB)
} finally {
  release.resolve()
  db.close()
  p.close()
  core.close()
  rmSync(dir, { recursive: true, force: true })
}
