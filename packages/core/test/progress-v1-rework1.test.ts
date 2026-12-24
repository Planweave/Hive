import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, test } from 'vitest'
import { fold } from '../src/progress/engine.js'
import {
  Progress,
  ProgressError,
  auditRecovery,
  canWithdrawDecision,
  evaluateDecision,
  extractReconciliationProof,
  extractVerifiableHistory,
  inspectEvents,
  normalizeAuthorization,
  normalizeBudget,
  project,
  replay,
  type Card,
  type DecisionBasis,
  type DecisionSpec,
  type Event,
  type NodeInput,
  type PlanInput,
  type ProgressOptions,
  type RecoverySnapshot,
  type Request,
  type Result,
} from '../src/progress/index.js'

const dbs: Progress[] = []
const dirs: string[] = []

afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

function tempDir(prefix = 'hive-rework1-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function node(id: string, extra: Partial<NodeInput> = {}): NodeInput {
  return {
    ...(extra.executor || extra.capability || extra.type ? {} : { kind: 'ai' as const }),
    id,
    title: '【模拟】' + id,
    policy: '交付',
    why: '【模拟】推进计划目标',
    gate: '【模拟】核对依据',
    dependsOn: [],
    ...extra,
  }
}

function v1Plan(id: string, nodes: NodeInput[], extra: Partial<PlanInput> = {}): PlanInput {
  return {
    id,
    draftId: id,
    draftRevision: 1,
    origin: 'new',
    ruleVersion: 'hive-v1',
    mode: 'delivery',
    name: '【模拟】收款工具调研',
    goal: '【模拟】调研三款收款工具并给出一页建议',
    success: '【模拟】交付经核对的一页选型建议',
    budget: { tokens: 20000, usd: null, activeMinutes: 60 },
    authorization: {
      capabilities: ['ai.compose', 'human.choose', 'human.signoff', 'verify.review'],
      denyToolTags: ['purchase', 'external_write'],
      scope: 'simulation',
      externalActionsAllowed: false,
      requiresExplicitConfirmation: true,
    },
    nodes,
    ...extra,
  }
}

function mkResult(name: string): Result {
  return {
    summary: `【模拟】${name}`,
    artifacts: [{ path: `mock/${name}.txt`, sha256: sha(`【模拟】正文:${name}`) }],
  }
}

const basisV1: DecisionBasis = {
  summary: '费用优先选 A，速度优先选 B。',
  columns: ['工具', '月费', '到账时间'],
  rows: [
    ['工具 A', '100 元', 'T+1'],
    ['工具 B', '300 元', 'T+0'],
  ],
  sources: ['【模拟】报价表 v1'],
}

function tradeoffSpec(extra: Partial<DecisionSpec> = {}): DecisionSpec {
  return {
    questionVersion: 1,
    evidenceVersion: 'ev-1',
    prompt: 'A 每月省 200 元，B 早一天到账。你更看重哪一项？',
    recommendation: '建议选 A',
    recommendedOptionId: 'A',
    scope: 'plan',
    allowFreeReply: true,
    allowCorrection: true,
    options: [
      { id: 'A', label: '每月省 200 元', note: '每月省 200 元', preferenceDimension: 'cost', metrics: { fee: 100, arrivalDays: 1 }, ranks: { cost: 1, speed: 2 } },
      { id: 'B', label: '提前一天到账', note: '提前一天到账', preferenceDimension: 'speed', metrics: { fee: 300, arrivalDays: 0 }, ranks: { cost: 2, speed: 1 } },
    ],
    profiles: [
      { id: 'cost', label: '费用优先', winnerOptionId: 'A' },
      { id: 'speed', label: '速度优先', winnerOptionId: 'B' },
    ],
    basis: basisV1,
    ...extra,
  }
}

function dominantASpec(ev = 'ev-2', extra: Partial<DecisionSpec> = {}): DecisionSpec {
  return {
    questionVersion: 1,
    evidenceVersion: ev,
    prompt: 'A 费用低且同为当天到账',
    recommendation: '推荐 A',
    recommendedOptionId: 'A',
    scope: 'plan',
    allowFreeReply: true,
    allowCorrection: true,
    options: [
      { id: 'A', label: '每月省 200 元', note: '每月省 200 元', preferenceDimension: 'cost', metrics: { fee: 100, arrivalDays: 0 }, ranks: { cost: 1, speed: 1 } },
      { id: 'B', label: '提前一天到账', note: '提前一天到账', preferenceDimension: 'speed', metrics: { fee: 300, arrivalDays: 0 }, ranks: { cost: 2, speed: 2 } },
    ],
    profiles: [
      { id: 'cost', label: '费用优先', winnerOptionId: 'A' },
      { id: 'speed', label: '速度优先', winnerOptionId: 'A' },
    ],
    basis: {
      summary: 'A 费用低且同为当天到账，费用与速度优先均指向 A。',
      columns: ['工具', '月费', '到账时间'],
      rows: [
        ['工具 A', '100 元', 'T+0'],
        ['工具 B', '300 元', 'T+0'],
      ],
      sources: ['【模拟】条款核对 ' + ev],
    },
    ...extra,
  }
}

function openHost(file = ':memory:', extraOpts: Partial<ProgressOptions> = {}) {
  let ms = Date.parse('2026-12-22T10:00:00+08:00')
  const db = new Progress(file, {
    workspaceId: 'simulation',
    deviceId: 'rework1-host',
    now: () => new Date(ms).toISOString(),
    tools: [
      { id: 'verify.review', tags: ['local'] },
      { id: 'read', tags: ['local'] },
      { id: 'web.search', tags: ['network'] },
      { id: 'purchase.report', tags: ['purchase'] },
    ],
    ...extraOpts,
  })
  dbs.push(db)
  let seq = 0
  const send = (planId: string, req: Request, key?: string, snaps?: RecoverySnapshot[]) =>
    db.apply(planId, key ?? `req-${planId}-${++seq}`, req, snaps !== undefined ? { recoverySnapshots: snaps } : undefined)
  const confirm = (planId: string) => {
    const v = db.show(planId)
    const c = v.cards.find((x: Card) => x.kind === 'plan')!
    return send(planId, {
      actor: 'user',
      command: {
        type: 'decide',
        cardId: c.id,
        version: c.version,
        approve: true,
        ...(v.draftId !== undefined && { draftId: v.draftId }),
        ...(v.draftRevision !== undefined && { draftRevision: v.draftRevision }),
        ...(v.deliverables !== undefined && { deliverables: v.deliverables }),
        ...(v.budget !== undefined && { budget: v.budget }),
        ...(v.authorization !== undefined && { authorization: v.authorization }),
      },
    })
  }
  const tick = (planId: string, mins: number) => {
    ms += mins * 60000
    send(planId, { actor: 'system', command: { type: 'tick' } })
  }
  return { db, send, confirm, tick }
}

