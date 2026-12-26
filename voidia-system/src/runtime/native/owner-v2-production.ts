/**
 * Owner Protocol v2 production runtime bridge (zero `@deepseek-ai/*` dependency).
 *
 * Bridges a live Native `StartedRuntime` to `OwnerV2EventBus` + `OwnerV2Server`:
 * - Dynamically attaches all primary (non-worker) Native sessions as they open/close;
 * - Projects production `SessionJournal` commits & live `AgentActor` deltas;
 * - Coordinates production `approval/request` middleware <-> `approval.pending` / `approval.answer`,
 *   writing authoritative `Authority.recordOwnerDecision` entries and failing closed on disconnect
 *   or when no owner client is attached;
 * - Publishes `<dataRoot>/owner-v2.endpoint` atomically AFTER pipe listen succeeds, and tears down
 *   in strict reverse order (remove endpoint -> unhook -> reject pending -> close server -> close bus).
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { canonicalJson, sha256hex } from '../../chain/index.ts'
import { project } from '../../engine/history.ts'
import type { AgentActor } from '../../engine/actor.ts'
import type { StopController } from '../../stop/index.ts'
import { buildUserMessageContent, type ImageAttachmentStore } from '../context/prompt-attachments.ts'
import type { RuntimeEngine } from '../boot/engine-select.ts'
import type { StartedRuntime } from '../boot/runtime-types.ts'
import type { SessionJournal } from './journal.ts'
import type { NativeSessionLifecycleEvent } from './native-host.ts'
import { computeWorkspaceFingerprint } from '../execution/workspace-fingerprint.ts'
import {
  createWorkspaceDriftStateTracker,
} from './owner-v2-stage3.ts'
import { createSandboxedLineageRunner } from './lineage-command-runner.ts'
import { createDraftReadonlyTracker } from './owner-v2-stage4.ts'
import {
  classifyToolKind,
  extractCallPresentation,
  normalizeToolArgs,
} from '../owner/terminal-server.ts'
import {
  OwnerV2EventBus,
  computeApprovalId,
  type PendingApprovalDescriptor,
} from './owner-v2-bus.ts'
import {
  OWNER_V2_ENDPOINT_FILE,
  OWNER_V2_MAJOR,
  OWNER_V2_MINOR,
  ownerV2PipeName,
  type OwnerV2EndpointInfo,
  type OwnerV2ErrorCode,
  type OwnerV2TurnSubmitRequest,
} from './owner-v2-protocol.ts'
import {
  createOwnerV2Server,
  type OwnerV2LiveApprovalAdapter,
  type OwnerV2LiveApprovalAnswer,
  type OwnerV2DomainHandlers,
  type OwnerV2SessionControlHandlers,
  type OwnerV2Server,
  type OwnerV2SessionBinding,
} from './owner-v2-server.ts'
import { readVoidiaEnv } from '../../core/env-compat.ts'

const OWNER_V2_DB_FILE = 'owner-v2.sqlite'

export function resolveOwnerV2Enabled(
  engine: RuntimeEngine,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (engine !== 'native') return false
  const raw = readVoidiaEnv(env, 'VOIDIA_OWNER_V2')?.trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off') return false
  return true
}

export interface OwnerV2ProductionOptions {
  app: StartedRuntime
  dataRoot: string
  pipeName?: string
  /** Atomically publish `<dataRoot>/owner-v2.endpoint` after pipe listen. Defaults to true. */
  publishEndpoint?: boolean
  stopController?: StopController
  onStopS2?: () => void
  /**
   * Returns true when an external owner channel (e.g. Owner v1 `runChat`) is currently active.
   * When true and zero Owner v2 clients are connected, `approval/request` defers cleanly to v1.
   */
  hasExternalApprovalOwner?: () => boolean
  backpressureHighWaterBytes?: number
  /** v2.1 thin domain envelopes, wired to the same owner-query/owner-mutate as v1. */
  domain?: OwnerV2DomainHandlers
  /** v2.1 session.switch / session.new handlers (owned by chat-serve). */
  sessionControl?: OwnerV2SessionControlHandlers
  /**
   * Workspace root for attachment path-domain convergence. When provided, every
   * `turn.submit` goes through the native agent facade so multimodal content reaches
   * the actor-session `inputs` map; text-only submits keep the direct actor path.
   */
  workspace?: string
}

