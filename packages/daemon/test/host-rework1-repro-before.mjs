/**
 * Hive v1 宿主第 1 轮返工：修复前基线独立复现脚本（【模拟】隔离副本）
 *
 * 针对 /tmp/hive54-host-audit-b6dd0b92718f.md 全部 11 项宿主审查缺陷、
 * 契约缺口与原 7B 伪证据问题，在全新 mkdtempSync 隔离目录中逐项复现，
 * 不修改任何真实用户库、旧快照 023ea078、R4 封存目录或历史样本原件。
 */
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { Service, mergeReplanMaterials } from '../../../dist/connect/app/daemon/service.js'
import { digest } from '../../../dist/connect/app/daemon/store.js'
import { listen } from '../../../dist/connect/app/daemon/http.js'
import { verifyProgressPlan, graph } from '../../../dist/connect/app/daemon/boundary.js'
import { outcomeToDecisionSpec } from '../../../dist/connect/app/daemon/judgment-bridge.js'
import { client } from '../../../dist/connect/app/web/client.js'
import { Progress, extractReconciliationProof } from '../../../dist/connect/app/core/src/progress/index.js'
import { meta, mock, v1Node, decision } from './fixture.mjs'

const OUT_DIR = 'dist/v1-host-rework-1'
mkdirSync(OUT_DIR, { recursive: true })

const results = {
  capturedAt: new Date().toISOString(),
  phase: 'before_fix_baseline',
  snapshotManifest: '023ea0781aea7b1f8eabc5549194073e3a650f11122c1e609e326b5aa8052013',
  note: '全部使用【模拟】隔离临时目录对修复前宿主基线实跑复现，原件未改动',
  findings: {},
}

function makeV1PlanInService(service, draft, key, nodes, extra = {}) {
  const approval = service.planning.open(key).confirm(draft)
  service.store.save(draft, key)
  service.store.approve(approval)
  const planInput = {
    id: draft.id,
    draftId: draft.id,
    draftRevision: draft.revision,
    origin: draft.origin ?? 'new',
    ruleVersion: 'hive-v1',
    name: draft.name,
    goal: draft.goal,
    success: draft.success,
    mode: draft.mode,
    deliverables: draft.deliverables,
    authorization: {
      capabilities: ['ai.compose', 'human.choose', 'human.signoff', 'verify.review'],
      denyToolTags: [],
      scope: 'simulation',
    },
    validation: { status: 'valid', repairCount: 0, message: 'ok', canConfirm: true },
    planningCalls: 1,
    ...(extra.budget ? { budget: extra.budget } : {}),
    nodes,
  }
  const created = service.store.progress.apply(draft.id, 'create', {
    actor: 'chief',
    command: { type: 'create', plan: planInput },
  })
  const pc = created.view.cards[0]
  service.store.progress.apply(draft.id, 'approve', {
    actor: 'user',
    command: { type: 'decide', cardId: pc.id, version: pc.version, approve: true },
  })
  return { approval, planId: draft.id }
}

// ============================================================================
// Finding #1: In-flight downstream n3(v1) + correctDecision -> SQLite unique index collision & stuck running
// ============================================================================
{
  const dir = mkdtempSync(join(tmpdir(), 'repro-f1-'))
  const n3Gate = Promise.withResolvers()
  const n3Started = Promise.withResolvers()
  const model = async (prompt, schema) => {
    if (schema.properties.nodes) {
      return {
        model: 'mock',
        session: null,
        cost: null,
        usage: null,
        value: {
          name: '【模拟】复现缺陷1',
          goal: '【模拟】下游运行中纠正',
          minutes: 10,
          success: 'ok',
          mode: 'delivery',
          limitation: '',
          nodes: [
            v1Node('确定方案', [], '反馈', ['方案A', '方案B'], 'none'),
            v1Node('撰写结论', [1], '交付', null, 'deliverable'),
          ],
        },
      }
    }
    if (schema.properties.patches) {
      return { model: 'mock', session: null, cost: null, usage: null, value: { ambiguous: false, question: '', choices: [], patches: [], suggestions: [], reason: '' } }
    }
    const payload = JSON.parse(prompt.split('\n').at(-1))
    if (payload.instruction === '撰写结论') {
      n3Started.resolve()
      await n3Gate.promise
    }
    return { model: 'mock', session: null, cost: null, usage: null, value: { text: '【模拟】正文 ' + payload.inputs.n1 } }
  }
  const svc = new Service(dir, model, '【模拟】F1复现')
  try {
    const key = crypto.randomUUID()
    const draft = await svc.planning.open(key).plan('【模拟】下游运行中纠正', { origin: 'new' })
    const spec = {
      questionVersion: 1,
      evidenceVersion: 'ev-1',
      prompt: '选 A 还是 B？',
      scope: 'plan',
      allowFreeReply: true,
      allowCorrection: true,
      options: [
        { id: 'A', label: '方案A', note: '方案A', ranks: { cost: 1, speed: 2 } },
        { id: 'B', label: '方案B', note: '方案B', ranks: { cost: 2, speed: 1 } },
      ],
      profiles: [
        { id: 'cost', label: '费用', winnerOptionId: 'A' },
        { id: 'speed', label: '速度', winnerOptionId: 'B' },
      ],
      basis: { summary: '对比', columns: ['方案'], rows: [['A'], ['B']], sources: ['【模拟】依据'] },
    }
    const { planId } = makeV1PlanInService(svc, draft, key, [
      { ...draft.nodes[0], decision: spec },
      { ...draft.nodes[1] },
    ])
    const v0 = svc.show(planId)
    const card = v0.cards.find((c) => c.kind === 'decision')
    await svc.decide(planId, decision(card, true, '方案A'), {
      ...meta(v0.revision),
      questionVersion: 1,
      evidenceVersion: 'ev-1',
    })
    await n3Started.promise
    await delay(20)
    const duringRun = svc.show(planId)
    assert.equal(duringRun.nodes[1].phase, 'running')
    const run1Id = duringRun.nodes[1].runs[0].id

    // Trigger correctDecision while n2(v1) is STILL running!
    await svc.correctDecision(
      planId,
      {
        actor: 'user',
        command: { type: 'correctDecision', nodeId: 'n1', questionVersion: 1, evidenceVersion: 'ev-1', note: '方案B' },
      },
      meta(duringRun.revision),
    )
    await delay(50)
    const afterCorr = svc.show(planId)
    const run2 = afterCorr.nodes[1].runs[1]
    const plannerSnapRun1 = svc.planning.open(key).snapshot(run1Id)
    const plannerSnapRun2 = run2 ? svc.planning.open(key).snapshot(run2.id) : undefined
    const hostCallRun2 = run2 ? svc.store.call(run2.id) : undefined

    // Release old call and restart to verify permanent freeze!
    n3Gate.resolve()
    await delay(50)
    svc.close()

    const svc2 = new Service(dir, model, '【模拟】F1重启')
    try {
      const afterRestart = svc2.show(planId)
      const recCard = afterRestart.cards.find((c) => c.kind === 'recovery')
      results.findings.finding1_inFlightReopenDeadlock = {
        reproduced:
          afterCorr.nodes[1].phase === 'running' &&
          afterCorr.nodes[1].version === 2 &&
          !plannerSnapRun2 &&
          !hostCallRun2 &&
          Boolean(recCard?.recoveryError),
        run1ReasonAfterCorr: afterCorr.nodes[1].runs[0]?.reason,
        run2PhaseInEvents: afterCorr.nodes[1].phase,
        run2ExistsInPlanner: Boolean(plannerSnapRun2),
        run2ExistsInHostMirror: Boolean(hostCallRun2),
        run1StateDuringCollision: plannerSnapRun1?.state,
        afterRestartNeedsReview: afterRestart.needsReview,
        afterRestartRecoveryError: recCard?.recoveryError ?? null,
      }
      assert.equal(results.findings.finding1_inFlightReopenDeadlock.reproduced, true)
    } finally {
      svc2.close()
    }
  } finally {
    svc.close()
  }
}

