/**
 * Isolated before/after reproduction script for Hive v1 Rework Round 1 (#2, #5, #6, #7B, #8, #12 + coop #1/#3/#10).
 * All task/plan/quote data are 【模拟】 fixtures; original archives are never modified.
 * Usage:
 *   npx tsx packages/core/test/rework1-repro.ts before
 *   npx tsx packages/core/test/rework1-repro.ts after
 */
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  Progress,
  ProgressError,
  auditRecovery,
  evaluateDecision,
  extractReconciliationProof,
  extractVerifiableHistory,
  inspectEvents,
  replay,
  type DecisionBasis,
  type DecisionSpec,
  type NodeInput,
  type PlanInput,
  type RecoverySnapshot,
  type Request,
  type Result,
} from '../src/progress/index.js'

const mode: 'before' | 'after' = process.argv[2] === 'after' ? 'after' : 'before'
const here = dirname(fileURLToPath(import.meta.url))
const defaultCoreRoot = existsSync(resolve(process.cwd(), 'packages/core/src/progress/index.ts'))
  ? resolve(process.cwd(), 'packages/core')
  : resolve(here.includes('/dist/') ? join(here, '../../..') : join(here, '..'))
const outDir = process.argv[3] ? resolve(process.argv[3]) : join(defaultCoreRoot, 'evidence/hive-v1-rework1')
mkdirSync(outDir, { recursive: true })

const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
const dirs: string[] = []
function tmpDir(prefix: string) {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}

const node = (id: string, extra: Partial<NodeInput> = {}): NodeInput => ({
  ...(extra.executor || extra.capability || extra.type ? {} : { kind: 'ai' as const }),
  id,
  title: '【模拟】' + id,
  policy: '交付',
  why: '【模拟】推进目标',
  gate: '【模拟】核对依据',
  dependsOn: [],
  ...extra,
})

const v1Plan = (id: string, nodes: NodeInput[], extra: Partial<PlanInput> = {}): PlanInput => ({
  id,
  draftId: id,
  draftRevision: 1,
  origin: 'new',
  ruleVersion: 'hive-v1',
  mode: 'delivery',
  name: '【模拟】收款工具调研',
  goal: '【模拟】调研三款收款工具',
  success: '【模拟】交付建议',
  budget: { tokens: 20000, activeMinutes: 60 },
  authorization: {
    capabilities: ['ai.compose', 'human.choose', 'human.signoff', 'verify.review'],
    denyToolTags: ['purchase', 'external_write'],
    scope: 'simulation',
  },
  nodes,
  ...extra,
})

const mkResult = (name: string): Result => ({
  summary: '【模拟】' + name,
  artifacts: [{ path: `mock/${name}.txt`, sha256: sha('【模拟】正文:' + name) }],
})

const basisV1: DecisionBasis = {
  summary: '费用优先选 A，速度优先选 B。',
  columns: ['工具', '月费', '到账'],
  rows: [
    ['工具 A', '100 元', 'T+1'],
    ['工具 B', '300 元', 'T+0'],
  ],
  sources: ['【模拟】报价表 v1'],
}

const tradeoffSpec = (extra: Partial<DecisionSpec> = {}): DecisionSpec => ({
  questionVersion: 1,
  evidenceVersion: 'ev-1',
  prompt: 'A 省 200 元，B 早一天到账，怎么选？',
  recommendation: '建议 A',
  recommendedOptionId: 'A',
  scope: 'plan',
  allowFreeReply: true,
  allowCorrection: true,
  options: [
    { id: 'A', label: '选 A 省钱', note: '选 A 省钱', preferenceDimension: 'cost', metrics: { fee: 100, arrivalDays: 1 }, ranks: { cost: 1, speed: 2 } },
    { id: 'B', label: '选 B 到账快', note: '选 B 到账快', preferenceDimension: 'speed', metrics: { fee: 300, arrivalDays: 0 }, ranks: { cost: 2, speed: 1 } },
  ],
  profiles: [
    { id: 'cost', label: '费用优先', winnerOptionId: 'A' },
    { id: 'speed', label: '速度优先', winnerOptionId: 'B' },
  ],
  basis: basisV1,
  ...extra,
})

