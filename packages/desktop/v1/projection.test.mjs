import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  toTimeline,
  toDraftView,
  reviewCard,
  matchesReview,
  decisionRequest,
  buildProposeRequest,
} from '../projection.js'
import { activeGroups } from '../timeline/timeline.js'

const sha = (s) => createHash('sha256').update(s).digest('hex')

function makeReconciledPlan() {
  const planId = '3d2b9a10-0000-4000-8000-000000000001'
  const textA = '【模拟】第一版稿件内容'
  const digestA = sha(textA)
  const runA = '01MAEJPGVF6FS9RGVGW107T6N3'
  const runB = '01MAEJPJ3YXE5AC2XC77HRWBW0'
  const evRec = '01MAEJPJ3SGT33ADKE1C2SD64X'
  const evVer = '01MAEJPJ3VA12JXTMTCZNCBX1G'

  return {
    id: planId,
    name: '【模拟】核回后返工恢复计划',
    goal: '【模拟】核对恢复顺序与凭据',
    stage: 'active',
    revision: 8,
    needsReview: true,
    cards: [
      {
        id: `${planId}:3`,
        version: 3,
        kind: 'recovery',
        nodeId: 'n1',
        runId: runB,
        targets: ['n1'],
        recovery: {
          action: 'manual',
          stopSource: 'user',
          oldRunId: runB,
          callId: 'call-b-2',
          runIds: [runB],
        },
        recoveryEvidence: {
          planId,
          nodeId: 'n1',
          version: 2,
          revision: 8,
          evidenceDigest: sha('evidence-1'),
          requiredRunIds: [runB],
        },
      },
    ],
    nodes: [
      {
        id: 'n1',
        title: '【模拟】撰写成品',
        policy: '交付',
        kind: 'ai',
        phase: 'unresolved',
        status: 'waiting',
        version: 2,
        runId: runB,
        approvalCardId: `${planId}:1`,
        dependsOn: [],
        runs: [
          { id: runA, version: 1, start: '2026-12-22T01:00:00Z', end: '2026-12-22T01:01:00Z', reason: 'interrupted' },
          { id: runB, version: 2, start: '2026-12-22T01:02:00Z', end: '2026-12-22T01:03:00Z', reason: 'interrupted' },
        ],
        outputs: [
          {
            runId: runA,
            version: 1,
            at: '2026-12-22T01:01:10Z',
            summary: '【模拟】原稿',
            check: { ok: false, reason: '【模拟】未通过，返工' },
            artifacts: [{ path: 'a.txt', sha256: digestA, text: textA }],
          },
        ],
        executions: [
          {
            id: runA,
            version: 1,
            reason: 'interrupted',
            state: 'ready',
            snapshotAvailable: true,
            call: { id: 'call-a-1' },
            approvalCardId: `${planId}:1`,
            artifact: { sha256: digestA },
            reconciliation: {
              planId,
              eventId: evRec,
              runId: runA,
              version: 1,
              callId: 'call-a-1',
              sha256: digestA,
              verifyEventId: evVer,
              ok: false,
              dispatchRevision: 3,
              reconcileRevision: 5,
              verifyRevision: 6,
              successorRunId: runB,
              successorVersion: 2,
              successorDispatchRevision: 7,
              reason: '【模拟】核对原稿',
              verifyReason: '【模拟】未通过，返工',
              events: [
                { revision: 3, eventId: runA, type: 'dispatch', nodeId: 'n1', runId: runA, version: 1 },
                { revision: 5, eventId: evRec, type: 'reconcile', nodeId: 'n1', runId: runA, version: 1, reason: '【模拟】核对原稿', sha256: digestA },
                { revision: 6, eventId: evVer, type: 'verify', nodeId: 'n1', runId: runA, version: 1, ok: false, reason: '【模拟】未通过，返工' },
                { revision: 7, eventId: runB, type: 'dispatch', nodeId: 'n1', runId: runB, version: 2 },
              ],
            },
          },
          {
            id: runB,
            version: 2,
            reason: 'interrupted',
            state: 'running',
            snapshotAvailable: true,
            call: { id: 'call-b-2' },
            approvalCardId: `${planId}:1`,
          },
        ],
      },
    ],
  }
}

