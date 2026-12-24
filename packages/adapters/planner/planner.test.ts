import { simulated } from './simulated.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { it, expect, vi } from 'vitest'
import { normalize, planner, toProgress, type Snapshot, type Packet } from './planner.ts'
import { hermes, modelFor, tiers, type Model } from './model.ts'

const node = {
  title: '撰写',
  instruction: '写邀请',
  minutes: 1,
  policy: '交付',
  why: '缺少邀请',
  gate: '完成后提交签收',
  capability: 'ai.compose',
  purpose: 'deliverable' as const,
  depends: [] as number[],
  choices: [],
  seconds: 0,
  modelTier: 'cheap',
}
const raw = {
  name: '【模拟】邀请',
  goal: '邀请',
  success: '一句邀请',
  mode: 'delivery',
  minutes: 1,
  limitation: '',
  nodes: [node],
}
const response = (value: unknown) => ({
  value,
  model: 'fixture',
  session: null,
  usage: null,
  cost: null,
})
const fake = () =>
  vi
    .fn<Model>()
    .mockResolvedValueOnce(response(raw))
    .mockResolvedValue(response({ text: '请来读书' }))
async function fixture(model = fake()) {
  const sim = simulated()
  const p = planner(model, [], { file: ':memory:', progress: sim.progress })
  const draft = await p.plan(raw.name)
  return { model, p, draft, sim, packet: sim.dispatch(draft), approval: p.confirm(draft) }
}
it('并行与汇总，保留策略和模型档', () => {
  const graph = normalize({
    ...raw,
    nodes: [node, { ...node, policy: '探索' }, { ...node, depends: [1, 2], modelTier: undefined }],
  })
  expect(graph.policies).toEqual(['交付', '探索'])
  expect(graph.nodes[2]).toMatchObject({ dependsOn: ['n1', 'n2'], modelTier: 'medium' })
})
it.each([
  { capability: 'shell' },
  { capability: 'web.search' },
  { tool: 'shell' },
  { depends: [1] },
  { depends: [-1] },
  { depends: [2] },
  { policy: '新策略' },
  { minutes: 0 },
  { why: '' },
  { seconds: 3 },
  { modelTier: 'other' },
])('拒绝非法节点 %j', (bad) => {
  expect(() => normalize({ ...raw, nodes: [{ ...node, ...bad }] })).toThrow()
})
it('拒绝循环、孤立与重复边', () => {
  for (const nodes of [
    [
      { ...node, depends: [2] },
      { ...node, depends: [1] },
    ],
    [node, node],
    [node, { ...node, depends: [1, 1] }],
  ]) {
    expect(() => normalize({ ...raw, nodes })).toThrow()
  }
})
it('只允许已接入的调研链，搜索摘要不可直接用于交付', () => {
  const search = { ...node, capability: 'web.search', purpose: 'material' as const }
  const read = { ...node, capability: 'browser.read', purpose: 'material' as const, depends: [1] }
  expect(
    normalize({ ...raw, nodes: [search, read, { ...node, depends: [2] }] }, [
      'web.search',
      'browser.read',
      'ai.compose',
    ]).nodes,
  ).toHaveLength(3)
  expect(() =>
    normalize({ ...raw, nodes: [search, { ...node, depends: [1] }] }, ['web.search', 'ai.compose']),
  ).toThrow()
})
it('修订废止旧确认，未确认、篡改和已确认重拆被阻止', async () => {
  const model = vi.fn<Model>().mockResolvedValue(response(raw))
  const p = planner(model)
  const first = await p.plan(raw.name)
  await expect(p.execute({} as Packet, {}, vi.fn())).rejects.toThrow('尚未确认')
  const second = await p.revise('更简短')
  expect(model.mock.calls[1]?.[0]).toContain('更简短')
  expect(() => p.confirm(first)).toThrow()
  expect(() => p.confirm({ ...second, name: '改名' })).toThrow()
  p.confirm(second)
  await expect(p.revise('再改')).rejects.toThrow()
  expect(model).toHaveBeenCalledTimes(2)
})
it('追踪调用并恢复，不自动重跑或签收', async () => {
  const { p, model, packet, approval } = await fixture()
  const records: Snapshot[] = []
  const ready = await p.execute(packet, {}, async (s) => {
    records.push(s)
  })
  expect(model.mock.calls[1]?.[2]).toBe('cheap')
  expect(() => p.recover(packet, approval, records[0]!)).toThrow('执行回执不匹配')
  expect(p.recover(packet, approval, ready).action).toBe('review')
  expect(() => p.recover(packet, approval, { ...ready, revision: 3 })).toThrow()
  ready.artifact!.text = '修改内容'
  expect(() => p.recover(packet, approval, ready)).toThrow()
  await expect(p.execute(packet, {}, vi.fn())).rejects.toThrow('已有执行')
  expect(model).toHaveBeenCalledTimes(2)
})
it('保存失败不派发，末次落盘失败不误报成功', async () => {
  const { p, model, packet } = await fixture()
  const fail = async () => {
    throw Error('disk')
  }
  await expect(p.execute(packet, {}, fail)).rejects.toThrow('disk')
  expect(model).toHaveBeenCalledTimes(1)
  await expect(
    p.execute(packet, {}, async (s) => {
      if (s.state === 'ready') await fail()
    }),
  ).rejects.toThrow('disk')
  await expect(p.execute(packet, {}, vi.fn())).rejects.toThrow('已有执行')
  expect(model).toHaveBeenCalledTimes(2)
})
it('人工资料节点不交给模型，拒绝缺失材料', async () => {
  const model = vi.fn<Model>().mockResolvedValueOnce(
    response({
      ...raw,
      nodes: [
        { ...node, capability: 'human.choose', purpose: 'none' },
        { ...node, depends: [1] },
      ],
    }),
  )
  const { p, packet, sim, draft } = await fixture(model)
  await expect(p.execute(packet, {}, vi.fn())).rejects.toThrow('文本')
  await expect(p.execute(sim.dispatch(draft, 'n2'), {}, vi.fn())).rejects.toThrow('上游')
  expect(model).toHaveBeenCalledTimes(1)
})
it('模型异常保留失败记录', async () => {
  const { p, model, packet } = await fixture()
  model.mockRejectedValueOnce(Error('RATE_LIMIT'))
  const save = vi.fn()
  await expect(p.execute(packet, {}, save)).rejects.toThrow('RATE_LIMIT')
  expect(save.mock.calls.at(-1)?.[0].state).toBe('failed')
})
it('入口缺失明确报错', async () => {
  await expect(hermes({}, '/nonexistent/hive-python')('x', {}, 'strong')).rejects.toThrow(
    'HERMES_MISSING',
  )
})

