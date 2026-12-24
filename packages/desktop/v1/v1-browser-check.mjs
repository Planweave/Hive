// Independent Hive v1 Formal Desktop Self-Test Suite (Real Headless Chrome via CDP)
// Serves packages/desktop/ with hive-connect's strict CSP and injects temporary 【模拟】 service stubs.
// Covers U01-U07, P01-P04, Q01-Q10, D01-D05, R01-R03, offline boundary, and H05 narrow/short-bar/right-scroll geometry.

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'

const desktopDir = path.resolve(import.meta.dirname, '..')
const v1Dir = path.join(desktopDir, 'v1')
const afterDir = path.join(v1Dir, 'after')
fs.mkdirSync(afterDir, { recursive: true })

const sha = (s) => createHash('sha256').update(s).digest('hex')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
}

// Serve formal packages/desktop with strict CSP matching hive-connect/packages/daemon/src/http.ts
const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0]
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '')
  const fp = path.join(desktopDir, rel)
  if (!fp.startsWith(desktopDir) || !fs.existsSync(fp)) {
    res.writeHead(404).end('Not found')
    return
  }
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  )
  res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' })
  res.end(fs.readFileSync(fp))
})

await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const BASE_URL = `http://127.0.0.1:${port}/`

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-v1-browser-'))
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
      const msg = o.params.args.map((a) => a.value || a.description).join(' ')
      consoleErrors.push(msg)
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
  await delay(140)
}
const shot = async (name) => {
  const { data } = await send('Page.captureScreenshot', { format: 'png' })
  const fp = path.join(afterDir, name)
  fs.writeFileSync(fp, Buffer.from(data, 'base64'))
  return fp
}
const record = (id, title, details) => {
  results.push({ id, title, pass: true, details })
  console.log(`PASS ${id} · ${title}`)
}