describe('返工一轮 #2：单上下文恢复校验、防漏核 A、防伪造/省略快照与可重放幂等', () => {
  test('同一宿主实例（requireRecoverySnapshots:true）下：漏核 A 被拒，完整快照核回 A 后仅核 B 通过并可重放，且原 requestId 重试不受后续实时快照变化影响', () => {
    const file = join(tempDir('r2-same-ctx-'), 'events.db')
    const h = openHost(file, { requireRecoverySnapshots: true })

    // --- Plan A: 未决链 [gapA, gapB]，故意漏核 gapA 必须被拒（含篡改摘要与无摘要）---
    h.send('omit-a', { actor: 'chief', command: { type: 'create', plan: v1Plan('omit-a', [node('n1', { purpose: 'deliverable' })]) } })
    h.confirm('omit-a')
    const gapA = h.send('omit-a', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: h.db.show('omit-a').revision } }).eventId
    h.send('omit-a', { actor: 'system', command: { type: 'recover' } })
    const snapGapA: RecoverySnapshot = { runId: gapA, planId: 'omit-a', nodeId: 'n1', version: 1, state: 'running', callId: 'call-gap-a' }
    const auditGap1 = h.db.auditRecovery('omit-a', 'n1', [snapGapA])
    const cardGap1 = h.db.show('omit-a').cards.find(c => c.kind === 'recovery')!
    // Omitting snapshots under requireRecoverySnapshots:true MUST fail
    expect(() =>
      h.send('omit-a', {
        actor: 'user',
        command: {
          type: 'decide',
          cardId: cardGap1.id,
          version: cardGap1.version,
          approve: true,
          confirmedStopped: true,
          oldRunId: gapA,
          stoppedRunIds: [gapA],
          evidenceDigest: auditGap1.evidence!.evidenceDigest,
        },
      }),
    ).toThrow('REVIEW_REQUIRED')
    // Legitimate first approval with trusted snapshot
    h.send(
      'omit-a',
      {
        actor: 'user',
        command: {
          type: 'decide',
          cardId: cardGap1.id,
          version: cardGap1.version,
          approve: true,
          confirmedStopped: true,
          oldRunId: gapA,
          stoppedRunIds: [gapA],
          evidenceDigest: auditGap1.evidence!.evidenceDigest,
        },
      },
      'approve-gap-1',
      [snapGapA],
    )
    const gapB = h.send('omit-a', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: h.db.show('omit-a').revision } }).eventId
    h.send('omit-a', { actor: 'system', command: { type: 'recover' } })
    const auditGap2 = h.db.auditRecovery('omit-a', 'n1', [snapGapA])
    expect(auditGap2.ok).toBe(true)
    expect(auditGap2.requiredRunIds).toEqual([gapA, gapB])
    const cardGap2 = h.db.show('omit-a').cards.find(c => c.kind === 'recovery')!

    // Attempt bypass omitting gapA (oldRunId=gapB, stoppedRunIds=[gapB], tampered digest) -> MUST reject!
    expect(() =>
      h.send(
        'omit-a',
        {
          actor: 'user',
          command: {
            type: 'decide',
            cardId: cardGap2.id,
            version: cardGap2.version,
            approve: true,
            confirmedStopped: true,
            oldRunId: gapB,
            stoppedRunIds: [gapB],
            evidenceDigest: 'f'.repeat(64),
          },
        },
        'bypass-omit-a',
        [snapGapA],
      ),
    ).toThrow('STOP_CONFIRMATION_REQUIRED')
    // Direct fold() also rejects omitting gapA without retirement snapshot!
    const eventsBeforeBypass = h.db.events('omit-a')
    const stateBeforeBypass = replay(eventsBeforeBypass)
    expect(() =>
      fold(stateBeforeBypass, {
        id: '01TESTDIRECTFOLD0000000001',
        at: '2026-12-22T10:05:00.000Z',
        requestId: 'direct-fold-omit-a',
        deviceId: 'test',
        workspaceId: 'simulation',
        planId: 'omit-a',
        revision: eventsBeforeBypass.length + 1,
        actor: 'user',
        command: {
          type: 'decide',
          cardId: cardGap2.id,
          version: cardGap2.version,
          approve: true,
          confirmedStopped: true,
          oldRunId: gapB,
          stoppedRunIds: [gapB],
          evidenceDigest: auditGap2.evidence!.evidenceDigest,
        },
      }),
    ).toThrow('STOP_CONFIRMATION_REQUIRED')
    expect(h.db.show('omit-a').nodes[0]!.phase).toBe('unresolved')
    expect(h.db.show('omit-a').executionCount).toBe(2)

    // --- Plan B (same Progress instance!): 合法核回 A 后仅核 B，携带完整快照通过并可重放 ---
    h.send('rec-b', { actor: 'chief', command: { type: 'create', plan: v1Plan('rec-b', [node('n1', { purpose: 'deliverable' })]) } })
    h.confirm('rec-b')
    const runA = h.send('rec-b', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: h.db.show('rec-b').revision } }).eventId
    h.send('rec-b', { actor: 'system', command: { type: 'recover' } })
    const outA = mkResult('A-v1')
    h.send('rec-b', { actor: 'system', command: { type: 'reconcile', nodeId: 'n1', runId: runA, version: 1, reason: '【模拟】核回原稿 A', result: outA } })
    h.send('rec-b', { actor: 'system', command: { type: 'verify', nodeId: 'n1', runId: runA, ok: false, reason: '【模拟】检查未通过返工' } })
    const runB = h.send('rec-b', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: h.db.show('rec-b').revision } }).eventId
    h.send('rec-b', { actor: 'system', command: { type: 'recover' } })

    const approvalA = h.db.show('rec-b').nodes[0]!.approvalCardId
    const snapA: RecoverySnapshot = {
      runId: runA,
      planId: 'rec-b',
      nodeId: 'n1',
      version: 1,
      state: 'ready',
      callId: 'call-a-1',
      sha256: outA.artifacts[0]!.sha256,
      ...(approvalA && { approvalCardId: approvalA }),
    }
    const snapB: RecoverySnapshot = {
      runId: runB,
      planId: 'rec-b',
      nodeId: 'n1',
      version: 2,
      state: 'running',
      callId: 'call-b-2',
    }
    const snapshots = [snapA, snapB]
    const auditB = h.db.auditRecovery('rec-b', 'n1', snapshots)
    expect(auditB.ok).toBe(true)
    expect(auditB.requiredRunIds).toEqual([runB])
    expect(auditB.oldRunId).toBe(runB)

    const recCard = h.db.show('rec-b').cards.find(c => c.kind === 'recovery')!

    // Client smuggling recoverySnapshots inside command -> FORBIDDEN_SOURCE
    const smuggledCommand: Record<string, unknown> = {
      type: 'decide',
      cardId: recCard.id,
      version: recCard.version,
      approve: true,
      confirmedStopped: true,
      oldRunId: runB,
      stoppedRunIds: [runB],
      evidenceDigest: auditB.evidence!.evidenceDigest,
      recoverySnapshots: snapshots,
    }
    expect(() =>
      h.db.apply('rec-b', 'smuggled', { actor: 'user', command: smuggledCommand as Request['command'] } as Request, { recoverySnapshots: snapshots }),
    ).toThrow('FORBIDDEN_SOURCE')

    // Missing evidenceDigest rejected with REVIEW_REQUIRED
    expect(() =>
      h.send(
        'rec-b',
        {
          actor: 'user',
          command: {
            type: 'decide',
            cardId: recCard.id,
            version: recCard.version,
            approve: true,
            confirmedStopped: true,
            oldRunId: runB,
            stoppedRunIds: [runB],
          },
        },
        'missing-digest',
        snapshots,
      ),
    ).toThrow('REVIEW_REQUIRED')

    // Missing snapB (only [snapA]) freezes and rejects with REVIEW_REQUIRED
    expect(() =>
      h.send(
        'rec-b',
        {
          actor: 'user',
          command: {
            type: 'decide',
            cardId: recCard.id,
            version: recCard.version,
            approve: true,
            confirmedStopped: true,
            oldRunId: runB,
            stoppedRunIds: [runB],
            evidenceDigest: auditB.evidence!.evidenceDigest,
          },
        },
        'missing-snap-b',
        [snapA],
      ),
    ).toThrow('REVIEW_REQUIRED')

    // Legitimate approval in the exact same snapshot context succeeds!
    const approveReq: Request = {
      actor: 'user',
      command: {
        type: 'decide',
        cardId: recCard.id,
        version: recCard.version,
        approve: true,
        confirmedStopped: true,
        oldRunId: runB,
        stoppedRunIds: [runB],
        evidenceDigest: auditB.evidence!.evidenceDigest,
      },
    }
    const approved = h.send('rec-b', approveReq, 'approve-only-b', snapshots)
    expect(approved.duplicate).toBe(false)
    expect(approved.view.nodes[0]!.phase).toBe('ready')

    // Persisted event carries canonical recoverySnapshots on the envelope (NOT inside command)
    const approvalEvent = h.db.events('rec-b').find(e => e.id === approved.eventId)!
    expect(approvalEvent.recoverySnapshots).toHaveLength(2)
    expect('recoverySnapshots' in approvalEvent.command).toBe(false)

    // Dispatch run C and finish it -> live planner snapshots now change (B retired, C ready)!
    const runC = h.send('rec-b', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: h.db.show('rec-b').revision } }, 'dispatch-c').eventId
    h.send('rec-b', { actor: 'worker', command: { type: 'submit', nodeId: 'n1', runId: runC, result: mkResult('C-v2') } })
    h.send('rec-b', { actor: 'system', command: { type: 'verify', nodeId: 'n1', runId: runC, ok: true, reason: '【模拟】通过' } })

    const mutatedLiveSnapshots: RecoverySnapshot[] = [
      snapA,
      { ...snapB, state: 'failed', retirement: { stoppedRunIds: [runB], nextRunId: runC, approvalCardId: recCard.id } },
      { runId: runC, planId: 'rec-b', nodeId: 'n1', version: 2, state: 'ready', callId: 'call-c-3' },
    ]
    // Retrying original requestId after live snapshots changed (or even with omitted snapshots) returns original receipt cleanly!
    const retryWithMutatedSnaps = h.send('rec-b', approveReq, 'approve-only-b', mutatedLiveSnapshots)
    expect(retryWithMutatedSnaps.duplicate).toBe(true)
    expect(retryWithMutatedSnaps.eventId).toBe(approved.eventId)
    const retryWithoutSnaps = h.send('rec-b', approveReq, 'approve-only-b')
    expect(retryWithoutSnaps.duplicate).toBe(true)
    expect(retryWithoutSnaps.eventId).toBe(approved.eventId)
    // A brand-new requestId still fails against current state/snapshots
    expect(() => h.send('rec-b', approveReq, 'approve-only-b-new-req', mutatedLiveSnapshots)).toThrow('STALE_CARD')
    expect(h.db.show('rec-b').executionCount).toBe(3)

    // Close & reopen SQLite: replay(events) and inspectEvents(events) deterministically verify and reproduce identical state
    const expectedView = h.db.show('rec-b')
    const rawEvents = h.db.events('rec-b')
    dbs.pop()!.close()
    const reopened = openHost(file, { requireRecoverySnapshots: true })
    expect(reopened.db.show('rec-b')).toEqual(expectedView)
    expect(project(replay(rawEvents))).toEqual(expectedView)
    const retryAfterRestart = reopened.send('rec-b', approveReq, 'approve-only-b', mutatedLiveSnapshots)
    expect(retryAfterRestart.duplicate).toBe(true)
    expect(retryAfterRestart.eventId).toBe(approved.eventId)
  })

  test('非宿主模式省略快照无法用带快照的 evidenceDigest 混过；同版本前序已退役场景带可信快照可通过并确定性重放', () => {
    const h = openHost(':memory:')
    h.send('ret', { actor: 'chief', command: { type: 'create', plan: v1Plan('ret', [node('n1', { purpose: 'deliverable' })]) } })
    h.confirm('ret')
    const runA = h.send('ret', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: h.db.show('ret').revision } }).eventId
    h.send('ret', { actor: 'system', command: { type: 'recover' } })
    const snapARunning: RecoverySnapshot = { runId: runA, planId: 'ret', nodeId: 'n1', version: 1, state: 'running', callId: 'call-a' }
    const audit1 = h.db.auditRecovery('ret', 'n1', [snapARunning])
    const card1 = h.db.show('ret').cards.find(c => c.kind === 'recovery')!

    // Snapshot-backed digest passed WITHOUT snapshots MUST fail digest match!
    expect(() =>
      h.send('ret', {
        actor: 'user',
        command: {
          type: 'decide',
          cardId: card1.id,
          version: card1.version,
          approve: true,
          confirmedStopped: true,
          oldRunId: runA,
          stoppedRunIds: [runA],
          evidenceDigest: audit1.evidence!.evidenceDigest,
        },
      }),
    ).toThrow('REVIEW_REQUIRED')

    // Approve runA with trusted snapshot
    h.send(
      'ret',
      {
        actor: 'user',
        command: {
          type: 'decide',
          cardId: card1.id,
          version: card1.version,
          approve: true,
          confirmedStopped: true,
          oldRunId: runA,
          stoppedRunIds: [runA],
          evidenceDigest: audit1.evidence!.evidenceDigest,
        },
      },
      'approve-a',
      [snapARunning],
    )
    const runB = h.send('ret', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: h.db.show('ret').revision } }).eventId
    h.send('ret', { actor: 'system', command: { type: 'recover' } })

    // Now runA is legitimately retired in planner and runB (still version 1!) is the running snapshot
    const retiredSnapshots: RecoverySnapshot[] = [
      { runId: runA, planId: 'ret', nodeId: 'n1', version: 1, state: 'failed', callId: 'call-a', retirement: { stoppedRunIds: [runA], nextRunId: runB, approvalCardId: card1.id } },
      { runId: runB, planId: 'ret', nodeId: 'n1', version: 1, state: 'running', callId: 'call-b' },
    ]
    const audit2 = h.db.auditRecovery('ret', 'n1', retiredSnapshots)
    expect(audit2.ok).toBe(true)
    expect(audit2.requiredRunIds).toEqual([runB])
    const card2 = h.db.show('ret').cards.find(c => c.kind === 'recovery')!

    // Approve ONLY [runB] with trusted retiredSnapshots -> succeeds and replays deterministically!
    h.send(
      'ret',
      {
        actor: 'user',
        command: {
          type: 'decide',
          cardId: card2.id,
          version: card2.version,
          approve: true,
          confirmedStopped: true,
          oldRunId: runB,
          stoppedRunIds: [runB],
          evidenceDigest: audit2.evidence!.evidenceDigest,
        },
      },
      'approve-b',
      retiredSnapshots,
    )
    expect(h.db.show('ret').nodes[0]!.phase).toBe('ready')
    expect(replay(h.db.events('ret')).nodes[0]!.phase).toBe('ready')
  })
})

