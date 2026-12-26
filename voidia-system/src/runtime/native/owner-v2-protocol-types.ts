/**
 * Owner Protocol v2 wire contract constants, request/result/frame/envelope types.
 */
import type { PromptAttachment } from '../owner-protocol.ts'
import type {
  CanvasLayoutPatchOp,
  CanvasLayoutSnapshot,
  CanvasResetScope,
} from '../../canvas/index.ts'

export const OWNER_V2_ENDPOINT_FILE = 'owner-v2.endpoint'

export interface OwnerV2EndpointInfo {
  version: string
  pipe: string
  pid: number
  startedAt: number
  engine: 'native'
}

export const OWNER_V2_MAJOR = 2
export const OWNER_V2_MINOR = 2

export const OWNER_V2_CAPABILITIES = [
  'replay',
  'snapshot',
  'steer',
  'approval',
  'stop',
  'verify',
  'ephemeral-backpressure',
  'domain-query',
  'domain-mutate',
  'context-xray',
  'provenance',
  'approval-summary',
  'state-patch',
  'session-control',
  'dag-fork',
  'bounded-bodies',
  'branch-synthesize',
  'canvas-layout',
  'workspace-drift',
  'lineage-canvas',
  'draft-cards',
  'semantic-zoom',
  'policy-control',
  'approval-grant',
] as const

export type OwnerV2Capability = (typeof OWNER_V2_CAPABILITIES)[number]

/** Minimal durable event family required by Native Engine v2 §8 + v2.2 DAG/steer events. */
export const OWNER_V2_EVENT_KINDS = [
  'input.accepted',
  'turn.started',
  'step.planned',
  'approval.pending',
  'effect.settled',
  'task.blocked',
  'turn.completed',
  'turn.interrupted',
  'task.verified',
  'state.patch',
  'branch.forked',
  'turn.steered',
] as const

export type OwnerV2EventKind = (typeof OWNER_V2_EVENT_KINDS)[number]

export type OwnerV2ErrorCode =
  | 'incompatible-version'
  | 'unsupported-capability'
  | 'handshake-required'
  | 'forbidden-field'
  | 'stale-epoch'
  | 'cursor-expired'
  | 'request-conflict'
  | 'stale-turn'
  | 'stale-approval'
  | 'session-not-visible'
  | 'erased'
  | 'workspace-drift'
  | 'unavailable'
  | 'conflict'
  | 'forbidden'
  | 'bad-request'
  | 'internal'

export interface OwnerV2EventEnvelope {
  eventSeq: number
  epoch: number
  sessionId: string
  branchId: string
  turnId: string
  kind: OwnerV2EventKind
  payload: Record<string, unknown>
  evidenceRefs: readonly string[]
  createdAtMs: number
}

// ---------------------------------------------------------------- Requests (Client -> Server)

export interface OwnerV2HelloRequest {
  type: 'hello'
  rpcId: string
  major: number
  minor: number
  capabilities?: readonly string[]
}

export interface OwnerV2SubscribeRequest {
  type: 'subscribe'
  rpcId: string
  afterSeq: number
  expectedEpoch: number
  pageSize?: number
}

export interface OwnerV2SnapshotRequest {
  type: 'snapshot'
  rpcId: string
}

export interface OwnerV2TurnSubmitRequest {
  type: 'turn.submit'
  rpcId: string
  sessionId: string
  requestId: string
  expectedEpoch: number
  text: string
  branch?: string
  /** Optional multimodal/file attachments; path-domain enforcement is server-side. */
  attachments?: PromptAttachment[]
}

export interface OwnerV2TurnSteerRequest {
  type: 'turn.steer'
  rpcId: string
  sessionId: string
  requestId: string
  expectedEpoch: number
  expectedTurnId: string
  text: string
}

export type OwnerV2ApprovalDecision = 'allow-once' | 'allow-session' | 'allow-grant' | 'deny'

export interface OwnerV2ApprovalAnswerRequest {
  type: 'approval.answer'
  rpcId: string
  sessionId: string
  requestId: string
  expectedEpoch: number
  approvalId: string
  turnId: string
  effectId: string
  argsDigest: string
  /** 旧客户端兼容字段；带 decision 时可省略，按 decision !== 'deny' 派生。 */
  allow: boolean
  /** Phase 1 四选一审批决策。 */
  decision?: OwnerV2ApprovalDecision
  ttlMs?: number
  feedback?: string
  narrowedScope?: string
}

