import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import {
  RULE_VERSION,
  normalize,
  planner,
  parseResearchMaterial,
  toProgress,
  verifyEventStream,
  type EvidenceBundle,
  type Packet,
  type ProgressEventRecord,
  type ProgressSource,
} from './planner.ts'
import { quotes } from './test/quotes.ts'
import type { Model } from './model.ts'

const digest = (text: string) => createHash('sha256').update(text).digest('hex')

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

const response = (value: unknown) => ({
  value,
  model: 'fixture-rework2',
  session: 'sim-rework2',
  usage: { input_tokens: 75, output_tokens: 30 },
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
  name: '【模拟】返工二轮单测',
  goal: '【模拟】验证返工二轮全部修复项',
  success: '全部边界通过',
  mode: 'delivery',
  minutes: 15,
  limitation: '仅【模拟】',
  nodes,
  ...overrides,
})

function hasSchemaProperty(schema: object, key: string): boolean {
  return (
    'properties' in schema &&
    typeof schema.properties === 'object' &&
    schema.properties !== null &&
    key in schema.properties
  )
}

interface PlanNodeSchemaShape {
  properties: Record<string, unknown>
  required: string[]
  additionalProperties: boolean
}

function readNodeSchema(schema: object | undefined): PlanNodeSchemaShape {
  if (!schema || !('properties' in schema)) throw new Error('missing schema properties')
  const props = schema.properties
  if (!props || typeof props !== 'object' || !('nodes' in props)) throw new Error('missing nodes')
  const nodes = props.nodes
  if (!nodes || typeof nodes !== 'object' || !('items' in nodes)) throw new Error('missing items')
  const items = nodes.items
  if (
    !items ||
    typeof items !== 'object' ||
    !('properties' in items) ||
    !('required' in items) ||
    !('additionalProperties' in items)
  ) {
    throw new Error('invalid node schema')
  }
  return items as PlanNodeSchemaShape
}

