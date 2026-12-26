import { formatUnknownError } from '../core/error-text.ts'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { AuditLog } from '../audit/index.ts'
import type { AuditActor, AuditEvent, SessionRow } from '../audit/index.ts'
import { raise } from './errors.ts'
import { cap, capabilityKey, isCapabilityGrantable, parseCapability, type ParsedCapability } from './capability.ts'
import { isWithin, normalizePath, realpathBestEffort } from './paths.ts'
import { blockedPrivateHostReason } from './net-guard.ts'
import { SessionGuardState } from './session-guards.ts'
import { classifyTaintCrossBoundary, type TaintRecord } from './taint-matrix.ts'
import { PolicyEngine, type PolicyContext } from './policy-engine.ts'
import { DEFAULT_READ_ONLY_SUBPATHS } from './types.ts'
import type { ResolvedSessionPolicy, ToolRiskTier } from './policy-types.ts'
import type {
  AuthorityConfig,
  Capability,
  Decision,
  GrantOrigin,
  GrantView,
  LocalOnlyRecord,
  ToolCall,
  VerifierSessionOptions,
} from './types.ts'

const GRANT_ORIGINS: ReadonlySet<string> = new Set(['foreground-approval', 'background-relay', 'owner-manual'])

const OWNER: AuditActor = { kind: 'owner' }
const AUTH: AuditActor = { kind: 'system', component: 'authority' }

const RISK_TIER_RANK: Record<ToolRiskTier, number> = {
  'R0': 0, 'R1-internal': 1, 'R1-fs': 2, 'R2': 3, 'R3': 4, 'R4': 5,
}

/** 审批卡展示用的风险级/可授权/自动收窄范围（只读提示，不参与判定）。 */
export interface ApprovalHints {
  riskTier: ToolRiskTier
  grantable: boolean
  narrowedScope: string | null
}

function narrowedScopeForCapability(p: ParsedCapability): string | null {
  switch (p.kind) {
    case 'fs.write':
      return dirname(p.arg)
    case 'net':
    case 'tool':
      return p.arg
    case 'exec':
      return p.arg === 'shell' ? 'exec:shell' : null
    default:
      return null
  }
}

type CapResult =
  | { kind: 'allow'; via: 'policy' | 'grant'; grantId?: string }
  | { kind: 'ask'; reason: string }
  | { kind: 'deny'; reason: string }

/**
 * 授权判定（K2a）：decide 为同步纯读；guard 是工具守卫形态的唯一强制点（同步、单调拒绝）。
 * 授予事实只存在于 audit_grants 投影，每次调用直接查 SQLite，不使用进程内缓存。
 */
export class Authority {
  private readonly audit: AuditLog
  private readonly workspaceRoots: string[]
  private readonly protectedRoots: string[]
  private readonly spillRoots: string[]
  private readonly readOnlySubpaths: string[]
  private readonly netAllowHosts: string[]
  private readonly localOnlyRoots: string[]
  private readonly guards: SessionGuardState
  private readonly now: () => number
  private readonly policy: PolicyEngine
  private deleteSnapshotGuard?: (sessionId: string, absPath: string) => boolean

  /** 审计链句柄，给运行时的非授权类事件用（复用同一条 core.sqlite 连接）。 */
  get auditLog(): AuditLog { return this.audit }

  // ── 会话身份 ────────────────────────────────────────────────────────────

  /** 注册主会话：roots = 当前 workspaceRoots。 */
  registerPrimarySession(sessionId: string): void {
    this.audit.registerSession(AUTH, {
      sessionId, kind: 'primary', roots: [...this.workspaceRoots],
    })
  }

  /** 注册子会话：roots 由调用方代码派生，写入前 realpath 归一。 */
  registerSessionRoots(sessionId: string, roots: readonly string[], parentSession?: string): void {
    const normalizedRoots = roots.map(realpathBestEffort)
    this.audit.registerSession(AUTH, {
      sessionId,
      kind: 'subagent',
      roots: normalizedRoots,
      ...(parentSession === undefined ? {} : { parentSession }),
    })
    if (parentSession !== undefined && this.isSessionLocalOnly(parentSession)) {
      this.markSessionLocalOnly(sessionId, {
        source: `parent-session:${parentSession}`,
        note: 'inherited local-only lock from parent session',
      })
    } else if (normalizedRoots.some((r) => this.isLocalOnlyPath(r))) {
      this.markSessionLocalOnly(sessionId, {
        source: 'local-only-root',
        note: 'subagent root overlaps localOnlyRoots',
      })
    }
  }

