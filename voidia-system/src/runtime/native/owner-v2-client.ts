/**
 * Lightweight Owner Protocol v2 named-pipe client.
 * Carries zero domain or storage logic; correlates RPC responses by `rpcId` and
 * exposes stream frames plus `pauseRead()`/`resumeRead()` for real-pipe backpressure tests.
 */
import type { Socket } from 'node:net'
import {
  encode,
  lineParser,
  pipeConnect,
  type OwnerV2ApprovalAnswerRequest,
  type OwnerV2ApprovalResult,
  type OwnerV2BranchDriftResolveRequest,
  type OwnerV2BranchDriftResolveResult,
  type OwnerV2BranchSynthesizeRequest,
  type OwnerV2BranchSynthesizeResult,
  type OwnerV2BranchWorktreeCleanupRequest,
  type OwnerV2BranchWorktreeCleanupResult,
  type OwnerV2CanvasLayoutGetRequest,
  type OwnerV2CanvasLayoutGetResult,
  type OwnerV2CanvasLayoutPatchRequest,
  type OwnerV2CanvasLayoutPatchResult,
  type OwnerV2CanvasLayoutResetRequest,
  type OwnerV2CanvasLayoutResetResult,
  type OwnerV2DomainMutateRequest,
  type OwnerV2DomainMutateResult,
  type OwnerV2DomainQueryRequest,
  type OwnerV2DomainQueryResult,
  type OwnerV2DraftConfirmRequest,
  type OwnerV2DraftConfirmResult,
  type OwnerV2DraftDismissRequest,
  type OwnerV2DraftDismissResult,
  type OwnerV2DraftProposeRequest,
  type OwnerV2DraftProposeResult,
  type OwnerV2ErrorCode,
  type OwnerV2Frame,
  type OwnerV2HelloRequest,
  type OwnerV2HelloResult,
  type OwnerV2LineageImpactRequest,
  type OwnerV2LineageImpactResult,
  type OwnerV2LineageRecomputeRequest,
  type OwnerV2LineageRecomputeResult,
  type OwnerV2SessionBodiesRequest,
  type OwnerV2SessionForkRequest,
  type OwnerV2SessionForkResult,
  type OwnerV2SessionGraphRequest,
  type OwnerV2SessionNewRequest,
  type OwnerV2SessionNewResult,
  type OwnerV2SessionSwitchRequest,
  type OwnerV2SessionSwitchResult,
  type OwnerV2SnapshotResult,
  type OwnerV2SteerResult,
  type OwnerV2StopRequest,
  type OwnerV2StopResult,
  type OwnerV2SubmitResult,
  type OwnerV2SubscribeRequest,
  type OwnerV2SubscribeResult,
  type OwnerV2TaskVerifyRequest,
  type OwnerV2TurnSteerRequest,
  type OwnerV2TurnSubmitRequest,
  type OwnerV2VerifyResult,
} from './owner-v2-protocol.ts'
import type { SessionBodiesResult, SessionGraphResult } from './session-dag.ts'

export class OwnerV2RpcError extends Error {
  readonly code: OwnerV2ErrorCode
  readonly details?: Record<string, unknown>
  constructor(code: OwnerV2ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'OwnerV2RpcError'
    this.code = code
    this.details = details
  }
}

