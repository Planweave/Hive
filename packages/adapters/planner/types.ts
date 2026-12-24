import type { Tier } from './model.ts'
import type { Packet } from './packet.ts'

export const RULE_VERSION = 'hive-v1' as const
export type RuleVersion = typeof RULE_VERSION

export const draftOrigins = ['new', 'revise', 'replan'] as const
export type DraftOrigin = (typeof draftOrigins)[number]
export type HistoricalOrigin = 'legacy_event' | 'history'

export const policies = ['结果', '指标', '交付', '时间', '探索', '反馈', '积累'] as const
export type Policy = (typeof policies)[number]

export const purposes = ['deliverable', 'material', 'check', 'none'] as const
export type ModelPurpose = (typeof purposes)[number]
export type NodePurpose = 'deliverable' | 'material' | 'check' | 'export'

export const modes = ['delivery', 'explore', 'practice', 'outcome'] as const
export type PlanMode = (typeof modes)[number]

export interface BudgetSpec {
  tokens?: number | null
  usd?: number | null
  activeMinutes?: number | null
}

export interface NormalizedBudgetSpec {
  tokens?: number
  usd?: number
  activeMinutes?: number
}

export interface MaterialRef {
  id: string
  sha256: string
}

export interface DraftMaterial {
  id?: string
  name: string
  size?: string | number
  kind?: string
  content?: string
  sha256?: string
  source?: string
  verified?: boolean
}

export interface CoreDraftMaterial {
  id?: string
  name: string
  size?: string
  kind?: string
  content?: string
  source?: string
  sha256?: string
  verified?: boolean
}

export interface PriorDecisionRef {
  nodeId?: string
  question: string
  answer: string
  scope?: 'plan'
  status: 'needs_review'
  sourcePlanId?: string
  evidenceVersion?: string
}

export interface PriorDecisionCoreRef {
  nodeId: string
  answer: string
  status: 'needs_review'
}

export interface DraftFromSummary {
  planId: string
  revision?: number
  name?: string
  goal?: string
  feedback?: string
  materials: DraftMaterial[]
  priorDecisions: PriorDecisionRef[]
  decisions: PriorDecisionCoreRef[]
  inheritedApproval: false
}

export interface DraftFromSummaryInput {
  planId: string
  revision?: number
  name?: string
  goal?: string
  feedback?: string
  materials?: DraftMaterial[]
  priorDecisions?: Array<Omit<PriorDecisionRef, 'status'> | PriorDecisionRef>
  decisions?: PriorDecisionCoreRef[]
}

export interface DraftDeliverable {
  nodeId: string
  title: string
  purpose: 'deliverable'
  kind: string
  capability: string
}

export interface DraftAuthorization {
  capabilities: string[]
  denyToolTags: string[]
  scope: string
  externalActionsAllowed: false
  requiresExplicitConfirmation: true
  allowExternalActions: false
  allowPurchase: false
}

export interface CoreDraftAuthorization {
  capabilities: string[]
  denyToolTags: string[]
  scope: string
  allowExternalActions: boolean
  allowPurchase: boolean
}

export type ValidationStatus =
  | 'valid'
  | 'repaired'
  | 'needs_clarification'
  | 'needs_revision'
  | 'unavailable'
  | 'invalid'

export type CoreValidationStatus =
  | 'valid'
  | 'repaired'
  | 'needs_repair'
  | 'needs_clarification'
  | 'needs_revision'
  | 'unavailable'
  | 'invalid'

export interface ValidationMissingItem {
  nodeId: string
  field: string
  reason: string
}

export interface StructuralSuggestion {
  action: 'add' | 'remove' | 'split'
  targetNodeId?: string
  summary: string
  reason: string
}

export interface DraftValidation {
  status: ValidationStatus
  repairCount: number
  message: string
  question?: string | null
  choices?: string[]
  missing?: ValidationMissingItem[]
  canConfirm: boolean
  suggestions?: StructuralSuggestion[]
  errorCode?: string
}

export interface CoreDraftValidation {
  status: CoreValidationStatus
  repairCount: number
  message: string
  question?: string | null
  choices?: string[]
  missing?: ValidationMissingItem[]
  canConfirm: boolean
  suggestions?: StructuralSuggestion[]
  errorCode?: string
}

export interface CallRecord {
  id: string
  kind: string
  tier: Tier
  startedAt: string
  inputHash: string
  model?: string
  session?: string | null
  usage?: Record<string, number> | null
  cost?: number | null
  finishedAt?: string
  outputHash?: string
  error?: string
}