  /** 释放会话：写事件、投影置 released_at_ms，并清除内存态安全标记。 */
  releaseSession(sessionId: string): void {
    this.guards.releaseSession(sessionId)
    this.audit.releaseSession(AUTH, sessionId)
  }

  // ── 涉密 local-only / external 污点 / Verifier 屏障（委托至 SessionGuardState）──

  localOnlyRootPaths(): readonly string[] {
    return [...this.localOnlyRoots]
  }

  isLocalOnlyPath(targetPath: string): boolean {
    if (this.localOnlyRoots.length === 0 || typeof targetPath !== 'string' || targetPath.trim() === '') return false
    const rp = realpathBestEffort(targetPath)
    return this.localOnlyRoots.some((root) => isWithin(rp, root))
  }

  markSessionLocalOnly(
    sessionId: string,
    input: { source: string; lockId?: string; note?: string },
  ): LocalOnlyRecord {
    return this.guards.markSessionLocalOnly(sessionId, input)
  }

  clearSessionLocalOnly(actor: { kind: string }, sessionId: string, lockId?: string): number {
    return this.guards.clearSessionLocalOnly(actor, sessionId, lockId)
  }

  isSessionLocalOnly(sessionId: string): boolean {
    return this.guards.isSessionLocalOnly(sessionId)
  }

  sessionLocalOnlyOf(sessionId: string): readonly LocalOnlyRecord[] {
    return this.guards.sessionLocalOnlyOf(sessionId)
  }

  markTaskLocalOnly(actor: { kind: string }, taskId: string): void {
    this.guards.markTaskLocalOnly(actor, taskId)
  }

  isTaskLocalOnly(taskId: string | undefined): boolean {
    return this.guards.isTaskLocalOnly(taskId)
  }

  markSessionTainted(
    sessionId: string,
    input: { source: string; taintId?: string; note?: string },
  ): TaintRecord {
    return this.guards.markSessionTainted(sessionId, input)
  }

  clearSessionTaint(actor: { kind: string }, sessionId: string, taintId?: string): number {
    return this.guards.clearSessionTaint(actor, sessionId, taintId)
  }

  sessionTaintsOf(sessionId: string): readonly TaintRecord[] {
    return this.guards.sessionTaintsOf(sessionId)
  }

  isSessionTainted(sessionId: string): boolean {
    return this.guards.isSessionTainted(sessionId)
  }

  setReadOnlyMcpTools(names: Iterable<string>): void {
    this.guards.setReadOnlyMcpTools(names)
  }

  isReadOnlyMcpTool(toolName: string): boolean {
    return this.guards.isReadOnlyMcpTool(toolName)
  }

  /** 注册 Clean-Room Verifier 盲验子会话。 */
  registerVerifierSession(sessionId: string, opts: VerifierSessionOptions): void {
    const normalizedWorkDir = this.guards.setVerifierBarrier(sessionId, opts)
    try {
      this.registerSessionRoots(sessionId, [normalizedWorkDir], opts.parentSession)
    } catch (err) {
      this.guards.releaseSession(sessionId)
      throw err
    }
  }

  isVerifierSession(sessionId: string): boolean {
    return this.guards.hasVerifierBarrier(sessionId) && this.isSubagentSession(sessionId)
  }

  verifierWorkDir(sessionId: string): string | undefined {
    return this.guards.verifierWorkDir(sessionId)
  }

  checkVerifierRead(sessionId: string, targetPath: string): string | undefined {
    return this.guards.checkVerifierRead(sessionId, targetPath)
  }

  isSubagentSession(sessionId: string): boolean {
    const row = this.sessionRow(sessionId)
    return row?.kind === 'subagent' && row.releasedAtMs === null
  }

  hasSessionScope(sessionId: string): boolean {
    const row = this.sessionRow(sessionId)
    return row !== undefined && row.releasedAtMs === null
  }

  private sessionRow(sessionId: string): SessionRow | undefined {
    if (sessionId === '') return undefined
    return this.audit.getSession(sessionId)
  }

