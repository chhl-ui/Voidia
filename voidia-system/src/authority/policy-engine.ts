/**
 * 单一事实源 B：`PolicyEngine`（权限治理 Phase 1）。
 *
 * 定位：可注入 `Authority` 的纯策略求值器，按规格 §2.3 的固定层序参与能力判定：
 *   1. L0 硬拒绝层（由 Authority 的路径/会话/涉密/SSRF 检查执行）
 *   2. 只读叠压拒绝层（`evaluateReadonlyLayer`）
 *   3. 污点跨边界强升阶层（`evaluateTaintLayer`）
 *   4. PolicyEngine 显式放行层（`evaluateAllowLayer`）
 *   5. Grant / once / ask 层（Authority 执行）
 *
 * 本模块不访问 SQLite、不读构造参数以外的状态，全部判定同步纯函数式。
 */
import {
  classifyTaintCrossBoundary,
  type TaintClassifyOptions,
} from './taint-matrix.ts'
import { parseCapability, type ParsedCapability } from './capability.ts'
import { isExtensionToolName, isMcpToolName, ToolCatalog, DEFAULT_TOOL_CATALOG } from './tool-catalog.ts'
import {
  modeForScopeApproval,
  policyForMode,
  type ApprovalPolicy,
  type ExecutionScope,
  type PermissionMode,
  type ResolvedSessionPolicy,
  type SessionPolicySnapshot,
  type ToolContextKind,
  type ToolRiskTier,
} from './policy-types.ts'

export type PolicyLayerDecision =
  | { kind: 'allow'; reason?: undefined }
  | { kind: 'ask'; reason: string }
  | { kind: 'deny'; reason: string }

export interface PolicyContext {
  readonly sessionId: string
  readonly tool: string
  readonly args?: unknown
  readonly scope: ExecutionScope
  readonly approval: ApprovalPolicy
  readonly sandboxActive: boolean
  readonly context: ToolContextKind
  readonly readonlyLayers: readonly string[]
  readonly tainted: boolean
  readonly localOnly: boolean
  readonly allowPublicReadInAuto: boolean
  /** 路径是否位于工作区内（用于 fs.write 的污点边界判定）。 */
  readonly isInWorkspace: (absPath: string) => boolean
  /** 主机是否在白名单内。 */
  readonly hostAllowed: (host: string) => boolean
  /** 所有者显式声明的只读 MCP 工具。 */
  readonly isReadOnlyMcpTool: (toolName: string) => boolean
  /** 所有者托管（trust === 'owner'）的外部 MCP 工具。 */
  readonly isOwnerTrustMcpTool?: (toolName: string) => boolean
  /** 命中快照豁免前置条件的 apply_patch 删除。 */
  readonly canDeleteWithSnapshot?: boolean
}

export interface PolicyEngineOptions {
  defaultMode?: PermissionMode
  defaultApproval?: ApprovalPolicy
  requireGrantForSandboxExec?: boolean
  allowPublicReadInAuto?: boolean
  resolveSessionPolicy?: (sessionId: string) => SessionPolicySnapshot | undefined
  isOwnerTrustMcpTool?: (toolName: string) => boolean
  catalog?: ToolCatalog
}

export class PolicyEngine {
  private defaultMode: PermissionMode
  private readonly defaultApprovalOverride: ApprovalPolicy | undefined
  private readonly requireGrantForSandboxExec: boolean
  private readonly allowPublicReadInAutoDefault: boolean
  private resolveSessionPolicy: ((sessionId: string) => SessionPolicySnapshot | undefined) | undefined
  private isOwnerTrustMcpToolFn: ((toolName: string) => boolean) | undefined
  readonly catalog: ToolCatalog

  constructor(options: PolicyEngineOptions = {}) {
    this.defaultMode = options.defaultMode ?? 'standard'
    this.defaultApprovalOverride = options.defaultApproval
    this.requireGrantForSandboxExec = options.requireGrantForSandboxExec === true
    this.allowPublicReadInAutoDefault = options.allowPublicReadInAuto === true
    this.resolveSessionPolicy = options.resolveSessionPolicy
    this.isOwnerTrustMcpToolFn = options.isOwnerTrustMcpTool
    this.catalog = options.catalog ?? DEFAULT_TOOL_CATALOG
  }