// ============================================================================
// Finding #2: Real R3 mis-signed workspace WITH linked simulation.db drafts row crashes Service constructor & list()
// ============================================================================
{
  const dir = mkdtempSync(join(tmpdir(), 'repro-f2-'))
  const model = mock([v1Node('正常成品', [], '交付', null, 'deliverable')])
  const svc = new Service(dir, model, '【模拟】F2复现')
  const keyOk = crypto.randomUUID()
  const draftOk = await svc.planning.open(keyOk).plan('【模拟】同库正常计划P1', { origin: 'new' })
  const { planId: okId } = makeV1PlanInService(svc, draftOk, keyOk, draftOk.nodes)

  // Also save a linked draft+approval row in simulation.db for the R3 mis-signed plan 'p'!
  const keyR3 = crypto.randomUUID()
  const draftR3 = await svc.planning.open(keyR3).plan('【模拟】R3误签绑定草稿', { origin: 'new' })
  const patchedDraftR3 = { ...draftR3, id: 'p' }
  const approvalR3 = {
    planId: 'p',
    revision: patchedDraftR3.revision,
    ruleVersion: 'hive-v1',
    origin: 'new',
    approved: digest(patchedDraftR3),
    deliverables: patchedDraftR3.deliverables,
    authorization: patchedDraftR3.authorization,
    budget: patchedDraftR3.budget,
    confirmedAt: new Date().toISOString(),
  }
  // Insert real R3 sample events verbatim (keeping original event ids & planId='p', workspace='simulation')
  svc.close()

  const simDb = new DatabaseSync(join(dir, 'simulation.db'))
  simDb.prepare('INSERT INTO handles VALUES(?,?)').run('p', keyR3)
  simDb.prepare('INSERT INTO drafts VALUES(?,?,?,?)').run(
    'p',
    patchedDraftR3.revision,
    JSON.stringify(patchedDraftR3),
    JSON.stringify(approvalR3),
  )
  simDb.close()

  const samplePath = join(import.meta.dirname, '../fixtures/regression/samples/r3-mixed.db')
  const tmpSample = join(dir, 'r3-copy.db')
  copyFileSync(samplePath, tmpSample)
  const srcDb = new DatabaseSync(tmpSample, { readOnly: true })
  const rows = srcDb.prepare('SELECT * FROM progress_events ORDER BY revision ASC').all()
  srcDb.close()
  const evDb = new DatabaseSync(join(dir, 'events.db'))
  const ins = evDb.prepare('INSERT INTO progress_events VALUES(?,?,?,?,?,?)')
  for (const r of rows) {
    const body = JSON.parse(String(r.body))
    body.workspaceId = 'simulation'
    ins.run('simulation', r.plan, r.revision, r.id, r.request, JSON.stringify(body))
  }
  evDb.close()

  let constructorErr = null
  try {
    const crashed = new Service(dir, model, '【模拟】F2重启')
    crashed.close()
  } catch (e) {
    constructorErr = e.code || e.message
  }
  results.findings.finding2_linkedR3WorkspaceCrash = {
    reproduced: constructorErr === 'PREVIEW_MISMATCH',
    healthyPlanId: okId,
    r3PlanId: 'p',
    constructorError: constructorErr,
  }
  assert.equal(results.findings.finding2_linkedR3WorkspaceCrash.reproduced, true)
}

