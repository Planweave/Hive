/**
 * Hive v1 推进核心第 2 轮返工隔离复现与前后对照脚本（纯模拟数据，零用户真实数据）。
 * 覆盖：2-R1、5-R1/R2、6-R1/R2、8-R1..R4、12-R1 与 #1 契约边界（全流程跑到终态并统计调用次数）。
 * 用法：
 *   node <compiled>/test/rework2-repro.js before <output.json>
 *   node <compiled>/test/rework2-repro.js after  <output.json>
 */
import { createHash } from 'node:crypto'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  Progress,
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

const mode = process.argv[2] ?? 'after'
const outPath = process.argv[3]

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
    success: '【模拟】全部有效成品通过预览签收',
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

function openHost(file: string, requireRecoverySnapshots = false) {
  let seq = 0
  let minute = 0
  const db = new Progress(file, {
    workspaceId: 'sim-r2',
    deviceId: 'dev-r2',
    tools: [{ id: 'verify.review', tags: [] }],
    requireRecoverySnapshots,
    now: () => new Date(Date.UTC(2026, 11, 22, 10, minute++, 0)).toISOString(),
  })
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
    const version = db.show(planId).nodes.find(n => n.id === nodeId)!.version
    send(planId, {
      actor: 'worker',
      command: {
        type: 'submit',
        nodeId,
        runId,
        result: mkResult(`${nodeId}-v${version}`, body ?? `【模拟】${nodeId}-v${version}`, `sim/${nodeId}-v${version}.md`),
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
      command: {
        type: 'decide',
        cardId: c.id,
        version: c.version,
        approve: true,
        ...(c.manifest !== undefined && { previewed: c.manifest }),
      },
    })
  }
  return { db, send, confirm, runNode, signCard }
}

function attempt<T>(fn: () => T): { ok: true; value: T } | { ok: false; code: string } {
  try {
    return { ok: true, value: fn() }
  } catch (e: unknown) {
    const code =
      typeof e === 'object' && e !== null && 'code' in e && typeof e.code === 'string'
        ? e.code
        : e instanceof Error
          ? e.message
          : String(e)
    return { ok: false, code }
  }
}

const tempRoot = mkdtempSync(join(tmpdir(), 'hive-r2-repro-'))
const results: Record<string, unknown> = { mode, generatedAt: new Date().toISOString() }