describe('返工一轮 #5：等待期严格仅放行 reusable=true，选项专属须匹配实际选择与授权，未知暂停', () => {
  test('等待期间未标 reusable 的素材暂停、ETA 准确更新，且选项专属仅放行已选且已授权项', () => {
    const h = openHost(':memory:')
    h.send('p5', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p5', [
          node('shared_yes', { purpose: 'material', reusable: true, policy: '探索', minutes: 2 }),
          node('material_unknown', { purpose: 'material', policy: '探索', minutes: 4 }),
          node('material_no', { purpose: 'material', reusable: false, policy: '探索', minutes: 3 }),
          node('opt_unknown', { purpose: 'material', optionExclusive: true, policy: '探索', minutes: 2 }),
          node('opt_a_internal', { purpose: 'material', optionExclusive: true, exclusiveForOptionId: 'A', policy: '探索', minutes: 2 }),
          node('opt_b_internal', { purpose: 'material', optionExclusive: true, exclusiveForOptionId: 'B', policy: '探索', minutes: 2 }),
          node('opt_a_purchase', {
            purpose: 'material',
            optionExclusive: true,
            exclusiveForOptionId: 'A',
            requiresExplicitAuthorization: true,
            policy: '探索',
            minutes: 2,
          }),
          node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
          node('write', { purpose: 'deliverable', dependsOn: ['shared_yes', 'decide'], minutes: 3 }),
        ]),
      },
    })
    h.confirm('p5')

    // Waiting: ONLY shared_yes (explicit reusable=true) is dispatchable!
    expect(h.db.show('p5').dispatchable).toEqual(['shared_yes'])
    expect(() => h.send('p5', { actor: 'system', command: { type: 'dispatch', nodeId: 'material_unknown', revision: h.db.show('p5').revision } })).toThrow('NOT_READY')

    // Complete shared_yes -> ETA reflects waiting-for-choice remaining time, NOT stuck at '待选择后更新' due to reusable=false/undefined materials
    const runShared = h.send('p5', { actor: 'system', command: { type: 'dispatch', nodeId: 'shared_yes', revision: h.db.show('p5').revision } }).eventId
    h.send('p5', { actor: 'worker', command: { type: 'submit', nodeId: 'shared_yes', runId: runShared, result: mkResult('shared_yes') } })
    h.send('p5', { actor: 'system', command: { type: 'verify', nodeId: 'shared_yes', runId: runShared, ok: true, reason: '【模拟】通过' } })
    expect(h.db.show('p5').eta).toMatch(/^选择后约 \d+ 分钟$/)

    // User picks option A
    const decCard = h.db.show('p5').cards.find(c => c.kind === 'decision')!
    h.send('p5', {
      actor: 'user',
      command: { type: 'decide', cardId: decCard.id, version: decCard.version, approve: true, note: '每月省 200 元', questionVersion: 1, evidenceVersion: 'ev-1' },
    })

    // After choosing A:
    // - opt_a_internal matches A and needs no extra external auth -> allowed!
    // - opt_b_internal belongs to B -> PAUSED!
    // - opt_unknown has unknown option binding -> PAUSED!
    // - opt_a_purchase matches A but requiresExplicitAuthorization (not granted) -> PAUSED!
    const afterChoice = h.db.show('p5').dispatchable
    expect(afterChoice).not.toContain('opt_unknown')
    expect(afterChoice).not.toContain('opt_b_internal')
    expect(afterChoice).not.toContain('opt_a_purchase')
    // Complete material_unknown/material_no or check schedule directly: opt_a_internal can be dispatched!
    expect(() => h.send('p5', { actor: 'system', command: { type: 'dispatch', nodeId: 'opt_unknown', revision: h.db.show('p5').revision } })).toThrow('NOT_READY')
    expect(() => h.send('p5', { actor: 'system', command: { type: 'dispatch', nodeId: 'opt_b_internal', revision: h.db.show('p5').revision } })).toThrow('NOT_READY')
    expect(() => h.send('p5', { actor: 'system', command: { type: 'dispatch', nodeId: 'opt_a_purchase', revision: h.db.show('p5').revision } })).toThrow('NOT_READY')
    // Free up concurrency slot and dispatch opt_a_internal
    const optARun = h.send('p5', { actor: 'system', command: { type: 'dispatch', nodeId: 'opt_a_internal', revision: h.db.show('p5').revision } }).eventId
    expect(optARun).toBeTruthy()
  })

  test('自由回复未解析出具体选项时，选项专属节点保持暂停', () => {
    const h = openHost(':memory:')
    h.send('p5-free', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p5-free', [
          node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
          node('opt_a', { purpose: 'material', optionExclusive: true, exclusiveForOptionId: 'A', dependsOn: ['decide'] }),
          node('write', { purpose: 'deliverable', dependsOn: ['decide'] }),
        ]),
      },
    })
    h.confirm('p5-free')
    const decCard = h.db.show('p5-free').cards.find(c => c.kind === 'decision')!
    h.send('p5-free', {
      actor: 'user',
      command: { type: 'decide', cardId: decCard.id, version: decCard.version, approve: true, note: '先按稳妥方案推进，暂不选具体某家', questionVersion: 1, evidenceVersion: 'ev-1' },
    })
    expect(h.db.show('p5-free').dispatchable).toEqual(['write'])
    expect(() => h.send('p5-free', { actor: 'system', command: { type: 'dispatch', nodeId: 'opt_a', revision: h.db.show('p5-free').revision } })).toThrow('NOT_READY')
  })
})