it('三档可独立覆盖，未配置沿用原型模型', () => {
  const mapping = { cheap: 'small', medium: 'standard', strong: 'large' }
  expect(tiers.map((tier) => modelFor(tier, mapping))).toEqual(['small', 'standard', 'large'])
  expect(modelFor('medium', { cheap: 'small' })).toBe('gpt-6.2-sol')
})

it('同版确认跨连接幂等，旧草稿和过期写入被拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'planner-'))
  const options = { file: join(dir, 'test.db'), progress: simulated().progress }
  const model = vi.fn<Model>().mockResolvedValue(response(raw))
  const a = planner(model, [], options),
    b = planner(model, [], options)
  try {
    const v1 = await a.plan(raw.name)
    const v2 = await b.revise('更简短')
    expect(() => a.confirm(v1)).toThrow()
    const receipt = a.confirm(v2)
    await new Promise((r) => setTimeout(r, 6))
    expect(b.confirm(v2)).toEqual(receipt)
    expect(b.current().approval).toEqual(receipt)
  } finally {
    a.close()
    b.close()
    rmSync(dir, { recursive: true })
  }
})
it('明确映射材料、决策、等待、工具及签收，歧义拒绝', () => {
  const nodes = [
    { ...node, capability: 'human.choose', purpose: 'none' },
    { ...node, capability: 'human.choose', purpose: 'none', choices: ['甲', '乙'] },
    { ...node, capability: 'timer.delay', purpose: 'none', seconds: 12 },
    { ...node, capability: 'tool.count', purpose: 'deliverable' },
    { ...node, capability: 'human.signoff', purpose: 'none' },
  ]
  const result = normalize(
    { ...raw, nodes: nodes.map((n, i) => ({ ...n, depends: i ? [i] : [] })) },
    ['human.choose', 'timer.delay', 'tool.count', 'human.signoff'],
  )
  expect(result.nodes.map((n) => n.kind)).toEqual([
    'user',
    'decision',
    'observation',
    'tool',
    'signoff',
  ])
  expect(result.nodes[1]?.choices).toEqual(['甲', '乙'])
  expect(result.nodes[2]?.seconds).toBe(12)
  expect(result.nodes[3]).toMatchObject({ executor: 'script', toolId: 'tool.count' })
  for (const choices of [['甲', '甲'], [' '], [' 甲'], null]) {
    expect(() =>
      normalize({ ...raw, nodes: [{ ...node, capability: 'human.choose', purpose: 'none', choices }] }),
    ).toThrow()
  }
  expect(() =>
    normalize({ ...raw, nodes: [{ ...node, capability: 'human.choose', purpose: 'none', kind: 'ai' }] }),
  ).toThrow()
})
it('执行改向和返工，拒绝变造任务单、旧运行和伪造回执', async () => {
  const { p, packet, model, approval, sim } = await fixture()
  const v2 = {
    ...packet,
    version: 2,
    instruction: '改写成诗',
    feedback: '两行',
    modelTier: 'strong' as const,
  }
  sim.set(v2)
  for (const bad of [
    packet,
    { ...v2, planId: 'other' },
    { ...v2, feedback: '假' },
    { ...v2, runId: 'other' },
    { ...v2, modelTier: 'cheap' as const },
  ]) {
    await expect(p.execute(bad, {})).rejects.toThrow()
  }
  const ready = await p.execute(v2, {})
  expect(model.mock.calls[1]?.[2]).toBe('strong')
  expect(model.mock.calls[1]?.[0]).toContain('改写成诗')
  expect(model.mock.calls[1]?.[0]).toContain('两行')
  expect(() => p.recover(v2, { ...approval, confirmedAt: 'old' }, ready)).toThrow()
  expect(() => p.recover(v2, approval, { ...ready, runId: 'other' })).toThrow()
  const next = { ...v2, version: 3, runId: 'redo' }
  sim.set(next)
  expect(() => p.recover(v2, approval, ready)).toThrow()
  expect(() => p.recover(next, approval, ready)).toThrow()
  expect((await p.execute(next, {})).version).toBe(3)
  expect(model).toHaveBeenCalledTimes(3)
})
it('上游摘要绑定正文和任务单，拒绝错版资料', async () => {
  const model = vi
    .fn<Model>()
    .mockResolvedValueOnce(response({ ...raw, nodes: [node, { ...node, depends: [1] }] }))
    .mockResolvedValue(response({ text: 'ok' }))
  const { p, sim, draft } = await fixture(model)
  const packet = {
    ...sim.dispatch(draft, 'n2'),
    inputs: [
      {
        id: 'n1',
        output: {
          version: 1,
          runId: 'first',
          artifacts: [{ path: 'a', sha256: createHash('sha256').update('材料').digest('hex') }],
        },
      },
    ],
  }
  packet.inputDigest = createHash('sha256')
    .update(JSON.stringify({ inputs: packet.inputs }))
    .digest('hex')
  sim.set(packet)
  await expect(p.execute(packet, { n1: '错误' })).rejects.toThrow('摘要')
  expect((await p.execute(packet, { n1: '材料' })).state).toBe('ready')
})
it('派发前及返回时重验授权，拒绝过期结果', async () => {
  const { p, sim, packet, model } = await fixture()
  await expect(p.execute(packet, {}, async () => sim.set(null))).rejects.toThrow()
  expect(model).toHaveBeenCalledTimes(1)
  sim.set(packet)
  model.mockImplementationOnce(async () => {
    sim.set(null)
    return response({ text: '迟到' })
  })
  const save = vi.fn()
  await expect(p.execute(packet, {}, save)).rejects.toThrow()
  expect(save).toHaveBeenCalledTimes(1)
})