  private constructor(audit: AuditLog, config: AuthorityConfig, now: () => number) {
    this.audit = audit
    this.workspaceRoots = config.workspaceRoots.map(realpathBestEffort)
    this.protectedRoots = config.protectedRoots.map(realpathBestEffort)
    this.spillRoots = (config.spillRoots ?? []).map(realpathBestEffort)
    this.readOnlySubpaths = config.readOnlySubpaths ?? [...DEFAULT_READ_ONLY_SUBPATHS]
    this.netAllowHosts = (config.netAllowHosts ?? []).map((h) => h.trim().toLowerCase()).filter((h) => h !== '')
    this.localOnlyRoots = (config.localOnlyRoots ?? []).filter((p) => typeof p === 'string' && p.trim() !== '').map(realpathBestEffort)
    this.now = now
    this.guards = new SessionGuardState(now)
    this.policy = new PolicyEngine({
      ...(config.policy?.defaultMode === undefined ? {} : { defaultMode: config.policy.defaultMode }),
      ...(config.policy?.defaultApproval === undefined ? {} : { defaultApproval: config.policy.defaultApproval }),
      ...(config.policy?.requireGrantForSandboxExec === undefined ? {} : { requireGrantForSandboxExec: config.policy.requireGrantForSandboxExec }),
      ...(config.policy?.allowPublicReadInAuto === undefined ? {} : { allowPublicReadInAuto: config.policy.allowPublicReadInAuto }),
      ...(config.policy?.resolveSessionPolicy === undefined ? {} : { resolveSessionPolicy: config.policy.resolveSessionPolicy }),
      ...(config.policy?.isOwnerTrustMcpTool === undefined ? {} : { isOwnerTrustMcpTool: config.policy.isOwnerTrustMcpTool }),
    })
  }

  /** 运行时/owner 控制面读取与注入策略端口的句柄（纯核心层，零 runtime 依赖）。 */
  policyEngine(): PolicyEngine { return this.policy }

  setSessionPolicyResolver(fn: ((sessionId: string) => import('./policy-types.ts').SessionPolicySnapshot | undefined) | undefined): void {
    this.policy.setSessionPolicyResolver(fn)
  }

  setOwnerTrustMcpResolver(fn: ((toolName: string) => boolean) | undefined): void {
    this.policy.setOwnerTrustMcpResolver(fn)
  }

  setDeleteSnapshotGuard(fn: ((sessionId: string, absPath: string) => boolean) | undefined): void {
    this.deleteSnapshotGuard = fn
  }

  effectivePolicy(sessionId: string): ResolvedSessionPolicy {
    return this.policy.resolveSession(sessionId)
  }

  /** 审批卡提示：取本次调用全部能力中的最高风险级、是否可签授权与收窄后的范围。 */
  approvalHints(call: ToolCall): ApprovalHints {
    const caps = Array.isArray(call.capabilities) ? call.capabilities : []
    if (caps.length === 0) return { riskTier: 'R0', grantable: false, narrowedScope: null }
    const resolved = this.policy.resolveSession(call.sessionId)
    const tainted = this.isSessionTainted(call.sessionId)
    const localOnly = this.isSessionLocalOnly(call.sessionId)
    let risk: ToolRiskTier = 'R0'
    let grantable = true
    const scopes = new Set<string>()
    for (const c of caps) {
      const p = parseCapability(c)
      let canDeleteWithSnapshot = false
      if (p.kind === 'fs.delete' && call.tool === 'apply_patch' && this.deleteSnapshotGuard !== undefined) {
        try { canDeleteWithSnapshot = this.deleteSnapshotGuard(call.sessionId, p.arg) === true } catch { canDeleteWithSnapshot = false }
      }
      const ctx: PolicyContext = {
        sessionId: call.sessionId,
        tool: call.tool,
        ...(call.args === undefined ? {} : { args: call.args }),
        scope: resolved.scope,
        approval: resolved.approval,
        sandboxActive: resolved.sandboxActive,
        context: resolved.context,
        readonlyLayers: resolved.readonlyLayers,
        tainted,
        localOnly,
        allowPublicReadInAuto: this.policy.allowPublicReadInAuto,
        isInWorkspace: (absPath) => {
          const rp = realpathBestEffort(absPath)
          return this.workspaceRoots.some((r) => isWithin(rp, r))
        },
        hostAllowed: (host) => this.hostAllowed(host),
        isReadOnlyMcpTool: (name) => this.isReadOnlyMcpTool(name),
        isOwnerTrustMcpTool: (name) => this.policy.ownerTrustMcp(name),
        canDeleteWithSnapshot,
      }
      const tier = this.policy.riskTier(c, ctx)
      if (RISK_TIER_RANK[tier] > RISK_TIER_RANK[risk]) risk = tier
      const eligible = tier !== 'R4' && this.grantEligibleForSession(call.sessionId, c)
      if (!eligible) grantable = false
      if (eligible) {
        const scope = narrowedScopeForCapability(p)
        if (scope !== null) scopes.add(scope)
      }
    }
    return {
      riskTier: risk,
      grantable: caps.length > 0 && grantable,
      narrowedScope: scopes.size > 0 ? [...scopes].join(', ') : null,
    }
  }

