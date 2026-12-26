/**
 * Native MCP 薄接线客户端（零 `@deepseek-ai/*`、零 `node:child_process`、零 `src/sandbox/*`）。
 *
 * - 基于已锁定的官方 `@modelcontextprotocol/sdk`（`Client` + `StdioClientTransport` +
 *   `StreamableHTTPClientTransport`）并复用零 DSH 的 `src/runtime/guards/mcp-registry.ts`；
 * - 无启用 MCP Server 时懒跳过 SDK 模块加载，保持默认启动零额外开销；
 * - 单个 Server 缺密钥、启动失败、超时或运行期崩溃均故障隔离，绝不阻断 Voidia 核心启动；
 * - 全部注册工具以确定性公共名 `mcp__<serverName>__*`（<= 64 字符）挂入 Native `tools` 服务，
 *   经唯一同步强制点 K2a `Authority.guard` 与 `EgressFirewall` 管控，不污染 45 个 `voidia_*` 工具契约；
 * - 薄接线纪律：无后台重连定时器、不向 `systemPrompt` 注入外部 Server `instructions`；
 *   `dispose()` 逆序有界关闭全部连接，确保 stdio 子进程无孤儿残留。
 */
import { formatUnknownError } from '../../core/error-text.ts'
import type { Authority } from '../../authority/index.ts'
import { sha256hex } from '../../chain/index.ts'
import type { RuntimeEventBus, RuntimeToolRegistry } from '../boot/host-seam.ts'
import type { NativeJobsRegistry } from './native-tools.ts'
import { SandboxedStdioTransport } from './sandboxed-mcp-transport.ts'
import type {
  McpRuntimeHandle,
  McpRuntimeSnapshot,
  McpServerRuntimeState,
  McpServerStatusView,
  PackageServer,
} from '../boot/mcp-wiring.ts'
import {
  DEFAULT_MAX_IMAGE_BYTES,
  formatImageAttachmentRef,
  inferImageMediaType,
  validateImageMagicBytes,
  type ImageAttachmentStore,
} from '../context/prompt-attachments.ts'
import {
  listMcpPresets,
  readMcpConfig,
  resolveMcpCwd,
  resolveMcpSecretEnv,
  type McpServerEntry,
  type McpTrustLevel,
} from '../guards/mcp-registry.ts'

const MAX_PUBLIC_NAME_LENGTH = 64
const INVALID_NAME_CHARS = /[^A-Za-z0-9_-]/g
const HASH_LENGTH = 12
const MAX_STARTUP_TIMEOUT_MS = 30_000
const DEFAULT_TOOL_TIMEOUT_MS = 60_000
const CLOSE_TIMEOUT_MS = 6_000
const MAX_TOOL_LIST_PAGES = 20
const MAX_STDERR_TAIL_CHARS = 2_048

export interface AttachNativeMcpOptions {
  packageServers?: PackageServer[]
  tools: RuntimeToolRegistry
  events?: RuntimeEventBus
  attachments?: Pick<ImageAttachmentStore, 'saveImage'>
  jobs?: NativeJobsRegistry
  dataRoot: string
  workspace: string
  authority: Authority
  onWarning?: (msg: string) => void
}

interface McpSdkTool {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
  execution?: { taskSupport?: string }
}

interface Closeable {
  close(): Promise<void>
}

interface ServerRuntimeRecord {
  entry: McpServerEntry
  state: McpServerRuntimeState
  error?: string
  missingSecrets?: string[]
  toolNames: string[]
  disposers: Array<() => void>
  client?: Closeable
  transport?: Closeable
  closedPromise?: Promise<void>
  spawnedPid?: () => number | null
  unregisterJob?: () => void
}

/**
 * 推导 MCP 工具的模型侧确定性公共名：
 * 合法且 <= 64 字符时直接用 `mcp__<serverName>__<rawName>`；
 * 否则清洗非法字符并截断至 51 字符后拼接 12 位 SHA-256 哈希，防止不同工具碰撞。
 */
