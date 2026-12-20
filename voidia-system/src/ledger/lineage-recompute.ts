/**
 * M5-3 · 隔离分支一键重算与新/旧数值 diff。
 *
 * 隔离方式：把 workspace 复制到 `<workspaceRoot>/.voidia-lineage/<branchId>/`（跳过
 * `.voidia-lineage` / `.voidia-subtask` / `.git`），在副本 cwd 下执行 owner 给出的命令。
 * 命令里的 workspaceRoot 绝对路径会改写到副本，避免误写主工作区。默认保留副本分支，
 * 便于查看差异；主工作区旧产物绝不覆盖。这是 owner/CLI 能力，绝不注册给模型。
 *
 * 执行全程异步：复制与子进程都不阻塞调用方事件循环；命令执行走可注入的
 * `IsolatedCommandRunner` 端口（owner-v2 服务端注入沙箱执行器，CLI/测试用默认异步子进程）。
 * 保留的分支超过上限时按 mtime 清理最旧的分支目录（只删带分支标记的目录）。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, statSync, type Dirent } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import { sha256hex } from '../chain/index.ts'
import type { ResearchLineageDag } from './lineage.ts'

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export type NumericDiffKind = 'changed' | 'added' | 'removed'

export interface NumericDiff {
  path: string
  kind: NumericDiffKind
  oldValue: number | null
  newValue: number | null
  delta: number | null
  relativeDelta: number | null
}

export const DEFAULT_LINEAGE_TIMEOUT_MS = 120_000
export const DEFAULT_LINEAGE_BRANCH_RETENTION = 5
/** 分支目录标记文件：清理只认带此标记的目录，避免误删自定义 branchRoot 下的其它目录。 */
export const LINEAGE_BRANCH_MARKER = '.voidia-lineage-branch.json'

export interface IsolatedCommandOptions {
  command: string
  cwd: string
  timeoutMs: number
  env: Readonly<Record<string, string | undefined>>
}

export interface IsolatedCommandResult {
  exitCode: number | null
  timedOut: boolean
  stdout: string
  stderr: string
  error: string | null
}

/** 隔离副本里的命令执行端口；运行时实现可把它接到 OS 沙箱里。 */
export type IsolatedCommandRunner = (options: IsolatedCommandOptions) => Promise<IsolatedCommandResult>

export interface RecomputeLineageArtifactOptions {
  workspaceRoot: string
  dag: ResearchLineageDag
  /** artifact sha256 或账本里的 artifactPath。 */
  target: string
  /** owner 给出的重算命令（在隔离副本 cwd 下执行；不接受模型工具直传）。 */
  command: string
  timeoutMs?: number
  env?: Readonly<Record<string, string>>
  /** 默认 true：保留隔离分支；显式 false 才清理。 */
  keepIsolated?: boolean
  /** 默认 <workspaceRoot>/.voidia-lineage；可指向工作区外的独立目录。 */
  branchRoot?: string
  /** 可注入固定分支 ID（测试/批处理）；默认带时间戳 + 随机后缀。 */
  branchId?: string
  /** 保留的隔离分支总数上限（含本次）；默认 5，最小 1。 */
  keepBranches?: number
  /** 可注入命令执行器（沙箱）；缺省用异步子进程。 */
  runCommand?: IsolatedCommandRunner
}

