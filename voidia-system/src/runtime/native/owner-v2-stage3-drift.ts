/**
 * Owner Protocol v2.2 Stage 3 · Drift detection, path-domain bounds,
 * artifact pinning, 3-way resolution, and worktree cleanup.
 */
import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isWithin, realpathBestEffort } from '../../authority/index.ts'
import type { CanvasBranchMetaRecord, CanvasLayoutStore, CanvasNodePatchInput } from '../../canvas/index.ts'
import { cleanupBranchWorktree, createBranchWorktree, detectGitHead, detectGitRepoRoot } from '../../exploration/worktree.ts'
import type { Ledger, TaskId } from '../../ledger/index.ts'
import {
  computePinnedArtifactDigest,
  computeWorkspaceFingerprint,
} from '../execution/workspace-fingerprint.ts'
import type { WorkspaceUndoService } from '../execution/workspace-undo.ts'
import type {
  OwnerV2BranchDriftResolveRequest,
  OwnerV2BranchDriftResolveResult,
  OwnerV2BranchWorktreeCleanupResult,
} from './owner-v2-protocol.ts'
import { readVoidiaEnv } from '../../core/env-compat.ts'

export const DEFAULT_MAX_WRITE_WORKTREES = 4
export const NON_PATH_REF_PREFIX = /^(?:effect|task|call|tool|file-sha256|turn|synth|kb|run|receipt|https?|data):/i

export function maxWriteWorktreesFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(readVoidiaEnv(env, 'VOIDIA_MAX_WRITE_WORKTREES'))
  if (Number.isInteger(raw) && raw >= 1 && raw <= 32) return raw
  return DEFAULT_MAX_WRITE_WORKTREES
}

export function isWriteWorktreeDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = readVoidiaEnv(env, 'VOIDIA_DISABLE_WRITE_WORKTREE')?.trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes'
}

export function normalizePosixRel(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
}

export { detectGitHead }

export function safeWorktreeSlug(branchId: string): string {
  const cleaned = branchId.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  const suffix = createHash('sha256').update(branchId).digest('hex').slice(0, 6)
  return `wf-${(cleaned || 'branch').slice(0, 28)}-${suffix}`
}

export function validateWorkspacePathBounds(
  rawPath: string,
  workspace: string,
  protectedRoots: readonly string[],
): { ok: true; abs: string; relPosix: string } | { ok: false; message: string } {
  const trimmed = rawPath.trim()
  if (trimmed === '') return { ok: false, message: 'empty path' }
  const wsReal = realpathBestEffort(workspace)
  const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(wsReal, trimmed)
  const candReal = realpathBestEffort(candidate)
  if (!isWithin(candReal, wsReal)) {
    return { ok: false, message: `path outside workspace bounds: ${rawPath}` }
  }
  for (const pr of protectedRoots) {
    if (isWithin(candReal, realpathBestEffort(pr))) {
      return { ok: false, message: `path inside protected root: ${rawPath}` }
    }
  }
  const relPosix = normalizePosixRel(relative(wsReal, candReal).split(sep).join('/'))
  return { ok: true, abs: candReal, relPosix }
}

/**
 * When an `artifact` canvas node carries `bodyJson.artifactPath`, validate bounds and
 * overwrite `pinnedSha256` on the server so clients cannot forge digests.
 */