  private hostAllowed(host: string): boolean {
    const h = host.trim().toLowerCase()
    if (h === '' || h === '*') return false
    for (const rule of this.netAllowHosts) {
      if (rule.startsWith('*.')) {
        const suffix = rule.slice(1)
        if (h.endsWith(suffix) && h.length > suffix.length) return true
        continue
      }
      if (h === rule) return true
    }
    return false
  }

  protectedRootPaths(): readonly string[] {
    return [...this.protectedRoots]
  }

  spillRootPaths(): readonly string[] {
    return [...this.spillRoots]
  }

  workspaceRootPaths(): readonly string[] {
    return [...this.workspaceRoots]
  }

  static open(dbPath: string, config: AuthorityConfig, opts?: { now?: () => number }): Authority {
    return new Authority(AuditLog.open(dbPath), config, opts?.now ?? (() => Date.now()))
  }

  static fromAudit(audit: AuditLog, config: AuthorityConfig, opts?: { now?: () => number }): Authority {
    return new Authority(audit, config, opts?.now ?? (() => Date.now()))
  }

  close(): void {
    this.audit.close()
  }

  private readOnlySubpathOf(rp: string): string | undefined {
    for (const root of this.workspaceRoots) {
      for (const sub of this.readOnlySubpaths) {
        if (isWithin(rp, join(root, sub))) return sub
      }
    }
    return undefined
  }

  private grantsForSession(
    sessionId: string,
    row: SessionRow | undefined = this.sessionRow(sessionId),
  ): { grantId: string; capability: string; sessionId: string | null }[] {
    if (sessionId === '') return []
    if (row !== undefined && row.releasedAtMs !== null) return []
    const isSubagent = row?.kind === 'subagent'
    return this.activeGrants()
      .filter((g) => (g.sessionId === null && !isSubagent) || g.sessionId === sessionId)
  }

  private inSessionRoots(row: SessionRow, rp: string): boolean {
    return row.roots.some((r) => isWithin(rp, realpathBestEffort(r)))
  }

  private decideSessionScoped(
    sessionId: string,
    rp: string,
    row: SessionRow | undefined = this.sessionRow(sessionId),
  ): 'allow' | 'deny' | 'defer' {
    if (sessionId === '') return 'deny'
    if (row === undefined) return 'deny'
    if (row.releasedAtMs !== null) return 'deny'
    if (row.kind === 'primary') return 'defer'
    if (this.inSessionRoots(row, rp)) return 'allow'
    if (this.workspaceRoots.some((r) => isWithin(rp, r))) return 'deny'
    return 'defer'
  }

