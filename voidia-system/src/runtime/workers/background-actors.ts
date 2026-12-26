/**
 * 后台 Actor 池与非阻塞挂起调度器（ADR-04 / P1-f，Stage E0 加固）：
 *
 * 与前台同步子任务（`subtask.ts`）互补，负责异步后台长任务：
 * - 非阻塞入队（`submit` 立刻返回），受 `maxConcurrent`、`arbiter`（`background-task` 桶）
 *   与本机 `gpuMutex`（后台队列让路前台）三重约束；
 * - 派生目录与授权边界完全沿用 `planSubtask` / `authority.registerSessionRoots`，
 *   统一经 `createWorkerAgent` / `resumeWorkerAgent` 挂载工具白名单与思考强度（F2）；
 * - 遇到未授权动作时不弹出阻塞前台的审批提示，而是通过 `handleUnauthorized` 将对应
 *   Ledger 任务置 `blocked`、生成 `action.card` 推送给所有者端、立即中止当前后台回合挂起等待裁定，
 *   并**保留子会话身份**（不调用 `releaseSession`，修复 F1），以便 `resume()` 同一会话恢复；
 * - 接入可选 `ExplorationStore`（`<dataRoot>/exploration.sqlite`）持久化作业状态：进程重启时
 *   将崩溃前 `queued`/`running` 翻转为 `interrupted`（绝不自动重放），`blocked` 保持原样待裁定；
 * - 支持按父任务整批取消（`cancelByTask`，预算超限自动止损）、循环检测自动止损（`handleLoopSuspected`）、
 *   以及为 `ledger-wiring` 与 `evolution-scheduler` 提供 `taskIdForSession` / `hasActiveWork`。
 */
import { formatUnknownError } from '../../core/error-text.ts'
import { randomUUID } from 'node:crypto'
import { createUserMessage } from '../execution/user-message.ts'
import { isCapabilityGrantable, type Authority, type Capability } from '../../authority/index.ts'
import { assistantAfterSeq, resolveTurnTimeoutMs, waitIdle } from '../execution/agent-turn.ts'
import type { CostArbiter } from '../../cost/index.ts'
import type { ExplorationStore, PersistedBackgroundJob } from '../../exploration/index.ts'
import { usageExceeded, type Ledger, type TaskId } from '../../ledger/index.ts'
import { acquireWorkerResources, type WorkerResourceLease } from '../execution/resource-broker.ts'
import type { LocalGpuMutex } from '../execution/gpu-mutex.ts'
import type {
  BackgroundActionCard,
  BackgroundUnauthorizedEvent,
} from '../../exploration/background-types.ts'
export type {
  BackgroundActionCard,
  BackgroundUnauthorizedEvent,
} from '../../exploration/background-types.ts'
import {
  allocateRelayEpochSessionId,
  createInitialRelayState,
  evaluateRelayHandoffGates,
  makeFailureTombstone,
  mergeArtifacts,
  mergeMilestones,
  mergeTombstones,
  parseRelayJobState,
  parseRelayOutputDirectives,
  renderInitialRelayPrompt,
  renderRelayHandoffPrompt,
  scanWorkDirArtifacts,
  type CompactionPressureEvent,
  type RelayEpochEvaluator,
  type RelayJobState,
  type ResumeRelayJobOptions,
  type SubmitRelayJobInput,
} from './epoch-relay.ts'
export type {
  CompactionPressureEvent,
  RelayEpochAssessment,
  RelayEpochEvaluateContext,
  RelayEpochEvaluator,
  RelayJobState,
  ResumeRelayJobOptions,
  SubmitRelayJobInput,
} from './epoch-relay.ts'
import type { RelayTriggerKind } from '../../ledger/index.ts'
import { ensureSubtaskDir, planSubtask } from './subtask.ts'
import type { SuspectEvent } from '../execution/tool-loop-guard.ts'
import {
  createWorkerAgent,
  resumeWorkerAgent,
  type WorkerAgentHandle,
  type WorkerAgentsService,
} from './worker-agent.ts'
import type { WorkerRouteResolver } from './worker-routing.ts'

