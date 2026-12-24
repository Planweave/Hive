import { legacyCore2,oldChoiceTitle,rejectOrdinaryResearch } from './fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fixture, meta, decision, mock, v1Node, node, sign, retryMeta } from './fixture.mjs'
import { interrupted } from './r4/scenarios.mjs'
import { verifyReconciliationProof } from '../../../dist/connect/app/daemon/reconciliation.js'

const EVIDENCE_DIR = 'dist/v1-evidence'
mkdirSync(EVIDENCE_DIR, { recursive: true })
const saveEvidence = (name, data) =>
  writeFileSync(join(EVIDENCE_DIR, name + '.json'), JSON.stringify(data, null, 2) + '\n')

// Build native hive-planner EvidenceBundle for evaluateJudgment()
function plannerEvidenceBundle({
  planId,
  nodeId,
  evidenceVersion = 'ev-1',
  aFee = 100,
  aDays = 1,
  bFee = 300,
  bDays = 0,
  requireUserDecision = false,
  previousQuestion = undefined,
} = {}) {
  return {
    planId,
    nodeId,
    evidenceVersion,
    goal: '【模拟】调研三款收款工具，帮我决定用哪款，给我一页建议',
    options: [
      { id: 'A', label: '工具 A', summary: `月费 ${aFee} 元，T+${aDays}` },
      { id: 'B', label: '工具 B', summary: `月费 ${bFee} 元，T+${bDays}` },
    ],
    priorities: [
      { id: 'cost', label: '费用优先', description: '月费更低优先' },
      { id: 'speed', label: '到账速度优先', description: '到账更快优先' },
    ],
    hardConstraints: [],
    knownPreferences: [],
    evidence: [
      { id: 'e1', verified: true, appliesToPlan: true, source: '【模拟】工具A报价单', optionId: 'A', metric: '月费', value: aFee, summary: `工具 A 月费 ${aFee} 元，T+${aDays}` },
      { id: 'e2', verified: true, appliesToPlan: true, source: '【模拟】工具B报价单', optionId: 'B', metric: '月费', value: bFee, summary: `工具 B 月费 ${bFee} 元，T+${bDays}` },
    ],
    requireUserDecision,
    ...(previousQuestion ? { previousQuestion } : {}),
  }
}

// Build native hive-planner raw judgment response matching judgmentSchema
function mockJudgmentValue({
  kind,
  recommendedOptionId = null,
  recommendedLabel = null,
  costTop = 'A',
  speedTop = 'B',
  prompt = 'A 每月省 200 元，B 早一天到账。你更看重哪一项？',
  reason = '存在费用与到账速度取舍',
  gap = null,
  conflict = null,
} = {}) {
  return {
    kind,
    evidenceComparable: !gap && !conflict,
    recommendedOptionId,
    recommendedLabel,
    conditionalConclusion: null,
    usedHardConstraints: [],
    usedPreferences: [],
    preferenceComparisons: [
      {
        priorityId: 'cost',
        priorityLabel: '费用优先',
        topOptionId: costTop,
        ranking: costTop === 'A' ? ['A', 'B'] : ['B', 'A'],
        reason: `费用优先推荐 ${costTop}`,
      },
      {
        priorityId: 'speed',
        priorityLabel: '到账速度优先',
        topOptionId: speedTop,
        ranking: speedTop === 'A' ? ['A', 'B'] : ['B', 'A'],
        reason: `速度优先推荐 ${speedTop}`,
      },
    ],
    missingEvidence: gap ? [gap] : [],
    conflicts: conflict ? [conflict] : [],
    basis: {
      summary: reason,
      columns: ['工具', '月费', '到账时间'],
      rows: [
        ['工具 A', '100 元', speedTop === 'A' ? 'T+0' : 'T+1'],
        ['工具 B', '300 元', 'T+0'],
      ],
      sourceIds: ['e1', 'e2'],
      gap,
      conflict,
    },
    tradeoffQuestion:
      kind === 'ask_preference'
        ? {
            prompt,
            recommendation: '如果晚一天不影响周转，建议选 A',
            hint: '仅记录本次计划内有效的偏好',
            allowFreeReply: true,
            allowCorrection: true,
            options: [
              { id: 'A', label: '工具 A（每月省 200 元）', note: '每月省 200 元', tradeoff: '省 200 元，次日到账' },
              { id: 'B', label: '工具 B（提前一天到账）', note: '提前一天到账', tradeoff: '当天到账，多付 200 元' },
            ],
          }
        : null,
    withdrawalReason: kind === 'withdraw_question' ? reason : null,
    nodeAssessments: [],
    estimatedConclusionMinutes: 3,
    etaDisplay: kind === 'ask_preference' ? '待选择后更新' : '约 3 分钟',
  }
}

// ============================================================================
// U01–U06: 多计划独立存储、空白新建不继承、草稿恢复、一句话改稿、确认原位一次启动
// ============================================================================

