import { fixture, mock, node, meta, decision } from '../fixture.mjs'
import { mkdirSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
const results = []
for (const kind of ['user', 'decision'])
  for (const explicit of [false, true]) {
    const ai = node('反馈稿', [], '反馈')
    const human = node('本人处理', [1], '反馈', kind === 'user' ? [] : ['甲', '乙'])
    if (explicit) {
      ai.purpose = 'deliverable'
      human.purpose = 'none'
    }
    const model = mock([ai, human])
    let schemaRequired = false
    const f = await fixture(async (prompt, schema, ...args) => {
      if (schema.properties.nodes)
        schemaRequired = schema.properties.nodes.items.required.includes('purpose')
      return model(prompt, schema, ...args)
    })
    try {
      const d = await f.ui.plan('【模拟】反馈后本人处理', meta())
      await f.ui.confirm(d, meta())
      const p = await f.wait((p) => ['waiting_user', 'waiting_human'].includes(p.nodes[1].phase))
      if (kind === 'user')
        await f.ui.done(
          p.id,
          {
            actor: 'user',
            command: { type: 'done', nodeId: 'n2', version: 1, note: '【模拟】核对' },
          },
          meta(p.revision),
        )
      else await f.ui.decide(p.id, decision(p.cards[0], true, '甲'), meta(p.revision))
      const after = await f.read()
      assert(schemaRequired)
      const observed = after.cards[0]?.targets ?? []
      results.push({
        source: f.ui.source,
        kind,
        explicit,
        schemaRequired,
        stage: after.stage,
        observed,
        originalExpected: ['n1'],
        draft: d,
        after,
      })
      console.log(
        kind,
        explicit ? 'deliverable' : 'omitted',
        after.stage,
        observed,
        'original assertion',
        observed[0] === 'n1' ? 'PASS' : 'FAIL',
      )
    } finally {
      f.close()
    }
  }
mkdirSync('evidence/legacy', { recursive: true })
writeFileSync('evidence/legacy/feedback.json', JSON.stringify(results, null, 2))
for (const result of results.filter((x) => x.explicit))
  assert.deepEqual(result.observed, result.originalExpected)
for (const result of results.filter((x) => !x.explicit))
  assert.deepEqual(result.observed, result.originalExpected)
