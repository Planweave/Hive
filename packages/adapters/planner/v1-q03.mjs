// Replay the host's synthetic inputs via actual planner + Progress APIs.
// Plan and judgment model responses are fixtures reconstructed from the
// recorded draft, source bytes, evidence, basis and per-priority ranks.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
const [adapter, build, data, mode, pairOutput] = process.argv.slice(2)
const { planner, toProgress, parseResearchMaterial } = await import(pathToFileURL(resolve(adapter, 'planner.ts')))
const { Progress, evaluateDecision } = await import(pathToFileURL(resolve(build, 'out/progress/index.js')))
const sha = s => createHash('sha256').update(s).digest('hex')
const temporary = mkdtempSync(join(tmpdir(), 'q03-cross-'))
const samples = []
const example = { id: 'hc-arrival-days', field: '到账天数', operator: 'lte', value: 0, label: '必须当天到账' }
async function scenario(name, complete) {
  const origin = ['only-b', 'edit', 'no-match'].includes(name) ? name : 'only-b'
  const input = JSON.parse(readFileSync(join(data || join(import.meta.dirname, 'test/fixtures/v1-rework2-q03/input'), 'q03-' + origin + '.json'), 'utf8'))
  const original = input.judgeInputs[0]
  const goal = name === 'preference' ? input.goal.replace('必须当天到账', '我更希望当天到账') : input.goal
  const feedback = name === 'revised' ? '改为必须在2天内到账。' : input.feedback
  const { name: title, success, minutes, mode: planMode, limitation, nodes } = input.draft
  const originalSpec = input.last.nodes[1].decision
  const oldRanks = originalSpec.profiles.map(p => ({
    priorityId: p.id, topOptionId: p.winnerOptionId, reason: p.label,
    ranking: [...originalSpec.options].sort((a,b) => a.ranks[p.id] - b.ranks[p.id]).map(o => o.id),
  }))
  const body = { options: original.options, priorities: original.priorities,
    evidence: original.evidence.map(({ verified, appliesToPlan, ...claim }) => claim) }
  const captured = []
  const raw = value => ({ value, model: 'q03-simulated', session: null, usage: null, cost: null })
  const model = async (prompt, schema) => {
    if ('nodes' in schema.properties) {
      if (mode !== 'before') assert.ok(schema.required.includes('hardConstraints'))
      const emitted = JSON.parse(prompt.split('\n').at(-1))
      assert.equal(emitted.goal, goal)
      const active = !feedback || emitted.feedback !== undefined
      const rules = name === 'revised' && emitted.feedback
        ? [{ ...example, value: 2, label: '必须在2天内到账' }]
        : [example]
      return raw({
        name: title, success, minutes, mode: planMode, limitation,
        goal: feedback && active ? goal + ' ' + feedback : goal,
        ...(complete ? { hardConstraints: active || name === 'revised' ? rules : [] } : {}),
        nodes: nodes.map(n => ({
          title: n.title, instruction: n.instruction, policy: n.policy, why: n.why, gate: n.gate, seconds: n.seconds,
          choices: n.choices, minutes: n.minutes, capability: n.capability, purpose: n.purpose ?? 'none',
          depends: n.dependsOn.map(id => Number(id.slice(1))), modelTier: n.modelTier,
          researchEvidenceNodeIds: n.researchEvidenceNodeIds ?? [], reusable: n.reusable ?? null,
          requiresExplicitAuthorization: false, requireUserDecision: false, optionExclusive: false,
          exclusiveForOptionId: null, exclusiveDecisionNodeId: null,
        })),
      })
    }
    if ('evidence' in schema.properties) return raw(body)
    if ('evidenceComparable' in schema.properties) {
      const received = JSON.parse(prompt.split('\n').at(-1))
      captured.push(received.hardConstraints)
      const constrained = complete && received.hardConstraints.length && name !== 'revised'
      const noMatch = name === 'no-match'
      return raw({
        evidenceComparable: true, missingEvidence: [], conflicts: [], usedPreferences: [],
        usedHardConstraints: constrained ? [example.id] : [],
        excludedOptions: constrained ? body.evidence.filter(e => e.metric === example.field && e.value > 0).map(e => ({
          optionId: e.optionId, constraintId: example.id, evidenceIds: [e.id], reason: '不满足当天到账',
        })) : [],
        preferenceComparisons: constrained ? (noMatch ? [] : oldRanks.map(c => ({ ...c, ranking: ['B'], topOptionId: 'B' }))) : oldRanks,
        recommendedOptionId: constrained ? (noMatch ? '' : 'B') : originalSpec.recommendedOptionId,
        conditionalConclusion: '', nodeAssessments: [], withdrawalReason: '',
        basis: { summary: originalSpec.basis.summary, columns: originalSpec.basis.columns, rows: originalSpec.basis.rows,
          sourceIds: original.evidence.map(e => e.id) },
        tradeoffQuestion: { prompt: '费用或速度？', recommendation: '', hint: '', options: body.options.map(o => ({ ...o, tradeoff: o.label })) },
      })
    }
    return raw({ text: '【模拟】选型结论' })
  }
  const scenarioId = name + '-' + (complete ? 'complete' : 'omitted')
  const file = join(temporary, scenarioId + '.db')
  const coreFile = join(temporary, scenarioId + '-core.db')
  const cfg = { workspaceId: 'mock-q03', deviceId: 'local', tools: [] }
  let core = new Progress(coreFile, cfg)
  let p = planner(model, ['human.signoff','verify.review'], { file, progress: core })
  const first = await p.plan(goal, { materials: input.materials, requestId: 'plan' })
  const draft = feedback ? await p.revise(feedback, { requestId: 'edit' }) : first
  if (feedback) assert.throws(() => p.confirm(first, { requestId: 'stale' }), /STALE_DRAFT/)
  p.close()
  p = planner(model, ['human.signoff','verify.review'], { file, progress: core })
  assert.deepEqual(p.current().draft, draft)
  const plan = toProgress(draft)
  assert.ok(draft.validation.canConfirm)
  assert.equal(p.counts().executionCount, 0)
  const approval = p.confirm(draft, { requestId: 'confirm' })
  const send = (actor, command) => core.apply(plan.id, randomUUID(), { actor, command }).view
  const card = send('chief', { type: 'create', plan }).cards[0]
  const approved = send('user', { type: 'decide', cardId: card.id, version: card.version, approve: true,
    draftId: draft.id, draftRevision: draft.revision, budget: plan.budget, authorization: plan.authorization, deliverables: plan.deliverables })
  const event = core.events(plan.id)[0].command.plan
  for (const step of [plan, event, approved]) assert.deepEqual(step.hardConstraints, draft.hardConstraints)
  const expected = mode === 'before' ? undefined : name === 'preference' ? undefined :
    name === 'revised' ? [{ ...example, value: 2, label: '必须在2天内到账' }] : [example]
  assert.deepEqual(draft.hardConstraints, expected)
  if (mode !== 'before' && !complete && expected) assert.match(draft.validation.message, /补核/)
  send('system', { type: 'dispatch', nodeId: 'n1', revision: approved.revision })
  const packet = core.packet(plan.id, 'n1')
  const ready = await p.execute(packet, {})
  const { artifact } = p.recover(packet, approval, ready)
  assert.equal(artifact.sha256, sha(artifact.text))
  send('worker', { type: 'submit', nodeId: 'n1', runId: packet.runId,
    result: { summary: '【模拟】报价已提取', artifacts: [{ path: 'q03.json', sha256: artifact.sha256 }] } })
  const view = send('system', { type: 'verify', nodeId: 'n1', runId: packet.runId, ok: true, reason: '【模拟】逐字核实' })
  assert.equal(view.nodes[1].phase, 'waiting_external')
  const parsed = parseResearchMaterial(artifact.text)
  const evidence = parsed.evidence.map(e => {
    const matches = view.materials.filter(m => m.id === e.source)
    assert.equal(matches.length, 1)
    const source = matches[0]
    assert.equal(sha(source.content), source.sha256)
    assert.ok(source.content.includes(e.summary))
    for (const part of [body.options.find(o => o.id === e.optionId).label, e.metric, String(e.value), e.unit, e.definition]) {
      assert.ok(e.summary.includes(part))
    }
    return { ...e, verified: true, appliesToPlan: true }
  })
  assert.deepEqual(evidence, original.evidence)
  if (name === 'unverified') evidence.find(e => e.optionId === 'A' && e.metric === example.field).verified = false
  const hardConstraints = (view.hardConstraints ?? []).map(c => ({
    id: c.id, label: c.label, description: JSON.stringify(c), mustSatisfy: true, source: 'plan',
  }))
  const evaluated = await p.evaluateJudgment({ ...parsed, evidence, hardConstraints, planId: plan.id,
    nodeId: 'n2', goal: draft.goal, knownPreferences: [], evidenceVersion: artifact.sha256 })
  assert.deepEqual(captured, [hardConstraints])
  const decision = evaluated.coreDecision
  const projected = send('system', { type: 'updateEvidence', nodeId: 'n2', decision,
    expectedRevision: view.revision, expectedPhase: 'waiting_external', reason: evaluated.basis.summary })
  const chosen = projected.nodes[1].decisionRecord
  const asked = projected.cards.filter(c => c.kind === 'decision').length
  const expectedOutcome = mode === 'before' ? (name === 'no-match' ? 'auto_resolved' : 'asked')
    : ['unverified','no-match'].includes(name) ? 'gap_blocked'
    : ['preference','revised'].includes(name) ? 'asked' : 'auto_resolved'
  assert.equal(chosen?.outcome ?? 'asked', expectedOutcome)
  assert.equal(asked, expectedOutcome === 'asked' ? 1 : 0)
  assert.equal(evaluateDecision(decision, view.hardConstraints).outcome,
    expectedOutcome === 'asked' ? 'ask' : expectedOutcome === 'auto_resolved' ? 'auto_resolve' : 'gap')
  if (chosen?.outcome === 'auto_resolved') {
    assert.equal(chosen.selectedOptionId, mode === 'before' ? 'A' : 'B')
    assert.equal(evaluated.recommendedOptionId, chosen.selectedOptionId)
    if (mode !== 'before') assert.ok(evaluated.basis.summary.includes(example.label))
    send('system', { type: 'dispatch', nodeId: 'n3', revision: projected.revision })
    const write = core.packet(plan.id, 'n3')
    await p.execute(write, { n2: write.inputs[0].answer })
  } else {
    assert.ok(!projected.dispatchable.includes('n3'))
    if (expectedOutcome === 'gap_blocked') {
      assert.equal(evaluated.recommendedOptionId, null)
      assert.ok(decision.basis.gap)
    }
  }
  const before = core.show(plan.id)
  core.close()
  core = new Progress(coreFile, cfg)
  assert.deepEqual(core.show(plan.id), before)
  const report = {
    case: name, modelOutput: complete ? 'complete' : 'omitted', source: 'simulated_model_frozen_host_inputs_real_planner_core',
    revision: draft.revision, validation: draft.validation.message, draft: draft.hardConstraints ?? null, mapped: plan.hardConstraints ?? null,
    event: event.hardConstraints ?? null, view: view.hardConstraints ?? null, judge: captured[0], result: evaluated.kind,
    outcome: chosen?.outcome ?? 'asked', winner: chosen?.selectedOptionId ?? null, questions: asked,
    conclusionRuns: before.nodes[2].runs.length, replayEqual: true, counts: p.counts(),
  }
  console.log(JSON.stringify(report))
  samples.push({ case: name, modelOutput: report.modelOutput, draft, toProgress: plan, decision, report })
  p.close()
  core.close()
}
try {
  for (const name of ['only-b', 'edit', 'no-match']) {
    await scenario(name, false)
    if (mode !== 'before') await scenario(name, true)
  }
  if (mode !== 'before') for (const name of ['preference', 'revised', 'unverified']) await scenario(name, false)
  if (pairOutput) writeFileSync(pairOutput, JSON.stringify(samples, null, 2) + '\n', { flag: 'wx' })
} finally {
  rmSync(temporary, { recursive: true, force: true })
}
