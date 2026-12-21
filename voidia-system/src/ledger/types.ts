/** K1 任务账本：对外类型。 */

export type TaskId = string & { readonly __brand: 'TaskId' }

export type Actor =
  | { kind: 'owner' }
  | { kind: 'model'; sessionId: string }
  | { kind: 'system'; component: 'verifier' | 'budget' | 'stop' | 'recovery' | 'authority' | 'relay' | 'undo' }

export type TaskPhase =
  | 'draft'
  | 'active'
  | 'paused'
  | 'blocked'
  | 'verifying'
  | 'done'
  | 'cancelled'
  | 'stopped-by-owner'

export type CheckSpec =
  | { kind: 'file-exists'; path: string }
  | { kind: 'file-sha256'; path: string; sha256: string }

export type AcceptanceSpec =
  | { kind: 'owner-confirm' }
  | { kind: 'checks'; checks: CheckSpec[] }

export interface Budget {
  maxCostUsd?: number
  maxRounds?: number
  maxMs?: number
}

export interface Usage {
  costUsd: number
  rounds: number
  ms: number
}

export interface TaskRef {
  id: TaskId
  revision: number
}

export const HONEST_STOP_CODES = [
  'INSUFFICIENT_EVIDENCE',
  'SOURCE_UNREACHABLE',
  'PERMISSION_DENIED',
  'CONFLICTING_PREMISE',
] as const

export type HonestStopCode = (typeof HONEST_STOP_CODES)[number]

/**
 * Wave 3B：30 秒核心假设/盲区审查面。
 * 随 `task.done-claimed` 写入哈希链事件并投影至 `tasks.review_json`，供 `/accept` 与桌面端快速核验。
 */
export interface TaskReviewBrief {
  /** 结论依赖的关键假设或口径选择。 */
  assumptions: string[]
  /** 未验证盲区、缺失一手来源或未覆盖范围。 */
  blindSpots: string[]
  /** 最可能出错的边界条件或敏感阈值。 */
  riskBoundary?: string
  /** 多方案或边界口径取舍依据。 */
  tradeoffs?: string
  /** 独立复核方法与口径（未做独立复核应明写 "none"）。 */
  verification?: string
}

export interface TaskBlockedReason {
  code: string
  message: string
  by?: string
  /** 诚实停工时缺失的一手证据或被拒权来源清单。 */
  missingEvidence?: string[]
  /** 停工前已通过一手工具核实的事实摘要。 */
  verifiedFacts?: string[]
}

export interface TaskSnapshot extends TaskRef {
  title: string
  objective: string
  phase: TaskPhase
  /**
   * 仅 phase==='blocked' 时存在。
   *
   * `by` 是**造成阻塞的 actor 类别**，由 `fold.ts` 从事件 actor 写入（不是 payload 字段）——
   * 它决定谁能解除：model 只能 unblock 自己造成的阻塞（AGENTS.md「预算」条）。
   * 声明里漏掉它会让所有消费方看不到这个事实，只能各自再断言一次。
   */
  blockedReason?: TaskBlockedReason
  /** 最近一次 `claimDone` 提交的 30 秒审查面（驳回返工后清空，避免过时审查面残留）。 */
  review?: TaskReviewBrief
  /** 最近一次验收未通过的原因。 */
  lastRejection?: string
  acceptance: AcceptanceSpec
  budget: Budget
  usage: Usage
  resume: { lastCompletedStep: number | null; next: string | null; open: string[] }
  createdAt: number
  updatedAt: number
}

export type StepStatus = 'started' | 'succeeded' | 'failed' | 'unknown'

export interface StepRecord {
  taskId: TaskId
  stepNo: number
  name: string
  idempotent: boolean
  status: StepStatus
  toolCallRef?: string
  outputRef?: string
}

export const RESEARCH_STAGES = ['raw', 'script', 'check', 'chart', 'report', 'other'] as const
export type ResearchStage = (typeof RESEARCH_STAGES)[number]
export type ReproParamValue = string | number | boolean | null