export interface LineageRecomputeResult {
  ok: boolean
  branchId: string
  isolatedDir: string
  kept: boolean
  targetPath: string
  relativeTargetPath: string
  recordedSha256: string
  oldSha256: string
  newSha256: string | null
  changed: boolean
  exitCode: number | null
  timedOut: boolean
  durationMs: number
  numericDiffs: NumericDiff[]
  stdoutTail: string
  stderrTail: string
  mainWorkspaceUnchanged: boolean
  error: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function childPath(base: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `${base}.${key}` : `${base}[${JSON.stringify(key)}]`
}

/**
 * 对两份 JSON 值做确定性数值 diff（路径用 `$` 根 + 点/下标）。
 * 非数值变化不进入 numericDiffs（哈希是否会变由调用方用 changed 判断）。
 */
export function diffNumericJson(before: unknown, after: unknown): NumericDiff[] {
  const out: NumericDiff[] = []
  const pushChanged = (path: string, oldValue: number, newValue: number): void => {
    const delta = newValue - oldValue
    out.push({
      path, kind: 'changed', oldValue, newValue, delta,
      relativeDelta: oldValue === 0 ? null : delta / Math.abs(oldValue),
    })
  }
  const pushAdded = (path: string, value: number): void => {
    out.push({ path, kind: 'added', oldValue: null, newValue: value, delta: null, relativeDelta: null })
  }
  const pushRemoved = (path: string, value: number): void => {
    out.push({ path, kind: 'removed', oldValue: value, newValue: null, delta: null, relativeDelta: null })
  }
  const walk = (a: unknown, b: unknown, path: string): void => {
    if (typeof a === 'number' && Number.isFinite(a) && typeof b === 'number' && Number.isFinite(b)) {
      if (a !== b) pushChanged(path, a, b)
      return
    }
    if (Array.isArray(a) && Array.isArray(b)) {
      const n = Math.max(a.length, b.length)
      for (let i = 0; i < n; i++) {
        const next = `${path}[${i}]`
        const hasA = i < a.length
        const hasB = i < b.length
        if (hasA && hasB) walk(a[i], b[i], next)
        else if (hasA && typeof a[i] === 'number' && Number.isFinite(a[i])) pushRemoved(next, a[i])
        else if (hasB && typeof b[i] === 'number' && Number.isFinite(b[i])) pushAdded(next, b[i])
      }
      return
    }
    if (isRecord(a) && isRecord(b)) {
      const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()
      for (const key of keys) {
        const hasA = Object.prototype.hasOwnProperty.call(a, key)
        const hasB = Object.prototype.hasOwnProperty.call(b, key)
        const next = childPath(path, key)
        if (hasA && hasB) walk(a[key], b[key], next)
        else if (hasA && typeof a[key] === 'number' && Number.isFinite(a[key])) pushRemoved(next, a[key])
        else if (hasB && typeof b[key] === 'number' && Number.isFinite(b[key])) pushAdded(next, b[key])
      }
      return
    }
    if (typeof a === 'number' && Number.isFinite(a)) pushRemoved(path, a)
    else if (typeof b === 'number' && Number.isFinite(b)) pushAdded(path, b)
  }
  walk(before, after, '$')
  out.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0))
  return out
}

function tail(text: string | undefined, max = 4000): string {
  const s = text ?? ''
  return s.length > max ? s.slice(-max) : s
}

function insideWorkspace(workspaceRoot: string, abs: string): boolean {
  const rel = relative(workspaceRoot, abs)
  return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel)
}

function chooseTargetPath(workspaceRoot: string, dag: ResearchLineageDag, target: string): { abs: string; nodeSha: string } {
  const node = dag.nodeBySha(target) ?? dag.nodeByPath(target)
  if (node === undefined) throw new Error(`lineage recompute: target not found in DAG: ${target}`)
  for (const p of node.paths) {
    const abs = isAbsolute(p) ? resolve(p) : resolve(workspaceRoot, p)
    if (!insideWorkspace(workspaceRoot, abs)) continue
    if (existsSync(abs) && statSync(abs).isFile()) return { abs, nodeSha: node.sha256 }
  }
  throw new Error(`lineage recompute: no existing target artifact inside workspace: ${target}`)
}

function rewritePaths(command: string, workspaceRoot: string, isolatedDir: string): string {
  let out = command
  const isoVariants = [...new Set([
    isolatedDir,
    isolatedDir.replace(/\\/g, '/'),
    isolatedDir.replace(/\//g, '\\'),
  ])].filter((v) => v !== '').sort((a, b) => b.length - a.length)
  const wsVariants = [...new Set([
    workspaceRoot,
    workspaceRoot.replace(/\\/g, '/'),
    workspaceRoot.replace(/\//g, '\\'),
  ])].filter((v) => v !== '').sort((a, b) => b.length - a.length)

  // Temporarily shield segments already pointing inside isolatedDir so replacing
  // workspaceRoot (a prefix of isolatedDir) cannot double-rewrite them.
  const placeholders: Array<[string, string]> = []
  let tokenIdx = 0
  for (const iso of isoVariants) {
    if (!out.includes(iso)) continue
    let token = `\u0000VOIDIA_ISO_${tokenIdx++}\u0000`
    while (out.includes(token)) token = `\u0000VOIDIA_ISO_${tokenIdx++}\u0000`
    out = out.split(iso).join(token)
    placeholders.push([token, iso])
  }
  for (const ws of wsVariants) {
    out = out.split(ws).join(isolatedDir)
  }
  for (const [token, iso] of placeholders) {
    out = out.split(token).join(iso)
  }
  return out
}

/** 默认执行器：异步子进程（shell 语义与旧 spawnSync 一致），超时杀进程树，不阻塞事件循环。 */
function runCommandWithProcess(options: IsolatedCommandOptions): Promise<IsolatedCommandResult> {
  return new Promise((resolvePromise) => {
    let settled = false
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let spawnError: Error | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let hardTimer: ReturnType<typeof setTimeout> | undefined

    const finish = (exitCode: number | null): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      if (hardTimer !== undefined) clearTimeout(hardTimer)
      resolvePromise({
        exitCode: timedOut ? null : exitCode,
        timedOut,
        stdout,
        stderr,
        error: spawnError !== undefined ? spawnError.message : null,
      })
    }

    let child: ChildProcess
    try {
      child = spawn(options.command, {
        cwd: options.cwd,
        shell: true,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: options.env as NodeJS.ProcessEnv,
      })
    } catch (err) {
      resolvePromise({
        exitCode: null,
        timedOut: false,
        stdout: '',
        stderr: '',
        error: errorText(err),
      })
      return
    }

    const keepTail = (current: string, chunk: string): string => {
      const next = current + chunk
      return next.length > 256 * 1024 ? next.slice(-256 * 1024) : next
    }
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => { stdout = keepTail(stdout, chunk) })
    child.stderr?.on('data', (chunk: string) => { stderr = keepTail(stderr, chunk) })
    child.on('error', (err) => { spawnError = err; finish(null) })
    child.on('close', (code) => { finish(typeof code === 'number' ? code : null) })

    timer = setTimeout(() => {
      timedOut = true
      const pid = child.pid
      if (pid !== undefined) {
        if (process.platform === 'win32') {
          try {
            spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
          } catch {
            try { child.kill() } catch { /* ignore */ }
          }
        } else {
          try { child.kill('SIGKILL') } catch { /* ignore */ }
        }
      }
      // 进程树杀不掉时也要释放调用方，避免 RPC 永久挂起。
      hardTimer = setTimeout(() => finish(null), 5_000)
    }, Math.max(1, options.timeoutMs))
  })
}

