export const policies = ['结果', '指标', '交付', '时间', '探索', '反馈', '积累'] as const
export type Policy = typeof policies[number]
export type Status = 'planned' | 'running' | 'waiting' | 'paused' | 'done' | 'failed'
export type Kind = 'ai' | 'tool' | 'user' | 'observation' | 'decision' | 'signoff'
export type Tier = 'cheap' | 'medium' | 'strong'
export type Actor = 'chief' | 'user' | 'system' | 'worker'
export type Origin = 'new' | 'revise' | 'replan' | 'history'
export type RuleVersion = 'hive-v1' | 'legacy-r2' | 'legacy-r3' | 'unknown'
export type TrustedLegacyRuleVersion = 'legacy-r2' | 'legacy-r3'

export interface Strategy {
  policy: Policy
  why: string
  gate: string
}

export interface HardConstraint {
  id: string
  field: string
  operator: 'eq' | 'lte' | 'gte' | 'in' | 'not_in'
  value: string | number | boolean | (string | number | boolean)[]
  label: string
}

export interface PlanPreference {
  id: string
  dimension: string
  label: string
  direction?: 'asc' | 'desc' | 'eq'
  target?: string | number | boolean
  source: 'user_initial' | 'user_decision' | 'user_correction'
  scope: 'plan'
  at?: string
  evidenceVersion?: string
  questionVersion?: number
  condition?: HardConstraint
  /** Optional decision node that recorded this preference. */
  nodeId?: string
  /** Set when a newer preference/correction supersedes this record (kept for history). */
  supersededBy?: string
  /** False once superseded by a newer preference in the same scope/node. */
  active?: boolean
}

export interface DecisionBasis {
  summary: string
  columns: string[]
  rows: string[][]
  sources: string[]
  gap?: string | null
  conflict?: string | null
}

export interface DecisionOption {
  id: string
  label: string
  note: string
  /** Optional preference dimension key this option represents (e.g. 'cost' or 'speed'). */
  preferenceDimension?: string
  metrics?: Record<string, number | string | boolean | null>
  /** Maps preference profile key (e.g. 'cost', 'speed') to numeric rank (1 = best) or score. */
  ranks?: Record<string, number>
  satisfies?: Record<string, boolean>
}

export interface DecisionSpec {
  questionVersion: number
  evidenceVersion: string
  prompt: string
  recommendation?: string
  recommendedOptionId?: string
  hint?: string
  scope: 'plan'
  allowFreeReply?: boolean
  allowCorrection?: boolean
  requireUserDecision?: boolean
  options: DecisionOption[]
  /** Candidate preference profiles evaluated over the same evidence. */
  profiles?: { id: string; label: string; winnerOptionId: string }[]
  basis: DecisionBasis
}

export interface DecisionWithdrawal {
  nodeId: string
  cardId?: string
  cardVersion?: number
  questionVersion: number
  originalQuestion: string
  reason: string
  evidenceVersion: string
  recommendation?: string
  recommendedOptionId?: string
  basis: DecisionBasis
  at: string
  actor: 'system'
}

export interface DecisionRecord {
  nodeId: string
  cardId: string
  questionVersion: number
  evidenceVersion: string
  actor: 'user' | 'system'
  outcome: 'answered' | 'auto_resolved' | 'withdrawn' | 'corrected' | 'gap_blocked'
  note?: string
  selectedOptionId?: string
  recommendedOptionId?: string
  condition?: HardConstraint
  reason?: string
  basis: DecisionBasis
  at: string
  scope: 'plan'
}

export interface DraftValidationMissing {
  nodeId?: string
  field: string
  reason: string
}

export interface DraftValidation {
  status: 'valid' | 'repaired' | 'needs_repair' | 'needs_clarification' | 'needs_revision' | 'unavailable' | 'invalid'
  repairCount: number
  message: string
  question?: string | null
  choices?: string[]
  missing?: DraftValidationMissing[]
  canConfirm: boolean
  suggestions?: unknown[]
  errorCode?: string
}

export interface DraftDeliverable {
  nodeId: string
  title: string
  purpose: 'deliverable'
  kind: Kind
  capability?: string
}

export interface MaterialRef { id: string; sha256: string }

export interface DraftMaterial {
  id?: string
  name: string
  size?: string | number
  kind?: string
  content?: string
  source?: string
  sha256?: string
  verified?: boolean
}

export interface DraftAuthorization {
  capabilities: string[]
  denyToolTags: string[]
  scope: string
  allowExternalActions?: boolean
  externalActionsAllowed?: boolean
  allowPurchase?: boolean
  requiresExplicitConfirmation?: boolean
}