test('U01/U02/U03/U05/U06 多计划独立存储、空白新建不继承、草稿恢复与一次启动', async (t) => {
  let composeCalls = 0
  const model = mock(
    [
      v1Node('核对报价', [], '探索', null, 'material'),
      v1Node('选型建议', [1], '交付', null, 'deliverable'),
    ],
    async () => {
      composeCalls++
      return { text: '【模拟】建议正文 #' + composeCalls }
    },
  )
  const f = await fixture(model)
  t.after(() => f.close())

  // U02: 空白输入拒绝创建；禁止客户端伪造 origin/ruleVersion
  await assert.rejects(f.ui.plan('   ', meta()), /请填写简短的模拟目标/)
  assert.deepEqual(await f.ui.drafts(), [])
  assert.deepEqual(await f.ui.list(), [])
  await assert.rejects(
    f.ui.plan('【模拟】伪造来源', { ...meta(), origin: 'history' }),
    /FORBIDDEN_SOURCE/,
  )
  await assert.rejects(
    f.ui.plan('【模拟】伪造版本', { ...meta(), ruleVersion: 'legacy-r2' }),
    /FORBIDDEN_SOURCE/,
  )

  // U01/U02: 原生 Draft.validation & deliverables & materials
  const d1 = await f.ui.plan('【模拟】收款工具调研', {
    ...meta(),
    materials: [{ id: 'm1', name: '报价汇总_模拟.xlsx', size: '42 KB', kind: '表格', source: 'local_mock' }],
    startAt: '2026-12-22',
    endAt: '2026-12-25',
    deadline: '2026-12-26',
  })
  assert.equal(d1.origin, 'new')
  assert.equal(d1.ruleVersion, 'hive-v1')
  assert.equal(d1.fromPlanId, undefined)
  assert.equal(d1.planningCalls, 1)
  assert.equal(d1.executionCount, 0)
  assert.equal(d1.deliverables.length, 1)
  assert.equal(d1.materials.length, 1)
  assert.equal(d1.validation.canConfirm, true)

  // U05: 确认锁定清单/授权/预算，同 requestId 重复确认幂等返回原回执
  const confirmMeta = meta()
  const a1 = await f.ui.confirm(d1, confirmMeta)
  assert.equal(a1.ruleVersion, 'hive-v1')
  assert.equal(a1.deliverables.length, 1)
  assert.deepEqual(await f.ui.confirm(d1, confirmMeta), a1)
  await assert.rejects(f.ui.confirm(d1, meta()), /STALE_DRAFT/)

  // U02/U03: 从计划内新建独立草稿不继承 d1 材料/授权，重启后 drafts() 完整恢复
  const d2 = await f.ui.plan('【模拟】读书会筹备', meta())
  assert.notEqual(d2.id, d1.id)
  assert.equal(d2.origin, 'new')
  assert.deepEqual(d2.materials, [])
  assert.equal(d2.fromPlanId, undefined)

  const p1Ready = await f.wait((p) => p.cards.some((c) => c.kind === 'signoff'))
  assert.equal(composeCalls, 2)
  assert.equal(p1Ready.confirmation.draftId, d1.id)
  assert.equal(p1Ready.confirmation.draftRevision, 1)

  const dir = f.dir
  f.close()
  const reopened = await fixture(model, f.ui.source, dir)
  t.after(() => reopened.close())
  assert.deepEqual(await reopened.ui.drafts(), [d2])
  const listAfterRestart = await reopened.ui.list()
  assert.equal(listAfterRestart.length, 1)
  assert.equal(listAfterRestart[0].id, p1Ready.id)
  assert.equal(listAfterRestart[0].origin, 'new')
  assert.equal(listAfterRestart[0].ruleVersion, 'hive-v1')
  assert.equal(listAfterRestart[0].executionCount, 2)

  await reopened.ui.confirm(d2, meta())
  const twoPlans = await reopened.ui.list()
  assert.equal(twoPlans.length, 2)
  assert.notEqual(
    reopened.service.store.latest(d1.id).key,
    reopened.service.store.latest(d2.id).key,
  )
  saveEvidence('u01-u06-multiplan', { d1, d2, a1, planCount: twoPlans.length })
})

test('U04/P04 一句话修改同步更新 deliverables，复制重拟保留原目标/材料/待复核决定且旧批准失效', async (t) => {
  let step = 0
  const model = async (_prompt, schema) => {
    if (schema.properties.nodes) {
      step++
      const nodes =
        step === 1
          ? [
              v1Node('调研场地', [], '探索', null, 'material'),
              v1Node('执行清单', [1], '交付', null, 'deliverable'),
            ]
          : [
              v1Node('调研场地', [], '探索', null, 'material'),
              v1Node('预算审批', [1], '反馈', ['批准', '调整'], 'none'),
              v1Node('预算表', [2], '交付', null, 'deliverable'),
              v1Node('执行清单', [2, 3], '交付', null, 'deliverable'),
            ]
      return {
        model: 'mock',
        session: null,
        cost: null,
        usage: null,
        value: {
          name: step === 1 ? '【模拟】40人交流会筹备' : '【模拟】40人交流会5天筹备',
          goal: '【模拟】筹备一场 40 人交流会',
          minutes: step === 1 ? 15 : 25,
          success: step === 1 ? '交付执行清单' : '交付预算表和执行清单',
          mode: 'delivery',
          limitation: '',
          nodes,
        },
      }
    }
    return { model: 'mock', session: null, cost: null, usage: null, value: { text: '【模拟】正文' } }
  }
  const f = await fixture(model)
  t.after(() => f.close())

  const v1 = await f.ui.plan('【模拟】筹备一场 40 人交流会', meta())
  assert.equal(v1.deliverables.length, 1)
  assert.equal(v1.executionCount, 0)
  const v2 = await f.ui.revise('改成 5 天，增加预算审批步骤，交付预算表和执行清单', {
    planId: v1.id,
    ...meta(v1.revision),
  })
  assert.equal(v2.revision, 2)
  assert.equal(v2.origin, 'revise')
  assert.equal(v2.executionCount, 0)
  assert.deepEqual(
    v2.deliverables.map((d) => d.title),
    ['预算表', '执行清单'],
  )
  await assert.rejects(f.ui.confirm(v1, meta()), /STALE_DRAFT/)
  await f.ui.confirm(v2, meta())
  const waiting = await f.wait((p) => p.cards.some((c) => c.kind === 'decision'))
  await f.ui.decide(waiting.id, decision(waiting.cards[0], true, '批准'), meta(waiting.revision))
  const afterDecision = await f.wait((p) => p.cards.some((c) => c.kind === 'signoff'))

  // P04: 显式复制重拟（基于原生 copyReplanSeed + planner.plan）
  const replanned = await f.ui.plan('【模拟】重新规划交流会并增加嘉宾手册', {
    ...meta(),
    fromPlanId: afterDecision.id,
    fromRevision: afterDecision.revision,
  })
  assert.notEqual(replanned.id, afterDecision.id)
  assert.equal(replanned.origin, 'replan')
  assert.equal(replanned.ruleVersion, 'hive-v1')
  assert.equal(replanned.fromPlanId, afterDecision.id)
  assert.equal(replanned.fromSummary.inheritedApproval, false)
  assert.equal(replanned.fromSummary.priorDecisions.length, 1)
  assert.equal(replanned.fromSummary.priorDecisions[0].answer, '批准')
  assert.equal(replanned.fromSummary.priorDecisions[0].status, 'needs_review')
  assert.equal(replanned.executionCount, 0)
  assert.equal((await f.ui.list()).length, 1)
  saveEvidence('u04-p04-replan', { v1, v2, replanned })
})