const STRIPPED_ENV_KEYS = new Set([
  'DEEPSEEK_API_KEY',
  'VOIDIA_BACKUP_PASSPHRASE',
  'VOIDIA_CONTROL_AUTH',
  'VOIDIA_CONTROL_TOKEN',
  'VOIDIA_CONTROL_PIPE',
])

function buildCommandEnv(extra: Readonly<Record<string, string>> | undefined): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, ...(extra ?? {}) }
  for (const key of Object.keys(env)) {
    if (STRIPPED_ENV_KEYS.has(key.toUpperCase())) delete env[key]
  }
  return env
}

/**
 * 只清理 branchRoot 下带分支标记、且不是 `keepBranchId` 的目录，按 mtime 保留最新 `limit - 1` 个。
 * 返回被删除的分支目录名；任何错误都吞掉（清理失败不能影响重算结果）。
 */
export async function pruneLineageBranches(
  branchRoot: string,
  keepBranchId: string | null,
  limit: number,
): Promise<string[]> {
  if (!Number.isInteger(limit) || limit < 1) return []
  let entries: Dirent[]
  try {
    entries = await readdir(branchRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const keepCurrent = keepBranchId !== null && entries.some((e) => e.isDirectory() && e.name === keepBranchId)
  const budget = Math.max(0, limit - (keepCurrent ? 1 : 0))
  const others: Array<{ name: string; mtimeMs: number }> = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === keepBranchId) continue
    const dir = join(branchRoot, entry.name)
    if (!existsSync(join(dir, LINEAGE_BRANCH_MARKER))) continue
    try {
      const info = await stat(dir)
      if (info.isDirectory()) others.push({ name: entry.name, mtimeMs: info.mtimeMs })
    } catch { /* ignore */ }
  }
  others.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? 1 : -1))
  const removed: string[] = []
  for (const victim of others.slice(budget)) {
    try {
      await rm(join(branchRoot, victim.name), { recursive: true, force: true })
      removed.push(victim.name)
    } catch { /* ignore */ }
  }
  return removed
}