test('toDraftView enforces pre-confirm validation gate (P01-P04)', () => {
  const base = {
    id: 'draft-1',
    revision: 1,
    origin: 'new',
    ruleVersion: 'hive-v1',
    name: '【模拟】收款工具调研',
    goal: '【模拟】调研三款收款工具',
    success: '输出一页选型建议',
    minutes: 25,
    mode: 'delivery',
    nodes: [
      { id: 'n1', title: '核对报价', purpose: 'material', policy: '探索', minutes: 10, dependsOn: [] },
      { id: 'n2', title: '一页选型建议', purpose: 'deliverable', policy: '交付', minutes: 15, dependsOn: ['n1'] },
    ],
  }

  // Missing validation -> MUST block confirm
  const noVal = toDraftView(base)
  assert.equal(noVal.canConfirm, false)
  assert.equal(noVal.validation.status, 'missing')

  // Valid status ('valid' per PROTOCOL.md 7.1) -> canConfirm = true
  const valid = toDraftView({
    ...base,
    validation: { status: 'valid', repairCount: 1, message: '校验通过', canConfirm: true },
  })
  assert.equal(valid.canConfirm, true)
  assert.equal(valid.validation.status, 'ok')
  assert.equal(valid.validation.repairCount, 1)
  assert.equal(valid.deliverables.length, 1)
  assert.strictEqual(valid.raw.id, base.id)

  // Clarification needed ('needs_clarification') -> blocked
  const amb = toDraftView({
    ...base,
    validation: {
      status: 'needs_clarification',
      repairCount: 1,
      question: '对比表也要交付吗？',
      choices: ['仅交建议', '两件都交付'],
      missing: [{ nodeId: 'n1', field: 'purpose', reason: '需明确成品或素材' }],
      canConfirm: false,
    },
  })
  assert.equal(amb.canConfirm, false)
  assert.equal(amb.validation.status, 'ambiguous')
  assert.equal(amb.validation.choices.length, 2)
  assert.equal(amb.validation.missing.length, 1)

  // Timeout -> blocked even if nodes empty, preserves message
  const timeout = toDraftView({
    ...base,
    nodes: [],
    validation: { status: 'timeout', message: '计划已保留，暂时没能核对交付内容', canConfirm: false },
  })
  assert.equal(timeout.canConfirm, false)
  assert.match(timeout.validation.blockReason, /计划已保留/)

  // Legacy / history / legacy_event origin -> NEVER confirmable as new draft
  for (const org of ['legacy', 'history', 'legacy_event']) {
    const legacy = toDraftView({
      ...base,
      origin: org,
      validation: { status: 'valid', canConfirm: true },
    })
    assert.equal(legacy.canConfirm, false, `Origin ${org} must be blocked`)
  }

  // Planner native statuses: 'repaired' (valid + canConfirm), 'unavailable' (timeout), 'needs_revision' (blocked + suggestions), progress 'needs_repair'
  const repaired = toDraftView({
    ...base,
    validation: { status: 'repaired', repairCount: 1, message: '自动补齐通过', canConfirm: true },
  })
  assert.equal(repaired.canConfirm, true)
  assert.equal(repaired.validation.status, 'ok')

  const unavailable = toDraftView({
    ...base,
    nodes: [],
    validation: { status: 'unavailable', message: '计划已保留，暂时没能核对交付内容', canConfirm: false },
  })
  assert.equal(unavailable.canConfirm, false)
  assert.equal(unavailable.validation.status, 'timeout')

  const needsRev = toDraftView({
    ...base,
    validation: {
      status: 'needs_revision',
      repairCount: 1,
      message: '缺少成品节点',
      suggestions: [{ action: 'add', summary: '补充撰写成品步骤', reason: '交付型任务需要成品' }],
      canConfirm: false,
    },
  })
  assert.equal(needsRev.canConfirm, false)
  assert.equal(needsRev.validation.suggestions.length, 1)

  const needsRepair = toDraftView({
    ...base,
    validation: { status: 'needs_repair', repairCount: 0, message: '待补齐用途', canConfirm: false },
  })
  assert.equal(needsRepair.canConfirm, false)
})

