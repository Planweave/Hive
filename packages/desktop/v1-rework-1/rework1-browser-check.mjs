// Comprehensive Rework Round 1 Browser Regression Suite (Real Headless Chrome via CDP)
// Verifies ALL 12 audit items (#1-#12) & coordinator protocol updates under EXACT
// hive-connect/packages/daemon/src/http.ts strict CSP (script-src 'self', ZERO 'unsafe-inline').
// Tests BOTH standalone packages/desktop/index.html AND formal host web/index.html + client.js pattern.

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'

const desktopDir = path.resolve(import.meta.dirname, '..')
const rwDir = path.join(desktopDir, 'v1-rework-1')
const afterDir = path.join(rwDir, 'after')
fs.mkdirSync(afterDir, { recursive: true })

const sha = (s) => createHash('sha256').update(s).digest('hex')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
}

// EXACT formal host CSP & security headers from hive-connect/packages/daemon/src/http.ts:38-44
const STRICT_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"

// Formal host harness assets (identical structure to hive-connect/packages/daemon/web/index.html + client.js)
const FORMAL_HOST_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Hive · 正式宿主入口模式（【模拟】）</title>
  </head>
  <body style="margin: 0">
    <div id="hive"></div>
    <script type="module" src="/__host_client.js"></script>
  </body>