// ============================================================================
// P01–P03: 原生规划器校验/单次补齐/防篡改/歧义澄清/超时保留/迟到旧响应防覆盖
// ============================================================================

test('P01 原生规划器全部漏填与部分漏填每版最多补齐一次且禁止篡改显式用途', async (t) => {
  // 子例 1: 全部漏填，原生 repairSchema 补齐 1 次 -> 通过校验，执行次数 0
  let repairCalls = 0
  const modelAllOmitted = async (_prompt, schema) => {
    if (schema.properties.patches) {
      repairCalls++
      return {
        model: 'mock',
        session: null,
        cost: null,
        usage: null,
        value: {
          ambiguous: false,
          question: '',
          choices: [],
          patches: [
            { nodeIndex: 1, purpose: 'material' },
            { nodeIndex: 2, purpose: 'deliverable' },
          ],
          suggestions: [],
          reason: '补齐素材与最终成品用途',
        },
      }
    }
    return {
      model: 'mock',
      session: null,
      cost: null,
      usage: null,
      value: {
        name: '【模拟】全漏用途计划',
        goal: '【模拟】调研收款工具',
        minutes: 10,
        success: '一页建议',
        mode: 'delivery',
        limitation: '',
        nodes: [node('整理对比表', [], '探索'), node('写建议', [1], '交付')],
      },
    }
  }
  const f1 = await fixture(modelAllOmitted)
  t.after(() => f1.close())
  const d1 = await f1.ui.plan('【模拟】全漏用途测试', meta())
  assert.equal(repairCalls, 1)
  assert.equal(d1.planningCalls, 2)
  assert.equal(d1.executionCount, 0)
  assert.equal(d1.validation.status, 'repaired')
  assert.equal(d1.validation.repairCount, 1)
  assert.equal(d1.validation.canConfirm, true)
  assert.deepEqual(
    d1.deliverables.map((x) => x.nodeId),
    ['n2'],
  )

  // 子例 2: 部分漏填，补齐试图篡改已有显式 material -> 原生规划器拒绝并禁止确认
  const modelMutatingRepair = async (_prompt, schema) => {
    if (schema.properties.patches) {
      return {
        model: 'mock',
        session: null,
        cost: null,
        usage: null,
        value: {
          ambiguous: false,
          question: '',
          choices: [],
          patches: [
            { nodeIndex: 1, purpose: 'deliverable' }, // 篡改原显式 material
            { nodeIndex: 2, purpose: 'deliverable' },
          ],
          suggestions: [],
          reason: '错误篡改',
        },
      }
    }
    return {
      model: 'mock',
      session: null,
      cost: null,
      usage: null,
      value: {
        name: '【模拟】部分漏填防篡改',
        goal: '【模拟】防篡改',
        minutes: 10,
        success: '一页建议',
        mode: 'delivery',
        limitation: '',
        nodes: [
          { ...node('整理对比表', [], '探索'), purpose: 'material' },
          node('写建议', [1], '交付'),
        ],
      },
    }
  }
  const f2 = await fixture(modelMutatingRepair)
  t.after(() => f2.close())
  const d2 = await f2.ui.plan('【模拟】部分漏填测试', meta())
  assert.equal(d2.validation.canConfirm, false)
  assert.equal(d2.validation.repairCount, 1)
  assert.equal(d2.executionCount, 0)
  await assert.rejects(f2.ui.confirm(d2, meta()), /VALIDATION_REQUIRED/)
  saveEvidence('p01-repair', { d1, d2 })
})

