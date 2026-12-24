// Run against the caller's compiled Progress. Synthetic plans, no user data.
import { planner, toProgress } from './planner.ts'
import { hermes } from './model.ts'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
const mod = resolve(process.argv[2])
const { Progress } = await import(pathToFileURL(mod))
const child = ['interrupt', 'dispatch-only', 'retire-only'].includes(process.argv[3])
const live = process.argv[3] === 'live'
const dir = child ? process.argv[4] : mkdtempSync(join(tmpdir(), 'hive-review-'))
const base = {
  title: '【模拟】邀请',
  instruction: '写一句春日邀请',
  capability: 'ai.compose',
  purpose: 'deliverable',
  modelTier: 'cheap',
  policy: '交付',
  why: '需要邀请',
  gate: '核验后签收',
  choices: [],
  seconds: 0,
  minutes: 1,
  depends: [],
}
const raw = {
  name: '【模拟】读书会',
  goal: '写一句邀请，不发送',
  mode: 'delivery',
  success: '一句话',
  minutes: 1,
  limitation: '',
  nodes: [base],
}
const prompts = []
const model = async (prompt, schema, tier) => {
  if (child) process.exit(42)
  const planning = !!schema.properties.nodes
  if (!planning) {
    prompts.push({ request: JSON.parse(prompt.split('\n').at(-1)), tier })
    if (live) return hermes()(prompt, schema, tier)
  }
  return {
    value: planning ? raw : { text: '【模拟】邀请' },
    model: 'fixture',
    usage: null,
    cost: null,
    session: null,
  }
}
const progress = new Progress(join(dir, 'core.db'), {
  workspaceId: 'mock',
  deviceId: 'test',
  tools: [],
})
const open = (name) => planner(model, [], { file: join(dir, name + '.db'), progress })
async function init(name) {
  let p = open(name)
  const draft = await p.plan(raw.name)
  const approval = p.confirm(draft)
  const id = draft.id
  const show = () => progress.show(id)
  const send = (actor, command, context) =>
    progress.apply(id, crypto.randomUUID(), { actor, command }, context)
  const approve = (kind, recoverySnapshots) => {
    const card = show().cards.find((c) => c.kind === kind)
    if (kind === 'recovery') {
      const audit = progress.auditRecovery(id, card.nodeId, recoverySnapshots)
      assert.equal(audit.ok, true, audit.reason)
      assert.equal(audit.frozen, false)
      return send(
        'user',
        {
          type: 'decide',
          cardId: card.id,
          version: card.version,
          approve: true,
          note: '【模拟】批准',
          confirmedStopped: true,
          oldRunId: audit.oldRunId,
          stoppedRunIds: audit.requiredRunIds,
          evidenceDigest: audit.evidence.evidenceDigest,
        },
        recoverySnapshots !== undefined ? { recoverySnapshots } : undefined,
      )
    }
    return send('user', {
      type: 'decide',
      cardId: card.id,
      version: card.version,
      approve: true,
      note: '【模拟】批准',
    })
  }
  const dispatch = () => {
    send('system', { type: 'dispatch', nodeId: 'n1', revision: show().revision })
    return progress.packet(id, 'n1')
  }
  send('chief', { type: 'create', plan: toProgress(draft) })
  approve('plan')
  return { p, draft, approval, id, send, approve, dispatch, show }
}
try {
  if (['dispatch-only', 'retire-only'].includes(process.argv[3])) {
    const p = open(process.argv[5])
    const id = p.current().draft.id
    progress.apply(id, crypto.randomUUID(), {
      actor: 'system',
      command: {
        type: 'dispatch',
        nodeId: 'n1',
        revision: progress.show(id).revision,
      },
    })
    if (process.argv[3] === 'retire-only') {
      const a = progress.show(id).nodes[0].runs.at(-2)
      p.retireInterrupted(a.id, progress.packet(id, 'n1'))
      process.exit(44)
    }
    process.exit(43)
  }
  if (child) {
    const p = open(process.argv[5] ?? 'crash')
    await p.execute(progress.packet(p.current().draft.id, 'n1'), {})
    throw Error('child did not exit')
  }
  const h = await init('text')
  h.p.close()
  const p = open('text')
  assert.deepEqual(p.confirm(h.draft), h.approval)
  console.log(JSON.stringify({ issue: 9, reopen: true, confirmedAt: h.approval.confirmedAt }))
  const instruction = '只输出一句含有秋风的读书邀请，不发送'
  h.send('chief', {
    type: 'propose',
    revision: h.show().revision,
    reason: '【模拟】改向',
    changes: [{ nodeId: 'n1', instruction }],
  })
  h.approve('change')
  const packet = h.dispatch()
  const result = await p.execute(packet, {})
  assert.equal(packet.version, 2)
  assert.equal(prompts[0].request.instruction, instruction)
  assert.equal(p.recover(packet, h.approval, result).action, 'review')
  h.send('worker', {
    type: 'submit',
    nodeId: 'n1',
    runId: packet.runId,
    result: {
      summary: '【模拟】测试',
      artifacts: [{ path: 'mock', sha256: result.artifact.sha256 }],
    },
  })
  h.send('system', {
    type: 'verify',
    nodeId: 'n1',
    runId: packet.runId,
    ok: false,
    reason: '【模拟】请缩短为十字以内',
  })
  const redo = h.dispatch()
  assert.throws(() => p.recover(packet, h.approval, result))
  await assert.rejects(p.execute(packet, {}))
  const next = await p.execute(redo, {})
  assert.equal(prompts[1].request.feedback, redo.feedback)
  assert.notEqual(redo.runId, packet.runId)
  assert.equal(redo.version, 3)
  console.log(JSON.stringify({ issue: 4, live, prompts, result, next, staleRejected: true }))
  p.close()
  const crash = await init('crash')
  const original = crash.dispatch()
  crash.p.close()
  const exit = spawnSync(process.execPath, [
    '--experimental-strip-types',
    process.argv[1],
    mod,
    'interrupt',
    dir,
  ])
  assert.equal(exit.status, 42, exit.stderr.toString())
  const reopened = open('crash')
  assert.equal(
    reopened.recover(original, crash.approval, reopened.snapshot(original.runId)).action,
    'manual',
  )
  await assert.rejects(reopened.execute(original, {}))
  crash.send('system', { type: 'recover' })
  const interrupted = crash.show().nodes[0].phase
  assert.equal(interrupted, 'unresolved')
  assert.deepEqual(crash.show().dispatchable, [])
  {
    await assert.rejects(reopened.execute(original, {}))
    assert.equal(
      reopened.recover(original, crash.approval, reopened.snapshot(original.runId)).action,
      'manual',
    )
    // Omitting stop confirmation credentials on a Hive v1 recovery card MUST be rejected.
    const crashCard = crash.show().cards.find((c) => c.kind === 'recovery')
    assert.throws(
      () =>
        crash.send('user', {
          type: 'decide',
          cardId: crashCard.id,
          version: crashCard.version,
          approve: true,
          note: '【模拟】缺凭据批准',
        }),
      /STOP_CONFIRMATION_REQUIRED/,
    )
    crash.approve('recovery', reopened.recoverySnapshots('n1'))
    const retry = crash.dispatch()
    await assert.rejects(reopened.execute(retry, {}), /未决/)
    reopened.retireInterrupted(original.runId, retry)
    assert.throws(() =>
      reopened.recover(original, crash.approval, reopened.snapshot(original.runId)),
    )
    if (!live) {
      assert.equal((await reopened.execute(retry, {})).state, 'ready')
      console.log(
        JSON.stringify({ manualRetry: retry.runId, approvalCardId: retry.approvalCardId }),
      )
    }
  }
  assert.equal(prompts.length, live ? 2 : 3)
  console.log(
    JSON.stringify({
      issue: 1,
      childExit: exit.status,
      phase: interrupted,
      manual: true,
      autoRedispatched: false,
    }),
  )
  reopened.close()
  if (!live) {
    // A exited in the model. B exited after dispatch, before retiring A or claiming B.
    for (const name of ['gap', 'control', 'retired']) {
      const gapCase = name === 'gap'
      const task = await init(name)
      const a = task.dispatch()
      task.p.close()
      const exitChild = (mode, code) => {
        const exited = spawnSync(process.execPath, [
          '--experimental-strip-types',
          process.argv[1],
          mod,
          mode,
          dir,
          name,
        ])
        assert.equal(exited.status, code, exited.stderr.toString())
        task.send('system', { type: 'recover' })
        assert.equal(task.show().nodes[0].phase, 'unresolved')
        assert.deepEqual(task.show().dispatchable, [])
      }
      exitChild('interrupt', 42)
      const first = open(name)
      const originalSnapshot = first.snapshot(a.runId)
      assert.equal(originalSnapshot.state, 'running')
      assert.deepEqual(first.reviewInterrupted('n1').runIds, [a.runId])
      task.approve('recovery', first.recoverySnapshots('n1'))
      if (name === 'retired') {
        first.close()
        exitChild('retire-only', 44)
        const b = task.show().nodes[0].runs.at(-1)
        const after = open(name)
        assert.equal(after.snapshot(a.runId).retirement.nextRunId, b.id)
        assert.equal(after.snapshot(b.id), undefined)
        assert.throws(() => after.reviewInterrupted('n1'), /没有可核对/)
        // With planner snapshots present but B missing a snapshot, core MUST freeze with MISSING_SNAPSHOT!
        const missingSnapAudit = progress.auditRecovery(task.id, 'n1', after.recoverySnapshots('n1'))
        assert.equal(missingSnapAudit.frozen, true)
        assert.equal(missingSnapAudit.code, 'MISSING_SNAPSHOT')
        assert.equal(task.show().cards[0].runId, b.id)
        assert.equal(progress.packet(task.id, 'n1'), null)
        assert.throws(() => task.dispatch(), /NOT_READY/)
        await assert.rejects(after.execute(a, {}))
        assert.throws(() => after.recover(a, task.approval, originalSnapshot))
        // The parent observed both process exits; approve with explicit full-chain stop credentials + digest.
        const count = prompts.length
        task.approve('recovery')
        const c = task.dispatch()
        assert.throws(() => after.retireInterrupted(a.runId, c))
        const result = await after.execute(c, {})
        after.close()
        const reopened = open(name)
        assert.equal(reopened.recover(c, task.approval, result).action, 'review')
        await assert.rejects(reopened.execute(c, {}))
        assert.equal(prompts.length - count, 1)
        console.log(
          JSON.stringify({
            case: '【模拟】A 已退役，B 登记前退出',
            exits: [42, 44],
            retired: reopened.snapshot(a.runId).retirement,
            secondSnapshot: null,
            pendingClaim: false,
            beforeConfirmation: 'unresolved',
            autoDispatched: false,
            afterUserApproval: result.state,
            thirdCalls: prompts.length - count,
          }),
        )
        reopened.close()
        continue
      }
      if (gapCase) {
        first.close()
        exitChild('dispatch-only', 43)
      } else {
        const second = task.dispatch()
        first.retireInterrupted(a.runId, second)
        first.close()
        exitChild('interrupt', 42)
      }
      const b = task.show().nodes[0].runs.at(-1)
      const stalled = open(name)
      const secondSnapshot = stalled.snapshot(b.id)
      assert.equal(secondSnapshot?.state, gapCase ? undefined : 'running')
      const review = stalled.reviewInterrupted('n1')
      assert.deepEqual(review.runIds, gapCase ? [a.runId, b.id] : [b.id])
      assert.equal(review.action, 'manual')
      assert.throws(() => stalled.retireInterrupted(review.oldRunId, a, review.runIds))
      const card = task.show().cards.find((c) => c.kind === 'recovery')
      const snaps = stalled.recoverySnapshots('n1')
      const audit = progress.auditRecovery(task.id, 'n1', snaps)
      assert.equal(audit.ok, true, audit.reason)
      assert.deepEqual(audit.requiredRunIds, review.runIds)
      assert.equal(audit.oldRunId, review.oldRunId)
      const request = {
        actor: 'user',
        command: {
          type: 'decide',
          cardId: card.id,
          version: card.version,
          approve: true,
          note: '【模拟】本人核对并批准',
          confirmedStopped: true,
          oldRunId: review.oldRunId,
          stoppedRunIds: review.runIds,
          evidenceDigest: audit.evidence.evidenceDigest,
        },
      }
      const key = crypto.randomUUID()
      progress.apply(task.id, key, request, { recoverySnapshots: snaps })
      assert.equal(progress.apply(task.id, key, request, { recoverySnapshots: snaps }).duplicate, true)
      const c = task.dispatch()
      await assert.rejects(stalled.execute(c, {}), /未决/)
      assert.throws(() => stalled.retireInterrupted(review.oldRunId, c, []))
      assert.throws(() =>
        stalled.retireInterrupted(
          review.oldRunId,
          { ...c, approvalCardId: a.approvalCardId },
          review.runIds,
        ),
      )
      if (gapCase) {
        assert.throws(() => stalled.retireInterrupted(a.runId, c), /逐轮/)
        assert.throws(() => stalled.retireInterrupted(b.id, c, [b.id]))
        assert.throws(() => stalled.retireInterrupted(a.runId, c, [b.id, a.runId]))
      }
      assert.equal(stalled.snapshot(review.oldRunId).state, 'running')
      stalled.retireInterrupted(review.oldRunId, c, review.runIds)
      stalled.close()
      const resumed = open(name)
      assert.deepEqual(resumed.snapshot(review.oldRunId).retirement, {
        stoppedRunIds: review.runIds,
        nextRunId: c.runId,
        approvalCardId: c.approvalCardId,
      })
      assert.throws(() => resumed.retireInterrupted(review.oldRunId, c, review.runIds))
      assert.throws(() => resumed.recover(a, task.approval, originalSnapshot))
      const count = prompts.length
      const ready = await resumed.execute(c, {})
      resumed.close()
      const check = open(name)
      assert.equal(check.recover(c, task.approval, check.snapshot(c.runId)).action, 'review')
      await assert.rejects(check.execute(c, {}))
      assert.throws(() => check.recover(c, task.approval, { ...ready, runId: b.id }))
      assert.equal(prompts.length - count, 1)
      const receipt = {
        actor: 'worker',
        command: {
          type: 'submit',
          nodeId: 'n1',
          runId: c.runId,
          result: {
            summary: '【模拟】已核对',
            artifacts: [{ path: 'mock', sha256: ready.artifact.sha256 }],
          },
        },
      }
      const receiptId = crypto.randomUUID()
      progress.apply(task.id, receiptId, receipt)
      assert.equal(progress.apply(task.id, receiptId, receipt).duplicate, true)
      assert.equal(task.show().nodes[0].outputs.length, 1)
      assert.throws(() => check.recover(c, task.approval, ready))
      console.log(
        JSON.stringify({
          case: gapCase ? '【模拟】派发后登记前中断' : '【模拟】两轮均在模型内中断',
          exits: gapCase ? [42, 43] : [42, 42],
          secondSnapshot: secondSnapshot?.state ?? null,
          review,
          retired: check.snapshot(review.oldRunId).retirement,
          thirdCalls: prompts.length - count,
          outputs: task.show().nodes[0].outputs.length,
          phase: task.show().nodes[0].phase,
          duplicateApproval: true,
          duplicateReceipt: true,
        }),
      )
      check.close()
    }
    const pending = await init('pending')
    const q = pending.dispatch()
    const ready = await pending.p.execute(q, {})
    pending.p.close()
    pending.send('system', { type: 'recover' })
    const restored = open('pending')
    const prior = restored.snapshot(q.runId)
    const checked = restored.recover(prior.packet, pending.approval, prior)
    assert.equal(checked.artifact.sha256, ready.artifact.sha256)
    pending.send('system', {
      type: 'reconcile',
      nodeId: q.nodeId,
      version: q.version,
      runId: q.runId,
      reason: '【模拟】复核摘要',
      result: {
        summary: '【模拟】已核对',
        artifacts: [{ path: 'mock', sha256: checked.artifact.sha256 }],
      },
    })
    assert.equal(pending.show().nodes[0].phase, 'submitted')
    assert.throws(() => restored.recover(q, pending.approval, prior))
    console.log(JSON.stringify({ issue: 1, reconcile: 'submitted', duplicateRejected: true }))
    restored.close()
  }
  raw.nodes = [
    { ...base, capability: 'human.choose', purpose: 'none' },
    { ...base, depends: [1] },
  ]
  const human = await init('human')
  assert.equal(human.show().nodes[0].kind, 'user')
  assert.deepEqual(human.show().dispatchable, [])
  human.send('user', { type: 'done', nodeId: 'n1', version: 1, note: '【模拟】材料' })
  assert.deepEqual(human.show().dispatchable, ['n2'])
  console.log(JSON.stringify({ issue: 5, kind: 'user', before: [], after: ['n2'] }))
  human.p.close()
  raw.nodes = [
    { ...base, capability: 'human.choose', purpose: 'none', choices: ['甲', '乙'] },
    { ...base, depends: [1] },
  ]
  const decision = await init('decision')
  assert.equal(decision.show().nodes[0].kind, 'decision')
  assert.deepEqual(decision.show().nodes[0].choices, ['甲', '乙'])
  assert.deepEqual(decision.show().dispatchable, [])
  console.log(
    JSON.stringify({
      issue: 5,
      kind: 'decision',
      choices: decision.show().nodes[0].choices,
      dispatchable: [],
    }),
  )
  decision.p.close()
} finally {
  progress.close()
  if (!child) rmSync(dir, { recursive: true, force: true })
}
