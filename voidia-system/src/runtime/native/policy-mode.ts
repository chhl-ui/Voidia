/**
 * 会话 `policyMode`（执行边界 `scope` + 是否跨重启 `persist`）与旧三档沙箱模式之间的唯一映射。
 *
 * Phase 0：统一 `SessionJournal` 事件名为 `policyMode`，恢复会话时按末条事件还原；
 * `full-host` 或 `persist: false` 一律回落默认安全档。旧 `sandbox/mode` 写入在此桥接为 `policyMode`。
 */
import type { Entry, PolicyScope } from '../../engine/contracts.ts'
import type { SandboxMode } from './native-host-services.ts'

export type PolicyApproval = 'strict' | 'balanced' | 'autonomous'

export interface PolicyModePayload {
  scope: PolicyScope
  approval?: PolicyApproval
  persist: boolean
}

function isPolicyApproval(value: unknown): value is PolicyApproval {
  return value === 'strict' || value === 'balanced' || value === 'autonomous'
}

const SANDBOX_MODE_TO_SCOPE: Record<SandboxMode, PolicyScope> = {
  'read-only': 'readonly',
  'workspace-write': 'workspace',
  'danger-full-access': 'full-host',
}

export function isPolicyScope(value: unknown): value is PolicyScope {
  return value === 'readonly' || value === 'workspace' || value === 'full-host'
}

export function policyModePayloadForSandboxMode(mode: SandboxMode): PolicyModePayload {
  const scope = SANDBOX_MODE_TO_SCOPE[mode]
  return { scope, persist: scope !== 'full-host' }
}

export function sandboxModeForPolicyScope(scope: PolicyScope): SandboxMode {
  if (scope === 'readonly') return 'read-only'
  if (scope === 'full-host') return 'danger-full-access'
  return 'workspace-write'
}

/** 解析 `session.append(type, data)` 传入的事件；兼容旧 `sandbox/mode` 写入并桥接为 `policyMode`。 */
export function policyModeFromAppendEvent(type: unknown, data: unknown): PolicyModePayload | undefined {
  if (type === 'policyMode') {
    const payload = data as { scope?: unknown; persist?: unknown; approval?: unknown } | null | undefined
    if (!isPolicyScope(payload?.scope)) return undefined
    const approval = isPolicyApproval(payload?.approval) ? payload.approval : undefined
    return {
      scope: payload.scope,
      ...(approval === undefined ? {} : { approval }),
      persist: payload.persist === true && payload.scope !== 'full-host',
    }
  }
  if (type === 'sandbox/mode') {
    const mode = (data as { mode?: unknown } | null | undefined)?.mode
    if (mode === 'read-only' || mode === 'workspace-write' || mode === 'danger-full-access') {
      return policyModePayloadForSandboxMode(mode)
    }
  }
  return undefined
}

export interface RestoredPolicy {
  scope: PolicyScope
  approval?: PolicyApproval
}

/** 恢复会话时扫描末条 `policyMode`；无事件 / `persist: false` / `full-host` 回落默认安全档。 */
export function restoredPolicyFromEvents(events: readonly Entry[]): RestoredPolicy {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const entry = events[i]
    if (entry?.kind !== 'policyMode') continue
    if (!entry.persist || entry.scope === 'full-host') return { scope: 'workspace' }
    return {
      scope: entry.scope,
      ...(entry.approval === undefined ? {} : { approval: entry.approval }),
    }
  }
  return { scope: 'workspace' }
}

export function restoredSandboxModeFromEvents(events: readonly Entry[]): SandboxMode {
  return sandboxModeForPolicyScope(restoredPolicyFromEvents(events).scope)
}
