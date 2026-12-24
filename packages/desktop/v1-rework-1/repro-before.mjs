// Isolated BEFORE-FIX reproduction script for Hive Desktop Rework Round 1.
// Runs against the untouched v1 before-snapshot (packages/desktop/v1-rework-1/before-snapshot)
// to verify & record concrete reproducible evidence for all 12 audit items (#1-#12).

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'

const desktopDir = path.resolve(import.meta.dirname, '..')
const beforeSnapDir = path.join(desktopDir, 'v1-rework-1', 'before-snapshot')
const reproDir = path.join(desktopDir, 'v1-rework-1', 'repro')
fs.mkdirSync(reproDir, { recursive: true })

const sha = (s) => createHash('sha256').update(s).digest('hex')
const { toTimeline, reviewCard } = await import(
  path.join(beforeSnapDir, 'projection.js')
)

const evidence = []
const record = (id, item, confirmed, detail, screenshot = null) => {
  evidence.push({ id, item, confirmed, detail, screenshot })
  console.log(`${confirmed ? 'CONFIRMED' : 'REFUTED  '} [${id}] ${item}`)
}

// ==================== Part A: Pure Projection Reproductions (#6, #7) ====================
{
  // #6: Recovery prefix missing runs[0].reason & executions[first].reason mismatch
  const recPlanMissingPrefixReason = toTimeline({
    id: 'plan:rec:1',
    name: '【模拟】恢复核回缺前置原因样本',
    stage: 'active',
    revision: 8,
    needsReview: true,
    nodes: [
      {
        id: 'n:write',
        title: '【模拟】撰写返工稿',
        kind: 'ai',
        status: 'waiting',
        phase: 'unresolved',
        version: 2,
        runId: 'run-B-2',
        needsReview: true,
        runs: [
          { id: 'run-A-1', version: 1, start: '2026-12-21T01:00:00Z', end: '2026-12-21T01:05:00Z' }, // missing reason!
          { id: 'run-B-2', version: 2, start: '2026-12-21T02:00:00Z', end: '2026-12-21T02:05:00Z', reason: 'interrupted' },
        ],
        executions: [
          {
            id: 'run-A-1',
            version: 1,
            state: 'ready',
            snapshotAvailable: true,
            call: { id: 'call-A-1' },
            approvalCardId: 'card-ap-1',
            // no reason, no reconciliation -> bypassed!
          },
          {
            id: 'run-B-2',
            version: 2,
            state: 'running',
            snapshotAvailable: true,
            call: { id: 'call-B-2' },
            approvalCardId: 'card-ap-1',
            reason: 'wrong-reason', // mismatch with runs[1].reason='interrupted'
          },
        ],
        outputs: [],
      },
    ],
    cards: [
      {
        id: 'plan:rec:1:3',
        version: 3,
        kind: 'recovery',
        nodeId: 'n:write',
        runId: 'run-B-2',
        recovery: {
          action: 'manual',
          stopSource: 'user',
          oldRunId: 'run-B-2',
          callId: 'call-B-2',
          runIds: ['run-B-2'],
        },
      },
    ],
  })
  const rev6 = reviewCard(recPlanMissingPrefixReason, recPlanMissingPrefixReason.cards[0])
  console.log('DEBUG #6:', { available: rev6.available, runIds: rev6.runIds, reason: rev6.recoveryReason, cards: recPlanMissingPrefixReason.cards.length })
  record(
    '#6',
    '恢复核回前置缺 runs[0].reason 且待核实轮次 executions[1].reason 不一致却放行',
    rev6.available === true && rev6.runIds.length === 1,
    {
      beforeAvailable: rev6.available,
      beforeRunIds: rev6.runIds,
      beforeRecoveryReason: rev6.recoveryReason,
    },
  )

  // #7: Dynamic versioned preference decision card with omitted/empty node.choices & allowFreeReply:false
  const dynPlan = toTimeline({
    id: 'plan:dyn:1',
    name: '【模拟】动态有版本偏好决策样本',
    stage: 'active',
    revision: 4,
    nodes: [
      {
        id: 'n:dec',
        title: '确定推荐方案',
        kind: 'decision',
        capability: 'human.choose',
        status: 'waiting',
        phase: 'waiting_human',
        version: 1,
        // choices omitted (undefined)
      },
    ],
    cards: [
      {
        id: 'plan:dyn:1:2',
        version: 2,
        kind: 'decision',
        nodeId: 'n:dec',
        decision: {
          questionVersion: 1,
          evidenceVersion: 'ev-1',
          prompt: 'A 更省钱，B 更早到账，你选哪项？',
          allowFreeReply: false,
          options: [
            { id: 'a', label: '选 A', note: '选 A' },
            { id: 'b', label: '选 B', note: '选 B' },
          ],
          basis: { summary: '费用与速度取舍', columns: [], rows: [], sources: ['【模拟】报价'] },
        },
      },
    ],
  })
  const rev7 = reviewCard(dynPlan, dynPlan.cards[0])
  record(
    '#7',
    '动态有版本偏好决策卡省略 node.choices 且 allowFreeReply=false 被误禁用',
    rev7.available === false,
    {
      beforeAvailable: rev7.available,
      optionsCount: rev7.decision?.options?.length ?? 0,
      nodeChoices: dynPlan.nodes[0].choices,
    },
  )
}

