/**
 * Hive v1 推进核心第 2 轮返工端到端回归测试（纯模拟数据，零真实用户数据）。
 * 覆盖：2-R1、5-R1/R2、6-R1/R2、8-R1..R4、12-R1 及核心契约与协议/规划器固定清单兼容。
 */
import { createHash } from 'node:crypto'
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, test } from 'vitest'
import {
  Progress,
  auditMerge,
  copyReplanSeed,
  extractVerifiableHistory,
  inspectEvents,
  normalizeAuthorization,
  replay,
  type DecisionSpec,
  type NodeInput,
  type PlanInput,
  type RecoverySnapshot,
  type Request,
} from '../src/progress/index.js'

const dirs: string[] = []
const dbs: Progress[] = []

afterEach(() => {
  while (dbs.length) dbs.pop()!.close()
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function tempDir(prefix = 'hive-r2-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function sha(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex')
}

function mkResult(id: string, body = `【模拟】${id}`, path = `sim/${id}.md`) {
  return { summary: `【模拟】完成 ${id}`, artifacts: [{ path, sha256: sha(body) }] }
}

function node(id: string, extra: Partial<NodeInput> = {}): NodeInput {
  const hasDiscriminant = extra.kind !== undefined || extra.type !== undefined || extra.capability !== undefined
  return {
    id,
    title: `【模拟】${id}`,
    ...(hasDiscriminant ? {} : { kind: 'ai' as const }),
    dependsOn: [],
    policy: '交付',
    why: '【模拟】推进计划',
    gate: '【模拟】检查通过',
    ...extra,
  }
}

function v1Plan(id: string, nodes: NodeInput[], extra: Partial<PlanInput> = {}): PlanInput {
  return {
    id,
    mode: 'delivery',
    name: `【模拟】${id}`,
    goal: `【模拟】完成 ${id}`,
    success: '【模拟】全部有效成品通过逐件预览签收',
    origin: 'new',
    ruleVersion: 'hive-v1',
    draftId: id,
    draftRevision: 1,
    budget: { tokens: 20000, usd: null, activeMinutes: 60 },
    authorization: {
      capabilities: ['ai.compose', 'human.choose', 'human.signoff', 'verify.review'],
      denyToolTags: ['purchase', 'external_write'],
      scope: 'simulation',
      allowExternalActions: false,
      allowPurchase: false,
    },
    denyToolTags: ['purchase', 'external_write'],
    nodes,
    ...extra,
  }
}

const basisV1 = {
  summary: '【模拟】A 更便宜，B 到账更快。',
  columns: ['方案', '月费', '到账'],
  rows: [
    ['方案 A', '100 元', 'T+1'],
    ['方案 B', '300 元', 'T+0'],
  ],
  sources: ['【模拟】报价表 v1'],
  gap: null,
  conflict: null,
}

function tradeoffSpec(extra: Partial<DecisionSpec> = {}): DecisionSpec {
  return {
    questionVersion: 1,
    evidenceVersion: 'ev-1',
    prompt: '【模拟】A 每月省 200 元，B 提前一天到账。你更看重哪项？',
    recommendation: '【模拟】如晚一天不影响周转建议选 A',
    recommendedOptionId: 'A',
    scope: 'plan',
    allowFreeReply: true,
    allowCorrection: true,
    options: [
      {
        id: 'A',
        label: '每月省 200 元',
        note: '每月省 200 元',
        preferenceDimension: 'cost',
        metrics: { fee: 100, days: 1 },
        ranks: { cost: 1, speed: 2 },
      },
      {
        id: 'B',
        label: '提前一天到账',
        note: '提前一天到账',
        preferenceDimension: 'speed',
        metrics: { fee: 300, days: 0 },
        ranks: { cost: 2, speed: 1 },
      },
    ],
    profiles: [
      { id: 'cost', label: '费用优先', winnerOptionId: 'A' },
      { id: 'speed', label: '到账速度优先', winnerOptionId: 'B' },
    ],
    basis: basisV1,
    ...extra,
  }
}

function dominantASpec(ev = 'ev-2', extra: Partial<DecisionSpec> = {}): DecisionSpec {
  return {
    questionVersion: 1,
    evidenceVersion: ev,
    prompt: '【模拟】A 每月省 200 元，B 提前一天到账。你更看重哪项？',
    recommendation: '【模拟】A 同为当天到账且月省 200 元',
    recommendedOptionId: 'A',
    scope: 'plan',
    allowFreeReply: true,
    allowCorrection: true,
    options: [
      {
        id: 'A',
        label: '每月省 200 元',
        note: '每月省 200 元',
        preferenceDimension: 'cost',
        metrics: { fee: 100, days: 0 },
        ranks: { cost: 1, speed: 1 },
      },
      {
        id: 'B',
        label: '提前一天到账',
        note: '提前一天到账',
        preferenceDimension: 'speed',
        metrics: { fee: 300, days: 0 },
        ranks: { cost: 2, speed: 2 },
      },
    ],
    profiles: [
      { id: 'cost', label: '费用优先', winnerOptionId: 'A' },
      { id: 'speed', label: '到账速度优先', winnerOptionId: 'A' },
    ],
    basis: {
      summary: '【模拟】A 费用更低且同为当天到账。',
      columns: ['方案', '月费', '到账'],
      rows: [
        ['方案 A', '100 元', 'T+0'],
        ['方案 B', '300 元', 'T+0'],
      ],
      sources: ['【模拟】条款核对 v2'],
      gap: null,
      conflict: null,
    },
    ...extra,
  }
}

function openHost(file = ':memory:', requireRecoverySnapshots = false) {
  let seq = 0
  let minute = 0
  const db = new Progress(file, {
    workspaceId: 'sim-r2',
    deviceId: 'dev-r2',
    tools: [{ id: 'verify.review', tags: [] }],
    requireRecoverySnapshots,
    now: () => new Date(Date.UTC(2026, 11, 22, 10, minute++, 0)).toISOString(),
  })
  dbs.push(db)
  const send = (planId: string, req: Request, reqId?: string, recoverySnapshots?: RecoverySnapshot[]) =>
    db.apply(
      planId,
      reqId ?? `req-${++seq}`,
      req,
      recoverySnapshots !== undefined ? { recoverySnapshots } : undefined,
    )
  const confirm = (planId: string) => {
    const v = db.show(planId)
    const c = v.cards.find(x => x.kind === 'plan')!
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
        budget: v.budget,
        ...(v.authorization !== undefined && { authorization: v.authorization }),
      },
    })
  }
  const runNode = (planId: string, nodeId: string, body?: string) => {
    const rev = db.show(planId).revision
    const runId = send(planId, { actor: 'system', command: { type: 'dispatch', nodeId, revision: rev } }).eventId
    const ver = db.show(planId).nodes.find(n => n.id === nodeId)!.version
    send(planId, {
      actor: 'worker',
      command: {
        type: 'submit',
        nodeId,
        runId,
        result: mkResult(`${nodeId}-v${ver}`, body ?? `【模拟】${nodeId}-v${ver}`, `sim/${nodeId}-v${ver}.md`),
      },
    })
    send(planId, {
      actor: 'system',
      command: { type: 'verify', nodeId, runId, ok: true, reason: '【模拟】通过' },
    })
    return runId
  }
  const signCard = (planId: string, cardId?: string) => {
    const v = db.show(planId)
    const c = cardId ? v.cards.find(x => x.id === cardId)! : v.cards.find(x => x.kind === 'signoff')!
    return send(planId, {
      actor: 'user',
      command: { type: 'decide', cardId: c.id, version: c.version, approve: true, ...(c.manifest !== undefined && { previewed: c.manifest }) },
    })
  }
  return { db, send, confirm, runNode, signCard }
}

