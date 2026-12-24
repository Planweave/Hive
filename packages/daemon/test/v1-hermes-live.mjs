/**
 * Hive v1 真实本机 Hermes 小规模【模拟】抽检脚本（与模型桩严格分列）
 *
 * 仅使用虚构小目标（【模拟】），不访问真实用户数据、不联网外发、不做外部提交或付费操作。
 * 依赖本机已安装的 .hive-python/bin/python + hermes-agent + 已登录 Codex，
 * 以及三组修订清单合包后的完整 hive-v1 toProgress/Progress 链路。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { hermes } from '../../../dist/connect/app/adapters/planner/model.js'
import { fixture, meta, sign } from './fixture.mjs'

const root = resolve(import.meta.dirname, '../../..')
const python = process.env.HIVE_TEST_PYTHON || join(root, '.hive-python/bin/python')
assert(existsSync(python), '本机 .hive-python 环境未安装，无法执行真实 Hermes 抽检')

const OUT_DIR = process.env.HIVE_LIVE_OUT || join(root, 'dist/v1-evidence')
mkdirSync(OUT_DIR, { recursive: true })

const source = '【模拟】隔离空间 · 真实本机 Hermes 小规模虚构目标抽检 · 无外部操作'
const f = await fixture(hermes({}, python), source)
try {
  const goal = '【模拟】写一句春日读书会邀请函，不联网、不发送，只交付一段中文短文案'
  const d1 = await f.ui.plan(goal, meta())
  writeFileSync(join(OUT_DIR, 'draft1.json'), JSON.stringify(d1,null,2))
  assert.equal(d1.origin, 'new')
  assert.equal(d1.ruleVersion, 'hive-v1')
  assert.equal(d1.executionCount, 0)

  const d2 = await f.ui.revise('控制在二十五字以内，保持仅交付一段邀请文案', {
    planId: d1.id,
    ...meta(d1.revision),
  })
  writeFileSync(join(OUT_DIR, 'draft2.json'), JSON.stringify(d2,null,2))
  assert.equal(d2.revision, 2)
  assert.equal(d2.validation.canConfirm, true)

  const cm = meta()
  const approval = await f.ui.confirm(d2, cm)
  assert.deepEqual(await f.ui.confirm(d2, cm), approval)

  const ready = await f.wait((p) => p.cards.some((c) => c.kind === 'signoff'), 120000)
  const signReceipt = await f.ui.decide(ready.id, sign(ready), meta(ready.revision))
  const finalView = await f.read()
  writeFileSync(join(OUT_DIR, 'final.json'), JSON.stringify({finalView,events:f.service.store.progress.events(d2.id)},null,2))
  assert.equal(finalView.stage, 'signed')
  assert.equal(finalView.signed.length, 1)

  const out = {
    executedAt: new Date().toISOString(),
    source,
    goal,
    draftV1: { id: d1.id, revision: d1.revision, planningCalls: d1.planningCalls, validation: d1.validation },
    draftV2: { id: d2.id, revision: d2.revision, planningCalls: d2.planningCalls, validation: d2.validation, deliverables: d2.deliverables },
    approval,
    signReceipt,
    finalStage: finalView.stage,
    signedOutputs: finalView.signed[0].outputs,
  }
  writeFileSync(join(OUT_DIR, 'hermes-live.json'), JSON.stringify(out, null, 2) + '\n')
  console.log('PASS real Hermes small fictional 【模拟】 check -> dist/v1-evidence/hermes-live.json')
} finally {
  f.close()
}
