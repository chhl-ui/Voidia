/**
 * Windows OS-sandboxed MCP stdio transport backed by native `openRuntimeProcess`
 * (zero `@deepseek-ai/*`, zero `node:child_process`, zero `src/sandbox/*`).
 *
 * Three sandbox tiers (`McpSandboxLevel`):
 * - `strict` (default): Win32 AppContainer `read-only` (workspace read-only, zero network
 *   capabilities, physical OS denial on `VOIDIA_DATA_ROOT`, Job Object whole-tree kill).
 * - `workspace`: Win32 AppContainer `workspace-write` (workspace writable, physical OS denial
 *   on `VOIDIA_DATA_ROOT`, Job Object whole-tree kill).
 * - `host-bridge`: explicit owner opt-in (`local` + `danger-full-access`, still confined by
 *   Win32 Job Object `KILL_ON_JOB_CLOSE` + S2 whole-tree termination and whitelisted env).
 */
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { basename, delimiter, isAbsolute, join, resolve } from 'node:path'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import { isWithin, realpathBestEffort } from '../../authority/index.ts'
import type { ManagedProcess, Policy } from '../../platform/contracts.ts'
import { openRuntimeProcess } from '../../platform/win32/index.ts'
import type { McpSandboxLevel } from '../guards/mcp-registry.ts'

export interface SandboxedStdioTransportOptions {
  serverName: string
  command: string
  args: readonly string[]
  workspace: string
  protectedRoots: readonly string[]
  sandbox: McpSandboxLevel
  env: Record<string, string>
  onStderr?: (chunk: string) => void
}

const POLL_INTERVAL_MS = 5
const MAX_LINE_BYTES = 16 * 1024 * 1024

function resolveExecutablePath(command: string, envPath?: string): string {
  const trimmed = command.trim()
  if (trimmed === '') throw new Error('empty command')
  if (isAbsolute(trimmed)) {
    if (!existsSync(trimmed)) throw new Error(`command not found: ${trimmed}`)
    return trimmed
  }
  const searchPaths = (envPath || process.env.PATH || '').split(delimiter).filter(Boolean)
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : ['']
  const hasExt = /\.[a-z0-9]{1,8}$/i.test(trimmed)
  for (const dir of searchPaths) {
    if (hasExt) {
      const candidate = join(dir, trimmed)
      if (existsSync(candidate)) return candidate
    } else {
      for (const ext of exts) {
        const candidate = join(dir, trimmed + ext)
        if (existsSync(candidate)) return candidate
      }
      const exact = join(dir, trimmed)
      if (existsSync(exact)) return exact
    }
  }
  throw new Error(`command not found on PATH: ${trimmed}`)
}

function collectSafeReadOnlyScriptFiles(
  args: readonly string[],
  workspace: string,
  protectedRoots: readonly string[],
): string[] {
  const wsReal = realpathBestEffort(workspace)
  const protReals = protectedRoots.map(realpathBestEffort)
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of args) {
    if (typeof raw !== 'string' || raw.trim() === '' || raw.startsWith('-')) continue
    const candidate = isAbsolute(raw) ? resolve(raw) : resolve(workspace, raw)
    if (!existsSync(candidate)) continue
    let st
    try {
      st = lstatSync(candidate)
    } catch {
      continue
    }
    if (!st.isFile() || st.isSymbolicLink()) continue
    const real = realpathBestEffort(candidate)
    if (isWithin(real, wsReal)) continue
    if (protReals.some((p) => isWithin(real, p))) continue
    if (!seen.has(real)) {
      seen.add(real)
      out.push(real)
    }
  }
  return out
}