</html>`

const FORMAL_HOST_CLIENT_JS = `import { mountDesktop } from './desktop.js'
window.__hostMountCount = (window.__hostMountCount || 0) + 1
const host = document.querySelector('#hive')
window.__hiveDesktop = mountDesktop(host, window.hiveService)
`

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0]
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  res.setHeader('Content-Security-Policy', STRICT_CSP)

  if (urlPath === '/__host_entry.html') {
    res.writeHead(200, { 'Content-Type': MIME['.html'] })
    return res.end(FORMAL_HOST_HTML)
  }
  if (urlPath === '/__host_client.js') {
    res.writeHead(200, { 'Content-Type': MIME['.js'] })
    return res.end(FORMAL_HOST_CLIENT_JS)
  }

  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '')
  const fp = path.join(desktopDir, rel)
  if (!fp.startsWith(desktopDir) || !fs.existsSync(fp)) {
    res.writeHead(404).end('Not found')
    return
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' })
  res.end(fs.readFileSync(fp))
})

await new Promise((r) => server.listen(0, '127.0.0.1', r))
const BASE_URL = `http://127.0.0.1:${server.address().port}/`

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-rework1-browser-'))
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
const pageErrors = []
const consoleErrors = []
const cspViolations = []
const externalReqs = []
const results = []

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
    if (o.method === 'Runtime.exceptionThrown') {
      const desc = o.params.exceptionDetails.exception?.description || o.params.exceptionDetails.text
      pageErrors.push(desc)
      console.error('PAGE ERROR:', desc)
    }
    if (o.method === 'Runtime.consoleAPICalled' && o.params.type === 'error') {
      const txt = o.params.args.map((a) => a.value || a.description).join(' ')
      consoleErrors.push(txt)
    }
    if (o.method === 'Log.entryAdded') {
      const txt = o.params.entry?.text || ''
      if (/Content Security Policy|CSP|inline script/i.test(txt)) {
        cspViolations.push(txt)
      }
    }
    if (
      o.method === 'Network.requestWillBeSent' &&
      !o.params.request.url.startsWith(BASE_URL) &&
      !o.params.request.url.startsWith('about:')
    ) {
      externalReqs.push(o.params.request.url)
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
const setSize = async (width = 1440, height = 920, mobile = false) => {
  await send('Emulation.setDeviceMetricsOverride', { width, height, mobile, deviceScaleFactor: 1 })
  await delay(150)
}
const shot = async (name) => {
  const { data } = await send('Page.captureScreenshot', { format: 'png' })
  const fp = path.join(afterDir, name)
  fs.writeFileSync(fp, Buffer.from(data, 'base64'))
  return fp
}
const record = (id, title, details, screenshot = null) => {
  results.push({ id, title, pass: true, details, screenshot })
  console.log(`PASS [${id}] ${title}`)
}

function buildMockInitScript() {
  const impText = '【模拟】隐式终态签收成品正文 v1：不含 nodeId 的终态交付物。'
  const expText1 = '【模拟】显式签收成品 A 正文 v1'
  const expText2 = '【模拟】显式签收成品 B 正文 v1'
  const recAText = '【模拟】核回原稿 A 正文（budget 中断核回）'
  const impSha = sha(impText)
  const expSha1 = sha(expText1)
  const expSha2 = sha(expText2)
  const recASha = sha(recAText)
  const recDigest = sha('recovery-digest-v1')

  return `(() => {
    const DAY = 86400000
    const now = Date.now()
    const dayIso = (delta) => {
      const d = new Date(now + delta * DAY)
      return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
    }
    const ts = (h) => new Date(now + h * 3600000).toISOString()

    // Persist stub config across real page reloads via sessionStorage
    const cfg = JSON.parse(sessionStorage.getItem('__rw1_cfg') || '{}')
    const saveCfg = () => sessionStorage.setItem('__rw1_cfg', JSON.stringify(cfg))

    const stub = {
      cfg,
      saveCfg,
      calls: { list: 0, plan: [], revise: [], decide: [], done: [], correctDecision: [], propose: [] },
      failNextDecide: null,
      failNextDone: null,
      failNextCorrect: null,
      delayPlanMs: 0,
      delayReviseMs: 0,
      plans: [
        {
          id: 'plan:alpha:1',
          name: '【模拟】含冒号核心标识与全链路样本',
          goal: '【模拟】验证含冒号 ID、动态偏好选项、系统撤回、原节点纠正与显式签收',
          success: '完成核对并签收全部成品',
          stage: 'active',
          revision: 10,
          origin: 'new',
          ruleVersion: 'hive-v1',
          startAt: dayIso(-3),
          endAt: dayIso(3),
          deadline: dayIso(4),
          materials: [
            { id: 'mat:1', name: '供应商报价_模拟.xlsx', size: '42 KB', kind: '表格', source: 'history_material' },
            { id: 'mat:2', name: '合规条款_模拟.pdf', size: '18 KB', kind: '文档', source: 'history_material' },
          ],
          nodes: [
            {
              id: 'n:dec:dyn',
              title: '动态版本化偏好选择（省略 choices）',
              kind: 'decision',
              capability: 'human.choose',
              status: 'waiting',
              phase: 'waiting_human',
              version: 1,
              // Intentionally omit node.choices to test audit #7!
              startAt: ts(-20),
              endAt: ts(6),
            },
            {
              id: 'n:withdrawn:1',
              title: '系统撤回旧问题节点',
              kind: 'decision',
              capability: 'human.choose',
              status: 'done',
              phase: 'done',
              version: 2,
              answer: '青禾方案（系统推进，非本人批准）',
              withdrawal: {
                nodeId: 'n:withdrawn:1',
                cardId: 'plan:alpha:1:1',
                cardVersion: 2,
                questionVersion: 1,
                originalQuestion: '青禾省钱 vs 云帆当天到账，选哪个？',
                reason: '核实青禾同样支持当天到账，原取舍消失',
                recommendation: '青禾方案（系统推进）',
                evidenceVersion: 'ev-2',
                actor: 'system',
                at: ts(-3),
              },
              decision: {
                questionVersion: 1,
                evidenceVersion: 'ev-2',
                allowCorrection: true,
                prompt: '青禾省钱 vs 云帆当天到账，选哪个？',
                options: [
                  { id: 'qh', label: '选青禾方案', note: '选青禾方案' },
                  { id: 'yf', label: '改选云帆方案', note: '改选云帆方案' },
                ],
                basis: { summary: '核验青禾当天到账', columns: ['工具', '月费', '到账'], rows: [['青禾', '400元', '当天'], ['云帆', '600元', '当天']], sources: ['【模拟】条款 v2'] },
              },
              decisionRecord: {
                nodeId: 'n:withdrawn:1',
                cardId: 'plan:alpha:1:1',
                questionVersion: 1,
                evidenceVersion: 'ev-2',
                actor: 'system',
                outcome: 'withdrawn',
                reason: '原取舍消失',
                at: ts(-3),
              },
              startAt: ts(-24),
              endAt: ts(-3),
            },
            {
              id: 'n:auto:1',
              title: '系统自动推荐节点',
              kind: 'decision',
              capability: 'human.choose',
              status: 'done',
              phase: 'done',
              version: 1,
              answer: '标准模板 A',
              decision: { questionVersion: 1, evidenceVersion: 'ev-1', allowCorrection: false },
              decisionRecord: {
                nodeId: 'n:auto:1',
                actor: 'system',
                outcome: 'auto_resolved',
                questionVersion: 1,
                evidenceVersion: 'ev-1',
                reason: '所有偏好均指向 A',
                at: ts(-6),
              },
              startAt: ts(-22),
              endAt: ts(-6),
            },
            {
              id: 'n:user:chosen',
              title: '本人已选节点',
              kind: 'decision',
              capability: 'human.choose',
              status: 'done',
              phase: 'done',
              version: 1,
              answer: '保留人工复核',
              decision: { questionVersion: 1, evidenceVersion: 'ev-1', allowCorrection: true },
              decisionRecord: {
                nodeId: 'n:user:chosen',
                actor: 'user',
                outcome: 'answered',
                questionVersion: 1,
                evidenceVersion: 'ev-1',
                note: '保留人工复核',
                at: ts(-8),
              },
              startAt: ts(-18),
              endAt: ts(-8),
            },
            {
              id: 'n:mat:todo',
              title: '补充渠道费率口径',
              kind: 'user',
              capability: 'human.choose',
              status: 'waiting',
              phase: 'waiting_user',
              version: 1,
              choices: [],
              instruction: '请补充贵司当前月交易笔数范围',
              startAt: ts(-10),
              endAt: ts(8),
            },
            {
              id: 'n:exp:deliv1',
              title: '成品 A · 选型报告',
              kind: 'ai',
              purpose: 'deliverable',
              status: 'done',
              phase: 'done',
              version: 1,
              current: 'run:exp:1',
              outputs: [{ runId: 'run:exp:1', version: 1, check: { ok: true }, artifacts: [{ path: '选型报告.md', sha256: '${expSha1}', text: ${JSON.stringify(expText1)} }] }],
              startAt: ts(-14),
              endAt: ts(-2),
            },
            {
              id: 'n:exp:deliv2',
              title: '成品 B · 报价核对表',
              kind: 'ai',
              purpose: 'deliverable',
              status: 'done',
              phase: 'done',
              version: 1,
              current: 'run:exp:2',
              outputs: [{ runId: 'run:exp:2', version: 1, check: { ok: true }, artifacts: [{ path: '报价核对表.md', sha256: '${expSha2}', text: ${JSON.stringify(expText2)} }] }],
              startAt: ts(-14),
              endAt: ts(-2),
            },
            {
              id: 'n:sign:explicit',
              title: '显式阶段签收',
              kind: 'signoff',
              status: 'waiting',
              phase: 'waiting_human',
              version: 1,
              startAt: ts(2),
              endAt: ts(2),
            },
            {
              id: 'n:pending:ai',
              title: '未开始后续摘要节点',
              kind: 'ai',
              status: 'planned',
              phase: 'pending',
              version: 1,
              instruction: '按选定方案输出执行摘要',
              runs: [],
              dependsOn: ['n:sign:explicit'],
              startAt: ts(8),
              endAt: ts(18),
            },
          ],
          withdrawals: [
            {
              nodeId: 'n:withdrawn:1',
              cardId: 'plan:alpha:1:1',
              cardVersion: 1,
              questionVersion: 1,
              originalQuestion: '旧版问题 Q1？',
              reason: '首轮补充证据消除取舍',
              evidenceVersion: 'ev-1',
              actor: 'system',
              at: ts(-5),
            },
            {
              nodeId: 'n:withdrawn:1',
              cardId: 'plan:alpha:1:1',
              cardVersion: 2,
              questionVersion: 1,
              originalQuestion: '青禾省钱 vs 云帆当天到账，选哪个？',
              reason: '核实青禾同样支持当天到账，原取舍消失',
              recommendation: '青禾方案（系统推进）',
              evidenceVersion: 'ev-2',
              actor: 'system',
              at: ts(-3),
            },
          ],
          cards: [
            {
              id: 'plan:alpha:1:2',
              version: 2,
              kind: 'decision',
              nodeId: 'n:dec:dyn',
              decision: {
                questionVersion: 1,
                evidenceVersion: 'ev-1',
                prompt: '动态偏好卡（node.choices 省略，allowFreeReply=false）：选哪项？',
                allowFreeReply: false,
                allowCorrection: true,
                options: [
                  { id: 'opt1', label: '优先低费率（省 200 元/月）', note: '优先低费率（省 200 元/月）' },
                  { id: 'opt2', label: '优先当天到账', note: '优先当天到账' },
                ],
                basis: { summary: '费用与时效取舍', columns: ['项', 'A', 'B'], rows: [['月费', '400', '600']], sources: ['【模拟】费率表'] },
              },
            },
            {
              id: 'plan:alpha:1:4',
              version: 4,
              kind: 'signoff',
              nodeId: 'n:sign:explicit',
              targets: ['n:exp:deliv1', 'n:exp:deliv2'],
              manifest: [
                { nodeId: 'n:exp:deliv1', runId: 'run:exp:1', version: 1, path: '选型报告.md', sha256: '${expSha1}' },
                { nodeId: 'n:exp:deliv2', runId: 'run:exp:2', version: 1, path: '报价核对表.md', sha256: '${expSha2}' },
              ],
            },
          ],
        },
        {
          id: 'plan:implicit:sign',
          name: '【模拟】无 nodeId 隐式终态签收样本',
          goal: '【模拟】验证无 nodeId 且含冒号 card.id 的隐式终态签收完整闭环',
          stage: 'active',
          revision: 6,
          startAt: dayIso(-2),
          endAt: dayIso(2),
          nodes: [
            {
              id: 'n:imp:deliv',
              title: '终态交付建议书',
              kind: 'ai',
              purpose: 'deliverable',
              status: 'done',
              phase: 'done',
              version: 1,
              current: 'run:imp:1',
              outputs: [{ runId: 'run:imp:1', version: 1, check: { ok: true }, artifacts: [{ path: '终态建议书.md', sha256: '${impSha}', text: ${JSON.stringify(impText)} }] }],
              startAt: ts(-12),
              endAt: ts(-1),
            },
          ],
          cards: [
            {
              id: 'plan:implicit:sign:7',
              version: 7,
              kind: 'signoff',
              // NO nodeId! Implicit terminal signoff!
              targets: ['n:imp:deliv'],
              manifest: [{ nodeId: 'n:imp:deliv', runId: 'run:imp:1', version: 1, path: '终态建议书.md', sha256: '${impSha}' }],
            },
          ],
        },
        {
          id: 'plan:rec:budget',
          name: '【模拟】核回恢复（budget 前序与抽屉刷新）',
          goal: '【模拟】验证 budget 核回前序、抽屉内刷新重绑清旧确认与含冒号恢复卡提交',
          stage: 'active',
          revision: 8,
          needsReview: true,
          startAt: dayIso(-2),
          endAt: dayIso(2),
          nodes: [
            {
              id: 'n:rec:work',
              title: '撰写返工稿（budget 前序）',
              kind: 'ai',
              status: 'waiting',
              phase: 'unresolved',
              version: 2,
              runId: 'run:B:2',
              needsReview: true,
              runs: [
                { id: 'run:A:1', version: 1, start: ts(-10), end: ts(-8), reason: 'budget' },
                { id: 'run:B:2', version: 2, start: ts(-6), end: ts(-4), reason: 'budget' },
              ],
              executions: [
                {
                  id: 'run:A:1',
                  version: 1,
                  state: 'ready',
                  snapshotAvailable: true,
                  call: { id: 'call:A:1' },
                  approvalCardId: 'ap:rec:1',
                  reason: 'budget',
                  artifact: { sha256: '${recASha}' },
                  reconciliation: {
                    planId: 'plan:rec:budget',
                    eventId: 'ev:rec:1',
                    runId: 'run:A:1',
                    version: 1,
                    callId: 'call:A:1',
                    sha256: '${recASha}',
                    verifyEventId: 'ev:ver:1',
                    ok: false,
                    dispatchRevision: 3,
                    reconcileRevision: 5,
                    verifyRevision: 6,
                    successorRunId: 'run:B:2',
                    successorVersion: 2,
                    successorDispatchRevision: 7,
                    reason: '【模拟】核回 budget 原稿 A',
                    verifyReason: '【模拟】未通过检查，返工',
                    events: [
                      { revision: 3, eventId: 'run:A:1', type: 'dispatch', nodeId: 'n:rec:work', runId: 'run:A:1', version: 1 },
                      { revision: 5, eventId: 'ev:rec:1', type: 'reconcile', nodeId: 'n:rec:work', runId: 'run:A:1', version: 1, reason: '【模拟】核回 budget 原稿 A', sha256: '${recASha}' },
                      { revision: 6, eventId: 'ev:ver:1', type: 'verify', nodeId: 'n:rec:work', runId: 'run:A:1', version: 1, ok: false, reason: '【模拟】未通过检查，返工' },
                      { revision: 7, eventId: 'run:B:2', type: 'dispatch', nodeId: 'n:rec:work', runId: 'run:B:2', version: 2 },
                    ],
                  },
                },
                {
                  id: 'run:B:2',
                  version: 2,
                  state: 'running',
                  snapshotAvailable: true,
                  call: { id: 'call:B:2' },
                  approvalCardId: 'ap:rec:1',
                  reason: 'budget',
                },
              ],
              outputs: [
                {
                  runId: 'run:A:1',
                  version: 1,
                  check: { ok: false, reason: '【模拟】未通过检查，返工' },
                  artifacts: [{ path: '返工稿.md', sha256: '${recASha}', text: ${JSON.stringify(recAText)} }],
                },
              ],
            },
          ],
          cards: [
            {
              id: 'plan:rec:budget:9',
              version: 3,
              kind: 'recovery',
              nodeId: 'n:rec:work',
              runId: 'run:B:2',
              recovery: { action: 'manual', stopSource: 'user', oldRunId: 'run:B:2', callId: 'call:B:2', runIds: ['run:B:2'] },
              recoveryEvidence: {
                planId: 'plan:rec:budget',
                nodeId: 'n:rec:work',
                version: 2,
                revision: 8,
                evidenceDigest: '${recDigest}',
                requiredRunIds: ['run:B:2'],
                verifiedPrefix: [{ runId: 'run:A:1', mode: 'reconciled' }],
              },
            },
          ],
        },
        {
          id: 'plan:r2:archive',
          name: '【模拟】正常 R2 只读归档计划',
          goal: '【模拟】第二轮正常只读历史（readOnly=true, isolated=false）',
          stage: 'signed',
          revision: 9,
          readOnly: true,
          isolated: false,
          origin: 'history',
          ruleVersion: 'legacy-r2',
          startAt: dayIso(-5),
          endAt: dayIso(-3),
          nodes: [{ id: 'n:arch:1', title: '归档阶段', kind: 'ai', status: 'done', phase: 'done', version: 1 }],
          cards: [],
        },
        {
          id: 'plan:iso:r3',
          name: '【模拟】第三轮误签异常隔离计划',
          goal: '【模拟】展示 verifiableHistory.decisions 与复制重拟',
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
            decisions: [
              { nodeId: 'n:old:1', question: '渠道预算上限', answer: '每月不超过 500 元', status: 'needs_review', actor: 'user' },
            ],
          },
          nodes: [],
          cards: [],
        },
        {
          id: 'plan:q04:zero',
          name: '【模拟】Q04 缺证无卡与 0% 进度样本',
          goal: '【模拟】验证 0% 进度条宽度为 0% 与 waiting_external 显示待核实证据',
          stage: 'active',
          revision: 2,
          startAt: dayIso(-1),
          endAt: dayIso(3),
          nodes: [
            {
              id: 'n:q04:gap',
              title: '待外部补齐报价',
              kind: 'decision',
              status: 'waiting',
              phase: 'waiting_external',
              version: 1,
              decision: {
                questionVersion: 1,
                evidenceVersion: 'ev-0',
                basis: { summary: '缺正式费率单', gap: '缺少渠道 B 正式报价', columns: [], rows: [], sources: [] },
              },
            },
          ],
          cards: [],
        },
      ],
      drafts: [
        {
          id: 'draft:colon:1',
          revision: 1,
          origin: 'new',
          ruleVersion: 'hive-v1',
          name: '【模拟】含冒号草稿并发修订样本',
          goal: '【模拟】验证修订去重、改口保草稿与衔接最新服务版本',
          success: '交付一页计划书',
          minutes: 20,
          planningCalls: 1,
          executionCount: 0,
          validation: { status: 'valid', repairCount: 0, message: '通过', canConfirm: true },
          deliverables: [{ nodeId: 'dn:1', title: '计划书', purpose: 'deliverable' }],
          nodes: [{ id: 'dn:1', title: '撰写计划书', kind: 'ai', purpose: 'deliverable', status: 'planned', dependsOn: [], minutes: 20 }],
        },
      ],
    }

    window.__rw1 = stub

    window.hiveService = {
      source: '【模拟】返工一轮独立回归服务桩',
      capabilities: [{ id: 'ai.compose', available: true, description: '模拟文本规划与撰写' }],
      async info() { return { source: this.source, capabilities: this.capabilities } },
      async list() {
        stub.calls.list++
        if (stub.cfg.delayListMs) {
          await new Promise((r) => setTimeout(r, stub.cfg.delayListMs))
        }
        if (stub.cfg.bumpRecoveryOnNextList) {
          stub.cfg.bumpRecoveryOnNextList = false
          const rp = stub.plans.find((p) => p.id === 'plan:rec:budget')
          rp.revision++
          rp.cards[0].version++
          rp.cards[0].recoveryEvidence.revision = rp.revision
        }
        return structuredClone(stub.plans)
      },
      async drafts() { return structuredClone(stub.drafts) },
      async plan(text, meta) {
        stub.calls.plan.push({ text, meta: structuredClone(meta) })
        if (stub.delayPlanMs) await new Promise((r) => setTimeout(r, stub.delayPlanMs))
        const d = {
          id: 'draft:gen:' + stub.calls.plan.length,
          revision: 1,
          origin: meta?.fromPlanId || meta?.planId ? 'replan' : 'new',
          ruleVersion: 'hive-v1',
          name: '【模拟】生成草稿 #' + stub.calls.plan.length,
          goal: text,
          success: '交付文档',
          minutes: 15,
          materials: Array.isArray(meta?.materials) ? structuredClone(meta.materials) : [{ id: 'inherited:1', name: '继承可核实材料_模拟.xlsx' }],
          planningCalls: 1,
          executionCount: 0,
          validation: { status: 'valid', repairCount: 0, message: '通过', canConfirm: true },
          deliverables: [{ nodeId: 'dn:1', title: '文档', purpose: 'deliverable' }],
          nodes: [{ id: 'dn:1', title: '撰写文档', kind: 'ai', purpose: 'deliverable', status: 'planned', dependsOn: [], minutes: 15 }],
        }
        stub.drafts.push(d)
        return structuredClone(d)
      },
      async revise(text, meta) {
        stub.calls.revise.push({ text, meta: structuredClone(meta) })
        if (stub.delayReviseMs) await new Promise((r) => setTimeout(r, stub.delayReviseMs))
        const d = stub.drafts.find((x) => x.id === meta.planId)
        if (!d || d.revision !== meta.revision) throw Error('STALE_DRAFT')
        d.revision++
        d.planningCalls++
        d.feedback = text
        return structuredClone(d)
      },
      async confirm(draft, meta) {
        return { approved: 'ok', planId: draft.id, revision: draft.revision, requestId: meta.requestId }
      },
      async decide(planId, req, meta) {
        stub.calls.decide.push({ planId, req: structuredClone(req), meta: structuredClone(meta) })
        if (stub.failNextDecide) {
          const err = stub.failNextDecide
          stub.failNextDecide = null
          throw err
        }
        const p = stub.plans.find((x) => x.id === planId)
        const c = req.command
        if (!p || p.revision !== meta.revision) throw Error('STALE_REVISION')
        const card = p.cards.find((k) => k.id === c.cardId && k.version === c.version)
        if (!card) throw Error('STALE_CARD')
        p.revision++
        p.cards = p.cards.filter((k) => !(k.id === c.cardId && k.version === c.version))
        if (card.kind === 'decision' && c.approve) {
          const n = p.nodes.find((x) => x.id === card.nodeId)
          n.status = 'done'
          n.phase = 'done'
          n.answer = c.note
          n.decisionRecord = {
            nodeId: n.id,
            cardId: card.id,
            questionVersion: meta.questionVersion,
            evidenceVersion: meta.evidenceVersion,
            actor: 'user',
            outcome: 'answered',
            note: c.note,
            at: ts(0),
          }
        } else if (card.kind === 'signoff' && c.approve) {
          p.signed = p.signed || []
          const outs = card.targets.map((tid) => {
            const tn = p.nodes.find((x) => x.id === tid)
            return { ...tn.outputs[0], nodeId: tid }
          })
          p.signed.push({ cardId: card.id, version: card.version, manifest: structuredClone(card.manifest), previewed: structuredClone(c.previewed), outputs: outs, at: ts(0) })
          if (card.nodeId) {
            const gate = p.nodes.find((x) => x.id === card.nodeId)
            gate.status = 'done'
            gate.phase = 'done'
            gate.signedCardId = card.id
          } else {
            p.stage = 'signed'
          }
        } else if (card.kind === 'signoff' && !c.approve) {
          for (const tid of c.targets || []) {
            const tn = p.nodes.find((x) => x.id === tid)
            if (tn) tn.feedback = c.note
          }
        } else if (card.kind === 'recovery' && c.approve) {
          const n = p.nodes.find((x) => x.id === card.nodeId)
          n.phase = 'ready'
          n.status = 'planned'
          n.needsReview = false
          n.approvalCardId = card.id
          p.needsReview = false
        }
        return { requestId: meta.requestId, planId, revision: p.revision }
      },
      async done(planId, req, meta) {
        stub.calls.done.push({ planId, req: structuredClone(req), meta: structuredClone(meta) })
        if (stub.failNextDone) {
          const err = stub.failNextDone
          stub.failNextDone = null
          throw err
        }
        const p = stub.plans.find((x) => x.id === planId)
        if (!p || p.revision !== meta.revision) throw Error('STALE_REVISION')
        const n = p.nodes.find((x) => x.id === req.command.nodeId)
        p.revision++
        n.status = 'done'
        n.phase = 'done'
        n.answer = req.command.note
        return { requestId: meta.requestId, planId, revision: p.revision }
      },
      async correctDecision(planId, req, meta) {
        stub.calls.correctDecision.push({ planId, req: structuredClone(req), meta: structuredClone(meta) })
        if (stub.failNextCorrect) {
          const err = stub.failNextCorrect
          stub.failNextCorrect = null
          // Simulate server advancing evidenceVersion to ev-3 on stale error!
          const p = stub.plans.find((x) => x.id === planId)
          const n = p.nodes.find((x) => x.id === req.command.nodeId)
          p.revision++
          n.decision.evidenceVersion = 'ev-3'
          n.decisionRecord.evidenceVersion = 'ev-3'
          throw err
        }
        const p = stub.plans.find((x) => x.id === planId)
        if (!p || p.revision !== meta.revision) throw Error('STALE_REVISION')
        const n = p.nodes.find((x) => x.id === req.command.nodeId)
        const expectedEV = n.decisionRecord?.evidenceVersion ?? n.decision?.evidenceVersion
        if (req.command.evidenceVersion !== expectedEV) {
          const e = Error('STALE_EVIDENCE_VERSION')
          e.code = 'STALE_EVIDENCE_VERSION'
          throw e
        }
        p.revision++
        n.version++
        n.answer = req.command.note
        n.decisionRecord = {
          nodeId: n.id,
          questionVersion: req.command.questionVersion,
          evidenceVersion: req.command.evidenceVersion,
          actor: 'user',
          outcome: 'corrected',
          note: req.command.note,
          at: ts(0),
        }
        return { requestId: meta.requestId, planId, revision: p.revision }
      },
      async propose(planId, req, meta) {
        stub.calls.propose.push({ planId, req: structuredClone(req), meta: structuredClone(meta) })
        const p = stub.plans.find((x) => x.id === planId)
        p.revision++
        return { requestId: meta.requestId, planId, revision: p.revision }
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
  await send('Network.enable')
  await send('Page.addScriptToEvaluateOnNewDocument', { source: buildMockInitScript() })

  // ==================== 1. Formal Host Entry Pattern under EXACT http.ts Strict CSP (#12.5) ====================
  await setSize(1440, 920, false)
  await send('Page.navigate', { url: BASE_URL + '__host_entry.html' })
  await delay(400)
  await ev(`window.__hiveDesktop.ready`)
  const hostEntryCheck = await ev(`({
    mounted: Boolean(window.__hiveDesktop),
    hostMountCount: window.__hostMountCount,
    online: window.__hiveDesktop.getState().online,
    planCount: window.__hiveDesktop.getState().plans.length,
  })`)
  assert.equal(hostEntryCheck.mounted, true)
  assert.equal(hostEntryCheck.hostMountCount, 1)
  assert.equal(hostEntryCheck.online, true)
  assert.equal(hostEntryCheck.planCount, 6)
  assert.equal(cspViolations.length, 0)
  record('T-HOST-CSP', '正式宿主入口模式（web/index.html + client.js）在严格 script-src self CSP 下单次挂载且零违规', hostEntryCheck)

  // ==================== 2. Standalone index.html under EXACT http.ts Strict CSP (#12.5) ====================
  await send('Page.navigate', { url: BASE_URL })
  await delay(400)
  await ev(`window.__hiveDesktop.ready`)
  await delay(150)
  const standaloneCheck = await ev(`({
    mounted: Boolean(window.__hiveDesktop),
    online: window.__hiveDesktop.getState().online,
    planCount: window.__hiveDesktop.getState().plans.length,
  })`)
  assert.equal(standaloneCheck.mounted, true)
  assert.equal(standaloneCheck.online, true)
  assert.equal(cspViolations.length, 0)
  const shotHome1440 = await shot('after-01-home-1440-archive-vs-isolated.png')
  record('T-STANDALONE-CSP', '独立入口 packages/desktop/index.html 在严格 script-src self CSP 下正常挂载（零内联脚本）', standaloneCheck, shotHome1440)

  // ==================== 3. #11 & #12.1 & #12.2 Home checks ====================
  const homeAuditChecks = await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    const headSub = r.querySelector('.page-head-sub')?.innerText || ''
    const filterTexts = [...r.querySelectorAll('.chip-filter')].map((b) => b.innerText.replace(/\\s+/g, ' ').trim())
    const zeroMeterW = r.querySelector('.p-track[data-row-plan="plan:q04:zero"] .p-meter i')?.style?.width || ''
    const q04Short = r.querySelector('.p-row-cell[data-row-plan="plan:q04:zero"] .sub-short')?.innerText || ''
    const q04Bar = r.querySelector('.p-track[data-row-plan="plan:q04:zero"] .p-bar-text')?.innerText || ''
    return { headSub, filterTexts, zeroMeterW, q04Short, q04Bar }
  })()`)
  assert.match(homeAuditChecks.headSub, /1 项只读归档/)
  assert.match(homeAuditChecks.headSub, /1 项已隔离只读/)
  assert.equal(homeAuditChecks.zeroMeterW, '0%')
  assert.equal(homeAuditChecks.q04Short, '待核实证据')
  assert.equal(homeAuditChecks.q04Bar, '待核实证据')
  record('T-11-12-HOME', '正常 R2 只读归档与异常隔离严格区分、0% 进度渲染 0% 条、Q04 缺证无卡显示「待核实证据」', homeAuditChecks)

  // Check Q04 detail status pill (#12.2)
  const q04Pill = await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    r.querySelector('.p-row-cell[data-row-plan="plan:q04:zero"]').click()
    const pill = r.querySelector('.title-row .pill')?.innerText || ''
    r.querySelector('[data-a="goHome"]').click()
    return pill
  })()`)
  assert.equal(q04Pill, '待核实证据')

  // Check #11 isolated plan detail shows verifiableHistory.decisions
  const isoRes = await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    r.querySelector('.p-row-cell[data-row-plan="plan:iso:r3"]').click()
    const vhText = r.querySelector('[data-verifiable-history="true"]')?.innerText || ''
    r.querySelector('[data-a="openDrawer"][data-drawer="log"]').click()
    const logText = r.querySelector('#drawer')?.innerText || ''
    r.querySelector('#drawer [data-a="closeDrawer"]').click()
    return { vhText, logText }
  })()`)
  assert.match(isoRes.vhText, /每月不超过 500 元/)
  assert.match(isoRes.vhText, /待复核 · 不继承批准/)
  assert.match(isoRes.logText, /每月不超过 500 元/)
  const shotIso = await shot('after-11-isolated-verifiable-decisions.png')
  record('T-11-ISO-DETAIL', '隔离详情页与计划记录完整展示 verifiableHistory.decisions（标待复核、不继承批准）', { matched: true }, shotIso)

  // ==================== 4. #1 Colon-ID Full Round-Trip + #7 Dynamic Versioned Decision + #10 Failure Preserves Draft ====================
  await ev(`document.querySelector('#hive').shadowRoot.querySelector('[data-a="goHome"]').click()`)
  await delay(100)
  // Open implicit terminal signoff plan (no nodeId, card.id='plan:implicit:sign:7') from banner primary CTA
  const implicitSignRes = await ev(`(async () => {
    const r = document.querySelector('#hive').shadowRoot
    r.querySelector('.p-row-cell[data-row-plan="plan:implicit:sign"]').click()
    const route = window.__hiveDesktop.getState().route
    r.querySelector('.next .review').click()
    const title = r.querySelector('#drawer #panelTitle')?.innerText || ''
    const fileBtns = r.querySelectorAll('#drawer .openFile').length
    window.__captureSignoffReady = true
    // Preview file -> close preview -> submit signoff
    r.querySelector('#drawer .openFile').click()
    await new Promise((res) => setTimeout(res, 120))
    r.querySelector('#previewDlg [data-a="closePreview"]').click()
    await new Promise((res) => setTimeout(res, 80))
    r.querySelector('#drawer #submitSignoffBtn').click()
    await new Promise((res) => setTimeout(res, 180))
    const finalPlan = window.__hiveDesktop.getState().plans.find((p) => p.id === 'plan:implicit:sign')
    return { route, title, fileBtns, finalStage: finalPlan.stage, lastDecide: window.__rw1.calls.decide.at(-1) }
  })()`)
  assert.equal(implicitSignRes.route.planId, 'plan:implicit:sign')
  assert.equal(implicitSignRes.title, '逐件核对并签收')
  assert.equal(implicitSignRes.fileBtns, 1)
  assert.equal(implicitSignRes.finalStage, 'signed')
  assert.equal(implicitSignRes.lastDecide.req.command.cardId, 'plan:implicit:sign:7')
  record('T-01-IMPLICIT-SIGNOFF', '含冒号标识无 nodeId 隐式终态签收从主按钮打开、SHA-256 预览并签收至 signed', implicitSignRes)

  // Open plan:alpha:1 -> test multi-card strip, dynamic versioned decision (#7), explicit signoff partial reject (#1), material failure preserves draft (#10)
  await ev(`document.querySelector('#hive').shadowRoot.querySelector('[data-a="goHome"]').click()`)
  await delay(80)
  await ev(`document.querySelector('#hive').shadowRoot.querySelector('.p-row-cell[data-row-plan="plan:alpha:1"]').click()`)
  await delay(100)

  const dynDecisionRes = await ev(`(async () => {
    const r = document.querySelector('#hive').shadowRoot
    const chip = r.querySelector('[data-a="openCard"][data-card-kind="decision"][data-card-id="plan:alpha:1:2"]')
    chip.click()
    const optBtns = [...r.querySelectorAll('#drawer .choice')]
    const firstDisabled = optBtns[0]?.disabled
    optBtns[0].click()
    const submitDisabledAfterPick = r.querySelector('#drawer #submitDecisionBtn').disabled
    r.querySelector('#drawer #submitDecisionBtn').click()
    await new Promise((res) => setTimeout(res, 180))
    return {
      optionsRendered: optBtns.length,
      firstDisabled,
      submitDisabledAfterPick,
      lastDecide: window.__rw1.calls.decide.at(-1),
    }
  })()`)
  assert.equal(dynDecisionRes.optionsRendered, 2)
  assert.equal(dynDecisionRes.firstDisabled, false)
  assert.equal(dynDecisionRes.submitDisabledAfterPick, false)
  assert.equal(dynDecisionRes.lastDecide.req.command.cardId, 'plan:alpha:1:2')
  assert.deepEqual(
    { qv: dynDecisionRes.lastDecide.meta.questionVersion, ev: dynDecisionRes.lastDecide.meta.evidenceVersion },
    { qv: 1, ev: 'ev-1' },
  )
  record('T-01-07-DYN-DECISION', '含冒号多卡入口打开动态版本化偏好卡（省略 node.choices、allowFreeReply=false）并带版本提交', dynDecisionRes)

  // Material todo (#10): failure preserves replyDrafts, retry succeeds & clears draft only after read-back!
  const matPreservationRes = await ev(`(async () => {
    const r = document.querySelector('#hive').shadowRoot
    r.querySelector('[data-a="openCard"][data-card-kind="material"][data-card-id="n:mat:todo"]').click()
    const ta = r.querySelector('#drawer #materialInput')
    ta.value = '月均 1500 笔交易，客单价 80 元'
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    window.__rw1.failNextDone = Error('网络瞬时断开')
    r.querySelector('#drawer #submitMaterialBtn').click()
    await new Promise((res) => setTimeout(res, 180))
    const preservedOnFail = Object.values(window.__hiveDesktop.getState().viewState['plan:alpha:1']?.replyDrafts || {})
    // Reopen drawer -> draft is STILL intact -> retry succeeds -> cleared after read-back!
    r.querySelector('#drawer [data-a="closeDrawer"]')?.click()
    r.querySelector('[data-a="openCard"][data-card-kind="material"][data-card-id="n:mat:todo"]').click()
    const restoredText = r.querySelector('#drawer #materialInput')?.value || ''
    r.querySelector('#drawer #submitMaterialBtn').click()
    await new Promise((res) => setTimeout(res, 180))
    const remainingAfterOk = Object.values(window.__hiveDesktop.getState().viewState['plan:alpha:1']?.replyDrafts || {})
    return { preservedOnFail, restoredText, remainingAfterOk }
  })()`)
  assert.ok(matPreservationRes.preservedOnFail.includes('月均 1500 笔交易，客单价 80 元'))
  assert.equal(matPreservationRes.restoredText, '月均 1500 笔交易，客单价 80 元')
  assert.equal(matPreservationRes.remainingAfterOk.length, 0)
  record('T-10-DRAFT-PRESERVE', '本人材料提交遇网络失败不丢草稿，重开抽屉完整恢复，确认落盘后清空', matPreservationRes)

  // Explicit signoff partial reject via primary banner CTA (card.id='plan:alpha:1:4', nodeId='n:sign:explicit')
  const explicitRejectRes = await ev(`(async () => {
    const r = document.querySelector('#hive').shadowRoot
    r.querySelector('.next .review').click()
    const title = r.querySelector('#drawer #panelTitle')?.innerText || ''
    const cb = r.querySelector('#drawer .reject-target[value="n:exp:deliv1"]')
    cb.checked = true
    cb.dispatchEvent(new Event('change', { bubbles: true }))
    const note = r.querySelector('#drawer #rejectNoteInput')
    note.value = '请补充年费对比项'
    note.dispatchEvent(new Event('input', { bubbles: true }))
    r.querySelector('#drawer #submitRejectBtn').click()
    await new Promise((res) => setTimeout(res, 180))
    return { title, lastDecide: window.__rw1.calls.decide.at(-1) }
  })()`)
  assert.equal(explicitRejectRes.title, '逐件核对并签收')
  assert.equal(explicitRejectRes.lastDecide.req.command.cardId, 'plan:alpha:1:4')
  assert.equal(explicitRejectRes.lastDecide.req.command.approve, false)
  assert.deepEqual(explicitRejectRes.lastDecide.req.command.targets, ['n:exp:deliv1'])
  record('T-01-EXPLICIT-REJECT', '含冒号显式签收卡从主按钮打开并完成局部打回（targets 精确传递）', explicitRejectRes)

  // ==================== 5. #4 Attribution Separation + #8 Original-Node correctDecision (with stale preservation & refresh) ====================
  const attrAndCorrRes = await ev(`(async () => {
    const r = document.querySelector('#hive').shadowRoot
    // Check Gantt tag for system auto_resolved & system withdrawn
    const autoBarTag = r.querySelector('[data-bar-id="n:auto:1"]')?.innerText || ''
    const withdrawnBarTag = r.querySelector('[data-bar-id="n:withdrawn:1"]')?.innerText || ''
    // Open system auto_resolved node (allowCorrection: false)
    r.querySelector('[data-a="node"][data-node-id="n:auto:1"]').click()
    const autoDrawerText = r.querySelector('#drawer')?.innerText || ''
    r.querySelector('#drawer [data-a="closeDrawer"]').click()
    // Open system withdrawn node (allowCorrection: true, 2 withdrawals distinguished by cardVersion)
    r.querySelector('[data-a="node"][data-node-id="n:withdrawn:1"]').click()
    const withdrawnDrawerText = r.querySelector('#drawer')?.innerText || ''
    return { autoBarTag, withdrawnBarTag, autoDrawerText, withdrawnDrawerText }
  })()`)
  assert.match(attrAndCorrRes.autoBarTag, /系统推荐/)
  assert.doesNotMatch(attrAndCorrRes.autoBarTag, /已选/)
  assert.equal(attrAndCorrRes.withdrawnBarTag, '系统撤回')
  assert.doesNotMatch(attrAndCorrRes.autoDrawerText, /已记录本人决定/)
  assert.match(attrAndCorrRes.autoDrawerText, /系统自动推荐/)
  assert.match(attrAndCorrRes.autoDrawerText, /禁止纠正/)
  assert.doesNotMatch(attrAndCorrRes.withdrawnDrawerText, /已记录本人决定/)
  assert.match(attrAndCorrRes.withdrawnDrawerText, /卡 v1/)
  assert.match(attrAndCorrRes.withdrawnDrawerText, /卡 v2/)
  const shotCorr = await shot('after-04-08-withdrawn-and-correction.png')
  record('T-04-ATTRIBUTION', '系统撤回（区分 cardVersion/questionVersion）与系统推荐绝不标为「本人决定」', { autoBarTag: attrAndCorrRes.autoBarTag, withdrawnBarTag: attrAndCorrRes.withdrawnBarTag }, shotCorr)

  // Test #8 correctDecision: stale evidence error preserves typed text, refresh rebinds to ev-3, then succeeds!
  const corrPreSubmit = await ev(`(async () => {
    const r = document.querySelector('#hive').shadowRoot
    const ta = r.querySelector('#drawer #correctionNoteInput')
    ta.value = '仍更看重云帆专属客服，改选云帆方案'
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    // First attempt returns STALE_EVIDENCE_VERSION & advances server to ev-3
    const staleErr = Error('STALE_EVIDENCE_VERSION')
    staleErr.code = 'STALE_EVIDENCE_VERSION'
    window.__rw1.failNextCorrect = staleErr
    r.querySelector('#drawer #submitCorrectionBtn').click()
    await new Promise((res) => setTimeout(res, 180))
    const preservedTextAfterStale = r.querySelector('#drawer #correctionNoteInput')?.value || ''
    const staleBanner = r.querySelector('#drawer #correctionSection [role="alert"]')?.innerText || ''
    // Click "刷新版本" inside correction card -> binds ev-3, keeps user input!
    r.querySelector('#drawer #correctionSection [data-a="refresh"]').click()
    await new Promise((res) => setTimeout(res, 180))
    r.querySelector('#drawer #correctionSection')?.scrollIntoView({ block: 'center' })
    const versionTextAfterRefresh = r.querySelector('#drawer #correctionSection')?.innerText || ''
    const inputAfterRefresh = r.querySelector('#drawer #correctionNoteInput')?.value || ''
    return { preservedTextAfterStale, staleBanner, versionTextAfterRefresh, inputAfterRefresh }
  })()`)
  const shotCorrForm = await shot('after-08-correction-form-ev3.png')
  const corrSubmitRes = await ev(`(async () => {
    const r = document.querySelector('#hive').shadowRoot
    // Submit again against latest ev-3 -> succeeds!
    r.querySelector('#drawer #submitCorrectionBtn').click()
    await new Promise((res) => setTimeout(res, 200))
    const drawerAfterSuccess = r.querySelector('#drawer')?.innerText || ''
    r.querySelector('#drawer [data-a="closeDrawer"]')?.click()
    return {
      drawerAfterSuccess,
      calls: window.__rw1.calls.correctDecision,
    }
  })()`).then((x) => ({ ...corrPreSubmit, ...x }))
  assert.equal(corrSubmitRes.preservedTextAfterStale, '仍更看重云帆专属客服，改选云帆方案')
  assert.match(corrSubmitRes.staleBanner, /版本已变化/)
  assert.match(corrSubmitRes.versionTextAfterRefresh, /证据 ev-3/)
  assert.equal(corrSubmitRes.inputAfterRefresh, '仍更看重云帆专属客服，改选云帆方案')
  assert.match(corrSubmitRes.drawerAfterSuccess, /本人纠正决定/)
  assert.equal(corrSubmitRes.calls.length, 2)
  assert.equal(corrSubmitRes.calls[0].req.command.evidenceVersion, 'ev-2')
  assert.equal(corrSubmitRes.calls[1].req.command.evidenceVersion, 'ev-3')
  record('T-08-CORRECT-DECISION', '原节点 correctDecision 遇过期保留输入不自动提交，刷新绑定新证据版本后成功纠正', { attempts: 2, evBefore: 'ev-2', evAfter: 'ev-3' }, shotCorrForm)

  // Check #12.4 proposeDrafts persistence across drawer reopen
  const proposeDraftRes = await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    r.querySelector('[data-a="node"][data-node-id="n:pending:ai"]').click()
    const inst = r.querySelector('#drawer [data-propose-field="instruction"]')
    const reason = r.querySelector('#drawer [data-propose-field="reason"]')
    inst.value = '修改后的未开始节点指令草稿'
    inst.dispatchEvent(new Event('input', { bubbles: true }))
    reason.value = '补充合规审阅要求'
    reason.dispatchEvent(new Event('input', { bubbles: true }))
    r.querySelector('#drawer [data-a="closeDrawer"]').click()
    r.querySelector('[data-a="node"][data-node-id="n:pending:ai"]').click()
    const reopenedInst = r.querySelector('#drawer [data-propose-field="instruction"]')?.value || ''
    const reopenedReason = r.querySelector('#drawer [data-propose-field="reason"]')?.value || ''
    r.querySelector('#drawer [data-a="closeDrawer"]').click()
    return { reopenedInst, reopenedReason }
  })()`)
  assert.equal(proposeDraftRes.reopenedInst, '修改后的未开始节点指令草稿')
  assert.equal(proposeDraftRes.reopenedReason, '补充合规审阅要求')
  record('T-12.4-PROPOSE-DRAFT', 'proposeDrafts 表单输入实时持久化并在重开抽屉后完整恢复', proposeDraftRes)

  // ==================== 6. #2 REAL Page.reload() on Plan Detail WITH Slow Initial Read + ScrollY + SelectedNode ====================
  await setSize(1440, 620, false) // Shorter viewport so plan page scrolls vertically
  await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    r.querySelector('[data-a="node"][data-node-id="n:user:chosen"]').click()
    r.querySelector('#drawer [data-a="closeDrawer"]').click()
    window.scrollTo(0, 220)
    window.dispatchEvent(new Event('scroll'))
    window.__rw1.cfg.delayListMs = 280
    window.__rw1.saveCfg()
  })()`)
  await delay(220)
  const beforeReload = await ev(`({
    route: window.__hiveDesktop.getState().route,
    scrollY: window.scrollY,
    selected: window.__hiveDesktop.getState().viewState['plan:alpha:1']?.selectedNodeId,
  })`)
  assert.equal(beforeReload.route.page, 'plan')
  assert.equal(beforeReload.route.planId, 'plan:alpha:1')
  assert.equal(beforeReload.selected, 'n:user:chosen')
  assert.ok(beforeReload.scrollY >= 150)

  // Real browser reload!
  await send('Page.reload')
  await delay(90) // Mid-flight during slow 280ms initial read!
  const midSlowLoad = await ev(`(() => {
    const st = window.__hiveDesktop?.getState?.()
    const txt = document.querySelector('#hive')?.shadowRoot?.querySelector('#app')?.innerText || ''
    return { routePage: st?.route?.page, initialLoaded: st?.initialLoaded, hasLoadingText: txt.includes('正在读取计划详情') }
  })()`)
  assert.equal(midSlowLoad.routePage, 'plan')
  assert.equal(midSlowLoad.initialLoaded, false)
  assert.equal(midSlowLoad.hasLoadingText, true)

  await ev(`window.__hiveDesktop.ready`)
  await delay(200)
  const afterReload = await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    const st = window.__hiveDesktop.getState()
    return {
      route: st.route,
      h1: r.querySelector('h1')?.innerText || '',
      selectedChip: r.querySelector('.toolbar-left .pill')?.innerText || '',
      scrollY: Math.round(window.scrollY),
    }
  })()`)
  await ev(`window.__rw1.cfg.delayListMs = 0; window.__rw1.saveCfg()`)
  assert.equal(afterReload.route.page, 'plan')
  assert.equal(afterReload.route.planId, 'plan:alpha:1')
  assert.match(afterReload.h1, /含冒号核心标识与全链路样本/)
  assert.match(afterReload.selectedChip, /本人已选节点/)
  assert.ok(afterReload.scrollY >= 150, `expected restored scrollY >= 150, got ${afterReload.scrollY}`)
  const shotReload = await shot('after-02-real-reload-plan-restored.png')
  record('T-02-REAL-RELOAD', '计划页真重载 + 280ms 慢首读不踢回首页，完整恢复可见计划页、选中节点与 scrollY', { midSlowLoad, afterReload }, shotReload)

  // ==================== 7. #12.3 Narrow Screen Single-Plan Signoff Diamond .out Visible + #2 Narrow/Wide & List Round-Trip ====================
  await setSize(390, 844, true)
  const narrowPlanOut = await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    const outEl = r.querySelector('.time .out')
    const tw = r.querySelector('.timewrap')
    outEl?.scrollIntoView({ block: 'center', inline: 'center' })
    if (tw && outEl) {
      const b = outEl.getBoundingClientRect()
      const twB = tw.getBoundingClientRect()
      if (b.right > twB.right) tw.scrollLeft += b.right - twB.right + 24
    }
    return {
      exists: Boolean(outEl),
      display: outEl ? getComputedStyle(outEl).display : 'missing',
      text: outEl?.innerText || '',
    }
  })()`)
  assert.equal(narrowPlanOut.exists, true)
  assert.notEqual(narrowPlanOut.display, 'none')
  assert.ok(narrowPlanOut.text.length > 0)
  const shotNarrowSignoff = await shot('after-12-narrow-signoff-label-visible.png')
  record('T-12.3-NARROW-OUT', '窄屏 390px 单计划甘特图签收菱形 .out 文字标签保持可见', narrowPlanOut, shotNarrowSignoff)

  // Go Home on 390px -> verify default today pill visible -> manual scroll -> reload -> list toggle -> refresh -> 390->1440->390 round-trip
  await ev(`document.querySelector('#hive').shadowRoot.querySelector('[data-a="goHome"]').click()`)
  await delay(180)
  const defaultTodayVis = await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    const tw = r.querySelector('.timewrap')
    const nt = r.querySelector('.nowtag')
    const twR = tw.getBoundingClientRect()
    const ntR = nt.getBoundingClientRect()
    return {
      todayText: nt.innerText,
      visible: ntR.left >= twR.left - 2 && ntR.right <= twR.right + 2,
    }
  })()`)
  assert.equal(defaultTodayVis.visible, true)

  // Manual scroll to x=175 on narrow 390px
  await ev(`(() => {
    const tw = document.querySelector('#hive').shadowRoot.querySelector('.timewrap')
    tw.scrollLeft = 175
    tw.dispatchEvent(new Event('scroll'))
  })()`)
  await delay(220)

  // List <-> Gantt round-trip
  await ev(`document.querySelector('#hive').shadowRoot.querySelector('[data-a="homeView"][data-view="list"]').click()`)
  await delay(100)
  await ev(`document.querySelector('#hive').shadowRoot.querySelector('[data-a="homeView"][data-view="gantt"]').click()`)
  await delay(150)
  const xAfterList = await ev(`Math.round(document.querySelector('#hive').shadowRoot.querySelector('.timewrap').scrollLeft)`)
  assert.ok(Math.abs(xAfterList - 175) <= 4, `expected ~175 after list round-trip, got ${xAfterList}`)

  // Refresh button on narrow Home
  await ev(`document.querySelector('#hive').shadowRoot.querySelector('#refresh').click()`)
  await delay(200)
  const xAfterRefresh = await ev(`Math.round(document.querySelector('#hive').shadowRoot.querySelector('.timewrap').scrollLeft)`)
  assert.ok(Math.abs(xAfterRefresh - 175) <= 4, `expected ~175 after refresh, got ${xAfterRefresh}`)

  // Wide <-> Narrow round-trip: 390 -> 1440 -> 390
  await setSize(1440, 920, false)
  await delay(220)
  await setSize(390, 844, true)
  await delay(240)
  const xAfterWideNarrow = await ev(`Math.round(document.querySelector('#hive').shadowRoot.querySelector('.timewrap').scrollLeft)`)
  assert.ok(Math.abs(xAfterWideNarrow - 175) <= 4, `expected ~175 after 390->1440->390, got ${xAfterWideNarrow}`)

  // Real Page.reload() on narrow Home preserves manual scrollX
  await send('Page.reload')
  await delay(400)
  await ev(`window.__hiveDesktop.ready`)
  await delay(200)
  const xAfterHomeReload = await ev(`Math.round(document.querySelector('#hive').shadowRoot.querySelector('.timewrap').scrollLeft)`)
  assert.ok(Math.abs(xAfterHomeReload - 175) <= 4, `expected ~175 after real Home reload, got ${xAfterHomeReload}`)
  record('T-02-SCROLL-ROUNDTRIPS', '首页默认今天可见，手动横移在列表往返、刷新、390↔1440 宽窄往返与真重载后全部保持', {
    defaultTodayVis,
    xAfterList,
    xAfterRefresh,
    xAfterWideNarrow,
    xAfterHomeReload,
  })

  // ==================== 8. #5 & #6 Drawer Refresh Rebinding, Clearing Old Checks & Budget Recovery Submit ====================
  await setSize(1440, 920, false)
  const recRefreshRes = await ev(`(async () => {
    const r = document.querySelector('#hive').shadowRoot
    r.querySelector('.p-row-cell[data-row-plan="plan:rec:budget"]').click()
    r.querySelector('.next .review').click()
    // Check the checkbox
    const cb1 = r.querySelector('#drawer .rec-check')
    cb1.checked = true
    cb1.dispatchEvent(new Event('change', { bubbles: true }))
    // Bump server revision/card version on next list() then click drawer's "刷新并查看已有结果"
    window.__rw1.cfg.bumpRecoveryOnNextList = true
    r.querySelector('#drawer [data-a="refresh"]').click()
    await new Promise((res) => setTimeout(res, 220))
    const checkedAfterRefresh = Boolean(r.querySelector('#drawer .rec-check')?.checked)
    const approveDisabledAfterRefresh = Boolean(r.querySelector('#drawer #approveRecoveryBtn')?.disabled)
    const headerAfterRefresh = r.querySelector('#drawer')?.innerText || ''
    // Now re-check and submit -> MUST actually call decide() with latest revision & version, NO snapshot fields!
    const cb2 = r.querySelector('#drawer .rec-check')
    cb2.checked = true
    cb2.dispatchEvent(new Event('change', { bubbles: true }))
    r.querySelector('#drawer #approveRecoveryBtn').click()
    await new Promise((res) => setTimeout(res, 220))
    const lastDecide = window.__rw1.calls.decide.at(-1)
    return {
      checkedAfterRefresh,
      approveDisabledAfterRefresh,
      showsUpdatedVersion: headerAfterRefresh.includes('计划 r9') && headerAfterRefresh.includes('卡 v4'),
      submittedRevision: lastDecide?.meta?.revision,
      submittedCardVersion: lastDecide?.req?.command?.version,
      submittedDigest: lastDecide?.meta?.evidenceDigest,
      hasSnapshotsField: 'recoverySnapshots' in (lastDecide?.meta || {}) || 'snapshots' in (lastDecide?.meta || {}),
    }
  })()`)
  assert.equal(recRefreshRes.checkedAfterRefresh, false)
  assert.equal(recRefreshRes.approveDisabledAfterRefresh, true)
  assert.equal(recRefreshRes.showsUpdatedVersion, true)
  assert.equal(recRefreshRes.submittedRevision, 9)
  assert.equal(recRefreshRes.submittedCardVersion, 4)
  assert.ok(recRefreshRes.submittedDigest?.length === 64)
  assert.equal(recRefreshRes.hasSnapshotsField, false)
  const shotRec = await shot('after-05-06-recovery-rebound-approved.png')
  record('T-05-06-RECOVERY-REFRESH', '恢复卡支持 budget 前序，抽屉刷新重绑新版卡并清空旧勾选，再勾选后正常提交且不传快照', recRefreshRes, shotRec)

  // ==================== 9. #3 Planning/Revise Dedup, Late Response Isolation & Unsent Edit Alignment ====================
  const p3FullRes = await ev(`(async () => {
    const r = document.querySelector('#hive').shadowRoot
    r.querySelector('[data-a="goHome"]').click()
    r.querySelector('#create').click()
    const ta = r.querySelector('#createInput')
    ta.value = '【模拟】慢规划目标防劫持与双击去重'
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    window.__rw1.delayPlanMs = 240
    const beforePlanCalls = window.__rw1.calls.plan.length
    // Double-click submit!
    r.querySelector('#submitGoalBtn').click()
    r.querySelector('#submitGoalBtn').click()
    // Switch away to plan:alpha:1 and open a node drawer BEFORE plan() resolves
    r.querySelector('[data-a="createBack"]').click()
    r.querySelector('.p-row-cell[data-row-plan="plan:alpha:1"]').click()
    r.querySelector('[data-a="node"][data-node-id="n:user:chosen"]').click()
    await new Promise((res) => setTimeout(res, 340))
    window.__rw1.delayPlanMs = 0
    const planCallDelta = window.__rw1.calls.plan.length - beforePlanCalls
    const routeAfterLatePlan = window.__hiveDesktop.getState().route
    const drawerStillOpen = r.querySelector('#drawer').open
    r.querySelector('#drawer [data-a="closeDrawer"]').click()

    // Now test revise dedup + typing M2 while M1 in flight -> connects to v2 while keeping M2 -> M2 succeeds to v3!
    r.querySelector('[data-a="goHome"]').click()
    r.querySelector('.p-row-cell[data-row-plan="draft:colon:1"]').click()
    const refTa = r.querySelector('#refineInput')
    refTa.value = '第一版修改 M1'
    refTa.dispatchEvent(new Event('input', { bubbles: true }))
    window.__rw1.delayReviseMs = 220
    const beforeRevCalls = window.__rw1.calls.revise.length
    // Double-click revise!
    r.querySelector('#reviseBtn').click()
    r.querySelector('#reviseBtn').click()
    // While M1 is in flight, user edits input to M2!
    refTa.value = '第二版改口修改 M2'
    refTa.dispatchEvent(new Event('input', { bubbles: true }))
    await new Promise((res) => setTimeout(res, 320))
    window.__rw1.delayReviseMs = 0
    const revCallDeltaAfterM1 = window.__rw1.calls.revise.length - beforeRevCalls
    const clientRevAfterM1 = window.__hiveDesktop.getState().drafts.find((d) => d.id === 'draft:colon:1').revision
    const inputPreservedAfterM1 = r.querySelector('#refineInput')?.value || ''
    // Now submit M2 -> must use revision: 2 and advance cleanly to v3!
    r.querySelector('#reviseBtn').click()
    await new Promise((res) => setTimeout(res, 150))
    const clientRevAfterM2 = window.__hiveDesktop.getState().drafts.find((d) => d.id === 'draft:colon:1').revision
    const m2MetaRev = window.__rw1.calls.revise.at(-1)?.meta?.revision
    return {
      planCallDelta,
      routeAfterLatePlan,
      drawerStillOpen,
      revCallDeltaAfterM1,
      clientRevAfterM1,
      inputPreservedAfterM1,
      clientRevAfterM2,
      m2MetaRev,
    }
  })()`)
  assert.equal(p3FullRes.planCallDelta, 1)
  assert.equal(p3FullRes.routeAfterLatePlan.page, 'plan')
  assert.equal(p3FullRes.routeAfterLatePlan.planId, 'plan:alpha:1')
  assert.equal(p3FullRes.drawerStillOpen, true)
  assert.equal(p3FullRes.revCallDeltaAfterM1, 1)
  assert.equal(p3FullRes.clientRevAfterM1, 2)
  assert.equal(p3FullRes.inputPreservedAfterM1, '第二版改口修改 M2')
  assert.equal(p3FullRes.m2MetaRev, 2)
  assert.equal(p3FullRes.clientRevAfterM2, 3)
  record('T-03-DEDUP-LATE-REVISE', '规划/修改双击去重、切计划后迟到响应不劫持路由/抽屉、改口保留未发输入并衔接最新 v2→v3', p3FullRes)

  // ==================== 10. #9 Fresh Blank vs Resume Unsent + Replan Materials (Keep / Delete-One / Delete-All []) ====================
  const p9AndMaterialsRes = await ev(`(async () => {
    const r = document.querySelector('#hive').shadowRoot
    r.querySelector('[data-a="createBack"]').click()
    // 1) Type unsent draft, return, then click fresh blank "+ 新建计划" -> blank! Switcher can still resume old!
    r.querySelector('#create').click()
    const ta1 = r.querySelector('#createInput')
    ta1.value = '【模拟】暂存的未发送目标'
    ta1.dispatchEvent(new Event('input', { bubbles: true }))
    r.querySelector('[data-a="createBack"]').click()
    r.querySelector('#create').click()
    const freshBlankVal = r.querySelector('#createInput')?.value || ''
    // Resume saved unsent draft via switcher
    r.querySelector('[data-a="toggleSwitcher"]').click()
    r.querySelector('[data-a="resumeUnsent"]').click()
    const resumedVal = r.querySelector('#createInput')?.value || ''
    r.querySelector('[data-a="createBack"]').click()

    // 2) Replan from plan:alpha:1 (has 2 verifiable materials; withdrawn/system nodes must NOT appear as 原选择!)
    r.querySelector('.p-row-cell[data-row-plan="plan:alpha:1"]').click()
    r.querySelector('[data-a="replanCurrent"]').click()
    const replanInitialText = r.querySelector('#createInput')?.value || ''

    // Case A: Keep all materials untouched -> meta.materials MUST be omitted (undefined)!
    r.querySelector('#submitGoalBtn').click()
    await new Promise((res) => setTimeout(res, 150))
    const keepMeta = window.__rw1.calls.plan.at(-1).meta

    // Go back to plan:alpha:1, replan again, delete 1 material -> meta.materials = [remaining 1]!
    r.querySelector('[data-a="createBack"]').click()
    r.querySelector('[data-a="replanCurrent"]').click()
    r.querySelector('[data-a="rmCreateMat"][data-mat-id="mat:1"]').click()
    // Also verify leaving and clicking replanCurrent again preserves edits!
    const taDel1 = r.querySelector('#createInput')
    taDel1.value = taDel1.value + '\\n【模拟】用户补充改动'
    taDel1.dispatchEvent(new Event('input', { bubbles: true }))
    r.querySelector('[data-a="createBack"]').click()
    r.querySelector('[data-a="replanCurrent"]').click()
    const replanPreservedEdit = r.querySelector('#createInput')?.value || ''
    r.querySelector('#submitGoalBtn').click()
    await new Promise((res) => setTimeout(res, 150))
    const delOneMeta = window.__rw1.calls.plan.at(-1).meta

    // Go back to plan:alpha:1, replan again, delete ALL materials -> meta.materials MUST be explicit []!
    r.querySelector('[data-a="createBack"]').click()
    r.querySelector('[data-a="replanCurrent"]').click()
    r.querySelector('[data-a="rmCreateMat"][data-mat-id="mat:1"]').click()
    r.querySelector('[data-a="rmCreateMat"][data-mat-id="mat:2"]').click()
    const clearedBanner = r.querySelector('.composer-materials')?.innerText || ''
    r.querySelector('#submitGoalBtn').click()
    await new Promise((res) => setTimeout(res, 150))
    const delAllMeta = window.__rw1.calls.plan.at(-1).meta

    return {
      freshBlankVal,
      resumedVal,
      replanInitialText,
      replanPreservedEdit: replanPreservedEdit.includes('【模拟】用户补充改动'),
      keepMaterialsUndefined: keepMeta.materials === undefined,
      delOneMaterialsNames: delOneMeta.materials?.map((m) => m.name),
      delAllMaterialsIsEmptyArray: Array.isArray(delAllMeta.materials) && delAllMeta.materials.length === 0,
      clearedBanner,
    }
  })()`)
  assert.equal(p9AndMaterialsRes.freshBlankVal, '')
  assert.equal(p9AndMaterialsRes.resumedVal, '【模拟】暂存的未发送目标')
  assert.doesNotMatch(p9AndMaterialsRes.replanInitialText, /青禾方案/) // system withdrawal NOT inherited!
  assert.doesNotMatch(p9AndMaterialsRes.replanInitialText, /标准模板 A/) // system recommendation NOT inherited!
  assert.match(p9AndMaterialsRes.replanInitialText, /原选择（待复核，不继承本人批准）本人已选节点/)
  assert.equal(p9AndMaterialsRes.replanPreservedEdit, true)
  assert.equal(p9AndMaterialsRes.keepMaterialsUndefined, true)
  assert.deepEqual(p9AndMaterialsRes.delOneMaterialsNames, ['合规条款_模拟.pdf'])
  assert.equal(p9AndMaterialsRes.delAllMaterialsIsEmptyArray, true)
  const shotCreate = await shot('after-09-replan-materials-and-fresh.png')
  record('T-09-FRESH-AND-MATERIALS', '空白新建与恢复未发分离、重拟不继承系统撤回/推荐且保留未发编辑、复制材料覆盖保留/删一/全删([])', p9AndMaterialsRes, shotCreate)

  assert.equal(pageErrors.length, 0, 'Unexpected page errors: ' + pageErrors.join('; '))
  assert.equal(consoleErrors.length, 0, 'Unexpected console errors: ' + consoleErrors.join('; '))
  assert.equal(cspViolations.length, 0, 'Unexpected CSP violations: ' + cspViolations.join('; '))
  assert.equal(externalReqs.length, 0, 'Unexpected external requests: ' + externalReqs.join('; '))

  const summary = {
    timestamp: new Date().toISOString(),
    csp: STRICT_CSP,
    totalGroups: results.length,
    passedGroups: results.filter((r) => r.pass).length,
    pageErrors,
    consoleErrors,
    cspViolations,
    externalReqs,
    results,
  }
  fs.writeFileSync(path.join(rwDir, 'after-browser-results.json'), JSON.stringify(summary, null, 2))
  console.log(`\nALL ${results.length}/${results.length} REWORK-1 BROWSER REGRESSION GROUPS PASSED (JS errors=0, CSP violations=0, external=0)`)
} finally {
  proc.kill()
  await new Promise((r) => proc.once('exit', r))
  server.close()
  try { fs.rmSync(profile, { recursive: true, force: true }) } catch {}
}
