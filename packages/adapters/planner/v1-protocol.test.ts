import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { planner, toProgress, type DraftMaterial } from './planner.ts'
import type { Model } from './model.ts'

const model: Model = async () => ({
  model: 'simulated', cost: null, usage: null, session: null, value: {
    name: '【模拟】材料核实', goal: '【模拟】汇总', success: '交付', minutes: 2, mode: 'delivery', limitation: '',
    hardConstraints: [], nodes: [{
      title: '【模拟】生成', instruction: '汇总', minutes: 2, depends: [], policy: '交付', why: '成品', gate: '签收',
      capability: 'ai.compose', purpose: 'deliverable', choices: [], seconds: 0, modelTier: 'cheap',
    }],
  },
})
const content = 'SYNTHETIC_ORIGINAL_MATERIAL_ONLY'
const sha256 = createHash('sha256').update(content).digest('hex')
const name = '【模拟】明细.csv'
const original = { name, id: 'm', source: 'archive', content, sha256, verified: true }

async function replan(sources: DraftMaterial[], materials: DraftMaterial[]) {
  const p = planner(model)
  try {
    const draft = await p.plan('【模拟】核对资料', { fromSummary: { planId: 'old', materials: sources }, materials })
    expect(toProgress(draft).materials).toEqual(draft.materials.map(m =>
      m.size === undefined ? m : { ...m, size: String(m.size) }))
    expect(JSON.stringify(draft.fromSummary)).not.toContain(content)
    return draft.materials
  } finally { p.close() }
}

describe('12-P1/P2 宿主修订后材料身份', () => {
  it('同名且均无标识或缺原摘要时没有可转移的核实依据', async () => {
    for (const [seed, input] of [
      [{ name, verified: true }, { name }],
      [{ name, id: 'm', verified: true }, { name, id: 'm', verified: true }],
      [{ name, id: 'm', verified: true }, { name, id: 'm', sha256 }],
    ] as const) {
      const [saved] = await replan([seed], [input])
      expect(saved?.verified).toBe(false)
      expect(saved?.content).toBeUndefined()
    }
  })

  it('摘要必须唯一且同名，显式身份、来源、大小或类型冲突均不附带原文', async () => {
    for (const conflicting of [
      { name: '【模拟】另一资料', sha256 }, { name, sha256, id: 'new' },
      { name, sha256, id: 'm', source: 'different' }, { name, sha256, id: 'm', size: 323 },
      { name, sha256, id: 'm', kind: 'image' }, { name, sha256, id: 'm', verified: false },
    ]) {
      const [saved] = await replan([original], [conflicting])
      expect(saved?.verified).toBe(false)
      expect(saved?.content).toBeUndefined()
    }
    const [ambiguous] = await replan([original, { ...original, id: 'other' }], [{ name, sha256 }])
    expect(ambiguous?.verified).toBe(false)
    expect(ambiguous?.content).toBeUndefined()
    const [unique] = await replan([original], [{ name, sha256 }])
    expect(unique).toMatchObject({ name, content, sha256, verified: true, source: 'archive' })
    expect(unique?.id).toBeUndefined()
  })

  it('同标识不同名称和同名不同原文均保留，精确重复只留一次', async () => {
    const other = { ...original, name: '【模拟】附件.csv' }
    const replacement = { ...original, content: 'DIFFERENT_BODY', verified: false }
    const saved = await replan([original, other], [original, other, replacement, original])
    expect(saved).toEqual([original, other, replacement])
    const [ambiguous] = await replan([original, { ...original, source: 'different' }], [{ name, sha256 }])
    expect(ambiguous?.verified).toBe(false)
    const [disputed] = await replan([original, { ...original, verified: false }], [{ name, id: 'm', sha256 }])
    expect(disputed?.verified).toBe(false)
    expect(disputed?.content).toBeUndefined()
  })

  it('清空后重新出现的同一引用不能从只读摘要取回原文或核实', async () => {
    const p = planner(model)
    try {
      const d = await p.plan('【模拟】重新拟定', { fromSummary: { planId: 'old', materials: [original] }, materials: [] })
      expect(d.materials).toEqual([])
      const edited = await p.revise('【模拟】仅添加同名引用', { materials: [{ name, sha256, id: 'm' }] })
      expect(edited.materials).toEqual([{ name, sha256, id: 'm', verified: false }])
      expect(edited.fromSummary?.materials[0]?.verified).toBe(true)
      expect(toProgress(edited).materials).toEqual(edited.materials)
      expect(JSON.stringify(edited)).not.toContain(content)
    } finally { p.close() }
  })
})