describe('返工一轮 #6：旧版本仅走可信重放分流、禁伪造、混合用途隔离、真实节点身份与仓库本地副本', () => {
  test('create/reviseDraft/redraft 拒绝伪造 legacy-r2/legacy-r3/unknown/history 与 inheritedApproval=true', () => {
    const h = openHost(':memory:')
    for (const badVersion of ['legacy-r2', 'legacy-r3', 'unknown'] as const) {
      expect(() =>
        h.send('bad-' + badVersion, {
          actor: 'chief',
          command: {
            type: 'create',
            plan: {
              id: 'bad-' + badVersion,
              ruleVersion: badVersion,
              mode: 'delivery',
              name: '【模拟】伪造',
              goal: '【模拟】伪造',
              success: '【模拟】伪造',
              nodes: [node('n1', { purpose: 'deliverable' })],
            },
          },
        }),
      ).toThrow('FORBIDDEN_SOURCE')
    }
    expect(() =>
      h.send('bad-inherit', {
        actor: 'chief',
        command: {
          type: 'create',
          plan: v1Plan('bad-inherit', [node('n1', { purpose: 'deliverable' })], {
            origin: 'replan',
            fromSummary: { goal: '【模拟】旧目标', inheritedApproval: true as unknown as false },
          }),
        },
      }),
    ).toThrow('FORBIDDEN_SOURCE')
  })

  test('可信历史版本分流（legacy-r2 vs legacy-r3）在两条真实无用途反馈冲突流上按版本分流，且禁止降级 hive-v1', () => {
    for (const tail of ['user', 'decision'] as const) {
      const h = openHost(':memory:')
      const pid = `legacy-branch-${tail}`
      h.send(pid, {
        actor: 'chief',
        command: {
          type: 'create',
          plan: {
            id: pid,
            mode: 'delivery',
            name: '【模拟】无用途反馈冲突',
            goal: '【模拟】验证可信版本分流',
            success: '【模拟】核对',
            nodes: [
              node('n1', { policy: '反馈', type: 'ai', capability: 'ai.compose' }),
              node('n2', {
                policy: '反馈',
                type: 'decision',
                capability: 'human.choose',
                choices: tail === 'decision' ? ['补齐依据', '乙'] : [],
                dependsOn: ['n1'],
              }),
            ],
          },
        },
      })
      const g0 = h.db.show(pid).cards.find(c => c.kind === 'plan')!
      h.send(pid, { actor: 'user', command: { type: 'decide', cardId: g0.id, version: g0.version, approve: true } })
      const run1 = h.send(pid, { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: h.db.show(pid).revision } }).eventId
      h.send(pid, { actor: 'worker', command: { type: 'submit', nodeId: 'n1', runId: run1, result: mkResult('n1') } })
      h.send(pid, { actor: 'system', command: { type: 'verify', nodeId: 'n1', runId: run1, ok: true, reason: '【模拟】ok' } })
      if (tail === 'user') {
        h.send(pid, { actor: 'user', command: { type: 'done', nodeId: 'n2', version: 1, note: '【模拟】核对' } })
      } else {
        const dc = h.db.show(pid).cards.find(c => c.kind === 'decision')!
        h.send(pid, { actor: 'user', command: { type: 'decide', cardId: dc.id, version: dc.version, approve: true, note: '补齐依据' } })
      }

      const raw = h.db.events(pid)
      // Default inspect without trusted version -> isolated AMBIGUOUS_LEGACY_RULES
      const def = inspectEvents(raw)
      expect(def.ok).toBe(false)
      if (!def.ok) expect(def.isolated.isolationReason).toBe('AMBIGUOUS_LEGACY_RULES')

      // Trusted legacy-r2 -> redraft (R2 conservative rule)
      const r2 = inspectEvents(raw, { trustedRuleVersion: 'legacy-r2' })
      expect(r2.ok).toBe(true)
      if (r2.ok) {
        expect(r2.view.ruleVersion).toBe('legacy-r2')
        expect(r2.view.origin).toBe('history')
        expect(r2.view.stage).toBe('redraft')
      }

      // Trusted legacy-r3 -> active with signoff targeting ['n1'] (R3 broad rule)
      const r3 = inspectEvents(raw, { trustedRuleVersion: 'legacy-r3' })
      expect(r3.ok).toBe(true)
      if (r3.ok) {
        expect(r3.view.ruleVersion).toBe('legacy-r3')
        expect(r3.view.origin).toBe('history')
        expect(r3.view.stage).toBe('active')
        expect(r3.view.cards.find(c => c.kind === 'signoff')?.targets).toEqual(['n1'])
      }
    }

    // Never allow trustedRuleVersion to downgrade a hive-v1 stream
    const hv = openHost(':memory:')
    hv.send('v1-nodowngrade', { actor: 'chief', command: { type: 'create', plan: v1Plan('v1-nodowngrade', [node('a', { purpose: 'deliverable' })]) } })
    expect(() => inspectEvents(hv.db.events('v1-nodowngrade'), { trustedRuleVersion: 'legacy-r2' })).toThrow('FORBIDDEN_SOURCE')
    expect(() => replay(hv.db.events('v1-nodowngrade'), { trustedRuleVersion: 'legacy-r3' })).toThrow('FORBIDDEN_SOURCE')
  })

  test('混合用途（material + 未标用途反馈节点）旧库触发 AMBIGUOUS_LEGACY_RULES 隔离；extractVerifiableHistory 保留真实节点身份、最新资料与纠正', () => {
    const h = openHost(':memory:')
    // Mixed purpose
    h.send('mix', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: {
          id: 'mix',
          mode: 'delivery',
          name: '【模拟】混合用途',
          goal: '【模拟】混合用途',
          success: '【模拟】核对',
          nodes: [
            node('n1', { purpose: 'material', policy: '探索' }),
            node('n2', { policy: '反馈', type: 'ai', capability: 'ai.compose' }),
            node('n3', { policy: '反馈', type: 'decision', capability: 'human.choose', choices: [], dependsOn: ['n1', 'n2'] }),
          ],
        },
      },
    })
    const cm = h.db.show('mix').cards.find(c => c.kind === 'plan')!
    h.send('mix', { actor: 'user', command: { type: 'decide', cardId: cm.id, version: cm.version, approve: true } })
    for (const nid of ['n1', 'n2']) {
      const r = h.send('mix', { actor: 'system', command: { type: 'dispatch', nodeId: nid, revision: h.db.show('mix').revision } }).eventId
      h.send('mix', { actor: 'worker', command: { type: 'submit', nodeId: nid, runId: r, result: mkResult(nid) } })
      h.send('mix', { actor: 'system', command: { type: 'verify', nodeId: nid, runId: r, ok: true, reason: '【模拟】ok' } })
    }
    h.send('mix', { actor: 'user', command: { type: 'done', nodeId: 'n3', version: 1, note: '【模拟】完成' } })
    const res = inspectEvents(h.db.events('mix'))
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.isolated.isolationReason).toBe('AMBIGUOUS_LEGACY_RULES')

    // extractVerifiableHistory with reviseDraft + plan note + decision + correctDecision
    h.send('hist', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('hist', [
          node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
          node('write', { purpose: 'deliverable', dependsOn: ['decide'] }),
        ], { goal: '【模拟】旧目标 v1', materials: [{ name: 'old.xlsx', source: 'v1' }] }),
      },
    })
    h.send('hist', {
      actor: 'chief',
      command: {
        type: 'reviseDraft',
        baseDraftRevision: 1,
        plan: v1Plan('hist', [
          node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
          node('write', { purpose: 'deliverable', dependsOn: ['decide'] }),
        ], { goal: '【模拟】最新目标 v2', materials: [{ name: 'new.xlsx', source: 'v2' }] }),
      },
    })
    const pCard = h.db.show('hist').cards.find(c => c.kind === 'plan')!
    h.send('hist', { actor: 'user', command: { type: 'decide', cardId: pCard.id, version: pCard.version, approve: true, note: '确认启动（不应进入 decisions）' } })
    const dCard = h.db.show('hist').cards.find(c => c.kind === 'decision')!
    h.send('hist', { actor: 'user', command: { type: 'decide', cardId: dCard.id, version: dCard.version, approve: true, note: '每月省 200 元', questionVersion: 1, evidenceVersion: 'ev-1' } })
    h.send('hist', { actor: 'user', command: { type: 'correctDecision', nodeId: 'decide', questionVersion: 1, evidenceVersion: 'ev-1', note: '纠正为提前一天到账' } })

    const extracted = extractVerifiableHistory(h.db.events('hist'), 'CHECK')
    expect(extracted.goal).toBe('【模拟】最新目标 v2')
    expect(extracted.materials.map(m => m.name)).toEqual(['new.xlsx'])
    expect(extracted.decisions).toEqual([
      { nodeId: 'decide', answer: '纠正为提前一天到账', status: 'needs_review' },
    ])
  })

  test('仓库内历史归档清单与 SHA-256 自洽（零 /tmp 硬依赖、原件零改动）', () => {
    const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/history')
    const manifestPath = join(fixtureDir, 'manifest.json')
    expect(existsSync(manifestPath)).toBe(true)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      samples: Array<{ file: string; sha256: string; round: string }>
    }
    expect(manifest.samples).toHaveLength(4)
    for (const s of manifest.samples) {
      const full = join(fixtureDir, s.file)
      expect(existsSync(full)).toBe(true)
      const before = sha(readFileSync(full))
      expect(before).toBe(s.sha256)
      const copy = join(tempDir('fix-copy-'), s.file)
      copyFileSync(full, copy)
      const db = new Progress(copy, { workspaceId: 'offline', deviceId: 'test', tools: [{ id: 'verify.review', tags: [] }] })
      dbs.push(db)
      const insp = db.inspect('p')
      expect(insp.ok).toBe(s.round === 'R2')
      expect(sha(readFileSync(full))).toBe(before)
    }
  })
})

