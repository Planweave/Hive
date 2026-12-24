// Fixed real SQLite drafts supplied by the planner team. Only the converter result is fault-injected.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
const bytes = readFileSync(process.argv[2])
const sha256 = createHash('sha256').update(bytes).digest('hex')
assert.equal(sha256, '36fc2749f3de530c9607d9521e933718f385911aa3c0039f3018fb01395ca449')
const cases = JSON.parse(bytes)
let inject
globalThis.convert = (plan) => {
  inject?.(plan)
  return plan
}
registerHooks({
  load(url, context, next) {
    const loaded = next(url, context)
    if (!url.endsWith('/daemon/boundary.js')) return loaded
    const original = String(loaded.source)
    const source = original.replace(
      'const plan = toProgress(d);',
      'const plan = globalThis.convert(toProgress(d));',
    )
    assert.notEqual(source, original)
    return { ...loaded, source }
  },
})
const { graph, verifyProgressPlan } = await import('../../../dist/connect/app/daemon/boundary.js')
const { fixture, meta, mock, v1Node } = await import('./fixture.mjs')
const rows = []
try {
  for (const pair of cases) {
    const { draft, toProgress } = pair
    const row = { case: pair.case, id: draft.id, source: pair.source, negatives: [] }
    rows.push(row)
    assert.deepEqual(graph(draft), toProgress)
    assert.equal(verifyProgressPlan(toProgress, draft), toProgress)
    let calls = 0
    const f = await fixture(
      mock([v1Node('【模拟】一页建议')], async () => {
        calls++
        return { text: '【模拟】核对后的正文' }
      }),
    )
    try {
      // Import the unaltered serialized Draft, including its real validation/calls, into fresh isolated stores.
      const key = randomUUID()
      const engine = f.service.planning.open(key)
      const db = new DatabaseSync(join(f.dir, 'planner-' + key + '.db'))
      db.prepare('INSERT INTO draft(singleton,body) VALUES(1,?)').run(JSON.stringify(draft))
      db.close()
      f.service.store.save(draft, key)
      assert.deepEqual(engine.current().draft, draft)
      assert.deepEqual((await f.ui.drafts())[0], draft)
      const faults = {
        tokens: (p) => delete p.budget.tokens,
        deny: (p) => {
          p.authorization.denyToolTags = []
        },
        scope: (p) => {
          p.authorization.scope = 'other'
        },
        purchase: (p) => {
          p.authorization.allowPurchase = true
        },
        alias: (p) => {
          p.authorization.externalActionsAllowed = true
        },
        confirmation: (p) => {
          p.authorization.requiresExplicitConfirmation = false
        },
        title: (p) => {
          p.deliverables[0].title += '变更'
        },
        calls: (p) => {
          p.planningCalls++
        },
        validation: (p) => delete p.validation.question,
        deadline: (p) => {
          p.deadline = '2099-12-31'
        },
        graph: (p) => {
          p.nodes[0].instruction = '扩大范围'
        },
        materials: (p) => {
          if (p.materials?.length) p.materials[0].id = 'other'
          else p.materials = [{ name: '夹带' }]
        },
        ...(toProgress.fromSummary && {
          prior: (p) => {
            p.fromSummary.priorDecisions[0].answer = '伪造'
          },
        }),
      }
      for (const [field, mutate] of Object.entries(faults)) {
        const altered = structuredClone(toProgress)
        mutate(altered)
        assert.throws(() => verifyProgressPlan(altered, draft), /INCOMPLETE_TO_PROGRESS/)
        inject = mutate
        let error
        try {
          await f.ui.confirm(draft, meta())
        } catch (e) {
          error = e.message
        } finally {
          inject = undefined
        }
        assert.equal(error, 'INCOMPLETE_TO_PROGRESS')
        const events = f.service.store.progress.events(draft.id).length
        assert.equal(events, 0)
        assert.equal(calls, 0)
        assert.equal(engine.current().approval, undefined)
        row.negatives.push({ field, error, events, calls })
      }
      const m = meta()
      const approval = await f.ui.confirm(draft, m)
      assert.deepEqual(await f.ui.confirm(draft, m), approval)
      const p = await f.wait((x) => x.cards.some((c) => c.kind === 'signoff'))
      const events = f.service.store.progress.events(draft.id)
      assert.deepEqual(events[0].command.plan, toProgress)
      assert.deepEqual(events[1].command.authorization, draft.authorization)
      assert.deepEqual(events[1].command.budget, draft.budget)
      assert.deepEqual(events[1].command.deliverables, draft.deliverables)
      assert.equal(calls, 1)
      assert.equal(p.executionCount, 1)
      assert.equal(events.filter((e) => e.actor === 'user').length, 1)
      Object.assign(row, {
        approval,
        events,
        calls,
        confirmation: p.confirmation,
        executions: p.executionCount,
      })
      console.log(row.case, row.negatives.length, 'rejected, confirmed once, execution', calls)
    } finally {
      f.close()
    }
  }
} finally {
  writeFileSync(
    'contract-results.json',
    JSON.stringify({ sha256, data: '【模拟】固定 SQLite 草稿，模型桩与实际 HTTP', rows }, null, 2),
  )
}
