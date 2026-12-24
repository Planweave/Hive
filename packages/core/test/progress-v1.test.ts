import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, test } from 'vitest'
import {
  Progress,
  ProgressError,
  auditRecovery,
  copyReplanSeed,
  evaluateDecision,
  extractReconciliationProof,
  inspectEvents,
  project,
  replay,
  verifyReconciliationProof,
  type Card,
  type DecisionBasis,
  type DecisionSpec,
  type Event,
  type NodeInput,
  type PlanInput,
  type RecoverySnapshot,
  type Request,
  type Result,
} from '../src/progress/index.js'

const dbs: Progress[] = []
const dirs: string[] = []

afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const sha = (text: string) => createHash('sha256').update(text).digest('hex')

function tempDir(prefix = 'hive-v1-core-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function dbFile() {
  return join(tempDir(), 'events.db')
}

function node(id: string, extra: Partial<NodeInput> = {}): NodeInput {
  return {
    ...(extra.executor || extra.capability || extra.type ? {} : { kind: 'ai' as const }),
    id,
    title: '【模拟】' + id,
    policy: '交付',
    why: '【模拟】推进计划目标',
    gate: '【模拟】核对依据',
    dependsOn: [],
    ...extra,
  }
}

function v1Plan(id: string, nodes: NodeInput[], extra: Partial<PlanInput> = {}): PlanInput {
  return {
    id,
    draftId: id,
    draftRevision: 1,
    origin: 'new',
    ruleVersion: 'hive-v1',
    mode: 'delivery',
    name: '【模拟】收款工具调研',
    goal: '【模拟】调研三款收款工具并给出一页建议',
    success: '【模拟】交付经核对的一页选型建议',
    budget: { tokens: 20000, activeMinutes: 60 },
    authorization: {
      capabilities: ['ai.compose', 'human.choose', 'human.signoff', 'verify.review'],
      denyToolTags: ['purchase', 'external_write'],
      scope: 'simulation',
    },
    nodes,
    ...extra,
  }
}

function makeResult(name: string, extraArtifacts?: { path: string; body: string }[]): Result {
  const items = extraArtifacts ?? [{ path: `mock/${name}.txt`, body: `【模拟】正文:${name}` }]
  return {
    summary: `【模拟】${name}`,
    artifacts: items.map(a => ({ path: a.path, sha256: sha(a.body) })),
  }
}

function openHarness(file = ':memory:', planId = 'p1', startIso = '2026-12-22T10:00:00+08:00') {
  let nowMs = Date.parse(startIso)
  const db = new Progress(file, {
    workspaceId: 'simulation',
    deviceId: 'core-test',
    now: () => new Date(nowMs).toISOString(),
    tools: [
      { id: 'verify.review', tags: ['local'] },
      { id: 'read', tags: ['local'] },
      { id: 'web.search', tags: ['network'] },
      { id: 'browser.read', tags: ['network'] },
      { id: 'purchase.report', tags: ['purchase'] },
    ],
  })
  dbs.push(db)
  let seq = 0
  const view = (id = planId) => db.show(id)
  const get = (nodeId: string, id = planId) => view(id).nodes.find(n => n.id === nodeId)!
  const send = (request: Request, key?: string, id = planId) =>
    db.apply(id, key ?? `req-${id}-${++seq}-${db.events(id).length}`, request)
  const card = (kind: Card['kind'], id = planId) => view(id).cards.find(c => c.kind === kind)
  const confirm = (id = planId, key?: string, extra: Record<string, unknown> = {}) => {
    const c = card('plan', id)!
    const v = view(id)
    return send(
      {
        actor: 'user',
        command: {
          type: 'decide',
          cardId: c.id,
          version: c.version,
          approve: true,
          ...(v.draftId !== undefined && { draftId: v.draftId }),
          ...(v.draftRevision !== undefined && { draftRevision: v.draftRevision }),
          ...(v.deliverables !== undefined && { deliverables: v.deliverables }),
          ...(v.budget !== undefined && { budget: v.budget }),
          ...(v.authorization !== undefined && { authorization: v.authorization }),
          ...extra,
        },
      },
      key,
      id,
    )
  }
  const dispatch = (nodeId: string, id = planId, key?: string) =>
    send({ actor: 'system', command: { type: 'dispatch', nodeId, revision: view(id).revision } }, key, id).eventId
  const submit = (nodeId: string, runId: string, out = makeResult(`${nodeId}-${runId}`), id = planId) =>
    send({ actor: 'worker', command: { type: 'submit', nodeId, runId, result: out } }, undefined, id)
  const verify = (nodeId: string, runId: string, ok = true, reason = '【模拟】检查通过', id = planId) =>
    send({ actor: 'system', command: { type: 'verify', nodeId, runId, ok, reason, usage: { tokens: 100 } } }, undefined, id)
  const complete = (nodeId: string, out?: Result, id = planId) => {
    const runId = get(nodeId, id).runId ?? dispatch(nodeId, id)
    submit(nodeId, runId, out ?? makeResult(`${nodeId}-${runId}`), id)
    verify(nodeId, runId, true, '【模拟】检查通过', id)
    return runId
  }
  const tick = (minutes: number, id = planId) => {
    nowMs += minutes * 60000
    send({ actor: 'system', command: { type: 'tick' } }, undefined, id)
  }
  return { db, view, get, send, card, confirm, dispatch, submit, verify, complete, tick, advanceClock: (m: number) => { nowMs += m * 60000 } }
}

const basisV1: DecisionBasis = {
  summary: '费用优先选工具 A，速度优先选工具 B。',
  columns: ['工具', '月费', '到账时间'],
  rows: [
    ['工具 A', '100 元', 'T+1'],
    ['工具 B', '300 元', 'T+0'],
  ],
  sources: ['【模拟】三款工具报价汇总 v1'],
}

function tradeoffDecision(extra: Partial<DecisionSpec> = {}): DecisionSpec {
  return {
    questionVersion: 1,
    evidenceVersion: 'ev-1',
    prompt: 'A 每月省 200 元，B 早一天到账。你更看重哪一项？',
    recommendation: '如果晚一天不影响周转，建议选 A。',
    recommendedOptionId: 'A',
    hint: '仅记录本次计划内有效的偏好',
    scope: 'plan',
    allowFreeReply: true,
    allowCorrection: true,
    options: [
      {
        id: 'A',
        label: '每月省 200 元',
        note: '每月省 200 元',
        preferenceDimension: 'cost',
        metrics: { fee: 100, arrivalDays: 1, sameDay: false },
        ranks: { cost: 1, speed: 2 },
      },
      {
        id: 'B',
        label: '提前一天到账',
        note: '提前一天到账',
        preferenceDimension: 'speed',
        metrics: { fee: 300, arrivalDays: 0, sameDay: true },
        ranks: { cost: 2, speed: 1 },
      },
    ],
    profiles: [
      { id: 'cost', label: '费用优先', winnerOptionId: 'A' },
      { id: 'speed', label: '速度优先', winnerOptionId: 'B' },
    ],
    basis: basisV1,
    ...extra,
  }
}

function dominantADecision(evidenceVersion = 'ev-2', extra: Partial<DecisionSpec> = {}): DecisionSpec {
  return {
    questionVersion: 1,
    evidenceVersion,
    prompt: 'A 费用更低且同为当天到账。',
    recommendation: '推荐 A（月费 100 元且 T+0 当天到账）',
    recommendedOptionId: 'A',
    scope: 'plan',
    allowFreeReply: true,
    allowCorrection: true,
    options: [
      {
        id: 'A',
        label: '每月省 200 元',
        note: '每月省 200 元',
        preferenceDimension: 'cost',
        metrics: { fee: 100, arrivalDays: 0, sameDay: true },
        ranks: { cost: 1, speed: 1 },
      },
      {
        id: 'B',
        label: '提前一天到账',
        note: '提前一天到账',
        preferenceDimension: 'speed',
        metrics: { fee: 300, arrivalDays: 0, sameDay: true },
        ranks: { cost: 2, speed: 2 },
      },
    ],
    profiles: [
      { id: 'cost', label: '费用优先', winnerOptionId: 'A' },
      { id: 'speed', label: '速度优先', winnerOptionId: 'A' },
    ],
    basis: {
      summary: 'A 费用更低且在本次交易条件下同为当天到账，不同偏好均指向 A。',
      columns: ['工具', '月费', '到账时间'],
      rows: [
        ['工具 A', '100 元', 'T+0'],
        ['工具 B', '300 元', 'T+0'],
      ],
      sources: ['【模拟】最新条款核对记录 ' + evidenceVersion],
    },
    ...extra,
  }
}

