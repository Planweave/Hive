// Isolated reproduction harness for Hive v1 Rework Round 1 (#1, #3, #4, #5, #7A, #8, #9, #10, #11, #12).
// Runs in both "before" (diagnostic observation) and "after" (strict assertion) modes against a pinned core build.
// Usage: node --experimental-strip-types v1-rework1-repro.mjs <before|after> <path-to-built-progress/index.js> <output-jsonl>
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  RULE_VERSION,
  buildReconciliationProof,
  classifyDependencies,
  normalize,
  planner,
  toProgress,
  validateReconciliationProof,
} from './planner.ts'

const mode = process.argv[2]
if (!['before', 'after'].includes(mode)) {
  throw new Error('Usage: v1-rework1-repro.mjs <before|after> <progress/index.js> <out.jsonl>')
}
const progressModPath = resolve(process.argv[3])
const outPath = resolve(process.argv[4])
const coreMod = await import(pathToFileURL(progressModPath))
const { Progress, evaluateDecision, canWithdrawDecision, validateDecisionSpec } = coreMod

const dir = mkdtempSync(join(tmpdir(), `hive-rework1-${mode}-`))
const rows = []
const record = (id, data) => {
  const entry = { at: new Date().toISOString(), phase: mode, item: id, ...data }
  rows.push(entry)
  console.log(JSON.stringify(entry))
}

const res = (value) => ({
  value,
  model: 'repro-fixture',
  session: null,
  usage: { input_tokens: 80, output_tokens: 30 },
  cost: null,
})

const makeNode = (overrides = {}) => ({
  title: '【模拟】写稿',
  instruction: '输出文本',
  minutes: 5,
  policy: '交付',
  why: '交付成品',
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
  name: '【模拟】返工一轮复现',
  goal: '【模拟】验证 Hive v1 边界',
  success: '全部符合不变量',
  mode: 'delivery',
  minutes: 10,
  limitation: '仅【模拟】',
  nodes,
  ...overrides,
})

