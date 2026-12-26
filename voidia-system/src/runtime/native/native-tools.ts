/**
 * Native runtime built-in execution tools (zero DSH, zero child_process, zero src/sandbox/*).
 *
 * Input-domain discipline:
 * - File tools (`read` / `write` / `edit` / `glob` / `grep` / `working_directory`) normalize paths
 *   against the session cwd with `realpathBestEffort` and ALWAYS exclude all `protectedRoots`
 *   (including `dataRoot`), even if an upstream approval callback returned true. Outside-workspace
 *   access is strictly gated by the synchronous `Authority.guard` check executed before `execute()`.
 * - `read` / `write` / `edit` enforce per-session observed version locking (`FS_NOT_OBSERVED` /
 *   `FS_STALE_VERSION`) and atomic temp-file replacement via `src/execution/files.ts`.
 * - `glob` / `grep` execute `@vscode/ripgrep` via `src/execution/files.ts` inside a read-only
 *   `openRuntimeProcess` sandbox, removing the 2,000-file synchronous walk cap and filtering out
 *   any protected subpaths from returned matches.
 * - `pwsh` executes via Step 2 native L0/L1 (`openRuntimeProcess` + `shell()`), honoring session
 *   sandbox backend (`local` | `appcontainer`) and mode (`read-only` | `workspace-write` |
 *   `danger-full-access`), configurable timeout up to 300s, and registers active leases into `jobs`
 *   for S2 whole-tree termination.
 */
import { formatUnknownError } from '../../core/error-text.ts'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { isWithin, realpathBestEffort, resolveWorkspacePath } from '../../authority/index.ts'
import {
  atomicWriteFile,
  listFiles,
  observeFile,
  observeFileAsync,
  replaceFile,
  searchFiles,
} from '../../execution/files.ts'
import { addFileText, applyHunksToText, parseApplyPatch } from '../../execution/apply-patch.ts'
import { shell } from '../../execution/shell/pwsh7/index.ts'
import { openRuntimeProcess } from '../../platform/win32/index.ts'
import {
  DEFAULT_MAX_IMAGE_BYTES,
  formatImageAttachmentRef,
  inferImageMediaType,
  validateImageMagicBytes,
  type ImageAttachmentStore,
} from '../context/prompt-attachments.ts'
import { fetchPublicDocument } from '../tools/web-fetch.ts'
import { resultLimit } from '../tools/web-http.ts'
import type { WebSearchProvider } from '../tools/web-search-free.ts'
import { createZemaxReadonlyTool, readZemaxReadonlyConfig, ZEMAX_READONLY_CONFIG_FILE } from './zemax-readonly.ts'
import { createZemaxDesignTool, readZemaxDesignConfig, ZEMAX_DESIGN_CONFIG_FILE } from './zemax-design.ts'

export interface HostBridgeStatus {
  id: string
  title: string
  toolName: string
  state: 'active' | 'disabled' | 'unavailable'
  configFile: string
  allowRun?: boolean
  reason?: string
}

const DEFAULT_PWSH_TIMEOUT_MS = 60_000
const MAX_PWSH_TIMEOUT_MS = 300_000

export interface NativeToolExecContext {
  onWritten?: (path: string) => void
  sessionId: string
  cwd: string
  agent?: unknown
  callId?: string
  signal?: AbortSignal
}

export interface NativeToolDefinition {
  name: string
  description: string
  parameters?: Record<string, unknown>
  execute(args: Record<string, unknown>, ctx: NativeToolExecContext): Promise<string | { content: string; isError: boolean }> | string | { content: string; isError: boolean }
}

export interface NativeJobsRegistry {
  register(id: string, stop: () => Promise<void> | void): () => void
  list(): { id: string }[]
  kill(id: string, caller?: unknown, reason?: string): 'requested' | 'already-finished'
}

export interface NativeWebService {
  registerSearchProvider(provider: WebSearchProvider): () => void
  fetchReady(): Promise<boolean>
  searchReady(): Promise<boolean>
  search(query: string, maxResults?: number, signal?: AbortSignal): Promise<{ sources: Array<{ url: string; title?: string; snippet?: string }>; truncated: boolean }>
}

export interface NativeWorkingDirectoryService {
  get(session: unknown): string
  set(session: unknown, cwd: string): void
}

