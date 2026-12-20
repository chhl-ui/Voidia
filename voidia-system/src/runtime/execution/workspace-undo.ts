/**
 * M3-3 · 全局工作区「后悔药」（Snapshot & Undo）：
 *
 * 借鉴 opencode 独立 Shadow Git Tree 与 DBOS rewindableStatus 原则，
 * 构建双引擎、零污染用户 `.git`、不可逆动作物理拦截的工作区撤销系统：
 *
 * 1. **双引擎存储（落 `<dataRoot>/workspace-snapshots/<wsHash>/`，受 K2a `protectedRoots` 保护）**：
 *    - `write` / `edit` / `promote`：已知精确路径时走毫秒级单文件 `file-cas`（`partial-paths`），零全盘扫描开销；
 *    - `pwsh`（可写档位）/ 手动锚点 / `pre-undo` 保护快照：若工作区含 `.git` 且本机 `git` 可用，
 *      走独立 `shadow.git`（`GIT_DIR` + `GIT_WORK_TREE` + 临时 `GIT_INDEX_FILE` + `write-tree`，
 *      严禁触碰工作区 `.git`/stash/index）；非 Git 工作区透明降级至全树 `file-cas`；
 *    - 始终排除 `.git/`、`.voidia-subtask/`、`node_modules/`、`.voidia-cache/`；
 *    - **修复（M3 复检）**：不再按 2,000 文件截断受控清单；`> 5 MiB` 单文件在 `file-cas`
 *      中记为 `omitted: 'size'`（保留其“存在”事实、不参与内容还原，但**绝不在回退时删除**），
 *      并在结果里如实报告不可还原项，避免旧实现“当前清单前移后把未入快照文件当新增删除”的数据丢失。
 * 2. **级联多步回退**：回退到锚点 `target` 时，按倒序回放 `[最新快照 .. target]`，
 *    既支持全树快照一步还原，也支持多个 `partial-paths` 快照级联无残留撤销新建/修改。
 * 3. **硬安全门禁（fail-closed）**：
 *    - 仅 `owner` 可执行（零模型暴露，45 工具契约零变动）；
 *    - 存在活跃写作业时拒绝回滚（DBOS `rewindableStatus`）；
 *    - 目标锚点之后（含该步骤）只要存在任意已提交的外部不可逆动作（`net:` / 非只读 `mcp__*` / 外部设备写入），
 *      **物理拒绝静默回滚**，磁盘零改动并返回完整不可撤清单；
 *    - 所有写入/删除路径均经 `resolveWorkspacePath` 且排除 `protectedRoots`/`.git`/`.voidia-subtask`；
 *    - 真正改动工作区前自动拍一张 `pre-undo` 全工作区保护快照防误撤；
 *    - 回退成功后追加 K1 `workspace.undo-performed` 与 K4 `undo.performed` 双只追加哈希链（绝不篡改历史链）。
 */
import { formatUnknownError } from '../../core/error-text.ts'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { computeWorkspaceFingerprint } from './workspace-fingerprint.ts'
import { isComputerObservation } from '../tools/computer-use.ts'
import { cap, isWithin, realpathBestEffort, resolveWorkspacePath, type Authority } from '../../authority/index.ts'
import type {
  IrreversibleActionRecord,
  Ledger,
  TaskId,
  WorkspaceSnapshotBackend,
  WorkspaceSnapshotKind,
  WorkspaceSnapshotRecord,
  WorkspaceUndoRecord,
} from '../../ledger/index.ts'

const SNAPSHOT_MAX_FILE_BYTES = 5 * 1024 * 1024

const EXCLUDED_DIR_NAMES = new Set([
  '.git',
  '.voidia-subtask',
  'node_modules',
  '.voidia-cache',
  '.voidia-lineage',
])

const SHADOW_GIT_EXCLUDE_CONTENT = [
  '.git/',
  '.voidia-subtask/',
  'node_modules/',
  '.voidia-cache/',
  '.voidia-lineage/',
  '',
].join('\n')

interface CasFileEntry {
  relPath: string
  existed: boolean
  sha256?: string
  /** `> 5 MiB` 等不落 blob 的既有文件：记录存在性用于删除保护，但不参与内容还原。 */
  omitted?: 'size'
}

interface SnapshotManifest {
  snapshotId: string
  mode: 'partial-paths' | 'full-workspace'
  backend: WorkspaceSnapshotBackend
  workspaceHash: string
  createdAt: number
  workspaceFingerprint?: string
  treeHash?: string
  files?: CasFileEntry[]
}

export interface WorkspaceUndoServiceDeps {
  workspace: string
  dataRoot: string
  ledger: Ledger
  authority: Pick<Authority, 'auditLog' | 'protectedRootPaths'> & {
    isReadOnlyMcpTool?: (toolName: string) => boolean
  }
  /** 活跃写作业判定（DBOS rewindableStatus 原则）：返回 true 时拒绝回滚。 */
  hasActiveWorkspaceMutation?: (taskId: TaskId) => boolean
  /** 仅测试用：强制指定快照后端。 */
  forceBackend?: WorkspaceSnapshotBackend
}

export interface CapturePreStepInput {
  taskId: TaskId
  stepNo: number
  toolName: string
  args?: unknown
  sandboxMode?: string
}

export interface CapturePromoteSnapshotInput {
  taskId: TaskId
  destAbs: string
  runId: string
  branchId: string
}

export interface PerformUndoInput {
  taskId: TaskId
  stepNo?: number
  snapshotId?: string
  reason?: string
}