  setDefaultMode(mode: PermissionMode): void { this.defaultMode = mode }
  getDefaultMode(): PermissionMode { return this.defaultMode }
  setSessionPolicyResolver(fn: ((sessionId: string) => SessionPolicySnapshot | undefined) | undefined): void {
    this.resolveSessionPolicy = fn
  }
  setOwnerTrustMcpResolver(fn: ((toolName: string) => boolean) | undefined): void {
    this.isOwnerTrustMcpToolFn = fn
  }
  get allowPublicReadInAuto(): boolean { return this.allowPublicReadInAutoDefault }
  ownerTrustMcp(toolName: string): boolean {
    try { return this.isOwnerTrustMcpToolFn?.(toolName) === true } catch { return false }
  }

  resolveSession(sessionId: string): ResolvedSessionPolicy {
    const base = policyForMode(this.defaultMode)
    let snapshot: SessionPolicySnapshot | undefined
    try { snapshot = this.resolveSessionPolicy?.(sessionId) } catch { snapshot = undefined }
    const scope = snapshot?.scope ?? base.scope
    const approval = snapshot?.approval ?? this.defaultApprovalOverride ?? base.approval
    const mode = snapshot?.mode ?? modeForScopeApproval(scope, approval)
    const readonlyLayers = snapshot?.readonlyLayers ?? []
    return {
      mode,
      scope,
      approval,
      readonlyLayers,
      context: snapshot?.context ?? 'primary',
      // full-host 脱离 OS 沙箱；workspace/readonly 默认沙箱生效（可显式覆盖）。
      sandboxActive: snapshot?.sandboxActive ?? scope !== 'full-host',
    }
  }

  /** 能力风险级：结合 ToolCall 的 tool/args 与上下文推导。 */
  riskTier(cap: string, ctx: PolicyContext): ToolRiskTier {
    const p = parseCapability(cap)
    switch (p.kind) {
      case 'fs.read':
        return 'R0'
      case 'fs.write':
        return ctx.isInWorkspace(p.arg) ? 'R1-fs' : 'R3'
      case 'fs.delete':
        return ctx.canDeleteWithSnapshot === true ? 'R1-fs' : 'R4'
      case 'net':
        return 'R2'
      case 'exec':
        return p.arg === 'host-shell' || ctx.scope === 'full-host' || !ctx.sandboxActive ? 'R4' : 'R2'
      case 'system':
        return p.arg.startsWith('zemax-design:run') ? 'R3' : 'R4'
      case 'tool': {
        if (isMcpToolName(p.arg)) return ctx.isReadOnlyMcpTool(p.arg) ? 'R0' : 'R3'
        if (isExtensionToolName(p.arg)) return 'R2'
        const desc = this.catalog.describe(p.arg)
        return desc.riskTier(ctx.args, {
          sessionId: ctx.sessionId,
          cwd: '',
          executionScope: ctx.scope,
          sandboxActive: ctx.sandboxActive,
        })
      }
      default:
        return 'R3'
    }
  }

  /**
   * 第 2 层：只读叠压拒绝层。
   * 命中 `ExecutionScope=readonly`、草案只读锁或分支只读时，硬拒文件写删、命令执行、
   * 纯计算扩展、跨边界写与系统操控；R0 / R1-internal 与只读联网留给后续层。
   */
  evaluateReadonlyLayer(p: ParsedCapability, cap: string, ctx: PolicyContext): PolicyLayerDecision | undefined {
    const layer = ctx.readonlyLayers[0]
      ?? (ctx.scope === 'readonly' ? 'plan(readonly)' : undefined)
    if (layer === undefined) return undefined
    if (p.kind === 'fs.read' || p.kind === 'net') return undefined
    if (p.kind === 'tool') {
      const tier = this.riskTier(cap, ctx)
      // R0（含所有者显式声明的只读 MCP）与 R1-internal 在只读叠压下仍放行。
      if (tier === 'R0' || tier === 'R1-internal') return undefined
    }
    const tier = this.riskTier(cap, ctx)
    return {
      kind: 'deny',
      reason: `[${layer}] 只读叠压禁止该能力：${cap}（risk=${tier}）`,
    }
  }

