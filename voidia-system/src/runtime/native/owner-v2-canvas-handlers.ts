/**
 * Owner Protocol v2.2 canvas layout, branch drift resolution, worktree cleanup,
 * and M5-3 lineage impact/recompute RPC handlers.
 */
import { CanvasLayoutError, type CanvasLayoutPatchOp, type CanvasLayoutStore } from '../../canvas/index.ts'
import { sha256hex } from '../../chain/index.ts'
import { formatUnknownError } from '../../core/error-text.ts'
import { findLatestForkEvent, forkMetaFromEvent } from './owner-v2-fork-drift.ts'
import type {
  OwnerV2BranchDriftResolveRequest,
  OwnerV2BranchWorktreeCleanupRequest,
  OwnerV2CanvasLayoutGetRequest,
  OwnerV2CanvasLayoutPatchRequest,
  OwnerV2CanvasLayoutResetRequest,
  OwnerV2LineageImpactRequest,
  OwnerV2LineageRecomputeRequest,
} from './owner-v2-protocol.ts'
import type { ClientConn, OwnerV2ServerCtx } from './owner-v2-server-types.ts'
import {
  NON_PATH_REF_PREFIX,
  cleanupBranchWorktreeAction,
  computeLineageCanvasImpact,
  enrichArtifactPinNode,
  resolveBranchDriftAction,
  runOwnerLineageRecompute,
  validateWorkspacePathBounds,
} from './owner-v2-stage3.ts'
import { buildSessionGraph } from './session-dag.ts'

const CANVAS_PATH_KEYS = new Set(['path', 'filePath', 'relPath', 'sourcePath', 'anchorPath', 'artifactPath'])

function collectCanvasPaths(val: unknown, out: string[], depth = 0): void {
  if (depth > 4 || val === null || typeof val !== 'object') return
  if (Array.isArray(val)) {
    for (const item of val) collectCanvasPaths(item, out, depth + 1)
    return
  }
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (CANVAS_PATH_KEYS.has(k) && typeof v === 'string' && v.trim() !== '') {
      out.push(v.trim())
    } else if (k === 'evidenceRefs' && Array.isArray(v)) {
      for (const ref of v) {
        if (typeof ref === 'string' && ref.trim() !== '') out.push(ref.trim())
      }
    } else if (k === 'attachments' && Array.isArray(v)) {
      for (const att of v) {
        if (att && typeof att === 'object' && !Array.isArray(att)) {
          const p = (att as Record<string, unknown>).path
          if (typeof p === 'string' && p.trim() !== '') out.push(p.trim())
        }
      }
    } else if (v && typeof v === 'object') {
      collectCanvasPaths(v, out, depth + 1)
    }
  }
}

export function requireCanvasStore(
  ctx: OwnerV2ServerCtx,
  conn: ClientConn,
  rpcId: string,
): CanvasLayoutStore | undefined {
  const canvas = ctx.options.canvas
  if (canvas?.error) {
    ctx.transport.sendError(conn, rpcId, 'unavailable', `canvas-layout.sqlite 损坏或不可读（原文件已保留，未覆写）：${canvas.error}`)
    return undefined
  }
  if (!canvas?.store) {
    ctx.transport.sendError(conn, rpcId, 'unavailable', 'canvas layout store not configured')
    return undefined
  }
  return canvas.store
}

function sanitizeCanvasPatchOps(
  ctx: OwnerV2ServerCtx,
  ops: readonly CanvasLayoutPatchOp[],
): { ok: true; ops: CanvasLayoutPatchOp[] } | { ok: false; message: string } {
  const canvas = ctx.options.canvas
  const ws = canvas?.workspace
  const protectedRoots = canvas?.protectedRoots ?? []
  const out: CanvasLayoutPatchOp[] = []
  for (const item of ops) {
    if (item.op !== 'node.upsert' || !item.node.bodyJson) {
      out.push(item)
      continue
    }
    let nextNode = item.node
    let parsed: unknown
    try {
      parsed = JSON.parse(item.node.bodyJson)
    } catch {
      out.push(item)
      continue
    }
    const refs: string[] = []
    collectCanvasPaths(parsed, refs)
    let forceLocalOnly = nextNode.sensitivity === 'local-only'
    if (ws && ws !== '') {
      for (const ref of refs) {
        if (NON_PATH_REF_PREFIX.test(ref)) continue
        const bounds = validateWorkspacePathBounds(ref, ws, protectedRoots)
        if (!bounds.ok) {
          return { ok: false, message: `canvas node path outside allowed workspace bounds: ${ref}` }
        }
        if (canvas?.checkLocalOnlyPath?.(bounds.abs)) forceLocalOnly = true
      }
    }
    if (nextNode.nodeKind === 'artifact') {
      const pinned = enrichArtifactPinNode(
        forceLocalOnly ? { ...nextNode, sensitivity: 'local-only' } : nextNode,
        ws,
        protectedRoots,
        canvas?.checkLocalOnlyPath,
      )
      if (!pinned.ok) return pinned
      nextNode = pinned.node
    } else if (forceLocalOnly) {
      nextNode = { ...nextNode, sensitivity: 'local-only' }
    }
    out.push({ op: 'node.upsert', node: nextNode })
  }
  return { ok: true, ops: out }
}

