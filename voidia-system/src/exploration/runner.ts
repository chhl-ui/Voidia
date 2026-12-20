/**
 * Stage E1 · 多分支探索编排器（`ExplorationRunner`）：
 *
 * 负责 Phase A (Scout) → Phase B (Deep-Dive) → Phase C (Converge) 星型扁平编排。
 * 类型定义、提示词、产物清单、状态快照与分支执行生命周期已按职责拆至
 * `runner-types.ts` / `runner-prompt.ts` / `runner-artifacts.ts` / `runner-snapshot.ts` / `runner-branch-exec.ts`。
 */
import { formatUnknownError } from '../core/error-text.ts'
import { randomUUID } from 'node:crypto'
import type { TaskId } from '../ledger/index.ts'
import type { SuspectEvent } from '../runtime/execution/tool-loop-guard.ts'
import { createWorkerUserMessage } from '../runtime/workers/worker-agent.ts'
import type { BackgroundActionCard, BackgroundUnauthorizedEvent } from './background-types.ts'
import { isBranchTerminal } from './runner-artifacts.ts'
import {
  enqueueBranchSpecs,
  executeBranch,
  executeRepairBranch,
  resolveBranchExecutionTimeoutMs,
  safeReleaseSession,
  type BranchExecRuntime,
} from './runner-branch-exec.ts'
import { ROUND_BUDGET_CONVERGE_STEER_PROMPT } from './runner-prompt.ts'
import { buildRunStatusSnapshot } from './runner-snapshot.ts'
import type {
  ExplorationRunner,
  ExplorationRunnerDeps,
  LiveBranchState,
  RunStatusSnapshot,
  StartExplorationRunInput,
  SteerBranchResult,
} from './runner-types.ts'
import {
  DEFAULT_EXPLORATION_BRANCH_TIMEOUT_MS,
  clampExplorationBudget,
  type BranchSpec,
  type ExplorationBranch,
  type ExplorationBudgetEnvelope,
  type ExplorationPhase,
  type ExplorationRun,
  type RunProgressEvent,
} from './types.ts'
import {
  cleanupBranchWorktree,
  detectGitRepoRoot,
  type WorktreeDiffSnapshot,
} from './worktree.ts'

export { resolveBranchExecutionTimeoutMs } from './runner-branch-exec.ts'
export type {
  ExplorationArtifactManifestItem,
  ExplorationBranchExecutionEvidence,
  ExplorationBudgetOutlook,
  ExplorationFinishContract,
  ExplorationIntegrationGuide,
  ExplorationRunner,
  ExplorationRunnerDeps,
  RunStatusSnapshot,
  StartExplorationRunInput,
  SteerBranchResult,
} from './runner-types.ts'

const DEFAULT_BRANCH_TIMEOUT_MS = DEFAULT_EXPLORATION_BRANCH_TIMEOUT_MS
const DEFAULT_SUMMARY_WAIT_MS = 2_000
const DISPOSE_WAIT_MS = 5_000
const PROGRESS_THROTTLE_MS = 200