export interface BuiltinNativeToolsDeps {
  /** Used only to load owner-controlled feature config; never a model input. */
  dataRoot?: string
  workspace: string
  protectedRoots: () => readonly string[]
  sandboxBackend: 'local' | 'appcontainer'
  resolveSandboxMode: (sessionId: string) => 'read-only' | 'workspace-write' | 'danger-full-access'
  jobs: NativeJobsRegistry
  web: NativeWebService
  workingDirectory?: NativeWorkingDirectoryService
  attachments?: Pick<ImageAttachmentStore, 'saveImage'>
  pwshDefaultTimeoutMs?: number
  pwshMaxTimeoutMs?: number
  /** Owner-granted toolchain dirs appended to the pwsh sandbox PATH. */
  pwshToolchainPaths?: readonly string[]
  /** M3 复检：local-only 根命中时打锁；读写/扫描工具共用同一判定。 */
  isLocalOnlyPath?: (absPath: string) => boolean
  markSessionLocalOnly?: (sessionId: string, source: string) => void
  /** voidia.config.json tools.hostBridges：启用开关与 allowRun 覆层（重启生效）。 */
  hostBridgeConfig?: {
    zemaxReadonly?: { enabled?: boolean; legacyConfigFallback?: boolean }
    zemaxDesign?: { enabled?: boolean; legacyConfigFallback?: boolean; allowRun?: boolean }
  }
}

function resolveSafePath(
  rawPath: unknown,
  cwd: string,
  protectedRoots: readonly string[],
): string {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    throw new Error('path is required')
  }
  const abs = isAbsolute(rawPath) ? resolve(rawPath) : resolve(cwd, rawPath)
  const real = realpathBestEffort(abs)
  for (const prot of protectedRoots) {
    if (isWithin(real, realpathBestEffort(prot))) {
      throw new Error(`access to protected path is forbidden: ${rawPath}`)
    }
  }
  return abs
}

/** M3 复检：`read_image` / `glob` / `grep` 必须把路径域收敛到工作区（AGENTS 红线 2）。 */
function resolveWorkspaceToolPath(
  rawPath: unknown,
  cwd: string,
  workspace: string,
  protectedRoots: readonly string[],
): string {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    throw new Error('path is required')
  }
  // 先复用受保护路径判定，保留既有 `/protected/i` 错误语义（dataRoot 等优先于工作区越界）。
  const abs = resolveSafePath(rawPath, cwd, protectedRoots)
  return resolveWorkspacePath(abs, {
    workspace,
    protectedRoots,
    paramName: 'path',
    label: 'path',
  })
}

function isProtectedPath(absPath: string, protectedRoots: readonly string[]): boolean {
  const real = realpathBestEffort(absPath)
  for (const prot of protectedRoots) {
    if (isWithin(real, realpathBestEffort(prot))) return true
  }
  return false
}

function resolveEnvTimeout(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim()
  if (!raw) return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.floor(n)))
}

function parseGrepLinePath(line: string, fallbackFile: string, rootIsFile: boolean): string {
  if (rootIsFile) return fallbackFile
  // Windows absolute path starts with drive letter like C:\...:<line>:
  const winDrive = /^([A-Za-z]:\\[^:]+):(\d+):/.exec(line)
  if (winDrive) return winDrive[1]!
  const colon = line.indexOf(':')
  if (colon > 0) return line.slice(0, colon)
  return fallbackFile
}