export interface ConfirmationLock {
  cardId: string
  cardVersion: number
  draftId: string
  draftRevision: number
  confirmedAt: string
  deliverables: DraftDeliverable[]
  budget: Partial<Budget>
  authorization?: DraftAuthorization
  autoCorrectionLimit?: number
  scopeDigest: string
}

export interface PlanLog {
  at: string
  kind: 'draft_repaired' | 'plan_confirmed' | 'decision_auto' | 'decision_asked' | 'decision_answered' | 'decision_corrected' | 'evidence_updated' | 'system_withdrawn' | 'evidence_gap' | 'recovery_frozen'
  nodeId?: string
  message: string
  evidenceVersion?: string
  questionVersion?: number
}

export interface NodeInput extends Strategy {
  id: string
  title: string
  status?: 'planned'
  dependsOn: string[]
  kind?: Kind
  type?: string
  capability?: string
  choices?: string[]
  seconds?: number
  minutes?: number
  /** Output role, independent of the strategy and of whether this node is a leaf. */
  purpose?: 'export' | 'deliverable' | 'material' | 'check'
  executor?: 'ai' | 'script' | 'user' | 'staff'
  instruction?: string
  scopeId?: string
  modelTier?: Tier
  locks?: string[]
  toolId?: string
  denyToolTags?: string[]
  until?: string
  maxRounds?: number
  /** Whether output can be reused unchanged regardless of pending decision outcome. */
  reusable?: boolean
  /** Marks option-specific work (e.g. purchasing a report or submitting an application for one option). */
  optionExclusive?: boolean
  /** Decision option ID this option-exclusive node belongs to; unknown or mismatched option pauses execution. */
  exclusiveForOptionId?: string
  /** Optional decision node ID governing this option-exclusive node. */
  exclusiveDecisionNodeId?: string
  /** Explicit authorization required beyond preference selection. */
  requiresExplicitAuthorization?: boolean
  /** Distinguishes external outreach/write actions from purchasing commitments when explicit auth is required. */
  authorizationKind?: 'external_action' | 'purchase'
  /** Decision node explicitly requires user's personal judgment; system must never auto-withdraw. */
  requireUserDecision?: boolean
  /** Only these ordered originals may be read directly. Null is undeclared, [] explicitly grants none. */
  materialRefs?: MaterialRef[] | null
  /** Confirmed research material ancestors. Empty/absent means a normal human choice. */
  researchEvidenceNodeIds?: string[] | null
  /** Optional structured evidence-backed decision specification for Hive v1 decision nodes. */
  decision?: DecisionSpec
}

export type CorrectionAction = 'restart' | 'retry' | 'stop' | 'revise' | 'supplement'

export interface CorrectionInput {
  nodeId: string
  revision: number
  action: CorrectionAction
  correctionId?: string
  instruction?: string
  reason?: string
}
export interface CorrectionProposal {
  nodeId?: string
  instruction?: string
  needsHuman?: boolean
  help?: string
  evidence?: { nodeId: string; runId: string; version: number; sha256: string; quote: string }[]
}
export interface CorrectionPreview {
  planId: string
  nodeId: string
  action: CorrectionAction
  revision: number
  affectedNodeIds: string[]
  reusedNodeIds: string[]
  reason: string
  chainId?: string
  chainIds?: string[]
  attempt: number
  limit: number
  allowed: boolean
  blockers: string[]
  estimatedMinutes: number | null
}
/** All contributing checks behind a single, revision-locked handoff. */
export interface CorrectionIssue extends CorrectionProposal {
  nodeId: string
  failedNodeId: string
  eventId: string
  revision: number
  reason: string
}
export interface Correction {
  id: string
  chainId: string
  nodeId: string
  revision: number
  actor: 'user' | 'system'
  at: string
  reason: string
  failedNodeId?: string
  issues?: CorrectionIssue[]
  chainIds?: string[]
  instruction?: string
  help?: string
  evidence?: NonNullable<CorrectionProposal['evidence']>
  affectedNodeIds: string[]
  reusedNodeIds: string[]
  previous: { nodeId: string; version: number; instruction: string; phase: Phase; runId?: string; answer?: string }[]
  attempt: number
  limit: number
  status: 'applied' | 'needs_user' | 'stopped' | 'resolved'
  actions: CorrectionAction[]
}