// ==================== Part B: Real Headless Chrome Reproductions (#1-#5, #8-#12) ====================
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
}

let useStrictCsp = false
const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0]
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '')
  const fp = path.join(beforeSnapDir, rel)
  if (!fp.startsWith(beforeSnapDir) || !fs.existsSync(fp)) {
    res.writeHead(404).end('Not found')
    return
  }
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader(
    'Content-Security-Policy',
    useStrictCsp
      ? "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
      : "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  )
  res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' })
  res.end(fs.readFileSync(fp))
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const BASE_URL = `http://127.0.0.1:${server.address().port}/`

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-repro-before-'))
const bin = path.join(
  process.env.HOME,
  'Library/Caches/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell',
)
const proc = spawn(
  bin,
  [
    '--remote-debugging-pipe',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--user-data-dir=' + profile,
    'about:blank',
  ],
  { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] },
)

let msgId = 0
let buf = ''
let S = null
const cbs = new Map()
const consoleLogs = []
const cspViolations = []

const send = (method, params = {}, sid = S) =>
  new Promise((res, rej) => {
    cbs.set(++msgId, { res, rej })
    proc.stdio[3].write(
      JSON.stringify({ id: msgId, method, params, sessionId: sid || undefined }) + '\0',
    )
  })

proc.stdio[4].setEncoding('utf8')
proc.stdio[4].on('data', (d) => {
  buf += d
  const parts = buf.split('\0')
  buf = parts.pop()
  for (const p of parts) {
    if (!p) continue
    const o = JSON.parse(p)
    if (o.method === 'Runtime.consoleAPICalled') {
      const txt = o.params.args.map((a) => a.value || a.description).join(' ')
      consoleLogs.push({ type: o.params.type, txt })
    }
    if (o.method === 'Log.entryAdded') {
      const txt = o.params.entry?.text || ''
      if (/Content Security Policy|CSP|inline script/i.test(txt)) {
        cspViolations.push(txt)
      }
    }
    if (o.id && cbs.has(o.id)) {
      const cb = cbs.get(o.id)
      cbs.delete(o.id)
      o.error ? cb.rej(new Error(o.error.message)) : cb.res(o.result)
    }
  }
})

const delay = (n) => new Promise((r) => setTimeout(r, n))
const ev = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) {
    throw new Error('Eval failed: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text))
  }
  return r.result.value
}
const setSize = async (width = 1440, height = 900, mobile = false) => {
  await send('Emulation.setDeviceMetricsOverride', { width, height, mobile, deviceScaleFactor: 1 })
  await delay(140)
}
const shot = async (name) => {
  const { data } = await send('Page.captureScreenshot', { format: 'png' })
  const fp = path.join(reproDir, name)
  fs.writeFileSync(fp, Buffer.from(data, 'base64'))
  return fp
}

