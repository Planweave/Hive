import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { Service } from '../../../dist/connect/app/daemon/service.js'
import { listen } from '../../../dist/connect/app/daemon/http.js'
import { client } from '../../../dist/connect/app/web/client.js'

export const meta = (revision) => ({ requestId: crypto.randomUUID(), revision })
export async function fixture(
  model,
  source = '【模拟】模型桩 · 真实本机 HTTP 和进度库',
  dir = mkdtempSync(join(tmpdir(), 'hive-simulation-')),
  options = undefined,
) {
  // Only opt in for old model stubs that predate the submitted-output review
  // schema. Preserve all execution responses and assertions. Trial tests supply
  // their own model and separately exercise malformed, interrupted and paid usage.
  const legacy = process.env.HIVE_LEGACY_REVIEW_FIXTURE === '1'
  const service = new Service(dir, legacy ? withReview(model) : model, source, true, {
    simulation: true,
    ...options,
  })
  const host = await listen(service)
  const headers = {
    authorization: 'Bearer ' + host.token,
    'content-type': 'application/json',
    origin: host.url,
  }
  const post = async (path, body = {}) => {
    const res = await fetch(host.url + '/api/' + path, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
    const value = await res.json()
    if (!res.ok) throw Error(value.error)
    return value
  }
  const info = await post('info')
  const ui = client(post, info.source, info.capabilities)
  const read = async () => (await ui.list())[0]
  const wait = async (condition, ms = 3000) => {
    const end = Date.now() + ms
    do {
      const p = await read()
      if (condition(p)) return p
      if (p.needsReview || p.nodes.some((n) => n.phase === 'failed'))
        throw Error(JSON.stringify(p.nodes.map((n) => [n.id, n.blocker])))
      await delay(ms > 3000 ? 500 : 15)
    } while (Date.now() < end)
    throw Error('超时')
  }
  return { ui, headers, service, post, read, wait, dir, ...host }
}
export function decision(card, approve = true, note, targets) {
  return {
    actor: 'user',
    command: { type: 'decide', cardId: card.id, version: card.version, approve, note, targets },
  }
}

export function node(title, depends = [], policy = '交付', choices = null) {
  return {
    title,
    instruction: title,
    minutes: 1,
    depends,
    policy,
    why: '需验证',
    gate: '本人审核',
    capability: choices ? 'human.choose' : 'ai.compose',
    choices: choices ?? [],
    seconds: 0,
    modelTier: 'cheap',
  }
}
export function v1Node(
  title,
  depends = [],
  policy = '交付',
  choices = null,
  purpose = choices ? 'none' : 'deliverable',
) {
  return {
    ...node(title, depends, policy, choices),
    purpose,
  }
}
function withReview(model) {
  return async (prompt, schema, tier) => {
    if (!schema.properties.sourceNodeId) return model(prompt, schema, tier)
    const data = JSON.parse(prompt.split('\n').at(-1))
    const own = data.candidates.find((c) => c.nodeId === data.targetNodeId)
    assert(own?.text.trim())
    return {
      model: 'review-mock',
      session: null,
      usage: null,
      cost: null,
      value: {
        status: 'pass',
        sourceNodeId: null,
        instruction: null,
        help: null,
        reason: '【模拟】已核对目标成品正文，内容仍需本人验收。',
        evidence: [{ nodeId: own.nodeId, quote: own.text.trim().slice(0, 80) }],
      },
    }
  }
}

export function reviewedMock(...args) {
  return withReview(mock(...args))
}

export function mock(nodes, compose = async () => ({ text: '【模拟】结果' }), mode = 'delivery') {
  let count = 0
  return async (prompt, schema) => {
    let value
    if (schema.properties.nodes) {
      value = {
        name: '【模拟】邀请函',
        goal: '【模拟】写邀请函',
        minutes: 3,
        success: '可预览',
        mode,
        limitation: '',
        nodes,
      }
    } else if (schema.properties.patches) {
      // Planning repair schema: do NOT route to compose execution counter!
      value = { ambiguous: false, question: '', choices: [], patches: [], suggestions: [], reason: '' }
    } else {
      value = await compose(prompt, ++count)
    }
    return { model: 'mock', session: null, cost: null, usage: null, value }
  }
}
export function sign(plan) {
  const card = plan.cards.find((c) => c.kind === 'signoff')
  const request = decision(card)
  request.command.previewed = card.manifest.map((ref) => {
    const n = plan.nodes.find((n) => n.id === ref.nodeId)
    const output = n.outputs.find((o) => o.runId === n.current && o.version === ref.version)
    const file = output.artifacts.find((a) => a.sha256 === ref.sha256 && a.path === ref.path)
    if (!file?.text.trim() || ref.runId !== output.runId) throw Error('预览不完整')
    return { ...ref }
  })
  return request
}

export function retryMeta(p) {
  const card = p.cards.find((c) => c.kind === 'recovery')
  const { oldRunId, runIds } = card.recovery
  return {
    ...meta(p.revision),
    confirmedStopped: true,
    evidenceDigest: card.recoveryEvidence.evidenceDigest,
    oldRunId,
    stoppedRunIds: [...runIds],
  }
}

// Core 3 rejects retrofitting a normal human choice with research at runtime. Keep these old
// fixtures as negative controls. Positive cases use real source-bound plans in candidate-*.mjs.
export const legacyCore2 = process.env.HIVE_REPLAY_CORE2 === '1'
export const oldChoiceTitle = (name) =>
  legacyCore2
    ? name
    : '普通选择禁止强制改为调研 · 旧样本 ' + (name.startsWith('01/08') ? name : name.split(' ')[0])
export async function rejectOrdinaryResearch(f, planId, nodeId, action) {
  const progress = f.service.store.progress
  const before = progress.events(planId)
  const current = progress.show(planId)
  const node = current.nodes.find((n) => n.id === nodeId)
  assert.equal(node.kind, 'decision')
  assert(!node.researchEvidenceNodeIds?.length)
  assert.equal(node.phase, 'waiting_human')
  assert(!node.decision)
  await assert.rejects(Promise.resolve().then(action), (error) => error.code === 'BAD_DECISION')
  assert.deepEqual(progress.events(planId), before)
  const after = progress.show(planId)
  assert.deepEqual(after.cards, current.cards)
  assert.equal(after.nodes.find((n) => n.id === nodeId).answer, undefined)
}