export interface PerformUndoResult {
  ok: boolean
  code?: 'NOT_FOUND' | 'ACTIVE_WORK_RUNNING' | 'IRREVERSIBLE_BLOCKED' | 'SNAPSHOT_MISSING' | 'RESTORE_FAILED'
  blockedByIrreversible?: boolean
  irreversibleActions?: IrreversibleActionRecord[]
  targetSnapshot?: WorkspaceSnapshotRecord
  preUndoSnapshotId?: string
  undoRecord?: WorkspaceUndoRecord
  restoredCount?: number
  deletedCount?: number
  omittedCount?: number
  message: string
}

export interface IrreversibleToolDetection {
  irreversible: boolean
  actionSummary: string
  capabilities: string[]
}

export interface RestoreSnapshotToDirResult {
  ok: boolean
  restoredFiles?: number
  deletedFiles?: number
  omittedLargeFiles?: number
  error?: string
}

export interface WorkspaceUndoService {
  readonly workspaceHash: string
  readonly snapshotRoot: string
  capturePreStepSnapshot(input: CapturePreStepInput): WorkspaceSnapshotRecord | undefined
  capturePromoteSnapshot(input: CapturePromoteSnapshotInput): WorkspaceSnapshotRecord
  captureManualSnapshot(taskId: TaskId, label?: string): WorkspaceSnapshotRecord
  listSnapshots(taskId: TaskId): WorkspaceSnapshotRecord[]
  listIrreversibleActions(taskId: TaskId): IrreversibleActionRecord[]
  listUndos(taskId: TaskId): WorkspaceUndoRecord[]
  detectIrreversibleTool(toolName: string, args: unknown): IrreversibleToolDetection | undefined
  getSnapshotFingerprint(snapshotId: string): string | null
  restoreSnapshotToDir(snapshotId: string, targetDir: string): RestoreSnapshotToDirResult
  performUndo(
    actor: { kind: string; sessionId?: string },
    input: PerformUndoInput,
  ): PerformUndoResult
}

function sha256Buf(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

function toPosixRel(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '')
}

function isExcludedRelPath(relPath: string): boolean {
  const norm = toPosixRel(relPath)
  if (norm === '' || norm === '.' || norm.startsWith('../')) return true
  const parts = norm.split('/')
  return parts.some((seg) => EXCLUDED_DIR_NAMES.has(seg))
}

function runShadowGit(
  shadowGitDir: string,
  wsReal: string,
  args: readonly string[],
  opts?: { indexFile?: string; input?: Buffer | string; timeoutMs?: number; omitWorkTree?: boolean },
): { code: number; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_DIR: shadowGitDir,
    GIT_TERMINAL_PROMPT: '0',
    ...(opts?.omitWorkTree === true ? {} : { GIT_WORK_TREE: wsReal }),
    ...(opts?.indexFile === undefined ? {} : { GIT_INDEX_FILE: opts.indexFile }),
  }
  const fullArgs = opts?.omitWorkTree === true ? [...args] : ['-c', 'core.bare=false', ...args]
  const r = spawnSync('git', fullArgs, {
    cwd: wsReal,
    env,
    encoding: 'utf8',
    input: opts?.input,
    timeout: opts?.timeoutMs ?? 20_000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  })
  return {
    code: r.status ?? (r.error ? 1 : 0),
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? (r.error?.message ?? ''),
  }
}

let cachedGitAvailable: boolean | undefined
function isGitCliAvailable(): boolean {
  if (cachedGitAvailable !== undefined) return cachedGitAvailable
  const r = spawnSync('git', ['--version'], { encoding: 'utf8', timeout: 5_000, windowsHide: true })
  cachedGitAvailable = r.status === 0
  return cachedGitAvailable
}

function isWritePathTool(toolName: string): boolean {
  const norm = toolName.trim().toLowerCase()
  return norm === 'write' || norm === 'edit' || norm === 'write_file' || norm === 'edit_file'
}

function isShellTool(toolName: string): boolean {
  const norm = toolName.trim().toLowerCase()
  return norm === 'pwsh' || norm === 'bash' || norm === 'shell' || norm === 'exec'
}

function extractTargetPathsFromArgs(args: unknown, workspace: string): string[] {
  if (args === null || typeof args !== 'object') return []
  const obj = args as Record<string, unknown>
  const rawList: string[] = []
  for (const key of ['path', 'filePath', 'file_path', 'targetPath', 'destPath', 'file']) {
    if (typeof obj[key] === 'string' && obj[key].trim() !== '') {
      rawList.push(obj[key].trim())
    }
  }
  if (Array.isArray(obj.paths)) {
    for (const p of obj.paths) {
      if (typeof p === 'string' && p.trim() !== '') rawList.push(p.trim())
    }
  }
  return [...new Set(rawList.map((p) => (isAbsolute(p) ? resolve(p) : resolve(workspace, p))))]
}

const IRREVERSIBLE_NET_WRITE_RE = /\b(post|put|patch|delete|send|publish|submit|upload|push|email|webhook|notify|transfer|pay)\b/i
/**
 * shell 命令体无法被 K2a 逐参数审计；对明确指向外部状态/远程写入的命令保守标为不可逆，
 * 让 `/undo` 跨过它们时物理拒绝而不是静默回滚（M3 复检 P1-4）。
 */
const IRREVERSIBLE_SHELL_CMD_RE = new RegExp([
  '\\bgit\\s+(?:push|tag\\s+-a|tag\\s+v\\d|release)\\b',
  '\\b(?:npm|pnpm|yarn)\\s+publish\\b',
  '\\bdocker\\s+push\\b',
  '\\bgh\\s+(?:pr|issue|release|repo)\\s+(?:create|edit|comment|close|merge|delete)\\b',
  '\\b(?:Send-MailMessage|Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer)\\b',
  '\\b(?:curl|wget|ssh|scp|sftp|rsync)\\b',
  '\\bkubectl\\s+(?:apply|delete|create|patch|replace|scale)\\b',
  '\\bterraform\\s+(?:apply|destroy|import)\\b',
  '\\b(?:aws|gcloud|az)\\s+\\S+\\s+(?:create|put|delete|update|deploy|publish)\\b',
].join('|'), 'i')

