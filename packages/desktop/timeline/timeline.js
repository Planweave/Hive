// Hive v1 Timeline & Gantt View Module
// Exports shared-axis multi-plan portfolio Gantt, single-plan/draft node Gantt,
// strategy deduplicated 2-icon+N popover, and H05 narrow-screen geometry engine.
// Also retains mountTimeline() for isolated timeline/preview.js compatibility.

export const POLICY_PATHS = {
  结果: 'M12 2a10 10 0 1 0 .01 0 M12 7a5 5 0 1 0 .01 0 M12 12h.1',
  指标: 'M3 3v18h18 M8 16v-5m5 5V4m5 12V8',
  交付: 'M12 2 3 7v10l9 5 9-5V7z M3 7l9 5 9-5M12 12v10M8 5l9 5',
  时间: 'M12 2a10 10 0 1 0 .01 0 M12 6v6l4 2',
  探索: 'M10 2a8 8 0 1 0 .01 0 M16 16l6 6',
  反馈: 'M3 10Q6 -2 20 8M20 3v5h-5 M21 14Q18 26 4 16 M4 21v-5h5',
  积累: 'M2 7l10-5 10 5-10 5z M2 12l10 5 10-5 M2 17l10 5 10-5',
}

export const UI_ICONS = {
  plus: 'M12 5v14M5 12h14',
  plans: 'M3 6h6l2 2h10v12H3z M3 6V4h7l2 2h7v2',
  tasks: 'M5 3h14v18H5z M8 12l3 3 5-6',
  file: 'M6 3h8l5 5v13H6z M14 3v6h5 M9 13h7M9 17h5',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l3 2',
  settings: 'M4 7h6m4 0h6M4 17h10m4 0h2M14 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M18 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
  right: 'M9 6l6 6-6 6',
  back: 'M15 6l-6 6 6 6',
  down: 'M6 9l6 6 6-6',
  close: 'M6 6l12 12M6 18L18 6',
  chart: 'M3 4v16h18 M7 7h6 M10 12h8 M15 16h5',
  list: 'M4 6h1m3 0h12M4 12h1m3 0h12M4 18h1m3 0h12',
  date: 'M4 5h16v16H4zM4 10h16M8 3v4m8-4v4',
  check: 'M5 12l4 4L19 6',
  done: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0 M8 12l3 3 5-6',
  live: 'M12 3a9 9 0 1 1-9 9M4 8l.3-.6M7 4.5l.3-.2M12 8v4l3 2',
  later: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0',
  ask: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0 M12 8v5m0 3v.1',
  failed: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0 M15 9l-6 6M9 9l6 6',
  isolated: 'M12 3l8 3v6q-1 6-8 9-7-3-8-9V6z M12 8v4m0 3v.1',
  shield: 'M12 3l8 3v6q-1 6-8 9-7-3-8-9V6z M8 12l3 3 5-6',
  spark: 'M11 3q1 9 9 10-8 1-9 9-1-8-9-9 8-1 9-10zM19 2v5M16.5 4.5h5',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  arrowLeft: 'M20 12H4m6-6-6 6 6 6',
  edit: 'M4 20l5-1L21 7l-4-4L5 15zM14 6l4 4',
  table: 'M3 4h18v16H3z M3 10h18M3 15h18M10 10v10',
  zoom: 'M18 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M16 16l5 5M8 10h6m-3-3v6',
  minus: 'M18 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M16 16l5 5M8 10h6',
  history: 'M3 10a9 9 0 1 1 2 8M3 4v6h6M12 7v5l3 2',
  clip: 'M21 11.5l-8.8 8.8a5 5 0 0 1-7.1-7.1l9.2-9.2a3.5 3.5 0 0 1 4.9 4.9l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.1-8.1',
  sun: 'M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  moon: 'M20 14.5A8.5 8.5 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z',
  draft: 'M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z M14 3v6h6 M8 13h8M8 17h5',
  refresh: 'M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6',
  lock: 'M7 11V7a5 5 0 0 1 10 0v4M5 11h14v10H5z',
}

const DAY_MS = 86400000

export const esc = (s) =>
  String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

export function icon(k, size = 16) {
  const path = UI_ICONS[k] || POLICY_PATHS[k] || UI_ICONS.spark
  return `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`
}

export function policyIcon(policy, size = 14) {
  const path = POLICY_PATHS[policy] || UI_ICONS.spark
  return `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`
}

export function parseTime(s) {
  if (typeof s !== 'string' || !s.trim()) return NaN
  const trimmed = s.trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const [y, m, d] = trimmed.split('-').map(Number)
    return new Date(y, m - 1, d).getTime()
  }
  if (/[zZ]|[+-]\d\d:\d\d$/.test(trimmed)) return Date.parse(trimmed)
  return NaN
}

