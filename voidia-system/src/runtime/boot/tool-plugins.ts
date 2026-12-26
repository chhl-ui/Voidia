import type { Authority } from '../../authority/index.ts'
import { ToolPackages } from '../packages/registry.ts'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { observeFile, replaceFile } from '../../execution/files.ts'
import { BUILTIN_PLUGINS, isBuiltinPlugin, type BuiltinPluginId } from '../config/plugin-catalog.ts'
import { parseVoidiaConfig, type ResolvedVoidiaConfig } from '../config/voidia-config.ts'
import type { ManagedToolStatus } from './managed-tools.ts'
import type { DisposeRegistry } from './disposables.ts'

interface LoadedTools {
  names: readonly string[]
  dispose(): void
}

export interface PluginStatus {
  id: BuiltinPluginId
  title: string
  state: 'active' | 'disabled' | 'unavailable'
  tools: readonly string[]
  enabledNextBoot: boolean
  reason?: string
}

export interface PluginManager {
  packages: ToolPackages
  managedStatus(assetId: string): Pick<ManagedToolStatus, 'name' | 'problem'> | undefined
  revoke(assetId: string): Promise<void>
  snapshot(): PluginStatus[]
  toggle(id: string, enabled: boolean): PluginStatus
}

/** Internal factories only. Never resolve a module or path from a plugin ID. */
export function createToolPlugins(config: ResolvedVoidiaConfig, dataRoot: string, disposables: DisposeRegistry, workspace: string, authority: Authority) {
  const statuses = new Map<string, ManagedToolStatus>()
  const disabled = config.config.plugins.disabled
  const installed = new Map<BuiltinPluginId, readonly string[]>()
  // 启动自既有 prts.config.json 时原地写回；无既有配置时默认落 Voidia 主配置名。
  const configPath = config.sourcePath ?? join(dataRoot, 'voidia.config.json')
  function install<T extends LoadedTools>(id: BuiltinPluginId, factory: () => T | undefined): T | undefined {
    if (installed.has(id)) throw new Error(`重复注册插件 ${id}`)
    if (disabled.includes(id)) {
      console.warn(`[voidia] 已禁用工具插件 ${id}（${BUILTIN_PLUGINS[id]}）`)
      installed.set(id, [])
      return
    }
    const plugin = factory()
    if (plugin) disposables.add('hooks', () => plugin.dispose(), `plugin:${id}`)
    installed.set(id, plugin?.names ?? [])
    return plugin
  }

  function readConfig() {
    const file = existsSync(configPath) ? observeFile(configPath) : undefined
    if (!file && config.sourcePath) throw new Error('启动时的配置文件已被移除')
    const raw = file ? JSON.parse(file.text) : {}
    return { file, raw, next: new Set(parseVoidiaConfig(raw).plugins.disabled) }
  }

  function status(id: BuiltinPluginId, next: Set<BuiltinPluginId>): PluginStatus {
    const tools = [...(installed.get(id) ?? [])]
    const state = disabled.includes(id) ? 'disabled' : tools.length ? 'active' : 'unavailable'
    return {
      id, title: BUILTIN_PLUGINS[id], state, tools, enabledNextBoot: !next.has(id),
      ...(state === 'unavailable' ? { reason: id === 'firecrawl' ? '未配置 Firecrawl 密钥' : '依赖服务不可用' } : {}),
    }
  }

  const manager: PluginManager = {
    packages: new ToolPackages(dataRoot,workspace,authority),
    managedStatus(id) {
      const entry = statuses.get(id)
      return entry && { name: entry.name, problem: entry.problem }
    },
    async revoke(id) { await statuses.get(id)?.revoke?.() },
    snapshot() {
      const { next } = readConfig()
      return Object.keys(BUILTIN_PLUGINS).filter(isBuiltinPlugin).map(id => status(id, next))
    },
    toggle(id, enabled) {
      if (!isBuiltinPlugin(id) || typeof enabled !== 'boolean') throw new Error(`无效的工具插件开关 ${id}`)
      const { file, raw, next } = readConfig()
      if (next.has(id) === enabled) {
        if (enabled) next.delete(id)
        else next.add(id)
        // Preserve fields as written. Environment overrides must never be persisted.
        raw.plugins = { disabled: [...next] }
        const text = JSON.stringify(raw, null, 2) + '\n'
        if (file) replaceFile(configPath, file.version, text)
        else writeFileSync(configPath, text, { flag: 'wx', flush: true })
      }
      return status(id, next)
    },
  }
  return { install, manager, statuses }
}

export type ToolPlugins = ReturnType<typeof createToolPlugins>