// Build rich independent temporary 【模拟】 service bootstrap script injected per test phase
function buildMockServiceScript() {
  const textDoc1 = '【模拟】春季新品包装厂选型建议正文 v1：推荐东辰包材，综合单价省 12%。'
  const textDoc1V2 = '【模拟】春季新品包装厂选型建议正文 v2（已补充押金与年费条款）：推荐东辰包材，年省 2.4 万元。'
  const textDoc2 = '【模拟】三家环保纸盒同口径比价表正文 v1：东辰 / 捷达 / 恒信明细对比。'
  const textMat = '【模拟】原始三家报价单参考素材（不进入签收清单）。'
  const textChk = '【模拟】verify.review 检查通过记录（不进入签收清单）。'
  const textRecA = '【模拟】原轮次 A 核回稿件正文'
  const shaDoc1 = sha(textDoc1)
  const shaDoc1V2 = sha(textDoc1V2)
  const shaDoc2 = sha(textDoc2)
  const shaMat = sha(textMat)
  const shaChk = sha(textChk)
  const shaRecA = sha(textRecA)

  return `
  (() => {
    const DAY = 86400000
    const now = Date.now()
    const dayIso = (delta) => {
      const d = new Date(now + delta * DAY)
      const y = d.getFullYear()
      const m = String(d.getMonth() + 1).padStart(2, '0')
      const dd = String(d.getDate()).padStart(2, '0')
      return y + '-' + m + '-' + dd
    }
    const ts = (deltaHours) => new Date(now + deltaHours * 3600000).toISOString()

    const state = {
      calls: [],
      confirmCount: 0,
      reviseCount: 0,
      decideCount: 0,
      doneCount: 0,
      slowNextRevise: false,
      slowResolve: null,
      failDecisionWithWithdrawn: false,
      drafts: [
        {
          id: 'draft-cold-1',
          revision: 1,
          origin: 'new',
          ruleVersion: 'hive-v1',
          name: '【模拟】华东仓冬季冷链专线评估',
          goal: '【模拟】评估华东仓两条冬季冷链专线并给出一页决策方案',
          success: '输出冷链决策简报',
          minutes: 45,
          mode: 'delivery',
          limitation: '仅【模拟】文本比较，不发起采购或签约',
          startAt: dayIso(2),
          endAt: dayIso(11),
          deadline: dayIso(12),
          budget: { tokens: 15000, activeMinutes: 45, usd: null },
          authorization: { capabilities: ['ai.compose', 'human.choose', 'human.signoff'], denyToolTags: ['purchase'], scope: 'simulation' },
          deliverables: [{ nodeId: 'c2', title: '冷链专线决策简报', purpose: 'deliverable' }],
          materials: [{ id: 'm-cold', name: '华东仓历史温控日志_模拟.csv', size: '64 KB', kind: '数据' }],
          planningCalls: 1,
          executionCount: 0,
          validation: { status: 'valid', repairCount: 0, message: '校验通过', canConfirm: true },
          nodes: [
            { id: 'c1', title: '核对温控日志与损耗口径', policy: '探索', purpose: 'material', kind: 'ai', minutes: 15, dependsOn: [], why: '拉齐口径', gate: '口径一致' },
            { id: 'c2', title: '冷链专线决策简报', policy: '交付', purpose: 'deliverable', kind: 'ai', minutes: 30, dependsOn: ['c1'], why: '输出成品', gate: '本人签收' },
          ]
        }
      ],
      plans: [
        // 1. Payment tool selection: waiting versioned preference decision + running shared material + 4 strategies / 5 targets (U01, Q02, Q06, Q07)
        {
          id: 'plan-pay',
          revision: 7,
          stage: 'active',
          origin: 'new',
          ruleVersion: 'hive-v1',
          name: '【模拟】收款工具调研',
          goal: '【模拟】调研三款收款工具，帮我决定用哪款，最后给我一页建议。',
          success: '明确推荐并签收一页选型建议',
          startAt: dayIso(-2),
          endAt: dayIso(2),
          deadline: dayIso(3),
          deadlineAtRisk: true,
          eta: '选择后约 3 分钟出建议',
          waitMinutes: 5,
          planningCalls: 1,
          executionCount: 2,
          materials: [{ id: 'm1', name: '三款工具报价汇总_模拟.xlsx', size: '42 KB', kind: '表格' }],
          strategies: [
            { policy: '探索', targets: [{ id: 'n2', title: '整理三款工具对比表', why: '统一口径' }] },
            { policy: '反馈', targets: [{ id: 'n3', title: '确定推荐方案', why: '存在取舍时询问' }] },
            { policy: '指标', targets: [{ id: 'n5', title: '核对月费与到账时效', why: '量化差异' }] },
            { policy: '交付', targets: [{ id: 'n7', title: '同步整理合规引用目录', why: '并行整理' }, { id: 'n8', title: '核对历史账单口径', why: '并行核验' }] },
          ],
          cards: [
            {
              id: 'card-pay-dec',
              version: 2,
              kind: 'decision',
              nodeId: 'n3',
              targets: ['n1'],
              decision: {
                questionVersion: 1,
                evidenceVersion: 'ev-1',
                prompt: 'A 每月省 200 元，B 早一天到账。你更看重哪一项？',
                recommendation: '如果晚一天不影响周转，建议选 A。',
                hint: '仅记录本次计划内有效的偏好',
                scope: 'plan',
                allowFreeReply: true,
                allowCorrection: true,
                options: [
                  { id: 'cost', key: 'A', label: '每月省 200 元（青禾）', note: '每月省 200 元', detail: '400 元/月 · 次日到账' },
                  { id: 'speed', key: 'B', label: '提前一天到账（云帆）', note: '提前一天到账', detail: '600 元/月 · 当天到账' }
                ],
                basis: {
                  summary: '费用优先选 A，速度优先选 B；C 费用更高且无速度优势。',
                  columns: ['工具', '费率', '月费', '到账时间'],
                  rows: [['A · 青禾', '0.4%', '400 元', '次日'], ['B · 云帆', '0.6%', '600 元', '当天'], ['C · 谷雨', '0.7%', '700 元', '次日']],
                  sources: ['【模拟】《青禾商户费率卡》12 月版', '【模拟】《云帆标准合同》第 3 条'],
                  gap: null,
                  conflict: null
                }
              }
            }
          ],
          nodes: [
            { id: 'n1', title: '收集三款报价', policy: '探索', purpose: 'material', reusable: true, kind: 'ai', phase: 'done', status: 'done', minutes: 10, startedAt: ts(-48), endedAt: ts(-36), dependsOn: [], why: '获取客观条款', gate: '出处完整' },
            { id: 'n2', title: '整理三款工具对比表', policy: '探索', purpose: 'material', reusable: true, kind: 'ai', phase: 'running', status: 'running', minutes: 5, startedAt: ts(-12), dependsOn: ['n1'], why: '等待期并行整理共用材料', gate: '口径一致' },
            { id: 'n3', title: '确定推荐方案', policy: '反馈', kind: 'decision', phase: 'waiting_human', capability: 'human.choose', choices: ['每月省 200 元', '提前一天到账'], status: 'waiting', minutes: 2, startedAt: ts(-4), dependsOn: ['n1'], why: '存在偏好取舍', gate: '本人明确选择' },
            { id: 'n5', title: '核对月费与到账时效', policy: '指标', purpose: 'material', reusable: true, kind: 'ai', phase: 'waiting_external', observing: true, status: 'waiting', minutes: 4, startedAt: ts(-6), dependsOn: ['n1'], why: '持续观察到账口径', gate: '时效核实' },
            { id: 'n7', title: '同步整理合规引用目录', policy: '交付', purpose: 'material', reusable: true, kind: 'ai', phase: 'running', status: 'running', minutes: 4, startedAt: ts(-5), dependsOn: ['n1'], why: '共用材料并行整理', gate: '出处完整' },
            { id: 'n8', title: '核对历史账单口径', policy: '交付', purpose: 'material', reusable: true, kind: 'ai', phase: 'running', status: 'running', minutes: 4, startedAt: ts(-5), dependsOn: ['n1'], why: '共用材料并行核验', gate: '口径一致' },
            { id: 'n4', title: '撰写一页选型建议', policy: '交付', purpose: 'deliverable', kind: 'ai', phase: 'pending', status: 'planned', minutes: 3, dependsOn: ['n2', 'n3'], why: '结论依赖选择与材料', gate: '待选择后解锁' },
            { id: 'n6', title: '校验交付口径', policy: '交付', purpose: 'check', kind: 'tool', phase: 'pending', status: 'planned', minutes: 2, dependsOn: ['n4'], why: '检查数字一致', gate: '校验通过' },
          ],
          logs: [
            { at: ts(-4), actor: 'Hive', message: '费用优先选 A，速度优先选 B，已发起偏好选择（问题 v1 / 证据 ev-1），共用材料继续推进。' }
          ]
        },

        // 2. Packaging bidding: signoff with 2 deliverables + material + check + historical version (D01, D02)
        {
          id: 'plan-pkg',
          revision: 9,
          stage: 'active',
          origin: 'new',
          ruleVersion: 'hive-v1',
          name: '【模拟】春季新品包装打样比价',
          goal: '【模拟】对比三家包装厂报价，交付选型建议与比价表两件成品并逐件预览签收。',
          success: '逐件预览两稿后签收',
          startAt: dayIso(-7),
          endAt: dayIso(1),
          cards: [
            {
              id: 'card-pkg-sign',
              version: 4,
              kind: 'signoff',
              nodeId: 'p-gate',
              targets: ['p-doc1', 'p-doc2'],
              manifest: [
                { nodeId: 'p-doc1', runId: 'r-d1-v1', version: 1, path: '包装选型建议.md', sha256: '${shaDoc1}' },
                { nodeId: 'p-doc2', runId: 'r-d2-v1', version: 1, path: '包装比价表.md', sha256: '${shaDoc2}' }
              ]
            }
          ],
          nodes: [
            {
              id: 'p-mat', title: '三家报价原始素材', policy: '探索', purpose: 'material', kind: 'ai', phase: 'done', status: 'done', version: 1, current: 'r-mat-1',
              startedAt: ts(-160), endedAt: ts(-120), dependsOn: [],
              outputs: [{ runId: 'r-mat-1', version: 1, summary: '原始报价素材', artifacts: [{ path: '原始报价.xlsx', sha256: '${shaMat}', text: '${textMat}' }] }]
            },
            {
              id: 'p-doc1', title: '包装厂选型建议', policy: '交付', purpose: 'deliverable', kind: 'ai', phase: 'done', status: 'done', version: 1, current: 'r-d1-v1',
              startedAt: ts(-110), endedAt: ts(-60), dependsOn: ['p-mat'],
              outputs: [
                { runId: 'r-d1-v0', version: 0, summary: '历史草稿', artifacts: [{ path: '包装选型建议.md', sha256: '${sha('old')}', text: '【模拟】已过期历史版' }] },
                { runId: 'r-d1-v1', version: 1, summary: '选型建议 v1', artifacts: [{ path: '包装选型建议.md', sha256: '${shaDoc1}', text: '${textDoc1}' }] }
              ]
            },
            {
              id: 'p-doc2', title: '环保纸盒同口径比价表', policy: '交付', purpose: 'deliverable', kind: 'ai', phase: 'done', status: 'done', version: 1, current: 'r-d2-v1',
              startedAt: ts(-110), endedAt: ts(-55), dependsOn: ['p-mat'],
              outputs: [{ runId: 'r-d2-v1', version: 1, summary: '比价表 v1', artifacts: [{ path: '包装比价表.md', sha256: '${shaDoc2}', text: '${textDoc2}' }] }]
            },
            {
              id: 'p-chk', title: '核对报价与口径检查', policy: '反馈', purpose: 'check', kind: 'tool', phase: 'done', status: 'done', version: 1, current: 'r-chk-1',
              startedAt: ts(-50), endedAt: ts(-48), dependsOn: ['p-doc1'],
              outputs: [{ runId: 'r-chk-1', version: 1, summary: '检查通过', check: { ok: true, reason: '金额一致' }, artifacts: [{ path: 'check.log', sha256: '${shaChk}', text: '${textChk}' }] }]
            },
            {
              id: 'p-gate', title: '显式签收两件成品', policy: '交付', kind: 'signoff', phase: 'waiting_human', status: 'waiting', version: 1,
              startedAt: ts(-24), dependsOn: ['p-doc1', 'p-doc2', 'p-chk']
            },
            {
              id: 'p-tail', title: '补充签约归档备注', policy: '反馈', kind: 'user', capability: 'human.choose', choices: [], phase: 'pending', status: 'planned', version: 1,
              dependsOn: ['p-gate']
            }
          ]
        },

        // 3. Short-bar plan (2-day span) to verify short-bar text legibility (U07) + system withdrawal (Q08)
        {
          id: 'plan-short',
          revision: 5,
          stage: 'active',
          origin: 'new',
          ruleVersion: 'hive-v1',
          name: '【模拟】周末读书会主题快速评估',
          goal: '【模拟】2 天内完成读书会场地与主题推荐',
          success: '确定推荐并输出邀请函',
          startAt: dayIso(-1),
          endAt: dayIso(0),
          summary: '已撤回旧问题 · 正在撰写邀请函',
          withdrawals: [
            {
              nodeId: 's2',
              questionVersion: 1,
              originalQuestion: '书店 A 免费但偏远，咖啡馆 B 近但收费，选哪个？',
              reason: '已核实书店 A 本周末免场地费且地铁直达，两种偏好均选 A。',
              evidenceVersion: 'ev-2',
              basis: { summary: 'A 费用低且交通更近，原取舍已消失。', columns: ['场地', '费用', '地铁'], rows: [['书店 A', '0 元', '3 分钟'], ['咖啡馆 B', '500 元', '6 分钟']], sources: ['【模拟】书店 A 最新确认函'] },
              at: ts(-2),
              actor: 'system'
            }
          ],
          cards: [],
          nodes: [
            { id: 's1', title: '核对场地最新条款', policy: '探索', purpose: 'material', reusable: true, kind: 'ai', phase: 'done', status: 'done', startedAt: ts(-20), endedAt: ts(-12), dependsOn: [] },
            {
              id: 's2', title: '确定活动场地', policy: '反馈', kind: 'decision', phase: 'done', status: 'done', startedAt: ts(-12), endedAt: ts(-2), dependsOn: ['s1'],
              withdrawal: {
                questionVersion: 1,
                originalQuestion: '书店 A 免费但偏远，咖啡馆 B 近但收费，选哪个？',
                reason: '已核实书店 A 本周末免场地费且地铁直达，两种偏好均选 A。',
                evidenceVersion: 'ev-2',
                at: ts(-2),
                actor: 'system'
              }
            },
            { id: 's3', title: '撰写读书会邀请函', policy: '交付', purpose: 'deliverable', kind: 'ai', phase: 'running', status: 'running', startedAt: ts(-2), dependsOn: ['s2'] },
            { id: 's4', title: '核对邀请函细节', policy: '反馈', purpose: 'check', kind: 'tool', phase: 'pending', status: 'planned', dependsOn: ['s3'] },
            { id: 's5', title: '提交签收', policy: '交付', kind: 'signoff', phase: 'pending', status: 'planned', dependsOn: ['s4'] }
          ]
        },

        // 4. Zero-deliverable completed plan (D03)
        {
          id: 'plan-done-zero',
          revision: 4,
          stage: 'completed',
          origin: 'new',
          ruleVersion: 'hive-v1',
          name: '【模拟】门店导购班次优化判断（仅判断无文件）',
          goal: '【模拟】判断高峰班次是否需要增配 1 名兼职导购，无需输出文件',
          success: '完成客观判断结论',
          startAt: dayIso(-8),
          endAt: dayIso(-3),
          cards: [],
          nodes: [
            { id: 'z1', title: '核对客流峰值与人力成本', policy: '指标', kind: 'ai', phase: 'done', status: 'done', startedAt: ts(-180), endedAt: ts(-140), dependsOn: [] },
            { id: 'z2', title: '输出判断结论', policy: '结果', kind: 'decision', phase: 'done', status: 'done', answer: '周五至周日晚高峰增配 1 名兼职', startedAt: ts(-140), endedAt: ts(-80), dependsOn: ['z1'] }
          ]
        },

        // 5. Redraft plan requiring deliverable (D03)
        {
          id: 'plan-redraft',
          revision: 3,
          stage: 'redraft',
          origin: 'new',
          ruleVersion: 'hive-v1',
          name: '【模拟】Q1 客户流失复盘缺成品需重拟',
          goal: '【模拟】梳理近 90 天高客单客户流失原因并给出一页复盘简报',
          success: '交付一页复盘简报',
          feedback: '计划缺少明确可交付的复盘简报成品节点，请重新规划补齐',
          startAt: dayIso(-5),
          endAt: dayIso(4),
          cards: [],
          nodes: [
            { id: 'rd1', title: '收集留存背景', policy: '探索', kind: 'user', phase: 'done', status: 'done', answer: '高客单客户主要流失在第 2 个月', dependsOn: [] }
          ]
        },

        // 6. Isolated legacy R3 mis-signed record (D05)
        {
          id: 'plan-isolated-r3',
          revision: 13,
          stage: 'isolated',
          origin: 'history',
          ruleVersion: 'unknown',
          readOnly: true,
          isolated: true,
          needsReview: true,
          isolationReason: 'PREVIEW_MISMATCH',
          name: '【模拟】第三轮误签旧库样本（隔离）',
          goal: '【模拟】两稿加旁支参考历史任务',
          summary: '历史记录规则不兼容或存在误签，已只读隔离',
          startAt: dayIso(-10),
          endAt: dayIso(-6),
          signed: [],
          cards: [],
          verifiableHistory: {
            eventCount: 13,
            errorCode: 'PREVIEW_MISMATCH',
            materials: [{ id: 'hm1', name: '历史报价摘录_可核实.txt', size: '4 KB', kind: '历史材料' }],
            canReplanCopy: true,
            rawEventsSha256: '${sha('raw-r3-events')}'
          },
          nodes: []
        },

        // 7. Recovery plan (R01-R03): valid reconciled A + interrupted B
        {
          id: 'plan-rec',
          revision: 8,
          stage: 'active',
          origin: 'new',
          ruleVersion: 'hive-v1',
          name: '【模拟】核回旧稿后返工中断恢复',
          goal: '【模拟】核对返工轮次后恢复撰写',
          startAt: dayIso(-3),
          endAt: dayIso(3),
          needsReview: true,
          cards: [
            {
              id: 'card-rec-1',
              version: 3,
              kind: 'recovery',
              nodeId: 'rn1',
              runId: 'run-B-2',
              targets: ['rn1'],
              recovery: {
                action: 'manual',
                stopSource: 'user',
                oldRunId: 'run-B-2',
                callId: 'call-B-2',
                runIds: ['run-B-2']
              },
              recoveryEvidence: {
                planId: 'plan-rec',
                nodeId: 'rn1',
                version: 2,
                revision: 8,
                evidenceDigest: '${sha('rec-digest-1')}',
                requiredRunIds: ['run-B-2']
              }
            }
          ],
          nodes: [
            {
              id: 'rn1',
              title: '【模拟】撰写返工稿',
              policy: '反馈',
              kind: 'ai',
              phase: 'unresolved',
              status: 'waiting',
              version: 2,
              runId: 'run-B-2',
              approvalCardId: 'plan-rec:1',
              dependsOn: [],
              runs: [
                { id: 'run-A-1', version: 1, start: ts(-10), end: ts(-9), reason: 'interrupted' },
                { id: 'run-B-2', version: 2, start: ts(-5), end: ts(-4), reason: 'interrupted' }
              ],
              outputs: [
                {
                  runId: 'run-A-1', version: 1, at: ts(-8), summary: '原稿 A',
                  check: { ok: false, reason: '【模拟】缺少清算条款，返工' },
                  artifacts: [{ path: 'a.txt', sha256: '${shaRecA}', text: '${textRecA}' }]
                }
              ],
              executions: [
                {
                  id: 'run-A-1', version: 1, reason: 'interrupted', state: 'ready', snapshotAvailable: true,
                  call: { id: 'call-A-1' }, approvalCardId: 'plan-rec:1', artifact: { sha256: '${shaRecA}' },
                  reconciliation: {
                    planId: 'plan-rec', eventId: 'ev-rec-A', runId: 'run-A-1', version: 1, callId: 'call-A-1',
                    sha256: '${shaRecA}', verifyEventId: 'ev-ver-A', ok: false,
                    dispatchRevision: 3, reconcileRevision: 5, verifyRevision: 6,
                    successorRunId: 'run-B-2', successorVersion: 2, successorDispatchRevision: 7,
                    reason: '【模拟】核对原稿 A', verifyReason: '【模拟】缺少清算条款，返工',
                    events: [
                      { revision: 3, eventId: 'run-A-1', type: 'dispatch', nodeId: 'rn1', runId: 'run-A-1', version: 1 },
                      { revision: 5, eventId: 'ev-rec-A', type: 'reconcile', nodeId: 'rn1', runId: 'run-A-1', version: 1, reason: '【模拟】核对原稿 A', sha256: '${shaRecA}' },
                      { revision: 6, eventId: 'ev-ver-A', type: 'verify', nodeId: 'rn1', runId: 'run-A-1', version: 1, ok: false, reason: '【模拟】缺少清算条款，返工' },
                      { revision: 7, eventId: 'run-B-2', type: 'dispatch', nodeId: 'rn1', runId: 'run-B-2', version: 2 }
                    ]
                  }
                },
                {
                  id: 'run-B-2', version: 2, reason: 'interrupted', state: 'running', snapshotAvailable: true,
                  call: { id: 'call-B-2' }, approvalCardId: 'plan-rec:1'
                }
              ]
            }
          ]
        }
      ]
    }

    window.__mockState = state

    window.hiveService = {
      source: '【模拟】独立开发自测服务桩（符合 PROTOCOL.md v1）',
      capabilities: [
        { id: 'ai.compose', kind: 'ai', description: '文本生成（模拟）', available: true },
        { id: 'human.choose', kind: 'decision', description: '本人判断与补材料', available: true },
        { id: 'human.signoff', kind: 'signoff', description: '逐件预览签收', available: true },
        { id: 'verify.review', kind: 'verify', description: '单件成品检查', available: true }
      ],
      async list() {
        return structuredClone(state.plans)
      },
      async drafts() {
        return structuredClone(state.drafts)
      },
      async plan(text, meta) {
        state.calls.push({ op: 'plan', text, meta })
        const isTimeout = /触发超时/.test(text)
        const isAmb = /触发歧义/.test(text)
        const isNoVal = /触发缺校验/.test(text)
        const isSalon = /40\s*人交流会/.test(text)
        const id = 'draft-' + (state.calls.length + 10)
        const draft = {
          id,
          revision: 1,
          origin: meta?.planId || meta?.fromPlanId ? 'replan' : 'new',
          ruleVersion: 'hive-v1',
          ...(meta?.fromPlanId ? { fromPlanId: meta.fromPlanId, fromRevision: meta.fromRevision, fromSummary: '已复制来源计划可核实目标与材料，旧批准已失效' } : {}),
          ...(meta?.planId ? { fromPlanId: meta.planId, fromRevision: meta.revision, fromSummary: '来自 redraft 重新规划，旧批准已失效' } : {}),
          name: isSalon ? '【模拟】40 人交流会筹备计划' : '【模拟】' + text.replace(/^【模拟】/, '').slice(0, 18),
          goal: text,
          success: isSalon ? '输出交流会筹备方案' : '完成核对并交付',
          minutes: isSalon ? 60 : 30,
          mode: 'delivery',
          limitation: '仅【模拟】文本规划，不联网、不对外提交',
          startAt: dayIso(0),
          endAt: dayIso(isSalon ? 9 : 4),
          deadline: dayIso(isSalon ? 10 : 5),
          budget: { tokens: 20000, activeMinutes: 60, usd: null },
          authorization: { capabilities: ['ai.compose', 'human.choose', 'human.signoff'], denyToolTags: ['purchase'], scope: 'simulation' },
          deliverables: [{ nodeId: 'd3', title: isSalon ? '交流会总方案' : '主交付稿', purpose: 'deliverable' }],
          materials: meta?.materials || [],
          planningCalls: 1,
          executionCount: 0,
          notes: [],
          nodes: isTimeout ? [] : [
            { id: 'd1', title: '明确目标与人数预算', policy: '探索', purpose: 'material', kind: 'ai', minutes: 15, dependsOn: [], why: '明确边界', gate: '范围清晰' },
            { id: 'd2', title: '整理场地与议程清单', policy: '时间', purpose: 'material', kind: 'ai', minutes: 20, dependsOn: ['d1'], why: '排期拆解', gate: '议程完备' },
            { id: 'd3', title: isSalon ? '交流会总方案' : '主交付稿', policy: '交付', purpose: 'deliverable', kind: 'ai', minutes: 25, dependsOn: ['d2'], why: '输出成品', gate: '本人签收' }
          ]
        }
        if (!isNoVal) {
          draft.validation = isTimeout
            ? { status: 'timeout', repairCount: 0, message: '计划已保留，暂时没能核对交付内容', canConfirm: false }
            : isAmb
              ? { status: 'needs_clarification', repairCount: 1, message: '交付范围存在两种解释', question: '本次是否同时交付预算表与执行清单？', choices: ['仅交付总方案', '交付预算表和执行清单两件'], canConfirm: false }
              : { status: 'valid', repairCount: 1, message: '已自动补齐 1 次用途，校验通过', canConfirm: true }
        }
        state.drafts.unshift(draft)
        return structuredClone(draft)
      },
      async revise(text, meta) {
        state.reviseCount++
        state.calls.push({ op: 'revise', text, meta })
        const idx = state.drafts.findIndex((d) => d.id === meta.planId)
        if (idx < 0) throw Error('STALE_DRAFT')
        const cur = state.drafts[idx]
        if (state.slowNextRevise) {
          state.slowNextRevise = false
          await new Promise((r) => { state.slowResolve = r })
          return structuredClone({
            ...cur,
            revision: meta.revision + 1,
            name: '【模拟】迟到旧响应（不应覆盖新稿）',
            validation: { status: 'valid', repairCount: 0, message: '旧响应', canConfirm: true }
          })
        }
        const next = structuredClone(cur)
        next.revision = Math.max(cur.revision, meta.revision) + 1
        next.planningCalls = (next.planningCalls || 1) + 1
        next.notes = [...(next.notes || []), text]
        if (/5\s*天/.test(text)) {
          next.endAt = dayIso(4)
          next.minutes = 45
        }
        if (/预算审批/.test(text) && !next.nodes.some((n) => n.title.includes('预算审批'))) {
          next.nodes.splice(2, 0, {
            id: 'd-budget', title: '预算审批', policy: '反馈', kind: 'decision', minutes: 10, dependsOn: ['d2'], why: '预算审批门禁', gate: '预算确认'
          })
          next.nodes[3].dependsOn = ['d-budget']
        }
        if (/预算表.*执行清单|两件/.test(text)) {
          next.deliverables = [
            { nodeId: 'd3', title: '预算表', purpose: 'deliverable' },
            { nodeId: 'd4', title: '执行清单', purpose: 'deliverable' }
          ]
          next.nodes[next.nodes.length - 1].title = '预算表'
          if (!next.nodes.some((n) => n.id === 'd4')) {
            next.nodes.push({ id: 'd4', title: '执行清单', policy: '交付', purpose: 'deliverable', kind: 'ai', minutes: 15, dependsOn: ['d-budget'], why: '落地清单', gate: '逐件签收' })
          }
        }
        if (!next.nodes.length) {
          next.nodes = [
            { id: 'd1', title: '补齐后步骤一', policy: '探索', purpose: 'material', kind: 'ai', minutes: 10, dependsOn: [] },
            { id: 'd2', title: '补齐后成品', policy: '交付', purpose: 'deliverable', kind: 'ai', minutes: 15, dependsOn: ['d1'] }
          ]
        }
        next.validation = { status: 'valid', repairCount: cur.validation?.repairCount ?? 0, message: '修订校验通过', canConfirm: true }
        state.drafts[idx] = next
        return structuredClone(next)
      },
      async confirm(draft, meta) {
        state.confirmCount++
        state.calls.push({ op: 'confirm', draftId: draft.id, revision: draft.revision, meta })
        if (!draft.validation?.canConfirm) throw Error('VALIDATION_REQUIRED')
        const d = state.drafts.find((x) => x.id === draft.id)
        if (!d) throw Error('STALE_DRAFT')
        state.drafts = state.drafts.filter((x) => x.id !== draft.id)
        state.plans.unshift({
          ...structuredClone(d),
          stage: 'active',
          revision: 2,
          executionCount: 1,
          cards: [],
          nodes: d.nodes.map((n, i) => ({
            ...n,
            status: i === 0 ? 'running' : 'planned',
            phase: i === 0 ? 'running' : 'pending',
            startedAt: i === 0 ? ts(-1) : undefined
          }))
        })
        return { approved: 'ok-hash-' + d.revision, planId: d.id, revision: d.revision }
      },
      async decide(planId, { command }, meta) {
        state.decideCount++
        state.calls.push({ op: 'decide', planId, command, meta })
        const p = state.plans.find((x) => x.id === planId)
        if (!p || p.revision !== meta.revision) throw Error('STALE_REVISION')
        const card = p.cards.find((c) => c.id === command.cardId && c.version === command.version)
        if (!card) throw Error('STALE_CARD')

        if (card.kind === 'decision' && state.failDecisionWithWithdrawn) {
          state.failDecisionWithWithdrawn = false
          p.revision++
          p.cards = p.cards.filter((c) => c.id !== card.id)
          const w = {
            nodeId: card.nodeId,
            questionVersion: card.decision?.questionVersion ?? 1,
            originalQuestion: card.decision?.prompt || '原问题',
            reason: '并发核实新证据 E2：A 也能当天到账，原取舍消失',
            evidenceVersion: 'ev-2',
            at: ts(0),
            actor: 'system'
          }
          p.withdrawals = [w]
          const n = p.nodes.find((x) => x.id === card.nodeId)
          if (n) { n.status = 'done'; n.phase = 'done'; n.withdrawal = w }
          const err = new Error('QUESTION_WITHDRAWN: ' + w.reason)
          err.code = 'QUESTION_WITHDRAWN'
          err.withdrawal = w
          throw err
        }

        p.revision++
        p.cards = p.cards.filter((c) => c.id !== card.id)

        if (card.kind === 'decision') {
          const n = p.nodes.find((x) => x.id === card.nodeId)
          n.status = 'done'
          n.phase = 'done'
          n.answer = command.note
          const wNode = p.nodes.find((x) => x.id === 'n4')
          if (wNode) { wNode.status = 'running'; wNode.phase = 'running'; wNode.startedAt = ts(0) }
        } else if (card.kind === 'signoff') {
          if (!command.approve) {
            // Partial reject: ONLY rejected target bumps to v2, other deliverable stays v1!
            for (const tid of command.targets) {
              const tn = p.nodes.find((x) => x.id === tid)
              tn.feedback = command.note
              if (tid === 'p-doc1') {
                tn.version = 2
                tn.current = 'r-d1-v2'
                tn.outputs.push({
                  runId: 'r-d1-v2', version: 2, summary: '选型建议 v2',
                  artifacts: [{ path: '包装选型建议.md', sha256: '${shaDoc1V2}', text: '${textDoc1V2}' }]
                })
              }
            }
            p.cards.push({
              id: 'card-pkg-sign-v2',
              version: 5,
              kind: 'signoff',
              nodeId: 'p-gate',
              targets: ['p-doc1', 'p-doc2'],
              manifest: [
                { nodeId: 'p-doc1', runId: 'r-d1-v2', version: 2, path: '包装选型建议.md', sha256: '${shaDoc1V2}' },
                { nodeId: 'p-doc2', runId: 'r-d2-v1', version: 1, path: '包装比价表.md', sha256: '${shaDoc2}' }
              ]
            })
          } else {
            const gate = p.nodes.find((x) => x.id === card.nodeId)
            if (gate) { gate.status = 'done'; gate.phase = 'done'; gate.signedCardId = card.id }
            p.signed = [
              {
                cardId: card.id,
                version: card.version,
                at: ts(0),
                manifest: structuredClone(card.manifest),
                previewed: structuredClone(command.previewed),
                outputs: [
                  structuredClone(p.nodes.find((x) => x.id === 'p-doc1').outputs.at(-1)),
                  structuredClone(p.nodes.find((x) => x.id === 'p-doc2').outputs.at(-1))
                ]
              }
            ]
            // Unlock downstream user material node (explicit signoff -> done)
            const tail = p.nodes.find((x) => x.id === 'p-tail')
            if (tail) { tail.status = 'waiting'; tail.phase = 'waiting_user' }
          }
        } else if (card.kind === 'recovery') {
          if (!command.approve) {
            p.stage = 'cancelled'
          } else {
            const rn = p.nodes.find((x) => x.id === card.nodeId)
            rn.approvalCardId = card.id
            rn.phase = 'running'
            rn.status = 'running'
            rn.runs.push({ id: 'run-B-3', version: rn.version, start: ts(0) })
            p.needsReview = false
          }
        }
        return { planId, requestId: meta.requestId, revision: p.revision }
      },
      async done(planId, { command }, meta) {
        state.doneCount++
        state.calls.push({ op: 'done', planId, command, meta })
        const p = state.plans.find((x) => x.id === planId)
        p.revision++
        const n = p.nodes.find((x) => x.id === command.nodeId)
        n.status = 'done'
        n.phase = 'done'
        n.answer = command.note
        return { planId, requestId: meta.requestId, revision: p.revision }
      }
    }
  })()
  `
}

