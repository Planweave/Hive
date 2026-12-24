import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  RULE_VERSION,
  buildReconciliationProof,
  classifyDependencies,
  normalize,
  planner,
  toProgress,
  validateReconciliationProof,
  verifyEventStream,
  type EvidenceBundle,
  type ProgressEventRecord,
  type ProgressSource,
  type Packet,
} from './planner.ts'
import { quotes } from './test/quotes.ts'
import type { Model } from './model.ts'

const response = (value: unknown) => ({
  value,
  model: 'fixture-rework1',
  session: 'sim-rework1',
  usage: { input_tokens: 90, output_tokens: 35 },
  cost: null,
})

const makeNode = (overrides: Record<string, unknown> = {}) => ({
  title: '【模拟】撰写建议',
  instruction: '输出一页建议',
  minutes: 6,
  policy: '交付',
  why: '交付成果',
  gate: '预览签收',
  capability: 'ai.compose',
  purpose: 'deliverable',
  depends: [] as number[],
  choices: [] as string[],
  seconds: 0,
  modelTier: 'cheap',
  ...overrides,
})

const makePlan = (nodes: Record<string, unknown>[], overrides: Record<string, unknown> = {}) => ({
  name: '【模拟】返工一轮测试',
  goal: '【模拟】验证返工一轮修复项',
  success: '全部边界成立',
  mode: 'delivery',
  minutes: 15,
  limitation: '仅【模拟】',
  nodes,
  ...overrides,
})

const baseBundle = (overrides: Partial<EvidenceBundle> = {}): EvidenceBundle => ({
  planId: 'plan-rw1',
  nodeId: 'n3',
  evidenceVersion: 'ev-1',
  goal: '【模拟】三选一收款工具调研',
  options: [
    { id: 'A', label: '工具 A' },
    { id: 'B', label: '工具 B' },
    { id: 'C', label: '工具 C' },
  ],
  priorities: [
    { id: 'cost', label: '费用优先', description: '月费最低' },
    { id: 'speed', label: '到账速度优先', description: '到账最快' },
  ],
  hardConstraints: [],
  knownPreferences: [],
  evidence: [
    { id: 'e1', source: '【模拟】报价A', checkedAt: '2026-12-22', optionId: 'A', summary: '100元 T+1', appliesToPlan: true, verified: true },
    { id: 'e2', source: '【模拟】报价B', checkedAt: '2026-12-22', optionId: 'B', summary: '300元 T+0', appliesToPlan: true, verified: true },
    { id: 'e3', source: '【模拟】报价C', checkedAt: '2026-12-22', optionId: 'C', summary: '未持牌 50元 T+0', appliesToPlan: true, verified: true },
  ],
  ...overrides,
})