describe('返工一轮 #7B：budget 中断前序核回不误冻结且不新增预算', () => {
  test('budget 中断后核回失败返工 B 再中断：auditRecovery 识别 A 已核回仅要求 [B]，且预算上限未被核回扩大', () => {
    const h = openHost(':memory:', { requireRecoverySnapshots: true })
    h.send('p7b', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p7b', [node('n1', { purpose: 'deliverable' })], { budget: { tokens: 1000, activeMinutes: 1 } }),
      },
    })
    h.confirm('p7b')
    const runA = h.send('p7b', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: h.db.show('p7b').revision } }).eventId
    // Trip activeMinutes budget -> runA ends with reason='budget'
    h.tick('p7b', 2)
    expect(h.db.show('p7b').stage).toBe('tripped')
    expect(h.db.show('p7b').nodes[0]!.runs[0]!.reason).toBe('budget')

    // User explicitly extends budget to 61 activeMinutes
    const bCard = h.db.show('p7b').cards.find(c => c.kind === 'budget')!
    h.send('p7b', { actor: 'user', command: { type: 'decide', cardId: bCard.id, version: bCard.version, approve: true, extend: { activeMinutes: 60 } } })
    const budgetBeforeReconcile = structuredClone(h.db.show('p7b').budget)

    const outA = mkResult('budget-A')
    h.send('p7b', { actor: 'system', command: { type: 'reconcile', nodeId: 'n1', runId: runA, version: 1, reason: '【模拟】预算中断核回 A', result: outA } })
    h.send('p7b', { actor: 'system', command: { type: 'verify', nodeId: 'n1', runId: runA, ok: false, reason: '【模拟】未通过返工', usage: { tokens: 100 } } })
    // Reconciling a budget-interrupted run MUST NOT increase budget limits!
    expect(h.db.show('p7b').budget).toEqual(budgetBeforeReconcile)

    const runB = h.send('p7b', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: h.db.show('p7b').revision } }).eventId
    h.send('p7b', { actor: 'system', command: { type: 'recover' } })
    const approvalA = h.db.show('p7b').nodes[0]!.approvalCardId
    const snaps: RecoverySnapshot[] = [
      { runId: runA, planId: 'p7b', nodeId: 'n1', version: 1, state: 'ready', callId: 'call-a-budget', sha256: outA.artifacts[0]!.sha256, ...(approvalA && { approvalCardId: approvalA }) },
      { runId: runB, planId: 'p7b', nodeId: 'n1', version: 2, state: 'running', callId: 'call-b-rework' },
    ]
    const proof = extractReconciliationProof(h.db.events('p7b'), 'n1', 0, snaps[0])
    expect(proof).toBeDefined()
    expect(proof!.runId).toBe(runA)
    const audit = h.db.auditRecovery('p7b', 'n1', snaps)
    expect(audit.ok).toBe(true)
    expect(audit.frozen).toBe(false)
    expect(audit.requiredRunIds).toEqual([runB])

    const recCard = h.db.show('p7b').cards.find(c => c.kind === 'recovery')!
    h.send(
      'p7b',
      {
        actor: 'user',
        command: {
          type: 'decide',
          cardId: recCard.id,
          version: recCard.version,
          approve: true,
          confirmedStopped: true,
          oldRunId: runB,
          stoppedRunIds: [runB],
          evidenceDigest: audit.evidence!.evidenceDigest,
        },
      },
      'approve-budget-rework',
      snaps,
    )
    expect(h.db.show('p7b').nodes[0]!.phase).toBe('ready')
    expect(h.db.show('p7b').budget).toEqual(budgetBeforeReconcile)
    expect(replay(h.db.events('p7b')).nodes[0]!.phase).toBe('ready')
  })
})

