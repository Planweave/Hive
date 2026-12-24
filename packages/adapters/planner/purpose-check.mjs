import { planner, toProgress } from './planner.ts'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
const { Progress } = await import(pathToFileURL(resolve(process.argv[2])))
const baseline = process.argv[3] === 'baseline'
const cases = ['human', 'review', 'signoff', 'material']
for (const scenario of cases) {
  const progress = new Progress(':memory:', {
    workspaceId: 'mock',
    deviceId: 'test',
    tools: [{ id: 'verify.review', tags: [] }],
  })
  let hasPurpose
  const model = async (prompt, schema) => {
    if ('ambiguous' in schema.properties) {
      return {
        model: 'fixture',
        session: null,
        usage: null,
        cost: null,
        value: {
          ambiguous: false,
          question: '',
          choices: [],
          patches: [],
          suggestions: [
            {
              action: 'add',
              targetNodeId: '',
              summary: '增加产出可交付成品的步骤',
              reason: '当前仅有素材节点，交付型计划缺少成品',
            },
          ],
          reason: '不能自动把明确标注的素材改为成品，建议由用户决定是否增补成品步骤',
        },
      }
    }
    const spec = schema.properties.nodes.items
    hasPurpose = spec.required.includes('purpose')
    const nodes = []
    function add(title, capability, purpose, policy = '反馈') {
      const node = {
        title,
        instruction: title,
        capability,
        policy,
        modelTier: 'cheap',
        why: '按本人要求',
        gate: '核对依据',
        choices: [],
        seconds: 0,
        reusable: null,
        optionExclusive: false,
        exclusiveForOptionId: null,
        exclusiveDecisionNodeId: null,
        requiresExplicitAuthorization: false,
        requireUserDecision: false,
        researchEvidenceNodeIds: [],
        minutes: 1,
        depends: nodes.length ? [nodes.length] : [],
      }
      if (hasPurpose) {
        assert.ok(spec.properties.purpose.enum.includes(purpose))
        node.purpose = purpose
      }
      assert.deepEqual(Object.keys(node).sort(), spec.required.toSorted())
      nodes.push(node)
    }
    add('素材', 'ai.compose', 'material', '交付')
    if (scenario !== 'material') add('成稿', 'ai.compose', 'deliverable')
    if (['human', 'material'].includes(scenario)) add('本人记录', 'human.choose', 'none')
    else add('校验', 'verify.review', 'check')
    if (scenario === 'signoff') add('签收', 'human.signoff', 'none')
    return {
      model: 'fixture',
      session: null,
      usage: null,
      cost: null,
      value: {
        name: '【模拟】' + scenario,
        goal: '交付反馈稿',
        success: '签收正文',
        minutes: 4,
        mode: 'delivery',
        limitation: '',
        nodes,
      },
    }
  }
  const p = planner(model, ['verify.review', 'human.signoff'])
  try {
    const draft = await p.plan('【模拟】交付反馈稿')
    const plan = toProgress(draft)
    assert.equal(plan.ruleVersion, 'hive-v1')
    const view = () => progress.show(plan.id)
    const send = (actor, command) => progress.apply(plan.id, randomUUID(), { actor, command })
    send('chief', { type: 'create', plan })
    assert.equal(view().ruleVersion, 'hive-v1')
    const g0 = view().cards[0]
    if (!baseline && scenario === 'material') {
      assert.equal(draft.validation.canConfirm, false)
      assert.equal(draft.validation.status, 'needs_revision')
      assert.throws(() => p.confirm(draft), /VALIDATION_REQUIRED/)
      assert.throws(
        () => send('user', { type: 'decide', cardId: g0.id, version: g0.version, approve: true }),
        /VALIDATION_REQUIRED/,
      )
      assert.equal(view().stage, 'draft')
      assert.deepEqual(view().dispatchable, [])
      assert.equal(view().executionCount, 0)
      console.log(
        JSON.stringify({
          name: plan.name,
          hasPurpose,
          ruleVersion: view().ruleVersion,
          nodes: plan.nodes.map((n) => [n.title, n.policy, n.purpose]),
          stage: view().stage,
          blockedAtConfirm: true,
          paths: [],
          signed: [],
        }),
      )
      continue
    }
    p.confirm(draft)
    send('user', { type: 'decide', cardId: g0.id, version: g0.version, approve: true })
    for (const n of plan.nodes) {
      if (n.kind === 'signoff') break
      const nodeId = n.id
      if (n.kind === 'user') {
        send('user', { type: 'done', nodeId, version: 1, note: '【模拟】已记录' })
        continue
      }
      send('system', { type: 'dispatch', nodeId, revision: view().revision })
      const { runId } = progress.packet(plan.id, nodeId)
      const sha256 = createHash('sha256').update(n.title).digest('hex')
      send('worker', {
        type: 'submit',
        nodeId,
        runId,
        result: { summary: n.title, artifacts: [{ path: n.title + '.txt', sha256 }] },
      })
      send('system', { type: 'verify', nodeId, runId, ok: true, reason: '【模拟】已核实' })
    }
    const card = view().cards.find((c) => c.kind === 'signoff')
    const paths = card?.manifest.map((x) => x.path) ?? []
    if (!baseline) {
      assert.equal(hasPurpose, true)
      assert.deepEqual(paths, ['成稿.txt'])
      {
        const decide = (previewed) =>
          send('user', {
            type: 'decide',
            cardId: card.id,
            version: card.version,
            approve: true,
            previewed,
          })
        assert.throws(() => decide([]), /PREVIEW_MISMATCH/)
        const text = view().nodes.find((n) => n.id === 'n2').outputs[0]
        decide([{ nodeId: 'n2', runId: text.runId, version: text.version, ...text.artifacts[0] }])
        assert.equal(view().stage, 'signed')
        assert.deepEqual(
          view().signed[0].outputs.map((o) => o.summary),
          ['成稿'],
        )
      }
    }
    console.log(
      JSON.stringify({
        name: plan.name,
        hasPurpose,
        nodes: plan.nodes.map((n) => [n.title, n.policy, n.purpose]),
        stage: view().stage,
        paths,
        ...(!baseline && { signed: view().signed.flatMap((s) => s.outputs.map((o) => o.summary)) }),
      }),
    )
  } finally {
    p.close()
    progress.close()
  }
}
