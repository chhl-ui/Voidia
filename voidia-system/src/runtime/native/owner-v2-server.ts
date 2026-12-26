/**
 * Owner Protocol v2 multi-client named-pipe server (composition shell).
 *
 * Delegates transport, fork/drift, canvas/lineage, draft cards, and core RPCs
 * to cohesive DAG modules under `src/runtime/native/`.
 */
import type { Socket } from 'node:net'
import { formatUnknownError } from '../../core/error-text.ts'
import { createOwnerV2CanvasHandlers } from './owner-v2-canvas-handlers.ts'
import { createOwnerV2CoreHandlers } from './owner-v2-core-handlers.ts'
import { createOwnerV2DraftHandlers } from './owner-v2-draft-handlers.ts'
import { handlePostTurnDriftCommit } from './owner-v2-fork-drift.ts'
import {
  OWNER_V2_CAPABILITIES,
  decodeOwnerV2Request,
  lineParser,
  listenPipe,
  type OwnerV2Request,
} from './owner-v2-protocol.ts'
import { DEFAULT_HIGH_WATER_BYTES } from './owner-v2-server-helpers.ts'
import type {
  ClientConn,
  OwnerV2Server,
  OwnerV2ServerCtx,
  OwnerV2ServerOptions,
  OwnerV2ServerStats,
  OwnerV2SessionBinding,
} from './owner-v2-server-types.ts'
import { createWorkspaceDriftStateTracker } from './owner-v2-stage3.ts'
import { createDraftReadonlyTracker } from './owner-v2-stage4.ts'
import { createOwnerV2Transport } from './owner-v2-transport.ts'

export type {
  OwnerV2DomainHandlers,
  OwnerV2LiveApprovalAdapter,
  OwnerV2LiveApprovalAnswer,
  OwnerV2Server,
  OwnerV2ServerOptions,
  OwnerV2ServerStats,
  OwnerV2SessionBinding,
  OwnerV2SessionControlHandlers,
} from './owner-v2-server-types.ts'