export function createExplorationRunner(deps: ExplorationRunnerDeps): ExplorationRunner {
  const log = deps.log ?? ((msg: string) => console.error(msg))
  const defaultBranchTimeoutMs = deps.timeoutMs ?? DEFAULT_BRANCH_TIMEOUT_MS
  const summaryWaitMs = deps.summaryWaitMs ?? DEFAULT_SUMMARY_WAIT_MS

  const sessionToBranchId = new Map<string, string>()
  const branchRoundCount = new Map<string, number>()
  const sessionToRunId = new Map<string, string>()
  const sessionToTaskId = new Map<string, TaskId>()
  const liveBranches = new Map<string, LiveBranchState>()
  const queue: string[] = []
  const runAdmissionCount = new Map<string, number>()
  const runWaiters = new Map<string, Array<(snap: RunStatusSnapshot) => void>>()
  const lastProgressAt = new Map<string, number>()

  const cardListeners = new Set<(card: BackgroundActionCard) => void>()
  const progressListeners = new Set<(ev: RunProgressEvent) => void>()

  let totalAdmitted = 0
  let disposed = false

  // 从持久库恢复会话索引（不自动重放 interrupted/blocked 分支）
  try {
    for (const run of deps.store.listRuns()) {
      for (const branch of deps.store.listBranches(run.runId)) {
        sessionToBranchId.set(branch.sessionId, branch.branchId)
        sessionToRunId.set(branch.sessionId, run.runId)
        sessionToTaskId.set(branch.sessionId, run.taskId)
      }
    }
  } catch (error) {
    log(`[voidia] exploration-runner hydrate failed: ${formatUnknownError(error)}`)
  }

  const emitCard = (card: BackgroundActionCard): void => {
    try { deps.onActionCard?.(card) } catch { /* ignore */ }
    for (const fn of [...cardListeners]) {
      try { fn(card) } catch { /* ignore */ }
    }
  }

  const emitProgress = (runId: string, force = false): void => {
    const now = Date.now()
    if (!force && (now - (lastProgressAt.get(runId) ?? 0)) < PROGRESS_THROTTLE_MS) return
    const run = deps.store.getRun(runId)
    if (run === undefined) return
    const branches = deps.store.listBranches(runId)
    const ev: RunProgressEvent = {
      runId: run.runId,
      taskId: run.taskId,
      phase: run.phase,
      branchCount: branches.length,
      completedCount: branches.filter((b) => isBranchTerminal(b.status)).length,
      blockedCount: branches.filter((b) => b.status === 'blocked').length,
      boardCount: deps.store.countBoardEntries(runId),
      spentUsd: run.spentUsd,
      updatedAtMs: now,
    }
    lastProgressAt.set(runId, now)
    try { deps.onProgress?.(ev) } catch { /* ignore */ }
    for (const fn of [...progressListeners]) {
      try { fn(ev) } catch { /* ignore */ }
    }
  }

  const checkRunSettled = (runId: string): void => {
    const run = deps.store.getRun(runId)
    if (run === undefined) return
    const branches = deps.store.listBranches(runId)
    const active = branches.some((b) => b.status === 'queued' || b.status === 'running')
    if (active) return
    if (run.phase === 'scout' || run.phase === 'deep') {
      deps.store.upsertRun({
        ...run,
        phase: 'converge',
        updatedAtMs: Date.now(),
      })
    }
    emitProgress(runId, true)
    const waiters = runWaiters.get(runId)
    if (waiters !== undefined && waiters.length > 0) {
      runWaiters.delete(runId)
      const snap = buildRunStatusSnapshot(deps, runId, run)
      for (const resolve of waiters) resolve(snap)
    }
  }

  const execRuntime: BranchExecRuntime = {
    deps,
    log,
    defaultBranchTimeoutMs,
    summaryWaitMs,
    isDisposed: () => disposed,
    liveBranches,
    sessionToBranchId,
    sessionToRunId,
    sessionToTaskId,
    queue,
    emitProgress,
    onBranchDropped: () => {
      totalAdmitted = Math.max(0, totalAdmitted - 1)
    },
    onBranchFinalized: (runId: string) => {
      runAdmissionCount.set(runId, Math.max(0, (runAdmissionCount.get(runId) ?? 1) - 1))
      totalAdmitted = Math.max(0, totalAdmitted - 1)
      checkRunSettled(runId)
      pump()
    },
  }

  const pump = (): void => {
    if (disposed || queue.length === 0) return
    const remaining: string[] = []
    while (queue.length > 0) {
      const branchId = queue.shift()!
      const branch = deps.store.getBranch(branchId)
      if (branch === undefined || branch.status !== 'queued') continue
      const run = deps.store.getRun(branch.runId)
      if (run === undefined || run.phase === 'cancelled' || run.phase === 'done' || run.phase === 'interrupted') {
        deps.store.upsertBranch({
          ...branch,
          status: 'pruned',
          errorCode: 'run-not-active',
          finishedAtMs: Date.now(),
          updatedAtMs: Date.now(),
        })
        checkRunSettled(branch.runId)
        continue
      }
      const inRun = runAdmissionCount.get(run.runId) ?? 0
      if (inRun >= run.budget.maxConcurrent) {
        remaining.push(branchId)
        continue
      }
      if (deps.arbiter !== undefined) {
        const pre = deps.arbiter.check('background-task')
        if (!pre.ok && pre.reason === 'concurrency-limit') {
          remaining.push(branchId)
          continue
        }
      }
      runAdmissionCount.set(run.runId, inRun + 1)
      totalAdmitted += 1
      void executeBranch(execRuntime, branchId, Date.now())
    }
    if (remaining.length > 0) {
      queue.unshift(...remaining)
    }
  }

  return {
    startRun(input: StartExplorationRunInput): { run: ExplorationRun; branches: ExplorationBranch[] } {
      if (disposed) throw new Error('exploration-runner: disposed')
      if (deps.authority.isSubagentSession(input.parentSessionId)) {
        throw new Error('FORBIDDEN: 子会话不可派生探索运行（深度上限 1）')
      }
      const task = deps.ledger.get(input.taskId)
      if (task === null) {
        throw new Error(`exploration-runner: task ${input.taskId} does not exist`)
      }
      if (task.phase !== 'active') {
        throw new Error(`exploration-runner: task ${input.taskId} is '${task.phase}', must be 'active'`)
      }
      if (!Array.isArray(input.branches) || input.branches.length === 0) {
        throw new Error('exploration-runner: branches must be a non-empty array')
      }

      const rawBudget = input.budget ?? {}
      const anyCloudBranch = deps.resolveWorkerRoute !== undefined && input.branches.some((b) => {
        const r = deps.resolveWorkerRoute!({
          profile: b.profile,
          role: b.role,
          requestedRoute: b.route,
          concurrencyHint: input.branches.length,
        })
        return !r.isLocal
      })
      const effectiveBudgetInput: Partial<ExplorationBudgetEnvelope> =
        rawBudget.maxConcurrent === undefined && deps.policy !== undefined
          ? {
              ...rawBudget,
              maxConcurrent: anyCloudBranch
                ? (deps.policy.cloudMaxConcurrent ?? 3)
                : (deps.isLocalBackend === true ? deps.policy.localMaxConcurrent : 3),
            }
          : rawBudget
      const budget = clampExplorationBudget(effectiveBudgetInput, {
        isLocal: deps.isLocalBackend && !anyCloudBranch,
        maxTaskBudgetUsd: task.budget.maxCostUsd,
      })
      if (rawBudget.branchTimeoutMs === undefined && deps.timeoutMs !== undefined) {
        budget.branchTimeoutMs = Math.max(1, Math.floor(deps.timeoutMs))
      }
      if (input.branches.length > budget.maxBranches) {
        throw new Error(`exploration-runner: branches count (${input.branches.length}) exceeds maxBranches (${budget.maxBranches})`)
      }

      const nowMs = Date.now()
      const run: ExplorationRun = {
        runId: input.runId?.trim() || `exp-${randomUUID().replace(/-/g, '').slice(0, 10)}`,
        taskId: input.taskId,
        parentSessionId: input.parentSessionId,
        goal: input.goal.trim(),
        phase: input.phase ?? (input.branches.every((b) => b.role === 'scout') ? 'scout' : 'deep'),
        ...(input.strategy === undefined ? {} : { strategy: input.strategy }),
        budget,
        spentUsd: 0,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      }
      deps.store.upsertRun(run)
      const branches = enqueueBranchSpecs(execRuntime, run, input.branches, [], {
        ...(input.strictFalsification === undefined ? {} : { strictFalsification: input.strictFalsification }),
      })
      emitProgress(run.runId, true)
      pump()
      return { run, branches }
    },

    addBranches(runId: string, specs: readonly BranchSpec[], nextPhase?: 'scout' | 'deep'): ExplorationBranch[] {
      if (disposed) throw new Error('exploration-runner: disposed')
      const run = deps.store.getRun(runId)
      if (run === undefined) {
        throw new Error(`exploration-runner: unknown run ${runId}`)
      }
      if (run.phase === 'done' || run.phase === 'cancelled' || run.phase === 'interrupted') {
        throw new Error(`exploration-runner: run ${runId} is '${run.phase}', cannot add branches`)
      }
      const existing = deps.store.listBranches(runId)
      if (!Array.isArray(specs) || specs.length === 0) {
        throw new Error('exploration-runner: branches must be non-empty')
      }
      if (existing.length + specs.length > run.budget.maxBranches) {
        throw new Error(
          `exploration-runner: total branches (${existing.length + specs.length}) exceeds maxBranches (${run.budget.maxBranches})`,
        )
      }
      const created = enqueueBranchSpecs(execRuntime, run, specs, existing)
      deps.store.upsertRun({
        ...run,
        phase: nextPhase ?? (specs.some((s) => s.role === 'deep') ? 'deep' : run.phase),
        updatedAtMs: Date.now(),
      })
      emitProgress(run.runId, true)
      pump()
      return created
    },

    steerBranch(
      runId: string,
      branchId: string,
      instruction: string,
      opts?: { actor?: 'owner' | 'lead' },
    ): SteerBranchResult {
      const trimmed = typeof instruction === 'string' ? instruction.trim() : ''
      if (trimmed === '' || trimmed.length > 1000) {
        throw new Error('exploration-runner: steer instruction must be 1..1000 non-empty chars')
      }
      const run = deps.store.getRun(runId)
      if (run === undefined) {
        throw new Error(`exploration-runner: unknown run ${runId}`)
      }
      const branch = deps.store.getBranch(branchId)
      if (branch === undefined || branch.runId !== run.runId) {
        throw new Error(`exploration-runner: branch ${branchId} not found in run ${runId}`)
      }
      if (isBranchTerminal(branch.status)) {
        throw new Error(`exploration-runner: branch ${branchId} is terminal ('${branch.status}'), cannot steer`)
      }
      if (branch.status === 'blocked' || branch.status === 'interrupted') {
        throw new Error(`exploration-runner: branch ${branchId} is '${branch.status}', resume before steering`)
      }

      const actorTag = opts?.actor === 'owner' ? '博士中段引导' : '主会话中段引导'
      const nowMs = Date.now()
      const live = liveBranches.get(branch.sessionId)
      if (live !== undefined) {
        if (typeof live.handle?.agent.steer !== 'function') {
          throw new Error(`exploration-runner: live agent for branch ${branchId} does not support steer()`)
        }
        live.handle.agent.steer(createWorkerUserMessage(`[${actorTag}] ${trimmed}`))
        emitProgress(runId, true)
        return { runId, branchId, delivered: true, mode: 'live-steer', updatedAtMs: nowMs }
      }

      if (branch.status === 'queued') {
        const updated: ExplorationBranch = {
          ...branch,
          prompt: `${branch.prompt}\n\n[${actorTag}] ${trimmed}`,
          updatedAtMs: nowMs,
        }
        deps.store.upsertBranch(updated)
        emitProgress(runId, true)
        return { runId, branchId, delivered: true, mode: 'queued-append', updatedAtMs: nowMs }
      }

      throw new Error(`exploration-runner: branch ${branchId} is '${branch.status}' with no live handle`)
    },

    async repairBranch(
      runId: string,
      branchId: string,
      feedback: string,
      timeoutMs?: number,
    ): Promise<{ ok: boolean; summary: string; artifactPaths?: string[] }> {
      return executeRepairBranch(execRuntime, runId, branchId, feedback, timeoutMs)
    },

    pruneBranch(runId: string, branchId: string, reason = 'pruned-by-owner-or-lead'): ExplorationBranch {
      const branch = deps.store.getBranch(branchId)
      if (branch === undefined || branch.runId !== runId) {
        throw new Error(`exploration-runner: branch ${branchId} not found in run ${runId}`)
      }
      if (isBranchTerminal(branch.status)) {
        return branch
      }
      const nowMs = Date.now()
      const live = liveBranches.get(branch.sessionId)
      if (live !== undefined) {
        live.stoppedEarly = true
        live.branch.status = 'pruned'
        live.branch.errorCode = reason
        live.branch.finishedAtMs = nowMs
        live.branch.updatedAtMs = nowMs
        try { live.handle?.agent.cancel?.({ kind: 'owner' }) } catch { /* ignore */ }
        live.abortController.abort(new Error(reason))
        live.signalStop?.()
        deps.store.upsertBranch(live.branch)
        emitProgress(runId, true)
        return { ...live.branch }
      }

      const qIdx = queue.indexOf(branchId)
      if (qIdx >= 0) queue.splice(qIdx, 1)
      safeReleaseSession(deps, branch.sessionId)
      const updated: ExplorationBranch = {
        ...branch,
        status: 'pruned',
        errorCode: reason,
        finishedAtMs: nowMs,
        updatedAtMs: nowMs,
      }
      deps.store.upsertBranch(updated)
      checkRunSettled(runId)
      return updated
    },

    cleanupBranchWorktree(runId: string, branchId: string): { removed: boolean; diff?: WorktreeDiffSnapshot } {
      const branch = deps.store.getBranch(branchId)
      if (branch === undefined || branch.runId !== runId) {
        throw new Error(`exploration-runner: branch ${branchId} not found in run ${runId}`)
      }
      if (!isBranchTerminal(branch.status)) {
        throw new Error(`exploration-runner: cannot cleanup worktree for non-terminal branch ${branchId} ('${branch.status}')`)
      }
      if (branch.worktreePath === undefined) {
        return { removed: false }
      }
      const detectRepo = deps.worktreeOps?.detectRepoRoot ?? detectGitRepoRoot
      const repoRoot = detectRepo(deps.workspace) ?? deps.workspace
      const doCleanup = deps.worktreeOps?.cleanup ?? cleanupBranchWorktree
      return doCleanup(repoRoot, branch.worktreePath, { workspace: deps.workspace })
    },

    abortTaskRuns(taskId: TaskId, reason = 'task-budget-or-stop'): number {
      let abortedCount = 0
      for (const run of deps.store.listRuns({ taskId })) {
        if (run.phase === 'done' || run.phase === 'cancelled' || run.phase === 'interrupted') continue
        for (const branch of deps.store.listBranches(run.runId)) {
          if (!isBranchTerminal(branch.status)) {
            this.pruneBranch(run.runId, branch.branchId, reason)
            abortedCount += 1
          }
        }
        deps.store.upsertRun({
          ...run,
          phase: 'cancelled',
          updatedAtMs: Date.now(),
        })
        emitProgress(run.runId, true)
      }
      return abortedCount
    },

    waitForRun(runId: string, opts?: { timeoutMs?: number }): Promise<RunStatusSnapshot> {
      const run = deps.store.getRun(runId)
      if (run === undefined) {
        return Promise.reject(new Error(`exploration-runner: unknown run ${runId}`))
      }
      const snapshot = (): RunStatusSnapshot => buildRunStatusSnapshot(deps, runId, run)
      const initial = snapshot()
      if (initial.activeBranchCount === 0) return Promise.resolve(initial)
      const timeoutMs = opts?.timeoutMs
      if (timeoutMs === undefined) {
        return new Promise<RunStatusSnapshot>((resolve) => {
          const list = runWaiters.get(runId) ?? []
          list.push(resolve)
          runWaiters.set(runId, list)
        })
      }
      const boundedMs = Math.max(1, Math.floor(timeoutMs))
      return new Promise<RunStatusSnapshot>((resolve) => {
        let finished = false
        let timer: NodeJS.Timeout | undefined
        let poller: NodeJS.Timeout | undefined
        const finish = (timedOut: boolean): void => {
          if (finished) return
          finished = true
          if (timer !== undefined) clearTimeout(timer)
          if (poller !== undefined) clearInterval(poller)
          const snap = snapshot()
          resolve({
            ...snap,
            ...(timedOut && snap.activeBranchCount !== 0
              ? { waitTimedOut: true, waitTimeoutMs: boundedMs }
              : {}),
          })
        }
        const list = runWaiters.get(runId) ?? []
        const waiter = (_snap: RunStatusSnapshot): void => finish(false)
        list.push(waiter)
        runWaiters.set(runId, list)
        timer = setTimeout(() => {
          const current = runWaiters.get(runId)
          if (current !== undefined) {
            const idx = current.indexOf(waiter)
            if (idx >= 0) current.splice(idx, 1)
            if (current.length === 0) runWaiters.delete(runId)
          }
          finish(true)
        }, boundedMs)
        poller = setInterval(() => {
          if (finished) return
          try {
            const hasEvidence = deps.store.listBoardEntries(runId, { limit: 200 })
              .some((e) => (e.kind === 'finding' || e.kind === 'artifact_candidate') && e.evidenceRefs.length > 0)
            if (!hasEvidence) return
            const anyTerminal = deps.store.listBranches(runId)
              .some((b) => isBranchTerminal(b.status))
            if (anyTerminal) finish(false)
          } catch { /* 轮询失败不阻断有界等待 */ }
        }, 1000)
      })
    },

    getRunStatus(runId: string): RunStatusSnapshot | undefined {
      const run = deps.store.getRun(runId)
      if (run === undefined) return undefined
      return buildRunStatusSnapshot(deps, runId, run)
    },

    listRuns(filter?: { taskId?: TaskId; phase?: ExplorationPhase }): ExplorationRun[] {
      return deps.store.listRuns(filter)
    },

    /**
     * F3 分支隔离阻塞：仅阻塞触发未授权调用的单个分支并推送 action.card，
     * 绝不连带阻塞父任务，同运行内其他健康分支继续执行。
     */
    handleUnauthorized(req: BackgroundUnauthorizedEvent): boolean {
      const live = liveBranches.get(req.sessionId)
      if (live === undefined) return false
      if (live.branch.status === 'blocked') return true

      const nowMs = Date.now()
      const run = deps.store.getRun(live.branch.runId)
      const card: BackgroundActionCard = {
        cardId: `card-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        taskId: run?.taskId ?? (sessionToTaskId.get(req.sessionId) ?? ('unknown' as TaskId)),
        sessionId: req.sessionId,
        tool: req.tool,
        capabilities: [...req.capabilities],
        reason: `[branch ${live.branch.branchId}] ${req.reason}`,
        phase: 'blocked',
        createdAtMs: nowMs,
      }

      live.branch.status = 'blocked'
      live.branch.errorCode = 'approval-required'
      live.branch.actionCard = card
      live.branch.finishedAtMs = nowMs
      live.branch.updatedAtMs = nowMs
      live.stoppedEarly = true
      deps.store.upsertBranch(live.branch)
      emitCard(card)
      emitProgress(live.branch.runId, true)

      try { live.handle?.agent.cancel?.({ kind: 'system' }) } catch { /* ignore */ }
      live.abortController.abort(new Error(`exploration branch ${live.branch.branchId} blocked by authority`))
      live.signalStop?.()
      return true
    },

    /**
     * ToolLoopGuard 分支级早停：只杀单个打转分支并在黑板记录 dead_end，不伤及主会话。
     */
    handleLoopSuspected(e: SuspectEvent): boolean {
      const live = liveBranches.get(e.sessionId)
      if (live === undefined || live.branch.status !== 'running') return false
      if (deps.policy?.autoPruneOnLoop === false) return false

      const nowMs = Date.now()
      live.stoppedEarly = true
      live.branch.status = 'failed'
      live.branch.errorCode = `tool-loop-suspected:${e.tool}:${e.count}`
      live.branch.finishedAtMs = nowMs
      live.branch.updatedAtMs = nowMs
      deps.store.upsertBranch(live.branch)

      try {
        deps.blackboard.post({
          runId: live.branch.runId,
          branchId: live.branch.branchId,
          sessionId: live.branch.sessionId,
          kind: 'dead_end',
          title: `循环检测自动早停 (${e.tool})`,
          content: `工具 ${e.tool} 以相同参数连续触发 ${e.count} 次（指纹 ${e.fingerprint}），该探索轴已自动终止避免空耗预算。`,
        })
      } catch { /* 黑板写入失败不阻断止损 */ }

      try { live.handle?.agent.cancel?.({ kind: 'system' }) } catch { /* ignore */ }
      live.abortController.abort(new Error(live.branch.errorCode))
      live.signalStop?.()
      return true
    },

    recordBranchRound(sessionId: string): void {
      const branchId = sessionToBranchId.get(sessionId)
      if (branchId === undefined) return
      const live = liveBranches.get(sessionId)
      const branch = live?.branch ?? deps.store.getBranch(branchId)
      if (branch === undefined || isBranchTerminal(branch.status)) return
      const run = deps.store.getRun(branch.runId)
      if (run === undefined) return
      const nextRound = (branchRoundCount.get(sessionId) ?? 0) + 1
      branchRoundCount.set(sessionId, nextRound)
      const maxRounds = run.budget.maxRoundsPerBranch
      if (nextRound > maxRounds) {
        const reason = `branch-rounds-exceeded(${nextRound}/${maxRounds})`
        const deliveredHighConfidence = deps.store.listBoardEntries(run.runId, { limit: 500 })
          .some((entry) => entry.branchId === branch.branchId
            && (entry.kind === 'finding' || entry.kind === 'artifact_candidate')
            && entry.evidenceRefs.length > 0)
        if (!deliveredHighConfidence) {
          this.pruneBranch(branch.runId, branch.branchId, reason)
          return
        }
        const nowMs = Date.now()
        if (live !== undefined) {
          live.stoppedEarly = true
          live.branch.status = 'completed'
          live.branch.errorCode = undefined
          live.branch.finishedAtMs = nowMs
          live.branch.updatedAtMs = nowMs
          try { live.handle?.agent.cancel?.({ kind: 'system' }) } catch { /* ignore */ }
          live.abortController.abort(new Error('branch-evidence-delivered-rounds-exhausted'))
          live.signalStop?.()
          deps.store.upsertBranch(live.branch)
          emitProgress(run.runId, true)
        } else {
          deps.store.upsertBranch({
            ...branch,
            status: 'completed',
            errorCode: undefined,
            finishedAtMs: nowMs,
            updatedAtMs: nowMs,
          })
        }
        return
      }

      if (nextRound === maxRounds - 1 && live?.handle?.agent.steer !== undefined) {
        const hasBoardProgress = deps.store.listBoardEntries(run.runId, { limit: 200 })
          .some((entry) => entry.branchId === branch.branchId)
        if (!hasBoardProgress) {
          try {
            live.handle.agent.steer(createWorkerUserMessage(
              ROUND_BUDGET_CONVERGE_STEER_PROMPT,
            ))
          } catch { /* 收敛 steer 失败不阻断回合预算执行 */ }
        }
      }
    },

    recordBranchUsage(sessionId: string, costUsd: number): void {
      if (!Number.isFinite(costUsd) || costUsd <= 0) return
      const runId = sessionToRunId.get(sessionId)
      if (runId === undefined) return
      const run = deps.store.getRun(runId)
      if (run === undefined) return
      const nextSpent = run.spentUsd + costUsd
      deps.store.upsertRun({
        ...run,
        spentUsd: nextSpent,
        updatedAtMs: Date.now(),
      })
      if (nextSpent >= run.budget.maxTotalCostUsd) {
        for (const b of deps.store.listBranches(runId)) {
          if (!isBranchTerminal(b.status)) {
            this.pruneBranch(runId, b.branchId, 'run-cost-envelope-exceeded')
          }
        }
      }
    },

    isExplorationSession(sessionId: string): boolean {
      return liveBranches.has(sessionId)
    },

    taskIdForSession(sessionId: string): TaskId | undefined {
      return sessionToTaskId.get(sessionId)
    },

    runIdForSession(sessionId: string): string | undefined {
      return sessionToRunId.get(sessionId)
    },

    branchForSession(sessionId: string): ExplorationBranch | undefined {
      const branchId = sessionToBranchId.get(sessionId)
      if (branchId !== undefined) {
        const live = liveBranches.get(sessionId)
        if (live !== undefined) return { ...live.branch }
        return deps.store.getBranch(branchId)
      }
      return deps.store.getBranchBySession(sessionId)
    },

    hasActiveRun(): boolean {
      return totalAdmitted > 0 || queue.length > 0
    },

    onActionCard(fn: (card: BackgroundActionCard) => void): () => void {
      cardListeners.add(fn)
      return () => { cardListeners.delete(fn) }
    },

    onProgress(fn: (ev: RunProgressEvent) => void): () => void {
      progressListeners.add(fn)
      return () => { progressListeners.delete(fn) }
    },

    async dispose(): Promise<void> {
      disposed = true
      for (const branchId of queue.splice(0)) {
        const b = deps.store.getBranch(branchId)
        if (b !== undefined && b.status === 'queued') {
          safeReleaseSession(deps, b.sessionId)
          deps.store.upsertBranch({
            ...b,
            status: 'pruned',
            errorCode: 'runner-disposed',
            finishedAtMs: Date.now(),
            updatedAtMs: Date.now(),
          })
        }
      }
      const abortAll: Promise<void>[] = []
      for (const live of liveBranches.values()) {
        live.stoppedEarly = true
        live.abortController.abort(new Error('exploration-runner disposed'))
        try { live.handle?.agent.cancel?.({ kind: 'system' }) } catch { /* ignore */ }
        live.signalStop?.()
        abortAll.push(this.waitForRun(live.branch.runId).then(() => undefined, () => undefined))
      }
      if (abortAll.length > 0) {
        await Promise.race([
          Promise.all(abortAll).then(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, DISPOSE_WAIT_MS)),
        ])
      }
      cardListeners.clear()
      progressListeners.clear()
    },
  }
}
