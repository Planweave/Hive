// Comprehensive unit & projection regression tests for Hive Desktop Rework Round 1.
// Covers all projection-layer aspects of audit items #1-#12 + coordinator protocol updates.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  toTimeline,
  toDraftView,
  reviewCard,
  matchesReview,
  classifyNodeOutcome,
  hasEvidenceGapOrConflict,
  canCorrectDecisionNode,
  buildCorrectDecisionRequest,
} from '../projection.js'

const sha = (s) => createHash('sha256').update(s).digest('hex')

function buildValidReconciliation({
  planId = 'plan:rec:1',
  nodeId = 'n:write:1',
  runA = 'run-A-1',
  runB = 'run-B-2',
  callA = 'call-A-1',
  callB = 'call-B-2',
  reasonA = 'interrupted',
  reasonB = 'interrupted',
  execReasonA = reasonA,
  execReasonB = reasonB,
  shaA = sha('【模拟】核回原稿 A'),
  includeProof = true,
  proofOverrides = {},
} = {}) {
  const proof = includeProof
    ? {
        planId,
        eventId: 'ev-rec-1',
        runId: runA,
        version: 1,
        callId: callA,
        sha256: shaA,
        verifyEventId: 'ev-ver-1',
        ok: false,
        dispatchRevision: 3,
        reconcileRevision: 5,
        verifyRevision: 6,
        successorRunId: runB,
        successorVersion: 2,
        successorDispatchRevision: 7,
        reason: '【模拟】核回原稿 A',
        verifyReason: '【模拟】缺少条款，返工',
        events: [
          { revision: 3, eventId: runA, type: 'dispatch', nodeId, runId: runA, version: 1 },
          { revision: 5, eventId: 'ev-rec-1', type: 'reconcile', nodeId, runId: runA, version: 1, reason: '【模拟】核回原稿 A', sha256: shaA },
          { revision: 6, eventId: 'ev-ver-1', type: 'verify', nodeId, runId: runA, version: 1, ok: false, reason: '【模拟】缺少条款，返工' },
          { revision: 7, eventId: runB, type: 'dispatch', nodeId, runId: runB, version: 2 },
        ],
        ...proofOverrides,
      }
    : undefined

  return toTimeline({
    id: planId,
    name: '【模拟】核回恢复单测样本',
    stage: 'active',
    revision: 8,
    needsReview: true,
    nodes: [
      {
        id: nodeId,
        title: '撰写返工稿',
        kind: 'ai',
        status: 'waiting',
        phase: 'unresolved',
        version: 2,
        runId: runB,
        needsReview: true,
        runs: [
          { id: runA, version: 1, start: '2026-12-21T01:00:00Z', end: '2026-12-21T01:05:00Z', reason: reasonA },
          { id: runB, version: 2, start: '2026-12-21T02:00:00Z', end: '2026-12-21T02:05:00Z', reason: reasonB },
        ],
        executions: [
          {
            id: runA,
            version: 1,
            state: 'ready',
            snapshotAvailable: true,
            call: { id: callA },
            approvalCardId: 'ap:1',
            reason: execReasonA,
            artifact: { sha256: shaA },
            ...(proof ? { reconciliation: proof } : {}),
          },
          {
            id: runB,
            version: 2,
            state: 'running',
            snapshotAvailable: true,
            call: { id: callB },
            approvalCardId: 'ap:1',
            reason: execReasonB,
          },
        ],
        outputs: [
          {
            runId: runA,
            version: 1,
            check: { ok: false, reason: '【模拟】缺少条款，返工' },
            artifacts: [{ path: '返工稿.md', sha256: shaA, text: '【模拟】核回原稿 A' }],
          },
        ],
      },
    ],
    cards: [
      {
        id: `${planId}:3`,
        version: 3,
        kind: 'recovery',
        nodeId,
        runId: runB,
        recovery: { action: 'manual', stopSource: 'user', oldRunId: runB, callId: callB, runIds: [runB] },
        recoveryEvidence: {
          planId,
          nodeId,
          version: 2,
          revision: 8,
          evidenceDigest: sha('digest-rec-1'),
          requiredRunIds: [runB],
          verifiedPrefix: [{ runId: runA, mode: 'reconciled' }],
        },
      },
    ],
  })
}