describe('确认前校验、范围锁定与来源隔离（P01–P04）', () => {
  test('P01 全部漏填与部分漏填均不滑入历史流程，每版至多补齐一次且不得扩大范围，校验通过前零执行', () => {
    for (const partial of [false, true]) {
      const h = openHarness()
      h.send({
        actor: 'chief',
        command: {
          type: 'create',
          plan: v1Plan('p1', [
            node('n1', { policy: '探索', ...(partial && { purpose: 'material' }) }),
            node('n2', { policy: '交付', dependsOn: ['n1'] }),
          ]),
        },
      })
      const before = h.view()
      expect(before.ruleVersion).toBe('hive-v1')
      expect(before.origin).toBe('new')
      expect(before.validation?.status).toBe('needs_repair')
      expect(before.validation?.canConfirm).toBe(false)
      expect(before.validation?.missing?.map(m => m.nodeId)).toEqual(partial ? ['n2'] : ['n1', 'n2'])
      expect(before.planningCalls).toBe(1)
      expect(before.executionCount).toBe(0)
      expect(() => h.confirm()).toThrow('VALIDATION_REQUIRED')
      expect(() => h.dispatch('n1')).toThrow('NOT_ACTIVE')

      if (partial) {
        // Attempting to overwrite an already-specified purpose violates repair scope.
        expect(() =>
          h.send({
            actor: 'chief',
            command: {
              type: 'repairDraft',
              baseDraftRevision: 1,
              patches: [{ nodeId: 'n1', purpose: 'deliverable' }],
            },
          }),
        ).toThrow('REPAIR_SCOPE_VIOLATION')
      }

      // Single bounded auto-repair fills only missing purpose fields.
      h.send({
        actor: 'chief',
        command: {
          type: 'repairDraft',
          baseDraftRevision: 1,
          patches: partial
            ? [{ nodeId: 'n2', purpose: 'deliverable' }]
            : [
                { nodeId: 'n1', purpose: 'material' },
                { nodeId: 'n2', purpose: 'deliverable' },
              ],
        },
      })
      const repaired = h.view()
      expect(repaired.validation?.status).toBe('valid')
      expect(repaired.validation?.canConfirm).toBe(true)
      expect(repaired.validation?.repairCount).toBe(1)
      expect(repaired.planningCalls).toBe(2)
      expect(repaired.executionCount).toBe(0)
      expect(repaired.deliverables?.map(d => d.nodeId)).toEqual(['n2'])

      // Second repair on the same draft version is strictly forbidden.
      expect(() =>
        h.send({
          actor: 'chief',
          command: { type: 'repairDraft', baseDraftRevision: 1, patches: [] },
        }),
      ).toThrow('REPAIR_LIMIT_EXCEEDED')

      h.confirm()
      expect(h.view().stage).toBe('active')
      expect(h.view().confirmation?.deliverables.map(d => d.nodeId)).toEqual(['n2'])
    }
  })

  test('P02 补齐后仍有两种交付解释时保持待澄清，确认前零执行，SQLite 重开保留草稿', () => {
    const file = dbFile()
    const h = openHarness(file)
    h.send({
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p1', [
          node('table', { policy: '探索' }),
          node('memo', { policy: '交付', dependsOn: ['table'] }),
        ]),
      },
    })
    h.send({
      actor: 'chief',
      command: {
        type: 'repairDraft',
        baseDraftRevision: 1,
        patches: [
          { nodeId: 'table', purpose: 'material' },
          { nodeId: 'memo', purpose: 'deliverable' },
        ],
        clarification: {
          question: '本次最终需要签收交付哪些文件？',
          choices: ['仅交付一页选型建议（对比表作依据）', '同时交付选型建议与三款工具对比表'],
        },
      },
    })
    const beforeReopen = h.view()
    expect(beforeReopen.validation?.status).toBe('needs_clarification')
    expect(beforeReopen.validation?.canConfirm).toBe(false)
    expect(beforeReopen.executionCount).toBe(0)
    expect(() => h.confirm()).toThrow('VALIDATION_REQUIRED')

    dbs.pop()!.close()
    const reopened = openHarness(file)
    expect(reopened.view()).toEqual(beforeReopen)
    expect(() => reopened.confirm()).toThrow('VALIDATION_REQUIRED')
  })

  test('P03 / P04 改口后迟到旧响应不覆盖新稿，确认锁清单/预算/授权且重复确认只启动一次，禁止伪造历史来源', () => {
    const h = openHarness()
    // Reject spoofed provenance from client
    expect(() =>
      h.send({
        actor: 'chief',
        command: {
          type: 'create',
          plan: v1Plan('p1', [node('a', { purpose: 'deliverable' })], {
            origin: 'history',
          }),
        },
      }),
    ).toThrow('FORBIDDEN_SOURCE')
    expect(() =>
      h.send({
        actor: 'chief',
        command: {
          type: 'create',
          plan: v1Plan('p1', [node('a', { purpose: 'deliverable' })], {
            clientProvidedRuleVersion: 'legacy-r2',
          }),
        },
      }),
    ).toThrow('FORBIDDEN_SOURCE')

    h.send({
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p1', [
          node('table', { purpose: 'material', policy: '探索' }),
          node('memo', { purpose: 'deliverable', dependsOn: ['table'] }),
        ]),
      },
    })
    const stalePlanCard = h.card('plan')!

    // User revises scope: both table and memo are now deliverables
    h.send({
      actor: 'chief',
      command: {
        type: 'reviseDraft',
        baseDraftRevision: 1,
        plan: v1Plan('p1', [
          node('table', { purpose: 'deliverable', policy: '交付' }),
          node('memo', { purpose: 'deliverable', dependsOn: ['table'] }),
        ]),
      },
    })
    expect(h.view().draftRevision).toBe(2)
    expect(h.view().origin).toBe('revise')
    expect(h.view().deliverables?.map(d => d.nodeId)).toEqual(['table', 'memo'])

    // Stale repair or stale revise for draftRevision=1 is rejected without overwriting v2
    expect(() =>
      h.send({
        actor: 'chief',
        command: {
          type: 'repairDraft',
          baseDraftRevision: 1,
          patches: [{ nodeId: 'table', purpose: 'material' }],
        },
      }),
    ).toThrow('STALE_DRAFT')
    expect(() =>
      h.send({
        actor: 'chief',
        command: {
          type: 'reviseDraft',
          baseDraftRevision: 1,
          plan: v1Plan('p1', [node('memo', { purpose: 'deliverable' })]),
        },
      }),
    ).toThrow('STALE_DRAFT')

    // Old confirmation card from v1 is invalid; mismatched deliverables on v2 are rejected
    expect(() =>
      h.send({
        actor: 'user',
        command: { type: 'decide', cardId: stalePlanCard.id, version: stalePlanCard.version, approve: true },
      }),
    ).toThrow('STALE_CARD')
    expect(() =>
      h.confirm('p1', 'bad-scope', {
        deliverables: [{ nodeId: 'memo', title: '【模拟】memo', purpose: 'deliverable', kind: 'ai' }],
      }),
    ).toThrow('SCOPE_MISMATCH')

    // Valid confirm locks v2 scope; identical requestId is idempotent; new requestId rejected
    const first = h.confirm('p1', 'confirm-v2')
    const exactCmd = h.db.events('p1').at(-1)!
    const retryReq: Request = { actor: exactCmd.actor, command: exactCmd.command } as Request
    const retry = h.db.apply('p1', 'confirm-v2', retryReq)
    expect(first.duplicate).toBe(false)
    expect(retry.duplicate).toBe(true)
    expect(retry.eventId).toBe(first.eventId)
    expect(() => h.db.apply('p1', 'confirm-v2-new-key', retryReq)).toThrow('STALE_CARD')
    expect(h.view().planningCalls).toBe(2)
    expect(h.view().executionCount).toBe(0)
  })
})

