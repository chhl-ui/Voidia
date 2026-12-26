/**
 * 权限治理 Phase 1 契约类型：执行边界（ExecutionScope）、审批策略（ApprovalPolicy）、
 * 工具面形态（SurfaceProfile）、工具目录描述符（ToolDescriptor）与会话策略快照。
 *
 * 本文件只声明类型与纯映射表，不引入任何运行时依赖，保证 `src/authority/` 纯核心层属性。
 */

export type ExecutionScope = 'readonly' | 'workspace' | 'full-host'
export type ApprovalPolicy = 'strict' | 'balanced' | 'autonomous' | 'unattended'
export type SurfaceProfile = 'auto' | 'guided' | 'lean' | 'full' | 'ondemand'
export type PermissionMode = 'plan' | 'standard' | 'auto' | 'host-full'

export type ToolOrigin = 'L0-core' | 'L1-builtin' | 'L2-bridge' | 'L3-extension' | 'L4-mcp'
export type ToolRiskTier = 'R0' | 'R1-internal' | 'R1-fs' | 'R2' | 'R3' | 'R4'
export type ToolContextKind = 'primary' | 'researcher' | 'coder' | 'analyst' | 'verifier' | 'background' | 'clock'
export type ToolTaintBehavior = 'none' | 'mark-external'
export type CapabilityScopeNarrowing = 'parent-dir' | 'origin-host' | 'exact-tool' | 'none'

export interface ClassifyContext {
  readonly sessionId: string
  readonly cwd: string
  readonly executionScope: ExecutionScope
  readonly sandboxActive: boolean
}

export interface ToolDescriptor {
  readonly name: string
  readonly origin: ToolOrigin
  readonly group: string
  readonly lifecycle: 'core' | 'boot' | 'hot'
  readonly allowedContexts: readonly ToolContextKind[]
  readonly classify: (args: unknown, ctx: ClassifyContext) => readonly string[]
  readonly riskTier: (args: unknown, ctx: ClassifyContext) => ToolRiskTier
  readonly taintBehavior: ToolTaintBehavior
  readonly irreversible?: (args: unknown) => boolean
  readonly scopeNarrowing?: CapabilityScopeNarrowing
}

export interface SessionPolicySnapshot {
  readonly mode: PermissionMode
  readonly scope: ExecutionScope
  readonly approval: ApprovalPolicy
  /** 叠压命中的只读层（draft-readonly / branch-readonly 等）；非空即强制只读。 */
  readonly readonlyLayers?: readonly string[]
  readonly context?: ToolContextKind
  readonly sandboxActive?: boolean
}

export interface ResolvedSessionPolicy {
  readonly mode: PermissionMode
  readonly scope: ExecutionScope
  readonly approval: ApprovalPolicy
  readonly readonlyLayers: readonly string[]
  readonly context: ToolContextKind
  readonly sandboxActive: boolean
}

export const POLICY_MODE_TABLE: Readonly<Record<PermissionMode, { scope: ExecutionScope; approval: ApprovalPolicy }>> = {
  plan: { scope: 'readonly', approval: 'balanced' },
  standard: { scope: 'workspace', approval: 'balanced' },
  auto: { scope: 'workspace', approval: 'autonomous' },
  'host-full': { scope: 'full-host', approval: 'strict' },
}

/** 用户可见 4 档前台模式（与 scope/approval 正交轴一一映射）。 */
export function policyForMode(mode: PermissionMode): { scope: ExecutionScope; approval: ApprovalPolicy } {
  return POLICY_MODE_TABLE[mode]
}

/** 由 scope + approval 反推最接近的前台模式名（用于诊断/查询投影）。 */
export function modeForScopeApproval(scope: ExecutionScope, approval: ApprovalPolicy): PermissionMode {
  if (scope === 'readonly') return 'plan'
  if (scope === 'full-host') return 'host-full'
  if (approval === 'autonomous' || approval === 'unattended') return 'auto'
  return 'standard'
}

export function isPermissionMode(value: unknown): value is PermissionMode {
  return value === 'plan' || value === 'standard' || value === 'auto' || value === 'host-full'
}

export function isExecutionScope(value: unknown): value is ExecutionScope {
  return value === 'readonly' || value === 'workspace' || value === 'full-host'
}

export function isApprovalPolicy(value: unknown): value is ApprovalPolicy {
  return value === 'strict' || value === 'balanced' || value === 'autonomous' || value === 'unattended'
}

export function isSurfaceProfile(value: unknown): value is SurfaceProfile {
  return value === 'auto' || value === 'guided' || value === 'lean' || value === 'full' || value === 'ondemand'
}

const SCOPE_RANK: Record<ExecutionScope, number> = { readonly: 0, workspace: 1, 'full-host': 2 }

/** 取更严的执行边界（只收窄不放宽）。 */
export function narrowerScope(a: ExecutionScope, b: ExecutionScope): ExecutionScope {
  return SCOPE_RANK[a] <= SCOPE_RANK[b] ? a : b
}

const APPROVAL_RANK: Record<ApprovalPolicy, number> = { strict: 0, balanced: 1, autonomous: 2, unattended: 0 }

/**
 * 取更严的审批策略：unattended 只收窄不放宽（保留 unattended 语义本身）；
 * strict < balanced < autonomous。
 */
export function narrowerApproval(a: ApprovalPolicy, b: ApprovalPolicy): ApprovalPolicy {
  if (a === 'unattended' || b === 'unattended') return 'unattended'
  return APPROVAL_RANK[a] <= APPROVAL_RANK[b] ? a : b
}