export function createOwnerV2CanvasHandlers(ctx: OwnerV2ServerCtx) {
  /** 同一时刻只跑一次隔离重算，避免多个客户端并发复制/执行把磁盘与事件循环拖垮。 */
  let lineageRecomputeInFlight = false

  function handleCanvasLayoutGet(conn: ClientConn, req: OwnerV2CanvasLayoutGetRequest): void {
    const store = requireCanvasStore(ctx, conn, req.rpcId)
    if (!store) return
    const snap = store.getLayout(req.workspaceKey, req.sessionId)
    if (req.sessionId !== undefined && conn.visibleSessions.has(req.sessionId)) {
      const target = ctx.sessions.get(req.sessionId)
      if (target) {
        const graph = buildSessionGraph({
          sessionId: target.sessionId,
          journal: target.journal,
          cursorSeq: ctx.bus.headSeq(),
        })
        const existingBranches = new Set(snap.branchMeta.map((b) => `${b.sessionId}:${b.branchId}`))
        for (const br of graph.branches) {
          const key = `${target.sessionId}:${br.branchId}`
          if (existingBranches.has(key)) continue
          existingBranches.add(key)
          snap.branchMeta.push({
            sessionId: target.sessionId,
            branchId: br.branchId,
            anchorNodeId: br.sourceBranchId && br.parentSeq !== undefined ? `turn:${target.sessionId}:${br.sourceBranchId}:${br.parentSeq}` : null,
            forkMode: br.forkMode ?? 'readonly-think',
            baseSnapshotId: br.baseSnapshotId ?? null,
            baseWorkspaceFingerprint: br.baseWorkspaceFingerprint ?? null,
            worktreePath: br.worktreePath ?? null,
            worktreeCreatedAtMs: br.worktreeCreatedAtMs ?? null,
            reclaimSuggested: br.worktreeReclaimSuggested === true,
          })
        }
      }
    }
    ctx.transport.sendOk(conn, req.rpcId, snap)
  }

  function handleCanvasLayoutPatch(conn: ClientConn, req: OwnerV2CanvasLayoutPatchRequest): void {
    const store = requireCanvasStore(ctx, conn, req.rpcId)
    if (!store) return
    const checked = sanitizeCanvasPatchOps(ctx, req.ops)
    if (!checked.ok) {
      ctx.transport.sendError(conn, req.rpcId, 'bad-request', checked.message)
      return
    }
    try {
      const res = store.patchLayout({
        workspaceKey: req.workspaceKey,
        ...(req.expectedUpdatedAtMs !== undefined ? { expectedUpdatedAtMs: req.expectedUpdatedAtMs } : {}),
        ops: checked.ops,
      })
      const firstSessionId = ctx.defaultVisibleSessionId(conn)
      if (firstSessionId !== undefined) {
        ctx.bus.recordStatePatch(firstSessionId, {
          domain: 'canvas',
          op: 'canvas.layout.patch',
          patch: { workspaceKey: req.workspaceKey, updatedAtMs: res.updatedAtMs, applied: res.applied },
          receipt: '画布布局已更新',
          ts: Date.now(),
        })
      }
      ctx.transport.sendOk(conn, req.rpcId, res)
    } catch (e) {
      if (e instanceof CanvasLayoutError) {
        ctx.transport.sendError(conn, req.rpcId, e.code, e.message)
      } else {
        ctx.transport.sendError(conn, req.rpcId, 'internal', formatUnknownError(e))
      }
    }
  }

  function handleCanvasLayoutReset(conn: ClientConn, req: OwnerV2CanvasLayoutResetRequest): void {
    const store = requireCanvasStore(ctx, conn, req.rpcId)
    if (!store) return
    try {
      const res = store.resetLayout(req.workspaceKey, req.scope)
      const firstSessionId = ctx.defaultVisibleSessionId(conn)
      if (firstSessionId !== undefined) {
        ctx.bus.recordStatePatch(firstSessionId, {
          domain: 'canvas',
          op: 'canvas.layout.reset',
          patch: { workspaceKey: req.workspaceKey, scope: req.scope, updatedAtMs: res.updatedAtMs, affected: res.affected },
          receipt: '画布布局已重置',
          ts: Date.now(),
        })
      }
      ctx.transport.sendOk(conn, req.rpcId, res)
    } catch (e) {
      if (e instanceof CanvasLayoutError) {
        ctx.transport.sendError(conn, req.rpcId, e.code, e.message)
      } else {
        ctx.transport.sendError(conn, req.rpcId, 'internal', formatUnknownError(e))
      }
    }
  }

  async function handleBranchDriftResolve(conn: ClientConn, req: OwnerV2BranchDriftResolveRequest): Promise<void> {
    const sid = req.sessionId ?? ctx.defaultVisibleSessionId(conn)
    if (!sid) {
      ctx.transport.sendError(conn, req.rpcId, 'session-not-visible', 'no active session available')
      return
    }
    const target = ctx.requireSession(conn, req.rpcId, sid)
    if (!target) return
    const ws = target.workspace ?? ctx.options.canvas?.workspace
    if (!ws || ws.trim() === '') {
      ctx.transport.sendError(conn, req.rpcId, 'unavailable', 'workspace not configured for branch drift resolution')
      return
    }
    const forkEv = findLatestForkEvent(target.journal.events(), req.branchId)
    const journalForkMeta = forkMetaFromEvent(forkEv)
    try {
      const res = await resolveBranchDriftAction({
        req,
        sessionId: target.sessionId,
        workspace: ws,
        ...(ctx.options.canvas?.store !== undefined ? { canvasStore: ctx.options.canvas.store } : {}),
        ...(ctx.options.stage3?.workspaceUndo !== undefined ? { workspaceUndo: ctx.options.stage3.workspaceUndo } : {}),
        ledger: target.ledger,
        tracker: ctx.driftTracker,
        ...(journalForkMeta !== undefined ? { journalForkMeta } : {}),
        ...(ctx.options.stage3?.sandboxBackend !== undefined ? { sandboxBackend: ctx.options.stage3.sandboxBackend } : {}),
      })
      if (res.ok) {
        ctx.bus.recordStatePatch(target.sessionId, {
          domain: 'canvas',
          op: `branch.drift.${req.action}`,
          patch: {
            sessionId: target.sessionId,
            branchId: req.branchId,
            forkMode: res.forkMode,
            worktreePath: res.worktreePath ?? null,
            baseWorkspaceFingerprint: res.baseWorkspaceFingerprint ?? null,
          },
          receipt: res.message,
          ts: Date.now(),
        })
        if (req.action === 'undo-to-base') {
          ctx.bus.recordStatePatch(target.sessionId, {
            domain: 'lineage',
            op: 'lineage.changed',
            patch: { sessionId: target.sessionId, branchId: req.branchId, reason: 'undo-to-base' },
            receipt: '工作区已回退，建议刷新血缘状态',
            ts: Date.now(),
          })
        }
      }
      ctx.transport.sendOk(conn, req.rpcId, res)
    } catch (e) {
      ctx.transport.sendError(conn, req.rpcId, 'internal', formatUnknownError(e))
    }
  }

  function handleBranchWorktreeCleanup(conn: ClientConn, req: OwnerV2BranchWorktreeCleanupRequest): void {
    const sid = req.sessionId ?? ctx.defaultVisibleSessionId(conn)
    if (!sid) {
      ctx.transport.sendError(conn, req.rpcId, 'session-not-visible', 'no active session available')
      return
    }
    const target = ctx.requireSession(conn, req.rpcId, sid)
    if (!target) return
    const ws = target.workspace ?? ctx.options.canvas?.workspace
    if (!ws || ws.trim() === '') {
      ctx.transport.sendError(conn, req.rpcId, 'unavailable', 'workspace not configured for worktree cleanup')
      return
    }
    try {
      const res = cleanupBranchWorktreeAction({
        sessionId: target.sessionId,
        branchId: req.branchId,
        workspace: ws,
        ...(ctx.options.canvas?.store !== undefined ? { canvasStore: ctx.options.canvas.store } : {}),
      })
      ctx.bus.recordStatePatch(target.sessionId, {
        domain: 'canvas',
        op: 'branch.worktree.cleanup',
        patch: {
          sessionId: target.sessionId,
          branchId: req.branchId,
          removed: res.removed,
          changedFiles: res.diff?.changedFiles ?? [],
        },
        receipt: res.removed ? `已回收分支「${req.branchId}」工作树` : `分支「${req.branchId}」无活跃工作树`,
        ts: Date.now(),
      })
      ctx.transport.sendOk(conn, req.rpcId, res)
    } catch (e) {
      ctx.transport.sendError(conn, req.rpcId, 'internal', formatUnknownError(e))
    }
  }

  function handleLineageImpact(conn: ClientConn, req: OwnerV2LineageImpactRequest): void {
    const firstSid = [...conn.visibleSessions].find((s) => ctx.sessions.has(s)) ?? ctx.sessions.keys().next().value
    const target = firstSid ? ctx.requireSession(conn, req.rpcId, firstSid) : undefined
    if (firstSid && !target) return
    const ws = target?.workspace ?? ctx.options.canvas?.workspace
    if (!target || !ws || ws.trim() === '') {
      ctx.transport.sendError(conn, req.rpcId, 'unavailable', 'lineage.impact requires an active session and workspace')
      return
    }
    const wsKey = req.workspaceKey ?? ctx.options.stage3?.defaultWorkspaceKey ?? ws
    try {
      const res = computeLineageCanvasImpact({
        req,
        ledger: target.ledger,
        ...(ctx.options.canvas?.store !== undefined ? { canvasStore: ctx.options.canvas.store } : {}),
        workspace: ws,
        workspaceKey: wsKey,
        protectedRoots: ctx.options.canvas?.protectedRoots ?? target.protectedRoots ?? [],
      })
      ctx.transport.sendOk(conn, req.rpcId, res)
    } catch (e) {
      ctx.transport.sendError(conn, req.rpcId, 'internal', formatUnknownError(e))
    }
  }

  async function handleLineageRecompute(conn: ClientConn, req: OwnerV2LineageRecomputeRequest): Promise<void> {
    const firstSid = [...conn.visibleSessions].find((s) => ctx.sessions.has(s)) ?? ctx.sessions.keys().next().value
    const target = firstSid ? ctx.requireSession(conn, req.rpcId, firstSid) : undefined
    if (firstSid && !target) return
    const ws = target?.workspace ?? ctx.options.canvas?.workspace
    if (!target || !ws || ws.trim() === '') {
      ctx.transport.sendError(conn, req.rpcId, 'unavailable', 'lineage.recompute requires an active session and workspace')
      return
    }
    if (lineageRecomputeInFlight) {
      ctx.transport.sendError(conn, req.rpcId, 'conflict', 'lineage.recompute 正在执行，请等待当前重算结束')
      return
    }
    lineageRecomputeInFlight = true
    try {
      const res = await runOwnerLineageRecompute({
        req,
        ledger: target.ledger,
        workspace: ws,
        protectedRoots: ctx.options.canvas?.protectedRoots ?? target.protectedRoots ?? [],
        ...(ctx.options.stage3?.runCommand !== undefined ? { runCommand: ctx.options.stage3.runCommand } : {}),
      })
      try {
        target.authority.auditLog.append({ kind: 'owner' }, {
          kind: 'lineage.recomputed',
          sessionId: target.sessionId,
          target: req.target,
          branchId: res.branchId,
          commandSha256: sha256hex(req.command),
          ok: res.ok,
          exitCode: res.exitCode ?? null,
          timedOut: res.timedOut === true,
          durationMs: res.durationMs ?? 0,
        })
      } catch (auditErr) {
        ctx.transport.sendError(conn, req.rpcId, 'internal', `审计写入失败：${formatUnknownError(auditErr)}`)
        return
      }
      if (res.ok) {
        ctx.bus.recordStatePatch(target.sessionId, {
          domain: 'lineage',
          op: 'lineage.recomputed',
          patch: {
            sessionId: target.sessionId,
            branchId: res.branchId,
            relativeTargetPath: res.relativeTargetPath,
            kept: res.kept,
            changed: res.changed === true,
            newSha256: res.newSha256 ?? null,
            numericDiffCount: res.numericDiffs.length,
            durationMs: res.durationMs ?? 0,
          },
          receipt: `隔离重算完成：${res.relativeTargetPath ?? req.target}（${res.changed === true ? '产物已变化' : '产物未变化'}；分支 ${res.branchId}）`,
          ts: Date.now(),
        })
      }
      ctx.transport.sendOk(conn, req.rpcId, res)
    } catch (e) {
      ctx.transport.sendError(conn, req.rpcId, 'bad-request', formatUnknownError(e))
    } finally {
      lineageRecomputeInFlight = false
    }
  }

  return {
    handleCanvasLayoutGet,
    handleCanvasLayoutPatch,
    handleCanvasLayoutReset,
    handleBranchDriftResolve,
    handleBranchWorktreeCleanup,
    handleLineageImpact,
    handleLineageRecompute,
  }
}