const baseBundle = (overrides: Partial<EvidenceBundle> = {}): EvidenceBundle => ({
  planId: 'plan-rw2',
  nodeId: 'n3',
  evidenceVersion: 'ev-1',
  goal: '【模拟】多工具调研比较',
  options: [
    { id: 'A', label: '工具 A', tradeoff: '月费低' },
    { id: 'B', label: '工具 B', tradeoff: '到账快' },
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

describe('返工二轮 1：材料去重/核实/正文隔离、repaired 状态、priorDecisions 与预算/红线/扩权守卫', () => {
  // 2026-12-24 主脑裁决：与定稿第 P04 条冲突。不能从占位摘要继承核实状态。
  it.skip('12-P1/12-P2 旧断言允许 sha-a 作为核实凭据', async () => {
    const p = planner(async () => response(makePlan([makeNode()])))
    try {
      const item = { id: 'm1', name: '报价单.xlsx', sha256: 'sha-a' }
      const d = await p.plan('【模拟】同名不同身份', {
        fromSummary: { planId: 'src-1', materials: [{ ...item, verified: true }] }, materials: [item],
      })
      expect(d.fromSummary?.materials).toHaveLength(1)
      expect(d.materials[0]?.verified).toBe(true)
    } finally { p.close() }
  })

  it.each(['abc', 'sha-a', 'v2'])('P04 / 12-P1 占位摘要 %s 不得提升核实状态或恢复正文', async sha256 => {
    const p = planner(async () => response(makePlan([makeNode()])))
    try {
      const ref = { id: 'm1', name: '报价单.xlsx', sha256 }
      const d = await p.plan('【模拟】引用旧报价', {
        fromSummary: { planId: 'src-1', materials: [{ ...ref, content: 'BODY_TWO', verified: true }] },
        materials: [ref],
      })
      expect(d.materials).toEqual([{ ...ref, verified: false }])
      expect(d.fromSummary?.materials).toEqual([])
      expect(toProgress(d).fromSummary?.inheritedApproval).toBe(false)
    } finally { p.close() }
  })

  it('12-P1/12-P2：同名不同身份、同 id 不同摘要、未核实(undefined/false)、无 id 合成标识冲突、显式 [] 与省略均严格遵守约定', async () => {
    const sha256 = digest('【模拟】已核实的旧报价')
    const model = vi.fn<Model>().mockResolvedValue(response(makePlan([makeNode()])))

    // 1. Same name + different id (and name-only vs id-bearing source) MUST NOT elevate trust
    const p1 = planner(model)
    const d1 = await p1.plan('【模拟】同名不同身份不提升信任', {
      fromPlanId: 'src-1',
      fromRevision: 2,
      fromSummary: {
        planId: 'src-1',
        materials: [
          { id: 'm1', name: '报价单.xlsx', sha256, source: 'old_disk', verified: true },
          { id: 'm_undef', name: '未标核实.xlsx' },
          { id: 'm_false', name: '已否核实.xlsx', verified: false },
        ],
      },
      materials: [
        { id: 'm_new', name: '报价单.xlsx' },
        { name: '报价单.xlsx' },
        { id: 'm1', name: '报价单.xlsx', sha256: digest('【模拟】不同版本'), verified: true },
        { id: 'm_undef', name: '未标核实.xlsx' },
        { id: 'm1', name: '报价单.xlsx', sha256 },
      ],
    })
    // fromSummary only keeps verified===true source materials
    expect(d1.fromSummary?.materials).toHaveLength(1)
    expect(d1.fromSummary?.materials[0]?.id).toBe('m1')
    // The two versions of m1 must remain separate.
    expect(d1.materials).toHaveLength(5)
    expect(d1.materials[0]?.verified).toBe(false) // same name, different id
    expect(d1.materials[1]?.verified).toBe(false) // name-only against id+sha source
    expect(d1.materials[2]?.verified).toBe(false) // same id, conflicting sha256 -> forced false!
    expect(d1.materials[3]?.verified).toBe(false) // source had verified:undefined -> never elevated
    expect(d1.materials[4]?.verified).toBe(true) // exact id + sha256 match
    expect(d1.materials[4]?.source).toBe('old_disk') // inherited verifiable source on strong match
    p1.close()

    // 2. Same id + different sha256 on new plan MUST NOT merge/drop either entry
    const p2 = planner(model)
    const d2 = await p2.plan('【模拟】同id异sha均保留', {
      materials: [
        { id: 'm1', name: '清单.csv', sha256: 'aaa' },
        { id: 'm1', name: '清单.csv', sha256: 'bbb' },
        { id: 'm1', name: '清单.csv', sha256: 'aaa' }, // exact dup -> removed
      ],
    })
    expect(d2.materials.map((m) => m.sha256)).toEqual(['aaa', 'bbb'])
    p2.close()

    // 3. Id-less verified source does NOT fabricate id='mat_1' -> zero collision with user id='mat_1'
    const p3 = planner(model)
    const originalHash = createHash('sha256').update('【模拟】旧说明').digest('hex')
    const d3 = await p3.plan('【模拟】无id源不合成mat_1', {
      fromPlanId: 'src-3',
      fromRevision: 1,
      fromSummary: {
        planId: 'src-3',
        materials: [{ name: '旧说明.md', sha256: originalHash, verified: true }],
      },
      materials: [
        { id: 'mat_1', name: '全新文件.md' },
        { id: 'mat_2', name: '旧说明.md' },
        { name: '旧说明.md', sha256: originalHash }, // unique digest + same name
        { name: '旧说明.md' }, // a filename alone is not verification
      ],
    })
    expect(d3.fromSummary?.materials[0]?.id).toBeUndefined()
    expect(d3.materials[0]?.verified).toBe(false)
    expect(d3.materials[1]?.verified).toBe(false)
    expect(d3.materials[2]?.verified).toBe(true)
    expect(d3.materials[2]?.id).toBeUndefined()
    expect(d3.materials[3]?.verified).toBe(false)
    p3.close()

    // 4. Explicit [] clears materials without backfill; omitted inherits only verified===true
    const p4 = planner(model)
    const dEmpty = await p4.plan('【模拟】显式空列表', {
      fromPlanId: 'src-4',
      fromRevision: 1,
      fromSummary: {
        planId: 'src-4',
        materials: [{ id: 'm1', name: '已核实.pdf', verified: true }],
      },
      materials: [],
    })
    expect(dEmpty.materials).toEqual([])
    expect(dEmpty.fromSummary?.materials).toHaveLength(1)
    expect(dEmpty.fromSummary?.materials[0]?.verified).toBe(false)
    expect(toProgress(dEmpty).materials).toBeUndefined()
    p4.close()

    const p5 = planner(model)
    const dOmit = await p5.plan('【模拟】省略材料仅带入verified=true', {
      fromPlanId: 'src-5',
      fromRevision: 1,
      fromSummary: {
        planId: 'src-5',
        materials: [
          { id: 'm1', name: '已核实.pdf', sha256, verified: true },
          { id: 'm2', name: '未标记.pdf' },
          { id: 'm3', name: '未核实.pdf', verified: false },
        ],
      },
    })
    expect(dOmit.materials.map((m) => m.id)).toEqual(['m1'])
    expect(dOmit.materials[0]?.verified).toBe(true)
    p5.close()
  })

  async function retryInvalidUpload() {
    const model = vi.fn<Model>()
      .mockResolvedValueOnce(response(makePlan([makeNode({ purpose: undefined })])))
      .mockRejectedValueOnce(new Error('TIMEOUT'))
      .mockResolvedValueOnce(repair())
    const p = planner(model)
    try {
      await p.plan('【模拟】正文隔离与预算守卫', {
        materials: [{ id: 'm1', name: '报价明细.csv', size: 512, source: 'local_mock_vault',
          sha256: 'sha-512', verified: true, content: 'CONFIDENTIAL_MATERIAL_BODY_ONLY_445566' }],
      })
      const draft = await p.retryValidation({ requestId: 'retry-g1' })
      return { draft, executions: p.counts().executionCount }
    } finally { p.close() }
  }

  // 2026-12-24 主脑裁决：与定稿第 P01 条冲突。补全用途不等于通过原件版本校验。
  it.skip('1-R1 旧断言允许错误摘要与大小的上传通过校验', async () => {
    expect((await retryInvalidUpload()).draft.validation.status).toBe('repaired')
  })

  it('P01 / 1-R1 补齐用途后原件摘要仍不匹配，保留草稿并暂停确认', async () => {
    const { draft, executions } = await retryInvalidUpload()
    expect(draft.validation).toMatchObject({
      status: 'needs_clarification', errorCode: 'MATERIAL_SCOPE_REQUIRED', canConfirm: false,
    })
    expect(draft.materials[0]?.verified).toBe(false)
    expect(executions).toBe(0)
  })

  it('1-R1/1-R2/REV-1/REV-2：保留上传正文与摘要并阻断泄露至摘要/模型输入，透传 repaired 与无 fromPlanId 既往决定，预算逐维合并且防红线/扩权/超预算', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rw2-g1-'))
    const file = join(dir, 'plan.db')
    const capturedPrompts: string[] = []
    let repairCalls = 0
    const secretBody = 'CONFIDENTIAL_MATERIAL_BODY_ONLY_445566'
    const model = vi.fn<Model>(async (prompt, schema) => {
      capturedPrompts.push(prompt)
      if (hasSchemaProperty(schema, 'ambiguous')) {
        repairCalls++
        if (repairCalls === 1) throw new Error('TIMEOUT')
        return response({
          ambiguous: false,
          question: '',
          choices: [],
          patches: [{ nodeIndex: 1, purpose: 'deliverable' }],
          suggestions: [],
          reason: '补齐成品用途',
        })
      }
      return response(makePlan([makeNode({
        purpose: undefined, materialRefs: [{ id: 'm1', sha256: digest(secretBody) }],
      })]))
    })

    try {
      const p = planner(model, [], { file })
      const d1 = await p.plan('【模拟】正文隔离与预算守卫', {
        materials: [
          {
            id: 'm1',
            name: '报价明细.csv',
            size: Buffer.byteLength(secretBody),
            kind: '表格',
            sha256: digest(secretBody),
            content: secretBody,
          },
        ],
        priorDecisions: [{ nodeId: 'n3', question: '旧取舍', answer: '优先透明计费' }],
        budget: { tokens: 20000, usd: null, activeMinutes: 60 },
        denyToolTags: ['external_write', 'purchase'],
        scope: 'simulation',
      })
      // First repair timed out -> unavailable; retryValidation repairs it -> status='repaired'
      expect(d1.validation.status).toBe('unavailable')
      const dRepaired = await p.retryValidation({ requestId: 'retry-g1' })
      expect(dRepaired.validation.status).toBe('repaired')
      expect(dRepaired.materials[0]?.content).toBe(secretBody)
      expect(dRepaired.priorDecisions).toEqual([
        { nodeId: 'n3', question: '旧取舍', answer: '优先透明计费', scope: 'plan', status: 'needs_review' },
      ])

      // A valid upload retains its bytes without inheriting historical verification.
      const mappedRepaired = toProgress(dRepaired)
      expect(mappedRepaired.validation.status).toBe('repaired')
      expect(mappedRepaired.materials?.[0]).toMatchObject({
        id: 'm1',
        sha256: digest(secretBody),
        content: secretBody,
      })
      expect(mappedRepaired.materials?.[0]?.verified).not.toBe(true)
      expect(mappedRepaired.priorDecisions).toHaveLength(1)
      expect(mappedRepaired.fromSummary?.inheritedApproval).toBe(false)
      expect(mappedRepaired.fromSummary?.decisions).toEqual([
        { nodeId: 'n3', answer: '优先透明计费', status: 'needs_review' },
      ])

      // Revise guards: reject redline relax, budget cap increase/removal, scope expansion, external/purchase without explicit allowance
      await expect(p.revise('【模拟】清空红线', { denyToolTags: ['external_write'] })).rejects.toThrow('REDLINE_RELAXED')
      await expect(p.revise('【模拟】提高预算', { budget: { tokens: 25000 } })).rejects.toThrow('BUDGET_INCREASE_FORBIDDEN')
      await expect(p.revise('【模拟】清除分钟上限', { budget: { activeMinutes: null } })).rejects.toThrow('BUDGET_INCREASE_FORBIDDEN')
      await expect(p.revise('【模拟】扩大范围', { scope: 'production' })).rejects.toThrow('AUTHORIZATION_EXPANSION_FORBIDDEN')
      await expect(p.revise('【模拟】开外写', { allowExternalActions: true })).rejects.toThrow('AUTHORIZATION_EXPANSION_FORBIDDEN')
      await expect(p.revise('【模拟】开购买', { allowPurchase: true })).rejects.toThrow('AUTHORIZATION_EXPANSION_FORBIDDEN')

      // Partial budget update merges per-dimension and keeps unmodified dimensions + priorDecisions + material content
      const d2 = await p.revise('【模拟】下调 tokens 并收紧 usd', {
        budget: { tokens: 15000, usd: 10 },
        denyToolTags: ['external_write', 'purchase', 'network_write'],
      })
      expect(d2.budget).toEqual({ tokens: 15000, usd: 10, activeMinutes: 60 })
      expect(d2.authorization.denyToolTags).toEqual(['external_write', 'purchase', 'network_write'])
      expect(d2.priorDecisions).toHaveLength(1)
      expect(d2.materials[0]?.content).toBe(secretBody)

      // Explicit allowBudgetIncrease / allowRedlineRelax / allowScopeExpansion works when explicitly opted in
      const d3 = await p.revise('【模拟】明确授权调整预算', {
        budget: { tokens: 30000 },
        allowBudgetIncrease: true,
      })
      expect(d3.budget).toEqual({ tokens: 30000, usd: 10, activeMinutes: 60 })

      // Confirm + reopen preserve everything, and NO model prompt ever leaked secretBody
      const app = p.confirm(d3, { requestId: 'conf-g1' })
      expect(app.budget).toEqual({ tokens: 30000, usd: 10, activeMinutes: 60 })
      expect(capturedPrompts.some((pr) => pr.includes(secretBody))).toBe(false)
      p.close()

      const pReopen = planner(model, [], { file })
      const cur = pReopen.current()
      expect(cur.draft?.budget).toEqual({ tokens: 30000, usd: 10, activeMinutes: 60 })
      expect(cur.draft?.materials[0]?.content).toBe(secretBody)
      expect(cur.draft?.priorDecisions).toHaveLength(1)
      expect(toProgress(cur.draft!).validation.status).toBe('repaired')
      pReopen.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('返工二轮 2：真实模型 Schema/SKILL 同步、不完整证据禁自动推荐/撤回、亲决兜底与 ID 一致', () => {
  it('5-P1：planSchema 暴露 7 项调度、授权与调研字段、SKILL.md 同步说明，normalize 正确处理 null/布尔/矛盾标记并透传 toProgress', async () => {
    let seenSchema: object | undefined
    const model = vi.fn<Model>(async (_prompt, schema) => {
      seenSchema = schema
      return response(
        makePlan([
          makeNode({
            title: '【模拟】共用报价核对',
            purpose: 'material',
            reusable: true,
            optionExclusive: false,
            exclusiveForOptionId: null,
            exclusiveDecisionNodeId: null,
            requiresExplicitAuthorization: false,
            requireUserDecision: false,
          }),
          makeNode({
            title: '【模拟】本人亲决',
            capability: 'human.choose',
            purpose: 'none',
            choices: ['选A', '选B'],
            depends: [1],
            reusable: null,
            optionExclusive: false,
            exclusiveForOptionId: null,
            exclusiveDecisionNodeId: null,
            requiresExplicitAuthorization: false,
            requireUserDecision: true,
          }),
          makeNode({
            title: '【模拟】仅B申请准备',
            purpose: 'material',
            depends: [1],
            reusable: false,
            optionExclusive: true,
            exclusiveForOptionId: 'B',
            exclusiveDecisionNodeId: 'n2',
            requiresExplicitAuthorization: true,
            requireUserDecision: false,
          }),
          makeNode({
            title: '【模拟】最终建议',
            purpose: 'deliverable',
            depends: [2, 3],
            reusable: null,
            optionExclusive: false,
            exclusiveForOptionId: null,
            exclusiveDecisionNodeId: null,
            requiresExplicitAuthorization: false,
            requireUserDecision: false,
          }),
        ]),
      )
    })

    const p = planner(model)
    const draft = await p.plan('【模拟】Schema同步测试')
    const nodeSchema = readNodeSchema(seenSchema)
    expect(nodeSchema.additionalProperties).toBe(false)
    for (const key of [
      'reusable',
      'optionExclusive',
      'exclusiveForOptionId',
      'exclusiveDecisionNodeId',
      'requiresExplicitAuthorization',
      'requireUserDecision',
      'researchEvidenceNodeIds',
    ]) {
      expect(nodeSchema.properties).toHaveProperty(key)
      expect(nodeSchema.required).toContain(key)
    }
    const skillText = readFileSync(new URL('./SKILL.md', import.meta.url), 'utf8')
    expect(skillText).toContain('reusable')
    expect(skillText).toContain('optionExclusive')
    expect(skillText).toContain('exclusiveForOptionId')
    expect(skillText).toContain('exclusiveDecisionNodeId')
    expect(skillText).toContain('requiresExplicitAuthorization')
    expect(skillText).toContain('requireUserDecision')
    expect(skillText).toContain('researchEvidenceNodeIds')

    const mapped = toProgress(draft)
    expect(mapped.nodes[0]?.reusable).toBe(true)
    expect(mapped.nodes[0]?.optionExclusive).toBeUndefined()
    expect(mapped.nodes[1]?.requireUserDecision).toBe(true)
    expect(mapped.nodes[1]?.reusable).toBeUndefined()
    expect(mapped.nodes[2]).toMatchObject({
      reusable: false,
      optionExclusive: true,
      exclusiveForOptionId: 'B',
      exclusiveDecisionNodeId: 'n2',
      requiresExplicitAuthorization: true,
    })

    // Contradiction: optionExclusive=false with exclusiveForOptionId='B' rejected
    expect(() =>
      normalize(
        makePlan([
          makeNode({ purpose: 'material', optionExclusive: false, exclusiveForOptionId: 'B' }),
          makeNode({ depends: [1] }),
        ]),
      ),
    ).toThrow('选项专属标记与专属选项标识矛盾')
    p.close()
  })

  const singleMissing = {
    evidenceComparable: true,
    missingEvidence: [],
    conflicts: [],
    usedHardConstraints: [],
    usedPreferences: [],
    excludedOptions: [],
    preferenceComparisons: [
      { priorityId: 'cost', topOptionId: 'A', ranking: ['A'], reason: '只看了 A' },
      { priorityId: 'speed', topOptionId: 'A', ranking: ['A'], reason: '只看了 A' },
    ],
    recommendedOptionId: 'A',
    conditionalConclusion: '',
    basis: { summary: '仅查看 A', columns: ['工具'], rows: [['A']], sourceIds: ['e1'] },
    tradeoffQuestion: { prompt: '', recommendation: '', hint: '', options: [] },
    withdrawalReason: '企图绕过 B 撤回',
    nodeAssessments: [],
  }

  async function checkLicense() {
    const verifiableExclusion = {
      ...singleMissing,
      usedHardConstraints: ['hc-license'],
      excludedOptions: [
        { optionId: 'B', constraintId: 'hc-license', evidenceIds: ['e2'], reason: '工具 B 无牌照，不满足硬约束' },
      ],
      basis: { summary: 'B 无牌照已排除，仅 A 合规', columns: ['工具'], rows: [['A'], ['B']], sourceIds: ['e1', 'e2'] },
      withdrawalReason: '硬约束已核实排除 B，仅 A 满足要求',
    }
    const p = planner(async () => response(verifiableExclusion))
    try {
      return await p.evaluateJudgment(baseBundle({
        hardConstraints: [{ id: 'hc-license', label: '持牌', description: '必须持牌', mustSatisfy: true, source: 'user' }],
        previousQuestion: { questionVersion: 1, evidenceVersion: 'ev-0', prompt: '选A还是选B？', status: 'open' },
      }))
    } finally { p.close() }
  }

  // 2026-12-24 主脑裁决：与定稿第 Q08 条冲突。报价不能证明无牌，原题也缺少可比较事实。
  it.skip('4-R1 旧断言用月费与到账时间证明无牌并撤回', async () => {
    expect((await checkLicense()).kind).toBe('withdraw_question')
  })

  it('4-R1：未比较主要候选禁自动推荐/撤回；有可核实排除依据（excludedOptions）则允许推荐/撤回并带实测值供核心验算', async () => {
    // Case A: Unexplained missing candidate B (ranking=['A'], no hard constraint) -> blocked as insufficient_evidence
    const pMissing = planner(vi.fn<Model>().mockResolvedValue(response(singleMissing)))
    const resMissing = await pMissing.evaluateJudgment(
      baseBundle({
        previousQuestion: { questionVersion: 1, evidenceVersion: 'ev-0', prompt: '选A还是选B？', status: 'open' },
      }),
    )
    expect(resMissing.kind).toBe('insufficient_evidence')
    expect(resMissing.withdrawal).toBeNull()
    expect(resMissing.recommendedOptionId).toBeNull()
    expect(resMissing.coreDecision.basis.gap).toContain('工具 B')
    pMissing.close()

    const unsupported = await checkLicense()
    expect(unsupported.kind).toBe('insufficient_evidence')
    expect(unsupported.withdrawal).toBeNull()
    expect(unsupported.basis.gap).toContain('未证明')

    // 同一上限下，B 的月费从 150 元升至 300 元，A、B 原本的取舍消失。
    const { input, modelResponse } = quotes()
    const previous = structuredClone(input.evidence.filter(e => e.optionId !== 'C'))
    const price = previous.find(e => e.id === 'B-price')!
    price.value = 150
    price.summary = '工具B 月费 150 元（每月含税费用）'
    const rule = { id: 'cap', field: '月费', operator: 'lte', value: 200, label: '月费不超过200元' }
    for (const lens of modelResponse.preferenceComparisons) lens.ranking = lens.ranking.filter(id => id !== 'C')
    const pExcl = planner(async () => response(modelResponse))
    const resExcl = await pExcl.evaluateJudgment(baseBundle({
      ...input, options: input.options.slice(0, 2), evidence: input.evidence.filter(e => e.optionId !== 'C'),
      hardConstraints: [{ id: rule.id, label: rule.label, description: JSON.stringify(rule), mustSatisfy: true, source: 'plan' }],
      previousQuestion: { questionVersion: 1, evidenceVersion: 'ev-0', prompt: '选A还是选B？', status: 'open',
        evidence: previous, priorities: input.priorities },
    }))
    expect(resExcl.kind).toBe('withdraw_question')
    expect(resExcl.recommendedOptionId).toBe('A')
    expect(resExcl.excludedOptions).toMatchObject([{ optionId: 'B', constraintId: 'cap', evidenceIds: ['B-price'] }])
    expect(resExcl.coreDecision.options.map(o => [o.id, o.metrics?.月费])).toEqual([['A', 100], ['B', 300]])
    pExcl.close()

    // Case C: Unverified evidence (verified:false) blocks auto-recommend even when all candidates ranked
    const converged = {
      evidenceComparable: true,
      missingEvidence: [],
      conflicts: [],
      usedHardConstraints: [],
      usedPreferences: [],
      excludedOptions: [],
      preferenceComparisons: [
        { priorityId: 'cost', topOptionId: 'A', ranking: ['A', 'B'], reason: 'A便宜' },
        { priorityId: 'speed', topOptionId: 'A', ranking: ['A', 'B'], reason: 'A也快' },
      ],
      recommendedOptionId: 'A',
      conditionalConclusion: '',
      basis: { summary: 'A更优', columns: ['工具'], rows: [['A'], ['B']], sourceIds: ['e1', 'e2'] },
      tradeoffQuestion: { prompt: '', recommendation: '', hint: '', options: [] },
      withdrawalReason: '',
      nodeAssessments: [],
    }
    const pUnver = planner(vi.fn<Model>().mockResolvedValue(response(converged)))
    const resUnver = await pUnver.evaluateJudgment(
      baseBundle({
        evidence: [
          { id: 'e1', source: '【模拟】未核实传闻', optionId: 'A', summary: '听说100元', appliesToPlan: true, verified: false },
          { id: 'e2', source: '【模拟】报价B', optionId: 'B', summary: '300元', appliesToPlan: true, verified: true },
        ],
      }),
    )
    expect(resUnver.kind).toBe('insufficient_evidence')
    expect(resUnver.recommendedOptionId).toBeNull()
    pUnver.close()
  })

  const convergedEmpty = {
    evidenceComparable: true,
    missingEvidence: [],
    conflicts: [],
    usedHardConstraints: [],
    usedPreferences: [],
    excludedOptions: [],
    preferenceComparisons: [
      { priorityId: 'cost', topOptionId: 'A', ranking: ['A', 'B'], reason: 'A便宜' },
      { priorityId: 'speed', topOptionId: 'A', ranking: ['A', 'B'], reason: 'A也快' },
    ],
    recommendedOptionId: 'A',
    conditionalConclusion: '',
    basis: { summary: 'A更优', columns: ['工具'], rows: [['A'], ['B']], sourceIds: ['e1', 'e2'] },
    tradeoffQuestion: { prompt: '', recommendation: '', hint: '', options: [] },
    withdrawalReason: '',
    nodeAssessments: [],
  }

  async function checkPersonalChoice(evidence: EvidenceBundle['evidence']) {
    const singleRemaining = {
      ...convergedEmpty,
      usedHardConstraints: ['hc1'],
      excludedOptions: [{ optionId: 'B', constraintId: 'hc1', evidenceIds: ['e2'], reason: '不满足硬约束' }],
      preferenceComparisons: [
        { priorityId: 'cost', topOptionId: 'A', ranking: ['A'], reason: '仅A合规' },
        { priorityId: 'speed', topOptionId: 'A', ranking: ['A'], reason: '仅A合规' },
      ],
    }
    const p = planner(async () => response(singleRemaining))
    try {
      return await p.evaluateJudgment(baseBundle({
        evidence, requireUserDecision: true,
        hardConstraints: [{ id: 'hc1', label: '合规', description: '必须合规', mustSatisfy: true, source: 'user' }],
      }))
    } finally { p.close() }
  }

  // 2026-12-24 主脑裁决：与定稿第 Q09 条冲突。本人决定也不能依据无关报价排除 B。
  it.skip('4-R2 旧断言把未核实的合规淘汰作为亲决选项', async () => {
    const result = await checkPersonalChoice(baseBundle().evidence)
    expect(result.kind).toBe('ask_preference')
    expect(result.decision?.options.map(o => o.id)).toEqual(['A'])
  })

  it('4-R2：requireUserDecision=true 兜底不崩溃不编造（含仅剩1项与4视角分歧），decision.options 与 profiles/coreDecision ID 严格一致', async () => {
    // 1. requireUserDecision=true + converged + empty prompt/options -> falls back to real compared candidates [A, B]
    const p1 = planner(vi.fn<Model>().mockResolvedValue(response(convergedEmpty)))
    const out1 = await p1.evaluateJudgment(baseBundle({ requireUserDecision: true }))
    expect(out1.kind).toBe('ask_preference')
    expect(out1.decision?.options.map((o) => o.id)).toEqual(['A', 'B'])
    expect(out1.coreDecision.options.map((o) => o.id)).toEqual(['A', 'B'])
    expect(out1.decision?.prompt).toContain('工具 A')
    p1.close()

    // 2. requireUserDecision=true + 1 eligible candidate left after verifiable exclusion -> stays answerable with 1 real option (NO fabrication!)
    const unsupported = await checkPersonalChoice(baseBundle().evidence)
    expect(unsupported.kind).toBe('insufficient_evidence')
    expect(unsupported.decision).toBeNull()
    expect(unsupported.withdrawal).toBeNull()
    const out2 = await checkPersonalChoice(baseBundle().evidence.map(e => ({
      ...e, summary: e.summary + (e.optionId === 'A' ? ' 已核实合规' : ' 已核实不合规'),
    })))
    expect(out2.kind).toBe('ask_preference')
    expect(out2.decision?.options.map((o) => o.id)).toEqual(['A'])
    expect(out2.decision?.allowFreeReply).toBe(true)
    expect(out2.withdrawal).toBeNull()

    // 3. 4 distinct priority winners (topChoices.size === 4) -> no crash, all 4 profiles aligned
    const fourWay = {
      evidenceComparable: true,
      missingEvidence: [],
      conflicts: [],
      usedHardConstraints: [],
      usedPreferences: [],
      excludedOptions: [],
      preferenceComparisons: [
        { priorityId: 'p1', topOptionId: 'A', ranking: ['A', 'B', 'C', 'D'], reason: 'A' },
        { priorityId: 'p2', topOptionId: 'B', ranking: ['B', 'A', 'C', 'D'], reason: 'B' },
        { priorityId: 'p3', topOptionId: 'C', ranking: ['C', 'A', 'B', 'D'], reason: 'C' },
        { priorityId: 'p4', topOptionId: 'D', ranking: ['D', 'A', 'B', 'C'], reason: 'D' },
      ],
      recommendedOptionId: 'A',
      conditionalConclusion: '',
      basis: { summary: '四视角分歧', columns: ['工具'], rows: [['A'], ['B'], ['C'], ['D']], sourceIds: ['e1', 'e2', 'e3', 'e4'] },
      tradeoffQuestion: { prompt: '四个维度分别最优，请选其一', recommendation: '', hint: '', options: [] },
      withdrawalReason: '',
      nodeAssessments: [],
    }
    const p3 = planner(vi.fn<Model>().mockResolvedValue(response(fourWay)))
    const fourCandidates = baseBundle({
        evidence: [
          ...baseBundle().evidence,
          { id: 'e3', source: '【模拟】报价C', optionId: 'C', summary: 'C 在维度3领先', appliesToPlan: true, verified: true },
          { id: 'e4', source: '【模拟】报价D', optionId: 'D', summary: 'D 在维度4领先', appliesToPlan: true, verified: true },
        ],
        options: [
          { id: 'A', label: '方案A' },
          { id: 'B', label: '方案B' },
          { id: 'C', label: '方案C' },
          { id: 'D', label: '方案D' },
        ],
        priorities: [
          { id: 'p1', label: '维度1', description: '1' },
          { id: 'p2', label: '维度2', description: '2' },
          { id: 'p3', label: '维度3', description: '3' },
          { id: 'p4', label: '维度4', description: '4' },
        ],
      })
    const out3 = await p3.evaluateJudgment(fourCandidates)
    const personalFour = await p3.evaluateJudgment({ ...fourCandidates, requireUserDecision: true })
    expect(personalFour.decision?.options.map(o => o.id)).toEqual(['A', 'B', 'C', 'D'])
    expect(out3.kind).toBe('ask_preference')
    expect(out3.decision?.options.map((o) => o.id)).toEqual(['A', 'B', 'C', 'D'])
    expect(out3.decision?.profiles.every((pr) => out3.decision!.options.some((o) => o.id === pr.winnerOptionId))).toBe(true)
    p3.close()

    // 4. Priority-ID tradeoffQuestion.options aligned onto candidate IDs in BOTH decision.options AND coreDecision.options
    const prioAsk = {
      evidenceComparable: true,
      missingEvidence: [],
      conflicts: [],
      usedHardConstraints: [],
      usedPreferences: [],
      excludedOptions: [],
      preferenceComparisons: [
        { priorityId: 'cost', topOptionId: 'A', ranking: ['A', 'B'], reason: 'A省钱' },
        { priorityId: 'speed', topOptionId: 'B', ranking: ['B', 'A'], reason: 'B更快' },
      ],
      recommendedOptionId: 'A',
      conditionalConclusion: '',
      basis: { summary: 'A省钱 B快', columns: ['工具'], rows: [['A'], ['B']], sourceIds: ['e1', 'e2'] },
      tradeoffQuestion: {
        prompt: 'A省钱还是B快？',
        recommendation: '建议 A',
        hint: '仅本次有效',
        options: [
          { id: 'cost', label: '省钱优先', tradeoff: 'T+1' },
          { id: 'speed', label: '到账更快', tradeoff: '多花200' },
        ],
      },
      withdrawalReason: '',
      nodeAssessments: [],
    }
    const p4 = planner(vi.fn<Model>().mockResolvedValue(response(prioAsk)))
    const out4 = await p4.evaluateJudgment(baseBundle())
    expect(out4.decision?.options.map((o) => o.id)).toEqual(['A', 'B'])
    expect(out4.decision?.options.map((o) => o.preferenceDimension)).toEqual(['cost', 'speed'])
    expect(out4.coreDecision.options.map((o) => o.id)).toEqual(['A', 'B'])
    expect(out4.decision?.profiles.every((pr) => out4.decision!.options.some((o) => o.id === pr.winnerOptionId))).toBe(true)
    p4.close()

    // 5. Fabricated option ID rejected
    const fakeOpt = {
      ...prioAsk,
      tradeoffQuestion: {
        ...prioAsk.tradeoffQuestion,
        options: [
          { id: 'A', label: '选A', tradeoff: '' },
          { id: 'FABRICATED_Z', label: '编造选项Z', tradeoff: '' },
        ],
      },
    }
    const p5 = planner(vi.fn<Model>().mockResolvedValue(response(fakeOpt)))
    await expect(p5.evaluateJudgment(baseBundle())).rejects.toThrow('问题选项标识不在有效候选或优先级视角中')
    p5.close()
  })
})

describe('返工二轮 3：evaluateJudgment 纯输入与独立路径版本/偏好覆写/无问题纠错/单次启动/历史记录', () => {
  it('3-R1/3-R2/11-R1/11-R2/11-R3：openQuestion 版本单调与空库校验、evaluateJudgment 不读本地表、correctDecision 必传版本/覆盖旧偏好/支持 auto_resolved 并保留历史', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rw2-g3-'))
    const file = join(dir, 'q.db')
    const capturedPrompts: string[] = []
    const askResp = {
      evidenceComparable: true,
      missingEvidence: [],
      conflicts: [],
      usedHardConstraints: [],
      usedPreferences: [],
      excludedOptions: [],
      preferenceComparisons: [
        { priorityId: 'cost', topOptionId: 'A', ranking: ['A', 'B'], reason: 'A省钱' },
        { priorityId: 'speed', topOptionId: 'B', ranking: ['B', 'A'], reason: 'B更快' },
      ],
      recommendedOptionId: 'A',
      conditionalConclusion: '',
      basis: { summary: 'A省钱 B快', columns: ['工具'], rows: [['A'], ['B']], sourceIds: ['e1', 'e2'] },
      tradeoffQuestion: {
        prompt: 'A省钱还是B快？',
        recommendation: '建议 A',
        hint: '仅本次有效',
        options: [
          { id: 'A', label: '工具 A', tradeoff: '省钱' },
          { id: 'B', label: '工具 B', tradeoff: '更快' },
        ],
      },
      withdrawalReason: '',
      nodeAssessments: [],
    }

    try {
      const p = planner(
        vi.fn<Model>(async (prompt) => {
          capturedPrompts.push(prompt)
          return response(askResp)
        }),
        [],
        { file },
      )
      const eval1 = await p.evaluateJudgment(baseBundle())

      // 3-R1(b): empty table MUST enforce expectedEvidenceVersion
      expect(() =>
        p.openQuestion('plan-rw2', 'n_empty', eval1.decision!, { expectedEvidenceVersion: 'ev-expected' }),
      ).toThrow('STALE_EVIDENCE_VERSION')

      // 3-R1(a): same questionVersion with different evidenceVersion MUST be rejected (no in-place overwrite!)
      p.openQuestion('plan-rw2', 'n3', eval1.decision!)
      expect(() =>
        p.openQuestion('plan-rw2', 'n3', { ...eval1.decision!, prompt: '覆写', evidenceVersion: 'ev-2' }),
      ).toThrow('STALE_QUESTION_VERSION')
      // Monotonic questionVersion=2 with new evidenceVersion='ev-2' succeeds cleanly
      const updatedQ = p.openQuestion('plan-rw2', 'n3', {
        ...eval1.decision!,
        questionVersion: 2,
        evidenceVersion: 'ev-2',
        prompt: '新版问题',
      })
      expect(updatedQ.questionVersion).toBe(2)

      // Keep another node n5 preference to prove superseding is scoped per nodeId
      p.openQuestion('plan-rw2', 'n5', eval1.decision!)
      p.answerQuestion({ nodeId: 'n5', questionVersion: 1, evidenceVersion: 'ev-1', choiceId: 'A' })

      // Answer n3 + test 11-R2 (omitted questionVersion -> DECISION_VERSION_REQUIRED) + 11-R1 (supersede old preference)
      p.answerQuestion({ nodeId: 'n3', questionVersion: 2, evidenceVersion: 'ev-2', choiceId: 'A' })
      expect(() =>
        p.correctDecision({ nodeId: 'n3', statement: '无版本纠正', evidenceVersion: 'ev-2' } as never),
      ).toThrow('DECISION_VERSION_REQUIRED')
      const corr1 = p.correctDecision({
        nodeId: 'n3',
        statement: '改选速度优先 B',
        questionVersion: 2,
        evidenceVersion: 'ev-2',
        requestId: 'corr-n3-1',
      })
      const corr2 = p.correctDecision({
        nodeId: 'n3',
        statement: '再次改选稳定性优先',
        questionVersion: 2,
        evidenceVersion: 'ev-2',
        requestId: 'corr-n3-2',
      })
      // Active preferences: exactly 1 for n5 + 1 latest for n3 (no contradictory old pref for n3!)
      const activePrefs = p.preferences()
      expect(activePrefs.filter((pr) => pr.nodeId === 'n3')).toEqual([corr2])
      expect(activePrefs.filter((pr) => pr.nodeId === 'n5')).toHaveLength(1)
      expect(corr1.statement).toBe('改选速度优先 B')
      // Full history preserved under n3
      expect(p.questionHistory('n3').filter((h) => h.event === 'user_correction')).toHaveLength(2)

      // 3-R2: evaluateJudgment MUST NOT read local questions/preferences when not passed in bundle!
      capturedPrompts.length = 0
      await p.evaluateJudgment(baseBundle({ evidenceVersion: 'ev-9' }))
      expect(capturedPrompts[0]).not.toContain('再次改选稳定性优先')
      expect(capturedPrompts[0]).not.toContain('新版问题')
      expect(capturedPrompts[0]).toContain('"previousQuestion":null')

      // 11-R3: Q01/Q03 auto_resolved node without questions row supports correctDecision + single restart across reopen
      p.recordAutoResolution({
        planId: 'plan-rw2',
        nodeId: 'n_auto',
        questionVersion: 1,
        evidenceVersion: 'ev-auto-1',
        recommendedOptionId: 'A',
        recommendation: '工具 A',
      })
      expect(
        p.claimConclusionStart({
          nodeId: 'n_auto',
          requiredSharedNodeIds: ['n1'],
          completedNodeIds: ['n1'],
          conclusionRunId: 'auto-r1',
        }).started,
      ).toBe(true)
      expect(
        p.claimConclusionStart({
          nodeId: 'n_auto',
          requiredSharedNodeIds: ['n1'],
          completedNodeIds: ['n1'],
          conclusionRunId: 'auto-r2',
        }).alreadyStarted,
      ).toBe(true)

      // Wrong version rejected; valid version corrects auto_resolved & unlocks conclusion for 1 restart
      expect(() =>
        p.correctDecision({ nodeId: 'n_auto', statement: '改选 B', questionVersion: 2, evidenceVersion: 'ev-auto-1' }),
      ).toThrow('STALE_QUESTION_VERSION')
      expect(() =>
        p.correctDecision({ nodeId: 'n_auto', statement: '改选 B', questionVersion: 1, evidenceVersion: 'ev-wrong' }),
      ).toThrow('STALE_EVIDENCE_VERSION')

      const autoCorr = p.correctDecision({
        nodeId: 'n_auto',
        statement: '改选到账更快的 B',
        questionVersion: 1,
        evidenceVersion: 'ev-auto-1',
        requestId: 'auto-corr-1',
      })
      expect(autoCorr.source).toBe('user_correction')
      expect(p.preferences().filter((pr) => pr.nodeId === 'n_auto')).toEqual([autoCorr])
      expect(p.questionHistory('n_auto').map((h) => h.event)).toEqual([
        'auto_resolved',
        'conclusion_started',
        'user_correction',
      ])

      const restart1 = p.claimConclusionStart({
        nodeId: 'n_auto',
        requiredSharedNodeIds: ['n1'],
        completedNodeIds: ['n1'],
        conclusionRunId: 'auto-after-corr-1',
      })
      expect(restart1).toMatchObject({ started: true, alreadyStarted: false, conclusionRunId: 'auto-after-corr-1' })
      p.close()

      // Reopen preserves single-start lock, history, and idempotent correction
      const p2 = planner(vi.fn<Model>(), [], { file })
      expect(
        p2.claimConclusionStart({
          nodeId: 'n_auto',
          requiredSharedNodeIds: ['n1'],
          completedNodeIds: ['n1'],
          conclusionRunId: 'auto-after-corr-2',
        }),
      ).toMatchObject({ started: false, alreadyStarted: true, conclusionRunId: 'auto-after-corr-1' })
      expect(
        p2.correctDecision({
          nodeId: 'n_auto',
          statement: '改选到账更快的 B',
          questionVersion: 1,
          evidenceVersion: 'ev-auto-1',
          requestId: 'auto-corr-1',
        }),
      ).toEqual(autoCorr)
      expect(p2.questionHistory('n_auto').some((h) => h.event === 'user_correction')).toBe(true)
      p2.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('返工二轮 4：模型前原子并发幂等、空 requestId/错版确认/retryValidation 与 7A-R1/10-R1 逐轮恢复核验', () => {
  it('9-R1/9-R2：同载荷并发合并零重计费、异载荷在途即冲突、失败不回放可重试、重启回收死锁、retryValidation 跨版回放与空 requestId/错版 confirm 错误码', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rw2-g4-'))
    const file = join(dir, 'idem.db')
    let calls = 0
    const firstGate = deferred()
    const entered = deferred()
    let failNext = false

    const model = vi.fn<Model>(async (_prompt, schema) => {
      calls++
      if (hasSchemaProperty(schema, 'ambiguous')) {
        if (failNext) {
          failNext = false
          throw new Error('TIMEOUT')
        }
        return response({
          ambiguous: false,
          question: '',
          choices: [],
          patches: [{ nodeIndex: 1, purpose: 'deliverable' }],
          suggestions: [],
          reason: '补齐',
        })
      }
      if (calls === 1) {
        entered.resolve()
        await firstGate.promise
      }
      return response(makePlan([makeNode({ title: `【模拟】稿件#${calls}`, purpose: calls === 2 ? undefined : 'deliverable' })]))
    })

    try {
      const p1 = planner(model, [], { file })
      const p1Peer = planner(model, [], { file })

      // 1. Concurrent in-flight same-requestId (including across second handle on same DB) + different-payload collision
      const leader = p1.plan('【模拟】并发首稿', { requestId: 'req-inflight-1' })
      await entered.promise
      await expect(
        p1.plan('【模拟】不同载荷', { requestId: 'req-inflight-1' }),
      ).rejects.toThrow('REQUEST_COLLISION')
      const joinedSameHandle = p1.plan('【模拟】并发首稿', { requestId: 'req-inflight-1' })
      const joinedPeerHandle = p1Peer.plan('【模拟】并发首稿', { requestId: 'req-inflight-1' })
      firstGate.resolve()
      const [d1, d1b, d1c] = await Promise.all([leader, joinedSameHandle, joinedPeerHandle])
      expect(calls).toBe(1)
      expect(d1.planningCalls).toBe(1)
      expect(d1b).toEqual(d1)
      expect(d1c).toEqual(d1)

      // 2. Empty/whitespace requestId rejected with BAD_REQUEST_ID
      await expect(p1.revise('【模拟】空请求号', { requestId: '' })).rejects.toThrow('BAD_REQUEST_ID')
      await expect(p1.revise('【模拟】空白请求号', { requestId: '   ' })).rejects.toThrow('BAD_REQUEST_ID')
      expect(() => p1.confirm(d1, { requestId: '' })).toThrow('BAD_REQUEST_ID')

      // 3. Revise producing unavailable draft, then retryValidation fails once -> cleaned up -> retried cleanly -> survives revision bump
      failNext = true
      const dUnavail = await p1.revise('【模拟】触发一次补齐超时', { requestId: 'req-rev-unavail' })
      expect(dUnavail.validation.status).toBe('unavailable')
      // Simulate transient error during retryValidation -> must NOT poison requestId!
      const retriedOk = await p1.retryValidation({ requestId: 'req-retry-1' })
      expect(retriedOk.validation.status).toBe('repaired')
      const dRev3 = await p1.revise('【模拟】升到第3版', { requestId: 'req-rev-3' })
      expect(dRev3.revision).toBe(3)
      // Cross-revision retry of old retryValidation requestId replays cached rev 2 draft cleanly (no false REQUEST_COLLISION!)
      expect(await p1.retryValidation({ requestId: 'req-retry-1' })).toEqual(retriedOk)
      // Explicit different revision with same requestId DOES collide
      await expect(
        p1.retryValidation({ requestId: 'req-retry-1', revision: 3 }),
      ).rejects.toThrow('REQUEST_COLLISION')

      // 4. Stale draft confirm with requestId throws STALE_DRAFT (not '草稿已变化')
      expect(() => p1.confirm(d1, { requestId: 'req-conf-stale' })).toThrow('STALE_DRAFT')

      p1Peer.close()
      p1.close()

      // 5. Simulate crashed-process dead inflight_requests row in SQLite -> reclaimed on restart!
      const rawDb = new DatabaseSync(file)
      rawDb
        .prepare('INSERT INTO inflight_requests(id, op, hash, owner, started_at) VALUES(?,?,?,?,?)')
        .run(
          'req-dead-crash',
          'revise',
          createHash('sha256').update(JSON.stringify({ feedback: '【模拟】崩后重试', reviseOptions: {} })).digest('hex'),
          '999999:dead-owner',
          new Date().toISOString(),
        )
      rawDb.close()

      const pRestart = planner(model, [], { file })
      const dAfterCrash = await pRestart.revise('【模拟】崩后重试', { requestId: 'req-dead-crash' })
      expect(dAfterCrash.revision).toBe(4)
      expect(await pRestart.revise('【模拟】崩后重试', { requestId: 'req-dead-crash' })).toEqual(dAfterCrash)
      pRestart.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  async function checkRecovery(withStart: boolean) {
    const dir = mkdtempSync(join(tmpdir(), 'rw2-r7-'))
    const file = join(dir, 'r7.db')
    const gate1 = deferred()
    const entered1 = deferred()
    let curPkt: Packet | null = null
    let curView: {
      stage: string
      nodes: Array<{
        id: string
        kind: string
        status: string
        phase?: string
        runId?: string
        version: number
        approvalCardId?: string
        runs?: Array<{ id: string; reason?: string; start?: string; end?: string; version?: number }>
      }>
    } = { stage: 'active', nodes: [] }
    let curEvents: ProgressEventRecord[] | undefined = undefined
    const source: ProgressSource = {
      packet: () => curPkt,
      show: () => curView,
      events: () => curEvents ?? [],
    }
    const model = vi.fn<Model>(async (_p, schema) => {
      if (hasSchemaProperty(schema, 'nodes')) {
        return response(makePlan([makeNode()]))
      }
      entered1.resolve()
      await gate1.promise
      return response({ text: 'ok' })
    })

    try {
      const p = planner(model, [], { file, progress: source })
      const d = await p.plan('【模拟】恢复严格核验', { budget: { activeMinutes: 60 } })
      p.confirm(d)

      // 10-R1(c): duplicate event IDs rejected by verifyEventStream
      expect(
        verifyEventStream(
          [
            { id: 'same-id', planId: d.id, revision: 1, actor: 'chief', command: { type: 'create' } },
            { id: 'same-id', planId: d.id, revision: 2, actor: 'system', command: { type: 'tick' } },
          ],
          d.id,
        ).ok,
      ).toBe(false)

      const emptyDigest = createHash('sha256')
        .update(JSON.stringify({ inputs: [], signedManifest: undefined }))
        .digest('hex')
      const pkt1: Packet = {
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
        instruction: d.nodes[0]!.instruction,
        modelTier: 'cheap',
        inputs: [],
      }
      // A genuinely failed attempt has a persisted failed call and a separate
      // approval for its successor. Test both before continuing the chain.
      curPkt = { ...pkt1, runId: 'run-0', approvalCardId: d.id + ':initial' }
      curView = { stage: 'active', nodes: [
        { id: 'n1', kind: 'ai', status: 'running', phase: 'running', runId: 'run-0', version: 1, approvalCardId: curPkt.approvalCardId },
      ] }
      model.mockRejectedValueOnce(new Error('TIMEOUT'))
      await expect(p.execute(curPkt, {})).rejects.toThrow('TIMEOUT')
      expect(p.snapshot('run-0')?.state).toBe('failed')
      curPkt = pkt1
      curView = {
        stage: 'active',
        nodes: [{ id: 'n1', kind: 'ai', status: 'running', phase: 'running', runId: 'run-1', version: 1, approvalCardId: pkt1.approvalCardId, runs: [] }],
      }
      const running = p.execute(pkt1, {})
      await entered1.promise

      // 7A-R1(c): prior 'fail' or 'cancelled' without valid events MUST freeze PREFIX_UNVERIFIED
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
            { id: 'run-0', version: 1, end: '2026-12-22T00:10:00.000Z', reason: 'fail' },
            { id: 'run-1', version: 1, end: '2026-12-22T01:00:00.000Z', reason: 'interrupted' },
          ],
        }],
      }
      expect(() => p.reviewInterrupted('n1')).toThrow('PREFIX_UNVERIFIED')

      // Genuine prior 'fail' with worker/fail + user/decide failure card approval PASSES!
      curEvents = [
        { id: 'e1', planId: d.id, revision: 1, actor: 'chief', command: { type: 'create' } },
        { id: 'e2', planId: d.id, revision: 2, actor: 'user', command: { type: 'decide', cardId: d.id + ':1', approve: true } },
        { id: 'run-0', planId: d.id, revision: 3, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
        { id: 'e4', planId: d.id, revision: 4, actor: 'worker', command: { type: 'fail', nodeId: 'n1', runId: 'run-0', reason: '临时错误' } },
        { id: 'e5', planId: d.id, revision: 5, actor: 'user', command: { type: 'decide', cardId: d.id + ':2', approve: true } },
        { id: 'run-1', planId: d.id, revision: 6, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
        { id: 'e7', planId: d.id, revision: 7, actor: 'system', command: { type: 'recover' } },
      ]
      expect(() => p.reviewInterrupted('n1')).toThrow('PREFIX_UNVERIFIED')
      curEvents[1]!.command.cardId = d.id + ':initial'
      expect(() => p.reviewInterrupted('n1')).toThrow('PREFIX_UNVERIFIED')
      curEvents[4]!.command.cardId = pkt1.approvalCardId
      expect(p.reviewInterrupted('n1').runIds).toEqual(['run-1'])

      // Prior 'cancelled' ALWAYS freezes even with events
      curView.nodes[0]!.runs![0]!.reason = 'cancelled'
      expect(() => p.reviewInterrupted('n1')).toThrow('PREFIX_UNVERIFIED')

      // 10-R1(a): intermediate round with wrong oldRunId rejected
      const pkt3: Packet = { ...pkt1, runId: 'run-3', approvalCardId: d.id + ':3' }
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
        { id: 'e4', planId: d.id, revision: 4, at: '2026-12-22T01:00:00.000Z', actor: 'system', command: { type: 'recover' } },
        { id: 'e5', planId: d.id, revision: 5, actor: 'user', command: { type: 'decide', cardId: d.id + ':2', approve: true, confirmedStopped: true, oldRunId: 'WRONG', stoppedRunIds: ['run-1'] } },
        { id: 'run-2', planId: d.id, revision: 6, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
        { id: 'e7', planId: d.id, revision: 7, at: '2026-12-22T01:02:00.000Z', actor: 'system', command: { type: 'recover' } },
        { id: 'e8', planId: d.id, revision: 8, actor: 'user', command: { type: 'decide', cardId: d.id + ':3', approve: true, confirmedStopped: true, oldRunId: 'run-1', stoppedRunIds: ['run-1', 'run-2'] } },
        { id: 'run-3', planId: d.id, revision: 9, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
      ]
      expect(() => p.retireInterrupted('run-1', pkt3, ['run-1', 'run-2'])).toThrow('缺少新轮次批准')

      // 10-R1(b): budget round rejects unrelated submit/fail and wrong-timestamp tick or missing budget extend approval;
      // accepts genuine tick(at===end) + budget card extend + distinct recovery card
      const pkt2: Packet = { ...pkt1, runId: 'run-2', approvalCardId: d.id + ':rec' }
      curPkt = pkt2
      curView = {
        stage: 'active',
        nodes: [{
          id: 'n1',
          kind: 'ai',
          status: 'running',
          phase: 'running',
          runId: 'run-2',
          version: 1,
          approvalCardId: pkt2.approvalCardId,
          runs: [
            { id: 'run-1', version: 1, end: '2026-12-22T01:00:00.000Z', reason: 'budget' },
            { id: 'run-2', version: 1 },
          ],
        }],
      }
      // Unrelated submit rejected
      curEvents = [
        { id: 'e1', planId: d.id, revision: 1, actor: 'chief', command: { type: 'create' } },
        { id: 'e2', planId: d.id, revision: 2, actor: 'user', command: { type: 'decide', cardId: d.id + ':1', approve: true } },
        { id: 'run-1', planId: d.id, revision: 3, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
        { id: 'e4', planId: d.id, revision: 4, at: '2026-12-22T01:00:00.000Z', actor: 'system', command: { type: 'submit', nodeId: 'n2' } },
        { id: 'e5', planId: d.id, revision: 5, actor: 'user', command: { type: 'decide', cardId: d.id + ':rec', approve: true, confirmedStopped: true, oldRunId: 'run-1', stoppedRunIds: ['run-1'] } },
        { id: 'run-2', planId: d.id, revision: 6, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
      ]
      expect(() => p.retireInterrupted('run-1', pkt2, ['run-1'])).toThrow('缺少新轮次批准')

      // Tick with wrong timestamp or missing budget card approval rejected
      curEvents = [
        { id: 'e1', planId: d.id, revision: 1, actor: 'chief', command: { type: 'create' } },
        { id: 'e2', planId: d.id, revision: 2, actor: 'user', command: { type: 'decide', cardId: d.id + ':1', approve: true } },
        { id: 'run-1', planId: d.id, revision: 3, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
        { id: 'e4', planId: d.id, revision: 4, at: '2026-12-22T00:55:00.000Z', actor: 'system', command: { type: 'tick' } },
        { id: 'e5', planId: d.id, revision: 5, actor: 'user', command: { type: 'decide', cardId: d.id + ':bud', approve: true, extend: { activeMinutes: 60 } } },
        { id: 'e6', planId: d.id, revision: 6, actor: 'user', command: { type: 'decide', cardId: d.id + ':rec', approve: true, confirmedStopped: true, oldRunId: 'run-1', stoppedRunIds: ['run-1'] } },
        { id: 'run-2', planId: d.id, revision: 7, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
      ]
      expect(() => p.retireInterrupted('run-1', pkt2, ['run-1'])).toThrow('缺少新轮次批准')

      delete curEvents[3]!.at
      expect(() => p.retireInterrupted('run-1', pkt2, ['run-1'])).toThrow('缺少新轮次批准')
      curEvents[3]!.at = '2026-12-22T01:00:00.000Z'
      curEvents[3]!.command = { type: 'verify', nodeId: 'n2', runId: 'unknown', reason: '无关', ok: false, usage: { tokens: 25 } }
      expect(() => p.retireInterrupted('run-1', pkt2, ['run-1'])).toThrow('缺少新轮次批准')
      curEvents[3]!.command = { type: 'tick' }
      curEvents[4]!.command.extend = { activeMinutes: 0 }
      expect(() => p.retireInterrupted('run-1', pkt2, ['run-1'])).toThrow('缺少新轮次批准')
      curEvents[4]!.command.extend = { activeMinutes: 60 }
      if (withStart) {
        // Without a matching dispatch timestamp even a valid extension proves no elapsed time.
        expect(() => p.retireInterrupted('run-1', pkt2, ['run-1'])).toThrow('缺少新轮次批准')
        const run = curView.nodes[0]!.runs![0]!
        run.start = curEvents[2]!.at = '2026-12-22T00:00:01.000Z'
        expect(() => p.retireInterrupted('run-1', pkt2, ['run-1'])).toThrow('缺少新轮次批准')
        expect(p.snapshot('run-1')?.retirement).toBeUndefined()
        run.start = curEvents[2]!.at = '2026-12-22T00:00:00.000Z'
      }
      expect(() => p.retireInterrupted('run-1', pkt2, ['run-1'])).not.toThrow()
      expect(p.snapshot('run-1')?.retirement?.approvalCardId).toBe(d.id + ':rec')

      gate1.resolve()
      await running.catch(() => {})
      p.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 2026-12-24 主脑裁决：与定稿第 R02 条冲突。缺少派发时间无法证明已到预算上限。
  it.skip('7A-R1/10-R1 旧断言允许缺失运行起点时批准恢复', () => checkRecovery(false))
  it('7A-R1/10-R1：退役快照归属/版本与强制事件流校验、非中断前序事件核验、中间轮 oldRunId、预算事件真实关联与重复事件 ID 拒绝', () => checkRecovery(true))
})

const repair = () => response({
  ambiguous: false, question: '', choices: [], suggestions: [],
  patches: [{ nodeIndex: 1, purpose: 'deliverable' }], reason: '【模拟】用途已补齐',
})

it('P03 / 9-R2 同版主动重试、同号在途与重启回读，旧回执不覆盖新版，不重复计费', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'retry-validation-'))
  const file = join(dir, 'draft.db')
  const gate = deferred()
  let repairs = 0
  const model = vi.fn<Model>(async (_prompt, schema) => {
    if (!hasSchemaProperty(schema, 'ambiguous')) return response(makePlan([makeNode({ purpose: undefined })]))
    repairs++
    if (repairs === 2) await gate.promise
    if (repairs < 3) throw Error('TIMEOUT')
    return repair()
  })
  const old = { requestId: 'manual-1', revision: 1 }
  const fresh = { requestId: 'manual-2', revision: 1 }
  let p = planner(model, [], { file })
  const peer = planner(model, [], { file })
  try {
    const d1 = await p.plan('【模拟】一版两次超时再成功', { requestId: 'create' })
    expect(d1.validation).toMatchObject({ status: 'unavailable', canConfirm: false, repairCount: 1 })
    expect(p.counts()).toMatchObject({ planningCalls: 2, repairCalls: 1, executionCount: 0 })
    expect(() => p.confirm(d1, { requestId: 'bad' })).toThrow('VALIDATION_REQUIRED')
    await expect(p.retryValidation({ requestId: '  ' })).rejects.toThrow('BAD_REQUEST_ID')
    await expect(p.retryValidation({ requestId: 'wrong', revision: 2 })).rejects.toThrow('STALE_DRAFT')
    const a = p.retryValidation(old)
    const b = peer.retryValidation(old)
    await expect(peer.retryValidation({ requestId: 'parallel-click', revision: 1 })).rejects.toThrow('REQUEST_IN_PROGRESS')
    await expect(peer.retryValidation({ ...old, revision: 2 })).rejects.toThrow('REQUEST_COLLISION')
    expect(() => peer.confirm(d1, old)).toThrow('REQUEST_COLLISION')
    await expect(peer.revise('【模拟】修改', old)).rejects.toThrow('REQUEST_COLLISION')
    gate.resolve()
    const [failed, same] = await Promise.all([a, b])
    expect(same).toEqual(failed)
    expect(failed).toMatchObject({ id: d1.id, revision: 1, validation: { status: 'unavailable', repairCount: 1 } })
    expect(p.counts()).toMatchObject({ planningCalls: 3, repairCalls: 2, failedCalls: 2, executionCount: 0 })
    expect(await p.retryValidation(old)).toEqual(failed)
    p.close()
    p = planner(model, [], { file })
    const both = await Promise.all([p.retryValidation(fresh), peer.retryValidation(fresh)])
    const repaired = both[0]
    expect(both[1]).toEqual(repaired)
    expect(repaired).toMatchObject({ id: d1.id, revision: 1, validation: { status: 'repaired', repairCount: 1, canConfirm: true } })
    expect(await p.retryValidation(old)).toEqual(failed)
    expect(p.current().draft).toEqual(repaired)
    expect(() => p.confirm(failed, { requestId: 'stale-same-revision' })).toThrow('STALE_DRAFT')
    await expect(p.retryValidation({ requestId: 'no-more', revision: 1 })).rejects.toThrow('REPAIR_LIMIT_REACHED')
    expect(p.counts()).toMatchObject({ planningCalls: 4, repairCalls: 3, failedCalls: 2, executionCount: 0 })
    const [rev, revAgain] = await Promise.all([p.revise('【模拟】改版', { requestId: 'edit' }), peer.revise('【模拟】改版', { requestId: 'edit' })])
    expect(revAgain).toEqual(rev)
    expect(() => p.confirm(failed, { requestId: 'stale' })).toThrow('STALE_DRAFT')
    await expect(p.retryValidation({ requestId: 'late', revision: 1 })).rejects.toThrow('STALE_DRAFT')
    const receipt = p.confirm(rev, { requestId: 'approved' })
    p.close()
    p = planner(model, [], { file })
    expect(await p.retryValidation(old)).toEqual(failed)
    expect(await p.retryValidation(fresh)).toEqual(repaired)
    expect(p.current()).toEqual({ draft: rev, approval: receipt })
    await expect(p.retryValidation({ requestId: 'post', revision: 2 })).rejects.toThrow('STALE_DRAFT')
    expect(p.counts()).toMatchObject({ planningCalls: 6, repairCalls: 4, failedCalls: 2, executionCount: 0 })
    expect(model).toHaveBeenCalledTimes(6)
  } finally {
    gate.resolve()
    p.close()
    peer.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// 2026-12-24 主脑裁决：与定稿第 P04 条冲突。版本名称不能证明同一 ID 下的材料正文。
it.skip('12-P1 / REV-2 旧断言允许 v2 代替正文摘要', async () => {
  const p = planner(async () => response(makePlan([makeNode()])))
  try {
    const ref = { id: 'm1', name: '报价', sha256: 'v2' }
    const d = await p.plan('【模拟】同名材料', {
      fromSummary: { planId: 'src', materials: [{ ...ref, content: 'BODY_TWO', verified: true }] },
      materials: [ref],
    })
    expect(d.materials[0]?.verified).toBe(true)
  } finally { p.close() }
})

it('12-P1 / REV-2 同一身份多版本精确匹配，防伪造核实和正文替换，显式改稿保留材料原文', async () => {
  const model = vi.fn<Model>().mockResolvedValue(response(makePlan([makeNode()])))
  const p = planner(model)
  try {
    const source = [
      { id: 'm1', name: '报价', sha256: digest('BODY_ONE'), content: 'BODY_ONE', verified: true, source: 'vault:1' },
      { id: 'm1', name: '报价', sha256: digest('BODY_TWO'), content: 'BODY_TWO', verified: true, source: 'vault:2' },
    ]
    const d = await p.plan('【模拟】同名材料', {
      fromPlanId: 'src', fromSummary: { planId: 'src', materials: source },
      materials: [
        { id: 'm1', name: '报价', sha256: digest('BODY_TWO') },
        { id: 'm1', name: '报价' },
        { id: 'changed', name: '报价', sha256: digest('BODY_ONE'), content: 'MODIFIED', verified: true },
        { id: 'new', name: '报价', verified: true },
      ],
      constraints: ['禁止外发'],
    })
    expect(d.materials.map(m => m.verified)).toEqual([true, false, false, false])
    expect(d.materials[0]).toMatchObject({ content: 'BODY_TWO', source: 'vault:2' })
    expect(d.materials[1]?.content).toBeUndefined()
    expect(d.materials[2]?.source).toBeUndefined()
    const rev = await p.revise('【模拟】只保留新版', { materials: [{ id: 'm1', name: '报价', sha256: digest('BODY_TWO') }] })
    expect(rev.materials).toEqual([d.materials[0]])
    await expect(p.revise('【模拟】去除限制', { constraints: [] })).rejects.toThrow('REDLINE_RELAXED')
    expect(JSON.stringify(model.mock.calls)).not.toContain('BODY_')
    expect(JSON.stringify(p.callLog())).not.toContain('BODY_')
    expect(JSON.stringify(toProgress(rev).fromSummary)).not.toContain('BODY_')
  } finally {
    p.close()
  }
})

it('4-R1 / 4-R2 证据来源、身份或视角不全时保留缺口，亲决忽略虚构项后仍可选', async () => {
  const raw = {
    evidenceComparable: true, missingEvidence: [], conflicts: [], usedHardConstraints: [], usedPreferences: [],
    preferenceComparisons: ['cost', 'speed'].map(priorityId => ({ priorityId, ranking: ['A', 'B'], topOptionId: 'A', reason: '比较后优先 A' })),
    recommendedOptionId: 'A', conditionalConclusion: '', nodeAssessments: [], withdrawalReason: '收敛',
    basis: { summary: '【模拟】比较', columns: ['工具'], rows: [['A'], ['B']], sourceIds: ['e1', 'e2'] },
    tradeoffQuestion: { prompt: '', recommendation: '', hint: '', options: [{ id: 'ghost', label: '虚构', tradeoff: '' }] },
  }
  const model = vi.fn<Model>().mockResolvedValue(response(raw))
  const p = planner(model)
  try {
    const data = baseBundle({ previousQuestion: { questionVersion: 1, prompt: '选谁', evidenceVersion: 'ev-0', status: 'open' } })
    for (const key of ['verified', 'appliesToPlan'] as const) {
      const input = structuredClone(data)
      delete input.evidence[0]![key]
      expect((await p.evaluateJudgment(input)).kind).toBe('insufficient_evidence')
    }
    model.mockResolvedValueOnce(response({ ...raw, preferenceComparisons: raw.preferenceComparisons.slice(0, 1) }))
    expect((await p.evaluateJudgment(data)).kind).toBe('insufficient_evidence')
    model.mockResolvedValueOnce(response({ ...raw, basis: { ...raw.basis, sourceIds: ['e1'] } }))
    expect((await p.evaluateJudgment(data)).kind).toBe('insufficient_evidence')
    model.mockResolvedValueOnce(response({
      ...raw,
      usedHardConstraints: ['hc1'],
      excludedOptions: [{ optionId: 'B', constraintId: 'hc1', evidenceIds: ['e1'], reason: '错误地引用 A' }],
      preferenceComparisons: raw.preferenceComparisons.map(item => ({ ...item, ranking: ['A'] })),
    }))
    const out = await p.evaluateJudgment({ ...data, hardConstraints: [{ id: 'hc1', label: '预算', description: '费用上限', source: 'plan', mustSatisfy: true }] })
    expect(out.kind).toBe('insufficient_evidence')
    expect(out.withdrawal).toBeNull()
    expect((await p.evaluateJudgment({ ...data, requireUserDecision: true })).decision?.options.map(o => o.id)).toEqual(['A', 'B'])
  } finally {
    p.close()
  }
})

describe('调研来源与同版兼容性', () => {
  const choose = (refs: unknown) => makeNode({
    capability: 'human.choose', purpose: 'none', depends: [1], choices: ['工具A', '工具B'],
    researchEvidenceNodeIds: refs,
  })
  const root = makeNode({ purpose: 'material' })
  const final = makeNode({ depends: [2] })
  it('Q01 / Q09 仅非空显式来源启用，直接、间接依赖与工具材料可用，普通和历史选择保持原样', () => {
    for (const refs of [undefined, null, []]) {
      const raw = makePlan([root, choose(refs), final])
      expect(normalize(raw).nodes[1]?.researchEvidenceNodeIds).toBeUndefined()
      expect(normalize(raw, undefined, { origin: 'legacy_event' }).nodes[1]?.researchEvidenceNodeIds).toBeUndefined()
    }
    const positive = normalize(makePlan([
      makeNode({ purpose: 'material', capability: 'tool.count' }),
      makeNode({ purpose: 'material', depends: [1] }),
      { ...choose(['n1', 'n2', 'n1']), depends: [2], requireUserDecision: true },
      makeNode({ depends: [3] }),
    ]), ['ai.compose', 'human.choose', 'tool.count'])
    expect(positive.nodes[2]).toMatchObject({ kind: 'decision', requireUserDecision: true, researchEvidenceNodeIds: ['n1', 'n2'] })
    for (const invalid of [['n2'], ['n3'], ['other:n1'], ['n00'], ['n01'], ['n1 '], [''], [1], 'n1']) {
      expect(() => normalize(makePlan([root, choose(invalid), final]))).toThrow('BAD_RESEARCH_SOURCE')
    }
    expect(() => normalize(makePlan([makeNode(), choose(['n1']), final]))).toThrow('BAD_RESEARCH_SOURCE')
    expect(() => normalize(makePlan([root, { ...choose(['n1']), choices: [] }, final]))).toThrow('BAD_RESEARCH_SOURCE')
    expect(() => normalize(makePlan([root, makeNode({ depends: [1], researchEvidenceNodeIds: ['n1'] })]))).toThrow('BAD_RESEARCH_SOURCE')
    expect(() => normalize(makePlan([root, root, choose(['n2']), makeNode({ depends: [2, 3] })]))).toThrow('BAD_RESEARCH_SOURCE')
  })

  it('P03 / Q01 补齐超时后原样保存关联，重试修复、确认、重开与映射均保留，拒绝改指成品', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'refs-'))
    const file = join(dir, 'test.db')
    const raw = makePlan([root, choose(['n1']), { ...final, purpose: undefined }])
    const model = vi.fn<Model>().mockResolvedValueOnce(response(raw)).mockRejectedValueOnce(Error('TIMEOUT'))
      .mockResolvedValueOnce(response({ ...repair().value as object, patches: [{ nodeIndex: 3, purpose: 'deliverable' }] }))
    let p = planner(model, [], { file })
    try {
      const first = await p.plan('【模拟】修复保留关联')
      expect(first.validation.status).toBe('unavailable')
      expect(first.nodes[1]?.researchEvidenceNodeIds).toEqual(['n1'])
      const repaired = await p.retryValidation({ requestId: 'fix', revision: 1 })
      expect(repaired.validation.status).toBe('repaired')
      const changed = structuredClone(repaired)
      changed.nodes[1]!.researchEvidenceNodeIds = ['n3']
      expect(() => p.confirm(changed)).toThrow('BAD_RESEARCH_SOURCE')
      expect(() => toProgress(changed)).toThrow('BAD_RESEARCH_SOURCE')
      p.confirm(repaired)
      p.close()
      p = planner(model, [], { file })
      expect(toProgress(p.current().draft!).nodes[1]?.researchEvidenceNodeIds).toEqual(['n1'])
      expect(p.counts()).toMatchObject({ planningCalls: 3, executionCount: 0 })
    } finally {
      p.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Q04 仅解析结构化选项、优先级与逐条出处，丢弃模型自报核实和授权，拒绝缺字段与身份不匹配', () => {
    const data = {
      options: [{ id: 'A', label: '工具A' }, { id: 'B', label: '工具B' }],
      priorities: [{ id: 'cost', label: '费用', description: '低优先' }],
      evidence: [{ id: 'e1', optionId: 'A', source: 'quote-A', summary: '工具A 收费 100元', verified: true, appliesToPlan: true }],
      approval: true, allowPurchase: true, planId: 'other-plan',
    }
    expect(parseResearchMaterial(JSON.stringify(data))).toEqual({
      options: data.options, priorities: data.priorities,
      evidence: [{ id: 'e1', optionId: 'A', source: 'quote-A', summary: '工具A 收费 100元' }],
    })
    for (const bad of [undefined, null, 1, 'invalid', [], { ...data, priorities: undefined },
      { ...data, options: [data.options[0], data.options[0]] },
      { ...data, evidence: [data.evidence[0], data.evidence[0]] },
      { ...data, evidence: [{ ...data.evidence[0], optionId: 'C' }] },
      { ...data, evidence: [{ ...data.evidence[0], source: '' }] },
      { ...data, evidence: [{ ...data.evidence[0], value: {} }] },
    ]) expect(() => parseResearchMaterial(JSON.stringify(bad))).toThrow('BAD_RESEARCH_MATERIAL')
  })

  it('3-R1 / 11-R3 独立自动推荐只写一次，拒绝过期版本、覆盖纠正或重放启动许可', () => {
    const p = planner(vi.fn<Model>())
    const auto = { planId: 'p', nodeId: 'pick', questionVersion: 2, evidenceVersion: 'ev2', recommendedOptionId: 'A' }
    const claim = { nodeId: 'pick', conclusionRunId: 'run-1', requiredSharedNodeIds: [], completedNodeIds: [], requestId: 'start' }
    try {
      p.recordAutoResolution(auto)
      expect(() => p.recordAutoResolution({ ...auto, evidenceVersion: 'ev3' })).toThrow('STALE_QUESTION_VERSION')
      expect(() => p.recordAutoResolution({ ...auto, questionVersion: 3 })).toThrow('STALE_EVIDENCE_VERSION')
      expect(() => p.claimConclusionStart({ ...claim, questionVersion: 1 })).toThrow('STALE_QUESTION_VERSION')
      expect(() => p.claimConclusionStart({ ...claim, evidenceVersion: 'ev1' })).toThrow('STALE_EVIDENCE_VERSION')
      expect(p.claimConclusionStart(claim).started).toBe(true)
      expect(p.claimConclusionStart(claim)).toMatchObject({ started: false, alreadyStarted: true, conclusionRunId: 'run-1' })
      p.correctDecision({ nodeId: 'pick', statement: '改选工具B', questionVersion: 2, evidenceVersion: 'ev2' })
      expect(() => p.recordAutoResolution({ ...auto, questionVersion: 3, evidenceVersion: 'ev3' })).toThrow('QUESTION_ALREADY_ANSWERED')
      expect(p.claimConclusionStart(claim).started).toBe(false)
      expect(p.claimConclusionStart({ ...claim, requestId: 'restart', conclusionRunId: 'run-2' }).started).toBe(true)
      expect(p.questionHistory('pick').filter(h => h.event === 'conclusion_started').map(h => h.questionVersion)).toEqual([2, 2])
    } finally {
      p.close()
    }
  })

  it('9-R2 兼容旧库隐含 revision 的校验回执，新请求显式换版本一律冲突', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'request-r1-'))
    const file = join(dir, 'request.db')
    const model = vi.fn<Model>().mockResolvedValue(response(makePlan([makeNode()])))
    const p = planner(model, [], { file })
    try {
      const d1 = await p.plan('【模拟】旧校验回执')
      const d2 = await p.revise('【模拟】第二版')
      const db = new DatabaseSync(file)
      db.prepare('INSERT INTO requests(id,op,hash,result) VALUES(?,?,?,?)').run('old', 'retryValidation',
        createHash('sha256').update(JSON.stringify({ revision: 1 })).digest('hex'), JSON.stringify(d1))
      db.close()
      expect(await p.retryValidation({ requestId: 'old' })).toEqual(d1)
      await expect(p.retryValidation({ requestId: 'old', revision: 2 })).rejects.toThrow('REQUEST_COLLISION')
      expect(p.current().draft).toEqual(d2)
      expect(p.counts().planningCalls).toBe(2)
    } finally {
      p.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// 2026-12-24 主脑裁决：与定稿第 P04 条冲突。显式仅保留引用时不能重新带入未核实的原件。
it.skip('1-R1 / 12-P1 旧断言仅凭文件名和 ID 恢复正文', async () => {
  const p = planner(async () => response(makePlan([makeNode()])))
  try {
    const uploaded = { name: '【模拟】报价', id: 'quote-A', content: 'RAW_QUOTE_FOR_REVISION', source: 'local' }
    await p.plan('【模拟】材料来源', { materials: [uploaded] })
    const revised = await p.revise('【模拟】改动标题', { materials: [{ name: uploaded.name, id: uploaded.id }] })
    expect(revised.materials[0]).toMatchObject({ ...uploaded, verified: false })
  } finally { p.close() }
})

it('1-R1 / 12-P1 改标题省略材料保留正文，显式未核实引用不借旧正文，清空后无回填，拒绝错摘要提升', async () => {
  const model = vi.fn<Model>().mockResolvedValue(response(makePlan([makeNode()])))
  const p = planner(model)
  try {
    const uploaded = { name: '【模拟】报价', id: 'quote-A', content: 'RAW_QUOTE_FOR_REVISION', source: 'local' }
    await p.plan('【模拟】材料来源', { materials: [uploaded] })
    expect((await p.revise('【模拟】只改标题')).materials).toEqual([uploaded])
    const revised = await p.revise('【模拟】改动标题', { materials: [{ name: uploaded.name, id: uploaded.id }] })
    expect(revised.materials).toEqual([{ id: uploaded.id, name: uploaded.name, verified: false }])
    expect(JSON.stringify(toProgress(revised))).not.toContain(uploaded.content)
    const cleared = await p.revise('【模拟】清空资料', { materials: [] })
    expect(cleared.materials).toEqual([])
    expect((await p.revise('【模拟】保持空列表')).materials).toEqual([])
    expect(JSON.stringify(model.mock.calls)).not.toContain(uploaded.content)
  } finally {
    p.close()
  }
  const replan = planner(model)
  try {
    const badDigest = { id: 'a', name: '【模拟】错误摘要', verified: true, sha256: '1'.repeat(64), content: 'not-the-same' }
    const draft = await replan.plan('【模拟】核实旧材料', { fromSummary: { planId: 'legacy', materials: [badDigest] } })
    expect(draft.materials).toEqual([])
    expect(draft.fromSummary?.materials).toEqual([])
  } finally {
    replan.close()
  }
})

it('P03 / 9-R1 校验在途时编辑抢先提交，新版不被旧同号重试覆盖，失败后重试不复用异常', async () => {
  const gate = deferred()
  const entered = deferred()
  const model = vi.fn<Model>()
    .mockRejectedValueOnce(Error('TIMEOUT'))
    .mockResolvedValueOnce(response(makePlan([makeNode({ purpose: undefined })])))
    .mockRejectedValueOnce(Error('TIMEOUT'))
    .mockImplementationOnce(async () => { entered.resolve(); await gate.promise; return repair() })
    .mockResolvedValueOnce(response(makePlan([makeNode({ title: '【模拟】第二版' })])))
  const p = planner(model)
  try {
    const requestId = 'new'
    await expect(p.plan('【模拟】在途重试', { requestId })).rejects.toThrow('TIMEOUT')
    const first = await p.plan('【模拟】在途重试', { requestId })
    const retry = { requestId: 'manual', revision: first.revision }
    const pending = p.retryValidation(retry)
    await entered.promise
    const duplicate = p.retryValidation(retry)
    const revised = await p.revise('【模拟】抢先改稿', { requestId: 'edit' })
    const results = Promise.allSettled([pending, duplicate])
    gate.resolve()
    for (const result of await results) {
      expect(result).toMatchObject({ status: 'rejected', reason: { message: 'STALE_DRAFT' } })
    }
    await expect(p.retryValidation(retry)).rejects.toThrow('STALE_DRAFT')
    expect(p.current().draft).toEqual(revised)
    expect(p.counts()).toMatchObject({ planningCalls: 5, repairCalls: 2, failedCalls: 2, executionCount: 0 })
  } finally {
    gate.resolve()
    p.close()
  }
})