export function enrichArtifactPinNode(
  node: CanvasNodePatchInput,
  workspace: string | undefined,
  protectedRoots: readonly string[],
  checkLocalOnlyPath?: (absPath: string) => boolean,
): { ok: true; node: CanvasNodePatchInput } | { ok: false; message: string } {
  if (node.nodeKind !== 'artifact' || !node.bodyJson || !workspace || workspace.trim() === '') {
    return { ok: true, node }
  }
  let parsed: Record<string, unknown>
  try {
    const raw = JSON.parse(node.bodyJson)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: true, node }
    parsed = raw as Record<string, unknown>
  } catch {
    return { ok: true, node }
  }
  const rawArtPath = typeof parsed.artifactPath === 'string' && parsed.artifactPath.trim() !== ''
    ? parsed.artifactPath.trim()
    : (typeof parsed.relPath === 'string' && parsed.relPath.trim() !== '' ? parsed.relPath.trim() : '')
  if (rawArtPath === '') return { ok: true, node }

  const bounds = validateWorkspacePathBounds(rawArtPath, workspace, protectedRoots)
  if (!bounds.ok) return bounds

  let nextSensitivity = node.sensitivity
  if (checkLocalOnlyPath?.(bounds.abs)) nextSensitivity = 'local-only'

  let pinnedSha256: string | null = null
  try {
    if (existsSync(bounds.abs) && statSync(bounds.abs).isFile()) {
      pinnedSha256 = computePinnedArtifactDigest(bounds.abs)
    }
  } catch {
    pinnedSha256 = null
  }

  const nextBody: Record<string, unknown> = {
    ...parsed,
    artifactPath: bounds.relPosix,
    ...(pinnedSha256 !== null ? { pinnedSha256, pinnedAtMs: Date.now() } : { pinnedSha256: null }),
  }
  return {
    ok: true,
    node: {
      ...node,
      ...(nextSensitivity !== undefined ? { sensitivity: nextSensitivity } : {}),
      bodyJson: JSON.stringify(nextBody),
    },
  }
}

export interface WorkspaceDriftStateTracker {
  getLastSharedWriter(workspace: string): string
  setLastSharedWriter(workspace: string, branchId: string): void
  getPreTurnFingerprint(sessionId: string, branchId: string): string | undefined
  setPreTurnFingerprint(sessionId: string, branchId: string, hash: string): void
  clearPreTurnFingerprint(sessionId: string, branchId: string): void
  recordTurnFingerprint(sessionId: string, branchId: string, seq: number, hash: string): void
  getTurnFingerprint(sessionId: string, branchId: string, atSeq: number): string | null
  clearSession(sessionId: string): void
}

export function createWorkspaceDriftStateTracker(): WorkspaceDriftStateTracker {
  const lastWriterByWs = new Map<string, string>()
  const preTurnFp = new Map<string, string>()
  const turnFps = new Map<string, Array<{ branchId: string; seq: number; hash: string }>>()
  const wsKey = (ws: string): string => {
    const r = realpathBestEffort(ws).replace(/\\/g, '/').replace(/\/+$/, '')
    return process.platform === 'win32' ? r.toLowerCase() : r
  }
  const turnKey = (sid: string, branchId: string): string => `${sid}\u0000${branchId}`
  return {
    getLastSharedWriter: (ws) => lastWriterByWs.get(wsKey(ws)) ?? 'main',
    setLastSharedWriter: (ws, branchId) => { lastWriterByWs.set(wsKey(ws), branchId) },
    getPreTurnFingerprint: (sid, b) => preTurnFp.get(turnKey(sid, b)),
    setPreTurnFingerprint: (sid, b, hash) => { preTurnFp.set(turnKey(sid, b), hash) },
    clearPreTurnFingerprint: (sid, b) => { preTurnFp.delete(turnKey(sid, b)) },
    recordTurnFingerprint: (sid, b, seq, hash) => {
      let list = turnFps.get(sid)
      if (!list) {
        list = []
        turnFps.set(sid, list)
      }
      const idx = list.findIndex((e) => e.branchId === b && e.seq === seq)
      if (idx >= 0) list[idx] = { branchId: b, seq, hash }
      else list.push({ branchId: b, seq, hash })
      if (list.length > 200) list.splice(0, list.length - 200)
    },
    getTurnFingerprint: (sid, b, atSeq) => {
      const list = turnFps.get(sid)
      if (!list) return null
      let bestSeq = -Infinity
      let bestHash: string | null = null
      for (const e of list) {
        if (e.branchId === b && e.seq <= atSeq && e.seq >= bestSeq) {
          bestSeq = e.seq
          bestHash = e.hash
        }
      }
      return bestHash
    },
    clearSession: (sid) => {
      const prefix = `${sid}\u0000`
      for (const key of [...preTurnFp.keys()]) {
        if (key.startsWith(prefix)) preTurnFp.delete(key)
      }
      turnFps.delete(sid)
    },
  }
}