// ============================================================================
// Finding #3: decide() allows omitting meta.evidenceDigest and silently backfills server digest
// ============================================================================
{
  const dir = mkdtempSync(join(tmpdir(), 'repro-f3-'))
  const gate = Promise.withResolvers()
  const started = Promise.withResolvers()
  const model = mock([v1Node('成品', [], '交付', null, 'deliverable')], async (_p, count) => {
    if (count === 1) {
      started.resolve()
      await gate.promise
    }
    return { text: '【模拟】完成' }
  })
  const svc1 = new Service(dir, model, '【模拟】F3复现')
  const key = crypto.randomUUID()
  const draft = await svc1.planning.open(key).plan('【模拟】F3恢复摘要绕过', { origin: 'new' })
  const { planId } = makeV1PlanInService(svc1, draft, key, draft.nodes)
  // Trigger dispatch via private advance? Wait: confirm wasn't used, call show/advance via decide on decision or start directly.
  // Actually let's dispatch via progress.apply + run via confirm-like flow or service constructor? Wait: trigger advance via a user todo!
  svc1.close()

  const dir3 = mkdtempSync(join(tmpdir(), 'repro-f3b-'))
  const g3 = Promise.withResolvers()
  const s3 = Promise.withResolvers()
  let execCalls = 0
  const m3 = mock([
    v1Node('确认启动', [], '反馈', [], 'none'),
    v1Node('成品', [1], '交付', null, 'deliverable'),
  ], async () => {
    execCalls++
    if (execCalls === 1) {
      s3.resolve()
      await g3.promise
    }
    return { text: '【模拟】完成' }
  })
  const svcA = new Service(dir3, m3, '【模拟】F3')
  const k3 = crypto.randomUUID()
  const d3 = await svcA.planning.open(k3).plan('【模拟】F3测试', { origin: 'new' })
  const { planId: pid3 } = makeV1PlanInService(svcA, d3, k3, d3.nodes)
  const v3 = svcA.show(pid3)
  await svcA.done(pid3, { actor: 'user', command: { type: 'done', nodeId: 'n1', version: 1, note: '开始' } }, meta(v3.revision))
  await s3.promise
  await delay(30)
  // Simulate crash: close without finishing call
  svcA.close()
  g3.resolve()

  const svcB = new Service(dir3, m3, '【模拟】F3重启')
  try {
    const view = svcB.show(pid3)
    const recCard = view.cards.find((c) => c.kind === 'recovery')
    assert(recCard?.recovery && recCard?.recoveryEvidence, 'expected valid recovery card')
    // Omit meta.evidenceDigest completely!
    // Check whether host Service.decide() rejected missing evidenceDigest BEFORE writing attestation & invoking Progress.apply.
    const reqId3 = 'req-f3-omit-digest'
    let omittedAccepted = false
    let err = null
    try {
      await svcB.decide(
        pid3,
        { actor: 'user', command: { type: 'decide', cardId: recCard.id, version: recCard.version, approve: true } },
        {
          requestId: reqId3,
          revision: view.revision,
          confirmedStopped: true,
          oldRunId: recCard.recovery.oldRunId,
          stoppedRunIds: [...recCard.recovery.runIds],
          // evidenceDigest INTENTIONALLY OMITTED!
        },
      )
      omittedAccepted = true
    } catch (e) {
      err = e.code || e.message
    }
    const backfilledAttestation = svcB.store.attestation('user-' + reqId3)
    results.findings.finding3_omittedEvidenceDigestBackfilled = {
      reproduced:
        omittedAccepted === true ||
        backfilledAttestation?.evidenceDigest === recCard.recoveryEvidence.evidenceDigest,
      cardHasRecoveryEvidence: Boolean(recCard.recoveryEvidence),
      omittedEvidenceDigestAccepted: omittedAccepted,
      hostBackfilledAttestationDigest: backfilledAttestation?.evidenceDigest ?? null,
      cardExpectedDigest: recCard.recoveryEvidence.evidenceDigest,
      downstreamCoreErrorOnRound1: err,
    }
    assert.equal(results.findings.finding3_omittedEvidenceDigestBackfilled.reproduced, true)
  } finally {
    svcB.close()
  }
}

// ============================================================================
// Finding #4: store.attest before progress.apply leaves stuck requestId; advance before finish; confirm half-state
// ============================================================================
{
  const dir4 = mkdtempSync(join(tmpdir(), 'repro-f4-'))
  const g4 = Promise.withResolvers()
  const s4 = Promise.withResolvers()
  let c4 = 0
  const m4 = mock([
    v1Node('启动', [], '反馈', [], 'none'),
    v1Node('成品', [1], '交付', null, 'deliverable'),
  ], async () => {
    c4++
    if (c4 === 1) {
      s4.resolve()
      await g4.promise
    }
    return { text: '【模拟】完成' }
  })
  const svcA = new Service(dir4, m4, '【模拟】F4')
  const k4 = crypto.randomUUID()
  const d4 = await svcA.planning.open(k4).plan('【模拟】F4测试', { origin: 'new' })
  const { planId: pid4 } = makeV1PlanInService(svcA, d4, k4, d4.nodes)
  const v4 = svcA.show(pid4)
  await svcA.done(pid4, { actor: 'user', command: { type: 'done', nodeId: 'n1', version: 1, note: '开始' } }, meta(v4.revision))
  await s4.promise
  await delay(30)
  svcA.close()
  g4.resolve()

  const svcB = new Service(dir4, m4, '【模拟】F4重启')
  try {
    const view = svcB.show(pid4)
    const recCard = view.cards.find((c) => c.kind === 'recovery')
    // Inject transient failure in progress.apply AFTER store.attest runs!
    const origApply = svcB.store.progress.apply.bind(svcB.store.progress)
    let injectedOnce = false
    svcB.store.progress.apply = (...args) => {
      if (!injectedOnce) {
        injectedOnce = true
        throw new Error('INJECTED_APPLY_FAILURE')
      }
      return origApply(...args)
    }
    // Subcase 4c: confirm() writes store.approve() before progress.apply('approve') throws -> half-state!
    // Subcase 4b: advance() crashes before store.finish() -> retry with same requestId fails '请求未决，请刷新核对'
    const reqId = 'req-f4-stuck'
    const reqMeta = {
      requestId: reqId,
      revision: view.revision,
      confirmedStopped: true,
      oldRunId: recCard.recovery.oldRunId,
      stoppedRunIds: [...recCard.recovery.runIds],
      evidenceDigest: recCard.recoveryEvidence.evidenceDigest,
    }
    const reqCmd = { actor: 'user', command: { type: 'decide', cardId: recCard.id, version: recCard.version, approve: true } }
    await assert.rejects(svcB.decide(pid4, reqCmd, reqMeta), /INJECTED_APPLY_FAILURE/)
    const orphanAttestation = Boolean(svcB.store.attestation('user-' + reqId))
    // Now retry with SAME requestId after apply recovers -> permanently stuck!
    let retryErr = null
    try {
      await svcB.decide(pid4, reqCmd, reqMeta)
    } catch (e) {
      retryErr = e.message
    }
    // Subcase 4b: simulate commit() writing events.db, then advance() throwing before store.finish()
    const svc4bDir = mkdtempSync(join(tmpdir(), 'repro-f4b-'))
    const m4b = mock([v1Node('人工确认', [], '反馈', [], 'none')], undefined, 'outcome')
    const svc4b = new Service(svc4bDir, m4b, '【模拟】F4b')
    let f4bRetryErr = null
    try {
      const k4b = crypto.randomUUID()
      const d4b = await svc4b.planning.open(k4b).plan('【模拟】F4b测试', { origin: 'new' })
      const { planId: pid4b } = makeV1PlanInService(svc4b, d4b, k4b, d4b.nodes)
      const v4b = svc4b.show(pid4b)
      const origAdv = svc4b.advance.bind(svc4b)
      let boom = true
      svc4b.advance = (id) => {
        if (boom) {
          boom = false
          throw new Error('CRASH_IN_ADVANCE')
        }
        return origAdv(id)
      }
      const req4b = { actor: 'user', command: { type: 'done', nodeId: 'n1', version: 1, note: '已完成' } }
      const meta4b = { requestId: 'req-f4b-crash', revision: v4b.revision }
      await assert.rejects(svc4b.done(pid4b, req4b, meta4b), /CRASH_IN_ADVANCE/)
      // Event WAS committed in events.db, while store.discard deleted requests row (if no attestation) OR if process crashed before discard -> requests row has result=NULL!
      const committedEvents = svc4b.store.progress.events(pid4b).filter((e) => e.requestId === 'user-req-f4b-crash')
      // Simulate real crash (process died before discard, leaving result=NULL in requests)
      const rawSim = new DatabaseSync(join(svc4bDir, 'simulation.db'))
      const payloadHash = rawSim.prepare('SELECT hash FROM requests WHERE id=?').get('req-f4b-crash')
      if (!payloadHash) {
        // Re-insert pending request as left by SIGKILL during advance()
        const h = await import('node:crypto')
        const d = h.createHash('sha256').update(JSON.stringify([['done', pid4b, req4b], meta4b])).digest('hex')
        rawSim.prepare('INSERT INTO requests VALUES(?,?,NULL)').run('req-f4b-crash', d)
      }
      rawSim.close()
      try {
        await svc4b.done(pid4b, req4b, meta4b)
      } catch (e) {
        f4bRetryErr = e.message
      }
      assert.equal(committedEvents.length, 1)
    } finally {
      svc4b.close()
    }

    results.findings.finding4_attestAndReceiptConsistency = {
      reproduced: orphanAttestation && retryErr === '请求未决，请刷新核对' && f4bRetryErr === '请求未决，请刷新核对',
      orphanAttestationLeft: orphanAttestation,
      subcase4aRetryError: retryErr,
      subcase4bCrashAfterCommitRetryError: f4bRetryErr,
    }
    assert.equal(results.findings.finding4_attestAndReceiptConsistency.reproduced, true)
  } finally {
    svcB.close()
  }
}

