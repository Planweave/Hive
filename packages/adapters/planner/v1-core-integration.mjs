// Isolated Hive v1 cross-module integration verification against compiled Progress core (rework1).
// Uses 【模拟】 synthetic plans & simulated missing-field responses (explicitly separated from live Hermes).
// Strict Hive v1 mode: requireRecoverySnapshots=true, 4th-arg { recoverySnapshots } on Progress.apply,
// NEVER omits required credentials or falls back to unversioned paths.
// Usage: node --experimental-strip-types v1-core-integration.mjs <path-to-built-progress/index.js> <output-jsonl-path>
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  RULE_VERSION,
  planner,
  toProgress,
  validateReconciliationProof,
} from './planner.ts'

const progressModPath = resolve(process.argv[2])
const outPath = resolve(process.argv[3])
const coreMod = await import(pathToFileURL(progressModPath))
const { Progress, evaluateDecision, canWithdrawDecision, validateDecisionSpec } = coreMod

const dir = mkdtempSync(join(tmpdir(), 'hive-v1-core-rw1-'))
const rows = []
const emit = (entry) => {
  rows.push({ at: new Date().toISOString(), ...entry })
  console.log(JSON.stringify(entry))
}

const sha = (text) => createHash('sha256').update(text).digest('hex')
const res = (value) => ({
  value,
  model: 'simulated-v1-fixture',
  session: null,
  usage: { input_tokens: 100, output_tokens: 40 },
  cost: null,
})

const coreDbFile = join(dir, 'core.db')
let progress = new Progress(coreDbFile, {
  workspaceId: 'mock-v1-core',
  deviceId: 'local',
  tools: [{ id: 'verify.review', tags: [] }],
  requireRecoverySnapshots: true,
})

const send = (planId, actor, command, reqId = randomUUID(), context) =>
  progress.apply(planId, reqId, { actor, command }, context)