test('P02 补齐后仍有两种交付解释：只问交付选择，回答前零执行，重开保留内容', async (t) => {
  let revised = false
  const model = async (_prompt, schema) => {
    if (schema.properties.patches) {
      return {
        model: 'mock',
        session: null,
        cost: null,
        usage: null,
        value: {
          ambiguous: true,
          question: '本次最终需要签收交付哪些文件？',
          choices: ['仅交付一页选型建议', '同时交付选型建议与三款工具对比表'],
          patches: [],
          suggestions: [],
          reason: '对比表是否作为交付物存在两种解释',
        },
      }
    }
    if (schema.properties.nodes) {
      return {
        model: 'mock',
        session: null,
        cost: null,
        usage: null,
        value: {
          name: '【模拟】收款工具调研',
          goal: '【模拟】调研收款工具',
          minutes: 15,
          success: revised ? '交付两件成品' : '交付建议',
          mode: 'delivery',
          limitation: '',
          nodes: revised
            ? [
                v1Node('对比表', [], '交付', null, 'deliverable'),
                v1Node('选型建议', [1], '交付', null, 'deliverable'),
              ]
            : [node('对比表', [], '探索'), node('选型建议', [1], '交付')],
        },
      }
    }
    return { model: 'mock', session: null, cost: null, usage: null, value: { text: '【模拟】交付内容' } }
  }
  const f = await fixture(model)
  const d1 = await f.ui.plan('【模拟】调研三款收款工具', {
    ...meta(),
    materials: [{ name: '报价汇总_模拟.xlsx', size: '42 KB' }],
  })
  assert.equal(d1.validation.status, 'needs_clarification')
  assert.equal(d1.validation.canConfirm, false)
  assert.equal(d1.validation.repairCount, 1)
  assert.equal(d1.validation.choices.length, 2)
  assert.equal(d1.executionCount, 0)
  await assert.rejects(f.ui.confirm(d1, meta()), /VALIDATION_REQUIRED/)

  const dir = f.dir
  f.close()
  const reopened = await fixture(model, f.ui.source, dir)
  t.after(() => reopened.close())
  const restored = (await reopened.ui.drafts())[0]
  assert.deepEqual(restored, d1)
  assert.equal(restored.materials.length, 1)

  revised = true
  const d2 = await reopened.ui.revise('同时交付选型建议与三款工具对比表', {
    planId: restored.id,
    ...meta(restored.revision),
  })
  assert.equal(d2.revision, 2)
  assert.equal(d2.validation.canConfirm, true)
  assert.equal(d2.deliverables.length, 2)
  const approval = await reopened.ui.confirm(d2, meta())
  assert.equal(approval.planId, d2.id)
  saveEvidence('p02-clarification', { d1, d2, approval })
})

test('P03 超时保留原草稿、迟到旧响应不覆盖新稿、重复确认只创建一次', async (t) => {
  let callIndex = 0
  const slowLatch = Promise.withResolvers()
  const model = async (_prompt, schema) => {
    if (schema.properties.nodes) {
      callIndex++
      if (callIndex === 1) {
        return {
          model: 'mock',
          session: null,
          cost: null,
          usage: null,
          value: {
            name: '【模拟】原版计划',
            goal: '【模拟】写方案',
            minutes: 10,
            success: '一页方案',
            mode: 'delivery',
            limitation: '',
            nodes: [v1Node('初稿', [], '交付', null, 'deliverable')],
          },
        }
      }
      if (callIndex === 2) {
        await new Promise((r) => setTimeout(r, 120))
        return { model: 'mock', session: null, cost: null, usage: null, value: {} }
      }
      if (callIndex === 3) return slowLatch.promise
      return {
        model: 'mock',
        session: null,
        cost: null,
        usage: null,
        value: {
          name: '【模拟】最新改口版',
          goal: '【模拟】写方案',
          minutes: 15,
          success: '最新两件成品',
          mode: 'delivery',
          limitation: '',
          nodes: [
            v1Node('新预算表', [], '交付', null, 'deliverable'),
            v1Node('新执行单', [1], '交付', null, 'deliverable'),
          ],
        },
      }
    }
    return { model: 'mock', session: null, cost: null, usage: null, value: { text: '【模拟】正文' } }
  }
  const f = await fixture(model, undefined, undefined, { planningTimeoutMs: 60 })
  const d1 = await f.ui.plan('【模拟】写方案', meta())
  await assert.rejects(
    f.ui.revise('触发超时', { planId: d1.id, ...meta(d1.revision) }),
    /计划已保留，暂时没能核对交付内容/,
  )
  assert.deepEqual(await f.ui.drafts(), [d1])
  const dir = f.dir
  f.close()

  const f2 = await fixture(model, f.ui.source, dir, { planningTimeoutMs: 5000 })
  t.after(() => f2.close())
  const slowRevise = f2.ui.revise('旧修改意见', { planId: d1.id, ...meta(d1.revision) })
  const fastRevise = await f2.ui.revise('最新改口意见', { planId: d1.id, ...meta(d1.revision) })
  assert.equal(fastRevise.revision, 2)
  assert.equal(fastRevise.name, '【模拟】最新改口版')

  slowLatch.resolve({
    model: 'mock',
    session: null,
    cost: null,
    usage: null,
    value: {
      name: '【模拟】迟到旧版',
      goal: '【模拟】写方案',
      minutes: 10,
      success: '旧成品',
      mode: 'delivery',
      limitation: '',
      nodes: [v1Node('旧稿', [], '交付', null, 'deliverable')],
    },
  })
  await assert.rejects(slowRevise, /STALE_DRAFT/)
  assert.equal((await f2.ui.drafts())[0].name, '【模拟】最新改口版')

  const cm = meta()
  const r1 = await f2.ui.confirm(fastRevise, cm)
  assert.deepEqual(await f2.ui.confirm(fastRevise, cm), r1)
  assert.equal((await f2.ui.list()).length, 1)
  saveEvidence('p03-timeout-stale-confirm', { d1, fastRevise, r1 })
})

// ============================================================================
// Q01–Q10: 真实 HTTP 流程串联原生 evaluateJudgment -> updateEvidence -> decide(questionVersion/evidenceVersion) -> withdrawDecision
//          唯一持久化真相 = Progress (events.db)
// ============================================================================