// ============================================================================
// Finding #5: revise() saveDraft error splits planner DB v2 vs simulation.db v1; retryValidation missing on HTTP & client.js
// ============================================================================
{
  const dir5 = mkdtempSync(join(tmpdir(), 'repro-f5-'))
  let planTurn = 0
  const m5 = async (_p, schema) => {
    if (schema.properties.nodes) {
      planTurn++
      return {
        model: 'mock',
        session: null,
        cost: null,
        usage: null,
        value: {
          // Turn 1 needs clarification (canConfirm=false so Round-1 toProgress doesn't block plan());
          // Turn 2 omits 【模拟】 prefix -> planner writes v2, host saveDraft throws!
          name: planTurn === 1 ? '【模拟】初稿' : '无前缀改稿',
          goal: '【模拟】目标',
          minutes: 5,
          success: 'ok',
          mode: 'delivery',
          limitation: '',
          nodes: [
            planTurn === 1
              ? { ...v1Node('成品', [], '交付', null, 'deliverable'), purpose: undefined }
              : v1Node('成品', [], '交付', null, 'deliverable'),
          ],
        },
      }
    }
    return {
      model: 'mock',
      session: null,
      cost: null,
      usage: null,
      value: {
        ambiguous: planTurn === 1,
        question: planTurn === 1 ? '交付范围？' : '',
        choices: planTurn === 1 ? ['仅A', 'A和B'] : [],
        patches: [],
        suggestions: [],
        reason: '',
      },
    }
  }
  const svc = new Service(dir5, m5, '【模拟】F5')
  const host = await listen(svc)
  try {
    const d1 = await svc.plan('【模拟】初稿', meta())
    assert.equal(d1.revision, 1)
    let reviseErr = null
    try {
      await svc.revise('改成新标题', { ...meta(1), planId: d1.id })
    } catch (e) {
      reviseErr = e.message
    }
    const savedHost = svc.store.latest(d1.id)
    const savedPlanner = svc.planning.open(savedHost.key).current().draft

    const retryHttp = await fetch(host.url + '/api/retryValidation', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + host.token,
        'content-type': 'application/json',
        origin: host.url,
      },
      body: JSON.stringify({ planId: d1.id, meta: meta(1) }),
    })
    const c = client(async () => ({}), '【模拟】', [])
    results.findings.finding5_reviseSplitAndMissingRetryValidation = {
      reproduced:
        reviseErr === '模拟目标缺少标识' &&
        savedHost.draft.revision === 1 &&
        savedPlanner.revision === 2 &&
        retryHttp.status === 403 &&
        typeof c.retryValidation !== 'function',
      reviseError: reviseErr,
      hostDraftRevision: savedHost.draft.revision,
      plannerDraftRevision: savedPlanner.revision,
      retryValidationHttpStatus: retryHttp.status,
      clientHasRetryValidation: typeof c.retryValidation === 'function',
    }
    assert.equal(results.findings.finding5_reviseSplitAndMissingRetryValidation.reproduced, true)
  } finally {
    host.close()
  }
}

// ============================================================================
// Finding #6: verifyProgressPlan skips budget/denyToolTags/deliverable title/materials; signoff accepts non-deliverable purpose
// ============================================================================
{
  const draft = {
    id: 'p6',
    revision: 1,
    origin: 'new',
    ruleVersion: 'hive-v1',
    name: '【模拟】F6',
    goal: '【模拟】F6目标',
    success: 'ok',
    minutes: 10,
    mode: 'delivery',
    limitation: '',
    policies: ['交付'],
    budget: { tokens: 20000, usd: null, activeMinutes: 30 },
    deliverables: [{ nodeId: 'n1', title: '原始成品标题', purpose: 'deliverable', kind: 'ai', capability: 'ai.compose' }],
    authorization: {
      capabilities: ['ai.compose', 'human.choose', 'human.signoff', 'verify.review'],
      denyToolTags: ['purchase', 'external_write'],
      scope: 'simulation',
    },
    materials: [{ id: 'm1', name: '报价.xlsx', sha256: 'a'.repeat(64) }],
    validation: { status: 'valid', repairCount: 0, message: 'ok', canConfirm: true },
    nodes: [
      {
        id: 'n1',
        title: '原始成品标题',
        instruction: '写',
        minutes: 5,
        capability: 'ai.compose',
        kind: 'ai',
        executor: 'ai',
        type: 'ai',
        purpose: 'deliverable',
        policy: '交付',
        why: '测',
        gate: '审',
        dependsOn: [],
        choices: [],
        seconds: 0,
        modelTier: 'cheap',
        status: 'planned',
      },
    ],
  }
  // Mutated PlanInput: dropped budget, dropped denyToolTags, mutated deliverable title, dropped materials!
  const degradedPlan = {
    id: 'p6',
    draftId: 'p6',
    draftRevision: 1,
    origin: 'new',
    ruleVersion: 'hive-v1',
    name: draft.name,
    goal: draft.goal,
    success: draft.success,
    mode: 'delivery',
    deliverables: [{ nodeId: 'n1', title: '被篡改的标题', purpose: 'deliverable', kind: 'ai', capability: 'ai.compose' }],
    authorization: { capabilities: ['ai.compose'], denyToolTags: [], scope: 'other' },
    validation: draft.validation,
    nodes: draft.nodes,
  }
  let acceptedDegraded = false
  try {
    verifyProgressPlan(degradedPlan, draft)
    acceptedDegraded = true
  } catch {
    acceptedDegraded = false
  }
  results.findings.finding6_verifyProgressPlanGaps = {
    reproduced: acceptedDegraded === true,
    acceptedDroppedBudgetDenyTagsAndMutatedTitle: acceptedDegraded,
  }
  assert.equal(results.findings.finding6_verifyProgressPlanGaps.reproduced, true)
}

