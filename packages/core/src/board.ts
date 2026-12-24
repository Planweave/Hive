import type { EventStore, StoredEvent } from './store.js'
import {
  type Actor,
  type Ask,
  type Blocker,
  type Delivery,
  type Packet,
  type PacketInput,
  type AskInput,
  type Decision,
  type Preference,
  type Evidence,
  type Halt,
  type Item,
  type ItemKind,
  LADDERS,
  type Plan,
  type PlanKind,
  type PlanningField,
  RuleError,
  type Step,
} from './types.js'

/** 这些步骤不需要另附依据：开工只是状态，签收本身就是用户的行为。 */
const NO_EVIDENCE: Step[] = ['running', 'signedOff']

/**
 * 看板的全部规则。命令先校验，通过后写一条事件，状态只在 apply 里改，
 * 所以用同一份日志重建出来的看板一定相同。这里不调用任何模型。
 */
export class Board {
  protected plans = new Map<string, Plan>()
  protected items = new Map<string, Item>()
  protected asks = new Map<string, Ask>()
  protected decisionList: Decision[] = []
  protected prefs = new Map<string, Preference>()
  protected packets = new Map<string, Packet>()
  protected acks = new Map<string, Map<string, { version: number; state: 'read' | 'working' }>>()

  constructor(
    protected store: EventStore,
    protected now: () => number = Date.now,
  ) {
    for (const e of store.all()) this.apply(e)
  }

  // ---- 读 ----
  plan(id: string): Plan {
    return structuredClone(this.mustPlan(id))
  }
  item(id: string): Item {
    return structuredClone(this.mustItem(id))
  }
  ladder(kind: ItemKind): Step[] {
    return [...LADDERS[kind]]
  }

  // ---- 计划 ----
  createPlan(actor: Actor, input: { name: string; kind: PlanKind }): string {
    this.only(actor, ['user'], '只有用户能新建计划')
    return this.emit('plan.created', actor, input).id
  }
  setPlanning(actor: Actor, planId: string, field: PlanningField, text: string): void {
    this.mustPlan(planId)
    this.only(actor, ['user', 'chief'], '执行者不能改规划')
    this.emit(actor.role === 'user' ? 'plan.planning.set' : 'plan.planning.drafted', actor, { planId, field, text })
  }
  confirmPlanning(actor: Actor, planId: string, field: PlanningField): void {
    this.only(actor, ['user'], '规划要由用户确认')
    if (this.mustPlan(planId).drafts[field] === undefined) throw new RuleError('no_draft', '没有待确认的草稿')
    this.emit('plan.planning.confirmed', actor, { planId, field })
  }
  recordMetric(actor: Actor, planId: string, m: { name: string; value: number; source: string }): void {
    this.mustPlan(planId)
    if (!m.source.trim()) throw new RuleError('metric_source', '效果数字必须写明来源')
    this.emit('plan.metric.recorded', actor, { planId, ...m })
  }

  // ---- 事项和证据阶梯 ----
  addItem(actor: Actor, planId: string, input: { title: string; kind: ItemKind }): string {
    this.mustPlan(planId)
    this.only(actor, ['user', 'chief'], '执行者不能新增事项')
    return this.emit('item.added', actor, { planId, ...input, confirmed: actor.role === 'user' }).id
  }
  confirmItem(actor: Actor, itemId: string): void {
    this.only(actor, ['user'], '事项要由用户确认')
    this.mustItem(itemId)
    this.emit('item.confirmed', actor, { itemId })
  }
  advance(actor: Actor, itemId: string, to: Step, evidence?: Evidence): void {
    const item = this.mustItem(itemId)
    this.only(actor, ['user', 'chief'], '执行者不能自己改看板状态，只能交回结果')
    if (!item.confirmed) throw new RuleError('unconfirmed', '事项还没经用户确认')
    if (item.halt) throw new RuleError('halted', '事项停住了，先恢复再推进')
    const ladder = LADDERS[item.kind]
    if (ladder[ladder.indexOf(item.step) + 1] !== to) throw new RuleError('skip', `不能跳步：当前是 ${item.step}`)
    if (to === 'signedOff' && actor.role !== 'user') throw new RuleError('signoff', '签收只能由用户完成')
    if (!NO_EVIDENCE.includes(to)) {
      if (!evidence?.ref.trim() || !evidence.by.trim()) throw new RuleError('no_evidence', '这一步必须附依据')
      if (to === 'verified' && evidence.by === item.evidence.selfTested?.by)
        throw new RuleError('not_independent', '独立复验不能由自测的同一个执行者完成')
    }
    this.beforeAdvance(item, to)
    this.emit('item.advanced', actor, { itemId, to, ...(evidence ? { evidence } : {}) })
  }
  halt(actor: Actor, itemId: string, halt: Halt): void {
    this.mustItem(itemId)
    this.only(actor, ['user', 'chief'], '执行者不能改看板状态')
    if (!halt.reason.trim() || !halt.resume.trim()) throw new RuleError('halt_reason', '必须写明原因和恢复条件')
    this.emit('item.halted', actor, { itemId, halt })
  }
  resume(actor: Actor, itemId: string): void {
    if (!this.mustItem(itemId).halt) throw new RuleError('not_halted', '事项没有停住')
    this.only(actor, ['user', 'chief'], '执行者不能改看板状态')
    this.emit('item.resumed', actor, { itemId })
  }