try {
  // === 0. #1 + #12: Invalid Hive v1 draft MUST NOT confirm or execute in core; null budget normalized ===
  {
    const model = async (_prompt, schema) => {
      if ('ambiguous' in schema.properties) {
        return res({
          ambiguous: false,
          question: '',
          choices: [],
          patches: [],
          suggestions: [{ action: 'add', targetNodeId: '', summary: '补充成品', reason: '无成品' }],
          reason: '交付型缺少成品',
        })
      }
      return res({
        name: '【模拟】无效草稿不执行',
        goal: '【模拟】仅素材的交付草稿禁止执行',
        success: '不可确认',
        minutes: 5,
        mode: 'delivery',
        limitation: '',
        nodes: [
          { title: '素材', instruction: '收集素材', minutes: 3, depends: [], policy: '探索', why: '素材', gate: '齐全', capability: 'ai.compose', purpose: 'material', choices: [], seconds: 0, modelTier: 'cheap' },
          { title: '本人确认', instruction: '确认', minutes: 2, depends: [1], policy: '反馈', why: '确认', gate: '完成', capability: 'human.choose', purpose: 'none', choices: [], seconds: 0, modelTier: 'cheap' },
        ],
      })
    }
    const p = planner(model, ['human.signoff', 'verify.review'], { file: join(dir, 'invalid.db'), progress })
    const invalidDraft = await p.plan('【模拟】仅素材的交付草稿禁止执行', {
      budget: { tokens: 10000, usd: null, activeMinutes: null },
    })
    assert.equal(invalidDraft.validation.canConfirm, false)
    assert.throws(() => p.confirm(invalidDraft), /VALIDATION_REQUIRED/)
    const plan = toProgress(invalidDraft)
    assert.equal(plan.ruleVersion, RULE_VERSION)
    assert.equal(plan.origin, 'new')
    assert.deepEqual(plan.budget, { tokens: 10000 })
    send(plan.id, 'chief', { type: 'create', plan })
    const g0 = progress.show(plan.id).cards[0]
    assert.throws(
      () => send(plan.id, 'user', { type: 'decide', cardId: g0.id, version: g0.version, approve: true }),
      /VALIDATION_REQUIRED/,
    )
    const st = progress.show(plan.id)
    assert.equal(st.ruleVersion, RULE_VERSION)
    assert.equal(st.stage, 'draft')
    assert.deepEqual(st.dispatchable, [])
    assert.equal(st.executionCount, 0)
    emit({
      case: 'R1-0-invalid-draft-blocked-in-core',
      source: 'simulated_core_integration',
      ruleVersion: st.ruleVersion,
      stage: st.stage,
      dispatchable: st.dispatchable,
      executionCount: st.executionCount,
    })
    p.close()
  }

  // === 1. P01 (simulated missing purpose) + D01 (explicit deliverable + human step) ===
  {
    let step = 0
    const model = async (_prompt, schema) => {
      if ('ambiguous' in schema.properties) {
        return res({
          ambiguous: false,
          question: '',
          choices: [],
          patches: [
            { nodeIndex: 1, purpose: 'material' },
            { nodeIndex: 2, purpose: 'deliverable' },
          ],
          suggestions: [],
          reason: '【模拟缺字段】第 1 步为依据素材，第 2 步为成品',
        })
      }
      if ('nodes' in schema.properties) {
        return res({
          name: '【模拟】反馈稿后接本人确认',
          goal: '【模拟】交付反馈稿并由本人后续确认',
          success: '签收反馈稿正文',
          minutes: 10,
          mode: 'delivery',
          limitation: '',
          nodes: [
            { title: '汇总素材', instruction: '整理原始反馈', minutes: 3, depends: [], policy: '交付', why: '汇集材料', gate: '素材齐全', capability: 'ai.compose', choices: [], seconds: 0, modelTier: 'cheap' },
            { title: '撰写反馈稿', instruction: '输出反馈成品稿', minutes: 5, depends: [1], policy: '反馈', why: '形成可签成品', gate: '本人预览签收', capability: 'ai.compose', choices: [], seconds: 0, modelTier: 'medium' },
            { title: '本人确认跟进', instruction: '记录后续跟进', minutes: 2, depends: [2], policy: '反馈', why: '本人确认', gate: '完成记录', capability: 'human.choose', choices: [], seconds: 0, modelTier: 'cheap' },
          ],
        })
      }
      step++
      return res({ text: step === 1 ? '【模拟】素材内容' : '【模拟】反馈成品正文' })
    }

    const dbFile = join(dir, 'p01-d01.db')
    const p = planner(model, ['human.signoff', 'verify.review'], { file: dbFile, progress })
    const draft = await p.plan('【模拟】反馈稿后接本人确认', {
      requestId: 'p01-req-1',
      budget: { tokens: 20000, usd: null, activeMinutes: 30 },
    })
    assert.deepEqual(
      await p.plan('【模拟】反馈稿后接本人确认', {
        requestId: 'p01-req-1',
        budget: { tokens: 20000, usd: null, activeMinutes: 30 },
      }),
      draft,
    )
    assert.equal(draft.origin, 'new')
    assert.equal(draft.ruleVersion, RULE_VERSION)
    assert.equal(draft.validation.status, 'repaired')
    assert.equal(draft.validation.repairCount, 1)
    assert.equal(draft.executionCount, 0)
    assert.equal(draft.planningCalls, 2)

    const approval = p.confirm(draft, { requestId: 'p01-conf-1' })
    assert.throws(() => p.confirm(draft, { requestId: 'p01-conf-2' }), /STALE_DRAFT/)
    const plan = toProgress(draft)
    assert.equal(plan.ruleVersion, RULE_VERSION)
    send(plan.id, 'chief', { type: 'create', plan })
    const g0 = progress.show(plan.id).cards[0]
    send(plan.id, 'user', {
      type: 'decide',
      cardId: g0.id,
      version: g0.version,
      approve: true,
      draftId: plan.draftId,
      draftRevision: plan.draftRevision,
      deliverables: plan.deliverables,
      budget: plan.budget,
      authorization: plan.authorization,
    })

    for (const nodeId of ['n1', 'n2']) {
      send(plan.id, 'system', { type: 'dispatch', nodeId, revision: progress.show(plan.id).revision })
      const packet = progress.packet(plan.id, nodeId)
      const inputs = nodeId === 'n2' ? { n1: '【模拟】素材内容' } : {}
      const ready = await p.execute(packet, inputs)
      send(plan.id, 'worker', {
        type: 'submit',
        nodeId,
        runId: packet.runId,
        result: { summary: nodeId, artifacts: [{ path: nodeId + '.txt', sha256: ready.artifact.sha256 }] },
      })
      send(plan.id, 'system', { type: 'verify', nodeId, runId: packet.runId, ok: true, reason: '【模拟】通过' })
    }
    send(plan.id, 'user', { type: 'done', nodeId: 'n3', version: 1, note: '【模拟】已跟进' })
    const signCard = progress.show(plan.id).cards.find((c) => c.kind === 'signoff')
    assert.deepEqual(signCard.manifest.map((m) => m.nodeId), ['n2'])
    send(plan.id, 'user', {
      type: 'decide',
      cardId: signCard.id,
      version: signCard.version,
      approve: true,
      previewed: signCard.manifest,
    })
    assert.equal(progress.show(plan.id).stage, 'signed')
    emit({
      case: 'P01+D01-simulated-all-missing-repaired-and-signed',
      source: 'simulated_missing_fields',
      coreRuleVersion: progress.show(plan.id).ruleVersion,
      repairCount: draft.validation.repairCount,
      planningCalls: p.counts().planningCalls,
      executionCount: p.counts().executionCount,
      manifestNodes: signCard.manifest.map((m) => m.nodeId),
      stage: progress.show(plan.id).stage,
      approvalOrigin: approval.origin,
    })
    p.close()
  }

  // === 2. D02: Two deliverables + material + check + partial reject (only affected draft & check redo) ===
  {
    let execIndex = 0
    const model = async (_prompt, schema) => {
      if ('nodes' in schema.properties) {
        return res({
          name: '【模拟】双稿加素材检查局部打回',
          goal: '【模拟】交付两稿并校验稿二，打回稿二时稿一不重做',
          success: '两稿均经预览签收',
          minutes: 12,
          mode: 'delivery',
          limitation: '',
          nodes: [
            { title: '调研素材', instruction: '收集素材', minutes: 2, depends: [], policy: '探索', why: '素材', gate: '齐全', capability: 'ai.compose', purpose: 'material', choices: [], seconds: 0, modelTier: 'cheap' },
            { title: '成品稿一', instruction: '撰写稿一', minutes: 3, depends: [1], policy: '交付', why: '成品一', gate: '签收', capability: 'ai.compose', purpose: 'deliverable', choices: [], seconds: 0, modelTier: 'cheap' },
            { title: '成品稿二', instruction: '撰写稿二', minutes: 3, depends: [1], policy: '交付', why: '成品二', gate: '检查', capability: 'ai.compose', purpose: 'deliverable', choices: [], seconds: 0, modelTier: 'cheap' },
            { title: '检查稿二', instruction: '检查成品稿二', minutes: 2, depends: [3], policy: '指标', why: '核对', gate: '通过', capability: 'verify.review', purpose: 'check', choices: [], seconds: 0, modelTier: 'cheap' },
            { title: '双稿签收', instruction: '签收两件成品', minutes: 2, depends: [2, 4], policy: '交付', why: '最终签收', gate: '逐件预览', capability: 'human.signoff', purpose: 'none', choices: [], seconds: 0, modelTier: 'cheap' },
          ],
        })
      }
      execIndex++
      return res({ text: `【模拟】文本内容#${execIndex}` })
    }
    const dbFile = join(dir, 'd02.db')
    const p = planner(model, ['human.signoff', 'verify.review'], { file: dbFile, progress })
    const draft = await p.plan('【模拟】双稿加素材检查局部打回')
    assert.deepEqual(draft.deliverables.map((d) => d.nodeId), ['n2', 'n3'])
    p.confirm(draft)
    const plan = toProgress(draft)
    send(plan.id, 'chief', { type: 'create', plan })
    const g0 = progress.show(plan.id).cards[0]
    send(plan.id, 'user', { type: 'decide', cardId: g0.id, version: g0.version, approve: true })

    const texts = new Map()
    const runAi = async (nodeId) => {
      send(plan.id, 'system', { type: 'dispatch', nodeId, revision: progress.show(plan.id).revision })
      const pkt = progress.packet(plan.id, nodeId)
      const inputs = Object.fromEntries(pkt.inputs.map((i) => [i.id, texts.get(i.id)]))
      const ready = await p.execute(pkt, inputs)
      texts.set(nodeId, ready.artifact.text)
      send(plan.id, 'worker', {
        type: 'submit',
        nodeId,
        runId: pkt.runId,
        result: { summary: nodeId, artifacts: [{ path: `${nodeId}-v${pkt.version}.txt`, sha256: ready.artifact.sha256 }] },
      })
      send(plan.id, 'system', { type: 'verify', nodeId, runId: pkt.runId, ok: true, reason: '【模拟】通过' })
    }
    const runCheck = (nodeId) => {
      send(plan.id, 'system', { type: 'dispatch', nodeId, revision: progress.show(plan.id).revision })
      const pkt = progress.packet(plan.id, nodeId)
      const body = `【模拟】check-${pkt.runId}`
      send(plan.id, 'worker', {
        type: 'submit',
        nodeId,
        runId: pkt.runId,
        result: { summary: '检查日志', artifacts: [{ path: `check-${pkt.runId}.json`, sha256: sha(body) }] },
      })
      send(plan.id, 'system', { type: 'verify', nodeId, runId: pkt.runId, ok: true, reason: '【模拟】检查通过' })
    }

    await runAi('n1')
    await runAi('n2')
    await runAi('n3')
    runCheck('n4')

    const sign1 = progress.show(plan.id).cards.find((c) => c.kind === 'signoff')
    assert.deepEqual(sign1.manifest.map((m) => m.nodeId).sort(), ['n2', 'n3'])
    send(plan.id, 'user', {
      type: 'decide',
      cardId: sign1.id,
      version: sign1.version,
      approve: false,
      note: '【模拟】请重写稿二',
      targets: ['n3'],
    })
    assert.equal(progress.show(plan.id).nodes.find((n) => n.id === 'n2').version, 1)
    assert.equal(progress.show(plan.id).nodes.find((n) => n.id === 'n3').version, 2)
    assert.equal(progress.show(plan.id).nodes.find((n) => n.id === 'n4').version, 2)

    await runAi('n3')
    runCheck('n4')
    const sign2 = progress.show(plan.id).cards.find((c) => c.kind === 'signoff')
    assert.throws(
      () =>
        send(plan.id, 'user', {
          type: 'decide',
          cardId: sign2.id,
          version: sign2.version,
          approve: true,
          previewed: sign1.manifest,
        }),
      /PREVIEW_MISMATCH/,
    )
    assert.throws(
      () =>
        send(plan.id, 'user', {
          type: 'decide',
          cardId: sign2.id,
          version: sign2.version,
          approve: true,
          previewed: sign2.manifest.slice(0, 1),
        }),
      /PREVIEW_MISMATCH/,
    )
    send(plan.id, 'user', {
      type: 'decide',
      cardId: sign2.id,
      version: sign2.version,
      approve: true,
      previewed: sign2.manifest,
    })
    assert.equal(progress.show(plan.id).stage, 'signed')
    emit({
      case: 'D02-two-deliverables-partial-rework-strict-preview',
      source: 'simulated_core_integration',
      n2VersionAfterRework: progress.show(plan.id).nodes.find((n) => n.id === 'n2').version,
      n3VersionAfterRework: progress.show(plan.id).nodes.find((n) => n.id === 'n3').version,
      n4VersionAfterRework: progress.show(plan.id).nodes.find((n) => n.id === 'n4').version,
      manifestNodes: sign2.manifest.map((m) => m.nodeId),
      stage: progress.show(plan.id).stage,
      executionCount: p.counts().executionCount,
    })
    p.close()
  }

  // === 3. Cross-module Q02 + Q06 + Q08 + Q10 + #5: evaluateJudgment -> core updateEvidence / withdrawDecision / late rejection / strict reusable & optionExclusive ===
  {
    const askRaw = {
      evidenceComparable: true,
      missingEvidence: [],
      conflicts: [],
      usedHardConstraints: ['hc-legal'],
      excludedOptions: [{ optionId: 'C', constraintId: 'hc-legal', evidenceIds: ['e3'], reason: '工具 C 未持牌' }],
      usedPreferences: [],
      preferenceComparisons: [
        { priorityId: 'cost', topOptionId: 'A', ranking: ['A', 'B'], reason: 'A 每月省 200 元' },
        { priorityId: 'speed', topOptionId: 'B', ranking: ['B', 'A'], reason: 'B 当天到账' },
      ],
      recommendedOptionId: 'A',
      conditionalConclusion: '',
      basis: {
        summary: '淘汰 C 后，A 省钱、B 更快仍存在取舍。',
        columns: ['工具', '月费', '到账'],
        rows: [['工具 A', '100 元', 'T+1'], ['工具 B', '300 元', 'T+0']],
        sourceIds: ['e1', 'e2'],
      },
      tradeoffQuestion: {
        prompt: 'A 每月省 200 元，B 早一天到账，你更看重哪一项？',
        recommendation: '如不急于当天到账建议选 A',
        hint: '仅记录本次计划内有效偏好',
        options: [
          { id: 'A', label: '每月省 200 元', tradeoff: 'T+1 到账' },
          { id: 'B', label: '提前一天到账', tradeoff: '月费多 200 元' },
        ],
      },
      withdrawalReason: '',
      nodeAssessments: [],
    }
    const convergedRaw = {
      ...askRaw,
      preferenceComparisons: [
        { priorityId: 'cost', topOptionId: 'A', ranking: ['A', 'B'], reason: 'A 费用最低' },
        { priorityId: 'speed', topOptionId: 'A', ranking: ['A', 'B'], reason: '新条款证实 A 也可当天到账' },
      ],
      basis: {
        summary: 'A 费用低且支持当天到账，费用与速度优先均指向 A。',
        columns: ['工具', '月费', '到账'],
        rows: [['工具 A', '100 元', 'T+0'], ['工具 B', '300 元', 'T+0']],
        sourceIds: ['e1', 'e2'],
      },
      withdrawalReason: '已核实 A 当天到账且省 200 元，原取舍已消失',
    }
    let judgeCall = 0
    const model = async (_prompt, schema) => {
      if ('nodes' in schema.properties) {
        return res({
          name: '【模拟】跨模块判断与等待并行',
          goal: '【模拟】验证 evaluateJudgment 到核心更新撤回、迟到拒收及严格 reusable/optionExclusive 调度',
          success: '签收选型建议',
          minutes: 15,
          mode: 'delivery',
          limitation: '',
          nodes: [
            { title: '初搜报价', instruction: '整理初版报价', minutes: 2, depends: [], policy: '探索', why: '基础材料', gate: '齐全', capability: 'ai.compose', purpose: 'material', choices: [], seconds: 0, modelTier: 'cheap' },
            { title: '共用费率核对', instruction: '核对统一口径', minutes: 3, depends: [1], policy: '探索', why: '共用材料', gate: '可复用', capability: 'ai.compose', purpose: 'material', reusable: true, choices: [], seconds: 0, modelTier: 'cheap' },
            { title: '未确认可复用素材', instruction: '补充参考', minutes: 2, depends: [1], policy: '探索', why: '不确定复用', gate: '待确认', capability: 'ai.compose', purpose: 'material', choices: [], seconds: 0, modelTier: 'cheap' },
            { title: '确定推荐', instruction: '判断偏好', minutes: 2, depends: [1], policy: '反馈', why: '存在取舍', gate: '明确方案', capability: 'human.choose', purpose: 'none', choices: ['每月省 200 元', '提前一天到账'], seconds: 0, modelTier: 'cheap' },
            { title: '仅为B准备材料', instruction: '整理B专项材料', minutes: 3, depends: [1], policy: '探索', why: '选项B专属', gate: '仅选B触发', capability: 'ai.compose', purpose: 'material', optionExclusive: true, exclusiveForOptionId: 'B', exclusiveDecisionNodeId: 'n4', choices: [], seconds: 0, modelTier: 'cheap' },
            { title: '撰写选型建议', instruction: '输出最终建议', minutes: 3, depends: [2, 3, 4, 5], policy: '交付', why: '交付成果', gate: '预览签收', capability: 'ai.compose', purpose: 'deliverable', choices: [], seconds: 0, modelTier: 'cheap' },
          ],
        })
      }
      if ('evidenceComparable' in schema.properties) {
        judgeCall++
        return res(judgeCall === 2 ? convergedRaw : askRaw)
      }
      return res({ text: '【模拟】产出文本' })
    }

    const p = planner(model, ['human.signoff', 'verify.review'], { file: join(dir, 'q-cross.db'), progress })
    const draft = await p.plan('【模拟】跨模块判断与等待并行')
    p.confirm(draft)
    const plan = toProgress(draft)
    // Verify toProgress preserved reusable + optionExclusive + exclusiveForOptionId + exclusiveDecisionNodeId
    assert.equal(plan.nodes[1].reusable, true)
    assert.equal(plan.nodes[2].reusable, undefined)
    assert.equal(plan.nodes[4].optionExclusive, true)
    assert.equal(plan.nodes[4].exclusiveForOptionId, 'B')
    assert.equal(plan.nodes[4].exclusiveDecisionNodeId, 'n4')

    send(plan.id, 'chief', { type: 'create', plan })
    const g0 = progress.show(plan.id).cards[0]
    send(plan.id, 'user', { type: 'decide', cardId: g0.id, version: g0.version, approve: true })

    // Run n1 so n2 (reusable=true), n3 (reusable=undefined), n4 (decision), n5 (optionExclusive for B) become ready/waiting
    send(plan.id, 'system', { type: 'dispatch', nodeId: 'n1', revision: progress.show(plan.id).revision })
    const pkt1 = progress.packet(plan.id, 'n1')
    const r1 = await p.execute(pkt1, {})
    send(plan.id, 'worker', { type: 'submit', nodeId: 'n1', runId: pkt1.runId, result: { summary: 'n1', artifacts: [{ path: 'n1.txt', sha256: r1.artifact.sha256 }] } })
    send(plan.id, 'system', { type: 'verify', nodeId: 'n1', runId: pkt1.runId, ok: true, reason: '通过' })

    // While n4 is waiting_human, STRICT scheduling MUST dispatch ONLY n2 (reusable===true), NOT n3 (reusable===undefined) or n5 (optionExclusive)
    const whileWaiting = progress.show(plan.id)
    assert.equal(whileWaiting.nodes.find((n) => n.id === 'n4').phase, 'waiting_human')
    assert.deepEqual(whileWaiting.dispatchable, ['n2'])

    const bundleBase = {
      planId: plan.id,
      nodeId: 'n4',
      evidenceVersion: 'ev-1',
      goal: draft.goal,
      options: [
        { id: 'A', label: '工具 A' },
        { id: 'B', label: '工具 B' },
        { id: 'C', label: '工具 C' },
      ],
      priorities: [
        { id: 'cost', label: '费用优先', description: '月费低' },
        { id: 'speed', label: '速度优先', description: '到账快' },
      ],
      hardConstraints: [{ id: 'hc-legal', label: '持牌', description: '必须持牌', mustSatisfy: true, source: 'user' }],
      knownPreferences: [],
      evidence: [
        { id: 'e1', source: '【模拟】报价A', summary: '100元 T+1', appliesToPlan: true, verified: true },
        { id: 'e2', source: '【模拟】报价B', summary: '300元 T+0', appliesToPlan: true, verified: true },
        { id: 'e3', optionId: 'C', source: '【模拟】报价C', summary: '未持牌', appliesToPlan: true, verified: true },
      ],
    }

    // 1st evaluation (diverged despite hard constraint eliminating C -> ask_preference, pure — no local question mutation!)
    const preEvalRev = progress.show(plan.id).revision
    const outAsk = await p.evaluateJudgment(bundleBase)
    assert.equal(outAsk.kind, 'ask_preference')
    assert.equal(p.questionState('n4'), undefined)
    validateDecisionSpec(outAsk.coreDecision)
    assert.equal(evaluateDecision(outAsk.coreDecision).outcome, 'ask')

    // Commit to core with expectedRevision + expectedPhase
    send(plan.id, 'system', {
      type: 'updateEvidence',
      nodeId: 'n4',
      decision: outAsk.coreDecision,
      expectedRevision: preEvalRev,
      expectedPhase: 'waiting_human',
      reason: '初版调研依据就绪',
    })
    const openCard = progress.show(plan.id).cards.find((c) => c.kind === 'decision' && c.nodeId === 'n4')
    assert.equal(openCard.decision.evidenceVersion, 'ev-1')

    // 2nd evaluation (ev-2 converges -> withdraw_question with core-verifiable coreDecision!)
    const outWithdraw = await p.evaluateJudgment({
      ...bundleBase,
      evidenceVersion: 'ev-2',
      previousQuestion: {
        questionVersion: openCard.decision.questionVersion,
        evidenceVersion: openCard.decision.evidenceVersion,
        prompt: openCard.decision.prompt,
        status: 'open',
      },
    })
    assert.equal(outWithdraw.kind, 'withdraw_question')
    validateDecisionSpec(outWithdraw.coreDecision)
    assert.equal(evaluateDecision(outWithdraw.coreDecision).outcome, 'auto_resolve')

    // Core withdrawDecision enforces canWithdrawDecision using outWithdraw.coreDecision!
    send(plan.id, 'system', {
      type: 'withdrawDecision',
      cardId: openCard.id,
      version: openCard.version,
      questionVersion: openCard.decision.questionVersion,
      evidenceVersion: 'ev-2',
      reason: outWithdraw.withdrawal.reason,
      recommendation: outWithdraw.recommendedLabel,
      recommendedOptionId: outWithdraw.recommendedOptionId,
      basis: outWithdraw.coreDecision.basis,
      decision: outWithdraw.coreDecision,
    })

    // After system withdrawal selects A:
    // - Late async evaluation captured at preEvalRev MUST be rejected by core conditional updateEvidence!
    assert.throws(
      () =>
        send(plan.id, 'system', {
          type: 'updateEvidence',
          nodeId: 'n4',
          decision: { ...outAsk.coreDecision, evidenceVersion: 'ev-stale-late' },
          expectedRevision: preEvalRev,
          expectedPhase: 'waiting_human',
        }),
      /STALE_REVISION/,
    )
    // - n5 (exclusiveForOptionId='B', exclusiveDecisionNodeId='n4') MUST stay blocked because winner is A, NOT B!
    const afterWithdraw = progress.show(plan.id)
    assert.equal(afterWithdraw.nodes.find((n) => n.id === 'n4').phase, 'done')
    assert.equal(afterWithdraw.dispatchable.includes('n5'), false)
    assert.equal(afterWithdraw.dispatchable.includes('n2'), true)
    assert.equal(afterWithdraw.dispatchable.includes('n3'), true)

    // User corrects decision from A -> B on latest evidenceVersion 'ev-2': now n5 (exclusiveForOptionId='B') becomes dispatchable!
    send(plan.id, 'user', {
      type: 'correctDecision',
      nodeId: 'n4',
      questionVersion: openCard.decision.questionVersion,
      evidenceVersion: 'ev-2',
      note: '工具 B',
    })
    const afterCorrectB = progress.show(plan.id)
    assert.equal(afterCorrectB.dispatchable.includes('n5'), true)

    emit({
      case: 'R1-3-cross-module-judgment-withdraw-late-reject-and-optionExclusive',
      source: 'simulated_core_integration',
      dispatchableWhileWaiting: whileWaiting.dispatchable,
      evalAskOutcome: outAsk.kind,
      evalWithdrawOutcome: outWithdraw.kind,
      plannerLocalQuestionStateAfterPureEval: p.questionState('n4') ?? null,
      dispatchableAfterWithdrawWinnerA: afterWithdraw.dispatchable,
      optionBExclusiveBlockedWhenWinnerA: !afterWithdraw.dispatchable.includes('n5'),
      optionBExclusiveEnabledAfterCorrectToB: afterCorrectB.dispatchable.includes('n5'),
    })
    p.close()
  }

  // === 4. R01 + R02 + R03 with requireRecoverySnapshots=true & 4th-arg { recoverySnapshots } + restart replay ===
  {
    let execCount = 0
    const gateB = Promise.withResolvers()
    const model = async (_prompt, schema) => {
      if ('nodes' in schema.properties) {
        return res({
          name: '【模拟】R01可信快照核回与重启复核',
          goal: '【模拟】验证 A 核回失败后 B 中断，带同源 recoverySnapshots 与 evidenceDigest 批准并跨重启复核',
          success: '核对后恢复执行一次',
          minutes: 5,
          mode: 'delivery',
          limitation: '',
          nodes: [
            { title: '写稿', instruction: '撰写内容', minutes: 5, depends: [], policy: '交付', why: '交付', gate: '检查', capability: 'ai.compose', purpose: 'deliverable', choices: [], seconds: 0, modelTier: 'cheap' },
          ],
        })
      }
      execCount++
      if (execCount === 2) {
        await gateB.promise
      }
      return res({ text: `【模拟】成品版本#${execCount}` })
    }
    const dbFile = join(dir, 'r01.db')
    const p = planner(model, [], { file: dbFile, progress })
    const draft = await p.plan('【模拟】R01可信快照核回与重启复核')
    const approval = p.confirm(draft)
    const plan = toProgress(draft)
    send(plan.id, 'chief', { type: 'create', plan })
    const g0 = progress.show(plan.id).cards[0]
    send(plan.id, 'user', { type: 'decide', cardId: g0.id, version: g0.version, approve: true })

    // Run A finishes in planner, crashes BEFORE submit -> recover -> reconcile -> verify(ok=false)
    send(plan.id, 'system', { type: 'dispatch', nodeId: 'n1', revision: progress.show(plan.id).revision })
    const pktA = progress.packet(plan.id, 'n1')
    await p.execute(pktA, {})
    send(plan.id, 'system', { type: 'recover' })
    const checkedA = p.recover(pktA, approval, p.snapshot(pktA.runId))
    assert.equal(checkedA.action, 'review')
    send(plan.id, 'system', {
      type: 'reconcile',
      nodeId: 'n1',
      runId: pktA.runId,
      version: 1,
      reason: '【模拟】核对原稿快照',
      result: { summary: '初稿', artifacts: [{ path: 'a-v1.txt', sha256: checkedA.artifact.sha256 }] },
    })
    send(plan.id, 'system', {
      type: 'verify',
      nodeId: 'n1',
      runId: pktA.runId,
      ok: false,
      reason: '【模拟】检查未通过，需返工',
    })

    // Run B (v2) crashes mid-call -> recover
    send(plan.id, 'system', { type: 'dispatch', nodeId: 'n1', revision: progress.show(plan.id).revision })
    const pktB = progress.packet(plan.id, 'n1')
    assert.equal(pktB.version, 2)
    const bEntered = Promise.withResolvers()
    const pBExec = p.execute(pktB, {}, async (snap) => {
      if (snap.state === 'running') bEntered.resolve()
    })
    await bEntered.promise
    send(plan.id, 'system', { type: 'recover' })
    assert.equal(progress.show(plan.id).nodes[0].phase, 'unresolved')

    // R01: planner reviewInterrupted AND core auditRecovery with SAME trusted snapshots MUST agree on ONLY [B] + verifiedPrefix!
    const review = p.reviewInterrupted('n1')
    const snaps = p.recoverySnapshots('n1')
    assert.equal(snaps.length, 2)
    const coreAudit = progress.auditRecovery(plan.id, 'n1', snaps)
    assert.equal(coreAudit.ok, true, coreAudit.reason)
    assert.equal(coreAudit.frozen, false)
    assert.deepEqual(review.runIds, [pktB.runId])
    assert.deepEqual(coreAudit.requiredRunIds, [pktB.runId])
    assert.equal(coreAudit.oldRunId, review.oldRunId)

    const proof = review.verifiedPrefix[0]
    assert.equal(
      validateReconciliationProof(proof, {
        planId: plan.id,
        nodeId: 'n1',
        runId: pktA.runId,
        version: 1,
        outputCheckReason: '【模拟】检查未通过，需返工',
        sha256: checkedA.artifact.sha256,
        events: progress.events(plan.id),
      }).ok,
      true,
    )

    const recCard = progress.show(plan.id).cards.find((c) => c.kind === 'recovery')
    const validCmd = {
      type: 'decide',
      cardId: recCard.id,
      version: recCard.version,
      approve: true,
      confirmedStopped: true,
      oldRunId: review.oldRunId,
      stoppedRunIds: review.runIds,
      evidenceDigest: coreAudit.evidence.evidenceDigest,
    }

    // R02a: Omitting { recoverySnapshots } under requireRecoverySnapshots=true MUST freeze (REVIEW_REQUIRED)!
    assert.throws(() => send(plan.id, 'user', validCmd), /REVIEW_REQUIRED/)
    // R02b: Missing snapshot (dropping snapA) MUST freeze (REVIEW_REQUIRED)!
    assert.throws(
      () => send(plan.id, 'user', validCmd, randomUUID(), { recoverySnapshots: [snaps[1]] }),
      /REVIEW_REQUIRED/,
    )
    // R02c: Client smuggling recoverySnapshots in command MUST throw FORBIDDEN_SOURCE!
    assert.throws(
      () => send(plan.id, 'user', { ...validCmd, recoverySnapshots: snaps }, randomUUID(), { recoverySnapshots: snaps }),
      /FORBIDDEN_SOURCE/,
    )
    // R02d: Tampered evidenceDigest MUST throw REVIEW_REQUIRED!
    assert.throws(
      () => send(plan.id, 'user', { ...validCmd, evidenceDigest: '0'.repeat(64) }, randomUUID(), { recoverySnapshots: snaps }),
      /REVIEW_REQUIRED/,
    )
    // R02e: Omitting stop credentials MUST throw STOP_CONFIRMATION_REQUIRED!
    assert.throws(
      () => send(plan.id, 'user', { type: 'decide', cardId: recCard.id, version: recCard.version, approve: true }, randomUUID(), { recoverySnapshots: snaps }),
      /STOP_CONFIRMATION_REQUIRED/,
    )
    // Verify ZERO new dispatches happened during all failed checks
    assert.equal(progress.show(plan.id).nodes[0].runs.length, 2)

    // R03: Approve with SAME-SOURCE { recoverySnapshots } + exact card evidenceDigest + idempotent retry!
    const decideReqId = randomUUID()
    const r1 = send(plan.id, 'user', validCmd, decideReqId, { recoverySnapshots: snaps })
    const r2 = send(plan.id, 'user', validCmd, decideReqId, { recoverySnapshots: snaps })
    assert.equal(r1.duplicate, false)
    assert.equal(r2.duplicate, true)

    send(plan.id, 'system', { type: 'dispatch', nodeId: 'n1', revision: progress.show(plan.id).revision })
    const pktC = progress.packet(plan.id, 'n1')
    p.retireInterrupted(pktB.runId, pktC, [pktB.runId])
    const readyC = await p.execute(pktC, {})
    assert.equal(readyC.state, 'ready')

    gateB.resolve()
    await assert.rejects(pBExec)
    p.close()

    // Reopen BOTH core Progress (replaying persisted event.recoverySnapshots!) AND planner SQLite
    progress.close()
    progress = new Progress(coreDbFile, {
      workspaceId: 'mock-v1-core',
      deviceId: 'local',
      tools: [{ id: 'verify.review', tags: [] }],
      requireRecoverySnapshots: true,
    })
    const replayedView = progress.show(plan.id)
    assert.equal(replayedView.stage, 'active')
    assert.equal(replayedView.nodes[0].runId, pktC.runId)
    const pReopen = planner(model, [], { file: dbFile, progress })
    await assert.rejects(pReopen.execute(pktC, {}), /已有执行/)
    assert.equal(pReopen.recover(pktC, approval, pReopen.snapshot(pktC.runId)).action, 'review')

    emit({
      case: 'R01+R02+R03-trusted-snapshots-digest-freeze-and-restart-replay',
      source: 'simulated_core_integration',
      requireRecoverySnapshots: true,
      reviewRunIds: review.runIds,
      coreAuditRequiredRunIds: coreAudit.requiredRunIds,
      evidenceDigestMatched: true,
      missingSnapshotFrozen: true,
      clientSmuggleBlocked: true,
      reopenedCoreReplayOk: replayedView.nodes[0].runId === pktC.runId,
      duplicateApprovalReturnedDuplicate: r2.duplicate,
      cRunId: pktC.runId,
      cStateAfterReopen: pReopen.snapshot(pktC.runId).state,
      countsAfterReopen: pReopen.counts(),
    })
    pReopen.close()
  }

  // === 5. R01-budget: Budget-tripped run A reconciled & failed verify -> B interrupted -> ONLY [B] ===
  {
    let clockMs = Date.parse('2026-12-22T08:00:00.000Z')
    const budgetCoreDb = join(dir, 'core-budget.db')
    let budgetProgress = new Progress(budgetCoreDb, {
      workspaceId: 'mock-v1-budget',
      deviceId: 'local',
      tools: [],
      requireRecoverySnapshots: true,
      now: () => new Date(clockMs).toISOString(),
    })
    const bSend = (planId, actor, command, reqId = randomUUID(), context) =>
      budgetProgress.apply(planId, reqId, { actor, command }, context)
    let execNum = 0
    const gateB = Promise.withResolvers()
    const model = async (_prompt, schema) => {
      if ('nodes' in schema.properties) {
        return res({
          name: '【模拟】预算中断核回前缀测试',
          goal: '【模拟】验证 budget 中断核回失败后返工 B 中断仅核对 B',
          success: '验证 budget 核回',
          minutes: 5,
          mode: 'delivery',
          limitation: '',
          nodes: [
            { title: '写稿', instruction: '撰写内容', minutes: 5, depends: [], policy: '交付', why: '交付', gate: '检查', capability: 'ai.compose', purpose: 'deliverable', choices: [], seconds: 0, modelTier: 'cheap' },
          ],
        })
      }
      execNum++
      if (execNum === 2) await gateB.promise
      return res({ text: `【模拟】预算稿件#${execNum}` })
    }
    const dbFile = join(dir, 'r01-budget.db')
    const p = planner(model, [], { file: dbFile, progress: budgetProgress })
    const draft = await p.plan('【模拟】预算中断核回前缀测试', { budget: { activeMinutes: 1 } })
    const approval = p.confirm(draft)
    const plan = toProgress(draft)
    bSend(plan.id, 'chief', { type: 'create', plan })
    const g0 = budgetProgress.show(plan.id).cards[0]
    bSend(plan.id, 'user', { type: 'decide', cardId: g0.id, version: g0.version, approve: true })

    // Run A executes, then clock advances +5m and budget trips via tick -> reason='budget', phase='unresolved'
    bSend(plan.id, 'system', { type: 'dispatch', nodeId: 'n1', revision: budgetProgress.show(plan.id).revision })
    const pktA = budgetProgress.packet(plan.id, 'n1')
    await p.execute(pktA, {})
    clockMs += 5 * 60000
    bSend(plan.id, 'system', { type: 'tick' })
    assert.equal(budgetProgress.show(plan.id).nodes[0].runs[0].reason, 'budget')
    // Extend budget so plan returns to active, then reconcile A + verify(ok=false)
    const budgetCard = budgetProgress.show(plan.id).cards.find((c) => c.kind === 'budget')
    bSend(plan.id, 'user', { type: 'decide', cardId: budgetCard.id, version: budgetCard.version, approve: true, extend: { activeMinutes: 60 } })
    const checkedA = p.recover(pktA, approval, p.snapshot(pktA.runId))
    bSend(plan.id, 'system', {
      type: 'reconcile',
      nodeId: 'n1',
      runId: pktA.runId,
      version: 1,
      reason: '【模拟】核对预算熔断前产出',
      result: { summary: '初稿', artifacts: [{ path: 'budget-a.txt', sha256: checkedA.artifact.sha256 }] },
    })
    bSend(plan.id, 'system', {
      type: 'verify',
      nodeId: 'n1',
      runId: pktA.runId,
      ok: false,
      reason: '【模拟】预算稿件未通过',
    })

    // Rework B (v2) interrupts via recover
    bSend(plan.id, 'system', { type: 'dispatch', nodeId: 'n1', revision: budgetProgress.show(plan.id).revision })
    const pktB = budgetProgress.packet(plan.id, 'n1')
    const bEntered = Promise.withResolvers()
    const pB = p.execute(pktB, {}, async (snap) => {
      if (snap.state === 'running') bEntered.resolve()
    })
    await bEntered.promise
    clockMs += 1000
    bSend(plan.id, 'system', { type: 'recover' })

    const review = p.reviewInterrupted('n1')
    const snaps = p.recoverySnapshots('n1')
    const coreAudit = budgetProgress.auditRecovery(plan.id, 'n1', snaps)
    assert.equal(coreAudit.ok, true, coreAudit.reason)
    assert.deepEqual(review.runIds, [pktB.runId])
    assert.deepEqual(coreAudit.requiredRunIds, [pktB.runId])
    assert.equal(review.verifiedPrefix?.length, 1)

    const recCard = budgetProgress.show(plan.id).cards.find((c) => c.kind === 'recovery')
    bSend(
      plan.id,
      'user',
      {
        type: 'decide',
        cardId: recCard.id,
        version: recCard.version,
        approve: true,
        confirmedStopped: true,
        oldRunId: coreAudit.oldRunId,
        stoppedRunIds: coreAudit.requiredRunIds,
        evidenceDigest: coreAudit.evidence.evidenceDigest,
      },
      randomUUID(),
      { recoverySnapshots: snaps },
    )
    gateB.resolve()
    await assert.rejects(pB)
    budgetProgress.close()
    // Reopen budget core DB to verify persisted recoverySnapshots replay cleanly
    budgetProgress = new Progress(budgetCoreDb, {
      workspaceId: 'mock-v1-budget',
      deviceId: 'local',
      tools: [],
      requireRecoverySnapshots: true,
    })
    assert.equal(budgetProgress.show(plan.id).nodes[0].runs[0].reason, 'budget')
    emit({
      case: 'R01-budget-interrupted-reconciled-prefix-and-trusted-recovery',
      source: 'simulated_core_integration',
      priorReason: budgetProgress.show(plan.id).nodes[0].runs[0].reason,
      reviewRunIds: review.runIds,
      coreAuditRequiredRunIds: coreAudit.requiredRunIds,
      approvedWithTrustedSnapshots: true,
      reopenedCoreReplayOk: true,
    })
    budgetProgress.close()
    p.close()
  }

  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
} finally {
  progress.close()
  rmSync(dir, { recursive: true, force: true })
}