export interface PlanInput {
  autoCorrectionLimit?: number
  id: string
  mode?: 'delivery' | 'outcome' | 'explore' | 'practice'
  name: string
  goal: string
  success: string
  nodes: NodeInput[]
  scopes?: { id: string; title: string }[]
  contextFiles?: string[]
  denyToolTags?: string[]
  maxWaitDays?: number
  budget?: BudgetInput
  /** Hive v1 draft & provenance fields (optional for R4/R2 legacy compatibility). */
  draftId?: string
  draftRevision?: number
  origin?: Origin
  ruleVersion?: RuleVersion
  fromPlanId?: string
  fromRevision?: number
  fromSummary?: {
    planId?: string
    revision?: number
    name?: string
    goal?: string
    feedback?: string
    materials?: DraftMaterial[]
    decisions?: { nodeId: string; answer: string; status: 'needs_review' }[]
    priorDecisions?: {
      nodeId?: string
      question?: string
      answer: string
      scope?: 'plan'
      status: 'needs_review'
      sourcePlanId?: string
      evidenceVersion?: string
    }[]
    inheritedApproval?: false
  }
  startAt?: string
  endAt?: string
  deadline?: string
  authorization?: DraftAuthorization
  deliverables?: DraftDeliverable[]
  materials?: DraftMaterial[]
  validation?: DraftValidation
  planningCalls?: number
  hardConstraints?: HardConstraint[]
  preferences?: PlanPreference[]
  /** Internal trusted flag set only by server/journal; clients cannot spoof historical provenance. */
  clientProvidedOrigin?: string
  clientProvidedRuleVersion?: string
}
export interface Tool { id: string; tags: string[] }
export interface Budget { tokens: number; usd: number; activeMinutes: number }
export type BudgetInput = {
  tokens?: number | null
  usd?: number | null
  activeMinutes?: number | null
}
export interface Artifact { path: string; sha256: string }
export interface ManifestItem extends Artifact { nodeId: string; runId: string; version: number }
export interface Assessment {
  verdict: 'unknown' | 'supported' | 'missed'
  finding: string
  basis: string
}
export interface Result {
  summary: string
  artifacts: Artifact[]
  assessment?: Assessment
}
export interface Output extends Result {
  runId: string
  version: number
  at: string
  check?: { ok: boolean; reason: string }
}
export interface Run {
  id: string
  version: number
  start: string
  end?: string
  reason?: string
}
export type Phase = 'pending' | 'ready' | 'running' | 'unresolved' | 'submitted' | 'needs_rework'
  | 'waiting_human' | 'waiting_user' | 'waiting_external' | 'done' | 'failed'

export interface Task extends Omit<NodeInput, 'status' | 'kind' | 'executor'> {
  kind: Kind
  modelTier: Tier
  scopeId: string
  instruction: string
  phase: Phase
  version: number
  rounds: number
  /** Snapshot of registered tool tags, taken from the trusted create/revision event. */
  toolTags?: string[]
  runs: Run[]
  outputs: Output[]
  current?: string
  checkpoint?: string
  checkpointVersion?: number
  approvalCardId?: string
  signedCardId?: string
  manual?: boolean
  waiting?: { since: string; reason: string; until?: string }
  feedback?: string
  answer?: string
  startedAt?: string
  endedAt?: string
  decision?: DecisionSpec
  withdrawal?: DecisionWithdrawal
  decisionRecord?: DecisionRecord
  /** Replay-only context while a real question is suspended for missing evidence. */
  suspendedQuestion?: Card
  /** Comparison requirements survive partial updates to a single unanswered question. */
  comparisonScope?: { optionIds: string[]; dimensions: string[]; ranked: string[] }
  branchId?: string
  correctionChainId?: string
  /** Explicit one-use grant after a failed or interrupted external call. */
  retryOfRunId?: string
}
export interface Change {
  nodeId: string
  instruction: string
  strategy?: Strategy
}
export interface Proposal {
  id: string
  reason: string
  changes: Change[]
  affected: string[]
  saving: string[]
  saveErrors: { nodeId: string; reason: string }[]
  inputs: string
}

export interface Card {
  clarification?: string
  id: string
  version: number
  kind: 'plan' | 'decision' | 'signoff' | 'change' | 'timeout' | 'budget' | 'failure' | 'recovery'
  nodeId?: string
  targets: string[]
  manifest?: ManifestItem[]
  runId?: string
  decision?: DecisionSpec
  withdrawal?: DecisionWithdrawal
}