  // ---- 判断请求 ----
  /** 需要用户判断的事。退回补充中的不在这里。 */
  needsYou(): Ask[] {
    return structuredClone([...this.asks.values()].filter((a) => a.status === 'open'))
  }
  raiseAsk(actor: Actor, input: AskInput): { askId?: string; decisionId?: string; status: 'open' | 'merged' | 'auto' } {
    this.only(actor, ['chief'], '只有主理人能向用户提问')
    this.mustItem(input.itemId)
    const missing: string[] = []
    if (!input.category.trim() || !input.object.trim()) missing.push('类别和对象标签')
    if (!input.question.trim()) missing.push('问题')
    if (input.materials.filter((m) => m.trim()).length === 0) missing.push('可以打开的材料')
    if (new Set(input.options).size < 2) missing.push('至少两个选项')
    const rec = input.recommendation
    if (rec !== 'none' && (!input.options.includes(rec.option) || !rec.reason.trim()))
      missing.push('建议（必须是选项之一并写理由，没把握就明确写暂无建议）')
    if (!input.impact.trim()) missing.push('不回答的影响')
    if (missing.length) throw new RuleError('ask_incomplete', `判断请求不完整，缺：${missing.join('、')}`)

    const pref = [...this.prefs.values()].find(
      (p) =>
        p.status === 'active' &&
        p.category === input.category &&
        (p.object === undefined || p.object === input.object) &&
        input.options.includes(p.choice),
    )
    if (pref) {
      const { id } = this.emit('decision.recorded', actor, {
        itemId: input.itemId,
        category: input.category,
        object: input.object,
        choice: pref.choice,
        by: 'preference',
        preferenceId: pref.id,
      })
      return { decisionId: id, status: 'auto' }
    }
    const same = [...this.asks.values()].find(
      (a) =>
        a.status !== 'answered' &&
        a.itemId === input.itemId &&
        a.category === input.category &&
        a.object === input.object,
    )
    if (same) {
      this.emit('ask.merged', actor, { askId: same.id, input })
      return { askId: same.id, status: 'merged' }
    }
    return { askId: this.emit('ask.raised', actor, { input }).id, status: 'open' }
  }
  /** 用户反问或说看不到材料：退回给主理人补充，不算答复。 */
  returnAsk(actor: Actor, askId: string, note: string): void {
    this.only(actor, ['user'], '只有用户能退回判断请求')
    this.mustOpenAsk(askId)
    this.emit('ask.returned', actor, { askId, note })
  }
  answerAsk(actor: Actor, askId: string, answer: { choice: string; scope: 'once' | 'always' }): string {
    this.only(actor, ['user'], '只有用户能答复判断请求')
    const ask = this.mustOpenAsk(askId)
    if (!ask.options.includes(answer.choice)) throw new RuleError('bad_choice', '答复不在选项里')
    const { id } = this.emit('decision.recorded', actor, {
      itemId: ask.itemId,
      category: ask.category,
      object: ask.object,
      choice: answer.choice,
      by: 'user',
      askId,
    })
    if (answer.scope === 'always')
      this.emit('preference.created', actor, {
        category: ask.category,
        object: ask.object,
        choice: answer.choice,
        status: 'active',
        source: 'user',
        askId,
      })
    return id
  }

  // ---- 决定 ----
  decisions(itemId: string): Decision[] {
    return structuredClone(this.decisionList.filter((d) => d.itemId === itemId))
  }
  /** 用户不经提问直接改主意。同一事项同一类别和对象的旧决定会被替代。 */
  recordDecision(actor: Actor, itemId: string, d: { category: string; object: string; choice: string }): string {
    this.only(actor, ['user'], '只有用户能做决定')
    this.mustItem(itemId)
    return this.emit('decision.recorded', actor, { itemId, ...d, by: 'user' }).id
  }
  /** 主理人指出某条决定体现在交付的哪里。程序只检查有没有，不判断对不对。 */
  coverDecision(actor: Actor, decisionId: string, evidence: Evidence): void {
    this.only(actor, ['user', 'chief'], '执行者不能自己声明决定已体现')
    const d = this.decisionList.find((x) => x.id === decisionId)
    if (!d) throw new RuleError('not_found', `没有这条决定：${decisionId}`)
    if (d.status !== 'active') throw new RuleError('superseded', '这条决定已被替代')
    if (!evidence.ref.trim() || !evidence.by.trim()) throw new RuleError('no_evidence', '必须附依据')
    this.emit('decision.covered', actor, { decisionId, evidence })
  }

