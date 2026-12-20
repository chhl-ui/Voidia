/**
 * Stage E1 · 探索分支入队、执行、修复与资源生命周期子模块（runner-branch-exec）。
 */
import { formatUnknownError } from '../core/error-text.ts'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveWorkspacePath } from '../authority/index.ts'
import type { TaskId, TaskSnapshot } from '../ledger/index.ts'
import { assistantAfterSeq, waitIdle } from '../runtime/execution/agent-turn.ts'
import { acquireWorkerResources, type WorkerResourceLease } from '../runtime/execution/resource-broker.ts'
import { ensureSubtaskDir, planSubtask, TASK_ID } from '../runtime/workers/subtask.ts'
import {
  createWorkerAgent,
  createWorkerUserMessage,
  type WorkerAgentHandle,
  type WorkerAgentsService,
} from '../runtime/workers/worker-agent.ts'
import { resolveProfileAllowedTools, resolveWorkerProfile } from '../runtime/workers/worker-profiles.ts'
import { L0_SAFE_SUBTASK_TOOLS } from '../skills/policy-bundle.ts'
import { buildRepairInstruction, listRaceSiblingsToPrune } from './orchestrator.ts'
import { isBranchTerminal, writeTerminalHandoffIfSilent } from './runner-artifacts.ts'
import { buildBranchPrompt } from './runner-prompt.ts'
import type { ExplorationRunnerDeps, LiveBranchState } from './runner-types.ts'
import {
  extractBranchFailureTombstone,
  validateFalsificationCriterion,
} from './tombstone.ts'
import {
  MIN_EXPLORATION_BRANCH_TIMEOUT_MS,
  SCOUT_ALLOWED_TOOLS,
  type BranchSpec,
  type BranchStatus,
  type ExplorationBranch,
  type ExplorationRun,
} from './types.ts'
import {
  captureWorktreeDiff,
  cleanupBranchWorktree,
  createBranchWorktree,
  detectGitRepoRoot,
  type WorktreeDiffSnapshot,
} from './worktree.ts'

export interface BranchExecRuntime {
  deps: ExplorationRunnerDeps
  log: (msg: string) => void
  defaultBranchTimeoutMs: number
  summaryWaitMs: number
  isDisposed: () => boolean
  liveBranches: Map<string, LiveBranchState>
  sessionToBranchId: Map<string, string>
  sessionToRunId: Map<string, string>
  sessionToTaskId: Map<string, TaskId>
  queue: string[]
  emitProgress: (runId: string, force?: boolean) => void
  onBranchDropped: () => void
  onBranchFinalized: (runId: string) => void
}

const SAFE_SUBTASK_SET = new Set<string>(L0_SAFE_SUBTASK_TOOLS)

export function resolveBranchExecutionTimeoutMs(opts: {
  remainingWallMs: number
  configuredBranchTimeoutMs: number
  activeBranchCount: number
  maxConcurrent: number
}): number {
  const remainingWallMs = Math.max(0, Math.floor(opts.remainingWallMs))
  const configured = Math.max(1, Math.floor(opts.configuredBranchTimeoutMs))
  const activeCount = Math.max(1, Math.floor(opts.activeBranchCount))
  const concurrent = Math.max(1, Math.floor(opts.maxConcurrent))
  const waves = Math.max(1, Math.ceil(activeCount / concurrent))
  const fairShareMs = Math.floor(remainingWallMs / waves)
  return Math.max(0, Math.min(configured, remainingWallMs, fairShareMs))
}

function sanitizeSubtaskKey(runId: string, branchId: string): string {
  const combined = `${runId}-${branchId}`.replace(/[^A-Za-z0-9_-]/g, '_')
  if (TASK_ID.test(combined)) return combined
  return `exp-${combined.slice(0, 60)}`
}

const resolveDeepAllowedTools = (deps: Pick<ExplorationRunnerDeps, 'allowedTools'>): readonly string[] => {
  const base = deps.allowedTools === undefined
    ? [...L0_SAFE_SUBTASK_TOOLS]
    : deps.allowedTools.filter((n) => SAFE_SUBTASK_SET.has(n))
  const merged = new Set(base)
  merged.add('voidia_board_post')
  merged.add('voidia_board_read')
  return [...merged]
}

