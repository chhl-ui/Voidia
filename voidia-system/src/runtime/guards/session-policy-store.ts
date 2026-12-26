/**
 * 会话级策略运行态（Phase 1）：把 SessionJournal 的 `policyMode`、只读叠压层
 * （草案锁 / 分支只读）与子会话继承结果汇成 `Authority` 可同步读取的快照。
 *
 * 纯内存、无 I/O；持久化事实仍只在 SessionJournal。
 */
import {
  modeForScopeApproval,
  narrowerApproval,
  narrowerScope,
  policyForMode,
  type ApprovalPolicy,
  type ExecutionScope,
  type PermissionMode,
  type SessionPolicySnapshot,
  type ToolContextKind,
} from '../../authority/index.ts'

export interface StoredPolicyMode {
  readonly scope: ExecutionScope
  readonly approval?: ApprovalPolicy
}

export interface PolicyModeChange {
  readonly scope: ExecutionScope
  readonly approval?: ApprovalPolicy
  readonly persist?: boolean
}

function defaultApprovalForScope(scope: ExecutionScope): ApprovalPolicy {
  if (scope === 'full-host') return 'strict'
  return 'balanced'
}

/** 角色上限：子会话执行边界不超过 workspace，审批不超过 balanced。 */
export const WORKER_SCOPE_CEILING: ExecutionScope = 'workspace'
export const WORKER_APPROVAL_CEILING: ApprovalPolicy = 'balanced'

export class SessionPolicyStore {
  private defaultMode: PermissionMode
  private readonly modes = new Map<string, StoredPolicyMode>()
  private readonly contexts = new Map<string, ToolContextKind>()
  private readonly overlays = new Map<string, Set<string>>()
  private branchLayerResolver?: (sessionId: string) => readonly string[]

  constructor(defaultMode: PermissionMode = 'standard') {
    this.defaultMode = defaultMode
  }

  getDefaultMode(): PermissionMode { return this.defaultMode }
  setDefaultMode(mode: PermissionMode): void { this.defaultMode = mode }

  setMode(sessionId: string, change: PolicyModeChange): void {
    if (sessionId === '') return
    this.modes.set(sessionId, {
      scope: change.scope,
      ...(change.approval === undefined ? {} : { approval: change.approval }),
    })
  }

  getMode(sessionId: string): StoredPolicyMode | undefined {
    return this.modes.get(sessionId)
  }

  clearSession(sessionId: string): void {
    this.modes.delete(sessionId)
    this.contexts.delete(sessionId)
    this.overlays.delete(sessionId)
  }

  setContext(sessionId: string, context: ToolContextKind): void {
    if (sessionId === '') return
    this.contexts.set(sessionId, context)
  }

  getContext(sessionId: string): ToolContextKind {
    const explicit = this.contexts.get(sessionId)
    if (explicit !== undefined) return explicit
    if (sessionId.startsWith('voidia-clock-')) return 'clock'
    if (sessionId.startsWith('subtask-bg-')) return 'background'
    return 'primary'
  }

  setReadonlyLayer(sessionId: string, layer: string, active: boolean): void {
    if (sessionId === '' || layer === '') return
    let set = this.overlays.get(sessionId)
    if (set === undefined) {
      set = new Set<string>()
      this.overlays.set(sessionId, set)
    }
    if (active) set.add(layer)
    else set.delete(layer)
    if (set.size === 0) this.overlays.delete(sessionId)
  }

  setBranchLayerResolver(fn: ((sessionId: string) => readonly string[]) | undefined): void {
    this.branchLayerResolver = fn
  }

  /**
   * 子会话继承：= min(父已解析 scope, workspace) × min(父 approval, balanced)。
   * 父会话处于草案锁/分支只读叠压时，叠压层一并继承到子会话自身（不只裁工具面）。
   */
  inheritFromParent(sessionId: string, parentSessionId: string | undefined): SessionPolicySnapshot {
    const parentSnapshot = parentSessionId !== undefined && parentSessionId !== ''
      ? this.snapshot(parentSessionId)
      : this.snapshot('')
    const scope = narrowerScope(parentSnapshot.scope, WORKER_SCOPE_CEILING)
    const approval = narrowerApproval(parentSnapshot.approval, WORKER_APPROVAL_CEILING)
    this.setMode(sessionId, { scope, approval })
    for (const layer of parentSnapshot.readonlyLayers ?? []) this.setReadonlyLayer(sessionId, layer, true)
    return this.snapshot(sessionId)
  }

  snapshot(sessionId: string): SessionPolicySnapshot {
    const base = policyForMode(this.defaultMode)
    const stored = this.modes.get(sessionId)
    const scope = stored?.scope ?? base.scope
    const approval = stored?.approval ?? (stored === undefined ? base.approval : defaultApprovalForScope(scope))
    const context = this.getContext(sessionId)
    const effectiveApproval: ApprovalPolicy = context === 'background' || context === 'clock'
      ? 'unattended'
      : approval
    const layers: string[] = []
    const explicit = this.overlays.get(sessionId)
    if (explicit !== undefined) layers.push(...explicit)
    try {
      const branchLayers = this.branchLayerResolver?.(sessionId)
      if (branchLayers !== undefined) layers.push(...branchLayers)
    } catch { /* 解析失败不阻断判定 */ }
    return {
      mode: modeForScopeApproval(scope, effectiveApproval),
      scope,
      approval: effectiveApproval,
      readonlyLayers: layers,
      context,
      sandboxActive: scope !== 'full-host',
    }
  }
}