export interface DriftCheckDetails {
  sessionId: string
  branchId: string
  baseFingerprint: string
  currentFingerprint: string
  baseSnapshotId: string | null
  baseGitHead: string | null
  isGitRepo: boolean
  activeWorktreeCount: number
  maxWorktrees: number
  availableActions: {
    adoptCurrent: { available: true }
    spawnWorktree: { available: boolean; reason?: string }
    undoToBase: { available: boolean; reason?: string }
  }
}

export interface EvaluateDriftInput {
  sessionId: string
  branchId: string
  workspace: string
  canvasStore?: CanvasLayoutStore
  journalForkMeta?: {
    mode?: 'readonly-think' | 'workspace-write'
    baseSnapshotId?: string | null
    baseWorkspaceFingerprint?: string | null
    baseGitHead?: string | null
  }
  taskId: TaskId | null
  lastSharedWriterBranch: string
  env?: NodeJS.ProcessEnv
}

export function buildDriftDetails(input: {
  sessionId: string
  branchId: string
  workspace: string
  baseFingerprint: string
  currentFingerprint: string
  baseSnapshotId: string | null
  baseGitHead: string | null
  taskId: TaskId | null
  canvasStore?: CanvasLayoutStore
  env?: NodeJS.ProcessEnv
}): DriftCheckDetails {
  const env = input.env ?? process.env
  const isGitRepo = detectGitRepoRoot(input.workspace) !== undefined
  const activeWorktreeCount = input.canvasStore?.listActiveWorktrees(input.workspace).length ?? 0
  const maxWorktrees = maxWriteWorktreesFromEnv(env)
  const wtDisabled = isWriteWorktreeDisabled(env)

  let spawnWtAvail = true
  let spawnWtReason: string | undefined
  if (wtDisabled) {
    spawnWtAvail = false
    spawnWtReason = '已通过 VOIDIA_DISABLE_WRITE_WORKTREE=1 禁用写工作树'
  } else if (!isGitRepo) {
    spawnWtAvail = false
    spawnWtReason = '当前工作区不是 Git 仓库，无法创建独立 git worktree；请选择「继承当前磁盘」或「M3-3 显式回退」'
  } else if (activeWorktreeCount >= maxWorktrees) {
    spawnWtAvail = false
    spawnWtReason = `当前工作区活跃写工作树已达上限（${activeWorktreeCount}/${maxWorktrees}），请先回收旧工作树`
  }

  let undoAvail = true
  let undoReason: string | undefined
  if (!input.taskId || !input.baseSnapshotId) {
    undoAvail = false
    undoReason = !input.taskId
      ? '当前会话未绑定任务，无可用 M3-3 账本快照'
      : '当前写分叉缺少基线快照锚点，无法执行 M3-3 磁盘回退'
  }

  return {
    sessionId: input.sessionId,
    branchId: input.branchId,
    baseFingerprint: input.baseFingerprint,
    currentFingerprint: input.currentFingerprint,
    baseSnapshotId: input.baseSnapshotId,
    baseGitHead: input.baseGitHead,
    isGitRepo,
    activeWorktreeCount,
    maxWorktrees,
    availableActions: {
      adoptCurrent: { available: true },
      spawnWorktree: {
        available: spawnWtAvail,
        ...(spawnWtReason === undefined ? {} : { reason: spawnWtReason }),
      },
      undoToBase: {
        available: undoAvail,
        ...(undoReason === undefined ? {} : { reason: undoReason }),
      },
    },
  }
}

