/**
 * Only approved pure JSON computations. Untrusted sources are copied into a
 * fresh AppContainer for each call. No path argument is interpreted by the host.
 */
import type { Authority } from '../../authority/index.ts'
import { formatUnknownError } from '../../core/error-text.ts'
import type { MetaAssetGraph } from '../../skills/index.ts'
import { isGateReceiptPassing } from '../../skills/meta-graph-store.ts'
import { readPluginFiles } from '../guards/plugin-files.ts'
import { invokePlugin } from '../native/plugin-process.ts'
import type { RuntimeToolRegistry } from './host-seam.ts'
import type { DisposeRegistry } from './disposables.ts'

export interface ManagedToolStatus {
  name?: string
  problem?: string
  revoke?: () => Promise<void>
}

export function installManagedTools(input: {
  dataRoot: string
  authority: Authority
  metaAssets?: MetaAssetGraph
  profiledTools: RuntimeToolRegistry
  disposables: DisposeRegistry
  statuses: Map<string, ManagedToolStatus>
}): string[] {
  const { authority, metaAssets, dataRoot, profiledTools, statuses, disposables } = input
  const names: string[] = []
  if (!metaAssets) return names
  const primary = (id?: string) => !!id && !id.startsWith('voidia-clock-')
    && authority.hasSessionScope(id) && !authority.isSubagentSession(id)
  for (const asset of metaAssets.list({ kind: 'cordis-plugin', phase: 'active' })) {
    try {
      const { manifest } = readPluginFiles(dataRoot, asset, true)
      const name = manifest.toolName
      if (!manifest.apiVersion || !manifest.parameters) throw Error('旧版插件需迁移到纯计算接口或 MCP')
      if (!isGateReceiptPassing(asset.gateReceipt) || !authority.auditLog.hasHardApproval(asset.id, asset.manifest!.codeSha256)) {
        throw Error('缺少通过记录或所有者审批回执')
      }
      if (names.includes(name) || profiledTools.list?.().includes(name)) throw Error(`工具名冲突 ${name}`)

      const shutdown = new AbortController()
      const pending = new Set<Promise<unknown>>()
      const active = () => !shutdown.signal.aborted && metaAssets.get(asset.id)?.phase === 'active'
      const off = profiledTools.register({
        name, description: manifest.description, parameters: manifest.parameters,
        async execute(args: unknown, ctx: { sessionId: string; signal?: AbortSignal }) {
          if (!active()) throw Error('插件已停用')
          if (!primary(ctx.sessionId)) throw Error('插件仅限主会话')
          const { source } = readPluginFiles(dataRoot, asset, true)
          const signal = ctx.signal ? AbortSignal.any([ctx.signal, shutdown.signal]) : shutdown.signal
          const call = invokePlugin(source, name, { args, signal })
          pending.add(call)
          try {
            const result = await call
            signal.throwIfAborted()
            if (!active()) throw Error('插件已停用')
            authority.markSessionTainted(ctx.sessionId, { source: name, taintId: asset.id })
            return JSON.stringify(result)
          } finally { pending.delete(call) }
        },
      }, {
        when(context) {
          const sid = (context as { agent?: { session?: { id?: string } } })?.agent?.session?.id
          return primary(sid) && active()
        },
      })
      const revoke = async () => {
        if (!shutdown.signal.aborted) {
          shutdown.abort()
          off()
          statuses.delete(asset.id)
          names.splice(names.indexOf(name), 1)
        }
        await Promise.allSettled(pending)
      }
      disposables.add('hooks', revoke, name)
      statuses.set(asset.id, { name, revoke })
      names.push(name)
    } catch (error) {
      const problem = formatUnknownError(error)
      statuses.set(asset.id, { problem })
      console.warn(`[voidia] 扩展 ${asset.id} 未加载：${problem}`)
    }
  }
  return names
}