function buildReproStub() {
  const docText = '【模拟】隐式终态签收成品正文 v1'
  const docSha = sha(docText)
  return `(() => {
    const DAY = 86400000
    const now = Date.now()
    const dayIso = (delta) => {
      const d = new Date(now + delta * DAY)
      return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
    }
    const ts = (h) => new Date(now + h * 3600000).toISOString()

    window.__stub = {
      planCalls: 0,
      reviseCalls: 0,
      decideCalls: 0,
      failDecideOnce: false,
      delayPlanMs: 0,
      delayReviseMs: 0,
      plans: [
        {
          id: 'plan:colon:1',
          name: '【模拟】含冒号标识与系统撤回样本',
          goal: '【模拟】复现含冒号 card.id、系统撤回错标与无 nodeId 隐式签收',
          stage: 'active',
          revision: 5,
          startAt: dayIso(-2),
          endAt: dayIso(2),
          nodes: [
            {
              id: 'n:dec:1',
              title: '确定推荐方案',
              kind: 'decision',
              capability: 'human.choose',
              status: 'waiting',
              phase: 'waiting_human',
              version: 1,
              choices: ['每月省 200 元', '提前一天到账'],
              startAt: ts(-20),
              endAt: ts(10),
            },
            {
              id: 'n:withdrawn:1',
              title: '已系统撤回节点',
              kind: 'decision',
              capability: 'human.choose',
              status: 'done',
              phase: 'done',
              version: 1,
              answer: '工具 A（系统自动推荐）',
              withdrawal: {
                nodeId: 'n:withdrawn:1',
                cardId: 'plan:colon:1:1',
                questionVersion: 1,
                originalQuestion: 'A/B 二选一？',
                reason: 'A 同时更省钱且当天到账，原取舍消失',
                evidenceVersion: 'ev-2',
                actor: 'system',
                at: ts(-2),
              },
              decision: {
                questionVersion: 1,
                evidenceVersion: 'ev-2',
                allowCorrection: true,
                prompt: 'A/B 二选一？',
                options: [{ id: 'a', label: 'A', note: 'A' }, { id: 'b', label: 'B', note: 'B' }],
                basis: { summary: 'A 更优', columns: [], rows: [], sources: ['【模拟】核验表'] },
              },
              decisionRecord: {
                nodeId: 'n:withdrawn:1',
                actor: 'system',
                outcome: 'withdrawn',
                questionVersion: 1,
                evidenceVersion: 'ev-2',
                reason: '原取舍消失',
                at: ts(-2),
              },
              startAt: ts(-18),
              endAt: ts(-2),
            },
            {
              id: 'n:auto:1',
              title: '系统自动推荐节点',
              kind: 'decision',
              capability: 'human.choose',
              status: 'done',
              phase: 'done',
              version: 1,
              answer: '工具 A（自动推荐）',
              decisionRecord: {
                nodeId: 'n:auto:1',
                actor: 'system',
                outcome: 'auto_resolved',
                questionVersion: 1,
                evidenceVersion: 'ev-1',
                reason: '各偏好一致指向 A',
                at: ts(-4),
              },
              startAt: ts(-16),
              endAt: ts(-4),
            },
            {
              id: 'n:deliv:1',
              title: '选型建议成品',
              kind: 'ai',
              purpose: 'deliverable',
              status: 'done',
              phase: 'done',
              version: 1,
              current: 'run-deliv-1',
              outputs: [
                {
                  runId: 'run-deliv-1',
                  version: 1,
                  check: { ok: true },
                  artifacts: [{ path: '建议书.md', sha256: '${docSha}', text: ${JSON.stringify(docText)} }],
                },
              ],
              startAt: ts(-12),
              endAt: ts(-1),
            },
            {
              id: 'n:signoff:mile',
              title: '终态签收里程碑',
              kind: 'signoff',
              status: 'waiting',
              phase: 'waiting_human',
              version: 1,
              startAt: ts(2),
              endAt: ts(2),
            },
          ],
          cards: [
            {
              id: 'plan:colon:1:2',
              version: 2,
              kind: 'decision',
              nodeId: 'n:dec:1',
              decision: {
                questionVersion: 1,
                evidenceVersion: 'ev-1',
                prompt: 'A 每月省 200 元，B 提前一天到账？',
                allowFreeReply: true,
                allowCorrection: true,
                options: [
                  { id: 'a', label: '每月省 200 元', note: '每月省 200 元' },
                  { id: 'b', label: '提前一天到账', note: '提前一天到账' },
                ],
                basis: { summary: '取舍对比', columns: [], rows: [], sources: ['【模拟】报价'] },
              },
            },
            {
              id: 'plan:colon:1:3',
              version: 3,
              kind: 'signoff',
              // Implicit terminal signoff: NO nodeId!
              targets: ['n:deliv:1'],
              manifest: [{ nodeId: 'n:deliv:1', runId: 'run-deliv-1', version: 1, path: '建议书.md', sha256: '${docSha}' }],
            },
          ],
        },
        {
          id: 'plan:rec:2',
          name: '【模拟】中断抽屉刷新失效样本',
          goal: '【模拟】复现抽屉刷新后提交静默失效',
          stage: 'active',
          revision: 6,
          needsReview: true,
          startAt: dayIso(-1),
          endAt: dayIso(2),
          nodes: [
            {
              id: 'n:rec:1',
              title: '撰写初稿',
              kind: 'ai',
              status: 'waiting',
              phase: 'unresolved',
              version: 1,
              runId: 'run-r-1',
              needsReview: true,
              runs: [{ id: 'run-r-1', version: 1, start: ts(-6), end: ts(-5), reason: 'interrupted' }],
              executions: [
                { id: 'run-r-1', version: 1, state: 'running', snapshotAvailable: true, call: { id: 'call-r-1' }, reason: 'interrupted' },
              ],
              outputs: [],
            },
          ],
          cards: [
            {
              id: 'card-rec-single',
              version: 1,
              kind: 'recovery',
              nodeId: 'n:rec:1',
              runId: 'run-r-1',
              recovery: { action: 'manual', stopSource: 'user', oldRunId: 'run-r-1', callId: 'call-r-1', runIds: ['run-r-1'] },
            },
          ],
        },
        {
          id: 'plan:r2:archive',
          name: '【模拟】正常 R2 只读归档样本',
          goal: '【模拟】普通 R2 历史记录（readOnly=true, isolated=false）',
          stage: 'signed',
          revision: 9,
          readOnly: true,
          isolated: false,
          origin: 'history',
          ruleVersion: 'legacy-r2',
          startAt: dayIso(-6),
          endAt: dayIso(-4),
          nodes: [{ id: 'n:a', title: '归档节点', kind: 'ai', status: 'done', phase: 'done', version: 1 }],
          cards: [],
        },
        {
          id: 'plan:iso:3',
          name: '【模拟】第三轮误签异常隔离样本',
          goal: '【模拟】含 verifiableHistory.decisions 的隔离记录',
          stage: 'isolated',
          revision: 13,
          readOnly: true,
          isolated: true,
          needsReview: true,
          isolationReason: 'PREVIEW_MISMATCH',
          verifiableHistory: {
            eventCount: 13,
            errorCode: 'PREVIEW_MISMATCH',
            canReplanCopy: true,
            rawEventsSha256: '9675971a0aeb0000000000000000000000000000000000000000000000000000',
            materials: [{ name: '历史报价_模拟.xlsx', source: 'history_material' }],
            decisions: [{ nodeId: 'n:old-dec', answer: '预算不超过 500 元', status: 'needs_review' }],
          },
          nodes: [],
          cards: [],
        },
        {
          id: 'plan:q04:gap',
          name: '【模拟】Q04 缺证无卡与 0% 进度样本',
          goal: '【模拟】0% 进度与 waiting_external 缺证无 decision 卡',
          stage: 'active',
          revision: 2,
          startAt: dayIso(-1),
          endAt: dayIso(3),
          nodes: [
            {
              id: 'n:gap',
              title: '等待外部核实',
              kind: 'decision',
              status: 'waiting',
              phase: 'waiting_external',
              version: 1,
              decision: {
                questionVersion: 1,
                evidenceVersion: 'ev-0',
                basis: { summary: '缺少报价单', gap: '缺少渠道 B 正式费率', columns: [], rows: [], sources: [] },
              },
            },
          ],
          cards: [],
        },
      ],
      drafts: [
        {
          id: 'draft-rev-1',
          revision: 1,
          origin: 'new',
          ruleVersion: 'hive-v1',
          name: '【模拟】改口并发测试草稿',
          goal: '【模拟】测试改口输入与双击',
          success: '交付一页文档',
          minutes: 15,
          planningCalls: 1,
          executionCount: 0,
          validation: { status: 'valid', repairCount: 0, message: '通过', canConfirm: true },
          deliverables: [{ nodeId: 'dn1', title: '一页文档', purpose: 'deliverable' }],
          nodes: [{ id: 'dn1', title: '撰写文档', kind: 'ai', purpose: 'deliverable', status: 'planned', dependsOn: [], minutes: 15 }],
        },
      ],
    }

    window.hiveService = {
      source: '【模拟】复现桩（before-snapshot）',
      capabilities: [],
      async list() { return structuredClone(window.__stub.plans) },
      async drafts() { return structuredClone(window.__stub.drafts) },
      async plan(text, meta) {
        window.__stub.planCalls++
        if (window.__stub.delayPlanMs) await new Promise((r) => setTimeout(r, window.__stub.delayPlanMs))
        const d = {
          id: 'draft-new-' + window.__stub.planCalls,
          revision: 1,
          origin: 'new',
          ruleVersion: 'hive-v1',
          name: '【模拟】迟到生成草稿',
          goal: text,
          success: '交付文档',
          minutes: 10,
          planningCalls: 1,
          executionCount: 0,
          validation: { status: 'valid', repairCount: 0, message: '通过', canConfirm: true },
          deliverables: [{ nodeId: 'dn1', title: '文档', purpose: 'deliverable' }],
          nodes: [{ id: 'dn1', title: '撰写', kind: 'ai', purpose: 'deliverable', status: 'planned', dependsOn: [], minutes: 10 }],
        }
        window.__stub.drafts.push(d)
        return structuredClone(d)
      },
      async revise(text, meta) {
        window.__stub.reviseCalls++
        if (window.__stub.delayReviseMs) await new Promise((r) => setTimeout(r, window.__stub.delayReviseMs))
        const d = window.__stub.drafts.find((x) => x.id === meta.planId)
        if (!d || d.revision !== meta.revision) throw Error('STALE_DRAFT')
        d.revision++
        d.feedback = text
        return structuredClone(d)
      },
      async confirm(draft) {
        return { approved: 'ok', planId: draft.id, revision: draft.revision }
      },
      async decide(id, req, meta) {
        window.__stub.decideCalls++
        if (window.__stub.failDecideOnce) {
          window.__stub.failDecideOnce = false
          throw Error('瞬时网络中断')
        }
        const p = window.__stub.plans.find((x) => x.id === id)
        p.revision++
        return { requestId: meta.requestId, planId: id, revision: p.revision }
      },
      async done(id, req, meta) {
        const p = window.__stub.plans.find((x) => x.id === id)
        p.revision++
        return { requestId: meta.requestId, planId: id, revision: p.revision }
      },
      async correctDecision(id, req, meta) {
        const p = window.__stub.plans.find((x) => x.id === id)
        p.revision++
        return { requestId: meta.requestId, planId: id, revision: p.revision }
      },
    }
  })()`
}