describe('Rework Round 1 · Recovery Reason Consistency & Budget/Interrupted Support (#6)', () => {
  it('accepts valid reconciled prefix for both interrupted and budget reasons', () => {
    for (const reason of ['interrupted', 'budget']) {
      const plan = buildValidReconciliation({ reasonA: reason, reasonB: reason })
      const rev = reviewCard(plan, plan.cards[0])
      assert.equal(rev.available, true, `expected available for reason=${reason}`)
      assert.deepEqual(rev.runIds, ['run-B-2'])
      assert.equal(rev.recoveryReason, '')
    }
  })

  it('rejects prefix missing runs[0].reason even without reconciliation (audit #6)', () => {
    const plan = buildValidReconciliation({ reasonA: '', execReasonA: '', includeProof: false })
    const rev = reviewCard(plan, plan.cards[0])
    assert.equal(rev.available, false)
    assert.deepEqual(rev.runIds, [])
    assert.match(rev.recoveryReason, /暂时无法确认上次执行状态/)
  })

  it('rejects mismatched executions[first].reason vs runs[first].reason (audit #6)', () => {
    const plan = buildValidReconciliation({ reasonB: 'interrupted', execReasonB: 'budget' })
    const rev = reviewCard(plan, plan.cards[0])
    assert.equal(rev.available, false)
    assert.deepEqual(rev.runIds, [])
    assert.match(rev.recoveryReason, /结束原因缺失或与运行历史不一致/)
  })

  it('rejects missing executions[first].reason even when runs[first].reason is present', () => {
    const plan = buildValidReconciliation({ reasonB: 'budget', execReasonB: null })
    delete plan.nodes[0].executions[1].reason
    const rev = reviewCard(plan, plan.cards[0])
    assert.equal(rev.available, false)
    assert.deepEqual(rev.runIds, [])
  })
})

describe('Rework Round 1 · Versioned Preference Options Without node.choices (#7)', () => {
  it('enables versioned decision card when node.choices is omitted and allowFreeReply=false', () => {
    const plan = toTimeline({
      id: 'plan:dyn:1',
      name: '【模拟】动态偏好样本',
      stage: 'active',
      revision: 4,
      nodes: [
        {
          id: 'n:dec:1',
          title: '选择收款工具',
          kind: 'decision',
          capability: 'human.choose',
          status: 'waiting',
          phase: 'waiting_human',
          version: 1,
        },
      ],
      cards: [
        {
          id: 'plan:dyn:1:2',
          version: 2,
          kind: 'decision',
          nodeId: 'n:dec:1',
          decision: {
            questionVersion: 1,
            evidenceVersion: 'ev-1',
            prompt: 'A 省钱，B 快到账，选哪项？',
            allowFreeReply: false,
            options: [
              { id: 'a', label: '选 A', note: '选 A' },
              { id: 'b', label: '选 B', note: '选 B' },
            ],
            basis: { summary: '对比', columns: [], rows: [], sources: ['【模拟】报价'] },
          },
        },
      ],
    })
    const rev = reviewCard(plan, plan.cards[0])
    assert.equal(rev.available, true)
    assert.deepEqual(rev.choices, ['选 A', '选 B'])
    assert.deepEqual(rev.submitMeta, { questionVersion: 1, evidenceVersion: 'ev-1' })
  })

  it('enables versioned decision card when node.choices is [] and options are in card.decision', () => {
    const plan = toTimeline({
      id: 'plan:dyn:2',
      name: '【模拟】空 choices 动态偏好样本',
      stage: 'active',
      revision: 4,
      nodes: [
        {
          id: 'n:dec:2',
          title: '选择收款工具',
          kind: 'decision',
          capability: 'human.choose',
          status: 'waiting',
          phase: 'waiting_human',
          version: 1,
          choices: [],
        },
      ],
      cards: [
        {
          id: 'plan:dyn:2:2',
          version: 2,
          kind: 'decision',
          nodeId: 'n:dec:2',
          decision: {
            questionVersion: 2,
            evidenceVersion: 'ev-2',
            prompt: '选哪项？',
            allowFreeReply: false,
            options: [
              { id: 'a', label: 'A 方案', note: 'A 方案' },
              { id: 'b', label: 'B 方案', note: 'B 方案' },
            ],
            basis: { summary: '对比', columns: [], rows: [], sources: ['【模拟】报价'] },
          },
        },
      ],
    })
    const rev = reviewCard(plan, plan.cards[0])
    assert.equal(rev.available, true)
    assert.deepEqual(rev.choices, ['A 方案', 'B 方案'])
  })

  it('still blocks versioned decision card when both spec.options is empty and allowFreeReply=false', () => {
    const plan = toTimeline({
      id: 'plan:dyn:3',
      name: '【模拟】无选项且禁自由回复',
      stage: 'active',
      revision: 4,
      nodes: [
        {
          id: 'n:dec:3',
          title: '选择',
          kind: 'decision',
          capability: 'human.choose',
          status: 'waiting',
          phase: 'waiting_human',
          version: 1,
          choices: [],
        },
      ],
      cards: [
        {
          id: 'plan:dyn:3:2',
          version: 2,
          kind: 'decision',
          nodeId: 'n:dec:3',
          decision: {
            questionVersion: 1,
            evidenceVersion: 'ev-1',
            prompt: '选哪项？',
            allowFreeReply: false,
            options: [],
            basis: { summary: '对比', columns: [], rows: [], sources: [] },
          },
        },
      ],
    })
    const rev = reviewCard(plan, plan.cards[0])
    assert.equal(rev.available, false)
  })
})