export interface OwnerV2ProductionHandle {
  readonly pipeName: string
  readonly endpointPath: string | undefined
  readonly bus: OwnerV2EventBus
  readonly server: OwnerV2Server
  recordTaskVerified(
    sessionId: string,
    info: { taskId: string; revision: number; verifiedBy: 'owner' | 'verifier'; note?: string },
  ): void
  recordStatePatch(
    sessionId: string,
    patch: { domain: string; op: string; patch: unknown; receipt: string; ts: number },
  ): void
  /** Broadcast a transient UI event (run progress / action card); not replayed after reconnect. */
  emitUi(payload: Record<string, unknown>): void
  close(): void
}

interface PendingLiveSlot {
  desc: PendingApprovalDescriptor
  pending: {
    sessionId: string
    callId: string
    tool: string
    capabilities: readonly string[]
  }
  resolve: (allow: boolean) => void
  settled: boolean
  recorded: boolean
  feedback?: string
  cleanup?: () => void
}

interface NativeCtxBridge {
  on?: (
    name: string,
    fn: (...args: unknown[]) => unknown,
    opts?: { global?: boolean; prepend?: boolean },
  ) => () => void
  sessionActor?: (sessionId: string) => AgentActor | undefined
  sessionJournal?: (sessionId: string) => SessionJournal | undefined
  listNativeSessions?: () => Array<{
    sessionId: string
    actor: AgentActor
    journal: SessionJournal
    worker: boolean
  }>
  onNativeSessionLifecycle?: (fn: (ev: NativeSessionLifecycleEvent) => void) => () => void
}

