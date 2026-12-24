// Reproduces all 18 audit items from /tmp/hive54-planner-r1-audit-00c9317b5c6e.md
// Usage: node --experimental-strip-types v1-rework2-repro.mjs <before|after> <output-jsonl-path>
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  planner,
  toProgress,
  verifyEventStream,
} from './planner.ts'

const phase = process.argv[2] ?? 'before'
assert.ok(['before', 'after'].includes(phase))
const outPath = resolve(process.argv[3] ?? `/tmp/v1-rework2-${phase}.jsonl`)
const records = []
const emit = (item, data) => {
  const row = { at: new Date().toISOString(), phase, item, ...data }
  records.push(row)
  console.log(JSON.stringify(row))
}

const okResp = (value) => ({
  value,
  model: 'fixture-rw2',
  session: 'sim-rw2',
  usage: { input_tokens: 60, output_tokens: 25 },
  cost: null,
})

const makeNode = (overrides = {}) => ({
  title: '【模拟】撰写建议',
  instruction: '输出一页建议',
  minutes: 5,
  policy: '交付',
  why: '交付成果',
  gate: '预览签收',
  capability: 'ai.compose',
  purpose: 'deliverable',
  depends: [],
  choices: [],
  seconds: 0,
  modelTier: 'cheap',
  ...overrides,
})

const makePlan = (nodes, overrides = {}) => ({
  name: '【模拟】返工二轮复现',
  goal: '【模拟】验证全部 18 项复审问题',
  success: '全部边界成立',
  mode: 'delivery',
  minutes: 15,
  limitation: '仅【模拟】',
  nodes,
  ...overrides,
})

const baseBundle = (overrides = {}) => ({
  planId: 'plan-rw2',
  nodeId: 'n3',
  evidenceVersion: 'ev-1',
  goal: '【模拟】选型比较',
  options: [
    { id: 'A', label: '工具 A' },
    { id: 'B', label: '工具 B' },
  ],
  priorities: [
    { id: 'cost', label: '费用优先', description: '月费最低' },
    { id: 'speed', label: '速度优先', description: '到账最快' },
  ],
  hardConstraints: [],
  knownPreferences: [],
  evidence: [
    { id: 'e1', source: '【模拟】报价A', checkedAt: '2026-12-22', optionId: 'A', summary: '100元 T+1', appliesToPlan: true, verified: true },
    { id: 'e2', source: '【模拟】报价B', checkedAt: '2026-12-22', optionId: 'B', summary: '300元 T+0', appliesToPlan: true, verified: true },
  ],
  ...overrides,
})

