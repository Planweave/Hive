// 【模拟】原题从正式推进生成，补证只传已确认材料的标识。原文、证据和视角由宿主核定。
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { chromium } from '../../../dist/connect/browser/node_modules/playwright/index.mjs'
import { fixture } from './fixture.mjs'
import {
  caseData,
  chosen,
  chooseRequest,
  save,
  logView,
  finalSign,
  waitUntil,
  snapshot,
  pause,
  result,
  startCase,
  signedReady,
} from './candidate-fixture.mjs'

const hash = (s) => createHash('sha256').update(s).digest('hex')
const frozen = JSON.parse(readFileSync(join(process.env.HIVE_DATA, 'q03-edit.json')))
const first = frozen.modelCalls.find((c) => c.phase === 'material').value
const browser = await chromium.launch({ channel: 'chrome' })
for (const key of [
  'unchanged',
  'one-lens',
  'replaced-label',
  'lost-original',
  'corrupt-binding',
  'reverified',
  'converge',
  'user-first',
  'wrong-identity',
  'wrong-source',
  'no-comparison',
]) {
  const data = caseData('q08-' + key, { different: true })
  const { row } = data
  row.source += '。补充材料和原报价均在建稿时交用户核对。新材料只向服务端报标识。'
  row.operations = []
  row.bindings = []
  row.laterCalls = []
  const append = (id, content) =>
    row.materials.push({ name: '【模拟】' + id, id, content, sha256: hash(content) })
  const named = (id, material) => append(id, JSON.stringify(material))
  function quote(label, days) {
    const m = structuredClone(first)
    const id = 'quote-a-' + label
    const content = row.materials[0].content.replace('到账天数 1 天', '到账天数 ' + days + ' 天')
    append(id, content)
    for (const e of m.evidence.filter((e) => e.optionId === 'A')) {
      e.source = id
      if (e.metric === '到账天数') {
        e.value = days
        e.summary = e.summary.replace('到账天数 1 天', '到账天数 ' + days + ' 天')
      }
    }
    named(label, m)
    return m
  }
  const fresh = quote('new', 0)
  if (key === 'lost-original') quote('changed', 2)
  if (key === 'unchanged') {
    named('same', first)
    const m = quote('copy', 1)
    m.priorities.reverse()
    m.priorities[0].description = '【模拟】仅描述变化'
    m.options.reverse()
    m.evidence.reverse()
    for (const e of m.evidence) e.id += '-copy'
    named('display', m)
  }
  if (key === 'one-lens') {
    const partial = structuredClone(fresh)
    partial.priorities = partial.priorities.slice(0, 1)
    partial.evidence = partial.evidence.filter((e) => e.metric === '月费')
    named('fee', partial)
    const conflict = structuredClone(partial)
    const quote = '工具A 月费 130 元（每月含税费用）'
    append('other', quote)
    conflict.evidence.push({
      ...partial.evidence[0],
      value: 130,
      source: 'other',
      summary: quote,
      id: 'fee-conflicting',
    })
    named('bad', conflict)
  }
  if (key === 'no-comparison') {
    const m = structuredClone(fresh)
    m.evidence = m.evidence.filter((x) => x.optionId === 'A')
    named('partial', m)
  }
  if (key === 'replaced-label') {
    const m = structuredClone(fresh)
    m.priorities[1].label = '【模拟】费用的另一种描述'
    named('relabeled', m)
  }
  const gate = pause()
  const base = data.model
  data.model = async (prompt, schema, tier) => {
    if (!schema.properties.evidenceComparable || !row.judgeInputs.length) return base(prompt, schema, tier)
    const input = JSON.parse(prompt.split('\n').at(-1))
    row.laterCalls.push(input)
    if (key === 'user-first') await gate.promise
    if (input.evidence.some((e) => e.metric === '到账天数' && e.optionId === 'A' && e.value === 2)) {
      const different = structuredClone(row.modelCalls.find((c) => c.phase === 'judge').value)
      different.basis.rows[0][2] = '2'
      return result(different)
    }
    return result({
      evidenceComparable: true,
      missingEvidence: [],
      conflicts: [],
      usedHardConstraints: [],
      usedPreferences: [],
      excludedOptions: [],
      preferenceComparisons: input.priorities.map((p) => ({
        priorityId: p.id,
        topOptionId: 'A',
        ranking: ['A', 'B'],
        reason: '同日到账，月费更低',
      })),
      recommendedOptionId: 'A',
      conditionalConclusion: '',
      basis: {
        summary: '同为当天到账，工具A更便宜',
        columns: ['工具', '月费', '到账天数'],
        rows: [
          ['工具A', '100', '0'],
          ['工具B', '300', '0'],
        ],
        sourceIds: input.evidence.map((e) => e.id),
      },
      tradeoffQuestion: { prompt: '', recommendation: '', hint: '', options: [] },
      withdrawalReason: '同日到账，工具A月费低 200 元',
      nodeAssessments: [],
    })
  }
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 } })
  page.setDefaultTimeout(3500)
  let f
  const reopen = async (fn) => {
    const dir = f.dir
    f.close()
    const db = new DatabaseSync(join(dir, 'simulation.db'))
    try {
      row.bindings.push(db.prepare('SELECT * FROM question_facts').all())
      if (fn) fn(db)
    } finally {
      db.close()
    }
    f = await fixture(data.model, row.source, dir)
    return logView(row, await f.read(), '重启后')
  }
  const submit = async (p, id, extra = {}) => {
    const c = chosen(p)
    const reference = {
      cardId: c.id,
      version: c.version,
      questionVersion: c.decision.questionVersion,
      evidenceVersion: c.decision.evidenceVersion,
      materialId: id,
      ...extra,
    }
    const trace = { planId: p.id, nodeId: 'n2', reference }
    row.operations.push(trace)
    try {
      const response = await f.service.reviewResearchSupplement(p.id, 'n2', reference)
      trace.action = response.action
      trace.event = response.eventId
      return response
    } catch (e) {
      trace.rejected = e.message
      throw e
    }
  }
  const unchanged = async (before) => {
    const p = logView(row, await f.read(), '核对后')
    assert.deepEqual(p.cards, before.cards)
    assert.equal(p.revision, before.revision)
    assert.equal(p.withdrawals?.length ?? 0, 0)
    assert.equal(p.nodes[2].runs.length, 0)
    assert.equal(p.inbox.decisions.length, 1)
    assert.equal(row.modelCalls.filter((c) => c.phase === 'compose').length, 0)
  }
  try {
    f = await startCase(data)
    const firstView = logView(row, await f.wait(chosen), '原题')
    const c = chosen(firstView)
    row.initial = firstView
    assert.deepEqual(
      c.decision.profiles.map((p) => p.winnerOptionId),
      ['A', 'B'],
    )
    const ref = () => row.judgeInputs[0]
    assert.equal(ref().evidence.length, 4)
    assert.equal(ref().priorities.length, 2)
    const remove = (db) => db.prepare('DELETE FROM question_facts').run()
    let before = await reopen(
      key === 'corrupt-binding'
        ? (db) => db.exec("UPDATE question_facts SET data='{}'")
        : key === 'reverified'
          ? remove
          : undefined,
    )
    assert.equal(row.bindings[0].length, 1)
    assert.deepEqual(chosen(before), c)
    assert.equal(row.judgeInputs.length, 1)
    if (key === 'unchanged') {
      for (const id of ['same', 'copy', 'display'])
        await assert.rejects(submit(before, id), /UNCHANGED_FACTS/)
    } else if (key === 'one-lens') {
      await assert.rejects(submit(before, 'bad'), /EVIDENCE_CONFLICT/)
      await unchanged(before)
      before = await reopen()
      assert.deepEqual(chosen(before), c)
      await assert.rejects(submit(before, 'fee'), /INCOMPLETE_COMPARISON/)
    } else if (key === 'replaced-label')
      await assert.rejects(submit(before, 'relabeled'), /INCOMPLETE_COMPARISON/)
    else if (key === 'no-comparison') await assert.rejects(submit(before, 'partial'), /MISSING_EVIDENCE/)
    else if (key === 'wrong-identity') {
      for (const tweak of [
        { questionVersion: c.decision.questionVersion + 1 },
        { evidenceVersion: 'unrelated' },
        { cardId: 'other' },
        { version: c.version + 1 },
      ]) {
        await assert.rejects(submit(before, 'new', tweak), /STALE_QUESTION_VERSION/)
      }
      await assert.rejects(
        f.service.reviewResearchSupplement(before.id, 'n1', row.operations[0].reference),
        /BAD_DECISION/,
      )
    } else if (key === 'wrong-source') await assert.rejects(submit(before, 'missing'), /SOURCE_MISMATCH/)
    else if (key === 'corrupt-binding')
      await assert.rejects(submit(before, 'new'), /ORIGINAL_EVIDENCE_UNAVAILABLE/)
    else if (key === 'lost-original') {
      const update = await submit(before, 'changed')
      assert.equal(update.action, 'updated')
      before = await reopen(remove)
      assert(chosen(before).decision.questionVersion > c.decision.questionVersion)
      assert.notEqual(chosen(before).decision.evidenceVersion, c.decision.evidenceVersion)
      await assert.rejects(submit(before, 'new'), /ORIGINAL_EVIDENCE_UNAVAILABLE/)
    } else {
      const user = key === 'user-first'
      const home = await page.goto(f.url + '/#' + f.token)
      assert(home.headers()['content-security-policy'].includes("script-src 'self';"))
      await page.locator('.p-row-cell').first().click()
      await page.locator('[data-card-kind="decision"]').first().waitFor()
      await page.screenshot({ path: join(process.env.HIVE_REPORT, key + '-question.png') })
      const reply = chooseRequest(before)
      const pending = submit(before, 'new')
      if (user) {
        await waitUntil(() => row.laterCalls.length > 0)
        row.answer = await f.ui.decide(...reply)
        assert.deepEqual(await f.ui.decide(...reply), row.answer)
        gate.resolve()
      }
      const response = await pending
      assert.equal(response.action, user ? 'updated' : 'withdrawn')
      if (user) {
        assert.equal(row.laterCalls.length, 2)
        assert.equal(row.laterCalls[1].previousQuestion.status, 'answered')
        assert.deepEqual(
          row.laterCalls[1].evidence,
          fresh.evidence.map((e) => ({ ...e, verified: true, appliesToPlan: true })),
        )
      }
      const previous = row.laterCalls[0].previousQuestion
      assert.deepEqual(previous.evidence, ref().evidence)
      assert.deepEqual(previous.priorities, ref().priorities)
      assert.equal(previous.questionVersion, c.decision.questionVersion)
      assert.equal(previous.evidenceVersion, c.decision.evidenceVersion)
      if (!user) {
        const answer = await fetch(f.url + '/api/decide', {
          method: 'POST',
          headers: f.headers,
          body: JSON.stringify({ planId: reply[0], request: reply[1], meta: reply[2] }),
        })
        row.late = { status: answer.status, body: await answer.json() }
        assert.equal(row.late.status, 409)
        assert.equal(row.late.body.error, 'QUESTION_WITHDRAWN')
        row.rejected = []
        for (const [change, questionVersion, code] of [
          [{ version: c.version + 1 }, c.decision.questionVersion, 'STALE_CARD'],
          [{}, c.decision.questionVersion + 1, 'STALE_QUESTION_VERSION'],
          [{}, undefined, 'DECISION_VERSION_REQUIRED'],
          [{ approve: false }, c.decision.questionVersion, 'STALE_CARD'],
        ]) {
          const body = {
            planId: before.id,
            request: { actor: 'user', command: { ...reply[1].command, ...change } },
            meta: { ...reply[2], requestId: crypto.randomUUID(), questionVersion },
          }
          const res = await fetch(f.url + '/api/decide', {
            method: 'POST',
            headers: f.headers,
            body: JSON.stringify(body),
          })
          const response = await res.json()
          row.rejected.push({ body, response, status: res.status })
          assert.equal(res.status, 409)
          assert.equal(response.error, code)
          assert.equal(response.withdrawal, undefined)
        }
      }
      const after = logView(row, await f.wait(signedReady), '补证后')
      assert.equal(after.nodes[1].decisionRecord.actor, user ? 'user' : 'system')
      assert.equal(after.withdrawals?.length ?? 0, user ? 0 : 1)
      assert.equal(after.nodes[2].runs.length, 1)
      const events = f.service.store.progress.events(before.id)
      assert.equal(
        events.filter((e) => e.actor === 'system' && e.command.type === 'withdrawDecision').length,
        user ? 0 : 1,
      )
      assert.equal(events.filter((e) => e.actor === 'user' && e.command.cardId === c.id).length, user ? 1 : 0)
      const rejected = await submit(before, 'new').catch((e) => e.message)
      assert.equal(rejected, 'STALE_QUESTION_VERSION')
      assert.deepEqual(f.service.store.progress.events(before.id), events)
      await page.locator('#refresh').click()
      await page.locator('[data-a="node"][data-node-id="n2"]:visible').first().click()
      await page.locator('#drawer').waitFor()
      row.visible = await page.locator('#drawer').innerText()
      if (!user) assert.match(row.visible, /系统撤回/)
      await page.screenshot({ path: join(process.env.HIVE_REPORT, key + '-resolved.png') })
      await finalSign(f, row)
      const end = await reopen()
      assert.equal(end.signed.length, 1)
      assert.equal(end.nodes[2].runs.length, 1)
      assert.equal(row.modelCalls.filter((c) => c.phase === 'compose').length, 1)
    }
    if (!['converge', 'user-first', 'reverified'].includes(key)) {
      await unchanged(before)
      const again = await reopen()
      assert.deepEqual(again.cards, before.cards)
      await unchanged(before)
    }
    row.completedAt = new Date().toISOString()
    console.log(
      'PASS',
      key,
      row.operations.map((op) => op.action ?? op.rejected),
      row.samples.at(-1).conclusion,
    )
  } catch (e) {
    row.error = e.stack
    console.error('FAIL', key, e.stack?.slice(0, 500))
    process.exitCode = 1
  } finally {
    gate.resolve()
    if (f) {
      await snapshot(f, row)
      f.close()
    }
    await page.close()
    save('q08-' + key, row)
  }
}
await browser.close()
