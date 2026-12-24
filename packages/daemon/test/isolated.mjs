import {purposeModel,scenarios} from './purpose.mjs'
import { prepareP04 } from './p04.mjs'
import { fixture, mock, node, meta } from './fixture.mjs'
import { interrupt } from './restart.mjs'

process.umask(0o077)
const scenario = process.argv[2]
async function start() {
  if (Object.hasOwn(scenarios,scenario)){
    const f=await fixture(purposeModel(scenario))
    const d=await f.ui.plan('【模拟】'+scenario,meta())
    await f.ui.confirm(d,meta())
    return f
  }
  if (scenario === 'p04') return (await prepareP04()).f
  if (['gap', 'model', 'missing', 'retired'].includes(scenario)) {
    const { dir } = interrupt(scenario)
    return fixture(mock([node('写邀请')]), undefined, dir)
  }
  if (!['delivery', 'outcome', 'human-last', 'review'].includes(scenario))
    throw Error(
      '请选择 p04 / gap / model / missing / retired / delivery / outcome / human-last / review',
    )
  const material = node('本人补材料', [], '反馈', [])
  const nodes =
    scenario === 'human-last'
      ? [node('写邀请'), node('本人核对', [1], '反馈', [])]
      : scenario === 'review'
        ? [
            material,
            node('选活动', [1], '探索', ['读书会', '散步']),
            node('短邀请', [2]),
            node('长邀请', [2]),
          ]
        : [material]
  const f = await fixture(
    mock(
      nodes,
      async (_prompt, i) => ({ text: '【模拟】第' + i + '次邀请' }),
      scenario === 'outcome' ? 'outcome' : 'delivery',
    ),
  )
  if (scenario !== 'review') {
    const d = await f.ui.plan('【模拟】本人补材料', meta())
    await f.ui.confirm(d, meta())
  }
  return f
}
const f = await start()
console.log(
  f.ui.source + '\n模拟目录 ' + f.dir + '\n仅本人使用，勿分享链接。\n' + f.url + '/#' + f.token,
)
for (const sig of ['SIGINT', 'SIGTERM'])
  process.once(sig, () => {
    f.close()
    process.exit()
  })
