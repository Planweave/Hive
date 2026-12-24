const { chromium } = require('playwright')
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const dest = process.argv[2] || 'round3/after'
fs.mkdirSync(dest, { recursive: true })
const root = path.resolve('../../../hive-progress')
const build = fs.mkdtempSync(path.resolve(dest, 'build-'))
async function run() {
  execFileSync(root + '/node_modules/.bin/tsc', [
    '--target',
    'es2023',
    '--module',
    'nodenext',
    '--types',
    'node',
    '--typeRoots',
    root + '/node_modules/@types',
    '--strict',
    '--skipLibCheck',
    '--rootDir',
    root + '/packages/core/src',
    '--outDir',
    build,
    root + '/packages/core/src/progress/index.ts',
  ])
  const { Progress } = await import(build + '/progress/index.js')
  const db = new Progress(':memory:', {
    deviceId: 'desktop',
    workspaceId: 'mock',
    now: () => new Date().toISOString(),
    tools: [],
  })
  const browser = await chromium.launch({ channel: 'chrome' })
  try {
    const page = await browser.newPage({
      viewport: { width: 1340, height: 960 },
    })
    page.setDefaultTimeout(4000)
    const q = (s) => page.locator(s),
      shot = (s) => page.screenshot({ path: dest + '/' + s + '.png' })
    const output = '【模拟】请参加周末读书会。'
    const node = (id, title, dependsOn, extra) => ({
      id,
      title: '【模拟】' + title,
      why: '交付后记录材料',
      gate: '本人确认',
      policy: '交付',
      dependsOn,
      ...extra,
    })
    const view = () => db.show('p')
    const apply = (actor, command) =>
      db.apply('p', 'step-' + db.events('p').length, { actor, command })
    apply('chief', {
      type: 'create',
      plan: {
        id: 'p',
        mode: 'delivery',
        name: '【模拟】读书会邀约',
        goal: '签收邀请函后补充材料',
        success: '有一份签收记录和本人材料',
        nodes: [
          node('n1', '撰写邀请函', [], {
            type: 'ai',
            capability: 'ai.compose',
          }),
          node('g', '确认邀请函', ['n1'], { kind: 'signoff' }),
          node('n3', '补充收尾材料', ['g'], {
            type: 'decision',
            capability: 'human.choose',
            policy: '反馈',
            choices: [],
          }),
        ],
      },
    })
    const card = view().cards[0]
    apply('user', {
      type: 'decide',
      approve: true,
      cardId: card.id,
      version: card.version,
    })
    const runId = apply('system', {
      type: 'dispatch',
      nodeId: 'n1',
      revision: view().revision,
    }).eventId
    apply('worker', {
      type: 'submit',
      nodeId: 'n1',
      runId,
      result: {
        summary: '已生成邀请函',
        artifacts: [
          {
            path: '邀请函.md',
            sha256: createHash('sha256').update(output).digest('hex'),
          },
        ],
      },
    })
    apply('system', {
      type: 'verify',
      nodeId: 'n1',
      runId,
      ok: true,
      reason: '已检查',
      usage: { tokens: 1 },
    })
    const writes = []
    await page.exposeFunction('readPlan', () => {
      const p = view()
      p.nodes[0].outputs[0].artifacts[0].text = output
      return [p]
    })
    await page.exposeFunction('writePlan', (id, req, meta) => {
      assert.equal(meta.revision, view().revision)
      const result = db.apply(id, meta.requestId, req)
      writes.push(req.command.type)
      return {
        planId: id,
        requestId: meta.requestId,
        revision: result.view.revision,
      }
    })
    await page.addInitScript(() => {
      window.hiveService = {
        source: '【模拟】三阶段用例 · 本机 Progress 内存库',
        list: () => window.readPlan(),
        decide: window.writePlan,
        done: window.writePlan,
      }
    })
    await page.goto('http://127.0.0.1:5185/')
    await q('.review').click()
    await q('.openFile').click()
    await q('dialog[open] button').click()
    await q('.openFile').filter({ hasText: '已查看' }).waitFor()
    await q('.approve').click()
    const settled = () =>
      q('[role=status]')
        .filter({ hasText: /回读未确认|已核对服务结果/ })
        .waitFor()
    await settled()
    assert.equal(view().stage, 'active')
    assert.equal(view().signed.length, 1)
    assert.equal(view().nodes[2].phase, 'waiting_user')
    await q('#refresh').click()
    await q('[role=status]')
      .filter({ hasText: /回读未确认|已读取计划/ })
      .waitFor()
    const locked = await q('#board').evaluate((b) => b.inert)
    await shot('after-signoff')
    if (!locked) {
      await q('.review').filter({ hasText: '补材料' }).click()
      await q('aside textarea').fill('【模拟】本人材料')
      await q('.approve').click()
      await settled()
      await shot('finished')
    }
    const result = {
      source: '【模拟】Progress 内存库及独立恢复样本',
      locked,
      writes,
      stage: view().stage,
      signed: view().signed.length,
    }
    const recovery = await browser.newPage({
      viewport: { width: 1340, height: 960 },
    })
    await recovery.addInitScript(() => {
      window.sample = (mode) => {
        const runs = ['old', 'last'].map((id) => ({
          id,
          version: 1,
          end: '2026-12-22T00:10:00Z',
          reason: 'interrupted',
        }))
        const executions = runs.map((r) => ({
          ...r,
          state: 'running',
          snapshotAvailable: true,
          call: { id: r.id + '-call' },
        }))
        if (mode === 'retired' || mode === 'broken') {
          Object.assign(executions[0], {
            state: 'failed',
            retirement: {
              stoppedRunIds: ['old'],
              nextRunId: mode === 'broken' ? 'unknown' : 'last',
              approvalCardId: 'approved',
            },
          })
          executions[1].approvalCardId = 'approved'
        }
        if (mode === 'unknown') executions.shift()
        return {
          id: 'p',
          name: '【模拟】两次中断核对',
          stage: 'active',
          revision: 8,
          goal: '恢复写作',
          success: '核对全部未决调用',
          needsReview: true,
          nodes: [
            {
              id: 'a',
              title: '【模拟】撰写',
              status: 'waiting',
              phase: 'unresolved',
              kind: 'ai',
              version: 1,
              runId: 'last',
              runs,
              executions,
              needsReview: true,
            },
          ],
          cards: [
            {
              id: 'c',
              version: 3,
              kind: 'recovery',
              nodeId: 'a',
              runId: 'last',
              targets: ['a'],
              recovery: {
                action: 'manual',
                stopSource: 'user',
                runIds: ['last'],
                oldRunId: 'last',
                callId: 'last-call',
              },
            },
          ],
        }
      }
      window.mode = 'running'
      window.hiveService = {
        source: '【模拟】独立恢复样本',
        list: async () => [sample(mode)],
        decide: async () => {
          throw Error('禁止写入')
        },
      }
    })
    await recovery.goto(page.url())
    for (const mode of ['running', 'unknown', 'broken', 'retired']) {
      await recovery.evaluate((m) => (window.mode = m), mode)
      await recovery.locator('#refresh').click()
      await recovery.locator('.review').click()
      for (const box of await recovery.locator('aside input').all())
        await box.check()
      result[mode] = await recovery.locator('.retry').isEnabled()
      await recovery.screenshot({ path: dest + '/' + mode + '.png' })
    }
    const records = {}
    for (const mode of ['gap', 'model', 'retired', 'missing']) {
      const record = JSON.parse(
        fs.readFileSync(
          '../../../hive-connect/dist/connect/r2-evidence/retry-' +
            mode +
            '.json',
        ),
      )
      const plan = record.before ?? record.p ?? record
      const actual = await recovery.evaluate(async (p) => {
        const { reviewCard, toTimeline } = await import('./projection.js')
        const plan = toTimeline(p)
        return reviewCard(
          plan,
          plan.cards.find((c) => c.kind === 'recovery'),
        ).runIds
      }, plan)
      const ids = plan.nodes[0].runs.map((run) => run.id)
      assert.deepEqual(
        actual,
        mode === 'gap' ? ids : mode === 'model' ? ids.slice(-1) : [],
      )
      records[mode] = actual
    }
    fs.writeFileSync(
      dest + '/host-records.json',
      JSON.stringify(records, null, 2),
    )
    fs.writeFileSync(dest + '/result.json', JSON.stringify(result, null, 2))
    console.log(result)
    assert.equal(locked, false)
    assert.deepEqual(writes, ['decide', 'done'])
    assert.equal(result.stage, 'signed')
    assert.equal(result.signed, 1)
    assert.deepEqual(
      [result.running, result.unknown, result.broken, result.retired],
      [false, false, false, true],
    )
  } finally {
    db.close()
    await browser.close()
  }
}
run().finally(() => fs.rmSync(build, { recursive: true, force: true }))