  private evalCap(
    c: Capability,
    grants: { grantId: string; capability: string; sessionId: string | null }[],
    sessionId: string,
    session: SessionRow | undefined,
    call: ToolCall,
  ): CapResult {
    const p = parseCapability(c)
    const tainted = this.isSessionTainted(sessionId)
    const localOnly = this.isSessionLocalOnly(sessionId)
    // L0：已释放会话一律 deny（含 unspent once 与持久 Grant）。
    if (session !== undefined && session.releasedAtMs !== null) {
      return { kind: 'deny', reason: 'session released' }
    }

    // ── 第 1 层：L0 硬拒绝（protected / spill / .git / Verifier / local-only / SSRF / 会话身份）──
    switch (p.kind) {
      case 'fs.read': {
        const rp = realpathBestEffort(p.arg)
        if (this.protectedRoots.some((r) => isWithin(rp, r))) {
          return { kind: 'deny', reason: `fs.read denied: ${p.arg} is inside protected root` }
        }
        const verifierDenial = this.checkVerifierRead(sessionId, rp)
        if (verifierDenial !== undefined) {
          return { kind: 'deny', reason: verifierDenial }
        }
        return { kind: 'allow', via: 'policy' }
      }
      case 'fs.write': {
        const rp = realpathBestEffort(p.arg)
        if (this.protectedRoots.some((r) => isWithin(rp, r))) {
          return { kind: 'deny', reason: `fs.write denied: ${p.arg} is inside protected root` }
        }
        if (this.spillRoots.some((r) => isWithin(rp, r))) {
          return { kind: 'deny', reason: `fs.write denied: ${p.arg} is inside spill root` }
        }
        if (this.workspaceRoots.some((r) => isWithin(rp, r))) {
          const sub = this.readOnlySubpathOf(rp)
          if (sub !== undefined) {
            return { kind: 'deny', reason: `fs.write denied: ${p.arg} is inside read-only subpath '${sub}'` }
          }
          const scoped = this.decideSessionScoped(sessionId, rp, session)
          if (scoped === 'deny') return { kind: 'deny', reason: 'fs.write denied: subagent session' }
        }
        break
      }
      case 'fs.delete': {
        const rp = realpathBestEffort(p.arg)
        if (this.protectedRoots.some((r) => isWithin(rp, r))) {
          return { kind: 'deny', reason: `fs.delete denied: ${p.arg} is inside protected root` }
        }
        if (this.spillRoots.some((r) => isWithin(rp, r))) {
          return { kind: 'deny', reason: `fs.delete denied: ${p.arg} is inside spill root` }
        }
        const roSub = this.readOnlySubpathOf(rp)
        if (roSub !== undefined) {
          return { kind: 'deny', reason: `fs.delete denied: ${p.arg} is inside read-only subpath '${roSub}'` }
        }
        if (session !== undefined && session.releasedAtMs !== null) {
          return { kind: 'deny', reason: 'fs.delete denied: session released' }
        }
        if (session !== undefined && session.kind === 'subagent' && session.releasedAtMs === null
          && this.workspaceRoots.some((r) => isWithin(rp, r))
          && !this.inSessionRoots(session, rp)) {
          return { kind: 'deny', reason: 'fs.delete denied: subagent session' }
        }
        break
      }
      case 'system': {
        if (p.arg.startsWith('computer-use:')) {
          if (session?.kind !== 'primary' || session.releasedAtMs !== null || sessionId.startsWith('voidia-clock-')) {
            return { kind: 'deny', reason: 'computer use requires an active primary session' }
          }
          if (localOnly) return { kind: 'deny', reason: '[local-only] computer use forbidden' }
        }
        break
      }
      case 'net': {
        if (localOnly) {
          return {
            kind: 'deny',
            reason: `[local-only] session is locked to local-only privacy gate; external network egress is forbidden (${c})`,
          }
        }
        const ssrfReason = blockedPrivateHostReason(p.arg)
        if (ssrfReason !== undefined) {
          return { kind: 'deny', reason: ssrfReason }
        }
        break
      }
      case 'exec': {
        if (localOnly) {
          return {
            kind: 'deny',
            reason: `[local-only] session is locked to local-only privacy gate; shell execution is forbidden (${c})`,
          }
        }
        break
      }
      case 'tool': {
        if (p.arg.startsWith('mcp__') && localOnly) {
          return {
            kind: 'deny',
            reason: `[local-only] session is locked to local-only privacy gate; external MCP egress is forbidden (${c})`,
          }
        }
        break
      }
    }

    // ── 第 2–4 层：PolicyEngine 只读叠压 / 污点升阶 / 显式放行 ──
    const resolved = this.policy.resolveSession(sessionId)
    let canDeleteWithSnapshot = false
    if (p.kind === 'fs.delete' && call.tool === 'apply_patch' && this.deleteSnapshotGuard !== undefined) {
      try {
        canDeleteWithSnapshot = this.deleteSnapshotGuard(sessionId, p.arg) === true
      } catch {
        canDeleteWithSnapshot = false
      }
    }
    const ctx: PolicyContext = {
      sessionId,
      tool: call.tool,
      ...(call.args === undefined ? {} : { args: call.args }),
      scope: resolved.scope,
      approval: resolved.approval,
      sandboxActive: resolved.sandboxActive,
      context: resolved.context,
      readonlyLayers: resolved.readonlyLayers,
      tainted,
      localOnly,
      allowPublicReadInAuto: this.policy.allowPublicReadInAuto,
      isInWorkspace: (absPath) => {
        const rp = realpathBestEffort(absPath)
        return this.workspaceRoots.some((r) => isWithin(rp, r))
      },
      hostAllowed: (host) => this.hostAllowed(host),
      isReadOnlyMcpTool: (name) => this.isReadOnlyMcpTool(name),
      isOwnerTrustMcpTool: (name) => this.policy.ownerTrustMcp(name),
      canDeleteWithSnapshot,
    }
    const readonlyDecision = this.policy.evaluateReadonlyLayer(p, c, ctx)
    if (readonlyDecision !== undefined) {
      return { kind: 'deny', reason: readonlyDecision.reason ?? `[readonly] 只读叠压禁止该能力：${c}` }
    }
    const taintDecision = this.policy.evaluateTaintLayer(p, c, ctx)
    if (taintDecision !== undefined) {
      return { kind: 'ask', reason: taintDecision.reason ?? `[taint:external] requires per-call approval: ${c}` }
    }
    const allowDecision = this.policy.evaluateAllowLayer(p, c, ctx)
    if (allowDecision?.kind === 'allow') return { kind: 'allow', via: 'policy' }

    // ── 第 5 层：R4 旁路 Grant；其余查 Grant；未命中 ask ──
    const tier = this.policy.riskTier(c, ctx)
    if (tier !== 'R4' && isCapabilityGrantable(c)) {
      const g = this.matchGrant(p, grants)
      if (g !== undefined) return { kind: 'allow', via: 'grant', grantId: g.grantId }
    }
    return { kind: 'ask', reason: this.askReason(p, c, ctx, tier) }
  }