describe('返工一轮 #8 & #3 协同：撤回收敛强制复核、等待期缺口、旧版防串扰、纠正版本优先与条件无匹配、CAS 竞态保护', () => {
  test('withdrawDecision 省略 decision、遗漏原比较视角或证据版本不符一律拒绝', () => {
    const h = openHost(':memory:')
    h.send('p8w', {
      actor: 'chief',
      command: { type: 'create', plan: v1Plan('p8w', [node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }), node('write', { purpose: 'deliverable', dependsOn: ['decide'] })]) },
    })
    h.confirm('p8w')
    const card = h.db.show('p8w').cards.find(c => c.kind === 'decision')!

    // 1. Omitting decision -> rejected!
    expect(() =>
      h.send('p8w', {
        actor: 'system',
        command: {
          type: 'withdrawDecision',
          cardId: card.id,
          version: card.version,
          questionVersion: 1,
          evidenceVersion: 'ev-2',
          reason: '无收敛证据',
          recommendation: 'A',
          basis: dominantASpec('ev-2').basis,
        },
      }),
    ).toThrow('WITHDRAWAL_NOT_ALLOWED')

    // 2. Dropping the disagreeing 'speed' profile to fake convergence -> rejected!
    const droppedProfileSpec = dominantASpec('ev-2', {
      profiles: [{ id: 'cost', label: '费用优先', winnerOptionId: 'A' }],
    })
    expect(() =>
      h.send('p8w', {
        actor: 'system',
        command: {
          type: 'withdrawDecision',
          cardId: card.id,
          version: card.version,
          questionVersion: 1,
          evidenceVersion: 'ev-2',
          reason: '隐去速度视角伪造收敛',
          recommendation: 'A',
          recommendedOptionId: 'A',
          basis: droppedProfileSpec.basis,
          decision: droppedProfileSpec,
        },
      }),
    ).toThrow('WITHDRAWAL_NOT_ALLOWED')

    // 3. Mismatched decision.evidenceVersion -> STALE_EVIDENCE_VERSION
    expect(() =>
      h.send('p8w', {
        actor: 'system',
        command: {
          type: 'withdrawDecision',
          cardId: card.id,
          version: card.version,
          questionVersion: 1,
          evidenceVersion: 'ev-2',
          reason: '版本错配',
          recommendation: 'A',
          recommendedOptionId: 'A',
          basis: dominantASpec('ev-9').basis,
          decision: dominantASpec('ev-9'),
        },
      }),
    ).toThrow('STALE_EVIDENCE_VERSION')

    // 4. Genuine full convergence succeeds
    const validSpec = dominantASpec('ev-2')
    h.send('p8w', {
      actor: 'system',
      command: {
        type: 'withdrawDecision',
        cardId: card.id,
        version: card.version,
        questionVersion: 1,
        evidenceVersion: 'ev-2',
        reason: '费用与速度视角均指向 A',
        recommendation: '推荐 A',
        recommendedOptionId: 'A',
        basis: validSpec.basis,
        decision: validSpec,
      },
    })
    expect(h.db.show('p8w').withdrawals).toHaveLength(1)
  })

  test('waiting_human 遇到缺口转 waiting_external；v1 迟到答复不误命中 v2 撤回；correctDecision 优先校验最新 evidenceVersion', () => {
    // Gap while waiting_human
    const hGap = openHost(':memory:')
    hGap.send('g', {
      actor: 'chief',
      command: { type: 'create', plan: v1Plan('g', [node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }), node('write', { purpose: 'deliverable', dependsOn: ['decide'] })]) },
    })
    hGap.confirm('g')
    hGap.send('g', {
      actor: 'system',
      command: {
        type: 'updateEvidence',
        nodeId: 'decide',
        decision: tradeoffSpec({
          questionVersion: 2,
          evidenceVersion: 'ev-gap',
          basis: { ...basisV1, gap: '缺少渠道 B 结算周期证据' },
        }),
      },
    })
    expect(hGap.db.show('g').nodes[0]!.phase).toBe('waiting_external')
    expect(hGap.db.show('g').inbox.decisions).toEqual([])

    // Stale v1 answer after v2 withdrawal -> STALE_QUESTION_VERSION (NOT QUESTION_WITHDRAWN with v2 reason)
    const hVer = openHost(':memory:')
    hVer.send('v', {
      actor: 'chief',
      command: { type: 'create', plan: v1Plan('v', [node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }), node('write', { purpose: 'deliverable', dependsOn: ['decide'] })]) },
    })
    hVer.confirm('v')
    const c1 = hVer.db.show('v').cards.find(c => c.kind === 'decision')!
    hVer.send('v', { actor: 'system', command: { type: 'updateEvidence', nodeId: 'decide', decision: tradeoffSpec({ questionVersion: 2, evidenceVersion: 'ev-2' }) } })
    const c2 = hVer.db.show('v').cards.find(c => c.kind === 'decision')!
    const dom3 = dominantASpec('ev-3', { questionVersion: 2 })
    hVer.send('v', {
      actor: 'system',
      command: {
        type: 'withdrawDecision',
        cardId: c2.id,
        version: c2.version,
        questionVersion: 2,
        evidenceVersion: 'ev-3',
        reason: 'v2 收敛为 A',
        recommendation: '推荐 A',
        recommendedOptionId: 'A',
        basis: dom3.basis,
        decision: dom3,
      },
    })
    expect(() =>
      hVer.send('v', {
        actor: 'user',
        command: { type: 'decide', cardId: c1.id, version: c1.version, approve: true, note: '提前一天到账', questionVersion: 1, evidenceVersion: 'ev-1' },
      }),
    ).toThrow('STALE_QUESTION_VERSION')

    // After withdraw(ev-3) -> updateEvidence(ev-4), correctDecision rejects stale ev-3 and accepts latest ev-4
    hVer.send('v', { actor: 'system', command: { type: 'updateEvidence', nodeId: 'decide', decision: dominantASpec('ev-4', { questionVersion: 2 }) } })
    expect(() =>
      hVer.send('v', { actor: 'user', command: { type: 'correctDecision', nodeId: 'decide', questionVersion: 2, evidenceVersion: 'ev-3', note: '旧版纠正' } }),
    ).toThrow('STALE_EVIDENCE_VERSION')
    hVer.send('v', { actor: 'user', command: { type: 'correctDecision', nodeId: 'decide', questionVersion: 2, evidenceVersion: 'ev-4', note: '最新纠正为 B' } })
    expect(hVer.db.show('v').nodes[0]!.decisionRecord?.outcome).toBe('corrected')
  })

  test('条件偏好无任何候选满足时不静默按 dimension 选出违规项，evaluateDecision/canWithdrawDecision/updateEvidence 均回问用户', () => {
    const slowSpec: DecisionSpec = {
      ...tradeoffSpec({ evidenceVersion: 'ev-slow' }),
      options: [
        { id: 'A', label: 'A 慢但便宜', note: 'A', preferenceDimension: 'cost', metrics: { fee: 100, arrivalDays: 3 }, ranks: { cost: 1, speed: 1 } },
        { id: 'B', label: 'B 慢且贵', note: 'B', preferenceDimension: 'speed', metrics: { fee: 300, arrivalDays: 4 }, ranks: { cost: 2, speed: 2 } },
      ],
      profiles: [
        { id: 'cost', label: '费用优先', winnerOptionId: 'A' },
        { id: 'speed', label: '速度优先', winnerOptionId: 'A' },
      ],
    }
    const condPref = {
      id: 'pref-cond',
      dimension: 'cost',
      label: '只要 2 天内到账就选便宜的',
      source: 'user_decision' as const,
      scope: 'plan' as const,
      condition: { id: 'c-arr', field: 'arrivalDays', operator: 'lte' as const, value: 2, label: '2 天内到账' },
    }
    const ev = evaluateDecision(slowSpec, [], [condPref])
    expect(ev.outcome).toBe('ask')
    expect(ev.reason).toContain('2 天内到账')

    // Also verified via updateEvidence on an already-decided node + canWithdrawDecision
    const h = openHost(':memory:')
    h.send('cond', {
      actor: 'chief',
      command: { type: 'create', plan: v1Plan('cond', [node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }), node('write', { purpose: 'deliverable', dependsOn: ['decide'] })]) },
    })
    h.confirm('cond')
    const dc = h.db.show('cond').cards.find(c => c.kind === 'decision')!
    h.send('cond', {
      actor: 'user',
      command: {
        type: 'decide',
        cardId: dc.id,
        version: dc.version,
        approve: true,
        note: '只要 2 天内到账就选便宜的',
        questionVersion: 1,
        evidenceVersion: 'ev-1',
        condition: condPref.condition,
      },
    })
    // Now evidence updates: neither A nor B arrives within 2 days -> MUST reopen and ask user!
    h.send('cond', { actor: 'system', command: { type: 'updateEvidence', nodeId: 'decide', decision: slowSpec } })
    expect(h.db.show('cond').nodes[0]!.phase).toBe('waiting_human')
    const reopenedCard = h.db.show('cond').cards.find(c => c.kind === 'decision')!
    expect(reopenedCard).toBeDefined()
    expect(canWithdrawDecision(h.db.show('cond').nodes[0]!, slowSpec, replay(h.db.events('cond'))).eligible).toBe(false)
  })

  test('#3 协同：updateEvidence 拒绝同 evidenceVersion 覆盖并强制 CAS 前置条件（异步竞态丢弃过期评估）', () => {
    const h = openHost(':memory:')
    h.send('cas', {
      actor: 'chief',
      command: { type: 'create', plan: v1Plan('cas', [node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }), node('write', { purpose: 'deliverable', dependsOn: ['decide'] })]) },
    })
    h.confirm('cas')
    const revBeforeAnswer = h.db.show('cas').revision
    const dc = h.db.show('cas').cards.find(c => c.kind === 'decision')!
    // User answers while async evaluateJudgment is in flight
    h.send('cas', { actor: 'user', command: { type: 'decide', cardId: dc.id, version: dc.version, approve: true, note: '提前一天到账', questionVersion: 1, evidenceVersion: 'ev-1' } })

    // Late evaluation with same evidenceVersion ev-1 (even with bumped qv=2) -> STALE_EVIDENCE_VERSION
    expect(() =>
      h.send('cas', {
        actor: 'system',
        command: { type: 'updateEvidence', nodeId: 'decide', decision: tradeoffSpec({ questionVersion: 2, evidenceVersion: 'ev-1' }) },
      }),
    ).toThrow('STALE_EVIDENCE_VERSION')

    // Late evaluation with pre-answer CAS expectedPhase='waiting_human' -> ALREADY_DECIDED
    expect(() =>
      h.send('cas', {
        actor: 'system',
        command: {
          type: 'updateEvidence',
          nodeId: 'decide',
          decision: dominantASpec('ev-2'),
          expectedPhase: 'waiting_human',
          expectedQuestionVersion: 1,
          expectedEvidenceVersion: 'ev-1',
        },
      }),
    ).toThrow('ALREADY_DECIDED')

    // Late evaluation with stale expectedRevision -> STALE_REVISION
    expect(() =>
      h.send('cas', {
        actor: 'system',
        command: {
          type: 'updateEvidence',
          nodeId: 'decide',
          decision: dominantASpec('ev-2'),
          expectedRevision: revBeforeAnswer,
        },
      }),
    ).toThrow('STALE_REVISION')
  })
})

