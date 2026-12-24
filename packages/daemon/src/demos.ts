import { AsyncLocalStorage } from 'node:async_hooks'
import { setTimeout as wait } from 'node:timers/promises'
import type { Model } from '../adapters/planner/model.js'
import { check, type Packet } from './store.js'

// Only an explicit demoId selects this model. It cannot send data to a provider.
// The normal planner, durable calls, review gateway and core own all state changes.
export const demos = [
  {
    id: 'writing-handoff',
    title: '【模拟】门缝里的信',
    goal: '【模拟】创作一个关于门缝里一封信的睡前故事，交付故事和独立的插画说明。写清楚寄信人，结尾回应开头。',
  },
  {
    id: 'event-repair',
    title: '【模拟】屋顶读书会',
    goal: '【模拟】筹备屋顶读书会，交付主持人流程和独立的携带清单。流程需含停雨后场地复查。',
  },
]
export const executionContext = new AsyncLocalStorage<{ packet: Packet; manual: boolean }>()
export const demoSource = '【模拟】本地体验任务 · 固定模型响应 · 不调用真实模型'
export function demoModel(id: string): Model {
  const demo = demos.find((d) => d.id === id)
  check(demo, 'UNKNOWN_DEMO')
  const story = demo.id === 'writing-handoff'
  const names = story
    ? ['确定读者与画面', '创作插画说明', '列出故事提纲', '写成睡前故事']
    : ['核对场地条件', '整理物品清单', '拟定场地步骤', '编排主持流程']
  return async (prompt, schema) => {
    const fields = (schema as { properties: Record<string, unknown> }).properties
    const answer = (value: unknown) => ({
      value,
      model: 'hive-local-demo',
      session: null,
      cost: 0,
      usage: null,
    })
    await wait(280)
    if (fields.nodes) {
      return answer({
        name: demo.title,
        goal: demo.goal,
        minutes: 7,
        mode: 'delivery',
        limitation: '【模拟】使用本地预设内容，无真实模型费用。',
        success: story
          ? '明确写出寄信人，故事有完整结尾，并提供插画说明。'
          : '主持人流程必须包括雨停后的场地复查，同时提供携带清单。',
        nodes: names.map((title, i) => ({
          title,
          instruction: title,
          minutes: [2, 2, 2, 3][i],
          depends: i === 0 ? [] : i === 3 ? [3] : [1],
          policy: i % 2 === 0 ? '探索' : '交付',
          why: i % 2 === 0 ? '先整理关键线索' : '可独立预览和验收',
          gate: '核对正文',
          capability: 'ai.compose',
          choices: [],
          seconds: 0,
          modelTier: 'cheap',
          purpose: i % 2 === 0 ? 'material' : 'deliverable',
          ...(i === 0 ? { reusable: true } : {}),
        })),
      })
    }
    const data = JSON.parse(prompt.split('\n').at(-1)!)
    if (fields.sourceNodeId) {
      const candidates = data.candidates as Array<{ nodeId: string; text: string }>
      const own = candidates.find((c) => c.nodeId === data.targetNodeId)
      check(own, 'INVALID_DEMO_INPUT')
      const source = candidates.find((c) => c.nodeId === 'n3')
      const missing = source?.text
        .split('\n')
        .find((line) => line.includes('落款待定') || line.includes('复查人待定'))
      if (data.targetNodeId === 'n4' && source && missing) {
        return answer({
          status: 'correct',
          sourceNodeId: 'n3',
          reason: story
            ? '【模拟】提纲没有交代写信人，正文结尾无法回应来信。'
            : '【模拟】流程没有安排雨停后的场地安全复查。',
          instruction: story
            ? '在提纲写清寄信人的姓名，并说明回信的去向。'
            : '安排场务雨停后复查屋顶，湿滑时改在室内举行。',
          help: null,
          evidence: [{ nodeId: 'n3', quote: missing }],
        })
      }
      return answer({
        status: 'pass',
        sourceNodeId: null,
        reason: '【模拟】本次成品已包含要求的内容。',
        instruction: null,
        help: null,
        evidence: [{ nodeId: own.nodeId, quote: own.text.split('\n').find((s) => s.trim())! }],
      })
    }
    check(fields.text, 'INVALID_DEMO_INPUT')
    const ctx = executionContext.getStore()
    check(ctx, 'INVALID_DEMO_INPUT')
    const { packet: p, manual } = ctx
    await wait(380)
    const note = manual && p.instruction !== names[Number(p.nodeId.slice(1)) - 1] ? p.instruction : ''
    const main = String(data.inputs?.n3 ?? '')
    let text = ''
    if (p.nodeId === 'n1') {
      text = story
        ? '给五岁孩子的睡前故事。画面和情节共用月光、蓝色信封和一只小猫。'
        : '夜间屋顶读书会，参与者各带一本书。雨天备选地点为二楼阅览室。'
    } else if (p.nodeId === 'n3') {
      if (story) {
        text =
          !manual && p.version <= 2
            ? p.version === 1
              ? '门缝里有一封信，落款待定。'
              : '月光照亮信纸，信中说屋顶有星星。落款待定。'
            : '来信人是小兔阿棠，邀请小猫去屋顶看流星。小猫把回信交给夜班邮差。'
      } else {
        text =
          !manual && p.version === 1
            ? '确认屋顶场地，雨后复查人待定。'
            : '雨停后，由场务检查楼梯和屋顶积水。地面湿滑则转至二楼阅览室。'
      }
    } else if (p.nodeId === 'n2') {
      text = story
        ? '插画说明\n暖黄色的走廊尽头，一封蓝色信封停在门缝下。小猫的影子被月光拉得很长。'
        : '携带清单\n每人一本喜欢的书、一只水杯。主持人准备名牌、计时器和一块小白板。'
    } else if (p.nodeId === 'n4') {
      text = story
        ? main.includes('落款待定')
          ? '门缝里的信\n小猫捡到一封蓝色的信。信上说，今晚有星星从屋顶经过。它想写封回信，却不知道该寄给谁。'
          : '门缝里的信\n月亮爬到窗台上时，小猫发现门缝里有封蓝色的信。是小兔阿棠写来的。“今晚有流星，你来吗？”\n小猫在回信上画了两张小凳子，交给夜班邮差。等它爬上屋顶，阿棠已经坐在第一张凳子上，第二张还暖着。'
        : main.includes('复查人待定')
          ? '读书会流程\n18:30 签到。19:00 分享。20:00 合影。'
          : '读书会流程\n18:00 雨停后场务复查楼梯和屋顶积水，湿滑则通知大家改去二楼阅览室。\n18:30 签到，19:00 轮流朗读，20:00 分享下次书单。'
      if (main.includes('本轮补充')) text += '\n' + main.slice(main.indexOf('本轮补充'))
    } else throw Error('INVALID_DEMO_INPUT')
    if (note) text += '\n本轮补充 · ' + note
    return answer({ text: '【模拟】' + text })
  }
}
