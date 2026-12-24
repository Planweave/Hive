// Small-scale real Hermes verification for Hive v1 using strictly 【模拟】 fictional goals.
// Does NOT send real user data, request permissions, purchase, export, or write to external systems.
// Usage: node --experimental-strip-types v1-live.mjs <path-to-built-progress/index.js> <output-jsonl-path>
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { hermes } from './model.ts'
import { planner, toProgress, RULE_VERSION } from './planner.ts'

const progressModPath = resolve(process.argv[2])
const outPath = resolve(process.argv[3])
const { Progress, evaluateDecision, validateDecisionSpec } = await import(pathToFileURL(progressModPath))

const dir = mkdtempSync(join(tmpdir(), 'hive-v1-live-'))
const records = []
const record = (entry) => {
  records.push({ at: new Date().toISOString(), ...entry })
  console.log(JSON.stringify(entry))
}

const live = hermes()
const scheduleKeys = ['reusable', 'optionExclusive', 'exclusiveForOptionId', 'exclusiveDecisionNodeId',
  'requiresExplicitAuthorization', 'requireUserDecision', 'researchEvidenceNodeIds']
const observed = []
const model = async (prompt, schema, tier) => {
  const result = await live(prompt, schema, tier)
  if (schema.properties.nodes) {
    const node = schema.properties.nodes.items
    assert.equal(node.additionalProperties, false)
    for (const key of scheduleKeys) assert.ok(node.required.includes(key))
    observed.push(result.value.nodes.map(n => {
      assert.deepEqual(Object.keys(n).sort(), [...node.required].sort())
      return Object.fromEntries(scheduleKeys.map(key => [key, n[key]]))
    }))
  }
  return result
}
const progress = new Progress(join(dir, 'core.db'), {
  workspaceId: 'mock-v1-live',
  deviceId: 'local',
  tools: [{ id: 'verify.review', tags: [] }],
})