it('无核心、缺卡、输入摘要变造和旧节点接口一律拒绝', async () => {
  const { p, sim, packet, model } = await fixture()
  await expect(p.execute('n1' as unknown as Packet, {})).rejects.toThrow()
  for (const bad of [
    { ...packet, inputDigest: 'wrong' },
    { ...packet, approvalCardId: '' },
    { ...packet, capability: 'human.choose' },
  ]) {
    sim.set(bad)
    await expect(p.execute(bad, {})).rejects.toThrow()
  }
  expect(model).toHaveBeenCalledTimes(1)
  const offline = planner(fake())
  const draft = await offline.plan(raw.name)
  offline.confirm(draft)
  await expect(offline.execute(packet, {})).rejects.toThrow()
})
it('同一计划的两个连接竞争派发，仅调用一次', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'planner-'))
  const sim = simulated()
  const options = { file: join(dir, 'test.db'), progress: sim.progress }
  const model = fake()
  const a = planner(model, [], options),
    b = planner(model, [], options)
  try {
    const draft = await a.plan(raw.name)
    a.confirm(draft)
    const packet = sim.dispatch(draft)
    const results = await Promise.allSettled([a.execute(packet, {}), b.execute(packet, {})])
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(model).toHaveBeenCalledTimes(2)
  } finally {
    a.close()
    b.close()
    rmSync(dir, { recursive: true })
  }
})