export interface IrreversibleDetectionOptions {
  /** 所有者显式登记的只读 MCP 工具精确白名单；提供时取代启发式判断。 */
  isReadOnlyMcpTool?: (toolName: string) => boolean
}

export function detectIrreversibleToolCall(
  toolName: string,
  args: unknown,
  opts?: IrreversibleDetectionOptions,
): IrreversibleToolDetection | undefined {
  const name = toolName.trim()
  if (name === '') return undefined
  const lower = name.toLowerCase()

  if (lower === 'voidia_computer_use') {
    const method = (args as { method?: unknown } | null)?.method
    if (isComputerObservation(method)) return undefined
    return {
      irreversible: true,
      actionSummary: `Windows 窗口操作（工作区快照无法撤销） ${String(method)}`,
      capabilities: [cap.system('computer-use')],
    }
  }

  // 1) MCP 外部工具：默认除非名称明确为只读动词，否则均视为可能产生外部不可逆副作用（fail-closed）
  if (lower.startsWith('mcp__')) {
    if (opts?.isReadOnlyMcpTool !== undefined) {
      if (opts.isReadOnlyMcpTool(name)) return undefined
      return {
        irreversible: true,
        actionSummary: `外部 MCP 调用（未登记为只读）：${name}`,
        capabilities: [`tool:${name}`],
      }
    }
    // 无所有者只读白名单时一律 fail-closed：MCP 工具语义无法从名字可靠判断，
    // `read_and_delete` / `query`（可能 DROP）都不能按 GET 词根放行。
    return {
      irreversible: true,
      actionSummary: `外部 MCP 调用（未登记只读白名单）：${name}`,
      capabilities: [`tool:${name}`],
    }
  }

  // 1.5) shell 工具：命令体含远程写入/发布/发送等外部动作时保守视为不可逆。
  if (isShellTool(lower)) {
    const obj = args !== null && typeof args === 'object' ? (args as Record<string, unknown>) : {}
    const command = typeof obj.command === 'string' ? obj.command : (typeof obj.script === 'string' ? obj.script : '')
    if (command !== '' && IRREVERSIBLE_SHELL_CMD_RE.test(command)) {
      return {
        irreversible: true,
        actionSummary: `shell 外部写入/远程动作：${command.replace(/\s+/g, ' ').trim().slice(0, 160)}`,
        capabilities: [`tool:${name}`],
      }
    }
    return undefined
  }

  /*
   旧分支保留在下方：MCP 工具已在上面返回，这里仅处理设备/网络/显式发送类工具。
  */

  // 2) 设备控制写操作（非只读查询）
  if (lower.startsWith('voidia_device_') && !lower.includes('list') && !lower.includes('status') && !lower.includes('read')) {
    return {
      irreversible: true,
      actionSummary: `外部硬件/设备执行动作：${name}`,
      capabilities: [`tool:${name}`],
    }
  }

  // 3) 网络类工具若方法非 GET/HEAD（例如 POST/PUT/DELETE 提交外部状态）
  if (lower === 'web_fetch' || lower.startsWith('net_') || lower.startsWith('http_')) {
    const obj = args !== null && typeof args === 'object' ? (args as Record<string, unknown>) : {}
    const method = typeof obj.method === 'string' ? obj.method.trim().toUpperCase() : 'GET'
    const url = typeof obj.url === 'string' ? obj.url.trim() : ''
    if (method !== 'GET' && method !== 'HEAD') {
      return {
        irreversible: true,
        actionSummary: `外部网络写入请求 ${method} ${url || name}`.slice(0, 200),
        capabilities: [url ? `net:${url}` : `tool:${name}`],
      }
    }
  }

  // 4) 其他显式外部发送/提交类工具名
  if (
    !lower.startsWith('voidia_task_')
    && !lower.startsWith('voidia_memory_')
    && !lower.startsWith('voidia_kb_')
    && !lower.startsWith('voidia_board_')
    && !lower.startsWith('voidia_explore_')
    && !isWritePathTool(lower)
    && !isShellTool(lower)
    && IRREVERSIBLE_NET_WRITE_RE.test(lower)
  ) {
    return {
      irreversible: true,
      actionSummary: `外部不可逆动作：${name}`,
      capabilities: [`tool:${name}`],
    }
  }

  return undefined
}

