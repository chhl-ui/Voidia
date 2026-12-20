/**
 * Shared fork-event lookup, write-fork baseline capture, pre-turn workspace drift check,
 * and post-turn drift commit handler extracted from `owner-v2-server.ts`.
 */
import type { Event } from '../../engine/contracts.ts'
import { computeWorkspaceFingerprint } from '../execution/workspace-fingerprint.ts'
import {
  detectGitHead,
  evaluateSharedBranchDrift,
  type DriftCheckDetails,
} from './owner-v2-stage3.ts'
import { buildSessionGraph } from './session-dag.ts'
import type {
  ClientConn,
  OwnerV2ServerCtx,
  OwnerV2SessionBinding,
} from './owner-v2-server-types.ts'

export type ForkJournalEvent = Extract<Event, { kind: 'fork' }>

export function findLatestForkEvent(
  events: readonly Event[],
  branchId: string,
): ForkJournalEvent | undefined {
  return events.findLast((e): e is ForkJournalEvent => e.kind === 'fork' && e.branch === branchId)
}

export function forkMetaFromEvent(forkEv: ForkJournalEvent | undefined) {
  if (!forkEv) return undefined
  return {
    anchorNodeId: forkEv.anchorNodeId ?? null,
    mode: forkEv.mode ?? 'readonly-think',
    baseSnapshotId: forkEv.baseSnapshotId ?? null,
    baseWorkspaceFingerprint: forkEv.baseWorkspaceFingerprint ?? null,
    baseGitHead: forkEv.baseGitHead ?? null,
  }
}

export function captureWriteForkBaseline(
  ctx: OwnerV2ServerCtx,
  binding: OwnerV2SessionBinding,
  opts: {
    sourceBranch: string
    atSeq: number
    newBranchId: string
    workspace: string | undefined
  },
): {
  baseSnapshotId?: string
  baseWorkspaceFingerprint?: string
  baseGitHead?: string
} {
  const { sourceBranch, atSeq, newBranchId, workspace } = opts
  const snaps = binding.listSnapshots?.()
  const graphForFork = buildSessionGraph({
    sessionId: binding.sessionId,
    journal: binding.journal,
    cursorSeq: ctx.bus.headSeq(),
    ...(snaps !== undefined ? { snapshots: snaps } : {}),
  })
  const sourceNodes = graphForFork.nodes.filter((n) => n.branchId === sourceBranch)
  const latestSourceSeq = sourceNodes.reduce((max, n) => Math.max(max, n.latestSeq), 0)
  const atTip = atSeq >= latestSourceSeq

  let baseSnapshotId: string | undefined
  if (atTip && binding.captureForkSnapshot) {
    baseSnapshotId = binding.captureForkSnapshot(newBranchId)
  } else if (!atTip) {
    const histNode = sourceNodes.find((n) => n.latestSeq === atSeq)
      ?? sourceNodes.find((n) => n.userSeq <= atSeq && atSeq <= n.latestSeq)
    baseSnapshotId = histNode?.snapshotId ?? undefined
  }
  if (!baseSnapshotId && atTip) {
    baseSnapshotId = snaps && snaps.length > 0 ? snaps.at(-1)!.snapshotId : undefined
  }

  let baseWorkspaceFingerprint: string | undefined
  let baseGitHead: string | undefined
  if (workspace && workspace.trim() !== '') {
    baseGitHead = detectGitHead(workspace) ?? undefined
    if (atTip) {
      baseWorkspaceFingerprint = computeWorkspaceFingerprint(workspace).hash
    } else {
      const recordedFp = ctx.options.canvas?.store?.getTurnFingerprint(binding.sessionId, sourceBranch, atSeq)
        ?? ctx.driftTracker.getTurnFingerprint(binding.sessionId, sourceBranch, atSeq)
      const snapFp = !recordedFp && baseSnapshotId && ctx.options.stage3?.workspaceUndo
        ? ctx.options.stage3.workspaceUndo.getSnapshotFingerprint(baseSnapshotId)
        : null
      baseWorkspaceFingerprint = recordedFp ?? snapFp ?? `historical:${baseSnapshotId ?? `${sourceBranch}@${atSeq}`}`
    }
  }

  return {
    ...(baseSnapshotId !== undefined ? { baseSnapshotId } : {}),
    ...(baseWorkspaceFingerprint !== undefined ? { baseWorkspaceFingerprint } : {}),
    ...(baseGitHead !== undefined ? { baseGitHead } : {}),
  }
}