// Helper to query inside ShadowRoot cleanly
const sr = (sel) => `document.querySelector('#hive').shadowRoot.querySelector(${JSON.stringify(sel)})`
const srAll = (sel) => `[...document.querySelector('#hive').shadowRoot.querySelectorAll(${JSON.stringify(sel)})]`

try {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' }, null)
  S = (await send('Target.attachToTarget', { targetId, flatten: true }, null)).sessionId
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Network.enable')

  // ==================== B01: OFFLINE BOUNDARY (ZERO FAKE SIMULATION) ====================
  await setSize(1440, 920)
  await send('Page.navigate', { url: BASE_URL })
  await delay(450)
  const offlineCheck = await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    return {
      status: r.querySelector('[role="status"]')?.textContent || '',
      createDisabled: r.querySelector('#create')?.disabled,
      rows: r.querySelectorAll('.p-row-cell').length,
      text: r.textContent
    }
  })()`)
  assert.equal(offlineCheck.createDisabled, true, 'Offline must disable #create')
  assert.equal(offlineCheck.rows, 0, 'Offline must render 0 fake plans')
  assert.match(offlineCheck.text, /未接入计划服务/)
  await shot('01-offline-1440.png')
  record('B01', '正式入口无离线模拟兜底，离线禁写并明示状态', offlineCheck)

  // Now attach mock service script for all subsequent navigations/reloads
  const scriptRes = await send('Page.addScriptToEvaluateOnNewDocument', { source: buildMockServiceScript() })

  // Clear any old UI storage first & load Home at 1440x920
  await send('Page.navigate', { url: BASE_URL })
  await delay(500)
  await ev(`localStorage.clear()`)
  await send('Page.reload')
  await delay(550)

  // ==================== U01: Multi-Plan Home Gantt & Strategy Badge (4 policies -> 5 targets) ====================
  const u01 = await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    const rows = r.querySelectorAll('.p-row-cell').length
    const hasSidebar = !!r.querySelector('aside, .sidebar')
    const badge = r.querySelector('[data-row-plan="plan-pay"] .wide-strat .badge')
    const badgeIcons = badge ? badge.querySelectorAll('svg').length : 0
    const badgeText = badge ? badge.textContent.trim() : ''
    const overflow = document.documentElement.scrollWidth - window.innerWidth
    return { rows, hasSidebar, badgeIcons, badgeText, overflow }
  })()`)
  assert.equal(u01.rows, 8, 'Home shows 7 plans + 1 server draft on shared date axis')
  assert.equal(u01.hasSidebar, false, 'No sidebar')
  assert.equal(u01.badgeIcons, 2, 'Deduped max 2 strategy icons')
  assert.equal(u01.badgeText, '+2', '4 policies -> 2 icons +2')
  assert.equal(u01.overflow, 0)
  await shot('02-home-1440.png')

  // Open strategy popover on plan-pay and verify all 4 policies & 5 target titles visible
  await ev(`${sr('[data-row-plan="plan-pay"] .wide-strat .badge')}.click()`)
  await delay(200)
  const stratTip = await ev(`${sr('[data-row-plan="plan-pay"] .wide-strat .tip')}.textContent`)
  assert.match(stratTip, /探索/)
  assert.match(stratTip, /反馈/)
  assert.match(stratTip, /指标/)
  assert.match(stratTip, /交付/)
  assert.match(stratTip, /同步整理合规引用目录/)
  assert.match(stratTip, /核对历史账单口径/)
  await shot('03-home-strategy-open.png')
  // Close strategy popover and test Dark Mode
  await ev(`${sr('[data-a="openDrawer:settings"]')}.click()`)
  await delay(150)
  await ev(`${sr('[data-a="setTheme:dark"]')}.click()`)
  await delay(150)
  await ev(`${sr('[data-a="closeDrawer"]')}.click()`)
  await delay(150)
  await shot('04-home-dark-1440.png')
  // Switch back to light
  await ev(`${sr('[data-a="openDrawer:settings"]')}.click()`)
  await delay(120)
  await ev(`${sr('[data-a="setTheme:light"]')}.click()`)
  await delay(120)
  await ev(`${sr('[data-a="closeDrawer"]')}.click()`)
  await delay(120)

  // Filter 待我处理
  await ev(`${sr('[data-a="homeFilter:waiting"]')}.click()`)
  await delay(150)
  const waitRows = await ev(`${srAll('.p-row-cell')}.length`)
  assert.equal(waitRows, 4, 'Waiting filter matches pay + pkg + redraft + rec')
  await ev(`${sr('[data-a="homeFilter:all"]')}.click()`)
  await delay(150)
  record('U01', '多计划首页共用甘特轴、筛选与策略双图标+剩余数', { ...u01, waitRows })

  // ==================== U02 & U03: Standalone Full-Page Create (Home & In-Plan), Blank Return, Unsent Draft Recovery ====================
  await ev(`${sr('#create')}.click()`)
  await delay(250)
  const cFromHome = await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    return {
      heading: r.querySelector('.create-heading')?.textContent,
      dialogOpen: r.querySelector('#drawer')?.open,
      hasChart: !!r.querySelector('.chart'),
      val: r.querySelector('#createInput')?.value,
      mats: r.querySelectorAll('.mat-chip').length
    }
  })()`)
  assert.equal(cFromHome.heading, '这一次，你想完成什么？')
  assert.equal(cFromHome.dialogOpen, false, 'Must NOT be a modal dialog')
  assert.equal(cFromHome.hasChart, false, 'Original plan chart must leave view')
  assert.equal(cFromHome.val, '')
  await shot('05-create-standalone-1440.png')

  // Blank return creates ZERO plans/drafts
  await ev(`${sr('[data-a="createBack"]')}.click()`)
  await delay(200)
  assert.equal(await ev(`${srAll('.p-row-cell')}.length`), 8, 'Blank return adds zero plans')

  // Enter plan-pay, select node n3, then create from inside plan via top switcher -> must be completely blank!
  await ev(`${sr('[data-row-plan="plan-pay"]')}.click()`)
  await delay(250)
  await ev(`${sr('[data-node-id="n3"]')}.click()`)
  await delay(200)
  await ev(`${sr('[data-a="closeDrawer"]')}.click()`)
  await delay(150)
  await ev(`${sr('[data-a="toggleSwitcher"]')}.click()`)
  await delay(150)
  await ev(`${sr('[data-a="goNew"]')}.click()`)
  await delay(250)
  const cFromPlan = await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    return {
      heading: r.querySelector('.create-heading')?.textContent,
      val: r.querySelector('#createInput')?.value,
      mats: r.querySelectorAll('.mat-chip').length,
      backText: r.querySelector('[data-a="createBack"]')?.textContent.trim()
    }
  })()`)
  assert.equal(cFromPlan.heading, '这一次，你想完成什么？')
  assert.equal(cFromPlan.val, '', 'Must NOT inherit source plan goal')
  assert.equal(cFromPlan.mats, 0, 'Must NOT inherit source plan materials')
  assert.equal(cFromPlan.backText, '返回原计划')
  record('U02', '首页与计划内均进入独立全页新建，零继承源计划', { cFromHome, cFromPlan })

  // U03: Type goal + attach local file metadata, leave to plan-pay, reload, recover draft without altering plan-pay!
  await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    const ta = r.querySelector('#createInput')
    ta.value = '【模拟】筹备一场 40 人交流会'
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    const fi = r.querySelector('#localFileInput')
    const dt = new DataTransfer()
    dt.items.add(new File(['mock'], '交流会嘉宾名单_模拟.xlsx', { type: 'application/octet-stream' }))
    fi.files = dt.files
    fi.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
  await delay(200)
  await ev(`${sr('[data-a="createBack"]')}.click()`)
  await delay(250)
  // Verify we returned to plan-pay and plan-pay revision & selected node untouched!
  const retPay = await ev(`window.__hiveDesktop.getState()`)
  assert.equal(retPay.route.page, 'plan')
  assert.equal(retPay.route.planId, 'plan-pay')
  assert.equal(retPay.viewState['plan-pay'].selectedNodeId, 'n3')
  // Reload page and reopen unsent draft from top switcher
  await send('Page.reload')
  await delay(550)
  await ev(`${sr('[data-a="toggleSwitcher"]')}.click()`)
  await delay(150)
  await ev(`${sr('[data-a="resumeUnsent:new"]')}.click()`)
  await delay(250)
  const resumed = await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    return {
      val: r.querySelector('#createInput')?.value,
      matText: r.querySelector('.mat-chip .mat-name')?.textContent
    }
  })()`)
  assert.equal(resumed.val, '【模拟】筹备一场 40 人交流会')
  assert.equal(resumed.matText, '交流会嘉宾名单_模拟.xlsx')
  record('U03', '空白返回不新增计划，有输入与材料离开刷新后独立恢复', resumed)

  // ==================== U04 & U05: One-Sentence Plan -> Revise -> In-Place Idempotent Confirm ====================
  await ev(`${sr('#submitGoalBtn')}.click()`)
  await delay(300)
  const draftV1 = await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    const st = window.__hiveDesktop.getState()
    return {
      title: r.querySelector('h1')?.textContent,
      nodes: r.querySelectorAll('.node-btn').length,
      confirmCalls: window.__mockState.confirmCount,
      draft: st.drafts.find(d => d.id === st.route.draftId)
    }
  })()`)
  assert.match(draftV1.title, /40 人交流会/)
  assert.equal(draftV1.nodes, 3)
  assert.equal(draftV1.confirmCalls, 0)
  await shot('06-draft-v1-1440.png')

  // Revise in one sentence
  await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    const ta = r.querySelector('#refineInput')
    ta.value = '改成 5 天，增加预算审批步骤，交付预算表和执行清单'
    ta.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await ev(`${sr('#reviseBtn')}.click()`)
  await delay(300)
  const draftV2 = await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    return {
      nodes: r.querySelectorAll('.node-btn').length,
      text: r.textContent,
      confirmCalls: window.__mockState.confirmCount
    }
  })()`)
  assert.equal(draftV2.nodes, 5, 'Added 预算审批 and 执行清单')
  assert.match(draftV2.text, /草稿 v2/)
  assert.match(draftV2.text, /交付 2 件/)
  assert.match(draftV2.text, /预算表/)
  assert.match(draftV2.text, /执行清单/)
  assert.equal(draftV2.confirmCalls, 0, 'Zero executions before confirm')
  await shot('07-draft-v2-modified-1440.png')
  record('U04', '一句话生成与修改排期/步骤/交付清单同步变化，确认前零执行', { v1Nodes: draftV1.nodes, v2Nodes: draftV2.nodes })

  // U05: Double-click confirm -> launches ONCE in-place with SAME planId
  const draftIdBeforeConfirm = await ev(`window.__hiveDesktop.getState().route.draftId`)
  await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    const btn = r.querySelector('#confirm')
    btn.click()
    btn.click()
  })()`)
  await delay(350)
  const afterConfirm = await ev(`(() => {
    const st = window.__hiveDesktop.getState()
    return {
      page: st.route.page,
      planId: st.route.planId,
      confirmCount: window.__mockState.confirmCount,
      matchingPlans: st.plans.filter(p => p.id === ${JSON.stringify(draftIdBeforeConfirm)}).length
    }
  })()`)
  assert.equal(afterConfirm.page, 'plan')
  assert.equal(afterConfirm.planId, draftIdBeforeConfirm, 'In-place launch keeps same planId')
  assert.equal(afterConfirm.confirmCount, 1, 'Double-click starts ONLY ONCE')
  assert.equal(afterConfirm.matchingPlans, 1)
  await shot('08-started-inplace-1440.png')
  record('U05', '确认后原位启动，双击防重且首页与执行页同 ID', afterConfirm)

  // ==================== U06: Top Switcher & Cross-Plan State Persistence + Reload ====================
  await ev(`${sr('[data-a="toggleSwitcher"]')}.click()`)
  await delay(200)
  await shot('09-top-switcher-1440.png')
  // Switch to plan-pay, open node n3, type unsent reply draft, close drawer, switch to plan-pkg, reload, switch back to plan-pay!
  await ev(`${sr('[data-a="openPlan:plan-pay"]')}.click()`)
  await delay(250)
  await ev(`${sr('[data-node-id="n3"]')}.click()`)
  await delay(250)
  await shot('15-decision-tradeoff-shared.png')
  await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    const ta = r.querySelector('#decisionReply')
    ta.value = '只要周五前能到账就选便宜的'
    ta.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await delay(150)
  await ev(`${sr('[data-a="closeDrawer"]')}.click()`)
  await delay(150)
  await ev(`${sr('[data-a="toggleSwitcher"]')}.click()`)
  await delay(120)
  await ev(`${sr('[data-a="openPlan:plan-pkg"]')}.click()`)
  await delay(250)
  await ev(`${sr('[data-node-id="p-doc1"]')}.click()`)
  await delay(150)
  await ev(`${sr('[data-a="closeDrawer"]')}.click()`)
  await delay(150)
  await send('Page.reload')
  await delay(500)
  // After reload we should still be on plan-pkg with p-doc1 selected; switching to plan-pay restores n3 + unsent reply draft!
  const u06Pkg = await ev(`window.__hiveDesktop.getState()`)
  assert.equal(u06Pkg.route.planId, 'plan-pkg')
  assert.equal(u06Pkg.viewState['plan-pkg'].selectedNodeId, 'p-doc1')
  await ev(`${sr('[data-a="toggleSwitcher"]')}.click()`)
  await delay(120)
  await ev(`${sr('[data-a="openPlan:plan-pay"]')}.click()`)
  await delay(250)
  assert.equal(await ev(`window.__hiveDesktop.getState().viewState['plan-pay'].selectedNodeId`), 'n3')
  await ev(`${sr('[data-node-id="n3"]')}.click()`)
  await delay(200)
  const restoredReply = await ev(`${sr('#decisionReply')}.value`)
  assert.equal(restoredReply, '只要周五前能到账就选便宜的')
  record('U06', '跨计划切换与刷新保留各自选中节点、回复草稿与视图状态', { restoredReply })

  // ==================== Q02/Q06/Q07/Q10: Decision Tradeoff, Versioned Meta & Concurrent QUESTION_WITHDRAWN ====================
  // First trigger concurrent QUESTION_WITHDRAWN (Q10) on plan-pay!
  await ev(`window.__mockState.failDecisionWithWithdrawn = true`)
  await ev(`${sr('#submitDecisionBtn')}.click()`)
  await delay(350)
  const afterQ10 = await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    const lastDecide = window.__mockState.calls.filter(c => c.op === 'decide').at(-1)
    return {
      commandKeys: Object.keys(lastDecide.command).sort(),
      metaQVer: lastDecide.meta.questionVersion,
      metaEVer: lastDecide.meta.evidenceVersion,
      drawerOpen: r.querySelector('#drawer').open,
      text: r.textContent
    }
  })()`)
  // Verify command keeps ONLY R4 legal keys and meta carries exact questionVersion & evidenceVersion!
  assert.deepEqual(afterQ10.commandKeys, ['approve', 'cardId', 'note', 'type', 'version'])
  assert.equal(afterQ10.metaQVer, 1)
  assert.equal(afterQ10.metaEVer, 'ev-1')
  assert.match(afterQ10.text, /系统已撤回旧选择/)
  assert.match(afterQ10.text, /并发核实新证据 E2/)
  // Open node n3 to inspect system withdrawal card (Q08)
  await ev(`${sr('[data-node-id="n3"]')}.click()`)
  await delay(250)
  const wText = await ev(`${sr('#drawer')}.textContent`)
  assert.match(wText, /系统撤回/)
  assert.match(wText, /永不记作本人偏好或批准/)
  await shot('16-system-withdrawal.png')
  await ev(`${sr('[data-a="closeDrawer"]')}.click()`)
  await delay(150)
  record('Q02-Q10', '有版本偏好提交（meta.questionVersion/evidenceVersion + R4 command）、共用材料与系统撤回并发处理', afterQ10)

  // ==================== D01/D02: Multi-Deliverable Signoff, SHA-256 Preview, Partial Reject -> v2, Explicit Signoff -> Done ====================
  await ev(`${sr('[data-a="toggleSwitcher"]')}.click()`)
  await delay(120)
  await ev(`${sr('[data-a="openPlan:plan-pkg"]')}.click()`)
  await delay(250)
  await ev(`${sr('[data-a="openCard:signoff:card-pkg-sign"]')}.click()`)
  await delay(250)
  const signInit = await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    return {
      fileBtns: r.querySelectorAll('.openFile').length,
      approveDisabled: r.querySelector('#submitSignoffBtn')?.disabled,
      drawerText: r.querySelector('#drawer').textContent
    }
  })()`)
  assert.equal(signInit.fileBtns, 2, 'Only 2 deliverables in manifest (material/check/history separated)')
  assert.equal(signInit.approveDisabled, true, 'Disabled before previewing both files')
  assert.match(signInit.drawerText, /非签收只读参考/)
  await shot('17-signoff-manifest-preview.png')

  // Partially reject ONLY doc1 (p-doc1)
  await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    const det = [...r.querySelectorAll('#drawer details')].find(d => d.textContent.includes('局部打回'))
    det.open = true
    const cb = r.querySelector('.reject-target[value="p-doc1"]')
    cb.checked = true
    cb.dispatchEvent(new Event('change', { bubbles: true }))
    const ta = r.querySelector('#rejectNoteInput')
    ta.value = '补充押金与年费条款'
    ta.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await delay(120)
  await ev(`${sr('#submitRejectBtn')}.click()`)
  await delay(350)
  const rejCall = await ev(`window.__mockState.calls.filter(c => c.op === 'decide').at(-1)`)
  assert.equal(rejCall.command.approve, false)
  assert.deepEqual(rejCall.command.targets, ['p-doc1'])
  assert.equal('previewed' in rejCall.command, false, 'Reject MUST NOT send previewed')

  // Reopen updated signoff card (doc1 v2, doc2 stays v1!), preview BOTH full texts, then sign!
  await ev(`${sr('[data-a="openCard:signoff:card-pkg-sign-v2"]')}.click()`)
  await delay(200)
  assert.match(await ev(`${sr('#signoffFiles')}.textContent`), /包装选型建议\.md · v2/)
  assert.match(await ev(`${sr('#signoffFiles')}.textContent`), /包装比价表\.md · v1/)
  // Preview file 0
  await ev(`${sr('[data-a="previewManifest:0"]')}.click()`)
  await delay(200)
  assert.equal(await ev(`${sr('#previewDlg')}.open`), true)
  await ev(`${sr('[data-a="closePreview"]')}.click()`)
  await delay(150)
  assert.equal(await ev(`${sr('#submitSignoffBtn')}.disabled`), true, 'Still disabled after 1/2 previewed')
  // Preview file 1
  await ev(`${sr('[data-a="previewManifest:1"]')}.click()`)
  await delay(200)
  await ev(`${sr('[data-a="closePreview"]')}.click()`)
  await delay(150)
  assert.equal(await ev(`${sr('#submitSignoffBtn')}.disabled`), false, 'Enabled once both SHA-256 previews closed')
  await ev(`${sr('#submitSignoffBtn')}.click()`)
  await delay(350)
  // After explicit signoff, downstream user material todo p-tail unlocks!
  await ev(`${sr('[data-a="openCard:material:p-tail"]')}.click()`)
  await delay(200)
  await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    const ta = r.querySelector('#materialInput')
    ta.value = '【模拟】已确认签约归档编号 PKG-2026-01'
    ta.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await ev(`${sr('#submitMaterialBtn')}.click()`)
  await delay(300)
  assert.equal(await ev(`window.__mockState.doneCount`), 1)
  record('D01-D02', '双稿逐件 SHA-256 预览签收、单件打回升 v2 且另一稿保持 v1、显式签收后补材料', { signInit })

  // ==================== D03 & D05: Completed Zero-Deliverable, Redraft Replan, Isolated Legacy Record ====================
  // Check completed zero-deliverable
  await ev(`${sr('[data-a="toggleSwitcher"]')}.click()`)
  await delay(100)
  await ev(`${sr('[data-a="openPlan:plan-done-zero"]')}.click()`)
  await delay(200)
  const zeroDoneText = await ev(`${sr('#app')}.textContent`)
  assert.match(zeroDoneText, /已完成，无需签收/)

  // Check redraft -> replan passes { planId, revision, requestId }
  await ev(`${sr('[data-a="toggleSwitcher"]')}.click()`)
  await delay(100)
  await ev(`${sr('[data-a="openPlan:plan-redraft"]')}.click()`)
  await delay(200)
  await ev(`${sr('[data-a="replanCurrent"]')}.click()`)
  await delay(200)
  await ev(`${sr('#submitGoalBtn')}.click()`)
  await delay(300)
  const redraftCall = await ev(`window.__mockState.calls.filter(c => c.op === 'plan').at(-1)`)
  assert.equal(redraftCall.meta.planId, 'plan-redraft')
  assert.equal(redraftCall.meta.revision, 3)

  // Check isolated R3 legacy record -> read-only, no signoff, verifiableHistory shown, copy uses { fromPlanId, fromRevision }
  await ev(`${sr('[data-a="toggleSwitcher"]')}.click()`)
  await delay(100)
  await ev(`${sr('[data-a="openPlan:plan-isolated-r3"]')}.click()`)
  await delay(250)
  const isoView = await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    return {
      text: r.textContent,
      hasReviewBtn: !!r.querySelector('.review')
    }
  })()`)
  assert.equal(isoView.hasReviewBtn, false, 'Isolated legacy plan must have ZERO signoff/review actions')
  assert.match(isoView.text, /PREVIEW_MISMATCH/)
  assert.match(isoView.text, /可核实事件 13 条/)
  await shot('18-isolated-legacy.png')
  await ev(`${sr('[data-a="replanCurrent"]')}.click()`)
  await delay(200)
  await ev(`${sr('#submitGoalBtn')}.click()`)
  await delay(300)
  const isoCopyCall = await ev(`window.__mockState.calls.filter(c => c.op === 'plan').at(-1)`)
  assert.equal(isoCopyCall.meta.fromPlanId, 'plan-isolated-r3')
  assert.equal(isoCopyCall.meta.fromRevision, 13)
  record('D03-D05', '无成品完成态与 redraft 区分、第三轮误签隔离只读与复制新草稿', { redraftMeta: redraftCall.meta, isoCopyMeta: isoCopyCall.meta })

  // ==================== P01-P03: Clarification, Timeout (No Auto-Retry), Stale Late Response Ignored ====================
  await ev(`${sr('[data-a="toggleSwitcher"]')}.click()`)
  await delay(100)
  await ev(`${sr('[data-a="goNew"]')}.click()`)
  await delay(200)
  await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    const ta = r.querySelector('#createInput')
    ta.value = '【模拟】触发歧义交付范围测试'
    ta.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await ev(`${sr('#submitGoalBtn')}.click()`)
  await delay(250)
  assert.equal(await ev(`${sr('#confirm')}.disabled`), true, 'Ambiguous draft MUST disable confirm')
  await shot('14-draft-clarification-timeout.png')

  // Test P03 stale late response: start slow revise #1, then immediately revise #2 fast -> #1 resolves late and MUST NOT overwrite!
  await ev(`window.__mockState.slowNextRevise = true`)
  await ev(`${sr('[data-a="clarifyDraft:0"]')}.click()`)
  await delay(100)
  await ev(`${sr('[data-a="clarifyDraft:1"]')}.click()`)
  await delay(250)
  const revAfterFast = await ev(`window.__hiveDesktop.getState().drafts[0].revision`)
  // Now release slow response #1
  await ev(`window.__mockState.slowResolve && window.__mockState.slowResolve()`)
  await delay(250)
  const titleAfterSlow = await ev(`${sr('h1')}.textContent`)
  assert.ok(!titleAfterSlow.includes('迟到旧响应'), 'Late stale response MUST NOT overwrite newer draft!')
  record('P01-P04', '确认前门禁（歧义禁确认、迟到旧响应丢弃、独立复制重拟）', { revAfterFast, titleAfterSlow })

  // ==================== R01-R03: Recovery Verification (Valid B-only + Missing Evidence Disabled + Double-click Once) ====================
  // First tamper plan-rec to verify R02 fail-closed UI!
  await ev(`(() => {
    const p = window.__mockState.plans.find(x => x.id === 'plan-rec')
    window.__savedRecProof = structuredClone(p.nodes[0].executions[0].reconciliation)
    // Swap eventId & verifyEventId
    const r = p.nodes[0].executions[0].reconciliation
    ;[r.eventId, r.verifyEventId] = [r.verifyEventId, r.eventId]
  })()`)
  await ev(`${sr('[data-a="refresh"]')}.click()`)
  await delay(250)
  await ev(`${sr('[data-a="toggleSwitcher"]')}.click()`)
  await delay(100)
  await ev(`${sr('[data-a="openPlan:plan-rec"]')}.click()`)
  await delay(200)
  await ev(`${sr('[data-a="openCard:recovery:card-rec-1"]')}.click()`)
  await delay(200)
  const r02 = await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    return {
      text: r.querySelector('#drawer').textContent,
      approveDisabled: r.querySelector('#approveRecoveryBtn')?.disabled,
      checks: r.querySelectorAll('.rec-check').length
    }
  })()`)
  assert.equal(r02.approveDisabled, true)
  assert.equal(r02.checks, 0)
  assert.match(r02.text, /暂时无法确认上次执行状态/)
  await shot('20-recovery-blocked-no-proof.png')
  await ev(`${sr('[data-a="closeDrawer"]')}.click()`)

  // Restore valid reconciliation proof -> R01 lists ONLY B, R03 double-click approves ONCE with evidenceDigest!
  await ev(`(() => {
    const p = window.__mockState.plans.find(x => x.id === 'plan-rec')
    p.nodes[0].executions[0].reconciliation = window.__savedRecProof
  })()`)
  await ev(`${sr('[data-a="refresh"]')}.click()`)
  await delay(250)
  await ev(`${sr('[data-a="openCard:recovery:card-rec-1"]')}.click()`)
  await delay(200)
  const r01 = await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    return {
      checks: [...r.querySelectorAll('.rec-check')].map(c => c.dataset.runId),
      approveDisabledInitially: r.querySelector('#approveRecoveryBtn')?.disabled
    }
  })()`)
  assert.deepEqual(r01.checks, ['run-B-2'], 'Only interrupted B listed when A validly reconciled')
  assert.equal(r01.approveDisabledInitially, true, 'Unchecked initially')
  await shot('19-recovery-valid-B-only.png')

  const decidesBefore = await ev(`window.__mockState.decideCount`)
  await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    const cb = r.querySelector('.rec-check')
    cb.checked = true
    cb.dispatchEvent(new Event('change', { bubbles: true }))
    const btn = r.querySelector('#approveRecoveryBtn')
    btn.click()
    btn.click()
  })()`)
  await delay(350)
  const r03 = await ev(`(() => {
    const last = window.__mockState.calls.filter(c => c.op === 'decide').at(-1)
    return {
      deltaDecides: window.__mockState.decideCount - ${decidesBefore},
      confirmedStopped: last.meta.confirmedStopped,
      stoppedRunIds: last.meta.stoppedRunIds,
      evidenceDigest: last.meta.evidenceDigest
    }
  })()`)
  assert.equal(r03.deltaDecides, 1, 'Double-click approves ONLY ONCE')
  assert.equal(r03.confirmedStopped, true)
  assert.deepEqual(r03.stoppedRunIds, ['run-B-2'])
  assert.ok(r03.evidenceDigest)
  record('R01-R03', '核回 A 仅核 B、互换事件编号禁用批准、逐轮勾选双击仅提交一次', { r01, r02: { approveDisabled: r02.approveDisabled }, r03 })

  // ==================== U07 / H05: Narrow Direct Open, Wide<->Narrow Roundtrip, Short-Bar Text, Extreme Right-Scroll, 3 Original Defects ====================
  // Geometry probe function inside ShadowRoot
  const probeNarrowGeo = `(() => {
    const r = document.querySelector('#hive').shadowRoot
    const tw = r.querySelector('.timewrap')
    const twRect = tw.getBoundingClientRect()
    const nowTag = r.querySelector('.nowtag')
    const nowLine = r.querySelector('.gridline.current')
    const ntR = nowTag.getBoundingClientRect()
    const nlR = nowLine.getBoundingClientRect()
    const todayTagVisible = ntR.left >= twRect.left - 2 && ntR.right <= twRect.right + 2
    const todayLineVisible = nlR.left >= twRect.left && nlR.left <= twRect.right
    const todayAligned = Math.abs((ntR.left + ntR.width / 2) - nlR.left) <= 2.5

    // Check left/right row alignment
    const cells = [...r.querySelectorAll('.p-row-cell')]
    const tracks = [...r.querySelectorAll('.p-track')]
    let maxRowErr = 0
    for (let i = 0; i < cells.length; i++) {
      const cr = cells[i].getBoundingClientRect()
      const tr = tracks[i].getBoundingClientRect()
      maxRowErr = Math.max(maxRowErr, Math.abs(cr.top - tr.top), Math.abs(cr.height - tr.height))
    }

    // Check title natural wrap (not ellipsis-clipped!)
    const truncatedTitles = [...r.querySelectorAll('.p-row-name')].filter(el => {
      const cs = getComputedStyle(el)
      return cs.textOverflow === 'ellipsis' || el.scrollWidth > el.clientWidth + 2
    }).map(el => el.textContent)

    // Check orphan middot in sub-header AND tick-vs-nowtag collision
    const subSep = r.querySelector('.sub-sep')
    const subSepVisible = subSep ? getComputedStyle(subSep).display !== 'none' : false
    const visibleTicksHittingNow = [...r.querySelectorAll('.tick')]
      .filter(el => getComputedStyle(el).visibility !== 'hidden')
      .filter(el => {
        const tr = el.getBoundingClientRect()
        return tr.right > ntR.left - 4 && tr.left < ntR.right + 4
      }).length

    // Check short bar companion label (plan-short is 2-day bar) is inside visible viewport without clipping!
    const shortTrack = r.querySelector('.p-track[data-row-plan="plan-short"]')
    const shortBar = shortTrack?.querySelector('.p-bar')
    const shortOut = shortTrack?.querySelector('.p-bar-out')
    const shortOutR = shortOut && !shortOut.hidden ? shortOut.getBoundingClientRect() : null
    const shortLabelInView = shortOutR
      ? (shortOutR.left >= twRect.left && shortOutR.right <= twRect.right)
      : true
    const shortLabelText = shortBar?.classList.contains('short-bar')
      ? (shortOut && !shortOut.hidden ? shortOut.textContent.trim() : '')
      : (shortBar?.querySelector('.p-bar-text')?.textContent.trim() || '')

    return {
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      twWidth: Math.round(twRect.width),
      scrollLeft: Math.round(tw.scrollLeft),
      maxScroll: Math.round(tw.scrollWidth - tw.clientWidth),
      todayTagVisible,
      todayLineVisible,
      todayAligned,
      visibleTicksHittingNow,
      maxRowErr: Number(maxRowErr.toFixed(1)),
      truncatedTitles,
      subSepVisible,
      shortBarIsShort: !!shortBar?.classList.contains('short-bar'),
      shortLabelText,
      shortLabelInView
    }
  })()`

  // 1) Navigate Home, clear UI state so userScrolledX=false, direct open at 390x844 light!
  await ev(`localStorage.clear()`)
  await setSize(390, 844, true)
  await send('Page.navigate', { url: BASE_URL })
  await delay(550)
  const g390Direct = await ev(probeNarrowGeo)
  assert.equal(g390Direct.overflow, 0, '390 direct: 0 horizontal overflow')
  assert.equal(g390Direct.todayTagVisible, true, '390 direct: today tag visible')
  assert.equal(g390Direct.todayLineVisible, true, '390 direct: today line visible')
  assert.equal(g390Direct.todayAligned, true, '390 direct: today aligned <= 2.5px')
  assert.ok(g390Direct.maxRowErr <= 1, '390 direct: row alignment <= 1px')
  assert.equal(g390Direct.truncatedTitles.length, 0, '390 direct: 0 truncated titles')
  assert.equal(g390Direct.subSepVisible, false, '390 direct: 0 orphan middot')
  assert.equal(g390Direct.visibleTicksHittingNow, 0, '390 direct: 0 tick colliding with today badge')
  assert.match(g390Direct.shortLabelText, /2\/5/, 'Short bar progress digits fully readable')
  assert.equal(g390Direct.shortLabelInView, true, '390 direct: short bar companion label fully inside viewport')
  await shot('10-narrow-390-direct-light.png')

  // 2) Direct open at 360x740 dark!
  await ev(`${sr('[data-a="openDrawer:settings"]')}.click()`)
  await delay(100)
  await ev(`${sr('[data-a="setTheme:dark"]')}.click()`)
  await delay(100)
  await ev(`${sr('[data-a="closeDrawer"]')}.click()`)
  await setSize(360, 740, true)
  await send('Page.reload')
  await delay(550)
  const g360Dark = await ev(probeNarrowGeo)
  assert.equal(g360Dark.overflow, 0)
  assert.equal(g360Dark.todayTagVisible, true)
  assert.equal(g360Dark.todayLineVisible, true)
  assert.equal(g360Dark.todayAligned, true)
  assert.ok(g360Dark.maxRowErr <= 1)
  assert.equal(g360Dark.truncatedTitles.length, 0)
  assert.equal(g360Dark.subSepVisible, false)
  assert.equal(g360Dark.visibleTicksHittingNow, 0, '360 dark: 0 tick colliding with today badge')
  assert.equal(g360Dark.shortLabelInView, true, '360 dark: short bar companion label fully inside viewport')
  await shot('11-narrow-360-direct-dark.png')

  // 3) Wide (1440 zoomed + plan roundtrip) -> shrink to 390 light, then 1280 <-> 390 roundtrip!
  await ev(`localStorage.clear()`)
  await setSize(1440, 920, false)
  await send('Page.reload')
  await delay(500)
  await ev(`${sr('[data-a="homeZoom"]')}.click()`)
  await delay(150)
  await ev(`${sr('[data-row-plan="plan-pay"]')}.click()`)
  await delay(150)
  await ev(`${sr('[data-a="goHome"]')}.click()`)
  await delay(150)
  await setSize(390, 844, true)
  await delay(300)
  const gShrink390 = await ev(probeNarrowGeo)
  assert.equal(gShrink390.overflow, 0)
  assert.equal(gShrink390.todayTagVisible, true, '1440(zoom)->390 shrink keeps Today visible')
  assert.equal(gShrink390.todayLineVisible, true)
  assert.equal(gShrink390.todayAligned, true)
  await shot('12-narrow-390-resize-from-1440.png')

  // Roundtrip 1280 -> 390 -> 1280
  await setSize(1280, 720, false)
  await delay(250)
  assert.equal(await ev(`document.documentElement.scrollWidth - window.innerWidth`), 0)
  await setSize(390, 844, true)
  await delay(250)
  const g1280To390 = await ev(probeNarrowGeo)
  assert.equal(g1280To390.todayTagVisible, true)

  // 4) Manual horizontal scroll persistence across unrelated rerenders & plan roundtrip
  await ev(`(() => {
    const tw = document.querySelector('#hive').shadowRoot.querySelector('.timewrap')
    tw.scrollLeft = 24
    tw.dispatchEvent(new Event('scroll'))
  })()`)
  await delay(200)
  // Trigger unrelated rerenders: strategy popover + theme toggle
  await ev(`${sr('[data-row-plan="plan-pay"] .mobile-strat .badge')}.click()`)
  await delay(120)
  await ev(`${sr('[data-row-plan="plan-pay"] .mobile-strat .badge')}.click()`)
  await delay(120)
  const scrollAfterStrat = await ev(`Math.round(document.querySelector('#hive').shadowRoot.querySelector('.timewrap').scrollLeft)`)
  assert.equal(scrollAfterStrat, 24, 'Manual horizontal scroll MUST NOT snap back on strategy toggle')
  // Roundtrip into a plan and back to home
  await ev(`${sr('[data-row-plan="plan-pay"]')}.click()`)
  await delay(200)
  await ev(`${sr('[data-a="goHome"]')}.click()`)
  await delay(250)
  const scrollAfterPlan = await ev(`Math.round(document.querySelector('#hive').shadowRoot.querySelector('.timewrap').scrollLeft)`)
  assert.equal(scrollAfterPlan, 24, 'Manual horizontal scroll restored after plan roundtrip')

  // 5) EXTREME RIGHT-SCROLL TEST: scroll draft-cold-1 into view vertically AND scroll horizontally to maxScroll!
  await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    const draftTrack = r.querySelector('.p-track[data-row-plan="draft-cold-1"]')
    draftTrack.scrollIntoView({ block: 'center' })
    const tw = r.querySelector('.timewrap')
    tw.scrollLeft = tw.scrollWidth - tw.clientWidth
    tw.dispatchEvent(new Event('scroll'))
  })()`)
  await delay(250)
  const extremeRight = await ev(`(() => {
    const r = document.querySelector('#hive').shadowRoot
    const tw = r.querySelector('.timewrap')
    const twR = tw.getBoundingClientRect()
    const draftTrack = r.querySelector('.p-track[data-row-plan="draft-cold-1"]')
    const draftBar = draftTrack.querySelector('.p-bar')
    const draftInner = draftTrack.querySelector('.p-bar-inner')
    const innerR = draftInner.getBoundingClientRect()
    const barR = draftBar.getBoundingClientRect()
    return {
      scrollLeft: Math.round(tw.scrollLeft),
      maxScroll: Math.round(tw.scrollWidth - tw.clientWidth),
      twLeft: Math.round(twR.left),
      barLeft: Math.round(barR.left),
      innerLeft: Math.round(innerR.left),
      firstCharUnclipped: innerR.left >= twR.left + 2,
      text: draftInner.textContent.trim()
    }
  })()`)
  assert.equal(extremeRight.firstCharUnclipped, true, 'Extreme right-scroll: draft bar first char MUST stay >= twRect.left + 2')
  await shot('13-narrow-390-extreme-right-scroll.png')

  // Click edge draft bar to verify it still opens draft detail cleanly
  await ev(`${sr('.p-track[data-row-plan="draft-cold-1"]')}.click()`)
  await delay(200)
  assert.equal(await ev(`window.__hiveDesktop.getState().route.draftId`), 'draft-cold-1')

  record('U07-H05', '窄屏直开、宽窄往返、手动横移保护、短条文字与极限右移首字不遮挡、三类原缺陷全过', {
    g390Direct,
    g360Dark,
    gShrink390,
    scrollAfterStrat,
    scrollAfterPlan,
    extremeRight,
  })

  assert.equal(pageErrors.length, 0, `JS exceptions: ${pageErrors.join('; ')}`)
  assert.equal(consoleErrors.length, 0, `console.error: ${consoleErrors.join('; ')}`)
  assert.equal(externalReqs.length, 0, `External requests: ${externalReqs.join('; ')}`)

  const summary = {
    passed: results.length,
    pageErrors: pageErrors.length,
    consoleErrors: consoleErrors.length,
    externalRequests: externalReqs.length,
    results,
  }
  fs.writeFileSync(path.join(v1Dir, 'browser-results.json'), JSON.stringify(summary, null, 2) + '\n')
  console.log(`\nALL ${results.length} V1 FORMAL BROWSER CHECK GROUPS PASSED | JS errors=0 | console.error=0 | external requests=0`)
} catch (err) {
  console.error('TEST FAILURE:', err)
  process.exitCode = 1
} finally {
  proc.kill()
  server.close()
  await new Promise((r) => proc.once('exit', r))
  try { fs.rmSync(profile, { recursive: true, force: true }) } catch {}
}