export interface OwnerV2TaskVerifyRequest {
  type: 'task.verify'
  rpcId: string
  sessionId: string
  requestId: string
  expectedEpoch: number
  taskId: string
  note?: string
}

/**
 * v2.1 薄封套：原样复用 owner-query.ts 的全部查询类别（含新增 `context.xray` /
 * `provenance`）。`what`/`args` 的语义与 v1 `query` 完全一致，服务端只负责把
 * 结果搬进 `rpc.ok(data)` 或把错误码搬进 `rpc.error`。
 */
export interface OwnerV2DomainQueryRequest {
  type: 'domain.query'
  rpcId: string
  what: string
  args?: Record<string, unknown>
}

/**
 * v2.1 薄封套：原样复用 owner-mutate.ts 的全部确定性直操（固定 owner actor）。
 * 副作用审计与状态补丁仍在 owner-mutate 内产生，数据传输层不自行改数据。
 */
export interface OwnerV2DomainMutateRequest {
  type: 'domain.mutate'
  rpcId: string
  op: string
  args?: Record<string, unknown>
}

export interface OwnerV2StopRequest {
  type: 'stop'
  rpcId: string
  level: 'S0' | 'S1' | 'S2'
  sessionId?: string
  turnId?: string
}

/**
 * v2.1 会话控制：切换服务端 `currentSessionId`（查询/直操的默认会话），
 * 或新建一个主人格会话并切过去。与 v1 `/switch` `/new` 同义，不改权限。
 */
export interface OwnerV2SessionSwitchRequest {
  type: 'session.switch'
  rpcId: string
  expectedEpoch: number
  sessionId: string
}

export interface OwnerV2SessionNewRequest {
  type: 'session.new'
  rpcId: string
  expectedEpoch: number
}

export interface OwnerV2SessionForkRequest {
  type: 'session.fork'
  rpcId: string
  sessionId: string
  requestId: string
  expectedEpoch: number
  sourceBranch: string
  atSeq: number
  newBranchId?: string
  mode?: 'readonly-think' | 'workspace-write'
  anchorNodeId?: string
  quoteText?: string
  initialPrompt?: string
}

export interface OwnerV2SessionGraphRequest {
  type: 'session.graph'
  rpcId: string
  sessionId: string
  branchFilter?: string
}

export interface OwnerV2SessionBodiesRequest {
  type: 'session.bodies'
  rpcId: string
  sessionId: string
  selectors: Array<{ branchId: string; seq: number }>
  cursor?: number
  limit?: number
}

export interface OwnerV2BranchSynthesizeRequest {
  type: 'branch.synthesize'
  rpcId: string
  sessionId: string
  requestId: string
  expectedEpoch: number
  sourceBranch: string
  sourceSeqs: number[]
  targetBranch: string
  summary: string
  evidenceRefs?: string[]
}

export interface OwnerV2CanvasLayoutGetRequest {
  type: 'canvas.layout.get'
  rpcId: string
  workspaceKey: string
  sessionId?: string
}

export interface OwnerV2CanvasLayoutPatchRequest {
  type: 'canvas.layout.patch'
  rpcId: string
  workspaceKey: string
  expectedUpdatedAtMs?: number
  ops: CanvasLayoutPatchOp[]
}

export interface OwnerV2CanvasLayoutResetRequest {
  type: 'canvas.layout.reset'
  rpcId: string
  workspaceKey: string
  scope: CanvasResetScope
}

export type BranchDriftAction =
  | 'upgrade-to-write'
  | 'adopt-current'
  | 'spawn-worktree'
  | 'undo-to-base'

export interface OwnerV2BranchDriftResolveRequest {
  type: 'branch.drift.resolve'
  rpcId: string
  sessionId?: string
  branchId: string
  action: BranchDriftAction
  createWorktree?: boolean
  reason?: string
}

export interface OwnerV2BranchWorktreeCleanupRequest {
  type: 'branch.worktree.cleanup'
  rpcId: string
  sessionId?: string
  branchId: string
}

export interface OwnerV2LineageImpactRequest {
  type: 'lineage.impact'
  rpcId: string
  taskId?: string
  workspaceKey?: string
  currentParams?: Record<string, { params?: Record<string, string | number | boolean | null>; seed?: string | number | null }>
}

export interface OwnerV2LineageRecomputeRequest {
  type: 'lineage.recompute'
  rpcId: string
  target: string
  command: string
  taskId?: string
  keepIsolated?: boolean
  timeoutMs?: number
}