  private matchGrant(
    p: ParsedCapability,
    grants: { grantId: string; capability: string; sessionId: string | null }[],
  ): { grantId: string; capability: string } | undefined {
    if (p.kind === 'fs.write') {
      const rp = realpathBestEffort(p.arg)
      return grants.find((g) => g.capability.startsWith('fs.write:')
        && isWithin(rp, realpathBestEffort(g.capability.slice('fs.write:'.length))))
    }
    const exact = `${p.kind}:${p.arg}`
    return grants.find((g) => g.capability === exact)
  }

  private askReason(p: ParsedCapability, c: Capability, ctx: PolicyContext, tier: string): string {
    switch (p.kind) {
      case 'fs.delete': {
        const base = `fs.delete requires per-call approval: ${p.arg}`
        return ctx.tainted ? `[taint:external] ${base}` : base
      }
      case 'fs.write':
        return ctx.isInWorkspace(p.arg)
          ? `fs.write requires per-call approval (${tier}): ${p.arg}`
          : `fs.write outside workspace: ${p.arg}`
      case 'system':
        return `system:${p.arg} requires per-call approval`
      case 'net':
        return ctx.hostAllowed(p.arg)
          ? `net egress requires per-call approval under ${ctx.approval} policy: ${c}`
          : `no active grant for ${c}`
      default:
        return `no active grant for ${c}`
    }
  }