export function evaluateSharedBranchDrift(input: EvaluateDriftInput): {
  drifted: boolean
  currentFingerprint: string
  meta: CanvasBranchMetaRecord
  details?: DriftCheckDetails
} {
  const currentFingerprint = computeWorkspaceFingerprint(input.workspace).hash
  const stored = input.canvasStore?.getBranchMeta(input.sessionId, input.branchId) ?? null
  const forkMode = stored?.forkMode
    ?? input.journalForkMeta?.mode
    ?? (input.branchId === 'main' ? 'workspace-write' : 'readonly-think')
  const meta: CanvasBranchMetaRecord = stored ?? {
    sessionId: input.sessionId,
    branchId: input.branchId,
    anchorNodeId: null,
    forkMode,
    baseSnapshotId: input.journalForkMeta?.baseSnapshotId ?? null,
    baseWorkspaceFingerprint: input.journalForkMeta?.baseWorkspaceFingerprint ?? null,
    worktreePath: null,
    worktreeCreatedAtMs: null,
  }

  if (meta.forkMode !== 'workspace-write' || (meta.worktreePath !== null && meta.worktreePath.trim() !== '')) {
    return { drifted: false, currentFingerprint, meta }
  }

  const baseFp = meta.baseWorkspaceFingerprint
  if (!baseFp) {
    if (input.branchId === 'main') {
      const initialized: CanvasBranchMetaRecord = { ...meta, baseWorkspaceFingerprint: currentFingerprint }
      try { input.canvasStore?.upsertBranchMeta(initialized) } catch { /* ignore */ }
      return { drifted: false, currentFingerprint, meta: initialized }
    }
    return { drifted: false, currentFingerprint, meta }
  }

  if (baseFp === currentFingerprint) {
    return { drifted: false, currentFingerprint, meta }
  }

  if (input.branchId === 'main' && input.lastSharedWriterBranch === 'main') {
    const refreshed: CanvasBranchMetaRecord = { ...meta, baseWorkspaceFingerprint: currentFingerprint }
    try { input.canvasStore?.upsertBranchMeta(refreshed) } catch { /* ignore */ }
    return { drifted: false, currentFingerprint, meta: refreshed }
  }

  const details = buildDriftDetails({
    sessionId: input.sessionId,
    branchId: input.branchId,
    workspace: input.workspace,
    baseFingerprint: baseFp,
    currentFingerprint,
    baseSnapshotId: meta.baseSnapshotId ?? input.journalForkMeta?.baseSnapshotId ?? null,
    baseGitHead: input.journalForkMeta?.baseGitHead ?? null,
    taskId: input.taskId,
    ...(input.canvasStore !== undefined ? { canvasStore: input.canvasStore } : {}),
    ...(input.env !== undefined ? { env: input.env } : {}),
  })
  return { drifted: true, currentFingerprint, meta, details }
}