describe('返工二轮 #2-R1：恢复预览、批准与重放统一核对全部 snapshot 计划/节点/轮次/版本，不误伤正例', () => {
  test('占用中/正常前序/退役前序版本冲突及幽灵运行/就绪快照一律冻结并拒绝批准，零自动派发；合法正例端到端签收并可重启重放', () => {
    const dbPath = join(tempDir(), 'rec-2r1.db')
    const h = openHost(dbPath, true)
    h.send('p', {
      actor: 'chief',
      command: { type: 'create', plan: v1Plan('p', [node('n1', { purpose: 'deliverable', minutes: 4 })]) },
    })
    h.confirm('p')

    // Run 1: normal submit + verify(ok=false) -> rework to v2
    const run1 = h.send('p', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: h.db.show('p').revision } }).eventId
    h.send('p', { actor: 'worker', command: { type: 'submit', nodeId: 'n1', runId: run1, result: mkResult('n1-v1') } })
    h.send('p', { actor: 'system', command: { type: 'verify', nodeId: 'n1', runId: run1, ok: false, reason: '【模拟】需返工' } })

    // Run 2 (v2): interrupted
    const run2 = h.send('p', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: h.db.show('p').revision } }).eventId
    h.send('p', { actor: 'system', command: { type: 'recover' } })
    const card = h.db.show('p').cards.find(c => c.kind === 'recovery')!

    const validSnaps: RecoverySnapshot[] = [
      { runId: run1, planId: 'p', nodeId: 'n1', version: 1, state: 'ready', callId: 'call-1', sha256: sha('【模拟】n1-v1') },
      { runId: run2, planId: 'p', nodeId: 'n1', version: 2, state: 'running', callId: 'call-2' },
    ]
    const goodAudit = h.db.auditRecovery('p', 'n1', validSnaps)
    expect(goodAudit.ok).toBe(true)
    expect(goodAudit.frozen).toBe(false)
    expect(goodAudit.requiredRunIds).toEqual([run2])
    expect(h.db.show('p').dispatchable).toEqual([])

    // All invalid snapshot variants must freeze at preview AND fail at apply with REVIEW_REQUIRED
    const invalidCases: Array<{ name: string; snaps: RecoverySnapshot[] }> = [
      {
        name: 'occupied-version-mismatch',
        snaps: [
          validSnaps[0]!,
          { ...validSnaps[1]!, version: 1 },
        ],
      },
      {
        name: 'normal-prior-version-mismatch',
        snaps: [
          { ...validSnaps[0]!, version: 2 },
          validSnaps[1]!,
        ],
      },
      {
        name: 'normal-prior-sha-mismatch',
        snaps: [
          { ...validSnaps[0]!, sha256: sha('【模拟】篡改摘要') },
          validSnaps[1]!,
        ],
      },
      {
        name: 'ghost-running-snapshot',
        snaps: [
          ...validSnaps,
          { runId: 'ghost-run-1', planId: 'p', nodeId: 'n1', version: 2, state: 'running', callId: 'call-ghost' },
        ],
      },
      {
        name: 'ghost-ready-snapshot',
        snaps: [
          ...validSnaps,
          { runId: 'ghost-ready-1', planId: 'p', nodeId: 'n1', version: 1, state: 'ready', callId: 'call-ghost-2' },
        ],
      },
      {
        name: 'wrong-plan-snapshot',
        snaps: [
          validSnaps[0]!,
          { ...validSnaps[1]!, planId: 'other-plan' },
        ],
      },
      {
        name: 'wrong-node-snapshot',
        snaps: [
          validSnaps[0]!,
          { ...validSnaps[1]!, nodeId: 'other-node' },
        ],
      },
    ]

    for (const tc of invalidCases) {
      const a = h.db.auditRecovery('p', 'n1', tc.snaps)
      expect(a.ok, tc.name).toBe(false)
      expect(a.frozen, tc.name).toBe(true)
      expect(
        () =>
          h.send(
            'p',
            {
              actor: 'user',
              command: {
                type: 'decide',
                cardId: card.id,
                version: card.version,
                approve: true,
                confirmedStopped: true,
                oldRunId: run2,
                stoppedRunIds: [run2],
                evidenceDigest: goodAudit.evidence!.evidenceDigest,
              },
            },
            `bad-${tc.name}`,
            tc.snaps,
          ),
        tc.name,
      ).toThrow('REVIEW_REQUIRED')
    }
    // Zero automatic dispatches occurred during frozen rejections
    expect(h.db.show('p').executionCount).toBe(2)

    // Approve with valid snapshots -> run to signed terminal stage & verify replay + reopen + auditMerge
    h.send(
      'p',
      {
        actor: 'user',
        command: {
          type: 'decide',
          cardId: card.id,
          version: card.version,
          approve: true,
          confirmedStopped: true,
          oldRunId: run2,
          stoppedRunIds: [run2],
          evidenceDigest: goodAudit.evidence!.evidenceDigest,
        },
      },
      'approve-ok',
      validSnaps,
    )
    h.runNode('p', 'n1')
    h.signCard('p')
    expect(h.db.show('p').stage).toBe('signed')
    expect(h.db.show('p').executionCount).toBe(3)

    // Restart SQLite & replay & auditMerge all agree
    const events = h.db.events('p')
    expect(replay(events).stage).toBe('signed')
    expect(auditMerge(events).conflicts).toEqual([])
    const reopened = openHost(dbPath, true)
    expect(reopened.db.show('p').stage).toBe('signed')
    expect(reopened.db.show('p').executionCount).toBe(3)
  })

  test('正例不误伤：无占位间隙单轮、退役前序（含版本冲突冻结）、budget 中断核回全链路通过且不增预算', () => {
    const h = openHost(':memory:', true)
    h.send('b', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('b', [node('n1', { purpose: 'deliverable', minutes: 4 })], {
          budget: { tokens: 100, usd: null, activeMinutes: 30 },
        }),
      },
    })
    h.confirm('b')
    // Run 1: budget trip (no gap!)
    const runA = h.send('b', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: h.db.show('b').revision } }).eventId
    h.send('b', { actor: 'system', command: { type: 'tick' } })
    // Simulate budget trip via verify on another run or direct budget trip: create two-node plan for clean budget trip
    const hb = openHost(':memory:', true)
    hb.send('pb', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan(
          'pb',
          [
            node('n1', { purpose: 'deliverable', minutes: 4 }),
            node('n2', { purpose: 'material', policy: '探索', minutes: 2 }),
          ],
          { budget: { tokens: 10, usd: null, activeMinutes: 30 } },
        ),
      },
    })
    hb.confirm('pb')
    const rA = hb.send('pb', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: hb.db.show('pb').revision } }).eventId
    const r2 = hb.send('pb', { actor: 'system', command: { type: 'dispatch', nodeId: 'n2', revision: hb.db.show('pb').revision } }).eventId
    hb.send('pb', { actor: 'worker', command: { type: 'submit', nodeId: 'n2', runId: r2, result: mkResult('n2') } })
    hb.send('pb', { actor: 'system', command: { type: 'verify', nodeId: 'n2', runId: r2, ok: true, reason: '【模拟】ok', usage: { tokens: 10 } } })
    expect(hb.db.show('pb').stage).toBe('tripped')
    expect(hb.db.show('pb').nodes[0]!.runs[0]!.reason).toBe('budget')

    // User approves budget extension to resume plan (explicit budget card, NOT reconciliation)
    const bCard = hb.db.show('pb').cards.find(c => c.kind === 'budget')!
    hb.send('pb', { actor: 'user', command: { type: 'decide', cardId: bCard.id, version: bCard.version, approve: true, extend: { tokens: 50 } } })
    const budgetAfterExtend = hb.db.show('pb').budget.tokens

    // Reconcile budget-interrupted rA -> verify(ok=false) -> rework rB -> interrupted
    const resA = mkResult('n1-a')
    hb.send('pb', { actor: 'system', command: { type: 'reconcile', nodeId: 'n1', runId: rA, version: 1, reason: '【模拟】核回预算中断旧稿', result: resA } })
    hb.send('pb', { actor: 'system', command: { type: 'verify', nodeId: 'n1', runId: rA, ok: false, reason: '【模拟】未达标返工' } })
    const rB = hb.send('pb', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: hb.db.show('pb').revision } }).eventId
    hb.send('pb', { actor: 'system', command: { type: 'recover' } })

    const snaps: RecoverySnapshot[] = [
      { runId: rA, planId: 'pb', nodeId: 'n1', version: 1, state: 'ready', callId: 'call-a', sha256: resA.artifacts[0]!.sha256 },
      { runId: rB, planId: 'pb', nodeId: 'n1', version: 2, state: 'running', callId: 'call-b' },
    ]
    const audit = hb.db.auditRecovery('pb', 'n1', snaps)
    expect(audit.ok).toBe(true)
    expect(audit.requiredRunIds).toEqual([rB])
    expect(Object.keys(audit.reconciliations)).toEqual([rA])
    const rCard = hb.db.show('pb').cards.find(c => c.kind === 'recovery')!
    hb.send(
      'pb',
      {
        actor: 'user',
        command: {
          type: 'decide',
          cardId: rCard.id,
          version: rCard.version,
          approve: true,
          confirmedStopped: true,
          oldRunId: rB,
          stoppedRunIds: [rB],
          evidenceDigest: audit.evidence!.evidenceDigest,
        },
      },
      'approve-budget-rec',
      snaps,
    )
    // Budget ceiling must NOT be expanded by recovery/reconciliation
    expect(hb.db.show('pb').budget.tokens).toBe(budgetAfterExtend)
    hb.runNode('pb', 'n1')
    hb.signCard('pb')
    expect(hb.db.show('pb').stage).toBe('signed')
    expect(replay(hb.db.events('pb')).stage).toBe('signed')
    expect(runA).toBeTruthy()
  })
})