async function readSummaryBestEffort(
    rt: Pick<BranchExecRuntime, 'deps' | 'summaryWaitMs' | 'isDisposed'>,
    sessionId: string, signal: AbortSignal): Promise<string> {
  const first = assistantAfterSeq(rt.deps.dataRoot, sessionId, 0)
  if (first.text.trim() !== '') return first.text
  if (rt.summaryWaitMs <= 0) return ''

  let lastSeq = first.seq
  let quietTicks = 0
  const deadline = Date.now() + rt.summaryWaitMs
  const emptyDeadline = Date.now() + Math.min(rt.summaryWaitMs, 150)

  while (Date.now() < deadline) {
    if (signal.aborted || rt.isDisposed()) break
    const read = assistantAfterSeq(rt.deps.dataRoot, sessionId, 0)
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

export function safeReleaseSession(
    deps: Pick<ExplorationRunnerDeps, 'authority'>,
    sessionId: string): void {
  try {
    if (deps.authority.hasSessionScope(sessionId)) {
      deps.authority.releaseSession(sessionId)
    }
  } catch { /* ignore */ }
}

function recordEpisodeLinkIfPresent(
    rt: Pick<BranchExecRuntime, 'deps' | 'log'>,
    branch: ExplorationBranch): void {
  try {
    const epId = rt.deps.lastEpisodeIdForSession?.(branch.sessionId)
    if (epId === undefined) return
    const outcome = branch.status === 'pruned'
      ? 'pruned'
      : branch.status === 'failed'
        ? 'failed'
        : 'completed'
    rt.deps.store.linkEpisode({
      episodeId: epId,
      runId: branch.runId,
      branchId: branch.branchId,
      branchRole: branch.role,
      branchOutcome: outcome,
      createdAtMs: Date.now(),
    })
  } catch (error) {
    rt.log(`[voidia] exploration-runner linkEpisode failed: ${formatUnknownError(error)}`)
  }
}

export async function executeBranch(
    rt: BranchExecRuntime,
    branchId: string, admittedAtMs: number): Promise<void> {
  const branch = rt.deps.store.getBranch(branchId)
  if (branch === undefined) {
    rt.onBranchDropped()
    return
  }
  const run = rt.deps.store.getRun(branch.runId)
  if (run === undefined) {
    rt.onBranchDropped()
    return
  }

  const abortController = new AbortController()
  const live: LiveBranchState = {
    branch: { ...branch },
    abortController,
    stoppedEarly: false,
  }
  rt.liveBranches.set(branch.sessionId, live)

  let resourceLease: WorkerResourceLease | undefined
  let handle: WorkerAgentHandle | undefined

  try {
    if (rt.isDisposed() || run.phase === 'cancelled' || live.stoppedEarly) {
      live.branch.status = 'pruned'
      live.branch.errorCode = live.branch.errorCode ?? 'cancelled-before-start'
      live.branch.finishedAtMs = Date.now()
      live.branch.updatedAtMs = live.branch.finishedAtMs
      return
    }

    if (run.spentUsd >= run.budget.maxTotalCostUsd) {
      live.branch.status = 'pruned'
      live.branch.errorCode = 'budget-exceeded'
      live.branch.finishedAtMs = Date.now()
      live.branch.updatedAtMs = live.branch.finishedAtMs
      return
    }

    const wallDeadlineMs = run.createdAtMs + run.budget.maxWallMs
    let remainingWallMs = wallDeadlineMs - Date.now()
    if (remainingWallMs <= 0) {
      live.branch.status = 'failed'
      live.branch.errorCode = 'wall-clock-exceeded'
      live.branch.finishedAtMs = Date.now()
      live.branch.updatedAtMs = live.branch.finishedAtMs
      return
    }

    live.branch.queueWaitMs = Math.max(0, admittedAtMs - branch.createdAtMs)
    const activeOrQueuedCount = Math.max(
      1,
      rt.deps.store.listBranches(run.runId).filter((b) => b.status === 'queued' || b.status === 'running').length,
    )
    const resolvedRoute = rt.deps.resolveWorkerRoute !== undefined
      ? rt.deps.resolveWorkerRoute({
          profile: branch.profile,
          role: branch.role === 'scout' ? 'scout' : 'deep',
          requestedRoute: branch.requestedRoute,
          concurrencyHint: activeOrQueuedCount,
        })
      : {
          target: (rt.deps.isLocalBackend === true ? 'local' : 'cloud') as 'local' | 'cloud',
          provider: rt.deps.provider,
          model: rt.deps.model,
          isLocal: rt.deps.isLocalBackend === true,
          reason: 'runner-default',
        }
    live.branch.routeTarget = resolvedRoute.target
    live.branch.resolvedModel = resolvedRoute.model

    const shouldUseGpuMutex = rt.deps.resolveWorkerRoute !== undefined
      ? (resolvedRoute.isLocal && rt.deps.gpuMutex !== undefined)
      : (rt.deps.gpuMutex !== undefined)
    const resourceResult = await acquireWorkerResources({
      ...(shouldUseGpuMutex ? { gpuMutex: rt.deps.gpuMutex } : {}),
      ...(rt.deps.arbiter === undefined ? {} : { arbiter: rt.deps.arbiter }),
      lane: 'background-task',
      label: `exp:${branch.branchId}`,
      signal: abortController.signal,
      wallDeadlineMs,
    })
    live.branch.resourceWaitMs = resourceResult.timing.totalWaitMs
    if (!resourceResult.ok) {
      if (live.branch.status === 'queued') {
        if (resourceResult.kind === 'wall-clock-exceeded') {
          live.branch.status = 'failed'
          live.branch.errorCode = 'wall-clock-exceeded'
        } else if (resourceResult.kind === 'arbiter-rejected') {
          live.branch.status = 'failed'
          live.branch.errorCode = resourceResult.reason ?? 'arbiter-rejected'
        } else {
          live.branch.status = 'pruned'
          live.branch.errorCode = live.branch.errorCode ?? 'aborted-before-start'
        }
        live.branch.finishedAtMs = Date.now()
        live.branch.updatedAtMs = live.branch.finishedAtMs
      }
      return
    }
    resourceLease = resourceResult.lease

    remainingWallMs = wallDeadlineMs - Date.now()
    if (remainingWallMs <= 0) {
      live.branch.status = 'failed'
      live.branch.errorCode = 'wall-clock-exceeded'
      live.branch.finishedAtMs = Date.now()
      live.branch.updatedAtMs = live.branch.finishedAtMs
      return
    }

    if (rt.isDisposed() || live.stoppedEarly) {
      if (live.branch.status === 'queued') {
        live.branch.status = 'pruned'
        live.branch.finishedAtMs = Date.now()
        live.branch.updatedAtMs = live.branch.finishedAtMs
      }
      return
    }

    const setupStartedAtMs = Date.now()
    const agents = rt.deps.ctx.get('agents') as WorkerAgentsService | undefined
    if (agents === undefined) {
      throw new Error('exploration-runner: agents service unavailable')
    }

    if (branch.worktreePath !== undefined) {
      if (!existsSync(join(branch.worktreePath, '.git'))) {
        const createWt = rt.deps.worktreeOps?.create ?? createBranchWorktree
        await createWt({
          workspace: rt.deps.workspace,
          targetDir: branch.worktreePath,
          backend: rt.deps.sandboxBackend ?? 'local',
          ...(rt.deps.appContainerSid === undefined ? {} : { containerSid: rt.deps.appContainerSid }),
        })
      }
    } else {
      ensureSubtaskDir({ taskId: branch.branchId, sessionId: branch.sessionId, dir: branch.workDir })
    }

    const nowMs = Date.now()
    live.branch.status = 'running'
    live.branch.startedAtMs = nowMs
    live.branch.updatedAtMs = nowMs
    rt.deps.store.upsertBranch(live.branch)
    rt.emitProgress(run.runId)

    if (!rt.deps.authority.hasSessionScope(branch.sessionId)) {
      rt.deps.authority.registerSessionRoots(branch.sessionId, [branch.workDir], run.parentSessionId)
    }

    const workerProfile = resolveWorkerProfile({
      profile: branch.profile,
      role: branch.role === 'scout' ? 'scout' : 'deep',
    })
    const allowedTools = branch.role === 'scout' && branch.profile === undefined
      ? [...SCOUT_ALLOWED_TOOLS]
      : branch.profile !== undefined
        ? resolveProfileAllowedTools(workerProfile, rt.deps.allowedTools)
        : resolveDeepAllowedTools(rt.deps)

    handle = await createWorkerAgent({
      agents,
      sessionId: branch.sessionId,
      cwd: branch.role === 'scout' ? rt.deps.workspace : branch.workDir,
      parentSessionId: run.parentSessionId,
      provider: resolvedRoute.provider,
      model: resolvedRoute.model,
      allowedTools,
      role: branch.role === 'scout' ? 'scout' : 'deep',
      profile: workerProfile.id,
      ...(resolvedRoute.reasoningEffort === undefined ? {} : { reasoningEffort: resolvedRoute.reasoningEffort }),
      ...(rt.deps.onSessionRoute === undefined ? {} : { onSessionRoute: rt.deps.onSessionRoute }),
    })
    live.handle = handle
    live.branch.setupMs = Math.max(0, Date.now() - setupStartedAtMs)

    if (live.stoppedEarly || rt.isDisposed()) {
      if (live.branch.status === 'running') {
        live.branch.status = 'pruned'
        live.branch.finishedAtMs = Date.now()
        live.branch.updatedAtMs = live.branch.finishedAtMs
      }
      return
    }

    remainingWallMs = wallDeadlineMs - Date.now()
    if (remainingWallMs <= 0) {
      live.branch.status = 'failed'
      live.branch.errorCode = 'wall-clock-exceeded'
      live.branch.finishedAtMs = Date.now()
      live.branch.updatedAtMs = live.branch.finishedAtMs
      return
    }

    const stopPromise = new Promise<'stopped'>((resolve) => {
      live.signalStop = () => resolve('stopped')
      if (live.stoppedEarly) resolve('stopped')
    })

    const configuredBranchTimeoutMs = run.budget.branchTimeoutMs ?? rt.defaultBranchTimeoutMs
    const activeBranchCount = rt.deps.store.listBranches(run.runId)
      .filter((b) => b.status === 'queued' || b.status === 'running')
      .length
    const effectiveTimeoutMs = resolveBranchExecutionTimeoutMs({
      remainingWallMs,
      configuredBranchTimeoutMs,
      activeBranchCount,
      maxConcurrent: run.budget.maxConcurrent,
    })
    const minUsefulExecutionMs = Math.min(configuredBranchTimeoutMs, MIN_EXPLORATION_BRANCH_TIMEOUT_MS)
    if (effectiveTimeoutMs < minUsefulExecutionMs) {
      live.branch.status = 'failed'
      live.branch.errorCode = 'insufficient-branch-wall-share'
      live.branch.finishedAtMs = Date.now()
      live.branch.updatedAtMs = live.branch.finishedAtMs
      return
    }

    let branchTaskContext: Pick<TaskSnapshot, 'objective' | 'acceptance'> | undefined
    try {
      const task = rt.deps.ledger.get(run.taskId)
      branchTaskContext = { objective: task.objective, acceptance: task.acceptance }
    } catch {
      branchTaskContext = undefined
    }

    const priorTombstones = rt.deps.store
      .listTombstones(run.runId)
      .filter((tb) => tb.branchId !== live.branch.branchId)
    if (priorTombstones.some((tb) => tb.sourceTrust === 'external')) {
      try {
        rt.deps.authority.markSessionTainted(branch.sessionId, {
          source: `tombstone:${run.runId}`,
          note: 'injected external-tainted failure tombstone',
        })
      } catch { /* 污点标记失败不阻断分支启动 */ }
    }

    const executionStartedAtMs = Date.now()
    await Promise.resolve(handle.agent.followup(createWorkerUserMessage(
      buildBranchPrompt(run, live.branch, rt.deps.workspace, effectiveTimeoutMs, branchTaskContext, priorTombstones),
    )))

    remainingWallMs = wallDeadlineMs - Date.now()
    if (remainingWallMs <= 0) {
      live.branch.executionMs = Math.max(0, Date.now() - executionStartedAtMs)
      live.branch.status = 'failed'
      live.branch.errorCode = 'wall-clock-exceeded'
      live.branch.finishedAtMs = Date.now()
      live.branch.updatedAtMs = live.branch.finishedAtMs
      return
    }
    const outcome = await Promise.race([
      waitIdle(handle.agent, effectiveTimeoutMs, undefined, abortController.signal)
        .then((settled) => ({ kind: 'idle' as const, settled })),
      stopPromise.then(() => ({ kind: 'stopped' as const })),
    ])
    live.branch.executionMs = Math.max(0, Date.now() - executionStartedAtMs)

    const curSt = live.branch.status as BranchStatus
    if (curSt === 'blocked' || isBranchTerminal(curSt)) {
      live.branch.finishedAtMs ??= Date.now()
      live.branch.updatedAtMs = Date.now()
      return
    }
    if (outcome.kind === 'stopped' || rt.isDisposed()) {
      live.branch.status = 'pruned'
      live.branch.errorCode = live.branch.errorCode ?? 'stopped-early'
      live.branch.finishedAtMs = Date.now()
      live.branch.updatedAtMs = live.branch.finishedAtMs
      return
    }
    if (!outcome.settled) {
      live.branch.status = 'failed'
      live.branch.errorCode = 'branch-timeout'
      live.branch.finishedAtMs = Date.now()
      live.branch.updatedAtMs = live.branch.finishedAtMs
      return
    }

    live.branch.summary = await readSummaryBestEffort(rt, branch.sessionId, abortController.signal)
    if (live.stoppedEarly || isBranchTerminal(live.branch.status as BranchStatus)) {
      live.branch.finishedAtMs ??= Date.now()
      live.branch.updatedAtMs = Date.now()
      return
    }
    live.branch.status = 'completed'
    live.branch.finishedAtMs = Date.now()
    live.branch.updatedAtMs = live.branch.finishedAtMs
    if (run.strategy === 'race' && live.branch.role === 'deep') {
      const hasDeliverable = rt.deps.store.listBoardEntries(run.runId, { limit: 200 }).some(
        (e) => e.branchId === live.branch.branchId
          && (e.kind === 'artifact_candidate' || (e.kind === 'finding' && e.evidenceRefs.length > 0)),
      )
      if (hasDeliverable) {
        for (const sibling of listRaceSiblingsToPrune(rt.deps.store, run.runId, live.branch.branchId)) {
          const sibLive = rt.liveBranches.get(sibling.sessionId)
          const nowPrune = Date.now()
          if (sibLive !== undefined) {
            sibLive.stoppedEarly = true
            sibLive.branch.status = 'pruned'
            sibLive.branch.errorCode = `race-winner-settled:${live.branch.branchId}`
            sibLive.branch.finishedAtMs = nowPrune
            sibLive.branch.updatedAtMs = nowPrune
            try { sibLive.handle?.agent.cancel?.({ kind: 'system' }) } catch { /* ignore */ }
            sibLive.abortController.abort(new Error(`race-winner-settled:${live.branch.branchId}`))
            sibLive.signalStop?.()
            rt.deps.store.upsertBranch(sibLive.branch)
          } else {
            rt.deps.store.upsertBranch({
              ...sibling,
              status: 'pruned',
              errorCode: `race-winner-settled:${live.branch.branchId}`,
              finishedAtMs: nowPrune,
              updatedAtMs: nowPrune,
            })
          }
        }
        rt.emitProgress(run.runId, true)
      }
    }
  } catch (error) {
    if (live.branch.status !== 'blocked' && live.branch.status !== 'pruned' && live.branch.status !== 'failed') {
      live.branch.status = 'failed'
      live.branch.errorCode = error instanceof Error ? error.message.slice(0, 120) : String(error)
      live.branch.finishedAtMs = Date.now()
      live.branch.updatedAtMs = live.branch.finishedAtMs
    }
  } finally {
    rt.liveBranches.delete(branch.sessionId)
    live.handle = undefined
    if (handle !== undefined) {
      try { await handle.dispose() } catch { /* ignore */ }
    }
    try {
      rt.deps.store.upsertBranch(live.branch)
      writeTerminalHandoffIfSilent(rt.deps, rt.log, live.branch)
    } catch (error) {
      rt.log(`[voidia] exploration-runner persist branch failed: ${formatUnknownError(error)}`)
    }
    // F1：blocked / interrupted 保留子会话身份，仅终态释放
    if (isBranchTerminal(live.branch.status)) {
      const branchWasTainted = rt.deps.authority.isSessionTainted(branch.sessionId)
      safeReleaseSession(rt.deps, branch.sessionId)
      try {
        const boardEntries = rt.deps.store.listBoardEntries(branch.runId, { limit: 200 })
        const probeTombstone = extractBranchFailureTombstone({ branch: live.branch, boardEntries })
        if (probeTombstone !== undefined) {
          let diffSnapshot: WorktreeDiffSnapshot | undefined
          if (live.branch.worktreePath !== undefined) {
            try {
              const captureDiff = rt.deps.worktreeOps?.captureDiff ?? captureWorktreeDiff
              diffSnapshot = captureDiff(live.branch.worktreePath)
            } catch { /* diff 捕获失败不阻断墓碑落盘 */ }
            if (rt.deps.autoCleanupFailedWorktree !== false) {
              try {
                const detectRepo = rt.deps.worktreeOps?.detectRepoRoot ?? detectGitRepoRoot
                const repoRoot = detectRepo(rt.deps.workspace) ?? rt.deps.workspace
                const cleanupWt = rt.deps.worktreeOps?.cleanup ?? cleanupBranchWorktree
                const cleaned = cleanupWt(repoRoot, live.branch.worktreePath, { workspace: rt.deps.workspace })
                if (diffSnapshot === undefined && cleaned.diff !== undefined) {
                  diffSnapshot = cleaned.diff
                }
              } catch (cleanupErr) {
                rt.log(`[voidia] exploration-runner failed worktree cleanup failed (${branch.branchId}): ${formatUnknownError(cleanupErr)}`)
              }
            }
          }
          const extractedTombstone = diffSnapshot === undefined
            ? probeTombstone
            : (extractBranchFailureTombstone({ branch: live.branch, boardEntries, diffSnapshot }) ?? probeTombstone)
          const finalTombstone = branchWasTainted
            ? { ...extractedTombstone, sourceTrust: 'external' as const }
            : extractedTombstone
          rt.deps.store.appendTombstone(finalTombstone)
          try {
            rt.deps.onBranchFalsified?.({
              taskId: run.taskId,
              runId: branch.runId,
              branchId: branch.branchId,
              angle: branch.angle,
              outcome: finalTombstone.outcome,
            })
          } catch { /* relay 通知失败不阻断墓碑落盘 */ }
        }
      } catch (tombErr) {
        rt.log(`[voidia] exploration-runner tombstone extract failed (${branch.branchId}): ${formatUnknownError(tombErr)}`)
      }
    }
    recordEpisodeLinkIfPresent(rt, live.branch)
    resourceLease?.release()
    rt.onBranchFinalized(branch.runId)
  }
}

export function enqueueBranchSpecs(
    rt: Pick<BranchExecRuntime, 'deps' | 'sessionToBranchId' | 'sessionToRunId' | 'sessionToTaskId' | 'queue'>,
    run: ExplorationRun,
    specs: readonly BranchSpec[],
    existingBranches: readonly ExplorationBranch[],
    opts?: { strictFalsification?: boolean },
): ExplorationBranch[] {
  const usedAngles = new Set(existingBranches.map((b) => b.angle.trim().toLowerCase()))
  const created: ExplorationBranch[] = []
  const nowMs = Date.now()
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]!
    if (spec.role !== 'scout' && spec.role !== 'deep') {
      throw new Error(`exploration: invalid branch role '${String(spec.role)}'`)
    }
    const angle = typeof spec.angle === 'string' ? spec.angle.trim() : ''
    const prompt = typeof spec.prompt === 'string' ? spec.prompt.trim() : ''
    if (angle === '' || prompt === '') {
      throw new Error('exploration: every branch requires non-empty angle, falsificationCriterion, and prompt')
    }
    const falsification = validateFalsificationCriterion(spec.falsificationCriterion, {
      minLength: opts?.strictFalsification === true ? 4 : 1,
    })
    const normAngle = angle.toLowerCase()
    if (usedAngles.has(normAngle)) {
      throw new Error(`exploration: duplicate branch angle '${angle}' (angles must be mutually distinct)`)
    }
    usedAngles.add(normAngle)

    const branchId = spec.branchId?.trim()
      ? spec.branchId.trim()
      : `b${existingBranches.length + i + 1}-${randomUUID().replace(/-/g, '').slice(0, 6)}`
    const planKey = sanitizeSubtaskKey(run.runId, branchId)
    const plan = planSubtask(rt.deps.workspace, planKey)
    let worktreePath: string | undefined
    if (spec.isolation === 'worktree') {
      if (spec.role !== 'deep') {
        throw new Error("exploration: worktree isolation is only allowed for role='deep'")
      }
      const detectRepo = rt.deps.worktreeOps?.detectRepoRoot ?? detectGitRepoRoot
      if (detectRepo(rt.deps.workspace) === undefined) {
        throw new Error(`exploration: worktree isolation requires a git repository under ${rt.deps.workspace}`)
      }
      mkdirSync(dirname(plan.dir), { recursive: true })
      worktreePath = plan.dir
    } else {
      ensureSubtaskDir(plan)
    }

    const protectedRoots = rt.deps.authority.protectedRootPaths()
    const resolvedContextFiles = spec.contextFiles === undefined
      ? undefined
      : spec.contextFiles.map((p) => resolveWorkspacePath(p, {
        workspace: rt.deps.workspace,
        protectedRoots,
        paramName: 'contextFiles',
        label: '探索分支参考文件',
      }))

    const branch: ExplorationBranch = {
      branchId,
      runId: run.runId,
      role: spec.role,
      ...(spec.profile === undefined ? {} : { profile: spec.profile }),
      ...(spec.route === undefined ? {} : { requestedRoute: spec.route }),
      sessionId: plan.sessionId,
      workDir: plan.dir,
      ...(worktreePath === undefined ? {} : { worktreePath }),
      angle,
      falsificationCriterion: falsification,
      prompt,
      ...(resolvedContextFiles === undefined ? {} : { contextFiles: resolvedContextFiles }),
      status: 'queued',
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    }
    rt.deps.store.upsertBranch(branch)
    rt.sessionToBranchId.set(branch.sessionId, branch.branchId)
    rt.sessionToRunId.set(branch.sessionId, run.runId)
    rt.sessionToTaskId.set(branch.sessionId, run.taskId)
    rt.queue.push(branch.branchId)
    created.push(branch)
  }
  return created
}