describe('返工一轮 #1 + #5 + #12：toProgress 保真、节点 reusable/选项关联、预算 null 规范化与重拟显式 materials', () => {
  it('#1/#5/#12：toProgress 完整保留 hive-v1 元数据、预算规范化、双字段 fromSummary 与节点 reusable/exclusive 绑定', async () => {
    const raw = makePlan([
      makeNode({ title: '【模拟】共用报价核对', purpose: 'material', reusable: true }),
      makeNode({ title: '【模拟】未确认可复用素材', purpose: 'material', depends: [1] }),
      makeNode({
        title: '【模拟】确定推荐',
        capability: 'human.choose',
        purpose: 'none',
        choices: ['选A', '选B'],
        depends: [1],
        requireUserDecision: true,
      }),
      makeNode({
        title: '【模拟】仅为B准备申请材料',
        purpose: 'material',
        depends: [1],
        optionExclusive: true,
        exclusiveForOptionId: 'B',
        exclusiveDecisionNodeId: 'n3',
        requiresExplicitAuthorization: true,
      }),
      makeNode({ title: '【模拟】一页选型建议', purpose: 'deliverable', depends: [2, 3, 4] }),
    ])
    const p = planner(vi.fn<Model>().mockResolvedValueOnce(response(raw)), ['human.signoff', 'verify.review'])
    const draft = await p.plan('【模拟】完整透传校验', {
      fromPlanId: 'old-plan-9',
      fromRevision: 4,
      fromSummary: {
        planId: 'old-plan-9',
        revision: 4,
        goal: '原目标',
        materials: [
          { id: 'm1', name: '报价单.xlsx', size: 4200, verified: true },
          { id: 'm1', name: '报价单.xlsx', size: 4200, verified: true },
          { id: 'm2', name: '未核实附件.txt', verified: false },
        ],
        decisions: [{ nodeId: 'n3', answer: '省钱优先', status: 'needs_review' }],
      },
      budget: { tokens: 20000, usd: null, activeMinutes: null },
      denyToolTags: ['external_write', 'purchase'],
      startAt: '2026-12-22',
      endAt: '2026-12-24',
      deadline: '2026-12-25',
    })

    expect(draft.budget).toEqual({ tokens: 20000, usd: null, activeMinutes: null })
    expect(draft.materials).toHaveLength(1)
    expect(draft.fromSummary?.inheritedApproval).toBe(false)
    expect(draft.fromSummary?.decisions).toEqual([{ nodeId: 'n3', answer: '省钱优先', status: 'needs_review' }])
    expect(draft.fromSummary?.priorDecisions).toHaveLength(1)

    const mapped = toProgress(draft)
    expect(mapped.ruleVersion).toBe(RULE_VERSION)
    expect(mapped.origin).toBe('replan')
    expect(mapped.draftId).toBe(draft.id)
    expect(mapped.draftRevision).toBe(1)
    expect(mapped.fromPlanId).toBe('old-plan-9')
    expect(mapped.fromRevision).toBe(4)
    expect(mapped.startAt).toBe('2026-12-22')
    expect(mapped.endAt).toBe('2026-12-24')
    expect(mapped.deadline).toBe('2026-12-25')
    expect(mapped.budget).toEqual({ tokens: 20000 })
    expect(mapped.authorization).toEqual({
      capabilities: ['ai.compose', 'human.choose', 'human.signoff', 'verify.review'],
      denyToolTags: ['external_write', 'purchase'],
      scope: 'simulation',
      allowExternalActions: false,
      allowPurchase: false,
    })
    expect(mapped.deliverables.map((d) => d.nodeId)).toEqual(['n5'])
    expect(mapped.materials?.[0]?.size).toBe('4200')
    expect(mapped.fromSummary?.decisions).toEqual([{ nodeId: 'n3', answer: '省钱优先', status: 'needs_review' }])
    expect(mapped.fromSummary?.inheritedApproval).toBe(false)
    expect(mapped.validation).toMatchObject({ status: 'valid', canConfirm: true })
    expect(mapped.planningCalls).toBe(1)

    expect(mapped.nodes[0]?.reusable).toBe(true)
    expect(mapped.nodes[1]?.reusable).toBeUndefined()
    expect(mapped.nodes[2]?.requireUserDecision).toBe(true)
    expect(mapped.nodes[3]).toMatchObject({
      optionExclusive: true,
      exclusiveForOptionId: 'B',
      exclusiveDecisionNodeId: 'n3',
      requiresExplicitAuthorization: true,
    })

    const approval = p.confirm(draft, { requestId: 'conf-budget-norm' })
    expect(approval.budget).toEqual({ tokens: 20000 })
    p.close()
  })

  it('#5：拒绝矛盾的节点可复用标记，classifyDependencies 绝不被模型覆盖显式 reusable=false 或 optionExclusive', () => {
    expect(() =>
      normalize(
        makePlan([
          makeNode({ purpose: 'material', reusable: true, optionExclusive: true }),
          makeNode({ depends: [1] }),
        ]),
      ),
    ).toThrow('选项专属节点不能标为可复用')

    expect(() =>
      normalize(
        makePlan([
          makeNode({ purpose: 'material', reusable: true, requiresExplicitAuthorization: true }),
          makeNode({ depends: [1] }),
        ]),
      ),
    ).toThrow('需显式授权节点不能标为自动可复用')

    expect(() =>
      normalize(
        makePlan([
          makeNode({ purpose: 'material', exclusiveDecisionNodeId: 'n1' }),
          makeNode({ depends: [1] }),
        ]),
      ),
    ).toThrow('exclusiveDecisionNodeId')

    const { dependencies } = classifyDependencies(
      baseBundle({
        nodes: [
          { id: 'n1', title: '明确不可复用', dependsOn: [], purpose: 'material', reusable: false, authorized: true, withinBudget: true, preconditionsMet: true },
          { id: 'n2', title: '仅B专属', dependsOn: [], purpose: 'material', optionExclusive: true, exclusiveForOptionId: 'B', exclusiveDecisionNodeId: 'n3', requiresExplicitAuthorization: true },
          { id: 'n3', title: '决策', dependsOn: ['n1'] },
        ],
      }),
      [
        { nodeId: 'n1', category: 'shared_material', reusable: true, reason: '企图覆盖 false', partialFactSplit: '' },
        { nodeId: 'n2', category: 'shared_material', reusable: true, reason: '企图放行专属', partialFactSplit: '' },
      ],
    )
    const byId = new Map(dependencies.map((d) => [d.nodeId, d]))
    expect(byId.get('n1')).toMatchObject({ reusable: false, canContinueWhileWaiting: false })
    expect(byId.get('n2')).toMatchObject({
      reusable: false,
      category: 'option_exclusive',
      optionExclusive: true,
      exclusiveForOptionId: 'B',
      exclusiveDecisionNodeId: 'n3',
      requiresExplicitAuthorization: true,
      canContinueWhileWaiting: false,
    })
  })

  it('#12/协议：复制重拟显式传 materials: [] 按权威列表处理，绝不从 fromSummary 回填，且按 id/sha256/name 去重', async () => {
    const sha256 = createHash('sha256').update('【模拟】旧报价').digest('hex')
    const model = vi.fn<Model>().mockResolvedValue(response(makePlan([makeNode()])))
    const p1 = planner(model)
    const emptyDraft = await p1.plan('【模拟】清空材料重拟', {
      fromPlanId: 'old-1',
      fromRevision: 2,
      fromSummary: {
        planId: 'old-1',
        revision: 2,
        materials: [{ id: 'm1', name: '旧报价.xlsx', verified: true }],
      },
      materials: [],
    })
    expect(emptyDraft.materials).toEqual([])
    expect(emptyDraft.fromSummary?.materials.map((m) => m.id)).toEqual(['m1'])
    expect(emptyDraft.fromSummary?.materials[0]?.verified).toBe(false)
    expect(toProgress(emptyDraft).materials).toBeUndefined()
    const edited = await p1.revise('【模拟】只改标题')
    expect(edited.materials).toEqual([])
    expect(toProgress(edited).fromSummary).toMatchObject({
      inheritedApproval: false, materials: [{ id: 'm1', name: '旧报价.xlsx', verified: false }],
    })
    expect(p1.current().approval).toBeUndefined()
    p1.close()

    const p2 = planner(model)
    const dedupDraft = await p2.plan('【模拟】去重材料重拟', {
      fromPlanId: 'old-1',
      fromRevision: 2,
      fromSummary: {
        planId: 'old-1',
        revision: 2,
        materials: [{ id: 'm1', name: '旧报价.xlsx', sha256, verified: true }],
      },
      materials: [
        { id: '', name: '旧报价.xlsx', sha256 },
        { id: '', name: '旧报价.xlsx', sha256 },
        { id: '', name: '新补充.txt' },
        { id: '', name: '新补充.txt' },
      ],
    })
    expect(dedupDraft.materials).toHaveLength(2)
    expect(dedupDraft.materials[0]?.verified).toBe(true)
    expect(dedupDraft.materials[1]?.verified).toBe(false)
    p2.close()
  })

  it('#1/#12：非可确认草稿（unavailable/invalid/needs_clarification/needs_revision）在 toProgress 中保持 canConfirm=false', async () => {
    const missingPlan = makePlan([makeNode({ purpose: undefined })])
    const timeoutModel = vi
      .fn<Model>()
      .mockResolvedValueOnce(response(missingPlan))
      .mockRejectedValueOnce(new Error('TIMEOUT'))
    const p = planner(timeoutModel)
    const d = await p.plan('【模拟】超时保留草稿')
    expect(d.validation.status).toBe('unavailable')
    expect(d.validation.canConfirm).toBe(false)
    const mapped = toProgress(d)
    expect(mapped.ruleVersion).toBe(RULE_VERSION)
    expect(mapped.validation.status).toBe('unavailable')
    expect(mapped.validation.canConfirm).toBe(false)
    expect(mapped.validation.errorCode).toBe('TIMEOUT')
    p.close()
  })
})

