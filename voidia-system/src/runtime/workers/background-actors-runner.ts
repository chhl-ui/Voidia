/**
 * background-actors.ts 的作业执行体：普通后台作业与接力作业。
 * 所有可变池状态经 BackgroundJobRunnerContext 注入，模块自身不持有池状态。
 */
import { formatUnknownError } from '../../core/error-text.ts'
import { createUserMessage } from '../execution/user-message.ts'
import { waitIdle } from '../execution/agent-turn.ts'
import { acquireWorkerResources, type WorkerResourceLease } from '../execution/resource-broker.ts'
import type { SuspectEvent } from '../execution/tool-loop-guard.ts'
import type { RelayTriggerKind, TaskId } from '../../ledger/index.ts'
import { ensureSubtaskDir, planSubtask } from './subtask.ts'
import {
  allocateRelayEpochSessionId,
  evaluateRelayHandoffGates,
  makeFailureTombstone,
  mergeArtifacts,
  mergeMilestones,
  mergeTombstones,
  parseRelayOutputDirectives,
  renderInitialRelayPrompt,
  renderRelayHandoffPrompt,
  scanWorkDirArtifacts,
} from './epoch-relay.ts'
import { cloneJob, isTerminalStatus } from './background-actors-helpers.ts'
import type { BackgroundActorPoolDeps, BackgroundJob, BackgroundJobStatus, InternalJob } from './background-actors-types.ts'
import { createWorkerAgent, resumeWorkerAgent, type WorkerAgentHandle, type WorkerAgentsService } from './worker-agent.ts'

export interface BackgroundJobRunnerContext {
  deps: BackgroundActorPoolDeps
  readonly disposed: boolean
  runningCount: number
  timeoutMs: number
  sessionToJob: Map<string, string>
  sessionToTaskId: Map<string, TaskId>
  persistJob(entry: InternalJob): void
  safeReleaseSession(sessionId: string): void
  readSummaryBestEffort(entry: InternalJob): Promise<string>
  pump: () => void
}