const dominantASpec = (ev = 'ev-2', extra: Partial<DecisionSpec> = {}): DecisionSpec => ({
  questionVersion: 1,
  evidenceVersion: ev,
  prompt: 'A 费用低且同为 T+0',
  recommendation: '推荐 A',
  recommendedOptionId: 'A',
  scope: 'plan',
  allowFreeReply: true,
  allowCorrection: true,
  options: [
    { id: 'A', label: '选 A 省钱', note: '选 A 省钱', preferenceDimension: 'cost', metrics: { fee: 100, arrivalDays: 0 }, ranks: { cost: 1, speed: 1 } },
    { id: 'B', label: '选 B 到账快', note: '选 B 到账快', preferenceDimension: 'speed', metrics: { fee: 300, arrivalDays: 0 }, ranks: { cost: 2, speed: 2 } },
  ],
  profiles: [
    { id: 'cost', label: '费用优先', winnerOptionId: 'A' },
    { id: 'speed', label: '速度优先', winnerOptionId: 'A' },
  ],
  basis: {
    summary: 'A 费用低且同为当天到账。',
    columns: ['工具', '月费', '到账'],
    rows: [
      ['工具 A', '100 元', 'T+0'],
      ['工具 B', '300 元', 'T+0'],
    ],
    sources: ['【模拟】最新核对 ' + ev],
  },
  ...extra,
})

