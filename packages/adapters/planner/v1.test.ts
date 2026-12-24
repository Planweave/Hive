import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  RULE_VERSION,
  buildReconciliationProof,
  normalize,
  planner,
  toProgress,
  validateReconciliationProof,
  type EvidenceBundle,
  type ProgressEventRecord,
} from './planner.ts'
import type { Model } from './model.ts'
import { quotes } from './test/quotes.ts'
import { simulated } from './simulated.ts'

const response = (value: unknown) => ({
  value,
  model: 'fixture-v1',
  session: 'sim-session',
  usage: { input_tokens: 120, output_tokens: 45 },
  cost: null,
})

const makeNode = (overrides: Record<string, unknown> = {}) => ({
  title: '【模拟】撰写一页选型建议',
  instruction: '输出一页选型建议，不发送',
  minutes: 8,
  policy: '交付',
  why: '交付最终建议',
  gate: '本人预览签收',
  capability: 'ai.compose',
  purpose: 'deliverable',
  depends: [] as number[],
  choices: [] as string[],
  seconds: 0,
  modelTier: 'medium',
  ...overrides,
})

const makePlan = (nodes: Record<string, unknown>[], overrides: Record<string, unknown> = {}) => ({
  name: '【模拟】收款工具调研',
  goal: '【模拟】调研三款收款工具，给我一页建议',
  success: '交付一页选型建议并可追溯报价来源',
  mode: 'delivery',
  minutes: 20,
  limitation: '仅【模拟】文本分析，不访问外网或向商家提交申请',
  nodes,
  ...overrides,
})

