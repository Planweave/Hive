import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import {
  Progress, auditMerge, project, replay, type Card, type NodeInput, type PlanInput,
  type Request, type Result, type Change, type Policy,
} from '../src/progress/index.js'

const databases: Progress[] = []
const dirs: string[] = []
afterEach(() => {
  for (const db of databases.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const node = (id: string, extra: Partial<NodeInput> = {}): NodeInput => ({
  ...(extra.executor || extra.capability || extra.type ? {} : { kind: 'ai' as const }), id, title: '【模拟】' + id, policy: '探索', why: '了解需求', gate: '提供证据', dependsOn: [], ...extra,
})
const plan = (nodes = [node('a')], extra: Partial<PlanInput> = {}): PlanInput => ({
  id: 'p', name: '【模拟】写作计划', goal: '确定选题', success: '有两份可检查的草稿', nodes, ...extra,
})
const result = (name: string): Result => ({
  summary: name, artifacts: [{ path: 'mock/' + name, sha256: 'a'.repeat(64) }],
  assessment: { verdict: 'unknown', finding: '尚缺回复', basis: '用户尚未填写观察记录' },
})
const change = (nodeId: string, policy: Policy = '反馈'): Change => ({
  nodeId, instruction: '收集样本', strategy: { policy, why: '证据不够', gate: '有五份回复' },
})

function open(file = ':memory:') {
  let now = Date.parse('2026-12-21T10:00:00-08:00')
  const db = new Progress(file, {
    deviceId: 'test', workspaceId: 'sandbox', now: () => new Date(now).toISOString(),
    tools: [{ id: 'verify.review', tags: ['local'] }, { id: 'read', tags: ['local'] }, { id: 'web', tags: ['network'] }],
  })
  databases.push(db)
  const view = () => db.show('p')
  const get = (id: string) => view().nodes.find(n => n.id === id)!
  const send = (request: Request, key = 'r' + db.events('p').length) => db.apply('p', key, request)
  const create = (p: PlanInput) => send({ actor: 'chief', command: { type: 'create', plan: p } })
  const card = (kind: Card['kind']) => view().cards.find(x => x.kind === kind)!
  const choice = (c: Card, approve = true, targets?: string[]): Request => ({
    actor: 'user', command: { type: 'decide', cardId: c.id, version: c.version, approve, note: '补齐依据',
      ...(approve && c.manifest && { previewed: c.manifest }), ...(targets && { targets }) },
  })
  function start(p: PlanInput) { create(p); send(choice(card('plan'))) }
  const dispatch = (nodeId: string) => send({ actor: 'system', command: { type: 'dispatch', nodeId, revision: view().revision } }).eventId
  const propose = (...changes: Change[]) => send({ actor: 'chief', command: {
    type: 'propose', reason: '需要样本', changes, revision: view().revision,
  } }).eventId
  const save = (nodeId: string, runId: string, proposalId: string) => send({ actor: 'system', command: {
    type: 'save', nodeId, runId, proposalId, checkpoint: 'resume-' + runId,
  } })
  const submit = (nodeId: string, runId: string, output = result(runId)) => send({
    actor: 'worker', command: { type: 'submit', nodeId, runId, result: output },
  })
  function verify(nodeId: string, runId: string, ok = true, tokens = 1) {
    send({ actor: 'system', command: { type: 'verify', nodeId, runId, ok, reason: '检查记录', usage: { tokens } } })
  }
  function complete(id: string) {
    const run = get(id).runId ?? dispatch(id)
    submit(id, run)
    verify(id, run)
    return run
  }
  const tick = (minutes: number) => {
    now += minutes * 60000
    send({ actor: 'system', command: { type: 'tick' } })
  }
  return { db, view, get, send, create, card, choice, start, dispatch, propose, save, submit, verify, complete, tick }
}

test('A1.5 / A1.7 G0 未批禁止派发，打回携意见重拆，旧卡过期，确认后锁图', () => {
  const h = open()
  h.create(plan())
  expect(h.view().strategies).toEqual([])
  expect(() => h.dispatch('a')).toThrow('NOT_ACTIVE')
  const approve = h.choice(h.card('plan'))
  h.send(h.choice(h.card('plan'), false))
  expect(h.view().feedback).toBe('补齐依据')
  const draft = { actor: 'chief', command: { type: 'redraft', plan: plan([node('b')]) } } as const
  h.send(draft)
  expect(() => h.send(approve)).toThrow('STALE_CARD')
  h.send(h.choice(h.card('plan')))
  expect(h.view().dispatchable).toEqual(['b'])
  expect(() => h.send(draft)).toThrow('STRUCTURE_LOCKED')
})

test('A1.10 / A1.13 本人待办、观察、G1、AI、门禁、判断和签收分别推进', () => {
  const h = open()
  h.start(plan([
    node('todo', { executor: 'user', policy: '积累' }),
    node('watch', { kind: 'observation', policy: '时间', dependsOn: ['todo'] }),
    node('choose', { kind: 'decision', policy: '结果', dependsOn: ['watch'] }),
    node('draft', { policy: '交付', dependsOn: ['choose'] }),
    node('sign', { kind: 'signoff', dependsOn: ['draft'] }),
  ], { contextFiles: ['mock/style'] }))
  expect(h.view().inbox.todos).toEqual(['todo'])
  expect(h.view().cards).toHaveLength(0)
  expect(() => h.dispatch('draft')).toThrow('NOT_READY')
  h.send({ actor: 'user', command: { type: 'done', nodeId: 'todo', note: '已填', version: 1 } })
  expect(h.view().inbox.observations).toEqual(['watch'])
  h.send({ actor: 'user', command: { type: 'resume', nodeId: 'watch' } })
  h.send(h.choice(h.card('decision')))
  const run = h.dispatch('draft')
  expect(h.db.packet('p', 'draft')).toMatchObject({ runId: run, contextFiles: ['mock/style'], inputs: [{ answer: '补齐依据' }] })
  expect(() => h.submit('draft', run, { ...result('draft'), artifacts: [] })).toThrow('MISSING_ARTIFACT')
  h.submit('draft', run)
  expect(h.view().inbox.checks).toEqual(['draft'])
  expect(h.view().inbox.signoffs).toEqual([])
  h.verify('draft', run)
  expect(h.view().inbox.signoffs).toHaveLength(1)
  h.send(h.choice(h.card('signoff')))
  expect(h.view().stage).toBe('signed')
  expect(h.view().signed[0]?.outputs[0]?.assessment?.verdict).toBe('unknown')
  expect(h.view().strategies).toEqual([])
})

test('A1.17 三路改两路，先保存再暂停，第三路继续，确认后并行切换且图不变', () => {
  const h = open()
  h.start(plan([node('a'), node('b'), node('c', { policy: '指标' }), node('d', { dependsOn: ['a', 'b'], policy: '时间' })]))
  const graph = () => h.view().nodes.map(n => [n.id, n.dependsOn])
  const before = graph()
  const [a, b, c] = [h.dispatch('a'), h.dispatch('b'), h.dispatch('c')] as const
  const groups = () => h.view().strategies.map(g => [g.policy, g.targets.map(t => t.id)])
  expect(groups()).toEqual([['探索', ['a', 'b']], ['指标', ['c']]])
  const id = h.propose(change('a'), change('b', '交付'))
  expect(groups()).toEqual([['探索', ['a', 'b']], ['指标', ['c']]])
  expect(h.card('change')).toBeUndefined()
  expect(() => h.submit('a', a)).toThrow('SAVE_REQUIRED')
  h.save('a', a, id)
  expect(h.get('a').status).toBe('paused')
  expect(h.get('b').status).toBe('running')
  expect(h.card('change')).toBeUndefined()
  h.save('b', b, id)
  expect(h.get('d').status).toBe('paused')
  expect(() => h.dispatch('d')).toThrow('NOT_READY')
  expect(groups()).toEqual([['指标', ['c']]])
  expect(h.complete('c')).toBe(c)
  expect(groups()).toEqual([])
  const decision = h.choice(h.card('change'))
  h.send(decision, 'change')
  expect(h.send(decision, 'change').duplicate).toBe(true)
  h.dispatch('a')
  h.dispatch('b')
  expect(groups()).toEqual([['反馈', ['a']], ['交付', ['b']]])
  expect(h.db.packet('p', 'a')?.version).toBe(2)
  expect(h.db.packet('p', 'a')?.checkpoint).toBeUndefined()
  expect(() => h.submit('a', a)).toThrow('STALE_RUN')
  expect(() => h.dispatch('a')).toThrow('NOT_READY')
  h.complete('a')
  h.complete('b')
  expect(h.view().dispatchable).toEqual(['d'])
  expect(groups()).toEqual([])
  expect(graph()).toEqual(before)
})

test('A1.17 扩大范围后旧确认失效，拒绝从原检查点恢复，手动暂停保持', () => {
  const h = open()
  h.start(plan([node('a'), node('b'), node('c')]))
  const run = h.dispatch('a')
  h.send({ actor: 'user', command: { type: 'pause', nodeId: 'b' } })
  h.save('a', run, h.propose(change('a'), change('b')))
  const old = h.choice(h.card('change'))
  h.propose(change('a'), change('b'), change('c'))
  expect(() => h.send(old)).toThrow('STALE_CARD')
  h.send(h.choice(h.card('change'), false))
  h.dispatch('a')
  expect(h.db.packet('p', 'a')).toMatchObject({ policy: '探索', version: 1, checkpoint: 'resume-' + run })
  expect(h.get('b').status).toBe('paused')
  expect(h.view().dispatchable).toEqual(['c'])
})

test('A1.17 输入更新后重新确认，禁止增删节点或修改依赖', () => {
  const h = open()
  h.start(plan([node('a'), node('b', { dependsOn: ['a'] })]))
  expect(() => h.propose(change('new'))).toThrow('UNKNOWN_NODE')
  expect(() => h.propose({ ...change('b'), dependsOn: [] } as Change)).toThrow('STRUCTURE_LOCKED')
  expect(() => h.propose({ ...change('b'), remove: true } as Change)).toThrow('STRUCTURE_LOCKED')
  h.propose(change('b'))
  const old = h.choice(h.card('change'))
  h.complete('a')
  expect(() => h.send(old)).toThrow('STALE_CARD')
  expect(h.view().dispatchable).toEqual([])
  h.send(h.choice(h.card('change')))
  expect(h.view().dispatchable).toEqual(['b'])
})

test('A1.15 G2 只打回一路，过期签收、旧回执与重复请求隔离，签收快照不覆盖', () => {
  const h = open()
  h.start(plan([node('a'), node('b'), node('g2', { kind: 'signoff', dependsOn: ['a', 'b'] }), node('post', { dependsOn: ['g2'] })]))
  const a = h.complete('a')
  const b = h.complete('b')
  const first = h.card('signoff')
  expect(() => h.send(h.choice(first, false, ['post']))).toThrow('BAD_TARGET')
  h.send(h.choice(first, false, ['a']))
  expect(h.get('b').current).toBe(b)
  expect(h.view().dispatchable).toEqual(['a'])
  const fresh = h.complete('a')
  expect(() => h.send(h.choice(first))).toThrow('STALE_CARD')
  expect(() => h.submit('a', a)).toThrow('STALE_RUN')
  const accept = h.choice(h.card('signoff'))
  h.send(accept, 'ok')
  const signed = h.view().signed
  expect(signed[0]?.outputs.map(o => o.runId)).toEqual([fresh, b])
  expect(() => h.propose(change('a'))).toThrow('IMMUTABLE')
  expect(h.send(accept, 'ok').duplicate).toBe(true)
  expect(() => h.send(accept)).toThrow('STALE_CARD')
  expect(() => h.send(h.choice(first, false), 'ok')).toThrow('REQUEST_COLLISION')
  h.complete('post')
  expect(h.view().signed).toEqual(signed)
  expect(h.get('a').outputs).toHaveLength(2)
  expect(h.get('b').runs).toHaveLength(1)
})

function file() {
  const dir = mkdtempSync(join(tmpdir(), 'hive-progress-'))
  dirs.push(dir)
  return join(dir, 'journal.db')
}

test('A1.2 SQLite 关闭重开后恢复提议、检查点与卡片，未决任务先冻结再由本人授权，重放确定', () => {
  const path = file()
  const h = open(path)
  h.start(plan([node('a'), node('b')]))
  const a = h.dispatch('a')
  const b = h.dispatch('b')
  h.save('a', a, h.propose(change('a')))
  const frozen = h.view()
  const logs = h.db.events('p')
  databases.pop()!.close()
  const h2 = open(path)
  expect(h2.view()).toEqual(frozen)
  expect(project(replay(logs))).toEqual(project(replay([...logs, ...logs].reverse())))
  expect(project(replay(logs))).toEqual(frozen)
  h2.send({ actor: 'system', command: { type: 'recover' } })
  expect(h2.view().dispatchable).toEqual([])
  expect(h2.get('b')).toMatchObject({ phase: 'unresolved', runId: b, status: 'paused' })
  expect(() => h2.dispatch('b')).toThrow('NOT_READY')
  expect(() => h2.propose(change('a'), change('b'))).toThrow('IMMUTABLE')
  expect(h2.db.packet('p', 'b')).toBeNull()
  h2.send(h2.choice(h2.card('recovery')))
  h2.dispatch('b')
  expect(() => h2.submit('b', b)).toThrow('STALE_RUN')
  h2.send(h2.choice(h2.card('change'), false))
  h2.dispatch('a')
  expect(h2.db.packet('p', 'a')?.checkpoint).toBe('resume-' + a)
})

test('A1.8 外部等待持久化，休眠后到点补唤醒，等待时间不计入活跃分钟', () => {
  const path = file()
  const h = open(path)
  h.start(plan())
  const runId = h.dispatch('a')
  h.tick(3)
  h.send({ actor: 'worker', command: {
    type: 'wait', runId, nodeId: 'a', reason: '待回信', until: '2026-12-21T11:00:00-08:00',
  } })
  expect(h.view().dispatchable).toEqual([])
  databases.pop()!.close()
  const other = open(path)
  other.tick(90)
  expect(other.view().dispatchable).toEqual(['a'])
  expect(other.view().usage.activeMinutes).toBe(3)
})

test('A1.8 超最长等待时间出卡，继续等后手动恢复', () => {
  const h = open()
  h.start(plan([node('t', { kind: 'observation' })], { maxWaitDays: 1 }))
  h.tick(1441)
  h.send(h.choice(h.card('timeout')))
  expect(h.view().inbox.observations).toEqual(['t'])
  h.send({ actor: 'user', command: { type: 'resume', nodeId: 't' } })
  expect(h.view().stage).toBe('completed')
  expect(h.view().cards).toEqual([])
  expect(h.view().signed).toEqual([])
  expect(h.view().strategies).toEqual([])
})

test('A1.11 / A1.16 离线合并按事件 ID 去重，互斥决定交换顺序仍报同一冲突，不写本地', () => {
  const h = open()
  h.create(plan())
  const events = h.db.events('p')
  const rejected = h.choice(h.card('plan'), false)
  h.send(h.choice(h.card('plan')))
  const accepted = h.db.events('p')
  const fork = { ...accepted[1]!, ...rejected, id: '01KVYRKF8P3T59ANN47K4M314A' }
  expect(auditMerge(events, accepted).events).toEqual(accepted)
  expect(auditMerge(accepted, events)).toEqual(auditMerge(events, accepted))
  const conflict = auditMerge(accepted, [fork])
  expect(conflict.conflicts).toEqual([[accepted[1]!.id, fork.id].sort()])
  expect(conflict.events).toEqual([])
  expect(auditMerge([fork], accepted)).toEqual(conflict)
  expect(h.db.events('p')).toEqual(accepted)
  expect(accepted[0]!.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/)
})

test.each<[string, PlanInput]>([
  ['CYCLE', plan([node('a', { dependsOn: ['b'] }), node('b', { dependsOn: ['a'] })])],
  ['SCOPE_COUNT', plan(undefined, { scopes: [] })],
  ['UNKNOWN_TOOL', plan([node('a', { kind: 'tool', toolId: 'missing' })])],
  ['DENIED_TOOL', plan([node('a', { kind: 'tool', toolId: 'web' })], { denyToolTags: ['network'] })],
  ['NOT_PENDING', plan([node('a', { status: 'done' as 'planned' })])],
  ['REDLINE_RELAXED', plan([node('a', { denyToolTags: [] })], { denyToolTags: ['web'] })],
  ['STAFF_UNSUPPORTED', plan([node('a', { executor: 'staff' })])],
  ['BAD_TIER', plan([node('a', { modelTier: 'max' as 'strong' })])],
  ['BAD_TIME', plan([node('a', { until: '2026-12-22T10:00:00' })])],
])('A1.3 / A1.4 / A1.9 / A1.12 拒绝 %s 且不留部分记录', (code, p) => {
  const h = open()
  expect(() => h.create(p)).toThrow(code)
  expect(h.db.events('p')).toEqual([])
})

test('A1.5 写锁冲突、三路上限、五张待拍板卡只派工具', () => {
  const h = open()
  h.start(plan([node('a', { locks: ['write:d'] }), node('b', { locks: ['read:d'] }), node('c'), node('d'), node('e')]))
  expect(h.view().dispatchable).toEqual(['a', 'c', 'd'])
  for (const id of h.view().dispatchable) h.dispatch(id)
  expect(h.view().dispatchable).toEqual([])
  const k = open()
  k.start(plan([node('a'), node('tool', { kind: 'tool', toolId: 'read' }),
    ...Array.from({ length: 5 }, (_, i) => node('g' + i, { kind: 'decision' }))]))
  expect(k.view().dispatchable).toEqual(['tool'])
})

test('A1.6 Token 熔断停止在途轮次，追加后恢复，决策时间不计费', () => {
  const h = open()
  h.start(plan([node('a'), node('b')], { budget: { tokens: 10 } }))
  const run = h.dispatch('a')
  h.dispatch('b')
  h.submit('a', run)
  h.verify('a', run, true, 10)
  expect(h.view().stage).toBe('tripped')
  expect(h.view().dispatchable).toEqual([])
  expect(h.get('b').runs[0]?.reason).toBe('budget')
  const card = h.card('budget')
  h.send({ actor: 'user', command: { type: 'decide', cardId: card.id, version: card.version, approve: true, extend: { tokens: 10 } } })
  expect(h.view().dispatchable).toEqual([])
  h.send(h.choice(h.card('recovery')))
  expect(h.view().dispatchable).toEqual(['b'])
  h.complete('b')
  h.tick(60)
  expect(h.view().usage.activeMinutes).toBe(0)
})

test('A1.7 / A1.12 门禁未过返工，默认 medium，第二轮失败升级，第三轮熔断', () => {
  const h = open()
  h.start(plan())
  for (const tier of ['medium', 'medium', 'strong']) {
    expect(h.get('a').modelTier).toBe(tier)
    const id = h.dispatch('a')
    h.submit('a', id)
    h.verify('a', id, false)
  }
  expect(h.view().stage).toBe('tripped')
  expect(h.card('budget').nodeId).toBe('a')
})

test('A1.7 G2 未指定时打回全部可返工上游，换卡后旧版本不可用', () => {
  const h = open()
  h.start(plan([node('a'), node('b'), node('g2', { kind: 'signoff', dependsOn: ['a', 'b'] })]))
  h.complete('a')
  h.complete('b')
  const first = h.card('signoff')
  h.send(h.choice(first, false))
  expect(h.view().dispatchable).toEqual(['a', 'b'])
  h.complete('a')
  h.complete('b')
  expect(() => h.send(h.choice({ ...h.card('signoff'), version: first.version }))).toThrow('STALE_CARD')
})

test('短脚本自然结束后暂扣结果，拒绝恢复，无重复执行', () => {
  const h = open()
  h.start(plan([node('t', { kind: 'tool', toolId: 'read' }), node('b', { dependsOn: ['t'] })]))
  h.dispatch('t')
  h.propose(change('t'))
  h.complete('t')
  expect(h.get('t').status).toBe('paused')
  expect(h.view().dispatchable).toEqual([])
  h.send(h.choice(h.card('change'), false))
  expect(h.view().dispatchable).toEqual(['b'])
  expect(h.get('t').runs).toHaveLength(1)
})

test('角色边界和请求去重在独立连接上仍有效', () => {
  const path = file()
  const h = open(path)
  const peer = open(path)
  h.create(plan())
  const request = h.choice(h.card('plan'))
  expect(() => h.send({ ...request, actor: 'worker' } as Request)).toThrow('FORBIDDEN')
  h.send(request, 'approve')
  expect(peer.send(request, 'approve').duplicate).toBe(true)
  expect(() => peer.send(request)).toThrow('STALE_CARD')
  expect(h.db.events('p')).toHaveLength(2)
})

test('保存失败保持运行并显示原因，撤销不丢结果，拒绝复用已签收产物路径', () => {
  const h = open()
  h.start(plan([node('a'), node('g', { kind: 'signoff', dependsOn: ['a'] }), node('b', { dependsOn: ['g'] })]))
  const runId = h.dispatch('a')
  const proposalId = h.propose(change('a'))
  h.send({ actor: 'system', command: { type: 'saveFailed', nodeId: 'a', proposalId, runId, reason: '无恢复点' } })
  expect(h.view().proposal?.saveErrors).toEqual([{ nodeId: 'a', reason: '无恢复点' }])
  expect(h.get('a').status).toBe('running')
  expect(h.card('change')).toBeUndefined()
  h.send({ actor: 'user', command: { type: 'withdraw', proposalId } })
  h.complete('a')
  h.send(h.choice(h.card('signoff')))
  const b = h.dispatch('b')
  const bad = result(runId)
  bad.artifacts[0]!.sha256 = 'b'.repeat(64)
  expect(() => h.submit('b', b, bad)).toThrow('SIGNED_PATH')
  expect(h.view().signed[0]?.outputs[0]?.artifacts[0]?.sha256).toBe('a'.repeat(64))
})

test.each(['recover', 'tick'] as const)('保存阶段被 %s 打断，撤销不安全提议且不伪造检查点', type => {
  const h = open()
  h.start(plan([node('a'), node('b')], { budget: { activeMinutes: 10 } }))
  const a = h.dispatch('a')
  h.dispatch('b')
  h.save('a', a, h.propose(change('a'), change('b')))
  if (type === 'tick') h.tick(10)
  else h.send({ actor: 'system', command: { type: 'recover' } })
  expect(h.view().proposal).toBeUndefined()
  expect(h.get('a').checkpoint).toBe('resume-' + a)
  expect(h.get('b').checkpoint).toBeUndefined()
  expect(h.get('a').version).toBe(1)
  expect(h.view().stage).toBe(type === 'tick' ? 'tripped' : 'active')
})

test('R1 未决运行反复重开不换标识，系统核对原轮次导入后仍过门禁', () => {
  const h = open()
  h.start(plan())
  const runId = h.dispatch('a')
  h.send({ actor: 'system', command: { type: 'recover' } })
  h.send({ actor: 'system', command: { type: 'recover' } })
  expect(h.view().cards).toHaveLength(1)
  expect(h.view().dispatchable).toEqual([])
  expect(() => h.submit('a', runId)).toThrow('STALE_RUN')
  const reconcile = (id: string) => h.send({ actor: 'system', command: {
    type: 'reconcile', nodeId: 'a', runId: id, version: 1, reason: '已核对运行快照', result: result(id),
  } })
  expect(() => reconcile('old')).toThrow('STALE_RUN')
  reconcile(runId)
  expect(h.get('a').phase).toBe('submitted')
  expect(h.view().cards).toEqual([])
  expect(h.get('a').runs).toHaveLength(1)
  h.verify('a', runId)
  expect(h.card('signoff')).toBeDefined()
})

test('R2 签收清单仅含卡内两稿，逐件校验缺失、重复、额外、旧版与错摘要，局部返工换卡', () => {
  const h = open()
  h.start(plan([node('src'), node('l', { dependsOn: ['src'] }), node('r', { dependsOn: ['src'] }),
    node('g', { kind: 'signoff', dependsOn: ['l', 'r'] })]))
  const src = h.complete('src')
  const l = h.complete('l')
  const r = h.complete('r')
  const first = h.card('signoff')
  const item = (nodeId: string, runId: string) => ({ nodeId, runId, version: 1, ...result(runId).artifacts[0]! })
  const left = item('l', l)
  const right = item('r', r)
  expect(first.manifest).toEqual([left, right])
  const accept = (c: Card, previewed?: Card['manifest']) => h.send({ actor: 'user', command: {
    type: 'decide', cardId: c.id, version: c.version, approve: true, ...(previewed && { previewed }),
  } })
  for (const preview of [undefined, [], [left], [left, left], [left, right, item('src', src)],
    [left, { ...right, version: 2 }], [left, { ...right, runId: l }], [left, { ...right, path: 'new' }],
    [left, { ...right, sha256: 'f'.repeat(64) }]]) {
    expect(() => accept(first, preview)).toThrow('PREVIEW_MISMATCH')
  }
  h.send(h.choice(first, false, ['l']))
  const l2 = h.complete('l')
  const fresh = h.card('signoff')
  expect(() => accept(first, first.manifest)).toThrow('STALE_CARD')
  expect(() => accept(fresh, first.manifest)).toThrow('PREVIEW_MISMATCH')
  accept(fresh, [right, { ...item('l', l2), version: 2 }])
  expect(h.view().signed[0]?.manifest).toEqual(fresh.manifest)
  expect(h.view().signed[0]?.outputs.map(o => o.runId)).toEqual([l2, r])
})

test('R2 同一提交内及跨运行禁止同路径异内容，多件产物不允许部分预览', () => {
  const h = open()
  h.start(plan([node('a'), node('b')]))
  const a = h.dispatch('a')
  const one = result(a).artifacts[0]!
  const conflict = { ...one, sha256: 'b'.repeat(64) }
  expect(() => h.submit('a', a, { summary: '冲突', artifacts: [one, conflict] })).toThrow('PATH_CONFLICT')
  expect(() => h.submit('a', a, { summary: '重复', artifacts: [one, one] })).toThrow('DUPLICATE_ARTIFACT')
  h.submit('a', a, { summary: '两件', artifacts: [one, { ...one, path: 'mock/2' }] })
  h.verify('a', a)
  const b = h.dispatch('b')
  expect(() => h.submit('b', b, { summary: '冲突', artifacts: [conflict] })).toThrow('PATH_CONFLICT')
  h.complete('b')
  const card = h.card('signoff')
  expect(card.manifest).toHaveLength(3)
  expect(() => h.send(h.choice({ ...card, manifest: card.manifest!.slice(1) }))).toThrow('PREVIEW_MISMATCH')
})

test.each(['submit','wait','fail'] as const)('R3 保存失败后自然 %s 释放席位，撤销不安全提议并保留回执', type => {
  const h = open()
  h.start(plan([node('a'), node('b'), node('c'), node('d')]))
  const runId = h.dispatch('a')
  h.dispatch('b')
  h.dispatch('c')
  const proposalId = h.propose(change('a'))
  h.send({ actor: 'system', command: { type: 'saveFailed', nodeId: 'a', runId, proposalId, reason: '不能保存' } })
  if (type === 'submit') h.submit('a', runId)
  else h.send({ actor: 'worker', command: { type, nodeId: 'a', runId, reason: '已结束' } })
  expect(h.view().proposal).toBeUndefined()
  expect(h.get('a').phase).toBe({ submit: 'submitted', wait: 'waiting_external', fail: 'failed' }[type])
  expect(h.get('a').runs[0]?.reason).toBe(type)
  expect(h.view().dispatchable).toContain('d')
})

test('R4 拒绝改向可恢复同版检查点，返工丢弃旧检查点，新任务单与运行绑定', () => {
  const h = open()
  h.start(plan())
  const a = h.dispatch('a')
  h.save('a', a, h.propose(change('a')))
  h.send(h.choice(h.card('change'), false))
  h.dispatch('a')
  const previous = h.db.packet('p', 'a')!
  expect(previous.checkpoint).toBe('resume-' + a)
  h.complete('a')
  h.send(h.choice(h.card('signoff'), false))
  const runId = h.dispatch('a')
  const packet = h.db.packet('p', 'a')!
  expect(packet.checkpoint).toBeUndefined()
  expect(packet).toMatchObject({ version: 2, runId, feedback: '补齐依据', modelTier: 'medium' })
  expect(h.db.matchesPacket('p', previous)).toBe(false)
  expect(h.db.matchesPacket('p', JSON.parse(JSON.stringify(packet)))).toBe(true)
  expect(h.db.matchesPacket('p', { ...packet, instruction: '未经确认' })).toBe(false)
})

test('R4 首轮执行前已批准 v2 指令和策略，任务单绑定批准卡与输入', () => {
  const h = open()
  h.start(plan([node('src'), node('a', { dependsOn: ['src'] })]))
  h.complete('src')
  h.propose(change('a'))
  const card = h.card('change')
  h.send(h.choice(card))
  h.dispatch('a')
  const packet = h.db.packet('p', 'a')!
  expect(packet).toMatchObject({ instruction: '收集样本', version: 2, policy: '反馈', approvalCardId: card.id })
  expect(packet.inputDigest).toMatch(/^[a-f0-9]{64}$/)
  expect(h.db.matchesPacket('p', { ...packet, inputs: [] })).toBe(false)
})

test('R5 human.choose 本人输入与限定选项分流，timer.delay 从激活开始计时', () => {
  const h = open()
  h.start(plan([
    node('a', { type: 'decision', capability: 'human.choose', choices: [] }),
    node('b', { type: 'decision', capability: 'human.choose', choices: ['甲','乙'], dependsOn: ['a'] }),
    node('c', { type: 'wait', capability: 'timer.delay', seconds: 120, dependsOn: ['b'] }),
  ]))
  expect(h.view().dispatchable).toEqual([])
  expect(h.view().inbox.todos).toEqual(['a'])
  h.send({ actor: 'user', command: { type: 'done', nodeId: 'a', version: 1, note: '材料' } })
  const c = h.card('decision')
  expect(h.get('b').choices).toEqual(['甲','乙'])
  expect(() => h.send(h.choice(c))).toThrow('BAD_CHOICE')
  h.send({ actor: 'user', command: { type: 'decide', cardId: c.id, version: c.version, approve: true, note: '甲' } })
  h.tick(1)
  expect(h.view().inbox.observations).toEqual(['c'])
  h.tick(1)
  expect(h.get('c').status).toBe('done')
})

test.each([{ type: 'mystery' }, { capability: 'alien' }, { kind: 'ai' as const, capability: 'human.choose' }])(
  'R5 拒绝未知或冲突执行类型 %j', extra => {
    expect(() => open().create(plan([node('a', extra)]))).toThrow('BAD_KIND')
  })

test('R6 短脚本异常撤销旧提议，失败处置卡授权原版重试', () => {
  const h = open()
  h.start(plan([node('t', { kind: 'tool', toolId: 'read' })]))
  const runId = h.dispatch('t')
  h.propose(change('t'))
  h.send({ actor: 'worker', command: { type: 'fail', nodeId: 't', runId, reason: '模拟异常' } })
  expect(h.view().proposal).toBeUndefined()
  expect(h.card('change')).toBeUndefined()
  expect(h.get('t').phase).toBe('failed')
  h.send(h.choice(h.card('failure')))
  expect(h.get('t').version).toBe(1)
  expect(h.view().dispatchable).toEqual(['t'])
})

test('R7 明示签收后导出只执行一次，新增交付仍须单独签收', () => {
  for (const purpose of ['export', 'deliverable'] as const) {
    const h = open()
    h.start(plan([node('a'), node('g', { kind: 'signoff', dependsOn: ['a'] }),
      node('t', { kind: 'tool', toolId: 'read', purpose, dependsOn: ['g'] })]))
    h.complete('a')
    const decision = h.choice(h.card('signoff'))
    h.send(decision, 'ok')
    const run = h.dispatch('t')
    if (purpose === 'export') expect(h.db.packet('p', 't')?.signedManifest).toEqual(h.view().signed[0]!.manifest)
    h.complete('t')
    expect(h.send(decision, 'ok').duplicate).toBe(true)
    expect(() => h.submit('t', run)).toThrow('STALE_RUN')
    expect(h.get('t').runs).toHaveLength(1)
    expect(h.view().stage).toBe(purpose === 'export' ? 'signed' : 'active')
    expect(h.view().cards.length).toBe(purpose === 'export' ? 0 : 1)
  }
})

test('R8 改向更新观察原因，保留起止时间', () => {
  const h = open()
  h.start(plan([node('w', { kind: 'observation', until: '2026-12-22T10:00:00+08:00' })]))
  const before = h.get('w').waiting!
  h.tick(10)
  h.propose(change('w'))
  h.send(h.choice(h.card('change')))
  expect(h.get('w').waiting).toEqual({ ...before, reason: '收集样本' })
})

test('R6 工具回执未过门禁撤销提议，避免用旧范围授权返工', () => {
  const h = open()
  h.start(plan([node('t', { kind: 'tool', toolId: 'read' })]))
  const run = h.dispatch('t')
  h.propose(change('t'))
  h.submit('t', run)
  h.verify('t', run, false)
  expect(h.view().proposal).toBeUndefined()
  expect(h.card('change')).toBeUndefined()
  expect(h.view().dispatchable).toEqual(['t'])
  expect(h.get('t').phase).toBe('needs_rework')
})

test('R7 导出中断后不自动重发，核对原结果后结束，签收记录不增加', () => {
  const path = file()
  const h = open(path)
  h.start(plan([node('a'), node('g', { kind: 'signoff', dependsOn: ['a'] }),
    node('t', { kind: 'tool', toolId: 'read', purpose: 'export', dependsOn: ['g'] })]))
  h.complete('a')
  h.send(h.choice(h.card('signoff')))
  const runId = h.dispatch('t')
  databases.pop()!.close()
  const reopened = open(path)
  reopened.send({ actor: 'system', command: { type: 'recover' } })
  expect(() => reopened.dispatch('t')).toThrow('NOT_READY')
  reopened.send({ actor: 'system', command: {
    type: 'reconcile', nodeId: 't', runId, version: 1, reason: '核对导出记录', result: result(runId),
  } })
  reopened.verify('t', runId)
  expect(reopened.view().cards).toEqual([])
  expect(reopened.view().signed).toHaveLength(1)
  expect(reopened.get('t').runs).toHaveLength(1)
  expect(reopened.view().stage).toBe('signed')
})

test('R7 导出失败不可静默重做，也不可借导出标志跳过签收', () => {
  const h = open()
  const t = node('t', { kind: 'tool', toolId: 'read', purpose: 'export', dependsOn: ['a'] })
  expect(() => h.create(plan([node('a'), t]))).toThrow('BAD_EXPORT')
  h.start(plan([node('a'), node('g', { kind: 'signoff', dependsOn: ['a'] }), { ...t, dependsOn: ['g'] }]))
  h.complete('a')
  h.send(h.choice(h.card('signoff')))
  const runId = h.dispatch('t')
  h.submit('t', runId)
  h.verify('t', runId, false)
  expect(h.view().dispatchable).toEqual([])
  expect(h.card('failure')?.runId).toBe(runId)
  expect(h.view().signed).toHaveLength(1)
})

test('R5 无任何执行标志时也拒绝隐式派发 AI', () => {
  const { kind: _, ...unknown } = node('a')
  expect(() => open().create(plan([unknown]))).toThrow('BAD_KIND')
})

// Isolated planner-shaped fixtures use the host's human.choose mapping.
function human(id: string, dependsOn: string[], choices: string[] = []) {
  return node(id, { type: 'decision', capability: 'human.choose', policy: '反馈', choices, dependsOn })
}
function textNode(id: string, dependsOn: string[] = []) {
  return node(id, { type: 'ai', capability: 'ai.compose', policy: '交付', dependsOn })
}
const materials = (nodeId: string, version = 1): Request => ({
  actor: 'user', command: { type: 'done', nodeId, version, note: '【模拟】本人材料' },
})

test('收尾 · 宿主仅本人补材料，要求交付时需重拆，保留回执且新稿重过 G0', () => {
  const path = file()
  const h = open(path)
  const invitation = { mode: 'delivery' as const, name: '【模拟】邀请函', goal: '【模拟】写邀请函', success: '可预览' }
  h.start(plan([human('n1', [])], invitation))
  expect(h.view().inbox.todos).toEqual(['n1'])
  h.send(materials('n1'))
  expect(h.view()).toMatchObject({ stage: 'redraft', mode: 'delivery', cards: [], signed: [], dispatchable: [] })
  expect(h.view().feedback).toContain('缺少交付物')
  expect(h.get('n1').answer).toBe('【模拟】本人材料')
  databases.pop()!.close()
  const fresh = open(path)
  expect(fresh.view()).toMatchObject({ mode: 'delivery', stage: 'redraft', cards: [], signed: [] })
  fresh.send({ actor: 'chief', command: { type: 'redraft', plan: plan([
    human('n1', []), textNode('n2', ['n1']),
  ], invitation) } })
  expect(fresh.view().stage).toBe('draft')
  expect(fresh.view().dispatchable).toEqual([])
  fresh.send(fresh.choice(fresh.card('plan')))
  expect(() => fresh.send(materials('n1'))).toThrow('NOT_TODO')
  fresh.send(materials('n1', fresh.get('n1').version))
  fresh.complete('n2')
  expect(fresh.card('signoff').targets).toEqual(['n2'])
  fresh.send(fresh.choice(fresh.card('signoff')))
  expect(fresh.view().stage).toBe('signed')
})

test.each(['delivery', undefined] as const)('收尾 · 末端决策前有成稿，按模拟预览凭据签收且打回后重新确认选择，mode=%s', mode => {
  const h = open()
  h.start(plan([textNode('n1'), human('n2', ['n1'], ['甲','乙'])], mode ? { mode } : {}))
  const full = h.complete('n1')
  expect(h.view().inbox.signoffs).toEqual([])
  function select() {
    const card = h.card('decision')
    h.send({ actor: 'user', command: {
      type: 'decide', cardId: card.id, version: card.version, approve: true, note: '甲',
    } })
  }
  select()
  const first = h.card('signoff')
  expect(first.targets).toEqual(['n1'])
  expect(first.manifest).toEqual([{ nodeId: 'n1', runId: full, version: 1, ...result(full).artifacts[0] }])
  expect(() => h.send(h.choice({ ...first, manifest: [] }))).toThrow('PREVIEW_MISMATCH')
  h.send(h.choice(first, false))
  expect(h.get('n2').answer).toBeUndefined()
  expect(h.view().dispatchable).toEqual(['n1'])
  h.complete('n1')
  expect(h.view().inbox.signoffs).toEqual([])
  select()
  const second = h.card('signoff')
  expect(second.manifest?.[0]?.version).toBe(2)
  expect(() => h.send(h.choice(first))).toThrow('STALE_CARD')
  h.send(h.choice(second))
  expect(h.view().signed).toHaveLength(1)
})

test('收尾 · 末端本人操作仅签两路成稿，不回捞素材、旁支参考或本人附件', () => {
  const h = open()
  h.start(plan([textNode('src'), textNode('left', ['src']), textNode('right', ['src']),
    node('notes', { kind: 'ai', policy: '探索', purpose: 'material' }),
    human('n5', ['left', 'right', 'src', 'notes'])], { mode: 'delivery' }))
  for (const id of ['src', 'left', 'right', 'notes']) h.complete(id)
  expect(h.view().cards).toEqual([])
  h.send({ actor: 'user', command: {
    type: 'done', nodeId: 'n5', version: 1, note: '已反馈', artifacts: result('input').artifacts,
  } })
  const card = h.card('signoff')
  expect(card.targets).toEqual(['left', 'right'])
  expect(card.manifest?.map(x => x.nodeId)).toEqual(['left', 'right'])
  h.send(h.choice(card))
  expect(h.view().signed[0]?.outputs).toHaveLength(2)
})

test.each(['explore', 'practice', 'outcome'] as const)('收尾 · 无交付要求时不签中间材料，也不伪造实际效果 %s', mode => {
  const h = open()
  h.start(plan([node('question', { capability: 'ai.compose', policy: '探索' }), human('n2', ['question'])], { mode }))
  h.complete('question')
  h.send(materials('n2'))
  expect(h.view()).toMatchObject({ stage: 'completed', cards: [], signed: [], strategies: [], dispatchable: [] })
  expect(h.get('question').outputs).toHaveLength(1)
})

test('收尾 · 仅本人操作无需交付，历史空签请求和旧空签日志均失效', () => {
  const h = open()
  h.start(plan([human('n1', [])], { mode: 'explore' }))
  h.send(materials('n1'))
  const old = h.choice({ kind: 'signoff', targets: [], manifest: [], id: 'p:2', version: 2 })
  expect(() => h.send(old)).toThrow('STALE_CARD')
  const logs = h.db.events('p')
  expect(() => replay([...logs, { ...logs.at(-1)!, ...old, id: 'old', requestId: 'old', revision: 4 }])).toThrow('STALE_CARD')
  expect(h.view()).toMatchObject({ stage: 'completed', cards: [], signed: [] })
})

test('收尾 · 交付要求仅有非成品参考时重拆，未过门禁仍等回执', () => {
  const h = open()
  h.start(plan([node('reference', { capability: 'ai.compose', policy: '探索', purpose: 'material' }), human('n2', ['reference'])], { mode: 'delivery' }))
  const run = h.dispatch('reference')
  expect(() => h.submit('reference', run, { summary: '缺件', artifacts: [] })).toThrow('MISSING_ARTIFACT')
  h.submit('reference', run)
  expect(h.view().inbox.checks).toEqual(['reference'])
  h.verify('reference', run)
  h.send(materials('n2'))
  expect(h.view()).toMatchObject({ stage: 'redraft', signed: [], cards: [] })
})

test('收尾 · 显式签收若只绑定本人决策而非直接成品，建图时提示改正', () => {
  const h = open()
  expect(() => h.create(plan([textNode('n1'), human('n2', ['n1'], ['甲','乙']),
    node('g', { kind: 'signoff', dependsOn: ['n2'] })]))).toThrow('MISSING_DELIVERABLE')
  expect(h.db.events('p')).toEqual([])
})

test('收尾 · 已签收后的本人收尾不再出卡', () => {
  const h = open()
  h.start(plan([textNode('n1'), node('g', { kind: 'signoff', dependsOn: ['n1'] }),
    human('n3', ['g'])], { mode: 'delivery' }))
  h.complete('n1')
  h.send(h.choice(h.card('signoff')))
  h.send(materials('n3'))
  expect(h.view()).toMatchObject({ stage: 'signed', cards: [] })
  expect(h.view().signed).toHaveLength(1)
})

test.each([
  ['delivery', 'redraft'], ['outcome', 'completed'],
] as const)('收尾 · 同一纯本人输入按 %s 区分，SQLite 重开后仍为 %s 且无签收记录', (mode, stage) => {
  const path = file()
  const h = open(path)
  h.start(plan([human('n1', [])], { mode }))
  h.send(materials('n1'))
  const original = h.view()
  expect(original).toMatchObject({ mode, stage, cards: [], signed: [], inbox: { signoffs: [] } })
  databases.pop()!.close()
  const restored = open(path)
  expect(restored.view()).toEqual(original)
  expect(project(replay(restored.db.events('p')))).toEqual(original)
})

test('收尾 · 明确标为成品的非交付策略任务在本人决策后仍需预览', () => {
  const h = open()
  h.start(plan([node('text', { policy: '反馈', purpose: 'deliverable' }),
    human('choice', ['text'], ['补齐依据','保留原稿'])], { mode: 'outcome' }))
  const run = h.complete('text')
  h.send(h.choice(h.card('decision')))
  const card = h.card('signoff')
  expect(card.targets).toEqual(['text'])
  expect(card.manifest?.[0]?.runId).toBe(run)
  expect(() => h.send(h.choice({ ...card, manifest: [] }))).toThrow('PREVIEW_MISMATCH')
  h.send(h.choice(card))
  expect(h.view().stage).toBe('signed')
})

function review(id: string, parent: string, legacy = false) {
  return node(id, {
    type: 'verify', capability: 'verify.review', toolId: 'verify.review', dependsOn: [parent],
    policy: '交付', ...(!legacy && { purpose: 'check' as const }),
  })
}
const article = (id: string, legacy = false) => node(id, {
  type: 'ai', capability: 'ai.compose', policy: '反馈', instruction: '写邀请与议程',
  ...(!legacy && { purpose: 'deliverable' as const }),
})

for (const legacy of [true, false]) {
  for (const tail of ['user', 'decision', 'check', 'check-signoff'] as const) {
    // 2026-12-24 主脑裁决：按轮次拆分
    test.skipIf(legacy && (tail === 'user' || tail === 'decision')).each([tail])(
    '用途 · ' + (legacy ? '历史' : '显式') + '反馈成稿接 %s，签收原稿两件，SQLite 重放相同', tail => {
      const path = file()
      const h = open(path)
      const nodes = [article('n1', legacy)]
      if (tail === 'user') nodes.push(human('n2', ['n1']))
      else if (tail === 'decision') nodes.push(human('n2', ['n1'], ['补齐依据', '乙']))
      else nodes.push(review('n2', 'n1', legacy))
      if (tail === 'check-signoff') nodes.push(node('g', { kind: 'signoff', dependsOn: ['n2'] }))
      h.start(plan(nodes, { mode: 'delivery' }))
      const run = h.dispatch('n1')
      const artifacts = ['invite.txt', 'agenda.txt'].map(path => ({ path, sha256: 'a'.repeat(64) }))
      h.submit('n1', run, { summary: '【模拟】邀请函和议程', artifacts })
      h.verify('n1', run)
      expect(h.card('signoff')).toBeUndefined()
      if (tail === 'user') h.send(materials('n2'))
      else if (tail === 'decision') h.send(h.choice(h.card('decision')))
      else h.complete('n2')
      const card = h.card('signoff')
      expect(card?.targets).toEqual(['n1'])
      expect(card.manifest).toEqual(artifacts.map(a => ({ nodeId: 'n1', runId: run, version: 1, ...a })))
      expect(() => h.send(h.choice({ ...card, manifest: card.manifest!.slice(0, 1) }))).toThrow('PREVIEW_MISMATCH')
      h.send(h.choice(card))
      const expected = h.view()
      expect(expected.stage).toBe('signed')
      expect(expected.signed[0]?.outputs.map(o => o.runId)).toEqual([run])
      databases.pop()!.close()
      expect(open(path).view()).toEqual(expected)
    })
  }
}

function historicalFeedback(tail: 'user' | 'decision') {
  const h = open()
  const nodes = [article('n1', true), human('n2', ['n1'], tail === 'decision' ? ['补齐依据', '乙'] : undefined)]
  h.start(plan(nodes, { mode: 'delivery' }))
  const run = h.dispatch('n1')
  const artifacts = ['invite.txt', 'agenda.txt'].map(path => ({ path, sha256: 'a'.repeat(64) }))
  h.submit('n1', run, { summary: '【模拟】邀请函和议程', artifacts })
  h.verify('n1', run)
  h.send(tail === 'user' ? materials('n2') : h.choice(h.card('decision')))
  return { events: h.db.events('p'), run, artifacts, choice: h.choice }
}

test.each(['user', 'decision'] as const)('用途 · 第二轮历史反馈成稿接 %s 要求重拟', tail => {
  const { events } = historicalFeedback(tail)
  const state = replay(events, { trustedRuleVersion: 'legacy-r2' })
  expect(state.stage).toBe('redraft')
  expect(state.cards.some(c => c.kind === 'signoff')).toBe(false)
})

test.each(['user', 'decision'] as const)('用途 · 第三轮历史反馈成稿接 %s 签收原稿两件', tail => {
  const { events, run, artifacts, choice } = historicalFeedback(tail)
  const state = replay(events, { trustedRuleVersion: 'legacy-r3' })
  const card = state.cards.find(c => c.kind === 'signoff')!
  expect(card.targets).toEqual(['n1'])
  expect(card.manifest).toEqual(artifacts.map(a => ({ nodeId: 'n1', runId: run, version: 1, ...a })))
  const last = events.at(-1)!
  const signed = replay([...events, { ...last, ...choice(card), id: 'sign', requestId: 'sign',
    revision: last.revision + 1 }], { trustedRuleVersion: 'legacy-r3' })
  expect(signed.stage).toBe('signed')
  expect(signed.signed[0]?.outputs.map(o => o.runId)).toEqual([run])
})

test.each([true, false])('用途 · 并行成稿接各自检查，仅打回一路并重检，旧卡和旧检查均失效，显式签收=%s', explicit => {
  const h = open()
  const nodes = [node('src', { purpose: 'material', policy: '交付' }),
    ...['a', 'b'].map(id => ({ ...article(id), dependsOn: ['src'] })),
    review('qa', 'a'), review('qb', 'b')]
  if (explicit) nodes.push(node('g', { kind: 'signoff', dependsOn: ['a', 'qa', 'qb'] }))
  h.start(plan(nodes, { mode: 'delivery' }))
  h.complete('src')
  const a = h.complete('a')
  const b = h.complete('b')
  const qa = h.complete('qa')
  h.complete('qb')
  const first = h.card('signoff')
  expect(first.targets).toEqual(['a', 'b'])
  expect(() => h.send(h.choice(first, false, ['qa']))).toThrow('BAD_TARGET')
  h.send(h.choice(first, false, ['a']))
  expect(h.view().dispatchable).toEqual(['a'])
  const next = h.complete('a')
  expect(() => h.submit('a', a)).toThrow('STALE_RUN')
  expect(h.view().dispatchable).toEqual(['qa'])
  h.dispatch('qa')
  expect(h.db.packet('p', 'qa')).toMatchObject({ version: 2, inputs: [{ id: 'a', output: { runId: next } }] })
  expect(() => h.submit('qa', qa)).toThrow('STALE_RUN')
  expect(h.card('signoff')).toBeUndefined()
  h.complete('qa')
  expect(h.get('qb').runs).toHaveLength(1)
  const second = h.card('signoff')
  expect(second.manifest?.map(item => item.runId)).toEqual([next, b])
  expect(() => h.send(h.choice(first))).toThrow('STALE_CARD')
  expect(() => h.send(h.choice({ ...second, manifest: first.manifest! }))).toThrow('PREVIEW_MISMATCH')
  h.send(h.choice(second))
  expect(h.view().stage).toBe('signed')
  expect(project(replay(h.db.events('p')))).toEqual(h.view())
})

test.each(['delivery', 'outcome'] as const)('用途 · 纯素材即使用交付策略也不签收，mode=%s', mode => {
  const h = open()
  h.start(plan([node('src', { capability: 'ai.compose', policy: '交付', purpose: 'material' }),
    human('u', ['src'])], { mode }))
  h.complete('src')
  h.send(materials('u'))
  expect(h.view()).toMatchObject({ stage: mode === 'delivery' ? 'redraft' : 'completed', cards: [], signed: [] })
})

test('用途 · 显式成品优先，旁支未指定用途的参考文本不自动列入清单', () => {
  const h = open()
  h.start(plan([article('final'), textNode('reference'), human('u', ['final', 'reference'])], { mode: 'delivery' }))
  h.complete('final')
  h.complete('reference')
  h.send(materials('u'))
  expect(h.card('signoff').targets).toEqual(['final'])
})

test('用途 · 成品签收后本人记录不会再次签收，导出清单只含被检成品', () => {
  const h = open()
  h.start(plan([article('a'), review('qa', 'a'), node('g', { kind: 'signoff', dependsOn: ['qa'] }),
    node('export', { kind: 'tool', toolId: 'read', purpose: 'export', dependsOn: ['g'] }),
    human('u', ['export'])], { mode: 'delivery' }))
  const run = h.complete('a')
  h.complete('qa')
  h.send(h.choice(h.card('signoff')))
  h.dispatch('export')
  expect(h.db.packet('p', 'export')?.signedManifest?.map(x => x.runId)).toEqual([run])
  h.complete('export')
  h.send(materials('u'))
  expect(h.view()).toMatchObject({ stage: 'signed', cards: [] })
  expect(h.view().signed).toHaveLength(1)
})

test('用途 · 素材和检查日志无法伪装成成品，检查必须直接依赖单个成品', () => {
  const h = open()
  const src = node('src', { purpose: 'material' })
  expect(() => h.create(plan([src, review('qa', 'src')]))).toThrow('BAD_CHECK_TARGET')
  expect(() => h.create(plan([article('a'), article('b'), { ...review('qa', 'a'), dependsOn: ['a', 'b'] }]))).toThrow('BAD_CHECK_TARGET')
  expect(() => h.create(plan([src, node('g', { kind: 'signoff', dependsOn: ['src'] })]))).toThrow('MISSING_DELIVERABLE')
  expect(() => h.create(plan([article('a'), { ...review('qa', 'a'), purpose: 'deliverable' }]))).toThrow('BAD_PURPOSE')
  expect(() => h.create(plan([node('z', { kind: 'tool', toolId: 'read', purpose: 'check' })]))).toThrow('BAD_PURPOSE')
  expect(h.db.events('p')).toHaveLength(0)
})

test('用途 · 重拟继承交付要求、已用预算和安全限制，移除再复用节点 ID 不得复活旧回执', () => {
  const h = open()
  h.start(plan([node('src', { purpose: 'material' }), human('u', ['src'])], {
    mode: 'delivery', budget: { tokens: 50 }, denyToolTags: ['network'],
  }))
  h.complete('src')
  h.send(materials('u'))
  expect(h.view().stage).toBe('redraft')
  const draft = (nodes: NodeInput[]) => h.send({ actor: 'chief', command: { type: 'redraft', plan: plan(nodes) } })
  draft([human('other', [])])
  h.send(h.choice(h.card('plan'), false))
  draft([human('u', []), { ...article('src'), dependsOn: ['u'] }])
  expect(h.view()).toMatchObject({ stage: 'draft', mode: 'delivery', usage: { tokens: 1 }, budget: { tokens: 50 }, denyToolTags: ['network'] })
  expect(h.get('src')).toMatchObject({ version: 2, purpose: 'deliverable', outputs: [] })
  h.send(h.choice(h.card('plan')))
  expect(() => h.send(materials('u'))).toThrow('NOT_TODO')
  h.send(materials('u', 2))
  h.complete('src')
  expect(h.card('signoff').manifest?.[0]?.version).toBe(2)
  expect(project(replay(h.db.events('p')))).toEqual(h.view())
})

test('用途 · 旧工具标识识别检查，错签日志的历史凭据不得换签原稿', () => {
  const h = open()
  h.start(plan([article('a', true), node('q', { kind: 'tool', toolId: 'verify.review', dependsOn: ['a'] })],
    { mode: 'delivery' }))
  h.complete('a')
  const oldRun = h.complete('q')
  const card = h.card('signoff')
  const previewed = [{ nodeId: 'q', runId: oldRun, version: 1, ...result(oldRun).artifacts[0]! }]
  expect(card.targets).toEqual(['a'])
  const wrong = h.choice({ ...card, manifest: previewed })
  expect(() => h.send(wrong)).toThrow('PREVIEW_MISMATCH')
  const logs = h.db.events('p')
  expect(() => replay([...logs, { ...logs.at(-1)!, ...wrong,
    id: 'old-check', requestId: 'old-check', revision: logs.length + 1 }])).toThrow('PREVIEW_MISMATCH')
  expect(h.view().signed).toEqual([])
})

test('用途 · 多个签收卡不能重复认领同一份原稿', () => {
  const h = open()
  expect(() => h.create(plan([article('a'), review('q', 'a'),
    node('g1', { kind: 'signoff', dependsOn: ['q'] }),
    node('g2', { kind: 'signoff', dependsOn: ['a'] }),
  ]))).toThrow('DUPLICATE_SIGNOFF')
})

test.each([true, false])('历史收尾 · 无用途参考接本人，重开后逐条重试不改变签收或派发，含并行成稿=%s', parallel => {
  const path = file()
  const h = open(path)
  const drafts = parallel ? [textNode('a'), textNode('b')] : []
  const inputs = [node('x', { type: 'ai', capability: 'ai.compose', policy: '探索' }), ...drafts]
  h.start(plan([...inputs, human('u', inputs.map(n => n.id))], { mode: 'delivery' }))
  const runId = h.complete('x')
  for (const n of drafts) h.complete(n.id)
  h.send(materials('u'))
  const extra = { nodeId: 'x', runId, version: 1, ...result(runId).artifacts[0]! }
  if (parallel) {
    const card = h.card('signoff')
    expect(card.targets).toEqual(['a', 'b'])
    expect(card.manifest?.map(m => m.nodeId)).toEqual(['a', 'b'])
    for (const manifest of [[...card.manifest!, extra], [extra, card.manifest![1]!], card.manifest!.slice(1)]) {
      const wrong = h.choice({ ...card, manifest })
      expect(() => h.send(wrong)).toThrow('PREVIEW_MISMATCH')
      const events = h.db.events('p')
      expect(() => replay([...events, { ...events.at(-1)!, ...wrong, id: 'altered',
        requestId: 'altered', revision: events.length + 1 }])).toThrow('PREVIEW_MISMATCH')
    }
    h.send(h.choice(card))
    expect(h.view().stage).toBe('signed')
  } else {
    expect(h.view()).toMatchObject({ stage: 'redraft', cards: [], signed: [] })
    expect(() => h.send(h.choice({ kind: 'signoff', targets: ['x'], id: 'p:2', version: 2,
      manifest: [extra] }))).toThrow('STALE_CARD')
    h.send({ actor: 'chief', command: { type: 'redraft', plan: plan([human('u', [])]) } })
    expect(h.view()).toMatchObject({ stage: 'draft', mode: 'delivery', nodes: [{ version: 2 }] })
  }
  const events = h.db.events('p')
  const original = h.view()
  expect(original.signed).toHaveLength(parallel ? 1 : 0)
  expect(events.filter(e => e.command.type === 'dispatch')).toHaveLength(inputs.length)
  databases.pop()!.close()
  const reopened = open(path)
  expect(reopened.view()).toEqual(original)
  expect(project(replay(events))).toEqual(original)
  for (const e of events) {
    expect(reopened.send(e, e.requestId)).toEqual({ duplicate: true, eventId: e.id, view: original })
  }
  expect(reopened.db.events('p')).toEqual(events)
})

test('历史收尾 · 明确标为成品的探索产物在本人确认后仍按原件签收', () => {
  const h = open()
  h.start(plan([node('x', { type: 'ai', capability: 'ai.compose', policy: '探索', purpose: 'deliverable' }),
    human('u', ['x'])], { mode: 'delivery' }))
  const runId = h.complete('x')
  h.send(materials('u'))
  const card = h.card('signoff')
  expect(card.manifest).toEqual([{ nodeId: 'x', runId, version: 1, ...result(runId).artifacts[0]! }])
  h.send(h.choice(card))
  expect(h.view().stage).toBe('signed')
})