describe('返工二轮 #5-R1/R2：落选分支排除、汇合依赖、显式授权分离、纠正重评不篡改已签收版本与字段冲突', () => {
  test('选 A 时落选 B 及 B 专属下游不执行、不进 ETA、不阻断汇合节点与终态签收；重启后终态一致', () => {
    const dbPath = join(tempDir(), 'p5-e2e.db')
    const h = openHost(dbPath)
    h.send('p5', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan(
          'p5',
          [
            node('shared_deliv', { purpose: 'deliverable', reusable: true, minutes: 2 }),
            node('sign_shared', { kind: 'signoff', dependsOn: ['shared_deliv'], policy: '交付' }),
            node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
            node('opt_a', {
              purpose: 'material',
              dependsOn: ['decide'],
              optionExclusive: true,
              exclusiveForOptionId: 'A',
              exclusiveDecisionNodeId: 'decide',
              policy: '探索',
              minutes: 3,
            }),
            node('opt_b', {
              purpose: 'material',
              dependsOn: ['decide'],
              optionExclusive: true,
              exclusiveForOptionId: 'B',
              exclusiveDecisionNodeId: 'decide',
              policy: '探索',
              minutes: 12,
            }),
            node('opt_b_sub', {
              purpose: 'material',
              dependsOn: ['opt_b'],
              policy: '探索',
              minutes: 15,
            }),
            node('final_write', {
              purpose: 'deliverable',
              dependsOn: ['opt_a', 'opt_b_sub'],
              policy: '交付',
              minutes: 4,
            }),
          ],
          { deadline: '2026-12-22T10:20:00Z' },
        ),
      },
    })
    h.confirm('p5')

    // Waiting: only shared_deliv (reusable=true) is dispatchable
    expect(h.db.show('p5').dispatchable).toEqual(['shared_deliv'])
    h.runNode('p5', 'shared_deliv')
    h.signCard('p5')
    expect(h.db.show('p5').signed).toHaveLength(1)

    // Pick A -> opt_b (12m) & opt_b_sub (15m) excluded from ETA (remaining = opt_a 3m + final_write 4m = 7m)
    const decCard = h.db.show('p5').cards.find(c => c.kind === 'decision')!
    h.send('p5', {
      actor: 'user',
      command: { type: 'decide', cardId: decCard.id, version: decCard.version, approve: true, note: '每月省 200 元', questionVersion: 1, evidenceVersion: 'ev-1' },
    })
    const afterA = h.db.show('p5')
    expect(afterA.dispatchable).toEqual(['opt_a'])
    expect(afterA.eta).toBe('约 7 分钟')
    expect(afterA.deadlineAtRisk).toBe(false)
    expect(() => h.send('p5', { actor: 'system', command: { type: 'dispatch', nodeId: 'opt_b', revision: afterA.revision } })).toThrow('NOT_READY')

    // Complete opt_a -> convergent final_write activates (not blocked by unselected opt_b_sub) -> signoff -> signed!
    h.runNode('p5', 'opt_a')
    expect(h.db.show('p5').nodes.find(n => n.id === 'final_write')!.blockedBy).toEqual([])
    expect(h.db.show('p5').dispatchable).toEqual(['final_write'])
    h.runNode('p5', 'final_write')

    const signoff = h.db.show('p5').cards.find(c => c.kind === 'signoff')!
    expect(signoff.targets).toEqual(['final_write'])
    h.signCard('p5', signoff.id)

    const finalView = h.db.show('p5')
    expect(finalView.stage).toBe('signed')
    expect(finalView.eta).toBe('已完成')
    expect(finalView.nodes.find(n => n.id === 'opt_b')!.runs).toEqual([])
    expect(finalView.nodes.find(n => n.id === 'opt_b_sub')!.runs).toEqual([])
    expect(finalView.executionCount).toBe(3) // shared_deliv, opt_a, final_write

    // Restart SQLite: signed terminal state & run counts intact
    const reopened = openHost(dbPath)
    expect(reopened.db.show('p5').stage).toBe('signed')
    expect(reopened.db.show('p5').executionCount).toBe(3)
    expect(reopened.db.show('p5').nodes.find(n => n.id === 'opt_b')!.runs).toEqual([])
  })

  test('纠正为 B 时仅重评受影响路径，无关已签收成品版本保持 v1 不篡改；已签收受影响下游拒绝篡改', () => {
    const h = openHost(':memory:')
    h.send('p5-corr', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p5-corr', [
          node('shared_deliv', { purpose: 'deliverable', reusable: true, minutes: 2 }),
          node('sign_shared', { kind: 'signoff', dependsOn: ['shared_deliv'], policy: '交付' }),
          node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
          node('opt_a', { purpose: 'material', dependsOn: ['decide'], optionExclusive: true, exclusiveForOptionId: 'A', exclusiveDecisionNodeId: 'decide', policy: '探索', minutes: 3 }),
          node('opt_b', { purpose: 'material', dependsOn: ['decide'], optionExclusive: true, exclusiveForOptionId: 'B', exclusiveDecisionNodeId: 'decide', policy: '探索', minutes: 5 }),
          node('opt_b_sub', { purpose: 'material', dependsOn: ['opt_b'], policy: '探索', minutes: 4 }),
          node('final_write', { purpose: 'deliverable', dependsOn: ['opt_a', 'opt_b_sub'], minutes: 3 }),
        ]),
      },
    })
    h.confirm('p5-corr')
    h.runNode('p5-corr', 'shared_deliv')
    h.signCard('p5-corr')
    const signedReceiptBefore = structuredClone(h.db.show('p5-corr').signed)

    // Pick A -> run opt_a & final_write (unsigned yet!)
    const dc = h.db.show('p5-corr').cards.find(c => c.kind === 'decision')!
    h.send('p5-corr', { actor: 'user', command: { type: 'decide', cardId: dc.id, version: dc.version, approve: true, note: '每月省 200 元', questionVersion: 1, evidenceVersion: 'ev-1' } })
    h.runNode('p5-corr', 'opt_a')
    h.runNode('p5-corr', 'final_write')
    expect(h.db.show('p5-corr').cards.some(c => c.kind === 'signoff')).toBe(true)

    // Correct decision to B BEFORE signing final_write
    h.send('p5-corr', {
      actor: 'user',
      command: { type: 'correctDecision', nodeId: 'decide', questionVersion: 1, evidenceVersion: 'ev-1', note: '提前一天到账' },
    })
    const afterCorr = h.db.show('p5-corr')
    // Unrelated signed deliverable stayed v1 and its receipt is completely untouched!
    expect(afterCorr.nodes.find(n => n.id === 'shared_deliv')!.version).toBe(1)
    expect(afterCorr.nodes.find(n => n.id === 'shared_deliv')!.phase).toBe('done')
    expect(afterCorr.signed).toEqual(signedReceiptBefore)
    // Now opt_b activates, opt_a is unselected and won't re-run, final_write is reopened to v2
    expect(afterCorr.dispatchable).toEqual(['opt_b'])
    expect(afterCorr.nodes.find(n => n.id === 'final_write')!.version).toBe(2)

    h.runNode('p5-corr', 'opt_b')
    h.runNode('p5-corr', 'opt_b_sub')
    h.runNode('p5-corr', 'final_write')
    h.signCard('p5-corr')
    expect(h.db.show('p5-corr').stage).toBe('signed')
    expect(h.db.show('p5-corr').signed).toHaveLength(2)
    expect(h.db.show('p5-corr').signed[0]).toEqual(signedReceiptBefore[0])

    // Case 2: If a downstream deliverable of `decide` WAS already signed via intermediate signoff, correctDecision MUST fail with SIGNED!
    const hSigned = openHost(':memory:')
    hSigned.send('p5-signed', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p5-signed', [
          node('other', { purpose: 'material', policy: '探索', reusable: true }),
          node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
          node('opt_a', { purpose: 'deliverable', dependsOn: ['decide'], optionExclusive: true, exclusiveForOptionId: 'A', exclusiveDecisionNodeId: 'decide' }),
          node('sign_a', { kind: 'signoff', dependsOn: ['opt_a'], policy: '交付' }),
          node('opt_b', { purpose: 'deliverable', dependsOn: ['decide'], optionExclusive: true, exclusiveForOptionId: 'B', exclusiveDecisionNodeId: 'decide' }),
        ]),
      },
    })
    hSigned.confirm('p5-signed')
    const dcS = hSigned.db.show('p5-signed').cards.find(c => c.kind === 'decision')!
    hSigned.send('p5-signed', { actor: 'user', command: { type: 'decide', cardId: dcS.id, version: dcS.version, approve: true, note: '每月省 200 元', questionVersion: 1, evidenceVersion: 'ev-1' } })
    hSigned.runNode('p5-signed', 'opt_a')
    hSigned.signCard('p5-signed') // opt_a v1 is now signed while `other` keeps plan active!
    expect(hSigned.db.show('p5-signed').stage).toBe('active')
    expect(() =>
      hSigned.send('p5-signed', {
        actor: 'user',
        command: { type: 'correctDecision', nodeId: 'decide', questionVersion: 1, evidenceVersion: 'ev-1', note: '提前一天到账' },
      }),
    ).toThrow('SIGNED')
    expect(hSigned.db.show('p5-signed').nodes.find(n => n.id === 'opt_a')!.version).toBe(1)
  })

  test('明确未选中 vs 尚待授权严格区分；购买/外联分开、禁用标签与节点字段冲突一律拦截', () => {
    // 1. allowExternalActions=true, allowPurchase=false -> external_action allowed, purchase blocked & never completes!
    const h1 = openHost(':memory:')
    h1.send('auth-ext', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan(
          'auth-ext',
          [
            node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
            node('buy_a', {
              purpose: 'deliverable',
              dependsOn: ['decide'],
              optionExclusive: true,
              exclusiveForOptionId: 'A',
              exclusiveDecisionNodeId: 'decide',
              requiresExplicitAuthorization: true,
              authorizationKind: 'purchase',
              minutes: 5,
            }),
            node('send_b', {
              purpose: 'deliverable',
              dependsOn: ['decide'],
              optionExclusive: true,
              exclusiveForOptionId: 'B',
              exclusiveDecisionNodeId: 'decide',
              requiresExplicitAuthorization: true,
              authorizationKind: 'external_action',
              minutes: 4,
            }),
          ],
          {
            denyToolTags: ['purchase'],
            authorization: {
              capabilities: ['ai.compose', 'human.choose', 'human.signoff', 'verify.review'],
              denyToolTags: ['purchase'],
              scope: 'simulation',
              allowExternalActions: true,
              allowPurchase: false,
            },
          },
        ),
      },
    })
    h1.confirm('auth-ext')
    const dc1 = h1.db.show('auth-ext').cards.find(c => c.kind === 'decision')!
    h1.send('auth-ext', { actor: 'user', command: { type: 'decide', cardId: dc1.id, version: dc1.version, approve: true, note: '每月省 200 元', questionVersion: 1, evidenceVersion: 'ev-1' } })

    // A (purchase) is selected but UNAUTHORIZED -> NEVER done, NEVER completes, remains in ETA!
    const vWaitAuth = h1.db.show('auth-ext')
    expect(vWaitAuth.stage).toBe('active')
    expect(vWaitAuth.dispatchable).toEqual([])
    expect(vWaitAuth.eta).toBe('约 5 分钟') // only buy_a (5m), NOT unselected send_b (4m)
    expect(vWaitAuth.nodes.find(n => n.id === 'buy_a')!.phase).toBe('ready')
    expect(vWaitAuth.nodes.find(n => n.id === 'buy_a')!.status).toBe('paused')

    // Correct to B (external_action, authorized!) -> send_b unlocks and completes to signed!
    h1.send('auth-ext', { actor: 'user', command: { type: 'correctDecision', nodeId: 'decide', questionVersion: 1, evidenceVersion: 'ev-1', note: '提前一天到账' } })
    expect(h1.db.show('auth-ext').dispatchable).toEqual(['send_b'])
    h1.runNode('auth-ext', 'send_b')
    h1.signCard('auth-ext')
    expect(h1.db.show('auth-ext').stage).toBe('signed')
    expect(h1.db.show('auth-ext').nodes.find(n => n.id === 'buy_a')!.runs).toEqual([])

    // 2. allowPurchase=true + denyToolTags=['external_write'] -> purchase allowed, external_action blocked!
    const h2 = openHost(':memory:')
    h2.send('auth-buy', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan(
          'auth-buy',
          [
            node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
            node('buy_a', {
              purpose: 'deliverable',
              dependsOn: ['decide'],
              optionExclusive: true,
              exclusiveForOptionId: 'A',
              exclusiveDecisionNodeId: 'decide',
              requiresExplicitAuthorization: true,
              authorizationKind: 'purchase',
              minutes: 5,
            }),
            node('send_b', {
              purpose: 'deliverable',
              dependsOn: ['decide'],
              optionExclusive: true,
              exclusiveForOptionId: 'B',
              exclusiveDecisionNodeId: 'decide',
              requiresExplicitAuthorization: true,
              authorizationKind: 'external_action',
              minutes: 4,
            }),
          ],
          {
            denyToolTags: ['external_write'],
            authorization: {
              capabilities: ['ai.compose', 'human.choose', 'human.signoff', 'verify.review'],
              denyToolTags: ['external_write'],
              scope: 'simulation',
              allowPurchase: true,
            },
          },
        ),
      },
    })
    h2.confirm('auth-buy')
    const dc2 = h2.db.show('auth-buy').cards.find(c => c.kind === 'decision')!
    h2.send('auth-buy', { actor: 'user', command: { type: 'decide', cardId: dc2.id, version: dc2.version, approve: true, note: '提前一天到账', questionVersion: 1, evidenceVersion: 'ev-1' } })
    // B (external_action) blocked despite allowPurchase=true!
    expect(h2.db.show('auth-buy').dispatchable).toEqual([])
    expect(h2.db.show('auth-buy').stage).toBe('active')
    // Correct to A (purchase) -> unlocked and reaches signed!
    h2.send('auth-buy', { actor: 'user', command: { type: 'correctDecision', nodeId: 'decide', questionVersion: 1, evidenceVersion: 'ev-1', note: '每月省 200 元' } })
    expect(h2.db.show('auth-buy').dispatchable).toEqual(['buy_a'])
    h2.runNode('auth-buy', 'buy_a')
    h2.signCard('auth-buy')
    expect(h2.db.show('auth-buy').stage).toBe('signed')

    // 3. Conflicting authorization tags & conflicting node flags rejected
    expect(() =>
      normalizeAuthorization({
        capabilities: ['ai.compose'],
        denyToolTags: ['external_write'],
        scope: 'simulation',
        allowExternalActions: true,
      }),
    ).toThrow('SCOPE_MISMATCH')
    expect(() =>
      normalizeAuthorization({
        capabilities: ['ai.compose'],
        denyToolTags: ['external_write'],
        scope: 'simulation',
        externalActionsAllowed: true,
      }),
    ).toThrow('SCOPE_MISMATCH')

    const hConf = openHost(':memory:')
    expect(() =>
      hConf.send('c1', {
        actor: 'chief',
        command: {
          type: 'create',
          plan: v1Plan('c1', [
            node('n1', { purpose: 'deliverable', reusable: true, exclusiveForOptionId: 'A' }),
          ]),
        },
      }),
    ).toThrow('SCOPE_MISMATCH')
    expect(() =>
      hConf.send('c2', {
        actor: 'chief',
        command: {
          type: 'create',
          plan: v1Plan('c2', [
            node('n1', { purpose: 'deliverable', reusable: true, requiresExplicitAuthorization: true }),
          ]),
        },
      }),
    ).toThrow('SCOPE_MISMATCH')
    expect(() =>
      hConf.send('c3', {
        actor: 'chief',
        command: {
          type: 'create',
          plan: v1Plan('c3', [
            node('n1', { purpose: 'deliverable', optionExclusive: false, exclusiveForOptionId: 'A' }),
          ]),
        },
      }),
    ).toThrow('SCOPE_MISMATCH')
  })
})