test(oldChoiceTitle('Q02/Q05/Q06/Q07/Q08/Q10 实际 HTTP 串联原生 evaluateJudgment、updateEvidence、withdrawDecision 与唯一真相校验'), async (t) => {
  // === 场景 1: Q02/Q06/Q07-shared-first + Q08 系统撤回 + Q10 顺序 B (撤回先落盘，旧 HTTP 回答报 409 QUESTION_WITHDRAWN) ===
  let nextJudgment = mockJudgmentValue({ kind: 'ask_preference', costTop: 'A', speedTop: 'B' })
  const executed = []
  const model = async (prompt, schema) => {
    if (schema.properties.nodes) {
      return {
        model: 'mock',
        session: null,
        cost: null,
        usage: null,
        value: {
          name: '【模拟】收款工具调研',
          goal: '【模拟】调研三款收款工具',
          minutes: 20,
          success: '交付一页选型建议',
          mode: 'delivery',
          limitation: '',
          nodes: [
            { ...v1Node('核对共用报价出处', [], '探索', null, 'material'), reusable: true }, // n1: 共用材料，等待期并行
            v1Node('确定推荐', [], '反馈', ['每月省 200 元', '提前一天到账'], 'none'), // n2: 决策点
            v1Node('撰写一页建议', [1, 2], '交付', null, 'deliverable'), // n3: 依赖 n1 & n2
          ],
        },
      }
    }
    if (schema.properties.preferenceComparisons) {
      return { model: 'mock', session: null, cost: null, usage: null, value: nextJudgment }
    }
    const { instruction } = JSON.parse(prompt.split('\n').at(-1))
    executed.push(instruction)
    return { model: 'mock', session: null, cost: null, usage: null, value: { text: '【模拟】' + instruction } }
  }

  const f = await fixture(model)
  t.after(() => f.close())
  const draft = await f.ui.plan('【模拟】收款工具调研', meta())
  await f.ui.confirm(draft, meta())

  // 等待共用材料 n1 在决策待答期间并行完成，结论 n3 仍暂停 (Q06 / Q07)
  const w1 = await f.wait((p) => p.nodes[0].phase === 'done' && p.cards.some((c) => c.kind === 'decision'))
  assert.equal(w1.nodes[2].runs.length, 0)

  // 原生 evaluateJudgment -> Progress updateEvidence，挂接第 1 版有版本决策证据
  if(!legacyCore2) return rejectOrdinaryResearch(f,w1.id,'n2',()=>f.service.evaluateJudgment(
    w1.id,'n2',plannerEvidenceBundle({planId:w1.id,nodeId:'n2',evidenceVersion:'ev-1'})))
  const j1 = await f.service.evaluateJudgment(
    w1.id,
    'n2',
    plannerEvidenceBundle({ planId: w1.id, nodeId: 'n2', evidenceVersion: 'ev-1' }),
  )
  assert.equal(j1.action, 'updated')
  const card1 = j1.view.cards.find((c) => c.kind === 'decision')
  assert.equal(card1.decision.questionVersion, 1)
  assert.equal(card1.decision.evidenceVersion, 'ev-1')

  // HTTP 校验：缺 questionVersion/evidenceVersion 报 DECISION_VERSION_REQUIRED；错版本报 STALE_QUESTION_VERSION / STALE_EVIDENCE_VERSION
  await assert.rejects(
    f.ui.decide(w1.id, decision(card1, true, '每月省 200 元'), meta(j1.view.revision)),
    /DECISION_VERSION_REQUIRED/,
  )
  await assert.rejects(
    f.ui.decide(w1.id, decision(card1, true, '每月省 200 元'), {
      ...meta(j1.view.revision),
      questionVersion: 99,
      evidenceVersion: 'ev-1',
    }),
    /STALE_QUESTION_VERSION/,
  )
  await assert.rejects(
    f.ui.decide(w1.id, decision(card1, true, '每月省 200 元'), {
      ...meta(j1.view.revision),
      questionVersion: 1,
      evidenceVersion: 'ev-old',
    }),
    /STALE_EVIDENCE_VERSION/,
  )

  // Q08: 新证据表明 A 也能当天到账 -> 原生 evaluateJudgment 返回 withdraw_question -> Progress system/withdrawDecision
  nextJudgment = mockJudgmentValue({
    kind: 'withdraw_question',
    recommendedOptionId: 'A',
    recommendedLabel: '工具 A',
    costTop: 'A',
    speedTop: 'A',
    reason: '已核实工具 A 也能当天到账且每月省 200 元，取舍消失',
  })
  const j2 = await f.service.evaluateJudgment(
    w1.id,
    'n2',
    plannerEvidenceBundle({
      planId: w1.id,
      nodeId: 'n2',
      evidenceVersion: 'ev-2',
      aFee: 100,
      aDays: 0,
      bFee: 300,
      bDays: 0,
      previousQuestion: {
        questionVersion: 1,
        evidenceVersion: 'ev-1',
        prompt: card1.decision.prompt,
        status: 'open',
      },
    }),
  )
  assert.equal(j2.action, 'withdrawn')
  assert.equal(j2.view.withdrawals.length, 1)
  assert.equal(j2.view.withdrawals[0].actor, 'system')
  assert.equal(j2.view.preferences ?? 0, 0) // 绝不记为用户偏好！
  assert.equal(j2.view.cards.filter((c) => c.kind === 'decision').length, 0)

  // Q10 顺序 B: 旧页面迟到通过真实 HTTP 提交旧卡片回答 -> 409 QUESTION_WITHDRAWN 且带完整 withdrawal
  const staleRes = await fetch(f.url + '/api/decide', {
    method: 'POST',
    headers: f.headers,
    body: JSON.stringify({
      planId: w1.id,
      request: decision(card1, true, '提前一天到账'),
      meta: {
        ...meta(j1.view.revision),
        questionVersion: 1,
        evidenceVersion: 'ev-1',
      },
    }),
  })
  assert.equal(staleRes.status, 409)
  const staleJson = await staleRes.json()
  assert.equal(staleJson.error, 'QUESTION_WITHDRAWN')
  assert.equal(staleJson.withdrawal.actor, 'system')
  assert.equal(staleJson.withdrawal.evidenceVersion, 'ev-2')

  // 结论 n3 只启动一次，重启后不再弹旧问题，且事件流中唯一真相包含 system/withdrawDecision
  const signedReady = await f.wait((p) => p.cards.some((c) => c.kind === 'signoff'))
  assert.equal(executed.filter((x) => x === '撰写一页建议').length, 1)
  const events = f.service.store.progress.events(w1.id)
  assert.equal(events.filter((e) => e.actor === 'system' && e.command.type === 'withdrawDecision').length, 1)
  assert.equal(events.filter((e) => e.actor === 'user' && e.command.type === 'decide' && e.command.cardId === card1.id).length, 0)

  const dir = f.dir
  f.close()
  const reopened = await fixture(model, f.ui.source, dir)
  t.after(() => reopened.close())
  const afterRestart = await reopened.read()
  assert.equal(afterRestart.cards.filter((c) => c.kind === 'decision').length, 0)
  assert.equal(afterRestart.withdrawals.length, 1)

  // Q08/Q10 后用户纠正决定 (POST /api/correctDecision)：验证版本校验、幂等、仅重开下游且绝不把撤回记为用户批准
  await assert.rejects(
    reopened.ui.correctDecision(
      afterRestart.id,
      {
        actor: 'user',
        command: {
          type: 'correctDecision',
          nodeId: 'n2',
          questionVersion: 99,
          evidenceVersion: 'ev-2',
          note: '我更看重服务响应，改选工具 B',
        },
      },
      meta(afterRestart.revision),
    ),
    /STALE_QUESTION_VERSION/,
  )
  const corrMeta = meta(afterRestart.revision)
  const corrReq = {
    actor: 'user',
    command: {
      type: 'correctDecision',
      nodeId: 'n2',
      questionVersion: 1,
      evidenceVersion: 'ev-2',
      note: '我更看重服务响应，改选工具 B',
    },
  }
  const corrReceipt = await reopened.ui.correctDecision(afterRestart.id, corrReq, corrMeta)
  // 幂等重放返回原回执
  assert.deepEqual(await reopened.ui.correctDecision(afterRestart.id, corrReq, corrMeta), corrReceipt)
  const afterCorr = await reopened.wait((p) => p.cards.some((c) => c.kind === 'signoff'))
  assert.equal(afterCorr.nodes[0].runs.length, 1) // 共用材料 n1 保持 v1 不重做！
  assert.equal(afterCorr.nodes[1].decisionRecord.actor, 'user')
  assert.equal(afterCorr.nodes[1].decisionRecord.outcome, 'corrected')
  assert.equal(afterCorr.nodes[2].version, 2) // 仅受影响下游结论 n3 升版重算！
  assert.equal(afterCorr.nodes[2].runs.length, 2)
  assert.equal(afterCorr.preferences.length, 1)
  assert.equal(afterCorr.preferences[0].source, 'user_correction')

  // === 场景 2: Q07-user-first + Q10 顺序 A (用户先通过 HTTP 回答，随后新证据到达，保留用户归属并仅启动结论一次) ===
  const sharedLatch = Promise.withResolvers()
  const exec2 = []
  let judgment2 = mockJudgmentValue({ kind: 'ask_preference', costTop: 'A', speedTop: 'B' })
  const model2 = async (prompt, schema) => {
    if (schema.properties.nodes) {
      return {
        model: 'mock',
        session: null,
        cost: null,
        usage: null,
        value: {
          name: '【模拟】收款工具调研顺序A',
          goal: '【模拟】调研收款工具',
          minutes: 20,
          success: '交付一页建议',
          mode: 'delivery',
          limitation: '',
          nodes: [
            { ...v1Node('核对共用报价出处', [], '探索', null, 'material'), reusable: true },
            v1Node('确定推荐', [], '反馈', ['每月省 200 元', '提前一天到账'], 'none'),
            v1Node('撰写一页建议', [1, 2], '交付', null, 'deliverable'),
          ],
        },
      }
    }
    if (schema.properties.preferenceComparisons) {
      return { model: 'mock', session: null, cost: null, usage: null, value: judgment2 }
    }
    const { instruction } = JSON.parse(prompt.split('\n').at(-1))
    exec2.push(instruction)
    if (instruction === '核对共用报价出处') await sharedLatch.promise
    return { model: 'mock', session: null, cost: null, usage: null, value: { text: '【模拟】' + instruction } }
  }
  const f2 = await fixture(model2)
  t.after(() => f2.close())
  const draft2 = await f2.ui.plan('【模拟】收款工具调研顺序A', meta())
  await f2.ui.confirm(draft2, meta())
  const open2 = await f2.wait((p) => p.nodes[0].phase === 'running' && p.cards.some((c) => c.kind === 'decision'))
  const evInit = await f2.service.evaluateJudgment(
    open2.id,
    'n2',
    plannerEvidenceBundle({ planId: open2.id, nodeId: 'n2', evidenceVersion: 'ev-1' }),
  )
  const card2 = evInit.view.cards.find((c) => c.kind === 'decision')

  // 用户在共用材料仍在运行时先通过 HTTP 回答
  await f2.ui.decide(open2.id, decision(card2, true, '每月省 200 元'), {
    ...meta(evInit.view.revision),
    questionVersion: card2.decision.questionVersion,
    evidenceVersion: card2.decision.evidenceVersion,
  })
  // 此时共用材料 n1 未完，结论 n3 绝不能提前启动 (Q07-user-first)
  const mid2 = await f2.read()
  assert.equal(mid2.nodes[1].decisionRecord.actor, 'user')
  assert.equal(mid2.nodes[2].runs.length, 0)

  // 新证据随后到达，系统尝试撤回报 ALREADY_DECIDED；改为 updateEvidence 保留用户归属并重算 (Q10 顺序 A)
  assert.throws(
    () =>
      f2.service.withdrawDecision(open2.id, {
        cardId: card2.id,
        version: card2.version,
        questionVersion: card2.decision.questionVersion,
        evidenceVersion: 'ev-2',
        reason: '迟到撤回',
        recommendation: '工具 A',
        recommendedOptionId: 'A',
        basis: card2.decision.basis,
        decision: { ...card2.decision, evidenceVersion: 'ev-2' },
      }),
    /ALREADY_DECIDED/,
  )
  judgment2 = mockJudgmentValue({
    kind: 'recommend',
    recommendedOptionId: 'A',
    recommendedLabel: '工具 A',
    costTop: 'A',
    speedTop: 'A',
    reason: '新证据同样指向工具 A，原用户选择继续适用',
  })
  await f2.service.evaluateJudgment(
    open2.id,
    'n2',
    plannerEvidenceBundle({ planId: open2.id, nodeId: 'n2', evidenceVersion: 'ev-2', aDays: 0 }),
  )
  sharedLatch.resolve()
  const done2 = await f2.wait((p) => p.cards.some((c) => c.kind === 'signoff'))
  assert.equal(done2.nodes[1].decisionRecord.actor, 'user')
  assert.equal(done2.withdrawals ?? 0, 0)
  assert.equal(exec2.filter((x) => x === '撰写一页建议').length, 1)

  saveEvidence('q-http-native-truth', {
    orderB: { staleStatus: staleRes.status, staleJson, withdrawEvents: 1, writeCount: 1 },
    orderA: { actor: done2.nodes[1].decisionRecord.actor, writeCount: 1 },
  })
})

