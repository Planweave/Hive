/** 真实 Progress/SQLite，计划、模型、执行端回执和快照均为【模拟】。 */
import { createHash } from 'node:crypto'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import {
  Progress, auditMerge, canWithdrawDecision, copyReplanSeed, evaluateDecision,
  extractVerifiableHistory, inspectEvents, project, replay, verifyReconciliationProof,
  type Card, type DecisionSpec, type Event, type HardConstraint, type NodeInput, type PlanInput,
  type ProgressOptions, type RecoverySnapshot, type Request,
} from '../src/progress/index.js'

const here = dirname(fileURLToPath(import.meta.url))
const sha = (body: string | Buffer) => createHash('sha256').update(body).digest('hex')
const node = (id: string, extra: Partial<NodeInput> = {}): NodeInput => ({
  id, kind: 'ai', title: '【模拟】' + id, policy: '交付', why: '【模拟】整理', gate: '【模拟】复核',
  dependsOn: [], minutes: 2, ...extra,
})
const draft = (nodes: NodeInput[], extra: Partial<PlanInput> = {}): PlanInput => ({
  id: 'p', name: '【模拟】工具评估', goal: '【模拟】比较费用和速度', success: '【模拟】交付建议',
  mode: 'delivery', ruleVersion: 'hive-v1', origin: 'new', nodes, ...extra,
})
const output = (id = 'write', dependsOn = ['d'], extra: Partial<NodeInput> = {}) =>
  node(id, { purpose: 'deliverable', dependsOn, ...extra })
const gate = (dependsOn: string[]) => node('sign', { kind: 'signoff', dependsOn })
const option = (id: string, owner = 'd') => output(id, [owner], { exclusiveForOptionId: id, exclusiveDecisionNodeId: owner })
const result = (key: string) => ({ summary: '【模拟】' + key, artifacts: [{ path: 'sim/' + key, sha256: sha(key) }] })
const noMatch: HardConstraint = { id: 'fast', field: 'days', operator: 'lte', value: 0, label: '当天到账' }
function spec(ev = 'ev1', winner?: 'A' | 'B'): DecisionSpec {
  return {
    questionVersion: 1, evidenceVersion: ev, prompt: '【模拟】费用或速度', scope: 'plan', allowFreeReply: true,
    options: ['A', 'B'].map((id, i) => ({
      id, label: '【模拟】' + id, note: id, preferenceDimension: i ? 'speed' : 'cost',
      metrics: { days: 2 - i }, ranks: winner ? { cost: id === winner ? 1 : 2, speed: id === winner ? 1 : 2 } : { cost: 1 + i, speed: 2 - i },
    })),
    basis: { summary: '【模拟】费用和时效 ' + ev, columns: ['方案'], rows: [['A'], ['B']], sources: ['【模拟】对比表 ' + ev] },
  }
}
const decision = (s = spec(), extra: Partial<NodeInput> = {}) => node('d', { kind: 'decision', policy: '反馈', decision: s, ...extra })
const choose = (sources?: string[] | null, extra: Partial<NodeInput> = {}) => node('d', {
  kind: 'decision', capability: 'human.choose', choices: ['A', 'B'], dependsOn: ['facts'], policy: '反馈',
  ...(sources !== undefined && { researchEvidenceNodeIds: sources }), ...extra,
})
const facts = node('facts', { purpose: 'material', reusable: true })
const auth = (capabilities: string[], denyToolTags: string[] = [], allowPurchase = false) =>
  ({ capabilities, denyToolTags, scope: 'simulation', allowPurchase })
type Command<A extends Request['actor']> = Extract<Request, { actor: A }>['command']
type Decide = Extract<Command<'user'>, { type: 'decide' }>
const accept = (c: Card, fields: Partial<Decide> = {}): Decide => ({
  type: 'decide', cardId: c.id, version: c.version, approve: true, ...fields,
})
const answer = (c: Card, note: string, condition?: HardConstraint) => accept(c, {
  note, ...(c.decision && { questionVersion: c.decision.questionVersion, evidenceVersion: c.decision.evidenceVersion }), ...(condition && { condition }),
})