function openDb(file = ':memory:', startIso = '2026-12-22T10:00:00+08:00') {
  let ms = Date.parse(startIso)
  const db = new Progress(file, {
    workspaceId: 'simulation',
    deviceId: 'rework1-repro',
    now: () => new Date(ms).toISOString(),
    tools: [
      { id: 'verify.review', tags: ['local'] },
      { id: 'read', tags: ['local'] },
      { id: 'web.search', tags: ['network'] },
    ],
  })
  let seq = 0
  const send = (planId: string, req: Request, key?: string) =>
    db.apply(planId, key ?? `req-${++seq}`, req)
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

function captureError(fn: () => unknown): { ok: true; value?: unknown } | { ok: false; code: string; message: string } {
  try {
    const value = fn()
    return { ok: true, value }
  } catch (e) {
    const rawCode = e instanceof ProgressError
      ? e.code
      : e && typeof e === 'object' && 'code' in e && typeof e.code === 'string'
        ? e.code
        : e instanceof Error
          ? e.message
          : String(e)
    return { ok: false, code: rawCode, message: e instanceof Error ? e.message : String(e) }
  }
}

try {
  const results: Record<string, unknown> = { mode, recordedAt: new Date().toISOString() }

  // =========================================================================
  // #2A: Recovery bypass omitting gapA with tampered digest
  // =========================================================================
  {
    const h = openDb(':memory:')
    h.send('p2a', { actor: 'chief', command: { type: 'create', plan: v1Plan('p2a', [node('n1', { purpose: 'deliverable' })]) } })
    h.confirm('p2a')
    const gapA = h.send('p2a', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: h.db.show('p2a').revision } }).eventId
    h.send('p2a', { actor: 'system', command: { type: 'recover' } })
    const c1 = h.db.show('p2a').cards.find(x => x.kind === 'recovery')!
    const a1 = h.db.auditRecovery('p2a', 'n1')
    h.send('p2a', {
      actor: 'user',
      command: {
        type: 'decide',
        cardId: c1.id,
        version: c1.version,
        approve: true,
        confirmedStopped: true,
        oldRunId: gapA,
        stoppedRunIds: [gapA],
        evidenceDigest: a1.evidence!.evidenceDigest,
      },
    })
    const gapB = h.send('p2a', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: h.db.show('p2a').revision } }).eventId
    h.send('p2a', { actor: 'system', command: { type: 'recover' } })
    const c2 = h.db.show('p2a').cards.find(x => x.kind === 'recovery')!
    const auditBefore = h.db.auditRecovery('p2a', 'n1')
    const omitAResult = captureError(() =>
      h.send('p2a', {
        actor: 'user',
        command: {
          type: 'decide',
          cardId: c2.id,
          version: c2.version,
          approve: true,
          confirmedStopped: true,
          oldRunId: gapB,
          stoppedRunIds: [gapB],
          evidenceDigest: 'f'.repeat(64),
        },
      }),
    )
    results.issue2A_omitABypass = {
      requiredRunIds: auditBefore.requiredRunIds,
      attemptedOldRunId: gapB,
      attemptedStoppedRunIds: [gapB],
      attemptedDigestTampered: true,
      applyOutcome: omitAResult.ok ? 'BYPASSED_APPROVED' : `REJECTED:${omitAResult.code}`,
      nodePhaseAfter: h.db.show('p2a').nodes[0]!.phase,
    }
    h.db.close()
  }

  // =========================================================================
  // #2B: Legitimate snapshot-backed auditRecovery(A reconciled -> only B) vs apply
  // =========================================================================
  {
    const file = join(tmpDir('repro-2b-'), 'events.db')
    const h = openDb(file)
    h.send('p2b', { actor: 'chief', command: { type: 'create', plan: v1Plan('p2b', [node('n1', { purpose: 'deliverable' })]) } })
    h.confirm('p2b')
    const runA = h.send('p2b', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: h.db.show('p2b').revision } }).eventId
    h.send('p2b', { actor: 'system', command: { type: 'recover' } })
    const outA = mkResult('A-v1')
    h.send('p2b', { actor: 'system', command: { type: 'reconcile', nodeId: 'n1', runId: runA, version: 1, reason: '【模拟】核回 A', result: outA } })
    h.send('p2b', { actor: 'system', command: { type: 'verify', nodeId: 'n1', runId: runA, ok: false, reason: '【模拟】未通过返工' } })
    const runB = h.send('p2b', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: h.db.show('p2b').revision } }).eventId
    h.send('p2b', { actor: 'system', command: { type: 'recover' } })
    const approvalCardA = h.db.show('p2b').nodes[0]!.approvalCardId
    const snapshots: RecoverySnapshot[] = [
      { runId: runA, planId: 'p2b', nodeId: 'n1', version: 1, state: 'ready', callId: 'call-a', sha256: outA.artifacts[0]!.sha256, ...(approvalCardA && { approvalCardId: approvalCardA }) },
      { runId: runB, planId: 'p2b', nodeId: 'n1', version: 2, state: 'running', callId: 'call-b' },
    ]
    const auditWithSnap = h.db.auditRecovery('p2b', 'n1', snapshots)
    const auditNoSnap = h.db.auditRecovery('p2b', 'n1')
    const recCard = h.db.show('p2b').cards.find(x => x.kind === 'recovery')!
    const applyFn: (id: string, reqId: string, req: Request, ctx?: { recoverySnapshots?: RecoverySnapshot[] }) => unknown =
      h.db.apply.bind(h.db)
    const approveWithSnapDigest = captureError(() =>
      // In before mode, Progress.apply only takes 3 args; in after mode, 4th arg passes trusted snapshots
      applyFn(
        'p2b',
        'approve-2b',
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
            evidenceDigest: auditWithSnap.evidence!.evidenceDigest,
          },
        },
        mode === 'after' ? { recoverySnapshots: snapshots } : undefined,
      ),
    )
    const replayOk = captureError(() => replay(h.db.events('p2b')).nodes[0]!.phase)
    results.issue2B_snapshotDigestConflict = {
      auditWithSnapOk: auditWithSnap.ok,
      auditWithSnapRequired: auditWithSnap.requiredRunIds,
      digestWithSnap: auditWithSnap.evidence?.evidenceDigest,
      digestNoSnap: auditNoSnap.evidence?.evidenceDigest,
      digestsEqualWithoutContext: auditWithSnap.evidence?.evidenceDigest === auditNoSnap.evidence?.evidenceDigest,
      approveWithSnapDigestOutcome: approveWithSnapDigest.ok ? 'APPROVED' : `REJECTED:${approveWithSnapDigest.code}`,
      replayAfterApprove: replayOk.ok ? `OK:${replayOk.value}` : `FAILED:${replayOk.code}`,
    }
    h.db.close()
  }

  // =========================================================================
  // #5: Waiting parallelism (reusable: undefined) + optionExclusive after reply + projection eta
  // =========================================================================
  {
    const h = openDb(':memory:')
    h.send('p5', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p5', [
          node('shared_yes', { purpose: 'material', reusable: true, policy: '探索', minutes: 2 }),
          node('material_unknown', { purpose: 'material', policy: '探索', minutes: 4 }),
          node('material_no', { purpose: 'material', reusable: false, policy: '探索', minutes: 3 }),
          node('opt_b_unknown_bind', { purpose: 'material', optionExclusive: true, policy: '探索', minutes: 2 }),
          node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
          node('write', { purpose: 'deliverable', dependsOn: ['shared_yes', 'decide'], minutes: 3 }),
        ]),
      },
    })
    h.confirm('p5')
    const dispatchableWhileWaiting = h.db.show('p5').dispatchable
    // Complete shared_yes; check ETA while still waiting (material_no has reusable:false)
    const rShared = h.send('p5', { actor: 'system', command: { type: 'dispatch', nodeId: 'shared_yes', revision: h.db.show('p5').revision } }).eventId
    h.send('p5', { actor: 'worker', command: { type: 'submit', nodeId: 'shared_yes', runId: rShared, result: mkResult('shared_yes') } })
    h.send('p5', { actor: 'system', command: { type: 'verify', nodeId: 'shared_yes', runId: rShared, ok: true, reason: '【模拟】通过' } })
    const etaAfterSharedDone = h.db.show('p5').eta
    // User picks A
    const c = h.db.show('p5').cards.find(x => x.kind === 'decision')!
    h.send('p5', { actor: 'user', command: { type: 'decide', cardId: c.id, version: c.version, approve: true, note: '选 A 省钱', questionVersion: 1, evidenceVersion: 'ev-1' } })
    const dispatchableAfterChoosingA = h.db.show('p5').dispatchable
    results.issue5_waitingAndOptionExclusive = {
      dispatchableWhileWaiting,
      materialUnknownDispatchedWhileWaiting: dispatchableWhileWaiting.includes('material_unknown'),
      etaAfterSharedDoneWithNonReusableMaterial: etaAfterSharedDone,
      dispatchableAfterChoosingA,
      unboundOptionExclusiveDispatchedAfterChoice: dispatchableAfterChoosingA.includes('opt_b_unknown_bind'),
    }
    h.db.close()
  }

  // =========================================================================
  // #6: Forged legacy-r2/r3 + mixed-purpose ambiguity + extractVerifiableHistory nodeId/pollution/latest redraft/correctDecision
  // =========================================================================
  {
    const h = openDb(':memory:')
    const forgeR2 = captureError(() =>
      h.send('p6-r2', {
        actor: 'chief',
        command: {
          type: 'create',
          plan: {
            id: 'p6-r2',
            ruleVersion: 'legacy-r2',
            mode: 'delivery',
            name: '【模拟】伪造 R2',
            goal: '【模拟】伪造',
            success: '【模拟】伪造',
            nodes: [node('n1', { purpose: 'deliverable' })],
          },
        },
      }),
    )
    const forgeR3 = captureError(() =>
      h.send('p6-r3', {
        actor: 'chief',
        command: {
          type: 'create',
          plan: {
            id: 'p6-r3',
            ruleVersion: 'legacy-r3',
            mode: 'delivery',
            name: '【模拟】伪造 R3',
            goal: '【模拟】伪造',
            success: '【模拟】伪造',
            nodes: [node('n1', { purpose: 'deliverable' })],
          },
        },
      }),
    )

    // 6B: mixed material + unlabeled feedback -> user
    h.send('p6-mix', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: {
          id: 'p6-mix',
          mode: 'delivery',
          name: '【模拟】混合用途旧库',
          goal: '【模拟】测试混合用途',
          success: '【模拟】核对',
          nodes: [
            node('n1', { purpose: 'material', policy: '探索' }),
            node('n2', { policy: '反馈', type: 'ai', capability: 'ai.compose' }),
            node('n3', { policy: '反馈', type: 'decision', capability: 'human.choose', choices: [], dependsOn: ['n1', 'n2'] }),
          ],
        },
      },
    })
    const cMix = h.db.show('p6-mix').cards.find(x => x.kind === 'plan')!
    h.send('p6-mix', { actor: 'user', command: { type: 'decide', cardId: cMix.id, version: cMix.version, approve: true } })
    for (const id of ['n1', 'n2']) {
      const r = h.send('p6-mix', { actor: 'system', command: { type: 'dispatch', nodeId: id, revision: h.db.show('p6-mix').revision } }).eventId
      h.send('p6-mix', { actor: 'worker', command: { type: 'submit', nodeId: id, runId: r, result: mkResult(id) } })
      h.send('p6-mix', { actor: 'system', command: { type: 'verify', nodeId: id, runId: r, ok: true, reason: '【模拟】ok' } })
    }
    h.send('p6-mix', { actor: 'user', command: { type: 'done', nodeId: 'n3', version: 1, note: '【模拟】核对' } })
    const mixInspect = inspectEvents(h.db.events('p6-mix'))

    // 6C: extractVerifiableHistory with redraft + decision + correctDecision + non-decision note approval
    h.send('p6-hist', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p6-hist', [
          node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
          node('write', { purpose: 'deliverable', dependsOn: ['decide'], minutes: 3 }),
        ], { goal: '【模拟】旧目标 v1', materials: [{ name: 'old.xlsx', source: 'v1' }] }),
      },
    })
    // Revise draft to v2 with new goal & material
    h.send('p6-hist', {
      actor: 'chief',
      command: {
        type: 'reviseDraft',
        baseDraftRevision: 1,
        plan: v1Plan('p6-hist', [
          node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
          node('write', { purpose: 'deliverable', dependsOn: ['decide'], minutes: 3 }),
        ], { goal: '【模拟】最新目标 v2', materials: [{ name: 'new.xlsx', source: 'v2' }] }),
      },
    })
    // Confirm plan (cardId = p6-hist:2) with a note!
    const planCard2 = h.db.show('p6-hist').cards.find(x => x.kind === 'plan')!
    h.send('p6-hist', {
      actor: 'user',
      command: {
        type: 'decide',
        cardId: planCard2.id,
        version: planCard2.version,
        approve: true,
        note: '同意启动计划（不应混入 decisions）',
      },
    })
    const decCard = h.db.show('p6-hist').cards.find(x => x.kind === 'decision')!
    h.send('p6-hist', {
      actor: 'user',
      command: {
        type: 'decide',
        cardId: decCard.id,
        version: decCard.version,
        approve: true,
        note: '选 A 省钱',
        questionVersion: 1,
        evidenceVersion: 'ev-1',
      },
    })
    h.send('p6-hist', {
      actor: 'user',
      command: {
        type: 'correctDecision',
        nodeId: 'decide',
        questionVersion: 1,
        evidenceVersion: 'ev-1',
        note: '纠正为 B 到账快',
      },
    })
    const hist = extractVerifiableHistory(h.db.events('p6-hist'), 'TEST_INSPECT')

    results.issue6_legacyVersionAndHistory = {
      forgeLegacyR2Outcome: forgeR2.ok ? 'ALLOWED_BUG' : `REJECTED:${forgeR2.code}`,
      forgeLegacyR3Outcome: forgeR3.ok ? 'ALLOWED_BUG' : `REJECTED:${forgeR3.code}`,
      mixedPurposeIsolated: !mixInspect.ok ? mixInspect.isolated.isolationReason : 'NOT_ISOLATED_BUG',
      extractedGoal: hist.goal,
      extractedMaterialNames: hist.materials.map(m => m.name),
      extractedDecisions: hist.decisions,
    }
    h.db.close()
  }

  // =========================================================================
  // #7B: budget-interrupted run A reconciled + verify(ok=false) -> rework B interrupted
  // =========================================================================
  {
    const h = openDb(':memory:')
    h.send('p7b', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p7b', [node('n1', { purpose: 'deliverable' })], { budget: { tokens: 100, activeMinutes: 1 } }),
      },
    })
    h.confirm('p7b')
    const runA = h.send('p7b', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: h.db.show('p7b').revision } }).eventId
    // Trip activeMinutes budget -> interrupts n1 with reason='budget'
    h.tick('p7b', 2)
    const budgetCard = h.db.show('p7b').cards.find(x => x.kind === 'budget')!
    h.send('p7b', {
      actor: 'user',
      command: { type: 'decide', cardId: budgetCard.id, version: budgetCard.version, approve: true, extend: { activeMinutes: 60 } },
    })
    const outA = mkResult('budget-A')
    h.send('p7b', { actor: 'system', command: { type: 'reconcile', nodeId: 'n1', runId: runA, version: 1, reason: '【模拟】预算中断后核回 A', result: outA } })
    h.send('p7b', { actor: 'system', command: { type: 'verify', nodeId: 'n1', runId: runA, ok: false, reason: '【模拟】检查未通过返工' } })
    const runB = h.send('p7b', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: h.db.show('p7b').revision } }).eventId
    h.send('p7b', { actor: 'system', command: { type: 'recover' } })
    const proof = extractReconciliationProof(h.db.events('p7b'), 'n1', 0)
    const audit = h.db.auditRecovery('p7b', 'n1')
    results.issue7B_budgetReconcile = {
      runAReason: h.db.show('p7b').nodes[0]!.runs[0]!.reason,
      proofExtracted: Boolean(proof),
      auditOk: audit.ok,
      auditFrozen: audit.frozen,
      auditCode: audit.code ?? null,
      requiredRunIds: audit.requiredRunIds,
    }
    h.db.close()
  }

  // =========================================================================
  // #8: withdrawDecision without decision, updateEvidence gap in waiting_human,
  //     stale v1 reply hitting v2 withdrawal, correctDecision version priority,
  //     conditional preference with zero matched candidates
  // =========================================================================
  {
    // 8A: withdrawDecision omitting decision when trade-off still exists
    const h8a = openDb(':memory:')
    h8a.send('p8a', {
      actor: 'chief',
      command: { type: 'create', plan: v1Plan('p8a', [node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }), node('write', { purpose: 'deliverable', dependsOn: ['decide'] })]) },
    })
    h8a.confirm('p8a')
    const c8a = h8a.db.show('p8a').cards.find(x => x.kind === 'decision')!
    const omitDecisionWithdraw = captureError(() =>
      h8a.send('p8a', {
        actor: 'system',
        command: {
          type: 'withdrawDecision',
          cardId: c8a.id,
          version: c8a.version,
          questionVersion: 1,
          evidenceVersion: 'ev-2',
          reason: '无收敛证据强行撤回',
          recommendation: 'A',
          basis: basisV1,
        },
      }),
    )
    h8a.db.close()

    // 8B: updateEvidence with gap in waiting_human + stale v1 reply after v2 withdrawal
    const h8b = openDb(':memory:')
    h8b.send('p8b', {
      actor: 'chief',
      command: { type: 'create', plan: v1Plan('p8b', [node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }), node('write', { purpose: 'deliverable', dependsOn: ['decide'] })]) },
    })
    h8b.confirm('p8b')
    const v1Card = h8b.db.show('p8b').cards.find(x => x.kind === 'decision')!
    // Update evidence with gap while waiting_human
    h8b.send('p8b', {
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
    const phaseAfterGapInWaitingHuman = h8b.db.show('p8b').nodes[0]!.phase
    const openCardsAfterGap = h8b.db.show('p8b').cards.filter(x => x.kind === 'decision').length
    h8b.db.close()

    // 8B2: v1 -> updateEvidence v2 -> withdraw v2 -> stale v1 answer arrives
    const h8b2 = openDb(':memory:')
    h8b2.send('p8b2', {
      actor: 'chief',
      command: { type: 'create', plan: v1Plan('p8b2', [node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }), node('write', { purpose: 'deliverable', dependsOn: ['decide'] })]) },
    })
    h8b2.confirm('p8b2')
    const origV1Card = h8b2.db.show('p8b2').cards.find(x => x.kind === 'decision')!
    h8b2.send('p8b2', {
      actor: 'system',
      command: { type: 'updateEvidence', nodeId: 'decide', decision: tradeoffSpec({ questionVersion: 2, evidenceVersion: 'ev-2' }) },
    })
    const v2Card = h8b2.db.show('p8b2').cards.find(x => x.kind === 'decision')!
    h8b2.send('p8b2', {
      actor: 'system',
      command: {
        type: 'withdrawDecision',
        cardId: v2Card.id,
        version: v2Card.version,
        questionVersion: 2,
        evidenceVersion: 'ev-3',
        reason: 'v2 证据收敛为 A',
        recommendation: 'A',
        recommendedOptionId: 'A',
        basis: dominantASpec('ev-3').basis,
        decision: dominantASpec('ev-3', { questionVersion: 2 }),
      },
    })
    const staleV1AfterV2Withdraw = captureError(() =>
      h8b2.send('p8b2', {
        actor: 'user',
        command: {
          type: 'decide',
          cardId: origV1Card.id,
          version: origV1Card.version,
          approve: true,
          note: '选 B 到账快',
          questionVersion: 1,
          evidenceVersion: 'ev-1',
        },
      }),
    )
    h8b2.db.close()

    // 8C: withdraw at ev-2, updateEvidence to ev-3 -> correctDecision with latest ev-3 vs stale ev-2
    const h8c = openDb(':memory:')
    h8c.send('p8c', {
      actor: 'chief',
      command: { type: 'create', plan: v1Plan('p8c', [node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }), node('write', { purpose: 'deliverable', dependsOn: ['decide'] })]) },
    })
    h8c.confirm('p8c')
    const c8c = h8c.db.show('p8c').cards.find(x => x.kind === 'decision')!
    h8c.send('p8c', {
      actor: 'system',
      command: {
        type: 'withdrawDecision',
        cardId: c8c.id,
        version: c8c.version,
        questionVersion: 1,
        evidenceVersion: 'ev-2',
        reason: '收敛为 A',
        recommendation: 'A',
        recommendedOptionId: 'A',
        basis: dominantASpec('ev-2').basis,
        decision: dominantASpec('ev-2'),
      },
    })
    h8c.send('p8c', { actor: 'system', command: { type: 'updateEvidence', nodeId: 'decide', decision: dominantASpec('ev-3') } })
    const correctWithStaleEv2 = captureError(() =>
      h8c.send('p8c', { actor: 'user', command: { type: 'correctDecision', nodeId: 'decide', questionVersion: 1, evidenceVersion: 'ev-2', note: '用旧 ev-2 纠正' } }),
    )
    const correctWithLatestEv3 = captureError(() =>
      h8c.send('p8c', { actor: 'user', command: { type: 'correctDecision', nodeId: 'decide', questionVersion: 1, evidenceVersion: 'ev-3', note: '用最新 ev-3 纠正为 B' } }),
    )
    h8c.db.close()

    // 8D: conditional preference when no option matches condition
    const condEval = evaluateDecision(
      {
        ...tradeoffSpec({ evidenceVersion: 'ev-slow' }),
        options: [
          { id: 'A', label: 'A 慢但便宜', note: 'A', preferenceDimension: 'cost', metrics: { fee: 100, arrivalDays: 3 }, ranks: { cost: 1, speed: 2 } },
          { id: 'B', label: 'B 慢且贵', note: 'B', preferenceDimension: 'speed', metrics: { fee: 300, arrivalDays: 4 }, ranks: { cost: 2, speed: 1 } },
        ],
      },
      [],
      [
        {
          id: 'pref-cond',
          dimension: 'cost',
          label: '只要 2 天内到账就选便宜的',
          source: 'user_decision',
          scope: 'plan',
          condition: { id: 'c-arr', field: 'arrivalDays', operator: 'lte', value: 2, label: '2 天内到账' },
        },
      ],
    )

    results.issue8_decisionWithdrawalAndEvidence = {
      withdrawWithoutDecisionOutcome: omitDecisionWithdraw.ok ? 'BYPASSED_WITHDRAWN' : `REJECTED:${omitDecisionWithdraw.code}`,
      phaseAfterGapInWaitingHuman,
      openCardsAfterGap,
      staleV1AfterV2WithdrawError: staleV1AfterV2Withdraw.ok ? 'ACCEPTED' : `${staleV1AfterV2Withdraw.code}:${staleV1AfterV2Withdraw.message}`,
      correctWithStaleEv2Outcome: correctWithStaleEv2.ok ? 'ACCEPTED_STALE_BUG' : `REJECTED:${correctWithStaleEv2.code}`,
      correctWithLatestEv3Outcome: correctWithLatestEv3.ok ? 'ACCEPTED_LATEST' : `REJECTED:${correctWithLatestEv3.code}`,
      conditionalPrefUnmatchedOutcome: condEval.outcome,
      conditionalPrefUnmatchedWinner: condEval.winnerOptionId ?? null,
    }
  }

  // =========================================================================
  // #12: budget.usd: null + validateDraft overriding unavailable/invalid/needs_revision
  // =========================================================================
  {
    const h = openDb(':memory:')
    const nullUsdCreate = captureError(() =>
      h.send('p12-budget', {
        actor: 'chief',
        command: {
          type: 'create',
          plan: v1Plan('p12-budget', [node('n1', { purpose: 'deliverable' })], {
            budget: { tokens: 20000, usd: null as unknown as number, activeMinutes: 60 },
          }),
        },
      }),
    )
    const statusChecks: Record<string, unknown> = {}
    for (const st of ['unavailable', 'invalid', 'needs_revision'] as const) {
      const pid = `p12-${st}`
      h.send(pid, {
        actor: 'chief',
        command: {
          type: 'create',
          plan: v1Plan(pid, [node('n1', { purpose: 'deliverable' })], {
            validation: {
              status: st as unknown as 'invalid',
              repairCount: 0,
              message: `【模拟】状态 ${st}`,
              canConfirm: false,
            },
          }),
        },
      })
      const v = h.db.show(pid)
      const conf = captureError(() => h.confirm(pid))
      statusChecks[st] = {
        resultingStatus: v.validation?.status,
        resultingCanConfirm: v.validation?.canConfirm,
        confirmOutcome: conf.ok ? 'CONFIRMED_BUG' : `REJECTED:${conf.code}`,
      }
    }
    results.issue12_budgetAndValidation = {
      nullUsdCreateOutcome: nullUsdCreate.ok ? 'ACCEPTED' : `REJECTED:${nullUsdCreate.code}`,
      nonConfirmableStatusChecks: statusChecks,
    }
    h.db.close()
  }

  // =========================================================================
  // #3 (Coop): Same evidenceVersion bumped questionVersion overwriting answered decision
  // =========================================================================
  {
    const h = openDb(':memory:')
    h.send('p3', {
      actor: 'chief',
      command: { type: 'create', plan: v1Plan('p3', [node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }), node('write', { purpose: 'deliverable', dependsOn: ['decide'] })]) },
    })
    h.confirm('p3')
    const c = h.db.show('p3').cards.find(x => x.kind === 'decision')!
    h.send('p3', { actor: 'user', command: { type: 'decide', cardId: c.id, version: c.version, approve: true, note: '选 B 到账快', questionVersion: 1, evidenceVersion: 'ev-1' } })
    const lateSameEv = captureError(() =>
      h.send('p3', {
        actor: 'system',
        command: {
          type: 'updateEvidence',
          nodeId: 'decide',
          decision: tradeoffSpec({ questionVersion: 2, evidenceVersion: 'ev-1' }),
        },
      }),
    )
    results.issue3Coop_staleSameEvOverwrite = {
      lateSameEvidenceVersionOutcome: lateSameEv.ok ? 'OVERWROTE_ANSWERED_BUG' : `REJECTED:${lateSameEv.code}`,
      nodePhaseAfter: h.db.show('p3').nodes[0]!.phase,
    }
    h.db.close()
  }

  const outPath = join(outDir, `${mode}-repro.json`)
  writeFileSync(outPath, JSON.stringify(results, null, 2) + '\n')
  console.log(`Saved ${mode} reproduction evidence to ${outPath}`)
  console.log(JSON.stringify(results, null, 2))
} finally {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
}
