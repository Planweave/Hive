import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Progress } from '../../../dist/connect/app/core/src/progress/index.js'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fixture } from './fixture.mjs'

// Only the fixture's formal event requests are written to a fresh event DB.
// Use real ULIDs for run references, and no planning, model or tool substitutes.
export async function prepareP04() {
  const report = JSON.parse(
    execFileSync(process.execPath, [
      'packages/daemon/test/fixtures/multi-policy/p04-replay.mjs',
      'dist/connect/app/core/src/progress/index.js',
      'dist/connect/app/web',
    ]),
  )
  assert.equal(report.adapterVersion, 2)
  const dir = mkdtempSync(join(tmpdir(), 'hive-simulation-p04-'))
  const { events } = report
  const id = events[0].planId
  const journal = new Progress(join(dir, 'events.db'), {
    workspaceId: 'simulation',
    deviceId: 'local',
    tools: events[0].tools,
  })
  const refs = new Map()
  let before
  for (const e of events) {
    const command = structuredClone(e.command)
    if (command.runId) command.runId = refs.get(command.runId)
    if (command.type === 'wait') {
      before = journal.show(id)
      assert.deepEqual(
        before.nodes.filter((n) => n.status === 'running').map((n) => n.id),
        ['restore', 'index', 'sample'],
      )
      assert.throws(
        () =>
          journal.apply(id, 'capacity', {
            actor: 'system',
            command: { type: 'dispatch', revision: before.revision, nodeId: 'format' },
          }),
        /NOT_READY/,
      )
    }
    const result = journal.apply(id, e.requestId, { actor: e.actor, command })
    refs.set(e.id, result.eventId)
  }
  journal.close()
  const f = await fixture(
    () => {
      throw Error('未授权')
    },
    '【模拟】P04 v2 事件只读重放 · 真实本机 HTTP',
    dir,
  )
  return { f, id, events, report, before }
}