  /**
   * 第 3 层：污点跨边界强升阶。命中即旁路自动放行与持久 Grant，返回逐次 ask。
   */
  evaluateTaintLayer(p: ParsedCapability, cap: string, ctx: PolicyContext): PolicyLayerDecision | undefined {
    if (!ctx.tainted) return undefined
    const taintOpts: TaintClassifyOptions = { isReadOnlyMcpTool: ctx.isReadOnlyMcpTool }
    const inWorkspace = p.kind === 'fs.write' ? ctx.isInWorkspace(p.arg) : false
    const category = classifyTaintCrossBoundary(p.kind, p.arg, inWorkspace, taintOpts)
    if (category === null) return undefined
    return { kind: 'ask', reason: this.taintAskReason(p, cap) }
  }

  private taintAskReason(p: ParsedCapability, cap: string): string {
    switch (p.kind) {
      case 'net':
        return `[taint:external] net egress requires per-call approval: ${cap}`
      case 'fs.write':
        return `[taint:external] fs.write outside workspace requires per-call approval: ${p.arg}`
      case 'fs.delete':
        return `[taint:external] fs.delete requires per-call approval: ${p.arg}`
      case 'system':
        return `[taint:external] system:${p.arg} requires per-call approval`
      case 'exec':
      case 'tool':
      default:
        return `[taint:external] high-privilege mutation requires per-call approval: ${cap}`
    }
  }

  /**
   * 第 4 层：PolicyEngine 显式放行。返回 allow 表示策略直接放行；undefined 落第 5 层。
   */
  evaluateAllowLayer(p: ParsedCapability, cap: string, ctx: PolicyContext): PolicyLayerDecision | undefined {
    const tier = this.riskTier(cap, ctx)
    if (tier === 'R0' || tier === 'R1-internal') return { kind: 'allow' }
    if (tier === 'R1-fs') {
      if (ctx.scope !== 'readonly' && ctx.approval !== 'strict'
        && (ctx.approval === 'balanced' || ctx.approval === 'autonomous' || ctx.approval === 'unattended')) {
        return { kind: 'allow' }
      }
      return undefined
    }
    if (tier === 'R4') return undefined

    if (p.kind === 'net') {
      if (p.arg === '*' || p.arg.includes('*')) return undefined
      if (ctx.hostAllowed(p.arg)) {
        return ctx.approval === 'strict' ? undefined : { kind: 'allow' }
      }
      // 非白名单公开只读：仅 auto(autonomous) 且显式开启 allowPublicReadInAuto 时免问。
      if ((ctx.approval === 'autonomous' || ctx.approval === 'unattended') && ctx.allowPublicReadInAuto) {
        return { kind: 'allow' }
      }
      return undefined
    }

    if (p.kind === 'exec') {
      if (!this.requireGrantForSandboxExec
        && p.arg === 'shell' && ctx.scope === 'workspace' && ctx.sandboxActive
        && (ctx.approval === 'balanced' || ctx.approval === 'autonomous' || ctx.approval === 'unattended')) {
        return { kind: 'allow' }
      }
      return undefined
    }

    if (p.kind === 'tool') {
      if (isExtensionToolName(p.arg)) {
        if (ctx.scope === 'workspace'
          && (ctx.approval === 'balanced' || ctx.approval === 'autonomous' || ctx.approval === 'unattended')) {
          return { kind: 'allow' }
        }
        return undefined
      }
      if (isMcpToolName(p.arg)) {
        if (ctx.approval === 'autonomous' || ctx.approval === 'unattended') {
          if (ctx.isOwnerTrustMcpTool?.(p.arg) === true) return { kind: 'allow' }
        }
        return undefined
      }
    }
    return undefined
  }
}


