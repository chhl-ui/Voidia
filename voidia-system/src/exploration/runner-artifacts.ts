/**
 * Stage E1 · 探索分支产物清单、路径 Containment 校验与静默分支终态回写（runner-artifacts）。
 */
import { formatUnknownError } from '../core/error-text.ts'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { extname, isAbsolute, join, resolve } from 'node:path'
import { isWithin, realpathBestEffort, resolveWorkspacePath } from '../authority/index.ts'
import type {
  ExplorationArtifactManifestItem,
  ExplorationRunnerDeps,
} from './runner-types.ts'
import type { BoardEntry, BranchStatus, ExplorationBranch } from './types.ts'
import { captureWorktreeDiff } from './worktree.ts'

export function isBranchTerminal(status: BranchStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'pruned'
}

const TERMINAL_HANDOFF_MAX_FILES = 8
const TERMINAL_HANDOFF_MAX_DEPTH = 2
const ARTIFACT_MANIFEST_MAX_ITEMS = 24
const FINAL_ARTIFACT_EXTENSIONS = new Set([
  '.json', '.csv', '.md', '.txt', '.xlsx', '.docx', '.pdf', '.png', '.jpg', '.jpeg', '.html',
])
const SUPPORT_ARTIFACT_EXTENSIONS = new Set([
  '.py', '.js', '.ts', '.mjs', '.cjs', '.ps1', '.sh', '.bat', '.cmd',
])

function artifactManifestPriority(path: string): number {
  const ext = extname(path).toLowerCase()
  if (FINAL_ARTIFACT_EXTENSIONS.has(ext)) return 0
  if (SUPPORT_ARTIFACT_EXTENSIONS.has(ext)) return 2
  return 1
}

function isSkippedTerminalHandoffName(name: string): boolean {
  const lower = name.toLowerCase()
  return lower === '.git'
    || lower === 'node_modules'
    || lower === 'secrets'
    || lower === '.env'
    || lower.endsWith('.key')
    || lower.endsWith('.pem')
}

function workspaceContainedArtifactRef(workspaceReal: string, absPath: string): string | undefined {
  const real = realpathBestEffort(absPath)
  if (!isWithin(real, workspaceReal)) return undefined
  return real
}

function collectSubtaskTerminalArtifactRefs(workspace: string, workDir: string): string[] {
  const workspaceReal = realpathBestEffort(workspace)
  const rootReal = realpathBestEffort(workDir)
  if (!isWithin(rootReal, workspaceReal) || !existsSync(rootReal)) return []
  const out: string[] = []
  const walk = (dir: string, depth: number): void => {
    if (out.length >= TERMINAL_HANDOFF_MAX_FILES || depth > TERMINAL_HANDOFF_MAX_DEPTH) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    } catch {
      return
    }
    for (const ent of entries) {
      if (out.length >= TERMINAL_HANDOFF_MAX_FILES) break
      if (isSkippedTerminalHandoffName(ent.name)) continue
      const abs = join(dir, ent.name)
      if (ent.isDirectory()) {
        walk(abs, depth + 1)
      } else if (ent.isFile()) {
        const ref = workspaceContainedArtifactRef(workspaceReal, abs)
        if (ref !== undefined) out.push(ref)
      }
    }
  }
  walk(rootReal, 0)
  return out
}

function collectWorktreeTerminalArtifactRefs(workspace: string, worktreePath: string): string[] {
  const workspaceReal = realpathBestEffort(workspace)
  const rootReal = realpathBestEffort(worktreePath)
  if (!isWithin(rootReal, workspaceReal) || !existsSync(rootReal)) return []
  const out: string[] = []
  for (const changed of captureWorktreeDiff(rootReal, 1024).changedFiles) {
    if (out.length >= TERMINAL_HANDOFF_MAX_FILES) break
    if (changed.includes(' -> ')) continue
    const parts = changed.split(/[\\/]/)
    if (parts.some(isSkippedTerminalHandoffName)) continue
    const abs = join(rootReal, changed)
    try {
      if (!statSync(abs).isFile()) continue
    } catch {
      continue
    }
    const ref = workspaceContainedArtifactRef(workspaceReal, abs)
    if (ref !== undefined && !out.includes(ref)) out.push(ref)
  }
  return out
}

function collectTerminalArtifactRefs(workspace: string, branch: ExplorationBranch): string[] {
  try {
    return branch.worktreePath === undefined
      ? collectSubtaskTerminalArtifactRefs(workspace, branch.workDir)
      : collectWorktreeTerminalArtifactRefs(workspace, branch.worktreePath)
  } catch {
    return []
  }
}

const manifestPathKey = (p: string): string =>
  process.platform === 'win32' ? p.toLowerCase() : p

type ArtifactDeps = Pick<ExplorationRunnerDeps, 'store' | 'workspace' | 'authority'>

const resolveBoardEvidenceFile = (
  deps: ArtifactDeps,
  rawRef: string,
  branch: ExplorationBranch | undefined,
): { path: string; sizeBytes: number; modifiedAtMs: number } | undefined => {
  const candidates: string[] = []
  if (isAbsolute(rawRef)) {
    candidates.push(rawRef)
  } else {
    if (branch !== undefined) candidates.push(resolve(branch.worktreePath ?? branch.workDir, rawRef))
    candidates.push(resolve(deps.workspace, rawRef))
  }
  const tried = new Set<string>()
  for (const candidate of candidates) {
    const tryKey = manifestPathKey(candidate)
    if (tried.has(tryKey)) continue
    tried.add(tryKey)
    try {
      const abs = resolveWorkspacePath(candidate, {
        workspace: deps.workspace,
        protectedRoots: deps.authority.protectedRootPaths(),
        paramName: 'evidenceRefs',
        label: '黑板证据',
      })
      const real = realpathBestEffort(abs)
      const st = statSync(real)
      if (!st.isFile()) continue
      return { path: real, sizeBytes: st.size, modifiedAtMs: Math.round(st.mtimeMs) }
    } catch { /* 尝试下一个解析基点 */ }
  }
  return undefined
}

