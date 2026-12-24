import { createHash } from 'node:crypto'
import { planner, toProgress } from './planner.ts'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'

const { Progress } = await import(pathToFileURL(resolve(process.argv[2])))
const results = []
for (const [mode, withFiles] of [
  ['delivery', false],
  ['outcome', false],
  ['delivery', true],
]) {
  const progress = new Progress(':memory:', { workspaceId: 'mock', deviceId: 'test' })
  const name = withFiles
    ? '【模拟】交付两件成品'
    : mode === 'delivery'
      ? '【模拟】交付邀请函'
      : '【模拟】本人记录回访'
  const model = async () => ({
    model: 'fixture',
    usage: null,
    cost: null,
    session: null,
    value: {
      name,
      goal: name,
      success: mode === 'delivery' ? '可预览成品' : '本人已记录',
      mode,
      minutes: 1,
      limitation: '',
      nodes: [
        {
          title: withFiles ? '撰写' : '本人补材料',
          instruction: withFiles ? '写邀请与议程' : '本人填写',
          purpose: withFiles ? 'deliverable' : 'none',
          capability: withFiles ? 'ai.compose' : 'human.choose',
          modelTier: 'cheap',
          policy: '反馈',
          why: '需要本人',
          gate: '记录完成',
          choices: [],
          seconds: 0,
          minutes: 1,
          depends: [],
        },
      ],
    },
  })
  const p = planner(model)
  const draft = await p.plan(name)
  const plan = toProgress(draft)
  assert.equal(plan.mode, mode)
  assert.equal(plan.nodes[0].purpose, withFiles ? 'deliverable' : undefined)
  const send = (actor, command) => progress.apply(plan.id, crypto.randomUUID(), { actor, command })
  const show = () => progress.show(plan.id)
  try {
    assert.equal(plan.ruleVersion, 'hive-v1')
    send('chief', { type: 'create', plan })
    assert.equal(show().ruleVersion, 'hive-v1')
    const card = show().cards.find((c) => c.kind === 'plan')
    if (mode === 'delivery' && !withFiles) {
      // Hive v1: invalid delivery draft with zero deliverables MUST be blocked before confirmation & execution.
      assert.equal(draft.validation.canConfirm, false)
      assert.throws(() => p.confirm(draft), /VALIDATION_REQUIRED/)
      assert.throws(
        () => send('user', { type: 'decide', approve: true, cardId: card.id, version: card.version }),
        /VALIDATION_REQUIRED/,
      )
      assert.equal(show().stage, 'draft')
      assert.deepEqual(show().dispatchable, [])
      assert.equal(show().executionCount, 0)
    } else if (card) {
      p.confirm(draft)
      send('user', { type: 'decide', approve: true, cardId: card.id, version: card.version })
    }
    if (show().nodes[0].phase === 'waiting_user')
      send('user', { type: 'done', nodeId: 'n1', version: 1, note: '【模拟】已记录' })
    if (withFiles) {
      send('system', { type: 'dispatch', nodeId: 'n1', revision: show().revision })
      const { runId, nodeId } = progress.packet(plan.id, 'n1')
      const files = new Map([
        ['invite.txt', '【模拟】秋日读书会，欢迎参加。'],
        ['agenda.txt', '【模拟】先读书，再交流。'],
      ])
      const sha = (body) => createHash('sha256').update(body).digest('hex')
      const artifacts = Array.from(files, ([path, text]) => ({ path, sha256: sha(text) }))
      send('worker', { type: 'submit', runId, nodeId, result: { summary: name, artifacts } })
      send('system', { type: 'verify', runId, nodeId, ok: true, reason: '【模拟】核对通过' })
      const sign = show().cards.find((c) => c.kind === 'signoff')
      assert.equal(sign.manifest.length, 2)
      const accept = (previewed) =>
        send('user', {
          type: 'decide',
          approve: true,
          cardId: sign.id,
          version: sign.version,
          previewed,
        })
      assert.throws(() => accept(sign.manifest.slice(0, 1)), /PREVIEW_MISMATCH/)
      assert.equal(show().stage, 'active')
      assert.equal(show().signed.length, 0)
      const previewed = sign.manifest.map((item) => {
        assert.equal(sha(files.get(item.path)), item.sha256)
        return item
      })
      accept(previewed)
      assert.deepEqual(show().signed[0].previewed, previewed)
    }
    results.push({
      name,
      mode,
      stage: show().stage,
      feedback: show().feedback,
      cards: show().cards.map((c) => c.kind),
      signed: show().signed.length,
    })
  } finally {
    p.close()
    progress.close()
  }
}
console.log(JSON.stringify(results))
assert.equal(results[0].stage, 'draft')
assert.equal(results[1].stage, 'completed')
assert.ok(results.every((r) => !r.cards.includes('signoff')))
assert.deepEqual(
  results.map((r) => r.signed),
  [0, 0, 1],
)
assert.equal(results[2].stage, 'signed')

// Reuse the completed human step, then reject G0 once more before anyone works.
// Old builds reset the version to 1 on the second redraft, accepting an old receipt.
const core = new Progress(':memory:', { workspaceId: 'mock', deviceId: 'test' })
try {
  const id = 'round3'
  const node = {
    id: 'n1',
    title: '本人补材料',
    kind: 'user',
    instruction: '本人填写',
    policy: '反馈',
    why: '本人确认',
    gate: '资料齐备',
    dependsOn: [],
  }
  const plan = { id, name: '【模拟】重拟版本', goal: '交付', success: '实际成品', nodes: [node] }
  const send = (actor, command) => core.apply(id, crypto.randomUUID(), { actor, command })
  const view = () => core.show(id)
  const approve = (approve) => {
    const card = view().cards.find((c) => c.kind === 'plan')
    send('user', {
      type: 'decide',
      cardId: card.id,
      version: card.version,
      approve,
      note: '【模拟】核对方案',
    })
  }
  const done = (version) =>
    send('user', { type: 'done', nodeId: 'n1', version, note: '【模拟】资料' })
  send('chief', { type: 'create', plan: { ...plan, mode: 'delivery' } })
  approve(true)
  done(1)
  assert.equal(view().stage, 'redraft')
  const versions = [view().nodes[0].version]
  // At the core boundary omission must preserve the previous mode.
  for (const accept of [false, true]) {
    send('chief', { type: 'redraft', plan })
    assert.equal(view().stage, 'draft')
    assert.equal(view().dispatchable.length, 0)
    versions.push(view().nodes[0].version)
    approve(accept)
  }
  let stale
  try {
    done(1)
    stale = 'accepted'
  } catch (e) {
    stale = e.message
  }
  console.log(JSON.stringify({ name: plan.name, versions, mode: view().mode, stale }))
  assert.deepEqual(versions, [1, 2, 2])
  assert.equal(stale, 'NOT_TODO')
  assert.equal(view().mode, 'delivery')
  done(2)
  assert.equal(view().stage, 'redraft')
} finally {
  core.close()
}