export interface OwnerV2DraftProposeRequest {
  type: 'draft.propose'
  rpcId: string
  sessionId: string
  requestId: string
  expectedEpoch: number
  workspaceKey?: string
  sourceBranch?: string
  atSeq?: number
  goal: string
  contextHint?: string
}

export interface OwnerV2DraftConfirmRequest {
  type: 'draft.confirm'
  rpcId: string
  sessionId: string
  requestId: string
  expectedEpoch: number
  workspaceKey?: string
  nodeId: string
  forkMode?: 'readonly-think' | 'workspace-write'
  promptOverride?: string
}

export interface OwnerV2DraftDismissRequest {
  type: 'draft.dismiss'
  rpcId: string
  workspaceKey?: string
  nodeId: string
  reason?: string
}

export type OwnerV2Request =
  | OwnerV2HelloRequest
  | OwnerV2SubscribeRequest
  | OwnerV2SnapshotRequest
  | OwnerV2TurnSubmitRequest
  | OwnerV2TurnSteerRequest
  | OwnerV2ApprovalAnswerRequest
  | OwnerV2TaskVerifyRequest
  | OwnerV2DomainQueryRequest
  | OwnerV2DomainMutateRequest
  | OwnerV2SessionSwitchRequest
  | OwnerV2SessionNewRequest
  | OwnerV2SessionForkRequest
  | OwnerV2SessionGraphRequest
  | OwnerV2SessionBodiesRequest
  | OwnerV2BranchSynthesizeRequest
  | OwnerV2CanvasLayoutGetRequest
  | OwnerV2CanvasLayoutPatchRequest
  | OwnerV2CanvasLayoutResetRequest
  | OwnerV2BranchDriftResolveRequest
  | OwnerV2BranchWorktreeCleanupRequest
  | OwnerV2LineageImpactRequest
  | OwnerV2LineageRecomputeRequest
  | OwnerV2DraftProposeRequest
  | OwnerV2DraftConfirmRequest
  | OwnerV2DraftDismissRequest
  | OwnerV2StopRequest

// ---------------------------------------------------------------- Responses & Stream Frames (Server -> Client)

export interface OwnerV2HelloResult {
  major: number
  minor: number
  capabilities: readonly OwnerV2Capability[]
  epoch: number
  retentionFloor: number
  highWaterSeq: number
  visibleSessions: readonly string[]
}

export interface OwnerV2SubscribeResult {
  epoch: number
  highWaterSeq: number
  scannedSeq: number
}

export interface OwnerV2ApprovalDecisionSummary {
  headline: string
  reason: string
  scope: readonly string[]
  consequence: string
  digestShort: string
  stepNo: number
  taskRevision: number
  /** 权限治理 Phase 2：风险级（R0–R4）、是否可签授权与自动收窄后的范围。 */
  riskTier?: string
  grantable?: boolean
  narrowedScope?: string
}

export interface OwnerV2SessionSnapshot {
  sessionId: string
  activeTurnId: string | null
  task: { id: string; phase: string; revision: number; objective: string } | null
  pendingApprovals: readonly {
    approvalId: string
    turnId: string
    effectId: string
    argsDigest: string
    tool: string
    stepNo: number
    taskRevision: number
    decisionSummary?: OwnerV2ApprovalDecisionSummary
  }[]
  historyCount: number
}

export interface OwnerV2SnapshotResult {
  epoch: number
  retentionFloor: number
  cursorSeq: number
  sessions: readonly OwnerV2SessionSnapshot[]
}

export interface OwnerV2SubmitResult {
  sessionId: string
  turnId: string
  status: string
  duplicate: boolean
}

export interface OwnerV2SteerResult {
  accepted: true
  turnId: string
  mode: 'aborted-resample' | 'queued-after-tools'
  duplicate?: boolean
}

export interface OwnerV2SessionForkResult {
  sessionId: string
  branchId: string
  sourceBranchId: string
  parentSeq: number
  forkMode: 'readonly-think' | 'workspace-write'
  baseSnapshotId?: string
  initialTurnId?: string
  duplicate: boolean
}

export interface OwnerV2BranchSynthesizeResult {
  sessionId: string
  seq: number
  nodeId: string
  sourceBranch: string
  targetBranch: string
  taintFlags: string[]
  sensitivity: 'normal' | 'local-only'
  duplicate: boolean
}

export type OwnerV2CanvasLayoutGetResult = CanvasLayoutSnapshot

export interface OwnerV2CanvasLayoutPatchResult {
  updatedAtMs: number
  applied: number
}