export interface State extends Omit<PlanInput, 'nodes' | 'budget'> {
  budget: Partial<Budget>
  revision: number
  stage: 'draft' | 'redraft' | 'active' | 'completed' | 'signed' | 'tripped' | 'cancelled' | 'stopped'
  nodes: Task[]
  cards: Card[]
  issued: number
  /** Reused IDs must outrank receipts even if omitted in intervening drafts. */
  versionFloor?: { id: string; version: number }[]
  proposal?: Proposal
  feedback?: string
  usage: Budget
  /** Number of individually metered calls missing each metric, when any are unknown. */
  usageUnknown?: { tokens: number; usd: number }
  signed: { cardId: string; version: number; at: string; outputs: Output[]; manifest: ManifestItem[]; previewed: ManifestItem[] }[]
  updatedAt: string
  /** Hive v1 persisted state fields (only populated when Hive v1 features are used). */
  confirmation?: ConfirmationLock
  corrections?: Correction[]
  executionCount?: number
  waitMinutes?: number
  withdrawals?: DecisionWithdrawal[]
  decisionHistory?: DecisionRecord[]
  logs?: PlanLog[]
  recoveryAttestations?: {
    cardId: string
    cardVersion: number
    nodeId: string
    runId: string
    oldRunId: string
    stoppedRunIds: string[]
    evidenceDigest?: string
    at: string
  }[]
}

export interface DraftRepairPatch {
  nodeId: string
  purpose?: NodeInput['purpose']
  dependsOn?: string[]
  capability?: string
  toolId?: string
}

