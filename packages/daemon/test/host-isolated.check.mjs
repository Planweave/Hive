import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fixture, meta, mock, v1Node, decision } from './fixture.mjs'
import { graph, verifyProgressPlan } from '../../../dist/connect/app/daemon/boundary.js'
import { mergeReplanMaterials } from '../../../dist/connect/app/daemon/service.js'
import { outcomeToDecisionSpec } from '../../../dist/connect/app/daemon/judgment-bridge.js'
import { client } from '../../../dist/connect/app/web/client.js'

const OUT_DIR = 'dist/v1-rework-evidence'
mkdirSync(OUT_DIR, { recursive: true })

test('H01 boundary.graph() 严格校验 toProgress 完整性，绝不静默补写丢失的 hive-v1 字段', () => {
  const validDraft = {
    id: 'p1',
    revision: 1,
    origin: 'new',
    ruleVersion: 'hive-v1',
    name: '【模拟】完整草稿',
    goal: '【模拟】目标',
    success: 'ok',
    minutes: 5,
    mode: 'delivery',
    limitation: '',
    policies: ['交付'], budget: {}, planningCalls: 1, materials: [],
    deliverables: [{ nodeId: 'n1', title: '成稿', purpose: 'deliverable', kind: 'ai', capability: 'ai.compose' }],
    authorization: { capabilities: ['ai.compose', 'human.choose', 'human.signoff', 'verify.review'], denyToolTags: [], scope: 'simulation', externalActionsAllowed: false, requiresExplicitConfirmation: true, allowExternalActions: false, allowPurchase: false },
    validation: { status: 'valid', repairCount: 0, message: 'ok', canConfirm: true },
    nodes: [
      {
        id: 'n1',
        title: '成稿',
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
  // Incomplete PlanInput (as produced by unfixed Round-1 toProgress) MUST be rejected!
  assert.throws(() => verifyProgressPlan({ id: validDraft.id, nodes: validDraft.nodes }, validDraft), /INCOMPLETE_TO_PROGRESS/)
  // Complete Hive v1 PlanInput MUST pass verifyProgressPlan!
  const completePlan = {
    id: 'p1',
    draftId: 'p1',
    draftRevision: 1,
    origin: 'new',
    ruleVersion: 'hive-v1',
    name: validDraft.name, planningCalls: 1,
    goal: validDraft.goal,
    success: validDraft.success,
    mode: 'delivery',
    deliverables: validDraft.deliverables,
    authorization: validDraft.authorization,
    validation: validDraft.validation,
    nodes: validDraft.nodes,
  }
  assert.equal(verifyProgressPlan(completePlan, validDraft), completePlan)
  // Missing validation.canConfirm=true MUST fail
  assert.throws(
    () => verifyProgressPlan({ ...completePlan, validation: { ...validDraft.validation, canConfirm: false } }, validDraft),
    /INCOMPLETE_TO_PROGRESS/,
  )
  // Missing authorization MUST fail
  assert.throws(
    () => verifyProgressPlan({ ...completePlan, authorization: undefined }, validDraft),
    /INCOMPLETE_TO_PROGRESS/,
  )
})

test('H02 mergeReplanMaterials：同名不同 id/sha256 不误合并、不错标 verified，显式 [] 不回填', () => {
  const seed = [
    { id: 'mat_1', name: '报价单.xlsx', sha256: 'a'.repeat(64), size: '42 KB', kind: '表格', source: 'history', verified: true },
    { id: 'mat_2', name: '访谈纪要.md', sha256: 'b'.repeat(64), size: '18 KB', kind: '文档', source: 'history', verified: true },
    { id: 'mat_1', name: '报价单.xlsx', sha256: 'a'.repeat(64), verified: true }, // duplicate in seed
  ]

  // 1. Omitted meta.materials -> inherits deduplicated verifiable seed materials (verified: true)
  const inherited = mergeReplanMaterials(seed, undefined)
  assert.equal(inherited.length, 2)
  assert.equal(inherited[0].verified, true)
  assert.equal(inherited[1].verified, true)

  // 2. Explicit [] -> returns [], NEVER backfills deleted historical materials!
  const cleared = mergeReplanMaterials(seed, [])
  assert.deepEqual(cleared, [])

  // 3. User deleted mat_2, kept mat_1, and uploaded a NEW file with SAME filename '报价单.xlsx' but DIFFERENT id/sha256!
  const edited = mergeReplanMaterials(seed, [
    { id: 'mat_1', name: '报价单.xlsx', sha256: 'a'.repeat(64) },
    { id: 'local_new', name: '报价单.xlsx', sha256: 'c'.repeat(64) }, // same filename, different id & sha256!
    { id: 'mat_1', name: '报价单.xlsx', sha256: 'a'.repeat(64) }, // exact duplicate should dedup
  ])
  assert.equal(edited.length, 2)
  assert.equal(edited[0].id, 'mat_1')
  assert.equal(edited[0].verified, true)
  assert.equal(edited[1].id, 'local_new')
  assert.equal(edited[1].verified, false) // MUST NOT be falsely marked verified by filename!

  // 4. Same filename with different sha256 (even if id omitted) -> NOT merged and NOT verified!
  const diffSha = mergeReplanMaterials(seed, [
    { name: '报价单.xlsx', sha256: 'a'.repeat(64) },
    { name: '报价单.xlsx', sha256: 'd'.repeat(64) },
  ])
  assert.equal(diffSha.length, 2)
  assert.equal(diffSha[0].verified, true)
  assert.equal(diffSha[1].verified, false)

  // 5. Bare filename (no id, no sha256) against a seed that HAS id+sha256 -> NOT falsely marked verified!
  const bareName = mergeReplanMaterials(seed, [{ name: '报价单.xlsx' }])
  assert.equal(bareName.length, 1)
  assert.equal(bareName[0].verified, false)
})

test('H03 HTTP 安全、严格 CSP 无 unsafe-inline 脚本、client.js 完整导出与防伪造拦截', async (t) => {
  const f = await fixture(mock([v1Node('成品')]))
  t.after(() => f.close())

  // Verify served index.html & strict CSP header (no inline script!)
  const pageRes = await fetch(f.url + '/', { headers: { host: new URL(f.url).host } })
  assert.equal(pageRes.status, 200)
  const csp = pageRes.headers.get('content-security-policy')
  assert.match(csp, /script-src 'self'/)
  assert(!csp.includes("script-src 'self' 'unsafe-inline'"))
  const html = await pageRes.text()
  assert(html.includes('<script type="module" src="/client.js"></script>'))
  assert(!html.includes('import { mountDesktop }'))

  // Verify client.js exposes drafts(), capabilities, info(), correctDecision()
  const c = client(async () => ({}), '【模拟】', [{ id: 'ai.compose', available: true }])
  for (const fn of ['info', 'list', 'drafts', 'plan', 'revise', 'confirm', 'propose', 'done', 'decide', 'correctDecision']) {
    assert.equal(typeof c[fn], 'function', 'client missing ' + fn)
  }
  assert.equal(Array.isArray(c.capabilities), true)

  // Reject forged origin, ruleVersion, trustedRuleVersion, recoverySnapshots via real HTTP
  for (const badMeta of [
    { origin: 'history' },
    { ruleVersion: 'legacy-r2' },
    { trustedRuleVersion: 'legacy-r2' },
    { recoverySnapshots: [] },
  ]) {
    const res = await fetch(f.url + '/api/plan', {
      method: 'POST',
      headers: f.headers,
      body: JSON.stringify({ text: '【模拟】防伪测试', meta: { ...meta(), ...badMeta } }),
    })
    assert.equal(res.status, 409)
    const body = await res.json()
    assert.match(body.error, /FORBIDDEN/)
  }

  // Reject client-supplied recoverySnapshots on /api/decide
  const decRes = await fetch(f.url + '/api/decide', {
    method: 'POST',
    headers: f.headers,
    body: JSON.stringify({
      planId: 'any',
      request: { actor: 'user', command: { type: 'decide', cardId: 'any:1', version: 1, approve: true } },
      meta: { ...meta(1), recoverySnapshots: [{ runId: 'fake' }] },
    }),
  })
  assert.equal(decRes.status, 409)
  assert.equal((await decRes.json()).error, 'FORBIDDEN')
})

test('H04 judgment-bridge 生成完整 profiles 与 options[].ranks 供核心验证撤回资格', () => {
  const bundle = {
    planId: 'p1',
    nodeId: 'n2',
    evidenceVersion: 'ev-2',
    goal: '【模拟】收款工具调研',
    options: [
      { id: 'A', label: '工具 A', summary: '月费 100 元，T+0' },
      { id: 'B', label: '工具 B', summary: '月费 300 元，T+0' },
    ],
    priorities: [
      { id: 'cost', label: '费用优先', description: '月费更低' },
      { id: 'speed', label: '到账速度优先', description: '到账更快' },
    ],
    hardConstraints: [],
    knownPreferences: [],
    evidence: [{ id: 'e1', source: '【模拟】条款 v2', summary: 'A 当天到账且便宜' }],
  }
  const outcome = {
    kind: 'withdraw_question',
    planId: 'p1',
    nodeId: 'n2',
    evidenceVersion: 'ev-2',
    recommendedOptionId: 'A',
    recommendedLabel: '工具 A',
    conditionalConclusion: null,
    usedHardConstraints: [],
    usedPreferences: [],
    preferenceComparisons: [
      { priorityId: 'cost', priorityLabel: '费用优先', topOptionId: 'A', ranking: ['A', 'B'], reason: 'A更省' },
      { priorityId: 'speed', priorityLabel: '到账速度优先', topOptionId: 'A', ranking: ['A', 'B'], reason: '同T+0选更省A' },
    ],
    recommendationDiverges: false,
    onlyLowerRanksDiffer: false,
    missingEvidence: [],
    conflicts: [],
    basis: {
      summary: 'A 费用低且同为当天到账',
      columns: ['工具', '月费', '到账'],
      rows: [['工具 A', '100', 'T+0'], ['工具 B', '300', 'T+0']],
      sources: ['【模拟】条款 v2'],
      gap: null,
      conflict: null,
    },
    decision: null,
    withdrawal: {
      nodeId: 'n2',
      questionVersion: 1,
      originalQuestion: '你更看重费用还是速度？',
      reason: 'A 费用低且同为当天到账',
      evidenceVersion: 'ev-2',
      basis: { summary: 'A 费用低且同为当天到账', columns: ['工具'], rows: [['A']], sources: ['【模拟】条款 v2'], gap: null, conflict: null },
      at: new Date().toISOString(),
      actor: 'system',
      recordedAsUserApproval: false,
      recordedAsUserPreference: false,
      expandsAuthorization: false,
    },
    dependencies: [],
    affectedBranchNodeIds: ['n3'],
    estimatedConclusionMinutes: 3,
    etaDisplay: '约 3 分钟',
    deadlineAtRisk: false,
    call: {},
  }
  const spec = outcomeToDecisionSpec(bundle, outcome, { nodes: [], cards: [] }, 'n2')
  assert.equal(spec.evidenceVersion, 'ev-2')
  assert.equal(spec.profiles.length, 2)
  assert.deepEqual(
    spec.profiles.map((p) => p.winnerOptionId),
    ['A', 'A'],
  )
  assert.equal(spec.options.length, 2)
  assert.deepEqual(spec.options[0].ranks, { cost: 1, speed: 1 })
  assert.deepEqual(spec.options[1].ranks, { cost: 2, speed: 2 })
})

test('H05 真实 HTTP /api/decide 与 /api/correctDecision：含冒号 card.id、QUESTION_WITHDRAWN 透传、版本与幂等校验、R3 误签隔离', async (t) => {
  // Directly seed a real Hive v1 plan into Progress (events.db) + planner SQLite so we test HTTP /api/decide,
  // /api/correctDecision, system/withdrawDecision, and /api/list R3 isolation without depending on unfixed Round-1 toProgress!
  const model = mock([
    v1Node('共用材料', [], '探索', null, 'material'),
    v1Node('确定推荐', [], '反馈', ['每月省 200 元', '提前一天到账'], 'none'),
    v1Node('撰写建议', [1, 2], '交付', null, 'deliverable'),
  ])
  const f = await fixture(model,undefined,undefined,{workspaceId:'offline'})
  t.after(() => f.close())

  // Create real planner draft & approval via native planner, and commit complete Hive v1 PlanInput to Progress
  const key = crypto.randomUUID()
  const engine = f.service.planning.open(key)
  const draft = await engine.plan('【模拟】HTTP 决策撤回与纠正测试', { origin: 'new' })
  const approval = engine.confirm(draft)
  f.service.store.save(draft, key)
  f.service.store.approve(approval)

  const planId = draft.id
  const initialDecisionSpec = {
    questionVersion: 1,
    evidenceVersion: 'ev-1',
    prompt: 'A 每月省 200 元，B 早一天到账。你更看重哪一项？',
    recommendation: '若不影响周转建议选 A',
    recommendedOptionId: 'A',
    hint: '仅对本次计划生效',
    scope: 'plan',
    allowFreeReply: true,
    allowCorrection: true,
    options: [
      { id: 'A', label: '工具 A（每月省 200 元）', note: '每月省 200 元', ranks: { cost: 1, speed: 2 } },
      { id: 'B', label: '工具 B（提前一天到账）', note: '提前一天到账', ranks: { cost: 2, speed: 1 } },
    ],
    profiles: [
      { id: 'cost', label: '费用优先', winnerOptionId: 'A' },
      { id: 'speed', label: '速度优先', winnerOptionId: 'B' },
    ],
    basis: {
      summary: '费用优先选 A，速度优先选 B',
      columns: ['工具', '月费', '到账'],
      rows: [['工具 A', '100', 'T+1'], ['工具 B', '300', 'T+0']],
      sources: ['【模拟】报价单 v1'],
    },
  }
  const createRes = f.service.store.progress.apply(planId, 'create', {
    actor: 'chief',
    command: {
      type: 'create',
      plan: {
        id: planId,
        draftId: draft.id,
        draftRevision: draft.revision,
        origin: 'new',
        ruleVersion: 'hive-v1',
        name: draft.name,
        goal: draft.goal,
        success: draft.success,
        mode: 'delivery',
        deliverables: [{ nodeId: 'n3', title: '撰写建议', purpose: 'deliverable', kind: 'ai', capability: 'ai.compose' }],
        authorization: {
          capabilities: ['ai.compose', 'human.choose', 'human.signoff', 'verify.review'],
          denyToolTags: [],
          scope: 'simulation',
          allowExternalActions: false,
          allowPurchase: false,
        },
        validation: { status: 'valid', repairCount: 0, message: 'ok', canConfirm: true },
        planningCalls: 1,
        nodes: [
          {
            id: 'n1',
            title: '共用材料',
            kind: 'ai',
            executor: 'ai',
            capability: 'ai.compose',
            purpose: 'material',
            reusable: true,
            instruction: draft.nodes[0].instruction,
            policy: '探索',
            why: '共用',
            gate: '核对',
            dependsOn: [],
          },
          {
            id: 'n2',
            title: '确定推荐',
            kind: 'decision',
            executor: 'user',
            capability: 'human.choose',
            instruction: draft.nodes[1].instruction,
            policy: '反馈',
            why: '取舍',
            gate: '确认',
            dependsOn: [],
            choices: ['每月省 200 元', '提前一天到账'],
            decision: initialDecisionSpec,
          },
          {
            id: 'n3',
            title: '撰写建议',
            kind: 'ai',
            executor: 'ai',
            capability: 'ai.compose',
            purpose: 'deliverable',
            reusable: false,
            instruction: draft.nodes[2].instruction,
            policy: '交付',
            why: '交付',
            gate: '签收',
            dependsOn: ['n1', 'n2'],
          },
        ],
      },
    },
  })
  const planCard = createRes.view.cards[0]
  f.service.store.progress.apply(planId, 'approve', {
    actor: 'user',
    command: { type: 'decide', cardId: planCard.id, version: planCard.version, approve: true },
  })

  // Confirm card.id contains colon (<planId>:<seq>)!
  const before = await f.read()
  const decCard = before.cards.find((c) => c.kind === 'decision')
  assert(decCard.id.includes(':'), 'real core card.id must contain colon')
  assert.equal(decCard.decision.questionVersion, 1)
  assert.equal(decCard.decision.evidenceVersion, 'ev-1')

  // Missing version on HTTP /api/decide -> 409 DECISION_VERSION_REQUIRED
  await assert.rejects(
    f.ui.decide(planId, decision(decCard, true, '每月省 200 元'), meta(before.revision)),
    /DECISION_VERSION_REQUIRED/,
  )
  // Stale questionVersion -> 409 STALE_QUESTION_VERSION
  await assert.rejects(
    f.ui.decide(planId, decision(decCard, true, '每月省 200 元'), {
      ...meta(before.revision),
      questionVersion: 2,
      evidenceVersion: 'ev-1',
    }),
    /STALE_QUESTION_VERSION/,
  )

  // System withdraws decision via Progress withdrawDecision with full profiles & ranks
  const convergedSpec = {
    ...initialDecisionSpec,
    evidenceVersion: 'ev-2',
    recommendation: '工具 A',
    recommendedOptionId: 'A',
    options: [
      { id: 'A', label: '工具 A', note: '工具 A', ranks: { cost: 1, speed: 1 } },
      { id: 'B', label: '工具 B', note: '工具 B', ranks: { cost: 2, speed: 2 } },
    ],
    profiles: [
      { id: 'cost', label: '费用优先', winnerOptionId: 'A' },
      { id: 'speed', label: '速度优先', winnerOptionId: 'A' },
    ],
    basis: {
      summary: 'A 当天到账且便宜 200 元，取舍消失',
      columns: ['工具', '月费', '到账'],
      rows: [['工具 A', '100', 'T+0'], ['工具 B', '300', 'T+0']],
      sources: ['【模拟】条款 v2'],
    },
  }
  f.service.withdrawDecision(planId, {
    cardId: decCard.id,
    version: decCard.version,
    questionVersion: 1,
    evidenceVersion: 'ev-2',
    reason: '已核实工具 A 也能当天到账且每月省 200 元',
    recommendation: '工具 A',
    recommendedOptionId: 'A',
    basis: convergedSpec.basis,
    decision: convergedSpec,
  })

  // Stale HTTP /api/decide against withdrawn card -> 409 QUESTION_WITHDRAWN with withdrawal payload!
  const staleRes = await fetch(f.url + '/api/decide', {
    method: 'POST',
    headers: f.headers,
    body: JSON.stringify({
      planId,
      request: decision(decCard, true, '提前一天到账'),
      meta: { ...meta(before.revision), questionVersion: 1, evidenceVersion: 'ev-1' },
    }),
  })
  assert.equal(staleRes.status, 409)
  const staleJson = await staleRes.json()
  assert.equal(staleJson.error, 'QUESTION_WITHDRAWN')
  assert.equal(staleJson.withdrawal.actor, 'system')
  assert.equal(staleJson.withdrawal.evidenceVersion, 'ev-2')

  // Wait until n1 & n3 finish and signoff card appears (verify withdrawal NEVER recorded as user preference)
  const afterWithdraw = await f.wait((p) => p.cards.some((c) => c.kind === 'signoff'))
  assert.equal(afterWithdraw.withdrawals.length, 1)
  assert.equal(afterWithdraw.withdrawals[0].actor, 'system')
  assert.equal(afterWithdraw.preferences?.length ?? 0, 0)
  assert.equal(afterWithdraw.nodes[0].runs.length, 1)
  assert.equal(afterWithdraw.nodes[2].runs.length, 1)

  // HTTP /api/correctDecision: reject stale questionVersion / stale evidenceVersion / undeclared keys
  await assert.rejects(
    f.ui.correctDecision(
      planId,
      { actor: 'user', command: { type: 'correctDecision', nodeId: 'n2', questionVersion: 9, evidenceVersion: 'ev-2', note: '改选 B' } },
      meta(afterWithdraw.revision),
    ),
    /STALE_QUESTION_VERSION/,
  )
  await assert.rejects(
    f.ui.correctDecision(
      planId,
      { actor: 'user', command: { type: 'correctDecision', nodeId: 'n2', questionVersion: 1, evidenceVersion: 'ev-1', note: '改选 B' } },
      meta(afterWithdraw.revision),
    ),
    /STALE_EVIDENCE_VERSION/,
  )

  // Valid HTTP /api/correctDecision: idempotent by requestId, REQUEST_COLLISION on different payload, reopens ONLY downstream n3!
  const corrMeta = meta(afterWithdraw.revision)
  const corrReq = {
    actor: 'user',
    command: { type: 'correctDecision', nodeId: 'n2', questionVersion: 1, evidenceVersion: 'ev-2', note: '改选工具 B' },
  }
  const corrReceipt = await f.ui.correctDecision(planId, corrReq, corrMeta)
  assert.deepEqual(await f.ui.correctDecision(planId, corrReq, corrMeta), corrReceipt)
  await assert.rejects(
    f.ui.correctDecision(
      planId,
      { ...corrReq, command: { ...corrReq.command, note: '另一意见' } },
      corrMeta,
    ),
    /REQUEST_COLLISION/,
  )

  const afterCorr = await f.wait((p) => p.nodes[2].version === 2 && p.cards.some((c) => c.kind === 'signoff'))
  assert.equal(afterCorr.nodes[0].runs.length, 1) // shared material untouched!
  assert.equal(afterCorr.nodes[1].decisionRecord.actor, 'user')
  assert.equal(afterCorr.nodes[1].decisionRecord.outcome, 'corrected')
  assert.equal(afterCorr.nodes[2].version, 2)
  assert.equal(afterCorr.nodes[2].runs.length, 2)
  assert.equal(afterCorr.preferences.length, 1)
  assert.equal(afterCorr.preferences[0].source, 'user_correction')

  // Also mount R3 mis-signed sample into same workspace events.db -> list() isolates R3 while healthy plan remains readable!
  const sampleDir = join(import.meta.dirname, '../fixtures/regression/samples')
  const dir = f.dir
  f.close()
  const targetDb = new DatabaseSync(join(dir, 'events.db'))
  const insert = targetDb.prepare('INSERT INTO progress_events VALUES(?,?,?,?,?,?)')
  const r3Copy = join(dir, 'copy-r3-mixed.db')
  copyFileSync(join(sampleDir, 'r3-mixed.db'), r3Copy)
  const src = new DatabaseSync(r3Copy, { readOnly: true })
  const rows = src.prepare('SELECT * FROM progress_events ORDER BY revision ASC').all()
  src.close()
  for (const r of rows) {
    insert.run(r.workspace, r.plan, r.revision, r.id, r.request, r.body)
  }
  targetDb.close()

  const g = await fixture(model, f.ui.source, dir, {workspaceId:'offline'})
  t.after(() => g.close())
  const allPlans = await g.ui.list()
  assert.equal(allPlans.length, 2)
  const iso = allPlans.find((x) => x.id === 'p')
  const ok = allPlans.find((x) => x.id === planId)
  assert.equal(iso.isolated, true)
  assert.equal(iso.readOnly, true)
  assert.equal(iso.isolationReason, 'PREVIEW_MISMATCH')
  assert.deepEqual(iso.signed, [])
  assert.equal(ok.isolated, false)
  assert.equal(ok.nodes[2].version, 2)
  await assert.rejects(
    g.ui.correctDecision(
      iso.id,
      { actor: 'user', command: { type: 'correctDecision', nodeId: 'n1', questionVersion: 1, evidenceVersion: 'ev-1', note: 'x' } },
      meta(iso.revision),
    ),
    /ISOLATED_PLAN/,
  )
  writeFileSync(
    join(OUT_DIR, 'host-isolated-evidence.json'),
    JSON.stringify(
      {
        source: g.ui.source,
        colonCardId: decCard.id,
        staleWithdrawStatus: staleRes.status,
        staleWithdrawPayload: staleJson,
        corrReceipt,
        isolatedSummary: { id: iso.id, isolated: iso.isolated, isolationReason: iso.isolationReason, signed: iso.signed.length },
      },
      null,
      2,
    ) + '\n',
  )
})