// ============================================================================
// Finding #7: buildReplanOptions synthesizes hist_N breaking anonymous dedup & verified=true; mergeReplanMaterials omits sha check
// ============================================================================
{
  const dir7 = mkdtempSync(join(tmpdir(), 'repro-f7-'))
  const m7 = async (_p, schema) => {
    if (schema.properties.nodes) {
      return {
        model: 'mock',
        session: null,
        cost: null,
        usage: null,
        value: {
          name: '【模拟】重拟草稿',
          goal: '【模拟】重拟',
          minutes: 5,
          success: 'ok',
          mode: 'delivery',
          limitation: '',
          nodes: [{ ...v1Node('成品', [], '交付', null, 'deliverable'), purpose: undefined }],
        },
      }
    }
    return {
      model: 'mock',
      session: null,
      cost: null,
      usage: null,
      value: { ambiguous: true, question: '交付范围？', choices: ['仅A', 'A和B'], patches: [], suggestions: [], reason: '' },
    }
  }
  const svc = new Service(dir7, m7, '【模拟】F7')
  try {
    // Seed a historical plan in events.db with anonymous contextFiles (no id, no sha256)
    const srcId = 'src-anon-mat'
    const c = svc.store.progress.apply(srcId, 'c1', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: {
          id: srcId,
          name: '【模拟】含无ID历史材料',
          goal: '【模拟】目标',
          success: 'ok',
          mode: 'outcome',
          contextFiles: ['报价单.xlsx', '访谈.md'],
          nodes: [
            {
              id: 'n1',
              title: '核对',
              kind: 'user',
              executor: 'user',
              capability: 'human.choose',
              instruction: '核对',
              policy: '反馈',
              why: '测',
              gate: '审',
              dependsOn: [],
              choices: [],
            },
          ],
        },
      },
    })
    svc.store.progress.apply(srcId, 'a1', {
      actor: 'user',
      command: { type: 'decide', cardId: c.view.cards[0].id, version: c.view.cards[0].version, approve: true },
    })
    const rev = svc.store.progress.show(srcId).revision
    // Replan keeping 1 of the 2 anonymous materials
    const replanDraft = await svc.plan('【模拟】重拟保留一条历史材料', {
      ...meta(),
      fromPlanId: srcId,
      fromRevision: rev,
      materials: [{ name: '报价单.xlsx', source: 'history_context' }],
    })
    const builtOpts = svc.buildReplanOptions(srcId, rev, false, {
      ...meta(),
      fromPlanId: srcId,
      fromRevision: rev,
      materials: [{ name: '报价单.xlsx', source: 'history_context' }],
    })
    const seedMat = builtOpts.fromSummary.materials[0]
    const keptMat = builtOpts.materials[0]

    // Subcase B: client omits sha256 on same id with tampered name
    const tampered = mergeReplanMaterials(
      [{ id: 'mat_1', name: '报价单.xlsx', sha256: 'a'.repeat(64) }],
      [{ id: 'mat_1', name: '篡改文件.xlsx' }],
    )

    results.findings.finding7_replanMaterialsIdentity = {
      reproduced:
        seedMat.id === 'hist_1' &&
        keptMat.verified === false &&
        replanDraft.materials.length === 0 &&
        tampered[0].verified === true &&
        tampered[0].sha256 === 'a'.repeat(64),
      synthesizedSeedId: seedMat.id,
      keptAnonymousVerifiedInBuildOptions: keptMat.verified,
      keptAnonymousDroppedInReplanDraft: replanDraft.materials.length === 0,
      tamperedOmittedShaMarkedVerified: tampered[0].verified,
      tamperedLeakedOriginalSha: tampered[0].sha256,
    }
    assert.equal(results.findings.finding7_replanMaterialsIdentity.reproduced, true)
  } finally {
    svc.close()
  }
}

