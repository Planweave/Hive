// Exercise the real structured planner and source extraction with fabricated
// quote IDs and excerpts. Do not use this script with user-supplied inputs.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { hermes } from './model.ts'
import { planner, parseResearchMaterial, toProgress } from './planner.ts'

const { Progress } = await import(pathToFileURL(resolve(process.argv[2])))
const [fixture] = JSON.parse(readFileSync(new URL('./test/fixtures/v1-rework2/research/pairs.json', import.meta.url)))
const materials = fixture.draft.materials
const sha = text => createHash('sha256').update(text).digest('hex')
const dir = mkdtempSync(join(tmpdir(), 'live-research-'))
const progress = new Progress(join(dir, 'core.db'), {
  workspaceId: 'mock-live-research', deviceId: 'local', tools: [],
})
const live = hermes()
const calls = []
const model = async (prompt, schema, tier) => {
  const extracting = !!schema.properties.evidence
  assert.equal(prompt.includes(materials[0].content.split('\n')[0]), extracting)
  const result = await live(prompt, schema, tier)
  const entry = { kind: extracting ? 'research-material' : 'plan', model: result.model, session: result.session, usage: result.usage }
  if (schema.properties.nodes) {
    entry.nodes = result.value.nodes.map(n => {
      assert.deepEqual(Object.keys(n).sort(), [...schema.properties.nodes.items.required].sort())
      return { capability: n.capability, purpose: n.purpose, refs: n.researchEvidenceNodeIds,
        reusable: n.reusable, requiresExplicitAuthorization: n.requiresExplicitAuthorization, requireUserDecision: n.requireUserDecision }
    })
  }
  calls.push(entry)
  console.log(JSON.stringify(entry))
  return result
}
const p = planner(model, [], { file: join(dir, 'planner.db'), progress })
try {
  const baseline = '【模拟】用已提供的两份虚构报价做工具选型调研，按月费和到账天数分别比较，最终给我一页建议。只分三个串行步骤。第一步由 AI 按原文逐行提取四项数据，作为调研材料，候选标识 A 对应工具A，B 对应工具B。第二步根据第一步的调研材料确定推荐，结论有分歧才让我选择（human.choose 两个选项工具A、工具B）。第三步形成成品建议。不联网，不对外操作。'
  const personal = process.argv[4] === '--personal'
  const goal = personal ? baseline.replace('结论有分歧才让我选择', '无论推荐是否一致都由我亲自决定') : baseline
  const draft = await p.plan(goal, { materials, denyToolTags: ['external_write', 'purchase'] })
  const plan = toProgress(draft)
  if (personal) {
    const pick = node => ({ kind: node.kind, researchEvidenceNodeIds: node.researchEvidenceNodeIds ?? [],
      requireUserDecision: node.requireUserDecision ?? false })
    const result = { source: 'real_hermes_synthetic_quotes', baseline, goal,
      materials: materials.map(({ id, sha256 }) => ({ id, sha256 })), calls,
      draft: draft.nodes.map(pick), toProgress: plan.nodes.map(pick), counts: p.counts() }
    writeFileSync(process.argv[3], JSON.stringify(result, null, 2) + '\n', { flag: 'wx' })
    console.log(JSON.stringify(result))
    assert.equal(calls.length, 1)
    assert.deepEqual(result.draft, result.toProgress)
    assert.equal(plan.nodes[1].requireUserDecision, true)
    assert.deepEqual(plan.nodes[1].researchEvidenceNodeIds, ['n1'])
  } else {
    assert.deepEqual(plan.nodes[1].researchEvidenceNodeIds, ['n1'])
    assert.ok(!plan.nodes[1].requireUserDecision)
    const approval = p.confirm(draft, { requestId: 'mock-confirm' })
    const send = (actor, command) => progress.apply(plan.id, command.type, { actor, command }).view
    const card = send('chief', { type: 'create', plan }).cards[0]
    const view = send('user', { type: 'decide', approve: true, cardId: card.id, version: card.version })
    send('system', { type: 'dispatch', nodeId: 'n1', revision: view.revision })
    const packet = progress.packet(plan.id, 'n1')
    const ready = await p.execute(packet, {})
    const { artifact } = p.recover(packet, approval, ready)
    assert.equal(artifact.sha256, sha(artifact.text))
    const parsed = parseResearchMaterial(artifact.text)
    console.log(JSON.stringify({ material: parsed, digest: artifact.sha256 }))
    assert.equal(parsed.options.length, 2)
    assert.equal(parsed.priorities.length, 2)
    assert.equal(parsed.evidence.length, 4)
    const checked = parsed.evidence.map(e => {
      const originals = materials.filter(m => m.id === e.source || m.sha256 === e.source)
      assert.equal(originals.length, 1)
      const source = originals[0]
      assert.equal(source.sha256, sha(source.content))
      assert.ok(source.content.includes(e.summary) && e.summary.includes('工具' + e.optionId))
      assert.ok(e.summary.includes(e.metric) && e.summary.includes(String(e.value)) && e.summary.includes(e.unit))
      assert.ok(!('verified' in e || 'appliesToPlan' in e))
      return { id: e.id, source: e.source, optionId: e.optionId, foundInOriginal: true }
    })
    console.log(JSON.stringify({ checked, sha256: artifact.sha256, counts: p.counts() }))
    writeFileSync(process.argv[3], JSON.stringify({
      source: 'real_hermes_synthetic_quotes', calls, checked, counts: p.counts(), planId: plan.id, artifact,
    }, null, 2) + '\n')
  }
} finally {
  p.close()
  progress.close()
  rmSync(dir, { recursive: true, force: true })
}
