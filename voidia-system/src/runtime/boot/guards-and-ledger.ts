/**
 * Wave 4 · 守卫、出口防火墙、账本钩子与 Windows pwsh 报错护栏装配（自 `src/runtime/start.ts` 抽出，零 Cordis/DSH）：
 * - K2a `Authority.guard` + `EgressFirewall` + 未授权后台回调 + 预执行防死循环硬拦；
 * - `stepAllocator`、`attachLedgerHooks`（父任务用量归集、预算全组熔断、循环疑似/硬熔断回执）；
 * - Windows 平台 `attachPwshErrorGuard`。
 */
import type { CanvasLayoutStore } from '../../canvas/index.ts'
import { isWithin, realpathBestEffort, type Authority } from '../../authority/index.ts'
import { priceOf, type CostStore, type PriceTable } from '../../cost/index.ts'
import type { ExplorationRunner } from '../../exploration/index.ts'
import type { Ledger } from '../../ledger/index.ts'
import type { PolicyBundle } from '../../skills/index.ts'
import { attachAuthorityGuard, type ApprovalBridge, type BranchRuntimePolicy } from '../guards/authority-wiring.ts'
import type { BackgroundActorPool } from '../workers/background-actors.ts'
import { createEgressFirewall, type EgressFirewall } from '../guards/egress-firewall.ts'
import type { FanoutTools } from '../tools/fanout-tools.ts'
import { attachLedgerHooks, type LedgerHooks } from '../guards/ledger-wiring.ts'
import type { OwnerUiReceiptQueue } from '../owner/owner-ui-sync.ts'
import { attachPwshErrorGuard } from '../execution/pwsh-error-guard.ts'
import { createWorkspaceUndoService, type WorkspaceUndoService } from '../execution/workspace-undo.ts'
import type { RouteController } from '../providers/route-controller.ts'
import { createSessionMeterTracker, type SessionMeterTracker } from '../context/runtime-meter-inject.ts'
import { createStepAllocator } from '../tools/task-tools.ts'
import type { DisposeRegistry } from './disposables.ts'
import type { RuntimeHostSeam } from './host-seam.ts'
import { createComputerUse, type ComputerUse } from '../tools/computer-use.ts'
import { openWindowsCua } from '../execution/cua-windows.ts'
import type { ImageAttachmentStore } from '../context/prompt-attachments.ts'
import { readVoidiaEnv } from '../../core/env-compat.ts'

export interface WireGuardsAndLedgerInput {
  computerUseEnabled?: boolean
  host: RuntimeHostSeam
  dataRoot: string
  workspace: string
  ledger: Ledger
  authority: Authority
  cost?: CostStore
  costPrice: PriceTable
  policyBundle: PolicyBundle
  explorationRunner?: ExplorationRunner
  backgroundActors: BackgroundActorPool
  disposables: DisposeRegistry
  getRouteController: () => RouteController | undefined
  getFanoutTools: () => FanoutTools | undefined
  getOwnerUiReceipts: () => OwnerUiReceiptQueue | undefined
  canvasLayout?: CanvasLayoutStore
  resolveBranchPolicy?: (sessionId: string, branchId: string) => BranchRuntimePolicy | null
  checkSharedBranchDrift?: (sessionId: string, branchId: string) => string | null
}

export function createBranchPolicyResolver(
  canvasLayout: CanvasLayoutStore | undefined,
  rawCtx: unknown,
): (sessionId: string, branchId: string) => BranchRuntimePolicy | null {
  return (sessionId, branchId) => {
    const meta = canvasLayout?.getBranchMeta(sessionId, branchId)
    if (meta) {
      return {
        branchId: meta.branchId,
        forkMode: meta.forkMode,
        worktreePath: meta.worktreePath ?? null,
        baseWorkspaceFingerprint: meta.baseWorkspaceFingerprint ?? null,
      }
    }
    if (branchId === 'main') {
      return { branchId: 'main', forkMode: 'workspace-write', worktreePath: null, baseWorkspaceFingerprint: null }
    }
    const nativeCtx = rawCtx as {
      listNativeSessions?: () => Array<{
        sessionId: string
        journal: { events(): Array<{ kind: string; branch?: string; mode?: 'readonly-think' | 'workspace-write'; baseWorkspaceFingerprint?: string }> }
      }>
    } | undefined
    const sess = nativeCtx?.listNativeSessions?.().find((s) => s.sessionId === sessionId)
    if (sess) {
      const events = sess.journal.events()
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const e = events[i]!
        if (e.kind === 'fork' && e.branch === branchId) {
          return {
            branchId,
            forkMode: e.mode ?? 'readonly-think',
            worktreePath: null,
            baseWorkspaceFingerprint: e.baseWorkspaceFingerprint ?? null,
          }
        }
      }
    }
    return null
  }
}