describe('调研中的判断与依赖调度（Q01–Q10）', () => {
  test('Q01 不同偏好下的推荐一致：不提问，保留依据并直接推进建议撰写', () => {
    const h = openHarness()
    h.send({
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p1', [
          node('decide', {
            kind: 'decision',
            policy: '反馈',
            decision: dominantADecision('ev-1'),
          }),
          node('write', { purpose: 'deliverable', dependsOn: ['decide'], minutes: 3 }),
        ]),
      },
    })
    h.confirm()
    const v = h.view()
    expect(v.inbox.decisions).toEqual([])
    expect(v.nodes.find(n => n.id === 'decide')?.phase).toBe('done')
    expect(v.nodes.find(n => n.id === 'decide')?.decisionRecord).toMatchObject({
      actor: 'system',
      outcome: 'auto_resolved',
      recommendedOptionId: 'A',
      evidenceVersion: 'ev-1',
    })
    expect(v.dispatchable).toEqual(['write'])
    const pkt = h.db.packet('p1', 'write')
    expect(pkt).toBeNull()
    const run = h.dispatch('write')
    expect(h.db.packet('p1', 'write')?.inputs[0]?.answer).toBe('每月省 200 元')
    expect(h.view().executionCount).toBe(1)
    h.submit('write', run)
    h.verify('write', run)
    expect(h.card('signoff')?.targets).toEqual(['write'])
  })

  test('Q02 推荐不同且无已有偏好：只问一次，支持自然语言条件回复且仅作本次计划内偏好', () => {
    const h = openHarness()
    h.send({
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p1', [
          node('shared', { purpose: 'material', reusable: true, policy: '探索', minutes: 4 }),
          node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffDecision() }),
          node('write', { purpose: 'deliverable', dependsOn: ['shared', 'decide'], minutes: 3 }),
        ]),
      },
    })
    h.confirm()
    const askCard = h.card('decision')!
    expect(askCard).toBeDefined()
    expect(h.view().inbox.decisions).toHaveLength(1)
    expect(h.view().dispatchable).toEqual(['shared'])

    // Missing questionVersion/evidenceVersion is rejected on versioned decision card
    expect(() =>
      h.send({
        actor: 'user',
        command: { type: 'decide', cardId: askCard.id, version: askCard.version, approve: true, note: '每月省 200 元' },
      }),
    ).toThrow('DECISION_VERSION_REQUIRED')

    // User answers with natural-language conditional rule
    h.send({
      actor: 'user',
      command: {
        type: 'decide',
        cardId: askCard.id,
        version: askCard.version,
        approve: true,
        note: '只要周五前能到账就选便宜的',
        questionVersion: 1,
        evidenceVersion: 'ev-1',
        condition: { id: 'by-friday', field: 'arrivalDays', operator: 'lte', value: 2, label: '周五前到账' },
      },
    })
    const after = h.view()
    expect(after.inbox.decisions).toEqual([])
    expect(after.preferences?.[0]).toMatchObject({ scope: 'plan', source: 'user_decision' })
    expect(after.nodes.find(n => n.id === 'decide')?.decisionRecord).toMatchObject({
      actor: 'user',
      outcome: 'answered',
      selectedOptionId: 'A',
      scope: 'plan',
    })
  })

  test('Q03 已有硬性要求或偏好足够：按原要求直接筛选 B 并引用依据，0 次提问', () => {
    const h = openHarness()
    h.send({
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan(
          'p1',
          [
            node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffDecision() }),
            node('write', { purpose: 'deliverable', dependsOn: ['decide'], minutes: 3 }),
          ],
          {
            hardConstraints: [
              { id: 'same-day', field: 'sameDay', operator: 'eq', value: true, label: '必须当天到账' },
            ],
          },
        ),
      },
    })
    h.confirm()
    const v = h.view()
    expect(v.inbox.decisions).toEqual([])
    const dec = v.nodes.find(n => n.id === 'decide')!
    expect(dec.phase).toBe('done')
    expect(dec.decisionRecord).toMatchObject({
      outcome: 'auto_resolved',
      recommendedOptionId: 'B',
    })
    expect(dec.decisionRecord?.reason).toContain('硬性要求')
    expect(v.dispatchable).toEqual(['write'])
  })

  test('Q04 证据缺失或口径不一：不强问偏好，先补证；仍不明确时保留缺口不虚构比较', () => {
    const h = openHarness()
    const gapSpec = tradeoffDecision({
      basis: {
        ...basisV1,
        gap: '工具 B 报价未含跨境手续费，口径不可比',
      },
    })
    h.send({
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p1', [
          node('gather', { purpose: 'material', reusable: true, policy: '探索', minutes: 2 }),
          node('decide', { kind: 'decision', policy: '反馈', decision: gapSpec }),
          node('write', { purpose: 'deliverable', dependsOn: ['gather', 'decide'], minutes: 3 }),
        ]),
      },
    })
    h.confirm()
    expect(h.view().inbox.decisions).toEqual([])
    expect(h.get('decide').phase).toBe('waiting_external')
    expect(h.get('decide').waiting?.reason).toContain('缺少可比证据')
    expect(h.view().dispatchable).toEqual(['gather'])

    // Authorized supplement still lacks comparable quote -> keep gap visible, no fabricated comparison
    h.complete('gather')
    h.send({
      actor: 'system',
      command: {
        type: 'updateEvidence',
        nodeId: 'decide',
        decision: tradeoffDecision({
          evidenceVersion: 'ev-2',
          basis: { ...basisV1, gap: '仍缺工具 B 阶梯费率说明' },
        }),
      },
    })
    expect(h.view().inbox.decisions).toEqual([])
    expect(h.get('decide').phase).toBe('waiting_external')
    expect(h.get('decide').waiting?.reason).toContain('阶梯费率')

    // Once comparable evidence arrives, asks once cleanly
    h.send({
      actor: 'system',
      command: {
        type: 'updateEvidence',
        nodeId: 'decide',
        decision: tradeoffDecision({ evidenceVersion: 'ev-3' }),
      },
    })
    expect(h.view().inbox.decisions).toHaveLength(1)
    expect(h.get('decide').phase).toBe('waiting_human')
  })

  test('Q05 回答、SQLite 重启和证据更新：选择可回查，仅重算受影响分支，过期回答不生效', () => {
    const file = dbFile()
    const h = openHarness(file)
    h.send({
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p1', [
          node('unrelated', { purpose: 'material', reusable: true, policy: '探索', minutes: 2 }),
          node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffDecision() }),
          node('write', { purpose: 'deliverable', dependsOn: ['decide'], minutes: 3 }),
        ]),
      },
    })
    h.confirm()
    const unrelatedRun = h.complete('unrelated')
    const c1 = h.card('decision')!
    h.send({
      actor: 'user',
      command: {
        type: 'decide',
        cardId: c1.id,
        version: c1.version,
        approve: true,
        note: '提前一天到账',
        questionVersion: 1,
        evidenceVersion: 'ev-1',
      },
    })
    const firstWriteRun = h.complete('write')
    // Close and reopen SQLite: choice & basis remain verifiable
    dbs.pop()!.close()
    const h2 = openHarness(file)
    expect(h2.get('decide').decisionRecord).toMatchObject({
      actor: 'user',
      selectedOptionId: 'B',
      evidenceVersion: 'ev-1',
    })

    // Evidence updates: A now ALSO arrives same-day and is cheaper -> only affected branch ('write') recomputes, 'unrelated' stays done v1!
    h2.send({
      actor: 'system',
      command: {
        type: 'updateEvidence',
        nodeId: 'decide',
        decision: dominantADecision('ev-2'),
        reason: '核实 A 也支持 T+0 当天到账',
      },
    })
    expect(h2.get('unrelated').current).toBe(unrelatedRun)
    expect(h2.get('unrelated').runs).toHaveLength(1)
    expect(h2.get('write').phase).toBe('ready')
    expect(h2.get('write').version).toBe(2)

    // Now suppose evidence introduces a brand-new trade-off (C vs A) beyond prior preference -> asks v2; stale ev-1/q1 answer fails!
    const newTradeoff = tradeoffDecision({
      questionVersion: 2,
      evidenceVersion: 'ev-3',
      prompt: '新增选项 C 零月费但仅支持 T+2，与 A 对比如何选择？',
      options: [
        { id: 'A', label: 'A：月费 100 元 T+0', note: 'A：月费 100 元 T+0', preferenceDimension: 'balanced', ranks: { balance: 1, zeroFee: 2 } },
        { id: 'C', label: 'C：零月费 T+2', note: 'C：零月费 T+2', preferenceDimension: 'zeroFee', ranks: { balance: 2, zeroFee: 1 } },
      ],
      profiles: [
        { id: 'balance', label: '周转均衡', winnerOptionId: 'A' },
        { id: 'zeroFee', label: '零月费', winnerOptionId: 'C' },
      ],
    })
    h2.send({
      actor: 'system',
      command: { type: 'updateEvidence', nodeId: 'decide', decision: newTradeoff },
    })
    const c2 = h2.card('decision')!
    expect(c2.decision?.questionVersion).toBe(2)
    expect(() =>
      h2.send({
        actor: 'user',
        command: {
          type: 'decide',
          cardId: c2.id,
          version: c2.version,
          approve: true,
          note: 'A：月费 100 元 T+0',
          questionVersion: 1,
          evidenceVersion: 'ev-3',
        },
      }),
    ).toThrow('STALE_QUESTION_VERSION')
    expect(() =>
      h2.send({
        actor: 'user',
        command: {
          type: 'decide',
          cardId: c2.id,
          version: c2.version,
          approve: true,
          note: 'A：月费 100 元 T+0',
          questionVersion: 2,
          evidenceVersion: 'ev-1',
        },
      }),
    ).toThrow('STALE_EVIDENCE_VERSION')
    expect(firstWriteRun).toBeTruthy()
  })

  test('Q06 等待时可复用与不可复用任务并存：仅推进已授权共用材料，暂停结论与选项专属动作且选偏好不授权购买', () => {
    const h = openHarness()
    h.send({
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p1', [
          node('shared_quotes', { purpose: 'material', reusable: true, policy: '探索', minutes: 4 }),
          node('non_reusable_draft', { purpose: 'material', reusable: false, policy: '探索', minutes: 3 }),
          node('uncertain_deliverable', { purpose: 'deliverable', policy: '交付', minutes: 5 }),
          node('buy_report_for_b', {
            purpose: 'material',
            optionExclusive: true,
            requiresExplicitAuthorization: true,
            policy: '探索',
            minutes: 2,
          }),
          node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffDecision() }),
          node('write', { purpose: 'deliverable', dependsOn: ['shared_quotes', 'decide'], minutes: 3 }),
        ]),
      },
    })
    h.confirm()
    // While decision is waiting: ONLY shared_quotes is dispatchable!
    expect(h.view().dispatchable).toEqual(['shared_quotes'])
    expect(() => h.dispatch('non_reusable_draft')).toThrow('NOT_READY')
    expect(() => h.dispatch('uncertain_deliverable')).toThrow('NOT_READY')
    expect(() => h.dispatch('buy_report_for_b')).toThrow('NOT_READY')
    expect(() => h.dispatch('write')).toThrow('NOT_READY')

    // Complete shared material & answer preference
    h.complete('shared_quotes')
    const c = h.card('decision')!
    h.send({
      actor: 'user',
      command: {
        type: 'decide',
        cardId: c.id,
        version: c.version,
        approve: true,
        note: '提前一天到账',
        questionVersion: 1,
        evidenceVersion: 'ev-1',
      },
    })
    // Preference selection unlocks normal downstream/deferred work, but STILL does NOT authorize buy_report_for_b!
    expect(h.view().dispatchable).toContain('write')
    expect(h.view().dispatchable).not.toContain('buy_report_for_b')
    expect(() => h.dispatch('buy_report_for_b')).toThrow('NOT_READY')
  })

  test.each(['shared-first', 'reply-first'] as const)(
    'Q07 共用材料先完成或用户先回复（%s）：只在条件齐备后启动一次结论，复用材料、分离等待时长并更新估时与延期风险',
    order => {
      const h = openHarness(':memory:', 'p1', '2026-12-22T10:00:00+08:00')
      h.send({
        actor: 'chief',
        command: {
          type: 'create',
          plan: v1Plan(
            'p1',
            [
              node('shared', { purpose: 'material', reusable: true, policy: '探索', minutes: 5 }),
              node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffDecision() }),
              node('write', { purpose: 'deliverable', dependsOn: ['shared', 'decide'], minutes: 3 }),
            ],
            { deadline: '2026-12-22T10:07:00+08:00' },
          ),
        },
      })
      h.confirm()
      expect(h.view().eta).toBe('待选择后更新')
      const sharedRun = h.dispatch('shared')
      h.tick(5)
      expect(h.view().usage.activeMinutes).toBe(5)

      const reply = () => {
        const c = h.card('decision')!
        h.send({
          actor: 'user',
          command: {
            type: 'decide',
            cardId: c.id,
            version: c.version,
            approve: true,
            note: '提前一天到账',
            questionVersion: 1,
            evidenceVersion: 'ev-1',
          },
        })
      }

      if (order === 'shared-first') {
        h.submit('shared', sharedRun)
        h.verify('shared', sharedRun)
        // Waiting duration after shared finishes is tracked in waitMinutes, NOT activeMinutes
        h.tick(5)
        const waitingView = h.view()
        expect(waitingView.dispatchable).toEqual([])
        expect(waitingView.eta).toBe('选择后约 3 分钟')
        expect(waitingView.waitMinutes).toBe(5)
        expect(waitingView.usage.activeMinutes).toBe(5)
        expect(waitingView.deadline).toBe('2026-12-22T10:07:00+08:00')
        expect(waitingView.deadlineAtRisk).toBe(true)
        reply()
      } else {
        // User replies BEFORE shared finishes -> write MUST still wait for shared!
        reply()
        expect(h.view().dispatchable).toEqual([])
        expect(() => h.dispatch('write')).toThrow('NOT_READY')
        h.submit('shared', sharedRun)
        h.verify('shared', sharedRun)
      }

      // Now both prerequisites are satisfied -> write unlocks ONCE and reuses shared output
      const readyView = h.view()
      expect(readyView.dispatchable).toEqual(['write'])
      expect(readyView.eta).toBe('约 3 分钟')
      const writeRun = h.dispatch('write')
      const pkt = h.db.packet('p1', 'write')!
      expect(pkt.inputs.find(i => i.id === 'shared')?.output?.runId).toBe(sharedRun)
      expect(pkt.inputs.find(i => i.id === 'decide')?.answer).toBe('提前一天到账')
      h.submit('write', writeRun)
      h.verify('write', writeRun)
      expect(h.get('shared').runs).toHaveLength(1)
      expect(h.get('write').runs).toHaveLength(1)
    },
  )

  test('Q08 补证后取舍消失：系统撤回问题、移除待办、继续撰写且永不记为用户偏好或批准', () => {
    const file = dbFile()
    const h = openHarness(file)
    h.send({
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p1', [
          node('shared', { purpose: 'material', reusable: true, policy: '探索', minutes: 2 }),
          node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffDecision() }),
          node('write', { purpose: 'deliverable', dependsOn: ['shared', 'decide'], minutes: 3 }),
        ]),
      },
    })
    h.confirm()
    h.complete('shared')
    const askCard = h.card('decision')!
    const dominant = dominantADecision('ev-2')

    h.send({
      actor: 'system',
      command: {
        type: 'withdrawDecision',
        cardId: askCard.id,
        version: askCard.version,
        questionVersion: 1,
        evidenceVersion: 'ev-2',
        reason: '已核实 A 在本次交易条件下也能当天到账，每月还省 200 元',
        recommendation: '继续按 A 撰写建议',
        recommendedOptionId: 'A',
        basis: dominant.basis,
        decision: dominant,
      },
    })

    const after = h.view()
    expect(after.inbox.decisions).toEqual([])
    expect(after.withdrawals).toHaveLength(1)
    expect(after.withdrawals?.[0]).toMatchObject({
      nodeId: 'decide',
      actor: 'system',
      questionVersion: 1,
      evidenceVersion: 'ev-2',
    })
    // System withdrawal must NEVER be recorded as user preference or signoff approval
    expect(after.preferences ?? []).toEqual([])
    expect(after.signed).toEqual([])
    expect(after.dispatchable).toEqual(['write'])

    h.complete('write')
    expect(h.card('signoff')?.targets).toEqual(['write'])

    // SQLite restart: no old decision card reappears, withdrawal record preserved
    dbs.pop()!.close()
    const reopened = openHarness(file)
    expect(reopened.view().inbox.decisions).toEqual([])
    expect(reopened.view().withdrawals).toEqual(after.withdrawals)
  })

  test('Q09 证据仍有冲突或用户要求亲自决定：禁止自动撤回，复用原节点不重复建待办', () => {
    // Part A: requireUserDecision=true stays waiting even when all preference orders agree
    const hUser = openHarness()
    hUser.send({
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p1', [
          node('decide', {
            kind: 'decision',
            policy: '反馈',
            requireUserDecision: true,
            decision: dominantADecision('ev-1', { requireUserDecision: true }),
          }),
          node('write', { purpose: 'deliverable', dependsOn: ['decide'], minutes: 3 }),
        ]),
      },
    })
    hUser.confirm()
    const userCard = hUser.card('decision')!
    expect(userCard).toBeDefined()
    expect(hUser.view().dispatchable).toEqual([])
    expect(() =>
      hUser.send({
        actor: 'system',
        command: {
          type: 'withdrawDecision',
          cardId: userCard.id,
          version: userCard.version,
          questionVersion: 1,
          evidenceVersion: 'ev-2',
          reason: '试图代撤回',
          recommendation: 'A',
          basis: dominantADecision('ev-2').basis,
          decision: dominantADecision('ev-2'),
        },
      }),
    ).toThrow('USER_DECISION_REQUIRED')
    expect(hUser.view().inbox.decisions).toHaveLength(1)

    // Part B: Conflicting evidence cannot auto-withdraw and reuses the single node & card
    const hConflict = openHarness()
    hConflict.send({
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p1', [
          node('decide', {
            kind: 'decision',
            policy: '反馈',
            decision: tradeoffDecision({
              basis: { ...basisV1, conflict: '官网费率 0.6% 与销售邮件 0.45% 冲突，待核实' },
            }),
          }),
          node('write', { purpose: 'deliverable', dependsOn: ['decide'], minutes: 3 }),
        ]),
      },
    })
    hConflict.confirm()
    const conflictCard = hConflict.card('decision')!
    expect(conflictCard.decision?.basis.conflict).toContain('冲突')
    expect(() =>
      hConflict.send({
        actor: 'system',
        command: {
          type: 'withdrawDecision',
          cardId: conflictCard.id,
          version: conflictCard.version,
          questionVersion: 1,
          evidenceVersion: 'ev-2',
          reason: '强行撤回',
          recommendation: 'A',
          basis: { ...basisV1, conflict: '仍有冲突待核实' },
        },
      }),
    ).toThrow('WITHDRAWAL_NOT_ALLOWED')

    // Updating conflict details reuses the same node & single card (no duplicate todo)
    hConflict.send({
      actor: 'system',
      command: {
        type: 'updateEvidence',
        nodeId: 'decide',
        decision: tradeoffDecision({
          evidenceVersion: 'ev-2',
          basis: { ...basisV1, conflict: '需核实退款手续费是否另计' },
        }),
      },
    })
    expect(hConflict.view().inbox.decisions).toHaveLength(1)
    expect(hConflict.card('decision')?.nodeId).toBe('decide')
    expect(hConflict.card('decision')?.decision?.questionVersion).toBe(2)
    expect(hConflict.card('decision')?.decision?.basis.conflict).toContain('退款手续费')
  })

  test.each(['answer-first', 'withdraw-first'] as const)(
    'Q10 回答与撤回同时发生（%s）：归属准确、撰写只启动一次、SQLite 重启不弹旧问题',
    order => {
      const file = dbFile()
      const h = openHarness(file)
      h.send({
        actor: 'chief',
        command: {
          type: 'create',
          plan: v1Plan('p1', [
            node('shared', { purpose: 'material', reusable: true, policy: '探索', minutes: 2 }),
            node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffDecision() }),
            node('write', { purpose: 'deliverable', dependsOn: ['shared', 'decide'], minutes: 3 }),
          ]),
        },
      })
      h.confirm()
      h.complete('shared')
      const c = h.card('decision')!
      const dominant = dominantADecision('ev-2')

      const answerReq: Request = {
        actor: 'user',
        command: {
          type: 'decide',
          cardId: c.id,
          version: c.version,
          approve: true,
          note: '提前一天到账',
          questionVersion: 1,
          evidenceVersion: 'ev-1',
        },
      }
      const withdrawReq: Request = {
        actor: 'system',
        command: {
          type: 'withdrawDecision',
          cardId: c.id,
          version: c.version,
          questionVersion: 1,
          evidenceVersion: 'ev-2',
          reason: '已核实 A 也支持当天到账且月省 200 元',
          recommendation: '推荐 A',
          recommendedOptionId: 'A',
          basis: dominant.basis,
          decision: dominant,
        },
      }

      if (order === 'answer-first') {
        h.send(answerReq, 'ans-1')
        expect(() => h.send(withdrawReq, 'wd-1')).toThrow('ALREADY_DECIDED')
        // System then updates evidence using user's saved answer -> recomputes cleanly before write runs
        h.send({
          actor: 'system',
          command: { type: 'updateEvidence', nodeId: 'decide', decision: dominant },
        })
        expect(h.get('decide').decisionRecord?.actor).toBe('user')
        expect(h.view().withdrawals ?? []).toEqual([])
      } else {
        h.send(withdrawReq, 'wd-1')
        let caught: unknown
        try {
          h.send(answerReq, 'ans-1')
        } catch (err) {
          caught = err
        }
        expect(caught).toBeInstanceOf(ProgressError)
        if (caught instanceof ProgressError) {
          expect(caught.code).toBe('QUESTION_WITHDRAWN')
          expect(caught.withdrawal?.actor).toBe('system')
          expect(caught.withdrawal?.reason).toContain('当天到账')
        }
        expect(h.view().preferences ?? []).toEqual([])
        expect(h.get('decide').decisionRecord?.actor).toBe('system')
      }

      // In BOTH orders: write runs exactly ONCE
      const writeRun = h.complete('write')
      expect(h.get('write').runs).toHaveLength(1)
      expect(h.get('write').current).toBe(writeRun)

      // Restart from SQLite: no old question pops up
      const beforeClose = h.view()
      dbs.pop()!.close()
      const reopened = openHarness(file)
      expect(reopened.view()).toEqual(beforeClose)
      expect(reopened.view().inbox.decisions).toEqual([])
      expect(reopened.get('write').runs).toHaveLength(1)

      // In withdraw-first order, user can still submit explicit correction on latest evidence version
      if (order === 'withdraw-first') {
        reopened.send({
          actor: 'user',
          command: {
            type: 'correctDecision',
            nodeId: 'decide',
            questionVersion: 1,
            evidenceVersion: 'ev-2',
            note: '仍偏好 B（已有对接协议）',
          },
        })
        expect(reopened.get('decide').decisionRecord?.outcome).toBe('corrected')
        expect(reopened.get('decide').decisionRecord?.actor).toBe('user')
        expect(reopened.get('write').phase).toBe('ready')
        expect(reopened.get('write').version).toBe(2)
      }
    },
  )
})