const isCandidateArtifactFile = (
  deps: Pick<ExplorationRunnerDeps, 'workspace'>,
  path: string,
  branch: ExplorationBranch,
): boolean => {
  const real = realpathBestEffort(path)
  const branchRoot = realpathBestEffort(branch.worktreePath ?? branch.workDir)
  if (isWithin(real, branchRoot)) return true
  for (const dir of ['out', 'archive']) {
    if (isWithin(real, realpathBestEffort(join(deps.workspace, dir)))) return true
  }
  return false
}

export function buildArtifactManifest(
  deps: ArtifactDeps,
  runId: string,
  branches: readonly ExplorationBranch[],
): ExplorationArtifactManifestItem[] {
  const branchById = new Map(branches.map((b) => [b.branchId, b]))
  const items: ExplorationArtifactManifestItem[] = []
  const seen = new Set<string>()
  const entries = deps.store.listBoardEntries(runId, { limit: 200 })
  for (const entry of [...entries].reverse()) {
    const branch = branchById.get(entry.branchId)
    if (branch === undefined) continue
    for (const ref of entry.evidenceRefs) {
      const resolved = resolveBoardEvidenceFile(deps, ref, branch)
      if (resolved === undefined || !isCandidateArtifactFile(deps, resolved.path, branch)) continue
      const key = manifestPathKey(resolved.path)
      if (seen.has(key)) continue
      seen.add(key)
      items.push({
        path: resolved.path,
        sizeBytes: resolved.sizeBytes,
        modifiedAtMs: resolved.modifiedAtMs,
        branchId: branch.branchId,
        branchRole: branch.role,
        branchStatus: branch.status,
        angle: branch.angle,
        boardEntryId: entry.entryId,
        boardKind: entry.kind,
        boardTitle: entry.title,
        sourceTrust: entry.sourceTrust,
        provenance: entry.title.startsWith('系统终态交接') ? 'runner-terminal-handoff' : 'model-board-evidence',
        verification: 'unverified',
      })
    }
  }
  for (const branch of branches) {
    for (const ref of collectTerminalArtifactRefs(deps.workspace, branch)) {
      const resolved = resolveBoardEvidenceFile(deps, ref, branch)
      if (resolved === undefined || !isCandidateArtifactFile(deps, resolved.path, branch)) continue
      const key = manifestPathKey(resolved.path)
      if (seen.has(key)) continue
      seen.add(key)
      items.push({
        path: resolved.path,
        sizeBytes: resolved.sizeBytes,
        modifiedAtMs: resolved.modifiedAtMs,
        branchId: branch.branchId,
        branchRole: branch.role,
        branchStatus: branch.status,
        angle: branch.angle,
        boardEntryId: `runner-scan:${branch.branchId}`,
        boardKind: 'artifact_candidate',
        boardTitle: isBranchTerminal(branch.status) ? 'runner 工作区扫描' : 'runner 工作区扫描（分支进行中）',
        sourceTrust: 'local',
        provenance: 'runner-workdir-scan',
        verification: 'unverified',
      })
    }
  }
  return items
    .sort((a, b) =>
      artifactManifestPriority(a.path) - artifactManifestPriority(b.path)
      || b.modifiedAtMs - a.modifiedAtMs
      || a.path.localeCompare(b.path)
    )
    .slice(0, ARTIFACT_MANIFEST_MAX_ITEMS)
}

export function writeTerminalHandoffIfSilent(
    deps: Pick<ExplorationRunnerDeps, 'store' | 'blackboard' | 'workspace'>,
    log: (msg: string) => void,
    branch: ExplorationBranch): void {
  if (!isBranchTerminal(branch.status)) return
  try {
    const hasBranchEntry = deps.store.listBoardEntries(branch.runId, { limit: 200 })
      .some((entry) => entry.branchId === branch.branchId)
    if (hasBranchEntry) return
    const artifactRefs = collectTerminalArtifactRefs(deps.workspace, branch)
    const errorDetail = branch.errorCode === undefined ? '' : `(${branch.errorCode})`
    const title = '系统终态交接'
    const content = artifactRefs.length > 0
      ? `runner 代写：分支终态 ${branch.status}${errorDetail}，未自行写黑板。隔离目录扫描到 ${artifactRefs.length} 个候选产物，路径见 evidenceRefs；这些产物未验证，可能不完整或错误，主会话必须打开复核或重算后才可采信。`
      : `runner 代写：分支终态 ${branch.status}${errorDetail}，未自行写黑板，也未发现候选产物。该分支不得视为已有结论；若仍需该方向，主会话应显式重算或另开分支。`
    deps.blackboard.post({
      runId: branch.runId,
      branchId: branch.branchId,
      sessionId: branch.sessionId,
      kind: artifactRefs.length > 0 ? 'artifact_candidate' : 'dead_end',
      title,
      content,
      evidenceRefs: artifactRefs,
    })
  } catch (error) {
    log(`[voidia] exploration-runner terminal handoff failed for ${branch.branchId}: ${formatUnknownError(error)}`)
  }
}