// ============================================================================
// D01 / D05: 新计划反馈稿缺用途确认前拦截；原生 Progress.inspectAll() 隔离 R3 误签库
// ============================================================================

test('D01 新计划反馈稿接人工或决策：显式成品可签收，未明确用途确认前暂停', async (t) => {
  for (const humanKind of ['user', 'decision']) {
    const omittedModel = mock([
      node('反馈稿', [], '反馈'),
      node('本人处理', [1], '反馈', humanKind === 'user' ? [] : ['甲', '乙']),
    ])
    const f1 = await fixture(omittedModel)
    t.after(() => f1.close())
    const d1 = await f1.ui.plan('【模拟】D01未明确用途', meta())
    assert.equal(d1.validation.canConfirm, false)
    assert.equal(d1.executionCount, 0)
    await assert.rejects(f1.ui.confirm(d1, meta()), /VALIDATION_REQUIRED/)

    const explicitModel = mock([
      v1Node('反馈稿', [], '反馈', null, 'deliverable'),
      v1Node('本人处理', [1], '反馈', humanKind === 'user' ? [] : ['甲', '乙'], 'none'),
    ])
    const f2 = await fixture(explicitModel)
    t.after(() => f2.close())
    const d2 = await f2.ui.plan('【模拟】D01显式成品', meta())
    assert.equal(d2.validation.canConfirm, true)
    await f2.ui.confirm(d2, meta())
    const w = await f2.wait((p) => ['waiting_user', 'waiting_human'].includes(p.nodes[1].phase))
    if (humanKind === 'user') {
      await f2.ui.done(
        w.id,
        { actor: 'user', command: { type: 'done', nodeId: 'n2', version: 1, note: '【模拟】已核对' } },
        meta(w.revision),
      )
    } else {
      await f2.ui.decide(w.id, decision(w.cards[0], true, '甲'), meta(w.revision))
    }
    const readySign = await f2.read()
    assert.deepEqual(
      readySign.cards[0].manifest.map((m) => m.nodeId),
      ['n1'],
    )
    await f2.ui.decide(readySign.id, sign(readySign), meta(readySign.revision))
    assert.equal((await f2.read()).stage, 'signed')
  }
})