async function runRelayJob(ctx: BackgroundJobRunnerContext, entry: InternalJob): Promise<void> {
  const {
    deps, timeoutMs, sessionToJob, sessionToTaskId, persistJob, safeReleaseSession, readSummaryBestEffort, pump,
  } = ctx
    const relay = entry.relay!
    try {
      const agents = deps.ctx.get('agents') as WorkerAgentsService | undefined
      if (agents === undefined) {
        throw new Error('background-actors: agents service unavailable')
      }
      const plan = planSubtask(deps.workspace, entry.jobId)
      ensureSubtaskDir(plan)

      while (!ctx.disposed && !entry.stoppedEarly) {
        const taskSnap = deps.ledger.get(entry.taskId)
        if (taskSnap.phase === 'done') {
          entry.status = 'completed'
          entry.finishedAtMs = Date.now()
          return
        }
        if (taskSnap.phase === 'cancelled' || taskSnap.phase === 'stopped-by-owner') {
          entry.status = 'cancelled'
          entry.finishedAtMs = Date.now()
          return
        }
        if (taskSnap.phase === 'blocked') {
          entry.status = 'blocked'
          entry.error = taskSnap.blockedReason?.message ?? 'task is blocked'
          entry.finishedAtMs = Date.now()
          return
        }

        const isLocalOnly = Boolean(
          relay.localOnly
          || deps.authority.isTaskLocalOnly(entry.taskId)
          || deps.authority.isSessionLocalOnly(entry.parentSessionId),
        )
        if (isLocalOnly) relay.localOnly = true

        const resolvedRoute = deps.resolveWorkerRoute?.({
          profile: 'analyst',
          role: 'background',
          ...(isLocalOnly ? { requestedRoute: 'local' as const } : {}),
        }) ?? {
          target: 'local' as const,
          provider: deps.provider,
          model: deps.model,
          isLocal: true,
          reason: 'background-default',
        }
        const resourceResult = await acquireWorkerResources({
          ...(resolvedRoute.isLocal && deps.gpuMutex !== undefined ? { gpuMutex: deps.gpuMutex } : {}),
          ...(deps.arbiter === undefined ? {} : { arbiter: deps.arbiter }),
          lane: 'background-task',
          label: `${entry.jobId}-e${relay.currentEpoch}`,
          signal: entry.abortController.signal,
        })
        if (!resourceResult.ok) {
          const st = entry.status as BackgroundJobStatus
          if (st !== 'cancelled' && st !== 'blocked' && st !== 'failed') {
            entry.status = resourceResult.kind === 'arbiter-rejected' ? 'failed' : 'cancelled'
            entry.error = resourceResult.message
            entry.finishedAtMs = Date.now()
          }
          return
        }

        const resourceLease = resourceResult.lease
        let handle: WorkerAgentHandle | undefined
        const reusingBlockedSession = entry.needsResume && entry.hadSessionCreated
        const epochSessionId = reusingBlockedSession
          ? entry.sessionId
          : allocateRelayEpochSessionId(entry.jobId, relay.currentEpoch, relay)
        const epochAbort = new AbortController()
        const onParentAbort = () => { epochAbort.abort(entry.abortController.signal.reason) }
        if (entry.abortController.signal.aborted) {
          epochAbort.abort(entry.abortController.signal.reason)
        } else {
          entry.abortController.signal.addEventListener('abort', onParentAbort, { once: true })
        }

        let epochSummary = ''
        let interruptedInfo: { trigger: RelayTriggerKind; reason: string; loopEvent?: SuspectEvent; budgetExceeded?: boolean } | undefined
        let blockedThisEpoch = false

        try {
          if (ctx.disposed || entry.stoppedEarly) {
            if (entry.status !== 'cancelled' && entry.status !== 'blocked' && entry.status !== 'failed') {
              entry.status = 'cancelled'
              entry.finishedAtMs = Date.now()
            }
            return
          }

          entry.status = 'running'
          entry.startedAtMs ??= Date.now()
          entry.sessionId = epochSessionId
          entry.epochInterrupt = undefined
          if (!relay.epochSessions.includes(epochSessionId)) {
            relay.epochSessions.push(epochSessionId)
          }
          sessionToJob.set(epochSessionId, entry.jobId)
          sessionToTaskId.set(epochSessionId, entry.taskId)

          if (!deps.authority.hasSessionScope(epochSessionId)) {
            deps.authority.registerSessionRoots(epochSessionId, [plan.dir], entry.parentSessionId)
          }
          if (isLocalOnly && !deps.authority.isSessionLocalOnly(epochSessionId)) {
            deps.authority.markSessionLocalOnly(epochSessionId, {
              source: `task-local-only:${entry.taskId}`,
              note: 'inherited task local-only lock across relay epoch',
            })
          }
          if (relay.tainted === true && !deps.authority.isSessionTainted(epochSessionId)) {
            deps.authority.markSessionTainted(epochSessionId, {
              source: `relay-epoch:${entry.jobId}`,
              note: 'monotonic external taint propagated across relay epoch',
            })
          }

          if (reusingBlockedSession && typeof agents.resume === 'function') {
            handle = await resumeWorkerAgent({
              agents,
              sessionId: epochSessionId,
              cwd: plan.dir,
              parentSessionId: entry.parentSessionId,
              provider: resolvedRoute.provider,
              model: resolvedRoute.model,
              allowedTools: deps.allowedTools,
              role: 'background',
              profile: 'analyst',
              ...(resolvedRoute.reasoningEffort === undefined ? {} : { reasoningEffort: resolvedRoute.reasoningEffort }),
              ...(deps.onSessionRoute === undefined ? {} : { onSessionRoute: deps.onSessionRoute }),
            })
          } else {
            handle = await createWorkerAgent({
              agents,
              sessionId: epochSessionId,
              cwd: plan.dir,
              parentSessionId: entry.parentSessionId,
              provider: resolvedRoute.provider,
              model: resolvedRoute.model,
              allowedTools: deps.allowedTools,
              role: 'background',
              profile: 'analyst',
              ...(resolvedRoute.reasoningEffort === undefined ? {} : { reasoningEffort: resolvedRoute.reasoningEffort }),
              ...(deps.onSessionRoute === undefined ? {} : { onSessionRoute: deps.onSessionRoute }),
            })
          }

          entry.hadSessionCreated = true
          entry.needsResume = false
          entry.handle = handle
          persistJob(entry)

          if (entry.stoppedEarly || ctx.disposed) {
            if (entry.status === 'running') {
              entry.status = 'cancelled'
              entry.finishedAtMs = Date.now()
            }
            return
          }

          const stopPromise = new Promise<'stopped'>((resolve) => {
            entry.signalStop = () => {
              epochAbort.abort(new Error('relay stopped'))
              resolve('stopped')
            }
            if (entry.stoppedEarly) resolve('stopped')
          })
          const interruptPromise = new Promise<'epoch-interrupt'>((resolve) => {
            entry.signalEpochInterrupt = () => {
              epochAbort.abort(new Error('relay epoch interrupted'))
              resolve('epoch-interrupt')
            }
            if (entry.epochInterrupt !== undefined) resolve('epoch-interrupt')
          })

          const latestCp = deps.ledger.latestCheckpoint(entry.taskId)
          let nextPrompt: string
          if (reusingBlockedSession && entry.resumePrompt !== undefined && entry.resumePrompt.trim() !== '') {
            nextPrompt = entry.resumePrompt.trim()
          } else if (latestCp !== undefined) {
            // 二次提交时已有检查点只代表上次作业，须同时传入本次目标与新增约束。
            nextPrompt = renderRelayHandoffPrompt({
              ...latestCp, hardConstraints: relay.hardConstraints, nextAction: relay.nextAction,
            }, taskSnap.objective, entry.resumePrompt)
          } else {
            nextPrompt = renderInitialRelayPrompt({
              objective: taskSnap.objective,
              prompt: entry.prompt,
              hardConstraints: relay.hardConstraints,
              initialNextAction: relay.nextAction,
            })
            if (entry.resumePrompt) nextPrompt += '\n\n[附加恢复指示]\n' + entry.resumePrompt
          }
          entry.resumePrompt = undefined

          await Promise.resolve(handle.agent.followup(createUserMessage({
            content: [{ type: 'text', text: nextPrompt }],
            source: { kind: 'user' },
          })))

          const outcome = await Promise.race([
            waitIdle(handle.agent, timeoutMs, undefined, epochAbort.signal).then((settled) => ({ kind: 'idle' as const, settled })),
            stopPromise.then(() => ({ kind: 'stopped' as const })),
            interruptPromise.then(() => ({ kind: 'epoch-interrupt' as const })),
          ])

          const stAfterWait = entry.status as BackgroundJobStatus
          if (stAfterWait === 'blocked') {
            blockedThisEpoch = true
            entry.finishedAtMs ??= Date.now()
            return
          }
          if (stAfterWait === 'cancelled' || stAfterWait === 'failed' || outcome.kind === 'stopped' || ctx.disposed) {
            if ((entry.status as BackgroundJobStatus) === 'running') {
              entry.status = 'cancelled'
              entry.finishedAtMs = Date.now()
            }
            return
          }

          if (outcome.kind === 'epoch-interrupt' || entry.epochInterrupt !== undefined) {
            const interrupt = entry.epochInterrupt as {
              trigger: RelayTriggerKind
              reason: string
              loopEvent?: SuspectEvent
              budgetExceeded?: boolean
            } | undefined
            interruptedInfo = interrupt
            entry.epochInterrupt = undefined
            const partialText = handle.agent.lastTurn?.text?.trim() ?? ''
            epochSummary = partialText !== ''
              ? `${partialText}\n[${interrupt?.reason ?? 'epoch interrupted'}]`
              : (interrupt?.reason ?? 'epoch interrupted for clean handoff')
          } else {
            if (!outcome.settled) {
              throw new Error(`background-actor ${entry.jobId} (epoch ${relay.currentEpoch}): timed out after ${timeoutMs}ms`)
            }
            const receipt = handle.agent.lastTurn
            if (receipt && receipt.status !== 'completed') {
              throw new Error(`background-actor ${entry.jobId} (epoch ${relay.currentEpoch}): ${receipt.reason ?? receipt.status}`)
            }
            epochSummary = receipt?.text ?? await readSummaryBestEffort(entry)
          }
        } finally {
          // 无论何种退出路径，均中止 epochAbort 以彻底清理 waitIdle 定时器（L2）。
          epochAbort.abort()
          entry.abortController.signal.removeEventListener('abort', onParentAbort)
          sessionToJob.delete(epochSessionId)
          entry.handle = undefined
          entry.signalStop = undefined
          entry.signalEpochInterrupt = undefined
          // 在 releaseSession 清空内存表前持久化本棒新增的污点与 local-only 锁（B4+N3）。
          if (deps.authority.isSessionLocalOnly(epochSessionId)) relay.localOnly = true
          if (deps.authority.isSessionTainted(epochSessionId)) relay.tainted = true
          if (handle !== undefined) {
            try { await handle.dispose() } catch { /* dispose 失败不掩盖主状态 */ }
          }
          if (!blockedThisEpoch && (entry.status as BackgroundJobStatus) !== 'blocked') {
            safeReleaseSession(epochSessionId)
          }
          resourceLease.release()
        }

        // 本棒资源与会话已彻底清理完毕；下面进入检查点保存与四道 L0 硬闸裁决。
        if (ctx.disposed || entry.stoppedEarly || (entry.status as BackgroundJobStatus) !== 'running') {
          if ((entry.status as BackgroundJobStatus) === 'running') {
            entry.status = 'cancelled'
            entry.finishedAtMs = Date.now()
          }
          return
        }

        const prevCp = deps.ledger.latestCheckpoint(entry.taskId)
        const baseTrigger: RelayTriggerKind = interruptedInfo?.trigger ?? 'subgoal-verified'
        const assessment = entry.relayEvaluator !== undefined
          ? await entry.relayEvaluator({
              jobId: entry.jobId,
              taskId: entry.taskId,
              epoch: relay.currentEpoch,
              sessionId: epochSessionId,
              trigger: baseTrigger,
              ...(interruptedInfo?.reason === undefined ? {} : { triggerReason: interruptedInfo.reason }),
              summary: epochSummary,
              ...(prevCp === undefined ? {} : { previousCheckpoint: prevCp }),
            })
          : parseRelayOutputDirectives(epochSummary)

        // 防 dispose/cancel 在异步 evaluator 期间到达后覆写状态（B7+N4）。
        if (ctx.disposed || entry.stoppedEarly || (entry.status as BackgroundJobStatus) !== 'running') {
          if ((entry.status as BackgroundJobStatus) === 'running') {
            entry.status = 'cancelled'
            entry.finishedAtMs = Date.now()
          }
          return
        }

        const addedTombstones = []
        if (interruptedInfo?.trigger === 'loop-poisoned') {
          const toolName = interruptedInfo.loopEvent?.tool ?? 'unknown'
          addedTombstones.push(makeFailureTombstone({
            angle: `loop-poisoned:${toolName}`,
            falsificationCriterion: 'tool-loop-guard',
            summary: interruptedInfo.reason,
          }))
        }
        if (assessment?.tombstone !== undefined) {
          addedTombstones.push(makeFailureTombstone(assessment.tombstone))
        }

        // 生产无自定义 evaluator 且遭遇压缩压力/预算中断时，扫描子目录真实产出文件哈希作为可验证进展信号（B5）。
        const autoScannedArtifacts = entry.relayEvaluator === undefined && interruptedInfo !== undefined
          ? scanWorkDirArtifacts(plan.dir)
          : []

        const mergedMilestones = mergeMilestones(relay.completedMilestones, assessment?.completedMilestones)
        const mergedArtifacts = mergeArtifacts(
          mergeArtifacts(relay.artifacts, autoScannedArtifacts),
          assessment?.artifacts,
        )
        const mergedTombstones = mergeTombstones(relay.tombstones, addedTombstones)
        const nextAction = (assessment?.nextAction ?? relay.nextAction ?? entry.prompt).trim() || entry.prompt
        const effectiveTrigger: RelayTriggerKind = interruptedInfo?.trigger ?? assessment?.trigger ?? 'subgoal-verified'
        const prevSig = relay.lastProgressSignature ?? relay.baselineSignature

        const taskBeforeCp = deps.ledger.get(entry.taskId)
        if (taskBeforeCp.phase === 'done') {
          entry.status = 'completed'
          entry.summary = epochSummary
          entry.finishedAtMs = Date.now()
          return
        }
        if (taskBeforeCp.phase === 'cancelled' || taskBeforeCp.phase === 'stopped-by-owner') {
          entry.status = 'cancelled'
          entry.finishedAtMs = Date.now()
          return
        }

        const cp = deps.ledger.saveRelayCheckpoint(entry.taskId, {
          trigger: effectiveTrigger,
          sourceSessionId: epochSessionId,
          hardConstraints: relay.hardConstraints,
          completedMilestones: mergedMilestones,
          artifacts: mergedArtifacts,
          tombstones: mergedTombstones,
          ...(assessment?.passedChecks === undefined ? {} : { passedChecks: assessment.passedChecks }),
          nextAction,
        })

        relay.lastCheckpointId = cp.checkpointId
        relay.lastProgressSignature = cp.progressSignature
        relay.lastTrigger = cp.trigger
        relay.completedMilestones = cp.completedMilestones
        relay.artifacts = cp.artifacts
        relay.tombstones = cp.tombstones
        relay.nextAction = cp.nextAction
        persistJob(entry)

        if (interruptedInfo?.budgetExceeded === true) {
          entry.status = 'blocked'
          entry.error = interruptedInfo.reason
          entry.finishedAtMs = Date.now()
          return
        }

        const assessmentDone = entry.relayEvaluator !== undefined
          ? assessment?.done === true
          : (interruptedInfo === undefined && (assessment === undefined || assessment.done === true))

        const verdict = await evaluateRelayHandoffGates({
          ledger: deps.ledger,
          taskId: entry.taskId,
          state: relay,
          checkpoint: cp,
          prevProgressSignature: prevSig,
          assessmentDone,
        })

        if (ctx.disposed || entry.stoppedEarly || (entry.status as BackgroundJobStatus) !== 'running') {
          if ((entry.status as BackgroundJobStatus) === 'running') {
            entry.status = 'cancelled'
            entry.finishedAtMs = Date.now()
          }
          return
        }

        relay.stagnantEpochs = verdict.stagnantEpochs
        if (verdict.action === 'complete') {
          entry.summary = epochSummary || verdict.reason
          entry.status = 'completed'
          entry.finishedAtMs = Date.now()
          return
        }
        if (verdict.action === 'stop-cancelled') {
          entry.status = 'cancelled'
          entry.error = verdict.reason
          entry.finishedAtMs = Date.now()
          return
        }
        if (verdict.action === 'stop-blocked') {
          entry.status = 'blocked'
          entry.error = verdict.message
          entry.finishedAtMs = Date.now()
          return
        }

        if (verdict.overrideNextAction !== undefined) {
          relay.nextAction = verdict.overrideNextAction
          entry.resumePrompt = verdict.overrideNextAction
        }
        relay.currentEpoch += 1
        entry.hadSessionCreated = false
        entry.needsResume = false
        persistJob(entry)
      }

      // 若循环因 ctx.disposed / stoppedEarly 退出且尚未写入终态，必须转为 cancelled，杜绝鬼 'running' 状态（N4）。
      if ((entry.status as BackgroundJobStatus) === 'running') {
        entry.status = 'cancelled'
        entry.finishedAtMs = Date.now()
      }
    } catch (error) {
      const stErr = entry.status as BackgroundJobStatus
      if (stErr !== 'blocked' && stErr !== 'cancelled' && stErr !== 'failed') {
        entry.status = 'failed'
        entry.error = formatUnknownError(error)
        entry.finishedAtMs = Date.now()
      }
    } finally {
      if (isTerminalStatus(entry.status)) {
        safeReleaseSession(entry.sessionId)
      }
      persistJob(entry)
      ctx.runningCount = Math.max(0, ctx.runningCount - 1)
      entry.resolveDone(cloneJob(entry))
      pump()
    }
  }