describe('交付、重放与历史隔离（D01–D05）', () => {
  test('D01 反馈稿后接人工或决策：显式成品可预览签收，新草稿未标用途确认前暂停不滑入历史', () => {
    for (const tail of ['user', 'decision'] as const) {
      const file = dbFile()
      const h = openHarness(file)
      // Unlabeled v1 draft is blocked before confirmation
      h.send({
        actor: 'chief',
        command: {
          type: 'create',
          plan: v1Plan('p1', [
            node('n1', { policy: '反馈' }),
            node('n2', {
              type: 'decision',
              capability: 'human.choose',
              policy: '反馈',
              choices: tail === 'user' ? [] : ['甲', '乙'],
              dependsOn: ['n1'],
            }),
          ]),
        },
      })
      expect(h.view().validation?.canConfirm).toBe(false)
      expect(() => h.confirm()).toThrow('VALIDATION_REQUIRED')

      // After labeling n1 as deliverable, flows cleanly through SQLite restart to signoff
      h.send({
        actor: 'chief',
        command: {
          type: 'repairDraft',
          baseDraftRevision: 1,
          patches: [{ nodeId: 'n1', purpose: 'deliverable' }],
        },
      })
      h.confirm()
      const run = h.complete('n1')
      if (tail === 'user') {
        h.send({ actor: 'user', command: { type: 'done', nodeId: 'n2', version: 1, note: '【模拟】已核对' } })
      } else {
        const dc = h.card('decision')!
        h.send({ actor: 'user', command: { type: 'decide', cardId: dc.id, version: dc.version, approve: true, note: '甲' } })
      }
      const sc = h.card('signoff')!
      expect(sc.targets).toEqual(['n1'])
      expect(sc.manifest?.[0]?.runId).toBe(run)
      h.send({
        actor: 'user',
        command: { type: 'decide', cardId: sc.id, version: sc.version, approve: true, previewed: sc.manifest! },
      })
      const expected = h.view()
      expect(expected.stage).toBe('signed')
      dbs.pop()!.close()
      expect(openHarness(file).view()).toEqual(expected)
    }
  })

  test('D02 双稿加素材、检查及局部打回：只签当前两稿，拒绝缺件/夹带/过期预览，仅重做受影响部分', () => {
    const file = dbFile()
    const h = openHarness(file)
    h.send({
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p1', [
          node('mat', { purpose: 'material', policy: '探索' }),
          node('a', { purpose: 'deliverable', dependsOn: ['mat'] }),
          node('b', { purpose: 'deliverable', dependsOn: ['mat'] }),
          node('qa', { type: 'verify', capability: 'verify.review', toolId: 'verify.review', purpose: 'check', dependsOn: ['a'] }),
          node('qb', { type: 'verify', capability: 'verify.review', toolId: 'verify.review', purpose: 'check', dependsOn: ['b'] }),
        ]),
      },
    })
    h.confirm()
    const matRun = h.complete('mat')
    const a1 = h.complete('a')
    const b1 = h.complete('b')
    const qa1 = h.complete('qa')
    h.complete('qb')

    const c1 = h.card('signoff')!
    expect(c1.targets).toEqual(['a', 'b'])
    expect(c1.manifest?.map(m => m.nodeId)).toEqual(['a', 'b'])

    // Reject missing item or bundled material/check artifact
    const matRef = { nodeId: 'mat', runId: matRun, version: 1, ...h.get('mat').outputs[0]!.artifacts[0]! }
    const qaRef = { nodeId: 'qa', runId: qa1, version: 1, ...h.get('qa').outputs[0]!.artifacts[0]! }
    for (const bad of [c1.manifest!.slice(0, 1), [...c1.manifest!, matRef], [...c1.manifest!, qaRef]]) {
      expect(() =>
        h.send({ actor: 'user', command: { type: 'decide', cardId: c1.id, version: c1.version, approve: true, previewed: bad } }),
      ).toThrow('PREVIEW_MISMATCH')
    }

    // Partial reject ONLY 'a'
    h.send({
      actor: 'user',
      command: { type: 'decide', cardId: c1.id, version: c1.version, approve: false, note: '修改稿件 A', targets: ['a'] },
    })
    expect(h.view().dispatchable).toEqual(['a'])
    const a2 = h.complete('a')
    expect(h.view().dispatchable).toEqual(['qa'])
    h.complete('qa')
    expect(h.get('b').runs).toHaveLength(1)
    expect(h.get('qb').runs).toHaveLength(1)

    const c2 = h.card('signoff')!
    expect(() =>
      h.send({ actor: 'user', command: { type: 'decide', cardId: c2.id, version: c2.version, approve: true, previewed: c1.manifest! } }),
    ).toThrow('PREVIEW_MISMATCH')
    h.send({ actor: 'user', command: { type: 'decide', cardId: c2.id, version: c2.version, approve: true, previewed: c2.manifest! } })
    const signedView = h.view()
    expect(signedView.stage).toBe('signed')
    expect(signedView.signed[0]?.outputs.map(o => o.runId)).toEqual([a2, b1])
    expect(a1).not.toBe(a2)

    dbs.pop()!.close()
    expect(openHarness(file).view()).toEqual(signedView)
  })

  test('D03 无成品的两类任务：交付型需补计划，非交付型可直接完成，均不空签', () => {
    // Delivery mode with only human input -> cannot confirm in v1 without deliverable
    const hDel = openHarness(dbFile())
    hDel.send({
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p1', [
          node('u', { type: 'decision', capability: 'human.choose', choices: [], policy: '反馈' }),
        ], { mode: 'delivery' }),
      },
    })
    expect(hDel.view().validation?.status).toBe('needs_clarification')
    expect(hDel.view().validation?.canConfirm).toBe(false)
    expect(() => hDel.confirm()).toThrow('VALIDATION_REQUIRED')

    // Outcome mode with zero deliverable files -> valid, completes cleanly with zero signoffs
    const outFile = dbFile()
    const hOut = openHarness(outFile)
    hOut.send({
      actor: 'chief',
      command: {
        type: 'create',
        plan: v1Plan('p1', [
          node('u', { type: 'decision', capability: 'human.choose', choices: [], policy: '探索' }),
        ], { mode: 'outcome' }),
      },
    })
    expect(hOut.view().validation?.canConfirm).toBe(true)
    hOut.confirm()
    hOut.send({ actor: 'user', command: { type: 'done', nodeId: 'u', version: 1, note: '【模拟】已完成判断' } })
    const doneView = hOut.view()
    expect(doneView).toMatchObject({ stage: 'completed', cards: [], signed: [] })
    dbs.pop()!.close()
    expect(openHarness(outFile).view()).toEqual(doneView)
  })

  test('D04 第二轮两份隔离库副本 20 条请求各重放两遍：事件、回执、签收次数和原文零变更', () => {
    const fixtureDir = process.env.HIVE_HISTORY_ARCHIVE_DIR
      ? resolve(process.env.HIVE_HISTORY_ARCHIVE_DIR)
      : join(dirname(fileURLToPath(import.meta.url)), 'fixtures/history')
    const r2Files = [
      { name: '【模拟】R2无用途旁支', file: 'r2-mixed.db', sha256: '145db4eed86c01820052e837e4d0ea7c681cc3560119b2b09c164922601dbf59', expectedCount: 13, expectedStage: 'signed', expectedSigned: 1 },
      { name: '【模拟】R2无用途仅参考', file: 'r2-only.db', sha256: '7f7db07a1370a7631481dfc2d0b8a1516f119b36bc29d78fc36a82c10a4d028a', expectedCount: 7, expectedStage: 'draft', expectedSigned: 0 },
    ]
    let totalRequests = 0
    for (const item of r2Files) {
      const originalPath = join(fixtureDir, item.file)
      expect(existsSync(originalPath)).toBe(true)
      expect(createHash('sha256').update(readFileSync(originalPath)).digest('hex')).toBe(item.sha256)
      expect(existsSync(originalPath)).toBe(true)
      const origFingerprint = createHash('sha256').update(readFileSync(originalPath)).digest('hex')
      const copyPath = join(tempDir('hive-r2-copy-'), 'copy.db')
      copyFileSync(originalPath, copyPath)

      const readRows = () => {
        const sql = new DatabaseSync(copyPath, { readOnly: true })
        try {
          return JSON.stringify(sql.prepare('SELECT * FROM progress_events ORDER BY revision').all())
        } finally {
          sql.close()
        }
      }
      const beforeRows = readRows()
      const events: Event[] = JSON.parse(beforeRows).map((r: { body: string }) => JSON.parse(r.body))
      expect(events).toHaveLength(item.expectedCount)
      totalRequests += events.length

      for (let pass = 0; pass < 2; pass++) {
        const db = new Progress(copyPath, {
          workspaceId: 'offline',
          deviceId: 'test',
          tools: [{ id: 'verify.review', tags: [] }],
        })
        try {
          const inspected = db.inspect('p')
          expect(inspected.ok).toBe(true)
          if (inspected.ok) {
            expect(inspected.view.stage).toBe(item.expectedStage)
            expect(inspected.view.signed).toHaveLength(item.expectedSigned)
          }
          for (const e of events) {
            const res = db.apply('p', e.requestId, e)
            expect(res.duplicate).toBe(true)
            expect(res.eventId).toBe(e.id)
          }
        } finally {
          db.close()
        }
        expect(readRows()).toBe(beforeRows)
      }
      expect(createHash('sha256').update(readFileSync(originalPath)).digest('hex')).toBe(origFingerprint)
    }
    expect(totalRequests).toBe(20)
  })

  test('D05 第三轮两份误签库副本与规则不明旧库：保留原记录并隔离，不静默认签，同库其他计划可读，可复制生成独立新草稿', () => {
    const fixtureDir = process.env.HIVE_HISTORY_ARCHIVE_DIR
      ? resolve(process.env.HIVE_HISTORY_ARCHIVE_DIR)
      : join(dirname(fileURLToPath(import.meta.url)), 'fixtures/history')
    const r3Files = [
      { name: '【模拟】R3无用途旁支', file: 'r3-mixed.db', sha256: 'b00448aaa3266118509b630e21e30a81a57b10994de499cf82525fc79f164856', expectedError: 'PREVIEW_MISMATCH', expectedCount: 13 },
      { name: '【模拟】R3无用途仅参考', file: 'r3-only.db', sha256: '260966bd5b9568c0f90135d47b8a2932325e8206cf1d1953f4008b6e5374117f', expectedError: 'STALE_CARD', expectedCount: 7 },
    ]
    for (const item of r3Files) {
      const originalPath = join(fixtureDir, item.file)
      expect(existsSync(originalPath)).toBe(true)
      expect(createHash('sha256').update(readFileSync(originalPath)).digest('hex')).toBe(item.sha256)
      expect(existsSync(originalPath)).toBe(true)
      const origFingerprint = createHash('sha256').update(readFileSync(originalPath)).digest('hex')
      const copyPath = join(tempDir('hive-r3-copy-'), 'copy.db')
      copyFileSync(originalPath, copyPath)

      const readRaw = () => {
        const sql = new DatabaseSync(copyPath, { readOnly: true })
        try {
          return JSON.stringify(sql.prepare('SELECT * FROM progress_events ORDER BY revision').all())
        } finally {
          sql.close()
        }
      }
      const beforeRaw = readRaw()
      const rawEvents: Event[] = JSON.parse(beforeRaw).map((r: { body: string }) => JSON.parse(r.body))
      expect(rawEvents).toHaveLength(item.expectedCount)

      const db = new Progress(copyPath, {
        workspaceId: 'offline',
        deviceId: 'test',
        tools: [{ id: 'verify.review', tags: [] }],
      })
      dbs.push(db)

      // Raw show & retry preserve original failure without mutating DB
      expect(() => db.show('p')).toThrow(item.expectedError)
      const last = rawEvents.at(-1)!
      expect(() => db.apply('p', last.requestId, last)).toThrow(item.expectedError)
      expect(readRaw()).toBe(beforeRaw)

      // Safe inspect isolates the broken plan cleanly
      const inspected = db.inspect('p')
      expect(inspected.ok).toBe(false)
      if (!inspected.ok) {
        expect(inspected.isolated).toMatchObject({
          id: 'p',
          stage: 'isolated',
          readOnly: true,
          isolated: true,
          needsReview: true,
          isolationReason: item.expectedError,
          signed: [],
          cards: [],
        })
        expect(inspected.isolated.verifiableHistory.eventCount).toBe(item.expectedCount)
        expect(inspected.isolated.verifiableHistory.errorCode).toBe(item.expectedError)
        expect(inspected.isolated.verifiableHistory.canReplanCopy).toBe(true)
        expect(inspected.isolated.verifiableHistory.rawEventsSha256).toMatch(/^[a-f0-9]{64}$/)
      }

      // Add a healthy Hive v1 plan into the same SQLite DB -> inspectAll reads healthy plan while isolating 'p'
      db.apply('healthy-v1', 'create-healthy', {
        actor: 'chief',
        command: { type: 'create', plan: v1Plan('healthy-v1', [node('a', { purpose: 'deliverable' })]) },
      })
      const all = db.inspectAll()
      expect(all.find(x => x.planId === 'p')?.ok).toBe(false)
      expect(all.find(x => x.planId === 'healthy-v1')?.ok).toBe(true)

      // Copy verifiable history into a brand-new draft without inheriting prior signoff/approval
      const copied = copyReplanSeed(rawEvents, 'replan-from-r3')
      expect(copied.ok).toBe(true)
      if (copied.ok) {
        expect(copied.seed.origin).toBe('replan')
        expect(copied.seed.ruleVersion).toBe('hive-v1')
        expect(copied.seed.fromPlanId).toBe('p')
        expect(copied.seed.materials.length).toBeGreaterThan(0)
      }
      expect(createHash('sha256').update(readFileSync(originalPath)).digest('hex')).toBe(origFingerprint)
    }

    // Also test unversioned ambiguous legacy stream (no ruleVersion, no purpose, feedback policy + user tail -> R2 redraft vs R3 signoff)
    const amb = openHarness()
    amb.send({
      actor: 'chief',
      command: {
        type: 'create',
        plan: {
          id: 'p1',
          mode: 'delivery',
          name: '【模拟】规则不明旧库',
          goal: '【模拟】反馈稿接本人',
          success: '【模拟】核对',
          nodes: [
            node('n1', { policy: '反馈', type: 'ai', capability: 'ai.compose' }),
            node('n2', { policy: '反馈', type: 'decision', capability: 'human.choose', choices: [], dependsOn: ['n1'] }),
          ],
        },
      },
    })
    const g0 = amb.card('plan')!
    amb.send({ actor: 'user', command: { type: 'decide', cardId: g0.id, version: g0.version, approve: true } })
    amb.complete('n1')
    amb.send({ actor: 'user', command: { type: 'done', nodeId: 'n2', version: 1, note: '【模拟】核对' } })
    const res = inspectEvents(amb.db.events('p1'))
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.isolated.isolationReason).toBe('AMBIGUOUS_LEGACY_RULES')
      expect(res.isolated.signed).toEqual([])
      expect(res.isolated.readOnly).toBe(true)
    }

    // Insufficient history cannot fabricate restoration
    const broken = copyReplanSeed([], 'empty-copy')
    expect(broken.ok).toBe(false)
    if (!broken.ok) expect(broken.reason).toContain('历史资料不足')
  })
})