export interface OwnerV2CanvasLayoutResetResult {
  updatedAtMs: number
  affected: number
}

export interface OwnerV2BranchDriftResolveResult {
  ok: boolean
  code?: string
  action: BranchDriftAction
  sessionId: string
  branchId: string
  forkMode?: 'readonly-think' | 'workspace-write'
  baseWorkspaceFingerprint?: string | null
  baseSnapshotId?: string | null
  baseGitHead?: string | null
  worktreePath?: string | null
  worktreeCreatedAtMs?: number | null
  blockedByIrreversible?: boolean
  irreversibleActions?: readonly unknown[]
  restoredCount?: number
  deletedCount?: number
  omittedCount?: number
  preUndoSnapshotId?: string
  message: string
}

export interface OwnerV2BranchWorktreeCleanupResult {
  sessionId: string
  branchId: string
  removed: boolean
  diff?: {
    changedFiles: string[]
    diffSummary: string
    truncated: boolean
  }
}

export interface OwnerV2LineageCanvasNodeImpact {
  nodeId: string
  freshness: 'fresh' | 'stale' | 'unverified'
  stale: boolean
  direct: boolean
  rootCauses: Array<{ kind: string; path?: string; nodeId?: string; detail?: string }>
  artifactPath: string | null
  recordedSha256: string | null
  currentSha256: string | null
  canRecompute: boolean
  taskId: string | null
}

export interface OwnerV2LineageImpactResult {
  workspaceKey: string
  evaluatedAtMs: number
  summary: { fresh: number; stale: number; unverified: number }
  nodes: OwnerV2LineageCanvasNodeImpact[]
  ledgerImpact?: unknown
}

export interface OwnerV2LineageRecomputeResult {
  ok: boolean
  branchId: string
  isolatedDir: string
  kept: boolean
  relativeTargetPath?: string
  oldSha256?: string
  newSha256?: string
  changed?: boolean
  numericDiffs: Array<{ kind: string; path: string; oldValue?: number | null; newValue?: number | null; delta?: number | null; relativeDelta?: number | null }>
  stdoutTail: string
  stderrTail: string
  mainWorkspaceUnchanged: boolean
  /** 命令退出码（超时/未启动时为 null）。 */
  exitCode?: number | null
  timedOut?: boolean
  durationMs?: number
  error?: string
}

export interface OwnerV2DraftProposeResult {
  sessionId: string
  groupId: string
  branchId: string
  turnId: string
  readonlyEnforced: true
  duplicate?: boolean
}

export interface OwnerV2DraftConfirmResult {
  sessionId: string
  nodeId: string
  branchId: string
  turnId: string
  forkMode: 'readonly-think' | 'workspace-write'
  status: 'expanded'
  duplicate?: boolean
}

export interface OwnerV2DraftDismissResult {
  nodeId: string
  status: 'dismissed'
}

export interface OwnerV2ApprovalResult {
  accepted: true
  allow: boolean
  turnId: string
  effectId: string
}

export interface OwnerV2VerifyResult {
  taskId: string
  phase: string
  revision: number
}

export interface OwnerV2StopResult {
  level: 'S0' | 'S1' | 'S2'
  durationMs: number
  stoppedTasks: readonly string[]
  interruptedTurns: readonly string[]
}

export interface OwnerV2DomainQueryResult {
  what: string
  data: unknown
}

export interface OwnerV2DomainMutateResult {
  op: string
  data: unknown
  receipt: string
}

export interface OwnerV2SessionSwitchResult {
  sessionId: string
  switched: boolean
}

export interface OwnerV2SessionNewResult {
  sessionId: string
  created: true
}

export type OwnerV2Frame =
  | { type: 'rpc.ok'; rpcId: string; data: unknown }
  | { type: 'rpc.error'; rpcId: string; code: OwnerV2ErrorCode; message: string; details?: Record<string, unknown> }
  | { type: 'event'; event: OwnerV2EventEnvelope; scannedSeq: number }
  | { type: 'cursor.advance'; epoch: number; scannedSeq: number }
  | { type: 'synced'; epoch: number; highWaterSeq: number; scannedSeq: number }
  | {
    type: 'ephemeral'
    epoch: number
    sessionId: string
    turnId: string
    kind: 'delta' | 'progress' | 'ui'
    text: string
    /** Structured transient UI event for `kind: 'ui'` (tool call start, run progress, action card). */
    payload?: Record<string, unknown>
    coalesced?: number
    dropped?: number
  }
