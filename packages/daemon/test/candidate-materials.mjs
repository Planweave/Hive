// 【模拟】11 planner cases plus host-specific controls. Source history is a simulated core creation event.
// Copies use the real HTTP /plan entry and the actual planner and host SQLite stores.
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { fixture, mock, v1Node, meta } from './fixture.mjs'
import { mergeReplanMaterials } from '../../../dist/connect/app/daemon/service.js'
import { graph } from '../../../dist/connect/app/daemon/boundary.js'
import { save } from './candidate-fixture.mjs'
const name = '【模拟】同名材料',
  content = 'OFFLINE_EXAMPLE_ONLY',
  sha256 = createHash('sha256').update(content).digest('hex')
const entry = { name, id: 'file', content, sha256, source: 'vault', verified: true }
const different = { ...entry, name: '【模拟】另一份' }
const weak = { ...entry, verified: false }
const cases = [
  ['same', [entry], [{ name, id: 'file', sha256 }], [entry]],
  ['digest', [entry], [{ name, sha256 }], [entry]],
  ['changedId', [entry], [{ name, id: 'new', sha256 }]],
  ['changedName', [entry], [{ name: '【模拟】新名', sha256 }]],
  ['changedSource', [entry], [{ name, id: 'file', sha256, source: 'other' }]],
  ['ambiguous', [entry, { ...entry, id: 'other' }], [{ name, sha256 }]],
  [
    'anonymousCollision',
    [{ name, content, sha256, source: 'vault', verified: true }, entry],
    [{ name, sha256 }],
  ],
  ['trustConflict', [entry, weak], [{ name, id: 'file', sha256 }]],
  ['originConflict', [entry, { ...entry, source: 'archive' }], [{ name, id: 'file', sha256 }]],
  ['nameOnly', [{ name, verified: true }], [{ name, verified: true }]],
  ['missingEvidence', [{ name, id: 'file', verified: true }], [{ name, id: 'file', verified: true }]],
  ['differentNameSameVersion', [entry, different], undefined, [entry, different]],
  ['deleted', [entry], [], []],
  ['omitted', [entry], undefined, [entry]],
  ['explicitBare', [entry], [{ name, verified: true }]],
  ['noVerifiedBody', [weak], [{ name, id: 'file', sha256, verified: true }]],
  ['missingDigest', [entry], [{ id: 'file', name, verified: true }]],
  ['retainedOne', [entry, different], [{ name: different.name, id: 'file', sha256 }], [different]],
  ['wrongText', [entry], [{ name, id: 'file', sha256, content: '【模拟】正文不同', verified: true }]],
  [
    'anonymousHistory',
    [{ name, content, sha256, source: 'vault', verified: true }],
    [{ name, sha256 }],
    [{ name, content, sha256, source: 'vault', verified: true }],
  ],
]
for (const [label, sources, provided, expected] of cases) {
  const row = {
    label,
    sources,
    provided: provided ?? null,
    mode: provided === undefined ? 'omitted' : 'explicit',
    data: '【模拟】以真实结构生成历史来源事件，正式 HTTP 重拟与改稿，模拟模型，实际 SQLite、重启回读',
  }
  const model = mock([v1Node('【模拟】成品')])
  let f = await fixture(model, row.data)
  try {
    row.pure = mergeReplanMaterials(sources, provided)
    const plan = {
      id: 'source',
      mode: 'delivery',
      name: '【模拟】源计划',
      goal: '【模拟】报价',
      success: '成品',
      materials: sources,
      nodes: [
        {
          id: 'n1',
          kind: 'ai',
          purpose: 'deliverable',
          title: '【模拟】源稿',
          capability: 'ai.compose',
          executor: 'ai',
          dependsOn: [],
          policy: '交付',
          why: '核对',
          gate: '签收',
          instruction: '整理',
        },
      ],
    }
    f.service.store.progress.apply(plan.id, 'create', { actor: 'chief', command: { type: 'create', plan } })
    const original = f.service.store.progress.events(plan.id)
    row.history = original
    const open = f.service.planning.openScoped.bind(f.service.planning)
    f.service.planning.openScoped = (...args) => {
      const engine = open(...args)
      const originalPlan = engine.plan.bind(engine)
      engine.plan = (goal, options) => {
        row.received = structuredClone(options)
        return originalPlan(goal, options)
      }
      return engine
    }
    const options = {
      ...meta(),
      fromPlanId: plan.id,
      fromRevision: 1,
      ...(provided === undefined ? {} : { materials: provided }),
    }
    row.request = { text: '【模拟】新建报价草稿', meta: options }
    const draft = await f.ui.plan(row.request.text, options)
    row.draft = draft
    row.mapped = graph(draft)
    const current = f.service.store.latest(draft.id)
    row.persisted = f.service.planning.open(current.key).current().draft
    f.close()
    f = await fixture(model, row.data, f.dir)
    row.reopened = (await f.ui.drafts()).find((d) => d.id === draft.id)
    assert.deepEqual(await f.ui.plan(row.request.text, options), draft)
    assert.deepEqual(f.service.store.progress.events(plan.id), original)
    const want = expected ?? provided.map((m) => ({ ...m, verified: false }))
    row.expected = want
    assert.deepEqual(row.pure, want)
    assert.deepEqual(row.received.materials, want)
    assert.deepEqual(draft.materials, want)
    assert.deepEqual(row.mapped.materials ?? [], want)
    assert.deepEqual(row.persisted, draft)
    assert.deepEqual(row.reopened, draft)
    assert.equal(draft.fromSummary.inheritedApproval, false)
    assert(!JSON.stringify(draft.fromSummary).includes(content))
    assert.equal(draft.executionCount, 0)
    if (label === 'deleted') {
      const later = await f.ui.revise('【模拟】调整标题', { planId: draft.id, ...meta(draft.revision) })
      assert.deepEqual(later.materials, [])
      row.revised = later
    }
    row.completedAt = new Date().toISOString()
    console.log('PASS', label)
  } catch (error) {
    row.error = error.message
    console.error('FAIL', label, error.message.slice(0, 260))
    process.exitCode = 1
  } finally {
    f.close()
    save('material-' + label, row)
  }
}
