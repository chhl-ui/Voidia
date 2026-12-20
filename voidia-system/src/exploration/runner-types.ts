/**
 * Stage E1 · ExplorationRunner 公开契约类型与内部活分支状态（纯类型叶子模块）。
 */
import type { Authority } from '../authority/index.ts'
import type { CostArbiter } from '../cost/index.ts'
import type { Ledger, TaskId, TaskPhase } from '../ledger/index.ts'
import type { LocalGpuMutex } from '../runtime/execution/gpu-mutex.ts'
import type { SuspectEvent } from '../runtime/execution/tool-loop-guard.ts'
import type { WorkerAgentHandle } from '../runtime/workers/worker-agent.ts'
import type { WorkerRouteResolver } from '../runtime/workers/worker-routing.ts'
import type { ExplorationPolicyConfig } from '../skills/policy-bundle.ts'
import type { BackgroundActionCard, BackgroundUnauthorizedEvent } from './background-types.ts'
import type { ExplorationBlackboard } from './blackboard.ts'
import type { ExplorationStore } from './store.ts'
import type {
  BoardEntry,
  BoardEntryKind,
  BranchSpec,
  BranchStatus,
  ExplorationBranch,
  ExplorationBudgetEnvelope,
  ExplorationPhase,
  ExplorationRole,
  ExplorationRun,
  RunProgressEvent,
  SourceTrust,
} from './types.ts'
import type {
  captureWorktreeDiff,
  cleanupBranchWorktree,
  createBranchWorktree,
  detectGitRepoRoot,
  WorktreeDiffSnapshot,
} from './worktree.ts'

export interface StartExplorationRunInput {
  taskId: TaskId
  parentSessionId: string
  goal: string
  phase?: 'scout' | 'deep'
  strategy?: 'funnel' | 'race'
  branches: readonly BranchSpec[]
  budget?: Partial<ExplorationBudgetEnvelope>
  runId?: string
  /** 开启时要求每条分支 falsificationCriterion 非占位符且有效长度 >= 4。 */
  strictFalsification?: boolean
}

export interface ExplorationArtifactManifestItem {
  path: string
  sizeBytes: number
  modifiedAtMs: number
  branchId: string
  branchRole: ExplorationRole
  branchStatus: BranchStatus
  angle: string
  boardEntryId: string
  boardKind: BoardEntryKind
  boardTitle: string
  sourceTrust: SourceTrust
  provenance: 'model-board-evidence' | 'runner-terminal-handoff' | 'runner-workdir-scan'
  verification: 'unverified'
}

export interface ExplorationFinishContract {
  taskId: TaskId
  taskPhase: TaskPhase | 'unknown'
  registeredEvidenceCount: number
  registeredEvidencePaths: string[]
  requiredOrder: string[]
  warning: string
}

export interface ExplorationBranchExecutionEvidence {
  branchId: string
  status: BranchStatus
  executionMs: number
}

/**
 * 整合阶段预算感知决策输入：run 级墙钟态势 + 分支实测执行成本。
 *
 * `recomputeCostFloorMs` 是终态分支实测 executionMs 的最大值——它是对「父会话亲自全量
 * 重算同级重数值工作」成本下限的实证锚点（分支已经付过这笔钱，重算至少要再付同级耗时），
 * 不是精确预测。无实测数据时缺省不存在。
 */
export interface ExplorationBudgetOutlook {
  runElapsedMs: number
  runRemainingWallMs: number
  branchExecutionEvidence: ExplorationBranchExecutionEvidence[]
  recomputeCostFloorMs?: number
  decisionLine: string
}

export interface ExplorationIntegrationGuide {
  state: 'partial-active' | 'ready-to-integrate' | 'no-board-output'
  summary: string
  activeBranchIds: string[]
  suspendedBranchIds: string[]
  terminalBranchIds: string[]
  prunableBranchIds: string[]
  doNotPruneBranchIds: string[]
  prunePolicy: string
  artifactManifest: ExplorationArtifactManifestItem[]
  finishContract: ExplorationFinishContract
  budgetOutlook: ExplorationBudgetOutlook
  recommendedNextActions: string[]
}

export interface RunStatusSnapshot {
  /** 父会话整合入口：产物清单、分支处置边界与任务收尾契约。 */
  integration: ExplorationIntegrationGuide
  run: ExplorationRun
  branches: ExplorationBranch[]
  boardCount: number
  /** 最新黑板条目快照（最多 12 条），供 wait=true 调用方直接整合，不必二次读黑板。 */
  boardEntries: BoardEntry[]
  /** waitForRun 带 timeout 且到时仍有活跃分支时为 true；分支继续后台运行。 */
  waitTimedOut?: boolean
  waitTimeoutMs?: number
  activeBranchCount?: number
}