test('toTimeline projects withdrawals, shared materials, and isolated records (Q06-Q10, D05)', () => {
  const isoPlan = toTimeline({
    id: 'legacy-r3',
    name: '【模拟】R3无用途旁支',
    goal: '【模拟】两稿加旁支参考',
    stage: 'isolated',
    revision: 13,
    origin: 'history',
    ruleVersion: 'unknown',
    readOnly: true,
    isolated: true,
    isolationReason: 'PREVIEW_MISMATCH',
    cards: [{ id: 'fake', kind: 'signoff', version: 1, targets: [], manifest: [] }],
    verifiableHistory: {
      eventCount: 13,
      errorCode: 'PREVIEW_MISMATCH',
      materials: [],
      canReplanCopy: true,
      rawEventsSha256: sha('events'),
    },
  })
  assert.equal(isoPlan.isolated, true)
  assert.equal(isoPlan.readOnly, true)
  assert.equal(isoPlan.cards.length, 0)
  assert.equal(isoPlan.isWaiting, false)
  assert.equal(isoPlan.verifiableHistory.canReplanCopy, true)

  // Isolated with insufficient history (canReplanCopy = false)
  const insuff = toTimeline({
    id: 'legacy-insuff',
    name: '【模拟】资料不足旧库',
    goal: '',
    stage: 'isolated',
    revision: 2,
    readOnly: true,
    isolated: true,
    isolationReason: 'AMBIGUOUS_LEGACY_RULES',
    verifiableHistory: {
      eventCount: 2,
      errorCode: 'AMBIGUOUS_LEGACY_RULES',
      materials: [],
      decisions: [],
      canReplanCopy: false,
      insufficientReason: '缺少可核实的原目标与材料，无法还原',
      rawEventsSha256: sha('ev2'),
    },
  })
  assert.equal(insuff.verifiableHistory.canReplanCopy, false)
  assert.match(insuff.verifiableHistory.insufficientReason, /无法还原/)

  const active = toTimeline({
    id: 'p-q',
    name: '【模拟】收款工具调研',
    stage: 'active',
    revision: 7,
    cards: [
      {
        id: 'c-w',
        version: 1,
        kind: 'decision',
        nodeId: 'n3',
        status: 'withdrawn',
        withdrawal: {
          questionVersion: 1,
          originalQuestion: 'A 省 200 元，B 快一天，选哪个？',
          reason: 'A 也能当天到账',
          evidenceVersion: 'ev-2',
          basis: { summary: 'A 同速且省 200 元', columns: ['工具', '月费'], rows: [['A', '400']] },
          at: '2026-12-22T02:15:00Z',
          actor: 'system',
        },
      },
    ],
    nodes: [
      { id: 'n1', title: '核对报价', policy: '探索', purpose: 'material', status: 'done', dependsOn: [] },
      { id: 'n3', title: '确定推荐', policy: '反馈', status: 'done', dependsOn: ['n1'] },
      { id: 'n4', title: '撰写建议', policy: '交付', purpose: 'deliverable', status: 'running', dependsOn: ['n1', 'n3'] },
    ],
  })
  // Withdrawn card excluded from active cards, recorded under withdrawals & node.withdrawal
  assert.equal(active.cards.length, 0)
  assert.equal(active.withdrawals.length, 1)
  assert.equal(active.withdrawals[0].actor, 'system')
  assert.equal(active.withdrawals[0].basisDetail.rows[0][0], 'A')
  assert.equal(active.nodes[1].withdrawal.reason, 'A 也能当天到账')
  assert.equal(active.sharedMaterialState.ready, true)

  // Option-exclusive node MUST NOT be treated as reusable shared material (Q06)
  const optExcl = toTimeline({
    id: 'p-opt',
    name: '【模拟】选项专属隔离',
    stage: 'active',
    revision: 2,
    nodes: [
      { id: 'n1', title: '共用报价', policy: '探索', purpose: 'material', reusable: true, status: 'done', dependsOn: [] },
      { id: 'n2', title: '为方案 B 购买报告', policy: '交付', purpose: 'material', optionExclusive: true, requiresExplicitAuthorization: true, status: 'planned', dependsOn: [] },
    ],
  })
  assert.equal(optExcl.nodes[0].reusable, true)
  assert.equal(optExcl.nodes[1].reusable, false)
  assert.equal(optExcl.nodes[1].optionExclusive, true)
})