it('核心中断时迟到产物仅可核对，不能走正常提交', async () => {
  const { p, packet, model, approval, sim } = await fixture()
  const save = vi.fn()
  model.mockImplementationOnce(async () => {
    sim.set(null)
    sim.progress.show = () => ({
      stage: 'active',
      nodes: [{ ...packet, id: packet.nodeId, phase: 'unresolved', status: 'waiting' }],
    })
    return response({ text: '迟到' })
  })
  await expect(p.execute(packet, {}, save)).rejects.toThrow()
  expect(save).toHaveBeenCalledTimes(1)
  expect(p.recover(packet, approval, p.snapshot(packet.runId)!).action).toBe('review')
  await expect(p.execute(packet, {})).rejects.toThrow()
})

it('仅本人补材料的交付计划透传 delivery，由核心判定缺成品需重拆', async () => {
  const p = planner(async () =>
    response({ ...raw, nodes: [{ ...node, capability: 'human.choose', purpose: 'none' }] }),
  )
  const draft = await p.plan(raw.name)
  const mapped = toProgress(draft)
  expect(mapped.mode).toBe('delivery')
  expect(mapped.nodes).toHaveLength(1)
  expect(mapped.nodes[0]?.kind).toBe('user')
  expect(mapped.nodes[0]).not.toHaveProperty('purpose')
  expect(mapped.nodes.some((n) => n.kind === 'ai')).toBe(false)
  p.close()
})
it('无需交付的本人任务保留 outcome，不补写 purpose 或签收节点', async () => {
  const p = planner(async () =>
    response({ ...raw, mode: 'outcome', nodes: [{ ...node, capability: 'human.choose', purpose: undefined }] }),
  )
  const mapped = toProgress(await p.plan('【模拟】本人记录回访'))
  expect(mapped.mode).toBe('outcome')
  expect(mapped.nodes.map((n) => n.kind)).toEqual(['user'])
  expect(mapped.nodes[0]).not.toHaveProperty('purpose')
  p.close()
})

it('中断链缺少结束记录、跨版本或未获批准时保留原占位', async () => {
  const { p, model, packet, sim } = await fixture()
  let release!: () => void
  const blocked = new Promise<void>((r) => {
    release = r
  })
  model.mockImplementationOnce(async () => {
    await blocked
    return response({ text: '迟到' })
  })
  const first = p.execute(packet, {})
  await Promise.resolve()
  const run = { id: packet.runId, version: 1, reason: 'interrupted', end: new Date().toISOString() }
  const next = { ...packet, runId: 'next', approvalCardId: 'approved' }
  const unresolved = (prior: Partial<typeof run>) => {
    sim.set(null)
    sim.progress.show = () => ({
      stage: 'active',
      nodes: [
        {
          id: 'n1',
          ...packet,
          phase: 'unresolved',
          status: 'paused',
          runs: [{ ...run, ...prior }],
        },
      ],
    })
  }
  for (const invalid of [{ end: '' }, { reason: 'finished' }, { version: 2 }, { id: 'wrong' }]) {
    unresolved(invalid)
    expect(() => p.reviewInterrupted('n1')).toThrow()
  }
  unresolved({})
  expect(() => p.reviewInterrupted('n1')).toThrow('PREFIX_UNVERIFIED')
  sim.progress.events = () => [
    { id: 'approved-1', planId: packet.planId, revision: 1, actor: 'user', command: { type: 'decide', cardId: packet.approvalCardId, approve: true } },
    { id: packet.runId, planId: packet.planId, revision: 2, actor: 'system', command: { type: 'dispatch', nodeId: 'n1' } },
    { id: 'interrupted-1', planId: packet.planId, revision: 3, at: run.end, actor: 'system', command: { type: 'recover' } },
  ]
  expect(p.reviewInterrupted('n1').runIds).toEqual([packet.runId])
  sim.set(next)
  sim.progress.show = () => ({
    stage: 'active',
    nodes: [
      {
        id: 'n1',
        ...next,
        phase: 'running',
        status: 'running',
        runs: [run, { id: next.runId, version: 1 }],
      },
    ],
  })
  sim.progress.events = () => [
    { id: packet.runId, actor: 'system', command: { type: 'dispatch' } },
    { id: 'd', actor: 'user', command: { type: 'decide', approve: true, cardId: 'wrong' } },
    { id: next.runId, actor: 'system', command: { type: 'dispatch' } },
  ]
  expect(() => p.retireInterrupted(packet.runId, next)).toThrow('缺少新轮次批准')
  expect(p.snapshot(packet.runId)?.state).toBe('running')
  await expect(p.execute(next, {})).rejects.toThrow('未决')
  release()
  await expect(first).rejects.toThrow('过期')
  p.close()
})

