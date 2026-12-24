import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fixture, mock, node, meta } from '../fixture.mjs'
import { Progress } from '../../../../dist/connect/app/core/src/progress/index.js'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
const temp = () => mkdtempSync(join(tmpdir(), 'hive-simulation-r4-'))
export const hash = (x) => createHash('sha256').update(x).digest('hex')
export function interrupted() {
  const dir = temp()
  for (const step of ['A', 'B']) {
    const r = spawnSync(process.execPath, [join(import.meta.dirname, 'seed.mjs'), dir, step], {
      timeout: 8000,
      encoding: 'utf8',
    })
    assert.equal(r.status, step === 'A' ? 45 : 46, r.stderr)
  }
  assert.equal(readFileSync(join(dir, 'model.log'), 'utf8'), 'A\nB\n')
  return dir
}
export const options = { workspaceId: 'simulation', deviceId: 'local' }
export function legacy(kind) {
  const dir = temp()
  const file = join(dir, 'events.db')
  const core = new Progress(file, options)
  const events = JSON.parse(readFileSync(join(import.meta.dirname, kind + '.json'), 'utf8'))
  const sql = new DatabaseSync(file)
  const insert = sql.prepare('insert into progress_events values(?,?,?,?,?,?)')
  for (const e of events)
    insert.run(e.workspaceId, e.planId, e.revision, e.id, e.requestId, JSON.stringify(e))
  const bytes = () =>
    sql
      .prepare('SELECT body FROM progress_events ORDER BY revision')
      .all()
      .map((r) => r.body)
      .join('\n')
  const before = bytes()
  const last = events.at(-1)
  const tryCall = (fn) => {
    try {
      return fn()
    } catch (e) {
      return e.code || e.message
    }
  }
  const show = tryCall(() => core.show(last.planId))
  const retry = tryCall(() => core.apply(last.planId, last.requestId, last))
  const after = bytes()
  assert.equal(after, before)
  core.close()
  sql.close()
  return { dir, show, retry, original: hash(before), after: hash(after) }
}
export function referenceModel(kind) {
  const material = kind === 'explicit' ? 'material' : undefined
  const items =
    kind === 'mixed' || kind === 'explicit'
      ? [
          { ...node('左稿'), purpose: material ? 'deliverable' : undefined },
          { ...node('右稿'), purpose: material ? 'deliverable' : undefined },
        ]
      : []
  items.push({ ...node('仅参考', [], '探索'), purpose: material })
  items.push({
    ...node(
      '本人核对',
      items.map((_, i) => i + 1),
      '反馈',
      [],
    ),
    purpose: material ? 'none' : undefined,
  })
  return mock(items, async (_, i) => ({ text: '【模拟】正文' + i }))
}
export async function reference(kind) {
  const f = await fixture(referenceModel(kind))
  try {
    const draft = await f.ui.plan('【模拟】仅签成品', meta())
    await f.ui.confirm(draft, meta())
    const p = await f.wait((p) => p.nodes.at(-1).phase === 'waiting_user')
    const n = p.nodes.at(-1)
    await f.ui.done(
      p.id,
      {
        actor: 'user',
        command: { type: 'done', nodeId: n.id, version: n.version, note: '【模拟】已核对' },
      },
      meta(p.revision),
    )
    return f
  } catch (e) {
    f.close()
    throw e
  }
}
