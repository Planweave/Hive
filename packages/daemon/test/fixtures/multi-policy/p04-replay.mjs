import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const read = (file) => JSON.parse(readFileSync(new URL(file, import.meta.url)))
const original = read('./input.json')
const oracle = read('./expected.json').projection.find(({ id }) => id === 'P04')
const patch = read('./p04-replay-adapter.json')
const load = (file) => import(pathToFileURL(file))
const { replay, project } = await load(process.argv[2])
const { toTimeline } = await load(process.argv[3] + '/projection.js')
const { activeGroups } = await load(process.argv[3] + '/timeline/timeline.js')
const raw = original.plans.find(({ id }) => id === 'archive')
const at = Date.parse(original.at)
const desktop = (view) => {
  const nodes = toTimeline(view).nodes
  const groups = activeGroups(nodes, at + 60000)
  return { nodes, groups: Object.fromEntries([...groups].map(([p, ns]) => [p, ns.map(n => n.id)])) }
}
const bare = desktop(raw)
assert.deepEqual(Object.keys(bare.groups), ['交付', '指标', '探索'])
const statusEligible = raw.nodes.filter(n => ['running', 'waiting'].includes(n.status))
assert.deepEqual(statusEligible.map(n => n.id), oracle.active)
assert.deepEqual([...new Set(statusEligible.map(n => n.policy))], oracle.policies)
assert.equal(raw.nodes.filter(n => n.status === 'running').length, 4)
assert.equal(Object.hasOwn(original, 'events'), false)

const events = []
const push = (actor, command) => {
  const revision = events.length + 1
  const id = 'p04-' + revision
  events.push({ id, requestId: id, revision, actor, command,
    workspaceId: 'mock', deviceId: 'offline', planId: raw.id,
    at: new Date(at + revision * 1000).toISOString(),
    ...(command.type === 'create' && { tools: patch.tools }),
  })
  return id
}
const state = () => replay(events)
const view = () => project(state())
const dispatch = (nodeId) => push('system', { type: 'dispatch', nodeId, revision: events.length })
assert.deepEqual(Object.keys(patch.kinds).sort(), raw.nodes.map(n => n.id).sort())
for (const { kind, executor } of Object.values(patch.kinds)) {
  assert.ok(kind && executor, '每个节点都必须声明 kind 和 executor')
}
push('chief', { type: 'create', plan: {
  ...raw, name: patch.name,
  nodes: raw.nodes.map(({ status, ...node }) => ({
    ...node, gate: node.gate ?? node.why, ...patch.kinds[node.id],
  })),
} })
const rejectedInputs = {}
for (const [test, modify, code] of [
  ['missingExecutionType', n => { delete n.kind; delete n.executor }, 'BAD_KIND'],
  ['unknownKind', n => { n.kind = 'unknown' }, 'BAD_KIND'],
  ['incompatibleExecutor', n => { n.executor = 'script' }, 'BAD_EXECUTOR'],
]) {
  const event = structuredClone(events[0])
  modify(event.command.plan.nodes.find(n => n.id === 'restore'))
  assert.throws(() => replay([event]), { code })
  rejectedInputs[test] = code
}
const g0 = view().cards.find(c => c.kind === 'plan')
push('user', { type: 'decide', cardId: g0.id, version: g0.version, approve: true })
const inventory = view().nodes.find(n => n.id === 'inventory')
push('user', { type: 'done', nodeId: inventory.id, version: inventory.version, note: '模拟旧清单已完结' })
const failedRun = dispatch('aborted')
push('worker', { type: 'fail', nodeId: 'aborted', runId: failedRun, reason: '模拟旧导入失败' })
push('user', { type: 'pause', nodeId: 'paused' })
for (const id of ['restore', 'index', 'sample']) dispatch(id)
assert.throws(() => replay([...events, {
  ...events.at(-1), id: 'blocked', requestId: 'blocked', revision: events.length + 1,
  command: { type: 'dispatch', nodeId: 'format', revision: events.length },
}]), /NOT_READY/)
const before = view()
assert.deepEqual(Object.keys(desktop(before).groups), ['交付', '指标', '反馈'])

const indexRun = before.nodes.find(n => n.id === patch.wait.nodeId).runId
push('worker', { type: 'wait', ...patch.wait, runId: indexRun })
dispatch('format')
const final = view()
assert.deepEqual(project(replay([...events].reverse())), final)
const end = desktop(final)
const effective = Object.fromEntries(final.strategies.map(({ policy, targets }) => [policy, targets.map(t => t.id)]))
assert.deepEqual(end.groups, effective)
assert.deepEqual(Object.keys(effective), oracle.policies)
assert.deepEqual(Object.values(effective).flat(), oracle.active)
assert.equal(end.nodes.find(n => n.id === 'review').observing, false)
assert.equal(end.nodes.find(n => n.id === 'review').activeTarget, true)
const targets = raw.nodes.map((node, i) => {
  const n = final.nodes[i]
  assert.equal(n.id, node.id)
  assert.equal(n.policy, node.policy)
  assert.equal(n.status, node.id === patch.wait.nodeId ? 'waiting' : node.status)
  assert.equal(n.kind, patch.kinds[n.id].kind)
  assert.equal(n.executor, patch.kinds[n.id].executor)
  return { id: n.id, policy: n.policy, kind: n.kind, executor: n.executor, raw: node.status,
    rawDesktop: Object.values(bare.groups).flat().includes(n.id),
    phase: n.phase, replayed: n.status,
    effective: effective[n.policy]?.includes(n.id) ?? false,
    desktop: end.groups[n.policy]?.includes(n.id) ?? false }
})
console.log(JSON.stringify({ source: '【模拟】原始快照与本地确定性合成事件',
  stages: { rawStatusOnly: oracle.policies, rawDesktop: bare.groups,
    replayBeforeWait: desktop(before).groups, replayEffective: effective, replayDesktop: end.groups },
  adapterVersion: patch.version, rejectedInputs, targets, events,
}, null, 2))