describe('Rework Round 1 · Attribution Separation, Withdrawals by cardVersion/questionVersion & correctDecision (#4, #8)', () => {
  it('strictly separates system withdrawal, system recommendation, user choice, user correction, and user signoff', () => {
    assert.equal(
      classifyNodeOutcome({
        kind: 'decision',
        answer: '工具 A',
        withdrawal: { reason: '取舍消失', actor: 'system' },
        decisionRecord: { actor: 'system', outcome: 'withdrawn' },
      }).kind,
      'system_withdrawn',
    )
    assert.equal(
      classifyNodeOutcome({
        kind: 'decision',
        answer: '工具 A',
        decisionRecord: { actor: 'system', outcome: 'auto_resolved' },
      }).isUserDecision,
      false,
    )
    assert.equal(
      classifyNodeOutcome({
        kind: 'decision',
        answer: '工具 B',
        withdrawal: { reason: '曾撤回', actor: 'system' },
        decisionRecord: { actor: 'user', outcome: 'corrected' },
      }).kind,
      'user_corrected',
    )
    assert.equal(
      classifyNodeOutcome({
        kind: 'signoff',
        answer: '已签收',
      }).isUserDecision,
      false,
    )
  })

  it('distinguishes system withdrawals by cardVersion and questionVersion', () => {
    const plan = toTimeline({
      id: 'plan:w:1',
      name: '【模拟】多版本系统撤回样本',
      stage: 'active',
      revision: 6,
      nodes: [{ id: 'n:1', title: '决策', kind: 'decision', status: 'done', phase: 'done', version: 2 }],
      withdrawals: [
        { nodeId: 'n:1', cardId: 'plan:w:1:2', cardVersion: 2, questionVersion: 1, evidenceVersion: 'ev-2', originalQuestion: 'Q1', reason: '原因 1', actor: 'system' },
        { nodeId: 'n:1', cardId: 'plan:w:1:4', cardVersion: 4, questionVersion: 2, evidenceVersion: 'ev-3', originalQuestion: 'Q2', reason: '原因 2', actor: 'system' },
      ],
      cards: [],
    })
    assert.equal(plan.withdrawals.length, 2)
    assert.equal(plan.withdrawals[0].cardVersion, 2)
    assert.equal(plan.withdrawals[1].cardVersion, 4)
    assert.equal(plan.nodes[0].withdrawals.length, 2)
  })

  it('enforces correctDecision version binding, allowCorrection=false, and isolated/readOnly boundaries', () => {
    const activePlan = toTimeline({
      id: 'plan:corr:1',
      name: '【模拟】原节点纠正样本',
      stage: 'active',
      revision: 9,
      nodes: [
        {
          id: 'n:dec:ok',
          title: '可纠正决策',
          kind: 'decision',
          status: 'done',
          phase: 'done',
          version: 1,
          answer: '方案 A',
          decision: { questionVersion: 1, evidenceVersion: 'ev-2', prompt: '选哪项？' }, // allowCorrection omitted -> default true
          decisionRecord: { actor: 'system', outcome: 'withdrawn', questionVersion: 1, evidenceVersion: 'ev-2' },
        },
        {
          id: 'n:dec:forbid',
          title: '禁止纠正决策',
          kind: 'decision',
          status: 'done',
          phase: 'done',
          version: 1,
          decision: { questionVersion: 1, evidenceVersion: 'ev-1', allowCorrection: false },
        },
      ],
      cards: [],
    })

    const okCheck = canCorrectDecisionNode(activePlan, activePlan.nodes[0])
    assert.equal(okCheck.allowed, true)
    assert.equal(okCheck.questionVersion, 1)
    assert.equal(okCheck.evidenceVersion, 'ev-2')

    const req = buildCorrectDecisionRequest(activePlan, activePlan.nodes[0], '改选方案 B')
    assert.deepEqual(req, {
      actor: 'user',
      command: {
        type: 'correctDecision',
        nodeId: 'n:dec:ok',
        questionVersion: 1,
        evidenceVersion: 'ev-2',
        note: '改选方案 B',
      },
    })

    const forbidCheck = canCorrectDecisionNode(activePlan, activePlan.nodes[1])
    assert.equal(forbidCheck.allowed, false)

    const roPlan = toTimeline({ ...activePlan, readOnly: true })
    assert.equal(canCorrectDecisionNode(roPlan, roPlan.nodes[0]).allowed, false)

    const isoPlan = toTimeline({ ...activePlan, stage: 'isolated', isolated: true })
    assert.equal(canCorrectDecisionNode(isoPlan, isoPlan.nodes[0]).allowed, false)
  })
})