// ============================================================================
// Finding #8: evaluateJudgment concurrent ev-2 (slow) vs ev-3 (fast) overwrites ev-3; judgment-bridge strips metrics/satisfies/preferenceDimension
// ============================================================================
{
  const dir8 = mkdtempSync(join(tmpdir(), 'repro-f8-'))
  const ev2Gate = Promise.withResolvers()
  const ev2Started = Promise.withResolvers()
  const m8 = async (prompt, schema) => {
    if (schema.properties.nodes) {
      return {
        model: 'mock',
        session: null,
        cost: null,
        usage: null,
        value: {
          name: '【模拟】F8并发评估',
          goal: '【模拟】测试',
          minutes: 10,
          success: 'ok',
          mode: 'outcome',
          limitation: '',
          nodes: [
            v1Node('确定推荐', [], '反馈', ['工具A', '工具B'], 'none'),
            v1Node('人工确认', [1], '反馈', [], 'none'),
          ],
        },
      }
    }
    if (schema.properties.preferenceComparisons) {
      const isEv2 = prompt.includes('"ev-2"')
      if (isEv2) {
        ev2Started.resolve()
        await ev2Gate.promise
      }
      return {
        model: 'mock',
        session: null,
        cost: null,
        usage: null,
        value: {
          // Both ev-3 (fast) and ev-2 (late) keep winner=A so n1 stays phase='done', qv=1,
          // while ev-3 moves evidenceVersion ev-1 -> ev-3 and late ev-2 slips past the guard!
          evidenceComparable: true,
          recommendedOptionId: 'A',
          recommendedLabel: '工具A',
          conditionalConclusion: null,
          usedHardConstraints: [],
          usedPreferences: [],
          preferenceComparisons: [
            { priorityId: 'cost', priorityLabel: '费用', topOptionId: 'A', ranking: ['A', 'B'], reason: 'r' },
            { priorityId: 'speed', priorityLabel: '速度', topOptionId: 'A', ranking: ['A', 'B'], reason: 'r' },
          ],
          missingEvidence: [],
          conflicts: [],
          basis: { summary: isEv2 ? 'ev-2结论' : 'ev-3结论', columns: ['工具'], rows: [['A'], ['B']], sources: ['【模拟】s'], gap: null, conflict: null },
          prompt: '选哪个？',
          recommendation: '工具A',
          hint: '仅本次有效',
          withdrawalReason: null,
        },
      }
    }
    return { model: 'mock', session: null, cost: null, usage: null, value: { ambiguous: false, question: '', choices: [], patches: [], suggestions: [], reason: '' } }
  }
  const svc = new Service(dir8, m8, '【模拟】F8')
  try {
    const key = crypto.randomUUID()
    const draft = await svc.planning.open(key).plan('【模拟】F8测试', { origin: 'new' })
    const spec1 = {
      questionVersion: 1,
      evidenceVersion: 'ev-1',
      prompt: '初始问题',
      scope: 'plan',
      allowFreeReply: true,
      allowCorrection: true,
      options: [
        { id: 'A', label: '工具A', note: '工具A', ranks: { cost: 1, speed: 2 }, metrics: { days: 1 }, satisfies: { c1: true }, preferenceDimension: 'cost' },
        { id: 'B', label: '工具B', note: '工具B', ranks: { cost: 2, speed: 1 }, metrics: { days: 0 }, satisfies: { c1: true }, preferenceDimension: 'speed' },
      ],
      profiles: [
        { id: 'cost', label: '费用', winnerOptionId: 'A' },
        { id: 'speed', label: '速度', winnerOptionId: 'B' },
      ],
      basis: { summary: 'v1', columns: ['工具'], rows: [['A'], ['B']], sources: ['【模拟】s1'] },
    }
    const { planId } = makeV1PlanInService(svc, draft, key, [
      { ...draft.nodes[0], decision: spec1 },
      { ...draft.nodes[1] },
    ])
    const v0 = svc.show(planId)
    const card = v0.cards.find((c) => c.kind === 'decision')
    await svc.decide(planId, decision(card, true, '工具A'), {
      ...meta(v0.revision),
      questionVersion: 1,
      evidenceVersion: 'ev-1',
    })
    // Now n1 is done at ev-1. Start slow ev-2 and fast ev-3 concurrently!
    const mkBundle = (ev) => ({
      planId,
      nodeId: 'n1',
      evidenceVersion: ev,
      goal: '【模拟】F8',
      options: [
        { id: 'A', label: '工具A', summary: 'A' },
        { id: 'B', label: '工具B', summary: 'B' },
      ],
      priorities: [
        { id: 'cost', label: '费用', description: '低费用' },
        { id: 'speed', label: '速度', description: '快到账' },
      ],
      hardConstraints: [],
      knownPreferences: [],
      evidence: [{ id: 'e1', source: '【模拟】s', summary: ev }],
    })
    const pEv2 = svc.evaluateJudgment(planId, 'n1', mkBundle('ev-2'))
    await ev2Started.promise
    const rEv3 = await svc.evaluateJudgment(planId, 'n1', mkBundle('ev-3'))
    ev2Gate.resolve()
    const rEv2 = await pEv2
    const finalView = svc.show(planId)

    // Also test judgment-bridge stripping metrics/satisfies/preferenceDimension
    const bridged = outcomeToDecisionSpec(mkBundle('ev-4'), rEv3.outcome, finalView, 'n1')
    const strippedMetrics = bridged.options.every((o) => o.metrics === undefined && o.satisfies === undefined && o.preferenceDimension === undefined)

    const evs8 = svc.store.progress.events(planId)
    const lateEvent = evs8.findLast((e) => e.command.type === 'updateEvidence')
    results.findings.finding8_evaluateJudgmentConcurrencyAndBridge = {
      reproduced:
        rEv2.action !== 'stale_discarded' &&
        finalView.nodes[0].decision.evidenceVersion === 'ev-2' &&
        lateEvent?.command?.expectedRevision < lateEvent?.revision - 1 &&
        strippedMetrics,
      ev3Action: rEv3.action,
      ev2LateAction: rEv2.action,
      finalEvidenceVersionOverwrittenByStaleEv2: finalView.nodes[0].decision.evidenceVersion,
      lateEventExpectedRevision: lateEvent?.command?.expectedRevision,
      lateEventActualParentRevision: lateEvent ? lateEvent.revision - 1 : null,
      bridgeStrippedMetricsSatisfiesPrefDim: strippedMetrics,
    }
    assert.equal(
      results.findings.finding8_evaluateJudgmentConcurrencyAndBridge.reproduced,
      true,
      JSON.stringify({
        ...results.findings.finding8_evaluateJudgmentConcurrencyAndBridge,
        r3Phase: rEv3.view.nodes[0].phase,
        r3Outcome: rEv3.outcome.kind,
        r3QV: rEv3.view.nodes[0].decision?.questionVersion,
        r3EV: rEv3.view.nodes[0].decision?.evidenceVersion,
        r3Cards: rEv3.view.cards,
      }),
    )
  } finally {
    svc.close()
  }
}

// ============================================================================
// Finding #9: decide() matches withdrawals by cardId only -> misclassifies stale cardVersion/questionVersion as QUESTION_WITHDRAWN
// ============================================================================
{
  const dir9 = mkdtempSync(join(tmpdir(), 'repro-f9-'))
  const m9 = mock(
    [
      v1Node('确定推荐', [], '反馈', ['A', 'B'], 'none'),
      v1Node('人工确认', [1], '反馈', [], 'none'),
    ],
    undefined,
    'outcome',
  )
  const svc = new Service(dir9, m9, '【模拟】F9')
  try {
    const key = crypto.randomUUID()
    const draft = await svc.planning.open(key).plan('【模拟】F9撤回版本匹配', { origin: 'new' })
    const spec1 = {
      questionVersion: 1,
      evidenceVersion: 'ev-1',
      prompt: 'q1',
      scope: 'plan',
      allowFreeReply: true,
      allowCorrection: true,
      options: [
        { id: 'A', label: 'A', note: 'A', ranks: { c: 1, s: 2 } },
        { id: 'B', label: 'B', note: 'B', ranks: { c: 2, s: 1 } },
      ],
      profiles: [
        { id: 'c', label: 'c', winnerOptionId: 'A' },
        { id: 's', label: 's', winnerOptionId: 'B' },
      ],
      basis: { summary: 'v1', columns: ['x'], rows: [['A']], sources: ['s1'] },
    }
    const { planId } = makeV1PlanInService(svc, draft, key, [{ ...draft.nodes[0], decision: spec1 }, { ...draft.nodes[1] }])
    const c1 = svc.show(planId).cards.find((c) => c.kind === 'decision')
    // Bump card from v2/q1 to v3/q2 via updateEvidence
    const spec2 = { ...spec1, questionVersion: 2, evidenceVersion: 'ev-2', prompt: 'q2' }
    svc.updateEvidence(planId, 'n1', spec2, '升至q2')
    const c2 = svc.show(planId).cards.find((c) => c.kind === 'decision')
    assert.equal(c2.id, c1.id)
    assert.notEqual(c2.version, c1.version)
    // Withdraw v3/q2
    const spec3 = {
      ...spec2,
      evidenceVersion: 'ev-3',
      recommendedOptionId: 'A',
      recommendation: 'A',
      options: [
        { id: 'A', label: 'A', note: 'A', ranks: { c: 1, s: 1 } },
        { id: 'B', label: 'B', note: 'B', ranks: { c: 2, s: 2 } },
      ],
      profiles: [
        { id: 'c', label: 'c', winnerOptionId: 'A' },
        { id: 's', label: 's', winnerOptionId: 'A' },
      ],
    }
    svc.withdrawDecision(planId, {
      cardId: c2.id,
      version: c2.version,
      questionVersion: 2,
      evidenceVersion: 'ev-3',
      reason: 'q2撤回',
      recommendation: 'A',
      recommendedOptionId: 'A',
      basis: spec3.basis,
      decision: spec3,
    })
    // Submit OLD c1 (v2, q1) or bogus version=999 with omitted questionVersion -> baseline wrongly returns QUESTION_WITHDRAWN!
    let errCode = null
    try {
      await svc.decide(
        planId,
        { actor: 'user', command: { type: 'decide', cardId: c1.id, version: 999, approve: true, note: 'A' } },
        meta(svc.show(planId).revision), // omitted questionVersion too!
      )
    } catch (e) {
      errCode = e.code || e.message
    }
    results.findings.finding9_withdrawalCardVersionMismatch = {
      reproduced: errCode === 'QUESTION_WITHDRAWN',
      submittedBogusVersion999WithoutQVError: errCode,
    }
    assert.equal(results.findings.finding9_withdrawalCardVersionMismatch.reproduced, true)
  } finally {
    svc.close()
  }
}