describe('返工一轮 #3 + #4 + #8 + #11：纯计算判断、约束过滤后分歧仍问、无偏好防重与纠正历史/解锁', () => {
  it('#4：硬约束淘汰部分候选或引用旧偏好后，剩余合格候选仍分歧时绝不吞掉取舍', async () => {
    const model = vi.fn<Model>().mockResolvedValue(
      response({
        evidenceComparable: true,
        missingEvidence: [],
        conflicts: [],
        usedHardConstraints: ['hc-license'],
        usedPreferences: ['pref-old'],
        excludedOptions: [
          { optionId: 'C', constraintId: 'hc-license', evidenceIds: ['e3'], reason: '工具 C 未持牌，不满足硬约束' },
        ],
        preferenceComparisons: [
          { priorityId: 'cost', topOptionId: 'A', ranking: ['A', 'B'], reason: '淘汰 C 后 A 便宜' },
          { priorityId: 'speed', topOptionId: 'B', ranking: ['B', 'A'], reason: '淘汰 C 后 B 快' },
        ],
        recommendedOptionId: 'A',
        conditionalConclusion: '',
        basis: { summary: 'A 省钱 B 更快', columns: ['工具', '月费', '到账'], rows: [['A', '100', 'T+1'], ['B', '300', 'T+0']], sourceIds: ['e1', 'e2'] },
        tradeoffQuestion: {
          prompt: '淘汰 C 后，A 省 200 元、B 早一天到账，怎么选？',
          recommendation: '建议 A',
          hint: '仅本次有效',
          options: [
            { id: 'A', label: '每月省 200 元', tradeoff: 'T+1' },
            { id: 'B', label: '提前一天到账', tradeoff: '多 200 元' },
          ],
        },
        withdrawalReason: '',
        nodeAssessments: [],
      }),
    )
    const p = planner(model)
    const out = await p.evaluateJudgment(
      baseBundle({
        hardConstraints: [{ id: 'hc-license', label: '持牌', description: '必须持牌', mustSatisfy: true, source: 'user' }],
        knownPreferences: [{ id: 'pref-old', label: '旧偏好', statement: '尽量透明', scope: 'plan', source: 'user_goal', recordedAt: new Date().toISOString() }],
      }),
    )
    expect(out.kind).toBe('ask_preference')
    expect(out.recommendationDiverges).toBe(true)
    expect(out.decision).not.toBeNull()
    expect(out.profiles).toEqual([
      { id: 'cost', label: '费用优先', winnerOptionId: 'A' },
      { id: 'speed', label: '到账速度优先', winnerOptionId: 'B' },
    ])
    expect(out.coreDecision.profiles).toEqual(out.profiles)
    expect(out.coreDecision.options.find((o) => o.id === 'A')?.ranks).toEqual({ cost: 1, speed: 2 })
    expect(out.coreDecision.options.find((o) => o.id === 'B')?.ranks).toEqual({ cost: 2, speed: 1 })
    p.close()
  })

  it('#3A/#3B/#8：迟到评估不覆盖用户答案；无偏好结论跨重启只启动一次；撤回携带核心可验算 coreDecision', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rw1-q3-'))
    const file = join(dir, 'plan.db')
    const { input, modelResponse: askRaw } = quotes()
    askRaw.tradeoffQuestion.options = [
      { id: 'cost', label: '每月省 200 元', tradeoff: '省钱' },
      { id: 'speed', label: '提前一天到账', tradeoff: '更快' },
    ]
    try {
      const model = vi.fn<Model>().mockResolvedValue(response(askRaw))
      const p1 = planner(model, [], { file })
      const eval1 = await p1.evaluateJudgment(baseBundle(input))
      expect(eval1.kind).toBe('ask_preference')
      // Pure evaluation does NOT mutate questions table
      expect(p1.questionState('n3')).toBeUndefined()
      // Priority-ID options aligned cleanly in coreDecision so profiles[].winnerOptionId exist in coreDecision.options
      expect(eval1.coreDecision.options.map((o) => o.id)).toEqual(['A', 'B'])
      expect(eval1.coreDecision.profiles).toEqual([
        { id: 'cost', label: '费用优先', winnerOptionId: 'A' },
        { id: 'speed', label: '到账速度优先', winnerOptionId: 'B' },
      ])

      // Explicit openQuestion supports requestId idempotency & blocks same-evidenceVersion bump
      const opened = p1.openQuestion('plan-rw1', 'n3', eval1.decision!, { requestId: 'open-1' })
      expect(p1.openQuestion('plan-rw1', 'n3', eval1.decision!, { requestId: 'open-1' })).toEqual(opened)
      expect(() =>
        p1.openQuestion('plan-rw1', 'n3', { ...eval1.decision!, questionVersion: 2 }, { requestId: 'open-2' }),
      ).toThrow('STALE_EVIDENCE_VERSION')

      const next = quotes(eval1.decision!)
      model.mockResolvedValueOnce(response(next.modelResponse))
      const update = await p1.evaluateJudgment(baseBundle(next.input))
      expect(update.kind).toBe('withdraw_question')
      expect(update.withdrawal?.decision).toEqual(update.coreDecision)
      expect(update.coreDecision.profiles.map(lens => lens.winnerOptionId)).toEqual(['A', 'A'])

      // Answer + start conclusion, then late openQuestion is rejected
      p1.answerQuestion({ nodeId: 'n3', questionVersion: 1, evidenceVersion: 'ev-1', choiceId: 'cost', requestId: 'ans-1' })
      expect(
        p1.claimConclusionStart({ nodeId: 'n3', requiredSharedNodeIds: ['n1'], completedNodeIds: ['n1'], conclusionRunId: 'c-1' }).started,
      ).toBe(true)
      expect(() =>
        p1.openQuestion('plan-rw1', 'n3', { ...eval1.decision!, questionVersion: 2, evidenceVersion: 'ev-2' }),
      ).toThrow('QUESTION_ALREADY_ANSWERED')

      expect(p1.withdrawQuestion({ nodeId: 'n3', questionVersion: 1, withdrawal: update.withdrawal! }))
        .toMatchObject({ applied: false, winner: 'user_answer', recompareRequired: true })
      expect(p1.questionState('n3')?.answer?.choiceId).toBe('A')

      // No-preference node n9 (Q01/Q03): starts ONCE and persists across restart!
      const auto1 = p1.claimConclusionStart({
        nodeId: 'n9',
        requiredSharedNodeIds: ['n1'],
        completedNodeIds: ['n1'],
        conclusionRunId: 'auto-1',
        requestId: 'claim-auto-1',
      })
      expect(auto1).toMatchObject({ ready: true, started: true, alreadyStarted: false, conclusionRunId: 'auto-1' })
      const auto2 = p1.claimConclusionStart({
        nodeId: 'n9',
        requiredSharedNodeIds: ['n1'],
        completedNodeIds: ['n1'],
        conclusionRunId: 'auto-2',
      })
      expect(auto2).toMatchObject({ ready: true, started: false, alreadyStarted: true, conclusionRunId: 'auto-1' })
      p1.close()

      const p2 = planner(vi.fn<Model>().mockResolvedValue(response(askRaw)), [], { file })
      const auto3 = p2.claimConclusionStart({
        nodeId: 'n9',
        requiredSharedNodeIds: ['n1'],
        completedNodeIds: ['n1'],
        conclusionRunId: 'auto-3',
      })
      expect(auto3).toMatchObject({ ready: true, started: false, alreadyStarted: true, conclusionRunId: 'auto-1' })
      expect(() =>
        p2.openQuestion('plan-rw1', 'n9', eval1.decision!),
      ).toThrow('CONCLUSION_ALREADY_STARTED')
      p2.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('#11：correctDecision 校验状态/版本/allowCorrection、挂在 nodeId 下记录历史、解锁重算单次启动并支持幂等重启', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rw1-q11-'))
    const file = join(dir, 'plan.db')
    const decision = {
      questionVersion: 1,
      evidenceVersion: 'ev-1',
      prompt: '选 A 或 B？',
      recommendation: '建议 A',
      hint: '仅本次有效',
      scope: 'plan' as const,
      allowFreeReply: true,
      allowCorrection: true,
      options: [
        { id: 'A', label: '选 A', note: '选 A', ranks: { cost: 1, speed: 2 } },
        { id: 'B', label: '选 B', note: '选 B', ranks: { cost: 2, speed: 1 } },
      ],
      profiles: [
        { id: 'cost', label: '费用', winnerOptionId: 'A' },
        { id: 'speed', label: '速度', winnerOptionId: 'B' },
      ],
      basis: { summary: 'A/B 取舍', columns: ['工具'], rows: [['A'], ['B']], sources: ['报价'], gap: null, conflict: null },
    }
    try {
      const p1 = planner(vi.fn<Model>(), [], { file })
      // Cannot correct non-existent or still-open question
      expect(() =>
        p1.correctDecision({ nodeId: 'n3', statement: '改选 B', questionVersion: 1, evidenceVersion: 'ev-1' }),
      ).toThrow('UNKNOWN_QUESTION')
      p1.openQuestion('plan-11', 'n3', decision)
      expect(() =>
        p1.correctDecision({ nodeId: 'n3', statement: '改选 B', questionVersion: 1, evidenceVersion: 'ev-1' }),
      ).toThrow('QUESTION_NOT_DECIDED')

      // Forbidden when allowCorrection=false
      p1.openQuestion('plan-11', 'n4', { ...decision, allowCorrection: false })
      p1.answerQuestion({ nodeId: 'n4', questionVersion: 1, evidenceVersion: 'ev-1', choiceId: 'A' })
      expect(() =>
        p1.correctDecision({ nodeId: 'n4', statement: '改选 B', questionVersion: 1, evidenceVersion: 'ev-1' }),
      ).toThrow('FORBIDDEN')

      // Answer n3 + start conclusion, then test stale version rejections and valid correction
      p1.answerQuestion({ nodeId: 'n3', questionVersion: 1, evidenceVersion: 'ev-1', choiceId: 'A' })
      expect(
        p1.claimConclusionStart({ nodeId: 'n3', requiredSharedNodeIds: ['n1'], completedNodeIds: ['n1'], conclusionRunId: 'pre-1' }).started,
      ).toBe(true)
      expect(() =>
        p1.correctDecision({ nodeId: 'n3', statement: '改选 B', questionVersion: 2, evidenceVersion: 'ev-1' }),
      ).toThrow('STALE_QUESTION_VERSION')
      expect(() =>
        p1.correctDecision({ nodeId: 'n3', statement: '改选 B', questionVersion: 1, evidenceVersion: 'ev-old' }),
      ).toThrow('STALE_EVIDENCE_VERSION')

      const corr = p1.correctDecision({
        nodeId: 'n3',
        statement: '更看重到账速度，改选 B',
        questionVersion: 1,
        evidenceVersion: 'ev-1',
        requestId: 'corr-1',
      })
      // Same requestId replays identically; different payload collides
      expect(
        p1.correctDecision({
          nodeId: 'n3',
          statement: '更看重到账速度，改选 B',
          questionVersion: 1,
          evidenceVersion: 'ev-1',
          requestId: 'corr-1',
        }),
      ).toEqual(corr)
      expect(() =>
        p1.correctDecision({
          nodeId: 'n3',
          statement: '另一句纠正',
          questionVersion: 1,
          evidenceVersion: 'ev-1',
          requestId: 'corr-1',
        }),
      ).toThrow('REQUEST_COLLISION')

      // History recorded under nodeId='n3', conclusion lock released for exactly one restart
      expect(p1.questionHistory('n3').some((h) => h.event === 'user_correction')).toBe(true)
      const post1 = p1.claimConclusionStart({ nodeId: 'n3', requiredSharedNodeIds: ['n1'], completedNodeIds: ['n1'], conclusionRunId: 'post-1' })
      const post2 = p1.claimConclusionStart({ nodeId: 'n3', requiredSharedNodeIds: ['n1'], completedNodeIds: ['n1'], conclusionRunId: 'post-2' })
      expect(post1).toMatchObject({ started: true, conclusionRunId: 'post-1' })
      expect(post2).toMatchObject({ started: false, alreadyStarted: true, conclusionRunId: 'post-1' })
      p1.close()

      // Restart preserves history, preference, correction metadata, idempotency, and conclusion lock
      const p2 = planner(vi.fn<Model>(), [], { file })
      expect(p2.questionHistory('n3').some((h) => h.event === 'user_correction')).toBe(true)
      expect(p2.questionState('n3')?.correction?.statement).toBe('更看重到账速度，改选 B')
      expect(
        p2.correctDecision({
          nodeId: 'n3',
          statement: '更看重到账速度，改选 B',
          questionVersion: 1,
          evidenceVersion: 'ev-1',
          requestId: 'corr-1',
        }),
      ).toEqual(corr)
      expect(
        p2.claimConclusionStart({ nodeId: 'n3', requiredSharedNodeIds: ['n1'], completedNodeIds: ['n1'], conclusionRunId: 'post-3' }).alreadyStarted,
      ).toBe(true)
      p2.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('返工一轮 #9：plan/revise/confirm 幂等与新旧请求区分（含重启）', () => {
  it('#9：同 requestId 重试回读原草稿/原回执、异载荷报 REQUEST_COLLISION、已确认草稿换新 requestId 报 STALE_DRAFT', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rw1-q9-'))
    const file = join(dir, 'plan.db')
    let calls = 0
    const model = vi.fn<Model>(async () => {
      calls++
      return response(makePlan([makeNode({ title: `【模拟】版本#${calls}` })]))
    })
    try {
      const p1 = planner(model, [], { file })
      const d1 = await p1.plan('【模拟】建稿', { requestId: 'req-plan-1' })
      expect(await p1.plan('【模拟】建稿', { requestId: 'req-plan-1' })).toEqual(d1)
      await expect(p1.plan('【模拟】不同目标', { requestId: 'req-plan-1' })).rejects.toThrow('REQUEST_COLLISION')
      await expect(p1.plan('【模拟】建稿', { requestId: 'req-plan-2' })).rejects.toThrow('请使用 revise')

      const d2 = await p1.revise('【模拟】第一次修改', { requestId: 'req-rev-1' })
      expect(d2.revision).toBe(2)
      expect(await p1.revise('【模拟】第一次修改', { requestId: 'req-rev-1' })).toEqual(d2)
      await expect(p1.revise('【模拟】不同修改', { requestId: 'req-rev-1' })).rejects.toThrow('REQUEST_COLLISION')
      expect(calls).toBe(2)

      const app = p1.confirm(d2, { requestId: 'req-conf-1' })
      expect(p1.confirm(d2, { requestId: 'req-conf-1' })).toEqual(app)
      expect(() => p1.confirm({ ...d2, name: '【模拟】篡改' }, { requestId: 'req-conf-1' })).toThrow('REQUEST_COLLISION')
      expect(() => p1.confirm(d2, { requestId: 'req-conf-NEW' })).toThrow('STALE_DRAFT')
      p1.close()

      // Across restart: retries still read back exact receipts without invoking model
      const p2 = planner(model, [], { file })
      expect(await p2.plan('【模拟】建稿', { requestId: 'req-plan-1' })).toEqual(d1)
      expect(await p2.revise('【模拟】第一次修改', { requestId: 'req-rev-1' })).toEqual(d2)
      expect(p2.confirm(d2, { requestId: 'req-conf-1' })).toEqual(app)
      expect(() => p2.confirm(d2, { requestId: 'req-conf-ANOTHER' })).toThrow('STALE_DRAFT')
      expect(calls).toBe(2)
      p2.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('返工一轮 #7A + #10：前序缺原因冻结、budget 核回、事件流连续性与三轮逐轮批准卡绑定', () => {
  it('#10：verifyEventStream 与 build/validateReconciliationProof 拒绝缺口、缺 revision/planId、跨节点替换，且支持 budget 核回', () => {
    const planId = 'plan-r10'
    const sha = createHash('sha256').update('【模拟】稿件').digest('hex')
    const baseEvents: ProgressEventRecord[] = [
      { id: 'ev-1', planId, revision: 1, actor: 'chief', command: { type: 'create' } },
      { id: 'ev-2', planId, revision: 2, actor: 'user', command: { type: 'decide', cardId: planId + ':1', approve: true } },
      { id: 'run-a', planId, revision: 3, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
      { id: 'ev-4', planId, revision: 4, actor: 'system', command: { type: 'tick' } },
      { id: 'ev-rec', planId, revision: 5, actor: 'system', command: { type: 'reconcile', nodeId: 'n1', runId: 'run-a', version: 1, reason: '核对预算熔断前稿', result: { artifacts: [{ path: 'a.txt', sha256: sha }] } } },
      { id: 'ev-ver', planId, revision: 6, actor: 'system', command: { type: 'verify', nodeId: 'n1', runId: 'run-a', ok: false, reason: '未通过检查' } },
      { id: 'run-b', planId, revision: 7, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
    ]
    const runs = [
      { id: 'run-a', version: 1, end: '2026-12-22T01:00:00.000Z', reason: 'budget' },
      { id: 'run-b', version: 2, end: '2026-12-22T01:05:00.000Z', reason: 'interrupted' },
    ]
    const outputs = [{ runId: 'run-a', version: 1, artifacts: [{ path: 'a.txt', sha256: sha }], check: { ok: false, reason: '未通过检查' } }]
    const snapshot = {
      runId: 'run-a',
      version: 1,
      planId,
      revision: 1,
      nodeId: 'n1',
      state: 'ready' as const,
      call: { id: 'call-a', kind: 'compose', tier: 'cheap' as const, startedAt: '', inputHash: '' },
      artifact: { id: 'art-1', text: '【模拟】稿件', sha256: sha },
      packet: {} as Packet,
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

    // Valid budget-interrupted reconciliation proof succeeds
    expect(verifyEventStream(baseEvents, planId)).toEqual({ ok: true })
    const proof = buildReconciliationProof({ planId, nodeId: 'n1', events: baseEvents, runs, outputs, index: 0, snapshot })
    expect(proof).not.toBeNull()
    expect(
      validateReconciliationProof(proof, { planId, nodeId: 'n1', runId: 'run-a', version: 1, outputCheckReason: '未通过检查', sha256: sha, events: baseEvents }),
    ).toEqual({ ok: true })

    // Revision gap rejected
    const gapped = baseEvents.filter((e) => e.revision !== 4)
    expect(verifyEventStream(gapped, planId).ok).toBe(false)
    expect(buildReconciliationProof({ planId, nodeId: 'n1', events: gapped, runs, outputs, index: 0, snapshot })).toBeNull()

    // Missing revision or missing planId rejected
    const noRev: ProgressEventRecord[] = baseEvents.map((e) => {
      if (e.id !== 'ev-rec') return e
      const { revision: _drop, ...rest } = e
      return rest
    })
    expect(buildReconciliationProof({ planId, nodeId: 'n1', events: noRev, runs, outputs, index: 0, snapshot })).toBeNull()
    const noPlanId: ProgressEventRecord[] = baseEvents.map((e) => {
      if (e.id !== 'ev-rec') return e
      const { planId: _drop, ...rest } = e
      return rest
    })
    expect(buildReconciliationProof({ planId, nodeId: 'n1', events: noPlanId, runs, outputs, index: 0, snapshot })).toBeNull()

    // Cross-node substitution & wrong actor rejected in validateReconciliationProof
    const crossNode = structuredClone(baseEvents)
    crossNode[4]!.command.nodeId = 'n2'
    expect(
      validateReconciliationProof(proof, { planId, nodeId: 'n1', runId: 'run-a', version: 1, outputCheckReason: '未通过检查', sha256: sha, events: crossNode }).ok,
    ).toBe(false)
    const wrongActor = structuredClone(baseEvents)
    wrongActor[5]!.actor = 'user'
    expect(
      validateReconciliationProof(proof, { planId, nodeId: 'n1', runId: 'run-a', version: 1, outputCheckReason: '未通过检查', sha256: sha, events: wrongActor }).ok,
    ).toBe(false)
  })

  it('#7A/#10：前序缺原因/缺结束/未知原因立即冻结；三轮未决链中间卡必须绑定对应恢复卡，合法三轮链通过', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rw1-r10-'))
    const file = join(dir, 'plan.db')
    let releaseGate!: () => void
    const gate = new Promise<void>((r) => {
      releaseGate = r
    })
    let markEntered!: () => void
    const entered = new Promise<void>((r) => {
      markEntered = r
    })
    const model = vi.fn<Model>(async (_p, schema) => {
      if (
        typeof schema === 'object' &&
        schema !== null &&
        'properties' in schema &&
        typeof schema.properties === 'object' &&
        schema.properties !== null &&
        'nodes' in schema.properties
      ) {
        return response(makePlan([makeNode()]))
      }
      markEntered()
      await gate
      return response({ text: 'ok' })
    })
    let livePkt: Packet | null = null
    let curView: ReturnType<ProgressSource['show']> = { stage: 'active', nodes: [] }
    let curEvents: ProgressEventRecord[] = []
    const mockSource: ProgressSource = {
      packet: () => livePkt,
      show: () => curView,
      events: () => curEvents,
    }

    try {
      const p = planner(model, [], { file, progress: mockSource })
      const draft = await p.plan('【模拟】7A与10综合校验')
      p.confirm(draft)
      const emptyDigest = createHash('sha256')
        .update(JSON.stringify({ inputs: [], signedManifest: undefined }))
        .digest('hex')
      const pktA: Packet = {
        approvalCardId: draft.id + ':1',
        inputDigest: emptyDigest,
        capability: 'ai.compose',
        planId: draft.id,
        goal: draft.goal,
        success: draft.success,
        nodeId: 'n1',
        runId: 'run-1',
        kind: 'ai',
        version: 1,
        instruction: draft.nodes[0]!.instruction,
        modelTier: 'cheap',
        inputs: [],
      }
      livePkt = pktA
      curView = {
        stage: 'active',
        nodes: [{ id: 'n1', kind: 'ai', status: 'running', phase: 'running', runId: 'run-1', version: 1, approvalCardId: pktA.approvalCardId, runs: [] }],
      }
      const runningExec = p.execute(pktA, {})
      await entered

      // #7A: Prior run with missing reason, missing end, or unknown reason MUST freeze!
      livePkt = null
      const badPriors: Array<{ id: string; version: number; end?: string; reason?: string }> = [
        { id: 'run-0', version: 1 },
        { id: 'run-0', version: 1, end: '2026-12-22T00:00:00.000Z', reason: '' },
        { id: 'run-0', version: 1, end: '2026-12-22T00:00:00.000Z', reason: 'bogus_reason' },
        { id: 'run-0', version: 1, end: '2026-12-22T00:00:00.000Z', reason: 'submit' },
      ]
      for (const badPrior of badPriors) {
        curView = {
          stage: 'active',
          nodes: [
            {
              id: 'n1',
              kind: 'ai',
              status: 'paused',
              phase: 'unresolved',
              runId: 'run-1',
              version: 1,
              approvalCardId: pktA.approvalCardId,
              runs: [badPrior, { id: 'run-1', version: 1, end: '2026-12-22T01:00:00.000Z', reason: 'interrupted' }],
              outputs: [],
            },
          ],
        }
        expect(() => p.reviewInterrupted('n1')).toThrow('PREFIX_UNVERIFIED')
      }

      // #10: 3-run chain run-1 -> run-2 -> run-3
      const pktC: Packet = { ...pktA, runId: 'run-3', approvalCardId: draft.id + ':3' }
      livePkt = pktC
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
      // Bogus intermediate approval (no recover / not recovery card) rejected
      curEvents = [
        { id: 'e1', planId: draft.id, revision: 1, actor: 'chief', command: { type: 'create' } },
        { id: 'e2', planId: draft.id, revision: 2, actor: 'user', command: { type: 'decide', cardId: draft.id + ':1', approve: true } },
        { id: 'run-1', planId: draft.id, revision: 3, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
        { id: 'e4', planId: draft.id, revision: 4, actor: 'user', command: { type: 'decide', cardId: draft.id + ':other', approve: true } },
        { id: 'run-2', planId: draft.id, revision: 5, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
        { id: 'e6', planId: draft.id, revision: 6, actor: 'system', command: { type: 'recover' } },
        { id: 'e7', planId: draft.id, revision: 7, actor: 'user', command: { type: 'decide', cardId: draft.id + ':3', approve: true, confirmedStopped: true, oldRunId: 'run-1', stoppedRunIds: ['run-1', 'run-2'] } },
        { id: 'run-3', planId: draft.id, revision: 8, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
      ]
      expect(() => p.retireInterrupted('run-1', pktC, ['run-1', 'run-2'])).toThrow('缺少新轮次批准')

      // Genuine 3-run recovery chain with per-round recover + distinct recovery cards succeeds
      curEvents = [
        { id: 'e1', planId: draft.id, revision: 1, actor: 'chief', command: { type: 'create' } },
        { id: 'e2', planId: draft.id, revision: 2, actor: 'user', command: { type: 'decide', cardId: draft.id + ':1', approve: true } },
        { id: 'run-1', planId: draft.id, revision: 3, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
        { id: 'e4', planId: draft.id, revision: 4, actor: 'system', command: { type: 'recover' } },
        { id: 'e5', planId: draft.id, revision: 5, actor: 'user', command: { type: 'decide', cardId: draft.id + ':2', approve: true, confirmedStopped: true, oldRunId: 'run-1', stoppedRunIds: ['run-1'] } },
        { id: 'run-2', planId: draft.id, revision: 6, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
        { id: 'e7', planId: draft.id, revision: 7, actor: 'system', command: { type: 'recover' } },
        { id: 'e8', planId: draft.id, revision: 8, actor: 'user', command: { type: 'decide', cardId: draft.id + ':3', approve: true, confirmedStopped: true, oldRunId: 'run-1', stoppedRunIds: ['run-1', 'run-2'] } },
        { id: 'run-3', planId: draft.id, revision: 9, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
      ]
      expect(() => p.retireInterrupted('run-1', pktC, ['run-1', 'run-2'])).not.toThrow()
      expect(p.snapshot('run-1')?.retirement).toEqual({
        stoppedRunIds: ['run-1', 'run-2'],
        nextRunId: 'run-3',
        approvalCardId: pktC.approvalCardId,
      })

      releaseGate()
      await runningExec.catch(() => {})
      p.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