const tryCall = (fn) => {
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

try {
  // === #1: toProgress strips Hive v1 fields -> invalid draft gets confirmed & dispatched in core ===
  {
    const progress = new Progress(':memory:', {
      workspaceId: 'mock-repro',
      deviceId: 'local',
      tools: [{ id: 'verify.review', tags: [] }],
    })
    const model = async (_prompt, schema) => {
      if ('ambiguous' in schema.properties) {
        return res({
          ambiguous: false,
          question: '',
          choices: [],
          patches: [],
          suggestions: [{ action: 'add', targetNodeId: '', summary: '补充成品', reason: '仅有素材' }],
          reason: '交付型缺少成品',
        })
      }
      return res(
        makePlan([
          makeNode({ title: '【模拟】素材', purpose: 'material' }),
          makeNode({ title: '【模拟】本人确认', capability: 'human.choose', purpose: 'none', depends: [1] }),
        ]),
      )
    }
    const p = planner(model, ['verify.review', 'human.signoff'])
    const draft = await p.plan('【模拟】仅素材交付计划')
    const mapped = toProgress(draft)
    progress.apply(mapped.id, randomUUID(), { actor: 'chief', command: { type: 'create', plan: mapped } })
    const beforeShow = progress.show(mapped.id)
    const g0 = beforeShow.cards[0]
    const g0Result = tryCall(() =>
      progress.apply(mapped.id, randomUUID(), {
        actor: 'user',
        command: { type: 'decide', cardId: g0.id, version: g0.version, approve: true },
      }),
    )
    const afterShow = progress.show(mapped.id)
    const result = {
      draftCanConfirm: draft.validation.canConfirm,
      mappedRuleVersion: mapped.ruleVersion ?? null,
      mappedOrigin: mapped.origin ?? null,
      mappedHasValidation: Boolean(mapped.validation),
      mappedHasDeliverables: Array.isArray(mapped.deliverables),
      mappedHasAuthorization: Boolean(mapped.authorization),
      coreRuleVersion: beforeShow.ruleVersion ?? null,
      coreG0ApproveResult: g0Result.ok ? 'ACCEPTED' : g0Result.error,
      coreStageAfterG0: afterShow.stage,
      coreDispatchableAfterG0: afterShow.dispatchable,
    }
    record('#1-toProgress-invalid-draft', result)
    if (mode === 'after') {
      assert.equal(result.mappedRuleVersion, RULE_VERSION)
      assert.equal(result.mappedOrigin, 'new')
      assert.equal(result.mappedHasValidation, true)
      assert.equal(result.mappedHasDeliverables, true)
      assert.equal(result.mappedHasAuthorization, true)
      assert.equal(result.coreRuleVersion, RULE_VERSION)
      assert.equal(result.coreG0ApproveResult, 'VALIDATION_REQUIRED')
      assert.equal(result.coreStageAfterG0, 'draft')
      assert.deepEqual(result.coreDispatchableAfterG0, [])
    }
    p.close()
    progress.close()
  }

  // === #3A: Late evaluateJudgment overwriting answered question & resetting conclusionStarted ===
  {
    const bundle = {
      planId: 'plan-3a',
      nodeId: 'n3',
      evidenceVersion: 'ev-1',
      goal: '【模拟】收款工具选型',
      options: [
        { id: 'A', label: '工具 A' },
        { id: 'B', label: '工具 B' },
      ],
      priorities: [
        { id: 'cost', label: '费用优先', description: '月费低' },
        { id: 'speed', label: '速度优先', description: '到账快' },
      ],
      hardConstraints: [],
      knownPreferences: [],
      evidence: [
        { id: 'e1', source: '【模拟】报价单A', summary: '100元 T+1', appliesToPlan: true, verified: true },
        { id: 'e2', source: '【模拟】报价单B', summary: '300元 T+0', appliesToPlan: true, verified: true },
      ],
    }
    const askRaw = {
      evidenceComparable: true,
      missingEvidence: [],
      conflicts: [],
      usedHardConstraints: [],
      usedPreferences: [],
      preferenceComparisons: [
        { priorityId: 'cost', topOptionId: 'A', ranking: ['A', 'B'], reason: 'A 省钱' },
        { priorityId: 'speed', topOptionId: 'B', ranking: ['B', 'A'], reason: 'B 到账快' },
      ],
      recommendedOptionId: 'A',
      conditionalConclusion: '',
      basis: { summary: 'A 便宜 B 快', columns: ['工具', '月费', '到账'], rows: [['A', '100', 'T+1'], ['B', '300', 'T+0']], sourceIds: ['e1', 'e2'] },
      tradeoffQuestion: {
        prompt: 'A 省 200 元，B 早一天到账，怎么选？',
        recommendation: '建议 A',
        hint: '仅本次有效',
        options: [
          { id: 'A', label: '省 200 元', tradeoff: '低月费' },
          { id: 'B', label: '早一天到账', tradeoff: '快到账' },
        ],
      },
      withdrawalReason: '',
      nodeAssessments: [],
    }
    let callNum = 0
    const slowGate = Promise.withResolvers()
    const enteredSlow = Promise.withResolvers()
    const model = async () => {
      callNum++
      if (callNum === 2) {
        enteredSlow.resolve()
        await slowGate.promise
      }
      return res(askRaw)
    }
    const p = planner(model)
    const out1 = await p.evaluateJudgment(bundle)
    const openedByEval = p.questionState('n3') !== undefined
    if (!openedByEval && typeof p.openQuestion === 'function') {
      p.openQuestion('plan-3a', 'n3', out1.decision)
    }
    // Start in-flight evaluation while question v1 is open
    const inFlight = p.evaluateJudgment({ ...bundle, evidenceVersion: 'ev-2' })
    await enteredSlow.promise
    // Meanwhile user answers v1 and starts conclusion ONCE
    p.answerQuestion({ nodeId: 'n3', questionVersion: 1, evidenceVersion: 'ev-1', choiceId: 'B' })
    const start1 = p.claimConclusionStart({
      nodeId: 'n3',
      requiredSharedNodeIds: ['n1'],
      completedNodeIds: ['n1'],
      conclusionRunId: 'run-first',
    })
    // Now slow in-flight evaluation returns
    slowGate.resolve()
    const out2 = await inFlight
    const stateAfterLateEval = p.questionState('n3')
    const explicitLateOpen =
      typeof p.openQuestion === 'function'
        ? tryCall(() => p.openQuestion('plan-3a', 'n3', out2.decision))
        : { ok: false, error: 'NO_OPEN_QUESTION_API' }
    const start2 = p.claimConclusionStart({
      nodeId: 'n3',
      requiredSharedNodeIds: ['n1'],
      completedNodeIds: ['n1'],
      conclusionRunId: 'run-second',
    })
    const result = {
      evalHadHiddenOpenSideEffect: openedByEval,
      statusAfterLateEval: stateAfterLateEval?.status,
      winnerAfterLateEval: stateAfterLateEval?.winner,
      conclusionStartedAfterLateEval: stateAfterLateEval?.conclusionStarted,
      explicitLateOpenResult: explicitLateOpen.ok ? 'OVERWROTE' : explicitLateOpen.error,
      firstStartStarted: start1.started,
      secondStartStarted: start2.started,
      secondStartAlreadyStarted: start2.alreadyStarted,
    }
    record('#3A-late-eval-overwrite-race', result)
    if (mode === 'after') {
      assert.equal(result.evalHadHiddenOpenSideEffect, false)
      assert.equal(result.statusAfterLateEval, 'answered')
      assert.equal(result.winnerAfterLateEval, 'user_answer')
      assert.equal(result.conclusionStartedAfterLateEval, true)
      assert.equal(result.explicitLateOpenResult, 'QUESTION_ALREADY_ANSWERED')
      assert.equal(result.firstStartStarted, true)
      assert.equal(result.secondStartStarted, false)
      assert.equal(result.secondStartAlreadyStarted, true)
    }
    p.close()
  }

  // === #3B: claimConclusionStart without preference question (Q01/Q03) across reopen ===
  {
    const dbFile = join(dir, 'q01-dedupe.db')
    const p1 = planner(async () => res({}), [], { file: dbFile, progress: undefined })
    const s1 = p1.claimConclusionStart({
      nodeId: 'n3',
      requiredSharedNodeIds: ['n1'],
      completedNodeIds: ['n1'],
      conclusionRunId: 'auto-run-1',
    })
    const s2 = p1.claimConclusionStart({
      nodeId: 'n3',
      requiredSharedNodeIds: ['n1'],
      completedNodeIds: ['n1'],
      conclusionRunId: 'auto-run-2',
    })
    p1.close()
    const p2 = planner(async () => res({}), [], { file: dbFile, progress: undefined })
    const s3 = p2.claimConclusionStart({
      nodeId: 'n3',
      requiredSharedNodeIds: ['n1'],
      completedNodeIds: ['n1'],
      conclusionRunId: 'auto-run-3',
    })
    p2.close()
    const result = {
      call1Started: s1.started,
      call2Started: s2.started,
      call2AlreadyStarted: s2.alreadyStarted,
      call2RunId: s2.conclusionRunId,
      call3AfterReopenStarted: s3.started,
      call3AfterReopenAlreadyStarted: s3.alreadyStarted,
      call3AfterReopenRunId: s3.conclusionRunId,
    }
    record('#3B-no-preference-conclusion-dedupe', result)
    if (mode === 'after') {
      assert.equal(result.call1Started, true)
      assert.equal(result.call2Started, false)
      assert.equal(result.call2AlreadyStarted, true)
      assert.equal(result.call2RunId, 'auto-run-1')
      assert.equal(result.call3AfterReopenStarted, false)
      assert.equal(result.call3AfterReopenAlreadyStarted, true)
      assert.equal(result.call3AfterReopenRunId, 'auto-run-1')
    }
  }

  // === #3C + #8: DecisionPayload / JudgmentOutcome native core profiles & ranks compatibility ===
  {
    const bundle = {
      planId: 'plan-3c',
      nodeId: 'n3',
      evidenceVersion: 'ev-1',
      goal: '【模拟】收款工具选型',
      options: [
        { id: 'A', label: '工具 A' },
        { id: 'B', label: '工具 B' },
      ],
      priorities: [
        { id: 'cost', label: '费用优先', description: '月费低' },
        { id: 'speed', label: '速度优先', description: '到账快' },
      ],
      hardConstraints: [],
      knownPreferences: [],
      evidence: [
        { id: 'e1', source: '【模拟】报价单A', summary: '100元 T+1', appliesToPlan: true, verified: true },
        { id: 'e2', source: '【模拟】报价单B', summary: '300元 T+0', appliesToPlan: true, verified: true },
      ],
    }
    const model = async () =>
      res({
        evidenceComparable: true,
        missingEvidence: [],
        conflicts: [],
        usedHardConstraints: [],
        usedPreferences: [],
        preferenceComparisons: [
          { priorityId: 'cost', topOptionId: 'A', ranking: ['A', 'B'], reason: 'A 便宜' },
          { priorityId: 'speed', topOptionId: 'A', ranking: ['A', 'B'], reason: '新条款证实 A 也快' },
        ],
        recommendedOptionId: 'A',
        conditionalConclusion: '',
        basis: { summary: 'A 更优', columns: ['工具', '月费', '到账'], rows: [['A', '100', 'T+0'], ['B', '300', 'T+0']], sourceIds: ['e1', 'e2'] },
        tradeoffQuestion: { prompt: '', recommendation: '', hint: '', options: [] },
        withdrawalReason: 'A 费用低且当天到账，取舍消失',
        nodeAssessments: [],
      })
    const p = planner(model)
    const outWithdraw = await p.evaluateJudgment({
      ...bundle,
      evidenceVersion: 'ev-2',
      previousQuestion: {
        questionVersion: 1,
        evidenceVersion: 'ev-1',
        prompt: 'A 省钱 B 快，怎么选？',
        status: 'open',
      },
    })
    const specForCore = outWithdraw.coreDecision ?? outWithdraw.decision
    const coreEval = specForCore
      ? tryCall(() => {
          validateDecisionSpec(specForCore)
          return evaluateDecision(specForCore, [], [], false)
        })
      : { ok: false, error: 'NO_CORE_DECISION_SPEC' }
    const result = {
      kind: outWithdraw.kind,
      hasProfiles: Array.isArray(outWithdraw.profiles) && outWithdraw.profiles.length === 2,
      hasCoreDecision: Boolean(outWithdraw.coreDecision),
      coreEvalOk: coreEval.ok,
      coreEvalOutcome: coreEval.ok ? coreEval.value.outcome : coreEval.error,
      coreWinnersByProfile: coreEval.ok ? coreEval.value.winnersByProfile : null,
    }
    record('#3C+#8-core-profiles-ranks-compat', result)
    if (mode === 'after') {
      assert.equal(result.kind, 'withdraw_question')
      assert.equal(result.hasProfiles, true)
      assert.equal(result.hasCoreDecision, true)
      assert.equal(result.coreEvalOk, true)
      assert.equal(result.coreEvalOutcome, 'auto_resolve')
      assert.deepEqual(result.coreWinnersByProfile, { cost: 'A', speed: 'A' })
    }
    p.close()
  }

  // === #4: Hard constraint filters C out, remaining A & B still diverge -> MUST still ask ===
  {
    const model = async () =>
      res({
        evidenceComparable: true,
        missingEvidence: [],
        conflicts: [],
        usedHardConstraints: ['hc-legal'],
      excludedOptions: [{ optionId: 'C', constraintId: 'hc-legal', evidenceIds: ['e3'], reason: '工具 C 未持牌' }],
        usedPreferences: [],
        preferenceComparisons: [
          { priorityId: 'cost', topOptionId: 'A', ranking: ['A', 'B'], reason: '淘汰 C 后，A 月费更低' },
          { priorityId: 'speed', topOptionId: 'B', ranking: ['B', 'A'], reason: '淘汰 C 后，B 到账更快' },
        ],
        recommendedOptionId: 'A',
        conditionalConclusion: '',
        basis: {
          summary: '硬约束已淘汰 C，但 A 省钱、B 更快仍存在取舍。',
          columns: ['工具', '月费', '到账'],
          rows: [['A', '100', 'T+1'], ['B', '300', 'T+0']],
          sourceIds: ['e1', 'e2'],
        },
        tradeoffQuestion: {
          prompt: '已按硬约束排除 C。剩余 A 每月省 200 元，B 早一天到账，你更看重哪项？',
          recommendation: '如不急于当天到账建议选 A',
          hint: '仅本次计划有效',
          options: [
            { id: 'A', label: '选 A（省 200 元）', tradeoff: 'T+1 到账' },
            { id: 'B', label: '选 B（当天到账）', tradeoff: '贵 200 元' },
          ],
        },
        withdrawalReason: '',
        nodeAssessments: [],
      })
    const p = planner(model)
    const out = await p.evaluateJudgment({
      planId: 'plan-4',
      nodeId: 'n3',
      evidenceVersion: 'ev-1',
      goal: '【模拟】三选一收款工具',
      options: [
        { id: 'A', label: '工具 A' },
        { id: 'B', label: '工具 B' },
        { id: 'C', label: '工具 C' },
      ],
      priorities: [
        { id: 'cost', label: '费用优先', description: '月费低' },
        { id: 'speed', label: '速度优先', description: '到账快' },
      ],
      hardConstraints: [{ id: 'hc-legal', label: '需持牌', description: '必须持牌机构', mustSatisfy: true, source: 'user' }],
      knownPreferences: [],
      evidence: [
        { id: 'e1', source: '【模拟】A 报价', summary: '持牌 100 元 T+1', appliesToPlan: true, verified: true },
        { id: 'e2', source: '【模拟】B 报价', summary: '持牌 300 元 T+0', appliesToPlan: true, verified: true },
        { id: 'e3', optionId: 'C', source: '【模拟】C 报价', summary: '未持牌 50 元 T+0', appliesToPlan: true, verified: true },
      ],
    })
    const result = {
      kind: out.kind,
      recommendationDiverges: out.recommendationDiverges,
      hasDecision: Boolean(out.decision),
      usedHardConstraints: out.usedHardConstraints,
    }
    record('#4-constraint-filtered-divergence', result)
    if (mode === 'after') {
      assert.equal(result.kind, 'ask_preference')
      assert.equal(result.recommendationDiverges, true)
      assert.equal(result.hasDecision, true)
    }
    p.close()
  }

  // === #5: Node reusable & option association preserved through normalize -> toProgress & classifyDependencies ===
  {
    const raw = makePlan([
      makeNode({ title: '【模拟】共用报价核对', purpose: 'material', reusable: true }),
      makeNode({ title: '【模拟】未确认可复用素材', purpose: 'material', depends: [1] }),
      makeNode({ title: '【模拟】确定推荐', capability: 'human.choose', purpose: 'none', choices: ['选A', '选B'], depends: [1], requireUserDecision: true }),
      makeNode({
        title: '【模拟】仅为B准备材料',
        purpose: 'material',
        depends: [1],
        optionExclusive: true,
        exclusiveForOptionId: 'B',
        exclusiveDecisionNodeId: 'n3',
        requiresExplicitAuthorization: true,
      }),
      makeNode({ title: '【模拟】最终建议', purpose: 'deliverable', depends: [2, 3, 4] }),
    ])
    const p = planner(async () => res(raw))
    const draft = await p.plan('【模拟】测试 reusable 和选项关联')
    const mapped = toProgress(draft)
    const depCheck = classifyDependencies(
      {
        planId: draft.id,
        nodeId: 'n3',
        evidenceVersion: 'ev-1',
        goal: draft.goal,
        options: [{ id: 'A', label: 'A' }, { id: 'B', label: 'B' }],
        priorities: [{ id: 'cost', label: '费用', description: '低' }],
        hardConstraints: [],
        knownPreferences: [],
        evidence: [],
        nodes: [
          { id: 'n1', title: '共用', dependsOn: [], purpose: 'material', reusable: true, authorized: true, withinBudget: true, preconditionsMet: true },
          { id: 'n2', title: '明确不可复用', dependsOn: ['n1'], purpose: 'material', reusable: false, authorized: true, withinBudget: true, preconditionsMet: true },
          { id: 'n3', title: '决策', dependsOn: ['n1'] },
          { id: 'n4', title: '仅B', dependsOn: ['n1'], purpose: 'material', optionExclusive: true, exclusiveForOptionId: 'B', exclusiveDecisionNodeId: 'n3', requiresExplicitAuthorization: true },
        ],
      },
      [
        { nodeId: 'n1', category: 'shared_material', reusable: true, reason: '共用', partialFactSplit: '' },
        // Model tries to override explicit reusable=false on n2!
        { nodeId: 'n2', category: 'shared_material', reusable: true, reason: '模型企图覆盖', partialFactSplit: '' },
        { nodeId: 'n4', category: 'shared_material', reusable: true, reason: '模型企图放行仅B', partialFactSplit: '' },
      ],
    )
    const depById = new Map(depCheck.dependencies.map((d) => [d.nodeId, d]))
    const result = {
      n1Reusable: mapped.nodes[0].reusable ?? null,
      n2Reusable: mapped.nodes[1].reusable ?? null,
      n3RequireUserDecision: mapped.nodes[2].requireUserDecision ?? null,
      n4OptionExclusive: mapped.nodes[3].optionExclusive ?? null,
      n4ExclusiveForOptionId: mapped.nodes[3].exclusiveForOptionId ?? null,
      n4ExclusiveDecisionNodeId: mapped.nodes[3].exclusiveDecisionNodeId ?? null,
      n4RequiresExplicitAuth: mapped.nodes[3].requiresExplicitAuthorization ?? null,
      depN2ReusableAfterModelOverride: depById.get('n2')?.reusable,
      depN4ExclusiveForOptionId: depById.get('n4')?.exclusiveForOptionId ?? null,
      depN4ExclusiveDecisionNodeId: depById.get('n4')?.exclusiveDecisionNodeId ?? null,
      depN4CanContinue: depById.get('n4')?.canContinueWhileWaiting,
    }
    record('#5-reusable-and-option-association', result)
    if (mode === 'after') {
      assert.equal(result.n1Reusable, true)
      assert.equal(result.n2Reusable, null)
      assert.equal(result.n3RequireUserDecision, true)
      assert.equal(result.n4OptionExclusive, true)
      assert.equal(result.n4ExclusiveForOptionId, 'B')
      assert.equal(result.n4ExclusiveDecisionNodeId, 'n3')
      assert.equal(result.n4RequiresExplicitAuth, true)
      assert.equal(result.depN2ReusableAfterModelOverride, false)
      assert.equal(result.depN4ExclusiveForOptionId, 'B')
      assert.equal(result.depN4ExclusiveDecisionNodeId, 'n3')
      assert.equal(result.depN4CanContinue, false)
    }
    p.close()
  }

  // === #7A: reviewInterrupted skips prior run with missing reason/end instead of freezing ===
  {
    const dir7 = mkdtempSync(join(dir, 'd7a-'))
    const file7 = join(dir7, 'plan.db')
    const modelGate = Promise.withResolvers()
    const enteredModel = Promise.withResolvers()
    const model = async (_prompt, schema) => {
      if ('nodes' in schema.properties) return res(makePlan([makeNode()]))
      enteredModel.resolve()
      await modelGate.promise
      return res({ text: 'ok' })
    }
    let livePacket = null
    let viewState = null
    const mockProgress = {
      packet: () => livePacket,
      show: () => viewState,
      events: () => [],
    }
    const p = planner(model, [], { file: file7, progress: mockProgress })
    const draft = await p.plan('【模拟】7A 缺原因前序测试')
    p.confirm(draft)
    const pktB = {
      approvalCardId: 'card-b',
      inputDigest: createHash('sha256').update(JSON.stringify({ inputs: [], signedManifest: undefined })).digest('hex'),
      capability: 'ai.compose',
      planId: draft.id,
      goal: draft.goal,
      success: draft.success,
      nodeId: 'n1',
      runId: 'run-b',
      kind: 'ai',
      version: 2,
      instruction: draft.nodes[0].instruction,
      modelTier: 'cheap',
      inputs: [],
    }
    livePacket = pktB
    viewState = {
      stage: 'active',
      nodes: [{ id: 'n1', kind: 'ai', status: 'running', phase: 'running', runId: 'run-b', version: 2, approvalCardId: 'card-b', runs: [] }],
    }
    const execP = p.execute(pktB, {})
    await enteredModel.promise
    // Now crash B, and put prior run A with MISSING reason & end!
    livePacket = null
    viewState = {
      stage: 'active',
      nodes: [
        {
          id: 'n1',
          kind: 'ai',
          status: 'paused',
          phase: 'unresolved',
          runId: 'run-b',
          version: 2,
          approvalCardId: 'card-b',
          runs: [
            { id: 'run-a', version: 1, end: undefined, reason: undefined },
            { id: 'run-b', version: 2, end: new Date().toISOString(), reason: 'interrupted' },
          ],
        },
      ],
    }
    const revResult = tryCall(() => p.reviewInterrupted('n1'))
    modelGate.resolve()
    await execP.catch(() => {})
    const result = {
      reviewResult: revResult.ok ? 'PASSED_WITHOUT_FREEZING' : revResult.error,
      returnedRunIds: revResult.ok ? revResult.value.runIds : null,
    }
    record('#7A-missing-reason-prefix-freeze', result)
    if (mode === 'after') {
      assert.equal(revResult.ok, false)
    }
    p.close()
  }

  // === #9: plan / revise requestId idempotency + confirm new vs old requestId ===
  {
    const dbFile = join(dir, 'req-idempotency.db')
    let calls = 0
    const model = async () => {
      calls++
      return res(makePlan([makeNode({ title: `【模拟】稿件#${calls}` })]))
    }
    const p = planner(model, [], { file: dbFile, progress: undefined })
    const d1 = await p.plan('【模拟】首次建稿', { requestId: 'plan-req-1' })
    const planRetry = await tryAsync(() => p.plan('【模拟】首次建稿', { requestId: 'plan-req-1' }))
    const planCollision = await tryAsync(() => p.plan('【模拟】不同目标', { requestId: 'plan-req-1' }))
    const d2 = await p.revise('【模拟】修改意见', { requestId: 'rev-req-1' })
    const revRetry = await tryAsync(() => p.revise('【模拟】修改意见', { requestId: 'rev-req-1' }))
    const revCollision = await tryAsync(() => p.revise('【模拟】不同修改', { requestId: 'rev-req-1' }))
    const confirmTarget = revRetry.ok ? revRetry.value : d2
    const latestDraft = p.current().draft
    const app1 = p.confirm(latestDraft, { requestId: 'conf-req-1' })
    const appSame = tryCall(() => p.confirm(latestDraft, { requestId: 'conf-req-1' }))
    const appNewReqId = tryCall(() => p.confirm(latestDraft, { requestId: 'conf-req-2' }))
    const result = {
      planRetryOk: planRetry.ok,
      planRetryError: planRetry.ok ? null : planRetry.error,
      planCollisionError: planCollision.ok ? 'NO_COLLISION' : planCollision.error,
      revRetrySameRevision: revRetry.ok && revRetry.value.revision === d2.revision,
      revRetryRevision: revRetry.ok ? revRetry.value.revision : revRetry.error,
      revCollisionError: revCollision.ok ? 'NO_COLLISION' : revCollision.error,
      modelCallsTotal: calls,
      confirmSameReqOk: appSame.ok && JSON.stringify(appSame.value) === JSON.stringify(app1),
      confirmNewReqResult: appNewReqId.ok ? 'ACCEPTED_SILENTLY' : appNewReqId.error,
    }
    record('#9-requestId-and-new-vs-old', result)
    if (mode === 'after') {
      assert.equal(result.planRetryOk, true)
      assert.equal(result.planCollisionError, 'REQUEST_COLLISION')
      assert.equal(result.revRetrySameRevision, true)
      assert.equal(result.revCollisionError, 'REQUEST_COLLISION')
      assert.equal(result.modelCallsTotal, 2)
      assert.equal(result.confirmSameReqOk, true)
      assert.equal(result.confirmNewReqResult, 'STALE_DRAFT')
    }
    p.close()
  }

  // === #10: Event continuity gap, cross-node expected.events, and mid-round non-recovery approval card ===
  {
    const planId = 'plan-10'
    const sha = createHash('sha256').update('【模拟】正文').digest('hex')
    const snapshot = {
      runId: 'run-a',
      version: 1,
      planId,
      revision: 1,
      nodeId: 'n1',
      state: 'ready',
      call: { id: 'call-a-1', kind: 'compose', tier: 'cheap', startedAt: '', inputHash: '' },
      artifact: { id: 'art-1', text: '【模拟】正文', sha256: sha },
      packet: {},
      approvalCardId: 'c1',
      inputDigest: 'd',
      packetHash: 'p',
      approvalHash: 'a',
      inputsHash: 'i',
      feedback: null,
      instructionHash: 'h',
      at: '',
      next: '',
    }
    const runs = [
      { id: 'run-a', version: 1, end: '2026-12-22T01:00:00.000Z', reason: 'interrupted' },
      { id: 'run-b', version: 2, end: '2026-12-22T01:05:00.000Z', reason: 'interrupted' },
    ]
    const outputs = [{ runId: 'run-a', version: 1, artifacts: [{ path: 'a.txt', sha256: sha }], check: { ok: false, reason: '返工' } }]

    // (a) Event stream with revision gap [1, 2, 3, 5, 6, 7] (missing 4) and missing revision
    const gappedEvents = [
      { id: 'ev-1', planId, revision: 1, actor: 'chief', command: { type: 'create' } },
      { id: 'ev-2', planId, revision: 2, actor: 'user', command: { type: 'decide', approve: true } },
      { id: 'run-a', planId, revision: 3, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
      // revision 4 missing!
      { id: 'ev-rec', planId, revision: 5, actor: 'system', command: { type: 'reconcile', nodeId: 'n1', runId: 'run-a', version: 1, reason: '核对', result: { artifacts: [{ path: 'a.txt', sha256: sha }] } } },
      { id: 'ev-ver', planId, revision: 6, actor: 'system', command: { type: 'verify', nodeId: 'n1', runId: 'run-a', ok: false, reason: '返工' } },
      { id: 'run-b', planId, revision: 7, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
    ]
    const proofFromGap = buildReconciliationProof({ planId, nodeId: 'n1', events: gappedEvents, runs, outputs, index: 0, snapshot })

    // (b) Contiguous events where expected.events has cross-node n2 on reconcile/verify
    const validContiguous = [
      { id: 'ev-1', planId, revision: 1, actor: 'chief', command: { type: 'create' } },
      { id: 'ev-2', planId, revision: 2, actor: 'user', command: { type: 'decide', approve: true } },
      { id: 'run-a', planId, revision: 3, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
      { id: 'ev-4', planId, revision: 4, actor: 'system', command: { type: 'recover' } },
      { id: 'ev-rec', planId, revision: 5, actor: 'system', command: { type: 'reconcile', nodeId: 'n1', runId: 'run-a', version: 1, reason: '核对', result: { artifacts: [{ path: 'a.txt', sha256: sha }] } } },
      { id: 'ev-ver', planId, revision: 6, actor: 'system', command: { type: 'verify', nodeId: 'n1', runId: 'run-a', ok: false, reason: '返工' } },
      { id: 'run-b', planId, revision: 7, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
    ]
    const validProof = buildReconciliationProof({ planId, nodeId: 'n1', events: validContiguous, runs, outputs, index: 0, snapshot })
    const crossNodeEvents = structuredClone(validContiguous)
    crossNodeEvents[4].command.nodeId = 'n2'
    crossNodeEvents[5].command.nodeId = 'n2'
    const crossNodeVal = validateReconciliationProof(validProof, {
      planId,
      nodeId: 'n1',
      runId: 'run-a',
      version: 1,
      outputCheckReason: '返工',
      sha256: sha,
      events: crossNodeEvents,
    })

    // (c) 3-run chain A -> B -> C where gap A -> B has an unrelated change-card approval instead of recovery card
    const file10 = join(dir, 'retire-3run.db')
    const gate10 = Promise.withResolvers()
    const entered10 = Promise.withResolvers()
    const model10 = async (_p, schema) => {
      if ('nodes' in schema.properties) return res(makePlan([makeNode()]))
      entered10.resolve()
      await gate10.promise
      return res({ text: 'ok' })
    }
    let curPkt = null
    let curView = null
    let curEvents = []
    const mockProg10 = {
      packet: () => curPkt,
      show: () => curView,
      events: () => curEvents,
    }
    const p10 = planner(model10, [], { file: file10, progress: mockProg10 })
    const d10 = await p10.plan('【模拟】三轮中间卡校验')
    p10.confirm(d10)
    const digestEmpty = createHash('sha256').update(JSON.stringify({ inputs: [], signedManifest: undefined })).digest('hex')
    const pktA = {
      approvalCardId: d10.id + ':1',
      inputDigest: digestEmpty,
      capability: 'ai.compose',
      planId: d10.id,
      goal: d10.goal,
      success: d10.success,
      nodeId: 'n1',
      runId: 'run-1',
      kind: 'ai',
      version: 1,
      instruction: d10.nodes[0].instruction,
      modelTier: 'cheap',
      inputs: [],
    }
    curPkt = pktA
    curView = {
      stage: 'active',
      nodes: [{ id: 'n1', kind: 'ai', status: 'running', phase: 'running', runId: 'run-1', version: 1, approvalCardId: pktA.approvalCardId, runs: [] }],
    }
    const exec10 = p10.execute(pktA, {})
    await entered10.promise
    const pktC = { ...pktA, runId: 'run-3', approvalCardId: d10.id + ':9' }
    curPkt = pktC
    curView = {
      stage: 'active',
      nodes: [
        {
          id: 'n1',
          kind: 'ai',
          status: 'running',
          phase: 'running',
          runId: 'run-3',
          version: 1,
          approvalCardId: pktC.approvalCardId,
          runs: [
            { id: 'run-1', version: 1, end: '2026-12-22T01:00:00.000Z', reason: 'interrupted' },
            { id: 'run-2', version: 1, end: '2026-12-22T01:02:00.000Z', reason: 'interrupted' },
            { id: 'run-3', version: 1 },
          ],
        },
      ],
    }
    // Unrelated decision/change card approval between run-1 and run-2 (no recover, no confirmedStopped)
    curEvents = [
      { id: 'ev-1', planId: d10.id, revision: 1, actor: 'chief', command: { type: 'create' } },
      { id: 'ev-2', planId: d10.id, revision: 2, actor: 'user', command: { type: 'decide', cardId: d10.id + ':1', approve: true } },
      { id: 'run-1', planId: d10.id, revision: 3, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
      { id: 'ev-4', planId: d10.id, revision: 4, actor: 'user', command: { type: 'decide', cardId: d10.id + ':unrelated', approve: true, note: '其他节点决定' } },
      { id: 'run-2', planId: d10.id, revision: 5, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
      { id: 'ev-6', planId: d10.id, revision: 6, actor: 'system', command: { type: 'recover' } },
      { id: 'ev-7', planId: d10.id, revision: 7, actor: 'user', command: { type: 'decide', cardId: d10.id + ':9', approve: true, confirmedStopped: true, oldRunId: 'run-1', stoppedRunIds: ['run-1', 'run-2'] } },
      { id: 'run-3', planId: d10.id, revision: 8, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
    ]
    const retireWithBogusMid = tryCall(() => p10.retireInterrupted('run-1', pktC, ['run-1', 'run-2']))
    gate10.resolve()
    await exec10.catch(() => {})
    p10.close()

    const result = {
      gapProofBuilt: proofFromGap !== null,
      crossNodeAccepted: crossNodeVal.ok,
      bogusMidCardRetireOk: retireWithBogusMid.ok,
      bogusMidCardRetireError: retireWithBogusMid.ok ? null : retireWithBogusMid.error,
    }
    record('#10-continuity-identity-and-mid-round-cards', result)
    if (mode === 'after') {
      assert.equal(result.gapProofBuilt, false)
      assert.equal(result.crossNodeAccepted, false)
      assert.equal(result.bogusMidCardRetireOk, false)
    }
  }

  // === #11: correctDecision version checks, questionHistory('n3'), conclusion unlock, idempotency ===
  {
    const dbFile = join(dir, 'corr-11.db')
    const p1 = planner(async () => res({}), [], { file: dbFile, progress: undefined })
    const dec = {
      questionVersion: 1,
      evidenceVersion: 'ev-1',
      prompt: '选 A 还是 B？',
      recommendation: '建议 A',
      hint: '仅本次有效',
      scope: 'plan',
      allowFreeReply: true,
      allowCorrection: true,
      options: [
        { id: 'A', label: '选 A', note: '选 A' },
        { id: 'B', label: '选 B', note: '选 B' },
      ],
      basis: { summary: 'A 便宜 B 快', columns: ['工具', '月费'], rows: [['A', '100'], ['B', '300']], sources: ['报价'], gap: null, conflict: null },
    }
    if (typeof p1.openQuestion === 'function') {
      p1.openQuestion('plan-11', 'n3', dec)
    } else {
      // In "before" mode, openQuestion wasn't exposed on planner(); open via evaluateJudgment
      const m = async () =>
        res({
          evidenceComparable: true,
          missingEvidence: [],
          conflicts: [],
          usedHardConstraints: [],
          usedPreferences: [],
          preferenceComparisons: [
            { priorityId: 'cost', topOptionId: 'A', ranking: ['A', 'B'], reason: '便宜' },
            { priorityId: 'speed', topOptionId: 'B', ranking: ['B', 'A'], reason: '快' },
          ],
          recommendedOptionId: 'A',
          conditionalConclusion: '',
          basis: { summary: 'A 便宜 B 快', columns: ['工具', '月费'], rows: [['A', '100'], ['B', '300']], sourceIds: ['e1'] },
          tradeoffQuestion: { prompt: '选 A 还是 B？', recommendation: '建议 A', hint: '仅本次有效', options: [{ id: 'A', label: '选 A', tradeoff: '便宜' }, { id: 'B', label: '选 B', tradeoff: '快' }] },
          withdrawalReason: '',
          nodeAssessments: [],
        })
      const pTmp = planner(m, [], { file: dbFile, progress: undefined })
      await pTmp.evaluateJudgment({
        planId: 'plan-11',
        nodeId: 'n3',
        evidenceVersion: 'ev-1',
        goal: '【模拟】',
        options: [{ id: 'A', label: 'A' }, { id: 'B', label: 'B' }],
        priorities: [{ id: 'cost', label: '费用', description: '低' }, { id: 'speed', label: '速度', description: '快' }],
        hardConstraints: [],
        knownPreferences: [],
        evidence: [{ id: 'e1', source: '报价', summary: 'A/B', appliesToPlan: true, verified: true }],
      })
      pTmp.close()
    }
    p1.withdrawQuestion({
      nodeId: 'n3',
      questionVersion: 1,
      withdrawal: {
        nodeId: 'n3',
        questionVersion: 1,
        originalQuestion: '选 A 还是 B？',
        reason: '新证据收敛',
        evidenceVersion: 'ev-2',
        basis: dec.basis,
        at: new Date().toISOString(),
        actor: 'system',
        recordedAsUserApproval: false,
        recordedAsUserPreference: false,
        expandsAuthorization: false,
      },
    })
    const beforeCorrStart = p1.claimConclusionStart({
      nodeId: 'n3',
      requiredSharedNodeIds: ['n1'],
      completedNodeIds: ['n1'],
      conclusionRunId: 'run-pre-corr',
    })
    const staleQV = tryCall(() =>
      p1.correctDecision({ nodeId: 'n3', statement: '过期版本纠正', questionVersion: 99, evidenceVersion: 'ev-2' }),
    )
    const staleEV = tryCall(() =>
      p1.correctDecision({ nodeId: 'n3', statement: '过期证据纠正', questionVersion: 1, evidenceVersion: 'ev-old' }),
    )
    const corrReqId = 'corr-req-1'
    const validCorr = tryCall(() =>
      p1.correctDecision({ nodeId: 'n3', statement: '我更看重接口稳定性', questionVersion: 1, evidenceVersion: 'ev-2', requestId: corrReqId }),
    )
    const retryCorr = tryCall(() =>
      p1.correctDecision({ nodeId: 'n3', statement: '我更看重接口稳定性', questionVersion: 1, evidenceVersion: 'ev-2', requestId: corrReqId }),
    )
    const historyForN3 = p1.questionHistory('n3')
    const afterCorrStart1 = p1.claimConclusionStart({
      nodeId: 'n3',
      requiredSharedNodeIds: ['n1'],
      completedNodeIds: ['n1'],
      conclusionRunId: 'run-post-corr-1',
    })
    const afterCorrStart2 = p1.claimConclusionStart({
      nodeId: 'n3',
      requiredSharedNodeIds: ['n1'],
      completedNodeIds: ['n1'],
      conclusionRunId: 'run-post-corr-2',
    })
    p1.close()
    const pReopen = planner(async () => res({}), [], { file: dbFile, progress: undefined })
    const historyAfterReopen = pReopen.questionHistory('n3')
    const retryAfterReopen = tryCall(() =>
      pReopen.correctDecision({ nodeId: 'n3', statement: '我更看重接口稳定性', questionVersion: 1, evidenceVersion: 'ev-2', requestId: corrReqId }),
    )
    pReopen.close()
    const result = {
      preCorrStarted: beforeCorrStart.started,
      staleQVRejected: !staleQV.ok,
      staleQVError: staleQV.ok ? 'ACCEPTED' : staleQV.error,
      staleEVRejected: !staleEV.ok,
      staleEVError: staleEV.ok ? 'ACCEPTED' : staleEV.error,
      historyHasCorrectionUnderN3: historyForN3.some((h) => h.event === 'user_correction'),
      historyAfterReopenHasCorrection: historyAfterReopen.some((h) => h.event === 'user_correction'),
      afterCorrStart1Started: afterCorrStart1.started,
      afterCorrStart2Started: afterCorrStart2.started,
      retryIdempotentSameId: validCorr.ok && retryCorr.ok && validCorr.value.id === retryCorr.value.id,
      retryAfterReopenSameId: validCorr.ok && retryAfterReopen.ok && validCorr.value.id === retryAfterReopen.value.id,
    }
    record('#11-correctDecision-version-history-unlock-idempotency', result)
    if (mode === 'after') {
      assert.equal(result.preCorrStarted, true)
      assert.equal(result.staleQVError, 'STALE_QUESTION_VERSION')
      assert.equal(result.staleEVError, 'STALE_EVIDENCE_VERSION')
      assert.equal(result.historyHasCorrectionUnderN3, true)
      assert.equal(result.historyAfterReopenHasCorrection, true)
      assert.equal(result.afterCorrStart1Started, true)
      assert.equal(result.afterCorrStart2Started, false)
      assert.equal(result.retryIdempotentSameId, true)
      assert.equal(result.retryAfterReopenSameId, true)
    }
  }

  // === #12 + replan explicit materials: budget null all dims, explicit materials: [], authorization, fromSummary ===
  {
    const progress = new Progress(':memory:', { workspaceId: 'mock-12', deviceId: 'local', tools: [] })
    const p1 = planner(async () => res(makePlan([makeNode()])))
    const draft = await p1.plan('【模拟】契约字段对齐', {
      fromPlanId: 'old-plan-1',
      fromRevision: 3,
      fromSummary: {
        planId: 'old-plan-1',
        revision: 3,
        goal: '原目标',
        materials: [{ id: 'm1', name: '报价.xlsx', size: 4200, verified: true }],
        priorDecisions: [{ nodeId: 'n2', question: '偏省钱还是快？', answer: '省钱', status: 'needs_review' }],
      },
      budget: { tokens: 20000, usd: null, activeMinutes: 60 },
      denyToolTags: ['external_write', 'purchase'],
    })
    const mapped = toProgress(draft)
    const createViaToProgress = tryCall(() =>
      progress.apply(mapped.id, randomUUID(), { actor: 'chief', command: { type: 'create', plan: mapped } }),
    )
    p1.close()

    // Explicit empty materials: [] on replan must NOT backfill from fromSummary.materials, while fromSummary keeps provenance;
    // Also test budget with null tokens/usd/activeMinutes.
    const p2 = planner(async () => res(makePlan([makeNode()])))
    const emptyMatRes = await tryAsync(() =>
      p2.plan('【模拟】清空材料复制重拟', {
        fromPlanId: 'old-plan-1',
        fromRevision: 3,
        fromSummary: {
          planId: 'old-plan-1',
          revision: 3,
          goal: '原目标',
          materials: [{ id: 'm1', name: '报价.xlsx', size: 4200, verified: true }],
          priorDecisions: [],
        },
        materials: [],
        budget: { tokens: null, usd: null, activeMinutes: 60 },
      }),
    )
    p2.close()

    const result = {
      draftBudgetUsd: draft.budget.usd,
      mappedBudget: mapped.budget,
      createViaToProgressOk: createViaToProgress.ok,
      createViaToProgressError: createViaToProgress.ok ? null : createViaToProgress.error,
      mappedAuthHasAllowExternalActions: mapped.authorization ? 'allowExternalActions' in mapped.authorization : false,
      mappedAuthHasAllowPurchase: mapped.authorization ? 'allowPurchase' in mapped.authorization : false,
      mappedFromSummaryHasDecisions: Boolean(mapped.fromSummary?.decisions?.length),
      mappedMaterialsSizeIsString: mapped.materials?.[0]?.size === '4200',
      nullTokensBudgetOk: emptyMatRes.ok,
      nullTokensBudgetError: emptyMatRes.ok ? null : emptyMatRes.error,
      explicitEmptyMaterialsKeptEmpty: emptyMatRes.ok ? emptyMatRes.value.materials.length === 0 : null,
      fromSummaryKeepsSourceMaterials: emptyMatRes.ok ? emptyMatRes.value.fromSummary?.materials.length === 1 : null,
    }
    record('#12-contract-alignment-and-replan-materials', result)
    if (mode === 'after') {
      assert.equal(result.draftBudgetUsd, null)
      assert.deepEqual(result.mappedBudget, { tokens: 20000, activeMinutes: 60 })
      assert.equal(result.createViaToProgressOk, true)
      assert.equal(result.mappedAuthHasAllowExternalActions, true)
      assert.equal(result.mappedAuthHasAllowPurchase, true)
      assert.equal(result.mappedFromSummaryHasDecisions, true)
      assert.equal(result.mappedMaterialsSizeIsString, true)
      assert.equal(result.nullTokensBudgetOk, true)
      assert.equal(result.explicitEmptyMaterialsKeptEmpty, true)
      assert.equal(result.fromSummaryKeepsSourceMaterials, true)
    }
    progress.close()
  }

  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