export interface ReproCapsule {
  command?: string
  codeSha256?: string
  inputSha256s?: Record<string, string>
  envFingerprint?: string
  seed?: string | number
  tolerance?: number | string
  /** M5-3：科研产物阶段（默认不声明则仅作为普通 artifact）。 */
  stage?: ResearchStage
  /** 脚本路径（absolute 或相对 workspaceRoot）；用于 code 节点的脚本变更检测。 */
  codePath?: string
  /** M5-3：可比较的参数快照（标量），参数变化会使同节点证据 stale。 */
  params?: Record<string, ReproParamValue>
  /** M5-3：独立校验产物（通常是 stage='check'）可声明独立于生成路径。 */
  independent?: boolean
}

export interface EvidenceRecord {
  taskId: TaskId
  artifactPath: string
  sha256: string
  producedBy: string
  recordedAt: number
  repro?: ReproCapsule
}

/** ledger_events 表行（导出/导入与校验用的完整形态）。 */
export interface LedgerEventRow {
  seq: number
  task_id: string
  revision: number
  kind: string
  actor: Actor
  payload: unknown
  ts: number
  prev_hash: string
  hash: string
}

export interface LedgerExportDoc {
  format: 'voidia-ledger/1' | 'prts-ledger/1'
  events: LedgerEventRow[]
}

export type VerifyChainResult =
  | { ok: true; events: number }
  | { ok: false; brokenAtSeq: number }

export type BeginStepResult =
  | { kind: 'run' }
  | { kind: 'recorded'; step: StepRecord }
  | { kind: 'unknown'; step: StepRecord }

export const RELAY_TRIGGER_KINDS = [
  'subgoal-verified',
  'branch-falsified',
  'loop-poisoned',
  'compaction-pressure',
  'owner-manual',
  'resume-recovery',
] as const

export type RelayTriggerKind = (typeof RELAY_TRIGGER_KINDS)[number]

export interface CheckpointArtifactRef {
  path: string
  sha256: string
  label?: string
}

export interface FailureTombstoneSummary {
  id: string
  branchId?: string
  angle: string
  falsificationCriterion: string
  summary: string
  recordedAt: number
}

export interface TaskCheckpoint {
  checkpointId: string
  taskId: TaskId
  epoch: number
  parentCheckpointId?: string
  trigger: RelayTriggerKind
  sourceSessionId?: string
  hardConstraints: string[]
  completedMilestones: string[]
  artifacts: CheckpointArtifactRef[]
  tombstones: FailureTombstoneSummary[]
  nextAction: string
  progressSignature: string
  createdAt: number
}

export interface SaveTaskCheckpointInput {
  checkpointId?: string
  epoch?: number
  parentCheckpointId?: string
  trigger: RelayTriggerKind
  sourceSessionId?: string
  hardConstraints: string[]
  completedMilestones: string[]
  artifacts?: CheckpointArtifactRef[]
  tombstones?: FailureTombstoneSummary[]
  passedChecks?: string[]
  nextAction: string
  /** 仅 owner 通道可设为 true 以显式修订初始 hardConstraints。 */
  allowConstraintOverride?: boolean
}

export type WorkspaceSnapshotBackend = 'shadow-git' | 'file-cas'
export type WorkspaceSnapshotKind = 'pre-write' | 'pre-promote' | 'pre-undo' | 'manual'

export interface WorkspaceSnapshotRecord {
  snapshotId: string
  taskId: TaskId
  stepNo: number | null
  backend: WorkspaceSnapshotBackend
  kind: WorkspaceSnapshotKind
  toolName: string
  ref: string
  workspaceHash: string
  affectedPaths: string[]
  createdAt: number
}

export interface IrreversibleActionRecord {
  seq: number
  taskId: TaskId
  stepNo: number
  toolName: string
  actionSummary: string
  capabilities: string[]
  recordedAt: number
}

export interface WorkspaceUndoRecord {
  undoId: string
  taskId: TaskId
  targetSnapshotId: string
  targetStepNo: number | null
  preUndoSnapshotId: string
  restoredCount: number
  deletedCount: number
  omittedCount?: number
  reason?: string
  performedAt: number
}
