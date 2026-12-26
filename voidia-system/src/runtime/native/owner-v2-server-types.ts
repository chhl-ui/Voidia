/**
 * owner-v2-server.ts 的类型契约：服务接口、会话绑定、连接与订阅状态。
 * 仅类型声明；由原入口重导出公开类型。
 */
import type { Socket } from 'node:net'
import type { Authority } from '../../authority/index.ts'
import type { CanvasLayoutStore } from '../../canvas/index.ts'
import type { AgentActor } from '../../engine/actor.ts'
import type { Effect } from '../../engine/contracts.ts'
import type { IsolatedCommandRunner, Ledger } from '../../ledger/index.ts'
import type { StopController } from '../../stop/index.ts'
import type { WorkspaceUndoService } from '../execution/workspace-undo.ts'
import type { SessionJournal } from './journal.ts'
import type { WorkspaceDriftStateTracker } from './owner-v2-stage3.ts'
import type { DraftReadonlyTracker } from './owner-v2-stage4.ts'
import type {
  OwnerV2EventBus,
  PendingApprovalDescriptor,
} from './owner-v2-bus.ts'
import type {
  OwnerV2ApprovalDecision,
  OwnerV2ErrorCode,
  OwnerV2Frame,
  OwnerV2TurnSubmitRequest,
} from './owner-v2-protocol.ts'

export interface OwnerV2LiveApprovalAnswer {
  allow: boolean
  decision?: OwnerV2ApprovalDecision
  ttlMs?: number
  feedback?: string
  narrowedScope?: string
}

export interface OwnerV2LiveApprovalAdapter {
  listPending(): readonly PendingApprovalDescriptor[]
  find(turnId: string, approvalId: string): PendingApprovalDescriptor | undefined
  answer(approvalId: string, answer: boolean | OwnerV2LiveApprovalAnswer): boolean
  onNoObserver?(): void
}

export interface OwnerV2SessionBinding {
  sessionId: string
  actor: AgentActor
  journal: SessionJournal
  ledger: Ledger
  authority: Authority
  approve: (turnId: string) => void
  pending: (turnId: string) => Effect | undefined
  history: (branch?: string) => readonly unknown[]
  liveApproval?: OwnerV2LiveApprovalAdapter
  /**
   * Optional production turn-submit path (attachments/multimodal content).
   * When absent the server keeps the original direct `actor.enqueue({text})` behavior.
   */
  submitInput?: (req: OwnerV2TurnSubmitRequest) => Promise<{
    turnId: string
    status: string
    duplicate: boolean
  }>
  /** Optional workspace path-domain & snapshot hooks for v2.2 DAG/synthesis RPCs. */
  workspace?: string
  protectedRoots?: readonly string[]
  onBranchForked?: (info: { branchId: string; sourceBranch: string; parentSeq: number }) => void
  listSnapshots?: () => readonly { snapshotId: string; stepNo?: number; createdAtMs?: number }[]
  /** Stage 3 · Capture a fresh M3-3 manual baseline snapshot for a write fork (returns undefined when unbound). */
  captureForkSnapshot?: (branchId: string) => string | undefined
  checkLocalOnlyPath?: (absPath: string) => boolean
}

export interface OwnerV2ServerOptions {
  pipeName: string
  bus: OwnerV2EventBus
  sessions: ReadonlyMap<string, OwnerV2SessionBinding>
  stopController?: StopController
  /** Optional callback invoked after an S2 stop response is flushed to the client. */
  onStopS2?: () => void
  /** Server-side authorization mapping each connection to its allowed visible sessions. */
  authorizeConnection?: (connIndex: number) => { visibleSessions: readonly string[] }
  /** Byte threshold on socket.writableLength above which ephemeral frames coalesce/drop. */
  backpressureHighWaterBytes?: number
  /** Optional test hook invoked between initial replay pages to exercise concurrent writes. */
  onReplayPage?: (info: { cursor: number; highWaterSeq: number }) => void
  /**
   * v2.1 thin domain envelope handlers. The server only transports results/errors;
   * all authorization, validation, receipts and patches stay inside
   * `owner-query.ts` / `owner-mutate.ts` (same implementation as the v1 channel).
   */
  domain?: OwnerV2DomainHandlers
  /**
   * v2.1 session.switch / session.new. Injected by chat-serve so the server stays
   * transport-only and does not own session creation/authority semantics.
   */
  sessionControl?: OwnerV2SessionControlHandlers
  /**
   * v2.2 Stage 2 canvas layout store & path-domain guard hooks.
   * When `error` is set, canvas RPCs fail closed preserving the original file.
   */
  canvas?: OwnerV2CanvasOptions
  /**
   * v2.2 Stage 3 write-fork drift & lineage hooks.
   */
  stage3?: OwnerV2Stage3Options
  /**
   * v2.2 Stage 4 dashed draft card readonly tracker.
   */
  stage4?: OwnerV2Stage4Options
}

export interface OwnerV2Stage4Options {
  draftReadonlyTracker?: DraftReadonlyTracker
}