describe('中断恢复与可验证核回证据（R01–R03）', () => {
  test('R01 已核回与仍未决两种前缀：正确区分仅 [B] 与 [A,B]，未核实或漏项不能批准', () => {
    // Prefix 1: A reconciled + verify(false) -> rework B interrupted -> ONLY [B] required
    const file1 = dbFile()
    const h1 = openHarness(file1)
    h1.send({
      actor: 'chief',
      command: { type: 'create', plan: v1Plan('p1', [node('n1', { purpose: 'deliverable' })]) },
    })
    h1.confirm()
    const runA = h1.dispatch('n1')
    h1.send({ actor: 'system', command: { type: 'recover' } })
    const outA = makeResult('A-v1')
    h1.send({
      actor: 'system',
      command: { type: 'reconcile', nodeId: 'n1', runId: runA, version: 1, reason: '【模拟】核对原稿 A', result: outA },
    })
    h1.verify('n1', runA, false, '【模拟】门禁未通过，返工')
    const runB = h1.dispatch('n1')
    h1.send({ actor: 'system', command: { type: 'recover' } })

    const approvalA = h1.get('n1').approvalCardId
    const snapA: RecoverySnapshot = {
      runId: runA,
      planId: 'p1',
      nodeId: 'n1',
      version: 1,
      state: 'ready',
      callId: 'call-a-1',
      sha256: outA.artifacts[0]!.sha256,
      ...(approvalA !== undefined && { approvalCardId: approvalA }),
    }
    const snapB: RecoverySnapshot = {
      runId: runB,
      planId: 'p1',
      nodeId: 'n1',
      version: 2,
      state: 'running',
      callId: 'call-b-2',
    }

    const proofA = extractReconciliationProof(h1.db.events('p1'), 'n1', 0, snapA)
    expect(proofA).toBeDefined()
    expect(proofA!.planId).toBe('p1')
    expect(proofA!.dispatchRevision).toBeLessThan(proofA!.reconcileRevision)
    expect(proofA!.reconcileRevision).toBeLessThan(proofA!.verifyRevision)
    expect(proofA!.verifyRevision).toBeLessThan(proofA!.successorDispatchRevision)
    expect(proofA!.reason).toBe('【模拟】核对原稿 A')
    expect(proofA!.verifyReason).toBe('【模拟】门禁未通过，返工')
    expect(proofA!.events.map(e => e.type)).toEqual(['dispatch', 'reconcile', 'verify', 'dispatch'])
    expect(verifyReconciliationProof(h1.db.events('p1'), proofA!, snapA)).toEqual({ ok: true })

    const auditOnlyB = h1.db.auditRecovery('p1', 'n1', [snapA, snapB])
    expect(auditOnlyB.ok).toBe(true)
    expect(auditOnlyB.frozen).toBe(false)
    expect(auditOnlyB.requiredRunIds).toEqual([runB])
    expect(auditOnlyB.oldRunId).toBe(runB)

    // Unconfirmed / missing / wrong-scope approvals rejected
    const recCard = h1.card('recovery')!
    expect(() =>
      h1.send({ actor: 'user', command: { type: 'decide', cardId: recCard.id, version: recCard.version, approve: true } }),
    ).toThrow('STOP_CONFIRMATION_REQUIRED')
    expect(() =>
      h1.send({
        actor: 'user',
        command: {
          type: 'decide',
          cardId: recCard.id,
          version: recCard.version,
          approve: true,
          confirmedStopped: true,
          oldRunId: runA,
          stoppedRunIds: [runA, runB],
        },
      }),
    ).toThrow('STOP_CONFIRMATION_REQUIRED')

    // Prefix 2: A still unretired (running snapshot) + B dispatched without snapshot (gap) -> MUST confirm [A, B]
    const h2 = openHarness()
    h2.send({
      actor: 'chief',
      command: { type: 'create', plan: v1Plan('p1', [node('n1', { purpose: 'deliverable' })]) },
    })
    h2.confirm()
    const gapA = h2.dispatch('n1')
    h2.send({ actor: 'system', command: { type: 'recover' } })
    const gapCard1 = h2.card('recovery')!
    const gapAudit1 = h2.db.auditRecovery('p1', 'n1')
    h2.send({
      actor: 'user',
      command: {
        type: 'decide',
        cardId: gapCard1.id,
        version: gapCard1.version,
        approve: true,
        confirmedStopped: true,
        oldRunId: gapA,
        stoppedRunIds: [gapA],
        evidenceDigest: gapAudit1.evidence!.evidenceDigest,
      },
    })
    const gapB = h2.dispatch('n1')
    h2.send({ actor: 'system', command: { type: 'recover' } })

    const gapAudit = h2.db.auditRecovery('p1', 'n1', [
      { runId: gapA, planId: 'p1', nodeId: 'n1', version: 1, state: 'running', callId: 'call-gap-a' },
    ])
    expect(gapAudit.ok).toBe(true)
    expect(gapAudit.requiredRunIds).toEqual([gapA, gapB])
    expect(gapAudit.oldRunId).toBe(gapA)

    const gapCard2 = h2.card('recovery')!
    // Omitting A when [A, B] are required fails
    expect(() =>
      h2.send({
        actor: 'user',
        command: {
          type: 'decide',
          cardId: gapCard2.id,
          version: gapCard2.version,
          approve: true,
          confirmedStopped: true,
          oldRunId: gapA,
          stoppedRunIds: [gapB],
        },
      }),
    ).toThrow('STOP_CONFIRMATION_REQUIRED')
  })

  test('R02 缺原因、缺凭据/快照、互换事件编号与顺序缺口：全部冻结，服务拒绝且新增执行为零', () => {
    const h = openHarness()
    h.send({
      actor: 'chief',
      command: { type: 'create', plan: v1Plan('p1', [node('n1', { purpose: 'deliverable' })]) },
    })
    h.confirm()
    const runA = h.dispatch('n1')
    h.send({ actor: 'system', command: { type: 'recover' } })
    const outA = makeResult('A-v1')
    h.send({
      actor: 'system',
      command: { type: 'reconcile', nodeId: 'n1', runId: runA, version: 1, reason: '【模拟】核回 A', result: outA },
    })
    h.verify('n1', runA, false, '【模拟】失败返工')
    const runB = h.dispatch('n1')
    h.send({ actor: 'system', command: { type: 'recover' } })
    const events = h.db.events('p1')
    const baseState = replay(events)
    const snapA: RecoverySnapshot = {
      runId: runA,
      planId: 'p1',
      nodeId: 'n1',
      version: 1,
      state: 'ready',
      callId: 'call-a',
      sha256: outA.artifacts[0]!.sha256,
    }
    const snapB: RecoverySnapshot = {
      runId: runB,
      planId: 'p1',
      nodeId: 'n1',
      version: 2,
      state: 'running',
      callId: 'call-b',
    }
    const validProof = extractReconciliationProof(events, 'n1', 0, snapA)!

    // 1. Swapped eventId / verifyEventId
    expect(
      verifyReconciliationProof(events, {
        ...validProof,
        eventId: validProof.verifyEventId,
        verifyEventId: validProof.eventId,
      }, snapA).ok,
    ).toBe(false)

    // 2. Reversed revision order
    expect(
      verifyReconciliationProof(events, {
        ...validProof,
        reconcileRevision: validProof.verifyRevision,
        verifyRevision: validProof.reconcileRevision,
      }, snapA).ok,
    ).toBe(false)

    // 3. Missing reason or verifyReason
    expect(verifyReconciliationProof(events, { ...validProof, reason: '' }, snapA)).toMatchObject({
      ok: false,
      code: 'MISSING_REASON',
    })
    expect(verifyReconciliationProof(events, { ...validProof, verifyReason: '   ' }, snapA)).toMatchObject({
      ok: false,
      code: 'MISSING_REASON',
    })

    // 4. Cross-plan source mismatch
    expect(verifyReconciliationProof(events, { ...validProof, planId: 'other-plan' }, snapA)).toMatchObject({
      ok: false,
      code: 'SOURCE_MISMATCH',
    })

    // 5. Missing callId / missing snapshot (retired A + unregistered B) -> frozen!
    expect(auditRecovery(events, baseState, 'n1', [{ ...snapA, callId: '' }, snapB])).toMatchObject({
      ok: false,
      frozen: true,
      code: 'MISSING_SNAPSHOT',
      requiredRunIds: [],
    })
    expect(auditRecovery(events, baseState, 'n1', [snapA])).toMatchObject({
      ok: false,
      frozen: true,
      code: 'MISSING_SNAPSHOT',
      requiredRunIds: [],
    })

    // 6. Sequence gap in event stream -> frozen!
    const gappedEvents = events.map((e, idx) => (idx === events.length - 1 ? { ...e, revision: e.revision + 1 } : e))
    expect(auditRecovery(gappedEvents, baseState, 'n1', [snapA, snapB])).toMatchObject({
      ok: false,
      frozen: true,
      code: 'ORDER_INVALID',
      requiredRunIds: [],
    })

    // 7. Tampered evidenceDigest rejected by Progress.apply with zero new dispatch
    const beforeExec = h.view().executionCount
    const c = h.card('recovery')!
    expect(() =>
      h.send({
        actor: 'user',
        command: {
          type: 'decide',
          cardId: c.id,
          version: c.version,
          approve: true,
          confirmedStopped: true,
          oldRunId: runB,
          stoppedRunIds: [runB],
          evidenceDigest: 'f'.repeat(64),
        },
      }),
    ).toThrow('REVIEW_REQUIRED')
    expect(h.view().executionCount).toBe(beforeExec)
    expect(h.view().dispatchable).toEqual([])
  })

  test('R03 重试、双击及 SQLite 重启：批准后累计新增执行一次，相同请求保留原回执', () => {
    const file = dbFile()
    const h = openHarness(file)
    h.send({
      actor: 'chief',
      command: { type: 'create', plan: v1Plan('p1', [node('n1', { purpose: 'deliverable' })]) },
    })
    h.confirm()
    const runA = h.dispatch('n1')
    h.send({ actor: 'system', command: { type: 'recover' } })
    const outA = makeResult('A-v1')
    h.send({
      actor: 'system',
      command: { type: 'reconcile', nodeId: 'n1', runId: runA, version: 1, reason: '【模拟】核回 A', result: outA },
    })
    h.verify('n1', runA, false, '【模拟】失败返工')
    const runB = h.dispatch('n1')
    h.send({ actor: 'system', command: { type: 'recover' } })

    const audit = h.db.auditRecovery('p1', 'n1')
    expect(audit.ok).toBe(true)
    expect(audit.requiredRunIds).toEqual([runB])
    expect(h.view().executionCount).toBe(2)

    const c = h.card('recovery')!
    const approveReq: Request = {
      actor: 'user',
      command: {
        type: 'decide',
        cardId: c.id,
        version: c.version,
        approve: true,
        confirmedStopped: true,
        oldRunId: runB,
        stoppedRunIds: [runB],
        evidenceDigest: audit.evidence!.evidenceDigest,
      },
    }
    const r1 = h.send(approveReq, 'approve-recovery-1')
    const r2 = h.send(approveReq, 'approve-recovery-1')
    expect(r1.duplicate).toBe(false)
    expect(r2.duplicate).toBe(true)
    expect(r2.eventId).toBe(r1.eventId)
    // Different requestId for same card rejected
    expect(() => h.send(approveReq, 'approve-recovery-double-click')).toThrow('STALE_CARD')

    // Dispatch once after approval -> executionCount increases by exactly 1 (2 -> 3)
    const runC = h.dispatch('n1', 'p1', 'dispatch-c')
    const dupDispatch = h.send(
      { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: h.db.events('p1').at(-1)!.revision - 1 } },
      'dispatch-c',
    )
    expect(dupDispatch.duplicate).toBe(true)
    expect(dupDispatch.eventId).toBe(runC)
    h.submit('n1', runC, makeResult('C-v2'))
    h.verify('n1', runC, true, '【模拟】通过')
    expect(h.view().executionCount).toBe(3)
    expect(h.get('n1').runs).toHaveLength(3)

    // Close & reopen SQLite -> identical state, replay exact, original request returns original receipt
    const expectedView = h.view()
    const rawEvents = h.db.events('p1')
    dbs.pop()!.close()
    const reopened = openHarness(file)
    expect(reopened.view()).toEqual(expectedView)
    expect(project(replay(rawEvents))).toEqual(expectedView)
    const afterRestartRetry = reopened.send(approveReq, 'approve-recovery-1')
    expect(afterRestartRetry.duplicate).toBe(true)
    expect(afterRestartRetry.eventId).toBe(r1.eventId)
    expect(reopened.view().executionCount).toBe(3)
  })
})