  // ---- 任务包和送达 ----
  /** 发出或更新任务包。范围一变就是新版本，执行者要重新确认。 */
  issuePacket(actor: Actor, itemId: string, input: PacketInput): number {
    this.only(actor, ['chief'], '任务包由主理人发出')
    this.mustItem(itemId)
    if (!input.goal.trim() || !input.scope.trim() || !input.acceptance.trim())
      throw new RuleError('packet_incomplete', '任务包必须写明目标、范围和验收标准')
    const version = (this.packets.get(itemId)?.version ?? 0) + 1
    const decisions = this.decisionList
      .filter((d) => d.itemId === itemId && d.status === 'active')
      .map((d) => `${d.object}=${d.choice}`)
    this.emit('packet.issued', actor, { itemId, packet: { ...input, version, decisions } })
    return version
  }
  /** 执行者确认自己读到或正在按哪个版本工作。 */
  ackPacket(actor: Actor, itemId: string, ack: { version: number; state: 'read' | 'working' }): void {
    this.only(actor, ['worker'], '确认任务包的是执行者')
    const latest = this.packets.get(itemId)?.version ?? 0
    if (!Number.isInteger(ack.version) || ack.version < 1 || ack.version > latest)
      throw new RuleError('bad_version', `没有这个版本的任务包：${ack.version}`)
    this.emit('packet.acked', actor, { itemId, worker: actor.id, ...ack })
  }
  delivery(itemId: string): Delivery {
    this.mustItem(itemId)
    const latest = this.packets.get(itemId)
    const runs = [...(this.acks.get(itemId) ?? [])].map(([worker, a]) => ({
      worker,
      ...a,
      stale: a.version < (latest?.version ?? 0),
    }))
    return structuredClone(latest ? { latest, runs } : { runs })
  }
  /** 因为同一个原因在等待的事项合并成一条。搁置和放弃不算。 */
  blockers(): Blocker[] {
    const groups = new Map<string, Blocker>()
    for (const i of this.items.values()) {
      if (i.halt?.type !== 'waiting') continue
      const key = `${i.halt.reason}\u0000${i.halt.resume}`
      const g = groups.get(key) ?? { reason: i.halt.reason, resume: i.halt.resume, itemIds: [] }
      g.itemIds.push(i.id)
      groups.set(key, g)
    }
    return [...groups.values()]
  }

  // ---- 偏好 ----
  preferences(): Preference[] {
    return structuredClone([...this.prefs.values()])
  }
  proposePreference(actor: Actor, p: { category: string; object?: string; choice: string }): string {
    this.only(actor, ['chief'], '提议偏好的是主理人；用户直接在答复时选“以后都这样”')
    return this.emit('preference.created', actor, { ...p, status: 'proposed', source: 'chief' }).id
  }
  confirmPreference(actor: Actor, id: string): void {
    this.only(actor, ['user'], '偏好要由用户确认才生效')
    this.mustPref(id)
    this.emit('preference.status', actor, { id, status: 'active' })
  }
  disablePreference(actor: Actor, id: string): void {
    this.only(actor, ['user'], '只有用户能停用偏好')
    this.mustPref(id)
    this.emit('preference.status', actor, { id, status: 'disabled' })
  }

  // ---- 内部 ----
  /** 从签收这一步起，事项的每条有效决定都必须已有交付依据。 */
  protected beforeAdvance(item: Item, to: Step): void {
    const ladder = LADDERS[item.kind]
    if (ladder.indexOf(to) < ladder.indexOf('signedOff')) return
    const open = this.decisionList.filter((d) => d.itemId === item.id && d.status === 'active' && !d.coverage)
    if (open.length)
      throw new RuleError(
        'decisions_uncovered',
        `还有决定没有体现在交付里：${open.map((d) => `${d.object}=${d.choice}`).join('、')}`,
      )
  }
  protected mustOpenAsk(id: string): Ask {
    const a = this.asks.get(id)
    if (!a) throw new RuleError('not_found', `没有这条判断请求：${id}`)
    if (a.status !== 'open') throw new RuleError('ask_not_open', '这条判断请求不在等待答复')
    return a
  }
  protected mustPref(id: string): Preference {
    const p = this.prefs.get(id)
    if (!p) throw new RuleError('not_found', `没有这条偏好：${id}`)
    return p
  }