export async function executeRepairBranch(
  rt: Pick<BranchExecRuntime, 'deps' | 'defaultBranchTimeoutMs' | 'summaryWaitMs' | 'isDisposed' | 'sessionToBranchId' | 'sessionToRunId' | 'sessionToTaskId'>,
  runId: string,
  branchId: string,
  feedback: string,
  timeoutMs?: number,
): Promise<{ ok: boolean; summary: string; artifactPaths?: string[] }> {
  if (rt.isDisposed()) throw new Error('exploration-runner: disposed')
  const run = rt.deps.store.getRun(runId)
  if (run === undefined) throw new Error(`exploration-runner: unknown run ${runId}`)
  const branch = rt.deps.store.getBranch(branchId)
  if (branch === undefined || branch.runId !== runId) {
    throw new Error(`exploration-runner: branch ${branchId} not found in run ${runId}`)
  }
  const agents = rt.deps.ctx.get('agents') as WorkerAgentsService | undefined
  if (agents === undefined) {
    throw new Error('exploration-runner: agents service unavailable')
  }
  const repairRound = (branch.repairRound ?? 0) + 1
  const repairSessionId = `${branch.sessionId}-r${repairRound}`
  const wallDeadlineMs = Math.min(
    run.createdAtMs + run.budget.maxWallMs,
    Date.now() + (timeoutMs ?? rt.defaultBranchTimeoutMs),
  )
  const resolvedRoute = rt.deps.resolveWorkerRoute !== undefined
    ? rt.deps.resolveWorkerRoute({
        profile: branch.profile,
        role: branch.role === 'scout' ? 'scout' : 'deep',
        requestedRoute: branch.requestedRoute,
      })
    : {
        target: (rt.deps.isLocalBackend === true ? 'local' : 'cloud') as 'local' | 'cloud',
        provider: rt.deps.provider,
        model: rt.deps.model,
        isLocal: rt.deps.isLocalBackend === true,
        reason: 'repair-default',
      }
  const shouldUseGpuMutex = rt.deps.resolveWorkerRoute !== undefined
    ? (resolvedRoute.isLocal && rt.deps.gpuMutex !== undefined)
    : (rt.deps.gpuMutex !== undefined)
  const resAcq = await acquireWorkerResources({
    ...(shouldUseGpuMutex ? { gpuMutex: rt.deps.gpuMutex } : {}),
    ...(rt.deps.arbiter === undefined ? {} : { arbiter: rt.deps.arbiter }),
    lane: 'background-task',
    label: `exp-repair:${branchId}`,
    wallDeadlineMs,
  })
  if (!resAcq.ok) {
    return { ok: false, summary: resAcq.message }
  }
  const lease = resAcq.lease
  let handle: WorkerAgentHandle | undefined
  try {
    if (!rt.deps.authority.hasSessionScope(repairSessionId)) {
      rt.deps.authority.registerSessionRoots(repairSessionId, [branch.workDir], run.parentSessionId)
    }
    const workerProfile = resolveWorkerProfile({
      profile: branch.profile,
      role: branch.role === 'scout' ? 'scout' : 'deep',
    })
    const allowedTools = branch.role === 'scout' && branch.profile === undefined
      ? [...SCOUT_ALLOWED_TOOLS]
      : branch.profile !== undefined
        ? resolveProfileAllowedTools(workerProfile, rt.deps.allowedTools)
        : resolveDeepAllowedTools(rt.deps)

    rt.sessionToBranchId.set(repairSessionId, branch.branchId)
    rt.sessionToRunId.set(repairSessionId, run.runId)
    rt.sessionToTaskId.set(repairSessionId, run.taskId)

    handle = await createWorkerAgent({
      agents,
      sessionId: repairSessionId,
      cwd: branch.workDir,
      parentSessionId: run.parentSessionId,
      provider: resolvedRoute.provider,
      model: resolvedRoute.model,
      allowedTools,
      role: branch.role === 'scout' ? 'scout' : 'deep',
      profile: workerProfile.id,
      ...(resolvedRoute.reasoningEffort === undefined ? {} : { reasoningEffort: resolvedRoute.reasoningEffort }),
      ...(rt.deps.onSessionRoute === undefined ? {} : { onSessionRoute: rt.deps.onSessionRoute }),
    })

    const repairPrompt = buildRepairInstruction(branch, feedback)
    await Promise.resolve(handle.agent.followup(createWorkerUserMessage(repairPrompt)))

    const settled = await waitIdle(handle.agent, Math.max(5_000, wallDeadlineMs - Date.now()))
    const summary = settled ? await readSummaryBestEffort(rt, repairSessionId, new AbortController().signal) : 'repair timeout'
    const updated: ExplorationBranch = {
      ...branch,
      repairRound,
      summary: summary || branch.summary,
      updatedAtMs: Date.now(),
    }
    rt.deps.store.upsertBranch(updated)
    const epId = rt.deps.lastEpisodeIdForSession?.(repairSessionId)
    if (epId !== undefined && epId.trim() !== '') {
      const prevEpId = rt.deps.lastEpisodeIdForSession?.(branch.sessionId)
      try {
        rt.deps.store.linkEpisode({
          episodeId: epId,
          runId: run.runId,
          branchId: branch.branchId,
          branchRole: branch.role,
          branchOutcome: settled ? 'completed' : 'failed',
          ...(prevEpId === undefined ? {} : { contrastWinnerEpisodeId: prevEpId }),
          createdAtMs: Date.now(),
        })
      } catch { /* ignore */ }
    }
    return { ok: settled, summary }
  } finally {
    if (handle !== undefined) {
      try { await handle.dispose() } catch { /* ignore */ }
    }
    safeReleaseSession(rt.deps, repairSessionId)
    lease.release()
  }
}