test('reviewCard handles both R4 ordinary decision and V1 versioned preference decision (Q02/Q04)', () => {
  const r4Plan = toTimeline({
    id: 'p-r4',
    name: '【模拟】普通 R4 决策',
    stage: 'active',
    revision: 2,
    cards: [{ id: 'd1', kind: 'decision', version: 1, nodeId: 'n1', targets: [] }],
    nodes: [
      {
        id: 'n1',
        title: '选形式',
        policy: '结果',
        kind: 'decision',
        phase: 'waiting_human',
        capability: 'human.choose',
        status: 'waiting',
        choices: ['自由交流', '主题共读'],
        dependsOn: [],
      },
    ],
  })
  const r4Rev = reviewCard(r4Plan, r4Plan.cards[0])
  assert.equal(r4Rev.available, true)
  assert.equal(r4Rev.isVersionedPreference, false)
  assert.equal(r4Rev.submitMeta, null)

  // Versioned preference decision with gap -> blocked
  const gapPlan = toTimeline({
    id: 'p-gap',
    name: '【模拟】缺证暂停',
    stage: 'active',
    revision: 3,
    cards: [
      {
        id: 'd2',
        kind: 'decision',
        version: 1,
        nodeId: 'n1',
        targets: [],
        decision: {
          questionVersion: 1,
          evidenceVersion: 'ev-1',
          prompt: '选哪个？',
          options: [{ id: 'a', label: 'A', note: '选 A' }, { id: 'b', label: 'B', note: '选 B' }],
          basis: { gap: '缺少 B 含税报价' },
        },
      },
    ],
    nodes: [
      {
        id: 'n1',
        title: '确定推荐',
        policy: '反馈',
        kind: 'decision',
        phase: 'waiting_human',
        capability: 'human.choose',
        status: 'waiting',
        choices: ['选 A', '选 B'],
        dependsOn: [],
      },
    ],
  })
  const gapRev = reviewCard(gapPlan, gapPlan.cards[0])
  assert.equal(gapRev.blockedByEvidence, true)
  assert.equal(gapRev.available, false)

  // Versioned preference decision ready -> submits meta.questionVersion & meta.evidenceVersion
  delete gapPlan.cards[0].decision.basis.gap
  const okRev = reviewCard(gapPlan, gapPlan.cards[0])
  assert.equal(okRev.available, true)
  assert.deepEqual(okRev.submitMeta, { questionVersion: 1, evidenceVersion: 'ev-1' })

  // Missing evidenceVersion on versioned preference -> blocked
  delete gapPlan.cards[0].decision.evidenceVersion
  const badVerRev = reviewCard(gapPlan, gapPlan.cards[0])
  assert.equal(badVerRev.available, false)
})

test('R01 已核回 A，返工 B 中断时仅核对 B', () => {
  // 1. Valid reconciled A + interrupted B -> lists ONLY [B]
  const validPlan = toTimeline(makeReconciledPlan())
  const validReview = reviewCard(validPlan, validPlan.cards[0])
  assert.equal(validReview.available, true)
  assert.deepEqual(validReview.runIds, ['01MAEJPJ3YXE5AC2XC77HRWBW0'])
  assert.ok(validReview.evidenceDigest)
})

function makeUnresolvedGap() {
  const unresolved = makeReconciledPlan()
  unresolved.nodes[0].version = 1
  unresolved.nodes[0].runs[1].version = 1
  unresolved.nodes[0].executions[0].state = 'running'
  delete unresolved.nodes[0].executions[0].reconciliation
  delete unresolved.nodes[0].executions[0].artifact
  unresolved.nodes[0].executions[1] = { id: unresolved.nodes[0].runs[1].id, version: 1, snapshotAvailable: false }
  unresolved.cards[0].recovery = {
    action: 'manual',
    stopSource: 'user',
    oldRunId: unresolved.nodes[0].runs[0].id,
    callId: 'call-a-1',
    runIds: [unresolved.nodes[0].runs[0].id, unresolved.nodes[0].runs[1].id],
  }
  unresolved.cards[0].recoveryEvidence.version = 1
  unresolved.cards[0].recoveryEvidence.requiredRunIds = unresolved.cards[0].recovery.runIds
  return unresolved
}

// 2026-12-24 主脑裁决：与定稿第 R02 条冲突。旧样本缺少 B 的执行结束原因，不能开放核实。
test.skip('旧断言：B 缺少执行结束原因仍允许按序核对 A、B', () => {
  const unresolved = makeUnresolvedGap()
  const unresReview = reviewCard(toTimeline(unresolved), unresolved.cards[0])
  assert.equal(unresReview.available, true)
  assert.deepEqual(unresReview.runIds, unresolved.cards[0].recovery.runIds)
})

