// Synthetic raw material, real Planner + Progress + SQLite. The fixture model
// has no authority to verify anything. Run with --create only for a new path.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseResearchMaterial, planner, toProgress } from './planner.ts'

const [build, file = new URL('./test/fixtures/v1-rework2/research/pairs.json', import.meta.url), mode] = process.argv.slice(2)
const { Progress, evaluateDecision } = await import(pathToFileURL(resolve(build)))
const dir = mkdtempSync(join(tmpdir(), 'research-check-'))
const sha = text => createHash('sha256').update(text).digest('hex')
const material = {
  options: [{ id: 'A', label: '工具A' }, { id: 'B', label: '工具B' }],
  priorities: [
    { id: 'cost', label: '月费', description: '月费低优先' },
    { id: 'speed', label: '到账天数', description: '到账天数少优先' },
  ],
  evidence: [],
}
const materials = []
for (const [optionId, cost, days] of [['A', 100, 1], ['B', 300, 2]]) {
  const id = 'quote-' + optionId
  const lines = []
  for (const [metric, value, unit, definition] of [['月费', cost, '元', '每月含税费用'], ['到账天数', days, '天', '自然日']]) {
    const summary = '工具' + optionId + ' ' + metric + ' ' + value + ' ' + unit + '（' + definition + '）'
    lines.push(summary)
    material.evidence.push({ id: 'e' + (material.evidence.length + 1), optionId, source: id, summary, metric, value, unit, definition })
  }
  const content = lines.join('\n')
  materials.push({ id, name: '【模拟】报价' + optionId + '.txt', content, sha256: sha(content), size: Buffer.byteLength(content), kind: 'text/plain' })
}
const node = (overrides) => ({
  title: '【模拟】编制建议', instruction: '编制一页建议', minutes: 3, policy: '交付',
  why: '用户要求建议', gate: '等待签收', depends: [], capability: 'ai.compose', purpose: 'deliverable',
  choices: [], seconds: 0, modelTier: 'cheap', reusable: false, requiresExplicitAuthorization: false,
  optionExclusive: false, exclusiveDecisionNodeId: null, exclusiveForOptionId: null, requireUserDecision: false,
  researchEvidenceNodeIds: [], ...overrides,
})
const progress = new Progress(join(dir, 'core.db'), { workspaceId: 'mock-research', deviceId: 'local', tools: [] })
const samples = []
try {
  for (const name of ['research', 'ordinary', 'personal']) {
    const research = name !== 'ordinary'
    const personal = name === 'personal'
    const goal = '【模拟】' + (research ? '调研收款工具' : '人工选择会场')
    const raw = { name: goal, goal, success: '签收一页建议', minutes: 9, mode: 'delivery', limitation: '', nodes: [
      node({ title: '【模拟】准备材料', instruction: research ? '提取月费、到账天数及原始报价' : '准备会场说明', purpose: 'material', reusable: true }),
      node({ title: '【模拟】选择方案', instruction: '选择合适方案', capability: 'human.choose', purpose: 'none',
        choices: research ? ['工具A', '工具B'] : ['室内', '室外'], depends: [1],
        researchEvidenceNodeIds: research ? ['n1'] : null, requireUserDecision: personal }),
      node({ depends: [2] }),
    ] }
    const response = value => ({ value, model: 'mock-research', session: null, usage: null, cost: null })
    const model = async (prompt, schema) => {
      if ('nodes' in schema.properties) {
        assert.ok(schema.properties.nodes.items.required.includes('researchEvidenceNodeIds'))
        assert.ok(!prompt.includes(material.evidence[0].summary))
        return response(raw)
      }
      if ('evidenceComparable' in schema.properties) {
        return response({
          evidenceComparable: true, missingEvidence: [], conflicts: [], usedHardConstraints: [], usedPreferences: [], excludedOptions: [],
          preferenceComparisons: material.priorities.map(({id}) => ({ priorityId: id, topOptionId: 'A', ranking: ['A', 'B'], reason: '报价、到账均优' })),
          recommendedOptionId: 'A', conditionalConclusion: '', basis: { summary: '工具A两项都占优', columns: ['工具'], rows: [['工具A'], ['工具B']], sourceIds: material.evidence.map(e => e.id) },
          tradeoffQuestion: { prompt: '', recommendation: '', hint: '', options: [] }, withdrawalReason: '', nodeAssessments: [],
        })
      }
      if (!research) {
        assert.ok('text' in schema.properties && !prompt.includes(material.evidence[0].summary))
        return response({ text: '【模拟】可选择室内、室外' })
      }
      assert.equal(schema.additionalProperties, false)
      assert.deepEqual(schema.required, ['options', 'priorities', 'evidence'])
      assert.ok(material.evidence.every(e => prompt.includes(e.summary) && prompt.includes(e.source)))
      return response(material)
    }
    const options = { file: join(dir, name + '.db'), progress }
    let p = planner(model, ['human.signoff', 'verify.review'], options)
    const draft = await p.plan(goal, { materials })
    const revision = await p.revise('【模拟】保留来源和选择范围')
    p.close()
    p = planner(model, ['human.signoff', 'verify.review'], options)
    assert.deepEqual(p.current().draft, revision)
    const plan = toProgress(revision)
    for (const d of [draft, revision, plan]) {
      assert.deepEqual(d.nodes[1].researchEvidenceNodeIds, research ? ['n1'] : undefined)
      assert.equal(d.nodes[1].requireUserDecision, personal ? true : undefined)
    }
    const approval = p.confirm(revision, { requestId: 'confirm-' + name })
    const send = (actor, command, id) => progress.apply(plan.id, name + id, { actor, command }).view
    const card = send('chief', { type: 'create', plan }, 'create').cards[0]
    const active = send('user', { type: 'decide', cardId: card.id, version: card.version, approve: true }, 'approve')
    send('system', { type: 'dispatch', nodeId: 'n1', revision: active.revision }, 'dispatch')
    const packet = progress.packet(plan.id, 'n1')
    const ready = await p.execute(packet, {})
    const { artifact } = p.recover(packet, approval, ready)
    assert.equal(artifact.sha256, sha(artifact.text))
    assert.equal(ready.call.outputHash, sha(JSON.stringify({ text: artifact.text })))
    send('worker', { type: 'submit', nodeId: 'n1', runId: packet.runId, result: { summary: '【模拟】材料已提交', artifacts: [{ path: 'n1.txt', sha256: artifact.sha256 }] } }, 'submit')
    const checked = send('system', { type: 'verify', nodeId: 'n1', runId: packet.runId, ok: true, reason: '【模拟】原文校验' }, 'verify')
    let kind = 'manual'
    if (research) {
      const parsed = parseResearchMaterial(artifact.text)
      assert.deepEqual(parsed, material)
      const bundle = { ...parsed, planId: plan.id, nodeId: 'n2', evidenceVersion: 'ev-1', goal,
        hardConstraints: [], knownPreferences: [], requireUserDecision: personal }
      const unverified = await p.evaluateJudgment({ ...bundle, requireUserDecision: false })
      assert.equal(unverified.kind, 'insufficient_evidence')
      // Emulate the host's byte and identity checks using the confirmed fixture.
      for (const ev of bundle.evidence) {
        const original = revision.materials.filter(m => m.id === ev.source)
        assert.equal(original.length, 1)
        assert.equal(sha(original[0].content), original[0].sha256)
        assert.ok(original[0].content.includes(ev.summary))
        assert.equal(ev.summary, '工具' + ev.optionId + ' ' + ev.metric + ' ' + ev.value + ' ' + ev.unit + '（' + ev.definition + '）')
        ev.verified = ev.appliesToPlan = true
      }
      const outcome = await p.evaluateJudgment(bundle)
      kind = outcome.kind
      assert.equal(kind, personal ? 'ask_preference' : 'recommend')
      assert.equal(evaluateDecision(outcome.coreDecision).outcome, personal ? 'ask' : 'auto_resolve')
    }
    const projected = checked.nodes.find(n => n.id === 'n2')
    const sample = { case: name, source: 'mock_model_real_planner_core', draft: revision, toProgress: plan,
      artifact, runId: packet.runId, outputHash: ready.call.outputHash, expectedEvaluation: kind }
    samples.push(sample)
    console.log(JSON.stringify({ case: name, nodeId: 'n2', refs: plan.nodes[1].researchEvidenceNodeIds ?? [],
      projectedRefs: projected.researchEvidenceNodeIds ?? [], phaseBeforeEvaluation: projected.phase,
      cardsBeforeEvaluation: checked.cards.filter(c => c.kind === 'decision').length,
      evaluation: kind, sha256: artifact.sha256, counts: p.counts() }))
    p.close()
  }
  if (mode === '--create') writeFileSync(file, JSON.stringify(samples, null, 2) + '\n', { flag: 'wx' })
  const frozen = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(frozen.length, samples.length)
  for (const [i, row] of frozen.entries()) {
    assert.deepEqual(row.toProgress, toProgress(row.draft))
    assert.deepEqual(row.draft.nodes, samples[i].draft.nodes)
    assert.deepEqual(row.draft.materials, samples[i].draft.materials)
    assert.equal(row.artifact.text, samples[i].artifact.text)
    assert.equal(row.artifact.sha256, samples[i].artifact.sha256)
    assert.equal(row.expectedEvaluation, samples[i].expectedEvaluation)
  }
} finally {
  progress.close()
  rmSync(dir, { recursive: true, force: true })
}