export interface GuardsAndLedgerResult {
  computerUse?: ComputerUse
  egressFirewall: EgressFirewall
  approvalBridge: ApprovalBridge
  stepAllocator: ReturnType<typeof createStepAllocator>
  workspaceUndo: WorkspaceUndoService
  ledgerHooks: LedgerHooks
  lastCacheReadBySession: Map<string, number>
  sessionMeter: SessionMeterTracker
  consumeLoopAbortNotice: (sessionId: string) => string | undefined
}

export function wireGuardsAndLedger(input: WireGuardsAndLedgerInput): GuardsAndLedgerResult {
  const {
    host,
    dataRoot,
    workspace,
    ledger,
    authority,
    cost,
    costPrice,
    policyBundle,
    explorationRunner,
    backgroundActors,
    disposables,
    getRouteController,
    getFanoutTools,
    getOwnerUiReceipts,
  } = input

  const egressFirewall = createEgressFirewall({ dataRoot })
  const computerUse = input.computerUseEnabled ? createComputerUse({
    open: () => openWindowsCua(dataRoot),
    attachments: host.services.get('attachments') as ImageAttachmentStore,
    markExternal: sid => authority.markSessionTainted(sid, { source: 'computer-use', taintId: 'computer-use' }),
  }) : undefined
  let checkLoopBlockRef: ((sessionId: string, toolName: string, args: unknown) => string | undefined) | undefined
  const effectiveBranchPolicy = input.resolveBranchPolicy
    ?? createBranchPolicyResolver(input.canvasLayout, host.rawCtx)
  const authorityWiring = attachAuthorityGuard(host.rawCtx as never, host.tools, authority, {
    computerUse: computerUse && {
      describe(sid, args, mode) {
        const task = ledger.taskForSession(sid)
        if (task && authority.isTaskLocalOnly(task.id)) throw Error('[local-only] computer use forbidden')
        if (task && task.phase !== 'active') throw Error('CUA requires an active task or unbound chat')
        return computerUse.describe(sid, args, mode)
      },
    },
    onBackgroundUnauthorized: (req) =>
      (explorationRunner?.handleUnauthorized(req) ?? false) || backgroundActors.handleUnauthorized(req),
    egressFirewall,
    defaultCwd: workspace,
    checkLoopBlock: (sid, toolName, args) => checkLoopBlockRef?.(sid, toolName, args),
    resolveBranchPolicy: effectiveBranchPolicy,
    ...(input.checkSharedBranchDrift === undefined ? {} : { checkSharedBranchDrift: input.checkSharedBranchDrift }),
  })
  disposables.add('hooks', () => authorityWiring.dispose(), 'authorityWiring')
  if (computerUse) {
    disposables.add('hooks', () => computerUse.dispose(), 'computerUse')
    disposables.add('hooks', host.hooks.on('session/disposed', (session: { id: string }) => {
      void computerUse.release(session.id)
    }), 'computerUseSession')
  }
  const { approvalBridge } = authorityWiring

  const stepAllocator = createStepAllocator(ledger)
  const workspaceUndo = createWorkspaceUndoService({
    workspace,
    dataRoot,
    ledger,
    authority,
    hasActiveWorkspaceMutation: (taskId) => {
      const bgActive = backgroundActors.list().some(
        (j) => j.taskId === taskId && (j.status === 'running' || j.status === 'queued'),
      )
      if (bgActive) return true
      const runActive = explorationRunner?.listRuns({ taskId }).some(
        (r) => r.phase === 'scout' || r.phase === 'deep',
      ) ?? false
      if (runActive) return true
      return getFanoutTools()?.hasActiveTask(taskId) === true
    },
  })
  // Phase 1：apply_patch 工作区内删除免 Ask 的同步前置条件（工作区内 ∧ 已绑定 active 任务 ∧ workspaceUndo 已启用）。
  authority.setDeleteSnapshotGuard((sessionId, absPath) => {
    const task = ledger.taskForSession(sessionId)
    if (task === undefined || task.phase !== 'active') return false
    if (workspaceUndo === undefined) return false
    const rp = realpathBestEffort(absPath)
    return isWithin(rp, realpathBestEffort(workspace))
  })
  disposables.add('hooks', () => authority.setDeleteSnapshotGuard(undefined), 'deleteSnapshotGuard')
  const lastCacheReadBySession = new Map<string, number>()
  const lastLoopAbortNoticeBySession = new Map<string, string>()
  const sessionMeter = createSessionMeterTracker()
  disposables.add('hooks', () => lastCacheReadBySession.clear(), 'lastCacheReadBySession')
  disposables.add('hooks', () => lastLoopAbortNoticeBySession.clear(), 'lastLoopAbortNoticeBySession')
  disposables.add('hooks', () => sessionMeter.dispose(), 'sessionMeter')

  const offMeterTurnClaim = host.events?.on('agent/inbox/claimed', ((payload: unknown) => {
    const sid = (payload as { agent?: { session?: { id?: unknown } } } | undefined)?.agent?.session?.id
    if (typeof sid === 'string' && sid !== '') sessionMeter.onTurnStart(sid)
  }) as never)
  if (offMeterTurnClaim !== undefined) disposables.add('hooks', offMeterTurnClaim, 'offMeterTurnClaim')

  const offMeterStream = host.events?.on('agent/assistant-stream', ((payload: unknown) => {
    const p = payload as {
      agent?: { session?: { id?: unknown } }
      frame?: { type?: string; chunk?: { type?: string; text?: string } }
    } | undefined
    const sid = p?.agent?.session?.id
    if (typeof sid !== 'string' || sid === '') return
    const frame = p?.frame
    if (frame?.type === 'start') {
      sessionMeter.onAssistantRoundStart(sid)
      return
    }
    if (frame?.type === 'chunk' && frame.chunk?.type === 'text-delta') {
      if (typeof frame.chunk.text === 'string' && frame.chunk.text.trim() !== '') {
        sessionMeter.recordVisibleText(sid)
      }
      return
    }
    if (frame?.type === 'end' || frame?.type === 'complete' || frame?.type === 'finish') {
      sessionMeter.finishAssistantRound(sid)
    }
  }) as never)
  if (offMeterStream !== undefined) disposables.add('hooks', offMeterStream, 'offMeterStream')

  const offMeterSessionEvent = host.hooks.on('session/event', (session: unknown, event: unknown) => {
    const type = (event as { type?: unknown } | undefined)?.type
    const sid = (session as { id?: unknown } | undefined)?.id
    if (typeof sid !== 'string' || sid === '') return
    if (type === 'step/end' || type === 'turn/end') {
      sessionMeter.finishAssistantRound(sid)
    }
  })
  disposables.add('hooks', offMeterSessionEvent, 'offMeterSessionEvent')

  const offMeterDisposed = host.hooks.on('session/disposed', (session: unknown) => {
    const sid = (session as { id?: unknown } | undefined)?.id
    if (typeof sid === 'string' && sid !== '') sessionMeter.clearSession(sid)
  })
  disposables.add('hooks', offMeterDisposed, 'offMeterDisposed')

  const ledgerHooks = attachLedgerHooks({
    ctx: host.hooks,
    events: host.events,
    ledger,
    stepAllocator,
    authority,
    cost,
    costPrice,
    priceForSession: (sid) => getRouteController()?.priceForSession(sid) ?? costPrice,
    loopHintErrorThreshold: policyBundle.loopHintErrorThreshold,
    onUsage: (u) => {
      if (u.cacheReadTokens !== undefined) lastCacheReadBySession.set(u.sessionId, u.cacheReadTokens)
      const usd = priceOf(u, getRouteController()?.priceForSession(u.sessionId) ?? costPrice)
      sessionMeter.recordUsage({ ...u, usd })
      if (explorationRunner !== undefined && explorationRunner.isExplorationSession(u.sessionId)) {
        if (usd > 0) explorationRunner.recordBranchUsage(u.sessionId, usd)
      }
    },
    onAssistantRound: ({ sessionId }) => {
      explorationRunner?.recordBranchRound(sessionId)
    },
    resolveParentTaskId: (sid) => {
      const expTask = explorationRunner?.taskIdForSession(sid)
      if (expTask !== undefined) return expTask
      const fanTask = getFanoutTools()?.taskIdForSession(sid)
      if (fanTask !== undefined) return fanTask
      const bgTask = backgroundActors.taskIdForSession(sid)
      if (bgTask !== undefined) return bgTask
      if (!sid.startsWith('subtask-')) return undefined
      const row = authority.auditLog.listSessions().find((s) => s.sessionId === sid)
      return row?.parentSession ? ledger.taskForSession(row.parentSession)?.id : undefined
    },
    onBudgetExceeded: (taskId, snap) => {
      const reason = `task budget exceeded (${snap.blockedReason?.message ?? 'budget-exceeded'})`
      const expCancelled = explorationRunner?.abortTaskRuns(taskId, reason) ?? 0
      const fanCancelled = getFanoutTools()?.abortTaskSessions(taskId) ?? 0
      const n = backgroundActors.handleTaskBudgetExceeded(taskId, reason)
      if (n + expCancelled + fanCancelled > 0) {
        console.error(`[voidia] budget exceeded for ${taskId}: halted ${n} background job(s), ${expCancelled} branch(es), ${fanCancelled} fanout(s)`)
      }
    },
    onLoopSuspected: (ev) => {
      if (explorationRunner?.handleLoopSuspected(ev) === true) return
      backgroundActors.handleLoopSuspected(ev)
    },
    onLoopAbort: (ev) => {
      if (explorationRunner?.handleLoopSuspected(ev) === true) return
      if (backgroundActors.handleLoopSuspected(ev) === true) return
      try {
        const agents = host.services.get('agents') as {
          get?(id: string): { cancel?(cause: { kind: 'user' }): void } | undefined
          list?(): Array<{ session?: { id?: string }; cancel?(cause: { kind: 'user' }): void }>
        } | undefined
        const target = agents?.get?.(ev.sessionId)
          ?? agents?.list?.().find((a) => a.session?.id === ev.sessionId)
        target?.cancel?.({ kind: 'user' })
      } catch { /* 取消失败不阻断工具结果 */ }
      const notice = `已触发防死循环熔断：工具 ${ev.tool} 触发循环/拒权上限（第 ${ev.count} 次），已自动中止本轮执行`
      console.error(`[voidia] ${notice} (session ${ev.sessionId})`)
      lastLoopAbortNoticeBySession.set(ev.sessionId, notice)
      try { getOwnerUiReceipts()?.enqueue(ev.sessionId, notice) } catch { /* ignore */ }
    },
    enforceLoopHardStop: readVoidiaEnv(process.env, 'VOIDIA_LOOP_HARD_STOP') !== 'off',
    workspaceUndo,
  })
  checkLoopBlockRef = (sid, toolName, args) => ledgerHooks.checkPreExecuteLoopBlock(sid, toolName, args)
  disposables.add('hooks', () => {
    checkLoopBlockRef = undefined
    ledgerHooks.dispose()
  }, 'ledgerHooks')

  const isNativeEngine = (host.rawCtx as { nativeEngine?: boolean } | undefined)?.nativeEngine === true
  const pwshErrorGuard = process.platform === 'win32' && !isNativeEngine
    ? attachPwshErrorGuard(host.hooks, { workspace })
    : undefined
  if (pwshErrorGuard !== undefined) {
    disposables.add('hooks', () => pwshErrorGuard.dispose(), 'pwshErrorGuard')
  }

  return {
    computerUse,
    egressFirewall,
    approvalBridge,
    stepAllocator,
    workspaceUndo,
    ledgerHooks,
    lastCacheReadBySession,
    sessionMeter,
    consumeLoopAbortNotice: (sessionId: string): string | undefined => {
      const msg = lastLoopAbortNoticeBySession.get(sessionId)
      if (msg !== undefined) lastLoopAbortNoticeBySession.delete(sessionId)
      return msg
    },
  }
}