export interface ReconciliationEventRef {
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
  callId?: string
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
  events: ReconciliationEventRef[]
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

export interface RecoveryEvidence {
  planId: string
  nodeId: string
  version: number
  revision: number
  evidenceDigest: string
  requiredRunIds: string[]
  verifiedPrefix: {
    runId: string
    kind: 'reconciled_rework' | 'retired' | 'normal'
    reconciliation?: ReconciliationProof
  }[]
}

export interface RecoveryAudit {
  ok: boolean
  frozen: boolean
  code?: 'MISSING_REASON' | 'ORDER_INVALID' | 'SOURCE_MISMATCH' | 'MISSING_SNAPSHOT' | 'PREFIX_UNVERIFIED' | 'GAP_UNVERIFIED' | 'NOT_UNRESOLVED'
  reason?: string
  oldRunId?: string
  callId?: string
  requiredRunIds: string[]
  reconciliations: Record<string, ReconciliationProof>
  evidence?: RecoveryEvidence
}

export interface VerifiableHistoryRound {
  round: number
  revision: number
  name?: string
  goal?: string
  materials: DraftMaterial[]
  decisions: { nodeId: string; answer: string; status: 'needs_review' }[]
}

export interface VerifiableHistory {
  planId: string
  name?: string
  goal?: string
  mode?: PlanInput['mode']
  eventCount: number
  errorCode: string
  materials: DraftMaterial[]
  decisions: { nodeId: string; answer: string; status: 'needs_review' }[]
  /** Earlier graph rounds before redraft, preserved read-only for traceability and never mixed into new drafts. */
  priorRounds?: VerifiableHistoryRound[]
  canReplanCopy: boolean
  insufficientReason?: string
  rawEventsSha256: string
}

export interface IsolatedPlanView {
  id: string
  name: string
  goal: string
  stage: 'isolated'
  revision: number
  origin: 'history'
  ruleVersion: 'unknown'
  readOnly: true
  isolated: true
  needsReview: true
  isolationReason: string
  summary: string
  signed: []
  cards: []
  nodes: []
  strategies: []
  dispatchable: []
  inbox: { todos: []; observations: []; checks: []; decisions: []; signoffs: [] }
  verifiableHistory: VerifiableHistory
  progress: string
}

type Receipt = { nodeId: string; runId: string }
type Action =
  | ({ type: 'correctBranch' } & CorrectionInput)
  | {
      type: 'decide'
      cardId: string
      version: number
      approve: boolean
      previewed?: ManifestItem[]
      note?: string
      targets?: string[]
      extend?: BudgetInput
      extraRounds?: number
      /** Optional Hive v1 confirmation / decision / recovery verification fields. */
      autoCorrectionLimit?: number
      draftId?: string
      draftRevision?: number
      deliverables?: DraftDeliverable[]
      budget?: BudgetInput
      authorization?: DraftAuthorization
      questionVersion?: number
      evidenceVersion?: string
      condition?: HardConstraint
      confirmedStopped?: boolean
      oldRunId?: string
      stoppedRunIds?: string[]
      evidenceDigest?: string
    }
  | { type: 'propose'; reason: string; changes: Change[]; revision: number }
  | { type: 'withdraw'; proposalId: string }
  | { type: 'pause' | 'resume'; nodeId: string }
  | { type: 'done'; nodeId: string; version: number; note: string; artifacts?: Artifact[] }
  | {
      type: 'correctDecision'
      /** Revision of the view the user reviewed. Optional for legacy first corrections. */
      revision?: number
      nodeId: string
      questionVersion: number
      evidenceVersion: string
      note: string
      condition?: HardConstraint
    }

export type UsageCommand = {
  type: 'recordUsage'
  callId: string
  nodeId: string
  usage: Partial<Pick<Budget, 'tokens' | 'usd'>>
} & (
  | { phase: 'execution' | 'review'; runId: string }
  | { phase: 'judgment'; runId?: null }
)

export type Request =
  | { actor: 'chief'; command: { type: 'create' | 'redraft'; plan: PlanInput } }
  | { actor: 'chief'; command: { type: 'reviseDraft'; baseDraftRevision: number; plan: PlanInput } }
  | {
      actor: 'chief'
      command: {
        type: 'repairDraft'
        baseDraftRevision: number
        patches: DraftRepairPatch[]
        clarification?: { question: string; choices: string[]; missing?: DraftValidationMissing[] }
      }
    }
  | { actor: 'user'; command: Action }
  | { actor: 'chief'; command: Extract<Action, { type: 'propose' }> }
  | { actor: 'worker'; command: Receipt & (
      | { type: 'submit'; result: Result }
      | { type: 'wait'; reason: string; until?: string }
      | { type: 'fail'; reason: string }
    ) }
  | { actor: 'system'; command:
      | UsageCommand
      | { type: 'tick' | 'recover' }
      | { type: 'dispatch'; nodeId: string; revision: number }
      | (Receipt & { type: 'reconcile'; version: number; reason: string; result: Result })
      | (Receipt & { type: 'verify'; ok: boolean; reason: string; correction?: CorrectionProposal; usage?: Partial<Pick<Budget, 'tokens' | 'usd'>> })
      | (Receipt & { type: 'saveFailed'; proposalId: string; reason: string })
      | (Receipt & { type: 'save'; proposalId: string; checkpoint: string })
      | {
          type: 'updateEvidence'
          nodeId: string
          decision: DecisionSpec
          reason?: string
          /** Optional compare-and-swap preconditions captured before async evaluation. */
          expectedRevision?: number
          expectedQuestionVersion?: number
          expectedEvidenceVersion?: string
          expectedPhase?: Phase
        }
      | {
          type: 'withdrawDecision'
          cardId: string
          version: number
          questionVersion: number
          evidenceVersion: string
          reason: string
          recommendation: string
          recommendedOptionId?: string
          basis: DecisionBasis
          /** Required at runtime: verifiable convergence evidence evaluated via canWithdrawDecision. */
          decision?: DecisionSpec
          /** Optional precondition matching active card evidenceVersion before async evaluation. */
          expectedEvidenceVersion?: string
        }
    }
export type Event = Request & {
  id: string
  at: string
  requestId: string
  deviceId: string
  workspaceId: string
  planId: string
  revision: number
  tools?: Tool[]
  /** Set by the local writer, never inferred while replaying old events. */
  correctionVersion?: 1
  /** New approval digests bind any nontrivial version steps. Written only by Progress.apply. */
  recoveryProofVersion?: 1
  /** Distinguish new upload validation from journals written before node bindings existed. */
  materialScopeVersion?: 1
  /** Writer supports call-based metering. Only recordUsage is a per-call debit. */
  usageVersion?: 1
  /** Trusted host-attached execution snapshots persisted on recovery approval for deterministic replay. */
  recoverySnapshots?: RecoverySnapshot[]
}

export interface ApplyContext {
  /** Trusted execution snapshots collected by the host from the planner ledger (never from clients). */
  recoverySnapshots?: RecoverySnapshot[] | Record<string, RecoverySnapshot>
}

export interface ProgressOptions {
  workspaceId: string
  deviceId: string
  tools?: Tool[]
  now?: () => string
  /** Optional trusted host provider supplying execution snapshots on recovery approval. */
  recoverySnapshots?: (planId: string, nodeId: string) => RecoverySnapshot[] | Record<string, RecoverySnapshot> | undefined
  /** When true (host mode), recovery approvals must supply trusted snapshots and cannot omit them. */
  requireRecoverySnapshots?: boolean
}

export interface ReplayOptions {
  /** Trusted historical rule version used strictly for offline replay/inspection of unversioned archives. */
  trustedRuleVersion?: TrustedLegacyRuleVersion
}