import type {
  BackgroundActorPool,
  BackgroundActorPoolDeps,
  BackgroundJob,
  BackgroundJobStatus,
  InternalJob,
  ResumeBackgroundJobOptions,
  SubmitBackgroundJobInput,
} from './background-actors-types.ts'
export type {
  BackgroundActorPool,
  BackgroundActorPoolDeps,
  BackgroundJob,
  BackgroundJobStatus,
  ResumeBackgroundJobOptions,
  SubmitBackgroundJobInput,
} from './background-actors-types.ts'
import {
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_SUMMARY_WAIT_MS,
  DISPOSE_WAIT_MS,
  DEFAULT_GRANT_TTL_MS,
  DEFAULT_RESUME_PROMPT,
  isTerminalStatus,
  cloneJob,
  parseActionCard,
} from './background-actors-helpers.ts'
import { runJob, type BackgroundJobRunnerContext } from './background-actors-runner.ts'

export function createBackgroundActorPool(deps: BackgroundActorPoolDeps): BackgroundActorPool {
  const maxConcurrent = Math.max(1, deps.maxConcurrent ?? DEFAULT_MAX_CONCURRENT)
  const timeoutMs = deps.timeoutMs ?? resolveTurnTimeoutMs()
  const summaryWaitMs = deps.summaryWaitMs ?? DEFAULT_SUMMARY_WAIT_MS
  const log = deps.log ?? ((msg: string) => console.error(msg))

  const jobs = new Map<string, InternalJob>()
  const queue: string[] = []
  const sessionToJob = new Map<string, string>()
  const sessionToTaskId = new Map<string, TaskId>()
  const cardListeners = new Set<(card: BackgroundActionCard) => void>()

  let runningCount = 0
  let disposed = false

  const persistJob = (entry: InternalJob): void => {
    if (deps.store === undefined) return
    try {
      const row: PersistedBackgroundJob = {
        jobId: entry.jobId,
        taskId: entry.taskId,
        parentSessionId: entry.parentSessionId,
        sessionId: entry.sessionId,
        workDir: entry.workDir,
        prompt: entry.prompt,
        status: entry.status,
        actionCardJson: entry.actionCard === undefined ? null : JSON.stringify(entry.actionCard),
        relayJson: entry.relay === undefined ? null : JSON.stringify(entry.relay),
        summary: entry.summary ?? null,
        error: entry.error ?? null,
        createdAtMs: entry.createdAtMs,
        startedAtMs: entry.startedAtMs ?? null,
        finishedAtMs: entry.finishedAtMs ?? null,
        updatedAtMs: Date.now(),
      }
      deps.store.upsertJob(row)
    } catch (error) {
      log(`[voidia] background-actor persist failed (${entry.jobId}): ${formatUnknownError(error)}`)
    }
  }

  // 启动恢复（A06 fail-closed）：把崩溃遗留的 queued/running 标记为 interrupted，绝不自动重放。
  if (deps.store !== undefined) {
    try {
      deps.store.recoverInterruptedOnStartup()
      for (const row of deps.store.listJobs()) {
        const actionCard = parseActionCard(row.actionCardJson)
        const relay = parseRelayJobState(row.relayJson)
        const restored: InternalJob = {
          jobId: row.jobId,
          taskId: row.taskId,
          sessionId: row.sessionId,
          parentSessionId: row.parentSessionId,
          workDir: row.workDir,
          prompt: row.prompt,
          status: row.status,
          ...(row.summary === null || row.summary === undefined ? {} : { summary: row.summary }),
          ...(row.error === null || row.error === undefined ? {} : { error: row.error }),
          ...(actionCard === undefined ? {} : { actionCard }),
          createdAtMs: row.createdAtMs,
          ...(row.startedAtMs === null || row.startedAtMs === undefined ? {} : { startedAtMs: row.startedAtMs }),
          ...(row.finishedAtMs === null || row.finishedAtMs === undefined ? {} : { finishedAtMs: row.finishedAtMs }),
          donePromise: Promise.resolve({
            jobId: row.jobId,
            taskId: row.taskId,
            sessionId: row.sessionId,
            parentSessionId: row.parentSessionId,
            workDir: row.workDir,
            prompt: row.prompt,
            status: row.status,
            ...(row.summary === null || row.summary === undefined ? {} : { summary: row.summary }),
            ...(row.error === null || row.error === undefined ? {} : { error: row.error }),
            ...(actionCard === undefined ? {} : { actionCard }),
            createdAtMs: row.createdAtMs,
            ...(row.startedAtMs === null || row.startedAtMs === undefined ? {} : { startedAtMs: row.startedAtMs }),
            ...(row.finishedAtMs === null || row.finishedAtMs === undefined ? {} : { finishedAtMs: row.finishedAtMs }),
          }),
          resolveDone: () => {},
          abortController: new AbortController(),
          stoppedEarly: false,
          hadSessionCreated: row.startedAtMs !== null && row.startedAtMs !== undefined,
          needsResume: false,
          ...(relay === undefined ? {} : { relay }),
        }
        jobs.set(restored.jobId, restored)
        sessionToTaskId.set(restored.sessionId, restored.taskId)
        if (relay !== undefined) {
          for (const es of relay.epochSessions) {
            sessionToTaskId.set(es, restored.taskId)
          }
        }
      }
    } catch (error) {
      log(`[voidia] background-actor startup recovery failed: ${formatUnknownError(error)}`)
    }
  }

  const emitCard = (card: BackgroundActionCard): void => {
    try { deps.onActionCard?.(card) } catch (error) {
      log(`[voidia] background-actor card callback failed: ${formatUnknownError(error)}`)
    }
    for (const fn of [...cardListeners]) {
      try { fn(card) } catch (error) {
        log(`[voidia] background-actor card listener failed: ${formatUnknownError(error)}`)
      }
    }
  }

  const readSummaryBestEffort = async (entry: InternalJob): Promise<string> => {
    const first = assistantAfterSeq(deps.dataRoot, entry.sessionId, 0)
    if (first.text.trim() !== '') return first.text
    if (summaryWaitMs <= 0) return ''

    let lastSeq = first.seq
    let quietTicks = 0
    const deadline = Date.now() + summaryWaitMs
    // 没有落盘事件时快速收手，避免假 agent 单测白等整个窗口
    const emptyDeadline = Date.now() + Math.min(summaryWaitMs, 150)

    while (Date.now() < deadline) {
      if (entry.stoppedEarly || disposed) break
      const read = assistantAfterSeq(deps.dataRoot, entry.sessionId, 0)
      if (read.text.trim() !== '') return read.text
      if (read.seq > 0) {
        if (read.seq === lastSeq) quietTicks += 1
        else { quietTicks = 0; lastSeq = read.seq }
        if (quietTicks >= 20) break
      } else if (Date.now() >= emptyDeadline) {
        break
      }
      await new Promise((r) => setTimeout(r, 50))
    }
    return ''
  }

  const safeReleaseSession = (sessionId: string): void => {
    try {
      if (deps.authority.hasSessionScope(sessionId)) {
        deps.authority.releaseSession(sessionId)
      }
    } catch { /* 释放幂等兜底 */ }
  }

  const runnerCtx: BackgroundJobRunnerContext = {
    deps,
    get disposed() { return disposed },
    get runningCount() { return runningCount },
    set runningCount(value: number) { runningCount = value },
    timeoutMs,
    sessionToJob,
    sessionToTaskId,
    persistJob,
    safeReleaseSession,
    readSummaryBestEffort,
    pump: () => pump(),
  }

  function pump(): void {
    while (!disposed && runningCount < maxConcurrent && queue.length > 0) {
      if (deps.arbiter !== undefined) {
        const pre = deps.arbiter.check('background-task')
        if (!pre.ok && pre.reason === 'concurrency-limit') break
      }
      const nextId = queue.shift()!
      const entry = jobs.get(nextId)
      if (entry === undefined || entry.status !== 'queued') continue
      runningCount += 1
      void runJob(runnerCtx, entry)
    }
  }

  const cancelInternal = (jobId: string, reason?: string): boolean => {
    const e = jobs.get(jobId)
    if (e === undefined) return false
    if (isTerminalStatus(e.status)) return false

    const wasParked = e.status === 'blocked' || e.status === 'interrupted'
    e.stoppedEarly = true
    e.status = 'cancelled'
    e.actionCard = undefined
    if (reason !== undefined && reason.trim() !== '') {
      e.error = reason
    }
    e.finishedAtMs = Date.now()
    e.abortController.abort(new Error(reason ?? `background-actor ${jobId} cancelled`))

    if (wasParked) {
      safeReleaseSession(e.sessionId)
      persistJob(e)
      e.resolveDone(cloneJob(e))
      return true
    }

    const qIdx = queue.indexOf(jobId)
    if (qIdx >= 0) {
      queue.splice(qIdx, 1)
      safeReleaseSession(e.sessionId)
      persistJob(e)
      e.resolveDone(cloneJob(e))
      return true
    }

    try { e.handle?.agent.cancel?.({ kind: 'owner' }) } catch { /* ignore */ }
    e.signalStop?.()
    return true
  }

  const resumeRelayInternal = (jobId: string, opts?: ResumeRelayJobOptions): BackgroundJob => {
    if (disposed) {
      throw new Error('background-actors: pool has been disposed')
    }
    const entry = jobs.get(jobId)
    if (entry === undefined) {
      throw new Error(`background-actors: unknown jobId ${jobId}`)
    }
    if (entry.relay === undefined) {
      throw new Error(`background-actors: job ${jobId} is not a relay job`)
    }
    if (entry.status !== 'blocked' && entry.status !== 'interrupted') {
      throw new Error(`background-actors: job ${jobId} is '${entry.status}', must be 'blocked' or 'interrupted' to resume`)
    }

    const taskSnap = deps.ledger.get(entry.taskId)
    if (taskSnap === null) {
      throw new Error(`background-actors: task ${entry.taskId} does not exist`)
    }
    if (taskSnap.phase === 'done' || taskSnap.phase === 'cancelled' || taskSnap.phase === 'stopped-by-owner') {
      throw new Error(`background-actors: task ${entry.taskId} is terminal '${taskSnap.phase}'`)
    }
    if (usageExceeded(taskSnap.usage, taskSnap.budget).length) {
      throw new Error('父任务已超出预算，请调整预算后再继续接力')
    }
    if (taskSnap.phase === 'blocked' && opts?.unblockTask !== false) {
      deps.ledger.unblock({ kind: 'owner' }, { id: taskSnap.id, revision: taskSnap.revision })
    }

    const isApprovalResume = entry.status === 'blocked' && entry.actionCard !== undefined
    if (opts?.approveActionCard === true && entry.actionCard !== undefined) {
      if (!deps.authority.hasSessionScope(entry.sessionId)) {
        const plan = planSubtask(deps.workspace, entry.jobId)
        ensureSubtaskDir(plan)
        deps.authority.registerSessionRoots(entry.sessionId, [plan.dir], entry.parentSessionId)
      }
      const ttl = opts.grantTtlMs === undefined ? DEFAULT_GRANT_TTL_MS : opts.grantTtlMs
      const expiresAt = ttl === null ? null : Date.now() + Math.max(1_000, ttl)
      for (const capStr of entry.actionCard.capabilities) {
        if (!isCapabilityGrantable(capStr)) continue
        deps.authority.issueGrant({
          subject: 'model',
          capability: capStr as Capability,
          expiresAt,
          sessionId: entry.sessionId,
          origin: 'background-relay',
        })
      }
    }

    if (!isApprovalResume) {
      if (!entry.relay.epochSessions.includes(entry.sessionId)) {
        entry.relay.epochSessions.push(entry.sessionId)
      }
      safeReleaseSession(entry.sessionId)
      const latestCp = deps.ledger.latestCheckpoint(entry.taskId)
      if (latestCp !== undefined) {
        entry.relay.hardConstraints = [...new Set([...latestCp.hardConstraints, ...entry.relay.hardConstraints])]
        entry.relay.completedMilestones = [...latestCp.completedMilestones]
        entry.relay.artifacts = [...latestCp.artifacts]
        entry.relay.tombstones = [...latestCp.tombstones]
        if (entry.relay.lastCheckpointId !== latestCp.checkpointId) entry.relay.nextAction = latestCp.nextAction
        entry.relay.lastCheckpointId = latestCp.checkpointId
        entry.relay.lastProgressSignature = latestCp.progressSignature
        entry.relay.lastTrigger = latestCp.trigger
        entry.relay.currentEpoch = Math.max(entry.relay.currentEpoch, latestCp.epoch + 1)
      }
      if (typeof opts?.maxEpochs === 'number' && opts.maxEpochs >= entry.relay.currentEpoch) {
        entry.relay.maxEpochs = Math.floor(opts.maxEpochs)
      } else if (entry.relay.currentEpoch > entry.relay.maxEpochs) {
        entry.relay.maxEpochs = entry.relay.currentEpoch + 3
      }
      entry.relay.stagnantEpochs = 0
      entry.needsResume = false
      entry.hadSessionCreated = false
    } else {
      entry.needsResume = true
    }

    if (opts?.evaluateEpoch !== undefined) {
      entry.relayEvaluator = opts.evaluateEpoch
    }

    let resolveDone!: (snap: BackgroundJob) => void
    const donePromise = new Promise<BackgroundJob>((resolve) => { resolveDone = resolve })

    const fallbackRejection = !isApprovalResume && taskSnap.lastRejection !== undefined && taskSnap.lastRejection.trim() !== ''
      ? `上次验收驳回待修项：${taskSnap.lastRejection}`
      : undefined

    entry.status = 'queued'
    entry.stoppedEarly = false
    entry.error = undefined
    entry.actionCard = undefined
    entry.epochInterrupt = undefined
    entry.finishedAtMs = undefined
    entry.abortController = new AbortController()
    entry.resumePrompt = opts?.prompt !== undefined && opts.prompt.trim() !== ''
      ? opts.prompt.trim()
      : (isApprovalResume ? DEFAULT_RESUME_PROMPT : fallbackRejection)
    entry.donePromise = donePromise
    entry.resolveDone = resolveDone

    persistJob(entry)
    queue.push(jobId)
    pump()
    return cloneJob(entry)
  }

  return {
    submit(input: SubmitBackgroundJobInput): BackgroundJob {
      if (disposed) {
        throw new Error('background-actors: pool has been disposed')
      }
      if (typeof input.prompt !== 'string' || input.prompt.trim() === '') {
        throw new Error('background-actors: prompt 必须是非空字符串')
      }
      if (deps.authority.isSubagentSession(input.parentSessionId)) {
        throw new Error('FORBIDDEN: 子会话不可派生后台任务（深度上限 1）')
      }
      const taskSnap = deps.ledger.get(input.taskId)
      if (taskSnap === null) {
        throw new Error(`background-actors: task ${input.taskId} does not exist`)
      }
      if (taskSnap.phase !== 'active') {
        throw new Error(`background-actors: task ${input.taskId} is '${taskSnap.phase}', must be 'active'`)
      }

      const rawJobId = input.jobId ?? `bg-${randomUUID().replace(/-/g, '').slice(0, 12)}`
      const plan = planSubtask(deps.workspace, rawJobId)
      if (jobs.has(rawJobId)) {
        throw new Error(`background-actors: duplicate jobId ${rawJobId}`)
      }

      let resolveDone!: (snap: BackgroundJob) => void
      const donePromise = new Promise<BackgroundJob>((resolve) => { resolveDone = resolve })

      const entry: InternalJob = {
        jobId: rawJobId,
        taskId: input.taskId,
        sessionId: plan.sessionId,
        parentSessionId: input.parentSessionId,
        workDir: plan.dir,
        prompt: input.prompt,
        status: 'queued',
        createdAtMs: Date.now(),
        donePromise,
        resolveDone,
        abortController: new AbortController(),
        stoppedEarly: false,
        hadSessionCreated: false,
        needsResume: false,
      }
      jobs.set(rawJobId, entry)
      sessionToTaskId.set(entry.sessionId, entry.taskId)
      persistJob(entry)
      queue.push(rawJobId)
      pump()
      return cloneJob(entry)
    },

    submitRelay(input: SubmitRelayJobInput): BackgroundJob {
      if (disposed) {
        throw new Error('background-actors: pool has been disposed')
      }
      if (typeof input.prompt !== 'string' || input.prompt.trim() === '') {
        throw new Error('background-actors: prompt 必须是非空字符串')
      }
      if (!Array.isArray(input.hardConstraints)) {
        throw new Error('background-actors: hardConstraints 必须是字符串数组')
      }
      if (deps.authority.isSubagentSession(input.parentSessionId)) {
        throw new Error('FORBIDDEN: 子会话不可派生后台接力任务（深度上限 1）')
      }
      const taskSnap = deps.ledger.get(input.taskId)
      if (taskSnap === null) {
        throw new Error(`background-actors: task ${input.taskId} does not exist`)
      }
      if (taskSnap.phase !== 'active') {
        throw new Error(`background-actors: task ${input.taskId} is '${taskSnap.phase}', must be 'active'`)
      }

      if (usageExceeded(taskSnap.usage, taskSnap.budget).length) {
        throw new Error('父任务已超出预算，请调整预算后再启动接力')
      }
      // 任务的检查点只有一条父链。并发写入或绕过挂起作业都会破坏换棒语义。
      for (const other of jobs.values()) {
        if (other.taskId === input.taskId && other.relay && !isTerminalStatus(other.status)) {
          throw new Error('此任务已有未结束的长程接力，请查看进度或恢复原作业')
        }
      }
      const rawJobId = input.jobId ?? `relay-${randomUUID().replace(/-/g, '').slice(0, 12)}`
      const plan = planSubtask(deps.workspace, rawJobId)
      if (jobs.has(rawJobId)) {
        throw new Error(`background-actors: duplicate jobId ${rawJobId}`)
      }

      const existingCp = deps.ledger.latestCheckpoint(input.taskId)
      const relay = createInitialRelayState(input, {
        ...(existingCp === undefined ? {} : { existingCheckpoint: existingCp }),
        localOnly: deps.authority.isTaskLocalOnly(input.taskId) || deps.authority.isSessionLocalOnly(input.parentSessionId),
        tainted: deps.authority.isSessionTainted(input.parentSessionId),
      })
      const firstSessionId = allocateRelayEpochSessionId(rawJobId, relay.currentEpoch, relay)

      let resolveDone!: (snap: BackgroundJob) => void
      const donePromise = new Promise<BackgroundJob>((resolve) => { resolveDone = resolve })

      const entry: InternalJob = {
        jobId: rawJobId,
        taskId: input.taskId,
        sessionId: firstSessionId,
        parentSessionId: input.parentSessionId,
        workDir: plan.dir,
        prompt: input.prompt,
        status: 'queued',
        createdAtMs: Date.now(),
        donePromise,
        resolveDone,
        abortController: new AbortController(),
        stoppedEarly: false,
        hadSessionCreated: false,
        needsResume: false,
        relay,
        ...(input.evaluateEpoch === undefined ? {} : { relayEvaluator: input.evaluateEpoch }),
      }
      jobs.set(rawJobId, entry)
      sessionToTaskId.set(entry.sessionId, entry.taskId)
      persistJob(entry)
      queue.push(rawJobId)
      pump()
      return cloneJob(entry)
    },

    resumeRelay(jobId: string, opts?: ResumeRelayJobOptions): BackgroundJob {
      return resumeRelayInternal(jobId, opts)
    },

    resume(jobId: string, opts?: ResumeBackgroundJobOptions): BackgroundJob {
      const existing = jobs.get(jobId)
      if (existing?.relay !== undefined) {
        return resumeRelayInternal(jobId, opts)
      }
      if (disposed) {
        throw new Error('background-actors: pool has been disposed')
      }
      const entry = jobs.get(jobId)
      if (entry === undefined) {
        throw new Error(`background-actors: unknown jobId ${jobId}`)
      }
      if (entry.status !== 'blocked' && entry.status !== 'interrupted') {
        throw new Error(`background-actors: job ${jobId} is '${entry.status}', must be 'blocked' or 'interrupted' to resume`)
      }

      const taskSnap = deps.ledger.get(entry.taskId)
      if (taskSnap === null) {
        throw new Error(`background-actors: task ${entry.taskId} does not exist`)
      }
      if (taskSnap.phase === 'done' || taskSnap.phase === 'cancelled' || taskSnap.phase === 'stopped-by-owner') {
        throw new Error(`background-actors: task ${entry.taskId} is terminal '${taskSnap.phase}'`)
      }
      if (taskSnap.phase === 'blocked' && opts?.unblockTask !== false) {
        deps.ledger.unblock({ kind: 'owner' }, { id: taskSnap.id, revision: taskSnap.revision })
      }

      if (opts?.approveActionCard === true && entry.actionCard !== undefined) {
        if (!deps.authority.hasSessionScope(entry.sessionId)) {
          const plan = planSubtask(deps.workspace, entry.jobId)
          ensureSubtaskDir(plan)
          deps.authority.registerSessionRoots(entry.sessionId, [plan.dir], entry.parentSessionId)
        }
        const ttl = opts.grantTtlMs === undefined ? DEFAULT_GRANT_TTL_MS : opts.grantTtlMs
        const expiresAt = ttl === null ? null : Date.now() + Math.max(1_000, ttl)
        for (const capStr of entry.actionCard.capabilities) {
          if (!isCapabilityGrantable(capStr)) continue
          deps.authority.issueGrant({
            subject: 'model',
            capability: capStr as Capability,
            expiresAt,
            sessionId: entry.sessionId,
            origin: 'background-relay',
          })
        }
      }

      let resolveDone!: (snap: BackgroundJob) => void
      const donePromise = new Promise<BackgroundJob>((resolve) => { resolveDone = resolve })

      entry.status = 'queued'
      entry.stoppedEarly = false
      entry.error = undefined
      entry.actionCard = undefined
      entry.finishedAtMs = undefined
      entry.abortController = new AbortController()
      entry.needsResume = true
      entry.resumePrompt = opts?.prompt !== undefined && opts.prompt.trim() !== ''
        ? opts.prompt.trim()
        : DEFAULT_RESUME_PROMPT
      entry.donePromise = donePromise
      entry.resolveDone = resolveDone

      persistJob(entry)
      queue.push(jobId)
      pump()
      return cloneJob(entry)
    },

    handleUnauthorized(req: BackgroundUnauthorizedEvent): boolean {
      const jobId = sessionToJob.get(req.sessionId)
      if (jobId === undefined) return false
      const entry = jobs.get(jobId)
      if (entry === undefined) return false
      if (entry.status === 'blocked') return true

      entry.status = 'blocked'
      entry.stoppedEarly = true
      entry.finishedAtMs = Date.now()

      try {
        deps.ledger.blockForApproval(entry.taskId, {
          code: 'approval-required',
          message: `${req.tool}: ${req.reason}`,
        })
      } catch (error) {
        log(`[voidia] background-actor blockForApproval failed: ${formatUnknownError(error)}`)
      }

      const card: BackgroundActionCard = {
        cardId: `card-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        taskId: entry.taskId,
        sessionId: entry.sessionId,
        tool: req.tool,
        capabilities: [...req.capabilities],
        reason: req.reason,
        phase: 'blocked',
        createdAtMs: Date.now(),
      }
      entry.actionCard = card
      persistJob(entry)
      emitCard(card)

      try {
        entry.handle?.agent.cancel?.({ kind: 'system' })
      } catch { /* cancel 失败不阻断挂起收敛 */ }
      entry.abortController.abort(new Error('background-actor blocked by authority'))
      entry.signalStop?.()
      return true
    },

    handleLoopSuspected(e: SuspectEvent): boolean {
      const jobId = sessionToJob.get(e.sessionId)
      if (jobId === undefined) return false
      const entry = jobs.get(jobId)
      if (entry === undefined || entry.status !== 'running') return false

      const reason = `tool loop suspected: ${e.tool} repeated ${e.count}x (${e.fingerprint})`
      if (entry.relay !== undefined) {
        if (entry.epochInterrupt !== undefined) return true
        entry.epochInterrupt = { trigger: 'loop-poisoned', reason, loopEvent: e }
        try {
          entry.handle?.agent.cancel?.({ kind: 'system' })
        } catch { /* ignore */ }
        entry.signalEpochInterrupt?.()
        return true
      }

      entry.stoppedEarly = true
      entry.status = 'failed'
      entry.error = reason
      entry.finishedAtMs = Date.now()
      persistJob(entry)

      try {
        entry.handle?.agent.cancel?.({ kind: 'system' })
      } catch { /* ignore */ }
      entry.abortController.abort(new Error(entry.error))
      entry.signalStop?.()
      return true
    },

    handleBranchFalsified(info: {
      taskId: TaskId
      runId: string
      branchId: string
      angle?: string
      outcome?: string
    }): number {
      let count = 0
      for (const entry of jobs.values()) {
        if (entry.taskId !== info.taskId || entry.relay === undefined || entry.status !== 'running') continue
        if (entry.epochInterrupt !== undefined) continue
        const angle = info.angle === undefined || info.angle.trim() === '' ? '' : ` (${info.angle.trim()})`
        const outcome = info.outcome === undefined || info.outcome.trim() === '' ? '' : ` [${info.outcome.trim()}]`
        entry.epochInterrupt = {
          trigger: 'branch-falsified',
          reason: `branch-falsified: ${info.runId}/${info.branchId}${angle}${outcome}`,
        }
        try {
          entry.handle?.agent.cancel?.({ kind: 'system' })
        } catch { /* ignore */ }
        entry.signalEpochInterrupt?.()
        count += 1
      }
      return count
    },

    handleCompactionPressure(info: CompactionPressureEvent): boolean {
      const jobId = sessionToJob.get(info.sessionId)
      if (jobId === undefined) return false
      const entry = jobs.get(jobId)
      if (entry === undefined || entry.relay === undefined || entry.status !== 'running') return false
      if (entry.epochInterrupt !== undefined) return true

      const ctxInfo = info.contextWindow !== undefined ? ` (${info.usedTokens}/${info.contextWindow} tok)` : ` (${info.usedTokens} tok)`
      entry.epochInterrupt = {
        trigger: 'compaction-pressure',
        reason: `compaction-pressure${ctxInfo}: ${info.reason ?? 'context threshold reached'}`,
      }
      try {
        entry.handle?.agent.cancel?.({ kind: 'system' })
      } catch { /* ignore */ }
      entry.signalEpochInterrupt?.()
      return true
    },

    getRelayState(jobId: string): RelayJobState | undefined {
      const entry = jobs.get(jobId)
      if (entry?.relay === undefined) return undefined
      return {
        ...entry.relay,
        hardConstraints: [...entry.relay.hardConstraints],
        completedMilestones: [...entry.relay.completedMilestones],
        artifacts: [...entry.relay.artifacts],
        tombstones: [...entry.relay.tombstones],
        epochSessions: [...entry.relay.epochSessions],
      }
    },

    handleTaskBudgetExceeded(taskId: TaskId, reason?: string): number {
      let count = 0
      const msg = reason?.trim() || 'task budget exceeded'
      for (const e of [...jobs.values()]) {
        if (e.taskId !== taskId) continue
        if (isTerminalStatus(e.status)) continue
        if (e.relay === undefined) {
          if (cancelInternal(e.jobId, msg)) count += 1
          continue
        }
        if (e.status === 'blocked') continue
        if (e.status === 'queued') {
          const qIdx = queue.indexOf(e.jobId)
          if (qIdx >= 0) queue.splice(qIdx, 1)
          e.status = 'blocked'
          e.error = msg
          e.finishedAtMs = Date.now()
          persistJob(e)
          e.resolveDone(cloneJob(e))
          count += 1
          continue
        }
        if (e.status === 'running') {
          if (e.epochInterrupt === undefined) {
            e.epochInterrupt = {
              trigger: 'subgoal-verified',
              reason: msg,
              budgetExceeded: true,
            }
          }
          try { e.handle?.agent.cancel?.({ kind: 'system' }) } catch { /* ignore */ }
          e.signalEpochInterrupt?.()
          count += 1
        }
      }
      return count
    },

    cancelByTask(taskId: TaskId, reason?: string): number {
      let count = 0
      for (const e of [...jobs.values()]) {
        if (e.taskId !== taskId) continue
        if (cancelInternal(e.jobId, reason)) count += 1
      }
      return count
    },

    taskIdForSession(sessionId: string): TaskId | undefined {
      return sessionToTaskId.get(sessionId)
    },

    hasActiveWork(): boolean {
      return runningCount > 0 || queue.length > 0
    },

    isBackgroundSession(sessionId: string): boolean {
      return sessionToJob.has(sessionId)
    },

    get(jobId: string): BackgroundJob | undefined {
      const e = jobs.get(jobId)
      return e === undefined ? undefined : cloneJob(e)
    },

    list(): BackgroundJob[] {
      return [...jobs.values()].map(cloneJob)
    },

    waitFor(jobId: string): Promise<BackgroundJob> {
      const e = jobs.get(jobId)
      if (e === undefined) {
        return Promise.reject(new Error(`background-actors: unknown jobId ${jobId}`))
      }
      return e.donePromise
    },

    onActionCard(fn: (card: BackgroundActionCard) => void): () => void {
      cardListeners.add(fn)
      return () => { cardListeners.delete(fn) }
    },

    cancel(jobId: string): boolean {
      return cancelInternal(jobId)
    },

    async dispose(): Promise<void> {
      disposed = true
      for (const jid of queue.splice(0)) {
        const e = jobs.get(jid)
        if (e !== undefined && e.status === 'queued') {
          e.stoppedEarly = true
          e.status = 'cancelled'
          e.finishedAtMs = Date.now()
          e.abortController.abort(new Error('background-actor pool disposed'))
          safeReleaseSession(e.sessionId)
          persistJob(e)
          e.resolveDone(cloneJob(e))
        }
      }
      const inflight: Promise<BackgroundJob>[] = []
      for (const e of jobs.values()) {
        if (e.status === 'running') {
          e.stoppedEarly = true
          e.abortController.abort(new Error('background-actor pool disposed'))
          try { e.handle?.agent.cancel?.({ kind: 'system' }) } catch { /* ignore */ }
          e.signalStop?.()
          inflight.push(e.donePromise)
        }
      }
      if (inflight.length > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            Promise.all(inflight).then(() => undefined),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, DISPOSE_WAIT_MS)
              timer.unref?.()
            }),
          ])
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
      }
      cardListeners.clear()
    },
  }
}