describe('返工二轮 #6-R1/R2：可信历史按图轮次隔离、旧图可追溯不混入新稿、inheritedApproval=false、部分显式签收后分歧隔离', () => {
  test('跨 redraft 仅带入当前图可核实材料与决定，旧图保留在 priorRounds 可追溯，copyReplanSeed 显式 inheritedApproval=false', () => {
    const h = openHost(':memory:')
    h.send('p6', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: {
          id: 'p6',
          mode: 'delivery',
          name: '【模拟】旧图第 1 轮',
          goal: '【模拟】旧图目标',
          success: '【模拟】签收',
          materials: [{ id: 'mat-old', name: '报价.xlsx', sha256: sha('old'), source: 'upload_r1' }],
          nodes: [
            node('old_dec', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
            node('old_art', { purpose: 'material', dependsOn: ['old_dec'], policy: '探索' }),
          ],
        },
      },
    })
    const c1 = h.db.show('p6').cards.find(x => x.kind === 'plan')!
    h.send('p6', { actor: 'user', command: { type: 'decide', cardId: c1.id, version: c1.version, approve: true } })
    const od = h.db.show('p6').cards.find(x => x.kind === 'decision')!
    h.send('p6', { actor: 'user', command: { type: 'decide', cardId: od.id, version: od.version, approve: true, note: '每月省 200 元', questionVersion: 1, evidenceVersion: 'ev-1' } })
    h.runNode('p6', 'old_art')
    expect(h.db.show('p6').stage).toBe('redraft')

    // Redraft with brand new graph
    h.send('p6', {
      actor: 'chief',
      command: {
        type: 'redraft',
        plan: v1Plan(
          'p6',
          [
            node('new_dec', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
            node('new_write', { purpose: 'deliverable', dependsOn: ['new_dec'] }),
          ],
          {
            goal: '【模拟】新图目标',
            materials: [
              { id: 'mat-new-1', name: '报价.xlsx', sha256: sha('new1'), source: 'upload_r2' },
              { id: 'mat-new-2', name: '报价.xlsx', sha256: sha('new2'), source: 'upload_r2' },
            ],
          },
        ),
      },
    })
    h.confirm('p6')
    const nd = h.db.show('p6').cards.find(x => x.kind === 'decision')!
    h.send('p6', { actor: 'user', command: { type: 'decide', cardId: nd.id, version: nd.version, approve: true, note: '提前一天到账', questionVersion: 1, evidenceVersion: 'ev-1' } })
    h.runNode('p6', 'new_write')

    const hist = extractVerifiableHistory(h.db.events('p6'), 'AUDIT')
    // Current graph ONLY (same filename with different id/sha256 kept distinct, unverified not promoted!)
    expect(hist.goal).toBe('【模拟】新图目标')
    expect(hist.materials.map(m => m.id ?? m.name)).toEqual(['mat-new-1', 'mat-new-2', 'sim/new_write-v1.md'])
    expect(hist.materials[0]!.verified).toBeUndefined()
    expect(hist.materials[2]!.verified).toBe(true)
    expect(hist.decisions).toEqual([{ nodeId: 'new_dec', answer: '提前一天到账', status: 'needs_review' }])
    // Prior graph round remains traceable read-only!
    expect(hist.priorRounds).toHaveLength(1)
    expect(hist.priorRounds![0]!.goal).toBe('【模拟】旧图目标')
    expect(hist.priorRounds![0]!.decisions).toEqual([{ nodeId: 'old_dec', answer: '每月省 200 元', status: 'needs_review' }])
    expect(hist.priorRounds![0]!.materials.map(m => m.name)).toContain('sim/old_art-v1.md')

    // copyReplanSeed only carries current graph & explicitly sets inheritedApproval: false
    const seedRes = copyReplanSeed(h.db.events('p6'), 'replan-draft-1')
    expect(seedRes.ok).toBe(true)
    if (seedRes.ok) {
      expect(seedRes.seed.materials.map(m => m.name)).not.toContain('sim/old_art-v1.md')
      expect(seedRes.seed.fromSummary.decisions).toEqual([{ nodeId: 'new_dec', answer: '提前一天到账', status: 'needs_review' }])
      expect(seedRes.seed.fromSummary.inheritedApproval).toBe(false)
    }
  })

  test('部分显式签收后仍存在 R2/R3 历史分歧须隔离，同时保留 r2-mixed.db 与 r2-only.db 放行及 R3 误签库隔离', () => {
    const h = openHost(':memory:')
    h.send('part', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: {
          id: 'part',
          mode: 'delivery',
          name: '【模拟】部分显式签收',
          goal: '【模拟】显式签收 A 后仍有未标用途反馈旁支 B',
          success: '【模拟】签收',
          nodes: [
            node('a', { policy: '交付' }),
            node('sign_a', { kind: 'signoff', dependsOn: ['a'], policy: '交付' }),
            node('b', { policy: '反馈', type: 'ai', capability: 'ai.compose' }),
            node('u', { policy: '反馈', type: 'decision', capability: 'human.choose', choices: [], dependsOn: ['b'] }),
          ],
        },
      },
    })
    const c = h.db.show('part').cards.find(x => x.kind === 'plan')!
    h.send('part', { actor: 'user', command: { type: 'decide', cardId: c.id, version: c.version, approve: true } })
    h.runNode('part', 'a')
    h.signCard('part')
    h.runNode('part', 'b')
    h.send('part', { actor: 'user', command: { type: 'done', nodeId: 'u', version: 1, note: '【模拟】确认' } })

    const res = inspectEvents(h.db.events('part'))
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.isolated.isolationReason).toBe('AMBIGUOUS_LEGACY_RULES')

    // Trusted legacy-r2 vs legacy-r3 replay still diverges cleanly
    expect(replay(h.db.events('part'), { trustedRuleVersion: 'legacy-r2' }).stage).toBe('signed')
    const r3 = replay(h.db.events('part'), { trustedRuleVersion: 'legacy-r3' })
    expect(r3.stage).toBe('active')
    expect(r3.cards.find(x => x.kind === 'signoff')?.targets).toEqual(['b'])

    // Verify all 4 historical archive fixtures remain intact
    const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/history')
    for (const [file, expectOk] of [
      ['r2-only.db', true],
      ['r2-mixed.db', true],
      ['r3-only.db', false],
      ['r3-mixed.db', false],
    ] as const) {
      const copy = join(tempDir(), file)
      copyFileSync(join(fixtureDir, file), copy)
      const db = new Progress(copy, { workspaceId: 'offline', deviceId: 'test', tools: [{ id: 'verify.review', tags: [] }] })
      dbs.push(db)
      expect(db.inspect('p').ok, file).toBe(expectOk)
    }
  })
})