export function createWorkspaceUndoService(deps: WorkspaceUndoServiceDeps): WorkspaceUndoService {
  const wsReal = realpathBestEffort(deps.workspace)
  const workspaceHash = sha256Buf(process.platform === 'win32' ? wsReal.toLowerCase() : wsReal).slice(0, 16)
  const snapshotRoot = join(resolve(deps.dataRoot), 'workspace-snapshots', workspaceHash)
  const blobsDir = join(snapshotRoot, 'blobs')
  const manifestsDir = join(snapshotRoot, 'manifests')
  const shadowGitDir = join(snapshotRoot, 'shadow.git')

  const ensureDirs = (): void => {
    mkdirSync(blobsDir, { recursive: true })
    mkdirSync(manifestsDir, { recursive: true })
  }

  const protectedRoots = (): string[] => {
    const set = new Set<string>(deps.authority.protectedRootPaths().map(realpathBestEffort))
    set.add(realpathBestEffort(deps.dataRoot))
    return [...set]
  }

  const assertSafeWorkspaceFile = (absPath: string, label: string): string => {
    const checked = resolveWorkspacePath(absPath, {
      workspace: wsReal,
      protectedRoots: protectedRoots(),
      paramName: 'path',
      label,
    })
    const real = realpathBestEffort(checked)
    const rel = toPosixRel(relative(wsReal, real))
    if (isExcludedRelPath(rel)) {
      throw new Error(`workspace-undo: refusing to touch excluded path (${rel})`)
    }
    if (isWithin(real, resolve(wsReal, '.git')) || isWithin(real, resolve(wsReal, '.voidia-subtask'))) {
      throw new Error(`workspace-undo: refusing to touch protected workspace subpath (${rel})`)
    }
    return checked
  }

  const listControlledWorkspaceRelPaths = (): string[] => {
    const out: string[] = []
    const stack: string[] = [wsReal]
    while (stack.length > 0) {
      const dir = stack.pop()!
      let entries
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const ent of entries) {
        if (EXCLUDED_DIR_NAMES.has(ent.name)) continue
        const full = join(dir, ent.name)
        const rel = toPosixRel(relative(wsReal, full))
        if (isExcludedRelPath(rel)) continue
        if (ent.isDirectory()) {
          stack.push(full)
        } else if (ent.isFile()) {
          try {
            const st = statSync(full)
            if (st.isFile()) out.push(rel)
          } catch { /* skip unreadable */ }
        }
      }
    }
    out.sort()
    return out
  }

  const writeBlob = (absPath: string): string => {
    ensureDirs()
    const buf = readFileSync(absPath)
    const digest = sha256Buf(buf)
    const blobPath = join(blobsDir, digest)
    if (!existsSync(blobPath)) {
      writeFileSync(blobPath, buf)
    }
    return digest
  }

  const writeManifest = (manifest: SnapshotManifest): string => {
    ensureDirs()
    const file = join(manifestsDir, `${manifest.snapshotId}.json`)
    const json = JSON.stringify(manifest, null, 2) + '\n'
    writeFileSync(file, json, 'utf8')
    return sha256Buf(json)
  }

  const readManifest = (snapshotId: string): SnapshotManifest | undefined => {
    const file = join(manifestsDir, `${snapshotId}.json`)
    if (!existsSync(file)) return undefined
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as SnapshotManifest
    } catch {
      return undefined
    }
  }

  const ensureShadowGitRepo = (): boolean => {
    if (deps.forceBackend === 'file-cas') return false
    if (!existsSync(join(wsReal, '.git'))) return false
    if (!isGitCliAvailable()) return false
    ensureDirs()
    if (!existsSync(join(shadowGitDir, 'HEAD'))) {
      mkdirSync(shadowGitDir, { recursive: true })
      const init = runShadowGit(shadowGitDir, wsReal, ['init', '--bare'], { omitWorkTree: true })
      if (init.code !== 0) return false
      const infoDir = join(shadowGitDir, 'info')
      mkdirSync(infoDir, { recursive: true })
      writeFileSync(join(infoDir, 'exclude'), SHADOW_GIT_EXCLUDE_CONTENT, 'utf8')
      runShadowGit(shadowGitDir, wsReal, ['config', 'core.autocrlf', 'false'], { omitWorkTree: true })
      runShadowGit(shadowGitDir, wsReal, ['config', 'core.quotepath', 'false'], { omitWorkTree: true })
    }
    return true
  }

  const captureShadowGitTree = (): { treeHash: string; paths: string[] } | undefined => {
    if (!ensureShadowGitRepo()) return undefined
    const paths = listControlledWorkspaceRelPaths()
    const tmpIndex = join(snapshotRoot, `idx-${randomUUID().replace(/-/g, '').slice(0, 12)}`)
    try {
      if (paths.length > 0) {
        const nulList = `${paths.join('\0')}\0`
        const addRes = runShadowGit(
          shadowGitDir,
          wsReal,
          ['add', '--force', '--pathspec-from-file=-', '--pathspec-file-nul'],
          { indexFile: tmpIndex, input: nulList },
        )
        if (addRes.code !== 0) return undefined
      } else {
        const emptyRes = runShadowGit(shadowGitDir, wsReal, ['read-tree', '--empty'], { indexFile: tmpIndex })
        if (emptyRes.code !== 0) return undefined
      }
      const wt = runShadowGit(shadowGitDir, wsReal, ['write-tree'], { indexFile: tmpIndex })
      if (wt.code !== 0 || !/^[0-9a-f]{40}$/i.test(wt.stdout.trim())) return undefined
      return { treeHash: wt.stdout.trim(), paths }
    } finally {
      try { if (existsSync(tmpIndex)) unlinkSync(tmpIndex) } catch { /* ignore */ }
    }
  }

  const captureFullWorkspaceSnapshot = (input: {
    taskId: TaskId
    stepNo: number | null
    kind: WorkspaceSnapshotKind
    toolName: string
  }): WorkspaceSnapshotRecord => {
    const snapshotId = `snap-${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const now = Date.now()
    const workspaceFingerprint = computeWorkspaceFingerprint(wsReal).hash
    const shadow = captureShadowGitTree()
    if (shadow !== undefined) {
      writeManifest({
        snapshotId,
        mode: 'full-workspace',
        backend: 'shadow-git',
        workspaceHash,
        createdAt: now,
        workspaceFingerprint,
        treeHash: shadow.treeHash,
      })
      return deps.ledger.recordWorkspaceSnapshot(input.taskId, {
        snapshotId,
        stepNo: input.stepNo,
        backend: 'shadow-git',
        kind: input.kind,
        toolName: input.toolName,
        ref: shadow.treeHash,
        workspaceHash,
        affectedPaths: shadow.paths.slice(0, 100),
      })
    }

    // 非 Git 工作区或 Git 不可用：降级至全树 file-cas。
    // 超过 5 MiB 的文件不写 blob，但仍保留 relPath 存在项，回退删除时据此跳过。
    const relPaths = listControlledWorkspaceRelPaths()
    const files: CasFileEntry[] = []
    for (const rel of relPaths) {
      const abs = join(wsReal, rel)
      try {
        const st = statSync(abs)
        if (st.size > SNAPSHOT_MAX_FILE_BYTES) {
          files.push({ relPath: rel, existed: true, omitted: 'size' })
        } else {
          const digest = writeBlob(abs)
          files.push({ relPath: rel, existed: true, sha256: digest })
        }
      } catch { /* skip unreadable */ }
    }
    const manifestHash = writeManifest({
      snapshotId,
      mode: 'full-workspace',
      backend: 'file-cas',
      workspaceHash,
      createdAt: now,
      workspaceFingerprint,
      files,
    })
    return deps.ledger.recordWorkspaceSnapshot(input.taskId, {
      snapshotId,
      stepNo: input.stepNo,
      backend: 'file-cas',
      kind: input.kind,
      toolName: input.toolName,
      ref: manifestHash,
      workspaceHash,
      affectedPaths: relPaths.slice(0, 100),
    })
  }

  const capturePartialPathsSnapshot = (input: {
    taskId: TaskId
    stepNo: number | null
    kind: WorkspaceSnapshotKind
    toolName: string
    targetAbsPaths: readonly string[]
  }): WorkspaceSnapshotRecord | undefined => {
    const files: CasFileEntry[] = []
    for (const absRaw of input.targetAbsPaths) {
      let safeAbs: string
      try {
        safeAbs = assertSafeWorkspaceFile(absRaw, '写前快照目标')
      } catch {
        continue
      }
      const rel = toPosixRel(relative(wsReal, safeAbs))
      if (existsSync(safeAbs) && statSync(safeAbs).isFile()) {
        if (statSync(safeAbs).size > SNAPSHOT_MAX_FILE_BYTES) {
          files.push({ relPath: rel, existed: true, omitted: 'size' })
        } else {
          const digest = writeBlob(safeAbs)
          files.push({ relPath: rel, existed: true, sha256: digest })
        }
      } else {
        files.push({ relPath: rel, existed: false })
      }
    }
    if (files.length === 0) return undefined
    const snapshotId = `snap-${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const manifestHash = writeManifest({
      snapshotId,
      mode: 'partial-paths',
      backend: 'file-cas',
      workspaceHash,
      createdAt: Date.now(),
      files,
    })
    return deps.ledger.recordWorkspaceSnapshot(input.taskId, {
      snapshotId,
      stepNo: input.stepNo,
      backend: 'file-cas',
      kind: input.kind,
      toolName: input.toolName,
      ref: manifestHash,
      workspaceHash,
      affectedPaths: files.map((f) => f.relPath),
    })
  }

  const atomicRestoreFromBlob = (relPath: string, sha256: string): void => {
    const destAbs = assertSafeWorkspaceFile(join(wsReal, relPath), '回退还原目标')
    const blobPath = join(blobsDir, sha256)
    if (!existsSync(blobPath)) {
      throw new Error(`workspace-undo: missing CAS blob ${sha256} for ${relPath}`)
    }
    mkdirSync(dirname(destAbs), { recursive: true })
    copyFileSync(blobPath, destAbs)
  }

  const safeDeleteRelPath = (relPath: string): boolean => {
    const destAbs = assertSafeWorkspaceFile(join(wsReal, relPath), '回退删除新增文件')
    if (!existsSync(destAbs)) return false
    rmSync(destAbs, { force: true })
    return true
  }

  const applyShadowGitRestore = (treeHash: string): { restored: number; deleted: number; omitted: number } => {
    const listRes = runShadowGit(shadowGitDir, wsReal, ['ls-tree', '-r', '-z', '--name-only', treeHash])
    if (listRes.code !== 0) {
      throw new Error(`shadow-git ls-tree failed: ${listRes.stderr.trim()}`)
    }
    const snapPaths = listRes.stdout
      .split('\0')
      .map((p) => toPosixRel(p))
      .filter((p) => p !== '' && !isExcludedRelPath(p))
    const snapSet = new Set(snapPaths)

    // 1) 删除快照之后在工作区里新增的受控文件
    let deleted = 0
    for (const curRel of listControlledWorkspaceRelPaths()) {
      if (!snapSet.has(curRel)) {
        if (safeDeleteRelPath(curRel)) deleted += 1
      }
    }

    // 2) 通过临时 index 把快照树全部检出到工作区（零污染用户 .git/index）
    let restored = 0
    if (snapPaths.length > 0) {
      for (const rel of snapPaths) {
        assertSafeWorkspaceFile(join(wsReal, rel), 'shadow-git 回退路径')
      }
      const tmpIndex = join(snapshotRoot, `restore-idx-${randomUUID().replace(/-/g, '').slice(0, 12)}`)
      try {
        const rt = runShadowGit(shadowGitDir, wsReal, ['read-tree', treeHash], { indexFile: tmpIndex })
        if (rt.code !== 0) throw new Error(`shadow-git read-tree failed: ${rt.stderr.trim()}`)
        const co = runShadowGit(shadowGitDir, wsReal, ['checkout-index', '-a', '-f'], { indexFile: tmpIndex })
        if (co.code !== 0) throw new Error(`shadow-git checkout-index failed: ${co.stderr.trim()}`)
        restored = snapPaths.length
      } finally {
        try { if (existsSync(tmpIndex)) unlinkSync(tmpIndex) } catch { /* ignore */ }
      }
    }
    return { restored, deleted, omitted: 0 }
  }

  const applyManifestRestore = (
    snap: WorkspaceSnapshotRecord,
    manifest: SnapshotManifest,
  ): { restored: number; deleted: number; omitted: number } => {
    if (manifest.backend === 'shadow-git') {
      const treeHash = manifest.treeHash ?? snap.ref
      return applyShadowGitRestore(treeHash)
    }

    const entries = manifest.files ?? []
    if (manifest.mode === 'full-workspace') {
      const snapSet = new Set(entries.map((e) => toPosixRel(e.relPath)))
      let deleted = 0
      for (const curRel of listControlledWorkspaceRelPaths()) {
        if (!snapSet.has(curRel)) {
          if (safeDeleteRelPath(curRel)) deleted += 1
        }
      }
      let restored = 0
      let omitted = 0
      for (const entry of entries) {
        if (entry.existed && entry.sha256) {
          atomicRestoreFromBlob(entry.relPath, entry.sha256)
          restored += 1
        } else if (entry.existed && entry.omitted !== undefined) {
          omitted += 1
        }
      }
      return { restored, deleted, omitted }
    }

    // partial-paths 还原
    let restored = 0
    let deleted = 0
    let omitted = 0
    for (const entry of entries) {
      if (entry.existed && entry.sha256) {
        atomicRestoreFromBlob(entry.relPath, entry.sha256)
        restored += 1
      } else if (entry.existed && entry.omitted !== undefined) {
        omitted += 1
      } else {
        if (safeDeleteRelPath(entry.relPath)) deleted += 1
      }
    }
    return { restored, deleted, omitted }
  }

  return {
    workspaceHash,
    snapshotRoot,

    capturePreStepSnapshot(input: CapturePreStepInput): WorkspaceSnapshotRecord | undefined {
      if (isWritePathTool(input.toolName)) {
        const targets = extractTargetPathsFromArgs(input.args, wsReal)
        if (targets.length > 0) {
          return capturePartialPathsSnapshot({
            taskId: input.taskId,
            stepNo: input.stepNo,
            kind: 'pre-write',
            toolName: input.toolName,
            targetAbsPaths: targets,
          })
        }
        return captureFullWorkspaceSnapshot({
          taskId: input.taskId,
          stepNo: input.stepNo,
          kind: 'pre-write',
          toolName: input.toolName,
        })
      }
      if (isShellTool(input.toolName)) {
        if (input.sandboxMode === 'read-only') return undefined
        return captureFullWorkspaceSnapshot({
          taskId: input.taskId,
          stepNo: input.stepNo,
          kind: 'pre-write',
          toolName: input.toolName,
        })
      }
      return undefined
    },

    capturePromoteSnapshot(input: CapturePromoteSnapshotInput): WorkspaceSnapshotRecord {
      const partial = capturePartialPathsSnapshot({
        taskId: input.taskId,
        stepNo: null,
        kind: 'pre-promote',
        toolName: `promote:${input.runId}/${input.branchId}`,
        targetAbsPaths: [input.destAbs],
      })
      if (partial !== undefined) return partial
      return captureFullWorkspaceSnapshot({
        taskId: input.taskId,
        stepNo: null,
        kind: 'pre-promote',
        toolName: `promote:${input.runId}/${input.branchId}`,
      })
    },

    captureManualSnapshot(taskId: TaskId, label = 'manual'): WorkspaceSnapshotRecord {
      return captureFullWorkspaceSnapshot({
        taskId,
        stepNo: null,
        kind: 'manual',
        toolName: label,
      })
    },

    listSnapshots(taskId: TaskId): WorkspaceSnapshotRecord[] {
      return deps.ledger.listWorkspaceSnapshots(taskId)
    },

    listIrreversibleActions(taskId: TaskId): IrreversibleActionRecord[] {
      return deps.ledger.listIrreversibleActions(taskId)
    },

    listUndos(taskId: TaskId): WorkspaceUndoRecord[] {
      return deps.ledger.listWorkspaceUndos(taskId)
    },

    detectIrreversibleTool: (toolName: string, args: unknown) => detectIrreversibleToolCall(toolName, args, {
      ...(deps.authority.isReadOnlyMcpTool === undefined
        ? {}
        : { isReadOnlyMcpTool: (name: string) => deps.authority.isReadOnlyMcpTool!(name) }),
    }),

    restoreSnapshotToDir(snapshotId: string, targetDir: string): RestoreSnapshotToDirResult {
      if (typeof snapshotId !== 'string' || snapshotId.trim() === '') {
        return { ok: false, error: 'workspace-undo: invalid snapshotId' }
      }
      if (typeof targetDir !== 'string' || targetDir.trim() === '') {
        return { ok: false, error: 'workspace-undo: invalid targetDir' }
      }
      const subtaskRoot = realpathBestEffort(join(wsReal, '.voidia-subtask'))
      const targetReal = realpathBestEffort(targetDir)
      if (!isWithin(targetReal, subtaskRoot) || targetReal === subtaskRoot) {
        return {
          ok: false,
          error: `workspace-undo: refusing to materialize snapshot outside .voidia-subtask: ${targetDir}`,
        }
      }
      const manifest = readManifest(snapshotId.trim())
      if (manifest === undefined) {
        return { ok: false, error: `workspace-undo: snapshot manifest missing: ${snapshotId}` }
      }
      if (manifest.workspaceHash !== workspaceHash) {
        return { ok: false, error: `workspace-undo: snapshot workspace mismatch: ${snapshotId}` }
      }

      const listDirControlled = (dirReal: string): string[] => {
        const out: string[] = []
        const stack: string[] = [dirReal]
        while (stack.length > 0) {
          const cur = stack.pop()!
          let entries
          try {
            entries = readdirSync(cur, { withFileTypes: true })
          } catch {
            continue
          }
          for (const ent of entries) {
            if (EXCLUDED_DIR_NAMES.has(ent.name)) continue
            const full = join(cur, ent.name)
            const rel = toPosixRel(relative(dirReal, full))
            if (isExcludedRelPath(rel)) continue
            if (ent.isDirectory()) stack.push(full)
            else if (ent.isFile()) out.push(rel)
          }
        }
        out.sort()
        return out
      }

      const assertTargetRel = (relPath: string): string => {
        const norm = toPosixRel(relPath)
        if (isExcludedRelPath(norm)) {
          throw new Error(`workspace-undo: refusing excluded relPath (${norm})`)
        }
        const abs = resolve(targetReal, norm)
        const real = realpathBestEffort(abs)
        if (!isWithin(real, targetReal) || isWithin(real, resolve(targetReal, '.git'))) {
          throw new Error(`workspace-undo: target path escapes worktree (${norm})`)
        }
        return abs
      }

      try {
        mkdirSync(targetReal, { recursive: true })
        if (manifest.backend === 'shadow-git') {
          const snap = deps.ledger.getWorkspaceSnapshot(snapshotId.trim())
          const treeHash = manifest.treeHash ?? snap?.ref
          if (!treeHash) {
            return { ok: false, error: `workspace-undo: shadow-git treeHash missing for ${snapshotId}` }
          }
          const listRes = runShadowGit(shadowGitDir, targetReal, ['ls-tree', '-r', '-z', '--name-only', treeHash])
          if (listRes.code !== 0) {
            return { ok: false, error: `shadow-git ls-tree failed: ${listRes.stderr.trim()}` }
          }
          const snapPaths = listRes.stdout
            .split('\0')
            .map((p) => toPosixRel(p))
            .filter((p) => p !== '' && !isExcludedRelPath(p))
          const snapSet = new Set(snapPaths)
          let deletedFiles = 0
          for (const curRel of listDirControlled(targetReal)) {
            if (!snapSet.has(curRel)) {
              const abs = assertTargetRel(curRel)
              if (existsSync(abs)) {
                rmSync(abs, { force: true })
                deletedFiles += 1
              }
            }
          }
          let restoredFiles = 0
          if (snapPaths.length > 0) {
            for (const rel of snapPaths) assertTargetRel(rel)
            const tmpIndex = join(snapshotRoot, `wt-idx-${randomUUID().replace(/-/g, '').slice(0, 12)}`)
            try {
              const rt = runShadowGit(shadowGitDir, targetReal, ['read-tree', treeHash], { indexFile: tmpIndex })
              if (rt.code !== 0) throw new Error(`shadow-git read-tree failed: ${rt.stderr.trim()}`)
              const co = runShadowGit(shadowGitDir, targetReal, ['checkout-index', '-a', '-f'], { indexFile: tmpIndex })
              if (co.code !== 0) throw new Error(`shadow-git checkout-index failed: ${co.stderr.trim()}`)
              restoredFiles = snapPaths.length
            } finally {
              try { if (existsSync(tmpIndex)) unlinkSync(tmpIndex) } catch { /* ignore */ }
            }
          }
          return { ok: true, restoredFiles, deletedFiles, omittedLargeFiles: 0 }
        }

        const entries = manifest.files ?? []
        let restoredFiles = 0
        let deletedFiles = 0
        let omittedLargeFiles = 0
        if (manifest.mode === 'full-workspace') {
          const snapSet = new Set(entries.map((e) => toPosixRel(e.relPath)))
          for (const curRel of listDirControlled(targetReal)) {
            if (!snapSet.has(curRel)) {
              const abs = assertTargetRel(curRel)
              if (existsSync(abs)) {
                rmSync(abs, { force: true })
                deletedFiles += 1
              }
            }
          }
        }
        for (const entry of entries) {
          if (entry.existed && entry.sha256) {
            const destAbs = assertTargetRel(entry.relPath)
            const blobPath = join(blobsDir, entry.sha256)
            if (!existsSync(blobPath)) {
              throw new Error(`workspace-undo: missing CAS blob ${entry.sha256} for ${entry.relPath}`)
            }
            mkdirSync(dirname(destAbs), { recursive: true })
            copyFileSync(blobPath, destAbs)
            restoredFiles += 1
          } else if (entry.existed && entry.omitted !== undefined) {
            omittedLargeFiles += 1
          } else if (!entry.existed) {
            const destAbs = assertTargetRel(entry.relPath)
            if (existsSync(destAbs)) {
              rmSync(destAbs, { force: true })
              deletedFiles += 1
            }
          }
        }
        return { ok: true, restoredFiles, deletedFiles, omittedLargeFiles }
      } catch (err) {
        return { ok: false, error: formatUnknownError(err) }
      }
    },

    getSnapshotFingerprint(snapshotId: string): string | null {
      return readManifest(snapshotId.trim())?.workspaceFingerprint ?? null
    },

    performUndo(
      actor: { kind: string; sessionId?: string },
      input: PerformUndoInput,
    ): PerformUndoResult {
      if (actor?.kind !== 'owner') {
        throw new Error('FORBIDDEN: only owner may perform workspace undo')
      }

      if (deps.hasActiveWorkspaceMutation?.(input.taskId) === true) {
        return {
          ok: false,
          code: 'ACTIVE_WORK_RUNNING',
          message: `拒绝回滚：任务 ${input.taskId} 当前存在运行中的前/后台写作业，请先中止或等待收敛后再撤销。`,
        }
      }

      const allSnaps = deps.ledger.listWorkspaceSnapshots(input.taskId)
      let targetIdx = -1
      if (typeof input.snapshotId === 'string' && input.snapshotId.trim() !== '') {
        const wanted = input.snapshotId.trim()
        targetIdx = allSnaps.findIndex((s) => s.snapshotId === wanted)
      } else if (typeof input.stepNo === 'number' && Number.isInteger(input.stepNo)) {
        // 同一步骤取最早的写前锚点
        targetIdx = allSnaps.findIndex((s) => s.stepNo === input.stepNo)
      }
      if (targetIdx < 0) {
        return {
          ok: false,
          code: 'NOT_FOUND',
          message: `未找到目标快照锚点（taskId=${input.taskId}, snapshotId=${input.snapshotId ?? '-'}, stepNo=${input.stepNo ?? '-'}）。`,
        }
      }

      const targetSnap = allSnaps[targetIdx]!
      // 不可逆外部动作硬门禁：只要目标锚点之后（含该步骤）存在已提交外部不可逆动作，物理拒绝静默回滚！
      const irreversible = targetSnap.stepNo !== null
        ? deps.ledger.listIrreversibleActions(input.taskId, { fromStepNo: targetSnap.stepNo })
        : deps.ledger.listIrreversibleActions(input.taskId, { fromTs: targetSnap.createdAt })

      if (irreversible.length > 0) {
        const detailList = irreversible
          .map((a) => `step #${a.stepNo} [${a.toolName}] ${a.actionSummary}`)
          .join('；')
        return {
          ok: false,
          code: 'IRREVERSIBLE_BLOCKED',
          blockedByIrreversible: true,
          irreversibleActions: irreversible,
          targetSnapshot: targetSnap,
          message: `拒绝静默回滚：锚点 ${targetSnap.snapshotId} 之后存在 ${irreversible.length} 项已提交的外部不可逆动作（${detailList}），磁盘文件未做任何改动。`,
        }
      }

      const targetManifest = readManifest(targetSnap.snapshotId)
      if (targetManifest === undefined) {
        return {
          ok: false,
          code: 'SNAPSHOT_MISSING',
          targetSnapshot: targetSnap,
          message: `快照清单文件缺失或损坏：${targetSnap.snapshotId}`,
        }
      }

      // 回退改动工作区任何字节之前，自动拍一张 pre-undo 全工作区保护快照（防误撤可再撤）。
      const preUndoSnap = captureFullWorkspaceSnapshot({
        taskId: input.taskId,
        stepNo: null,
        kind: 'pre-undo',
        toolName: `pre-undo:${targetSnap.snapshotId}`,
      })

      let totalRestored = 0
      let totalDeleted = 0
      let totalOmitted = 0
      try {
        if (targetManifest.mode === 'full-workspace' || targetManifest.backend === 'shadow-git') {
          const r = applyManifestRestore(targetSnap, targetManifest)
          totalRestored = r.restored
          totalDeleted = r.deleted
          totalOmitted = r.omitted
        } else {
          // 级联倒放 [最新快照 .. targetSnap]（忽略 pre-undo 保护快照本身），无残留撤销多步修改/新建。
          const chain = allSnaps.slice(targetIdx).filter((s) => s.kind !== 'pre-undo')
          for (let i = chain.length - 1; i >= 0; i -= 1) {
            const cur = chain[i]!
            const mf = readManifest(cur.snapshotId)
            if (mf === undefined) continue
            const r = applyManifestRestore(cur, mf)
            totalRestored += r.restored
            totalDeleted += r.deleted
            totalOmitted += r.omitted
          }
        }
      } catch (error) {
        return {
          ok: false,
          code: 'RESTORE_FAILED',
          targetSnapshot: targetSnap,
          preUndoSnapshotId: preUndoSnap.snapshotId,
          message: `回退还原失败（已留存保护快照 ${preUndoSnap.snapshotId}）：${formatUnknownError(error)}`,
        }
      }

      // K1 只追加事件 + K4 `undo.performed` 只追加审计事件
      const undoRecord = deps.ledger.recordWorkspaceUndo(input.taskId, {
        targetSnapshotId: targetSnap.snapshotId,
        targetStepNo: targetSnap.stepNo,
        preUndoSnapshotId: preUndoSnap.snapshotId,
        restoredCount: totalRestored,
        deletedCount: totalDeleted,
        ...(totalOmitted === 0 ? {} : { omittedCount: totalOmitted }),
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      })

      deps.authority.auditLog.append(
        { kind: 'owner' },
        {
          kind: 'undo.performed',
          target: { kind: 'workspace-snapshot', id: targetSnap.snapshotId },
          detail: `task=${input.taskId} step=${targetSnap.stepNo ?? '-'} restored=${totalRestored} deleted=${totalDeleted} preUndo=${preUndoSnap.snapshotId}${input.reason ? ` reason=${input.reason}` : ''}`,
        },
      )

      return {
        ok: true,
        targetSnapshot: targetSnap,
        preUndoSnapshotId: preUndoSnap.snapshotId,
        undoRecord,
        restoredCount: totalRestored,
        deletedCount: totalDeleted,
        ...(totalOmitted === 0 ? {} : { omittedCount: totalOmitted }),
        message: `已回退工作区至快照 ${targetSnap.snapshotId}（step=${targetSnap.stepNo ?? '-'}，还原 ${totalRestored} 项、清理新增 ${totalDeleted} 项`
          + `${totalOmitted === 0 ? '' : `、${totalOmitted} 项 >5 MiB 文件仅保护不还原`}；保护快照 ${preUndoSnap.snapshotId}）。`,
      }
    },
  }
}
