import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fixture, meta } from './fixture.mjs'
import { parseResearchMaterial } from '../../../dist/connect/app/adapters/planner/planner.js'
import { graph } from '../../../dist/connect/app/daemon/boundary.js'
import { verifyCitations } from '../../../dist/connect/app/daemon/research.js'

const sha = (data) => createHash('sha256').update(data).digest('hex')
const raw = readFileSync(process.argv[2])
const baseline = process.argv.includes('--core2')
assert.equal(sha(raw), '418a8cc30f7bd3761913cfa44499f0c5db7bfc974235d958a7fa7e463893a767')
const rows = []
try {
  for (const pair of JSON.parse(raw)) {
    const { draft, artifact } = pair
    assert.deepEqual(graph(draft), pair.toProgress)
    assert.equal(sha(artifact.text), artifact.sha256)
    assert.equal(sha(JSON.stringify({ text: artifact.text })), pair.outputHash)
    const row = {
      name: pair.case,
      id: draft.id,
      negative: [],
      samples: [],
      judgments: 0,
      conclusions: 0,
      sourceCalls: 0,
    }
    rows.push(row)
    const research = pair.case !== 'ordinary'
    const material = research ? parseResearchMaterial(artifact.text) : undefined
    if (research) {
      const verified = verifyCitations(material, draft)
      assert.equal(verified.length, 4)
      assert(verified.every((e) => e.verified && e.appliesToPlan))
      row.verified = verified
      const faults = {
        unknownSource: (e) => {
          e.source = '未知'
        },
        missingQuote: (e) => {
          e.summary += '伪造'
        },
        wrongOption: (e) => {
          e.optionId = 'B'
        },
        wrongMetric: (e) => {
          e.metric = '到账天数'
        },
        wrongValue: (e) => {
          e.value = 1
        },
        wrongUnit: (e) => {
          e.unit = '天'
        },
        wrongDefinition: (e) => {
          e.definition = '含运费'
        },
        forged: (e) => {
          e.verified = e.appliesToPlan = true
          e.source = artifact.sha256
        },
      }
      for (const [field, mutate] of Object.entries(faults)) {
        const copy = structuredClone(material)
        mutate(copy.evidence[0])
        assert.throws(
          () => verifyCitations(parseResearchMaterial(JSON.stringify(copy)), draft),
          /MISSING_EVIDENCE/,
        )
        row.negative.push(field)
      }
      const changed = structuredClone(material)
      const edited = structuredClone(draft)
      const term = changed.evidence[2]
      term.definition = '每月税前费用'
      term.summary = term.summary.replace('每月含税费用', term.definition)
      const item = edited.materials.find((m) => m.id === term.source)
      item.content = item.content.replace('每月含税费用', term.definition)
      item.sha256 = sha(item.content)
      assert.throws(() => verifyCitations(changed, edited), /EVIDENCE_CONFLICT/)
      row.negative.push('conflictingDefinitions')
      const duplicate = structuredClone(draft)
      duplicate.materials.push({ ...duplicate.materials[0] })
      assert.throws(() => verifyCitations(material, duplicate), /MISSING_EVIDENCE/)
      row.negative.push('ambiguousSource')
      const ref = structuredClone(material)
      ref.evidence[0].source = draft.materials[0].sha256
      assert(verifyCitations(ref, draft)[0].verified)
    }
    const wait = Promise.withResolvers()
    const model = async (_prompt, schema) => {
      let value
      if (schema.properties.evidenceComparable) {
        row.judgments++
        await wait.promise
        value = {
          evidenceComparable: true,
          missingEvidence: [],
          conflicts: [],
          usedHardConstraints: [],
          usedPreferences: [],
          excludedOptions: [],
          preferenceComparisons: material.priorities.map(({ id }) => ({
            priorityId: id,
            topOptionId: 'A',
            ranking: ['A', 'B'],
            reason: '费用更低且更快',
          })),
          recommendedOptionId: 'A',
          conditionalConclusion: '',
          basis: {
            summary: '工具A两项都占优',
            columns: ['工具'],
            rows: [['工具A'], ['工具B']],
            sourceIds: material.evidence.map((e) => e.id),
          },
          tradeoffQuestion: {
            prompt: '请本人选择工具',
            recommendation: '工具A',
            hint: '本次选择',
            options: material.options.map((o) => ({ ...o, tradeoff: o.label })),
          },
          withdrawalReason: '',
          nodeAssessments: [],
        }
      } else if (schema.properties.evidence || (!research && !row.sourceCalls)) {
        row.sourceCalls++
        value = material ?? { text: artifact.text }
      } else {
        row.conclusions++
        const active = JSON.parse(_prompt.split('\n').at(-1)).researchDecisions?.[0]
        value = {
          text: active
            ? ['【模拟】工具A月费100元，每月开支较低。', ...active.requiredLines].join('\n')
            : '【模拟】建议',
        }
      }
      return { model: 'mock-research', session: null, usage: null, cost: null, value }
    }
    let f = await fixture(model)
    try {
      const key = randomUUID()
      f.service.planning.open(key)
      const db = new DatabaseSync(join(f.dir, 'planner-' + key + '.db'))
      db.prepare('INSERT INTO draft(singleton,body) VALUES(1,?)').run(JSON.stringify(draft))
      db.close()
      f.service.store.save(draft, key)
      const observe = async () => {
        const view = await f.read()
        const core = f.service.store.progress.show(draft.id)
        row.samples.push({
          revision: view.revision,
          phase: core.nodes[1].phase,
          projectedSources: core.nodes[1].researchEvidenceNodeIds ?? [],
          coreCards: core.cards.filter((c) => c.kind === 'decision').length,
          visibleCards: view.cards.filter((c) => c.kind === 'decision').length,
          todos: view.inbox.decisions.length,
          blocker: view.nodes[1].blocker,
          issue: view.nodes[1].researchError,
          origin: view.nodes[1].decisionRecord?.actor,
          outcome: view.nodes[1].decisionRecord?.outcome,
        })
        return view
      }
      const m = meta()
      const approval = await f.ui.confirm(draft, m)
      await f.wait((p) => p.nodes[0].phase === 'done')
      const early = await observe()
      assert.equal(early.nodes[0].outputs[0].artifacts[0].sha256, artifact.sha256)
      wait.resolve()
      for (
        let i = 0;
        i < 80 &&
        row.judgments &&
        !f.service.store.progress.events(draft.id).some((e) => e.command.type === 'updateEvidence');
        i++
      )
        await delay(10)
      await delay(35)
      await observe()
      row.events = f.service.store.progress.events(draft.id)
      f.close()
      f = await fixture(model, undefined, f.dir)
      assert.deepEqual(await f.ui.confirm(draft, m), approval)
      await delay(25)
      await observe()
      console.log(
        row.name,
        JSON.stringify({ samples: row.samples, judgments: row.judgments, conclusions: row.conclusions }),
      )
      assert.equal(row.sourceCalls, 1)
      if (!research) {
        assert.equal(row.judgments, 0)
        assert(row.samples.every((p) => p.visibleCards === 1))
      } else {
        assert.equal(row.samples[0].visibleCards, 0)
        if (baseline) {
          assert.equal(row.samples[0].coreCards, 1)
          assert.deepEqual(row.samples[0].projectedSources, [])
          assert.equal(row.judgments, 0)
          assert.equal(row.conclusions, 0)
        } else {
          assert.equal(row.samples[0].phase, 'waiting_external')
          assert.equal(row.samples[0].coreCards, 0)
          assert.equal(row.judgments, 1)
          assert.equal(
            row.events.filter((e) => e.command.type === 'updateEvidence' && e.actor === 'system').length,
            1,
          )
          if (pair.case === 'research') {
            assert(row.samples.every((s) => !s.visibleCards && !s.todos))
            assert.equal(row.samples.at(-1).outcome, 'auto_resolved')
            assert.equal(row.samples.at(-1).origin, 'system')
            assert.equal(row.conclusions, 1)
          } else {
            assert.equal(row.samples.at(-1).visibleCards, 1)
            assert.equal(row.conclusions, 0)
          }
        }
      }
    } finally {
      wait.resolve()
      f.close()
    }
  }
} finally {
  writeFileSync(
    'research-results.json',
    JSON.stringify(
      { source: sha(raw), data: '【模拟】固定规划样例和模型响应，真实 SQLite、宿主与 HTTP', rows },
      null,
      2,
    ),
  )
}