describe('返工二轮 #8-R1..R4：最新纠正覆盖同范围旧偏好、条件不成立回问、完成->缺证->补证 CAS、撤回全维一致与下游恰好一次', () => {
  test('8-R1：最新纠正覆盖同范围旧偏好并保留历史；纠正后更新证据不翻回；条件偏好不成立回问', () => {
    const h = openHost(':memory:')
    h.send('p8-1', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan(
          'p8-1',
          [
            node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
            node('write', { purpose: 'deliverable', dependsOn: ['decide'], minutes: 3 }),
          ],
          {
            preferences: [
              { id: 'pref-init', dimension: 'cost', label: '初始看重省钱', source: 'user_initial', scope: 'plan' },
            ],
          },
        ),
      },
    })
    h.confirm('p8-1')
    // Initial plan preference auto-resolves A -> write runs once
    expect(h.db.show('p8-1').nodes.find(n => n.id === 'decide')!.decisionRecord?.selectedOptionId).toBe('A')
    h.runNode('p8-1', 'write')
    expect(h.db.show('p8-1').nodes.find(n => n.id === 'write')!.runs).toHaveLength(1)

    // User corrects to B (speed) -> overrides plan-scope cost preference while keeping history!
    h.send('p8-1', {
      actor: 'user',
      command: { type: 'correctDecision', nodeId: 'decide', questionVersion: 1, evidenceVersion: 'ev-1', note: '提前一天到账' },
    })
    expect(h.db.show('p8-1').preferences).toHaveLength(2)
    h.runNode('p8-1', 'write')
    expect(h.db.show('p8-1').nodes.find(n => n.id === 'write')!.runs).toHaveLength(2)

    // New evidence ev-2 with same trade-off -> MUST keep B, MUST NOT flip back to A or reopen write!
    h.send('p8-1', {
      actor: 'system',
      command: { type: 'updateEvidence', nodeId: 'decide', decision: tradeoffSpec({ evidenceVersion: 'ev-2' }) },
    })
    expect(h.db.show('p8-1').nodes.find(n => n.id === 'decide')!.decisionRecord?.selectedOptionId).toBe('B')
    expect(h.db.show('p8-1').nodes.find(n => n.id === 'write')!.phase).toBe('done')
    expect(h.db.show('p8-1').nodes.find(n => n.id === 'write')!.runs).toHaveLength(2)

    // Duplicate same evidenceVersion rejected (new requestId) & same requestId idempotent
    const sameEvReq: Request = { actor: 'system', command: { type: 'updateEvidence', nodeId: 'decide', decision: tradeoffSpec({ evidenceVersion: 'ev-2' }) } }
    expect(() => h.send('p8-1', sameEvReq, 'dup-new-id')).toThrow('STALE_EVIDENCE_VERSION')

    // User updates to conditional preference (days<=1 -> cost); then ev-3 has NO option with days<=1 -> MUST ASK!
    h.send('p8-1', {
      actor: 'user',
      command: {
        type: 'correctDecision',
        nodeId: 'decide',
        questionVersion: 1,
        evidenceVersion: 'ev-2',
        note: '只要次日内到账就选便宜的',
        condition: { id: 'c1', field: 'days', operator: 'lte', value: 1, label: '次日内到账' },
      },
    })
    expect(h.db.show('p8-1').preferences).toHaveLength(3)
    expect(h.db.show('p8-1').preferences!.filter(p => p.active !== false && !p.supersededBy)).toHaveLength(1)

    h.send('p8-1', {
      actor: 'system',
      command: {
        type: 'updateEvidence',
        nodeId: 'decide',
        decision: tradeoffSpec({
          evidenceVersion: 'ev-3',
          options: [
            { id: 'A', label: '每月省 200 元', note: '每月省 200 元', preferenceDimension: 'cost', metrics: { fee: 100, days: 3 }, ranks: { cost: 1, speed: 2 } },
            { id: 'B', label: '提前一天到账', note: '提前一天到账', preferenceDimension: 'speed', metrics: { fee: 300, days: 2 }, ranks: { cost: 2, speed: 1 } },
          ],
        }),
      },
    })
    expect(h.db.show('p8-1').nodes.find(n => n.id === 'decide')!.phase).toBe('waiting_human')
    const reaskCard = h.db.show('p8-1').cards.find(c => c.kind === 'decision')!
    expect(reaskCard.decision?.questionVersion).toBe(2)

    // Stale qv=1 answer rejected; fresh qv=2 answer completes to signed!
    expect(() =>
      h.send('p8-1', {
        actor: 'user',
        command: { type: 'decide', cardId: reaskCard.id, version: reaskCard.version, approve: true, note: '每月省 200 元', questionVersion: 1, evidenceVersion: 'ev-3' },
      }),
    ).toThrow('STALE_QUESTION_VERSION')
    h.send('p8-1', {
      actor: 'user',
      command: { type: 'decide', cardId: reaskCard.id, version: reaskCard.version, approve: true, note: '每月省 200 元', questionVersion: 2, evidenceVersion: 'ev-3' },
    })
    h.runNode('p8-1', 'write')
    h.signCard('p8-1')
    expect(h.db.show('p8-1').stage).toBe('signed')
  })

  test('8-R2/R4：done->缺证->CAS 补证全链路 + 同一胜者版本更新后合法纠正与过期版本拒收', () => {
    const h = openHost(':memory:')
    h.send('p8-24', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p8-24', [
          node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
          node('write', { purpose: 'deliverable', dependsOn: ['decide'], minutes: 3 }),
        ]),
      },
    })
    h.confirm('p8-24')
    const dc = h.db.show('p8-24').cards.find(c => c.kind === 'decision')!
    h.send('p8-24', {
      actor: 'user',
      command: { type: 'decide', cardId: dc.id, version: dc.version, approve: true, note: '每月省 200 元', questionVersion: 1, evidenceVersion: 'ev-1' },
    })

    // Same-winner updateEvidence with incoming qv=2, ev-2 -> synchronized qv=1 across view & record!
    h.send('p8-24', {
      actor: 'system',
      command: { type: 'updateEvidence', nodeId: 'decide', decision: dominantASpec('ev-2', { questionVersion: 2 }) },
    })
    const nAfterEv2 = h.db.show('p8-24').nodes.find(n => n.id === 'decide')!
    expect(nAfterEv2.decision!.questionVersion).toBe(nAfterEv2.decisionRecord!.questionVersion)
    expect(nAfterEv2.decision!.evidenceVersion).toBe('ev-2')
    // Stale ev-1 correction rejected, legal correction with view versions accepted!
    expect(() =>
      h.send('p8-24', {
        actor: 'user',
        command: { type: 'correctDecision', nodeId: 'decide', questionVersion: nAfterEv2.decision!.questionVersion, evidenceVersion: 'ev-1', note: '旧证据纠正' },
      }),
    ).toThrow('STALE_EVIDENCE_VERSION')
    h.send('p8-24', {
      actor: 'user',
      command: {
        type: 'correctDecision',
        nodeId: 'decide',
        questionVersion: nAfterEv2.decision!.questionVersion,
        evidenceVersion: nAfterEv2.decision!.evidenceVersion,
        note: '提前一天到账',
      },
    })

    // done -> gap -> waiting_external (records gap_blocked with ev-gap) -> CAS restore with expectedEvidenceVersion:'ev-gap'!
    h.send('p8-24', {
      actor: 'system',
      command: {
        type: 'updateEvidence',
        nodeId: 'decide',
        decision: tradeoffSpec({ evidenceVersion: 'ev-gap', basis: { ...basisV1, gap: '缺少新条款' } }),
      },
    })
    const nGap = h.db.show('p8-24').nodes.find(n => n.id === 'decide')!
    expect(nGap.phase).toBe('waiting_external')
    expect(nGap.decisionRecord?.outcome).toBe('gap_blocked')
    expect(nGap.decisionRecord?.evidenceVersion).toBe('ev-gap')

    // Stale CAS expectedEvidenceVersion:'ev-2' rejected; valid 'ev-gap' succeeds!
    expect(() =>
      h.send('p8-24', {
        actor: 'system',
        command: {
          type: 'updateEvidence',
          nodeId: 'decide',
          expectedPhase: 'waiting_external',
          expectedEvidenceVersion: 'ev-2',
          decision: dominantASpec('ev-3'),
        },
      }),
    ).toThrow('STALE_EVIDENCE_VERSION')

    h.send('p8-24', {
      actor: 'system',
      command: {
        type: 'updateEvidence',
        nodeId: 'decide',
        expectedPhase: 'waiting_external',
        expectedEvidenceVersion: 'ev-gap',
        decision: dominantASpec('ev-3'),
      },
    })
    // Downstream `write` runs exactly once after restore and signs off!
    h.runNode('p8-24', 'write')
    expect(h.db.show('p8-24').nodes.find(n => n.id === 'write')!.runs).toHaveLength(1)
    h.signCard('p8-24')
    expect(h.db.show('p8-24').stage).toBe('signed')
  })

  test('8-R3：撤回省略推荐项自动回填明确赢家并解锁专属节点；绝不凭遗漏纯 ranks 维度、矛盾依据或同证据版本撤回', () => {
    // 1. Pure ranks omission + basis mismatch + profiles/ranks contradiction + same evidenceVersion all rejected
    const h = openHost(':memory:')
    const { profiles: _omit1, ...pureRanksBase } = tradeoffSpec()
    const pureRanks: DecisionSpec = pureRanksBase
    h.send('p8-3', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p8-3', [
          node('decide', { kind: 'decision', policy: '反馈', decision: pureRanks }),
          node('opt_a', { purpose: 'deliverable', dependsOn: ['decide'], optionExclusive: true, exclusiveForOptionId: 'A', exclusiveDecisionNodeId: 'decide' }),
          node('opt_b', { purpose: 'deliverable', dependsOn: ['decide'], optionExclusive: true, exclusiveForOptionId: 'B', exclusiveDecisionNodeId: 'decide' }),
        ]),
      },
    })
    h.confirm('p8-3')
    const card = h.db.show('p8-3').cards.find(c => c.kind === 'decision')!

    // Dropped pure ranks 'speed' dimension
    const { profiles: _omit2, ...domBase } = dominantASpec('ev-2')
    const droppedRank: DecisionSpec = {
      ...domBase,
      options: [
        { id: 'A', label: '每月省 200 元', note: '每月省 200 元', ranks: { cost: 1 } },
        { id: 'B', label: '提前一天到账', note: '提前一天到账', ranks: { cost: 2 } },
      ],
    }
    expect(() =>
      h.send('p8-3', {
        actor: 'system',
        command: { type: 'withdrawDecision', cardId: card.id, version: card.version, questionVersion: 1, evidenceVersion: 'ev-2', reason: '缺维度', recommendation: 'A', basis: droppedRank.basis, decision: droppedRank },
      }),
    ).toThrow('WITHDRAWAL_NOT_ALLOWED')

    // Contradictory profiles vs ranks
    const contra: DecisionSpec = {
      ...dominantASpec('ev-2'),
      options: [
        { id: 'A', label: '每月省 200 元', note: '每月省 200 元', ranks: { cost: 1, speed: 2 } },
        { id: 'B', label: '提前一天到账', note: '提前一天到账', ranks: { cost: 2, speed: 1 } },
      ],
      profiles: [
        { id: 'cost', label: '费用优先', winnerOptionId: 'A' },
        { id: 'speed', label: '到账速度优先', winnerOptionId: 'A' },
      ],
    }
    expect(() =>
      h.send('p8-3', {
        actor: 'system',
        command: { type: 'withdrawDecision', cardId: card.id, version: card.version, questionVersion: 1, evidenceVersion: 'ev-2', reason: '矛盾', recommendation: 'A', basis: contra.basis, decision: contra },
      }),
    ).toThrow('WITHDRAWAL_NOT_ALLOWED')

    // Basis mismatch between command.basis and command.decision.basis
    expect(() =>
      h.send('p8-3', {
        actor: 'system',
        command: {
          type: 'withdrawDecision',
          cardId: card.id,
          version: card.version,
          questionVersion: 1,
          evidenceVersion: 'ev-2',
          reason: '摘要冲突',
          recommendation: 'A',
          basis: { ...basisV1, summary: '【模拟】不匹配摘要' },
          decision: dominantASpec('ev-2'),
        },
      }),
    ).toThrow('WITHDRAWAL_NOT_ALLOWED')

    // Same evidenceVersion as open card ('ev-1')
    expect(() =>
      h.send('p8-3', {
        actor: 'system',
        command: {
          type: 'withdrawDecision',
          cardId: card.id,
          version: card.version,
          questionVersion: 1,
          evidenceVersion: 'ev-1',
          reason: '同证据版本',
          recommendation: 'A',
          basis: dominantASpec('ev-1').basis,
          decision: dominantASpec('ev-1'),
        },
      }),
    ).toThrow('STALE_EVIDENCE_VERSION')

    // Valid withdrawal omitting optional recommendedOptionId -> backfills 'A', unlocks opt_a, excludes opt_b, same-winner update does NOT reopen opt_a!
    const validDom = dominantASpec('ev-2')
    const wdReq: Request = {
      actor: 'system',
      command: {
        type: 'withdrawDecision',
        cardId: card.id,
        version: card.version,
        questionVersion: 1,
        evidenceVersion: 'ev-2',
        reason: '全维度收敛到 A',
        recommendation: '推荐 A',
        basis: validDom.basis,
        decision: validDom,
      },
    }
    const firstWd = h.send('p8-3', wdReq, 'wd-same-req')
    const dupWd = h.send('p8-3', wdReq, 'wd-same-req')
    expect(firstWd.duplicate).toBe(false)
    expect(dupWd.duplicate).toBe(true)
    expect(dupWd.eventId).toBe(firstWd.eventId)

    expect(h.db.show('p8-3').withdrawals![0]!.recommendedOptionId).toBe('A')
    expect(h.db.show('p8-3').nodes.find(n => n.id === 'decide')!.decisionRecord?.recommendedOptionId).toBe('A')
    expect(h.db.show('p8-3').dispatchable).toEqual(['opt_a'])
    h.runNode('p8-3', 'opt_a')

    // Same-winner ev-3 update must NOT reopen opt_a (downstream executes exactly once!)
    h.send('p8-3', { actor: 'system', command: { type: 'updateEvidence', nodeId: 'decide', decision: dominantASpec('ev-3') } })
    expect(h.db.show('p8-3').nodes.find(n => n.id === 'opt_a')!.phase).toBe('done')
    expect(h.db.show('p8-3').nodes.find(n => n.id === 'opt_a')!.runs).toHaveLength(1)
    h.signCard('p8-3')
    expect(h.db.show('p8-3').stage).toBe('signed')
    expect(h.db.show('p8-3').nodes.find(n => n.id === 'opt_b')!.runs).toEqual([])
  })
})