export interface CallTrace extends CallRecord {
  model: string
  session: string | null
  usage: Record<string, number> | null
  cost: number | null
  finishedAt: string
  outputHash: string
}

export interface ReviewRequest {
  nodeId: string
  runId: string
  version: number
}

export interface ReviewResult extends ReviewRequest {
  status: 'pass' | 'correct' | 'needs_human'
  sourceNodeId: string | null
  reason: string
  instruction: string | null
  help: string | null
  evidence: Array<ReviewRequest & { sha256: string; quote: string }>
  call: CallTrace | null
}

export interface ModelCallLogEntry {
  id: string
  kind: 'plan' | 'repair' | 'judge' | 'compose' | 'review'
  phase: 'planning' | 'judgment' | 'execution' | 'review'
  draftRevision: number | null
  nodeId: string | null
  runId: string | null
  state: 'ok' | 'failed'
  error: string | null
  call: CallRecord | CallTrace
  at: string
}

export interface CallCounts {
  planningCalls: number
  repairCalls: number
  judgmentCalls: number
  reviewCalls?: number
  executionCount: number
  totalModelCalls: number
  failedCalls: number
}

export interface DraftFailureState {
  origin: DraftOrigin
  ruleVersion: RuleVersion
  sourceGoal: string
  feedback: string
  errorCode: string
  message: string
  at: string
}

export interface PlanOptions {
  autoCorrectionLimit?: number
  origin?: DraftOrigin
  ruleVersion?: string
  fromPlanId?: string
  fromRevision?: number
  fromSummary?: DraftFromSummaryInput
  materials?: DraftMaterial[]
  priorDecisions?: Array<Omit<PriorDecisionRef, 'status'>>
  budget?: BudgetSpec
  denyToolTags?: string[]
  scope?: string
  startAt?: string
  endAt?: string
  deadline?: string
  constraints?: string[]
  requestId?: string
  allowExternalActions?: boolean
  allowPurchase?: boolean
}

export interface ReviseOptions {
  autoCorrectionLimit?: number
  materials?: DraftMaterial[]
  budget?: BudgetSpec
  denyToolTags?: string[]
  scope?: string
  startAt?: string
  endAt?: string
  deadline?: string
  constraints?: string[]
  requestId?: string
  allowRedlineRelax?: boolean
  allowScopeExpansion?: boolean
  allowBudgetIncrease?: boolean
  allowExternalActions?: boolean
  allowPurchase?: boolean
}

export interface RetryValidationOptions {
  requestId?: string
  revision?: number
}

export interface ConfirmOptions {
  requestId?: string
}

export interface OpenQuestionOptions {
  expectedVersion?: number
  expectedEvidenceVersion?: string
  requestId?: string
}

export interface Approval {
  planId: string
  revision: number
  ruleVersion: RuleVersion
  origin: DraftOrigin
  approved: string
  deliverables: DraftDeliverable[]
  authorization: DraftAuthorization
  budget: NormalizedBudgetSpec
  confirmedAt: string
  requestId?: string
}

export interface Snapshot {
  runId: string
  version: number
  packet: Packet
  approvalCardId: string
  inputDigest: string
  packetHash: string
  approvalHash: string
  inputsHash: string
  feedback: string | null
  state: 'running' | 'failed' | 'ready'
  planId: string
  revision: number
  nodeId: string
  instructionHash: string
  at: string
  call: CallRecord | CallTrace
  retirement?: { stoppedRunIds: string[]; nextRunId: string; approvalCardId: string }
  artifact?: { id: string; text: string; sha256: string }
  next: string
}

export interface RecoverySnapshot {
  runId: string
  planId: string
  nodeId: string
  version: number
  state: 'running' | 'ready' | 'failed'
  callId?: string
  sha256?: string
  approvalCardId?: string
  retirement?: {
    stoppedRunIds: string[]
    nextRunId: string
    approvalCardId: string
  }
}

export interface EvidenceRecord {
  id: string
  source: string
  checkedAt?: string
  optionId?: string
  metric?: string
  value?: string | number | boolean | null
  unit?: string
  definition?: string
  summary: string
  appliesToPlan?: boolean
  verified?: boolean
}

// Wire-compatible with Progress.HardConstraint. label is the user's quote.
export interface PlanHardConstraint {
  id: string
  field: string
  operator: 'eq' | 'lte' | 'gte' | 'in' | 'not_in'
  value: string | number | boolean | (string | number | boolean)[]
  label: string
}