describe('P01–P04 规划来源、校验、有限补齐、超时改口与重新规划', () => {
  it('P01：全部漏填用途与部分漏填用途走同一校验+有限一次补齐流程，绝不切换历史流程，确认前零执行', async () => {
    for (const modeCase of ['all_missing', 'partial_missing'] as const) {
      const n1 = makeNode({
        title: '【模拟】整理三款工具对比表',
        instruction: '汇总费率和到账时间',
        policy: '探索',
        purpose: modeCase === 'all_missing' ? undefined : 'material',
      })
      const n2 = makeNode({
        title: '【模拟】撰写一页选型建议',
        depends: [1],
        purpose: undefined,
      })
      const n3 = makeNode({
        title: '【模拟】本人确认',
        capability: 'human.choose',
        depends: [2],
        purpose: modeCase === 'all_missing' ? undefined : 'none',
      })
      const model = vi
        .fn<Model>()
        .mockResolvedValueOnce(response(makePlan([n1, n2, n3])))
        .mockResolvedValueOnce(
          response({
            ambiguous: false,
            question: '',
            choices: [],
            patches:
              modeCase === 'all_missing'
                ? [
                    { nodeIndex: 1, purpose: 'material' },
                    { nodeIndex: 2, purpose: 'deliverable' },
                  ]
                : [{ nodeIndex: 2, purpose: 'deliverable' }],
            suggestions: [],
            reason: '用户只要一页建议，对比表作依据',
          }),
        )

      const p = planner(model)
      const draft = await p.plan('【模拟】调研三款收款工具，给我一页建议')
      expect(draft.origin).toBe('new')
      expect(draft.ruleVersion).toBe(RULE_VERSION)
      expect(draft.validation.status).toBe('repaired')
      expect(draft.validation.repairCount).toBe(1)
      expect(draft.validation.canConfirm).toBe(true)
      expect(draft.deliverables).toHaveLength(1)
      expect(draft.deliverables[0]?.nodeId).toBe('n2')
      expect(draft.nodes[0]?.purpose).toBe('material')
      expect(draft.nodes[1]?.purpose).toBe('deliverable')
      expect(draft.nodes[2]).not.toHaveProperty('purpose')
      expect(draft.planningCalls).toBe(2)
      expect(draft.executionCount).toBe(0)
      expect(p.counts()).toMatchObject({
        planningCalls: 2,
        repairCalls: 1,
        executionCount: 0,
        failedCalls: 0,
      })
      expect(model).toHaveBeenCalledTimes(2)
      const approval = p.confirm(draft)
      expect(approval.ruleVersion).toBe(RULE_VERSION)
      expect(approval.origin).toBe('new')
      expect(approval.deliverables).toEqual(draft.deliverables)
      p.close()
    }
  })

  it('P01：补齐每版最多一次，补齐失败或尝试篡改已有明确用途时拒绝确认并保留可编辑状态', async () => {
    const n1 = makeNode({ title: '【模拟】对比表', purpose: 'material' })
    const n2 = makeNode({ title: '【模拟】建议', depends: [1], purpose: undefined })
    // Repair tries to mutate explicit n1 purpose from material -> deliverable
    const mutateModel = vi
      .fn<Model>()
      .mockResolvedValueOnce(response(makePlan([n1, n2])))
      .mockResolvedValueOnce(
        response({
          ambiguous: false,
          question: '',
          choices: [],
          patches: [
            { nodeIndex: 1, purpose: 'deliverable' },
            { nodeIndex: 2, purpose: 'deliverable' },
          ],
          suggestions: [],
          reason: '试图覆盖已有明确用途',
        }),
      )
    const p1 = planner(mutateModel)
    const d1 = await p1.plan('【模拟】调研三款收款工具')
    expect(d1.validation.canConfirm).toBe(false)
    expect(d1.validation.status).toBe('invalid')
    expect(d1.validation.repairCount).toBe(1)
    expect(d1.validation.errorCode).toBe('REPAIR_MUTATED_EXPLICIT_FIELD')
    expect(d1.nodes[0]?.purpose).toBe('material')
    expect(d1.executionCount).toBe(0)
    expect(() => p1.confirm(d1)).toThrow('VALIDATION_REQUIRED')
    await expect(p1.retryValidation()).rejects.toThrow('REPAIR_LIMIT_REACHED')
    expect(mutateModel).toHaveBeenCalledTimes(2)
    p1.close()

    // Delivery plan with zero producer nodes cannot auto-add nodes; returns suggestions and blocks confirm
    const userOnlyModel = vi.fn<Model>().mockResolvedValueOnce(
      response(
        makePlan([
          makeNode({
            title: '【模拟】本人记录',
            capability: 'human.choose',
            purpose: 'none',
          }),
        ]),
      ),
    )
    const p2 = planner(userOnlyModel)
    const d2 = await p2.plan('【模拟】交付邀请函')
    expect(d2.validation.status).toBe('needs_revision')
    expect(d2.validation.canConfirm).toBe(false)
    expect(d2.validation.suggestions?.[0]?.action).toBe('add')
    expect(() => p2.confirm(d2)).toThrow('VALIDATION_REQUIRED')
    expect(userOnlyModel).toHaveBeenCalledTimes(1)
    p2.close()

    // Outcome/explore judgment-only plan allows zero files without wasting repair call
    const outcomeModel = vi.fn<Model>().mockResolvedValueOnce(
      response(
        makePlan(
          [
            makeNode({
              title: '【模拟】本人完成一次判断',
              capability: 'human.choose',
              purpose: undefined,
            }),
          ],
          { mode: 'outcome' },
        ),
      ),
    )
    const p3 = planner(outcomeModel)
    const d3 = await p3.plan('【模拟】本人完成一次判断')
    expect(d3.validation.canConfirm).toBe(true)
    expect(d3.validation.repairCount).toBe(0)
    expect(d3.deliverables).toEqual([])
    expect(outcomeModel).toHaveBeenCalledTimes(1)
    expect(p3.confirm(d3).deliverables).toEqual([])
    p3.close()
  })

  it('P02：补齐后仍有两种交付解释时只问交付选择，确认与执行被阻止，退出重开完整保留且不自动重调', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'planner-p02-'))
    const file = join(dir, 'plan.db')
    const n1 = makeNode({ title: '【模拟】三款工具对比表', purpose: undefined })
    const n2 = makeNode({ title: '【模拟】一页选型建议', depends: [1], purpose: undefined })
    const model = vi
      .fn<Model>()
      .mockResolvedValueOnce(response(makePlan([n1, n2])))
      .mockResolvedValueOnce(
        response({
          ambiguous: true,
          question: '本次最终需要签收交付哪些文件？',
          choices: ['仅交付一页选型建议（对比表作依据）', '同时交付选型建议与三款工具对比表'],
          patches: [],
          suggestions: [],
          reason: '目标未明说对比表是否作为独立交付物',
        }),
      )
      .mockResolvedValueOnce(
        response(
          makePlan([
            makeNode({ title: '【模拟】三款工具对比表', purpose: 'deliverable' }),
            makeNode({ title: '【模拟】一页选型建议', depends: [1], purpose: 'deliverable' }),
          ]),
        ),
      )

    try {
      const p1 = planner(model, [], { file, progress: simulated().progress })
      const d1 = await p1.plan('【模拟】帮我整理收款工具对比和选型建议', {
        materials: [{ id: 'm1', name: '报价单_模拟.xlsx', size: '42 KB', source: 'local_mock' }],
      })
      expect(d1.validation.status).toBe('needs_clarification')
      expect(d1.validation.repairCount).toBe(1)
      expect(d1.validation.canConfirm).toBe(false)
      expect(d1.validation.question).toBe('本次最终需要签收交付哪些文件？')
      expect(d1.validation.choices).toHaveLength(2)
      expect(d1.executionCount).toBe(0)
      expect(() => p1.confirm(d1)).toThrow('VALIDATION_REQUIRED')
      p1.close()

      // Reopen: restores exact draft, clarification question, choices, and materials without calling model
      const p2 = planner(model, [], { file, progress: simulated().progress })
      const restored = p2.current()
      expect(restored.approval).toBeUndefined()
      expect(restored.draft).toEqual(d1)
      expect(model).toHaveBeenCalledTimes(2)
      expect(p2.counts().executionCount).toBe(0)

      // User answers clarification via revise -> becomes confirmable
      const d2 = await p2.revise('同时交付选型建议与三款工具对比表')
      expect(d2.revision).toBe(2)
      expect(d2.validation.canConfirm).toBe(true)
      expect(d2.deliverables.map((x) => x.nodeId)).toEqual(['n1', 'n2'])
      expect(d2.materials).toEqual(d1.materials)
      expect(p2.confirm(d2).deliverables).toHaveLength(2)
      p2.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('P03：超时保留草稿与失败计数、重开不自动重调、可重试；改口后迟到旧响应绝不覆盖新稿；重复确认幂等', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'planner-p03-'))
    const file = join(dir, 'plan.db')
    const missingPlan = makePlan([makeNode({ purpose: undefined })])
    const fixedPlan = makePlan([makeNode({ title: '【模拟】新版预算表', purpose: 'deliverable' })])

    try {
      // Part 1: Repair timeout preserves draft with exact spec message, reopen does not auto-call, retry recovers
      const timeoutModel = vi
        .fn<Model>()
        .mockResolvedValueOnce(response(missingPlan))
        .mockRejectedValueOnce(new Error('TIMEOUT'))
        .mockResolvedValueOnce(
          response({
            ambiguous: false,
            question: '',
            choices: [],
            patches: [{ nodeIndex: 1, purpose: 'deliverable' }],
            suggestions: [],
            reason: '唯一生成节点即成品',
          }),
        )
      const p1 = planner(timeoutModel, [], { file, progress: simulated().progress })
      const dTimeout = await p1.plan('【模拟】写预算表')
      expect(dTimeout.validation.status).toBe('unavailable')
      expect(dTimeout.validation.message).toBe('计划已保留，暂时没能核对交付内容')
      expect(dTimeout.validation.errorCode).toBe('TIMEOUT')
      expect(dTimeout.validation.canConfirm).toBe(false)
      expect(p1.counts()).toMatchObject({ planningCalls: 2, repairCalls: 1, failedCalls: 1, executionCount: 0 })
      expect(() => p1.confirm(dTimeout)).toThrow('VALIDATION_REQUIRED')
      p1.close()

      // Reopen does not auto-retry
      const p2 = planner(timeoutModel, [], { file, progress: simulated().progress })
      expect(p2.current().draft?.validation.status).toBe('unavailable')
      expect(timeoutModel).toHaveBeenCalledTimes(2)
      expect(p2.callLog().some((c) => c.kind === 'repair' && c.error === 'TIMEOUT')).toBe(true)

      // Explicit retryValidation recovers
      const dRetried = await p2.retryValidation()
      expect(dRetried.validation.status).toBe('repaired')
      expect(dRetried.validation.canConfirm).toBe(true)
      expect(dRetried.deliverables).toHaveLength(1)
      p2.close()

      // Part 2: User edits while slow repair is in flight -> stale late response rejected and never overwrites new draft
      const file2 = join(dir, 'stale.db')
      let resolveSlow!: (v: ReturnType<typeof response>) => void
      const slowPromise = new Promise<ReturnType<typeof response>>((r) => {
        resolveSlow = r
      })
      let markRepairEntered!: () => void
      const repairEntered = new Promise<void>((r) => {
        markRepairEntered = r
      })
      let reviseCalls = 0
      const raceModel = vi.fn<Model>(async (_prompt, schema) => {
        const isRepair = 'ambiguous' in (schema as { properties: Record<string, unknown> }).properties
        if (isRepair) {
          markRepairEntered()
          return slowPromise
        }
        reviseCalls++
        if (reviseCalls === 1) return response(makePlan([makeNode({ title: '【模拟】初版' })]))
        if (reviseCalls === 2) return response(missingPlan) // slow revise needing repair
        return response(fixedPlan) // fast newer revise
      })
      const pRace = planner(raceModel, [], { file: file2, progress: simulated().progress })
      await pRace.plan('【模拟】初版')
      const slowRevise = pRace.revise('【模拟】旧改口')
      await repairEntered
      const fastRevise = await pRace.revise('【模拟】新改口，交付新版预算表')
      expect(fastRevise.nodes[0]?.title).toBe('【模拟】新版预算表')

      // Now release slow repair from earlier edit
      resolveSlow(
        response({
          ambiguous: false,
          question: '',
          choices: [],
          patches: [{ nodeIndex: 1, purpose: 'deliverable' }],
          suggestions: [],
          reason: '迟到的旧补齐',
        }),
      )
      await expect(slowRevise).rejects.toThrow('STALE_DRAFT_RESPONSE')
      // Current draft MUST still be fastRevise!
      expect(pRace.current().draft?.nodes[0]?.title).toBe('【模拟】新版预算表')

      // Part 3: Duplicate confirm returns identical receipt once; colliding requestId rejected
      const reqId = 'confirm-req-1'
      const firstReceipt = pRace.confirm(fastRevise, { requestId: reqId })
      const dupReceipt = pRace.confirm(fastRevise, { requestId: reqId })
      expect(dupReceipt).toEqual(firstReceipt)
      expect(() =>
        pRace.confirm({ ...fastRevise, name: '【模拟】篡改' }, { requestId: reqId }),
      ).toThrow('REQUEST_COLLISION')
      pRace.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('P04：修改交付范围同步更新清单并废止旧版；复制重拟保留材料与待复核原决定、不继承旧批准；禁止伪造来源', async () => {
    const v1Plan = makePlan([
      makeNode({ title: '【模拟】对比表', purpose: 'material' }),
      makeNode({ title: '【模拟】选型建议', depends: [1], purpose: 'deliverable' }),
    ])
    const v2Plan = makePlan([
      makeNode({ title: '【模拟】对比表', purpose: 'deliverable' }),
      makeNode({ title: '【模拟】选型建议', depends: [1], purpose: 'deliverable' }),
    ])
    const model = vi
      .fn<Model>()
      .mockResolvedValueOnce(response(v1Plan))
      .mockResolvedValueOnce(response(v2Plan))
      .mockResolvedValueOnce(response(v2Plan))

    const p1 = planner(model)
    // Client-forged history/ruleVersion rejected
    await expect(
      p1.plan('【模拟】伪造来源', { origin: 'history' as never }),
    ).rejects.toThrow('FORBIDDEN_SOURCE')
    await expect(
      p1.plan('【模拟】伪造规则', { ruleVersion: 'legacy-r2' }),
    ).rejects.toThrow('FORBIDDEN_SOURCE')

    const d1 = await p1.plan('【模拟】收款工具调研')
    expect(d1.deliverables.map((d) => d.nodeId)).toEqual(['n2'])
    const d2 = await p1.revise('对比表也要交付')
    expect(d2.origin).toBe('revise')
    expect(d2.deliverables.map((d) => d.nodeId)).toEqual(['n1', 'n2'])
    expect(() => p1.confirm(d1)).toThrow('草稿已变化')
    const oldApproval = p1.confirm(d2)
    p1.close()

    // Explicit replan into independent draft: new id, origin='replan', preserves verified materials & priorDecisions marked needs_review, inheritedApproval=false
    const p2 = planner(model)
    const replanned = await p2.plan('【模拟】改成 5 天并重新交付两件成品', {
      fromPlanId: d2.id,
      fromRevision: 4,
      fromSummary: {
        planId: d2.id,
        revision: 4,
        name: d2.name,
        goal: d2.goal,
        feedback: '【模拟】补充预算审批',
        materials: [
          { id: 'm1', name: '报价单_模拟.xlsx', verified: true, source: 'old_plan' },
          { id: 'm2', name: '未核实附件_模拟.txt', verified: false, source: 'isolated' },
        ],
        priorDecisions: [
          {
            nodeId: 'n3',
            question: '更看重省钱还是当天到账？',
            answer: '每月省 200 元',
            status: 'needs_review',
          },
        ],
      },
      budget: { tokens: 20000, activeMinutes: 60 },
      denyToolTags: ['external_write', 'purchase'],
    })
    expect(replanned.id).not.toBe(d2.id)
    expect(replanned.revision).toBe(1)
    expect(replanned.origin).toBe('replan')
    expect(replanned.ruleVersion).toBe(RULE_VERSION)
    expect(replanned.fromPlanId).toBe(d2.id)
    expect(replanned.fromRevision).toBe(4)
    expect(replanned.fromSummary?.inheritedApproval).toBe(false)
    expect(replanned.materials.map((m) => m.id)).toEqual(['m1'])
    expect(replanned.fromSummary?.priorDecisions[0]?.status).toBe('needs_review')
    expect(p2.current().approval).toBeUndefined()
    expect(oldApproval.planId).not.toBe(replanned.id)
    const mapped = toProgress(replanned)
    expect(mapped.budget).toEqual({ tokens: 20000, activeMinutes: 60 })
    expect(mapped.denyToolTags).toEqual(['external_write', 'purchase'])
    p2.close()
  })
})