export function startOfDayMs(ms) {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

export function fmtMD(ms) {
  const d = new Date(ms)
  return `${d.getMonth() + 1}/${String(d.getDate()).padStart(2, '0')}`
}

export function fmtCN(ms) {
  const d = new Date(ms)
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`
}

export function fmtTime(ms) {
  return new Date(ms).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
}

export function fmtStamp(ms) {
  if (!Number.isFinite(ms)) return ''
  return `${fmtMD(ms)} ${fmtTime(ms)}`
}

const observing = (n) =>
  n.observing === true && ['running', 'waiting'].includes(n.status)
const moving = (n) => n.status === 'running' || observing(n)

// Preserves strict R4 / P04 active strategy grouping semantics:
// deduplicated by policy, only active/running/observing or explicit activeTarget nodes.
export function activeGroups(nodes, now = Date.now()) {
  const groups = new Map()
  for (const n of nodes ?? []) {
    const start = parseTime(n.startAt ?? n.startedAt)
    const end = parseTime(n.endAt ?? n.endedAt)
    if (
      !(moving(n) || (n.status === 'waiting' && n.activeTarget === true)) ||
      n.confirmed === false ||
      !Object.hasOwn(POLICY_PATHS, n.policy) ||
      (Number.isFinite(start) && start > now) ||
      (Number.isFinite(end) && end <= now)
    )
      continue
    if (!groups.has(n.policy)) groups.set(n.policy, [])
    groups.get(n.policy).push(n)
  }
  return groups
}

// Compute strategy groups for portfolio / detail badge:
// uses strict activeGroups first; for drafts or plans with explicit server strategies
// without active timestamps, falls back cleanly to server-projected strategies.
export function resolvePlanStrategies(item, now = Date.now()) {
  if (item.isDraft) {
    const g = new Map()
    for (const s of item.strategies ?? []) {
      if (Object.hasOwn(POLICY_PATHS, s.policy)) g.set(s.policy, s.targets ?? [])
    }
    return g
  }
  if (item.isolated || ['signed', 'completed', 'cancelled', 'stopped'].includes(item.stage)) {
    return new Map()
  }
  const active = activeGroups(item.nodes, now)
  if (active.size > 0) return active
  const fallback = new Map()
  for (const s of item.strategies ?? []) {
    if (Object.hasOwn(POLICY_PATHS, s.policy) && s.targets?.length) {
      fallback.set(s.policy, s.targets)
    }
  }
  return fallback
}

export function adaptPlan(plan, items) {
  return {
    ...plan,
    goal: plan.goal ?? plan.direction,
    success: plan.success ?? plan.longTerm,
    nodes:
      plan.nodes ??
      items
        .filter((i) => i.planId === plan.id)
        .map((i) => ({
          ...i,
          status:
            i.status ??
            (i.halt?.type === 'waiting'
              ? 'waiting'
              : i.halt
                ? 'paused'
                : i.step === 'planned'
                  ? 'planned'
                  : i.step === 'running'
                    ? 'running'
                    : [
                          'reviewed',
                          'published',
                          'deployed',
                          'signedOff',
                          'merged',
                          'backedUp',
                        ].includes(i.step)
                      ? 'done'
                      : 'waiting'),
        })),
  }
}

export function renderStrategyBadge(item, groups, opts = {}) {
  const keys = [...groups.keys()]
  if (!keys.length) return ''
  const mini = !!opts.mini
  const sid = (mini ? 'm_' : 'p_') + item.id
  const isOpen = opts.openStrategyId === sid
  const iconSize = mini ? 13 : 14
  const shown = keys.slice(0, 2)
  const extra = keys.length - shown.length

  const sections = keys
    .map((policy) => {
      const targets = groups.get(policy) ?? []
      return `<div class="row" style="gap:9px">
        ${policyIcon(policy, 15)}
        <div>
          <b style="font-size:13px">${esc(policy)}</b>
          ${targets
            .map(
              (t) =>
                `<div class="small muted" style="line-height:1.5">${esc(t.shortTerm || t.title)}${t.why ? ' · ' + esc(t.why) : ''}</div>`,
            )
            .join('')}
        </div>
      </div>`
    })
    .join('')

  return `<div class="strategy ${mini ? 'mini' : ''} ${isOpen ? 'open' : ''}" data-strat="${esc(sid)}">
    <button type="button" class="badge" data-a="toggleStrat" data-strat-id="${esc(sid)}" aria-haspopup="dialog" aria-expanded="${isOpen ? 'true' : 'false'}" aria-label="查看「${esc(item.name)}」的 ${esc(keys.join('、'))} 策略" title="悬停或点击查看目标与策略">
      ${shown.map((k) => policyIcon(k, iconSize)).join('')}${extra > 0 ? `<span>+${extra}</span>` : ''}
    </button>
    <div class="tip" role="region" aria-label="目标与推进策略">
      <div>
        <b style="font-size:12px;color:var(--dim)">目标</b>
        <p style="margin-top:3px;font-size:13px">${esc(item.goal || item.name)}</p>
        ${item.deadline ? `<small style="display:block;margin-top:4px">截止 ${esc(item.deadline)}</small>` : ''}
      </div>
      <div class="line"></div>
      <div class="stack" style="gap:8px">
        <b style="font-size:12px;color:var(--dim)">当前策略（${keys.length} 种）</b>
        ${sections}
      </div>
    </div>
  </div>`
}

// Extract calendar range [startMs, endMs] for a plan or draft.
// Returns null if no timestamps exist (honestly displayed as unscheduled).
export function itemDateRange(item, now) {
  const sTop = parseTime(item.startAt)
  const eTop = parseTime(item.endAt)
  if (Number.isFinite(sTop)) {
    const end = Number.isFinite(eTop)
      ? Math.max(sTop + DAY_MS, /^\d{4}-\d{2}-\d{2}$/.test(String(item.endAt).trim()) ? eTop + DAY_MS : eTop)
      : Math.max(sTop + DAY_MS, now)
    return [sTop, end]
  }
  const starts = []
  const ends = []
  for (const n of item.nodes ?? []) {
    const ns = parseTime(n.startAt ?? n.startedAt)
    const ne = parseTime(n.endAt ?? n.endedAt)
    if (Number.isFinite(ns)) {
      starts.push(ns)
      if (Number.isFinite(ne)) ends.push(Math.max(ne, ns + 3600000))
      else if (moving(n) && ns <= now) ends.push(now)
      else ends.push(ns + Math.max(1, n.minutes ?? 60) * 60000)
    }
  }
  if (!starts.length) return null
  const minS = Math.min(...starts)
  const maxE = Math.max(...ends, minS + DAY_MS)
  return [minS, maxE]
}

// Display measured durations only. Scheduling, budget and usage arithmetic
// continue to use the exact values returned by the service.
export function formatElapsed(label,minutes) {
  if (!Number.isFinite(minutes) || minutes<0) return ''
  if (minutes>0 && minutes<1) return label+'不足 1 分钟'
  const rounded=Math.round(minutes)
  const hours=Math.floor(rounded/60)
  const rest=rounded%60
  const duration=[hours ? hours+' 小时' : '', rest || !hours ? rest+' 分钟' : ''].filter(Boolean).join(' ')
  return label+(rounded===minutes ? ' ' : '约 ')+duration
}

function timelineEvidenceIssue(item) {
  return item.evidenceIssue || ''
}

function itemStatusKind(item) {
  if (item.isDraft) return 'later'
  if (item.isolated) return 'isolated'
  if (item.stage === 'signed' || item.stage === 'completed') return 'done'
  if (item.stage === 'cancelled' || item.stage === 'stopped') return 'later'
  if (item.isWaiting || item.needsReview || timelineEvidenceIssue(item)) return 'ask'
  return 'live'
}

function itemBarShortLabel(item) {
  if (item.isDraft) {
    if (!item.canConfirm) return `草稿 v${item.revision} · 待核对`
    return `草稿 v${item.revision} · 待确认`
  }
  if (item.isolated) return '已隔离 · 只读'
  if (item.readOnly) return '只读历史'
  const pr = item.progressStats ?? { done: 0, total: item.nodes?.length ?? 0, pct: 0 }
  if (item.stage === 'signed') return `已签收 · ${pr.done}/${pr.total}`
  if (item.stage === 'completed') return `已完成 · 无需签收`
  if (item.stage === 'redraft') return '需重新规划'
  if (item.stage === 'cancelled') return '已取消'
  if (item.stage === 'stopped') return '已停止'
  if (item.handoffs?.length) return '待你接手'
  if (item.cards?.some(c=>c.kind==='budget')) return '预算待确认'
  if (item.cards?.some(c=>c.kind==='failure')) return '执行失败 · 可重试'
  if (item.cards?.some((c) => c.kind === 'recovery')) return '待核对中断'
  if (item.cards?.some((c) => c.kind === 'signoff')) return `待签收 · ${pr.done}/${pr.total}`
  const evIssue = timelineEvidenceIssue(item)
  if (item.cards?.some((c) => c.kind === 'decision')) {
    return evIssue ? (evIssue === 'conflict' ? '证据冲突' : '待核实证据') : `等你选择 · ${pr.done}/${pr.total}`
  }
  if (evIssue) return evIssue === 'conflict' ? '证据冲突' : '待核实证据'
  if (item.todos?.length) return `补材料 · ${pr.done}/${pr.total}`
  if (item.changeReview) return item.changeReview.locked?'变更待核对':'变更待确认'
  if (item.comparisonLabel) return item.comparisonLabel
  if (item.correctionWaitLabel) return item.correctionWaitLabel
  if (item.nodes?.some(n => n.research?.checking)) return '调研依据核验中'
  return `${pr.done}/${pr.total} · ${pr.pct}%`
}

function itemShortMobileSummary(item) {
  if (item.isDraft) return item.canConfirm ? `草稿 v${item.revision}` : '草稿 · 待核对'
  if (item.isolated) return '已隔离只读'
  if (item.readOnly) return '只读历史'
  if (item.stage === 'signed') return '已签收'
  if (item.stage === 'completed') return '已完成 · 无签收'
  if (item.stage === 'redraft') return '需重新规划'
  if (item.stage === 'cancelled') return '已取消'
  if (item.stage === 'stopped') return '已停止'
  if (item.handoffs?.length) return '待你接手'
  if (item.cards?.some(c=>c.kind==='budget')) return '预算待确认'
  if (item.cards?.some(c=>c.kind==='failure')) return '执行失败 · 可重试'
  if (item.cards?.some((c) => c.kind === 'recovery')) return '待核对中断'
  if (item.cards?.some((c) => c.kind === 'signoff')) return '待签收'
  const evIssue = timelineEvidenceIssue(item)
  if (item.cards?.some((c) => c.kind === 'decision')) {
    return evIssue ? (evIssue === 'conflict' ? '证据冲突' : '待核实证据') : '等你选择'
  }
  if (evIssue) return evIssue === 'conflict' ? '证据冲突' : '待核实证据'
  if (item.todos?.length) return '待补材料'
  if (item.changeReview) return item.changeReview.locked?'变更待核对':'变更待确认'
  if (item.comparisonLabel) return item.comparisonLabel
  if (item.correctionWaitLabel) return item.correctionWaitLabel
  if (item.nodes?.some(n => n.research?.checking)) return '调研依据核验中'
  if (item.corrections?.at(-1)?.status === 'applied' && item.corrections.at(-1).actor === 'system')
    return '已自动纠错'
  const pr = item.progressStats ?? { done: 0, total: item.nodes?.length ?? 0 }
  return `进行中 · ${pr.done}/${pr.total}`
}

export function renderPortfolioGantt(items, opts = {}) {
  const now = opts.now ?? Date.now()
  const todayDay = startOfDayMs(now)
  const zoom = !!opts.zoom
  const openStrategyId = opts.openStrategyId ?? null

  if (!items.length) {
    return `<div style="padding:36px 20px;text-align:center" class="muted">${esc(opts.emptyText || '当前筛选下暂无计划。')}</div>`
  }

  let minDay = todayDay - 5 * DAY_MS
  let maxDay = todayDay + 9 * DAY_MS
  const ranges = new Map()
  for (const item of items) {
    const r = itemDateRange(item, now)
    if (r) {
      ranges.set(item.id, r)
      minDay = Math.min(minDay, startOfDayMs(r[0]))
      maxDay = Math.max(maxDay, startOfDayMs(r[1]))
    }
  }
  const axisStart = minDay - DAY_MS
  const axisEnd = Math.max(axisStart + 10 * DAY_MS, maxDay + 2 * DAY_MS)
  const spanDays = Math.max(10, Math.round((axisEnd - axisStart) / DAY_MS))
  const pos = (ms) => 3 + 94 * ((ms - axisStart) / (axisEnd - axisStart))
  const todayPct = pos(todayDay)

  const tickStep = zoom ? 2 : spanDays > 26 ? 4 : 3
  let ticks = ''
  let gridlines = ''
  for (let d = 1; d < spanDays; d += tickStep) {
    const ms = axisStart + d * DAY_MS
    const l = pos(ms)
    if (Math.abs(l - todayPct) > 7.5) {
      ticks += `<span class="tick" style="left:${l}%">${fmtMD(ms)}</span>`
    }
    if (ms !== todayDay) {
      gridlines += `<i class="gridline" style="left:${l}%"></i>`
    }
  }

  const leftRows = items
    .map((item) => {
      const st = itemStatusKind(item)
      const warm = !item.isDraft && !item.isolated && (item.isWaiting || item.needsReview)
      const groups = resolvePlanStrategies(item, now)
      const stratHtml = renderStrategyBadge(item, groups, { mini: true, openStrategyId })
      const summaryText = item.isDraft
        ? item.validation?.blockReason || `草稿 v${item.revision} · 确认前不执行`
        : item.summary || item.progress || ''
      const rowActAttr = item.isDraft
        ? `data-a="openDraft" data-draft-id="${esc(item.id)}"`
        : `data-a="openPlan" data-plan-id="${esc(item.id)}"`
      return `<div class="p-row-cell ${item.isolated ? 'isolated-row' : ''}" data-row-plan="${esc(item.id)}" ${rowActAttr} role="button" tabindex="0" aria-label="打开 ${esc(item.name)}">
        <span class="status ${st}">${icon(item.isDraft ? 'draft' : st, 16)}</span>
        <div class="p-row-body">
          <div class="p-row-top">
            <span class="p-row-name">${esc(item.name)}</span>
            ${stratHtml ? `<span class="wide-strat">${stratHtml}</span>` : ''}
          </div>
          <div class="p-row-sub ${item.isolated ? 'danger' : warm ? 'warm' : ''}" title="${esc(summaryText)}">
            ${item.isolated ? icon('lock', 12) : warm ? '<i class="dot gold"></i>' : ''}
            <span class="sub-full cut grow">${esc(summaryText)}</span>
            <span class="sub-short grow">${esc(itemShortMobileSummary(item))}</span>
            ${stratHtml ? `<span class="mobile-strat">${stratHtml}</span>` : ''}
          </div>
        </div>
      </div>`
    })
    .join('')

  const rightTracks = items
    .map((item) => {
      const r = ranges.get(item.id)
      const rowActAttr = item.isDraft
        ? `data-a="openDraft" data-draft-id="${esc(item.id)}"`
        : `data-a="openPlan" data-plan-id="${esc(item.id)}"`
      const warm =
        !item.isDraft &&
        !item.isolated &&
        (item.isWaiting || item.needsReview || Boolean(timelineEvidenceIssue(item)))
      const barLabel = itemBarShortLabel(item)
      const pr = item.progressStats ?? { done: 0, total: item.nodes?.length ?? 0, pct: 0 }
      const barCls = item.isolated
        ? 'isolated'
        : item.isDraft || item.stage === 'stopped'
          ? 'draft'
          : item.stage === 'signed' || item.stage === 'completed'
            ? 'done'
            : warm
              ? 'waiting'
              : 'solid-live'
      const outCls = item.isolated
        ? 'isolated'
        : item.isDraft
          ? 'draft'
          : warm
            ? 'warm'
            : ''

      if (!r) {
        return `<div class="p-track ${item.isolated ? 'isolated-row' : ''}" data-row-plan="${esc(item.id)}" ${rowActAttr} role="button" tabindex="0" aria-label="${esc(item.name)} · 未排期 · ${esc(barLabel)}">
          <span class="unscheduled-pill">${item.isolated ? icon('lock', 12) : icon('draft', 12)} 未排期 · ${esc(barLabel)}</span>
        </div>`
      }

      const left = Math.max(1, pos(r[0]))
      const right = Math.min(99, pos(r[1]))
      const width = Math.max(4.5, right - left)
      const donePct =
        item.stage === 'signed' || item.stage === 'completed'
          ? 100
          : item.isDraft || item.isolated || item.stage === 'stopped' || pr.pct <= 0
            ? 0
            : Math.max(pr.pct, 8)
      const barIcon = item.isolated
        ? icon('lock', 12)
        : item.isDraft || item.stage === 'stopped'
          ? icon('draft', 12)
          : warm
            ? '<i class="dot gold"></i>'
            : item.stage === 'signed' || item.stage === 'completed'
              ? icon('check', 13)
              : '<i class="dot"></i>'
      const showRightTag = left + width < 80
      const rightHint = item.isolated
        ? '查看只读记录'
        : item.isDraft
          ? '继续确认 →'
          : warm
            ? item.cards?.some((c) => c.kind === 'signoff')
              ? '去签收 →'
              : item.cards?.some((c) => c.kind === 'recovery')
                ? '去核对 →'
                : '去处理 →'
            : item.stage === 'signed' || item.stage === 'completed'
              ? '查看详情'
              : `${fmtMD(r[0])}–${fmtMD(r[1] - 1)}`

      return `<div class="p-track ${item.isolated ? 'isolated-row' : ''}" data-row-plan="${esc(item.id)}" ${rowActAttr} role="button" tabindex="0" aria-label="${esc(item.name)}，${fmtCN(r[0])}至${fmtCN(r[1] - 1)}，${esc(barLabel)}">
        <div class="p-bar ${barCls}" style="left:${left}%;width:${width}%" data-bar-label="${esc(barLabel)}">
          ${!item.isDraft && !item.isolated ? `<span class="p-meter"><i style="width:${donePct}%" class="${warm ? 'warm' : ''}"></i></span>` : ''}
          <span class="p-bar-inner">
            ${barIcon}
            <span class="p-bar-text cut">${esc(barLabel)}</span>
          </span>
        </div>
        <span class="p-bar-out ${outCls}" hidden>${esc(barLabel)}</span>
        ${showRightTag ? `<span class="p-bar-tag wide-only ${item.isolated ? 'danger' : warm ? 'warm' : item.stage === 'signed' ? 'green' : ''}" style="left:calc(${left + width}% + 10px)">${esc(rightHint)}</span>` : ''}
      </div>`
    })
    .join('')

  return `<div class="chart portfolio" data-range-start="${fmtMD(minDay)}" data-range-end="${fmtMD(maxDay)}">
    <div class="names">
      <div class="names-head"><span>计划与当前进展</span><span>${items.length} 项</span></div>
      ${leftRows}
    </div>
    <div class="timewrap">
      <div class="time portfolio-time" style="${zoom ? 'min-width:1180px' : ''}">
        <div class="head">
          ${ticks}
          <b class="nowtag" style="left:${todayPct}%">今天 ${fmtMD(todayDay)}</b>
        </div>
        ${gridlines}
        <i class="gridline current" style="left:${todayPct}%"></i>
        ${rightTracks}
      </div>
    </div>
  </div>
  <div class="legend">
    <span><i class="key"></i>已完成</span>
    <span><i class="key now"></i>进行中</span>
    <span><i class="key wait"></i>待我处理</span>
    <span><i class="key todo"></i>草稿 / 未开始</span>
    <span><i class="key iso"></i>已隔离只读</span>
    <span class="grow"></span>
    <span class="wide-only">${icon('date', 13)} 共用日期轴 · 今天 ${fmtCN(todayDay)}</span>
  </div>`
}

// Compute topological schedule spans for single-plan or draft nodes.
function computeNodeSpans(nodes, planOrDraft, now, isDraft) {
  const realSpans = nodes.map((n) => {
    const s = parseTime(n.startAt ?? n.startedAt)
    const e = parseTime(n.endAt ?? n.endedAt)
    return {
      start: s,
      end: Number.isFinite(e)
        ? Math.max(e, Number.isFinite(s) ? s + 60000 : e)
        : Number.isFinite(s) && moving(n) && s <= now
          ? now
          : Number.isFinite(s)
            ? s + Math.max(5, n.minutes ?? 15) * 60000
            : NaN,
    }
  })

  const hasAnyReal = realSpans.some((r) => Number.isFinite(r.start))
  const planStart = parseTime(planOrDraft.startAt)

  if (!hasAnyReal || isDraft) {
    // Topological dependency offset layout (in minutes) — exact, honest, deterministic!
    const byId = new Map()
    const computed = []
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]
      const dur = Math.max(1, Number.isFinite(n.minutes) ? n.minutes : 10)
      let startMin = 0
      for (const dep of n.dependsOn ?? []) {
        const d = byId.get(dep)
        if (d) startMin = Math.max(startMin, d.endMin)
      }
      const isMilestone = n.kind === 'signoff'
      const endMin = isMilestone ? startMin : startMin + dur
      const rec = { startMin, endMin, dur, isMilestone }
      byId.set(n.id, rec)
      computed.push(rec)
    }
    const totalMin = Math.max(
      10,
      ...computed.map((c) => c.endMin),
    )
    const useDateMode = Number.isFinite(planStart) && Number.isFinite(parseTime(planOrDraft.endAt))
    const endDateMs = parseTime(planOrDraft.endAt)
    const totalMs = useDateMode
      ? Math.max(DAY_MS, (/^\d{4}-\d{2}-\d{2}$/.test(String(planOrDraft.endAt).trim()) ? endDateMs + DAY_MS : endDateMs) - planStart)
      : totalMin * 60000
    const baseMs = useDateMode ? planStart : 0
    return {
      mode: useDateMode ? 'date' : 'relative',
      axisStart: baseMs,
      axisEnd: baseMs + totalMs,
      totalMin,
      spans: computed.map((c) => ({
        start: baseMs + (c.startMin / totalMin) * totalMs,
        end: baseMs + (c.endMin / totalMin) * totalMs,
        isMilestone: c.isMilestone,
      })),
    }
  }

  // Real timestamp mode (for active/confirmed plans with node timestamps)
  const validStarts = realSpans.map((r) => r.start).filter(Number.isFinite)
  const validEnds = realSpans.map((r) => r.end).filter(Number.isFinite)
  const minMs = Math.min(...validStarts, now)
  const maxMs = Math.max(...validEnds, now + 3600000)
  const pad = Math.max(1800000, (maxMs - minMs) * 0.08)
  const axisStart = minMs - pad
  const axisEnd = maxMs + pad

  // Fill unstarted planned nodes cleanly after their latest dependency
  const byId = new Map()
  const spans = nodes.map((n, i) => {
    let { start, end } = realSpans[i]
    const isMilestone = n.kind === 'signoff'
    if (!Number.isFinite(start)) {
      let depEnd = now
      for (const dep of n.dependsOn ?? []) {
        const d = byId.get(dep)
        if (d && Number.isFinite(d.end)) depEnd = Math.max(depEnd, d.end)
      }
      start = depEnd
      end = isMilestone
        ? start
        : start + Math.max(10, n.minutes ?? 15) * 60000
    }
    const rec = { start, end, isMilestone }
    byId.set(n.id, rec)
    return rec
  })
  const finalEnd = Math.max(axisEnd, ...spans.map((s) => s.end)) + pad * 0.4
  return {
    mode: finalEnd - axisStart > 2 * DAY_MS ? 'date' : 'time',
    axisStart,
    axisEnd: finalEnd,
    totalMin: Math.round((finalEnd - axisStart) / 60000),
    spans,
  }
}

function nodeVisualState(n, plan, isDraft) {
  if (isDraft) return 'later'
  if (n.branchStopped) return 'later'
  if (n.suggestion?.status==='pending' && plan.changeReview) return 'ask'
  if (n.handoff || n.research?.issue) return 'ask'
  if (n.submittedStatus) return 'observe'
  if (n.status === 'done') return 'done'
  if (n.status === 'failed') return 'failed'
  if (n.needsReview) return 'ask'
  if (
    plan.cards?.some(
      (c) => c.nodeId === n.id && ['decision', 'signoff', 'recovery'].includes(c.kind),
    ) ||
    n.phase === 'waiting_user' ||
    n.phase === 'waiting_human' ||
    n.decision?.basis?.gap ||
    n.decision?.basis?.conflict
  )
    return 'ask'
  if (n.observing) return 'observe'
  if (n.status === 'running') return 'live'
  return 'later'
}

function nodeBarTag(n, state, plan, isDraft) {
  if (isDraft) {
    if (n.research?.invalid) return '调研来源待核对'
    if (n.research) return n.requireUserDecision ? '调研推荐 · 本人决定' : '调研推荐'
    if (n.kind === 'decision' && n.capability === 'human.choose') return '人工选择'
    if (n.purpose === 'deliverable') return '成品'
    if (n.purpose === 'material') return '素材'
    if (n.purpose === 'check') return '检查'
    if (n.purpose === 'export') return '导出'
    if (n.kind === 'decision') return '按需判断'
    if (n.kind === 'signoff') return '签收'
    if (n.kind === 'user') return '本人输入'
    return Number.isFinite(n.minutes) ? `${n.minutes} 分钟` : '待启动'
  }
  if (n.branchStopped) return '已停止'
  if (n.suggestion?.status==='pending' && plan.changeReview) return plan.changeReview.locked?'变更待核对':'变更待确认'
  if (n.handoff) return '待你接手'
  if (n.submittedStatus) return n.submittedStatus
  if (
    n.needsReview ||
    n.phase === 'unresolved' ||
    plan.cards?.some((c) => c.kind === 'recovery' && c.nodeId === n.id)
  )
    return '待核对'
  if (state === 'done') {
    if (n.kind === 'signoff') return '已签收'
    if (n.kind === 'user') return '已提供材料'
    if (n.decisionRecord?.actor === 'user') {
      const pfx = n.decisionRecord.outcome === 'corrected' ? '已纠正' : '已选'
      return n.answer ? `${pfx} · ${n.answer.slice(0, 8)}` : pfx
    }
    if (n.withdrawal || n.decisionRecord?.outcome === 'withdrawn') return '系统撤回'
    if (n.decisionRecord?.actor === 'system') {
      return n.answer ? '系统推荐 · ' + n.answer.slice(0, 8) : '系统推荐'
    }
    if (n.kind === 'decision' && n.answer) return '已选 · ' + n.answer.slice(0, 10)
    if (n.reusable) return '材料就绪'
    return '已完成'
  }
  if (state === 'failed') return '执行失败'
  if (n.research?.issue || n.decisionRecord?.outcome === 'gap_blocked') return '待补证'
  if (n.research?.checking) return '调研依据核验中'
  if (state === 'ask') {
    if (n.decision?.basis?.gap) return '缺少证据'
    if (n.decision?.basis?.conflict) return '证据冲突'
    if (n.kind === 'signoff') return '待签收'
    if (n.phase === 'waiting_user') return '待补材料'
    return '等你选择'
  }
  if (state === 'observe') return '观察中'
  if (state === 'live') return n.reusable ? '共用材料整理中' : '进行中'
  return '待开始'
}

export function renderPlanGantt(planOrDraft, opts = {}) {
  const isDraft = !!opts.isDraft
  const now = opts.now ?? Date.now()
  const zoom = !!opts.zoom
  const selectedNodeId = opts.selectedNodeId ?? null
  const nodes = planOrDraft.nodes ?? []
  const hasStopped = !isDraft && (planOrDraft.stage==='stopped' || nodes.some(n=>n.branchStopped))
  const estimate = hasStopped && Number.isFinite(planOrDraft.minutes) && planOrDraft.minutes > 0
    ? `原预估 ${planOrDraft.minutes} 分钟`
    : planOrDraft.stage==='stopped' ? '已停止' : '节点时长按各步骤标注'

  if (!nodes.length) {
    return `<div style="padding:28px 18px;text-align:center" class="muted">${isDraft ? '草案暂无阶段（服务核对超时或未返回阶段）' : '暂无阶段数据'}</div>`
  }

  const sched = computeNodeSpans(nodes, planOrDraft, now, isDraft)
  const spanMs = Math.max(1, sched.axisEnd - sched.axisStart)
  const pos = (v) => 4 + 92 * ((v - sched.axisStart) / spanMs)
  const nowInRange =
    !isDraft &&
    sched.mode !== 'relative' &&
    now >= sched.axisStart &&
    now <= sched.axisEnd
  const nowPct = nowInRange ? pos(now) : -100

  const tickCount = zoom ? 9 : 6
  let labels = ''
  let lines = ''
  for (let i = 0; i <= tickCount; i++) {
    const v = sched.axisStart + (spanMs * i) / tickCount
    const l = pos(v)
    const lbl =
      sched.mode === 'relative'
        ? `${Math.round((v / 60000))}m`
        : sched.mode === 'date'
          ? fmtMD(v)
          : fmtTime(v)
    if (!nowInRange || Math.abs(l - nowPct) > 8) {
      labels += `<span class="tick" style="left:${l}%">${lbl}</span>`
    }
    lines += `<i class="gridline" style="left:${l}%"></i>`
  }

  const doneCnt = isDraft
    ? 0
    : nodes.filter((n) => n.status === 'done').length

  const leftHtml = nodes
    .map((n, i) => {
      const state = nodeVisualState(n, planOrDraft, isDraft)
      const isSel = !isDraft && selectedNodeId === n.id
      const act = isDraft ? 'draftNode' : 'node'
      const dur = n.branchStopped ? '已停' : Number.isFinite(n.minutes) && n.minutes > 0 ? `${n.minutes}分` : ''
      return `<button type="button" class="node-btn ${isSel ? 'selected' : ''}" data-a="${act}" data-i="${i}" data-node-id="${esc(n.id)}">
        <span class="status ${state}">${icon(state === 'observe' ? 'live' : state, 15)}</span>
        <span class="cut" title="${esc(n.title)}">${esc(n.title)}</span>
        <small>${esc(dur)}</small>
      </button>`
    })
    .join('')

  const rightHtml = nodes
    .map((n, i) => {
      const state = nodeVisualState(n, planOrDraft, isDraft)
      const isSel = !isDraft && selectedNodeId === n.id
      const act = isDraft ? 'draftNode' : 'node'
      const sp = sched.spans[i]
      const l = pos(sp.start)
      const w = sp.isMilestone ? 0 : Math.max(7, pos(sp.end) - l)
      const tag = nodeBarTag(n, state, planOrDraft, isDraft)
      const barCls = sp.isMilestone
        ? ''
        : isDraft
          ? 'draft-bar'
          : state
      let inner = ''
      if (sp.isMilestone) {
        inner = `<span class="diamond ${state}"></span><span class="out" style="left:17px">${esc(tag)}</span>`
      } else {
        const prefix =
          !isDraft && state === 'ask'
            ? '<i class="dot gold"></i>'
            : !isDraft && state === 'done'
              ? icon('check', 13)
              : ''
        inner = `${prefix}<span class="cut">${esc(tag)}</span>`
      }
      return `<button type="button" class="track ${isSel ? 'selected' : ''}" data-a="${act}" data-i="${i}" data-node-id="${esc(n.id)}" aria-label="${esc(n.title)} · ${esc(tag)}">
        <span class="bar ${barCls}" data-bar-id="${esc(n.id)}" style="left:${l}%;width:${sp.isMilestone ? '0' : w + '%'};${sp.isMilestone ? 'background:none;padding:0;' : ''}">${inner}</span>
      </button>`
    })
    .join('')

  return `<div class="chart" data-gantt-kind="${isDraft ? 'draft' : 'plan'}">
    <div class="names">
      <div class="names-head"><span>${isDraft ? '草案阶段' : '计划阶段'}</span><span>${isDraft ? `${nodes.length} 步` : `${doneCnt} / ${nodes.length}`}</span></div>
      ${leftHtml}
    </div>
    <div class="timewrap">
      <div class="time" style="${zoom ? 'min-width:1100px' : ''}">
        <div class="head">
          ${labels}
          ${nowInRange ? `<b class="nowtag" style="left:${nowPct}%">${sched.mode === 'date' ? '今天 ' + fmtMD(now) : fmtTime(now)}</b>` : ''}
        </div>
        ${lines}
        ${nowInRange ? `<i class="gridline current" style="left:${nowPct}%"></i>` : ''}
        ${rightHtml}
        <svg class="wire" width="100%" height="100%"></svg>
      </div>
    </div>
  </div>
  <div class="legend">
    <span><i class="key"></i>已完成</span>
    <span><i class="key now"></i>进行中</span>
    <span><i class="key wait"></i>待我处理</span>
    <span><i class="key todo"></i>未开始 / 草案</span>
    <span class="grow"></span>
    <span class="wide-only">${icon('clock', 13)} ${estimate}${planOrDraft.stage!=='stopped' && planOrDraft.waitMinutes > 0 ? ` · ${formatElapsed('等待',planOrDraft.waitMinutes)}（单独计时）` : ''}</span>
  </div>`
}

// ==================== Geometry Engine (H05 Narrow Screen, Short-Bar Text, Extreme Right-Scroll) ====================

export function trimTicks(tw) {
  if (!tw) return
  const b = tw.getBoundingClientRect()
  if (!b.width) return
  const nowEl = tw.querySelector('.nowtag')
  const ntR = nowEl ? nowEl.getBoundingClientRect() : null
  for (const tick of tw.querySelectorAll('.tick')) {
    const r = tick.getBoundingClientRect()
    const edgeClip = r.left < b.left + 4 || r.right > b.right - 4
    const nowHit =
      ntR && ntR.width > 0 && r.right > ntR.left - 6 && r.left < ntR.right + 6
    tick.style.visibility = edgeClip || nowHit ? 'hidden' : 'visible'
  }
}

export function syncPortfolioRowHeights(rootEl) {
  const chart = rootEl?.querySelector('.chart.portfolio')
  if (!chart) return
  const cells = [...chart.querySelectorAll('.p-row-cell')]
  const tracks = [...chart.querySelectorAll('.p-track')]
  if (!cells.length || cells.length !== tracks.length) return
  const baseMin = parseFloat(getComputedStyle(chart).getPropertyValue('--row-h')) || 68
  for (const c of cells) c.style.height = 'auto'
  for (let i = 0; i < cells.length; i++) {
    const h = Math.max(baseMin, Math.ceil(cells[i].getBoundingClientRect().height))
    cells[i].style.height = h + 'px'
    tracks[i].style.height = h + 'px'
  }
}

// Fix BOTH V2 residual issues mathematically on every layout/scroll:
// 1. Short-bar text legibility: bars too narrow for their progress digits move full label to .p-bar-out.
// 2. Extreme right-scroll first-char protection: JS-clamped marginLeft guarantees innerRect.left >= twRect.left + 4.
export function adjustBarLabels(tw) {
  if (!tw) return
  const twRect = tw.getBoundingClientRect()
  const timeEl = tw.querySelector('.time')
  if (!twRect.width || !timeEl) return
  const timeRect = timeEl.getBoundingClientRect()
  const timeW = timeEl.scrollWidth || timeRect.width

  for (const track of tw.querySelectorAll('.p-track')) {
    const bar = track.querySelector('.p-bar')
    const inner = track.querySelector('.p-bar-inner')
    const out = track.querySelector('.p-bar-out')
    if (!bar || !inner) continue

    // Reset before measuring natural label width once
    bar.classList.remove('short-bar')
    inner.style.marginLeft = '0px'
    inner.style.maxWidth = 'none'
    if (out) out.hidden = true

    const barRect = bar.getBoundingClientRect()
    const neededW = Math.ceil(inner.scrollWidth)
    const isShort = barRect.width < neededW + 6

    if (isShort && out) {
      bar.classList.add('short-bar')
      out.hidden = false
      const outW = Math.ceil(out.getBoundingClientRect().width) || neededW + 10
      const barLeftInTime = barRect.left - timeRect.left
      const barRightInTime = barRect.right - timeRect.left
      const rightHint = track.querySelector('.p-bar-tag')
      if (rightHint) rightHint.style.visibility = 'hidden'
      const barInView = barRect.right > twRect.left && barRect.left < twRect.right
      const fitsRightInView =
        barRect.right + 7 + outW <= twRect.right - 4 &&
        barRightInTime + outW + 10 <= timeW
      const fitsLeftInView = barRect.left - 7 - outW >= twRect.left + 4
      if (fitsRightInView) {
        out.style.left = Math.round(barRightInTime + 7) + 'px'
      } else if (fitsLeftInView) {
        out.style.left = Math.max(4, Math.round(barLeftInTime - outW - 7)) + 'px'
      } else if (barInView) {
        const minL = tw.scrollLeft + 4
        const maxL = Math.max(minL, tw.scrollLeft + tw.clientWidth - outW - 4)
        const spaceRight = twRect.right - barRect.right
        const spaceLeft = barRect.left - twRect.left
        const preferred =
          spaceRight >= spaceLeft ? barRightInTime + 4 : barLeftInTime - outW - 4
        out.style.left = Math.round(Math.max(minL, Math.min(maxL, preferred))) + 'px'
      } else if (barRightInTime + outW + 10 <= timeW) {
        out.style.left = Math.round(barRightInTime + 7) + 'px'
      } else {
        out.style.left = Math.max(4, Math.round(barLeftInTime - outW - 7)) + 'px'
      }
    } else {
      const rightHint = track.querySelector('.p-bar-tag')
      if (rightHint) rightHint.style.visibility = ''
      // Clamp inner label strictly inside the visible intersection of bar and timewrap
      const visLeft = Math.max(barRect.left + 2, twRect.left + 4)
      const visRight = Math.min(barRect.right - 2, twRect.right - 4)
      const visW = Math.max(0, visRight - visLeft)
      if (visW > 0) {
        const shift = Math.max(0, Math.round(visLeft - barRect.left))
        // Ensure shift never pushes content outside the bar's own right wall
        const maxShift = Math.max(0, Math.floor(barRect.width - 16))
        const safeShift = Math.min(shift, maxShift)
        inner.style.marginLeft = safeShift + 'px'
        inner.style.maxWidth = Math.max(0, Math.floor(barRect.width - safeShift - 2)) + 'px'
      }
    }
  }
}

export function setScrollLeftProgrammatic(tw, rawTarget) {
  if (!tw) return
  const maxScroll = Math.max(0, tw.scrollWidth - tw.clientWidth)
  const clamped = Math.max(0, Math.min(maxScroll, Math.round(rawTarget)))
  tw.dataset.progScroll = String(clamped)
  tw.dataset.progUntil = String(Date.now() + 320)
  tw.scrollLeft = clamped
  trimTicks(tw)
  adjustBarLabels(tw)
}

export function centerTodayIn(tw) {
  if (!tw || tw.scrollWidth <= tw.clientWidth) {
    trimTicks(tw)
    adjustBarLabels(tw)
    return
  }
  const anchor = tw.querySelector('.gridline.current') || tw.querySelector('.nowtag')
  if (!anchor) return
  const twRect = tw.getBoundingClientRect()
  const aRect = anchor.getBoundingClientRect()
  if (!twRect.width) return
  const anchorCenterX = aRect.left + aRect.width / 2 - twRect.left + tw.scrollLeft
  const target = anchorCenterX - twRect.width * 0.48
  setScrollLeftProgrammatic(tw, target)
}

export function focusPlanTimeline(tw, isDraft) {
  if (!tw || tw.scrollWidth <= tw.clientWidth) {
    trimTicks(tw)
    adjustBarLabels(tw)
    return
  }
  if (isDraft) {
    setScrollLeftProgrammatic(tw, 0)
    return
  }
  const targetEl =
    tw.querySelector('.track.selected .bar') ||
    tw.querySelector('.bar.ask') ||
    tw.querySelector('.bar.live') ||
    tw.querySelector('.gridline.current') ||
    tw.querySelector('.nowtag')
  if (!targetEl) return
  const twRect = tw.getBoundingClientRect()
  const tRect = targetEl.getBoundingClientRect()
  if (!twRect.width) return
  const leftInTime = tRect.left - twRect.left + tw.scrollLeft
  setScrollLeftProgrammatic(tw, leftInTime - twRect.width * 0.22)
}

export function drawWires(rootEl, nodes) {
  const svg = rootEl?.querySelector('.wire')
  if (!svg || !Array.isArray(nodes) || nodes.length < 2) return
  const root = svg.getBoundingClientRect()
  if (!root.width || !root.height) return
  const barById = new Map()
  for (const el of rootEl.querySelectorAll('.bar[data-bar-id]')) {
    barById.set(el.dataset.barId, el)
  }
  let paths = ''
  for (const n of nodes) {
    const toEl = barById.get(n.id)
    if (!toEl) continue
    const toRect = toEl.getBoundingClientRect()
    const isMile = n.kind === 'signoff'
    for (const depId of n.dependsOn ?? []) {
      const fromEl = barById.get(depId)
      if (!fromEl) continue
      const fromRect = fromEl.getBoundingClientRect()
      const x = Math.round(fromRect.right - root.left - (fromRect.width > 20 ? 8 : 0))
      const y = Math.round(fromRect.bottom - root.top)
      const u = Math.round(toRect.left - root.left + (isMile ? 6 : Math.min(12, toRect.width / 3)))
      const v = Math.round(toRect.top - root.top + (isMile ? 4 : 0))
      const m = Math.round((y + v) / 2)
      paths += `<path d="M${x} ${y} V${m} H${u} V${v - 3} m-3 -4 3 4 3 -4" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/>`
    }
  }
  svg.innerHTML = paths
}

// Binds ResizeObserver, scroll sync, row alignment, ticks, bar labels, and wires.
// Returns a cleanup function.
export function bindTimelineGeometry(rootEl, opts = {}) {
  const tw = rootEl?.querySelector('.timewrap')
  const isPortfolio = !!rootEl?.querySelector('.chart.portfolio')
  const isDraft = !!opts.isDraft
  const nodes = opts.nodes ?? null
  let scrollSaveTimer = null
  let ro = null

  syncPortfolioRowHeights(rootEl)

  if (tw) {
    if (opts.userScrolledX) {
      setScrollLeftProgrammatic(tw, opts.scrollX || 0)
    } else if (isPortfolio) {
      centerTodayIn(tw)
    } else {
      focusPlanTimeline(tw, isDraft)
    }

    let lastCW = tw.clientWidth
    let lastSW = tw.scrollWidth

    const onScroll = () => {
      trimTicks(tw)
      adjustBarLabels(tw)
      // Ignore browser clamp-scroll caused by viewport resize or non-scrollable wide layout
      if (
        tw.scrollWidth <= tw.clientWidth ||
        tw.clientWidth !== lastCW ||
        tw.scrollWidth !== lastSW
      ) {
        lastCW = tw.clientWidth
        lastSW = tw.scrollWidth
        return
      }
      const progUntil = Number(tw.dataset.progUntil || 0)
      const progVal = Number(tw.dataset.progScroll ?? -1)
      if (Date.now() <= progUntil && tw.scrollLeft === progVal) return
      delete tw.dataset.progUntil
      const nextX = Math.round(tw.scrollLeft)
      opts.onUserScrollX?.(nextX)
      clearTimeout(scrollSaveTimer)
      scrollSaveTimer = setTimeout(() => opts.onCommitScrollX?.(nextX), 120)
    }
    tw.addEventListener('scroll', onScroll, { passive: true })

    if (typeof ResizeObserver !== 'undefined') {
      let lastW = Math.round(tw.getBoundingClientRect().width)
      let wasScrollable = tw.scrollWidth > tw.clientWidth
      ro = new ResizeObserver(() => {
        const nextW = Math.round(tw.getBoundingClientRect().width)
        if (!nextW) return
        lastCW = tw.clientWidth
        lastSW = tw.scrollWidth
        const nowScrollable = tw.scrollWidth > tw.clientWidth
        syncPortfolioRowHeights(rootEl)
        if (nodes) drawWires(rootEl, nodes)
        if (nextW !== lastW || nowScrollable !== wasScrollable) {
          lastW = nextW
          if (nowScrollable) {
            if (!opts.getUserScrolledX?.()) {
              if (isPortfolio) centerTodayIn(tw)
              else focusPlanTimeline(tw, isDraft)
            } else {
              // Clamping can occur even when both widths are scrollable.
              // Restore from the last user position on each width change.
              setScrollLeftProgrammatic(
                tw,
                opts.getSavedScrollX?.() ?? opts.scrollX ?? 0,
              )
            }
          } else {
            trimTicks(tw)
            adjustBarLabels(tw)
          }
          wasScrollable = nowScrollable
        } else {
          trimTicks(tw)
          adjustBarLabels(tw)
        }
      })
      ro.observe(tw)
      const namesEl = rootEl.querySelector('.chart .names')
      if (namesEl) ro.observe(namesEl)
    }
  }

  if (nodes) drawWires(rootEl, nodes)

  return () => {
    clearTimeout(scrollSaveTimer)
    if (ro) ro.disconnect()
  }
}

// Backward-compatible standalone timeline mount (used by isolated timeline/preview.js).
export function mountTimeline(host, initial, options = {}) {
  const root = host.shadowRoot ?? host.attachShadow({ mode: 'open' })
  root.innerHTML = `<link rel="stylesheet" href="${new URL('./timeline.css', import.meta.url).href}"><div class="standalone-wrap" style="padding:20px;font:14px/1.6 system-ui,sans-serif;color:#16292b"><main></main></div>`
  const main = root.querySelector('main')
  let plans = initial ?? []
  let activeId = plans.length === 1 ? plans[0].id : null
  let cleanup = () => {}

  function render() {
    cleanup()
    const now = options.now ? parseTime(options.now) : Date.now()
    const cur = plans.find((p) => p.id === activeId)
    if (cur) {
      main.innerHTML = `<div style="margin-bottom:14px;display:flex;align-items:center;gap:12px">
        <button type="button" data-a="back" style="border:1px solid #dfe8e7;background:#fff;padding:6px 12px;border-radius:8px;cursor:pointer">‹ 返回总览</button>
        <h2 style="margin:0">${esc(cur.name)}</h2>
      </div>
      <div class="board">${renderPlanGantt(cur, { now })}</div>`
      cleanup = bindTimelineGeometry(main, { nodes: cur.nodes })
    } else {
      main.innerHTML = `<h1 style="margin:0 0 14px">我的计划</h1>
        <div class="board">${renderPortfolioGantt(plans, { now })}</div>`
      cleanup = bindTimelineGeometry(main, {})
    }
  }

  root.addEventListener('click', (e) => {
    const el = e.target.closest('[data-a]')
    if (!el) return
    const a = el.dataset.a
    if (a === 'back') {
      activeId = null
      render()
    } else if (a === 'openPlan' && el.dataset.planId) {
      activeId = el.dataset.planId
      render()
    } else if (a.startsWith('openPlan:')) {
      activeId = a.slice(9)
      render()
    }
  })

  render()
  return {
    update(next, patch = {}) {
      plans = next ?? []
      options = { ...options, ...patch }
      if (patch.openId) activeId = patch.openId
      render()
    },
    destroy() {
      cleanup()
      root.replaceChildren()
    },
  }
}