export interface HardConstraint {
  id: string
  label: string
  description: string
  mustSatisfy: true
  source: 'user' | 'plan'
}

export interface RecordedPreference {
  id: string
  nodeId?: string
  label: string
  statement: string
  scope: 'plan'
  source: 'user_goal' | 'user_reply' | 'user_correction'
  questionVersion?: number
  evidenceVersion?: string
  recordedAt: string
}

export interface ExcludedOptionRecord {
  optionId: string
  constraintId: string
  evidenceIds: string[]
  reason: string
}

export interface AutoResolutionRecord {
  planId: string
  nodeId: string
  questionVersion: number
  evidenceVersion: string
  recommendedOptionId?: string
  recommendation?: string
  allowCorrection: boolean
  correction?: {
    statement: string
    questionVersion: number
    evidenceVersion: string
    preferenceId: string
    at: string
    requestId?: string
  }
  recordedAt: string
  updatedAt: string
}

export interface JudgmentOption {
  id: string
  label: string
  summary?: string
  tradeoff?: string
}

export interface PriorityLens {
  id: string
  label: string
  description: string
}

export interface DecisionProfile {
  id: string
  label: string
  winnerOptionId: string
}

export interface DecisionBasis {
  summary: string
  columns: string[]
  rows: string[][]
  sources: string[]
  sourceIds?: string[]
  gap: string | null
  conflict: string | null
}

export interface DecisionOptionItem {
  id: string
  label: string
  note: string
  tradeoff?: string
  preferenceDimension?: string
  ranks?: Record<string, number>
  metrics?: Record<string, number | string | boolean | null>
  satisfies?: Record<string, boolean>
}

export interface DecisionPayload {
  questionVersion: number
  evidenceVersion: string
  prompt: string
  recommendation: string | null
  recommendedOptionId?: string
  hint: string
  scope: 'plan'
  allowFreeReply: boolean
  allowCorrection: boolean
  requireUserDecision?: boolean
  options: DecisionOptionItem[]
  profiles: DecisionProfile[]
  basis: DecisionBasis
}

export interface CoreDecisionSpec {
  questionVersion: number
  evidenceVersion: string
  prompt: string
  recommendation?: string
  recommendedOptionId?: string
  hint?: string
  scope: 'plan'
  allowFreeReply: boolean
  allowCorrection: boolean
  requireUserDecision?: boolean
  options: Array<{
    id: string
    label: string
    note: string
    preferenceDimension?: string
    ranks?: Record<string, number>
    metrics?: Record<string, number | string | boolean | null>
    satisfies?: Record<string, boolean>
  }>
  profiles: DecisionProfile[]
  basis: {
    summary: string
    columns: string[]
    rows: string[][]
    sources: string[]
    gap?: string | null
    conflict?: string | null
  }
}

export interface WithdrawalPayload {
  nodeId: string
  questionVersion: number
  originalQuestion: string
  reason: string
  evidenceVersion: string
  recommendation?: string
  recommendedOptionId?: string
  decision?: CoreDecisionSpec
  basis: DecisionBasis
  at: string
  actor: 'system'
  recordedAsUserApproval: false
  recordedAsUserPreference: false
  expandsAuthorization: false
}

export interface ReusableDependency {
  nodeId: string
  reusable: boolean
  category: 'shared_material' | 'decision_dependent' | 'option_exclusive' | 'uncertain'
  canContinueWhileWaiting: boolean
  optionExclusive?: boolean
  exclusiveForOptionId?: string | null
  exclusiveDecisionNodeId?: string | null
  requiresExplicitAuthorization?: boolean
  reason: string
  partialFactSplit?: string | null
}

export interface EvidenceBundle {
  planId: string
  nodeId: string
  evidenceVersion: string
  goal: string
  options: JudgmentOption[]
  priorities: PriorityLens[]
  hardConstraints: HardConstraint[]
  knownPreferences: RecordedPreference[]
  evidence: EvidenceRecord[]
  requireUserDecision?: boolean
  canGatherMoreEvidence?: boolean
  authorizedCapabilities?: string[]
  deadline?: string
  elapsedMinutes?: number
  nodes?: Array<{
    id: string
    title: string
    capability?: string
    dependsOn: string[]
    purpose?: NodePurpose
    reusable?: boolean
    authorized?: boolean
    withinBudget?: boolean
    preconditionsMet?: boolean
    optionExclusive?: boolean
    exclusiveForOptionId?: string | null
    exclusiveDecisionNodeId?: string | null
    optionSpecificTo?: string | null
    requiresExplicitAuthorization?: boolean
    externalCommitment?: boolean
    minutes?: number
  }>
  previousQuestion?: {
    /** Original plan-scoped facts and lenses supplied by the host, never a model summary. */
    evidence?: EvidenceRecord[]
    priorities?: PriorityLens[]
    questionVersion: number
    evidenceVersion: string
    prompt: string
    status: 'open' | 'answered' | 'withdrawn'
    answer?: {
      choiceId?: string
      label?: string
      freeReply?: string
      answeredAt: string
      evidenceVersion: string
    }
  }
}