export async function runJob(ctx: BackgroundJobRunnerContext, entry: InternalJob): Promise<void> {
  const {
    deps, timeoutMs, sessionToJob, sessionToTaskId, persistJob, safeReleaseSession, readSummaryBestEffort, pump,
  } = ctx
    if (entry.relay !== undefined) {
      await runRelayJob(ctx, entry)
      return
    }
    let resourceLease: WorkerResourceLease | undefined
    let handle: WorkerAgentHandle | undefined

    try {
      if (ctx.disposed || entry.stoppedEarly) {
        if (entry.status !== 'cancelled' && entry.status !== 'blocked' && entry.status !== 'failed') {
          entry.status = 'cancelled'
          entry.finishedAtMs = Date.now()
        }
        return
      }

      const isLocalOnlyJob = Boolean(
        deps.authority.isTaskLocalOnly(entry.taskId)
        || deps.authority.isSessionLocalOnly(entry.parentSessionId),
      )
      const resolvedRoute = deps.resolveWorkerRoute?.({
        profile: 'analyst',
        role: 'background',
        ...(isLocalOnlyJob ? { requestedRoute: 'local' as const } : {}),
      }) ?? {
        target: 'local' as const,
        provider: deps.provider,
        model: deps.model,
        isLocal: true,
        reason: 'background-default',
      }
      const resourceResult = await acquireWorkerResources({
        ...(resolvedRoute.isLocal && deps.gpuMutex !== undefined ? { gpuMutex: deps.gpuMutex } : {}),
        ...(deps.arbiter === undefined ? {} : { arbiter: deps.arbiter }),
        lane: 'background-task',
        label: entry.jobId,
        signal: entry.abortController.signal,
      })
      if (!resourceResult.ok) {
        const st = entry.status as BackgroundJobStatus
        if (st !== 'cancelled' && st !== 'blocked' && st !== 'failed') {
          if (resourceResult.kind === 'arbiter-rejected') {
            entry.status = 'failed'
            entry.error = resourceResult.message
          } else {
            entry.status = 'cancelled'
            entry.error = resourceResult.message
          }
          entry.finishedAtMs = Date.now()
        }
        return
      }
      resourceLease = resourceResult.lease

      if (ctx.disposed || entry.stoppedEarly) {
        if (entry.status !== 'cancelled' && entry.status !== 'blocked' && entry.status !== 'failed') {
          entry.status = 'cancelled'
          entry.finishedAtMs = Date.now()
        }
        return
      }

      const agents = deps.ctx.get('agents') as WorkerAgentsService | undefined
      if (agents === undefined) {
        throw new Error('background-actors: agents service unavailable')
      }

      const plan = planSubtask(deps.workspace, entry.jobId)
      ensureSubtaskDir(plan)

      entry.status = 'running'
      entry.startedAtMs ??= Date.now()
      sessionToJob.set(entry.sessionId, entry.jobId)
      sessionToTaskId.set(entry.sessionId, entry.taskId)

      // F1：恢复同一会话时保留已有 audit_sessions 记录，避免重复 PK 写入。
      if (!deps.authority.hasSessionScope(entry.sessionId)) {
        deps.authority.registerSessionRoots(entry.sessionId, [plan.dir], entry.parentSessionId)
      }
      if (isLocalOnlyJob && !deps.authority.isSessionLocalOnly(entry.sessionId)) {
        deps.authority.markSessionLocalOnly(entry.sessionId, {
          source: `task-local-only:${entry.taskId}`,
          note: 'inherited task local-only lock',
        })
      }

      if (entry.needsResume && entry.hadSessionCreated && typeof agents.resume === 'function') {
        handle = await resumeWorkerAgent({
          agents,
          sessionId: entry.sessionId,
          cwd: plan.dir,
          parentSessionId: entry.parentSessionId,
          provider: resolvedRoute.provider,
          model: resolvedRoute.model,
          allowedTools: deps.allowedTools,
          role: 'background',
          profile: 'analyst',
          ...(resolvedRoute.reasoningEffort === undefined ? {} : { reasoningEffort: resolvedRoute.reasoningEffort }),
          ...(deps.onSessionRoute === undefined ? {} : { onSessionRoute: deps.onSessionRoute }),
        })
      } else {
        handle = await createWorkerAgent({
          agents,
          sessionId: entry.sessionId,
          cwd: plan.dir,
          parentSessionId: entry.parentSessionId,
          provider: resolvedRoute.provider,
          model: resolvedRoute.model,
          allowedTools: deps.allowedTools,
          role: 'background',
          profile: 'analyst',
          ...(resolvedRoute.reasoningEffort === undefined ? {} : { reasoningEffort: resolvedRoute.reasoningEffort }),
          ...(deps.onSessionRoute === undefined ? {} : { onSessionRoute: deps.onSessionRoute }),
        })
      }

      entry.hadSessionCreated = true
      entry.needsResume = false
      entry.handle = handle
      persistJob(entry)

      if (entry.stoppedEarly || ctx.disposed) {
        if (entry.status === 'running') {
          entry.status = 'cancelled'
          entry.finishedAtMs = Date.now()
        }
        return
      }

      const stopPromise = new Promise<'stopped'>((resolve) => {
        entry.signalStop = () => resolve('stopped')
        if (entry.stoppedEarly) resolve('stopped')
      })

      const nextPrompt = entry.resumePrompt ?? entry.prompt
      entry.resumePrompt = undefined

      await Promise.resolve(handle.agent.followup(createUserMessage({
        content: [{ type: 'text', text: nextPrompt }],
        source: { kind: 'user' },
      })))

      const outcome = await Promise.race([
        waitIdle(handle.agent, timeoutMs, undefined, entry.abortController.signal).then((settled) => ({ kind: 'idle' as const, settled })),
        stopPromise.then(() => ({ kind: 'stopped' as const })),
      ])

      const stAfterWait = entry.status as BackgroundJobStatus
      if (stAfterWait === 'blocked' || stAfterWait === 'cancelled' || stAfterWait === 'failed') {
        entry.finishedAtMs ??= Date.now()
        return
      }
      if (outcome.kind === 'stopped' || ctx.disposed) {
        if ((entry.status as BackgroundJobStatus) === 'running') {
          entry.status = 'cancelled'
          entry.finishedAtMs = Date.now()
        }
        return
      }
      if (!outcome.settled) {
        throw new Error(`background-actor ${entry.jobId}: timed out after ${timeoutMs}ms`)
      }

      const receipt = handle.agent.lastTurn
      if (receipt && receipt.status !== 'completed') {
        throw new Error(`background-actor ${entry.jobId}: ${receipt.reason ?? receipt.status}`)
      }
      entry.summary = receipt?.text ?? await readSummaryBestEffort(entry)
      if ((entry.status as BackgroundJobStatus) === 'running') {
        entry.status = 'completed'
        entry.finishedAtMs = Date.now()
      }
    } catch (error) {
      const stErr = entry.status as BackgroundJobStatus
      if (stErr !== 'blocked' && stErr !== 'cancelled' && stErr !== 'failed') {
        entry.status = 'failed'
        entry.error = formatUnknownError(error)
        entry.finishedAtMs = Date.now()
      }
    } finally {
      sessionToJob.delete(entry.sessionId)
      entry.handle = undefined
      if (handle !== undefined) {
        try { await handle.dispose() } catch { /* dispose 失败不掩盖主状态 */ }
      }
      // F1：blocked / interrupted 挂起态保留子会话身份，仅终态释放。
      if (isTerminalStatus(entry.status)) {
        safeReleaseSession(entry.sessionId)
      }
      persistJob(entry)
      resourceLease?.release()
      ctx.runningCount = Math.max(0, ctx.runningCount - 1)
      entry.resolveDone(cloneJob(entry))
      pump()
    }
  }