export function createOwnerV2Server(options: OwnerV2ServerOptions): OwnerV2Server {
  const {
    pipeName,
    bus,
    sessions: initialSessions,
    authorizeConnection,
    onReplayPage,
    stage3,
    stage4,
  } = options

  const driftTracker = stage3?.driftTracker ?? createWorkspaceDriftStateTracker()
  const draftReadonlyTracker = stage4?.draftReadonlyTracker ?? createDraftReadonlyTracker()
  const highWaterBytes = options.backpressureHighWaterBytes ?? DEFAULT_HIGH_WATER_BYTES
  const capabilitySet = new Set<string>(OWNER_V2_CAPABILITIES)
  const sessions = new Map<string, OwnerV2SessionBinding>()
  const sessionUnsubs = new Map<string, (() => void)[]>()
  const conns = new Set<ClientConn>()
  const answeredApprovals = new Map<string, { approvalId: string; allow: boolean; turnId: string; effectId: string }>()
  const rejectedApprovals = new Map<string, string>()

  let closed = false
  let connSeq = 0
  const statsData: OwnerV2ServerStats = {
    activeConnections: 0,
    ephemeralSent: 0,
    ephemeralCoalesced: 0,
    ephemeralDropped: 0,
    disconnectedPendingApprovalsFailClosed: 0,
  }

  const transport = createOwnerV2Transport({
    bus,
    conns,
    highWaterBytes,
    statsData,
    isClosed: () => closed,
    ...(onReplayPage !== undefined ? { onReplayPage } : {}),
  })

  const ctx: OwnerV2ServerCtx = {
    options,
    bus,
    sessions,
    conns,
    driftTracker,
    draftReadonlyTracker,
    capabilitySet,
    transport,
    answeredApprovals,
    rejectedApprovals,
    defaultVisibleSessionId(conn: ClientConn): string | undefined {
      return [...conn.visibleSessions].find((s) => sessions.has(s))
    },
    requireSession(conn: ClientConn, rpcId: string, sessionId: string): OwnerV2SessionBinding | undefined {
      if (!conn.visibleSessions.has(sessionId)) {
        transport.sendError(conn, rpcId, 'session-not-visible', `session "${sessionId}" is not visible to this connection`)
        return undefined
      }
      const binding = sessions.get(sessionId)
      if (!binding) {
        transport.sendError(conn, rpcId, 'session-not-visible', `session "${sessionId}" does not exist`)
        return undefined
      }
      return binding
    },
    checkEpoch(conn: ClientConn, rpcId: string, expectedEpoch: number): boolean {
      const current = bus.epoch()
      if (expectedEpoch !== current) {
        transport.sendError(conn, rpcId, 'stale-epoch', `expected epoch ${expectedEpoch}, current epoch is ${current}`, {
          currentEpoch: current,
        })
        return false
      }
      return true
    },
  }

  const core = createOwnerV2CoreHandlers(ctx)
  const canvasHandlers = createOwnerV2CanvasHandlers(ctx)
  const draftHandlers = createOwnerV2DraftHandlers(ctx)

  function detachSession(sessionId: string): void {
    const list = sessionUnsubs.get(sessionId)
    if (list) {
      for (const unsub of list) {
        try { unsub() } catch { /* ignore */ }
      }
      sessionUnsubs.delete(sessionId)
    }
    draftHandlers.clearSessionDrafts(sessionId)
    const prefix = `${sessionId}:`
    for (const key of [...answeredApprovals.keys()]) {
      if (key.startsWith(prefix)) answeredApprovals.delete(key)
    }
    for (const [approvalId, ownerSid] of [...rejectedApprovals.entries()]) {
      if (ownerSid === sessionId) rejectedApprovals.delete(approvalId)
    }
    driftTracker.clearSession(sessionId)
    sessions.delete(sessionId)
  }

  function attachSession(binding: OwnerV2SessionBinding): void {
    if (closed) return
    if (sessions.has(binding.sessionId)) {
      detachSession(binding.sessionId)
    }
    sessions.set(binding.sessionId, binding)
    const list: (() => void)[] = [
      bus.attachJournal(
        binding.sessionId,
        binding.journal,
        (turnId) => core.resolvePendingApproval(binding, turnId),
      ),
      binding.actor.onDelta((turnId, text) => {
        transport.emitEphemeral(binding.sessionId, turnId, 'delta', text)
      }),
      binding.journal.onCommit((events) => {
        draftHandlers.handleDraftTurnCommit(binding, events)
        handlePostTurnDriftCommit(ctx, binding, events)
      }),
    ]
    sessionUnsubs.set(binding.sessionId, list)
    // Default (unrestricted) owner connections automatically observe newly opened owner sessions.
    if (!authorizeConnection) {
      for (const conn of conns) {
        if (!conn.closed) conn.visibleSessions.add(binding.sessionId)
      }
    }
  }

  for (const binding of initialSessions.values()) {
    attachSession(binding)
  }

  async function handleRequest(conn: ClientConn, req: OwnerV2Request): Promise<void> {
    if (req.type === 'hello') {
      core.handleHello(conn, req)
      return
    }
    if (!conn.handshaken) {
      transport.sendError(conn, req.rpcId, 'handshake-required', 'hello handshake must complete before issuing RPCs')
      return
    }
    switch (req.type) {
      case 'snapshot': core.handleSnapshot(conn, req.rpcId); return
      case 'subscribe': core.handleSubscribe(conn, req); return
      case 'stop': await core.handleStop(conn, req); return
      case 'domain.query': await core.handleDomainQuery(conn, req); return
      case 'domain.mutate': await core.handleDomainMutate(conn, req); return
      case 'session.switch': await core.handleSessionSwitch(conn, req); return
      case 'session.new': await core.handleSessionNew(conn, req); return
      case 'session.graph': core.handleSessionGraph(conn, req); return
      case 'session.bodies': core.handleSessionBodies(conn, req); return
      case 'canvas.layout.get': canvasHandlers.handleCanvasLayoutGet(conn, req); return
      case 'canvas.layout.patch': canvasHandlers.handleCanvasLayoutPatch(conn, req); return
      case 'canvas.layout.reset': canvasHandlers.handleCanvasLayoutReset(conn, req); return
      case 'branch.drift.resolve': await canvasHandlers.handleBranchDriftResolve(conn, req); return
      case 'branch.worktree.cleanup': canvasHandlers.handleBranchWorktreeCleanup(conn, req); return
      case 'lineage.impact': canvasHandlers.handleLineageImpact(conn, req); return
      case 'lineage.recompute': await canvasHandlers.handleLineageRecompute(conn, req); return
      case 'draft.dismiss': draftHandlers.handleDraftDismiss(conn, req); return
      case 'draft.propose':
      case 'draft.confirm':
      case 'turn.submit':
      case 'turn.steer':
      case 'session.fork':
      case 'branch.synthesize':
      case 'approval.answer':
      case 'task.verify': {
        if (!ctx.checkEpoch(conn, req.rpcId, req.expectedEpoch)) return
        const binding = ctx.requireSession(conn, req.rpcId, req.sessionId)
        if (!binding) return
        switch (req.type) {
          case 'draft.propose': draftHandlers.handleDraftPropose(conn, binding, req); return
          case 'draft.confirm': draftHandlers.handleDraftConfirm(conn, binding, req); return
          case 'turn.submit': await core.handleTurnSubmit(conn, binding, req); return
          case 'turn.steer': await core.handleTurnSteer(conn, binding, req); return
          case 'session.fork': core.handleSessionFork(conn, binding, req); return
          case 'branch.synthesize': core.handleBranchSynthesize(conn, binding, req); return
          case 'approval.answer': core.handleApprovalAnswer(conn, binding, req); return
          case 'task.verify': core.handleTaskVerify(conn, binding, req); return
        }
      }
      default: {
        const _exhaustive: never = req
        throw new Error(`unhandled request type: ${String(_exhaustive)}`)
      }
    }
  }

  function onDisconnect(conn: ClientConn): void {
    if (conn.closed) return
    conn.closed = true
    transport.stopSubscription(conn)
    conns.delete(conn)
    statsData.activeConnections = conns.size
    for (const wake of conn.drainWaiters.splice(0)) wake()
    // Fail-closed disconnect audit: if no owner client remains attached to a session awaiting approval,
    // never auto-approve and never cancel running turns.
    for (const sid of conn.visibleSessions) {
      const binding = sessions.get(sid)
      if (!binding) continue
      const stillObserved = [...conns].some((c) => !c.closed && c.handshaken && c.visibleSessions.has(sid))
      if (!stillObserved) {
        const pending = core.listPendingApprovals(binding)
        if (pending.length > 0) {
          statsData.disconnectedPendingApprovalsFailClosed += pending.length
          binding.liveApproval?.onNoObserver?.()
        }
      }
    }
  }

  const pipe = listenPipe(pipeName)
  pipe.server.on('connection', (socket: Socket) => {
    if (closed) {
      try { socket.destroy() } catch { /* ignore */ }
      return
    }
    const id = ++connSeq
    const auth = authorizeConnection ? authorizeConnection(id) : { visibleSessions: [...sessions.keys()] }
    const visible = new Set(auth.visibleSessions.filter((s) => sessions.has(s)))
    const conn: ClientConn = {
      id,
      socket,
      closed: false,
      handshaken: false,
      visibleSessions: visible,
      backpressured: false,
      drainWaiters: [],
    }
    conns.add(conn)
    statsData.activeConnections = conns.size

    socket.on('data', lineParser(
      (raw) => {
        if (conn.closed) return
        const decoded = decodeOwnerV2Request(raw)
        if (!decoded.ok) {
          transport.sendError(conn, decoded.rpcId, decoded.code, decoded.message)
          return
        }
        void handleRequest(conn, decoded.request).catch((e) => {
          transport.sendError(conn, decoded.request.rpcId, 'internal', formatUnknownError(e))
        })
      },
      (badLine) => {
        transport.sendError(conn, '', 'bad-request', `invalid JSON line (length ${badLine.length})`)
      },
    ))
    socket.on('close', () => onDisconnect(conn))
    socket.on('error', () => onDisconnect(conn))
  })

  function hasObserver(sessionId: string): boolean {
    for (const c of conns) {
      if (!c.closed && c.handshaken && c.visibleSessions.has(sessionId)) return true
    }
    return false
  }

  return {
    pipeName,
    attachSession,
    detachSession,
    hasObserver,
    stats: () => ({ ...statsData, activeConnections: conns.size }),
    emitEphemeral: transport.emitEphemeral,
    emitUi: transport.emitUi,
    close(): void {
      if (closed) return
      closed = true
      for (const sid of [...sessionUnsubs.keys()]) {
        detachSession(sid)
      }
      for (const conn of [...conns]) {
        onDisconnect(conn)
        try { conn.socket.destroy() } catch { /* ignore */ }
      }
      pipe.close()
    },
  }
}