// Source and excerpt are claims until the host checks the original bytes.
export type ResearchMaterial = Pick<EvidenceBundle, 'options' | 'priorities' | 'evidence'>

export interface PreferenceRankResult {
  priorityId: string
  priorityLabel: string
  topOptionId: string
  ranking: string[]
  reason: string
}

export interface JudgmentOutcome {
  kind:
    | 'recommend'
    | 'ask_preference'
    | 'gather_evidence'
    | 'insufficient_evidence'
    | 'withdraw_question'
  planId: string
  nodeId: string
  evidenceVersion: string
  recommendedOptionId: string | null
  recommendedLabel: string | null
  conditionalConclusion: string | null
  usedHardConstraints: string[]
  usedPreferences: string[]
  excludedOptions: ExcludedOptionRecord[]
  preferenceComparisons: PreferenceRankResult[]
  profiles: DecisionProfile[]
  recommendationDiverges: boolean
  onlyLowerRanksDiffer: boolean
  missingEvidence: string[]
  conflicts: string[]
  basis: DecisionBasis
  decision: DecisionPayload | null
  coreDecision: CoreDecisionSpec
  withdrawal: WithdrawalPayload | null
  dependencies: ReusableDependency[]
  affectedBranchNodeIds: string[]
  estimatedConclusionMinutes: number | null
  etaDisplay: string
  deadline?: string
  deadlineAtRisk: boolean
  call: CallTrace
}

export interface QuestionStateRecord {
  planId: string
  nodeId: string
  questionVersion: number
  evidenceVersion: string
  status: 'open' | 'answered' | 'withdrawn'
  decision: DecisionPayload
  answer?: {
    choiceId?: string
    label?: string
    freeReply?: string
    scope: 'plan'
    questionVersion: number
    evidenceVersion: string
    answeredAt: string
    requestId?: string
  }
  withdrawal?: WithdrawalPayload
  correction?: {
    statement: string
    questionVersion: number
    evidenceVersion: string
    preferenceId: string
    at: string
    requestId?: string
  }
  winner: 'none' | 'user_answer' | 'system_withdrawal'
  lateEventNotice?: string
  conclusionStarted: boolean
  conclusionRunId?: string
  reusedMaterialNodeIds?: string[]
  updatedAt: string
}

export interface QuestionHistoryEntry {
  id: number
  nodeId: string
  questionVersion: number
  event:
    | 'opened'
    | 'updated'
    | 'answered'
    | 'auto_resolved'
    | 'system_withdrawn'
    | 'late_withdrawal_ignored'
    | 'late_answer_rejected'
    | 'conclusion_started'
    | 'user_correction'
  body: Record<string, unknown>
  at: string
}

export interface ReconciliationEventEntry {
  revision: number
  eventId: string
  type: 'dispatch' | 'reconcile' | 'verify'
  nodeId: string
  runId: string
  version: number
  ok?: boolean
  reason?: string
  sha256?: string
}

export interface RecoveryVersionStep {
  revision: number
  eventId: string
  actor: 'system' | 'user'
  command: 'verify' | 'correctBranch'
  nodeId: string
  fromVersion: number
  toVersion: number
  fromApprovalCardId: string
  toApprovalCardId: string
  sourceNodeId: string
  affectedNodeIds: string[]
}

export interface ReconciliationProof {
  versionSteps?: RecoveryVersionStep[]
  planId: string
  eventId: string
  runId: string
  version: number
  callId: string
  sha256: string
  verifyEventId: string
  ok: false
  dispatchRevision: number
  reconcileRevision: number
  verifyRevision: number
  successorRunId: string
  successorVersion: number
  successorDispatchRevision: number
  reason: string
  verifyReason: string
  events: ReconciliationEventEntry[]
}
