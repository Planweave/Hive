import { simulated } from './simulated.ts'
import { appendFile, mkdtemp, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { planner, type Snapshot } from './planner.ts'
import { hermes } from './model.ts'

const dir = await mkdtemp(join(import.meta.dirname, 'evidence-'))
console.log(dir)
const file = join(dir, 'events.jsonl')
const save = (event: unknown) => appendFile(file, JSON.stringify(event) + '\n', { flush: true })
const latest = async () =>
  JSON.parse((await readFile(file, 'utf8')).trim().split('\n').at(-1)!) as Snapshot
const sim = simulated()
const engine = planner(hermes(), [], { file: join(dir, 'plan.db'), progress: sim.progress })
const proposal = await engine.plan('【模拟】调研春日读书会的两种活动形式，比较后写邀请。')
await save(proposal)
const draft = await engine.revise(
  '【模拟】取消调研和比较，只用一个 ai.compose 节点写一句不超过20字的春日读书邀请，不发送。',
)
await save(draft)
if (draft.nodes.length !== 1 || draft.nodes[0]?.capability !== 'ai.compose')
  throw Error('计划超出样例范围')
const approval = engine.confirm(draft)
await save(approval)
const packet = sim.dispatch(draft)
await save(packet)
const [result] = await Promise.all([
  engine.execute(packet, {}, save),
  (async () => {
    await delay(1500)
    const snapshot = await latest()
    await appendFile(
      join(dir, 'recovery.jsonl'),
      JSON.stringify({
        at: new Date().toISOString(),
        state: snapshot.state,
        ...engine.recover(packet, approval, snapshot),
      }) + '\n',
    )
  })(),
])
const recovered = engine.recover(packet, approval, await latest())
if (recovered.action !== 'review' || recovered.artifact.id !== result.artifact?.id)
  throw Error('恢复失败')
await appendFile(join(dir, 'recovery.jsonl'), JSON.stringify(recovered) + '\n')
console.log(recovered)

engine.close()