export class SandboxedStdioTransport implements Transport {
  readonly #opts: SandboxedStdioTransportOptions
  #proc?: ManagedProcess
  #pollTimer?: ReturnType<typeof setTimeout>
  #closed = false
  #closing?: Promise<void>
  #stdoutBuf = ''
  #sendChain: Promise<void> = Promise.resolve()

  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: JSONRPCMessage) => void
  sessionId?: string

  constructor(opts: SandboxedStdioTransportOptions) {
    this.#opts = opts
  }

  get pid(): number | null {
    return this.#proc?.pid ?? null
  }

  memberPids(): number[] {
    try {
      return this.#proc?.members() ?? []
    } catch {
      return []
    }
  }

  async start(): Promise<void> {
    if (this.#proc !== undefined) {
      throw new Error('SandboxedStdioTransport already started')
    }
    if (this.#closed) {
      throw new Error('SandboxedStdioTransport already closed')
    }
    const program = resolveExecutablePath(this.#opts.command, this.#opts.env.PATH)
    const wsReal = realpathSync.native(this.#opts.workspace)
    const sandbox = this.#opts.sandbox
    const readOnlyFiles = sandbox !== 'host-bridge'
      ? collectSafeReadOnlyScriptFiles(this.#opts.args, wsReal, this.#opts.protectedRoots)
      : []
    const normalizedArgs = this.#opts.args.map((arg) => {
      if (sandbox === 'host-bridge' || arg.startsWith('-')) return arg
      const candidate = isAbsolute(arg) ? resolve(arg) : resolve(wsReal, arg)
      if (!existsSync(candidate)) return arg
      try {
        const st = lstatSync(candidate)
        if (st.isFile() && !st.isSymbolicLink()) return realpathSync.native(candidate)
      } catch { /* keep original */ }
      return arg
    })
    const isNodeBinary = basename(program).toLowerCase() === 'node.exe'
    const finalArgs = sandbox !== 'host-bridge'
      && isNodeBinary
      && !normalizedArgs.includes('--preserve-symlinks-main')
      ? ['--preserve-symlinks-main', ...normalizedArgs]
      : normalizedArgs

    const policy: Policy = {
      backend: sandbox === 'host-bridge' ? 'local' : 'appcontainer',
      mode: sandbox === 'strict'
        ? 'read-only'
        : sandbox === 'workspace'
          ? 'workspace-write'
          : 'danger-full-access',
      workspace: wsReal,
      sessionId: `mcp-${this.#opts.serverName}`,
      identity: `voidia-mcp-${this.#opts.serverName}`,
      extraEnv: this.#opts.env,
      ...(sandbox !== 'host-bridge' ? { readOnlyFiles } : {}),
    }

    this.#proc = openRuntimeProcess(policy, program, finalArgs)
    this.#schedulePoll()
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const payload = Buffer.from(JSON.stringify(message) + '\n', 'utf8')
    const op = this.#sendChain.then(async () => {
      if (this.#closed || this.#proc === undefined) {
        throw new Error('SandboxedStdioTransport is not connected')
      }
      const proc = this.#proc
      const deadline = performance.now() + 10_000
      for (;;) {
        if (this.#closed) throw new Error('SandboxedStdioTransport closed')
        try {
          proc.write(payload)
          return
        } catch (err) {
          if (err instanceof Error && err.message === 'stdin unavailable' && performance.now() < deadline) {
            await new Promise((r) => setTimeout(r, 2))
            continue
          }
          throw err
        }
      }
    })
    this.#sendChain = op.catch(() => {})
    await op
  }

  async close(): Promise<void> {
    if (this.#closing !== undefined) return await this.#closing
    this.#closing = this.#doClose()
    return await this.#closing
  }

  async #doClose(): Promise<void> {
    const alreadyClosed = this.#closed
    this.#closed = true
    if (this.#pollTimer !== undefined) {
      clearTimeout(this.#pollTimer)
      this.#pollTimer = undefined
    }
    const proc = this.#proc
    this.#proc = undefined
    if (proc !== undefined) {
      try {
        await proc.stop()
      } catch { /* ignore */ }
    }
    if (!alreadyClosed) {
      try { this.onclose?.() } catch { /* ignore */ }
    }
  }

  #schedulePoll(): void {
    if (this.#closed || this.#proc === undefined) return
    this.#pollTimer = setTimeout(() => {
      this.#pollTimer = undefined
      this.#pump()
    }, POLL_INTERVAL_MS)
    this.#pollTimer.unref?.()
  }

  #pump(): void {
    if (this.#closed || this.#proc === undefined) return
    const proc = this.#proc
    try {
      // Drain all currently available stdout & stderr chunks without blocking
      for (let i = 0; i < 16; i += 1) {
        const out = proc.read('stdout')
        const err = proc.read('stderr')
        if (err.length > 0) {
          try { this.#opts.onStderr?.(err.toString('utf8')) } catch { /* ignore */ }
        }
        if (out.length > 0) {
          this.#stdoutBuf += out.toString('utf8')
          if (this.#stdoutBuf.length > MAX_LINE_BYTES) {
            throw new Error('MCP stdout line exceeded maximum buffer limit')
          }
          this.#flushLines()
        }
        if (out.length === 0 && err.length === 0) break
      }

      const code = proc.exitCode()
      if (code !== undefined) {
        // Final drain after process exit
        for (let i = 0; i < 16; i += 1) {
          const out = proc.read('stdout')
          const err = proc.read('stderr')
          if (err.length > 0) {
            try { this.#opts.onStderr?.(err.toString('utf8')) } catch { /* ignore */ }
          }
          if (out.length > 0) {
            this.#stdoutBuf += out.toString('utf8')
            this.#flushLines()
          }
          if (out.length === 0 && err.length === 0) break
        }
        void this.close()
        return
      }
    } catch (error) {
      const errObj = error instanceof Error ? error : new Error(String(error))
      try { this.onerror?.(errObj) } catch { /* ignore */ }
      void this.close()
      return
    }
    this.#schedulePoll()
  }

  #flushLines(): void {
    let idx: number
    while ((idx = this.#stdoutBuf.indexOf('\n')) >= 0) {
      const line = this.#stdoutBuf.slice(0, idx).replace(/\r$/, '').trim()
      this.#stdoutBuf = this.#stdoutBuf.slice(idx + 1)
      if (line === '') continue
      try {
        const msg = JSON.parse(line) as JSONRPCMessage
        this.onmessage?.(msg)
      } catch (err) {
        this.onerror?.(err instanceof Error ? err : new Error(`invalid MCP JSON-RPC line: ${line.slice(0, 120)}`))
      }
    }
  }
}