describe('返工一轮 #12 & #1 协同：budget.usd:null 规范化、不可确认状态永不升级、授权别名冲突保守拒绝', () => {
  test('budget.usd:null 规范化后可建稿与确认锁定，异常预算仍报 BAD_BUDGET', () => {
    expect(normalizeBudget({ tokens: 20000, usd: null, activeMinutes: 60 })).toEqual({ tokens: 20000, activeMinutes: 60 })
    expect(() => normalizeBudget({ usd: 0 })).toThrow('BAD_BUDGET')
    expect(() => normalizeBudget({ usd: -1 })).toThrow('BAD_BUDGET')

    const h = openHost(':memory:')
    h.send('b-null', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('b-null', [node('n1', { purpose: 'deliverable' })], {
          budget: { tokens: 20000, usd: null, activeMinutes: 60 },
        }),
      },
    })
    const card = h.db.show('b-null').cards.find(c => c.kind === 'plan')!
    // Confirming with usd: null matches normalized state budget seamlessly
    h.send('b-null', {
      actor: 'user',
      command: {
        type: 'decide',
        cardId: card.id,
        version: card.version,
        approve: true,
        budget: { tokens: 20000, usd: null, activeMinutes: 60 },
        authorization: {
          capabilities: ['ai.compose', 'human.choose', 'human.signoff', 'verify.review'],
          denyToolTags: ['purchase', 'external_write'],
          scope: 'simulation',
        },
      },
    })
    expect(h.db.show('b-null').stage).toBe('active')
  })

  test('任何不可确认状态（unavailable/invalid/needs_revision/needs_clarification/needs_repair 或 canConfirm:false）绝不重算为可确认', () => {
    const h = openHost(':memory:')
    const cases: Array<{ id: string; status: NonNullable<PlanInput['validation']>['status']; canConfirm: boolean }> = [
      { id: 'st-unavail', status: 'unavailable', canConfirm: false },
      { id: 'st-invalid', status: 'invalid', canConfirm: false },
      { id: 'st-rev', status: 'needs_revision', canConfirm: false },
      { id: 'st-clarify-noq', status: 'needs_clarification', canConfirm: false },
      { id: 'st-contradict', status: 'invalid', canConfirm: true },
      { id: 'st-valid-false', status: 'valid', canConfirm: false },
    ]
    for (const item of cases) {
      h.send(item.id, {
        actor: 'chief',
        command: {
          type: 'create',
          plan: v1Plan(item.id, [node('n1', { purpose: 'deliverable' })], {
            validation: {
              status: item.status,
              repairCount: 0,
              message: `【模拟】状态 ${item.status}`,
              canConfirm: item.canConfirm,
            },
          }),
        },
      })
      const view = h.db.show(item.id)
      expect(view.validation?.canConfirm).toBe(false)
      expect(() => h.confirm(item.id)).toThrow('VALIDATION_REQUIRED')
      // repairDraft cannot launder non-needs_repair statuses into valid either
      expect(() =>
        h.send(item.id, { actor: 'chief', command: { type: 'repairDraft', baseDraftRevision: 1, patches: [] } }),
      ).toThrow('VALIDATION_REQUIRED')
    }
  })

  test('授权别名冲突与红线放松保守拒绝，合法规划器与 PROTOCOL.md 字段互通', () => {
    // Conflicting aliases rejected
    expect(() =>
      normalizeAuthorization({
        capabilities: ['ai.compose'],
        denyToolTags: [],
        scope: 'simulation',
        allowExternalActions: true,
        externalActionsAllowed: false,
      }),
    ).toThrow('SCOPE_MISMATCH')
    // externalActionsAllowed: false + allowPurchase: true rejected
    expect(() =>
      normalizeAuthorization({
        capabilities: ['ai.compose'],
        denyToolTags: [],
        scope: 'simulation',
        externalActionsAllowed: false,
        allowPurchase: true,
      }),
    ).toThrow('SCOPE_MISMATCH')
    // denyToolTags includes 'purchase' + allowPurchase: true rejected
    expect(() =>
      normalizeAuthorization({
        capabilities: ['ai.compose'],
        denyToolTags: ['purchase'],
        scope: 'simulation',
        allowPurchase: true,
      }),
    ).toThrow('SCOPE_MISMATCH')

    // Build rejects plan-level denyToolTags redline relaxed by authorization
    const h = openHost(':memory:')
    expect(() =>
      h.send('bad-redline', {
        actor: 'chief',
        command: {
          type: 'create',
          plan: v1Plan('bad-redline', [node('n1', { purpose: 'deliverable' })], {
            denyToolTags: ['external_write'],
            authorization: {
              capabilities: ['ai.compose'],
              denyToolTags: [],
              scope: 'simulation',
              allowExternalActions: true,
            },
          }),
        },
      }),
    ).toThrow('REDLINE_RELAXED')
  })
})
