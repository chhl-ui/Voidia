/**
 * 权限治理 Phase 2 · 渲染层策略投影与审批卡提示（纯函数，无 React 依赖）。
 */

export type PermissionMode = 'plan' | 'standard' | 'auto' | 'host-full'

export interface EffectivePolicyData {
  sessionId?: string
  mode?: PermissionMode | string
  executionScope?: 'readonly' | 'workspace' | 'full-host' | string
  approvalPolicy?: string
  surfaceProfile?: string
  readonlyLayers?: string[]
  context?: string
  sandboxActive?: boolean
  securityLocks?: {
    localOnly?: boolean
    tainted?: boolean
    localOnlyRoots?: string[]
  }
  defaultMode?: string
  permissions?: {
    defaultMode?: string
    net?: {
      allowHosts?: string[]
      allowPublicReadInAuto?: boolean
      taintOnWebHit?: boolean
    }
    rules?: unknown[]
  }
  tools?: {
    surface?: string
    disabledGroups?: string[]
    computerUse?: { enabled?: boolean }
    hostBridges?: Record<string, { enabled?: boolean; allowRun?: boolean; legacyConfigFallback?: boolean }>
  }
  envOverrides?: string[]
}

export interface GrantRow {
  grantId: string
  subject?: string
  capability: string
  expiresAt?: number | null
  issuedAt?: number
  sessionId?: string | null
  origin?: string | null
}

export interface ApprovalLike {
  tool?: string
  capabilities?: readonly string[]
  reason?: string
  decisionSummary?: {
    riskTier?: string
    grantable?: boolean
    narrowedScope?: string
  }
}

export const POLICY_MODES: ReadonlyArray<{
  id: PermissionMode
  label: string
  short: string
  desc: string
}> = [
  { id: 'plan', label: '只读推演', short: '推演', desc: '读资料、审代码、推演方案；文件写删与命令执行均硬拒' },
  { id: 'standard', label: '标准协作', short: '标准', desc: '工作区内受限写与受沙箱命令；默认模式' },
  { id: 'auto', label: '自主推进', short: '自主', desc: '长程多步与公开网页核对；非白名单抓取仍首次询问' },
  { id: 'host-full', label: '全权排障', short: '全权', desc: '脱离 OS 沙箱排查宿主机；不跨重启，重启自动回落' },
]

export function modeInfo(mode: string | undefined) {
  return POLICY_MODES.find((m) => m.id === mode) ?? POLICY_MODES[1]
}

export function modeLabel(mode: string | undefined): string {
  const info = modeInfo(mode)
  return `${info.label}（${info.id}）`
}

const READONLY_LAYER_LABELS: Record<string, string> = {
  'draft-readonly': '草案只读',
  'draftReadonlyTracker': '草案只读',
  'branch-readonly': '分支只读',
  'readonly-think': '分支只读',
  'plan(readonly)': '只读推演',
}

export function readonlyLayerLabel(layer: string): string {
  return READONLY_LAYER_LABELS[layer] ?? layer
}

const RISK_ORDER = ['R0', 'R1-internal', 'R1-fs', 'R2', 'R3', 'R4']

export function riskTierOfApproval(ap: ApprovalLike): string {
  const fromSummary = ap.decisionSummary?.riskTier
  if (typeof fromSummary === 'string' && fromSummary !== '') return fromSummary
  const caps = ap.capabilities ?? []
  if (caps.length === 0) return 'R2'
  let risk = 'R0'
  for (const c of caps) {
    let tier = 'R2'
    if (c.startsWith('fs.delete:') || c.startsWith('system:') || c === 'exec:host-shell') tier = 'R4'
    else if (c.startsWith('fs.write:')) tier = /outside workspace/i.test(ap.reason ?? '') ? 'R3' : 'R1-fs'
    else if (c.startsWith('tool:mcp__')) tier = 'R3'
    else if (c.startsWith('tool:') || c.startsWith('net:') || c.startsWith('exec:shell')) tier = 'R2'
    if (RISK_ORDER.indexOf(tier) > RISK_ORDER.indexOf(risk)) risk = tier
  }
  return risk
}

/** 审批卡是否提供 allow-session / allow-grant（R4、不可授权能力与污点跨界只提供单次/拒绝）。 */
export function canGrantApproval(ap: ApprovalLike): boolean {
  const ds = ap.decisionSummary
  if (ds?.grantable === false) return false
  if (ds?.grantable === true) return true
  if (riskTierOfApproval(ap) === 'R4') return false
  if (/\[taint:external\]|\[local-only\]/.test(ap.reason ?? '')) return false
  const caps = ap.capabilities ?? []
  if (caps.length === 0) return false
  return caps.every((c) => {
    if (c.startsWith('fs.delete:') || c.startsWith('system:') || c === 'exec:host-shell') return false
    if (c.includes('*')) return false
    return c.startsWith('fs.write:') || c.startsWith('net:') || c === 'exec:shell' || c.startsWith('tool:')
  })
}

export function approvalScopeHint(ap: ApprovalLike): string {
  const narrowed = ap.decisionSummary?.narrowedScope
  if (typeof narrowed === 'string' && narrowed.trim() !== '') return narrowed
  return (ap.capabilities ?? []).join('、')
}