  protected only(actor: Actor, roles: Actor['role'][], message: string): void {
    if (!roles.includes(actor.role)) throw new RuleError('forbidden', message)
  }
  protected mustPlan(id: string): Plan {
    const p = this.plans.get(id)
    if (!p) throw new RuleError('not_found', `没有这个计划：${id}`)
    return p
  }
  protected mustItem(id: string): Item {
    const i = this.items.get(id)
    if (!i) throw new RuleError('not_found', `没有这个事项：${id}`)
    return i
  }
  protected emit(type: string, actor: Actor, data: object): { id: string } {
    const e = this.store.append({
      type,
      at: this.now(),
      actor: `${actor.role}:${actor.id}`,
      data: data as Record<string, unknown>,
    })
    this.apply(e)
    return { id: `${type.split('.')[0]}-${e.seq}` }
  }

  protected apply(e: StoredEvent): void {
    // 事件只由本类在校验通过后写入，所以这里按写入时的形状读取，不再逐字段校验。
    // biome-ignore lint/suspicious/noExplicitAny: 见上
    const d = e.data as any
    const id = `${e.type.split('.')[0]}-${e.seq}`
    switch (e.type) {
      case 'plan.created':
        this.plans.set(id, { id, name: d.name, kind: d.kind, drafts: {}, metrics: {} })
        break
      case 'plan.planning.set':
        this.mustPlan(d.planId)[d.field as PlanningField] = d.text
        break
      case 'plan.planning.drafted':
        this.mustPlan(d.planId).drafts[d.field as PlanningField] = d.text
        break
      case 'plan.planning.confirmed': {
        const p = this.mustPlan(d.planId)
        const field = d.field as PlanningField
        const text = p.drafts[field]
        if (text !== undefined) p[field] = text
        delete p.drafts[field]
        break
      }
      case 'plan.metric.recorded':
        this.mustPlan(d.planId).metrics[d.name] = { value: d.value, source: d.source, at: e.at }
        break
      case 'item.added':
        this.items.set(id, {
          id,
          planId: d.planId,
          title: d.title,
          kind: d.kind,
          confirmed: d.confirmed,
          step: 'planned',
          evidence: {},
        })
        break
      case 'item.confirmed':
        this.mustItem(d.itemId).confirmed = true
        break
      case 'item.advanced': {
        const i = this.mustItem(d.itemId)
        i.step = d.to
        if (d.evidence) i.evidence[d.to as Step] = d.evidence
        break
      }
      case 'item.halted':
        this.mustItem(d.itemId).halt = d.halt
        break
      case 'item.resumed':
        delete this.mustItem(d.itemId).halt
        break
      case 'ask.raised':
        this.asks.set(id, { id, ...d.input, status: 'open', count: 1 })
        break
      case 'ask.merged': {
        const a = this.asks.get(d.askId)
        if (a) {
          const next: Ask = { ...a, ...d.input, status: 'open', count: a.count + 1 }
          delete next.returnNote
          this.asks.set(a.id, next)
        }
        break
      }
      case 'ask.returned': {
        const a = this.asks.get(d.askId)
        if (a) Object.assign(a, { status: 'returned', returnNote: d.note })
        break
      }
      case 'decision.recorded': {
        for (const old of this.decisionList)
          if (old.status === 'active' && old.itemId === d.itemId && old.category === d.category && old.object === d.object)
            Object.assign(old, { status: 'superseded', supersededBy: id })
        this.decisionList.push({ id, ...d, status: 'active' })
        const a = d.askId ? this.asks.get(d.askId) : undefined
        if (a) a.status = 'answered'
        break
      }
      case 'decision.covered': {
        const dec = this.decisionList.find((x) => x.id === d.decisionId)
        if (dec) dec.coverage = d.evidence
        break
      }
      case 'preference.created':
        this.prefs.set(id, { id, ...d })
        break
      case 'preference.status': {
        const p = this.prefs.get(d.id)
        if (p) p.status = d.status
        break
      }
      case 'packet.issued':
        this.packets.set(d.itemId, d.packet)
        break
      case 'packet.acked': {
        const m = this.acks.get(d.itemId) ?? new Map()
        m.set(d.worker, { version: d.version, state: d.state })
        this.acks.set(d.itemId, m)
        break
      }
      default:
        this.applyMore(e, id)
    }
  }
  /** 其余事件类型由后续模块处理。 */
  protected applyMore(_e: StoredEvent, _id: string): void {}
}
