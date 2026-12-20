/**
 * background-actors.ts 的公开类型契约：作业状态、提交/恢复输入、依赖与池接口。
 */
import type { Authority } from '../../authority/index.ts'
import type { CostArbiter } from '../../cost/index.ts'
import type {
  BackgroundActionCard,
  BackgroundUnauthorizedEvent,
} from '../../exploration/background-types.ts'
import type { ExplorationStore } from '../../exploration/index.ts'
import type { Ledger, TaskId } from '../../ledger/index.ts'
import type { LocalGpuMutex } from '../execution/gpu-mutex.ts'
import type { SuspectEvent } from '../execution/tool-loop-guard.ts'
import type {
  CompactionPressureEvent,
  RelayEpochEvaluator,
  RelayJobState,
  ResumeRelayJobOptions,
  SubmitRelayJobInput,
} from './epoch-relay.ts'
import type { WorkerAgentHandle } from './worker-agent.ts'
import type { WorkerRouteResolver } from './worker-routing.ts'
import type { RelayTriggerKind } from '../../ledger/index.ts'

export type BackgroundJobStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'blocked'
  | 'failed'
  | 'cancelled'
  | 'interrupted'

export interface SubmitBackgroundJobInput {
  taskId: TaskId
  prompt: string
  parentSessionId: string
  jobId?: string
}

export interface ResumeBackgroundJobOptions {
  prompt?: string
  approveActionCard?: boolean
  /** 批准 actionCard 签发的会话级 grant 有效期（ms），默认 30 分钟；null 为会话生命周期内有效。 */
  grantTtlMs?: number | null
  /** 父任务处于 blocked 时是否自动以 owner 解除阻塞，默认 true。 */
  unblockTask?: boolean
}

export interface BackgroundJob {
  jobId: string
  taskId: TaskId
  sessionId: string
  parentSessionId: string
  workDir: string
  prompt: string
  status: BackgroundJobStatus
  summary?: string
  error?: string
  actionCard?: BackgroundActionCard
  createdAtMs: number
  startedAtMs?: number
  finishedAtMs?: number
}

export interface BackgroundActorPoolDeps {
  ctx: { get(name: string): unknown }
  authority: Authority
  ledger: Ledger
  workspace: string
  dataRoot: string
  provider: string
  model: string
  resolveWorkerRoute?: WorkerRouteResolver
  onSessionRoute?: (sessionId: string, provider: string, model: string) => void
  /** 最大并发后台 Actor 数，默认 2。 */
  maxConcurrent?: number
  arbiter?: CostArbiter
  gpuMutex?: LocalGpuMutex
  /** 持久化作业存储（`<dataRoot>/exploration.sqlite`）。 */
  store?: ExplorationStore
  /** 子会话工具白名单（与 PolicyBundle 同源，修复 F2）。 */
  allowedTools?: readonly string[]
  /** 单次后台回合等待收敛上限（ms），默认 120s。 */
  timeoutMs?: number
  /** 收敛后读盘摘要等待上限（ms），默认 2s。 */
  summaryWaitMs?: number
  onActionCard?: (card: BackgroundActionCard) => void
  log?: (msg: string) => void
}

export interface BackgroundActorPool {
  submit(input: SubmitBackgroundJobInput): BackgroundJob
  submitRelay(input: SubmitRelayJobInput): BackgroundJob
  resume(jobId: string, opts?: ResumeBackgroundJobOptions): BackgroundJob
  resumeRelay(jobId: string, opts?: ResumeRelayJobOptions): BackgroundJob
  handleUnauthorized(req: BackgroundUnauthorizedEvent): boolean
  handleLoopSuspected(e: SuspectEvent): boolean
  /** M3 复检修复：探索分支被证伪/落败写墓碑时，通知同任务运行中的 relay 换棒。 */
  handleBranchFalsified(info: {
    taskId: TaskId
    runId: string
    branchId: string
    angle?: string
    outcome?: string
  }): number
  handleCompactionPressure(info: CompactionPressureEvent): boolean
  /** 父任务预算超限时：普通作业终止取消，接力作业优雅收束当前棒落盘检查点后转 blocked（支持加预算续跑）。 */
  handleTaskBudgetExceeded(taskId: TaskId, reason?: string): number
  getRelayState(jobId: string): RelayJobState | undefined
  cancelByTask(taskId: TaskId, reason?: string): number
  taskIdForSession(sessionId: string): TaskId | undefined
  hasActiveWork(): boolean
  isBackgroundSession(sessionId: string): boolean
  get(jobId: string): BackgroundJob | undefined
  list(): BackgroundJob[]
  waitFor(jobId: string): Promise<BackgroundJob>
  onActionCard(fn: (card: BackgroundActionCard) => void): () => void
  cancel(jobId: string): boolean
  dispose(): Promise<void>
}

export interface InternalJob extends BackgroundJob {
  donePromise: Promise<BackgroundJob>
  resolveDone: (snap: BackgroundJob) => void
  abortController: AbortController
  handle?: WorkerAgentHandle
  stoppedEarly: boolean
  signalStop?: () => void
  hadSessionCreated: boolean
  needsResume: boolean
  resumePrompt?: string
  relay?: RelayJobState
  relayEvaluator?: RelayEpochEvaluator
  epochInterrupt?: { trigger: RelayTriggerKind; reason: string; loopEvent?: SuspectEvent; budgetExceeded?: boolean }
  signalEpochInterrupt?: () => void
}