// ============================================================================
// Finding #10: updateEvidence() writes to read-only R2 historical plan before throwing UNKNOWN_PLAN; correctDecision skips assertNoForgedSource
// ============================================================================
{
  const dir10 = mkdtempSync(join(tmpdir(), 'repro-f10-'))
  const m10 = mock([v1Node('成品', [], '交付', null, 'deliverable')])
  const svc = new Service(dir10, m10, '【模拟】F10')
  try {
    // Insert a read-only R2-like historical plan directly in events.db (not in simulation.db drafts!)
    const histId = 'ro-r2-hist'
    const c = svc.store.progress.apply(histId, 'hc1', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: {
          id: histId,
          name: '【模拟】只读历史计划',
          goal: '【模拟】历史',
          success: 'ok',
          mode: 'outcome',
          nodes: [
            {
              id: 'n1',
              title: '历史决策',
              kind: 'decision',
              executor: 'user',
              capability: 'human.choose',
              instruction: '历史决策',
              policy: '反馈',
              why: '测',
              gate: '审',
              dependsOn: [],
              choices: ['甲', '乙'],
            },
          ],
        },
      },
    })
    svc.store.progress.apply(histId, 'ha1', {
      actor: 'user',
      command: { type: 'decide', cardId: c.view.cards[0].id, version: c.view.cards[0].version, approve: true },
    })
    const evCountBefore = svc.store.progress.events(histId).length
    let err = null
    try {
      svc.updateEvidence(histId, 'n1', {
        questionVersion: 1,
        evidenceVersion: 'ev-mutated',
        prompt: '不应写入只读历史',
        scope: 'plan',
        options: [{ id: 'A', label: '甲', note: '甲' }],
        basis: { summary: 's', columns: ['c'], rows: [['1']], sources: ['s'] },
      })
    } catch (e) {
      err = e.message
    }
    const evCountAfter = svc.store.progress.events(histId).length

    // Also test correctDecision with forged meta.origin='history' -> NOT blocked with FORBIDDEN_SOURCE!
    let forgedErr = null
    try {
      await svc.correctDecision(
        'missing',
        { actor: 'user', command: { type: 'correctDecision', nodeId: 'n1', questionVersion: 1, evidenceVersion: 'ev-1', note: 'x' } },
        { ...meta(1), origin: 'history' },
      )
    } catch (e) {
      forgedErr = e.message
    }
    results.findings.finding10_readOnlyHistoryWriteAndForgedMeta = {
      reproduced: evCountAfter > evCountBefore && err === 'UNKNOWN_PLAN' && forgedErr !== 'FORBIDDEN_SOURCE',
      eventsBefore: evCountBefore,
      eventsAfterMutated: evCountAfter,
      thrownError: err,
      correctDecisionForgedOriginError: forgedErr,
    }
    assert.equal(results.findings.finding10_readOnlyHistoryWriteAndForgedMeta.reproduced, true)
  } finally {
    svc.close()
  }
}