function publicMcpToolName(serverName: string, rawName: string): string {
  const joined = `mcp__${serverName}__${rawName}`
  const normalized = joined.replace(INVALID_NAME_CHARS, '_')
  if (normalized === joined && normalized.length <= MAX_PUBLIC_NAME_LENGTH) return normalized
  const hash = sha256hex(`${serverName}\0${rawName}`).slice(0, HASH_LENGTH)
  return `${normalized.slice(0, MAX_PUBLIC_NAME_LENGTH - HASH_LENGTH - 1)}_${hash}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function projectMcpToolResult(
  rawName: string,
  result: unknown,
  attachments?: Pick<ImageAttachmentStore, 'saveImage'>,
): Promise<{ text: string; isError: boolean }> {
  if (!isRecord(result)) {
    return { text: result === undefined ? `(${rawName} returned no content)` : String(result), isError: false }
  }
  const isError = result.isError === true
  const parts: string[] = []
  if (Array.isArray(result.content)) {
    let imgIdx = 0
    for (const block of result.content) {
      if (!isRecord(block)) {
        parts.push('[unsupported MCP content block]')
        continue
      }
      const type = typeof block.type === 'string' ? block.type : 'unknown'
      switch (type) {
        case 'text':
          if (typeof block.text === 'string' && block.text !== '') parts.push(block.text)
          break
        case 'resource_link': {
          const name = typeof block.name === 'string' ? block.name : ''
          const uri = typeof block.uri === 'string' ? block.uri : ''
          parts.push(name && uri ? `Resource link: ${name} (${uri})` : '[resource link unavailable]')
          break
        }
        case 'resource': {
          const res = isRecord(block.resource) ? block.resource : undefined
          const uri = typeof res?.uri === 'string' ? res.uri : 'unknown'
          if (typeof res?.text === 'string') {
            parts.push(`[resource ${uri}]\n${res.text}`)
          } else {
            const mime = typeof res?.mimeType === 'string' ? res.mimeType : 'application/octet-stream'
            parts.push(`[binary resource: ${uri} (${mime})]`)
          }
          break
        }
        case 'image': {
          const rawMime = typeof block.mimeType === 'string' ? block.mimeType : 'unknown'
          const rawData = typeof block.data === 'string' ? block.data : undefined
          const mediaType = inferImageMediaType('', rawMime)
          if (attachments !== undefined && mediaType !== undefined && rawData !== undefined && rawData.length > 0) {
            try {
              const decoded = new Uint8Array(Buffer.from(rawData, 'base64'))
              if (decoded.byteLength > 0 && decoded.byteLength <= DEFAULT_MAX_IMAGE_BYTES && validateImageMagicBytes(decoded, mediaType)) {
                imgIdx += 1
                const saved = await attachments.saveImage({
                  data: decoded,
                  mediaType,
                  name: `mcp-${rawName}-${imgIdx}.${mediaType.split('/')[1] ?? 'img'}`,
                })
                parts.push(formatImageAttachmentRef(saved))
                break
              }
            } catch { /* fall back to omitted notice */ }
          }
          parts.push(`[image content: ${rawMime}; omitted in text projection]`)
          break
        }
        case 'audio': {
          const mime = typeof block.mimeType === 'string' ? block.mimeType : 'unknown'
          parts.push(`[audio content: ${mime}; omitted in text projection]`)
          break
        }
        default:
          parts.push(`[unsupported MCP content type: ${type}]`)
      }
    }
  } else if ('toolResult' in result && result.toolResult !== undefined) {
    parts.push(typeof result.toolResult === 'string' ? result.toolResult : JSON.stringify(result.toolResult))
  }

  if (parts.length === 0 && result.structuredContent !== undefined) {
    parts.push(JSON.stringify(result.structuredContent))
  }
  const text = parts.length > 0 ? parts.join('\n') : `(${rawName} returned no content)`
  return { text, isError }
}

async function closeBounded(
  target: Closeable | undefined,
  closedPromise?: Promise<void>,
  forceKillPid?: () => number | null,
  graceBeforeKillMs?: number,
): Promise<void> {
  if (target !== undefined) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        target.close().catch(() => {}),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, CLOSE_TIMEOUT_MS)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
  if (closedPromise === undefined) return
  if (forceKillPid !== undefined && graceBeforeKillMs !== undefined) {
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    const settled = await Promise.race([
      closedPromise.then(() => true),
      new Promise<boolean>((resolve) => {
        graceTimer = setTimeout(() => resolve(false), graceBeforeKillMs)
        graceTimer.unref?.()
      }),
    ])
    if (graceTimer !== undefined) clearTimeout(graceTimer)
    if (settled) return
    const pid = forceKillPid()
    if (pid !== null) {
      try { process.kill(pid) } catch { /* already exited */ }
    }
  }
  let waitTimer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      closedPromise,
      new Promise<void>((resolve) => {
        waitTimer = setTimeout(resolve, CLOSE_TIMEOUT_MS)
        waitTimer.unref?.()
      }),
    ])
  } finally {
    if (waitTimer !== undefined) clearTimeout(waitTimer)
  }
}

async function raceWithTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const ac = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work(ac.signal),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          ac.abort(new Error(`${label} timed out after ${timeoutMs}ms`))
          reject(new Error(`${label} timed out after ${timeoutMs}ms`))
        }, timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export async function attachNativeMcpServers(opts: AttachNativeMcpOptions): Promise<McpRuntimeHandle> {
  const entries = readMcpConfig(opts.dataRoot)
  const owned = new Map<string,PackageServer>()
  for (const server of opts.packageServers ?? []) {
    if (entries.some(e => e.serverName === server.entry.serverName)) continue
    owned.set(server.entry.serverName,server)
    entries.push(server.entry)
  }
  const serverMeta = new Map<string, ServerRuntimeRecord>()
  const readOnlyToolSet = new Set<string>()
  const ownerTrustToolSet = new Set<string>()
  const readyEntries: Array<{ entry: McpServerEntry; secretEnv: Record<string, string> }> = []

  for (const entry of entries) {
    if (!entry.enabled) {
      serverMeta.set(entry.serverName, { entry, state: 'disabled', toolNames: [], disposers: [] })
      continue
    }
    const { env: secretEnv, missing } = resolveMcpSecretEnv(opts.dataRoot, entry.envSecretKeys)
    if (missing.length > 0) {
      const msg = `mcp(${entry.serverName}): 缺少密钥文件 secrets/${missing.join(', ')}.key，已跳过连接`
      opts.onWarning?.(msg)
      serverMeta.set(entry.serverName, {
        entry,
        state: 'error',
        error: msg,
        missingSecrets: missing,
        toolNames: [],
        disposers: [],
      })
      continue
    }
    readyEntries.push({ entry, secretEnv })
  }

  let disposed = false

  function refreshReadOnlyTools(): void {
    readOnlyToolSet.clear()
    ownerTrustToolSet.clear()
    for (const [serverName, meta] of serverMeta) {
      if (meta.state !== 'connected') continue
      const prefix = `mcp__${serverName}__`
      for (const raw of meta.entry.readOnlyTools ?? []) {
        const publicName = raw.startsWith(prefix) ? raw : publicMcpToolName(serverName, raw)
        readOnlyToolSet.add(publicName)
      }
      if (meta.entry.trust === 'owner') {
        for (const toolName of meta.toolNames) ownerTrustToolSet.add(toolName)
      }
    }
    opts.authority.setReadOnlyMcpTools(readOnlyToolSet)
    opts.authority.setOwnerTrustMcpResolver((name) => ownerTrustToolSet.has(name))
  }

  function unregisterServerTools(record: ServerRuntimeRecord): void {
    for (const off of record.disposers) {
      try { off() } catch { /* ignore */ }
    }
    record.disposers = []
    record.toolNames = []
  }

  // 仅在存在至少一个已启用且密钥齐备的 Server 时懒加载官方 MCP SDK。
  if (readyEntries.length > 0) {
    const [
      { Client },
      { StdioClientTransport, getDefaultEnvironment },
      { StreamableHTTPClientTransport },
    ] = await Promise.all([
      import('@modelcontextprotocol/sdk/client/index.js'),
      import('@modelcontextprotocol/sdk/client/stdio.js'),
      import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
    ])

    for (const { entry, secretEnv } of readyEntries) {
      const timeoutMs = entry.toolCallTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS
      const startupTimeoutMs = Math.min(timeoutMs, MAX_STARTUP_TIMEOUT_MS)
      const client = new Client({ name: 'voidia-native-mcp', version: '1.0.0' }, { capabilities: {} })
      let stderrTail = ''
      const useWinSandbox = entry.transport === 'stdio' && process.platform === 'win32'
      const transport = entry.transport === 'stdio'
        ? (useWinSandbox
            ? new SandboxedStdioTransport({
                serverName: entry.serverName,
                command: entry.command ?? '',
                args: entry.args ?? [],
                workspace: resolveMcpCwd(entry.cwd, opts.workspace),
                protectedRoots: [...opts.authority.protectedRootPaths(), opts.dataRoot],
                sandbox: entry.sandbox ?? 'strict',
                env: {
                  ...getDefaultEnvironment(),
                  ...(entry.env ?? {}),
                  ...secretEnv,
                },
                onStderr: (text) => {
                  stderrTail = (stderrTail + text).slice(-MAX_STDERR_TAIL_CHARS)
                },
              })
            : new StdioClientTransport({
                command: entry.command ?? '',
                args: entry.args ?? [],
                cwd: resolveMcpCwd(entry.cwd, opts.workspace),
                env: {
                  ...getDefaultEnvironment(),
                  ...(entry.env ?? {}),
                  ...secretEnv,
                },
                stderr: 'pipe',
              }))
        : new StreamableHTTPClientTransport(
            new URL(entry.url ?? ''),
            entry.headers && Object.keys(entry.headers).length > 0
              ? { requestInit: { headers: { ...entry.headers } } }
              : undefined,
          )

      let spawnedPid: number | null = null
      let closedResolved = false
      let resolveClosed!: () => void
      const closedPromise = new Promise<void>((resolve) => {
        resolveClosed = () => {
          if (closedResolved) return
          closedResolved = true
          resolve()
        }
      })
      if (entry.transport === 'stdio') {
        const origStart = transport.start.bind(transport)
        transport.start = async () => {
          await origStart()
          spawnedPid = (transport as { pid?: number | null }).pid ?? null
        }
      }

      if (entry.transport === 'stdio' && !useWinSandbox && 'stderr' in transport && transport.stderr !== null) {
        transport.stderr.on('data', (chunk: unknown) => {
          const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
          stderrTail = (stderrTail + text).slice(-MAX_STDERR_TAIL_CHARS)
        })
      }

      const unregisterJob = entry.transport === 'stdio' && opts.jobs !== undefined
        ? opts.jobs.register(`native-mcp-${entry.serverName}`, () => transport.close())
        : undefined

      const record: ServerRuntimeRecord = {
        entry,
        state: 'error',
        toolNames: [],
        disposers: [],
        client,
        transport,
        ...(entry.transport === 'stdio' ? { closedPromise, spawnedPid: () => spawnedPid } : {}),
        ...(unregisterJob === undefined ? {} : { unregisterJob }),
      }

      let armedUnexpectedClose = false
      client.onclose = () => {
        resolveClosed()
        record.unregisterJob?.()
        record.unregisterJob = undefined
        if (!armedUnexpectedClose || disposed || record.state !== 'connected') return
        record.state = 'error'
        record.error = 'connection closed unexpectedly'
        record.client = undefined
        record.transport = undefined
        unregisterServerTools(record)
        refreshReadOnlyTools()
        opts.onWarning?.(`mcp(${entry.serverName}) 连接意外断开，已摘除其工具（重启服务可重连）`)
      }

      try {
        const listedTools = await raceWithTimeout<McpSdkTool[]>(
          async (signal) => {
            await client.connect(transport, { signal, timeout: startupTimeoutMs })
            if (client.getServerCapabilities()?.tools === undefined) return []
            const out: McpSdkTool[] = []
            let cursor: string | undefined
            for (let page = 0; page < MAX_TOOL_LIST_PAGES; page += 1) {
              const res = await client.listTools(
                cursor === undefined ? undefined : { cursor },
                { signal, timeout: startupTimeoutMs },
              )
              if (Array.isArray(res.tools)) {
                for (const t of res.tools) {
                  out.push({
                    name: t.name,
                    description: t.description,
                    inputSchema: t.inputSchema as Record<string, unknown> | undefined,
                    execution: t.execution,
                  })
                }
              }
              if (!res.nextCursor) break
              cursor = res.nextCursor
            }
            return out
          },
          startupTimeoutMs,
          `mcp(${entry.serverName}) startup`,
        )

        // 两段校验与注册：先检查重名，再原子注册，冲突时整批回滚。
        const planned = new Map<string, McpSdkTool>()
        for (const tool of listedTools) {
          const publicName = publicMcpToolName(entry.serverName, tool.name)
          if (planned.has(publicName)) {
            throw new Error(`duplicate tool "${tool.name}" (public name "${publicName}")`)
          }
          planned.set(publicName, tool)
        }

        const disposers: Array<() => void> = []
        const registeredNames: string[] = []
        try {
          for (const [publicName, tool] of planned) {
            const rawName = tool.name
            const taskRequired = tool.execution?.taskSupport === 'required'
            const owner = owned.get(entry.serverName)
            const off = opts.tools.register({
              name: publicName,
              description: tool.description ?? '',
              parameters: tool.inputSchema ?? { type: 'object', properties: {} },
              async execute(rawArgs: unknown, execCtx: unknown) {
                if (owner && !owner.allowed((execCtx as {sessionId?:string})?.sessionId)) throw Error('组合插件不可用')
                if (disposed || record.state !== 'connected') {
                  throw new Error(`mcp(${entry.serverName}): server is disconnected`)
                }
                if (taskRequired) {
                  throw new Error(`mcp(${entry.serverName}): tool "${rawName}" requires task-based execution, which is not supported`)
                }
                const argsObj = isRecord(rawArgs) ? rawArgs : {}
                const signal = (execCtx as { signal?: AbortSignal } | undefined)?.signal
                const callRes = await client.callTool(
                  { name: rawName, arguments: argsObj },
                  undefined,
                  {
                    ...(signal === undefined ? {} : { signal }),
                    timeout: timeoutMs,
                  },
                )
                if (owner && !owner.allowed((execCtx as {sessionId?:string})?.sessionId)) throw Error('组合插件已停用')
                const projected = await projectMcpToolResult(rawName, callRes, opts.attachments)
                if (projected.isError) {
                  throw new Error(projected.text)
                }
                return projected.text
              },
            }, owner ? { when: context => owner.allowed((context as {agent?:{session?:{id?:string}}})?.agent?.session?.id) } : undefined)
            disposers.push(off)
            registeredNames.push(publicName)
          }
        } catch (regErr) {
          for (const off of disposers) {
            try { off() } catch { /* ignore */ }
          }
          throw regErr
        }

        registeredNames.sort()
        record.state = 'connected'
        record.error = undefined
        record.disposers = disposers
        record.toolNames = registeredNames
        serverMeta.set(entry.serverName, record)
        // 启动成功后再开启意外断连降级逻辑（若握手后随即已断，立即转入 error）。
        armedUnexpectedClose = true
        if (closedResolved) {
          record.state = 'error'
          record.error = 'connection closed unexpectedly'
          record.client = undefined
          record.transport = undefined
          unregisterServerTools(record)
        }
      } catch (error) {
        const waitClose = entry.transport === 'stdio' && spawnedPid !== null ? closedPromise : undefined
        await closeBounded(client, waitClose, () => spawnedPid, 250)
        await closeBounded(transport)
        record.unregisterJob?.()
        record.unregisterJob = undefined
        record.client = undefined
        record.transport = undefined
        const baseMsg = formatUnknownError(error)
        const trimmedStderr = stderrTail.trim()
        const errMsg = trimmedStderr !== '' && !baseMsg.includes(trimmedStderr)
          ? `${baseMsg} | stderr: ${trimmedStderr.slice(-300)}`
          : baseMsg
        opts.onWarning?.(`mcp(${entry.serverName}) 启动连接失败（不影响核心运行）：${errMsg}`)
        record.state = 'error'
        record.error = errMsg
        serverMeta.set(entry.serverName, record)
      }
    }
  }

  refreshReadOnlyTools()

  function trustOfTool(toolName: string): { serverName: string; trust: McpTrustLevel; taintOnHit: boolean } | undefined {
    if (!toolName.startsWith('mcp__')) return undefined
    const rest = toolName.slice('mcp__'.length)
    const idx = rest.indexOf('__')
    if (idx <= 0) return undefined
    const serverName = rest.slice(0, idx)
    const meta = serverMeta.get(serverName)
    if (meta === undefined) return { serverName, trust: 'external', taintOnHit: false }
    return {
      serverName,
      trust: meta.entry.trust,
      taintOnHit: meta.entry.taintOnHit === true,
    }
  }

  // 对显式声明 `taintOnHit: true` 且 `trust === 'external'` 的 MCP Server，在工具成功返回后打 external 污点。
  const offTaintHook = opts.events?.on('tools/result', (execution: unknown, result: unknown) => {
    try {
      const res = result as { isError?: boolean } | undefined
      if (res?.isError === true) return
      const exec = execution as {
        name?: unknown
        toolName?: unknown
        session?: { id?: string }
        agent?: { session?: { id?: string } }
      } | undefined
      const toolName = typeof exec?.name === 'string'
        ? exec.name
        : typeof exec?.toolName === 'string'
          ? exec.toolName
          : ''
      const sid = typeof exec?.agent?.session?.id === 'string' && exec.agent.session.id !== ''
        ? exec.agent.session.id
        : typeof exec?.session?.id === 'string'
          ? exec.session.id
          : ''
      if (!toolName.startsWith('mcp__') || sid === '') return
      const info = trustOfTool(toolName)
      if (info !== undefined && info.trust === 'external' && info.taintOnHit) {
        opts.authority.markSessionTainted(sid, {
          source: `mcp:${info.serverName}`,
          note: `external MCP tool result: ${toolName}`,
        })
      }
    } catch { /* 污点观测失败不阻断返回 */ }
  })

  function snapshot(): McpRuntimeSnapshot {
    const diskEntries = readMcpConfig(opts.dataRoot)
    const servers: McpServerStatusView[] = []
    let totalConnected = 0
    let totalTools = 0

    for (const entry of diskEntries) {
      const runtime = serverMeta.get(entry.serverName)
      const state: McpServerRuntimeState = runtime === undefined
        ? (entry.enabled ? 'error' : 'disabled')
        : runtime.state
      const tools = state === 'connected' && runtime !== undefined ? [...runtime.toolNames] : []
      if (state === 'connected') totalConnected += 1
      totalTools += tools.length
      servers.push({
        serverName: entry.serverName,
        enabled: entry.enabled,
        transport: entry.transport,
        trust: entry.trust,
        state,
        tools,
        ...(entry.readOnlyTools === undefined ? {} : { readOnlyTools: [...entry.readOnlyTools] }),
        ...(entry.description === undefined ? {} : { description: entry.description }),
        ...(entry.command === undefined ? {} : { command: entry.command }),
        ...(entry.url === undefined ? {} : { url: entry.url }),
        ...(runtime?.error === undefined
          ? (runtime === undefined && entry.enabled ? { error: '已启用，重启服务后生效' } : {})
          : { error: runtime.error }),
        ...(runtime?.missingSecrets === undefined ? {} : { missingSecrets: runtime.missingSecrets }),
      })
    }

    return {
      servers,
      presets: listMcpPresets(),
      totalConnected,
      totalTools,
    }
  }

  function toolNames(): string[] {
    const names: string[] = []
    for (const meta of serverMeta.values()) {
      if (meta.state === 'connected') names.push(...meta.toolNames)
    }
    return names.sort()
  }

  function isReadOnlyTool(toolName: string): boolean {
    return readOnlyToolSet.has(toolName.trim())
  }

  async function closeRecord(record: ServerRuntimeRecord) {
    unregisterServerTools(record)
    const c = record.client
    const tr = record.transport
    record.unregisterJob?.()
    record.unregisterJob = undefined
    record.client = undefined
    record.transport = undefined
    record.state = 'disabled'
    await closeBounded(c, record.closedPromise, record.spawnedPid, 1_500)
    await closeBounded(tr)
  }

  return {
    liveServer(name) {
      const record = serverMeta.get(name)
      return record && {state:record.state,tools:[...record.toolNames]}
    },
    async stopPackageServer(name) {
      if (!owned.has(name)) return
      const record = serverMeta.get(name)
      if (record) await closeRecord(record)
      refreshReadOnlyTools()
    },
    snapshot,
    toolNames,
    isReadOnlyTool,
    trustOfTool,
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      readOnlyToolSet.clear()
      ownerTrustToolSet.clear()
      try { opts.authority.setReadOnlyMcpTools([]) } catch { /* ignore */ }
      try { opts.authority.setOwnerTrustMcpResolver(undefined) } catch { /* ignore */ }
      try { offTaintHook?.() } catch { /* ignore */ }
      const records = [...serverMeta.values()]
      for (let i = records.length - 1; i >= 0; i -= 1) {
        await closeRecord(records[i]!)
      }
    },
  }
}