export interface OwnerV2Stage3Options {
  workspaceUndo?: WorkspaceUndoService
  sandboxBackend?: 'local' | 'appcontainer'
  driftTracker?: WorkspaceDriftStateTracker
  defaultWorkspaceKey?: string
  /** `lineage.recompute` 的沙箱命令执行器；缺省用异步子进程。 */
  runCommand?: IsolatedCommandRunner
}

export interface OwnerV2CanvasOptions {
  store?: CanvasLayoutStore
  error?: string
  workspace?: string
  protectedRoots?: readonly string[]
  checkLocalOnlyPath?: (absPath: string) => boolean
}

export interface OwnerV2DomainHandlers {
  query?: (
    what: string,
    args?: Record<string, unknown>,
  ) => Promise<
    | { ok: true; data: unknown }
    | { ok: false; code: string; message: string }
  >
  mutate?: (
    op: string,
    args?: Record<string, unknown>,
  ) => Promise<
    | { ok: true; data: unknown; receipt: string }
    | { ok: false; code: string; message: string }
  >
}

export interface OwnerV2SessionControlHandlers {
  /**
   * Optional read-only check for whether an unattached session exists on disk
   * and may be resumed by an unrestricted owner connection via `session.switch`.
   */
  canResume?: (sessionId: string) => boolean
  switch?: (
    sessionId: string,
  ) => Promise<
    | { ok: true; switched: boolean }
    | { ok: false; code: string; message: string }
  >
  create?: () => Promise<
    | { ok: true; sessionId: string }
    | { ok: false; code: string; message: string }
  >
}

export interface OwnerV2ServerStats {
  activeConnections: number
  ephemeralSent: number
  ephemeralCoalesced: number
  ephemeralDropped: number
  disconnectedPendingApprovalsFailClosed: number
}

export interface OwnerV2Server {
  readonly pipeName: string
  attachSession(binding: OwnerV2SessionBinding): void
  detachSession(sessionId: string): void
  hasObserver(sessionId: string): boolean
  stats(): OwnerV2ServerStats
  emitEphemeral(
    sessionId: string,
    turnId: string,
    kind: 'delta' | 'progress' | 'ui',
    text: string,
    payload?: Record<string, unknown>,
  ): void
  /** Broadcast a transient UI event to every handshaken owner connection. */
  emitUi(payload: Record<string, unknown>): void
  close(): void
}

export interface PendingEphemeralSlot {
  epoch: number
  sessionId: string
  turnId: string
  kind: 'delta' | 'progress' | 'ui'
  text: string
  payload?: Record<string, unknown>
  coalesced: number
  dropped: number
}

export interface SubscriptionState {
  epoch: number
  cursor: number
  deliveredSeq: number
  highWaterSeq: number
  pageSize: number
  syncedSent: boolean
  dirty: boolean
  pumping: boolean
  stopped: boolean
  unsubscribeCommit: () => void
  unsubscribeEpoch: () => void
}

export interface ClientConn {
  id: number
  socket: Socket
  closed: boolean
  handshaken: boolean
  visibleSessions: Set<string>
  backpressured: boolean
  drainWaiters: (() => void)[]
  pendingEphemeral?: PendingEphemeralSlot
  sub?: SubscriptionState
}

/** Internal transport facade passed to handler modules (keeps strict DAG). */
export interface OwnerV2Transport {
  writeFrame(conn: ClientConn, frame: OwnerV2Frame): boolean
  sendOk(conn: ClientConn, rpcId: string, data: unknown): void
  sendError(
    conn: ClientConn,
    rpcId: string,
    code: OwnerV2ErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ): void
  emitEphemeral(
    sessionId: string,
    turnId: string,
    kind: 'delta' | 'progress' | 'ui',
    text: string,
    payload?: Record<string, unknown>,
  ): void
  emitUi(payload: Record<string, unknown>): void
  stopSubscription(conn: ClientConn): void
  pumpSubscription(conn: ClientConn, sub: SubscriptionState): void
}

/** Shared server context passed to handler modules (strict AB6 DAG, zero upward imports). */
export interface OwnerV2ServerCtx {
  readonly options: OwnerV2ServerOptions
  readonly bus: OwnerV2EventBus
  readonly sessions: Map<string, OwnerV2SessionBinding>
  readonly conns: Set<ClientConn>
  readonly driftTracker: WorkspaceDriftStateTracker
  readonly draftReadonlyTracker: DraftReadonlyTracker
  readonly capabilitySet: ReadonlySet<string>
  readonly transport: OwnerV2Transport
  readonly answeredApprovals: Map<string, { approvalId: string; allow: boolean; turnId: string; effectId: string; decision?: string }>
  readonly rejectedApprovals: Map<string, string>
  defaultVisibleSessionId(conn: ClientConn): string | undefined
  requireSession(conn: ClientConn, rpcId: string, sessionId: string): OwnerV2SessionBinding | undefined
  checkEpoch(conn: ClientConn, rpcId: string, expectedEpoch: number): boolean
}
