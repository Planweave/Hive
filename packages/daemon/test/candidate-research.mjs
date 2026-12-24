import {
  caseData,
  startCase,
  logView,
  waitUntil,
  save,
  snapshot,
  chosen,
  chooseRequest,
  finalSign,
  pause,
  signedReady,
} from './candidate-fixture.mjs'
import { fixture, meta, decision, sign, retryMeta } from './fixture.mjs'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'

const cases = {
  'q01-live': { live: true },
  'q02-live': { live: true, different: true },
  'q03-live': { live: true, different: true, hard: true },
  'q09-live': { live: true, personal: true },
  'q01-agree': {},
  'q02-diverge': { different: true },
  'q03-only-b': { different: true, hard: true },
  'q03-edit': { different: true, hard: true, revision: true },
  'q03-no-match': { hard: true },
  'q03-old-response': { hard: true, different: true, oldResponse: true },
  'q04-no-original': { fault: 'source' },
  'q04-conflict': { fault: 'conflict' },
  'q04-unit': { fault: 'unit' },
  'q04-empty': { fault: 'empty' },
  'q06-material-first': { different: true, parallel: true },
  'q07-reply-first': { different: true, parallel: true },
  'q09-personal': { personal: true },
  'q09-ordinary': { ordinary: true },
}
const picked = process.argv.slice(2)
for (const [name, opt] of Object.entries(cases)) {
  if (picked.length ? !picked.includes(name) : opt.live || opt.oldResponse) continue
  const gate = pause(),
    shared = pause()
  const data = caseData(name, { ...opt, judgeGate: gate, sharedGate: shared })
  const { row, model } = data
  let f
  try {
    f = await startCase(data)
    const timeout = opt.live ? 220000 : 4500
    logView(row, await f.read(), '确认后')
    const early = await waitUntil(async () => {
      const p = await f.read()
      if (p.nodes.some((n) => n.phase === 'failed'))
        throw Error(JSON.stringify(p.nodes.map((n) => [n.phase, n.feedback])))
      if (opt.fault) return p.nodes.some((n) => n.researchError) && p
      if (opt.ordinary) return chosen(p) && p
      return (row.judgeInputs.length || chosen(p) || p.nodes.some((n) => n.researchError)) && p
    }, timeout)
    logView(row, early, '评估返回前')
    if (!opt.ordinary) assert(!chosen(early))
    if (opt.fault) {
      assert.equal(row.judgeInputs.length, 0)
      assert.equal(early.nodes.at(-1).runs.length, 0)
      assert.equal(
        early.nodes[1].researchError,
        opt.fault === 'unit' || opt.fault === 'conflict' ? 'EVIDENCE_CONFLICT' : 'MISSING_EVIDENCE',
      )
      await delay(100)
      assert.equal((await f.read()).revision, early.revision)
    } else {
      if (name === 'q06-material-first') {
        shared.resolve()
        const p = await f.wait((x) => x.nodes[2].phase === 'done')
        logView(row, p, '共用先完成')
        assert.equal(p.nodes.at(-1).runs.length, 0)
      }
      gate.resolve()
      const current = await waitUntil(async () => {
        const p = await f.read()
        if (p.nodes.some((n) => n.phase === 'failed')) throw Error('执行失败')
        return (chosen(p) || p.nodes[1].decisionRecord || p.nodes[1].researchError) && p
      }, timeout)
      logView(row, current, '首评后')
      if (opt.ordinary) {
        assert(chosen(current))
        assert.equal(row.judgeInputs.length, 0)
        const initialEvents = f.service.store.progress.events(current.id)
        assert.throws(
          () =>
            f.service.updateEvidence(current.id, 'n1', {
              questionVersion: 1,
              evidenceVersion: 'fake',
              scope: 'plan',
              prompt: '【模拟】不得擅转',
              options: [
                { id: 'A', label: '室内', note: '室内' },
                { id: 'B', label: '室外', note: '室外' },
              ],
              basis: { summary: '【模拟】用例', columns: ['选项'], rows: [['室内'], ['室外']], sources: [] },
            }),
          /BAD_DECISION/,
        )
        assert.deepEqual(f.service.store.progress.events(current.id), initialEvents)
      } else {
        assert.equal(row.judgeInputs.length, 1)
        const input = row.judgeInputs[0]
        assert(input.evidence.length >= 4 && input.evidence.every((e) => e.verified && e.appliesToPlan))
        assert.equal(input.requireUserDecision, !!opt.personal)
        if (opt.hard) {
          const plan = f.service.store.progress.events(current.id)[0].command.plan
          row.constraintFlow = {
            draft: row.draft.hardConstraints ?? null,
            plan: plan.hardConstraints ?? null,
            view: current.hardConstraints ?? null,
            judge: input.hardConstraints,
          }
          const constraint = row.draft.hardConstraints?.find((c) => c.field === '到账天数')
          assert(
            constraint && constraint.value === 0 && constraint.label.includes('必须当天到账'),
            'Q03_CONFIRMED_CONSTRAINT_MISSING',
          )
          assert.deepEqual(current.hardConstraints, row.draft.hardConstraints)
          assert.deepEqual(plan.hardConstraints, row.draft.hardConstraints)
          assert.equal(
            input.hardConstraints.find((c) => c.id === constraint.id)?.description,
            JSON.stringify(constraint),
          )
        }
      }
      if (opt.hard && !opt.different) {
        assert(!chosen(current))
        assert.equal(current.nodes[1].phase, 'waiting_external')
        assert(current.nodes[1].decision?.basis.gap)
        assert.equal(current.nodes.at(-1).runs.length, 0)
      } else {
        if (opt.ordinary || opt.personal || (opt.different && !opt.hard)) {
          assert.equal(current.cards.filter((c) => c.kind === 'decision').length, 1)
          assert.equal(current.nodes.at(-1).runs.length, 0)
          const args = chooseRequest(current)
          row.requests.push(['decide', ...args])
          const receipt = await f.ui.decide(...args)
          assert.deepEqual(await f.ui.decide(...args), receipt)
          const answered = logView(row, await f.read(), '本人已选')
          if (!opt.ordinary) assert.equal(answered.nodes[1].decisionRecord.actor, 'user')
          if (name === 'q07-reply-first') {
            assert.equal(answered.nodes[2].phase, 'running')
            assert.equal(answered.nodes.at(-1).runs.length, 0)
            shared.resolve()
          }
        } else {
          assert(!chosen(current))
          assert.equal(current.nodes[1].decisionRecord.actor, 'system')
          assert.equal(current.nodes[1].decisionRecord.outcome, 'auto_resolved')
          assert.equal(current.nodes[1].decisionRecord.selectedOptionId, opt.hard ? 'B' : 'A')
          assert(current.nodes[1].decisionRecord.basis.sources.length)
          assert.equal(current.withdrawals?.length ?? 0, 0)
        }
        const done = await finalSign(f, row)
        assert.equal(done.nodes.at(-1).runs.length, 1)
        assert(done.nodes.filter((n) => n.kind === 'ai').every((n) => n.runs.length === 1))
      }
    }
    const count = row.modelCalls.length
    const before = await f.read()
    f.close()
    f = await fixture(model, row.source, f.dir)
    const reopened = logView(row, await f.read(), '重启后')
    assert.equal(reopened.revision, before.revision)
    assert.equal(row.modelCalls.length, count)
    row.finishedAt = new Date().toISOString()
    console.log(
      'PASS',
      name,
      row.samples.map((x) => [x.label, x.questions, x.conclusion]),
    )
  } catch (error) {
    row.error = error.message
    console.error('FAIL', name, error.message.slice(0, 200))
    process.exitCode = 1
  } finally {
    gate.resolve()
    shared.resolve()
    if (f) {
      await snapshot(f, row)
      f.close()
    }
    save(name, row)
  }
}
