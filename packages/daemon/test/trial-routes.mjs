// 【模拟】沿用冻结的两条路线及原报价。用户选路和预览操作走正式 HTTP。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fixture, meta, v1Node, decision, sign } from './fixture.mjs'
import { caseData, startCase, chosen, signedReady, save, result, waitUntil } from './candidate-fixture.mjs'
const sha = (s) => createHash('sha256').update(s).digest('hex')
const raw = readFileSync(process.argv[2])
assert.equal(sha(raw), '9ff8ff58df40ab3d154d0754f8aa2494502ed42a569c172bc1ff43e56475cb7b')
for (const chosenPath of raw.toString().trim().split('\n').map(JSON.parse)) {
  const { source, omitted, manual, choice, name } = chosenPath
  const data = caseData(name, { hard: true, different: true })
  const { row, model } = data
  row.source += '。路线来自 planner-v2/routes-v2 对照，模型响应按正式提交的引用生成。'
  row.goal =
    '【模拟】请先让我从甲乙中选择一条核对路线，核对两款工具的月费和到账天数，交付建议。必须当天到账。'
  row.comparison = chosenPath
  row.reviews = []
  row.writes = []
  row.states = []
  row.routeInput = []
  const route = (option) => ({
    ...v1Node('核对' + option, [1], '探索', null, 'material'),
    optionExclusive: true,
    exclusiveForOptionId: option,
    exclusiveDecisionNodeId: 'n1',
  })
  let f
  data.model = async (prompt, schema, tier) => {
    const s = schema.properties
    if (s.sourceNodeId) {
      const ctx = JSON.parse(prompt.split('\n').at(-1))
      const round = chosenPath.rounds[row.reviews.length]
      const expected = round.checked
      const n = ctx.candidates.find((c) => c.nodeId === (expected.sourceNodeId || ctx.targetNodeId))
      assert(n)
      assert(!ctx.candidates.some((c) => c.nodeId === omitted))
      const value = {
        status: expected.status,
        sourceNodeId: expected.sourceNodeId,
        reason: expected.reason,
        instruction: expected.instruction,
        help: expected.help,
        evidence: [{ nodeId: n.nodeId, quote: n.text.slice(0, 54) }],
      }
      row.reviews.push({ ctx, value })
      return result(value)
    }
    if (s.nodes) {
      const p = await model(prompt, schema, tier)
      p.value.nodes = [
        v1Node('决定核对路线', [], '反馈', ['甲', '乙'], 'none'),
        route('甲'),
        route('乙'),
        {
          ...v1Node('确定推荐', [2, 3], '反馈', ['工具A', '工具B'], 'none'),
          researchEvidenceNodeIds: ['n2', 'n3'],
        },
        v1Node('交付选型建议', [2, 3, 4]),
      ]
      return p
    }
    if (s.text) {
      const ctx = JSON.parse(prompt.split('\n').at(-1))
      row.writes.push(ctx)
      return result({ text: '【模拟】按已核实的当天到账门槛，推荐工具B。工具B到账天数为0天，月费300元。' })
    }
    if (s.evidence) row.routeInput.push(JSON.parse(prompt.split('\n').at(-1)))
    return model(prompt, schema, tier)
  }
  const capture = async (label) => {
    const p = await f.read()
    const events = f.service.store.progress.events(p.id)
    const { key } = f.service.store.latest(p.id)
    const engine = f.service.planning.open(key)
    row.states.push({ label, p, events, counts: engine.counts(), calls: engine.callLog() })
    return p
  }
  const end = async (label) => {
    await waitUntil(async () => {
      const p = await f.read()
      return (
        !f.service.isBusy() &&
        (signedReady(p) ||
          p.nodes.some((n) => n.phase === 'failed' || n.researchError) ||
          p.corrections?.some((c) => c.status === 'needs_user'))
      )
    }, 4000)
    return capture(label)
  }
  try {
    f = await startCase(data)
    const open = await f.wait(chosen)
    const c = chosen(open)
    assert.equal(c.nodeId, 'n1')
    const args = [open.id, decision(c, true, choice), meta(open.revision)]
    row.requests.push(['decide', ...args])
    row.selected = await f.ui.decide(...args)
    let p = await end('首个可见结果')
    assert(
      signedReady(p),
      p.nodes.map((n) => [n.phase, n.blocker, n.researchError]),
    )
    if (manual) {
      const old = sign(p)
      const act = {
        nodeId: source,
        action: 'revise',
        instruction: chosenPath.rounds[1].instruction,
        revision: p.revision,
      }
      row.preview = await f.ui.previewCorrection(p.id, act)
      assert(row.preview.allowed)
      row.action = await f.ui.correctBranch(p.id, { ...act, requestId: crypto.randomUUID() })
      p = await end('人工改要求后')
      await assert.rejects(f.ui.decide(p.id, old, meta(p.revision)), /STALE_CARD/)
      assert(signedReady(p))
    }
    const active = p.nodes.find((n) => n.id === source),
      inactive = p.nodes.find((n) => n.id === omitted)
    const n4 = p.nodes[3],
      n5 = p.nodes[4]
    assert.equal(inactive.runs.length, 0)
    assert.equal(active.runs.length, 2)
    assert.equal(n5.runs.length, 2)
    assert.deepEqual(n4.researchEvidenceNodeIds, [source])
    assert.equal(row.judgeInputs.length, 2)
    assert.equal(row.writes.length, 2)
    assert.equal(row.reviews.length, 2)
    assert.notEqual(row.judgeInputs[0].evidenceVersion, row.judgeInputs[1].evidenceVersion)
    for (let i = 0; i < 2; i++) {
      const packet = n5.executions[i]
      const s = active.executions[i]
      const expected = chosenPath.rounds[i]
      const ev = sha(
        JSON.stringify([
          row.approval.approved,
          'n4',
          [[source, s.version, s.id, s.call.id, s.artifact.sha256]],
        ]),
      )
      assert.equal(ev, row.judgeInputs[i].evidenceVersion)
      assert.equal(ev, row.writes[i].researchDecisions[0].evidenceVersion)
      // The dispatch and planner call include both direct parents. Once verified,
      // raw source JSON is replaced in the writing prompt by researchDecisions.
      assert.deepEqual(
        packet.inputs.map((item) => item.id),
        expected.inputs,
      )
      assert.deepEqual(Object.keys(row.writes[i].inputs), ['n4'])
      assert.deepEqual(
        row.reviews[i].ctx.candidates.map((c) => c.nodeId),
        ['n5', source],
      )
      assert.equal(row.writes[i].researchDecisions[0].evidence.length, 4)
      for (const fact of row.writes[i].researchDecisions[0].evidence)
        assert(row.materials.find((m) => m.id === fact.source).content.includes(fact.summary))
      assert.equal(row.writes[i].researchDecisions[0].selectedOptionId, 'B')
      assert.equal(packet.approvalCardId, s.approvalCardId)
      assert.equal(
        packet.approvalCardId,
        i === 1 && manual ? row.action.eventId : active.executions[0].approvalCardId,
      )
      assert.equal(s.instruction, expected.instruction)
    }
    assert.deepEqual(
      p.cards[0].manifest.map((x) => x.runId),
      [n5.current],
    )
    const submitted = sign(p)
    const previous = structuredClone(submitted)
    previous.command.previewed[0].runId = n5.executions[0].id
    await assert.rejects(f.ui.decide(p.id, previous, meta(p.revision)))
    row.receipt = await f.ui.decide(p.id, submitted, meta(p.revision))
    const signed = await capture('签收')
    f.close()
    f = await fixture(data.model, row.source, f.dir)
    const reopened = await capture('重启')
    assert.equal(reopened.stage, 'signed')
    assert.equal(reopened.revision, signed.revision)
    assert.equal(row.reviews.length, 2)
    row.ok = true
  } catch (e) {
    if (f) await capture('异常').catch(() => {})
    row.error = e.stack
    process.exitCode = 1
  } finally {
    if (f) f.close()
    save(name, row)
    console.log(
      name,
      row.ok,
      row.states.at(-1)?.p.nodes.map((n) => [n.phase, n.researchError, n.feedback, n.runs.length]),
      row.error?.slice(0, 280),
    )
  }
}