describe('纯函数决策引擎边界校验（evaluateDecision）', () => {
  test('仅排名靠后的方案顺序改变时不打断用户', () => {
    const spec: DecisionSpec = {
      questionVersion: 1,
      evidenceVersion: 'ev-rank',
      prompt: '三款工具比较',
      scope: 'plan',
      options: [
        { id: 'A', label: 'A', note: 'A', ranks: { cost: 1, speed: 1 } },
        { id: 'B', label: 'B', note: 'B', ranks: { cost: 2, speed: 3 } },
        { id: 'C', label: 'C', note: 'C', ranks: { cost: 3, speed: 2 } },
      ],
      basis: {
        summary: 'A 在所有合理偏好下均排第一，仅 B、C 排名互换。',
        columns: ['工具', '费用排名', '速度排名'],
        rows: [
          ['A', '1', '1'],
          ['B', '2', '3'],
          ['C', '3', '2'],
        ],
        sources: ['【模拟】三款工具排序表'],
      },
    }
    const res = evaluateDecision(spec)
    expect(res.outcome).toBe('auto_resolve')
    expect(res.winnerOptionId).toBe('A')
    expect(res.winnersByProfile).toEqual({ cost: 'A', speed: 'A' })
  })
})

describe('定向回归 · 【模拟】预算和人决', () => {
  for (const entry of ['verify', 'recordUsage', 'extend'] as const) {
    test(`${entry} · 0.3 × 3 达到 0.9 时停止派发与检查`, () => {
      const h = openHarness()
      const nodes = ['a', 'b', 'c', 'next'].map(id => node(id, { purpose: 'deliverable' }))
      h.send({ actor: 'chief', command: { type: 'create', plan: v1Plan('p1', nodes,
        { budget: { usd: entry === 'extend' ? 0.3 : 0.9 } }) } })
      h.confirm()
      for (const nodeId of ['a', 'b', 'c']) {
        const runId = h.dispatch(nodeId)
        h.submit(nodeId, runId)
        if (entry === 'recordUsage') {
          h.send({ actor: 'system', command: { type: 'recordUsage', nodeId, runId, phase: 'review',
            callId: nodeId, usage: { tokens: 0, usd: 0.3 } } })
          if (nodeId === 'c') {
            expect(() => h.verify(nodeId, runId)).toThrow('NOT_ACTIVE')
            break
          }
        }
        h.send({ actor: 'system', command: { type: 'verify', nodeId, runId, ok: true,
          reason: '【模拟】通过', ...(entry !== 'recordUsage' && { usage: { usd: 0.3 } }) } })
        if (entry === 'extend' && nodeId !== 'c') {
          const card = h.card('budget')!
          h.send({ actor: 'user', command: { type: 'decide', cardId: card.id, version: card.version,
            approve: true, extend: { usd: 0.3 } } })
        }
      }
      expect(h.view()).toMatchObject({ stage: 'tripped', budget: { usd: 0.9 }, usage: { usd: 0.9 },
        dispatchable: [], inbox: { checks: [] }, executionCount: 3 })
      expect(() => h.dispatch('next')).toThrow('NOT_ACTIVE')
    })
  }

  test('recordUsage · 展示值舍入后仍按精确余额触顶', () => {
    const h = openHarness()
    h.send({ actor: 'chief', command: { type: 'create', plan: v1Plan('p1',
      [node('work', { purpose: 'deliverable' })], { budget: { usd: 1.0000000000000002 } }) } })
    h.confirm()
    const runId = h.dispatch('work')
    for (const [i, usd] of [1, 1e-16, 1e-16].entries()) {
      h.send({ actor: 'system', command: { type: 'recordUsage', nodeId: 'work', runId,
        phase: 'execution', callId: 'charge-' + i, usage: { tokens: 0, usd } } })
      expect(h.view().stage).toBe(i === 2 ? 'tripped' : 'active')
    }
  })

  test('activeMinutes · 三段 18 秒达到 0.9 分钟', () => {
    const h = openHarness()
    h.send({ actor: 'chief', command: { type: 'create', plan: v1Plan('p1',
      [node('work', { purpose: 'deliverable' })], { budget: { activeMinutes: 0.9 } }) } })
    h.confirm()
    h.dispatch('work')
    for (let i = 0; i < 3; i++) h.tick(0.3)
    expect(h.view()).toMatchObject({ stage: 'tripped', usage: { activeMinutes: 0.9 } })
  })

  test('用户已答后新证据改荐 · 出新卡、不改写、不重开下游', () => {
    const h = openHarness()
    h.send({ actor: 'chief', command: { type: 'create', plan: v1Plan('p1', [
      node('decide', { kind: 'decision', policy: '反馈', decision: tradeoffDecision({
        recommendedOptionId: 'B', recommendation: '【模拟】推荐 B' }) }),
      node('write', { purpose: 'deliverable', dependsOn: ['decide'] }),
    ]) } })
    h.confirm()
    const first = h.card('decision')!
    h.send({ actor: 'user', command: { type: 'decide', cardId: first.id, version: first.version,
      approve: true, note: '提前一天到账', questionVersion: 1, evidenceVersion: 'ev-1' } })
    const run = h.complete('write')
    const prior = h.get('decide').decisionRecord
    for (const version of [2, 3]) {
      h.send({ actor: 'system', command: { type: 'updateEvidence', nodeId: 'decide',
        decision: dominantADecision('ev-' + version) } })
      expect(h.get('decide').decisionRecord).toEqual(prior)
      expect(h.get('decide').phase).toBe('waiting_human')
      expect(h.view().inbox.decisions).toHaveLength(1)
      expect(h.card('decision')?.decision?.questionVersion).toBe(version)
      expect(h.get('write')).toMatchObject({ phase: 'done', version: 1, current: run })
      expect(h.view().dispatchable).toEqual([])
      expect(h.card('signoff')).toBeUndefined()
    }
    const card = h.card('decision')!
    h.send({ actor: 'user', command: { type: 'decide', cardId: card.id, version: card.version,
      approve: true, note: '每月省 200 元', questionVersion: 3, evidenceVersion: 'ev-3' } })
    expect(h.get('decide').decisionRecord).toMatchObject({ actor: 'user', selectedOptionId: 'A' })
    expect(h.get('write')).toMatchObject({ phase: 'ready', version: 2 })
  })
})
