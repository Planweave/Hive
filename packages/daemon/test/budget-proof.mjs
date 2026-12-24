// 【模拟】执行正式 Progress 的预算中断、明确扩额、核回、检查退回和后继派发。
import {
  Progress,
  extractReconciliationProof,
  verifyReconciliationProof,
} from '../../../dist/connect/app/core/src/progress/index.js'
import { writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
const sha = (s) => createHash('sha256').update(s).digest('hex')
const before = process.argv.includes('--before')
// The archived defect run is pinned to its snapshot manifest. A current run identifies the compiled core.
const core = 'dist/connect/app/core/src/progress/'
const source = before
  ? sha(readFileSync('packages/daemon/sources.json'))
  : sha(readdirSync(core).sort().map((f) => sha(readFileSync(core + f))).join('\n'))
if (before) assert.equal(source, '023ea0781aea7b1f8eabc5549194073e3a650f11122c1e609e326b5aa8052013')
const bDb = new Progress(':memory:', { workspaceId: 'sim', deviceId: 'local' })
try {
  const bc = bDb.apply('real-7b', 'c1', {
    actor: 'chief',
    command: {
      type: 'create',
      plan: {
        id: 'real-7b',
        name: '【模拟】真实预算中断核回',
        goal: '【模拟】测试',
        success: 'ok',
        mode: 'delivery',
        budget: { tokens: 100, activeMinutes: 10 },
        nodes: [
          {
            id: 'n1',
            title: '甲',
            kind: 'ai',
            executor: 'ai',
            capability: 'ai.compose',
            purpose: 'deliverable',
            instruction: '写甲',
            policy: '交付',
            why: '测',
            gate: '审',
            dependsOn: [],
          },
          {
            id: 'n2',
            title: '乙',
            kind: 'ai',
            executor: 'ai',
            capability: 'ai.compose',
            purpose: 'deliverable',
            instruction: '写乙',
            policy: '交付',
            why: '测',
            gate: '审',
            dependsOn: [],
          },
        ],
      },
    },
  })
  const pc = bc.view.cards[0]
  bDb.apply('real-7b', 'a1', {
    actor: 'user',
    command: { type: 'decide', cardId: pc.id, version: pc.version, approve: true },
  })
  const dn1 = bDb.apply('real-7b', 'dn1', {
    actor: 'system',
    command: { type: 'dispatch', nodeId: 'n1', revision: bDb.show('real-7b').revision },
  })
  const dn2 = bDb.apply('real-7b', 'dn2', {
    actor: 'system',
    command: { type: 'dispatch', nodeId: 'n2', revision: bDb.show('real-7b').revision },
  })
  const s1 = sha('【模拟】甲')
  bDb.apply('real-7b', 'sn1', {
    actor: 'worker',
    command: {
      type: 'submit',
      nodeId: 'n1',
      runId: dn1.eventId,
      result: { summary: 's', artifacts: [{ path: 'n1.txt', sha256: s1 }] },
    },
  })
  // Verifying n1 with 150 tokens trips budget while n2 is running -> n2 gets interrupted with reason='budget'!
  bDb.apply('real-7b', 'vn1', {
    actor: 'system',
    command: {
      type: 'verify',
      nodeId: 'n1',
      runId: dn1.eventId,
      ok: true,
      reason: 'ok',
      usage: { tokens: 150 },
    },
  })
  const afterTrip = bDb.show('real-7b')
  assert.equal(afterTrip.stage, 'tripped')
  assert.equal(afterTrip.nodes[1].runs[0].reason, 'budget')
  const bCard = afterTrip.cards.find((c) => c.kind === 'budget')
  // User explicitly extends budget to resume active stage
  bDb.apply('real-7b', 'ext1', {
    actor: 'user',
    command: {
      type: 'decide',
      cardId: bCard.id,
      version: bCard.version,
      approve: true,
      extend: { tokens: 500 },
    },
  })
  // Reconcile n2's budget-interrupted run and fail verify -> rework v2
  const s2 = sha('【模拟】乙')
  bDb.apply('real-7b', 'rec-n2', {
    actor: 'system',
    command: {
      type: 'reconcile',
      nodeId: 'n2',
      runId: dn2.eventId,
      version: 1,
      reason: '核回预算中断原稿',
      result: { summary: 's', artifacts: [{ path: 'n2.txt', sha256: s2 }] },
    },
  })
  bDb.apply('real-7b', 'ver-n2', {
    actor: 'system',
    command: { type: 'verify', nodeId: 'n2', runId: dn2.eventId, ok: false, reason: '门禁退回重做' },
  })
  // Dispatch rework v2
  const dn2v2 = bDb.apply('real-7b', 'dn2v2', {
    actor: 'system',
    command: { type: 'dispatch', nodeId: 'n2', revision: bDb.show('real-7b').revision },
  })
  const realEvents = bDb.events('real-7b')
  const snapshot = {
    planId: 'real-7b',
    runId: dn2.eventId,
    nodeId: 'n2',
    version: 1,
    state: 'ready',
    callId: '【模拟】预算执行',
    sha256: s2,
    approvalCardId: pc.id,
  }
  const proof = extractReconciliationProof(realEvents, 'n2', 0, snapshot)
  const verified = proof && verifyReconciliationProof(realEvents, proof, snapshot)
  const report = {
    source,
    data: '【模拟】实际核心事件，模拟执行快照',
    reason: afterTrip.nodes[1].runs[0].reason,
    snapshot,
    events: realEvents,
    proof: proof ?? null,
    verified: verified ?? null,
  }
  writeFileSync('budget-proof.json', JSON.stringify(report, null, 2) + '\n')
  assert.deepEqual(
    realEvents.map((e) => e.command.type),
    [
      'create',
      'decide',
      'dispatch',
      'dispatch',
      'submit',
      'verify',
      'decide',
      'reconcile',
      'verify',
      'dispatch',
    ],
  )
  assert(realEvents.every((e, i) => e.revision === i + 1 && Number.isFinite(Date.parse(e.at))))
  assert.equal(realEvents[6].actor, 'user')
  assert.equal(realEvents[6].command.extend.tokens, 500)
  if (before) assert.equal(proof, undefined)
  else {
    assert.equal(proof?.successorRunId, dn2v2.eventId)
    assert.equal(proof.eventId, realEvents[7].id)
    assert.equal(proof.verifyEventId, realEvents[8].id)
    assert.equal(verified.ok, true)
    assert.equal(extractReconciliationProof(realEvents, 'n2', 0, { ...snapshot, sha256: s1 }), undefined)
  }
  console.log(
    JSON.stringify({
      source,
      reason: report.reason,
      events: realEvents.map((e) => [e.id, e.at, e.command.type]),
      proof: report.proof,
      verified: report.verified,
    }),
  )
} finally {
  bDb.close()
}