test('D05 原生 Progress.inspectAll 隔离 R3 误签库，同库健康计划可读可签收，可复制建新草稿', async (t) => {
  const sampleDir = join(import.meta.dirname, '../fixtures/regression/samples')
  const model = mock([v1Node('健康成品', [], '交付', null, 'deliverable')])
  const r3Files = [
    { file: 'r3-mixed.db', expectedError: 'PREVIEW_MISMATCH' },
    { file: 'r3-only.db', expectedError: 'STALE_CARD' },
  ]
  const workspaces=[]
  // Both samples have the same authentic offline/p primary key. Keep them in separate copies.
  for (const item of r3Files) {
    const scope={workspaceId:'offline'}
    const f=await fixture(model,undefined,undefined,scope)
    t.after(()=>f.close())
    const healthyDraft = await f.ui.plan('【模拟】同库正常计划',meta())
    await f.ui.confirm(healthyDraft,meta())
    const healthyReady=await f.wait(p=>p.cards.some(c=>c.kind==='signoff'))
    f.close()
    const source=join(f.dir,'copy-'+item.file)
    copyFileSync(join(sampleDir,item.file),source)
    const src=new DatabaseSync(source,{readOnly:true})
    const target=new DatabaseSync(join(f.dir,'events.db'))
    const rows=src.prepare('SELECT * FROM progress_events ORDER BY revision').all()
    const insert=target.prepare('INSERT INTO progress_events VALUES(?,?,?,?,?,?)')
    for(const r of rows) insert.run(r.workspace,r.plan,r.revision,r.id,r.request,r.body)
    src.close()
    target.close()
    const reopened=await fixture(model,f.ui.source,f.dir,scope)
    t.after(()=>reopened.close())
    const list=await reopened.ui.list()
    assert.equal(list.length,2)
    const healthy=list.find(p=>p.id===healthyReady.id)
    assert.equal(healthy.isolated,false)
    await reopened.ui.decide(healthy.id,sign(healthy),meta(healthy.revision))
    assert.equal((await reopened.ui.list()).find(p=>p.id===healthy.id).stage,'signed')
    const iso=list.find(p=>p.id===rows[0].plan)
    workspaces.push({file:item.file,list})
    assert.equal(iso.isolated, true)
    assert.equal(iso.readOnly, true)
    assert.equal(iso.stage, 'isolated')
    assert.equal(iso.isolationReason, item.expectedError)
    assert.deepEqual(iso.signed, [])
    assert.deepEqual(iso.cards, [])
    assert.equal(iso.verifiableHistory.canReplanCopy, true)
    await assert.rejects(
      reopened.ui.done(
        iso.id,
        { actor: 'user', command: { type: 'done', nodeId: 'n1', version: 1, note: '尝试写入' } },
        meta(iso.revision),
      ),
      /ISOLATED_PLAN/,
    )
    const copied = await reopened.ui.plan('【模拟】基于隔离历史重建草稿', {
      ...meta(),
      fromPlanId: iso.id,
      fromRevision: iso.revision,
    })
    assert.equal(copied.origin, 'replan')
    assert.equal(copied.ruleVersion, 'hive-v1')
    assert.equal(copied.fromPlanId, iso.id)
    assert.equal(copied.fromSummary.inheritedApproval, false)
    assert.equal(copied.executionCount, 0)
  }
  saveEvidence('d05-r3-isolation', {
    workspaces,
  })
})

