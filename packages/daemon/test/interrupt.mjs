// Only this child process exits inside an isolated simulated dispatch. No production hook.
import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fixture, meta, mock, v1Node as node, retryMeta, decision } from './fixture.mjs'
const [dir, stage, point] = process.argv.slice(2)
const f = await fixture(
  mock([node('写邀请')], async () => {
    appendFileSync(join(dir, 'calls.log'), stage + '\n')
    process.exit(42)
  }),
  undefined,
  dir,
)
if (point === 'gap') f.service.run = async () => process.exit(43)
if (stage === 'A') {
  const draft = await f.ui.plan('【模拟】连续中断', meta())
  await f.ui.confirm(draft, meta())
} else {
  const before = await f.read()
  if (point === 'retired') {
    const engine = f.service.planning.open(f.service.store.latest(before.id).key)
    engine.execute = async () => process.exit(44)
  }
  const request = decision(before.cards[0])
  const approval = retryMeta(before)
  writeFileSync(join(dir, 'first.json'), JSON.stringify({ before, request, approval }))
  await f.ui.decide(before.id, request, approval)
}
throw Error('未命中指定断点')