function host(dir: string, record: Record<string, unknown>) {
  const file = join(dir, 'events.db')
  const actions: unknown[] = []
  const questions = new Set<string>()
  record.actions = actions
  const options: ProgressOptions = {
    workspaceId: 'sim-r3', deviceId: 'left', now: () => '2026-12-22T10:00:00Z', requireRecoverySnapshots: true,
    tools: [
      { id: 'purchase.report', tags: ['purchase'] }, { id: 'plain', tags: ['external_write'] },
      { id: 'internal', tags: [] }, { id: 'verify.review', tags: [] },
    ],
  }
  let seq = 0
  let id = 'p'
  let db = new Progress(file, options)
  const events = () => db.events(id)
  const view = () => db.show(id)
  const task = (key: string) => view().nodes.find(n => n.id === key)!
  const card = (kind: Card['kind']) => view().cards.find(c => c.kind === kind)!
  const dispatches = () => events().flatMap(e => e.command.type === 'dispatch' ? [e.command.nodeId] : [])
  const snapshot = (key: string) => {
    const v = view()
    record[key] = {
      revision: v.revision, stage: v.stage, eta: v.eta, dispatchable: v.dispatchable,
      openQuestions: v.cards.filter(c => c.kind === 'decision').length, questionsIssued: questions.size,
      dispatches: dispatches(), signed: v.signed.map(r => r.manifest.map(i => i.nodeId)),
      cards: v.cards.map(c => [c.kind, c.id, c.version, c.targets]),
      nodes: v.nodes.map(n => [n.id, n.phase, n.version, n.decisionRecord?.outcome, n.decisionRecord?.selectedOptionId]),
    }
  }
  function send(request: Request, requestId = 'req-' + ++seq, snaps?: RecoverySnapshot[], writer = db) {
    if (request.command.type === 'create') id = request.command.plan.id
    const input = { requestId, ...request, ...(snaps && { recoverySnapshots: snaps }) }
    try {
      const r = writer.apply(id, requestId, request, snaps && { recoverySnapshots: snaps })
      for (const c of r.view.cards) if (c.kind === 'decision') questions.add(c.id)
      actions.push({ ...input, eventId: r.eventId, revision: r.view.revision, duplicate: r.duplicate })
      return r
    } catch (error) {
      actions.push({ ...input, error: (error as Error).message })
      throw error
    }
  }
  const user = (command: Command<'user'>, key?: string, snaps?: RecoverySnapshot[]) => send({ actor: 'user', command }, key, snaps)
  const system = (command: Command<'system'>, key?: string) => send({ actor: 'system', command }, key)
  const create = (plan: PlanInput) => send({ actor: 'chief', command: { type: 'create', plan } })
  const start = (plan: PlanInput) => { create(plan); user(accept(card('plan'))) }
  const dispatch = (nodeId = 'write') => system({ type: 'dispatch', nodeId, revision: view().revision }).eventId
  const finish = (nodeId = 'write', runId = dispatch(nodeId), tokens = 0) => {
    send({ actor: 'worker', command: { type: 'submit', nodeId, runId, result: result(nodeId + task(nodeId).version) } })
    system({ type: 'verify', nodeId, runId, ok: true, reason: '【模拟】核实通过', usage: { tokens } })
  }
  const sign = (c = card('signoff')) => user(accept(c, { previewed: c.manifest! }))
  const correction = (note: string, revision = view().revision, condition?: HardConstraint) => ({
    type: 'correctDecision' as const, nodeId: 'd', questionVersion: task('d').decision!.questionVersion,
    evidenceVersion: task('d').decision!.evidenceVersion, note, revision, ...(condition && { condition }),
  })
  const update = (decision: DecisionSpec) => {
    const n = task('d')
    return {
      type: 'updateEvidence' as const, nodeId: 'd', decision, expectedRevision: view().revision, expectedPhase: n.phase,
      ...(n.decision && { expectedQuestionVersion: n.decision.questionVersion, expectedEvidenceVersion: n.decision.evidenceVersion }),
    }
  }
  const restart = () => {
    const before = view()
    db.close()
    db = new Progress(file, options)
    expect(view()).toEqual(before)
    expect(project(replay(events()))).toEqual(before)
    expect(auditMerge(events(), events()).conflicts).toEqual([])
    record.restarts = Number(record.restarts ?? 0) + 1
  }
  return {
    file, options, get db() { return db }, record, events, view, task, card, dispatches, snapshot, send, user, system,
    questionCount: () => questions.size,
    create, start, dispatch, finish, sign, correction, update, restart,
    close() {
      try {
        const log = events()
        const rows = db.planIds().flatMap(planId => db.events(planId))
        record.events = rows.length
        const eventTypes: Record<string, number> = {}
        for (const { command } of rows) eventTypes[command.type] = (eventTypes[command.type] ?? 0) + 1
        record.eventTypes = eventTypes
        record.dispatches = rows.flatMap(e => e.command.type === 'dispatch' ? [e.command.nodeId] : [])
        record.questions = questions.size
        if (log.length) {
          snapshot('end')
          const v = view()
          record.executionCount = v.executionCount
          record.confirmations = v.logs?.filter(l => l.kind === 'plan_confirmed').length ?? 0
          record.questionLogs = v.logs?.filter(l => l.kind === 'decision_asked').length ?? 0
          record.history = v.decisionHistory
          record.recoveryAttestations = v.recoveryAttestations
          if (v.executionCount !== undefined) expect(v.executionCount).toBe(dispatches().length)
        }
      } finally { db.close() }
    },
  }
}
type Host = ReturnType<typeof host>
function scenario(key: string, title: string, expected: string, run: (h: Host) => void) {
  // S04、S05 已按 2026-12-24 用户裁决作废，原因：与不覆盖人决规则冲突
  // 2026-12-24 主脑裁决：旧映射缺少材料范围，须重新确认，作废直接通过的断言。
  test.skipIf(['S04', 'S05', 'P02', 'J01', 'J02', 'J03'].includes(key))(key + ' ' + title, () => {
    const dir = mkdtempSync(join(tmpdir(), 'hive-core-r3-'))
    const data: Record<string, unknown> = { key, title, expected, source: '【模拟】计划和外部回执，真实核心 SQLite' }
    const h = host(dir, data)
    try {
      try { run(h) } finally { h.close() }
      data.ok = true
    } catch (error) {
      data.ok = false
      data.error = (error as Error).message
      throw error
    } finally {
      if (process.env.HIVE_CORE_R3_TRACE) writeFileSync(join(process.env.HIVE_CORE_R3_TRACE, key + '.json'), JSON.stringify(data) + '\n')
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
function attempt(run: () => unknown) {
  try { run(); return 'accepted' } catch (e) { return (e as Error).message }
}

for (const [key, explicit, viaEvidence, authorized] of [
  ['S01', false, false, false], ['S02', false, false, true],
  ['S03', true, false, true], ['S04', false, true, true], ['S05', true, true, false],
] as const) {
  scenario(key, (explicit ? '显式' : '隐式') + '签收改选新增成品，' + (viaEvidence ? '更新证据' : '用户纠正') + (authorized ? '且已授权' : '且待授权'),
    '旧卡失效，缺件不签，授权齐备后按新清单核对。', h => {
      h.start(draft([
        decision(), output('common', [], { reusable: true }),
        { ...option('B'), ...(!authorized && { requiresExplicitAuthorization: true, authorizationKind: 'purchase' as const }) },
        ...(explicit ? [gate(['common', 'B'])] : []),
      ]))
      h.user(answer(h.card('decision'), 'A'))
      h.finish('common')
      const old = h.card('signoff')
      h.snapshot('beforeSwitch')
      expect(old.targets).toEqual(['common'])
      if (viaEvidence) h.system(h.update(spec('ev2', 'B')))
      else h.user(h.correction('B'))
      h.snapshot('changed')
      const stale = attempt(() => h.sign(old))
      h.record.stale = stale
      expect(stale).toBe('STALE_CARD')
      expect(h.view().signed).toEqual([])
      expect(h.card('signoff')).toBeUndefined()
      expect(h.view().eta).toBe(explicit ? '约 4 分钟' : '约 2 分钟')
      h.restart()
      if (!authorized) {
        expect(h.task('B').status).toBe('paused')
        expect(() => h.dispatch('B')).toThrow('NOT_READY')
        expect(h.view().stage).toBe('active')
        return
      }
      h.finish('B')
      const fresh = h.card('signoff')
      expect(fresh.targets).toEqual(['common', 'B'])
      expect(fresh.id).not.toBe(old.id)
      expect(() => h.user(accept(fresh, { previewed: old.manifest! }))).toThrow('PREVIEW_MISMATCH')
      expect(() => h.sign(old)).toThrow('STALE_CARD')
      h.sign(fresh)
      h.restart()
      expect(h.view().stage).toBe('signed')
      expect(h.dispatches()).toEqual(['common', 'B'])
    })
}
for (const [key, explicit] of [['S04R', false], ['S05R', true]] as const) {
  scenario(key, (explicit ? '显式' : '隐式') + '签收改荐后等待用户改选再切换分支',
    '用户改选前不派发 B，改选后仍检查授权。', h => {
      h.start(draft([
        decision(), output('common', [], { reusable: true }),
        { ...option('B'), ...(explicit && { requiresExplicitAuthorization: true, authorizationKind: 'purchase' as const }) },
        ...(explicit ? [gate(['common', 'B'])] : []),
      ]))
      h.user(answer(h.card('decision'), 'A'))
      h.finish('common')
      const old = h.card('signoff')
      h.system(h.update(spec('ev2', 'B')))
      h.restart()
      expect(() => h.sign(old)).toThrow('STALE_CARD')
      expect(h.task('d').decisionRecord).toMatchObject({ actor: 'user', selectedOptionId: 'A' })
      expect(h.task('d').phase).toBe('waiting_human')
      expect(h.view().dispatchable).not.toContain('B')
      expect(h.dispatches()).toEqual(['common'])
      const card = h.card('decision')
      expect(card.decision).toMatchObject({ questionVersion: 2, evidenceVersion: 'ev2' })
      h.user(answer(card, 'B'))
      expect(h.task('d').decisionRecord).toMatchObject({ actor: 'user', selectedOptionId: 'B' })
      expect(h.card('signoff')).toBeUndefined()
      if (explicit) {
        expect(h.task('B').status).toBe('paused')
        expect(() => h.dispatch('B')).toThrow('NOT_READY')
      } else {
        h.finish('B')
        const fresh = h.card('signoff')
        expect(fresh.targets).toEqual(['common', 'B'])
        h.sign(fresh)
        expect(h.view().stage).toBe('signed')
      }
    })
}
scenario('S06', '三选一只连接落选 B、C 的显签及后继', '不出空签收卡，落选步骤不阻塞 A 签收。', h => {
  const s = spec()
  s.options.push({ id: 'C', label: '【模拟】C', note: 'C', ranks: { cost: 3, speed: 3 } })
  h.start(draft([decision(s), option('A'), option('B'), option('C'), gate(['B', 'C']), output('nested', ['sign'])]))
  h.user(answer(h.card('decision'), 'A'))
  expect(h.view().eta).toBe('约 2 分钟')
  h.finish('A')
  expect(h.card('signoff').targets).toEqual(['A'])
  h.sign()
  h.restart()
  expect(h.view().stage).toBe('signed')
  expect(h.dispatches()).toEqual(['A'])
})
scenario('S07', '落选分支嵌套判断及无直接依赖的专属子项', '不发内层选择卡，不计落选时长，只执行 A。', h => {
  h.start(draft([
    decision(), option('A'), option('B'),
    node('inner', { kind: 'decision', decision: spec(), dependsOn: ['B'] }),
    output('sub', ['inner'], { exclusiveForOptionId: 'B', exclusiveDecisionNodeId: 'inner', minutes: 35 }),
    output('linked', [], { exclusiveForOptionId: 'A', exclusiveDecisionNodeId: 'inner', minutes: 60 }),
  ], { deadline: '2026-12-22T10:10:00Z' }))
  h.user(answer(h.card('decision'), 'A'))
  h.snapshot('selected')
  expect(h.view().eta).toBe('约 2 分钟')
  expect(h.view().deadlineAtRisk).toBe(false)
  expect(h.card('decision')).toBeUndefined()
  h.finish('A')
  h.sign()
  h.restart()
  expect(h.view().stage).toBe('signed')
  expect(h.dispatches()).toEqual(['A'])
})
scenario('S08', '混合汇合的执行包、阻塞项与估时', '汇合等待共用材料，运行包只含真实生效的输入。', h => {
  h.start(draft([decision(), facts, option('B'), output('write', ['facts', 'B'])]))
  h.user(answer(h.card('decision'), 'A'))
  h.snapshot('waitingFacts')
  expect(h.view().eta).toBe('约 4 分钟')
  expect(h.task('write').blockedBy).toEqual(['facts'])
  expect(() => h.dispatch()).toThrow('NOT_READY')
  h.finish('facts')
  const run = h.dispatch()
  const pkt = h.db.packet('p', 'write')!
  h.record.packetInputs = pkt.inputs
  expect(pkt.inputs.map(i => i.id)).toEqual(['facts'])
  expect(h.db.matchesPacket('p', pkt)).toBe(true)
  h.finish('write', run)
  h.sign()
  expect(h.view().stage).toBe('signed')
})
scenario('S09', '改选前已签共用稿', '保留原签收与版本，只签 B 新增成品。', h => {
  h.start(draft([decision(), output('common', [], { reusable: true }), gate(['common']), option('B'), output('later', ['d'])]))
  h.user(answer(h.card('decision'), 'A'))
  h.finish('common')
  h.sign()
  const receipt = h.view().signed[0]
  h.user(h.correction('B'))
  h.finish('B')
  h.finish('later')
  expect(h.card('signoff').targets).toEqual(['B', 'later'])
  h.sign()
  h.restart()
  expect(h.view().signed[0]).toEqual(receipt)
  expect(h.task('common').runs).toHaveLength(1)
  expect(h.view().stage).toBe('signed')
})
for (const [key, toolId, capabilities, denied, allow, expected] of [
  ['T01', 'purchase.report', ['purchase.report'], ['purchase'], false, 'DENIED_TOOL'],
  ['T02', 'plain', ['plain'], ['external_write'], false, 'DENIED_TOOL'],
  ['T03', 'internal', ['ai.compose'], [], false, 'paused'],
  ['T04', 'purchase.report', ['purchase.report'], [], false, 'paused'],
  ['T05', 'internal', ['internal', 'ai.compose'], [], false, 'ready'],
] as const) {
  scenario(key, '可复用工具 ' + toolId + '，' + (denied.length ? '内层禁用标签' : expected === 'ready' ? '已授权' : '授权不足'),
    expected === 'ready' ? '已授权共用工具执行一次。' : '未授权工具不能因可复用标记派发。', h => {
      const plan = draft([decision(), node('job', { kind: 'tool', toolId, purpose: 'material', reusable: true }), output()],
        { authorization: auth([...capabilities], [...denied], allow) })
      const created = attempt(() => h.start(plan))
      h.record.create = created
      if (created === 'accepted') {
        h.snapshot('waiting')
        if (expected === 'ready') h.finish('job')
        else h.record.forced = attempt(() => h.dispatch('job'))
      }
      if (expected === 'DENIED_TOOL') expect(created).toBe('DENIED_TOOL')
      else {
        expect(created).toBe('accepted')
        if (expected === 'paused') {
          expect(h.record.forced).toBe('NOT_READY')
          expect(h.task('job').status).toBe('paused')
          h.user(answer(h.card('decision'), 'A'))
          expect(() => h.dispatch('job')).toThrow('NOT_READY')
        }
      }
      expect(h.dispatches()).toEqual(expected === 'ready' ? ['job'] : [])
    })
}
scenario('T06', '注册工具要求购买授权且已批准', '选择完成后注册购买工具可以按审批运行一次。', h => {
  h.start(draft([decision(), node('job', { kind: 'tool', toolId: 'purchase.report', purpose: 'material' }), output()],
    { authorization: auth(['purchase.report', 'ai.compose'], [], true) }))
  expect(() => h.dispatch('job')).toThrow('NOT_READY')
  h.user(answer(h.card('decision'), 'A'))
  h.finish('job')
  h.finish()
  h.sign()
  expect(h.view().stage).toBe('signed')
})

function snap(runId: string, version = 1): RecoverySnapshot {
  return { runId, planId: 'p', nodeId: 'write', version, state: 'running', callId: 'sim-call-' + runId }
}
function recovery(h: Host, snaps: RecoverySnapshot[]) {
  const audit = h.db.auditRecovery('p', 'write', snaps)
  expect(audit.ok).toBe(true)
  return { audit, command: accept(h.card('recovery'), {
    oldRunId: audit.oldRunId!, confirmedStopped: true, stoppedRunIds: audit.requiredRunIds,
    evidenceDigest: audit.evidence!.evidenceDigest,
  }) }
}
function approveOnce(h: Host, snaps: RecoverySnapshot[], ids: string[]) {
  const { audit, command } = recovery(h, snaps)
  h.record.audit = audit
  expect(audit.requiredRunIds).toEqual(ids)
  const before = h.dispatches().length
  const beforeEvents = h.events().length
  expect(() => h.user({ ...command, stoppedRunIds: ids.slice(1) }, 'incomplete', snaps)).toThrow('STOP_CONFIRMATION_REQUIRED')
  expect(() => h.user({ ...command, confirmedStopped: false }, 'unstopped', snaps)).toThrow('STOP_CONFIRMATION_REQUIRED')
  expect(() => h.dispatch()).toThrow('NOT_READY')
  h.restart()
  expect(h.events().length).toBe(beforeEvents)
  expect(h.dispatches()).toHaveLength(before)
  const approve = h.user(command, 'approved', snaps)
  expect(h.user(command, 'approved')).toMatchObject({ duplicate: true, eventId: approve.eventId })
  expect(() => h.user(command, 'second', snaps)).toThrow('STALE_CARD')
  const run = h.dispatch()
  expect(() => h.dispatch()).toThrow('NOT_READY')
  h.finish('write', run)
  h.sign()
  h.restart()
  expect(h.user(command, 'approved')).toMatchObject({ duplicate: true, eventId: approve.eventId })
  expect(h.view().stage).toBe('signed')
  expect(h.view().dispatchable).toEqual([])
  expect(h.dispatches()).toHaveLength(before + 1)
  h.record.dispatchWindow = { beforeApproval: before, beforeEvents, approvalRevision: approve.view.revision,
    afterApproval: h.dispatches().length, added: h.dispatches().length - before }
}
for (const [key, action, running] of [
  ['R01', '纠正', false], ['R02', '改证', false], ['R03', '纠正', true], ['R04', '改证', true],
] as const) {
  scenario(key, (running ? '执行中' : '中断未核回') + '上游' + action, '保留原运行和恢复卡，拒绝重开，核验批准后只派一次。', h => {
    h.start(draft([decision(), output()]))
    h.user(answer(h.card('decision'), 'A'))
    const r = h.dispatch()
    if (!running) h.system({ type: 'recover' })
    const original = h.view()
    const change = attempt(() => action === '纠正' ? h.user(h.correction('B')) : h.system(h.update(spec('ev2', 'B'))))
    const forced = attempt(() => h.dispatch())
    h.record.beforeApproval = { change, forced }
    h.snapshot('attempted')
    expect(change).toBe('REVIEW_REQUIRED')
    expect(forced).toBe('NOT_READY')
    expect(h.view()).toEqual(original)
    if (running) h.system({ type: 'recover' })
    expect(h.card('recovery').runId).toBe(r)
    approveOnce(h, [snap(r)], [r])
  })
}
scenario('R05', '严格模式缺可信快照和无效快照的真实批准', '预览冻结，直接调用批准也拒绝，补齐可信快照才可恢复。', h => {
  h.start(draft([output('write', [])]))
  const r = h.dispatch()
  h.system({ type: 'recover' })
  const good = snap(r)
  const { command } = recovery(h, [good])
  const bad = [undefined, [], [{ ...good, version: 9 }], [good, snap('ghost')], [{ ...good, callId: '' }],
    [{ ...good, state: 'failed' as const }], [{ ...good, state: 'ready' as const }]]
  const checks = bad.map((s, i) => {
    const audit = h.db.auditRecovery('p', 'write', s)
    const approval = attempt(() => h.user(command, 'direct-' + i, s))
    return { frozen: audit.frozen, code: audit.code, approval }
  })
  h.record.negative = checks
  expect(checks.every(c => c.frozen && c.approval === 'REVIEW_REQUIRED')).toBe(true)
  expect(h.dispatches()).toEqual(['write'])
  h.options.recoverySnapshots = () => [good]
  expect(h.db.auditRecovery('p', 'write').evidence?.evidenceDigest).toBe(command.evidenceDigest)
  approveOnce(h, [good], [r])
})
for (const [key, mode] of [['R06', 'A 核回检查失败'], ['R07', 'A 未决'], ['R08', '预算中断后核回'], ['R09', 'A 合法退役']] as const) {
  scenario(key, mode + '后 B 中断', '按事件核对前缀及审批范围，批准前零新增，重启后仅新增一次并签收。', h => {
    const budget = key === 'R08'
    h.start(draft([output('write', []), ...(budget ? [facts] : [])], { budget: { tokens: 10 } }))
    const a = h.dispatch()
    if (budget) {
      h.finish('facts', h.dispatch('facts'), 10)
      expect(h.task('write').runs[0]!.reason).toBe('budget')
      h.user(accept(h.card('budget'), { extend: { tokens: 50 } }))
    } else h.system({ type: 'recover' })
    const cardA = h.card('recovery')
    const snaps = [snap(a)]
    const reconciled = key === 'R06' || budget
    if (reconciled) {
      h.system({ type: 'reconcile', nodeId: 'write', runId: a, version: 1, reason: '【模拟】取回', result: result('A') })
      h.system({ type: 'verify', nodeId: 'write', runId: a, ok: false, reason: '【模拟】返工' })
      snaps[0] = { ...snap(a), state: 'ready', sha256: sha('A') }
    } else {
      const first = recovery(h, snaps)
      h.user(first.command, 'approve-A', snaps)
    }
    const b = h.dispatch()
    h.system({ type: 'recover' })
    if (key === 'R09') {
      snaps[0] = { ...snap(a), state: 'failed', retirement: { stoppedRunIds: [a], nextRunId: b, approvalCardId: cardA.id } }
    }
    if (key !== 'R07') snaps.push(snap(b, reconciled ? 2 : 1))
    const { command, audit } = recovery(h, snaps)
    if (reconciled) {
      const proof = audit.reconciliations[a]!
      expect(verifyReconciliationProof(h.events(), proof, snaps[0]).ok).toBe(true)
      expect(verifyReconciliationProof(h.events(), { ...proof, reason: '' }, snaps[0]).ok).toBe(false)
      expect(verifyReconciliationProof(h.events(), { ...proof, eventId: proof.verifyEventId, verifyEventId: proof.eventId }, snaps[0]).ok).toBe(false)
    }
    if (key === 'R09') expect(audit.evidence!.verifiedPrefix[0]!.kind).toBe('retired')
    const invalid = [[snap(b, reconciled ? 2 : 1)], [{ ...snaps[0]!, version: 9 }, ...snaps.slice(1)],
      [...snaps, snap('unknown')], [{ ...snaps[0]!, callId: '' }, ...snaps.slice(1)]]
    if (key === 'R09') invalid.push([{ ...snaps[0]!, retirement: { ...snaps[0]!.retirement!, approvalCardId: 'bad' } }, snaps[1]!])
    h.record.negatives = invalid.map((variant, i) => ({
      preview: h.db.auditRecovery('p', 'write', variant).code, approval: attempt(() => h.user(command, 'bad-' + i, variant)),
    }))
    expect(h.record.negatives).toEqual(invalid.map(() => ({ preview: expect.any(String), approval: 'REVIEW_REQUIRED' })))
    const beforeRecovery = h.view().budget
    approveOnce(h, snaps, key === 'R07' ? [a, b] : [b])
    expect(h.view().budget).toEqual(beforeRecovery)
    h.record.budget = { beforeRecovery, after: h.view().budget }
  })
}

for (const [key, note] of [['Q01', '当天就选便宜的'], ['Q02', 'A']] as const) {
  scenario(key, '当前条件无匹配，' + note, '维持等待和原卡，不开放撰写。', h => {
    h.start(draft([decision(), output()]))
    const old = h.card('decision')
    h.record.result = attempt(() => h.user(answer(old, note, noMatch)))
    expect(h.task('d').phase).toBe('waiting_human')
    expect(h.card('decision')).toEqual(old)
    expect(h.view().dispatchable).toEqual([])
    h.user(answer(old, 'A'))
    h.finish()
    h.sign()
    expect(h.view().stage).toBe('signed')
  })
}
scenario('Q03', '纠正附带当天到账条件但当前无满足项', '重新等待，撤销旧的写作资格，不把未命中条件当决定。', h => {
  h.start(draft([decision(), output()]))
  h.user(answer(h.card('decision'), 'A'))
  h.user(h.correction('当天就选便宜的', h.view().revision, noMatch))
  expect(h.task('d').phase).toBe('waiting_human')
  expect(h.task('d').decisionRecord).toBeUndefined()
  expect(h.view().dispatchable).toEqual([])
  h.user(answer(h.card('decision'), 'B'))
  h.finish()
  h.sign()
  h.restart()
})
scenario('Q04', '缺证节点恢复、补证分歧及记录漂移', '判断不派发，补证重问只读最新版本和依据。', h => {
  const gap = spec()
  gap.basis.gap = '【模拟】缺速度'
  h.start(draft([decision(gap), output()]))
  const resume = attempt(() => h.user({ type: 'resume', nodeId: 'd' }))
  const dispatched = attempt(() => h.dispatch('d'))
  h.record.attempt = { resume, dispatched }
  expect(dispatched).toBe('NOT_READY')
  expect(h.task('d').phase).toBe('waiting_external')
  h.user({ type: 'pause', nodeId: 'd' })
  h.user({ type: 'resume', nodeId: 'd' })
  h.system(h.update(spec('ev2')))
  expect(h.card('decision').decision?.evidenceVersion).toBe('ev2')
  expect(h.task('d').decisionRecord).toBeUndefined()
  h.restart()
  h.user(answer(h.card('decision'), 'A'))
  h.finish()
  h.sign()
})
scenario('Q05', '仅 B 缺少速度名次', '单边名次不构成一致推荐，不能撤回或自动解锁。', h => {
  h.start(draft([decision(), output()]))
  const c = h.card('decision')
  const next = spec('ev2', 'A')
  delete next.options[1]!.ranks!.speed
  h.record.evaluation = evaluateDecision(next)
  h.record.eligibility = canWithdrawDecision(h.task('d'), next, h.view(), c.decision).eligible
  const direct = attempt(() => h.system({ type: 'withdrawDecision', cardId: c.id, version: c.version, questionVersion: 1,
    evidenceVersion: next.evidenceVersion, basis: next.basis, decision: next, reason: '【模拟】仅 A 可比', recommendation: 'A' }))
  h.record.direct = direct
  expect(direct).toBe('WITHDRAWAL_NOT_ALLOWED')
  expect(h.record.eligibility).toBe(false)
  h.system(h.update(next))
  expect(h.view().withdrawals ?? []).toEqual([])
  expect(h.task('d').phase).toBe('waiting_external')
  expect(h.view().dispatchable).toEqual([])
})
scenario('Q06', '双端同版纠正与刷新后二次纠正', '旧版只能写一次，重试回读原回执，刷新可再改。', h => {
  h.start(draft([decision(), output()]))
  h.user(answer(h.card('decision'), 'A'))
  h.finish()
  const first = h.correction('B')
  const second = h.correction('A')
  const right = new Progress(h.file, { ...h.options, deviceId: 'right' })
  try {
    const ok = h.user(first, 'left')
    const retry = h.user(first, 'left')
    expect(retry).toMatchObject({ duplicate: true, eventId: ok.eventId })
    expect(() => h.user(second, 'left')).toThrow('REQUEST_COLLISION')
    const stale = attempt(() => h.send({ actor: 'user', command: second }, 'right', undefined, right))
    const repeated = attempt(() => h.send({ actor: 'user', command: first }, 'another', undefined, right))
    h.record.race = { stale, repeated, revision: first.revision, after: h.view().revision }
    expect([stale, repeated]).toEqual(['STALE_REVISION', 'STALE_REVISION'])
    expect(h.task('write').version).toBe(2)
    expect(h.task('d').decisionRecord?.selectedOptionId).toBe('B')
    const refreshed = right.show('p').revision
    h.send({ actor: 'user', command: { ...second, revision: refreshed } }, 'fresh', undefined, right)
    expect(h.task('d').decisionRecord?.selectedOptionId).toBe('A')
    h.finish()
    h.sign()
    h.restart()
    expect(h.user(first, 'left').eventId).toBe(ok.eventId)
    expect(h.dispatches()).toEqual(['write', 'write'])
  } finally { right.close() }
})
scenario('Q07', '旧调用首次纠正及同证据重复改写', '兼容一次无版本旧请求，重复纠正需新 revision。', h => {
  h.start(draft([decision(), output()]))
  h.user(answer(h.card('decision'), 'A'))
  const legacy = { type: 'correctDecision' as const, nodeId: 'd', questionVersion: 1, evidenceVersion: 'ev1', note: 'B' }
  h.user(legacy)
  expect(() => h.user({ ...legacy, note: 'A' })).toThrow('STALE_REVISION')
  h.user(h.correction('A'))
  h.finish()
  h.sign()
})
scenario('Q08', '补证后更新未回答的真实问题并收敛', '转为系统撤回，旧卡失效，重开只写一次。', h => {
  h.start(draft([decision(), output()]))
  const c = h.card('decision')
  h.system(h.update(spec('ev2', 'A')))
  expect(h.task('d').decisionRecord).toMatchObject({ actor: 'system', outcome: 'withdrawn', recommendedOptionId: 'A' })
  expect(h.view().withdrawals).toHaveLength(1)
  expect(() => h.user(answer(c, 'B'))).toThrow(expect.objectContaining({ code: 'QUESTION_WITHDRAWN' }))
  expect(h.view().preferences ?? []).toEqual([])
  h.finish()
  h.sign()
  h.restart()
  expect(h.dispatches()).toEqual(['write'])
})
scenario('Q09', '补证后旧缺口记录与新问题冲突', '移除旧活动记录，仅在历史中保留缺证依据。', h => {
  const gap = spec()
  gap.basis.gap = '【模拟】缺报价'
  h.start(draft([decision(gap), output()]))
  h.system(h.update(spec('ev2')))
  h.system(h.update(spec('ev3')))
  h.record.current = h.task('d')
  expect(h.task('d').decisionRecord).toBeUndefined()
  expect(h.view().decisionHistory![0]!.outcome).toBe('gap_blocked')
  expect(h.card('decision').decision).toEqual(h.task('d').decision)
})
scenario('Q10', '硬条件唯一候选与当前条件不兼容', '原条件仍须复核，不能直接用唯一剩余候选完成。', h => {
  const v = evaluateDecision(spec(), [{ ...noMatch, id: 'allow1', value: 1 }], [
    { id: 'custom', dimension: 'cost', condition: noMatch, scope: 'plan', source: 'user_initial', label: '【模拟】当天' },
  ])
  h.record.evaluation = v
  expect(v.outcome).toBe('ask')
})
scenario('Q11', '历史视角被删及本人亲决标记被后续证据省略', '不绕过撤回校验，也不丢弃亲决要求。', h => {
  h.start(draft([decision({ ...spec(), requireUserDecision: true }), output()]))
  const next = spec('ev2', 'A')
  h.system(h.update(next))
  const current = h.card('decision')
  expect(current.decision?.requireUserDecision).toBe(true)
  const newer = spec('ev3', 'A')
  expect(() => h.system({ type: 'withdrawDecision', cardId: current.id, version: current.version,
    questionVersion: current.decision!.questionVersion, evidenceVersion: newer.evidenceVersion, decision: newer,
    recommendation: 'A', basis: newer.basis, reason: '【模拟】收敛' })).toThrow('USER_DECISION_REQUIRED')
})
scenario('Q12', '直接更新时删掉整个原比较视角', '未核实全部比较维度不能借更新撤回。', h => {
  h.start(draft([decision(), output()]))
  const next = spec('ev2', 'A')
  for (const opt of next.options) delete opt.ranks!.speed
  h.system(h.update(next))
  expect(h.view().withdrawals ?? []).toEqual([])
  expect(h.task('d').phase).not.toBe('done')
  expect(h.view().dispatchable).toEqual([])
})

interface Pair {
  case: string
  source: string
  draft: { id: string; revision: number; planningCalls: number; validation: { status: string }; deliverables: PlanInput['deliverables']; authorization: PlanInput['authorization']; budget: PlanInput['budget'] }
  toProgress: PlanInput
  artifact: { id: string; text: string; sha256: string }
  expectedEvaluation: string
}
function frozenPair(h: Host, group: 'planner' | 'research', key: string) {
  const raw = readFileSync(join(here, 'fixtures/hive-v1-rework3', group, 'pairs.json'))
  const hash = sha(raw)
  expect(hash).toBe(group === 'planner' ? '36fc2749f3de530c9607d9521e933718f385911aa3c0039f3018fb01395ca449'
    : '418a8cc30f7bd3761913cfa44499f0c5db7bfc974235d958a7fa7e463893a767')
  const pairs = JSON.parse(raw.toString()) as Pair[]
  expect(pairs).toHaveLength(group === 'planner' ? 4 : 3)
  const pair = pairs.find(p => p.case === key)!
  expect(pair).toBeDefined()
  h.record.pair = { source: pair.source, key, hash, planningCalls: pair.draft.planningCalls, id: pair.draft.id }
  return pair
}
for (const [key, group, name] of [
  ['P02R', 'planner', 'sized'], ['J01R', 'research', 'research'],
  ['J02R', 'research', 'ordinary'], ['J03R', 'research', 'personal'],
] as const) {
  scenario(key, '旧映射只读预览并重新确认 ' + name, '补齐材料范围并确认后才能执行。', h => {
    const { toProgress: plan } = frozenPair(h, group, name)
    h.create(plan)
    h.restart()
    expect(h.view().validation?.status).toBe('needs_clarification')
    expect(h.view().dispatchable).toEqual([])
    const old = h.card('plan')
    h.user(accept(old))
    const prompt = h.card('plan')
    expect(prompt.id).not.toBe(old.id)
    expect(prompt.clarification).toBeTruthy()
    expect(h.view().confirmation).toBeUndefined()
    expect(h.view().dispatchable).toEqual([])
    expect(() => h.user(accept(old))).toThrow('STALE_CARD')
    const revised = structuredClone(plan)
    for (const node of revised.nodes) {
      if (node.purpose === 'material' || node.purpose === 'deliverable') {
        node.materialRefs = node.id === 'n1' ? (plan.materials ?? []).flatMap(m =>
          m.id && m.sha256 ? [{ id: m.id, sha256: m.sha256 }] : []) : []
      }
    }
    h.send({ actor: 'chief', command: { type: 'reviseDraft', baseDraftRevision: h.view().draftRevision!, plan: revised } })
    expect(h.view().validation?.canConfirm).toBe(true)
    h.user(accept(h.card('plan')))
    h.restart()
    expect(h.view().dispatchable).toContain('n1')
    h.dispatch('n1')
    expect(h.dispatches()).toEqual(['n1'])
  })
}
for (const [i, name] of ['empty', 'sized', 'prior', 'replan-cleared'].entries()) {
  scenario('P0' + (i + 1), '冻结规划器映射 ' + name, '真实映射建稿并按原稿确认一次，错件及授权预算变更拒绝，执行为零。', h => {
    const { draft: source, toProgress: plan } = frozenPair(h, 'planner', name)
    const changed = [{ ...source.deliverables![0]!, title: '【模拟】另一件成品' }]
    expect(() => h.create({ ...plan, deliverables: changed })).toThrow('SCOPE_MISMATCH')
    h.create(plan)
    const v = h.view()
    expect(v.validation?.status).toBe(source.validation.status)
    expect(v.planningCalls).toBe(source.planningCalls)
    expect(v.materials ?? []).toEqual(plan.materials ?? [])
    expect(v.fromSummary).toEqual(plan.fromSummary)
    if (name === 'replan-cleared') {
      expect(v.fromSummary?.materials).toHaveLength(1)
      expect(extractVerifiableHistory(h.events(), 'copy').materials).toEqual([])
    }
    const c = accept(h.card('plan'), { draftId: source.id, draftRevision: source.revision,
      deliverables: source.deliverables!, budget: source.budget!, authorization: source.authorization! })
    expect(() => h.user({ ...c, deliverables: changed })).toThrow('SCOPE_MISMATCH')
    expect(() => h.user({ ...c, budget: { tokens: 1 } })).toThrow('SCOPE_MISMATCH')
    expect(() => h.user({ ...c, authorization: { ...source.authorization!, scope: 'out-of-scope' } })).toThrow('SCOPE_MISMATCH')
    expect(h.view().stage).toBe('draft')
    const ok = h.user(c, 'confirm')
    expect(h.user(c, 'confirm')).toMatchObject({ duplicate: true, eventId: ok.eventId })
    h.restart()
    expect(h.view().stage).toBe('active')
    expect(h.events()).toHaveLength(2)
    expect(h.view().executionCount).toBe(0)
  })
}
function evaluation(artifact: Pair['artifact']): DecisionSpec {
  // 用冻结正文的两项费用和天数生成可复核的【模拟】评估，不调用模型。
  const source = JSON.parse(artifact.text) as {
    options: { id: string; label: string }[]; priorities: { id: string; label: string }[]
    evidence: { optionId: string; source: string; metric: string; value: number }[]
  }
  const metric = (id: string, label: string) => source.evidence.find(e => e.optionId === id && e.metric === label)!.value
  return {
    questionVersion: 1, evidenceVersion: artifact.sha256, scope: 'plan', prompt: '【模拟】优先考虑哪项',
    options: source.options.map(o => ({ ...o, note: o.label, ranks: Object.fromEntries(source.priorities.map(p =>
      [p.id, 1 + source.options.filter(other => metric(other.id, p.label) < metric(o.id, p.label)).length])) })),
    basis: { summary: '【模拟】冻结报价核对', columns: ['方案', '指标', '值'],
      rows: source.evidence.map(e => [e.optionId, e.metric, String(e.value)]), sources: source.evidence.map(e => e.source) },
  }
}
for (const [i, name] of ['research', 'ordinary', 'personal'].entries()) {
  scenario('J0' + (i + 1), '冻结调研映射 ' + name, name === 'ordinary' ? '仅普通人工卡，不调用评估，答后撰写一次。'
    : name === 'personal' ? '核实前零卡，核实后本人一问，答后只写一次。' : '核实前零卡，首选一致系统推荐，零提问，撰写一次。', h => {
    const pair = frozenPair(h, 'research', name)
    const { toProgress: plan, artifact } = pair
    const ordinary = name === 'ordinary'
    expect(sha(artifact.text)).toBe(artifact.sha256)
    h.start(plan)
    h.snapshot('confirmed')
    expect(h.card('decision')).toBeUndefined()
    const runId = h.dispatch('n1')
    h.send({ actor: 'worker', command: { type: 'submit', nodeId: 'n1', runId,
      result: { summary: artifact.text, artifacts: [{ path: artifact.id, sha256: artifact.sha256 }] } } })
    h.snapshot('submitted')
    h.system({ type: 'verify', nodeId: 'n1', runId, ok: true, reason: '【模拟】原文摘要匹配' })
    h.snapshot('beforeEvaluation')
    h.restart()
    h.record.refs = h.task('n2').researchEvidenceNodeIds ?? []
    expect(h.view().dispatchable).toEqual([])
    expect(h.record.refs).toEqual(ordinary ? [] : ['n1'])
    expect(h.task('n2').phase).toBe(ordinary ? 'waiting_human' : 'waiting_external')
    expect(h.view().inbox.decisions).toHaveLength(ordinary ? 1 : 0)
    expect(h.task('n2').decisionRecord).toBeUndefined()
    if (!ordinary) {
      const evalCommand = { type: 'updateEvidence' as const, nodeId: 'n2', expectedPhase: 'waiting_external' as const,
        expectedRevision: h.view().revision, decision: evaluation(artifact) }
      const response = h.system(evalCommand, 'first')
      expect(h.system(evalCommand, 'first').eventId).toBe(response.eventId)
      expect(() => h.system(evalCommand, 'late')).toThrow('STALE_REVISION')
      h.snapshot('evaluated')
      h.restart()
    }
    if (name === 'research') {
      expect(h.view().inbox.decisions).toEqual([])
      expect(h.task('n2').decisionRecord).toMatchObject({ actor: 'system', outcome: 'auto_resolved', selectedOptionId: 'A',
        evidenceVersion: artifact.sha256 })
      expect(h.view().withdrawals ?? []).toEqual([])
    } else {
      expect(h.view().inbox.decisions).toHaveLength(1)
      expect(() => h.dispatch('n3')).toThrow('NOT_READY')
      const c = h.card('decision')
      const reply = answer(c, ordinary ? '室内' : 'B')
      h.user(reply)
      h.snapshot('answered')
      expect(() => h.user(reply)).toThrow('STALE_CARD')
      if (!ordinary) expect(h.task('n2').decisionRecord?.actor).toBe('user')
    }
    expect(h.events().filter(e => e.command.type === 'updateEvidence')).toHaveLength(ordinary ? 0 : 1)
    h.finish('n3')
    h.sign()
    h.restart()
    expect(h.dispatches()).toEqual(['n1', 'n3'])
    expect(h.view().stage).toBe('signed')
    expect(h.view().logs?.filter(l => l.kind === 'decision_asked')).toHaveLength(name === 'personal' ? 1 : 0)
    expect(h.questionCount()).toBe(name === 'research' ? 0 : 1)
  })
}
scenario('J04', '首次分歧、缺口、补齐和旧响应', '有效来源就绪后核验，缺证不派判断，补齐仅一问，答后下游一次。', h => {
  h.start(draft([facts, choose(['facts']), output()]))
  const stale = h.update(spec())
  const early = attempt(() => h.system(stale))
  h.record.early = early
  expect(early).toBe('STALE_DECISION_STATE')
  h.finish('facts')
  const gap = spec()
  gap.basis.gap = '【模拟】缺报价'
  expect(() => h.system({ type: 'updateEvidence', nodeId: 'd', decision: gap })).toThrow('STALE_REVISION')
  h.system(h.update(gap))
  expect(h.task('d').phase).toBe('waiting_external')
  expect(h.view().dispatchable).toEqual([])
  expect(h.card('decision')).toBeUndefined()
  h.system(h.update(spec('ev2')))
  expect(h.view().inbox.decisions).toHaveLength(1)
  const c = h.card('decision')
  h.restart()
  h.user(answer(c, 'A'))
  h.finish()
  h.sign()
  expect(h.dispatches()).toEqual(['facts', 'write'])
})
scenario('J05', '非调研缺省、空值与空数组', '普通人工选择不允许系统代答或转为调研。', h => {
  const inputs = [undefined, null, []]
  h.start(draft([facts, ...inputs.map((refs, i) => choose(refs, { id: 'q' + i })), output('write', ['q0', 'q1', 'q2'])]))
  h.finish('facts')
  for (const [i] of inputs.entries()) {
    const nodeId = 'q' + i
    expect(() => h.system({ type: 'updateEvidence', nodeId, decision: spec('ev', 'A'),
      expectedPhase: 'waiting_human', expectedRevision: h.view().revision })).toThrow('BAD_DECISION')
    h.user(answer(h.view().cards.find(c => c.nodeId === nodeId)!, 'A'))
  }
  h.finish()
  h.sign()
})
scenario('J06', '来源自引、跨图、旁路、非材料、重复及非选择节点', '无效来源建稿即拒绝，不能借绑定扩大范围。', h => {
  const invalid = [
    choose(['d']), choose(['ghost']), choose(['other']), choose(['product'], { dependsOn: ['product'] }),
    choose(['facts', 'facts']), node('d', { purpose: 'material', dependsOn: ['facts'], researchEvidenceNodeIds: ['facts'] }),
  ]
  const checks = invalid.map((n, i) => attempt(() => h.create(draft(
    [facts, node('other', { purpose: 'material' }), output('product', []), n, output()], { id: 'invalid-' + i }))))
  h.record.rejected = checks
  expect(checks).toEqual(invalid.map(() => 'BAD_RESEARCH_SOURCE'))
})
scenario('J07', '间接材料来源修订、驳回与重拟', '每版按当前依赖链核对，重启保留绑定，硬条件充分时不提问。', h => {
  const plan = draft([facts, node('mid', { purpose: 'material', dependsOn: ['facts'] }),
    choose(['facts'], { dependsOn: ['mid'] }), output()], { hardConstraints: [{ ...noMatch, value: 1 }] })
  h.create(plan)
  h.send({ actor: 'chief', command: { type: 'reviseDraft', plan, baseDraftRevision: 1 } })
  expect(h.task('d').researchEvidenceNodeIds).toEqual(['facts'])
  h.user(accept(h.card('plan'), { approve: false, note: '【模拟】重拟' }))
  h.send({ actor: 'chief', command: { type: 'redraft', plan } })
  h.restart()
  expect(h.task('d').researchEvidenceNodeIds).toEqual(['facts'])
  h.user(accept(h.card('plan')))
  h.finish('facts')
  h.finish('mid')
  h.system(h.update(spec()))
  expect(h.task('d').decisionRecord).toMatchObject({ selectedOptionId: 'B', actor: 'system' })
  expect(h.card('decision')).toBeUndefined()
  h.finish()
  h.sign()
})
scenario('J08', '首次调研证据冲突', '冲突不能系统代答，后续等待核实或本人。', h => {
  h.start(draft([facts, choose(['facts']), output()]))
  h.finish('facts')
  const conflict = spec('ev', 'A')
  conflict.basis.conflict = '【模拟】来源相悖'
  h.system(h.update(conflict))
  expect(h.task('d').phase).not.toBe('done')
  expect(h.view().dispatchable).toEqual([])
  expect(h.view().withdrawals ?? []).toEqual([])
  h.restart()
})

scenario('H01', '缺 nodes 的历史与健康计划同库', '逐条隔离异常，健康计划可读，原行不改变。', h => {
  h.create(draft([output('write', [])]))
  const base = h.events()[0]!
  const sql = new DatabaseSync(h.file)
  try {
    const broken = { ...base, planId: 'broken', id: 'old', command: { type: 'create', plan: { id: 'broken', name: '【模拟】缺图', goal: '【模拟】目标', success: '核对' } } }
    sql.prepare('INSERT INTO progress_events VALUES (?, ?, ?, ?, ?, ?)').run(base.workspaceId, broken.planId, 1, broken.id, base.requestId, JSON.stringify(broken))
    const rows = h.db.inspectAll()
    h.record.list = rows.map(r => [r.planId, r.ok, r.ok ? r.view.stage : r.isolated.isolationReason])
    expect(rows).toHaveLength(2)
    expect(rows.find(r => r.planId === 'broken')).toMatchObject({ ok: false, isolated: { readOnly: true, dispatchable: [], signed: [] } })
    expect(rows.find(r => r.planId === 'p')!.ok).toBe(true)
    expect(h.db.events('broken')).toEqual([broken])
  } finally { sql.close() }
})
for (const [key, clear] of [['H02', false], ['H03', true]] as const) {
  scenario(key, clear ? '显式删空后再次省略材料' : '修订省略材料', '视图、历史提取和重拟种子同源，来源摘要不回填。', h => {
    const plan = draft([output('write', [])])
    const materials = [{ id: 'm', name: '【模拟】报价.csv' }]
    h.create({ ...plan, materials, fromSummary: { materials, inheritedApproval: false } })
    h.send({ actor: 'chief', command: { type: 'reviseDraft', baseDraftRevision: 1, plan: { ...plan, ...(clear && { materials: [] }) } } })
    h.send({ actor: 'chief', command: { type: 'reviseDraft', baseDraftRevision: 2, plan } })
    h.restart()
    const history = extractVerifiableHistory(h.events(), 'history')
    const copy = copyReplanSeed(h.events(), 'new')
    h.record.materials = { view: h.view().materials, source: h.view().fromSummary, history: history.materials, copy }
    expect(copy.ok).toBe(true)
    expect(h.view().fromSummary!.materials).toEqual(materials)
    expect(h.view().materials).toEqual(clear ? [] : materials)
    expect(history.materials.map(m => m.id)).toEqual(clear ? [] : ['m'])
    if (copy.ok) expect(copy.seed.materials).toEqual(history.materials)
  })
}
for (const [key, kind] of [['H04', 'user'], ['H05', 'decision']] as const) {
  scenario(key, '驳回初稿后无用途反馈稿接 ' + kind, '新图单独判歧义，可信 R2 重拟，R3 仅签反馈稿。', h => {
    const legacy = (nodes: NodeInput[]): PlanInput => ({ id: 'p', name: '【模拟】无用途稿', goal: '【模拟】核查', success: '核查', mode: 'delivery', nodes })
    h.create(legacy([node('old')]))
    h.user(accept(h.card('plan'), { approve: false, note: '【模拟】重拟' }))
    h.send({ actor: 'chief', command: { type: 'redraft', plan: legacy([
      node('b', { policy: '反馈' }), node('tail', { kind, dependsOn: ['b'] }),
    ]) } })
    h.user(accept(h.card('plan')))
    h.finish('b')
    if (kind === 'user') h.user({ type: 'done', nodeId: 'tail', version: 1, note: '【模拟】已阅' })
    else h.user(answer(h.card('decision'), '【模拟】已阅'))
    const events = h.events()
    const r2 = replay(events, { trustedRuleVersion: 'legacy-r2' })
    const r3 = replay(events, { trustedRuleVersion: 'legacy-r3' })
    const inspected = inspectEvents(events)
    h.record.versions = { r2: r2.stage, r3: r3.cards, isolated: !inspected.ok }
    expect(r2.stage).toBe('redraft')
    expect(r3.cards[0]?.targets).toEqual(['b'])
    expect(inspected).toMatchObject({ ok: false, isolated: { isolationReason: 'AMBIGUOUS_LEGACY_RULES' } })
  })
}
scenario('H06', '清单反序与实质变化', '建稿及确认一致接受同项反序，仍拒重复、错件、缺件及夹带。', h => {
  const nodes = [output('first', []), output('second', [])]
  const reversed = nodes.toReversed().map(n => ({ nodeId: n.id, title: n.title, purpose: 'deliverable' as const, kind: 'ai' as const }))
  const [a, b] = [reversed[0]!, reversed[1]!]
  const negative = [[a, a], [a], [a, b, b], [a, { ...b, title: '【模拟】错件' }], [a, { ...b, capability: 'ai.compose' }]]
  for (const deliverables of negative) expect(() => h.create(draft(nodes, { deliverables }))).toThrow('SCOPE_MISMATCH')
  h.create(draft(nodes, { deliverables: reversed }))
  const c = h.card('plan')
  for (const deliverables of negative) expect(() => h.user(accept(c, { deliverables }))).toThrow('SCOPE_MISMATCH')
  h.user(accept(c, { deliverables: reversed }))
  expect(h.view().confirmation!.deliverables).toEqual(reversed.toReversed())
  h.finish('second')
  h.finish('first')
  h.sign()
  h.restart()
})
for (const [i, name] of ['r2-mixed', 'r2-only', 'r3-mixed', 'r3-only'].entries()) {
  scenario('L0' + (i + 1), '历史库副本 ' + name, i < 2 ? '同一批请求重放两遍，事件、签收和回执不变。' : '两次重开仍隔离，错误和原始事件不变。', h => {
    const dir = join(here, 'fixtures/history')
    const entries = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).samples as {
      id: string; file: string; sha256: string; expectedError?: string; expectedCount: number; expectedStage?: string; expectedSigned?: number
    }[]
    const sample = entries.find(r => r.id === name)!
    const source = join(dir, sample.file)
    const copy = join(dirname(h.file), 'legacy.db')
    expect(sha(readFileSync(source))).toBe(sample.sha256)
    copyFileSync(source, copy)
    const passes = []
    let original: Event[] | undefined
    for (let pass = 1; pass <= 2; pass++) {
      const db = new Progress(copy, { workspaceId: 'offline', deviceId: 'replay', tools: [{ id: 'verify.review', tags: [] }] })
      try {
        const events = db.events('p')
        original ??= events
        expect(events).toHaveLength(sample.expectedCount)
        expect(events).toEqual(original)
        const inspected = db.inspect('p')
        let duplicates = 0
        if (sample.expectedError) {
          expect(inspected).toMatchObject({ ok: false, isolated: { isolationReason: sample.expectedError, signed: [], dispatchable: [] } })
          const last = events.at(-1)!
          expect(() => db.apply('p', last.requestId, last)).toThrow(sample.expectedError)
        } else {
          expect(inspected).toMatchObject({ ok: true, view: { stage: sample.expectedStage } })
          if (inspected.ok) expect(inspected.view.signed).toHaveLength(sample.expectedSigned!)
          for (const event of events) {
            expect(db.apply('p', event.requestId, event)).toMatchObject({ duplicate: true, eventId: event.id })
            duplicates++
          }
        }
        expect(db.events('p')).toEqual(original)
        passes.push({ pass, events: events.length, duplicates, rows: sha(JSON.stringify(events)),
          dispatches: events.filter(e => e.command.type === 'dispatch').length,
          stage: inspected.ok ? inspected.view.stage : inspected.isolated.isolationReason,
          signed: inspected.ok ? inspected.view.signed.length : inspected.isolated.signed.length })
      } finally { db.close() }
    }
    expect(sha(readFileSync(source))).toBe(sample.sha256)
    h.record.historyCopy = { sha256: sample.sha256, passes }
  })
}

scenario('J09', '无旧 decision 的首次评估与直接撤回入口', '首次无旧题可撤，仅接受等待核验状态的评估，系统推荐且不记撤回。', h => {
  h.start(draft([facts, choose(['facts']), output()]))
  h.finish('facts')
  const c = h.card('decision')
  const evidence = spec('first', 'A')
  const withdrawal = attempt(() => h.system({ type: 'withdrawDecision', cardId: c?.id ?? 'none', version: c?.version ?? 0,
    questionVersion: 1, evidenceVersion: 'first', reason: '【模拟】收敛', recommendation: 'A', basis: evidence.basis, decision: evidence }))
  h.snapshot('firstAttempt')
  const reply = attempt(() => h.system(h.update(evidence)))
  h.record.route = { withdrawal, reply, cards: h.view().inbox.decisions.length }
  expect(h.task('d').decisionRecord).toMatchObject({ actor: 'system', outcome: 'auto_resolved' })
  expect(withdrawal).toBe('STALE_CARD')
  expect(h.view().withdrawals ?? []).toEqual([])
  h.finish()
  h.sign()
  h.restart()
})
scenario('Q13', '真实问题转缺证后补齐收敛', '系统撤回原题，保留原卡身份，旧回答可看到撤回原因。', h => {
  h.start(draft([decision(), output()]))
  const c = h.card('decision')
  const gap = spec('gap')
  gap.basis.gap = '【模拟】核实缺失数据'
  h.system(h.update(gap))
  expect(h.card('decision')).toBeUndefined()
  h.restart()
  h.system(h.update(spec('settled', 'A')))
  expect(h.task('d').decisionRecord).toMatchObject({ actor: 'system', outcome: 'withdrawn', cardId: c.id })
  expect(() => h.user(answer(c, 'B'))).toThrow(expect.objectContaining({ code: 'QUESTION_WITHDRAWN' }))
  h.finish()
  h.sign()
  h.restart()
})
scenario('Q14', '首笔携带过期 revision 与已更换证据的纠正', '过期首笔拒绝，刷新后同题新证据可纠正。', h => {
  h.start(draft([decision(), output()]))
  h.user(answer(h.card('decision'), 'A'))
  const old = h.correction('B')
  h.system({ type: 'tick' })
  expect(() => h.user(old)).toThrow('STALE_REVISION')
  h.system(h.update(spec('current')))
  expect(() => h.user({ ...old, revision: h.view().revision })).toThrow('STALE_EVIDENCE_VERSION')
  h.user(h.correction('B'))
  h.finish()
  h.sign()
  h.restart()
})
scenario('R10', '中断的注册工具及上游变更', '中断保留未决记录，禁止凭改选再派，可信核验后只派一次。', h => {
  h.start(draft([decision(), output('write', ['d'], { kind: 'tool', toolId: 'internal' })], { authorization: auth(['internal']) }))
  h.user(answer(h.card('decision'), 'A'))
  const a = h.dispatch()
  h.system({ type: 'recover' })
  expect(h.task('write').phase).toBe('unresolved')
  expect(() => h.user(h.correction('B'))).toThrow('REVIEW_REQUIRED')
  approveOnce(h, [snap(a)], [a])
})
scenario('R11', '占用快照批准卡错配与无效退役结构', '预览及直批均拒绝无效来源，原运行不变。', h => {
  h.start(draft([output('write', [])]))
  const r = h.dispatch()
  h.system({ type: 'recover' })
  const valid = snap(r)
  const { command } = recovery(h, [valid])
  const checks = [[{ ...valid, approvalCardId: 'foreign' }], [{ ...valid, retirement: null } as unknown as RecoverySnapshot]].map((s, i) => {
    const preview = attempt(() => { const v = h.db.auditRecovery('p', 'write', s); if (v.frozen) throw Error('frozen') })
    const approval = attempt(() => h.user(command, 'direct-' + i, s))
    return { preview, approval }
  })
  h.record.invalid = checks
  expect(checks.every(c => c.preview === 'frozen' && c.approval === 'REVIEW_REQUIRED')).toBe(true)
  expect(h.dispatches()).toHaveLength(1)
  approveOnce(h, [valid], [r])
})
scenario('R12', '核回已提交但仍待检查时尝试改选', '核回结果未经检查不作废，不得重新派发。', h => {
  h.start(draft([decision(), output()]))
  h.user(answer(h.card('decision'), 'A'))
  const runId = h.dispatch()
  h.system({ type: 'recover' })
  h.system({ type: 'reconcile', nodeId: 'write', runId, version: 1, reason: '【模拟】找回回执', result: result('reconciled') })
  expect(() => h.user(h.correction('B'))).toThrow('REVIEW_REQUIRED')
  expect(() => h.dispatch()).toThrow('NOT_READY')
  h.system({ type: 'verify', nodeId: 'write', runId, ok: true, reason: '【模拟】已核实' })
  h.sign()
  expect(h.dispatches()).toEqual(['write'])
  h.restart()
})
scenario('S10', '嵌套选择从落选改为生效再改回', '仅当前分支的问题生效，旧内层卡作废，落选不派发。', h => {
  const nested = node('inner', { kind: 'decision', decision: { ...spec(), requireUserDecision: true }, dependsOn: ['B'] })
  const b = { ...option('B'), purpose: 'material' as const }
  h.start(draft([decision(), option('A'), b, nested, output('nested', ['inner'], { exclusiveForOptionId: 'B', exclusiveDecisionNodeId: 'inner' })]))
  h.user(answer(h.card('decision'), 'A'))
  h.user(h.correction('B'))
  h.finish('B')
  const c = h.card('decision')
  expect(c.nodeId).toBe('inner')
  h.user(h.correction('A'))
  expect(() => h.user(answer(c, 'B'))).toThrow('STALE_CARD')
  expect(h.view().dispatchable).toEqual(['A'])
  h.finish('A')
  h.sign()
  h.restart()
  expect(h.view().stage).toBe('signed')
})