  /** 同步、只读。一次调用的全部能力都放行才放行；deny > ask > allow。 */
  decide(call: ToolCall): Decision {
    const session = this.sessionRow(call.sessionId)
    const grants = this.grantsForSession(call.sessionId, session)
    const results = call.capabilities.map((c) => this.evalCap(c, grants, call.sessionId, session, call))

    const deny = results.find((r) => r.kind === 'deny')
    if (deny) return { kind: 'deny', reason: (deny as { reason: string }).reason }

    const asks = results.filter((r) => r.kind === 'ask')
    if (asks.length > 0) {
      if (session !== undefined && session.releasedAtMs !== null) {
        return { kind: 'deny', reason: 'session released: one-time approval rejected' }
      }
      const resolved = this.policy.resolveSession(call.sessionId)
      if (resolved.approval === 'unattended') {
        return { kind: 'deny', reason: `[unattended] ${(asks[0] as { reason: string }).reason}` }
      }
      const once = this.audit.getOnce(call.callId)
      const recorded = once ? new Set(once.capabilities.map(capabilityKey)) : null
      const covered = recorded !== null && !once!.consumed
        && call.sessionId !== ''
        && once!.sessionId === call.sessionId
        && call.capabilities.every((c) => recorded.has(capabilityKey(c)))
      if (covered) return { kind: 'allow', via: 'once' }
      return { kind: 'ask', reason: (asks[0] as { reason: string }).reason }
    }

    const grantHit = results.find((r) => r.kind === 'allow' && r.via === 'grant') as { grantId?: string } | undefined
    if (grantHit) return { kind: 'allow', via: 'grant', grantId: grantHit.grantId }
    return { kind: 'allow', via: 'policy' }
  }

  /** tools.guard 形态：拒绝返回理由串，放行返回 undefined；任何内部异常都转成拒绝理由。 */
  guard(call: ToolCall): string | undefined {
    try {
      const decision = this.decide(call)
      if (decision.kind === 'allow') {
        if (decision.via === 'once' && !this.audit.consumeOnce(AUTH, call.callId)) {
          return this.denyWithAudit(call, 'one-time approval already consumed')
        }
        return undefined
      }
      return this.denyWithAudit(call, decision.reason)
    } catch (e) {
      return `guard: ${formatUnknownError(e)}`
    }
  }

  private denyWithAudit(call: ToolCall, reason: string): string {
    try {
      this.audit.append(AUTH, { kind: 'tool.denied', sessionId: call.sessionId, tool: call.tool, reason })
    } catch { /* 审计写入失败不掩盖拒绝 */ }
    return reason
  }

  private grantEligibleForSession(sessionId: string, capability: Capability): boolean {
    if (!isCapabilityGrantable(capability)) return false
    const resolved = this.policy.resolveSession(sessionId)
    if (resolved.scope === 'full-host') return false
    const p = parseCapability(capability)
    const tainted = this.isSessionTainted(sessionId)
    if (tainted) {
      const inWorkspace = p.kind === 'fs.write'
        && this.workspaceRoots.some((r) => isWithin(realpathBestEffort(p.arg), r))
      const cat = classifyTaintCrossBoundary(p.kind, p.arg, inWorkspace, {
        isReadOnlyMcpTool: (name) => this.isReadOnlyMcpTool(name),
      })
      if (cat !== null) return false
    }
    if (p.kind === 'fs.delete' || p.kind === 'system' || (p.kind === 'exec' && p.arg !== 'shell')) return false
    return true
  }