try {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' }, null)
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }, null)
  S = sessionId
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Log.enable')
  await setSize(1440, 900, false)

  // First test #12(5): Strict CSP blocks packages/desktop/index.html inline <script type="module">!
  useStrictCsp = true
  await send('Page.navigate', { url: BASE_URL })
  await delay(450)
  const mountedUnderStrictCsp = await ev(`Boolean(window.__hiveDesktop)`)
  record(
    '#12.5',
    '原 packages/desktop/index.html 含内联 script 在严格 script-src self CSP 下无法挂载',
    mountedUnderStrictCsp === false,
    { mountedUnderStrictCsp, cspViolations: cspViolations.slice(0, 3) },
  )

  // Now allow unsafe-inline ONLY to reproduce #1-#12 on before-snapshot
  useStrictCsp = false
  await send('Page.addScriptToEvaluateOnNewDocument', { source: buildReproStub() })
  await send('Page.navigate', { url: BASE_URL })
  await delay(500)
  await ev(`window.__hiveDesktop.ready`)
  await delay(150)

  // #11: Normal R2 read-only archive counted as red isolated
  const r2Check = await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    const headSub = r.querySelector('.page-head-sub')?.innerText || ''
    const isoChip = [...r.querySelectorAll('.chip-filter')].find((b) => b.innerText.includes('已隔离'))?.innerText || ''
    return { headSub, isoChip }
  })()`)
  const shot11a = await shot('before-11-r2-mislabeled-isolated.png')

  // #12(1): 0% progress bar rendered as 8%
  const zeroBarCheck = await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    const tr = r.querySelector('.p-track[data-row-plan="plan:q04:gap"]')
    const doneEl = tr?.querySelector('.p-meter i')
    const subShort = r.querySelector('.p-row-cell[data-row-plan="plan:q04:gap"] .sub-short')?.innerText || ''
    return { doneWidth: doneEl?.style?.width || '', subShort }
  })()`)

  // #1: Open colon-ID plan -> click primary CTA (card.id='plan:colon:1:2') & implicit signoff chip ('plan:colon:1:3')
  // Wait: even opening plan:colon:1 fails via data-a="openPlan:plan:colon:1"! Check that too!
  const openColonPlanRes = await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    r.querySelector('.p-row-cell[data-row-plan="plan:colon:1"]').click()
    return window.__hiveDesktop.getState().route
  })()`)
  await delay(150)
  // Force navigate via localStorage & reload to ALSO inspect primary CTA for colon card.id if plan ID had no colon,
  // OR check that openPlan itself already truncated plan:colon:1 to "plan"!
  const colonCardTest = await ev(`(() => {
    // Test with non-colon planId having real colon card.id (<planId>:2)
    window.__stub.plans[0].id = 'plan_ok'
    window.__stub.plans[0].cards[0].id = 'plan_ok:2'
    window.__stub.plans[0].cards[1].id = 'plan_ok:3'
    return window.__hiveDesktop.refresh().then(() => {
      const r = document.querySelector('#hive').shadowRoot
      r.querySelector('.p-row-cell[data-row-plan="plan_ok"]').click()
      const route = window.__hiveDesktop.getState().route
      const ctaBtn = r.querySelector('.next .review')
      ctaBtn?.click()
      const dlgText = r.querySelector('#drawer')?.innerText || ''
      r.querySelector('#drawer [data-a="closeDrawer"]')?.click()
      const signChip = [...r.querySelectorAll('.btn.review')].find((b) => b.innerText.includes('签收'))
      signChip?.click()
      const signDlgText = r.querySelector('#drawer')?.innerText || ''
      return { route, ctaAttr: ctaBtn?.dataset?.a, dlgText, signAttr: signChip?.dataset?.a, signDlgText }
    })
  })()`)
  const shot1 = await shot('before-01-colon-card-broken.png')
  record(
    '#1',
    '含冒号 planId/cardId 被 split(":") 截断，主按钮与隐式终态签收均报「当前卡片已不存在」',
    openColonPlanRes.page === 'home' &&
      colonCardTest.dlgText.includes('当前卡片已不存在') &&
      colonCardTest.signDlgText.includes('当前卡片已不存在'),
    { openColonPlanTruncatedRoute: openColonPlanRes, colonCardTest },
    shot1,
  )

  // #4 & #8: System withdrawal & auto-recommendation mislabeled as 本人决定; no correctDecision UI
  await ev(`document.querySelector('#hive').shadowRoot.querySelector('#drawer [data-a="closeDrawer"]')?.click()`)
  const nodeWithdrawnRes = await ev(`(() => {
    // Give non-colon nodeId so before-snapshot can even open the node drawer
    window.__stub.plans[0].nodes[1].id = 'n_withdrawn'
    window.__stub.plans[0].nodes[2].id = 'n_auto'
    window.__stub.plans[0].nodes[4].id = 'n_signoff_mile'
    return window.__hiveDesktop.refresh().then(() => {
      const r = document.querySelector('#hive').shadowRoot
      r.querySelector('[data-a="node:n_withdrawn"]').click()
      const wText = r.querySelector('#drawer')?.innerText || ''
      const hasCorrectForm = Boolean(r.querySelector('#drawer [data-f*="correct"]'))
      r.querySelector('#drawer [data-a="closeDrawer"]')?.click()
      r.querySelector('[data-a="openDrawer:log"]')?.click()
      const logText = r.querySelector('#drawer')?.innerText || ''
      const autoTag = r.querySelector('[data-bar-id="n_auto"]')?.innerText || ''
      return { wText, hasCorrectForm, logText, autoTag }
    })
  })()`)
  await ev(`document.querySelector('#hive').shadowRoot.querySelector('#drawer [data-a="closeDrawer"]')?.click()`)
  await ev(`document.querySelector('#hive').shadowRoot.querySelector('[data-a="node:n_withdrawn"]').click()`)
  const shot4 = await shot('before-04-withdrawal-mislabeled-user.png')
  record(
    '#4',
    '系统撤回与系统自动推荐被错标为「本人决定」且甘特条显示「已选 ·」',
    nodeWithdrawnRes.wText.includes('已记录本人决定') &&
      nodeWithdrawnRes.autoTag.startsWith('已选') &&
      nodeWithdrawnRes.logText.includes('本人决定'),
    {
      nodeDrawerContainsUserDecision: nodeWithdrawnRes.wText.includes('已记录本人决定'),
      autoNodeGanttTag: nodeWithdrawnRes.autoTag,
    },
    shot4,
  )
  record(
    '#8',
    '原节点抽屉未接入宿主已实现的 correctDecision 纠正入口',
    nodeWithdrawnRes.hasCorrectForm === false,
    { hasCorrectForm: nodeWithdrawnRes.hasCorrectForm },
  )

  // #2(a): Real page reload while on plan detail page kicks user back to Home!
  await ev(`document.querySelector('#hive').shadowRoot.querySelector('#drawer [data-a="closeDrawer"]')?.click()`)
  const routeBeforeReload = await ev(`window.__hiveDesktop.getState().route`)
  await send('Page.reload')
  await delay(500)
  await ev(`window.__hiveDesktop.ready`)
  await delay(150)
  const routeAfterReload = await ev(`window.__hiveDesktop.getState().route`)
  const shot2 = await shot('before-02-reload-kicked-home.png')

  // #2(b)(c): Narrow 390 scrollX -> list -> gantt resets scrollX to 0; 390 -> 1440 -> 390 resets scrollX to 0
  await setSize(390, 844, true)
  const scrollBeforeList = await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    const tw = r.querySelector('.timewrap')
    tw.scrollLeft = 175
    tw.dispatchEvent(new Event('scroll'))
    return Math.round(tw.scrollLeft)
  })()`)
  await delay(200)
  await ev(`document.querySelector('#hive').shadowRoot.querySelector('[data-a="homeView:list"]').click()`)
  await delay(120)
  await ev(`document.querySelector('#hive').shadowRoot.querySelector('[data-a="homeView:gantt"]').click()`)
  await delay(150)
  const scrollAfterListToggle = await ev(`Math.round(document.querySelector('#hive').shadowRoot.querySelector('.timewrap')?.scrollLeft || 0)`)

  await ev(`(() => {
    const tw = document.querySelector('#hive').shadowRoot.querySelector('.timewrap')
    tw.scrollLeft = 165
    tw.dispatchEvent(new Event('scroll'))
  })()`)
  await delay(200)
  await setSize(1440, 900, false)
  await delay(200)
  await setSize(390, 844, true)
  await delay(200)
  const scrollAfterResizeRoundTrip = await ev(`Math.round(document.querySelector('#hive').shadowRoot.querySelector('.timewrap')?.scrollLeft || 0)`)
  record(
    '#2',
    '计划页重载被踢回首页，列表往返与宽窄往返后手动横移位置归零',
    routeBeforeReload.page === 'plan' &&
      routeAfterReload.page === 'home' &&
      scrollAfterListToggle === 0 &&
      scrollAfterResizeRoundTrip === 0,
    {
      routeBeforeReload,
      routeAfterReload,
      scrollBeforeList,
      scrollAfterListToggle,
      scrollAfterResizeRoundTrip,
    },
    shot2,
  )

  // #12(3): Narrow screen hides .time .out (signoff diamond label invisible)
  const narrowOutCheck = await ev(`(() => {
    window.__stub.plans[0].id = 'plan_ok'
    window.__stub.plans[0].nodes[4].id = 'n_signoff_mile'
    return window.__hiveDesktop.refresh().then(() => {
      const r = document.querySelector('#hive').shadowRoot
      r.querySelector('.p-row-cell[data-row-plan="plan_ok"]')?.click()
      const outEl = r.querySelector('.time .out')
      return { exists: Boolean(outEl), display: outEl ? getComputedStyle(outEl).display : 'missing' }
    })
  })()`)
  const shot12 = await shot('before-12-narrow-signoff-no-label.png')
  await setSize(1440, 900, false)

  // #5: Drawer refresh breaks submit buttons silently (!plans.includes(plan))
  const drawerRefreshRes = await ev(`(async () => {
    window.__stub.plans[1].id = 'plan_rec_ok'
    await window.__hiveDesktop.refresh()
    const r = document.querySelector('#hive').shadowRoot
    r.querySelector('[data-a="goHome"]')?.click()
    r.querySelector('.p-row-cell[data-row-plan="plan_rec_ok"]').click()
    r.querySelector('.next .review').click()
    const cb = r.querySelector('#drawer .rec-check')
    cb.checked = true
    cb.dispatchEvent(new Event('change', { bubbles: true }))
    const beforeCalls = window.__stub.decideCalls
    // Click "刷新并查看已有结果" inside drawer
    r.querySelector('#drawer [data-a="refresh"]').click()
    await new Promise((res) => setTimeout(res, 180))
    const stillCheckedAfterRefresh = Boolean(r.querySelector('#drawer .rec-check')?.checked)
    // Now click "批准重试"
    r.querySelector('#drawer #approveRecoveryBtn').click()
    await new Promise((res) => setTimeout(res, 180))
    const afterCalls = window.__stub.decideCalls
    return { stillCheckedAfterRefresh, decideCallsDelta: afterCalls - beforeCalls }
  })()`)
  const shot5 = await shot('before-05-drawer-refresh-dead.png')
  record(
    '#5',
    '抽屉内点击刷新后勾选不清空且提交按钮静默失效（decide 调用增量为 0）',
    drawerRefreshRes.stillCheckedAfterRefresh === true && drawerRefreshRes.decideCallsDelta === 0,
    drawerRefreshRes,
    shot5,
  )
  await ev(`document.querySelector('#hive').shadowRoot.querySelector('#drawer [data-a="closeDrawer"]')?.click()`)

  // #3: Late plan() hijacks current plan page & #refineInput typing causes STALE_DRAFT deadlock
  const p3Res = await ev(`(async () => {
    const r = document.querySelector('#hive').shadowRoot
    r.querySelector('[data-a="goHome"]')?.click()
    r.querySelector('#create').click()
    const ta = r.querySelector('#createInput')
    ta.value = '【模拟】慢新建目标'
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    window.__stub.delayPlanMs = 220
    r.querySelector('#submitGoalBtn').click()
    // Immediately switch to plan_ok before plan() returns
    r.querySelector('[data-a="createBack"]').click()
    r.querySelector('.p-row-cell[data-row-plan="plan_ok"]').click()
    const routeWhileWaiting = window.__hiveDesktop.getState().route.page
    await new Promise((res) => setTimeout(res, 320))
    const routeAfterLatePlan = window.__hiveDesktop.getState().route
    window.__stub.delayPlanMs = 0

    // Now test revise + input epoch bump -> STALE_DRAFT deadlock
    ;(r.querySelector('[data-a="createBack"]') || r.querySelector('[data-a="goHome"]'))?.click()
    if (window.__hiveDesktop.getState().route.page !== 'home') {
      r.querySelector('[data-a="goHome"]')?.click()
    }
    r.querySelector('.p-row-cell[data-row-plan="draft-rev-1"]').click()
    const refTa = r.querySelector('#refineInput')
    refTa.value = '第一轮修改 M1'
    refTa.dispatchEvent(new Event('input', { bubbles: true }))
    window.__stub.delayReviseMs = 200
    r.querySelector('#reviseBtn').click()
    // User types M2 while M1 is in flight
    refTa.value = '第二轮修改 M2'
    refTa.dispatchEvent(new Event('input', { bubbles: true }))
    await new Promise((res) => setTimeout(res, 300))
    window.__stub.delayReviseMs = 0
    const serverDraftRev = window.__stub.drafts.find((d) => d.id === 'draft-rev-1').revision
    const clientDraftRev = window.__hiveDesktop.getState().drafts.find((d) => d.id === 'draft-rev-1').revision
    return { routeWhileWaiting, routeAfterLatePlan, serverDraftRev, clientDraftRev }
  })()`)
  record(
    '#3',
    '切走后迟到 plan() 强行劫持当前路由，且改口输入丢弃服务端 v2 致客户端滞留 v1',
    p3Res.routeWhileWaiting === 'plan' &&
      p3Res.routeAfterLatePlan.page === 'create' &&
      p3Res.serverDraftRev === 2 &&
      p3Res.clientDraftRev === 1,
    p3Res,
  )

  // #9: freshBlank brings back unsent input & lastError leaks across navigation
  const p9Res = await ev(`(async () => {
    const r = document.querySelector('#hive').shadowRoot
    ;(r.querySelector('[data-a="createBack"]') || r.querySelector('[data-a="goHome"]'))?.click()
    if (window.__hiveDesktop.getState().route.page !== 'home') r.querySelector('[data-a="goHome"]')?.click()
    r.querySelector('#create').click()
    const ta = r.querySelector('#createInput')
    ta.value = '【模拟】旧未发输入内容'
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    r.querySelector('[data-a="createBack"]').click()
    r.querySelector('[data-a="toggleSwitcher"]').click()
    r.querySelector('[data-a="goNew"]').click()
    const freshVal = r.querySelector('#createInput')?.value || ''
    return { freshVal }
  })()`)
  record(
    '#9',
    '「新建计划（独立全页）」未与「恢复未发草稿」分开，带出旧未发输入',
    p9Res.freshVal === '【模拟】旧未发输入内容',
    p9Res,
  )

  // #10: replyDrafts deleted before network submit fails
  const p10Res = await ev(`(async () => {
    const r = document.querySelector('#hive').shadowRoot
    ;(r.querySelector('[data-a="createBack"]') || r.querySelector('[data-a="goHome"]'))?.click()
    if (window.__hiveDesktop.getState().route.page !== 'home') r.querySelector('[data-a="goHome"]')?.click()
    window.__stub.plans[0].id = 'plan_ok'
    window.__stub.plans[0].cards[0].id = 'card_dec_plain'
    window.__stub.plans[0].nodes[0].id = 'n_dec_plain'
    window.__stub.plans[0].cards[0].nodeId = 'n_dec_plain'
    await window.__hiveDesktop.refresh()
    r.querySelector('.p-row-cell[data-row-plan="plan_ok"]').click()
    r.querySelector('[data-a="openCard:decision:card_dec_plain"]').click()
    const reply = r.querySelector('#drawer #decisionReply')
    reply.value = '只要周五前到账就选便宜的'
    reply.dispatchEvent(new Event('input', { bubbles: true }))
    window.__stub.failDecideOnce = true
    r.querySelector('#drawer #submitDecisionBtn').click()
    await new Promise((res) => setTimeout(res, 180))
    const remainingDrafts = window.__hiveDesktop.getState().viewState.plan_ok?.replyDrafts || {}
    return { remainingDrafts }
  })()`)
  record(
    '#10',
    '决策提交发请求前即删除 replyDrafts，网络失败后用户输入丢失',
    Object.keys(p10Res.remainingDrafts).length === 0,
    p10Res,
  )

  // #11(b): Isolated detail page missing verifiableHistory.decisions
  const isoDetailRes = await ev(`(async () => {
    window.__stub.plans[3].id = 'plan_iso_ok'
    await window.__hiveDesktop.refresh()
    const r = document.querySelector('#hive').shadowRoot
    r.querySelector('[data-a="goHome"]')?.click()
    r.querySelector('.p-row-cell[data-row-plan="plan_iso_ok"]').click()
    const pageText = r.querySelector('.page')?.innerText || ''
    return { showsDecision: pageText.includes('预算不超过 500 元') }
  })()`)
  record(
    '#11',
    '正常 R2 只读归档被计入红标「已隔离只读」且隔离详情页未展示 verifiableHistory.decisions',
    r2Check.headSub.includes('2 项已隔离只读') && isoDetailRes.showsDecision === false,
    { r2Check, isoDetailRes },
    shot11a,
  )

  // #12(1)-(4) summary
  const q04DetailRes = await ev(`(async () => {
    window.__stub.plans[4].id = 'plan_q04_ok'
    await window.__hiveDesktop.refresh()
    const r = document.querySelector('#hive').shadowRoot
    r.querySelector('[data-a="goHome"]')?.click()
    r.querySelector('.p-row-cell[data-row-plan="plan_q04_ok"]').click()
    const pill = r.querySelector('.title-row .pill')?.innerText || ''
    return { detailPill: pill }
  })()`)
  const proposeDraftRes = await ev(`(async () => {
    window.__stub.plans[0].nodes.push({
      id: 'n_pending_ai',
      title: '未开始 AI 节点',
      kind: 'ai',
      status: 'planned',
      phase: 'pending',
      version: 1,
      instruction: '原始指令',
      runs: [],
    })
    window.hiveService.propose = async () => ({ requestId: 'x', planId: 'plan_ok', revision: 99 })
    await window.__hiveDesktop.refresh()
    const r = document.querySelector('#hive').shadowRoot
    r.querySelector('[data-a="goHome"]')?.click()
    r.querySelector('.p-row-cell[data-row-plan="plan_ok"]').click()
    r.querySelector('[data-a="node:n_pending_ai"]').click()
    const inst = r.querySelector('#drawer [name="instruction"]')
    if (inst) {
      inst.value = '修改后的草稿指令'
      inst.dispatchEvent(new Event('input', { bubbles: true }))
    }
    return {
      hasForm: Boolean(inst),
      proposeDrafts: window.__hiveDesktop.getState().viewState.plan_ok?.proposeDrafts || {},
    }
  })()`)
  record(
    '#12.1-4',
    '0% 渲染 8% 条、Q04 缺证无卡退回「进行中」、窄屏隐去签收菱形 .out 标签、proposeDrafts 未持久化',
    zeroBarCheck.doneWidth === '8%' &&
      q04DetailRes.detailPill === '进行中' &&
      narrowOutCheck.display === 'none' &&
      Object.keys(proposeDraftRes.proposeDrafts).length === 0,
    { zeroBarCheck, q04DetailRes, narrowOutCheck, proposeDraftRes },
    shot12,
  )

  fs.writeFileSync(
    path.join(reproDir, 'before-repro-results.json'),
    JSON.stringify({ timestamp: new Date().toISOString(), total: evidence.length, evidence }, null, 2),
  )
  console.log(`\nALL ${evidence.length} BEFORE-FIX REPRODUCTIONS RECORDED -> packages/desktop/v1-rework-1/repro/before-repro-results.json`)
} catch (err) {
  console.error('REPRO ERROR:', err)
  process.exitCode = 1
} finally {
  proc.kill()
  await new Promise((r) => proc.once('exit', r))
  server.close()
  try { fs.rmSync(profile, { recursive: true, force: true }) } catch {}
}