export interface OwnerV2Client {
  hello(params: Omit<OwnerV2HelloRequest, 'type' | 'rpcId'>): Promise<OwnerV2HelloResult>
  subscribe(params: Omit<OwnerV2SubscribeRequest, 'type' | 'rpcId'>): Promise<OwnerV2SubscribeResult>
  snapshot(): Promise<OwnerV2SnapshotResult>
  submit(params: Omit<OwnerV2TurnSubmitRequest, 'type' | 'rpcId'>): Promise<OwnerV2SubmitResult>
  steer(params: Omit<OwnerV2TurnSteerRequest, 'type' | 'rpcId'>): Promise<OwnerV2SteerResult>
  answerApproval(params: Omit<OwnerV2ApprovalAnswerRequest, 'type' | 'rpcId'>): Promise<OwnerV2ApprovalResult>
  verifyTask(params: Omit<OwnerV2TaskVerifyRequest, 'type' | 'rpcId'>): Promise<OwnerV2VerifyResult>
  domainQuery(params: Omit<OwnerV2DomainQueryRequest, 'type' | 'rpcId'>): Promise<OwnerV2DomainQueryResult>
  domainMutate(params: Omit<OwnerV2DomainMutateRequest, 'type' | 'rpcId'>): Promise<OwnerV2DomainMutateResult>
  switchSession(params: Omit<OwnerV2SessionSwitchRequest, 'type' | 'rpcId'>): Promise<OwnerV2SessionSwitchResult>
  newSession(params: Omit<OwnerV2SessionNewRequest, 'type' | 'rpcId'>): Promise<OwnerV2SessionNewResult>
  forkSession(params: Omit<OwnerV2SessionForkRequest, 'type' | 'rpcId'>): Promise<OwnerV2SessionForkResult>
  sessionGraph(params: Omit<OwnerV2SessionGraphRequest, 'type' | 'rpcId'>): Promise<SessionGraphResult>
  sessionBodies(params: Omit<OwnerV2SessionBodiesRequest, 'type' | 'rpcId'>): Promise<SessionBodiesResult>
  synthesizeBranch(params: Omit<OwnerV2BranchSynthesizeRequest, 'type' | 'rpcId'>): Promise<OwnerV2BranchSynthesizeResult>
  canvasLayoutGet(params: Omit<OwnerV2CanvasLayoutGetRequest, 'type' | 'rpcId'>): Promise<OwnerV2CanvasLayoutGetResult>
  canvasLayoutPatch(params: Omit<OwnerV2CanvasLayoutPatchRequest, 'type' | 'rpcId'>): Promise<OwnerV2CanvasLayoutPatchResult>
  canvasLayoutReset(params: Omit<OwnerV2CanvasLayoutResetRequest, 'type' | 'rpcId'>): Promise<OwnerV2CanvasLayoutResetResult>
  resolveBranchDrift(params: Omit<OwnerV2BranchDriftResolveRequest, 'type' | 'rpcId'>): Promise<OwnerV2BranchDriftResolveResult>
  cleanupBranchWorktree(params: Omit<OwnerV2BranchWorktreeCleanupRequest, 'type' | 'rpcId'>): Promise<OwnerV2BranchWorktreeCleanupResult>
  lineageImpact(params?: Omit<OwnerV2LineageImpactRequest, 'type' | 'rpcId'>): Promise<OwnerV2LineageImpactResult>
  lineageRecompute(params: Omit<OwnerV2LineageRecomputeRequest, 'type' | 'rpcId'>): Promise<OwnerV2LineageRecomputeResult>
  draftPropose(params: Omit<OwnerV2DraftProposeRequest, 'type' | 'rpcId'>): Promise<OwnerV2DraftProposeResult>
  draftConfirm(params: Omit<OwnerV2DraftConfirmRequest, 'type' | 'rpcId'>): Promise<OwnerV2DraftConfirmResult>
  draftDismiss(params: Omit<OwnerV2DraftDismissRequest, 'type' | 'rpcId'>): Promise<OwnerV2DraftDismissResult>
  stop(params: Omit<OwnerV2StopRequest, 'type' | 'rpcId'>): Promise<OwnerV2StopResult>
  callRaw(payload: Record<string, unknown>): Promise<unknown>
  onFrame(listener: (frame: OwnerV2Frame) => void): () => void
  pauseRead(): void
  resumeRead(): void
  close(): void
}