try {
  // === Live Case L01: Real Hermes plan -> revise (delivery scope change) -> reopen idempotent confirm -> execute -> signoff ===
  const dbFile = join(dir, 'plan-live.db')
  const p = planner(model, ['human.signoff'], { file: dbFile, progress })
  const goal =
    '【模拟】为春日读书会只用一个 ai.compose 节点写一句不超过20字的邀请语，不联网，不发送，不提交外部系统。'
  const draft1 = await p.plan(goal, {
    budget: { tokens: 20000, activeMinutes: 30 },
    denyToolTags: ['external_write', 'purchase'],
  })
  assert.equal(draft1.origin, 'new')
  assert.equal(draft1.ruleVersion, RULE_VERSION)
  assert.equal(draft1.executionCount, 0)
  record({
    case: 'L01-plan',
    rawSchedule: observed[0],
    source: 'real_hermes_local',
    simulatedGoal: true,
    draftId: draft1.id,
    revision: draft1.revision,
    origin: draft1.origin,
    ruleVersion: draft1.ruleVersion,
    mode: draft1.mode,
    nodes: draft1.nodes.map((n) => ({ id: n.id, capability: n.capability, purpose: n.purpose ?? null })),
    deliverables: draft1.deliverables,
    validation: draft1.validation,
    planningCall: {
      model: draft1.planningCall.model,
      session: draft1.planningCall.session,
      usage: draft1.planningCall.usage,
      cost: draft1.planningCall.cost,
    },
    counts: p.counts(),
  })

  // Revise to ensure a clean 1-node ai.compose deliverable (tests P04 scope update + stale draft protection)
  const draft2 = await p.revise(
    '【模拟】确认只保留唯一一个 ai.compose 节点（purpose=deliverable），输出一句不超过20字含“春日”二字的读书会邀请语，不联网不发送。',
  )
  assert.equal(draft2.revision, 2)
  assert.equal(draft2.origin, 'revise')
  assert.equal(draft2.validation.canConfirm, true)
  assert.equal(draft2.executionCount, 0)
  assert.throws(() => p.confirm(draft1))
  const reqId = randomUUID()
  const approval = p.confirm(draft2, { requestId: reqId })
  assert.equal(approval.ruleVersion, RULE_VERSION)
  p.close()

  // Reopen SQLite: zero automatic model calls, duplicate confirm returns identical receipt
  const pReopen = planner(model, ['human.signoff'], { file: dbFile, progress })
  const countsAfterReopen = pReopen.counts()
  const dupApproval = pReopen.confirm(draft2, { requestId: reqId })
  assert.deepEqual(dupApproval, approval)
  record({
    case: 'L01-revise-confirm-reopen',
    rawSchedule: observed[1],
    revisionCall: { session: draft2.planningCall.session, usage: draft2.planningCall.usage },
    source: 'real_hermes_local',
    simulatedGoal: true,
    draftId: draft2.id,
    revision: draft2.revision,
    deliverables: draft2.deliverables,
    validation: draft2.validation,
    approval: {
      planId: approval.planId,
      revision: approval.revision,
      ruleVersion: approval.ruleVersion,
      origin: approval.origin,
      confirmedAt: approval.confirmedAt,
    },
    duplicateConfirmIdentical: JSON.stringify(dupApproval) === JSON.stringify(approval),
    countsAfterReopen,
  })

  // Create in core Progress, approve G0, dispatch deliverable ai.compose node, execute with real Hermes, previewed signoff
  const plan = toProgress(draft2)
  assert.equal(plan.ruleVersion, RULE_VERSION)
  const send = (actor, command) => progress.apply(plan.id, randomUUID(), { actor, command })
  const view = () => progress.show(plan.id)
  send('chief', { type: 'create', plan })
  assert.equal(view().ruleVersion, RULE_VERSION)
  const g0 = view().cards.find((c) => c.kind === 'plan')
  send('user', { type: 'decide', cardId: g0.id, version: g0.version, approve: true, note: '【模拟】批准' })

  const executedNodes = []
  while (view().stage === 'active') {
    const cur = view()
    const signoff = cur.cards.find((c) => c.kind === 'signoff')
    if (signoff) {
      send('user', {
        type: 'decide',
        cardId: signoff.id,
        version: signoff.version,
        approve: true,
        previewed: signoff.manifest,
      })
      break
    }
    const waitingUser = cur.nodes.find((n) => n.phase === 'waiting_user')
    if (waitingUser) {
      send('user', { type: 'done', nodeId: waitingUser.id, version: waitingUser.version, note: '【模拟】已确认' })
      continue
    }
    const nextId = cur.dispatchable[0]
    assert.ok(nextId, '无可派发节点且未进入签收')
    send('system', { type: 'dispatch', nodeId: nextId, revision: cur.revision })
    const packet = progress.packet(plan.id, nextId)
    assert.ok(packet)
    const inputs = Object.fromEntries(
      packet.inputs.map((inp) => {
        if (inp.output) {
          const prevSnap = pReopen.snapshot(inp.output.runId)
          return [inp.id, prevSnap.artifact.text]
        }
        return [inp.id, inp.answer]
      }),
    )
    const ready = await pReopen.execute(packet, inputs)
    const checked = pReopen.recover(packet, approval, ready)
    assert.equal(checked.action, 'review')
    assert.equal(createHash('sha256').update(checked.artifact.text).digest('hex'), ready.artifact.sha256)
    send('worker', {
      type: 'submit',
      nodeId: nextId,
      runId: packet.runId,
      result: {
        summary: checked.artifact.text.slice(0, 60),
        artifacts: [{ path: nextId + '.txt', sha256: checked.artifact.sha256 }],
      },
    })
    send('system', { type: 'verify', nodeId: nextId, runId: packet.runId, ok: true, reason: '【模拟】已核验' })
    executedNodes.push({
      nodeId: nextId,
      runId: packet.runId,
      text: checked.artifact.text,
      sha256: checked.artifact.sha256,
      model: ready.call.model,
      session: ready.call.session,
      usage: ready.call.usage,
    })
  }
  assert.equal(view().stage, 'signed')
  record({
    case: 'L01-execute-signoff',
    source: 'real_hermes_local',
    simulatedGoal: true,
    stage: view().stage,
    signedCount: view().signed.length,
    executedNodes,
    counts: pReopen.counts(),
  })
  pReopen.close()

  // === Live Case L02: Real Hermes judgment evaluation (Q01 converged + Q02 diverged + restart) ===
  const judgeDb = join(dir, 'judge-live.db')
  const pj = planner(model, [], { file: judgeDb, progress })

  const q01Out = await pj.evaluateJudgment(
    {
      planId: 'sim-judge-1',
      nodeId: 'n3',
      evidenceVersion: 'ev-1',
      goal: '【模拟】比较两款虚构收款工具，决定推荐哪一款',
      options: [
        { id: 'A', label: '【模拟】工具甲' },
        { id: 'B', label: '【模拟】工具乙' },
      ],
      priorities: [
        { id: 'cost', label: '费用优先', description: '月费更低更好' },
        { id: 'speed', label: '速度优先', description: '到账越快越好' },
      ],
      hardConstraints: [],
      knownPreferences: [],
      evidence: [
        { id: 'e1', source: '【模拟】报价表v1', checkedAt: '2026-12-22', optionId: 'A', summary: '工具甲：月费100元，T+0当天到账', appliesToPlan: true, verified: true },
        { id: 'e2', source: '【模拟】报价表v1', checkedAt: '2026-12-22', optionId: 'B', summary: '工具乙：月费300元，T+1次日到账', appliesToPlan: true, verified: true },
      ],
    },
    'medium',
  )
  assert.equal(q01Out.kind, 'recommend')
  assert.equal(q01Out.recommendedOptionId, 'A')
  assert.equal(q01Out.decision, null)
  validateDecisionSpec(q01Out.coreDecision)
  assert.equal(evaluateDecision(q01Out.coreDecision).outcome, 'auto_resolve')
  record({
    case: 'L02-Q01-converged',
    source: 'real_hermes_local',
    simulatedGoal: true,
    kind: q01Out.kind,
    recommendedOptionId: q01Out.recommendedOptionId,
    preferenceComparisons: q01Out.preferenceComparisons,
    profiles: q01Out.profiles,
    coreEvalOutcome: evaluateDecision(q01Out.coreDecision).outcome,
    decision: q01Out.decision,
    call: { model: q01Out.call.model, session: q01Out.call.session, usage: q01Out.call.usage },
    counts: pj.counts(),
  })

  const q02Out = await pj.evaluateJudgment(
    {
      planId: 'sim-judge-1',
      nodeId: 'n4',
      evidenceVersion: 'ev-1',
      goal: '【模拟】比较两款虚构收款工具，决定推荐哪一款',
      options: [
        { id: 'A', label: '【模拟】工具甲' },
        { id: 'B', label: '【模拟】工具乙' },
      ],
      priorities: [
        { id: 'cost', label: '费用优先', description: '月费更低更好' },
        { id: 'speed', label: '速度优先', description: '到账越快越好' },
      ],
      hardConstraints: [],
      knownPreferences: [],
      evidence: [
        { id: 'e1', source: '【模拟】报价表v2', checkedAt: '2026-12-22', optionId: 'A', summary: '工具甲：月费100元，T+1次日到账', appliesToPlan: true, verified: true },
        { id: 'e2', source: '【模拟】报价表v2', checkedAt: '2026-12-22', optionId: 'B', summary: '工具乙：月费300元，T+0当天到账', appliesToPlan: true, verified: true },
      ],
    },
    'medium',
  )
  assert.equal(q02Out.kind, 'ask_preference')
  assert.ok(q02Out.decision)
  assert.equal(pj.questionState('n4'), undefined)
  validateDecisionSpec(q02Out.coreDecision)
  assert.equal(evaluateDecision(q02Out.coreDecision).outcome, 'ask')
  const qVer = q02Out.decision.questionVersion
  pj.openQuestion('sim-judge-1', 'n4', q02Out.decision)
  pj.close()

  // Reopen SQLite after Q02: question preserved without extra model call; answer persists
  const pjReopen = planner(model, [], { file: judgeDb, progress })
  assert.equal(pjReopen.questionState('n4')?.status, 'open')
  const ans = pjReopen.answerQuestion({
    nodeId: 'n4',
    questionVersion: qVer,
    evidenceVersion: 'ev-1',
    choiceId: q02Out.decision.options[0].id,
    requestId: randomUUID(),
  })
  assert.equal(ans.applied, true)
  assert.equal(pjReopen.questionState('n4')?.status, 'answered')
  record({
    case: 'L02-Q02-diverged-reopen',
    source: 'real_hermes_local',
    simulatedGoal: true,
    kind: q02Out.kind,
    preferenceComparisons: q02Out.preferenceComparisons,
    decisionPrompt: q02Out.decision.prompt,
    decisionOptions: q02Out.decision.options,
    answeredStateAfterReopen: pjReopen.questionState('n4')?.status,
    call: { model: q02Out.call.model, session: q02Out.call.session, usage: q02Out.call.usage },
    counts: pjReopen.counts(),
  })
  pjReopen.close()

  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, records.map((r) => JSON.stringify(r)).join('\n') + '\n')
} finally {
  progress.close()
  rmSync(dir, { recursive: true, force: true })
}