describe('Q01–Q10 调研判断、等待并行、系统撤回与并发原子裁决', () => {
  const baseBundle = (overrides: Partial<EvidenceBundle> = {}): EvidenceBundle => ({
    planId: 'plan-q',
    nodeId: 'n3',
    evidenceVersion: 'ev-1',
    goal: '【模拟】调研三款收款工具，决定采用哪款并写一页建议',
    options: [
      { id: 'A', label: '工具 A', tradeoff: '月费低 200 元' },
      { id: 'B', label: '工具 B', tradeoff: '提前一天到账' },
      { id: 'C', label: '工具 C', tradeoff: '费率高且到账慢' },
    ],
    priorities: [
      { id: 'cost', label: '费用优先', description: '优先降低每月手续费支出' },
      { id: 'speed', label: '到账速度优先', description: '优先更早到账保障现金流' },
    ],
    hardConstraints: [],
    knownPreferences: [],
    evidence: [
      { id: 'e1', source: '【模拟】工具 A 报价单', checkedAt: '2026-12-22', optionId: 'A', summary: '月费 100 元，T+1 到账', appliesToPlan: true, verified: true },
      { id: 'e2', source: '【模拟】工具 B 报价单', checkedAt: '2026-12-22', optionId: 'B', summary: '月费 300 元，T+0 当天到账', appliesToPlan: true, verified: true },
      { id: 'e3', source: '【模拟】工具 C 报价单', checkedAt: '2026-12-22', optionId: 'C', summary: '月费 350 元，T+2 到账', appliesToPlan: true, verified: true },
    ],
    nodes: [
      { id: 'n1', title: '核对报价日期与出处', dependsOn: [], purpose: 'material', authorized: true, withinBudget: true, preconditionsMet: true, minutes: 3 },
      { id: 'n2', title: '整理统一口径费率表', dependsOn: ['n1'], purpose: 'material', authorized: true, withinBudget: true, preconditionsMet: true, minutes: 4 },
      { id: 'n3', title: '确定推荐', dependsOn: ['n1'], minutes: 2 },
      { id: 'n4', title: '撰写一页选型建议', dependsOn: ['n2', 'n3'], purpose: 'deliverable', minutes: 3 },
      { id: 'n5', title: '仅为工具 B 购买付费报告', dependsOn: [], purpose: 'material', optionSpecificTo: 'B', externalCommitment: true, minutes: 5 },
    ],
    ...overrides,
  })

  it('Q01：不同偏好视角下第一推荐一致（即使第2/3名顺序不同）→ 不提问偏好，保留依据直接推荐', async () => {
    const { input, modelResponse } = quotes()
    // A 最快，C 比 B 快一天。两项视角的二三名相反。
    for (const fact of input.evidence) {
      if (fact.metric !== '到账天数') continue
      fact.value = ({ A: 0, B: 2, C: 1 } as Record<string, number>)[fact.optionId!]!
      fact.summary = '工具' + fact.optionId + ' 到账天数 ' + fact.value + ' 天（自然日）'
    }
    modelResponse.preferenceComparisons[1] = {
      priorityId: 'speed', topOptionId: 'A', ranking: ['A', 'C', 'B'], reason: 'A 到账最快',
    }
    modelResponse.basis.summary = 'A 费用最低且到账最快。'
    modelResponse.basis.rows = [['工具A', '100', '0'], ['工具B', '300', '2']]
    modelResponse.tradeoffQuestion = { prompt: '', recommendation: '', hint: '', options: [] }
    const p = planner(vi.fn<Model>().mockResolvedValueOnce(response(modelResponse)))
    const out = await p.evaluateJudgment(baseBundle(input))
    expect(out.kind).toBe('recommend')
    expect(out.recommendedOptionId).toBe('A')
    expect(out.recommendationDiverges).toBe(false)
    expect(out.onlyLowerRanksDiffer).toBe(true)
    expect(out.decision).toBeNull()
    expect(out.basis.rows).toEqual([['工具A', '100', '0'], ['工具B', '300', '2'], ['工具C', '400', '1']])
    expect(out.basis.sourceIds).toEqual(input.evidence.map(e => e.id))
    expect(out.coreDecision.basis.sources).toEqual(out.basis.sources)
    expect(p.questionState('n3')).toBeUndefined()
    expect(p.counts()).toMatchObject({ judgmentCalls: 1, planningCalls: 0, executionCount: 0 })
    p.recordAutoResolution({
      planId: out.planId, nodeId: out.nodeId, evidenceVersion: out.evidenceVersion,
      recommendedOptionId: out.recommendedOptionId!,
    })
    const claim = { nodeId: 'n3', requiredSharedNodeIds: ['n1'], completedNodeIds: ['n1'], conclusionRunId: 'direct' }
    expect(p.claimConclusionStart(claim).started).toBe(true)
    expect(p.claimConclusionStart({ ...claim, conclusionRunId: 'duplicate' }).started).toBe(false)
    expect(p.allQuestions()).toEqual([])
    p.close()
  })

  it('Q02 + Q06：首选分歧且无已有偏好 → 展示具体得失并只问一次；等待期间仅可复用且已授权的共用材料继续，暂停结论与选项专属工作', async () => {
    const { input, modelResponse } = quotes()
    modelResponse.nodeAssessments = [
      { nodeId: 'n1', category: 'shared_material', reusable: true, reason: '核对报价出处与选择无关', partialFactSplit: '' },
      { nodeId: 'n2', category: 'shared_material', reusable: true, reason: '统一口径费率表与选择无关', partialFactSplit: '' },
      { nodeId: 'n3', category: 'decision_dependent', reusable: false, reason: '等待偏好判断', partialFactSplit: '' },
      { nodeId: 'n4', category: 'decision_dependent', reusable: false, reason: '依赖确定推荐结论', partialFactSplit: '' },
      { nodeId: 'n5', category: 'option_exclusive', reusable: false, reason: '仅针对 B 购买报告', partialFactSplit: '' },
    ]
    const p = planner(vi.fn<Model>().mockResolvedValueOnce(response(modelResponse)))
    const data = baseBundle(input)
    for (const node of data.nodes!) {
      if (node.id === 'n1' || node.id === 'n2') node.reusable = true
    }
    const out = await p.evaluateJudgment(data)
    expect(out.kind).toBe('ask_preference')
    expect(out.recommendationDiverges).toBe(true)
    expect(out.decision).toMatchObject({
      questionVersion: 1,
      evidenceVersion: 'ev-1',
      scope: 'plan',
      allowFreeReply: true,
      allowCorrection: true,
    })
    expect(out.decision?.options.map(o => o.tradeoff)).toEqual(['每月省 200 元', '提前一天到账'])
    expect(out.coreDecision.options.map(o => o.label)).toEqual(['工具A', '工具B'])
    expect(out.basis.rows.at(-1)).toEqual(['工具C', '400', '2'])
    expect(out.affectedBranchNodeIds).toEqual(['n3', 'n4'])
    const depMap = new Map(out.dependencies.map((d) => [d.nodeId, d]))
    expect(depMap.get('n1')?.canContinueWhileWaiting).toBe(true)
    expect(depMap.get('n2')?.canContinueWhileWaiting).toBe(true)
    expect(depMap.get('n3')?.canContinueWhileWaiting).toBe(false)
    expect(depMap.get('n4')?.canContinueWhileWaiting).toBe(false)
    expect(depMap.get('n5')).toMatchObject({
      category: 'option_exclusive',
      reusable: false,
      canContinueWhileWaiting: false,
    })
    // Pure evaluateJudgment does NOT silently open questions in planner's local ledger;
    // decision payload natively carries core-compatible profiles & option ranks.
    expect(p.questionState('n3')).toBeUndefined()
    expect(out.profiles).toEqual([
      { id: 'cost', label: '费用优先', winnerOptionId: 'A' },
      { id: 'speed', label: '到账速度优先', winnerOptionId: 'B' },
    ])
    expect(out.decision?.profiles).toEqual(out.profiles)
    expect(out.decision?.options[0]?.ranks).toEqual({ cost: 1, speed: 2 })
    expect(out.decision?.options[1]?.ranks).toEqual({ cost: 2, speed: 1 })
    p.openQuestion('plan-q', 'n3', out.decision!)
    p.openQuestion('plan-q', 'n3', out.decision!)
    expect(p.questionHistory('n3').map(h => h.event)).toEqual(['opened'])
    expect(p.questionState('n3')?.status).toBe('open')
    p.close()
  })

  it('Q03：已有硬性约束或计划内偏好足够 → 按原要求筛选并解释，用户无须重复选择', async () => {
    const model = vi.fn<Model>().mockResolvedValueOnce(
      response({
        evidenceComparable: true,
        missingEvidence: [],
        conflicts: [],
        usedHardConstraints: ['hc-t0'],
        usedPreferences: [],
        excludedOptions: [
          { optionId: 'A', constraintId: 'hc-t0', evidenceIds: ['e1'], reason: 'A 为 T+1，不满足当天到账' },
          { optionId: 'C', constraintId: 'hc-t0', evidenceIds: ['e3'], reason: 'C 为 T+2，不满足当天到账' },
        ],
        preferenceComparisons: [
          { priorityId: 'cost', topOptionId: 'B', ranking: ['B'], reason: '仅 B 满足当天到账硬约束' },
          { priorityId: 'speed', topOptionId: 'B', ranking: ['B'], reason: 'B 当天到账' },
        ],
        recommendedOptionId: 'B',
        conditionalConclusion: '',
        basis: {
          summary: '用户要求必须当天到账，仅工具 B 满足。',
          columns: ['工具', '月费', '到账'],
          rows: [['工具 B', '300 元', 'T+0']],
          sourceIds: ['e2'],
        },
        tradeoffQuestion: { prompt: '', recommendation: '', hint: '', options: [] },
        withdrawalReason: '',
        nodeAssessments: [],
      }),
    )
    const p = planner(model)
    const out = await p.evaluateJudgment(
      baseBundle({
        hardConstraints: [
          { id: 'hc-t0', label: '必须当天到账', description: '必须支持 T+0 到账', mustSatisfy: true, source: 'user' },
        ],
      }),
    )
    expect(out.kind).toBe('recommend')
    expect(out.recommendedOptionId).toBe('B')
    expect(out.usedHardConstraints).toEqual(['hc-t0'])
    expect(out.decision).toBeNull()
    p.close()
  })

  it('Q04：证据缺失或口径不一 → 授权内先补证，仍不可比说明缺口不虚构；引用伪造证据 ID 直接拒绝', async () => {
    const gapPayload = {
      evidenceComparable: false,
      missingEvidence: ['工具 A 与工具 B 报价计费口径不同（含税 vs 不含税）'],
      conflicts: [],
      usedHardConstraints: [],
      usedPreferences: [],
      preferenceComparisons: [],
      recommendedOptionId: '',
      conditionalConclusion: '若两家均按含税口径且差价大于 150 元/月则倾向 A，否则需补齐含税报价。',
      basis: {
        summary: '缺少统一含税口径报价，暂无法直接比较。',
        columns: ['工具', '现状'],
        rows: [['工具 A', '仅不含税报价'], ['工具 B', '含税报价']],
        sourceIds: ['e1', 'e2'],
      },
      tradeoffQuestion: { prompt: '', recommendation: '', hint: '', options: [] },
      withdrawalReason: '',
      nodeAssessments: [],
    }
    const model = vi
      .fn<Model>()
      .mockResolvedValueOnce(response(gapPayload))
      .mockResolvedValueOnce(response(gapPayload))
      .mockResolvedValueOnce(
        response({
          ...gapPayload,
          basis: { ...gapPayload.basis, sourceIds: ['fake-evidence-999'] },
        }),
      )
    const p = planner(model)
    const gather = await p.evaluateJudgment(baseBundle({ canGatherMoreEvidence: true }))
    expect(gather.kind).toBe('gather_evidence')
    expect(gather.decision).toBeNull()
    expect(gather.basis.gap).toContain('口径不同')

    const insuff = await p.evaluateJudgment(baseBundle({ canGatherMoreEvidence: false }))
    expect(insuff.kind).toBe('insufficient_evidence')
    expect(insuff.recommendedOptionId).toBeNull()
    expect(insuff.conditionalConclusion).toContain('含税')

    await expect(p.evaluateJudgment(baseBundle())).rejects.toThrow('不存在的证据编号')
    p.close()
  })

  it.each(['缺失指标', '未核实', '不适用', '口径不同', '排名错序', '反写到账时间', '首选缺引文', '部分引文', '有行无引文'])(
    'Q04：简表不可掩盖%s，保留缺口且不开题', async issue => {
      const { input, modelResponse } = quotes()
      const last = input.evidence.find(e => e.id === 'C-time')!
      const { basis, preferenceComparisons } = modelResponse
      switch (issue) {
        case '缺失指标': input.evidence = input.evidence.filter(e => e !== last); break
        case '未核实': last.verified = false; break
        case '不适用': last.appliesToPlan = false; break
        case '口径不同':
          last.definition = '工作日'
          last.summary = '工具C 到账天数 2 天（工作日）'
          break
        case '排名错序': preferenceComparisons[0]!.ranking = ['A', 'C', 'B']; break
        case '反写到账时间': basis.rows = [['工具A', '100', '0'], ['工具B', '300', '1']]; break
        case '首选缺引文':
          basis.rows.pop()
          basis.sourceIds = basis.sourceIds.filter(id => !id.startsWith('B-'))
          break
        case '部分引文': basis.sourceIds.push('C-price'); break
        case '有行无引文': basis.rows.push(['工具C', '400', '2']); break
      }
      const p = planner(async () => response(modelResponse))
      try {
        const out = await p.evaluateJudgment(baseBundle(input))
        expect(out).toMatchObject({
          kind: 'insufficient_evidence', decision: null, withdrawal: null, recommendedOptionId: null,
        })
        expect(out.basis.gap).toBeTruthy()
        expect(p.allQuestions()).toEqual([])
      } finally { p.close() }
    },
  )

  it('Q05 + Q07：回答持久化可跨重启回查、拒绝过期版本；共用材料先完成与用户先回复两种顺序都只启动一次结论', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'planner-q05-'))
    const fileA = join(dir, 'order-a.db')
    const fileB = join(dir, 'order-b.db')
    const { input, modelResponse: askRaw } = quotes()

    try {
      // Order 1: Shared materials finish BEFORE user replies
      const modelA = vi.fn<Model>().mockResolvedValue(response(askRaw))
      const pA = planner(modelA, [], { file: fileA, progress: simulated().progress })
      const evalA = await pA.evaluateJudgment(baseBundle(input))
      expect(evalA.estimatedConclusionMinutes).toBe(5)
      expect(evalA.etaDisplay).toBe('选择后约 5 分钟出建议')
      pA.openQuestion('plan-q', 'n3', evalA.decision!)

      // Materials n1, n2 done, but question still open -> cannot start conclusion yet
      const blockedA = pA.claimConclusionStart({
        nodeId: 'n3',
        requiredSharedNodeIds: ['n1', 'n2'],
        completedNodeIds: ['n1', 'n2'],
        conclusionRunId: 'run-c1',
      })
      expect(blockedA).toMatchObject({ ready: false, started: false, waitingFor: ['question:n3'] })

      // Stale version or stale evidence rejected (Q05)
      expect(() =>
        pA.answerQuestion({ nodeId: 'n3', questionVersion: 99, evidenceVersion: 'ev-1', choiceId: 'B' }),
      ).toThrow('STALE_QUESTION_VERSION')
      expect(() =>
        pA.answerQuestion({ nodeId: 'n3', questionVersion: 1, evidenceVersion: 'ev-old', choiceId: 'B' }),
      ).toThrow('STALE_EVIDENCE_VERSION')

      // Valid answer (supports natural language free reply too)
      const answeredA = pA.answerQuestion({
        nodeId: 'n3',
        questionVersion: 1,
        evidenceVersion: 'ev-1',
        freeReply: '只要周五前能到账就选便宜的',
        requestId: 'ans-1',
      })
      expect(answeredA.applied).toBe(true)
      expect(answeredA.preference?.scope).toBe('plan')

      // Now both conditions met -> starts ONCE
      const startA1 = pA.claimConclusionStart({
        nodeId: 'n3',
        requiredSharedNodeIds: ['n1', 'n2'],
        completedNodeIds: ['n1', 'n2'],
        conclusionRunId: 'run-c1',
      })
      expect(startA1).toMatchObject({ ready: true, started: true, reusedMaterialNodeIds: ['n1', 'n2'] })
      const startA2 = pA.claimConclusionStart({
        nodeId: 'n3',
        requiredSharedNodeIds: ['n1', 'n2'],
        completedNodeIds: ['n1', 'n2'],
        conclusionRunId: 'run-c2',
      })
      expect(startA2).toMatchObject({ ready: true, started: false, alreadyStarted: true, conclusionRunId: 'run-c1' })
      pA.close()

      // Restart: preference & decision basis remain inspectable, old question does NOT reopen
      const pAReopen = planner(modelA, [], { file: fileA, progress: simulated().progress })
      expect(pAReopen.questionState('n3')?.status).toBe('answered')
      expect(pAReopen.questionState('n3')?.decision.basis.sourceIds).toEqual(input.evidence.map(e => e.id))
      expect(pAReopen.questionState('n3')?.conclusionStarted).toBe(true)
      expect(pAReopen.preferences()[0]?.statement).toBe('只要周五前能到账就选便宜的')
      pAReopen.close()

      // Order 2: User replies BEFORE shared materials finish
      const modelB = vi.fn<Model>().mockResolvedValue(response(askRaw))
      const pB = planner(modelB, [], { file: fileB, progress: simulated().progress })
      const evalB = await pB.evaluateJudgment(baseBundle(input))
      pB.openQuestion('plan-q', 'n3', evalB.decision!)
      pB.answerQuestion({ nodeId: 'n3', questionVersion: 1, evidenceVersion: 'ev-1', choiceId: 'B' })
      // Shared material n2 not finished yet -> MUST still wait!
      const waitMat = pB.claimConclusionStart({
        nodeId: 'n3',
        requiredSharedNodeIds: ['n1', 'n2'],
        completedNodeIds: ['n1'],
        conclusionRunId: 'run-b1',
      })
      expect(waitMat).toMatchObject({ ready: false, started: false, waitingFor: ['n2'] })
      // Once n2 finishes -> starts ONCE and reuses n1, n2
      const startB1 = pB.claimConclusionStart({
        nodeId: 'n3',
        requiredSharedNodeIds: ['n1', 'n2'],
        completedNodeIds: ['n1', 'n2'],
        conclusionRunId: 'run-b1',
      })
      expect(startB1).toMatchObject({ ready: true, started: true, reusedMaterialNodeIds: ['n1', 'n2'] })
      const startB2 = pB.claimConclusionStart({
        nodeId: 'n3',
        requiredSharedNodeIds: ['n1', 'n2'],
        completedNodeIds: ['n1', 'n2'],
        conclusionRunId: 'run-b2',
      })
      expect(startB2.started).toBe(false)
      expect(startB2.alreadyStarted).toBe(true)
      pB.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Q08 + Q09：补证后取舍消失 → 系统撤回（绝不记为用户偏好或批准）；有冲突或要求本人决定时禁止撤回', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'planner-q08-'))
    const file = join(dir, 'q08.db')
    const { input, modelResponse: openAsk } = quotes()

    try {
      // Q09a: requireUserDecision=true blocks auto-withdrawal even when top choice converges!
      const modelQ09 = vi.fn<Model>().mockResolvedValueOnce(response(openAsk))
      const pQ09 = planner(modelQ09)
      const q09Open = await pQ09.evaluateJudgment(baseBundle(input))
      pQ09.openQuestion('plan-q', 'n3', q09Open.decision!)
      const next = quotes(q09Open.decision!)
      const conflicted = {
        ...next.modelResponse, evidenceComparable: false,
        conflicts: ['渠道 1 称 A 当天到账，渠道 2 称 A 仍为 T+1'],
      }
      modelQ09.mockResolvedValue(response(next.modelResponse))
        .mockResolvedValueOnce(response(next.modelResponse)).mockResolvedValueOnce(response(conflicted))
      const personalOnly = await pQ09.evaluateJudgment(baseBundle({ ...next.input, requireUserDecision: true }))
      expect(personalOnly.kind).toBe('ask_preference')
      expect(personalOnly.withdrawal).toBeNull()

      // Q09b: Evidence conflict blocks withdrawal and keeps conflict visible
      const stillConflicted = await pQ09.evaluateJudgment(
        baseBundle({ ...next.input, evidenceVersion: 'ev-3' }),
      )
      expect(stillConflicted.kind).toBe('insufficient_evidence')
      expect(stillConflicted.withdrawal).toBeNull()
      expect(stillConflicted.conflicts).toHaveLength(1)
      for (const prior of [undefined, next.input.evidence]) {
        const data = baseBundle(structuredClone(next.input))
        if (prior) data.previousQuestion!.evidence = prior
        else delete data.previousQuestion!.evidence
        const unproven = await pQ09.evaluateJudgment(data)
        expect(unproven).toMatchObject({ kind: 'insufficient_evidence', withdrawal: null })
      }
      expect(pQ09.questionState('n3')?.status).toBe('open')
      expect(pQ09.questionHistory('n3').map(h => h.event)).toEqual(['opened'])
      pQ09.close()

      // Q08: Tradeoff genuinely disappears -> system withdrawal recorded cleanly
      const modelQ08 = vi.fn<Model>().mockResolvedValueOnce(response(openAsk))
      const pQ08 = planner(modelQ08, [], { file, progress: simulated().progress })
      const q08Open = await pQ08.evaluateJudgment(baseBundle(input))
      pQ08.openQuestion('plan-q', 'n3', q08Open.decision!)
      const updated = quotes(q08Open.decision!)
      modelQ08.mockResolvedValueOnce(response(updated.modelResponse))
      const wOut = await pQ08.evaluateJudgment(baseBundle(updated.input))
      expect(wOut.kind).toBe('withdraw_question')
      expect(wOut.withdrawal).toMatchObject({
        nodeId: 'n3',
        questionVersion: 1,
        actor: 'system',
        recordedAsUserApproval: false,
        recordedAsUserPreference: false,
        expandsAuthorization: false,
      })
      const applied = pQ08.withdrawQuestion({
        nodeId: 'n3',
        questionVersion: 1,
        withdrawal: wOut.withdrawal!,
      })
      expect(applied.applied).toBe(true)
      expect(applied.winner).toBe('system_withdrawal')
      expect(pQ08.claimConclusionStart({
        nodeId: 'n3', requiredSharedNodeIds: ['n1'], completedNodeIds: ['n1'], conclusionRunId: 'after-withdrawal',
      }).started).toBe(true)
      expect(pQ08.preferences()).toEqual([]) // NEVER recorded as user preference!
      pQ08.close()

      // Restart: system withdrawal preserved, old question stays withdrawn
      const pReopen = planner(modelQ08, [], { file, progress: simulated().progress })
      expect(pReopen.questionState('n3')?.status).toBe('withdrawn')
      expect(pReopen.questionState('n3')?.withdrawal?.actor).toBe('system')
      expect(pReopen.questionHistory('n3').some((h) => h.event === 'system_withdrawn')).toBe(true)
      expect(pReopen.preferences()).toEqual([])
      pReopen.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Q10：回答与撤回同时发生 — 验证两种先后顺序，归属准确，撰写只启动一次，重启不再弹旧问题', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'planner-q10-'))
    const { input, modelResponse: openAsk } = quotes()

    try {
      // Order 1: User answer wins FIRST, then system withdrawal arrives
      const file1 = join(dir, 'answer-first.db')
      const m1 = vi.fn<Model>().mockResolvedValue(response(openAsk))
      const p1 = planner(m1, [], { file: file1, progress: simulated().progress })
      const q10Open1 = await p1.evaluateJudgment(baseBundle(input))
      p1.openQuestion('plan-q', 'n3', q10Open1.decision!)
      const next1 = quotes(q10Open1.decision!)
      m1.mockResolvedValueOnce(response(next1.modelResponse))
      const update1 = await p1.evaluateJudgment(baseBundle(next1.input))
      expect(update1.kind).toBe('withdraw_question')
      const ans = p1.answerQuestion({ nodeId: 'n3', questionVersion: 1, evidenceVersion: 'ev-1', choiceId: 'B' })
      expect(ans.applied).toBe(true)
      const lateWithdraw = p1.withdrawQuestion({ nodeId: 'n3', questionVersion: 1, withdrawal: update1.withdrawal! })
      expect(lateWithdraw.applied).toBe(false)
      expect(lateWithdraw.winner).toBe('user_answer')
      expect(lateWithdraw.recompareRequired).toBe(true)
      expect(p1.questionState('n3')?.status).toBe('answered')
      expect(p1.questionState('n3')?.winner).toBe('user_answer')
      const c1 = p1.claimConclusionStart({ nodeId: 'n3', requiredSharedNodeIds: ['n1'], completedNodeIds: ['n1'], conclusionRunId: 'w1' })
      const c2 = p1.claimConclusionStart({ nodeId: 'n3', requiredSharedNodeIds: ['n1'], completedNodeIds: ['n1'], conclusionRunId: 'w2' })
      expect(c1.started).toBe(true)
      expect(c2.started).toBe(false)
      p1.close()

      const p1Reopen = planner(m1, [], { file: file1, progress: simulated().progress })
      expect(p1Reopen.questionState('n3')?.status).toBe('answered')
      expect(p1Reopen.questionState('n3')?.answer?.choiceId).toBe('B')
      expect(p1Reopen.questionState('n3')?.conclusionStarted).toBe(true)
      p1Reopen.close()

      // Order 2: System withdrawal wins FIRST, then stale user answer arrives
      const file2 = join(dir, 'withdraw-first.db')
      const m2 = vi.fn<Model>().mockResolvedValue(response(openAsk))
      const p2 = planner(m2, [], { file: file2, progress: simulated().progress })
      const q10Open2 = await p2.evaluateJudgment(baseBundle(input))
      p2.openQuestion('plan-q', 'n3', q10Open2.decision!)
      const next2 = quotes(q10Open2.decision!)
      m2.mockResolvedValueOnce(response(next2.modelResponse))
      const update2 = await p2.evaluateJudgment(baseBundle(next2.input))
      expect(update2.kind).toBe('withdraw_question')
      const wRes = p2.withdrawQuestion({ nodeId: 'n3', questionVersion: 1, withdrawal: update2.withdrawal! })
      expect(wRes.applied).toBe(true)
      expect(wRes.winner).toBe('system_withdrawal')

      let caught: (Error & { withdrawal?: unknown }) | undefined
      try {
        p2.answerQuestion({ nodeId: 'n3', questionVersion: 1, evidenceVersion: 'ev-1', choiceId: 'B' })
      } catch (e) {
        caught = e as Error & { withdrawal?: unknown }
      }
      expect(caught?.message).toBe('QUESTION_WITHDRAWN')
      expect(caught?.withdrawal).toMatchObject({ reason: 'A 已确认也可当天到账', actor: 'system' })
      expect(p2.preferences()).toEqual([])

      // User can still submit a separate correction after withdrawal (requires explicit questionVersion & evidenceVersion)
      const corr = p2.correctDecision({
        nodeId: 'n3',
        statement: '仍希望优先考虑接口稳定性',
        questionVersion: 1,
        evidenceVersion: 'ev-2',
      })
      expect(corr.source).toBe('user_correction')
      expect(p2.preferences()).toHaveLength(1)

      const s1 = p2.claimConclusionStart({ nodeId: 'n3', requiredSharedNodeIds: ['n1'], completedNodeIds: ['n1'], conclusionRunId: 'z1' })
      const s2 = p2.claimConclusionStart({ nodeId: 'n3', requiredSharedNodeIds: ['n1'], completedNodeIds: ['n1'], conclusionRunId: 'z2' })
      expect(s1.started).toBe(true)
      expect(s2.started).toBe(false)
      p2.close()

      const p2Reopen = planner(m2, [], { file: file2, progress: simulated().progress })
      expect(p2Reopen.questionState('n3')?.status).toBe('withdrawn')
      expect(p2Reopen.questionState('n3')?.conclusionStarted).toBe(true)
      p2Reopen.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('R01–R02 核回证明事件顺序、身份、原因与前缀核对', () => {
  it('R01/R02：校验完整事件顺序证明；缺原因、互换事件编号、跨计划或错序一律拒绝', () => {
    const planId = 'plan-r01'
    const sha = createHash('sha256').update('【模拟】初稿正文').digest('hex')
    const events: ProgressEventRecord[] = [
      { id: 'ev-1', planId, revision: 1, actor: 'chief', command: { type: 'create' } },
      { id: 'ev-2', planId, revision: 2, actor: 'user', command: { type: 'decide', cardId: planId + ':1', approve: true } },
      { id: 'run-a', planId, revision: 3, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
      { id: 'ev-4', planId, revision: 4, actor: 'system', command: { type: 'recover' } },
      {
        id: 'ev-rec',
        planId,
        revision: 5,
        actor: 'system',
        command: {
          type: 'reconcile',
          nodeId: 'n1',
          runId: 'run-a',
          version: 1,
          reason: '【模拟】核对原稿',
          result: { summary: '初稿', artifacts: [{ path: 'a.txt', sha256: sha }] },
        },
      },
      {
        id: 'ev-ver',
        planId,
        revision: 6,
        actor: 'system',
        command: {
          type: 'verify',
          nodeId: 'n1',
          runId: 'run-a',
          ok: false,
          reason: '【模拟】未通过，返工',
        },
      },
      { id: 'run-b', planId, revision: 7, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
    ]
    const runs = [
      { id: 'run-a', version: 1, end: '2026-12-22T01:00:00.000Z', reason: 'interrupted' },
      { id: 'run-b', version: 2, end: '2026-12-22T01:05:00.000Z', reason: 'interrupted' },
    ]
    const outputs = [
      {
        runId: 'run-a',
        version: 1,
        artifacts: [{ path: 'a.txt', sha256: sha }],
        check: { ok: false, reason: '【模拟】未通过，返工' },
      },
    ]
    const snapshot = {
      runId: 'run-a',
      version: 1,
      planId,
      revision: 1,
      nodeId: 'n1',
      state: 'ready' as const,
      call: { id: 'call-a-1', kind: 'compose', tier: 'cheap' as const, startedAt: '', inputHash: '' },
      artifact: { id: 'art-1', text: '【模拟】初稿正文', sha256: sha },
      packet: {} as never,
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

    const proof = buildReconciliationProof({ planId, nodeId: 'n1', events, runs, outputs, index: 0, snapshot })
    expect(proof).not.toBeNull()
    expect(
      validateReconciliationProof(proof, {
        planId,
        nodeId: 'n1',
        runId: 'run-a',
        version: 1,
        outputCheckReason: '【模拟】未通过，返工',
        sha256: sha,
        events,
      }),
    ).toEqual({ ok: true })

    // R02a: Swapped eventId and verifyEventId MUST be rejected
    expect(
      validateReconciliationProof(
        { ...proof!, eventId: proof!.verifyEventId, verifyEventId: proof!.eventId },
        { planId, nodeId: 'n1', runId: 'run-a', version: 1, outputCheckReason: '【模拟】未通过，返工', sha256: sha, events },
      ).ok,
    ).toBe(false)

    // R02b: Missing reason or verifyReason MUST be rejected
    expect(
      validateReconciliationProof(
        { ...proof!, reason: '' },
        { planId, nodeId: 'n1', runId: 'run-a', version: 1, events },
      ).ok,
    ).toBe(false)
    expect(
      validateReconciliationProof(
        { ...proof!, verifyReason: '   ' },
        { planId, nodeId: 'n1', runId: 'run-a', version: 1, events },
      ).ok,
    ).toBe(false)

    // R02c: Non-increasing revision order MUST be rejected
    expect(
      validateReconciliationProof(
        { ...proof!, reconcileRevision: 6, verifyRevision: 6 },
        { planId, nodeId: 'n1', runId: 'run-a', version: 1, events },
      ).ok,
    ).toBe(false)

    // R02d: Wrong planId MUST be rejected
    expect(
      validateReconciliationProof(
        { ...proof!, planId: 'other-plan' },
        { planId, nodeId: 'n1', runId: 'run-a', version: 1, events },
      ).ok,
    ).toBe(false)

    // R02e: Mismatched output.check.reason MUST be rejected
    expect(
      validateReconciliationProof(proof, {
        planId,
        nodeId: 'n1',
        runId: 'run-a',
        version: 1,
        outputCheckReason: '不同原因',
        events,
      }).ok,
    ).toBe(false)
  })
})