export function startOwnerV2Production(options: OwnerV2ProductionOptions): OwnerV2ProductionHandle {
  const { app, dataRoot } = options
  if (app.engine !== 'native') {
    throw new Error(`Owner Protocol v2 production bridge requires native engine (got ${app.engine})`)
  }
  const nativeCtx = app.ctx as unknown as NativeCtxBridge
  if (typeof nativeCtx.listNativeSessions !== 'function' || typeof nativeCtx.onNativeSessionLifecycle !== 'function') {
    throw new Error('NativeRuntimeHost does not expose session lifecycle bridge')
  }

  mkdirSync(dataRoot, { recursive: true })
  const bus = new OwnerV2EventBus(join(dataRoot, OWNER_V2_DB_FILE))
  const pipeName = options.pipeName ?? ownerV2PipeName()
  const pendingBySession = new Map<string, Map<string, PendingLiveSlot>>()
  const driftTracker = createWorkspaceDriftStateTracker()
  const draftReadonlyTracker = createDraftReadonlyTracker()
  // 草案只读锁接入策略快照：draft.propose 进入只读叠压后，PolicyEngine 第 2 层硬拒写删/命令/扩展，
  // 同时 owner policy.effective 与桌面胶囊可见 draft-readonly 徽标。
  app.setDraftReadonlyProvider?.((sessionId, branchId) => draftReadonlyTracker.isActive(sessionId, branchId))
  let closed = false
  const submitDigests = new Map<string, Map<string, string>>()

  function getSubmitDigest(sessionId: string, requestId: string): string | undefined {
    return submitDigests.get(sessionId)?.get(requestId)
  }

  function setSubmitDigest(sessionId: string, requestId: string, digest: string): void {
    let map = submitDigests.get(sessionId)
    if (!map) {
      map = new Map<string, string>()
      submitDigests.set(sessionId, map)
    }
    map.set(requestId, digest)
  }

  function submitError(code: OwnerV2ErrorCode, message: string): Error & { code: OwnerV2ErrorCode } {
    const err = new Error(message) as Error & { code: OwnerV2ErrorCode }
    err.code = code
    return err
  }

  function submitDigestOf(req: OwnerV2TurnSubmitRequest, content: unknown): string {
    return sha256hex(canonicalJson({
      text: req.text,
      branch: req.branch ?? 'main',
      attachments: req.attachments ?? [],
      content: content ?? null,
    }))
  }

  function makeSubmitInput(
    sessionId: string,
    actor: AgentActor,
    journal: SessionJournal,
  ): NonNullable<OwnerV2SessionBinding['submitInput']> {
    return async (req) => {
      const previous = getSubmitDigest(sessionId, req.requestId)
      const attachments = req.attachments ?? []

      if (attachments.length === 0) {
        const digest = submitDigestOf(req, null)
        if (previous !== undefined && previous !== digest) {
          throw submitError('request-conflict', 'requestId reused with different input')
        }
        const enq = actor.enqueue({
          requestId: req.requestId,
          text: req.text,
          ...(req.branch !== undefined ? { branch: req.branch } : {}),
        })
        // Detach execution errors: durable blocked/interrupted events surface through the journal.
        enq.run.catch(() => {})
        setSubmitDigest(sessionId, req.requestId, digest)
        return { turnId: enq.turnId, status: enq.status, duplicate: enq.duplicate }
      }

      const targetBranch = req.branch ?? 'main'
      if (!journal.hasBranch(targetBranch)) {
        throw submitError('bad-request', 'unknown branch')
      }
      if (options.workspace === undefined || options.workspace === '') {
        throw submitError('unavailable', 'turn.submit attachments require a configured workspace')
      }
      const serviceCtx = app.ctx as unknown as { get(name: string): unknown }
      const attachmentsStore = serviceCtx.get('attachments') as
        | Pick<ImageAttachmentStore, 'saveImage'>
        | undefined
      if (attachments.some((a) => a.kind === 'image') && attachmentsStore === undefined) {
        throw submitError('unavailable', 'attachment store unavailable')
      }
      const built = await buildUserMessageContent({
        text: req.text,
        attachments,
        workspace: options.workspace,
        protectedRoots: [...app.authority.protectedRootPaths(), dataRoot],
        ...(attachmentsStore === undefined ? {} : { attachmentsStore }),
      })
      if (built.rejected.length > 0) {
        throw submitError(
          'bad-request',
          `附件被拒绝：${built.rejected.map((r) => `${r.path}（${r.reason}）`).join('；')}`,
        )
      }
      const digest = submitDigestOf(req, built.content)
      if (previous !== undefined) {
        if (previous !== digest) {
          throw submitError('request-conflict', 'requestId reused with different attachments or text')
        }
        const existing = actor.lookup(req.requestId)
        if (existing === undefined) {
          throw submitError('internal', 'accepted turn missing for repeated attachment requestId')
        }
        return { turnId: existing.turnId, status: existing.status, duplicate: true }
      }
      if (actor.lookup(req.requestId) !== undefined) {
        // 重启后没有进程内附件指纹：无法证明重试载荷与原输入一致，按 fail-closed 让客户端换
        // 新 requestId，绝不把不同附件静默当成旧输入。
        throw submitError('request-conflict', 'requestId already accepted without a verifiable attachment digest; use a new requestId')
      }
      const agents = serviceCtx.get('agents') as
        | { get?(id: string): { followup?(message: unknown): void } | undefined }
        | undefined
      const agent = agents?.get?.(sessionId)
      if (agent === undefined || typeof agent.followup !== 'function') {
        throw submitError('unavailable', 'session agent facade unavailable for attachment input')
      }
      agent.followup({
        id: req.requestId,
        role: 'user',
        content: built.content,
        source: { kind: 'user' },
        ...(req.branch !== undefined ? { branch: req.branch } : {}),
      })
      const receipt = actor.lookup(req.requestId)
      if (receipt === undefined) {
        throw submitError('internal', 'attachment turn was not accepted')
      }
      setSubmitDigest(sessionId, req.requestId, digest)
      return { turnId: receipt.turnId, status: receipt.status, duplicate: false }
    }
  }

  function settleSlot(sessionId: string, approvalId: string, input: boolean | OwnerV2LiveApprovalAnswer): boolean {
    const opts: OwnerV2LiveApprovalAnswer = typeof input === 'boolean' ? { allow: input } : input
    const decision = opts.decision ?? (opts.allow ? 'allow-once' : 'deny')
    const map = pendingBySession.get(sessionId)
    const slot = map?.get(approvalId)
    if (!slot || slot.settled) return false
    slot.settled = true
    map!.delete(approvalId)
    if (map!.size === 0) pendingBySession.delete(sessionId)
    if (decision === 'deny' && typeof opts.feedback === 'string' && opts.feedback !== '') {
      slot.feedback = opts.feedback
    }
    try { slot.cleanup?.() } catch { /* ignore */ }

    let finalAllow = decision !== 'deny'
    let persisted = true
    try {
      app.authority.recordOwnerDecision({
        sessionId: slot.pending.sessionId,
        callId: slot.pending.callId,
        tool: slot.pending.tool,
        capabilities: [...slot.pending.capabilities],
        outcome: finalAllow ? 'allowed-once' : 'denied',
        decision,
        ...(opts.ttlMs === undefined ? {} : { ttlMs: opts.ttlMs }),
        ...(opts.feedback === undefined ? {} : { feedback: opts.feedback }),
        ...(opts.narrowedScope === undefined ? {} : { narrowedScope: opts.narrowedScope }),
      })
      slot.recorded = true
    } catch {
      // Fail-closed: if persisting the decision fails, never grant execution and do not ack allow=true.
      finalAllow = false
      persisted = false
    }
    slot.resolve(finalAllow)
    return persisted
  }

  function rejectAllForSession(sessionId: string): void {
    const map = pendingBySession.get(sessionId)
    if (!map) return
    for (const approvalId of [...map.keys()]) {
      settleSlot(sessionId, approvalId, false)
    }
  }

  function makeLiveApprovalAdapter(sessionId: string): OwnerV2LiveApprovalAdapter {
    return {
      listPending(): readonly PendingApprovalDescriptor[] {
        const map = pendingBySession.get(sessionId)
        if (!map) return []
        const out: PendingApprovalDescriptor[] = []
        for (const slot of map.values()) {
          if (!slot.settled) out.push(slot.desc)
        }
        return out
      },
      find(turnId: string, approvalId: string): PendingApprovalDescriptor | undefined {
        const slot = pendingBySession.get(sessionId)?.get(approvalId)
        if (!slot || slot.settled || slot.desc.turnId !== turnId) return undefined
        return slot.desc
      },
      answer(approvalId: string, answer: boolean | OwnerV2LiveApprovalAnswer): boolean {
        return settleSlot(sessionId, approvalId, answer)
      },
      onNoObserver(): void {
        // Once Owner v2 has claimed a pending approval from ApprovalBridge, external v1 was never
        // prompted and cannot answer it; losing the last v2 observer must unconditionally fail closed.
        rejectAllForSession(sessionId)
      },
    }
  }

  const server = createOwnerV2Server({
    pipeName,
    bus,
    sessions: new Map<string, OwnerV2SessionBinding>(),
    ...(options.stopController ? { stopController: options.stopController } : {}),
    ...(options.onStopS2 ? { onStopS2: options.onStopS2 } : {}),
    ...(options.backpressureHighWaterBytes !== undefined
      ? { backpressureHighWaterBytes: options.backpressureHighWaterBytes }
      : {}),
    ...(options.domain !== undefined ? { domain: options.domain } : {}),
    ...(options.sessionControl !== undefined ? { sessionControl: options.sessionControl } : {}),
    canvas: {
      ...(app.canvasLayout !== undefined ? { store: app.canvasLayout } : {}),
      ...(app.canvasLayoutError !== undefined ? { error: app.canvasLayoutError } : {}),
      ...(options.workspace !== undefined ? { workspace: options.workspace } : {}),
      protectedRoots: [...app.authority.protectedRootPaths(), dataRoot],
      checkLocalOnlyPath: (absPath: string) => app.authority.isLocalOnlyPath(absPath),
    },
    stage3: {
      ...(app.workspaceUndo !== undefined ? { workspaceUndo: app.workspaceUndo } : {}),
      sandboxBackend: app.sandboxBackend,
      driftTracker,
      ...(options.workspace !== undefined ? { defaultWorkspaceKey: options.workspace } : {}),
      // P0-1：重算命令走与 pwsh 工具同一套 OS 沙箱，不再以整机权限同步执行。
      runCommand: createSandboxedLineageRunner({
        backend: app.sandboxBackend,
        ...(app.resolvedConfig.config.sandbox.toolchainPaths.length > 0
          ? { pathAppend: app.resolvedConfig.config.sandbox.toolchainPaths }
          : {}),
      }),
    },
    stage4: {
      draftReadonlyTracker,
    },
  })

  function bindIfPrimary(info: {
    sessionId: string
    actor: AgentActor
    journal: SessionJournal
    worker: boolean
  }): void {
    if (closed) return
    if (info.worker || app.authority.isSubagentSession(info.sessionId)) return
    const binding: OwnerV2SessionBinding = {
      sessionId: info.sessionId,
      actor: info.actor,
      journal: info.journal,
      ledger: app.ledger,
      authority: app.authority,
      approve: () => {
        throw new Error('live production approval must settle via liveApproval adapter')
      },
      pending: () => undefined,
      history: (branch = 'main') => project(info.journal.events(), branch),
      liveApproval: makeLiveApprovalAdapter(info.sessionId),
      ...(options.workspace === undefined ? {} : {
        submitInput: makeSubmitInput(info.sessionId, info.actor, info.journal),
        workspace: options.workspace,
        protectedRoots: [...app.authority.protectedRootPaths(), dataRoot],
      }),
      checkLocalOnlyPath: (absPath: string) => app.authority.isLocalOnlyPath(absPath),
      listSnapshots: () => {
        const task = app.ledger.taskForSession(info.sessionId)
        if (!task || !app.workspaceUndo) return []
        return app.workspaceUndo.listSnapshots(task.id).map((s) => ({
          snapshotId: s.snapshotId,
          ...(s.stepNo === null ? {} : { stepNo: s.stepNo }),
          createdAtMs: s.createdAt,
        }))
      },
      captureForkSnapshot: (branchId: string) => {
        const task = app.ledger.taskForSession(info.sessionId)
        if (!task || !app.workspaceUndo) return undefined
        try {
          return app.workspaceUndo.captureManualSnapshot(task.id, `fork:${branchId}`).snapshotId
        } catch {
          return undefined
        }
      },
    }
    server.attachSession(binding)
  }

  for (const existing of nativeCtx.listNativeSessions()) {
    bindIfPrimary(existing)
  }

  const offLifecycle = nativeCtx.onNativeSessionLifecycle((ev) => {
    if (closed) return
    if (ev.kind === 'opened') {
      bindIfPrimary(ev)
    } else if (ev.kind === 'closed') {
      rejectAllForSession(ev.sessionId)
      submitDigests.delete(ev.sessionId)
      server.detachSession(ev.sessionId)
    }
  })

  const offApproval = nativeCtx.on?.('approval/request', async (rawReq: unknown, nextRaw: unknown) => {
    const next = nextRaw as () => unknown
    if (closed) return next()
    const req = rawReq as {
      callId?: unknown
      reason?: unknown
      signal?: AbortSignal
      session?: { id?: unknown }
    }
    const reqSid = typeof req?.session?.id === 'string' ? req.session.id : ''
    // When Owner v1 is actively serving and no handshaken Owner v2 observer watches this session,
    // defer cleanly to v1 BEFORE consuming ApprovalBridge.
    if (options.hasExternalApprovalOwner?.() && (reqSid === '' || !server.hasObserver(reqSid))) {
      return next()
    }
    const callId = String(req?.callId ?? '')
    const pending = app.approvalBridge.take(callId)
    if (pending === undefined) return next()

    const sid = pending.sessionId
    // Fail-closed for subagents or when no handshaken owner v2 client is observing this session.
    if (app.authority.isSubagentSession(sid) || !server.hasObserver(sid)) {
      try {
        app.authority.recordOwnerDecision({
          sessionId: sid,
          callId: pending.callId,
          tool: pending.tool,
          capabilities: pending.capabilities,
          outcome: 'denied',
        })
      } catch { /* fail-closed */ }
      return 'rejected'
    }

    const actor = nativeCtx.sessionActor?.(sid)
    const turnId = actor?.activeTurnId ?? 'live-turn'
    const branchId = nativeCtx.sessionJournal?.(sid)?.turnEvents(turnId).find((e) => e.kind === 'accepted')?.branch ?? 'main'
    const task = app.ledger.taskForSession(sid)
    const taskId = task?.id ?? ''
    const taskRevision = task?.revision ?? 0
    const stepNo = task ? app.ledger.steps(task.id).length : 0
    const argsDigest = sha256hex(canonicalJson({
      tool: pending.tool,
      capabilities: pending.capabilities,
      callId: pending.callId,
    }))
    const approvalId = computeApprovalId({
      epoch: bus.epoch(),
      sessionId: sid,
      turnId,
      effectId: pending.callId,
      argsDigest,
      taskRevision,
    })
    const reason = typeof req?.reason === 'string' && req.reason !== ''
      ? req.reason
      : 'owner approval required'
    const desc: PendingApprovalDescriptor = {
      approvalId,
      callId: pending.callId,
      turnId,
      effectId: pending.callId,
      taskId,
      stepNo,
      taskRevision,
      tool: pending.tool,
      argsDigest,
      capabilities: [...pending.capabilities],
      reason,
      ...(pending.riskTier === undefined ? {} : { riskTier: pending.riskTier }),
      ...(pending.grantable === undefined ? {} : { grantable: pending.grantable }),
      ...(pending.narrowedScope === undefined ? {} : { narrowedScope: pending.narrowedScope }),
    }

    let activeSlot: PendingLiveSlot | undefined
    const allow = await new Promise<boolean>((resolve) => {
      const slot: PendingLiveSlot = {
        desc,
        pending: {
          sessionId: sid,
          callId: pending.callId,
          tool: pending.tool,
          capabilities: [...pending.capabilities],
        },
        resolve,
        settled: false,
        recorded: false,
      }
      activeSlot = slot
      let map = pendingBySession.get(sid)
      if (!map) {
        map = new Map<string, PendingLiveSlot>()
        pendingBySession.set(sid, map)
      }
      map.set(approvalId, slot)

      const signal = req?.signal
      if (signal) {
        const onAbort = () => { settleSlot(sid, approvalId, false) }
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
        slot.cleanup = () => signal.removeEventListener('abort', onAbort)
      }

      bus.recordPendingApproval(sid, branchId, desc)
    })

    if (allow) return 'allowed-once'
    const feedback = activeSlot?.feedback
    return feedback !== undefined && feedback !== '' ? { approved: false, feedback } : 'rejected'
  }, { prepend: true })

  // A2: tool-call start for Owner v2. This is the same point as v1 attachToolFeed
  // (`tools/execute`: guard/approval passed, tool body about to run), but Owner v2
  // carries it as an ephemeral structured UI frame keyed to the durable invocation id.
  // The durable `effect.settled` remains the authoritative result.
  const truncateFeedDetail = (v: unknown, n = 1200): string => {
    let s = ''
    try {
      s = typeof v === 'string' ? v : JSON.stringify(v ?? {})
    } catch { s = '' }
    if (s === undefined) return ''
    return s.length > n ? `${s.slice(0, n)}…` : s
  }
  const offToolCall = nativeCtx.on?.('tools/execute', (execution: unknown, next: unknown) => {
    try {
      const exec = execution as {
        callId?: unknown
        name?: unknown
        arguments?: unknown
        agent?: { session?: { id?: unknown } }
        session?: { id?: unknown }
      }
      const sid = typeof exec?.agent?.session?.id === 'string'
        ? exec.agent.session.id
        : (typeof exec?.session?.id === 'string' ? exec.session.id : '')
      const callId = String(exec?.callId ?? '')
      const name = typeof exec?.name === 'string' ? exec.name : ''
      if (sid !== '' && callId !== '' && name !== '' && !app.authority.isSubagentSession(sid)) {
        const kind = classifyToolKind(name)
        const normalized = normalizeToolArgs(name, exec.arguments)
        const presentation = extractCallPresentation(name, kind, normalized)
        const turnId = nativeCtx.sessionActor?.(sid)?.activeTurnId ?? ''
        server.emitEphemeral(sid, turnId, 'ui', '', {
          type: 'tool.call',
          callId,
          name,
          detail: truncateFeedDetail(normalized),
          ...(presentation.title === '' ? {} : { title: presentation.title }),
          ...(presentation.preview === undefined ? {} : { preview: presentation.preview }),
        })
      }
    } catch { /* observer never blocks a tool call */ }
    return (next as () => unknown)()
  })

  const wsForDrift = options.workspace && options.workspace.trim() !== '' ? options.workspace : undefined
  app.setSharedBranchDriftChecker?.((sid, branchId) => {
    if (closed) return null
    if (draftReadonlyTracker.isActive(sid, branchId)) {
      return `[draft-readonly] 当前分支「${branchId}」正在执行只读草案规划，禁止写盘/删除/写命令。`
    }
    if (!wsForDrift) return null
    const preFp = driftTracker.getPreTurnFingerprint(sid, branchId)
    if (!preFp) return null
    const lastWriter = driftTracker.getLastSharedWriter(wsForDrift)
    if (lastWriter === branchId) return null
    const meta = app.canvasLayout?.getBranchMeta(sid, branchId) ?? null
    if (meta?.worktreePath) return null
    const currentFp = computeWorkspaceFingerprint(wsForDrift).hash
    if (currentFp === preFp) return null
    return `[workspace-drift] 回合中途检测到其他分支（${lastWriter}）修改了共享工作区（${preFp.slice(0, 10)} → ${currentFp.slice(0, 10)}），已暂停写入。`
  })

  let endpointPath: string | undefined
  if (options.publishEndpoint !== false) {
    endpointPath = join(dataRoot, OWNER_V2_ENDPOINT_FILE)
    const tmpPath = `${endpointPath}.tmp`
    const payload: OwnerV2EndpointInfo = {
      version: `${OWNER_V2_MAJOR}.${OWNER_V2_MINOR}`,
      pipe: pipeName,
      pid: process.pid,
      startedAt: Date.now(),
      engine: 'native',
    }
    try {
      writeFileSync(tmpPath, JSON.stringify(payload), 'utf8')
      renameSync(tmpPath, endpointPath)
    } catch (err) {
      try { rmSync(tmpPath, { force: true }) } catch { /* ignore */ }
      offLifecycle()
      offApproval?.()
      offToolCall?.()
      app.setSharedBranchDriftChecker?.(undefined)
      app.setDraftReadonlyProvider?.(undefined)
      server.close()
      bus.close()
      throw err
    }
  }

  return {
    pipeName,
    endpointPath,
    bus,
    server,
    recordTaskVerified(sessionId, info) {
      if (closed) return
      bus.recordTaskVerified(sessionId, info)
    },
    recordStatePatch(sessionId, patch) {
      if (closed) return
      bus.recordStatePatch(sessionId, patch)
    },
    emitUi(payload) {
      if (closed) return
      server.emitUi(payload)
    },
    close(): void {
      if (closed) return
      closed = true
      // Strict reverse order: remove endpoint -> unhook -> fail-closed pending -> close server -> close bus.
      if (endpointPath !== undefined) {
        try { rmSync(endpointPath, { force: true }) } catch { /* ignore */ }
      }
      try { offLifecycle() } catch { /* ignore */ }
      try { offApproval?.() } catch { /* ignore */ }
      try { offToolCall?.() } catch { /* ignore */ }
      try { app.setSharedBranchDriftChecker?.(undefined) } catch { /* ignore */ }
      try { app.setDraftReadonlyProvider?.(undefined) } catch { /* ignore */ }
      for (const sid of [...pendingBySession.keys()]) {
        rejectAllForSession(sid)
      }
      server.close()
      bus.close()
    },
  }
}
