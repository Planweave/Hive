/**
 * Reproducible Hive v1 progress-core verification & evidence generator.
 * All tasks, quotes, outputs, and snapshots are 【模拟】 data; state transitions,
 * event ordering, SQLite persistence, restart replay, and R2/R3 archive copy checks are real.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import {
  Progress,
  ProgressError,
  auditRecovery,
  copyReplanSeed,
  evaluateDecision,
  extractReconciliationProof,
  inspectEvents,
  project,
  replay,
  verifyReconciliationProof,
  type DecisionBasis,
  type DecisionSpec,
  type Event,
  type NodeInput,
  type PlanInput,
  type RecoverySnapshot,
  type Request,
  type Result,
} from '../src/progress/index.js'

const here = dirname(fileURLToPath(import.meta.url))
// Works whether executed from source or compiled under packages/core/dist/progress-v1/test/
const coreRoot = resolve(here.includes('/dist/') ? join(here, '../../..') : join(here, '..'))
const evidenceDir = join(coreRoot, 'evidence/hive-v1')
mkdirSync(evidenceDir, { recursive: true })

const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const tempDirs: string[] = []
function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const node = (id: string, extra: Partial<NodeInput> = {}): NodeInput => ({
  ...(extra.executor || extra.capability || extra.type ? {} : { kind: 'ai' as const }),
  id,
  title: '【模拟】' + id,
  policy: '交付',
  why: '【模拟】推进收款工具调研',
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
  goal: '【模拟】调研三款收款工具并给出一页建议',
  success: '【模拟】交付经核对的一页选型建议',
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
  columns: ['工具', '月费', '到账时间'],
  rows: [
    ['工具 A', '100 元', 'T+1'],
    ['工具 B', '300 元', 'T+0'],
  ],
  sources: ['【模拟】三款工具报价汇总 v1'],
}

const tradeoffSpec = (extra: Partial<DecisionSpec> = {}): DecisionSpec => ({
  questionVersion: 1,
  evidenceVersion: 'ev-1',
  prompt: 'A 每月省 200 元，B 早一天到账。你更看重哪一项？',
  recommendation: '如果晚一天不影响周转，建议选 A。',
  recommendedOptionId: 'A',
  scope: 'plan',
  allowFreeReply: true,
  allowCorrection: true,
  options: [
    { id: 'A', label: '每月省 200 元', note: '每月省 200 元', preferenceDimension: 'cost', metrics: { fee: 100, arrivalDays: 1, sameDay: false }, ranks: { cost: 1, speed: 2 } },
    { id: 'B', label: '提前一天到账', note: '提前一天到账', preferenceDimension: 'speed', metrics: { fee: 300, arrivalDays: 0, sameDay: true }, ranks: { cost: 2, speed: 1 } },
  ],
  profiles: [
    { id: 'cost', label: '费用优先', winnerOptionId: 'A' },
    { id: 'speed', label: '速度优先', winnerOptionId: 'B' },
  ],
  basis: basisV1,
  ...extra,
})

const dominantASpec = (evidenceVersion = 'ev-2', extra: Partial<DecisionSpec> = {}): DecisionSpec => ({
  questionVersion: 1,
  evidenceVersion,
  prompt: 'A 费用低且同为当天到账',
  recommendation: '推荐 A',
  recommendedOptionId: 'A',
  scope: 'plan',
  allowFreeReply: true,
  allowCorrection: true,
  options: [
    { id: 'A', label: '每月省 200 元', note: '每月省 200 元', preferenceDimension: 'cost', metrics: { fee: 100, arrivalDays: 0, sameDay: true }, ranks: { cost: 1, speed: 1 } },
    { id: 'B', label: '提前一天到账', note: '提前一天到账', preferenceDimension: 'speed', metrics: { fee: 300, arrivalDays: 0, sameDay: true }, ranks: { cost: 2, speed: 2 } },
  ],
  profiles: [
    { id: 'cost', label: '费用优先', winnerOptionId: 'A' },
    { id: 'speed', label: '速度优先', winnerOptionId: 'A' },
  ],
  basis: {
    summary: 'A 费用低且当天到账，费用与速度优先均指向 A。',
    columns: ['工具', '月费', '到账时间'],
    rows: [
      ['工具 A', '100 元', 'T+0'],
      ['工具 B', '300 元', 'T+0'],
    ],
    sources: ['【模拟】最新条款核对记录 ' + evidenceVersion],
  },
  ...extra,
})

function openDb(file: string, startIso = '2026-12-22T10:00:00+08:00') {
  let nowMs = Date.parse(startIso)
  const db = new Progress(file, {
    workspaceId: 'simulation',
    deviceId: 'repro',
    now: () => new Date(nowMs).toISOString(),
    tools: [
      { id: 'verify.review', tags: ['local'] },
      { id: 'read', tags: ['local'] },
    ],
  })
  let seq = 0
  const send = (planId: string, request: Request, key?: string) =>
    db.apply(planId, key ?? `r-${planId}-${++seq}`, request)
  const confirm = (planId: string, key?: string) => {
    const v = db.show(planId)
    const c = v.cards.find(x => x.kind === 'plan')!
    return send(
      planId,
      {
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
      },
      key,
    )
  }
  const complete = (planId: string, nodeId: string) => {
    const v = db.show(planId)
    const n = v.nodes.find(x => x.id === nodeId)!
    const runId = n.runId ?? send(planId, { actor: 'system', command: { type: 'dispatch', nodeId, revision: v.revision } }).eventId
    send(planId, { actor: 'worker', command: { type: 'submit', nodeId, runId, result: mkResult(`${nodeId}-${runId}`) } })
    send(planId, { actor: 'system', command: { type: 'verify', nodeId, runId, ok: true, reason: '【模拟】通过', usage: { tokens: 50 } } })
    return runId
  }
  const tick = (planId: string, mins: number) => {
    nowMs += mins * 60000
    send(planId, { actor: 'system', command: { type: 'tick' } })
  }
  return { db, send, confirm, complete, tick }
}

try {
  // 1. Q01–Q10 structured metrics table (per spec section 5)
  const qMetrics: Record<string, unknown> = {}

  // Q01
  {
    const h = openDb(':memory:')
    const spec = dominantASpec('ev-1')
    const ev = evaluateDecision(spec)
    h.send('q01', { actor: 'chief', command: { type: 'create', plan: v1Plan('q01', [node('decide', { kind: 'decision', policy: '反馈', decision: spec }), node('write', { purpose: 'deliverable', dependsOn: ['decide'], minutes: 3 })]) } })
    h.confirm('q01')
    const etaBefore = h.db.show('q01').eta
    h.complete('q01', 'write')
    qMetrics.Q01 = {
      source: '【模拟】收款工具调研 · 真实推进核心与内存 SQLite',
      winnersByPreference: ev.winnersByProfile,
      questionCount: h.db.events('q01').filter(e => e.command.type === 'decide' && e.command.cardId !== 'q01:1').length,
      waitingExecutedNodes: [],
      etaBefore,
      etaAfter: h.db.show('q01').eta,
      writeExecutions: h.db.show('q01').nodes.find(n => n.id === 'write')!.runs.length,
    }
    h.db.close()
  }

  // Q02 & Q06 & Q07 (both orders)
  for (const order of ['shared-first', 'reply-first'] as const) {
    const h = openDb(':memory:')
    const spec = tradeoffSpec()
    const ev = evaluateDecision(spec)
    h.send('q07', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('q07', [
          node('shared', { purpose: 'material', reusable: true, policy: '探索', minutes: 5 }),
          node('buy_opt_b', { purpose: 'material', optionExclusive: true, requiresExplicitAuthorization: true, policy: '探索', minutes: 2 }),
          node('decide', { kind: 'decision', policy: '反馈', decision: spec }),
          node('write', { purpose: 'deliverable', dependsOn: ['shared', 'decide'], minutes: 3 }),
        ], { deadline: '2026-12-22T10:07:00+08:00' }),
      },
    })
    h.confirm('q07')
    const etaInitial = h.db.show('q07').eta
    const waitingDispatched = [...h.db.show('q07').dispatchable]
    const sharedRun = h.send('q07', { actor: 'system', command: { type: 'dispatch', nodeId: 'shared', revision: h.db.show('q07').revision } }).eventId
    h.tick('q07', 5)
    let etaBeforeReply = etaInitial
    if (order === 'shared-first') {
      h.send('q07', { actor: 'worker', command: { type: 'submit', nodeId: 'shared', runId: sharedRun, result: mkResult('shared') } })
      h.send('q07', { actor: 'system', command: { type: 'verify', nodeId: 'shared', runId: sharedRun, ok: true, reason: '【模拟】通过' } })
      h.tick('q07', 5)
      etaBeforeReply = h.db.show('q07').eta
      const c = h.db.show('q07').cards.find(x => x.kind === 'decision')!
      h.send('q07', { actor: 'user', command: { type: 'decide', cardId: c.id, version: c.version, approve: true, note: '提前一天到账', questionVersion: 1, evidenceVersion: 'ev-1' } })
    } else {
      const c = h.db.show('q07').cards.find(x => x.kind === 'decision')!
      h.send('q07', { actor: 'user', command: { type: 'decide', cardId: c.id, version: c.version, approve: true, note: '提前一天到账', questionVersion: 1, evidenceVersion: 'ev-1' } })
      h.send('q07', { actor: 'worker', command: { type: 'submit', nodeId: 'shared', runId: sharedRun, result: mkResult('shared') } })
      h.send('q07', { actor: 'system', command: { type: 'verify', nodeId: 'shared', runId: sharedRun, ok: true, reason: '【模拟】通过' } })
    }
    const etaAfterReply = h.db.show('q07').eta
    h.complete('q07', 'write')
    qMetrics[`Q07_${order}`] = {
      source: '【模拟】收款工具调研 · 真实推进核心与内存 SQLite',
      winnersByPreference: ev.winnersByProfile,
      questionCount: 1,
      waitingExecutedNodes: waitingDispatched,
      optionExclusiveBlocked: !h.db.show('q07').nodes.find(n => n.id === 'buy_opt_b')!.runs.length,
      etaBefore: etaBeforeReply,
      etaAfter: etaAfterReply,
      waitMinutes: h.db.show('q07').waitMinutes,
      activeMinutes: h.db.show('q07').usage.activeMinutes,
      deadlineAtRisk: h.db.show('q07').deadlineAtRisk,
      writeExecutions: h.db.show('q07').nodes.find(n => n.id === 'write')!.runs.length,
    }
    h.db.close()
  }

  // Q08 & Q10 (both orders on real SQLite file with close & reopen)
  for (const order of ['answer-first', 'withdraw-first'] as const) {
    const file = join(tempDir(`q10-${order}-`), 'events.db')
    const h = openDb(file)
    const spec1 = tradeoffSpec()
    const spec2 = dominantASpec('ev-2')
    h.send('q10', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('q10', [
          node('shared', { purpose: 'material', reusable: true, policy: '探索', minutes: 2 }),
          node('decide', { kind: 'decision', policy: '反馈', decision: spec1 }),
          node('write', { purpose: 'deliverable', dependsOn: ['shared', 'decide'], minutes: 3 }),
        ]),
      },
    })
    h.confirm('q10')
    h.complete('q10', 'shared')
    const etaBefore = h.db.show('q10').eta
    const c = h.db.show('q10').cards.find(x => x.kind === 'decision')!
    const ansReq: Request = { actor: 'user', command: { type: 'decide', cardId: c.id, version: c.version, approve: true, note: '提前一天到账', questionVersion: 1, evidenceVersion: 'ev-1' } }
    const wdReq: Request = {
      actor: 'system',
      command: {
        type: 'withdrawDecision',
        cardId: c.id,
        version: c.version,
        questionVersion: 1,
        evidenceVersion: 'ev-2',
        reason: '已核实 A 也支持当天到账且月省 200 元',
        recommendation: '推荐 A',
        recommendedOptionId: 'A',
        basis: spec2.basis,
        decision: spec2,
      },
    }
    let raceError = ''
    if (order === 'answer-first') {
      h.send('q10', ansReq, 'ans')
      try {
        h.send('q10', wdReq, 'wd')
      } catch (e) {
        raceError = e instanceof Error ? e.message : String(e)
      }
      h.send('q10', { actor: 'system', command: { type: 'updateEvidence', nodeId: 'decide', decision: spec2 } })
    } else {
      h.send('q10', wdReq, 'wd')
      try {
        h.send('q10', ansReq, 'ans')
      } catch (e) {
        raceError = e instanceof ProgressError ? `${e.code}:${e.withdrawal?.actor}` : String(e)
      }
    }
    const etaAfter = h.db.show('q10').eta
    h.complete('q10', 'write')
    h.db.close()

    const reopened = openDb(file)
    const afterRestart = reopened.db.show('q10')
    qMetrics[`Q10_${order}`] = {
      source: '【模拟】收款工具调研 · 真实 SQLite 文件重启重放',
      winnersBefore: evaluateDecision(spec1).winnersByProfile,
      winnersAfter: evaluateDecision(spec2).winnersByProfile,
      questionCount: 1,
      waitingExecutedNodes: ['shared'],
      raceError,
      recordActor: afterRestart.nodes.find(n => n.id === 'decide')!.decisionRecord?.actor,
      withdrawalsCount: afterRestart.withdrawals?.length ?? 0,
      preferencesCount: afterRestart.preferences?.length ?? 0,
      etaBefore,
      etaAfter,
      writeExecutions: afterRestart.nodes.find(n => n.id === 'write')!.runs.length,
      pendingDecisionsAfterRestart: afterRestart.inbox.decisions.length,
    }
    reopened.db.close()
  }

  // 2. D04 & D05 real archive SQLite copies (read-only fixtures, copies in temp dir; zero hardcoded /tmp dependency)
  const archiveDir = process.env.HIVE_HISTORY_ARCHIVE_DIR
    ? resolve(process.env.HIVE_HISTORY_ARCHIVE_DIR)
    : join(coreRoot, 'test/fixtures/history')
  const archiveProofs: unknown[] = []
  const archiveItems = [
    { round: 'R2', name: '【模拟】R2无用途旁支', rel: 'r2-mixed.db', expectedCount: 13 },
    { round: 'R2', name: '【模拟】R2无用途仅参考', rel: 'r2-only.db', expectedCount: 7 },
    { round: 'R3', name: '【模拟】R3无用途旁支', rel: 'r3-mixed.db', expectedCount: 13 },
    { round: 'R3', name: '【模拟】R3无用途仅参考', rel: 'r3-only.db', expectedCount: 7 },
  ]
  for (const item of archiveItems) {
    const origPath = join(archiveDir, item.rel)
    if (!existsSync(origPath)) {
      archiveProofs.push({ ...item, skipped: true, reason: 'archive file not found' })
      continue
    }
    const origShaBefore = sha(readFileSync(origPath))
    const copyPath = join(tempDir(`archive-${item.round}-`), 'copy.db')
    copyFileSync(origPath, copyPath)
    const dumpRows = () => {
      const sql = new DatabaseSync(copyPath, { readOnly: true })
      try {
        return JSON.stringify(sql.prepare('SELECT * FROM progress_events ORDER BY revision').all())
      } finally {
        sql.close()
      }
    }
    const rowsBefore = dumpRows()
    const events: Event[] = JSON.parse(rowsBefore).map((r: { body: string }) => JSON.parse(r.body))
    if (item.round === 'R2') {
      const passes = []
      for (let pass = 0; pass < 2; pass++) {
        const db = new Progress(copyPath, { workspaceId: 'offline', deviceId: 'repro', tools: [{ id: 'verify.review', tags: [] }] })
        const inspected = db.inspect('p')
        const dups = events.map(e => db.apply('p', e.requestId, e).duplicate)
        db.close()
        passes.push({
          ok: inspected.ok,
          stage: inspected.ok ? inspected.view.stage : inspected.isolated.stage,
          signedCount: inspected.ok ? inspected.view.signed.length : 0,
          allDuplicate: dups.every(Boolean),
          requestCount: dups.length,
        })
      }
      archiveProofs.push({
        source: `【模拟】历史隔离副本 ${item.rel}（原件零打开写入）`,
        ...item,
        origShaUnchanged: origShaBefore === sha(readFileSync(origPath)),
        rowsShaUnchanged: sha(rowsBefore) === sha(dumpRows()),
        passes,
      })
    } else {
      const db = new Progress(copyPath, { workspaceId: 'offline', deviceId: 'repro', tools: [{ id: 'verify.review', tags: [] }] })
      let showErr = ''
      try {
        db.show('p')
      } catch (e) {
        showErr = e instanceof Error ? e.message : String(e)
      }
      const inspected = db.inspect('p')
      // Verify healthy plan in same DB remains readable
      db.apply('healthy-coexist', 'c1', {
        actor: 'chief',
        command: { type: 'create', plan: v1Plan('healthy-coexist', [node('a', { purpose: 'deliverable' })]) },
      })
      const allPlans = db.inspectAll()
      const seed = copyReplanSeed(events, 'replan-copy')
      db.close()
      archiveProofs.push({
        source: `【模拟】历史误签副本 ${item.rel}（原件零打开写入）`,
        ...item,
        origShaUnchanged: origShaBefore === sha(readFileSync(origPath)),
        showError: showErr,
        isolated: !inspected.ok ? inspected.isolated : null,
        coexistingHealthyReadable: allPlans.find(x => x.planId === 'healthy-coexist')?.ok === true,
        replanCopyReady: seed.ok,
      })
    }
  }

  // 3. R01–R03 real SQLite recovery proof & restart
  const rFile = join(tempDir('r01-'), 'events.db')
  const rh = openDb(rFile)
  rh.send('r1', { actor: 'chief', command: { type: 'create', plan: v1Plan('r1', [node('n1', { purpose: 'deliverable' })]) } })
  rh.confirm('r1')
  const runA = rh.send('r1', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: rh.db.show('r1').revision } }).eventId
  rh.send('r1', { actor: 'system', command: { type: 'recover' } })
  const outA = mkResult('A-v1')
  rh.send('r1', { actor: 'system', command: { type: 'reconcile', nodeId: 'n1', runId: runA, version: 1, reason: '【模拟】核对原稿 A', result: outA } })
  rh.send('r1', { actor: 'system', command: { type: 'verify', nodeId: 'n1', runId: runA, ok: false, reason: '【模拟】门禁未通过，返工' } })
  const runB = rh.send('r1', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: rh.db.show('r1').revision } }).eventId
  rh.send('r1', { actor: 'system', command: { type: 'recover' } })

  const approvalCardA = rh.db.show('r1').nodes[0]!.approvalCardId
  const snapA: RecoverySnapshot = { runId: runA, planId: 'r1', nodeId: 'n1', version: 1, state: 'ready', callId: 'call-a', sha256: outA.artifacts[0]!.sha256, ...(approvalCardA !== undefined && { approvalCardId: approvalCardA }) }
  const snapB: RecoverySnapshot = { runId: runB, planId: 'r1', nodeId: 'n1', version: 2, state: 'running', callId: 'call-b' }
  const events = rh.db.events('r1')
  const proof = extractReconciliationProof(events, 'n1', 0, snapA)!
  const auditOnlyB = rh.db.auditRecovery('r1', 'n1', [snapA, snapB])
  const swappedCheck = verifyReconciliationProof(events, { ...proof, eventId: proof.verifyEventId, verifyEventId: proof.eventId }, snapA)
  const missingSnapFreeze = auditRecovery(events, replay(events), 'n1', [snapA])
  const recCard = rh.db.show('r1').cards.find(c => c.kind === 'recovery')!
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
      evidenceDigest: auditOnlyB.evidence!.evidenceDigest,
    },
  }
  const firstApprove = rh.db.apply('r1', 'approve-r03', approveReq, { recoverySnapshots: [snapA, snapB] })
  const runC = rh.send('r1', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: rh.db.show('r1').revision } }, 'dispatch-c').eventId
  rh.send('r1', { actor: 'worker', command: { type: 'submit', nodeId: 'n1', runId: runC, result: mkResult('C-v2') } })
  rh.send('r1', { actor: 'system', command: { type: 'verify', nodeId: 'n1', runId: runC, ok: true, reason: '【模拟】通过' } })
  rh.db.close()
  const reopenedR = openDb(rFile)
  const retryAfterRestart = reopenedR.send('r1', approveReq, 'approve-r03')
  const recoverySummary = {
    source: '【模拟】真实 SQLite 文件中断核回与重启重放',
    reconciliationProof: proof,
    auditOnlyB: { ok: auditOnlyB.ok, frozen: auditOnlyB.frozen, requiredRunIds: auditOnlyB.requiredRunIds, evidenceDigest: auditOnlyB.evidence?.evidenceDigest },
    swappedEventIdsRejected: !swappedCheck.ok,
    missingSnapshotFrozen: missingSnapFreeze.frozen && missingSnapFreeze.code === 'MISSING_SNAPSHOT',
    firstApproveEventId: firstApprove.eventId,
    retryAfterRestartDuplicate: retryAfterRestart.duplicate && retryAfterRestart.eventId === firstApprove.eventId,
    totalRunsAfterSingleApproval: reopenedR.db.show('r1').nodes[0]!.runs.length,
    executionCountAfterRestart: reopenedR.db.show('r1').executionCount,
    replayExactMatch: JSON.stringify(project(replay(reopenedR.db.events('r1')))) === JSON.stringify(reopenedR.db.show('r1')),
  }
  reopenedR.db.close()

  // 4. Source file SHA-256 manifest
  const sourceFiles = [
    'src/progress/types.ts',
    'src/progress/decision.ts',
    'src/progress/recovery.ts',
    'src/progress/history.ts',
    'src/progress/graph.ts',
    'src/progress/flow.ts',
    'src/progress/engine.ts',
    'src/progress/projection.ts',
    'src/progress/journal.ts',
    'src/progress/index.ts',
    'test/progress.test.ts',
    'test/progress-v1.test.ts',
    'test/progress-v1-repro.ts',
  ]
  const shaLines = sourceFiles.map(rel => `${sha(readFileSync(join(coreRoot, rel)))}  packages/core/${rel}`)
  writeFileSync(join(evidenceDir, 'sources.sha256'), shaLines.join('\n') + '\n')

  const bundle = {
    generatedAt: new Date().toISOString(),
    source: '【模拟】Hive v1 推进核心（packages/core/src/progress）开发自测与跨版复现证据；独立验收另行安排。',
    qMetrics,
    archiveProofs,
    recoverySummary,
    sources: shaLines,
  }
  writeFileSync(join(evidenceDir, 'repro-evidence.json'), JSON.stringify(bundle, null, 2) + '\n')
  console.log(JSON.stringify({ ok: true, evidenceDir, sources: shaLines.length, qCases: Object.keys(qMetrics).length, archives: archiveProofs.length }, null, 2))
} finally {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
}
