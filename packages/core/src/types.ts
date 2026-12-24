export type Role = 'user' | 'chief' | 'worker'
export interface Actor {
  role: Role
  id: string
}

export type PlanKind = 'project' | 'ongoing'
export type PlanningField = 'direction' | 'longTerm' | 'shortTerm' | 'rhythm'
export interface Metric {
  value: number
  source: string
  at: number
}
export interface Plan {
  id: string
  name: string
  kind: PlanKind
  direction?: string
  longTerm?: string
  shortTerm?: string
  rhythm?: string
  /** 主理人起草、还没经用户确认的规划文字。 */
  drafts: Partial<Record<PlanningField, string>>
  metrics: Record<string, Metric>
}

export type ItemKind = 'code' | 'research' | 'content'
export type Step =
  | 'planned'
  | 'running'
  | 'selfTested'
  | 'verified'
  | 'signedOff'
  | 'merged'
  | 'backedUp'
  | 'deployed'
  | 'published'
  | 'reviewed'

const COMMON: Step[] = ['planned', 'running', 'selfTested', 'verified', 'signedOff']
export const LADDERS: Record<ItemKind, Step[]> = {
  code: [...COMMON, 'merged', 'backedUp', 'deployed'],
  research: COMMON,
  content: [...COMMON, 'published', 'reviewed'],
}

export interface Evidence {
  /** 可以打开的依据：文件、链接、提交号。 */
  ref: string
  /** 谁产出的依据。 */
  by: string
  note?: string
}
export type HaltType = 'waiting' | 'shelved' | 'abandoned'
export interface Halt {
  type: HaltType
  reason: string
  resume: string
}
export interface Item {
  id: string
  planId: string
  title: string
  kind: ItemKind
  /** 主理人新增的事项要用户确认后才算数。 */
  confirmed: boolean
  step: Step
  evidence: Partial<Record<Step, Evidence>>
  halt?: Halt
}

export class RuleError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

export type Recommendation = { option: string; reason: string } | 'none'
export interface AskInput {
  itemId: string
  /** 主理人标注的类别和对象。偏好匹配和重复合并只看这两个标签，不做语义判断。 */
  category: string
  object: string
  question: string
  materials: string[]
  options: string[]
  recommendation: Recommendation
  /** 不回答的影响：哪些事会停住。 */
  impact: string
}
export interface Ask extends AskInput {
  id: string
  status: 'open' | 'returned' | 'answered'
  /** 同一件事被问了几次。 */
  count: number
  returnNote?: string
}
export interface Decision {
  id: string
  itemId: string
  category: string
  object: string
  choice: string
  by: 'user' | 'preference'
  askId?: string
  preferenceId?: string
  status: 'active' | 'superseded'
  supersededBy?: string
  /** 这条决定体现在交付里的依据。结项前每条有效决定都要有。 */
  coverage?: Evidence
}
export interface Preference {
  id: string
  category: string
  /** 不写对象表示对这个类别的所有对象都适用。 */
  object?: string
  choice: string
  status: 'proposed' | 'active' | 'disabled'
  source: 'user' | 'chief'
  askId?: string
}

export interface PacketInput {
  goal: string
  scope: string
  acceptance: string
}
/** 派给执行者的任务包。只含这件事需要的内容，不含对话记录。 */
export interface Packet extends PacketInput {
  version: number
  /** 发出时有效的决定，写成“对象=选择”。 */
  decisions: string[]
}
export interface Delivery {
  latest?: Packet
  runs: { worker: string; version: number; state: 'read' | 'working'; stale: boolean }[]
}
export interface Blocker {
  reason: string
  resume: string
  itemIds: string[]
}