test('R02 未决 A 后 B 缺少执行结束原因，禁止批准且不提供核对清单', () => {
  const unresolved = makeUnresolvedGap()
  const review = reviewCard(toTimeline(unresolved), unresolved.cards[0])
  assert.equal(review.available, false)
  assert.deepEqual(review.runIds, [])
  assert.match(review.recoveryReason, /暂时无法确认上次执行状态.*原因/)
})

test('R01 未决 A 后 B 尚未登记快照，结束原因可核实时依次核对 A、B', () => {
  const unresolved = makeUnresolvedGap()
  const node = unresolved.nodes[0]
  node.executions[1].reason = node.runs[1].reason
  const review = reviewCard(toTimeline(unresolved), unresolved.cards[0])
  assert.equal(review.available, true)
  assert.deepEqual(review.runIds, node.runs.map(run => run.id))
})

test('R02 核回凭据、原因和事件顺序必须可核实', () => {
  // 3. Tamper matrix (R02): EVERY negative mutation MUST fail closed!
  const mutations = [
    ['missing planId', (p) => { delete p.nodes[0].executions[0].reconciliation.planId }],
    ['wrong planId', (p) => { p.nodes[0].executions[0].reconciliation.planId = 'other-plan' }],
    ['missing reason', (p) => { p.nodes[0].executions[0].reconciliation.reason = '' }],
    ['missing verifyReason', (p) => { p.nodes[0].executions[0].reconciliation.verifyReason = '' }],
    ['missing output.check.reason', (p) => { p.nodes[0].outputs[0].check.reason = '' }],
    ['mismatched verifyReason vs output.check.reason', (p) => { p.nodes[0].outputs[0].check.reason = '其他原因' }],
    ['swapped eventId and verifyEventId', (p) => {
      const r = p.nodes[0].executions[0].reconciliation
      ;[r.eventId, r.verifyEventId] = [r.verifyEventId, r.eventId]
    }],
    ['swapped reconcileRevision and verifyRevision', (p) => {
      const r = p.nodes[0].executions[0].reconciliation
      ;[r.reconcileRevision, r.verifyRevision] = [r.verifyRevision, r.reconcileRevision]
    }],
    ['equal reconcileRevision and verifyRevision', (p) => {
      p.nodes[0].executions[0].reconciliation.verifyRevision = 5
    }],
    ['missing events[]', (p) => { delete p.nodes[0].executions[0].reconciliation.events }],
    ['reordered events[]', (p) => {
      const evs = p.nodes[0].executions[0].reconciliation.events
      ;[evs[1], evs[2]] = [evs[2], evs[1]]
    }],
    ['wrong successorRunId', (p) => { p.nodes[0].executions[0].reconciliation.successorRunId = 'wrong-run' }],
    ['wrong successorVersion', (p) => { p.nodes[0].executions[0].reconciliation.successorVersion = 9 }],
    ['missing snapshot on A', (p) => { p.nodes[0].executions[0].snapshotAvailable = false }],
    ['wrong sha256', (p) => { p.nodes[0].executions[0].reconciliation.sha256 = sha('other') }],
    ['wrong recoveryEvidence requiredRunIds', (p) => { p.cards[0].recoveryEvidence.requiredRunIds = ['wrong'] }],
  ]

  for (const [label, mutate] of mutations) {
    const mutated = makeReconciledPlan()
    mutate(mutated)
    const rev = reviewCard(toTimeline(mutated), mutated.cards[0])
    assert.equal(rev.available, false, `Expected failure for: ${label}`)
    assert.deepEqual(rev.runIds, [], `Expected empty runIds for: ${label}`)
    assert.match(rev.recoveryReason, /暂时无法确认上次执行状态/, `Expected standard message for: ${label}`)
  }
})