  recordOwnerDecision(d: {
    sessionId: string
    callId: string
    tool: string
    capabilities: Capability[]
    outcome: 'allowed-once' | 'allowed-always' | 'denied' | 'cancelled' | 'unavailable'
    /** Phase 1 4 选 1 决策；缺省按 outcome 兼容旧客户端。 */
    decision?: 'allow-once' | 'allow-session' | 'allow-grant' | 'deny'
    ttlMs?: number
    feedback?: string
    narrowedScope?: string
  }): { grantIds: string[] } {
    if (typeof d.sessionId !== 'string' || d.sessionId === ''
      || typeof d.callId !== 'string' || d.callId === ''
      || typeof d.tool !== 'string' || d.tool === '') {
      raise('INVALID_INPUT', 'sessionId/callId/tool must be non-empty strings')
    }
    if (!Array.isArray(d.capabilities)) raise('INVALID_INPUT', 'capabilities must be an array')
    const parsedCaps = d.capabilities.map((c) => ({ raw: c, parsed: parseCapability(c) }))

    let outcome = d.outcome
    let grantScope: 'none' | 'session' | 'global' = 'none'
    let expiresAt: number | null = null
    if (d.decision === 'allow-once') {
      outcome = 'allowed-once'
    } else if (d.decision === 'deny') {
      outcome = 'denied'
    } else if (d.decision === 'allow-session') {
      outcome = 'allowed-always'
      grantScope = 'session'
    } else if (d.decision === 'allow-grant') {
      outcome = 'allowed-always'
      grantScope = 'global'
      const ttl = typeof d.ttlMs === 'number' && Number.isFinite(d.ttlMs) && d.ttlMs > 0 ? d.ttlMs : 30 * 60_000
      expiresAt = this.now() + ttl
    } else if (d.outcome === 'allowed-always') {
      grantScope = 'session'
    }

    const grants: { grantId: string; capability: string; sessionId?: string; expiresAt: number | null; origin: GrantOrigin }[] = []
    if (grantScope !== 'none') {
      for (const { raw, parsed: p } of parsedCaps) {
        if (!this.grantEligibleForSession(d.sessionId, raw)) continue
        const capability = p.kind === 'fs.write' ? cap.fsWrite(dirname(normalizePath(p.arg))) : raw
        grants.push({
          grantId: `grant-${randomUUID()}`,
          capability,
          ...(grantScope === 'session' ? { sessionId: d.sessionId } : {}),
          expiresAt,
          origin: 'foreground-approval',
        })
      }
    }
    const entries: { actor: AuditActor; event: AuditEvent }[] = [
      {
        actor: OWNER,
        event: {
          kind: 'approval.decided',
          sessionId: d.sessionId,
          callId: d.callId,
          tool: d.tool,
          capabilities: d.capabilities,
          outcome,
          grantId: grants[0]?.grantId,
          ...(typeof d.feedback === 'string' && d.feedback !== '' ? { feedback: d.feedback } : {}),
        },
      },
      ...grants.map((g) => ({
        actor: OWNER,
        event: {
          kind: 'grant.issued' as const,
          grantId: g.grantId,
          subject: 'model',
          capability: g.capability,
          expiresAt: g.expiresAt,
          ...(g.sessionId === undefined ? {} : { sessionId: g.sessionId }),
          origin: g.origin,
        },
      })),
    ]
    this.audit.appendBatch(entries)
    return { grantIds: grants.map((g) => g.grantId) }
  }

  issueGrant(g: {
    subject: 'model'
    capability: Capability
    expiresAt: number | null
    sessionId?: string
    origin?: GrantOrigin
  }): string {
    if (g.subject !== 'model') raise('INVALID_INPUT', `subject must be 'model': ${String(g.subject)}`)
    parseCapability(g.capability)
    if (!isCapabilityGrantable(g.capability)) {
      raise('INVALID_INPUT', `capability is not grantable: ${g.capability}`)
    }
    if (g.expiresAt !== null && (typeof g.expiresAt !== 'number' || !Number.isFinite(g.expiresAt))) {
      raise('INVALID_INPUT', 'expiresAt must be a number or null')
    }
    if (g.sessionId !== undefined && (typeof g.sessionId !== 'string' || g.sessionId === '')) {
      raise('INVALID_INPUT', 'sessionId must be a non-empty string when given')
    }
    if (g.origin !== undefined && !GRANT_ORIGINS.has(g.origin)) {
      raise('INVALID_INPUT', `bad grant origin: ${String(g.origin)}`)
    }
    if (g.sessionId !== undefined && !this.grantEligibleForSession(g.sessionId, g.capability)) {
      raise('INVALID_INPUT', `grant rejected by policy for session ${g.sessionId}: ${g.capability}`)
    }
    const grantId = `grant-${randomUUID()}`
    this.audit.append(OWNER, {
      kind: 'grant.issued', grantId, subject: g.subject, capability: g.capability, expiresAt: g.expiresAt,
      ...(g.sessionId === undefined ? {} : { sessionId: g.sessionId }),
      origin: g.origin ?? 'owner-manual',
    })
    return grantId
  }

  revokeGrant(grantId: string, reason: string): void {
    if (typeof reason !== 'string' || reason === '') raise('INVALID_INPUT', 'reason must be non-empty')
    this.audit.append(OWNER, { kind: 'grant.revoked', grantId, reason })
  }

  activeGrants(): GrantView[] {
    const now = this.now()
    return this.audit.listGrants()
      .filter((g) => g.revokedAt === null && (g.expiresAt === null || now < g.expiresAt))
      .map((g) => ({
        grantId: g.grantId, subject: g.subject, capability: g.capability,
        expiresAt: g.expiresAt, issuedAt: g.issuedAt, sessionId: g.sessionId,
        ...(g.origin === undefined ? {} : { origin: g.origin }),
      }))
  }
}
