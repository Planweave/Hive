// Supplement the real, source-bound question using an independently verified second quote.
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { chromium } from '../../../dist/connect/browser/node_modules/playwright/index.mjs'
import {
  parseResearchMaterial,
  evaluateResearch,
} from '../../../dist/connect/app/adapters/planner/planner.js'
import { verifyCitations } from '../../../dist/connect/app/daemon/research.js'
import { outcomeToDecisionSpec } from '../../../dist/connect/app/daemon/judgment-bridge.js'
import { fixture, meta } from './fixture.mjs'
import {
  caseData,
  startCase,
  logView,
  save,
  snapshot,
  chosen,
  chooseRequest,
  finalSign,
  pause,
  signedReady,
  result,
} from './candidate-fixture.mjs'

const hash = (s) => createHash('sha256').update(s).digest('hex')
const browser = await chromium.launch({ channel: 'chrome' })
try {
  for (const name of ['q08-supplement', 'q10-user-first']) {
    const userFirst = name === 'q10-user-first'
    const data = caseData(name, { different: true })
    const { row, model } = data
    row.source += '，新增报价经原文核对后由测试端调用系统推进方法，未自动采集'
    const revision = row.materials[0].content.replace('到账天数 1 天', '到账天数 0 天')
    row.materials.push({
      name: '【模拟】后续核实的报价A.txt',
      id: 'quote-A-supplement',
      content: revision,
      sha256: hash(revision),
    })
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    const q = (s) => page.locator(s).first()
    page.setDefaultTimeout(4000)
    let f
    try {
      f = await startCase(data)
      const before = logView(row, await f.wait(chosen), '首评有分歧')
      const card = chosen(before),
        reply = chooseRequest(before)
      const home = await page.goto(f.url + '/#' + f.token)
      assert(home.headers()['content-security-policy'].includes("script-src 'self';"))
      await q('.p-row-cell').click()
      await q('[data-card-kind="decision"]').waitFor()
      await page.screenshot({ path: join(process.env.HIVE_REPORT, name + '-before.png') })
      const material = parseResearchMaterial(before.nodes[0].outputs[0].artifacts[0].text)
      for (const e of material.evidence.filter((e) => e.optionId === 'A')) {
        e.source = 'quote-A-supplement'
        if (e.metric === '到账天数') {
          e.summary = e.summary.replace('到账天数 1 天', '到账天数 0 天')
          e.value = 0
        }
      }
      const verified = verifyCitations(material, row.draft)
      const fresh = {
        ...material,
        evidence: verified,
        planId: before.id,
        nodeId: 'n2',
        goal: before.goal,
        hardConstraints: [],
        knownPreferences: [],
        evidenceVersion: hash(JSON.stringify([row.approval.approved, verified])),
        previousQuestion: {
          questionVersion: card.decision.questionVersion,
          evidenceVersion: card.decision.evidenceVersion,
          prompt: card.decision.prompt,
          status: 'open',
        },
      }
      row.supplement = fresh
      const raw = {
        evidenceComparable: true,
        missingEvidence: [],
        conflicts: [],
        usedHardConstraints: [],
        usedPreferences: [],
        excludedOptions: [],
        preferenceComparisons: material.priorities.map((p) => ({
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
          sourceIds: verified.map((e) => e.id),
        },
        tradeoffQuestion: { prompt: '', recommendation: '', hint: '', options: [] },
        withdrawalReason: '同日到账，工具A月费低 200 元',
        nodeAssessments: [],
      }
      const outcome = await evaluateResearch(async () => result(raw), fresh)
      assert.equal(outcome.kind, 'withdraw_question')
      const spec = outcomeToDecisionSpec(fresh, outcome, before, 'n2')
      const params = {
        cardId: card.id,
        version: card.version,
        questionVersion: card.decision.questionVersion,
        expectedEvidenceVersion: card.decision.evidenceVersion,
        evidenceVersion: fresh.evidenceVersion,
        reason: raw.withdrawalReason,
        recommendation: '工具A',
        recommendedOptionId: 'A',
        basis: spec.basis,
        decision: spec,
      }
      row.requests.push(['withdrawDecision', params])
      if (f.service.reviewResearchSupplement) {
        // Retain this historical, externally assembled comparison as a negative control.
        // The verified supplement entry and both possible orders run in candidate-question.
        assert.throws(() => f.service.withdrawDecision(before.id, params), /UNVERIFIED_COMPARISON/)
        assert.throws(
          () => f.service.updateEvidence(before.id, 'n2', spec, raw.withdrawalReason),
          /UNVERIFIED_COMPARISON/,
        )
        assert.deepEqual((await f.read()).cards, before.cards)
        assert.equal((await f.read()).nodes[2].runs.length, 0)
        if (userFirst) {
          await f.ui.decide(...reply)
          assert.throws(() => f.service.withdrawDecision(before.id, params), /ALREADY_DECIDED/)
          const after = await f.wait(signedReady)
          assert.equal(after.nodes[1].decisionRecord.actor, 'user')
          assert.equal(after.nodes[2].runs.length, 1)
          await finalSign(f, row)
        }
        row.completedAt = new Date().toISOString()
        console.log('PASS', name, 'direct unverified writes rejected')
        continue
      }
      if (userFirst) {
        const receipt = await f.ui.decide(...reply)
        row.requests.push(['decide', ...reply, receipt])
        assert.throws(() => f.service.withdrawDecision(before.id, params), /ALREADY_DECIDED/)
        const latest = await f.wait(signedReady)
        f.service.updateEvidence(before.id, 'n2', spec, raw.withdrawalReason, {
          expectedRevision: latest.revision,
          expectedPhase: 'done',
          expectedQuestionVersion: card.decision.questionVersion,
          expectedEvidenceVersion: card.decision.evidenceVersion,
        })
      } else {
        f.service.withdrawDecision(before.id, params)
        const res = await fetch(f.url + '/api/decide', {
          method: 'POST',
          headers: f.headers,
          body: JSON.stringify({ planId: reply[0], request: reply[1], meta: reply[2] }),
        })
        row.late = { reply, status: res.status, body: await res.json() }
        assert.equal(res.status, 409)
        assert.equal(row.late.body.error, 'QUESTION_WITHDRAWN')
        row.rejected = []
        for (const [change, version, code] of [
          [{ version: card.version + 1 }, card.decision.questionVersion, 'STALE_CARD'],
          [{}, card.decision.questionVersion + 1, 'STALE_QUESTION_VERSION'],
          [{}, undefined, 'DECISION_VERSION_REQUIRED'],
          [{ approve: false }, card.decision.questionVersion, 'STALE_CARD'],
        ]) {
          const command = { ...reply[1].command, ...change }
          const body = {
            planId: before.id,
            request: { actor: 'user', command },
            meta: { ...reply[2], requestId: crypto.randomUUID(), questionVersion: version },
          }
          const bad = await fetch(f.url + '/api/decide', {
            method: 'POST',
            headers: f.headers,
            body: JSON.stringify(body),
          })
          const response = await bad.json()
          row.rejected.push({ body, status: bad.status, response })
          assert.equal(bad.status, 409)
          assert.equal(response.error, code)
          assert.equal(response.withdrawal, undefined)
        }
      }
      await delay(100)
      const after = logView(row, await f.read(), '补证后')
      const stale = { ...spec, evidenceVersion: card.decision.evidenceVersion }
      assert.throws(
        () =>
          f.service.updateEvidence(before.id, 'n2', stale, '迟到旧判断', {
            expectedRevision: before.revision,
            expectedQuestionVersion: card.decision.questionVersion,
            expectedEvidenceVersion: card.decision.evidenceVersion,
            expectedPhase: 'waiting_human',
          }),
        /STALE_REVISION/,
      )
      assert.equal((await f.read()).revision, after.revision)
      await q('#refresh').click()
      await delay(200)
      await q('[data-a="node"][data-node-id="n2"]').click()
      await q('#drawer').waitFor()
      row.visible = await q('#drawer').innerText()
      await page.screenshot({ path: join(process.env.HIVE_REPORT, name + '-after.png') })
      row.after = after
      if (!userFirst) assert.match(row.visible, /系统撤回/)
      f.close()
      f = await fixture(model, row.source, f.dir)
      await delay(120)
      const reopened = logView(row, await f.read(), '补证后重启')
      row.reopened = reopened
      assert.equal(row.modelCalls.filter((c) => c.phase === 'judge').length, 1)
      assert.equal(reopened.nodes[1].decisionRecord.actor, userFirst ? 'user' : 'system')
      assert.equal(reopened.nodes[1].decisionRecord.evidenceVersion, fresh.evidenceVersion)
      assert.equal(reopened.withdrawals?.length ?? 0, userFirst ? 0 : 1)
      assert.equal(reopened.nodes[2].runs.length, 1)
      assert(!chosen(reopened))
      await finalSign(f, row)
      row.completedAt = new Date().toISOString()
      console.log('PASS', name)
    } catch (error) {
      row.error = error.message
      console.error('FAIL', name, error.stack?.slice(0, 550))
      process.exitCode = 1
    } finally {
      if (f) {
        await snapshot(f, row)
        f.close()
      }
      save(name, row)
      await page.close()
    }
  }
} finally {
  await browser.close()
}