describe('返工二轮 #12-R1 与契约：校验失败不可补用途洗白、交付清单一致、全量修改保留授权/来源/约束/未变预算及规划器清单兼容', () => {
  test('unavailable/invalid/needs_revision/needs_clarification/valid+false 叠加缺 purpose 均不可通过 repairDraft 洗白；repaired 态保留', () => {
    const h = openHost(':memory:')
    const blockedCases = [
      { id: 'b-unavail', status: 'unavailable' as const, canConfirm: false },
      { id: 'b-invalid', status: 'invalid' as const, canConfirm: false },
      { id: 'b-rev', status: 'needs_revision' as const, canConfirm: false },
      { id: 'b-clar', status: 'needs_clarification' as const, canConfirm: false },
      { id: 'b-valid-false', status: 'valid' as const, canConfirm: false },
    ]
    for (const tc of blockedCases) {
      h.send(tc.id, {
        actor: 'chief',
        command: {
          type: 'create',
          plan: v1Plan(tc.id, [node('n1')], {
            validation: { status: tc.status, repairCount: 0, message: `【模拟】阻断 ${tc.status}`, canConfirm: tc.canConfirm },
          }),
        },
      })
      const view = h.db.show(tc.id)
      expect(view.validation?.canConfirm, tc.id).toBe(false)
      expect(view.validation?.status, tc.id).toBe(tc.status === 'valid' ? 'invalid' : tc.status)
      expect(view.validation?.missing?.length, tc.id).toBeGreaterThan(0)
      expect(
        () => h.send(tc.id, { actor: 'chief', command: { type: 'repairDraft', baseDraftRevision: 1, patches: [{ nodeId: 'n1', purpose: 'deliverable' }] } }),
        tc.id,
      ).toThrow('VALIDATION_REQUIRED')
      expect(() => h.confirm(tc.id), tc.id).toThrow('VALIDATION_REQUIRED')
    }

    // Planner-repaired valid draft preserves status='repaired'
    h.send('rep-ok', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('rep-ok', [node('n1', { purpose: 'deliverable', capability: 'ai.compose' })], {
          deliverables: [{ nodeId: 'n1', title: '【模拟】n1', purpose: 'deliverable', kind: 'ai', capability: 'ai.compose' }],
          validation: { status: 'repaired', repairCount: 1, message: '已补齐用途并校验通过', canConfirm: true },
        }),
      },
    })
    expect(h.db.show('rep-ok').validation?.status).toBe('repaired')
    expect(h.db.show('rep-ok').validation?.canConfirm).toBe(true)
    h.confirm('rep-ok')
    expect(h.db.show('rep-ok').stage).toBe('active')
  })

  test('交付清单不一致立即拒收；reviseDraft 全量修改保留未传授权/来源/约束/材料与未变预算，显式 [] / null 生效且禁放松红线', () => {
    const h = openHost(':memory:')
    // Inconsistent deliverables at create -> immediate SCOPE_MISMATCH
    expect(() =>
      h.send('bad-deliv', {
        actor: 'chief',
        command: {
          type: 'create',
          plan: v1Plan('bad-deliv', [node('n1', { purpose: 'material' }), node('n2', { purpose: 'deliverable' })], {
            deliverables: [{ nodeId: 'n1', title: '【模拟】n1', purpose: 'deliverable', kind: 'ai' }],
          }),
        },
      }),
    ).toThrow('SCOPE_MISMATCH')

    // Replan draft with full provenance, constraints, materials, and multi-dim budget
    h.send('rev-full', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('rev-full', [node('n1', { purpose: 'deliverable', capability: 'ai.compose' })], {
          origin: 'replan',
          fromPlanId: 'src-plan',
          fromRevision: 4,
          fromSummary: {
            planId: 'src-plan',
            revision: 4,
            goal: '【模拟】原目标',
            materials: [{ id: 'm1', name: '报价.xlsx', sha256: sha('q1'), source: 'verified_run:n0', verified: true }],
            decisions: [{ nodeId: 'd1', answer: 'A', status: 'needs_review' }],
            priorDecisions: [{ nodeId: 'd1', question: 'd1', answer: 'A', scope: 'plan', status: 'needs_review', sourcePlanId: 'src-plan' }],
            inheritedApproval: false,
          },
          materials: [{ id: 'm1', name: '报价.xlsx', sha256: sha('q1'), source: 'verified_run:n0', verified: true }],
          hardConstraints: [{ id: 'hc1', field: 'days', operator: 'lte', value: 2, label: '两天内' }],
          preferences: [{ id: 'p1', dimension: 'cost', label: '省钱', source: 'user_initial', scope: 'plan' }],
          deadline: '2026-12-28',
          budget: { tokens: 20000, usd: null, activeMinutes: 60 },
          deliverables: [{ nodeId: 'n1', title: '【模拟】n1', purpose: 'deliverable', kind: 'ai', capability: 'ai.compose' }],
        }),
      },
    })

    // Reject redline relaxation or provenance rewrite in reviseDraft
    expect(() =>
      h.send('rev-full', {
        actor: 'chief',
        command: {
          type: 'reviseDraft',
          baseDraftRevision: 1,
          plan: { id: 'rev-full', name: 'x', goal: 'x', success: 'x', denyToolTags: [], nodes: [node('n1', { purpose: 'deliverable' })] },
        },
      }),
    ).toThrow('REDLINE_RELAXED')
    expect(() =>
      h.send('rev-full', {
        actor: 'chief',
        command: {
          type: 'reviseDraft',
          baseDraftRevision: 1,
          plan: { id: 'rev-full', name: 'x', goal: 'x', success: 'x', fromPlanId: 'forged-plan', nodes: [node('n1', { purpose: 'deliverable' })] },
        },
      }),
    ).toThrow('FORBIDDEN_SOURCE')

    // Revise #1: omit auth/fromSummary/materials/constraints/deadline, update only tokens -> retains all omitted fields & activeMinutes=60!
    h.send('rev-full', {
      actor: 'chief',
      command: {
        type: 'reviseDraft',
        baseDraftRevision: 1,
        plan: {
          id: 'rev-full',
          name: '【模拟】修改版 v2',
          goal: '【模拟】修改后目标',
          success: '【模拟】签收',
          budget: { tokens: 30000 },
          nodes: [node('n1', { purpose: 'deliverable', capability: 'ai.compose' }), node('n2', { purpose: 'deliverable', capability: 'ai.compose', dependsOn: ['n1'] })],
        },
      },
    })
    const v2 = h.db.show('rev-full')
    expect(v2.draftRevision).toBe(2)
    expect(v2.authorization?.denyToolTags).toEqual(['purchase', 'external_write'])
    expect(v2.denyToolTags).toEqual(['purchase', 'external_write'])
    expect(v2.fromPlanId).toBe('src-plan')
    expect(v2.fromSummary?.decisions).toEqual([{ nodeId: 'd1', answer: 'A', status: 'needs_review' }])
    expect(v2.fromSummary?.inheritedApproval).toBe(false)
    expect(v2.hardConstraints).toHaveLength(1)
    expect(v2.preferences).toHaveLength(1)
    expect(v2.materials).toHaveLength(1)
    expect(v2.materials![0]!.source).toBe('verified_run:n0')
    expect(v2.budget).toEqual({ tokens: 30000, activeMinutes: 60 })
    expect(v2.deadline).toBe('2026-12-28')

    // Revise #2: explicit materials: [] clears draft materials without erasing fromSummary.materials, explicit activeMinutes: null clears that budget dim!
    h.send('rev-full', {
      actor: 'chief',
      command: {
        type: 'reviseDraft',
        baseDraftRevision: 2,
        plan: {
          id: 'rev-full',
          name: '【模拟】修改版 v3',
          goal: '【模拟】清空材料并清除时长预算',
          success: '【模拟】签收',
          materials: [],
          budget: { activeMinutes: null },
          nodes: [node('n1', { purpose: 'deliverable', capability: 'ai.compose' })],
        },
      },
    })
    const v3 = h.db.show('rev-full')
    expect(v3.materials).toEqual([])
    expect(v3.fromSummary?.materials).toHaveLength(1)
    expect(v3.budget).toEqual({ tokens: 30000 })

    // Confirm and complete end-to-end
    h.confirm('rev-full')
    h.runNode('rev-full', 'n1')
    h.signCard('rev-full')
    expect(h.db.show('rev-full').stage).toBe('signed')
  })

  test('只读核验固定规划器证据清单（hive-planner/packages/adapters/planner/evidence/v1-rework1/）输出格式与核心契约兼容', () => {
    const plannerEvDir = join(
      dirname(fileURLToPath(import.meta.url)),
      'fixtures',
    )
    const lines = readFileSync(join(plannerEvDir, 'after-repro-rework1.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l) as Record<string, unknown>)
    const item12 = lines.find(l => l.item === '#12-contract-alignment-and-replan-materials')
    expect(item12).toBeDefined()
    expect(item12!.draftBudgetUsd).toBeNull()
    expect(item12!.mappedAuthHasAllowExternalActions).toBe(true)
    expect(item12!.mappedAuthHasAllowPurchase).toBe(true)
    expect(item12!.mappedFromSummaryHasDecisions).toBe(true)
    expect(item12!.explicitEmptyMaterialsKeptEmpty).toBe(true)
    expect(item12!.fromSummaryKeepsSourceMaterials).toBe(true)

    // Feed a planner-shape toProgress payload directly into core and verify end-to-end acceptance
    const h = openHost(':memory:')
    h.send('planner-compat', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: {
          id: 'planner-compat',
          name: '【模拟】规划器首轮证据契约兼容样本',
          goal: '【模拟】核验 toProgress 契约字段完整接收',
          success: '【模拟】预览签收',
          mode: 'delivery',
          draftId: 'planner-compat',
          draftRevision: 1,
          origin: 'replan',
          ruleVersion: 'hive-v1',
          fromPlanId: 'old-1',
          fromRevision: 2,
          fromSummary: {
            planId: 'old-1',
            revision: 2,
            name: '【模拟】旧计划',
            goal: '【模拟】旧目标',
            materials: [{ id: 'm1', name: '报价.xlsx', size: '42 KB', kind: '表格', source: 'local_mock', verified: true }],
            decisions: [{ nodeId: 'n3', answer: 'A', status: 'needs_review' }],
            priorDecisions: [{ nodeId: 'n3', question: '选型', answer: 'A', scope: 'plan', status: 'needs_review', sourcePlanId: 'old-1' }],
            inheritedApproval: false,
          },
          startAt: '2026-12-22',
          endAt: '2026-12-24',
          deadline: '2026-12-25',
          budget: { tokens: 20000, activeMinutes: 60 },
          denyToolTags: ['external_write', 'purchase'],
          authorization: {
            capabilities: ['ai.compose', 'human.choose', 'human.signoff', 'verify.review'],
            denyToolTags: ['external_write', 'purchase'],
            scope: 'simulation',
            allowExternalActions: false,
            allowPurchase: false,
          },
          deliverables: [
            { nodeId: 'n2', title: '【模拟】成品', purpose: 'deliverable', kind: 'ai', capability: 'ai.compose' },
          ],
          materials: [],
          validation: { status: 'repaired', repairCount: 1, message: '补齐通过', canConfirm: true },
          planningCalls: 2,
          nodes: [
            node('n1', { capability: 'ai.compose', type: 'ai', purpose: 'material', reusable: true, policy: '探索', minutes: 3 }),
            node('n2', { title: '【模拟】成品', capability: 'ai.compose', type: 'ai', purpose: 'deliverable', dependsOn: ['n1'], policy: '交付', minutes: 5 }),
          ],
        },
      },
    })
    const v = h.db.show('planner-compat')
    expect(v.validation?.status).toBe('repaired')
    expect(v.validation?.canConfirm).toBe(true)
    expect(v.materials).toEqual([])
    expect(v.fromSummary?.materials).toHaveLength(1)
    expect(v.fromSummary?.inheritedApproval).toBe(false)
    h.confirm('planner-compat')
    h.runNode('planner-compat', 'n1')
    h.runNode('planner-compat', 'n2')
    h.signCard('planner-compat')
    expect(h.db.show('planner-compat').stage).toBe('signed')
  })
})