export function checkSharedBranchDriftOrError(
  ctx: OwnerV2ServerCtx,
  conn: ClientConn,
  rpcId: string,
  binding: OwnerV2SessionBinding,
  opts: {
    branchId: string
    workspace: string
    journalForkMeta?: {
      mode?: 'readonly-think' | 'workspace-write'
      baseSnapshotId?: string | null
      baseWorkspaceFingerprint?: string | null
      baseGitHead?: string | null
    }
    message: (details: DriftCheckDetails) => string
    extraDetails?: Record<string, unknown>
  },
): { ok: true; currentFingerprint: string } | { ok: false } {
  const task = binding.ledger.taskForSession(binding.sessionId)
  const drift = evaluateSharedBranchDrift({
    sessionId: binding.sessionId,
    branchId: opts.branchId,
    workspace: opts.workspace,
    ...(ctx.options.canvas?.store !== undefined ? { canvasStore: ctx.options.canvas.store } : {}),
    ...(opts.journalForkMeta !== undefined ? { journalForkMeta: opts.journalForkMeta } : {}),
    taskId: task?.id ?? null,
    lastSharedWriterBranch: ctx.driftTracker.getLastSharedWriter(opts.workspace),
  })
  if (drift.drifted && drift.details) {
    ctx.transport.sendError(
      conn,
      rpcId,
      'workspace-drift',
      opts.message(drift.details),
      {
        ...(drift.details as unknown as Record<string, unknown>),
        ...(opts.extraDetails ?? {}),
      },
    )
    return { ok: false }
  }
  return { ok: true, currentFingerprint: drift.currentFingerprint }
}

export function handlePostTurnDriftCommit(
  ctx: OwnerV2ServerCtx,
  binding: OwnerV2SessionBinding,
  events: readonly Event[],
): void {
  const ws = binding.workspace ?? ctx.options.canvas?.workspace
  if (!ws || ws.trim() === '') return
  if (!events.some((e) => e.kind === 'completed')) return
  try {
    const allEvents = binding.journal.events()
    const completedTurns = events.filter((e) => e.kind === 'completed')
    for (const done of completedTurns) {
      const accepted = allEvents.find((e) => e.kind === 'accepted' && e.turnId === done.turnId)
      const branchId = accepted?.kind === 'accepted' ? accepted.branch : 'main'
      const meta = ctx.options.canvas?.store?.getBranchMeta(binding.sessionId, branchId) ?? null
      if (meta?.worktreePath) {
        ctx.driftTracker.clearPreTurnFingerprint(binding.sessionId, branchId)
        continue
      }
      const afterFp = computeWorkspaceFingerprint(ws).hash
      const beforeFp = ctx.driftTracker.getPreTurnFingerprint(binding.sessionId, branchId)
        ?? meta?.baseWorkspaceFingerprint
        ?? undefined
      ctx.driftTracker.clearPreTurnFingerprint(binding.sessionId, branchId)
      ctx.driftTracker.recordTurnFingerprint(binding.sessionId, branchId, done.seq, afterFp)
      try { ctx.options.canvas?.store?.recordTurnFingerprint(binding.sessionId, branchId, done.seq, afterFp) } catch { /* ignore */ }
      if (beforeFp !== undefined && afterFp !== beforeFp) {
        ctx.driftTracker.setLastSharedWriter(ws, branchId)
        const forkEv = findLatestForkEvent(allEvents, branchId)
        const forkMode = meta?.forkMode
          ?? (forkEv ? (forkEv.mode ?? 'readonly-think') : (branchId === 'main' ? 'workspace-write' : 'readonly-think'))
        ctx.options.canvas?.store?.upsertBranchMeta({
          sessionId: binding.sessionId,
          branchId,
          anchorNodeId: meta?.anchorNodeId ?? (forkEv ? (forkEv.anchorNodeId ?? null) : null),
          forkMode,
          baseSnapshotId: meta?.baseSnapshotId ?? (forkEv ? (forkEv.baseSnapshotId ?? null) : null),
          baseWorkspaceFingerprint: afterFp,
          worktreePath: null,
        })
        ctx.bus.recordStatePatch(binding.sessionId, {
          domain: 'lineage',
          op: 'lineage.changed',
          patch: { sessionId: binding.sessionId, branchId, workspaceFingerprint: afterFp },
          receipt: '工作区文件已更新，建议刷新血缘状态',
          ts: Date.now(),
        })
      }
    }
  } catch { /* observer never breaks journal commits */ }
}