test('signoff manifest strictly separates deliverables from materials, checks, exports, and history (D02)', () => {
  const txt1 = '【模拟】选型建议正文'
  const txt2 = '【模拟】三款工具对比表正文'
  const matTxt = '【模拟】报价原始素材'
  const chkTxt = '【模拟】检查日志'
  const oldTxt = '【模拟】历史旧版建议'
  const plan = toTimeline({
    id: 'p-d02',
    name: '【模拟】双稿加素材检查',
    stage: 'active',
    revision: 10,
    cards: [
      {
        id: 's1',
        kind: 'signoff',
        version: 2,
        targets: ['n2', 'n3'],
        manifest: [
          { nodeId: 'n2', runId: 'r-n2-v2', version: 2, path: '建议.md', sha256: sha(txt1) },
          { nodeId: 'n3', runId: 'r-n3-v1', version: 1, path: '对比表.md', sha256: sha(txt2) },
        ],
      },
    ],
    nodes: [
      {
        id: 'n1',
        title: '报价素材',
        policy: '探索',
        purpose: 'material',
        status: 'done',
        version: 1,
        current: 'r-n1-v1',
        dependsOn: [],
        outputs: [{ runId: 'r-n1-v1', version: 1, summary: '素材', artifacts: [{ path: '素材.md', sha256: sha(matTxt), text: matTxt }] }],
      },
      {
        id: 'n2',
        title: '选型建议',
        policy: '交付',
        purpose: 'deliverable',
        status: 'done',
        version: 2,
        current: 'r-n2-v2',
        dependsOn: ['n1'],
        outputs: [
          { runId: 'r-n2-v1', version: 1, summary: '旧版', artifacts: [{ path: '建议.md', sha256: sha(oldTxt), text: oldTxt }] },
          { runId: 'r-n2-v2', version: 2, summary: '新版', artifacts: [{ path: '建议.md', sha256: sha(txt1), text: txt1 }] },
        ],
      },
      {
        id: 'n3',
        title: '对比表',
        policy: '交付',
        purpose: 'deliverable',
        status: 'done',
        version: 1,
        current: 'r-n3-v1',
        dependsOn: ['n1'],
        outputs: [{ runId: 'r-n3-v1', version: 1, summary: '表', artifacts: [{ path: '对比表.md', sha256: sha(txt2), text: txt2 }] }],
      },
      {
        id: 'n4',
        title: '校验检查',
        policy: '反馈',
        purpose: 'check',
        status: 'done',
        version: 1,
        current: 'r-n4-v1',
        dependsOn: ['n2'],
        outputs: [{ runId: 'r-n4-v1', version: 1, summary: '通过', check: { ok: true, reason: '一致' }, artifacts: [{ path: 'check.txt', sha256: sha(chkTxt), text: chkTxt }] }],
      },
    ],
  })

  const rev = reviewCard(plan, plan.cards[0])
  assert.equal(rev.complete, true)
  assert.equal(rev.files.length, 2)
  assert.equal(rev.referenceMaterials.length, 1)
  assert.equal(rev.checkLogs.length, 1)
  assert.equal(rev.historicalOutputs.length, 1)

  // Verify activeGroups policy deduplication (4 strategies across 5 targets)
  const now = Date.now()
  const stratNodes = [
    { id: 'a', title: '目标1', policy: '探索', status: 'running' },
    { id: 'b', title: '目标2', policy: '交付', status: 'running' },
    { id: 'c', title: '目标3', policy: '交付', status: 'running' },
    { id: 'd', title: '目标4', policy: '指标', status: 'waiting', activeTarget: true },
    { id: 'e', title: '目标5', policy: '反馈', status: 'waiting', observing: true },
  ]
  const g = activeGroups(stratNodes, now)
  assert.equal(g.size, 4)
  assert.equal([...g.values()].flat().length, 5)

  // Verify buildProposeRequest rejects running/done nodes and accepts unstarted AI nodes
  const propPlan = toTimeline({
    id: 'p-prop',
    name: '【模拟】微调检查',
    stage: 'active',
    revision: 4,
    nodes: [
      { id: 'run1', title: '运行中', policy: '探索', kind: 'ai', phase: 'running', status: 'running', runs: [{ id: 'r1', version: 1, start: '2026-12-22T01:00:00Z' }], dependsOn: [] },
      { id: 'todo1', title: '未开始', policy: '交付', kind: 'ai', phase: 'pending', status: 'planned', runs: [], dependsOn: ['run1'] },
    ],
  })
  assert.throws(() => buildProposeRequest(propPlan, 'run1', '改指令', '原因'))
  const req = buildProposeRequest(propPlan, 'todo1', '补充预算明细', '新增预算要求')
  assert.equal(req.command.type, 'propose')
  assert.equal(req.command.revision, 4)
})
