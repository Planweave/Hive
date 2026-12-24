import { fixture, mock, node } from '../fixture.mjs'
import { reference, interrupted, legacy } from './scenarios.mjs'
import { interrupt } from '../restart.mjs'
process.umask(0o077)
const kind = process.argv[2]
async function start() {
  if (['mixed', 'only', 'explicit'].includes(kind)) return reference(kind)
  if (['signed', 'redraft'].includes(kind)) {
    const { dir, show, retry, original, after } = legacy(kind)
    console.log(
      '【模拟】核心重放',
      show.stage,
      '重试去重',
      retry.duplicate,
      '事件不变',
      original === after,
    )
    return fixture(
      async () => {
        throw Error('禁止调用')
      },
      '【模拟】原版核心只读事件 · 未绑定草稿不在已确认列表',
      dir,
    )
  }
  if (!['ready', 'gap', 'model', 'retired'].includes(kind))
    throw Error('请选择 ready / gap / model / retired / mixed / only / explicit / signed / redraft')
  const dir = kind === 'ready' ? interrupted() : interrupt(kind).dir
  return fixture(
    mock([node('成稿')], async () => ({ text: '【模拟】批准后生成' })),
    '【模拟】模型桩及隔离中断 · 本机 HTTP',
    dir,
  )
}
const f = await start()
console.log(
  f.ui.source + '\n模拟目录 ' + f.dir + '\n本机链接仅本人使用，勿分享。\n' + f.url + '/#' + f.token,
)
for (const sig of ['SIGINT', 'SIGTERM'])
  process.once(sig, () => {
    f.close()
    process.exit()
  })
