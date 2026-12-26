/**
 * 权限治理 Phase 1 · Owner 只读查询扩展：`policy.effective`、`grants`、`tools.catalog`。
 */
import {
  DEFAULT_TOOL_CATALOG,
  type ExecutionScope,
  type PermissionMode,
  type ResolvedSessionPolicy,
  type ToolContextKind,
} from '../../authority/index.ts'
import { queryErrorPush, queryResultPush, type QueryRequest, type QueryResultPush } from '../owner-protocol.ts'
import type { Authority } from '../../authority/index.ts'
import type { SessionPolicyStore } from '../guards/session-policy-store.ts'
import type { VoidiaPermissionsConfig, VoidiaToolsConfig } from '../config/voidia-config.ts'

interface PolicyQueryDeps {
  currentSessionId(): string
  workspace?: string
  authority?: Authority
  policyStore?: SessionPolicyStore
  permissions?: VoidiaPermissionsConfig
  tools?: VoidiaToolsConfig
  envOverrides?: readonly string[]
  surfaceProfile?: string
  toolNames?: () => readonly string[]
}

const FALLBACK_POLICY: ResolvedSessionPolicy = {
  mode: 'standard',
  scope: 'workspace',
  approval: 'balanced',
  readonlyLayers: [],
  context: 'primary',
  sandboxActive: true,
}

function resolvePolicy(deps: PolicyQueryDeps, sessionId: string): ResolvedSessionPolicy {
  try {
    const viaAuthority = deps.authority?.effectivePolicy(sessionId)
    if (viaAuthority !== undefined) return viaAuthority
  } catch { /* fall through */ }
  try {
    const snap = deps.policyStore?.snapshot(sessionId)
    if (snap !== undefined) {
      const scope: ExecutionScope = snap.scope
      const approval = snap.approval
      const mode: PermissionMode = snap.mode
      const context: ToolContextKind = snap.context ?? 'primary'
      return {
        mode,
        scope,
        approval,
        readonlyLayers: snap.readonlyLayers ?? [],
        context,
        sandboxActive: snap.sandboxActive ?? scope !== 'full-host',
      }
    }
  } catch { /* fall through */ }
  return FALLBACK_POLICY
}

export async function handleOwnerQueryPolicy(
  req: QueryRequest,
  deps: PolicyQueryDeps,
): Promise<QueryResultPush | undefined> {
  const id = req.id
  switch (req.what) {
    case 'policy.effective': {
      const explicitSid = typeof req.args?.sessionId === 'string' ? req.args.sessionId.trim() : ''
      const sid = explicitSid !== '' ? explicitSid : deps.currentSessionId()
      const policy = resolvePolicy(deps, sid)
      const authority = deps.authority
      return queryResultPush(id, req.what, {
        sessionId: sid,
        mode: policy.mode,
        executionScope: policy.scope,
        approvalPolicy: policy.approval,
        surfaceProfile: deps.surfaceProfile ?? 'auto',
        readonlyLayers: [...policy.readonlyLayers],
        context: policy.context,
        sandboxActive: policy.sandboxActive,
        securityLocks: {
          localOnly: authority?.isSessionLocalOnly(sid) ?? false,
          tainted: authority?.isSessionTainted(sid) ?? false,
          localOnlyRoots: [...(authority?.localOnlyRootPaths() ?? [])],
        },
        defaultMode: deps.policyStore?.getDefaultMode() ?? deps.permissions?.defaultMode ?? 'standard',
        permissions: deps.permissions ?? null,
        tools: deps.tools ?? null,
        envOverrides: [...(deps.envOverrides ?? [])],
      })
    }
    case 'grants': {
      const authority = deps.authority
      if (authority === undefined) {
        return queryErrorPush(id, req.what, 'unavailable', '授权器未配置')
      }
      try {
        return queryResultPush(id, req.what, { grants: authority.activeGrants() })
      } catch (error) {
        return queryErrorPush(id, req.what, 'internal', error instanceof Error ? error.message : String(error))
      }
    }
    case 'tools.catalog': {
      const sid = deps.currentSessionId()
      const policy = resolvePolicy(deps, sid)
      const names = new Set<string>(DEFAULT_TOOL_CATALOG.list().map((d) => d.name))
      try {
        for (const name of deps.toolNames?.() ?? []) names.add(name)
      } catch { /* 注册表不可读时仅投影静态目录 */ }
      const ctx = {
        sessionId: sid,
        cwd: deps.workspace ?? '',
        executionScope: policy.scope,
        sandboxActive: policy.sandboxActive,
      }
      const grouped: Record<string, Array<Record<string, unknown>>> = {
        'L0-core': [], 'L1-builtin': [], 'L2-bridge': [], 'L3-extension': [], 'L4-mcp': [],
      }
      for (const name of [...names].sort()) {
        const desc = DEFAULT_TOOL_CATALOG.describe(name)
        let risk
        try {
          risk = desc.riskTier(undefined, ctx)
        } catch {
          risk = 'R3'
        }
        const readonlyBlocked = (policy.scope === 'readonly' || policy.readonlyLayers.length > 0)
          && risk !== 'R0' && risk !== 'R1-internal' && !name.startsWith('voidia_web_')
        const bucket = grouped[desc.origin] ?? (grouped[desc.origin] = [])
        bucket.push({
          name,
          origin: desc.origin,
          group: desc.group,
          lifecycle: desc.lifecycle,
          riskTier: risk,
          taintBehavior: desc.taintBehavior,
          visible: true,
          ...(readonlyBlocked
            ? { blockedReason: `[${policy.readonlyLayers[0] ?? 'plan(readonly)'}] 只读叠压禁止该工具` }
            : {}),
        })
      }
      return queryResultPush(id, req.what, {
        sessionId: sid,
        mode: policy.mode,
        total: names.size,
        grouped,
      })
    }
    default:
      return undefined
  }
}
