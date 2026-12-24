import { mountTimeline } from './timeline.js'
const now = '2026-12-22T15:00:00-08:00'
const at = (h) => new Date(Date.parse(now) + 3600000 * h).toISOString()
const node = (id, title, policy, start, end, extra = {}) => ({
  id,
  title: '【模拟】' + title,
  policy,
  status: end != null ? 'done' : 'running',
  startAt: at(start),
  endAt: end != null ? at(end) : undefined,
  dependsOn: [],
  ...extra,
})
const plan = (id, name, progress, nodes) => ({
  id,
  name: '【模拟】' + name,
  progress,
  nodes,
})
const plans = [
  {
    ...plan('column', '独立写作专栏', '已发布 5 篇 · 3 位读者回访', [
      node('a', '整理往期来信', '积累', -6.8, -5.3),
      node('b', '筛选高频问题', '探索', -6, -4.7),
      node('c', '发布写作手记', '交付', -5, -3.6, {
        artifacts: [
          {
            name: '写作手记',
            version: 'v1',
            text: '【模拟】从读者的提问开始写作。',
          },
        ],
      }),
      node('d', '统计读者回访', '指标', -4, null, {
        status: 'waiting',
        observing: true,
        gate: '观察满 7 天后核对回访人数',
        why: '回访比阅读量更能反映持续兴趣',
        impact: '决定是否继续本系列',
        suggestion: {
          id: 's1',
          status: 'pending',
          policy: '探索',
          why: '样本较少，先访谈读者',
          impact: '下期选题延后一天',
        },
      }),
      node('e', '整理读者反馈', '反馈', -3.5, null, {
        gate: '收集 10 条具体意见',
        why: '多位读者追问实践案例',
        impact: '影响下一期选题',
      }),
      node('f', '撰写下一期正文', '交付', -3, null, {
        gate: '完成初稿交编辑',
        actor: '写作助手',
        round: 2,
        input: '上期读者来信',
        why: '读者希望看到完整范例',
        impact: '为配图提供场景',
      }),
      node('g', '绘制文章配图', '交付', -2, null, {
        gate: '交付两张原创插图',
        why: '用图示解释关键步骤',
        impact: '影响排版时间',
      }),
      node('h', '验证标题方向', '探索', -1.4, null, {
        gate: '对比三个标题的理解差异',
        why: '标题有歧义',
        impact: '确定发布标题',
      }),
      node('i', '记录发布节奏', '时间', -6.3, -2),
      {
        id: 'j',
        title: '【模拟】合稿排版',
        policy: '结果',
        status: 'planned',
        dependsOn: ['f', 'g'],
      },
    ]),
    goal: '把写作经验变成读者能实际使用的练习',
    success: '每期发布后 7 天内，至少 3 位老读者回来讨论。',
  },
  plan('walk', '城市漫步地图', '已走访 4 个街区 · 正在核对路线', [
    node('k', '核对路线', '结果', -156),
    node('l', '整理街景素材', '积累', -94),
  ]),
  plan('study', '法语听力练习', '连续练习 8 天', [
    node('m', '每天听力训练', '时间', -180),
  ]),
  plan('garden', '阳台香草生长记录', '观察第 5 天 · 记录发芽率', [
    node('n', '检查发芽率', '指标', -107, null, {
      observing: true,
      status: 'waiting',
    }),
  ]),
  plan('podcast', '播客第一季制作与跨平台发行计划', '完成 6 期剪辑', [
    node('o', '剪辑第一季', '交付', -241, -37),
  ]),
  plan('book', '整理家庭旅行相册', '等待确定出发时间', [
    { id: 'p', title: '【模拟】选片', policy: '交付', status: 'planned' },
  ]),
]
window.events = []
window.plans = plans
window.timelineView = mountTimeline(
  document.querySelector('#timeline'),
  plans,
  {
    now,
    source: '独立预览 · 全部为模拟数据',
    previewMessages: true,
    onDecision: (event) => window.events.push(event),
  },
)