export async function resolveBranchDriftAction(input: {
  req: OwnerV2BranchDriftResolveRequest
  sessionId: string
  workspace: string
  canvasStore?: CanvasLayoutStore
  workspaceUndo?: WorkspaceUndoService
  ledger: Ledger
  tracker: WorkspaceDriftStateTracker
  journalForkMeta?: {
    anchorNodeId?: string | null
    mode?: 'readonly-think' | 'workspace-write'
    baseSnapshotId?: string | null
    baseWorkspaceFingerprint?: string | null
    baseGitHead?: string | null
  }
  sandboxBackend?: 'local' | 'appcontainer'
  env?: NodeJS.ProcessEnv
}): Promise<OwnerV2BranchDriftResolveResult> {
  const { req, sessionId, workspace, canvasStore, workspaceUndo, ledger, tracker, journalForkMeta } = input
  const env = input.env ?? process.env
  const task = ledger.taskForSession(sessionId)
  const stored = canvasStore?.getBranchMeta(sessionId, req.branchId) ?? null
  const currentMeta: CanvasBranchMetaRecord = stored ?? {
    sessionId,
    branchId: req.branchId,
    anchorNodeId: journalForkMeta?.anchorNodeId ?? null,
    forkMode: journalForkMeta?.mode ?? (req.branchId === 'main' ? 'workspace-write' : 'readonly-think'),
    baseSnapshotId: journalForkMeta?.baseSnapshotId ?? null,
    baseWorkspaceFingerprint: journalForkMeta?.baseWorkspaceFingerprint ?? null,
    worktreePath: null,
    worktreeCreatedAtMs: null,
  }

  const driftFail = (
    code: string,
    message: string,
    extra: Partial<OwnerV2BranchDriftResolveResult> = {},
  ): OwnerV2BranchDriftResolveResult => ({
    ok: false,
    code,
    action: req.action,
    sessionId,
    branchId: req.branchId,
    ...extra,
    message,
  })

  const spawnIsolatedWorktree = async (
    baseMeta: CanvasBranchMetaRecord,
  ): Promise<OwnerV2BranchDriftResolveResult> => {
    if (isWriteWorktreeDisabled(env)) {
      return driftFail('unavailable', '已通过 VOIDIA_DISABLE_WRITE_WORKTREE=1 禁用写工作树隔离。')
    }
    const repoRoot = detectGitRepoRoot(workspace)
    if (!repoRoot) {
      return driftFail('unavailable', '当前工作区不是 Git 仓库，无法创建独立 git worktree。')
    }
    const existingWt = canvasStore?.listActiveWorktrees(workspace) ?? []
    const maxWt = maxWriteWorktreesFromEnv(env)
    const alreadyMine = existingWt.some((w) => w.sessionId === sessionId && w.branchId === req.branchId)
    if (!alreadyMine && existingWt.length >= maxWt) {
      return driftFail('conflict', `当前工作区活跃写工作树已达上限（${existingWt.length}/${maxWt}），请先回收旧工作树后再创建。`)
    }

    const targetDir = join(workspace, '.voidia-subtask', safeWorktreeSlug(`${sessionId}-${req.branchId}`))
    const ref = journalForkMeta?.baseGitHead ?? 'HEAD'
    const wt = await createBranchWorktree({
      workspace,
      targetDir,
      ref,
      ...(input.sandboxBackend !== undefined ? { backend: input.sandboxBackend } : {}),
    })

    if (baseMeta.baseSnapshotId && workspaceUndo) {
      const mat = workspaceUndo.restoreSnapshotToDir(baseMeta.baseSnapshotId, wt.worktreePath)
      if (!mat.ok) {
        try { cleanupBranchWorktree(repoRoot, wt.worktreePath, { workspace, prune: true }) } catch { /* ignore */ }
        return driftFail('internal', `基线快照物化到工作树失败：${mat.error ?? 'unknown error'}`)
      }
    }

    const nowMs = Date.now()
    const nextMeta: CanvasBranchMetaRecord = {
      ...baseMeta,
      forkMode: 'workspace-write',
      worktreePath: wt.worktreePath,
      worktreeCreatedAtMs: nowMs,
    }
    canvasStore?.upsertBranchMeta(nextMeta)
    return {
      ok: true,
      action: req.action,
      sessionId,
      branchId: req.branchId,
      forkMode: 'workspace-write',
      baseWorkspaceFingerprint: nextMeta.baseWorkspaceFingerprint,
      baseSnapshotId: nextMeta.baseSnapshotId,
      baseGitHead: wt.headCommit,
      worktreePath: wt.worktreePath,
      worktreeCreatedAtMs: nowMs,
      message: `已为分支「${req.branchId}」创建独立写工作树：${wt.worktreePath}`,
    }
  }

  if (req.action === 'upgrade-to-write') {
    const fp = computeWorkspaceFingerprint(workspace).hash
    const gitHead = detectGitHead(workspace)
    let baseSnapshotId = currentMeta.baseSnapshotId
    if (!baseSnapshotId && task && workspaceUndo) {
      try {
        baseSnapshotId = workspaceUndo.captureManualSnapshot(task.id, `upgrade:${req.branchId}`).snapshotId
      } catch { /* unbound or snapshot unavailable */ }
    }
    const upgraded: CanvasBranchMetaRecord = {
      ...currentMeta,
      forkMode: 'workspace-write',
      baseWorkspaceFingerprint: fp,
      baseSnapshotId: baseSnapshotId ?? null,
    }
    if (req.createWorktree) {
      return await spawnIsolatedWorktree(upgraded)
    }
    canvasStore?.upsertBranchMeta(upgraded)
    return {
      ok: true,
      action: req.action,
      sessionId,
      branchId: req.branchId,
      forkMode: 'workspace-write',
      baseWorkspaceFingerprint: fp,
      baseSnapshotId: baseSnapshotId ?? null,
      baseGitHead: gitHead,
      worktreePath: upgraded.worktreePath,
      message: `分支「${req.branchId}」已升级为写分叉（基线指纹 ${fp.slice(0, 12)}）。`,
    }
  }

  if (req.action === 'adopt-current') {
    const fp = computeWorkspaceFingerprint(workspace).hash
    let nextSnapshotId = currentMeta.baseSnapshotId
    if (task && workspaceUndo) {
      try {
        nextSnapshotId = workspaceUndo.captureManualSnapshot(task.id, `adopt:${req.branchId}`).snapshotId
      } catch { /* ignore */ }
    }
    const nextMeta: CanvasBranchMetaRecord = {
      ...currentMeta,
      forkMode: 'workspace-write',
      baseWorkspaceFingerprint: fp,
      baseSnapshotId: nextSnapshotId ?? null,
    }
    canvasStore?.upsertBranchMeta(nextMeta)
    return {
      ok: true,
      action: req.action,
      sessionId,
      branchId: req.branchId,
      forkMode: 'workspace-write',
      baseWorkspaceFingerprint: fp,
      baseSnapshotId: nextSnapshotId ?? null,
      worktreePath: nextMeta.worktreePath,
      message: `分支「${req.branchId}」已继承当前磁盘状态并刷新基线指纹（${fp.slice(0, 12)}）。`,
    }
  }

  if (req.action === 'spawn-worktree') {
    return await spawnIsolatedWorktree(currentMeta)
  }

  if (!task || !currentMeta.baseSnapshotId || !workspaceUndo) {
    return driftFail(
      'unavailable',
      !task
        ? '当前会话未绑定任务，无法执行 M3-3 账本快照回退。'
        : '当前分支缺少基线快照锚点，无法执行 M3-3 磁盘回退。',
    )
  }
  const undoRes = workspaceUndo.performUndo(
    { kind: 'owner' },
    {
      taskId: task.id,
      snapshotId: currentMeta.baseSnapshotId,
      reason: req.reason ?? `branch.drift.resolve:undo-to-base:${req.branchId}`,
    },
  )
  if (!undoRes.ok) {
    return driftFail(undoRes.code ?? 'RESTORE_FAILED', undoRes.message, {
      ...(undoRes.blockedByIrreversible ? { blockedByIrreversible: true } : {}),
      ...(undoRes.irreversibleActions ? { irreversibleActions: undoRes.irreversibleActions } : {}),
    })
  }
  const newFp = computeWorkspaceFingerprint(workspace).hash
  const nextMeta: CanvasBranchMetaRecord = {
    ...currentMeta,
    forkMode: 'workspace-write',
    baseWorkspaceFingerprint: newFp,
  }
  canvasStore?.upsertBranchMeta(nextMeta)
  tracker.setLastSharedWriter(workspace, req.branchId)
  return {
    ok: true,
    action: req.action,
    sessionId,
    branchId: req.branchId,
    forkMode: 'workspace-write',
    baseWorkspaceFingerprint: newFp,
    baseSnapshotId: currentMeta.baseSnapshotId,
    ...(undoRes.preUndoSnapshotId !== undefined ? { preUndoSnapshotId: undoRes.preUndoSnapshotId } : {}),
    ...(undoRes.restoredCount !== undefined ? { restoredCount: undoRes.restoredCount } : {}),
    ...(undoRes.deletedCount !== undefined ? { deletedCount: undoRes.deletedCount } : {}),
    ...(undoRes.omittedCount !== undefined ? { omittedCount: undoRes.omittedCount } : {}),
    message: undoRes.message,
  }
}

export function cleanupBranchWorktreeAction(input: {
  sessionId: string
  branchId: string
  workspace: string
  canvasStore?: CanvasLayoutStore
}): OwnerV2BranchWorktreeCleanupResult {
  const { sessionId, branchId, workspace, canvasStore } = input
  const meta = canvasStore?.getBranchMeta(sessionId, branchId)
  if (!meta?.worktreePath) {
    return { sessionId, branchId, removed: false }
  }
  const repoRoot = detectGitRepoRoot(workspace) ?? workspace
  const res = cleanupBranchWorktree(repoRoot, meta.worktreePath, { workspace, prune: true })
  canvasStore?.upsertBranchMeta({
    ...meta,
    worktreePath: null,
    worktreeCreatedAtMs: null,
  })
  return {
    sessionId,
    branchId,
    removed: res.removed,
    ...(res.diff === undefined ? {} : { diff: res.diff }),
  }
}