const trySync = (fn) => {
  try {
    return { ok: true, value: fn() }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

const tryAsync = async (fn) => {
  try {
    return { ok: true, value: await fn() }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

const dir = mkdtempSync(join(tmpdir(), 'hive-rw2-repro-'))

try {
  // === 1-R1: toProgress preserves verified & content, while keeping body out of fromSummary & model prompt ===
  {
    const prompts = []
    const model = async (prompt) => {
      prompts.push(prompt)
      return okResp(makePlan([makeNode()]))
    }
    const p = planner(model)
    const secretBody = 'BODY_ONLY_MATERIAL_SECRET_ROW_987654'
    const draft = await p.plan('【模拟】材料核实与正文隔离', {
      fromPlanId: 'old-mat-1',
      fromRevision: 2,
      fromSummary: {
        planId: 'old-mat-1',
        revision: 2,
        materials: [
          {
            id: 'm1',
            name: '报价单.xlsx',
            size: 1024,
            source: 'local_mock',
            sha256: 'sha-m1',
            verified: true,
            content: secretBody,
          },
        ],
      },
    })
    const mapped = toProgress(draft)
    emit('1-R1-materials-verified-and-content-isolation', {
      mappedMaterialVerified: mapped.materials?.[0]?.verified ?? null,
      mappedMaterialHasContent: mapped.materials?.[0]?.content === secretBody,
      mappedFromSummaryVerified: mapped.fromSummary?.materials?.[0]?.verified ?? null,
      fromSummaryLeaksContent: draft.fromSummary?.materials?.[0]?.content !== undefined,
      modelPromptLeaksContent: prompts.some((pr) => pr.includes(secretBody)),
    })
    p.close()
  }

  // === 1-R2: toProgress preserves validation.status='repaired' ===
  {
    const model = async (_prompt, schema) => {
      if ('ambiguous' in schema.properties) {
        return okResp({
          ambiguous: false,
          question: '',
          choices: [],
          patches: [{ nodeIndex: 1, purpose: 'deliverable' }],
          suggestions: [],
          reason: '补齐成品用途',
        })
      }
      return okResp(makePlan([makeNode({ purpose: undefined })]))
    }
    const p = planner(model)
    const draft = await p.plan('【模拟】测试 repaired 透传')
    const mapped = toProgress(draft)
    emit('1-R2-repaired-status-preserved', {
      draftStatus: draft.validation.status,
      mappedStatus: mapped.validation.status,
    })
    p.close()
  }

  // === 12-P1 & 12-P2: material dedup & verified trust elevation & synthetic id collision ===
  {
    const model = async () => okResp(makePlan([makeNode()]))
    // 12-P1(a): same name, different id, no sha -> MUST NOT mark verified:true
    const pA = planner(model)
    const dA = await pA.plan('【模拟】同名不同id不提升信任', {
      fromPlanId: 'old-1',
      fromRevision: 1,
      fromSummary: {
        planId: 'old-1',
        materials: [{ id: 'm1', name: '报价单.xlsx', sha256: 'abc', verified: true }],
      },
      materials: [{ id: 'm_new', name: '报价单.xlsx' }],
    })
    // 12-P1(b): source material with verified:undefined -> MUST NOT be kept in replan or elevate trust
    const pB = planner(model)
    const dB = await pB.plan('【模拟】undefined不放行不提升', {
      fromPlanId: 'old-2',
      fromRevision: 1,
      fromSummary: {
        planId: 'old-2',
        materials: [
          { id: 'm_unmarked', name: '未标核实.xlsx' },
          { id: 'm_verified', name: '已核实.xlsx', verified: true },
        ],
      },
    })
    // 12-P1(c): id-less verified source MUST NOT collide with user's id='mat_1'
    const pC = planner(model)
    const dC = await pC.plan('【模拟】无id源不与mat_1碰撞', {
      fromPlanId: 'old-3',
      fromRevision: 1,
      fromSummary: {
        planId: 'old-3',
        materials: [{ name: '源材料.txt', verified: true }],
      },
      materials: [{ id: 'mat_1', name: '全新无关文件.txt' }],
    })
    // 12-P2: same id + different sha256 MUST NOT be merged/dropped
    const pD = planner(model)
    const dD = await pD.plan('【模拟】同id异sha不去重', {
      materials: [
        { id: 'm1', name: '报价单.xlsx', sha256: 'sha-111' },
        { id: 'm1', name: '报价单.xlsx', sha256: 'sha-222' },
      ],
    })
    emit('12-P1-P2-materials-trust-and-dedup', {
      sameNameDiffIdVerified: dA.materials[0]?.verified ?? null,
      undefinedSourceCarriedCount: dB.materials.length,
      undefinedSourceInSummaryCount: dB.fromSummary?.materials.length ?? 0,
      syntheticIdCollisionVerified: dC.materials[0]?.verified ?? null,
      sameIdDiffShaCount: dD.materials.length,
    })
    pA.close()
    pB.close()
    pC.close()
    pD.close()
  }

  // === REV-1 & REV-2: priorDecisions without fromPlanId + partial budget merge + redline/budget/scope guards ===
  {
    const model = async () => okResp(makePlan([makeNode()]))
    const p = planner(model)
    const d1 = await p.plan('【模拟】REV1与REV2', {
      priorDecisions: [{ nodeId: 'n3', question: '旧取舍', answer: '省钱优先' }],
      budget: { tokens: 20000, usd: null, activeMinutes: 60 },
      denyToolTags: ['external_write', 'purchase'],
      scope: 'simulation',
    })
    const mapped1 = toProgress(d1)
    const dPartialBudget = await p.revise('【模拟】下调 tokens 保留其他维度', {
      budget: { tokens: 15000 },
    })
    const relaxRedline = await tryAsync(() =>
      p.revise('【模拟】企图清空红线', { denyToolTags: [] }),
    )
    const raiseBudget = await tryAsync(() =>
      p.revise('【模拟】企图突破原预算', { budget: { tokens: 30000 } }),
    )
    const expandScope = await tryAsync(() =>
      p.revise('【模拟】企图扩权', { scope: 'production' }),
    )
    emit('REV-1-2-priorDecisions-budget-redline-scope', {
      d1HasPriorDecisions: Boolean(d1.priorDecisions?.length),
      rev2PreservesPriorDecisions: Boolean(dPartialBudget.priorDecisions?.length),
      mapped1HasPriorDecisions: Boolean(mapped1.priorDecisions?.length || mapped1.fromSummary?.priorDecisions?.length),
      partialBudgetMerged: dPartialBudget.budget,
      relaxRedlineBlocked: !relaxRedline.ok,
      relaxRedlineError: relaxRedline.ok ? null : relaxRedline.error,
      raiseBudgetBlocked: !raiseBudget.ok,
      raiseBudgetError: raiseBudget.ok ? null : raiseBudget.error,
      expandScopeBlocked: !expandScope.ok,
      expandScopeError: expandScope.ok ? null : expandScope.error,
    })
    p.close()
  }

  // === 5-P1: planSchema & SKILL.md expose scheduling attributes ===
  {
    let capturedSchema = null
    const model = async (_prompt, schema) => {
      capturedSchema = schema
      return okResp(makePlan([makeNode()]))
    }
    const p = planner(model)
    await p.plan('【模拟】检查 planSchema')
    const nodeProps = Object.keys(capturedSchema.properties.nodes.items.properties)
    const skillText = readFileSync(new URL('./SKILL.md', import.meta.url), 'utf8')
    const requiredFlags = [
      'reusable',
      'optionExclusive',
      'exclusiveForOptionId',
      'exclusiveDecisionNodeId',
      'requiresExplicitAuthorization',
      'requireUserDecision',
      'researchEvidenceNodeIds',
    ]
    emit('5-P1-schema-and-skill-sync', {
      schemaMissingFlags: requiredFlags.filter((f) => !nodeProps.includes(f)),
      skillMissingFlags: requiredFlags.filter((f) => !skillText.includes(f)),
    })
    p.close()
  }

  // === 4-R1 & 4-R2: single-element ranking bypass + requireUserDecision fallback + option/profile ID alignment ===
  {
    // 4-R1: ranking=['A'] with NO hard constraint excluding B
    const singleRankResp = {
      evidenceComparable: true,
      missingEvidence: [],
      conflicts: [],
      usedHardConstraints: [],
      usedPreferences: [],
      preferenceComparisons: [
        { priorityId: 'cost', topOptionId: 'A', ranking: ['A'], reason: '只看A' },
        { priorityId: 'speed', topOptionId: 'A', ranking: ['A'], reason: '只看A' },
      ],
      recommendedOptionId: 'A',
      conditionalConclusion: '',
      basis: { summary: '只看了A', columns: ['工具'], rows: [['A']], sourceIds: ['e1'] },
      tradeoffQuestion: { prompt: '', recommendation: '', hint: '', options: [] },
      withdrawalReason: '只看了A就撤回',
      nodeAssessments: [],
    }
    const p4a = planner(async () => okResp(singleRankResp))
    const r4a = await tryAsync(() =>
      p4a.evaluateJudgment(
        baseBundle({
          previousQuestion: {
            questionVersion: 1,
            evidenceVersion: 'ev-0',
            prompt: '选A还是选B？',
            status: 'open',
          },
        }),
      ),
    )

    // 4-R2(a): requireUserDecision=true + converged topChoices.size===1 + tradeoffQuestion.options=[]
    const convergedEmptyOpts = {
      evidenceComparable: true,
      missingEvidence: [],
      conflicts: [],
      usedHardConstraints: [],
      usedPreferences: [],
      preferenceComparisons: [
        { priorityId: 'cost', topOptionId: 'A', ranking: ['A', 'B'], reason: 'A省钱' },
        { priorityId: 'speed', topOptionId: 'A', ranking: ['A', 'B'], reason: 'A也快' },
      ],
      recommendedOptionId: 'A',
      conditionalConclusion: '',
      basis: { summary: 'A全面更优', columns: ['工具'], rows: [['A'], ['B']], sourceIds: ['e1', 'e2'] },
      tradeoffQuestion: { prompt: '请本人确认选择', recommendation: '建议 A', hint: '亲决', options: [] },
      withdrawalReason: '',
      nodeAssessments: [],
    }
    const p4b = planner(async () => okResp(convergedEmptyOpts))
    const r4b = await tryAsync(() =>
      p4b.evaluateJudgment(baseBundle({ requireUserDecision: true })),
    )

    // 4-R2(b): priority-ID options alignment between decision.options and decision.profiles
    const prioIdAsk = {
      evidenceComparable: true,
      missingEvidence: [],
      conflicts: [],
      usedHardConstraints: [],
      usedPreferences: [],
      preferenceComparisons: [
        { priorityId: 'cost', topOptionId: 'A', ranking: ['A', 'B'], reason: 'A便宜' },
        { priorityId: 'speed', topOptionId: 'B', ranking: ['B', 'A'], reason: 'B快' },
      ],
      recommendedOptionId: 'A',
      conditionalConclusion: '',
      basis: { summary: 'A省钱 B快', columns: ['工具'], rows: [['A'], ['B']], sourceIds: ['e1', 'e2'] },
      tradeoffQuestion: {
        prompt: 'A省钱还是B快？',
        recommendation: '建议A',
        hint: '仅本次有效',
        options: [
          { id: 'cost', label: '省钱优先', tradeoff: 'T+1' },
          { id: 'speed', label: '到账更快', tradeoff: '贵200' },
        ],
      },
      withdrawalReason: '',
      nodeAssessments: [],
    }
    const p4c = planner(async () => okResp(prioIdAsk))
    const r4c = await p4c.evaluateJudgment(baseBundle())

    emit('4-R1-R2-judgment-completeness-and-alignment', {
      singleRankOutcome: r4a.ok ? r4a.value.kind : 'ERROR:' + r4a.error,
      singleRankCoreOptionCount: r4a.ok ? r4a.value.coreDecision.options.length : null,
      requireUserDecisionEmptyOptsOk: r4b.ok,
      requireUserDecisionError: r4b.ok ? null : r4b.error,
      requireUserDecisionOptionIds: r4b.ok ? r4b.value.decision?.options.map((o) => o.id) : null,
      decisionOptionIds: r4c.decision?.options.map((o) => o.id),
      decisionProfileWinners: r4c.decision?.profiles.map((pr) => pr.winnerOptionId),
      decisionIdsMatchProfiles: r4c.decision
        ? r4c.decision.profiles.every((pr) => r4c.decision.options.some((o) => o.id === pr.winnerOptionId))
        : false,
    })
    p4a.close()
    p4b.close()
    p4c.close()
  }

  // === 3-R1 & 3-R2 & 11-R1/R2/R3: openQuestion monotonicity, pure evaluateJudgment, correctDecision ===
  {
    const capturedPrompts = []
    const askResp = {
      evidenceComparable: true,
      missingEvidence: [],
      conflicts: [],
      usedHardConstraints: [],
      usedPreferences: [],
      preferenceComparisons: [
        { priorityId: 'cost', topOptionId: 'A', ranking: ['A', 'B'], reason: 'A便宜' },
        { priorityId: 'speed', topOptionId: 'B', ranking: ['B', 'A'], reason: 'B快' },
      ],
      recommendedOptionId: 'A',
      conditionalConclusion: '',
      basis: { summary: 'A省钱 B快', columns: ['工具'], rows: [['A'], ['B']], sourceIds: ['e1', 'e2'] },
      tradeoffQuestion: {
        prompt: '原问题',
        recommendation: '建议A',
        hint: '仅本次有效',
        options: [
          { id: 'A', label: '工具 A', tradeoff: '便宜' },
          { id: 'B', label: '工具 B', tradeoff: '快' },
        ],
      },
      withdrawalReason: '',
      nodeAssessments: [],
    }
    const p3 = planner(async (prompt) => {
      capturedPrompts.push(prompt)
      return okResp(askResp)
    })
    const ev1 = await p3.evaluateJudgment(baseBundle())
    // 3-R1(b): empty table ignores expectedEvidenceVersion
    const emptyExpectedEv = trySync(() =>
      p3.openQuestion('plan-rw2', 'n_empty', ev1.decision, { expectedEvidenceVersion: 'ev-must-exist' }),
    )
    // 3-R1(a): same questionVersion=1, different evidenceVersion='ev-2' overwrites in place
    p3.openQuestion('plan-rw2', 'n_sameqv', ev1.decision)
    const sameQvNewEv = trySync(() =>
      p3.openQuestion('plan-rw2', 'n_sameqv', { ...ev1.decision, prompt: '原地覆写', evidenceVersion: 'ev-2' }),
    )
    p3.openQuestion('plan-rw2', 'n3', ev1.decision)

    // 11-R1 & 11-R2: answer -> correct -> check old preference superseded & omitted questionVersion rejected
    p3.answerQuestion({ nodeId: 'n3', questionVersion: 1, evidenceVersion: 'ev-1', choiceId: 'A' })
    const omitQvCorr = trySync(() =>
      p3.correctDecision({ nodeId: 'n3', statement: '无版本号纠正', evidenceVersion: 'ev-1' }),
    )
    const validCorr = trySync(() =>
      p3.correctDecision({ nodeId: 'n3', statement: '改选速度优先 B', questionVersion: 1, evidenceVersion: 'ev-1' }),
    )
    const prefsAfterCorr = p3.preferences()

    // 3-R2: evaluateJudgment WITHOUT previousQuestion / knownPreferences must NOT inject local DB state!
    capturedPrompts.length = 0
    await p3.evaluateJudgment(baseBundle({ evidenceVersion: 'ev-9' }))
    const leakedLocalState = capturedPrompts[0].includes('改选速度优先 B') || capturedPrompts[0].includes('"status":"answered"')

    // 11-R3: Q01/Q03 auto_resolved node without questions row can be corrected
    p3.claimConclusionStart({
      nodeId: 'n_auto',
      requiredSharedNodeIds: ['n1'],
      completedNodeIds: ['n1'],
      conclusionRunId: 'auto-run-1',
      evidenceVersion: 'ev-1',
      questionVersion: 1,
    })
    const autoCorr = trySync(() =>
      p3.correctDecision({ nodeId: 'n_auto', statement: '纠正自动推荐', questionVersion: 1, evidenceVersion: 'ev-1' }),
    )

    emit('3-R1-R2-and-11-R1-R2-R3', {
      emptyTableRejectedExpectedEv: !emptyExpectedEv.ok,
      sameQvNewEvRejected: !sameQvNewEv.ok,
      omittedQvRejected: !omitQvCorr.ok,
      omittedQvError: omitQvCorr.ok ? null : omitQvCorr.error,
      validCorrOk: validCorr.ok,
      activePrefCountForN3AfterCorr: prefsAfterCorr.length,
      evaluateJudgmentLeakedLocalDb: leakedLocalState,
      autoResolvedCorrectionOk: autoCorr.ok,
      autoResolvedCorrectionError: autoCorr.ok ? null : autoCorr.error,
    })
    p3.close()
  }

  // === 9-R1 & 9-R2: in-flight concurrent requestId + confirm STALE_DRAFT + retryValidation + empty requestId ===
  {
    let modelCalls = 0
    let releaseFirst
    const firstGate = new Promise((r) => {
      releaseFirst = r
    })
    let markEntered
    const entered = new Promise((r) => {
      markEntered = r
    })
    const slowModel = async (_prompt, schema) => {
      modelCalls++
      if ('ambiguous' in schema.properties) {
        return okResp({
          ambiguous: false,
          question: '',
          choices: [],
          patches: [{ nodeIndex: 1, purpose: 'deliverable' }],
          suggestions: [],
          reason: '补齐',
        })
      }
      if (modelCalls === 1) {
        markEntered()
        await firstGate
      }
      return okResp(makePlan([makeNode({ title: `【模拟】调用#${modelCalls}` })]))
    }
    const p9 = planner(slowModel)
    const inflight1 = tryAsync(() => p9.plan('【模拟】并发建稿', { requestId: 'inflight-req-1' }))
    await entered
    // Different payload while in-flight -> MUST collide immediately without second model call
    const inflightCollide = await tryAsync(() => p9.plan('【模拟】异载荷冲突', { requestId: 'inflight-req-1' }))
    // Same payload while in-flight -> MUST join first call (1 model call total, first succeeds!)
    const inflight2 = tryAsync(() => p9.plan('【模拟】并发建稿', { requestId: 'inflight-req-1' }))
    releaseFirst()
    const [res1, res2] = await Promise.all([inflight1, inflight2])

    const concurrentCalls = modelCalls
    // 9-R2: wrong-version confirm error code, empty requestId, retryValidation cross-revision replay
    const d1 = res1.ok ? res1.value : p9.current().draft
    const d2 = await p9.revise('【模拟】第二版', { requestId: 'rev-9-2' })
    const staleConfirm = trySync(() => p9.confirm(d1, { requestId: 'conf-stale-9' }))
    const emptyReqIdConfirm = trySync(() => p9.confirm(d2, { requestId: '' }))
    p9.close()

    // retryValidation cross-revision replay
    let rvCalls = 0
    const rvModel = async (_prompt, schema) => {
      rvCalls++
      if ('ambiguous' in schema.properties) {
        if (rvCalls === 2) throw new Error('TIMEOUT')
        return okResp({
          ambiguous: false,
          question: '',
          choices: [],
          patches: [{ nodeIndex: 1, purpose: 'deliverable' }],
          suggestions: [],
          reason: '补齐',
        })
      }
      return okResp(makePlan([makeNode({ purpose: rvCalls === 1 ? undefined : 'deliverable' })]))
    }
    const pRv = planner(rvModel)
    await pRv.plan('【模拟】retryValidation跨版幂等')
    const retried = await pRv.retryValidation({ requestId: 'rv-req-1' })
    await pRv.revise('【模拟】升级到第2版', { requestId: 'rv-rev-2' })
    const replayedRetry = await tryAsync(() => pRv.retryValidation({ requestId: 'rv-req-1' }))
    pRv.close()

    emit('9-R1-R2-inflight-and-idempotency', {
      inflightModelCalls: modelCalls, // cumulative, includes the subsequent revise, as in before-repro
      concurrentPlanCalls: concurrentCalls,
      firstCallOk: res1.ok,
      firstCallError: res1.ok ? null : res1.error,
      secondCallOk: res2.ok,
      sameResult: res1.ok && res2.ok && res1.value.id === res2.value.id && res1.value.revision === res2.value.revision,
      inflightCollideBlocked: !inflightCollide.ok && inflightCollide.error === 'REQUEST_COLLISION',
      staleConfirmError: staleConfirm.ok ? null : staleConfirm.error,
      emptyReqIdBlocked: !emptyReqIdConfirm.ok,
      emptyReqIdError: emptyReqIdConfirm.ok ? null : emptyReqIdConfirm.error,
      retryCrossRevReplayOk: replayedRetry.ok && replayedRetry.value.revision === retried.revision,
      retryCrossRevReplayError: replayedRetry.ok ? null : replayedRetry.error,
    })
  }

  // === 7A-R1 & 10-R1: retirement snapshot/events + non-interrupted prior + mid oldRunId + budget event + dup event id ===
  {
    const file7 = join(dir, 'p7.db')
    let releaseRun
    const runGate = new Promise((r) => {
      releaseRun = r
    })
    let markRunEntered
    const runEntered = new Promise((r) => {
      markRunEntered = r
    })
    let curPkt = null
    let curView = { stage: 'active', nodes: [] }
    let curEvents = undefined
    const source = {
      packet: () => curPkt,
      show: () => curView,
      events: () => curEvents,
    }
    const model = async (_p, schema) => {
      if ('nodes' in schema.properties) return okResp(makePlan([makeNode()]))
      markRunEntered()
      await runGate
      return okResp({ text: 'ok' })
    }
    const p7 = planner(model, [], { file: file7, progress: source })
    const d = await p7.plan('【模拟】7A与10二轮复现')
    p7.confirm(d)
    const emptyDigest = createHash('sha256')
      .update(JSON.stringify({ inputs: [], signedManifest: undefined }))
      .digest('hex')
    const pkt1 = {
      approvalCardId: d.id + ':1',
      inputDigest: emptyDigest,
      capability: 'ai.compose',
      planId: d.id,
      goal: d.goal,
      success: d.success,
      nodeId: 'n1',
      runId: 'run-1',
      kind: 'ai',
      version: 1,
      instruction: d.nodes[0].instruction,
      modelTier: 'cheap',
      inputs: [],
    }
    curPkt = pkt1
    curView = {
      stage: 'active',
      nodes: [{ id: 'n1', kind: 'ai', status: 'running', phase: 'running', runId: 'run-1', version: 1, approvalCardId: pkt1.approvalCardId, runs: [] }],
    }
    const exec1 = p7.execute(pkt1, {})
    await runEntered

    // 7A-R1(c): prior run with reason='fail' and NO events at all!
    curPkt = null
    curEvents = undefined
    curView = {
      stage: 'active',
      nodes: [{
        id: 'n1',
        kind: 'ai',
        status: 'paused',
        phase: 'unresolved',
        runId: 'run-1',
        version: 1,
        approvalCardId: pkt1.approvalCardId,
        runs: [
          { id: 'run-0-fail', version: 1, end: '2026-12-22T00:00:00.000Z', reason: 'fail' },
          { id: 'run-1', version: 1, end: '2026-12-22T01:00:00.000Z', reason: 'interrupted' },
        ],
      }],
    }
    const unverifiedFailPrior = trySync(() => p7.reviewInterrupted('n1'))

    // 10-R1(a): 3-run chain with wrong oldRunId in intermediate round (isolated DB)
    const pkt3 = { ...pkt1, runId: 'run-3', approvalCardId: d.id + ':3' }
    curPkt = pkt3
    curView = {
      stage: 'active',
      nodes: [{
        id: 'n1',
        kind: 'ai',
        status: 'running',
        phase: 'running',
        runId: 'run-3',
        version: 1,
        approvalCardId: pkt3.approvalCardId,
        runs: [
          { id: 'run-1', version: 1, end: '2026-12-22T01:00:00.000Z', reason: 'interrupted' },
          { id: 'run-2', version: 1, end: '2026-12-22T01:02:00.000Z', reason: 'interrupted' },
          { id: 'run-3', version: 1 },
        ],
      }],
    }
    curEvents = [
      { id: 'e1', planId: d.id, revision: 1, actor: 'chief', command: { type: 'create' } },
      { id: 'e2', planId: d.id, revision: 2, actor: 'user', command: { type: 'decide', cardId: d.id + ':1', approve: true } },
      { id: 'run-1', planId: d.id, revision: 3, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
      { id: 'e4', planId: d.id, revision: 4, actor: 'system', command: { type: 'recover' } },
      { id: 'e5', planId: d.id, revision: 5, actor: 'user', command: { type: 'decide', cardId: d.id + ':2', approve: true, confirmedStopped: true, oldRunId: 'WRONG-OLD-RUN', stoppedRunIds: ['run-1'] } },
      { id: 'run-2', planId: d.id, revision: 6, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
      { id: 'e7', planId: d.id, revision: 7, actor: 'system', command: { type: 'recover' } },
      { id: 'e8', planId: d.id, revision: 8, actor: 'user', command: { type: 'decide', cardId: d.id + ':3', approve: true, confirmedStopped: true, oldRunId: 'run-1', stoppedRunIds: ['run-1', 'run-2'] } },
      { id: 'run-3', planId: d.id, revision: 9, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
    ]
    const wrongMidOldRunId = trySync(() => p7.retireInterrupted('run-1', pkt3, ['run-1', 'run-2']))

    // 10-R1(b): budget round matching unrelated system/submit event (fresh isolated planner)
    let releaseBud, markBud
    const budGate = new Promise((r) => { releaseBud = r })
    const budEntered = new Promise((r) => { markBud = r })
    let budPkt = null
    let budView = { stage: 'active', nodes: [] }
    let budEvents = []
    const pBud = planner(
      async (_p, schema) => {
        if ('nodes' in schema.properties) return okResp(makePlan([makeNode()]))
        markBud()
        await budGate
        return okResp({ text: 'ok' })
      },
      [],
      { file: join(dir, 'pBud.db'), progress: { packet: () => budPkt, show: () => budView, events: () => budEvents } },
    )
    const dBud = await pBud.plan('【模拟】10-R1b预算事件隔离')
    pBud.confirm(dBud)
    const budPkt1 = {
      ...pkt1,
      planId: dBud.id,
      approvalCardId: dBud.id + ':1',
      goal: dBud.goal,
      success: dBud.success,
      instruction: dBud.nodes[0].instruction,
      runId: 'run-b1',
    }
    budPkt = budPkt1
    budView = {
      stage: 'active',
      nodes: [{ id: 'n1', kind: 'ai', status: 'running', phase: 'running', runId: 'run-b1', version: 1, approvalCardId: budPkt1.approvalCardId, runs: [] }],
    }
    const budExec = pBud.execute(budPkt1, {})
    await budEntered
    const budPkt2 = { ...budPkt1, runId: 'run-b2', approvalCardId: dBud.id + ':2' }
    budPkt = budPkt2
    budView = {
      stage: 'active',
      nodes: [{
        id: 'n1',
        kind: 'ai',
        status: 'running',
        phase: 'running',
        runId: 'run-b2',
        version: 1,
        approvalCardId: budPkt2.approvalCardId,
        runs: [
          { id: 'run-b1', version: 1, end: '2026-12-22T01:00:00.000Z', reason: 'budget' },
          { id: 'run-b2', version: 1 },
        ],
      }],
    }
    budEvents = [
      { id: 'e1', planId: dBud.id, revision: 1, actor: 'chief', command: { type: 'create' } },
      { id: 'e2', planId: dBud.id, revision: 2, actor: 'user', command: { type: 'decide', cardId: dBud.id + ':1', approve: true } },
      { id: 'run-b1', planId: dBud.id, revision: 3, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
      { id: 'e4', planId: dBud.id, revision: 4, actor: 'system', command: { type: 'submit', nodeId: 'other-node' } },
      { id: 'e5', planId: dBud.id, revision: 5, actor: 'user', command: { type: 'decide', cardId: dBud.id + ':2', approve: true, confirmedStopped: true, oldRunId: 'run-b1', stoppedRunIds: ['run-b1'] } },
      { id: 'run-b2', planId: dBud.id, revision: 6, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
    ]
    const looseBudgetMatch = trySync(() => pBud.retireInterrupted('run-b1', budPkt2, ['run-b1']))
    releaseBud()
    await budExec.catch(() => {})
    pBud.close()

    // 10-R1(c): duplicate event IDs in verifyEventStream
    const dupStream = verifyEventStream(
      [
        { id: 'dup', planId: d.id, revision: 1, actor: 'chief', command: { type: 'create' } },
        { id: 'dup', planId: d.id, revision: 2, actor: 'system', command: { type: 'tick' } },
      ],
      d.id,
    )

    emit('7A-R1-and-10-R1-recovery-verification', {
      unverifiedFailPriorBlocked: !unverifiedFailPrior.ok,
      wrongMidOldRunIdBlocked: !wrongMidOldRunId.ok,
      looseBudgetSubmitBlocked: !looseBudgetMatch.ok,
      duplicateEventIdRejected: !dupStream.ok,
    })

    releaseRun()
    await exec1.catch(() => {})
    p7.close()
  }

  // === 7A-R1(a)(b): retired prior run with missing events / mismatched approval ===
  {
    const file7b = join(dir, 'p7b.db')
    let releaseA, releaseB
    const gateA = new Promise((r) => { releaseA = r })
    const gateB = new Promise((r) => { releaseB = r })
    let markA, markB
    const enteredA = new Promise((r) => { markA = r })
    const enteredB = new Promise((r) => { markB = r })
    let execCalls = 0
    let curPkt = null
    let curView = { stage: 'active', nodes: [] }
    let curEvents = undefined
    const source = {
      packet: () => curPkt,
      show: () => curView,
      events: () => curEvents,
    }
    const model = async (_p, schema) => {
      if ('nodes' in schema.properties) return okResp(makePlan([makeNode()]))
      execCalls++
      if (execCalls === 1) {
        markA()
        await gateA
      } else {
        markB()
        await gateB
      }
      return okResp({ text: 'ok' })
    }
    const p7b = planner(model, [], { file: file7b, progress: source })
    const d = await p7b.plan('【模拟】7A退役前序校验')
    p7b.confirm(d)
    const emptyDigest = createHash('sha256')
      .update(JSON.stringify({ inputs: [], signedManifest: undefined }))
      .digest('hex')
    const pktA = {
      approvalCardId: d.id + ':1',
      inputDigest: emptyDigest,
      capability: 'ai.compose',
      planId: d.id,
      goal: d.goal,
      success: d.success,
      nodeId: 'n1',
      runId: 'run-a',
      kind: 'ai',
      version: 1,
      instruction: d.nodes[0].instruction,
      modelTier: 'cheap',
      inputs: [],
    }
    const pktB = { ...pktA, runId: 'run-b', approvalCardId: d.id + ':2' }
    curPkt = pktA
    curView = {
      stage: 'active',
      nodes: [{ id: 'n1', kind: 'ai', status: 'running', phase: 'running', runId: 'run-a', version: 1, approvalCardId: pktA.approvalCardId, runs: [] }],
    }
    const eA = p7b.execute(pktA, {})
    await enteredA

    // Legitimately retire run-a to run-b
    curPkt = pktB
    curView = {
      stage: 'active',
      nodes: [{
        id: 'n1',
        kind: 'ai',
        status: 'running',
        phase: 'running',
        runId: 'run-b',
        version: 1,
        approvalCardId: pktB.approvalCardId,
        runs: [
          { id: 'run-a', version: 1, end: '2026-12-22T01:00:00.000Z', reason: 'interrupted' },
          { id: 'run-b', version: 1 },
        ],
      }],
    }
    curEvents = [
      { id: 'e1', planId: d.id, revision: 1, actor: 'chief', command: { type: 'create' } },
      { id: 'e2', planId: d.id, revision: 2, actor: 'user', command: { type: 'decide', cardId: d.id + ':1', approve: true } },
      { id: 'run-a', planId: d.id, revision: 3, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
      { id: 'e4', planId: d.id, revision: 4, actor: 'system', command: { type: 'recover' } },
      { id: 'e5', planId: d.id, revision: 5, actor: 'user', command: { type: 'decide', cardId: d.id + ':2', approve: true, confirmedStopped: true, oldRunId: 'run-a', stoppedRunIds: ['run-a'] } },
      { id: 'run-b', planId: d.id, revision: 6, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
    ]
    p7b.retireInterrupted('run-a', pktB, ['run-a'])
    const eB = p7b.execute(pktB, {})
    await enteredB

    // Now run-b interrupts; test reviewInterrupted when source.events is omitted (7A-R1(b))
    curPkt = null
    curEvents = undefined
    curView = {
      stage: 'active',
      nodes: [{
        id: 'n1',
        kind: 'ai',
        status: 'paused',
        phase: 'unresolved',
        runId: 'run-b',
        version: 1,
        approvalCardId: pktB.approvalCardId,
        runs: [
          { id: 'run-a', version: 1, end: '2026-12-22T01:00:00.000Z', reason: 'interrupted' },
          { id: 'run-b', version: 1, end: '2026-12-22T01:05:00.000Z', reason: 'interrupted' },
        ],
      }],
    }
    const retiredWithoutEvents = trySync(() => p7b.reviewInterrupted('n1'))

    // Now provide events where run-a's approval card lacks confirmedStopped/oldRunId/stoppedRunIds
    curEvents = [
      { id: 'e1', planId: d.id, revision: 1, actor: 'chief', command: { type: 'create' } },
      { id: 'e2', planId: d.id, revision: 2, actor: 'user', command: { type: 'decide', cardId: d.id + ':1', approve: true } },
      { id: 'run-a', planId: d.id, revision: 3, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
      { id: 'e4', planId: d.id, revision: 4, actor: 'system', command: { type: 'recover' } },
      { id: 'e5', planId: d.id, revision: 5, actor: 'user', command: { type: 'decide', cardId: d.id + ':2', approve: true } },
      { id: 'run-b', planId: d.id, revision: 6, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
      { id: 'e7', planId: d.id, revision: 7, actor: 'system', command: { type: 'recover' } },
    ]
    const retiredWithoutStopCreds = trySync(() => p7b.reviewInterrupted('n1'))

    emit('7A-R1-retired-prefix-strict-check', {
      retiredWithoutEventsBlocked: !retiredWithoutEvents.ok,
      retiredWithoutStopCredsBlocked: !retiredWithoutStopCreds.ok,
    })

    releaseA()
    releaseB()
    await Promise.all([eA.catch(() => {}), eB.catch(() => {})])
    p7b.close()
  }

  if (phase === 'after') {
    assert.equal(records.length, 10)
    const expected = [
      { mappedMaterialVerified: true, mappedMaterialHasContent: true, mappedFromSummaryVerified: true, fromSummaryLeaksContent: false, modelPromptLeaksContent: false },
      { draftStatus: 'repaired', mappedStatus: 'repaired' },
      { sameNameDiffIdVerified: false, undefinedSourceCarriedCount: 1, undefinedSourceInSummaryCount: 1, syntheticIdCollisionVerified: false, sameIdDiffShaCount: 2 },
      { d1HasPriorDecisions: true, rev2PreservesPriorDecisions: true, mapped1HasPriorDecisions: true, partialBudgetMerged: { tokens: 15000, usd: null, activeMinutes: 60 }, relaxRedlineBlocked: true, raiseBudgetBlocked: true, expandScopeBlocked: true },
      { schemaMissingFlags: [], skillMissingFlags: [] },
      { singleRankOutcome: 'insufficient_evidence', singleRankCoreOptionCount: 2, requireUserDecisionEmptyOptsOk: true, decisionIdsMatchProfiles: true, requireUserDecisionOptionIds: ['A', 'B'] },
      { emptyTableRejectedExpectedEv: true, sameQvNewEvRejected: true, omittedQvRejected: true, omittedQvError: 'DECISION_VERSION_REQUIRED', validCorrOk: true, activePrefCountForN3AfterCorr: 1, evaluateJudgmentLeakedLocalDb: false, autoResolvedCorrectionOk: true },
      { concurrentPlanCalls: 1, inflightModelCalls: 2, firstCallOk: true, secondCallOk: true, sameResult: true, inflightCollideBlocked: true, staleConfirmError: 'STALE_DRAFT', emptyReqIdBlocked: true, retryCrossRevReplayOk: true },
      { unverifiedFailPriorBlocked: true, wrongMidOldRunIdBlocked: true, looseBudgetSubmitBlocked: true, duplicateEventIdRejected: true },
      { retiredWithoutEventsBlocked: true, retiredWithoutStopCredsBlocked: true },
    ]
    expected.forEach((row, idx) => {
      for (const [key, value] of Object.entries(row)) assert.deepEqual(records[idx][key], value, records[idx].item + ' ' + key)
    })
  }
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, records.map((r) => JSON.stringify(r)).join('\n') + '\n')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