// ============================================================================
// R01 / R02 / R03: 原生核回证明 + auditRecovery + 互换事件编号/缺原因拒绝 + 重启防重
// ============================================================================

test('R01/R02/R03 原生核回证明与 auditRecovery：互换事件号或缺原因严格拒绝，批准后只执行一次', async (t) => {
  const dir = interrupted()
  let calls = 0
  const model = mock([v1Node('写稿')], async () => {
    calls++
    return { text: '【模拟】批准后唯一重跑' }
  })
  let f = await fixture(model, undefined, dir)
  t.after(() => f.close())

  const p = await f.read()
  const card = p.cards[0]
  const [a, b] = p.nodes[0].executions
  const outA = p.nodes[0].outputs[0]
  const events = f.service.store.progress.events(p.id)

  // R01: 仅需核对 B，原生核回证明含完整顺序、planId、reason、verifyReason 及 4 条绑定事件
  assert.deepEqual(card.recovery.runIds, [b.id])
  assert(card.recoveryEvidence?.evidenceDigest)
  const proof = a.reconciliation
  assert.equal(proof.planId, p.id)
  assert(proof.dispatchRevision < proof.reconcileRevision)
  assert(proof.reconcileRevision < proof.verifyRevision)
  assert(proof.verifyRevision < proof.successorDispatchRevision)
  assert.equal(proof.verifyReason, outA.check.reason)
  assert.equal(proof.events.length, 4)
  const externalA = {
    runId: a.id,
    planId: p.id,
    nodeId: 'n1',
    version: 1,
    state: 'ready',
    callId: a.call.id,
    sha256: a.artifact.sha256,
  }
  assert.equal(verifyReconciliationProof(events, proof, externalA).ok, true)

  // R02 负例验证：互换 eventId/verifyEventId、倒置 revision、错 planId、缺 reason/verifyReason、错 verifyReason
  assert.equal(
    verifyReconciliationProof(events, { ...proof, eventId: proof.verifyEventId, verifyEventId: proof.eventId }).ok,
    false,
  )
  assert.equal(
    verifyReconciliationProof(events, {
      ...proof,
      reconcileRevision: proof.verifyRevision,
      verifyRevision: proof.reconcileRevision,
    }).ok,
    false,
  )
  assert.equal(verifyReconciliationProof(events, { ...proof, planId: 'other-plan' }).ok, false)
  assert.equal(verifyReconciliationProof(events, { ...proof, reason: '' }).ok, false)
  assert.equal(verifyReconciliationProof(events, { ...proof, verifyReason: '被篡改原因' }).ok, false)

  // 服务端拒绝篡改 evidenceDigest / 漏勾 / 多报 A -> 新增执行 0
  await assert.rejects(
    f.ui.decide(p.id, decision(card), { ...retryMeta(p), evidenceDigest: 'tampered-digest' }),
    /REVIEW_REQUIRED/,
  )
  await assert.rejects(
    f.ui.decide(p.id, decision(card), { ...retryMeta(p), stoppedRunIds: [a.id, b.id] }),
    /STOP_CONFIRMATION_REQUIRED/,
  )
  assert.equal(calls, 0)

  // R03: 合法批准一次 -> 累计执行 1 次；同请求重试 & 重启重放返回原回执，仍为 1 次
  const m = { ...retryMeta(p), evidenceDigest: card.recoveryEvidence.evidenceDigest }
  const receipt = await f.ui.decide(p.id, decision(card), m)
  assert.deepEqual(await f.ui.decide(p.id, decision(card), m), receipt)
  const done = await f.wait((v) => v.cards.some((c) => c.kind === 'signoff'))
  assert.equal(calls, 1)
  f.close()
  f = await fixture(model, f.ui.source, dir)
  assert.deepEqual(await f.ui.decide(p.id, decision(card), m), receipt)
  assert.deepEqual(await f.read(), done)
  assert.equal(calls, 1)
  saveEvidence('r01-r03-recovery', { proof, recoveryEvidence: card.recoveryEvidence, receipt, calls })
})