describe('Rework Round 1 · Q04 Evidence Gap Without Decision Card (#12.2)', () => {
  it('detects waiting_external and gap/conflict even when cards is empty', () => {
    const plan = toTimeline({
      id: 'plan:q04:1',
      name: '【模拟】缺证无卡样本',
      stage: 'active',
      revision: 3,
      nodes: [
        { id: 'n:1', title: '核实外部条件', kind: 'decision', status: 'waiting', phase: 'waiting_external', version: 1 },
      ],
      cards: [],
    })
    assert.equal(hasEvidenceGapOrConflict(plan), 'gap')
    assert.equal(plan.isWaiting, true)
    assert.match(plan.summary, /缺少可比证据/)
  })
})

describe('Rework Round 1 · Implicit & Explicit Signoff Matching With Colon IDs (#1)', () => {
  it('matches implicit terminal signoff (no nodeId) and explicit signoff with colon IDs', () => {
    const body = '【模拟】成品正文'
    const digest = sha(body)
    const item = { nodeId: 'n:deliv:1', runId: 'run:1', version: 1, path: '建议.md', sha256: digest }
    const base = toTimeline({
      id: 'plan:s:1',
      name: '【模拟】含冒号隐式终态签收',
      stage: 'active',
      revision: 4,
      nodes: [
        {
          id: 'n:deliv:1',
          title: '成品',
          kind: 'ai',
          purpose: 'deliverable',
          status: 'done',
          phase: 'done',
          version: 1,
          current: 'run:1',
          outputs: [{ runId: 'run:1', version: 1, check: { ok: true }, artifacts: [{ path: '建议.md', sha256: digest, text: body }] }],
        },
      ],
      cards: [{ id: 'plan:s:1:5', version: 5, kind: 'signoff', targets: ['n:deliv:1'], manifest: [item] }],
    })
    const rev = reviewCard(base, base.cards[0])
    assert.equal(rev.available, true)
    assert.equal(rev.complete, true)

    const next = toTimeline({
      ...base,
      stage: 'signed',
      revision: 5,
      cards: [],
      signed: [
        {
          cardId: 'plan:s:1:5',
          version: 5,
          manifest: [item],
          previewed: [item],
          outputs: [{ nodeId: 'n:deliv:1', runId: 'run:1', version: 1, artifacts: [{ path: '建议.md', sha256: digest, text: body }] }],
        },
      ],
    })
    assert.equal(
      matchesReview(next, rev, { type: 'decide', cardId: 'plan:s:1:5', version: 5, approve: true, previewed: [item] }),
      true,
    )
  })
})