try {
  // =========================================================================
  // 2-R1: snapshot version mismatch (occupied/retired/normal) + ghost snapshots + positive controls
  // =========================================================================
  {
    const h = openHost(':memory:', true)
    h.send('r2-1', { actor: 'chief', command: { type: 'create', plan: v1Plan('r2-1', [node('n1', { purpose: 'deliverable', minutes: 5 })]) } })
    h.confirm('r2-1')
    // Run 1 normal submit+verify ok=false (rework to v2)
    const run1 = h.send('r2-1', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: h.db.show('r2-1').revision } }).eventId
    h.send('r2-1', { actor: 'worker', command: { type: 'submit', nodeId: 'n1', runId: run1, result: mkResult('n1-v1') } })
    h.send('r2-1', { actor: 'system', command: { type: 'verify', nodeId: 'n1', runId: run1, ok: false, reason: '【模拟】格式需返工' } })
    // Run 2 (version 2) interrupted
    const run2 = h.send('r2-1', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: h.db.show('r2-1').revision } }).eventId
    h.send('r2-1', { actor: 'system', command: { type: 'recover' } })
    const card = h.db.show('r2-1').cards.find(c => c.kind === 'recovery')!

    const validSnaps: RecoverySnapshot[] = [
      { runId: run1, planId: 'r2-1', nodeId: 'n1', version: 1, state: 'ready', callId: 'call-1' },
      { runId: run2, planId: 'r2-1', nodeId: 'n1', version: 2, state: 'running', callId: 'call-2' },
    ]
    const validAudit = h.db.auditRecovery('r2-1', 'n1', validSnaps)

    // (a) Occupied snapshot version wrong (version=1 instead of 2)
    const badOccupiedVerSnaps: RecoverySnapshot[] = [
      { runId: run1, planId: 'r2-1', nodeId: 'n1', version: 1, state: 'ready', callId: 'call-1' },
      { runId: run2, planId: 'r2-1', nodeId: 'n1', version: 1, state: 'running', callId: 'call-2' },
    ]
    const auditBadOccupiedVer = h.db.auditRecovery('r2-1', 'n1', badOccupiedVerSnaps)
    const applyBadOccupiedVer = auditBadOccupiedVer.ok
      ? attempt(() =>
          h.send(
            'r2-1',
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
                evidenceDigest: auditBadOccupiedVer.evidence!.evidenceDigest,
              },
            },
            'bad-occ-ver',
            badOccupiedVerSnaps,
          ),
        )
      : { ok: false as const, code: `FROZEN:${auditBadOccupiedVer.code}` }

    // (b) Normal prior snapshot version wrong (version=99 instead of 1)
    const badPriorVerSnaps: RecoverySnapshot[] = [
      { runId: run1, planId: 'r2-1', nodeId: 'n1', version: 99, state: 'ready', callId: 'call-1' },
      { runId: run2, planId: 'r2-1', nodeId: 'n1', version: 2, state: 'running', callId: 'call-2' },
    ]
    const auditBadPriorVer = h.db.auditRecovery('r2-1', 'n1', badPriorVerSnaps)

    // (c1) Ghost running snapshot (unrecognized runId)
    const ghostRunningSnaps: RecoverySnapshot[] = [
      ...validSnaps,
      { runId: 'ghost-running-999', planId: 'r2-1', nodeId: 'n1', version: 2, state: 'running', callId: 'call-ghost' },
    ]
    const auditGhostRunning = h.db.auditRecovery('r2-1', 'n1', ghostRunningSnaps)
    const applyGhostRunning = auditGhostRunning.ok
      ? attempt(() =>
          h.send(
            'r2-1',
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
                evidenceDigest: auditGhostRunning.evidence!.evidenceDigest,
              },
            },
            'ghost-run-apply',
            ghostRunningSnaps,
          ),
        )
      : { ok: false as const, code: `FROZEN:${auditGhostRunning.code}` }

    // (c2) Ghost ready snapshot (unrecognized runId)
    const ghostReadySnaps: RecoverySnapshot[] = [
      ...validSnaps,
      { runId: 'ghost-ready-888', planId: 'r2-1', nodeId: 'n1', version: 1, state: 'ready', callId: 'call-ghost-ready' },
    ]
    const auditGhostReady = h.db.auditRecovery('r2-1', 'n1', ghostReadySnaps)

    // (d) Retired prefix snapshot version mismatch
    const hRet = openHost(':memory:', true)
    hRet.send('r2-ret', { actor: 'chief', command: { type: 'create', plan: v1Plan('r2-ret', [node('n1', { purpose: 'deliverable', minutes: 5 })]) } })
    hRet.confirm('r2-ret')
    const retRunA = hRet.send('r2-ret', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: hRet.db.show('r2-ret').revision } }).eventId
    hRet.send('r2-ret', { actor: 'system', command: { type: 'recover' } })
    const retSnapA: RecoverySnapshot = { runId: retRunA, planId: 'r2-ret', nodeId: 'n1', version: 1, state: 'running', callId: 'call-ret-a' }
    const retAudit1 = hRet.db.auditRecovery('r2-ret', 'n1', [retSnapA])
    const retCard1 = hRet.db.show('r2-ret').cards.find(c => c.kind === 'recovery')!
    hRet.send(
      'r2-ret',
      {
        actor: 'user',
        command: {
          type: 'decide',
          cardId: retCard1.id,
          version: retCard1.version,
          approve: true,
          confirmedStopped: true,
          oldRunId: retRunA,
          stoppedRunIds: [retRunA],
          evidenceDigest: retAudit1.evidence!.evidenceDigest,
        },
      },
      'ret-approve-1',
      [retSnapA],
    )
    const retRunB = hRet.send('r2-ret', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: hRet.db.show('r2-ret').revision } }).eventId
    hRet.send('r2-ret', { actor: 'system', command: { type: 'recover' } })
    const badRetiredVerSnaps: RecoverySnapshot[] = [
      { runId: retRunA, planId: 'r2-ret', nodeId: 'n1', version: 9, state: 'failed', callId: 'call-ret-a', retirement: { stoppedRunIds: [retRunA], nextRunId: retRunB, approvalCardId: retCard1.id } },
      { runId: retRunB, planId: 'r2-ret', nodeId: 'n1', version: 1, state: 'running', callId: 'call-ret-b' },
    ]
    const auditBadRetiredVer = hRet.db.auditRecovery('r2-ret', 'n1', badRetiredVerSnaps)
    hRet.db.close()

    // Approve with valid snapshots -> run to signed terminal stage
    h.send(
      'r2-1',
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
          evidenceDigest: validAudit.evidence!.evidenceDigest,
        },
      },
      'approve-valid-r2',
      validSnaps,
    )
    h.runNode('r2-1', 'n1')
    h.signCard('r2-1')
    const replayed = replay(h.db.events('r2-1'))

    results['2-R1'] = {
      validPositiveAuditOk: validAudit.ok,
      badOccupiedVersionAuditFrozen: auditBadOccupiedVer.frozen,
      badOccupiedVersionApplyResult: applyBadOccupiedVer.ok ? 'ACCEPTED_BUG' : applyBadOccupiedVer.code,
      badPriorVersionAuditFrozen: auditBadPriorVer.frozen,
      badRetiredVersionAuditFrozen: auditBadRetiredVer.frozen,
      ghostRunningAuditFrozen: auditGhostRunning.frozen,
      ghostRunningApplyResult: applyGhostRunning.ok ? 'ACCEPTED_BUG' : applyGhostRunning.code,
      ghostReadyAuditFrozen: auditGhostReady.frozen,
      validFlowTerminalStage: h.db.show('r2-1').stage,
      replayStage: replayed.stage,
      executionCount: h.db.show('r2-1').executionCount,
    }
    h.db.close()
  }

  // =========================================================================
  // 5-R1 & 5-R2: Unselected B + exclusive downstream + convergent join + ETA + signoff + auth separation + denyToolTags
  // =========================================================================
  {
    const dbFile = join(tempRoot, 'p5.db')
    const h = openHost(dbFile)
    h.send('p5-e2e', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan(
          'p5-e2e',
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
              minutes: 10,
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
    h.confirm('p5-e2e')
    // Complete and sign shared_deliv while waiting on decision
    h.runNode('p5-e2e', 'shared_deliv')
    h.signCard('p5-e2e')
    const decCard = h.db.show('p5-e2e').cards.find(c => c.kind === 'decision')!
    h.send('p5-e2e', {
      actor: 'user',
      command: {
        type: 'decide',
        cardId: decCard.id,
        version: decCard.version,
        approve: true,
        note: '每月省 200 元',
        questionVersion: 1,
        evidenceVersion: 'ev-1',
      },
    })
    const etaAfterPickA = h.db.show('p5-e2e').eta
    const riskAfterPickA = h.db.show('p5-e2e').deadlineAtRisk
    h.runNode('p5-e2e', 'opt_a')
    const finalReadyRes = attempt(() => h.runNode('p5-e2e', 'final_write'))
    const finalSignoffCard = h.db.show('p5-e2e').cards.find(c => c.kind === 'signoff')
    let terminalStageA = h.db.show('p5-e2e').stage
    if (finalSignoffCard) {
      h.signCard('p5-e2e', finalSignoffCard.id)
      terminalStageA = h.db.show('p5-e2e').stage
    }
    h.db.close()

    // 5-R2(a): allowExternalActions=true, allowPurchase=false must block purchase node
    const hAuth = openHost(':memory:')
    hAuth.send('p5-auth', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan(
          'p5-auth',
          [
            node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
            node('opt_a_purchase', {
              purpose: 'deliverable',
              dependsOn: ['decide'],
              optionExclusive: true,
              exclusiveForOptionId: 'A',
              exclusiveDecisionNodeId: 'decide',
              requiresExplicitAuthorization: true,
              title: '【模拟】购买 A 报告',
              minutes: 3,
            }),
            node('opt_b_outreach', {
              purpose: 'deliverable',
              dependsOn: ['decide'],
              optionExclusive: true,
              exclusiveForOptionId: 'B',
              exclusiveDecisionNodeId: 'decide',
              requiresExplicitAuthorization: true,
              title: '【模拟】外联发送 B 申请',
              minutes: 3,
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
    hAuth.confirm('p5-auth')
    const dcA = hAuth.db.show('p5-auth').cards.find(c => c.kind === 'decision')!
    hAuth.send('p5-auth', {
      actor: 'user',
      command: { type: 'decide', cardId: dcA.id, version: dcA.version, approve: true, note: '每月省 200 元', questionVersion: 1, evidenceVersion: 'ev-1' },
    })
    const purchaseAllowedWhenOnlyExternal = hAuth.db.show('p5-auth').dispatchable.includes('opt_a_purchase')
    const stageWhilePurchaseAwaitingAuth = hAuth.db.show('p5-auth').stage

    // 5-R2(b): authorization.denyToolTags=['external_write'] + allowExternalActions=true conflict
    const authDenyConflict = attempt(() =>
      normalizeAuthorization({
        capabilities: ['ai.compose'],
        denyToolTags: ['external_write'],
        scope: 'simulation',
        allowExternalActions: true,
      }),
    )

    // 5-R2(c): exclusiveForOptionId without optionExclusive=true treated as reusable in projection
    const hProj = openHost(':memory:')
    const projCreate = attempt(() =>
      hProj.send('p5-proj', {
        actor: 'chief',
        command: {
          type: 'create',
          plan: v1Plan('p5-proj', [
            node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
            node('opt_a_only_id', {
              purpose: 'material',
              reusable: true,
              exclusiveForOptionId: 'A',
              policy: '探索',
              minutes: 2,
            }),
            node('write', { purpose: 'deliverable', dependsOn: ['decide'], minutes: 3 }),
          ]),
        },
      }),
    )
    let projEtaWhenWaiting: string | undefined
    if (projCreate.ok) {
      hProj.confirm('p5-proj')
      projEtaWhenWaiting = hProj.db.show('p5-proj').eta
    }
    hAuth.db.close()
    hProj.db.close()

    results['5-R1_and_5-R2'] = {
      etaAfterPickA,
      riskAfterPickA,
      convergentFinalWriteRan: finalReadyRes.ok,
      convergentFinalWriteError: finalReadyRes.ok ? null : finalReadyRes.code,
      hasFinalSignoffCard: Boolean(finalSignoffCard),
      terminalStageA,
      purchaseAllowedWhenOnlyExternal,
      stageWhilePurchaseAwaitingAuth,
      authDenyExternalWriteConflict: authDenyConflict.ok ? 'ALLOWED_BUG' : `REJECTED:${authDenyConflict.code}`,
      reusablePlusExclusiveIdConflict: projCreate.ok ? `ALLOWED_ETA:${projEtaWhenWaiting}` : `REJECTED:${projCreate.code}`,
    }
  }

  // =========================================================================
  // 6-R1 & 6-R2: redraft old-graph leak + inheritedApproval:false + partial explicit signoff divergence
  // =========================================================================
  {
    const h = openHost(':memory:')
    // 6-R1: round 1 has decision + verified artifact, then redraft removes old nodes, then round 2 runs
    h.send('p6-redraft', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p6-redraft', [
          node('old_dec', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
          node('old_art', { purpose: 'material', dependsOn: ['old_dec'], policy: '探索' }),
        ], { mode: 'delivery', goal: '【模拟】旧图目标', materials: [{ name: 'old-mat.pdf', source: 'r1' }] }),
      },
    })
    // Confirm is blocked on delivery with 0 deliverables -> let's use R2/delivery with explicit reject plan to trigger redraft,
    // OR delivery plan without deliverable -> redraft!
    const hR = openHost(':memory:')
    hR.send('p6-rd', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: {
          id: 'p6-rd',
          mode: 'delivery',
          name: '【模拟】跨重拟历史',
          goal: '【模拟】第一轮旧图目标',
          success: '【模拟】签收',
          materials: [{ id: 'm-old', name: 'old-mat.pdf', source: 'r1' }],
          nodes: [
            node('old_dec', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
            node('old_art', { purpose: 'material', dependsOn: ['old_dec'], policy: '探索' }),
          ],
        },
      },
    })
    const c1 = hR.db.show('p6-rd').cards.find(x => x.kind === 'plan')!
    hR.send('p6-rd', { actor: 'user', command: { type: 'decide', cardId: c1.id, version: c1.version, approve: true } })
    const oldDecCard = hR.db.show('p6-rd').cards.find(x => x.kind === 'decision')!
    hR.send('p6-rd', {
      actor: 'user',
      command: { type: 'decide', cardId: oldDecCard.id, version: oldDecCard.version, approve: true, note: '每月省 200 元', questionVersion: 1, evidenceVersion: 'ev-1' },
    })
    hR.runNode('p6-rd', 'old_art')
    // Delivery with 0 deliverables -> enters stage='redraft'! Now redraft with brand new graph
    hR.send('p6-rd', {
      actor: 'chief',
      command: {
        type: 'redraft',
        plan: v1Plan('p6-rd', [
          node('new_dec', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
          node('new_write', { purpose: 'deliverable', dependsOn: ['new_dec'] }),
        ], { goal: '【模拟】第二轮新图目标', materials: [{ id: 'm-new', name: 'new-mat.pdf', source: 'r2' }] }),
      },
    })
    hR.confirm('p6-rd')
    const newDecCard = hR.db.show('p6-rd').cards.find(x => x.kind === 'decision')!
    hR.send('p6-rd', {
      actor: 'user',
      command: { type: 'decide', cardId: newDecCard.id, version: newDecCard.version, approve: true, note: '提前一天到账', questionVersion: 1, evidenceVersion: 'ev-1' },
    })
    hR.runNode('p6-rd', 'new_write')

    const extracted = extractVerifiableHistory(hR.db.events('p6-rd'), 'CHECK_6R1')
    const seedRes = copyReplanSeed(hR.db.events('p6-rd'), 'new-draft-6r1')

    // 6-R2: unversioned legacy DB with partial explicit signoff on A + unlabeled feedback B -> user u
    h.send('p6-part', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: {
          id: 'p6-part',
          mode: 'delivery',
          name: '【模拟】部分显式签收后分歧',
          goal: '【模拟】核验部分显式签收后无用途旁支分歧',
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
    const cp = h.db.show('p6-part').cards.find(x => x.kind === 'plan')!
    h.send('p6-part', { actor: 'user', command: { type: 'decide', cardId: cp.id, version: cp.version, approve: true } })
    h.runNode('p6-part', 'a')
    h.signCard('p6-part') // explicit intermediate signoff on a -> state.signed.length === 1
    h.runNode('p6-part', 'b')
    h.send('p6-part', { actor: 'user', command: { type: 'done', nodeId: 'u', version: 1, note: '【模拟】已阅' } })
    const partInspect = inspectEvents(h.db.events('p6-part'))

    // Verify r2-mixed.db still NOT isolated
    const fixDir = join(process.cwd(), 'packages/core/test/fixtures/history')
    const r2MixedCopy = join(tempRoot, 'r2-mixed.db')
    copyFileSync(join(fixDir, 'r2-mixed.db'), r2MixedCopy)
    const r2Db = new Progress(r2MixedCopy, { workspaceId: 'offline', deviceId: 'test', tools: [{ id: 'verify.review', tags: [] }] })
    const r2MixedInspect = r2Db.inspect('p')
    r2Db.close()

    results['6-R1_and_6-R2'] = {
      extractedMaterials: extracted.materials.map(m => m.name),
      extractedDecisions: extracted.decisions,
      hasPriorRoundsTrace: 'priorRounds' in extracted && Array.isArray(extracted.priorRounds) && extracted.priorRounds.length > 0,
      seedMaterials: seedRes.ok ? seedRes.seed.materials.map(m => m.name) : null,
      seedDecisions: seedRes.ok ? seedRes.seed.fromSummary.decisions : null,
      seedInheritedApproval: seedRes.ok ? seedRes.seed.fromSummary.inheritedApproval : null,
      partialExplicitSignoffIsolated: !partInspect.ok ? partInspect.isolated.isolationReason : 'NOT_ISOLATED_BUG',
      r2MixedStillOk: r2MixedInspect.ok,
    }
    h.db.close()
    hR.db.close()
  }

  // =========================================================================
  // 8-R1, 8-R2, 8-R3, 8-R4
  // =========================================================================
  {
    // 8-R1: decide A (cost) -> correctDecision B (speed) -> updateEvidence(ev-2) keeps B!
    //       Then correctDecision conditional (days<=1) -> updateEvidence(ev-3, no option days<=1) -> asks!
    const h1 = openHost(':memory:')
    h1.send('p8-1', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p8-1', [
          node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
          node('write', { purpose: 'deliverable', dependsOn: ['decide'], minutes: 3 }),
        ]),
      },
    })
    h1.confirm('p8-1')
    const dc1 = h1.db.show('p8-1').cards.find(x => x.kind === 'decision')!
    h1.send('p8-1', {
      actor: 'user',
      command: { type: 'decide', cardId: dc1.id, version: dc1.version, approve: true, note: '每月省 200 元', questionVersion: 1, evidenceVersion: 'ev-1' },
    })
    h1.send('p8-1', {
      actor: 'user',
      command: { type: 'correctDecision', nodeId: 'decide', questionVersion: 1, evidenceVersion: 'ev-1', note: '提前一天到账' },
    })
    h1.runNode('p8-1', 'write')
    // New evidence ev-2 with same trade-off (A cost, B speed)
    h1.send('p8-1', {
      actor: 'system',
      command: { type: 'updateEvidence', nodeId: 'decide', decision: tradeoffSpec({ evidenceVersion: 'ev-2' }) },
    })
    const winnerAfterEv2 = h1.db.show('p8-1').nodes.find(n => n.id === 'decide')!.decisionRecord?.selectedOptionId
    const writePhaseAfterEv2 = h1.db.show('p8-1').nodes.find(n => n.id === 'write')!.phase
    const prefCountHistory = h1.db.show('p8-1').preferences?.length ?? 0

    // Conditional correction then unmatched evidence -> must ask!
    const vBeforeCond = h1.db.show('p8-1').nodes.find(n => n.id === 'decide')!
    const condCorr = attempt(() =>
      h1.send('p8-1', {
        actor: 'user',
        command: {
          type: 'correctDecision',
          nodeId: 'decide',
          questionVersion: vBeforeCond.decision!.questionVersion,
          evidenceVersion: vBeforeCond.decision!.evidenceVersion,
          note: '只要次日内到账就选便宜的',
          condition: { id: 'c-fast', field: 'days', operator: 'lte', value: 1, label: '次日内到账' },
        },
      }),
    )
    if (condCorr.ok) {
      h1.send('p8-1', {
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
    }
    const phaseAfterUnmatchedCond = h1.db.show('p8-1').nodes.find(n => n.id === 'decide')!.phase

    // 8-R2: done -> gap -> CAS restore with expectedPhase:'waiting_external', expectedEvidenceVersion:'ev-gap'
    const h2 = openHost(':memory:')
    h2.send('p8-2', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p8-2', [
          node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
          node('write', { purpose: 'deliverable', dependsOn: ['decide'], minutes: 3 }),
        ]),
      },
    })
    h2.confirm('p8-2')
    const dc2 = h2.db.show('p8-2').cards.find(x => x.kind === 'decision')!
    h2.send('p8-2', {
      actor: 'user',
      command: { type: 'decide', cardId: dc2.id, version: dc2.version, approve: true, note: '每月省 200 元', questionVersion: 1, evidenceVersion: 'ev-1' },
    })
    h2.send('p8-2', {
      actor: 'system',
      command: {
        type: 'updateEvidence',
        nodeId: 'decide',
        decision: tradeoffSpec({ evidenceVersion: 'ev-gap', basis: { ...basisV1, gap: '缺少新费率' } }),
      },
    })
    const casRestore = attempt(() =>
      h2.send('p8-2', {
        actor: 'system',
        command: {
          type: 'updateEvidence',
          nodeId: 'decide',
          expectedPhase: 'waiting_external',
          expectedEvidenceVersion: 'ev-gap',
          decision: dominantASpec('ev-2'),
        },
      }),
    )

    // 8-R3: (a) omit recommendedOptionId on withdrawDecision -> winner backfilled;
    //       (b) pure ranks omission; (c) basis mismatch; (d) same evidenceVersion
    const h3a = openHost(':memory:')
    h3a.send('p8-3a', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p8-3a', [
          node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
          node('opt_a', { purpose: 'deliverable', dependsOn: ['decide'], optionExclusive: true, exclusiveForOptionId: 'A', exclusiveDecisionNodeId: 'decide' }),
        ]),
      },
    })
    h3a.confirm('p8-3a')
    const c3a = h3a.db.show('p8-3a').cards.find(x => x.kind === 'decision')!
    const dom2 = dominantASpec('ev-2')
    h3a.send('p8-3a', {
      actor: 'system',
      command: {
        type: 'withdrawDecision',
        cardId: c3a.id,
        version: c3a.version,
        questionVersion: 1,
        evidenceVersion: 'ev-2',
        reason: '收敛到 A',
        recommendation: '推荐 A',
        // recommendedOptionId intentionally omitted!
        basis: dom2.basis,
        decision: dom2,
      },
    })
    const optADispatchableAfterOmitRec = h3a.db.show('p8-3a').dispatchable.includes('opt_a')
    const backfilledRecId = h3a.db.show('p8-3a').nodes.find(n => n.id === 'decide')!.decisionRecord?.recommendedOptionId

    const h3b = openHost(':memory:')
    const { profiles: _omitP1, ...pureRanksBase } = tradeoffSpec()
    const pureRanksSpec: DecisionSpec = pureRanksBase // ONLY options[].ranks declares cost & speed!
    h3b.send('p8-3b', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p8-3b', [
          node('decide', { kind: 'decision', policy: '反馈', decision: pureRanksSpec }),
          node('write', { purpose: 'deliverable', dependsOn: ['decide'] }),
        ]),
      },
    })
    h3b.confirm('p8-3b')
    const c3b = h3b.db.show('p8-3b').cards.find(x => x.kind === 'decision')!
    const { profiles: _omitP2, ...domBase } = dominantASpec('ev-2')
    const droppedRankSpec: DecisionSpec = {
      ...domBase,
      options: [
        { id: 'A', label: '每月省 200 元', note: '每月省 200 元', ranks: { cost: 1 } },
        { id: 'B', label: '提前一天到账', note: '提前一天到账', ranks: { cost: 2 } },
      ],
    }
    const pureRanksOmitRes = attempt(() =>
      h3b.send('p8-3b', {
        actor: 'system',
        command: {
          type: 'withdrawDecision',
          cardId: c3b.id,
          version: c3b.version,
          questionVersion: 1,
          evidenceVersion: 'ev-2',
          reason: '隐去 speed 维度',
          recommendation: 'A',
          basis: droppedRankSpec.basis,
          decision: droppedRankSpec,
        },
      }),
    )

    // 8-R3(c): basis mismatch & same evidenceVersion
    const h3c = openHost(':memory:')
    h3c.send('p8-3c', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p8-3c', [
          node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
          node('write', { purpose: 'deliverable', dependsOn: ['decide'] }),
        ]),
      },
    })
    h3c.confirm('p8-3c')
    const c3c = h3c.db.show('p8-3c').cards.find(x => x.kind === 'decision')!
    const basisMismatchRes = attempt(() =>
      h3c.send('p8-3c', {
        actor: 'system',
        command: {
          type: 'withdrawDecision',
          cardId: c3c.id,
          version: c3c.version,
          questionVersion: 1,
          evidenceVersion: 'ev-2',
          reason: '依据篡改',
          recommendation: 'A',
          basis: { ...basisV1, summary: '【模拟】与 decision.basis 不一致的摘要' },
          decision: dominantASpec('ev-2'),
        },
      }),
    )
    const h3d = openHost(':memory:')
    h3d.send('p8-3d', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p8-3d', [
          node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
          node('write', { purpose: 'deliverable', dependsOn: ['decide'] }),
        ]),
      },
    })
    h3d.confirm('p8-3d')
    const c3d = h3d.db.show('p8-3d').cards.find(x => x.kind === 'decision')!
    const sameEvWithdrawRes = attempt(() =>
      h3d.send('p8-3d', {
        actor: 'system',
        command: {
          type: 'withdrawDecision',
          cardId: c3d.id,
          version: c3d.version,
          questionVersion: 1,
          evidenceVersion: 'ev-1', // same as open card!
          reason: '同证据版本强行撤回',
          recommendation: 'A',
          basis: dominantASpec('ev-1').basis,
          decision: dominantASpec('ev-1'),
        },
      }),
    )

    // 8-R3(e): contradictory profiles vs ranks (profiles claims speed->A while ranks.speed has B=1, A=2)
    const h3e = openHost(':memory:')
    h3e.send('p8-3e', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p8-3e', [
          node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
          node('write', { purpose: 'deliverable', dependsOn: ['decide'] }),
        ]),
      },
    })
    h3e.confirm('p8-3e')
    const c3e = h3e.db.show('p8-3e').cards.find(x => x.kind === 'decision')!
    const contradictorySpec: DecisionSpec = {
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
    const contradictoryWithdrawRes = attempt(() =>
      h3e.send('p8-3e', {
        actor: 'system',
        command: {
          type: 'withdrawDecision',
          cardId: c3e.id,
          version: c3e.version,
          questionVersion: 1,
          evidenceVersion: 'ev-2',
          reason: 'profiles 与 ranks 矛盾仍强行撤回',
          recommendation: 'A',
          recommendedOptionId: 'A',
          basis: contradictorySpec.basis,
          decision: contradictorySpec,
        },
      }),
    )
    h3e.db.close()

    // 8-R4: done same-winner updateEvidence(qv=2, ev-2) -> view qv vs decisionRecord qv -> correctDecision
    const h4 = openHost(':memory:')
    h4.send('p8-4', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p8-4', [
          node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffSpec() }),
          node('write', { purpose: 'deliverable', dependsOn: ['decide'] }),
        ]),
      },
    })
    h4.confirm('p8-4')
    const c4 = h4.db.show('p8-4').cards.find(x => x.kind === 'decision')!
    h4.send('p8-4', {
      actor: 'user',
      command: { type: 'decide', cardId: c4.id, version: c4.version, approve: true, note: '每月省 200 元', questionVersion: 1, evidenceVersion: 'ev-1' },
    })
    h4.send('p8-4', {
      actor: 'system',
      command: { type: 'updateEvidence', nodeId: 'decide', decision: dominantASpec('ev-2', { questionVersion: 2 }) },
    })
    const d4 = h4.db.show('p8-4').nodes.find(n => n.id === 'decide')!
    const corrWithViewVer = attempt(() =>
      h4.send('p8-4', {
        actor: 'user',
        command: {
          type: 'correctDecision',
          nodeId: 'decide',
          questionVersion: d4.decision!.questionVersion,
          evidenceVersion: d4.decision!.evidenceVersion,
          note: '提前一天到账',
        },
      }),
    )

    results['8-R1_to_8-R4'] = {
      '8-R1_winnerAfterEv2': winnerAfterEv2,
      '8-R1_writePhaseAfterEv2': writePhaseAfterEv2,
      '8-R1_prefCountHistory': prefCountHistory,
      '8-R1_phaseAfterUnmatchedCond': phaseAfterUnmatchedCond,
      '8-R2_casRestoreFromDoneGap': casRestore.ok ? 'OK' : `FAILED:${casRestore.code}`,
      '8-R3_backfilledRecId': backfilledRecId ?? null,
      '8-R3_optADispatchableAfterOmitRec': optADispatchableAfterOmitRec,
      '8-R3_pureRanksOmitResult': pureRanksOmitRes.ok ? 'ALLOWED_BUG' : `REJECTED:${pureRanksOmitRes.code}`,
      '8-R3_basisMismatchResult': basisMismatchRes.ok ? 'ALLOWED_BUG' : `REJECTED:${basisMismatchRes.code}`,
      '8-R3_sameEvWithdrawResult': sameEvWithdrawRes.ok ? 'ALLOWED_BUG' : `REJECTED:${sameEvWithdrawRes.code}`,
      '8-R3_contradictoryProfilesRanksResult': contradictoryWithdrawRes.ok ? 'ALLOWED_BUG' : `REJECTED:${contradictoryWithdrawRes.code}`,
      '8-R4_viewDecisionQV': d4.decision?.questionVersion,
      '8-R4_recordQV': d4.decisionRecord?.questionVersion,
      '8-R4_correctWithViewVersion': corrWithViewVer.ok ? 'OK' : `FAILED:${corrWithViewVer.code}`,
    }
    h1.db.close()
    h2.db.close()
    h3a.db.close()
    h3b.db.close()
    h3c.db.close()
    h3d.db.close()
    h4.db.close()
  }

  // =========================================================================
  // 12-R1 & #1 Contract: unavailable+missing purpose launder + deliverables mismatch + reviseDraft retention
  // =========================================================================
  {
    const h = openHost(':memory:')
    h.send('p12-unavail', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p12-unavail', [node('n1')], {
          validation: {
            status: 'unavailable',
            repairCount: 0,
            message: '计划已保留，暂时没能核对交付内容',
            canConfirm: false,
          },
        }),
      },
    })
    const statusAfterCreate = h.db.show('p12-unavail').validation?.status
    const repairAttempt = attempt(() =>
      h.send('p12-unavail', {
        actor: 'chief',
        command: {
          type: 'repairDraft',
          baseDraftRevision: 1,
          patches: [{ nodeId: 'n1', purpose: 'deliverable' }],
        },
      }),
    )
    const canConfirmAfterRepair = h.db.show('p12-unavail').validation?.canConfirm

    // Planner repaired status preserved
    h.send('p12-repaired', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p12-repaired', [node('n1', { purpose: 'deliverable' })], {
          validation: {
            status: 'repaired',
            repairCount: 1,
            message: '已自动补齐用途并校验通过',
            canConfirm: true,
          },
        }),
      },
    })
    const repairedStatusPreserved = h.db.show('p12-repaired').validation?.status

    // Deliverables mismatch on create
    const delivMismatch = attempt(() =>
      h.send('p12-deliv', {
        actor: 'chief',
        command: {
          type: 'create',
          plan: v1Plan('p12-deliv', [node('n1', { purpose: 'material' }), node('n2', { purpose: 'deliverable' })], {
            deliverables: [{ nodeId: 'n1', title: '【模拟】n1', purpose: 'deliverable', kind: 'ai' }],
          }),
        },
      }),
    )

    // reviseDraft retains omitted authorization, fromPlanId/fromSummary, hardConstraints, unchanged budget dims
    h.send('p12-rev', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p12-rev', [node('n1', { purpose: 'deliverable' })], {
          origin: 'replan',
          fromPlanId: 'orig-plan',
          fromRevision: 3,
          fromSummary: {
            goal: '【模拟】原目标',
            materials: [{ id: 'm1', name: '报价.xlsx', sha256: sha('q1'), source: 'verified_run:n0', verified: true }],
            decisions: [{ nodeId: 'd1', answer: 'A', status: 'needs_review' }],
            inheritedApproval: false,
          },
          materials: [{ id: 'm1', name: '报价.xlsx', sha256: sha('q1'), source: 'verified_run:n0', verified: true }],
          hardConstraints: [{ id: 'hc1', field: 'days', operator: 'lte', value: 2, label: '两天内' }],
          deadline: '2026-12-28',
          budget: { tokens: 20000, usd: null, activeMinutes: 60 },
        }),
      },
    })
    h.send('p12-rev', {
      actor: 'chief',
      command: {
        type: 'reviseDraft',
        baseDraftRevision: 1,
        plan: {
          id: 'p12-rev',
          name: '【模拟】p12-rev 修改版',
          goal: '【模拟】修改后目标',
          success: '【模拟】签收',
          budget: { tokens: 30000 }, // only change tokens, leave activeMinutes untouched!
          nodes: [node('n1', { purpose: 'deliverable' }), node('n2', { purpose: 'deliverable', dependsOn: ['n1'] })],
        },
      },
    })
    const revised = h.db.show('p12-rev')

    results['12-R1_and_contract'] = {
      unavailablePlusMissingStatus: statusAfterCreate,
      unavailableRepairResult: repairAttempt.ok ? 'LAUNDERED_BUG' : `REJECTED:${repairAttempt.code}`,
      canConfirmAfterRepair,
      repairedStatusPreserved,
      deliverablesMismatchAtCreate: delivMismatch.ok ? 'IGNORED_BUG' : `REJECTED:${delivMismatch.code}`,
      reviseRetainedAuth: Boolean(revised.authorization),
      reviseRetainedDenyTags: revised.denyToolTags,
      reviseRetainedFromPlanId: revised.fromPlanId ?? null,
      reviseRetainedFromSummaryDecisions: revised.fromSummary?.decisions?.length ?? 0,
      reviseRetainedHardConstraints: revised.hardConstraints?.length ?? 0,
      reviseRetainedMaterialsCount: revised.materials?.length ?? 0,
      reviseBudgetAfterPartialUpdate: revised.budget,
      reviseRetainedDeadline: revised.deadline ?? null,
    }
    h.db.close()
  }

  const output = JSON.stringify(results, null, 2)
  if (outPath) {
    writeFileSync(outPath, output + '\n')
    console.log(`Wrote ${outPath}`)
  } else {
    console.log(output)
  }
} finally {
  rmSync(tempRoot, { recursive: true, force: true })
}