export async function connectOwnerV2(pipeName: string, timeoutMs = 5000): Promise<OwnerV2Client> {
  const socket: Socket = await pipeConnect(pipeName)
  let seq = 0
  let closed = false
  const pending = new Map<string, { resolve: (data: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  const listeners = new Set<(frame: OwnerV2Frame) => void>()

  const rejectAll = (reason: string) => {
    for (const [id, p] of pending.entries()) {
      clearTimeout(p.timer)
      p.reject(new Error(reason))
      pending.delete(id)
    }
  }

  socket.on('data', lineParser(
    (raw) => {
      if (raw === null || typeof raw !== 'object') return
      const frame = raw as OwnerV2Frame
      if (frame.type === 'rpc.ok' || frame.type === 'rpc.error') {
        const waiter = pending.get(frame.rpcId)
        if (waiter) {
          clearTimeout(waiter.timer)
          pending.delete(frame.rpcId)
          if (frame.type === 'rpc.ok') waiter.resolve(frame.data)
          else waiter.reject(new OwnerV2RpcError(frame.code, frame.message, frame.details))
        }
        return
      }
      for (const listener of [...listeners]) {
        try { listener(frame) } catch { /* ignore observer error */ }
      }
    },
    () => { /* ignore malformed lines */ },
  ))

  socket.on('close', () => {
    closed = true
    rejectAll('connection closed')
  })
  socket.on('error', (err) => {
    closed = true
    rejectAll(err.message)
  })

  function callRaw(payload: Record<string, unknown>): Promise<unknown> {
    if (closed) return Promise.reject(new Error('connection closed'))
    const rpcId = typeof payload.rpcId === 'string' && payload.rpcId.length > 0
      ? payload.rpcId
      : `rpc-${++seq}`
    const full = { ...payload, rpcId }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(rpcId)
        reject(new Error(`RPC ${rpcId} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      pending.set(rpcId, { resolve, reject, timer })
      try {
        socket.write(encode(full))
      } catch (e) {
        clearTimeout(timer)
        pending.delete(rpcId)
        reject(e instanceof Error ? e : new Error(String(e)))
      }
    })
  }

  return {
    hello: (params) => callRaw({ type: 'hello', ...params }) as Promise<OwnerV2HelloResult>,
    subscribe: (params) => callRaw({ type: 'subscribe', ...params }) as Promise<OwnerV2SubscribeResult>,
    snapshot: () => callRaw({ type: 'snapshot' }) as Promise<OwnerV2SnapshotResult>,
    submit: (params) => callRaw({ type: 'turn.submit', ...params }) as Promise<OwnerV2SubmitResult>,
    steer: (params) => callRaw({ type: 'turn.steer', ...params }) as Promise<OwnerV2SteerResult>,
    answerApproval: (params) => callRaw({ type: 'approval.answer', ...params }) as Promise<OwnerV2ApprovalResult>,
    verifyTask: (params) => callRaw({ type: 'task.verify', ...params }) as Promise<OwnerV2VerifyResult>,
    domainQuery: (params) => callRaw({ type: 'domain.query', ...params }) as Promise<OwnerV2DomainQueryResult>,
    domainMutate: (params) => callRaw({ type: 'domain.mutate', ...params }) as Promise<OwnerV2DomainMutateResult>,
    switchSession: (params) => callRaw({ type: 'session.switch', ...params }) as Promise<OwnerV2SessionSwitchResult>,
    newSession: (params) => callRaw({ type: 'session.new', ...params }) as Promise<OwnerV2SessionNewResult>,
    forkSession: (params) => callRaw({ type: 'session.fork', ...params }) as Promise<OwnerV2SessionForkResult>,
    sessionGraph: (params) => callRaw({ type: 'session.graph', ...params }) as Promise<SessionGraphResult>,
    sessionBodies: (params) => callRaw({ type: 'session.bodies', ...params }) as Promise<SessionBodiesResult>,
    synthesizeBranch: (params) => callRaw({ type: 'branch.synthesize', ...params }) as Promise<OwnerV2BranchSynthesizeResult>,
    canvasLayoutGet: (params) => callRaw({ type: 'canvas.layout.get', ...params }) as Promise<OwnerV2CanvasLayoutGetResult>,
    canvasLayoutPatch: (params) => callRaw({ type: 'canvas.layout.patch', ...params }) as Promise<OwnerV2CanvasLayoutPatchResult>,
    canvasLayoutReset: (params) => callRaw({ type: 'canvas.layout.reset', ...params }) as Promise<OwnerV2CanvasLayoutResetResult>,
    resolveBranchDrift: (params) => callRaw({ type: 'branch.drift.resolve', ...params }) as Promise<OwnerV2BranchDriftResolveResult>,
    cleanupBranchWorktree: (params) => callRaw({ type: 'branch.worktree.cleanup', ...params }) as Promise<OwnerV2BranchWorktreeCleanupResult>,
    lineageImpact: (params) => callRaw({ type: 'lineage.impact', ...(params ?? {}) }) as Promise<OwnerV2LineageImpactResult>,
    lineageRecompute: (params) => callRaw({ type: 'lineage.recompute', ...params }) as Promise<OwnerV2LineageRecomputeResult>,
    draftPropose: (params) => callRaw({ type: 'draft.propose', ...params }) as Promise<OwnerV2DraftProposeResult>,
    draftConfirm: (params) => callRaw({ type: 'draft.confirm', ...params }) as Promise<OwnerV2DraftConfirmResult>,
    draftDismiss: (params) => callRaw({ type: 'draft.dismiss', ...params }) as Promise<OwnerV2DraftDismissResult>,
    stop: (params) => callRaw({ type: 'stop', ...params }) as Promise<OwnerV2StopResult>,
    callRaw,
    onFrame(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    pauseRead() { socket.pause() },
    resumeRead() { socket.resume() },
    close() {
      if (closed) return
      closed = true
      rejectAll('client closed')
      listeners.clear()
      try { socket.destroy() } catch { /* ignore */ }
    },
  }
}