/** 在隔离副本分支里执行 owner 给出的重算命令，并返回旧/新数值 diff。 */
export async function recomputeLineageArtifactIsolated(options: RecomputeLineageArtifactOptions): Promise<LineageRecomputeResult> {
  const started = Date.now()
  const workspaceRoot = resolve(options.workspaceRoot)
  if (!existsSync(workspaceRoot) || !statSync(workspaceRoot).isDirectory()) {
    throw new Error(`lineage recompute: workspaceRoot is not a directory: ${workspaceRoot}`)
  }
  const chosen = chooseTargetPath(workspaceRoot, options.dag, options.target)
  const targetPath = chosen.abs
  const relTarget = relative(workspaceRoot, targetPath)
  const relPosix = relTarget.split(sep).join('/')
  const oldBuf = await readFile(targetPath)
  const oldSha = sha256hex(oldBuf)
  const timeoutMs = options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Math.floor(options.timeoutMs)
    : DEFAULT_LINEAGE_TIMEOUT_MS
  const keep = options.keepIsolated !== false
  const retention = options.keepBranches !== undefined && Number.isInteger(options.keepBranches) && options.keepBranches >= 1
    ? options.keepBranches
    : DEFAULT_LINEAGE_BRANCH_RETENTION
  const branchRoot = resolve(options.branchRoot ?? join(workspaceRoot, '.voidia-lineage'))
  const branchId = options.branchId ?? `recompute-${Date.now()}-${randomBytes(3).toString('hex')}`
  if (!/^[A-Za-z0-9._-]+$/.test(branchId)) throw new Error('lineage recompute: invalid branchId')
  const isolatedDir = join(branchRoot, branchId)
  if (existsSync(isolatedDir)) throw new Error(`lineage recompute: branch already exists: ${isolatedDir}`)
  await mkdir(branchRoot, { recursive: true })

  const skipTop = new Set(['.voidia-lineage', '.voidia-subtask', '.git'])
  // cp 拒绝把目录复制进自己的子目录：先复制到临时 staging（工作区外），再移入分支目录。
  const stagingDir = await mkdtemp(join(tmpdir(), 'voidia-lineage-stage-'))
  try {
    await cp(workspaceRoot, stagingDir, {
      recursive: true,
      filter: (source) => {
        const abs = resolve(source)
        if (abs === workspaceRoot) return true
        if (!insideWorkspace(workspaceRoot, abs)) return true
        const rel = relative(workspaceRoot, abs)
        if (skipTop.has(rel.split(sep)[0] ?? '')) return false
        const relToBranch = relative(branchRoot, abs)
        if (relToBranch === '' || (!relToBranch.startsWith('..') && !isAbsolute(relToBranch))) return false
        return true
      },
    })
    try {
      await rename(stagingDir, isolatedDir)
    } catch {
      await cp(stagingDir, isolatedDir, { recursive: true })
      await rm(stagingDir, { recursive: true, force: true })
    }
    try {
      await writeFile(
        join(isolatedDir, LINEAGE_BRANCH_MARKER),
        JSON.stringify({ version: 1, branchId, createdAtMs: Date.now() }),
        'utf8',
      )
    } catch { /* 标记写不进去只影响后续自动清理，不影响本次重算 */ }
  } catch (err) {
    try { await rm(stagingDir, { recursive: true, force: true }) } catch { /* ignore */ }
    try { await rm(isolatedDir, { recursive: true, force: true }) } catch { /* ignore */ }
    throw err
  }

  const command = rewritePaths(options.command, workspaceRoot, isolatedDir)
  const env = buildCommandEnv(options.env)
  const runner = options.runCommand ?? runCommandWithProcess
  let run: IsolatedCommandResult
  try {
    run = await runner({ command, cwd: isolatedDir, timeoutMs, env })
  } catch (err) {
    run = {
      exitCode: null,
      timedOut: false,
      stdout: '',
      stderr: '',
      error: errorText(err),
    }
  }
  const { exitCode, timedOut } = run
  const afterMain = await readFile(targetPath)
  const mainWorkspaceUnchanged = sha256hex(afterMain) === oldSha

  let newSha: string | null = null
  let numericDiffs: NumericDiff[] = []
  let error: string | null = null
  const newAbs = join(isolatedDir, relTarget)
  if (exitCode === 0 && !timedOut) {
    let newIsFile = false
    try { newIsFile = (await stat(newAbs)).isFile() } catch { /* missing */ }
    if (newIsFile) {
      const newBuf = await readFile(newAbs)
      newSha = sha256hex(newBuf)
      try {
        const beforeJson: unknown = JSON.parse(oldBuf.toString('utf8'))
        const afterJson: unknown = JSON.parse(newBuf.toString('utf8'))
        numericDiffs = diffNumericJson(beforeJson, afterJson)
      } catch { /* 非 JSON 产物：只看哈希变化，不编造数值 diff */ }
    } else {
      error = `new artifact missing: ${relPosix}`
    }
  } else if (timedOut) {
    error = `command timed out after ${timeoutMs}ms`
  } else if (run.error !== null) {
    error = run.error
  } else {
    error = `command exited with code ${String(exitCode)}`
  }
  if (!mainWorkspaceUnchanged) error = 'main workspace target changed during isolated recompute'
  const ok = exitCode === 0 && !timedOut && newSha !== null && mainWorkspaceUnchanged
  const changed = newSha !== null && newSha !== oldSha
  let kept = false
  if (keep) kept = true
  else {
    try { await rm(isolatedDir, { recursive: true, force: true }) } catch { kept = existsSync(isolatedDir) }
  }
  if (kept) await pruneLineageBranches(branchRoot, branchId, retention)
  return {
    ok,
    branchId,
    isolatedDir,
    kept,
    targetPath,
    relativeTargetPath: relPosix,
    recordedSha256: chosen.nodeSha,
    oldSha256: oldSha,
    newSha256: newSha,
    changed,
    exitCode,
    timedOut,
    durationMs: Date.now() - started,
    numericDiffs,
    stdoutTail: tail(run.stdout),
    stderrTail: tail(run.stderr),
    mainWorkspaceUnchanged,
    error,
  }
}
