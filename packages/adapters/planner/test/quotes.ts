import { readFileSync } from 'node:fs'
import type { RawJudgment } from '../judgment.ts'
import type { DecisionPayload, EvidenceBundle } from '../types.ts'

// 【模拟】三家同口径报价。保留原始摘录与出处，映射到测试计划的两个视角。
type Quote = { bundle: EvidenceBundle; modelResponse: RawJudgment }
const samples: Quote[] = JSON.parse(readFileSync(new URL('./fixtures/v1-rework3/samples/Q08.json', import.meta.url), 'utf8'))

export function quotes(previous?: DecisionPayload) {
  const { bundle: original } = samples[0]!
  const { bundle, modelResponse } = structuredClone(samples[previous ? 1 : 0]!)
  const priorities = [
    { id: 'cost', label: '费用优先', description: '月费越低越好' },
    { id: 'speed', label: '到账速度优先', description: '到账天数越短越好' },
  ]
  const input: Pick<EvidenceBundle, 'options' | 'priorities' | 'evidence' | 'evidenceVersion' | 'previousQuestion'> = {
    options: bundle.options, priorities, evidence: bundle.evidence,
    evidenceVersion: previous ? 'ev-2' : 'ev-1',
  }
  if (previous) {
    input.previousQuestion = {
      questionVersion: previous.questionVersion, evidenceVersion: previous.evidenceVersion,
      prompt: previous.prompt, status: 'open', evidence: structuredClone(original.evidence), priorities: structuredClone(priorities),
    }
  }
  for (const lens of modelResponse.preferenceComparisons) {
    lens.priorityId = lens.priorityId === 'price' ? 'cost' : 'speed'
  }
  // 模型简表只展示 A、B，但两个完整排名与三家已核实的原始证据都保留。
  const { basis } = modelResponse
  basis.rows = basis.rows.slice(0, 2)
  basis.sourceIds = basis.sourceIds.filter(id => !id.startsWith('C-'))
  basis.summary = previous ? 'A 也已当天到账，每月少付 200 元。' : 'A 每月省 200 元，B 早一天到账。'
  modelResponse.withdrawalReason = previous ? 'A 已确认也可当天到账' : ''
  modelResponse.tradeoffQuestion = previous
    ? { prompt: '', recommendation: '', hint: '', options: [] }
    : {
        prompt: 'A 每月省 200 元，B 早一天到账。你更看重哪一项？',
        recommendation: '如果晚一天不影响周转，建议选 A。',
        hint: '仅记录本次计划内有效的偏好',
        options: [
          { id: 'A', label: '工具A', tradeoff: '每月省 200 元' },
          { id: 'B', label: '工具B', tradeoff: '提前一天到账' },
        ],
      }
  return { input, modelResponse }
}
