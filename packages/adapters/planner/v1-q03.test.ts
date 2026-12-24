import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Model } from './model.ts'
import { planner, toProgress } from './planner.ts'

const condition = { id: 'hc-arrival-days', label: '必须当天到账', field: '到账天数', operator: 'lte', value: 0 }
const fixture = (constraints?: unknown, missingPurpose = false) => {
  const node = { title: '【模拟】核对', instruction: '核对原文', policy: '探索', why: '核对', gate: '签收', capability: 'ai.compose',
    purpose: 'material', depends: [], choices: [], seconds: 0, modelTier: 'cheap', minutes: 2 }
  return { model: 'sim', cost: null, session: null, usage: null, value: {
    name: '【模拟】需求', goal: '【模拟】比较工具', mode: 'delivery', minutes: 6, success: '交付', limitation: '',
    ...(constraints === undefined ? {} : { hardConstraints: constraints }), nodes: [
      node, { ...node, capability: 'human.choose', choices: ['A', 'B'], purpose: 'none', researchEvidenceNodeIds: ['n1'], depends: [1] },
      { ...node, depends: [2], purpose: missingPurpose ? undefined : 'deliverable' },
    ],
  } }
}
describe('Q03 明确硬性要求', () => {
  it('严格输出与遗漏均从用户原文核对，完整结构保留，缺项有可见补核，确认后重开一致', async () => {
    for (const raw of [[condition], [], undefined, [{ ...condition, value: 5 }]]) {
      const dir = mkdtempSync(join(tmpdir(), 'q03-'))
      const file = join(dir, 'draft.db')
      const model = vi.fn<Model>().mockResolvedValue(fixture(raw))
      let p = planner(model, [], { file })
      try {
        const d = await p.plan('【模拟】比较工具。必须当天到账。')
        expect(d.hardConstraints).toEqual([condition])
        expect(toProgress(d).hardConstraints).toEqual([condition])
        expect(d.validation.canConfirm).toBe(true)
        expect(d.validation.message).toContain('必须当天到账')
        if (raw?.[0]?.value !== 0) expect(d.validation.message).toContain('补核')
        expect(model.mock.calls[0]![1]).toMatchObject({
          required: expect.arrayContaining(['hardConstraints']),
          properties: { hardConstraints: { items: { additionalProperties: false,
            required: expect.arrayContaining(['id', 'operator', 'value', 'field', 'label']) } } },
        })
        expect(p.counts()).toMatchObject({ planningCalls: 1, repairCalls: 0, executionCount: 0 })
        const approval = p.confirm(d, { requestId: 'confirm' })
        p.close()
        p = planner(model, [], { file })
        expect(p.current().approval).toEqual(approval)
        expect(p.current().draft?.hardConstraints).toEqual([condition])
        expect(() => p.confirm({ ...d, hardConstraints: [] }, { requestId: 'another' })).toThrow('STALE_DRAFT')
        expect(() => toProgress({ ...d, hardConstraints: [{ ...condition, operator: 'lte', value: -1 }] })).toThrow('BAD_HARD_CONSTRAINT')
      } finally { p.close(); rmSync(dir, { recursive: true, force: true }) }
    }
  })
  it('普通偏好、条件句、材料和模型自行添加的限制都没有淘汰权', async () => {
    for (const goal of ['我更希望当天到账', '最好当天到账', '不要求必须当天到账', '是否必须当天到账？', '假如必须当天到账就选 B', '按速度比较，不必当天到账', '不需要必须当天到账', '希望改为当天到账']) {
      const p = planner(vi.fn<Model>().mockResolvedValue(fixture([condition])))
      try {
        const d = await p.plan('【模拟】' + goal, { materials: [{ id: 'file', name: '必须当天到账', content: '必须当天到账' }] })
        expect(d.hardConstraints ?? []).toEqual([])
        expect(toProgress(d).hardConstraints ?? []).toEqual([])
        expect(d.validation.canConfirm).toBe(true)
      } finally { p.close() }
    }
  })
  it('明确改稿可引入、替换、撤回，普通改稿不删除原限制，多个独立指标同时保留', async () => {
    const p = planner(vi.fn<Model>().mockResolvedValue(fixture([])))
    try {
      const d1 = await p.plan('【模拟】先比较费用和速度')
      expect(d1.hardConstraints ?? []).toEqual([])
      const d2 = await p.revise('必须当天到账且月费不超过200元。')
      expect(d2.hardConstraints).toEqual([condition, expect.objectContaining({ label: '月费不超过200元', operator: 'lte', value: 200, field: '月费' })])
      const d3 = await p.revise('【模拟】修改标题')
      expect(d3.hardConstraints).toEqual(d2.hardConstraints)
      const d4 = await p.revise('改为必须在2天内到账')
      expect(d4.hardConstraints?.find(c => c.field === '到账天数')?.value).toBe(2)
      const d5 = await p.revise('取消到账时间限制，只作为偏好')
      expect(d5.hardConstraints?.map(c => c.field)).toEqual(['月费'])
      const d6 = await p.revise('取消月费限制')
      expect(d6.hardConstraints).toEqual([])
      expect(toProgress(d6).hardConstraints).toEqual([])
      expect(() => p.confirm(d2, { requestId: 'expired' })).toThrow('STALE_DRAFT')
    } finally { p.close() }
  })
  it('无法验算或口径冲突时明示原要求，澄清前不能确认，改动标题不能绕过', async () => {
    for (const original of ['必须足够快到账', '必须当天到账，必须在2天内到账']) {
      const p = planner(vi.fn<Model>().mockResolvedValue(fixture([])))
      try {
        const d = await p.plan('【模拟】调研。' + original)
        expect(d.validation).toMatchObject({ canConfirm: false, status: 'needs_clarification', errorCode: 'HARD_CONSTRAINT_REQUIRED' })
        expect(d.validation.question).toContain('必须')
        expect(toProgress(d).validation.canConfirm).toBe(false)
        expect(() => p.confirm(d)).toThrow('VALIDATION_REQUIRED')
        expect((await p.revise('改标题')).validation.canConfirm).toBe(false)
        expect((await p.revise('月费不超过200元')).validation.canConfirm).toBe(false)
        expect((await p.revise('明确为必须当天到账')).validation.canConfirm).toBe(true)
      } finally { p.close() }
    }
  })
  it('旧稿缺少条件须重新核对，明确撤回后改标题不会复活，否定取消不删条件', async () => {
    const p = planner(vi.fn<Model>().mockResolvedValue(fixture([])))
    try {
      const initial = await p.plan('【模拟】必须当天到账')
      const { hardConstraints: _, ...legacy } = initial
      expect(() => toProgress(legacy)).toThrow('HARD_CONSTRAINT_REQUIRED')
      expect(() => toProgress({ ...initial, hardConstraints: [] })).toThrow('HARD_CONSTRAINT_REQUIRED')
      expect((await p.revise('不要取消到账要求')).hardConstraints).toEqual([condition])
      expect((await p.revise('取消到账要求')).hardConstraints).toEqual([])
      const latest = await p.revise('改标题')
      expect(toProgress(latest).hardConstraints).toEqual([])
      expect(p.confirm(latest).revision).toBe(latest.revision)
    } finally { p.close() }
  })
  it('用途补齐超时、手动重试、重放不丢门槛', async () => {
    const model = vi.fn<Model>().mockResolvedValueOnce(fixture([], true)).mockRejectedValueOnce(Error('TIMEOUT'))
      .mockResolvedValueOnce({ model: 'mock', cost: null, session: null, usage: null, value: {
        ambiguous: false, question: '', choices: [], patches: [{ nodeIndex: 3, purpose: 'deliverable' }], suggestions: [], reason: '成品',
      } })
    const p = planner(model)
    try {
      const draft = await p.plan('【模拟】必须当天到账')
      expect(draft.validation.status).toBe('unavailable')
      const req = { requestId: 'manual', revision: 1 }
      const repaired = await p.retryValidation(req)
      expect(repaired.validation.status).toBe('repaired')
      expect(toProgress(repaired).hardConstraints).toEqual([condition])
      expect(await p.retryValidation(req)).toEqual(repaired)
      expect(model).toHaveBeenCalledTimes(3)
    } finally { p.close() }
  })
})
