import assert from 'node:assert/strict'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from '../../../dist/connect/browser/node_modules/playwright/index.mjs'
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
  correction,
} from './candidate-fixture.mjs'
import { fixture, meta, decision, sign, retryMeta } from './fixture.mjs'

const shot = (page, name) => page.screenshot({ path: join(process.env.HIVE_REPORT, name + '.png') })
const browser = await chromium.launch({ channel: 'chrome' })
const selected = process.argv.slice(2)
try {
  for (const name of ['q05-running', 'q10-interrupted', 'q02-browser', 'q09-browser']) {
    if (selected.length && !selected.includes(name)) continue
    const mid = name === 'q05-running',
      recovery = name === 'q10-interrupted'
    const hold = pause(),
      control = pause()
    const data = caseData(name, {
      different: name === 'q02-browser',
      personal: name === 'q09-browser',
      conclusionGate: hold,
      judgeGate: control,
    })
    const { row, model } = data
    row.chrome = browser.version()
    const page = await browser.newPage({ viewport: { width: 1440, height: 920 } })
    page.setDefaultTimeout(5500)
    const q = (s) => page.locator(s).first()
    let f
    const post = async (route, selector, expect = 200) => {
      const done = page.waitForResponse((r) => r.url() === f.url + '/api/' + route)
      await q(selector).click()
      const res = await done
      const entry = {
        route,
        request: res.request().postDataJSON(),
        response: await res.json(),
        status: res.status(),
      }
      row.requests.push(entry)
      assert.equal(entry.status, expect, JSON.stringify(entry.response))
      return entry
    }
    const navigate = async () => {
      const resp = await page.goto(f.url + '/#' + f.token)
      row.csp = resp.headers()['content-security-policy']
      assert(row.csp.includes("script-src 'self';"))
      await q('.p-row-cell[data-row-plan="' + row.draft.id + '"]').click()
      await q('[data-a="node"][data-node-id="n2"]').waitFor()
    }
    try {
      f = await startCase(data)
      await waitUntil(() => row.judgeInputs.length)
      const first = logView(row, await f.read(), '评估中')
      assert.equal(first.nodes[1].phase, 'waiting_external')
      await navigate()
      assert.equal(await page.locator('[data-card-kind="decision"]').count(), 0)
      await shot(page, name + '-01-evaluating')
      control.resolve()
      if (!mid && !recovery) {
        const presented = logView(row, await f.wait((p) => !!chosen(p)), '本人选择前')
        assert.equal(presented.nodes[2].runs.length, 0)
        assert.equal(presented.inbox.decisions.length, 1)
        await q('#refresh').click()
        await q('[data-card-kind="decision"]').click()
        await q('#drawer .choice').waitFor()
        await shot(page, name + '-02-prompt')
        await q('#drawer .choice').click()
        const answer = await post('decide', '#submitDecisionBtn')
        assert.equal(answer.request.meta.evidenceVersion, chosen(presented).decision.evidenceVersion)
      }
      const running = logView(row, await f.wait((p) => p.nodes[2].phase === 'running'), '真实执行中')
      assert.equal(running.nodes[2].runs.length, 1)
      if (mid || recovery) {
        assert.equal(running.nodes[1].decisionRecord.outcome, 'auto_resolved')
        assert.equal(running.nodes[1].decisionRecord.actor, 'system')
        if (recovery) {
          f.close()
          hold.resolve()
          f = await fixture(model, row.source, f.dir)
          const broken = logView(row, await f.read(), '中断后')
          assert(broken.needsReview)
          const args = correction(broken)
          row.requests.push(['correctDecision', ...args])
          await assert.rejects(f.ui.correctDecision(...args), /STALE_REVISION|REVIEW_REQUIRED/)
          assert.deepEqual((await f.read()).cards, broken.cards)
          assert.equal((await f.read()).nodes[2].runs.length, 1)
          await navigate()
          await q('[data-card-kind="recovery"]').click()
          await q('#drawer .rec-check').check()
          await shot(page, name + '-02-checked')
          const recoveryApproval = await post('decide', '#approveRecoveryBtn')
          assert.equal(
            recoveryApproval.request.meta.evidenceDigest,
            broken.cards[0].recoveryEvidence.evidenceDigest,
          )
          const done = logView(row, await f.wait(signedReady), '核对后完成')
          assert.equal(done.nodes[2].runs.length, 2)
          assert.equal(done.nodes[0].runs.length, 1)
          assert.equal(done.nodes[2].runs[0].reason, 'interrupted')
        } else {
          await q('#refresh').click()
          await q('[data-a="node"][data-node-id="n2"]').click()
          await q('#correctionNoteInput').fill('工具B')
          const rejected = await post('correctDecision', '#submitCorrectionBtn', 409)
          assert.equal(rejected.response.error, 'REVIEW_REQUIRED')
          await q('#correctionSection [role="alert"]').waitFor()
          row.retainedBefore = await q('#correctionNoteInput').inputValue()
          assert.equal(row.retainedBefore, '工具B')
          assert.equal((await f.read()).revision, running.revision)
          assert.equal(row.modelCalls.filter((c) => c.phase === 'compose').length, 1)
          await shot(page, name + '-02-rejected')
          hold.resolve()
        }
        const firstDraft = logView(row, await f.wait(signedReady), '纠正前旧稿')
        row.oldCard = firstDraft.cards.find((c) => c.kind === 'signoff')
        const old = sign(firstDraft)
        if (mid) {
          await q('#correctionSection [data-a="refresh"]').click()
          await q('#correctionNoteInput:enabled').waitFor()
          await delay(90)
          row.retainedAfter = await q('#correctionNoteInput').inputValue()
          assert.equal(row.retainedAfter, '工具B')
          assert.equal((await f.read()).revision, firstDraft.revision)
        } else {
          await page.reload()
          await q('[data-a="node"][data-node-id="n2"]').click()
          await q('#correctionNoteInput').fill('工具B')
        }
        await shot(page, name + '-03-before-resubmit')
        const corrected = await post('correctDecision', '#submitCorrectionBtn')
        assert.equal(corrected.request.meta.revision, firstDraft.revision)
        assert.deepEqual(
          await f.ui.correctDecision(firstDraft.id, corrected.request.request, corrected.request.meta),
          corrected.response,
        )
        await assert.rejects(
          f.ui.correctDecision(firstDraft.id, corrected.request.request, meta(firstDraft.revision)),
          /STALE_REVISION/,
        )
        const updated = logView(
          row,
          await f.wait((p) => signedReady(p) && p.nodes[2].version === 2),
          '纠正后新稿',
        )
        assert.equal(updated.nodes[2].runs.length, recovery ? 3 : 2)
        assert.equal(updated.nodes[0].runs.length, 1)
        assert.equal(updated.nodes[1].decisionRecord.actor, 'user')
        assert.notEqual(updated.cards[0].id, row.oldCard.id)
        const stale = await fetch(f.url + '/api/decide', {
          method: 'POST',
          headers: f.headers,
          body: JSON.stringify({ planId: updated.id, request: old, meta: meta(updated.revision) }),
        })
        row.oldSignoff = { request: old, status: stale.status, response: await stale.json() }
        assert.equal(stale.status, 409)
        assert.equal(row.oldSignoff.response.error, 'STALE_CARD')
        assert.equal((await f.read()).signed.length, 0)
      } else hold.resolve()
      const ready = await f.wait(signedReady)
      await page.reload()
      await q('[data-card-kind="signoff"]').click()
      await q('#drawer .openFile').click()
      await q('#previewDlg').waitFor()
      await shot(page, name + '-04-current')
      await q('#previewDlg [data-a="closePreview"]').click()
      const receipt = await post('decide', '#submitSignoffBtn')
      assert.deepEqual(receipt.request.request.command.previewed, ready.cards[0].manifest)
      const end = logView(row, await f.read(), '签收后')
      assert.equal(end.stage, 'signed')
      f.close()
      const calls = row.modelCalls.length
      f = await fixture(model, row.source, f.dir)
      const again = logView(row, await f.read(), '重启回查')
      assert.equal(again.revision, end.revision)
      assert.equal(row.modelCalls.length, calls)
      assert.equal(again.signed.length, 1)
      assert.equal(again.nodes[0].runs.length, 1)
      assert.equal(again.nodes[2].runs.length, recovery ? 3 : mid ? 2 : 1)
      row.completedAt = new Date().toISOString()
      console.log(
        'PASS',
        name,
        row.samples.map((s) => [s.label, s.questions, s.conclusion]),
      )
    } catch (error) {
      row.error = error.message
      row.dom = await q('#hive')
        .innerText()
        .catch(() => null)
      await shot(page, name + '-error')
      console.error('FAIL', name, error.stack?.slice(0, 550))
      process.exitCode = 1
    } finally {
      hold.resolve()
      control.resolve()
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