export function createBuiltinNativeTools(deps: BuiltinNativeToolsDeps): {
  tools: NativeToolDefinition[]
  hostBridges: HostBridgeStatus[]
  clearSession: (sessionId: string) => Promise<void>
  stopShell: (sessionId: string) => Promise<void>
  dispose: () => Promise<void>
} {
  const shells = new Map<string, ReturnType<typeof shell>>()
  const observedBySession = new Map<string, Map<string, string>>()
  let jobSeq = 0

  const pwshMaxTimeoutMs = deps.pwshMaxTimeoutMs
    ?? resolveEnvTimeout('VOIDIA_PWSH_MAX_TIMEOUT_MS', MAX_PWSH_TIMEOUT_MS, 5_000, MAX_PWSH_TIMEOUT_MS)
  const pwshDefaultTimeoutMs = Math.min(
    pwshMaxTimeoutMs,
    deps.pwshDefaultTimeoutMs
      ?? resolveEnvTimeout('VOIDIA_PWSH_DEFAULT_TIMEOUT_MS', DEFAULT_PWSH_TIMEOUT_MS, 1_000, pwshMaxTimeoutMs),
  )
  const pwshPathAppend = [...new Set((deps.pwshToolchainPaths ?? [])
    .map((p) => p.trim())
    .filter((p) => p !== '' && isAbsolute(p) && !p.includes('\0') && !p.includes(';')))]

  function shellForSession(sessionId: string): ReturnType<typeof shell> {
    let s = shells.get(sessionId)
    if (!s) {
      s = shell(openRuntimeProcess)
      shells.set(sessionId, s)
    }
    return s
  }

  function recordObserved(sessionId: string, absPath: string, version: string): void {
    let map = observedBySession.get(sessionId)
    if (!map) {
      map = new Map<string, string>()
      observedBySession.set(sessionId, map)
    }
    map.set(realpathBestEffort(absPath), version)
  }

  function getObserved(sessionId: string, absPath: string): string | undefined {
    return observedBySession.get(sessionId)?.get(realpathBestEffort(absPath))
  }

  function forgetObserved(sessionId: string, absPath: string): void {
    observedBySession.get(sessionId)?.delete(realpathBestEffort(absPath))
  }

  function rgPolicyFor(sessionId: string, target: string): {
    backend: 'local' | 'appcontainer'
    mode: 'read-only'
    workspace: string
    sessionId: string
    identity: string
  } {
    const targetDir = statSync(target).isDirectory() ? target : dirname(target)
    const wsReal = realpathSync.native(deps.workspace)
    const targetReal = realpathSync.native(targetDir)
    const policyRoot = isWithin(targetReal, wsReal) ? wsReal : targetReal
    return {
      backend: deps.sandboxBackend,
      mode: 'read-only',
      workspace: policyRoot,
      sessionId,
      identity: `voidia-native-rg-${sessionId}`,
    }
  }

  const tools: NativeToolDefinition[] = [
    {
      name: 'read',
      description: 'Read a text file with optional line offset and limit.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string' },
          path: { type: 'string' },
          offset: { type: 'number' },
          limit: { type: 'number' },
        },
      },
      async execute(args, ctx) {
        const target = resolveSafePath(args.file_path ?? args.path, ctx.cwd, deps.protectedRoots())
        const { text, version } = await observeFileAsync(target, ctx.signal)
        recordObserved(ctx.sessionId, target, version)
        const lines = text.split(/\r?\n/)
        const start = typeof args.offset === 'number' && args.offset > 1 ? Math.floor(args.offset) - 1 : 0
        const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 400
        return lines
          .slice(start, start + limit)
          .map((line, i) => `${start + i + 1}: ${line}`)
          .join('\n')
      },
    },
    {
      name: 'read_image',
      description: 'Read a workspace image file (PNG/JPEG/WebP/GIF, max 20 MiB) and attach it for visual inspection.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string' },
          path: { type: 'string' },
        },
        required: ['file_path'],
      },
      async execute(args, ctx) {
        if (deps.attachments === undefined) {
          throw new Error('read_image unavailable: attachments service not configured')
        }
        const target = resolveWorkspaceToolPath(args.file_path ?? args.path, ctx.cwd, deps.workspace, deps.protectedRoots())
        const mediaType = inferImageMediaType(target)
        if (mediaType === undefined) {
          throw new Error(`read_image: unsupported image format (${basename(target)}); allowed: png, jpg, jpeg, webp, gif`)
        }
        const st = statSync(target)
        if (!st.isFile()) {
          throw new Error(`read_image: target is not a regular file: ${target}`)
        }
        if (st.size <= 0 || st.size > DEFAULT_MAX_IMAGE_BYTES) {
          throw new Error(`read_image: image size ${st.size} bytes out of range (1..${DEFAULT_MAX_IMAGE_BYTES})`)
        }
        const data = new Uint8Array(readFileSync(target))
        if (!validateImageMagicBytes(data, mediaType)) {
          throw new Error(`read_image: invalid or corrupt ${mediaType} header in ${basename(target)}`)
        }
        const saved = await deps.attachments.saveImage({
          data,
          mediaType,
          name: basename(target),
        })
        const dims = saved.width && saved.height ? `${saved.width}x${saved.height}` : 'unknown-size'
        return `Loaded image ${saved.name ?? basename(target)} (${saved.mediaType}, ${dims}, ${saved.bytes ?? data.byteLength} bytes).\n${formatImageAttachmentRef(saved)}`
      },
    },
    {
      name: 'write',
      description: 'Atomically write UTF-8 content to a file inside the authorized workspace. Existing files must be read first.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string' },
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['content'],
      },
      execute(args, ctx) {
        const target = resolveSafePath(args.file_path ?? args.path, ctx.cwd, deps.protectedRoots())
        if (typeof args.content !== 'string') throw new Error('content must be a string')
        mkdirSync(dirname(target), { recursive: true })
        if (existsSync(target)) {
          const expected = getObserved(ctx.sessionId, target)
          if (expected === undefined) {
            throw new Error(`FS_NOT_OBSERVED: cannot overwrite existing file without reading it first (${target})`)
          }
          const { version, bytes } = replaceFile(target, expected, args.content)
          recordObserved(ctx.sessionId, target, version)
          ctx.onWritten?.(target)
          return `wrote ${bytes} bytes to ${target}`
        }
        const { version, bytes } = atomicWriteFile(target, args.content)
        recordObserved(ctx.sessionId, target, version)
        ctx.onWritten?.(target)
        return `wrote ${bytes} bytes to ${target}`
      },
    },
    {
      name: 'edit',
      description: 'Atomically replace exact text inside a previously read file.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string' },
          path: { type: 'string' },
          old_string: { type: 'string' },
          new_string: { type: 'string' },
          replace_all: { type: 'boolean' },
        },
        required: ['old_string', 'new_string'],
      },
      execute(args, ctx) {
        const target = resolveSafePath(args.file_path ?? args.path, ctx.cwd, deps.protectedRoots())
        if (typeof args.old_string !== 'string' || typeof args.new_string !== 'string') {
          throw new Error('old_string and new_string must be strings')
        }
        const expected = getObserved(ctx.sessionId, target)
        if (expected === undefined) {
          throw new Error(`FS_NOT_OBSERVED: cannot edit file without reading it first (${target})`)
        }
        const { text: current, version: liveVersion } = observeFile(target)
        if (liveVersion !== expected) {
          throw new Error(`FS_STALE_VERSION: file changed on disk since last read (${target})`)
        }
        if (!current.includes(args.old_string)) {
          throw new Error(`old_string not found in ${target}`)
        }
        const updated = args.replace_all === true
          ? current.split(args.old_string).join(args.new_string)
          : current.replace(args.old_string, args.new_string)
        const { version } = replaceFile(target, expected, updated)
        recordObserved(ctx.sessionId, target, version)
        ctx.onWritten?.(target)
        return `updated ${target}`
      },
    },
    {
      name: 'apply_patch',
      description: 'Apply multiple file edits in one call using the *** Begin Patch format. Supports *** Add File:, *** Update File: with @@ context hunks, *** Move to:, and *** Delete File:. Existing files must be read first. Prefer this over several edit calls for multi-hunk changes.',
      parameters: {
        type: 'object',
        properties: {
          input: {
            type: 'string',
            description: 'Patch text starting with *** Begin Patch and ending with *** End Patch.',
          },
        },
        required: ['input'],
      },
      execute(args, ctx) {
        if (typeof args.input !== 'string') throw new Error('input must be a string')
        const ops = parseApplyPatch(args.input)
        const protectedRoots = deps.protectedRoots()
        const applied: string[] = []
        for (const op of ops) {
          const target = resolveSafePath(op.path, ctx.cwd, protectedRoots)
          if (op.kind === 'add') {
            if (existsSync(target)) throw new Error(`apply_patch: file already exists: ${target}`)
            mkdirSync(dirname(target), { recursive: true })
            const { version } = atomicWriteFile(target, addFileText(op.addLines))
            recordObserved(ctx.sessionId, target, version)
            ctx.onWritten?.(target)
            applied.push(`add ${target}`)
            continue
          }
          if (op.kind === 'delete') {
            const expected = getObserved(ctx.sessionId, target)
            if (expected === undefined) throw new Error(`FS_NOT_OBSERVED: cannot delete file without reading it first (${target})`)
            const { version } = observeFile(target)
            if (version !== expected) throw new Error(`FS_STALE_VERSION: file changed on disk since last read (${target})`)
            rmSync(target)
            forgetObserved(ctx.sessionId, target)
            applied.push(`delete ${target}`)
            continue
          }
          const expected = getObserved(ctx.sessionId, target)
          if (expected === undefined) throw new Error(`FS_NOT_OBSERVED: cannot patch file without reading it first (${target})`)
          const { text: current, version: liveVersion } = observeFile(target)
          if (liveVersion !== expected) throw new Error(`FS_STALE_VERSION: file changed on disk since last read (${target})`)
          const updated = applyHunksToText(current, op.hunks)
          const destination = op.moveTo === undefined ? undefined : resolveSafePath(op.moveTo, ctx.cwd, protectedRoots)
          if (destination !== undefined && destination !== target && existsSync(destination)) {
            throw new Error(`apply_patch: destination already exists: ${destination}`)
          }
          const { version } = replaceFile(target, expected, updated)
          if (destination !== undefined && destination !== target) {
            renameSync(target, destination)
            forgetObserved(ctx.sessionId, target)
            recordObserved(ctx.sessionId, destination, version)
            applied.push(`update+move ${target} -> ${destination}`)
          } else {
            recordObserved(ctx.sessionId, target, version)
            applied.push(`update ${target}`)
          }
          ctx.onWritten?.(destination ?? target)
        }
        return `applied ${applied.length} patch operation${applied.length === 1 ? '' : 's'}: ${applied.join('; ')}`
      },
    },
    {
      name: 'glob',
      description: 'Find files matching a glob pattern inside a directory using sandboxed ripgrep.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
          path: { type: 'string' },
        },
        required: ['pattern'],
      },
      async execute(args, ctx) {
        if (typeof args.pattern !== 'string' || args.pattern.trim() === '') {
          throw new Error('pattern is required')
        }
        const protectedRoots = deps.protectedRoots()
        const root = args.path !== undefined
          ? resolveWorkspaceToolPath(args.path, ctx.cwd, deps.workspace, protectedRoots)
          : resolveWorkspaceToolPath(ctx.cwd, ctx.cwd, deps.workspace, protectedRoots)
        const policy = rgPolicyFor(ctx.sessionId, root)
        const { files, truncated } = await listFiles(openRuntimeProcess, policy, root, {
          glob: args.pattern.trim(),
          signal: ctx.signal,
        })
        const matches: string[] = []
        let touchedLocalOnly = deps.isLocalOnlyPath?.(root) === true
        for (const f of files) {
          const abs = isAbsolute(f) ? f : resolve(policy.workspace, f)
          if (isProtectedPath(abs, protectedRoots)) continue
          if (deps.isLocalOnlyPath?.(abs) === true) touchedLocalOnly = true
          matches.push(relative(root, abs).replace(/\\/g, '/'))
        }
        matches.sort()
        if (touchedLocalOnly && ctx.sessionId !== '') {
          try { deps.markSessionLocalOnly?.(ctx.sessionId, `glob:${root}`) } catch { /* ignore */ }
        }
        if (matches.length === 0) return '(no matches)'
        return truncated ? `${matches.join('\n')}\n[truncated]` : matches.join('\n')
      },
    },
    {
      name: 'grep',
      description: 'Search text files by regular expression or fixed string using sandboxed ripgrep.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
          path: { type: 'string' },
          glob: { type: 'string' },
          fixed_strings: { type: 'boolean' },
          case_insensitive: { type: 'boolean' },
        },
        required: ['pattern'],
      },
      async execute(args, ctx) {
        if (typeof args.pattern !== 'string' || args.pattern.trim() === '') {
          throw new Error('pattern is required')
        }
        const protectedRoots = deps.protectedRoots()
        const root = args.path !== undefined
          ? resolveWorkspaceToolPath(args.path, ctx.cwd, deps.workspace, protectedRoots)
          : resolveWorkspaceToolPath(ctx.cwd, ctx.cwd, deps.workspace, protectedRoots)
        const rootIsFile = statSync(root).isFile()
        const policy = rgPolicyFor(ctx.sessionId, root)
        const { output, truncated } = await searchFiles(openRuntimeProcess, policy, root, {
          pattern: args.pattern,
          fixedStrings: args.fixed_strings === true,
          caseInsensitive: args.case_insensitive !== false,
          ...(typeof args.glob === 'string' && args.glob.trim() !== '' ? { glob: args.glob.trim() } : {}),
          signal: ctx.signal,
        })
        if (output.trim() === '') return '(no matches)'
        const filtered: string[] = []
        let touchedLocalOnly = deps.isLocalOnlyPath?.(root) === true
        for (const line of output.split(/\r?\n/)) {
          if (line === '') continue
          const rawPath = parseGrepLinePath(line, root, rootIsFile)
          const abs = isAbsolute(rawPath) ? rawPath : resolve(policy.workspace, rawPath)
          if (isProtectedPath(abs, protectedRoots)) continue
          if (deps.isLocalOnlyPath?.(abs) === true) touchedLocalOnly = true
          if (rootIsFile) {
            const rel = relative(ctx.cwd, root).replace(/\\/g, '/')
            filtered.push(`${rel}:${line}`)
          } else {
            const rel = relative(ctx.cwd, abs).replace(/\\/g, '/')
            const rest = line.slice(rawPath.length)
            filtered.push(`${rel}${rest}`)
          }
        }
        if (touchedLocalOnly && ctx.sessionId !== '') {
          try { deps.markSessionLocalOnly?.(ctx.sessionId, `grep:${root}`) } catch { /* ignore */ }
        }
        if (filtered.length === 0) return '(no matches)'
        return truncated ? `${filtered.join('\n')}\n[truncated]` : filtered.join('\n')
      },
    },
    {
      name: 'working_directory',
      description: 'Get or change the session working directory.',
      parameters: {
        type: 'object',
        properties: {
          cd: { type: 'string' },
          path: { type: 'string' },
        },
      },
      execute(args, ctx) {
        const rawNext = args.cd ?? args.path
        if (rawNext === undefined || rawNext === null || rawNext === '') {
          return deps.workingDirectory?.get({ id: ctx.sessionId }) ?? ctx.cwd
        }
        const target = resolveSafePath(rawNext, ctx.cwd, deps.protectedRoots())
        let st
        try {
          st = statSync(target)
        } catch {
          throw new Error(`working_directory: directory does not exist: ${rawNext}`)
        }
        if (!st.isDirectory()) {
          throw new Error(`working_directory: not a directory: ${rawNext}`)
        }
        const realTarget = realpathBestEffort(target)
        deps.workingDirectory?.set({ id: ctx.sessionId }, realTarget)
        return realTarget
      },
    },
    {
      name: 'pwsh',
      description: 'Execute a PowerShell 7 command inside the native Windows sandbox.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          timeoutMs: { type: 'number' },
        },
        required: ['command'],
      },
      async execute(args, ctx) {
        if (typeof args.command !== 'string' || args.command.trim() === '') {
          throw new Error('command is required')
        }
        const timeoutMs = typeof args.timeoutMs === 'number' && Number.isSafeInteger(args.timeoutMs)
          ? Math.min(pwshMaxTimeoutMs, Math.max(1000, args.timeoutMs))
          : pwshDefaultTimeoutMs
        const s = shellForSession(ctx.sessionId)
        const jobId = `native-pwsh-${++jobSeq}`
        const unregister = deps.jobs.register(jobId, () => s.stop())
        try {
          const policy = {
            backend: deps.sandboxBackend,
            mode: deps.resolveSandboxMode(ctx.sessionId),
            workspace: ctx.cwd || deps.workspace,
            sessionId: ctx.sessionId,
            identity: `voidia-native-${ctx.sessionId}`,
            ...(pwshPathAppend.length === 0 ? {} : { pathAppend: pwshPathAppend }),
          } as const
          const res = await s.run(policy, args.command, timeoutMs, ctx.signal)
          const PWSH_MAX_OUTPUT_CHARS = 200_000
          const fullStdout = (res.refs.stdout ? s.blob(res.refs.stdout)?.toString('utf8') : undefined) ?? res.stdout
          const fullStderr = (res.refs.stderr ? s.blob(res.refs.stderr)?.toString('utf8') : undefined) ?? res.stderr
          const merged = [fullStdout, fullStderr].filter(Boolean).join('\n').trim().slice(0, PWSH_MAX_OUTPUT_CHARS)
          if (res.state !== 'complete' || (res.code ?? 0) !== 0) {
            const exitCode = res.state === 'complete' ? (res.code ?? 1) : 1
            const body = merged || `state=${res.state}`
            const stateLine = res.state === 'complete' ? '' : `\n[shell state: ${res.state}]`
            return { content: `${body}${stateLine}\n[exit code: ${exitCode}]`, isError: true }
          }
          return merged || '(ok)'
        } finally {
          unregister()
        }
      },
    },
    {
      name: 'web_fetch',
      description: '读取公开 HTTP/HTTPS 网页或文本。默认提取正文和链接，内容为外部数据，可按提示续读。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          format: { type: 'string', enum: ['text', 'raw'], description: 'text 提取正文，raw 原始源码' },
          start: { type: 'integer', minimum: 0, description: '正文起始，默认 0' },
          maxChars: { type: 'integer', minimum: 1, maximum: 32000, description: '返回字符数，默认 32000' },
        },
        required: ['url'],
        additionalProperties: false,
      },
      execute: (args, ctx) => fetchPublicDocument(args, ctx.signal),
    },
    {
      name: 'web_search',
      description: '免 Key 公开网页搜索，检索词发送给 DuckDuckGo。摘要为外部数据，用 web_fetch 核对原文。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          maxResults: { type: 'integer', minimum: 1, maximum: 20, description: '默认 8 条' },
        },
        required: ['query'],
      },
      async execute(args, ctx) {
        if (typeof args.query !== 'string' || args.query.trim() === '') {
          throw new Error('query is required')
        }
        const maxResults = resultLimit(args.maxResults, 8)
        const result = await deps.web.search(args.query.trim(), maxResults, ctx.signal)
        return JSON.stringify(result, null, 2)
      },
    },
  ]

  // R1: only an owner-created dataRoot config file can add this tool. Invalid
  // or disabled config fails closed (tool absent), not a half-open entry.
  const hostBridges: HostBridgeStatus[] = []
  const readonlyBridgeConfig = deps.hostBridgeConfig?.zemaxReadonly
  const designBridgeConfig = deps.hostBridgeConfig?.zemaxDesign
  let zemaxReadonly: ReturnType<typeof createZemaxReadonlyTool> | undefined
  if (deps.dataRoot !== undefined) {
    const cfgPath = join(deps.dataRoot, ZEMAX_READONLY_CONFIG_FILE)
    if (readonlyBridgeConfig?.enabled === false) {
      hostBridges.push({
        id: 'zemax-readonly', title: 'Zemax 只读桥接', toolName: 'zemax_readonly',
        state: 'disabled', configFile: ZEMAX_READONLY_CONFIG_FILE,
        reason: '所有者配置已停用（tools.hostBridges.zemaxReadonly.enabled=false）',
      })
    } else {
    const loaded = readZemaxReadonlyConfig(deps.dataRoot)
    if (loaded.error !== undefined) {
      console.warn(`[voidia] zemax_readonly disabled (owner config invalid): ${loaded.error}`)
      hostBridges.push({
        id: 'zemax-readonly', title: 'Zemax 只读桥接', toolName: 'zemax_readonly',
        state: 'unavailable', configFile: ZEMAX_READONLY_CONFIG_FILE, reason: loaded.error,
      })
    } else if (loaded.config !== undefined) {
      try {
        zemaxReadonly = createZemaxReadonlyTool({
          dataRoot: deps.dataRoot,
          workspace: deps.workspace,
          protectedRoots: deps.protectedRoots,
          config: loaded.config,
        })
        tools.push(zemaxReadonly.tool)
        hostBridges.push({
          id: 'zemax-readonly', title: 'Zemax 只读桥接', toolName: 'zemax_readonly',
          state: 'active', configFile: ZEMAX_READONLY_CONFIG_FILE,
        })
      } catch (err) {
        const reason = formatUnknownError(err)
        console.warn(`[voidia] zemax_readonly disabled (config rejected): ${reason}`)
        hostBridges.push({
          id: 'zemax-readonly', title: 'Zemax 只读桥接', toolName: 'zemax_readonly',
          state: 'unavailable', configFile: ZEMAX_READONLY_CONFIG_FILE, reason,
        })
      }
    } else {
      hostBridges.push({
        id: 'zemax-readonly', title: 'Zemax 只读桥接', toolName: 'zemax_readonly',
        state: 'disabled', configFile: ZEMAX_READONLY_CONFIG_FILE,
        reason: existsSync(cfgPath) ? '配置文件已禁用' : `未配置 ${ZEMAX_READONLY_CONFIG_FILE}`,
      })
    }
    }
  }

  let zemaxDesign: ReturnType<typeof createZemaxDesignTool> | undefined
  if (deps.dataRoot !== undefined) {
    const cfgPath = join(deps.dataRoot, ZEMAX_DESIGN_CONFIG_FILE)
    if (designBridgeConfig?.enabled === false) {
      hostBridges.push({
        id: 'zemax-design', title: 'Zemax 光学设计', toolName: 'zemax_design',
        state: 'disabled', configFile: ZEMAX_DESIGN_CONFIG_FILE,
        reason: '所有者配置已停用（tools.hostBridges.zemaxDesign.enabled=false）',
      })
    } else {
    const loadedDesign = readZemaxDesignConfig(deps.dataRoot)
    if (loadedDesign.error !== undefined) {
      console.warn(`[voidia] zemax_design disabled (owner config invalid): ${loadedDesign.error}`)
      hostBridges.push({
        id: 'zemax-design', title: 'Zemax 光学设计', toolName: 'zemax_design',
        state: 'unavailable', configFile: ZEMAX_DESIGN_CONFIG_FILE, reason: loadedDesign.error,
      })
    } else if (loadedDesign.config !== undefined) {
      const effectiveAllowRun = designBridgeConfig?.allowRun ?? loadedDesign.config.allowRun
      try {
        zemaxDesign = createZemaxDesignTool({
          dataRoot: deps.dataRoot,
          workspace: deps.workspace,
          protectedRoots: deps.protectedRoots,
          config: { ...loadedDesign.config, allowRun: effectiveAllowRun },
        })
        tools.push(zemaxDesign.tool)
        hostBridges.push({
          id: 'zemax-design', title: 'Zemax 光学设计', toolName: 'zemax_design',
          state: 'active', configFile: ZEMAX_DESIGN_CONFIG_FILE, allowRun: effectiveAllowRun,
        })
      } catch (err) {
        const reason = formatUnknownError(err)
        console.warn(`[voidia] zemax_design disabled (config rejected): ${reason}`)
        hostBridges.push({
          id: 'zemax-design', title: 'Zemax 光学设计', toolName: 'zemax_design',
          state: 'unavailable', configFile: ZEMAX_DESIGN_CONFIG_FILE, reason,
        })
      }
    } else {
      hostBridges.push({
        id: 'zemax-design', title: 'Zemax 光学设计', toolName: 'zemax_design',
        state: 'disabled', configFile: ZEMAX_DESIGN_CONFIG_FILE,
        reason: existsSync(cfgPath) ? '配置文件已禁用' : `未配置 ${ZEMAX_DESIGN_CONFIG_FILE}`,
      })
    }
    }
  }

  return {
    tools,
    hostBridges,
    async clearSession(sessionId: string) {
      observedBySession.delete(sessionId)
      if (zemaxReadonly !== undefined) {
        await zemaxReadonly.clearSession(sessionId).catch((err) => {
          console.warn(`[voidia] zemax_readonly clearSession failed (${sessionId}): ${formatUnknownError(err)}`)
        })
      }
      if (zemaxDesign !== undefined) {
        await zemaxDesign.clearSession(sessionId).catch((err) => {
          console.warn(`[voidia] zemax_design clearSession failed (${sessionId}): ${formatUnknownError(err)}`)
        })
      }
      const s = shells.get(sessionId)
      if (s !== undefined) {
        shells.delete(sessionId)
        try { await s.stop() } catch { /* ignore */ }
      }
    },
    async stopShell(sessionId: string) {
      const s = shells.get(sessionId)
      if (s !== undefined) {
        try { await s.stop() } catch { /* ignore */ }
      }
    },
    async dispose() {
      if (zemaxReadonly !== undefined) {
        await zemaxReadonly.dispose().catch((err) => {
          console.warn(`[voidia] zemax_readonly dispose failed: ${formatUnknownError(err)}`)
        })
      }
      if (zemaxDesign !== undefined) {
        await zemaxDesign.dispose().catch((err) => {
          console.warn(`[voidia] zemax_design dispose failed: ${formatUnknownError(err)}`)
        })
      }
      observedBySession.clear()
      for (const s of shells.values()) {
        try { await s.stop() } catch { /* ignore */ }
      }
      shells.clear()
    },
  }
}