export interface ExplorationRunnerDeps {
  ctx: { get(name: string): unknown }
  store: ExplorationStore
  blackboard: ExplorationBlackboard
  authority: Authority
  ledger: Ledger
  workspace: string
  dataRoot: string
  provider: string
  model: string
  resolveWorkerRoute?: WorkerRouteResolver
  onSessionRoute?: (sessionId: string, provider: string, model: string) => void
  arbiter?: CostArbiter
  gpuMutex?: LocalGpuMutex
  /** Deep 分支基础工具集（会与 L0_SAFE_SUBTASK_TOOLS 取交集并追加黑板工具）。 */
  allowedTools?: readonly string[]
  isLocalBackend?: boolean
  policy?: ExplorationPolicyConfig
  sandboxBackend?: 'local' | 'appcontainer'
  appContainerSid?: string
  worktreeOps?: {
    detectRepoRoot?: typeof detectGitRepoRoot
    create?: typeof createBranchWorktree
    cleanup?: typeof cleanupBranchWorktree
    captureDiff?: typeof captureWorktreeDiff
  }
  /** 落败/证伪/剪枝的 worktree 是否在抓完 diff 墓碑后立即自动清理，默认 true。 */
  autoCleanupFailedWorktree?: boolean
  /** 读取某分支会话最近落盘的 episodeId（用于在结束时写入 exploration_episode_links）。 */
  lastEpisodeIdForSession?: (sessionId: string) => string | undefined
  /** M3 复检修复：分支证伪/落败写墓碑后通知同任务 relay（无 relay 时 no-op）。 */
  onBranchFalsified?: (info: { taskId: TaskId; runId: string; branchId: string; angle?: string; outcome?: string }) => void
  timeoutMs?: number
  summaryWaitMs?: number
  onActionCard?: (card: BackgroundActionCard) => void
  onProgress?: (ev: RunProgressEvent) => void
  log?: (msg: string) => void
}

export interface SteerBranchResult {
  runId: string
  branchId: string
  delivered: boolean
  mode: 'live-steer' | 'queued-append'
  updatedAtMs: number
}

export interface ExplorationRunner {
  startRun(input: StartExplorationRunInput): { run: ExplorationRun; branches: ExplorationBranch[] }
  addBranches(runId: string, branches: readonly BranchSpec[], nextPhase?: 'scout' | 'deep'): ExplorationBranch[]
  steerBranch(runId: string, branchId: string, instruction: string, opts?: { actor?: 'owner' | 'lead' }): SteerBranchResult
  pruneBranch(runId: string, branchId: string, reason?: string): ExplorationBranch
  repairBranch(
    runId: string,
    branchId: string,
    feedback: string,
    timeoutMs?: number,
  ): Promise<{ ok: boolean; summary: string; artifactPaths?: string[] }>
  cleanupBranchWorktree(runId: string, branchId: string): { removed: boolean; diff?: WorktreeDiffSnapshot }
  abortTaskRuns(taskId: TaskId, reason?: string): number
  waitForRun(runId: string, opts?: { timeoutMs?: number }): Promise<RunStatusSnapshot>
  getRunStatus(runId: string): RunStatusSnapshot | undefined
  listRuns(filter?: { taskId?: TaskId; phase?: ExplorationPhase }): ExplorationRun[]
  handleUnauthorized(req: BackgroundUnauthorizedEvent): boolean
  handleLoopSuspected(e: SuspectEvent): boolean
  recordBranchRound(sessionId: string): void
  recordBranchUsage(sessionId: string, costUsd: number): void
  isExplorationSession(sessionId: string): boolean
  taskIdForSession(sessionId: string): TaskId | undefined
  runIdForSession(sessionId: string): string | undefined
  branchForSession(sessionId: string): ExplorationBranch | undefined
  hasActiveRun(): boolean
  onActionCard(fn: (card: BackgroundActionCard) => void): () => void
  onProgress(fn: (ev: RunProgressEvent) => void): () => void
  dispose(): Promise<void>
}

export interface LiveBranchState {
  branch: ExplorationBranch
  abortController: AbortController
  handle?: WorkerAgentHandle
  stoppedEarly: boolean
  signalStop?: () => void
}
