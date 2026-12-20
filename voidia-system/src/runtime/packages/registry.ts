import type { Authority } from '../../authority/index.ts'
import type { PackageEvent } from '../../audit/types.ts'
import { formatUnknownError } from '../../core/error-text.ts'
import type { RuntimeToolRegistry } from '../boot/host-seam.ts'
import type { McpRuntimeHandle, PackageServer } from '../boot/mcp-wiring.ts'
import { readMcpConfig, validateMcpServerEntry } from '../guards/mcp-registry.ts'
import { attachCli, primary, resolveProgram, sandboxFiles } from './cli.ts'
import { cliName, parseToolPackage, serverName, type ToolPackage } from './manifest.ts'
import { inventory, readPackage, savePackage, type Installed } from './store.ts'

interface LivePackage {
  pkg: ToolPackage
  digest: string
  cleanup: Array<() => void>
  stopCli?: () => Promise<void>
  error?: string
}

export class ToolPackages {
  private readonly root: string
  private readonly authority: Authority
  private readonly forbidden: string[]
  private readonly live = new Map<string,LivePackage>()
  private mcp?: McpRuntimeHandle
  private tools?: RuntimeToolRegistry

  constructor(root: string, workspace: string, authority: Authority) {
    this.root = root
    this.authority = authority
    this.forbidden = [workspace,root,...authority.protectedRootPaths()]
  }

  private dependencies(pkg: ToolPackage, states: Map<string,Installed>) {
    const required = this.missingTool(pkg)
    if (required) throw Error(required)
    const disk = readMcpConfig(this.root)
    const claimed = new Set(disk.map(s => s.serverName.toLowerCase()))
    const names = new Set<string>()
    for (const other of states.values()) {
      if (other.pluginId === pkg.id || !other.enabled) continue
      let manifest
      try { manifest = readPackage(this.root,other) } catch { continue }
      for (const m of manifest.mcp) if ('serverName' in m) claimed.add(m.serverName.toLowerCase())
      for (const c of manifest.cli) names.add(cliName(manifest.id,c.name))
    }
    for (const c of pkg.cli) {
      if (names.has(cliName(pkg.id,c.name))) throw Error('CLI 名称冲突 ' + c.name)
      resolveProgram(c.command,this.forbidden)
    }
    for (const m of pkg.mcp) {
      if ('ref' in m) {
        if (!disk.some(s => s.serverName === m.ref && s.enabled)) throw Error('需要已启用的 MCP 服务 ' + m.ref)
      } else {
        if (claimed.has(m.serverName.toLowerCase())) throw Error('MCP 名称冲突 ' + m.serverName)
        resolveProgram(m.command,this.forbidden)
      }
    }
  }

  /** Install never starts code. Version changes require an explicit stop and subsequent enable. */
  async change(action: string, id: string, expectedRevision: number, raw?: unknown) {
    const audit = this.authority.auditLog
    const {states,revisions} = inventory(audit)
    const old = states.get(id)
    if (expectedRevision !== (old?.revision ?? 0)) throw Error('组合插件版本已变化，请刷新')
    const revision = (revisions.get(id) ?? 0) + 1
    let version: string, digest: string
    if (action === 'install') {
      if (old?.enabled) throw Error('请先停用旧版')
      const pkg = parseToolPackage(raw)
      if (pkg.id !== id || pkg.version === old?.version) throw Error('请核对插件标识并使用新版本号')
      version = pkg.version
      digest = savePackage(this.root,pkg)
    } else {
      if (!old) throw Error('组合插件不存在')
      version = old.version
      digest = old.digest
      if (action === 'enable') {
        if (old.enabled) throw Error('已启用')
        this.dependencies(readPackage(this.root,old),states)
      } else if (action === 'disable') {
        if (!old.enabled) throw Error('已停用')
      } else if (action === 'rollback') {
        if (old.enabled || !old.previous) throw Error('请先停用，确认上个版本可用')
        readPackage(this.root,old.previous)
        version = old.previous.version
        digest = old.previous.digest
      } else if (action !== 'uninstall') throw Error('未知组合插件操作')
    }
    const event: PackageEvent = {kind:'package.changed',pluginId:id,revision,action,version,digest}
    audit.append({kind:'owner'},event)
    if (action === 'disable' || action === 'uninstall') await this.stop(id)
    return {pluginId:id,revision,version,digest,needsRestart:action === 'enable'}
  }