// ============================================================================
// Finding #11: budget card rejected as unsupported; restart after approved recovery (phase='ready') stalls forever
// ============================================================================
{
  const dir11 = mkdtempSync(join(tmpdir(), 'repro-f11-'))
  const m11 = async (prompt, schema) => {
    if (schema.properties.nodes) {
      return {
        model: 'mock',
        session: null,
        cost: null,
        usage: null,
        value: {
          name: '【模拟】F11预算熔断',
          goal: '【模拟】F11预算熔断',
          minutes: 5,
          success: 'ok',
          mode: 'delivery',
          limitation: '',
          nodes: [
            v1Node('启动确认', [], '反馈', [], 'none'),
            v1Node('成稿', [1], '交付', null, 'deliverable'),
          ],
        },
      }
    }
    if (schema.properties.patches) {
      return { model: 'mock', session: null, cost: null, usage: null, value: { ambiguous: false, question: '', choices: [], patches: [], suggestions: [], reason: '' } }
    }
    return {
      model: 'mock',
      session: null,
      cost: null,
      usage: { input_tokens: 120, output_tokens: 40 },
      value: { text: '【模拟】高消耗成稿' },
    }
  }
  const svc = new Service(dir11, m11, '【模拟】F11')
  try {
    const key = crypto.randomUUID()
    const draft = await svc.planning.open(key).plan('【模拟】F11预算熔断', { origin: 'new' })
    const { planId } = makeV1PlanInService(svc, draft, key, draft.nodes, {
      budget: { tokens: 100, activeMinutes: 10 },
    })
    await svc.done(planId, { actor: 'user', command: { type: 'done', nodeId: 'n1', version: 1, note: '开始' } }, meta(svc.show(planId).revision))
    for (let i = 0; i < 60; i++) {
      if (svc.store.progress.show(planId).stage === 'tripped') break
      await delay(20)
    }
    const tripped = svc.show(planId)
    assert.equal(tripped.stage, 'tripped')
    const budgetCard = tripped.cards.find((c) => c.kind === 'budget')
    assert(budgetCard, 'expected budget card')

    let budgetDecideErr = null
    try {
      await svc.decide(
        planId,
        { actor: 'user', command: { type: 'decide', cardId: budgetCard.id, version: budgetCard.version, approve: true } },
        meta(tripped.revision),
      )
    } catch (e) {
      budgetDecideErr = e.message
    }

    // Also test real budget reconciliation proof on Round-1 core (Item 5 real 7B reproduction!)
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
              { id: 'n1', title: '甲', kind: 'ai', executor: 'ai', capability: 'ai.compose', purpose: 'deliverable', instruction: '写甲', policy: '交付', why: '测', gate: '审', dependsOn: [] },
              { id: 'n2', title: '乙', kind: 'ai', executor: 'ai', capability: 'ai.compose', purpose: 'deliverable', instruction: '写乙', policy: '交付', why: '测', gate: '审', dependsOn: [] },
            ],
          },
        },
      })
      const pc = bc.view.cards[0]
      bDb.apply('real-7b', 'a1', { actor: 'user', command: { type: 'decide', cardId: pc.id, version: pc.version, approve: true } })
      const dn1 = bDb.apply('real-7b', 'dn1', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: bDb.show('real-7b').revision } })
      const dn2 = bDb.apply('real-7b', 'dn2', { actor: 'system', command: { type: 'dispatch', nodeId: 'n2', revision: bDb.show('real-7b').revision } })
      const s1 = 'a'.repeat(64)
      bDb.apply('real-7b', 'sn1', { actor: 'worker', command: { type: 'submit', nodeId: 'n1', runId: dn1.eventId, result: { summary: 's', artifacts: [{ path: 'n1.txt', sha256: s1 }] } } })
      // Verifying n1 with 150 tokens trips budget while n2 is running -> n2 gets interrupted with reason='budget'!
      bDb.apply('real-7b', 'vn1', { actor: 'system', command: { type: 'verify', nodeId: 'n1', runId: dn1.eventId, ok: true, reason: 'ok', usage: { tokens: 150 } } })
      const afterTrip = bDb.show('real-7b')
      assert.equal(afterTrip.stage, 'tripped')
      assert.equal(afterTrip.nodes[1].runs[0].reason, 'budget')
      const bCard = afterTrip.cards.find((c) => c.kind === 'budget')
      // User explicitly extends budget to resume active stage
      bDb.apply('real-7b', 'ext1', { actor: 'user', command: { type: 'decide', cardId: bCard.id, version: bCard.version, approve: true, extend: { tokens: 500 } } })
      // Reconcile n2's budget-interrupted run and fail verify -> rework v2
      const s2 = 'b'.repeat(64)
      bDb.apply('real-7b', 'rec-n2', {
        actor: 'system',
        command: { type: 'reconcile', nodeId: 'n2', runId: dn2.eventId, version: 1, reason: '核回预算中断原稿', result: { summary: 's', artifacts: [{ path: 'n2.txt', sha256: s2 }] } },
      })
      bDb.apply('real-7b', 'ver-n2', {
        actor: 'system',
        command: { type: 'verify', nodeId: 'n2', runId: dn2.eventId, ok: false, reason: '门禁退回重做' },
      })
      // Dispatch rework v2
      const dn2v2 = bDb.apply('real-7b', 'dn2v2', { actor: 'system', command: { type: 'dispatch', nodeId: 'n2', revision: bDb.show('real-7b').revision } })
      const realEvents = bDb.events('real-7b')
      const proof = extractReconciliationProof(realEvents, 'n2', 0, {
        runId: dn2.eventId,
        planId: 'real-7b',
        nodeId: 'n2',
        version: 1,
        state: 'ready',
        callId: 'call-n2-1',
        sha256: s2,
      })
      results.findings.evidenceDefect7b_realBudgetReconciliation = {
        reproduced: proof === undefined,
        run0Reason: afterTrip.nodes[1].runs[0].reason,
        reworkRunId: dn2v2.eventId,
        realEventCount: realEvents.length,
        extractReconciliationProofReturned: proof ?? null,
        originalBeforeDefectsWasHardcodedNote: readFileSync('dist/v1-rework-evidence/before-defects.json', 'utf8').includes('defect7b_budgetReconciliationNote'),
      }
      assert.equal(results.findings.evidenceDefect7b_realBudgetReconciliation.reproduced, true)
    } finally {
      bDb.close()
    }

    // Subcase 11b: approved recovery leaves phase='ready' in events.db; restart before dispatch stalls forever!
    const dir11b = mkdtempSync(join(tmpdir(), 'repro-f11b-'))
    const m11b = mock([v1Node('人工确认', [], '反馈', [], 'none'), v1Node('成稿', [1], '交付', null, 'deliverable')])
    const svc11b = new Service(dir11b, m11b, '【模拟】F11b')
    let stalledAfterRestart = false
    try {
      const k11b = crypto.randomUUID()
      const d11b = await svc11b.planning.open(k11b).plan('【模拟】F11b重启停滞', { origin: 'new' })
      const { planId: pid11b } = makeV1PlanInService(svc11b, d11b, k11b, d11b.nodes)
      // Directly mark n1 done in events.db so n2 is phase='ready' (simulating crash after commit before dispatch)
      svc11b.store.progress.apply(pid11b, 'done-n1', {
        actor: 'user',
        command: { type: 'done', nodeId: 'n1', version: 1, note: '通过' },
      })
      assert.equal(svc11b.store.progress.show(pid11b).nodes[1].phase, 'ready')
      svc11b.close()

      const svc11bRestarted = new Service(dir11b, m11b, '【模拟】F11b重启后')
      try {
        await delay(80)
        const afterRestart = svc11bRestarted.show(pid11b)
        stalledAfterRestart = afterRestart.nodes[1].phase === 'ready' && afterRestart.nodes[1].runs.length === 0
      } finally {
        svc11bRestarted.close()
      }
    } finally {
      svc11b.close()
    }

    results.findings.finding11_budgetCardAndRestartStall = {
      reproduced:
        (budgetDecideErr === 'BAD_DECISION' || budgetDecideErr === '此类卡片暂未接通') &&
        stalledAfterRestart,
      budgetDecideError: budgetDecideErr,
      approvedReadyNodeStalledAfterRestart: stalledAfterRestart,
    }
    assert.equal(
      results.findings.finding11_budgetCardAndRestartStall.reproduced,
      true,
      JSON.stringify(results.findings.finding11_budgetCardAndRestartStall),
    )
  } finally {
    svc.close()
  }
}

writeFileSync(join(OUT_DIR, 'before-repro-results.json'), JSON.stringify(results, null, 2) + '\n')
console.log('ALL BASELINE REPRODUCTIONS SUCCEEDED:', Object.keys(results.findings).length, 'items')
console.log(JSON.stringify(results.findings, null, 2))