it('成品用途独立于策略，检查只指向成品', async () => {
  const nodes = [
    { ...node, policy: '交付', purpose: 'material' },
    { ...node, policy: '反馈', purpose: 'deliverable', depends: [1] },
    { ...node, capability: 'verify.review', purpose: 'check', depends: [2] },
    { ...node, capability: 'human.signoff', purpose: 'none', depends: [3] },
  ]
  const p = planner(
    async (_, schema) => {
      expect(schema).toMatchObject({
        properties: {
          nodes: {
            items: {
              required: expect.arrayContaining(['purpose']),
              properties: { purpose: { enum: ['deliverable', 'material', 'check', 'none'] } },
            },
          },
        },
      })
      return response({ ...raw, nodes })
    },
    ['verify.review', 'human.signoff'],
  )
  const mapped = toProgress(await p.plan(raw.name))
  expect(mapped.nodes.map((n) => n.purpose)).toEqual([
    'material',
    'deliverable',
    'check',
    undefined,
  ])
  expect(mapped.nodes[2]).toMatchObject({ kind: 'tool', toolId: 'verify.review' })
  p.close()
})
it.each([
  ['ai.compose', 'check'],
  ['ai.compose', 'none'],
  ['ai.compose', 'unknown'],
  ['human.choose', 'material'],
  ['human.choose', 'deliverable'],
  ['verify.review', 'deliverable'],
  ['verify.review', 'material'],
  ['browser.read', 'deliverable'],
  ['human.signoff', 'deliverable'],
] as const)('拒绝用途与能力冲突 %s %s', (capability, purpose) => {
  const nodes = [
    { ...node, purpose: 'deliverable' },
    { ...node, capability, purpose, depends: [1] },
  ]
  expect(() => normalize({ ...raw, nodes }, ['ai.compose', capability])).toThrow()
})
it.each(['verify.review', 'human.signoff'] as const)('禁止 %s 直接检查或签收素材', (capability) => {
  const nodes = [
    { ...node, purpose: 'material' },
    {
      ...node,
      capability,
      purpose: capability === 'verify.review' ? 'check' : 'none',
      depends: [1],
    },
  ]
  expect(() => normalize({ ...raw, nodes }, ['ai.compose', capability])).toThrow()
})

it('新草稿全部漏填或部分漏填均拒绝进入历史流程，仅显式历史来源沿用核心兼容规则', () => {
  const bareAi = { ...node, purpose: undefined }
  const bareCheck = { ...node, capability: 'verify.review', purpose: undefined, depends: [1] }
  expect(() =>
    normalize({ ...raw, nodes: [{ ...node, purpose: 'deliverable' }, bareCheck] }, [
      'ai.compose',
      'verify.review',
    ]),
  ).toThrow('节点用途不完整')
  expect(() =>
    normalize({ ...raw, nodes: [bareAi, bareCheck] }, ['ai.compose', 'verify.review']),
  ).toThrow('节点用途不完整')
  const old = normalize(
    { ...raw, nodes: [bareAi, bareCheck] },
    ['ai.compose', 'verify.review'],
    { origin: 'legacy_event' },
  )
  expect(old.nodes[1]).toMatchObject({ kind: 'tool', toolId: 'verify.review' })
  expect(old.nodes[0]).not.toHaveProperty('purpose')
})