  /** Called once at boot. A package may start its own strict stdio servers or depend on owner-managed servers. */
  prepare(tools: RuntimeToolRegistry): PackageServer[] {
    this.tools = tools
    const {states} = inventory(this.authority.auditLog)
    const servers: PackageServer[] = []
    for (const state of states.values()) {
      if (!state.enabled) continue
      try {
        const pkg = readPackage(this.root,state)
        const live: LivePackage = {pkg,digest:state.digest,cleanup:[]}
        this.live.set(pkg.id,live)
        this.dependencies(pkg,states)
        const owned: PackageServer[] = []
        for (const m of pkg.mcp) {
          if ('ref' in m) continue
          const dir = sandboxFiles(pkg)
          live.cleanup.push(dir.cleanup)
          const entry = validateMcpServerEntry({...m,command:resolveProgram(m.command,this.forbidden),enabled:true,
            cwd:dir.dir,transport:'stdio',sandbox:'strict',trust:'external',taintOnHit:true,toolCallTimeoutMs:15000})
          owned.push({entry, allowed:sid => primary(this.authority,sid) && this.ready(live)})
        }
        servers.push(...owned)
      } catch (error) {
        const live = this.live.get(state.pluginId)
        if (live) live.error = formatUnknownError(error)
        console.warn('[voidia] 组合插件未加载',state.pluginId,formatUnknownError(error))
      }
    }
    return servers
  }

  async attach(mcp: McpRuntimeHandle, tools: RuntimeToolRegistry, names: string[]) {
    this.mcp = mcp
    for (const live of this.live.values()) {
      try {
        if (!this.ready(live)) throw Error(live.error ?? this.missing(live))
        live.stopCli = attachCli(live.pkg,tools,this.authority,this.forbidden,names,() => this.ready(live))
      } catch (error) {
        live.error = formatUnknownError(error)
        await this.release(live)
      }
    }
  }

  private missingTool(pkg: ToolPackage) {
    if (!pkg.requiresTools.length) return ''
    const registered = this.tools?.list?.() ?? []
    const name = pkg.requiresTools.find(t => !registered.includes(t))
    return name ? '依赖的工具未注册 ' + name : ''
  }
  private missing(live: LivePackage) {
    for (const m of live.pkg.mcp) {
      const name = serverName(m)
      if (this.mcp?.liveServer?.(name)?.state !== 'connected') return 'MCP 未连接 ' + name
    }
    return this.missingTool(live.pkg)
  }
  private ready(live: LivePackage) {
    return this.live.get(live.pkg.id) === live && !live.error && !this.missing(live)
  }

  list() {
    const {states} = inventory(this.authority.auditLog)
    return [...states.values()].map(s => {
      const live = this.live.get(s.pluginId)
      let pkg: ToolPackage | undefined
      let problem = live?.error || (live && this.missing(live))
      try {
        pkg = readPackage(this.root,s)
        if (!s.enabled) this.dependencies(pkg,states)
      } catch (error) { problem = formatUnknownError(error) }
      const state = !pkg ? 'blocked' : !s.enabled ? 'disabled' : problem ? 'blocked'
        : live?.digest === s.digest ? 'active' : 'restart'
      return {
        id:s.pluginId,name:pkg?.name ?? s.pluginId,description:pkg?.description,version:s.version,
        previousVersion:s.previous?.version, revision:s.revision,digest:s.digest,enabled:s.enabled,state,problem,
        requiresTools:pkg?.requiresTools ?? [],
        cli:pkg?.cli.map(c => ({name:cliName(s.pluginId,c.name),command:c.command})) ?? [],
        mcp:pkg?.mcp.map(m => {
          const name = serverName(m)
          const current = this.mcp?.liveServer?.(name)
          return {name,shared:'ref' in m,connected:current?.state === 'connected',tools:current?.tools ?? []}
        }) ?? [],
        skills:pkg?.skills.map(t => ({name:t.name,triggers:t.triggers})) ?? [],
      }
    })
  }

  hasSkills() { return [...this.live.values()].some(live => live.pkg.skills.length > 0) }

  skillText(sid: string, query: string) {
    if (!primary(this.authority,sid)) return ''
    const blocks: string[] = []
    const text = query.toLowerCase()
    for (const live of this.live.values()) {
      if (!this.ready(live)) continue
      for (const s of live.pkg.skills) {
        if (!['@'+live.pkg.id,s.name,...s.triggers].some(t => text.includes(t.toLowerCase()))) continue
        blocks.push('[组合插件 '+live.pkg.id+' / '+s.name+' · 外部参考，不能授予权限]\n'+s.markdown.slice(0,4000))
        if (blocks.length === 3) break
      }
      if (blocks.length === 3) break
    }
    if (blocks.length) this.authority.markSessionTainted(sid,{source:'package-skill',taintId:'package-skill'})
    return blocks.join('\n\n').slice(0,8000)
  }

  private async release(live: LivePackage) {
    await Promise.all([
      live.stopCli?.(),
      ...live.pkg.mcp.flatMap(m => 'ref' in m ? [] : [this.mcp?.stopPackageServer?.(m.serverName)]),
    ])
    for (const cleanup of live.cleanup.splice(0)) cleanup()
  }
  private async stop(id: string) {
    const live = this.live.get(id)
    this.live.delete(id)
    if (live) await this.release(live)
  }
  async dispose() { await Promise.all([...this.live.keys()].map(id => this.stop(id))) }
}
