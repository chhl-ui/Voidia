/**
 * Owner Protocol v2.2 Stage 4 dashed draft card handlers:
 * `draft.propose`, `draft.confirm`, `draft.dismiss`, journal commit materialization,
 * and per-session cleanup.
 */
import { randomUUID } from 'node:crypto'
import type { CanvasLayoutStore, CanvasNodeRecord } from '../../canvas/index.ts'
import { formatUnknownError } from '../../core/error-text.ts'
import type { Event } from '../../engine/contracts.ts'
import { computeWorkspaceFingerprint } from '../execution/workspace-fingerprint.ts'
import { requireCanvasStore } from './owner-v2-canvas-handlers.ts'
import {
  captureWriteForkBaseline,
  checkSharedBranchDriftOrError,
  findLatestForkEvent,
  forkMetaFromEvent,
} from './owner-v2-fork-drift.ts'
import type {
  OwnerV2DraftConfirmRequest,
  OwnerV2DraftConfirmResult,
  OwnerV2DraftDismissRequest,
  OwnerV2DraftDismissResult,
  OwnerV2DraftProposeRequest,
  OwnerV2DraftProposeResult,
} from './owner-v2-protocol.ts'
import type {
  ClientConn,
  OwnerV2ServerCtx,
  OwnerV2SessionBinding,
} from './owner-v2-server-types.ts'
import {
  buildDraftCanvasNodes,
  buildDraftProposalPrompt,
  parseDraftBodyJson,
  parseDraftCardsBlock,
} from './owner-v2-stage4.ts'
import { buildSessionGraph, validateForkPoint } from './session-dag.ts'

interface PendingDraftProposal {
  sessionId: string
  groupId: string
  workspaceKey: string
  sourceBranch: string
  sourceSeq: number | null
  sourceTurnNodeId: string | null
  goal: string
  proposalBranch: string
  releaseReadonly?: () => void
}

function upsertDraftNode(
  store: CanvasLayoutStore,
  workspaceKey: string,
  target: CanvasNodeRecord,
  nextBody: Record<string, unknown>,
): void {
  store.patchLayout({
    workspaceKey,
    ops: [{
      op: 'node.upsert',
      node: {
        nodeId: target.nodeId,
        sessionId: target.sessionId,
        branchId: target.branchId,
        nodeKind: 'draft',
        title: target.title,
        bodyJson: JSON.stringify(nextBody),
        x: target.x,
        y: target.y,
        w: target.w,
        h: target.h,
        locked: target.locked,
        collapsed: target.collapsed,
        color: target.color,
        sensitivity: target.sensitivity,
      },
    }],
  })
}

export function createOwnerV2DraftHandlers(ctx: OwnerV2ServerCtx) {
  const pendingDraftProposals = new Map<string, PendingDraftProposal>()
  const draftProposeIdempotency = new Map<string, OwnerV2DraftProposeResult>()
  const draftConfirmIdempotency = new Map<string, OwnerV2DraftConfirmResult>()

  function clearSessionDrafts(sessionId: string): void {
    for (const [turnId, pending] of pendingDraftProposals) {
      if (pending.sessionId === sessionId) {
        pending.releaseReadonly?.()
        pendingDraftProposals.delete(turnId)
      }
    }
    const prefix = `${sessionId}:`
    for (const key of [...draftProposeIdempotency.keys()]) {
      if (key.startsWith(prefix)) draftProposeIdempotency.delete(key)
    }
    for (const key of [...draftConfirmIdempotency.keys()]) {
      if (key.startsWith(prefix)) draftConfirmIdempotency.delete(key)
    }
    ctx.draftReadonlyTracker.clearSession(sessionId)
  }

  function handleDraftTurnCommit(binding: OwnerV2SessionBinding, events: readonly Event[]): void {
    const store = ctx.options.canvas?.store
    for (const ev of events) {
      if (ev.kind === 'interrupted' || ev.kind === 'blocked') {
        const pend = pendingDraftProposals.get(ev.turnId)
        if (pend) {
          pend.releaseReadonly?.()
          pendingDraftProposals.delete(ev.turnId)
        }
      } else if (ev.kind === 'completed') {
        const pend = pendingDraftProposals.get(ev.turnId)
        if (!pend) continue
        pend.releaseReadonly?.()
        pendingDraftProposals.delete(ev.turnId)
        try {
          const turnEvs = binding.journal.turnEvents(ev.turnId)
          const settling = turnEvs.findLast((te) => te.kind === 'settling')
          const answerText = settling?.kind === 'settling' ? settling.text : ''
          const parsed = parseDraftCardsBlock(answerText, { allowBareJsonFallback: true })
          if (parsed.ok && store) {
            const nodes = buildDraftCanvasNodes({
              sessionId: pend.sessionId,
              groupId: pend.groupId,
              goal: parsed.goal || pend.goal,
              sourceBranch: pend.sourceBranch,
              sourceSeq: pend.sourceSeq,
              sourceTurnNodeId: pend.sourceTurnNodeId,
              cards: parsed.cards,
              nowMs: Date.now(),
            })
            store.patchLayout({
              workspaceKey: pend.workspaceKey,
              ops: nodes.map((node) => ({ op: 'node.upsert' as const, node })),
            })
            ctx.bus.recordStatePatch(binding.sessionId, {
              domain: 'canvas',
              op: 'draft.proposed',
              patch: {
                workspaceKey: pend.workspaceKey,
                groupId: pend.groupId,
                nodeIds: nodes.map((n) => n.nodeId),
                cardCount: nodes.length,
                usedFallback: parsed.usedFallback,
              },
              receipt: `已生成 ${nodes.length} 张待确认方案草案卡（未执行任何写操作）`,
              ts: Date.now(),
            })
          } else {
            ctx.bus.recordStatePatch(binding.sessionId, {
              domain: 'canvas',
              op: 'draft.parse-failed',
              patch: {
                workspaceKey: pend.workspaceKey,
                groupId: pend.groupId,
                error: parsed.ok ? 'canvas store unavailable' : parsed.error,
                rawPreview: answerText.slice(0, 240),
              },
              receipt: '草案卡解析失败（未执行任何操作）',
              ts: Date.now(),
            })
          }
        } catch { /* draft materialization never breaks journal commits */ }
      }
    }
  }

  function handleDraftDismiss(conn: ClientConn, req: OwnerV2DraftDismissRequest): void {
    const store = requireCanvasStore(ctx, conn, req.rpcId)
    if (!store) return
    const wsKey = req.workspaceKey ?? ctx.options.stage3?.defaultWorkspaceKey ?? ctx.options.canvas?.workspace ?? 'default'
    const snap = store.getLayout(wsKey)
    const target = snap.nodes.find((n) => n.nodeId === req.nodeId)
    if (!target || target.nodeKind !== 'draft') {
      ctx.transport.sendError(conn, req.rpcId, 'bad-request', `draft node not found: ${req.nodeId}`)
      return
    }
    const body = parseDraftBodyJson(target.bodyJson)
    if (!body) {
      ctx.transport.sendError(conn, req.rpcId, 'bad-request', `invalid draft payload: ${req.nodeId}`)
      return
    }
    if (body.status === 'expanded') {
      ctx.transport.sendError(conn, req.rpcId, 'conflict', `draft node already expanded: ${req.nodeId}`)
      return
    }
    upsertDraftNode(store, wsKey, target, {
      ...body,
      status: 'dismissed' as const,
      dismissReason: req.reason ?? null,
      updatedAtMs: Date.now(),
    })
    const firstSid = target.sessionId ?? ctx.defaultVisibleSessionId(conn)
    if (firstSid !== undefined) {
      ctx.bus.recordStatePatch(firstSid, {
        domain: 'canvas',
        op: 'draft.dismissed',
        patch: { workspaceKey: wsKey, nodeId: target.nodeId },
        receipt: `草案卡 ${target.title ?? target.nodeId} 已驳回`,
        ts: Date.now(),
      })
    }
    const out: OwnerV2DraftDismissResult = { nodeId: target.nodeId, status: 'dismissed' }
    ctx.transport.sendOk(conn, req.rpcId, out)
  }

  function handleDraftPropose(conn: ClientConn, binding: OwnerV2SessionBinding, req: OwnerV2DraftProposeRequest): void {
    const store = requireCanvasStore(ctx, conn, req.rpcId)
    if (!store) return
    const cached = draftProposeIdempotency.get(`${binding.sessionId}:${req.requestId}`)
    if (cached) {
      ctx.transport.sendOk(conn, req.rpcId, { ...cached, duplicate: true })
      return
    }
    const wsKey = req.workspaceKey ?? ctx.options.stage3?.defaultWorkspaceKey ?? binding.workspace ?? ctx.options.canvas?.workspace ?? 'default'
    const sourceBranch = req.sourceBranch ?? 'main'
    if (!binding.journal.hasBranch(sourceBranch)) {
      ctx.transport.sendError(conn, req.rpcId, 'bad-request', `sourceBranch "${sourceBranch}" does not exist`)
      return
    }
    const graphForDraft = buildSessionGraph({
      sessionId: binding.sessionId,
      journal: binding.journal,
      cursorSeq: ctx.bus.headSeq(),
    })
    const branchNodes = graphForDraft.nodes.filter((n) => n.branchId === sourceBranch && n.status === 'completed')
    const resolvedSeq = req.atSeq !== undefined
      ? req.atSeq
      : (branchNodes.length > 0 ? branchNodes.at(-1)!.latestSeq : null)
    const sourceTurnNode = resolvedSeq !== null
      ? branchNodes.find((n) => n.latestSeq === resolvedSeq || (n.userSeq <= resolvedSeq && resolvedSeq <= n.latestSeq))
      : undefined
    const sourceTurnNodeId = sourceTurnNode?.nodeId ?? null
    const groupId = `dg-${randomUUID().slice(0, 8)}`
    let proposalBranch = sourceBranch
    if (resolvedSeq !== null && validateForkPoint(binding.journal, sourceBranch, resolvedSeq).ok) {
      const draftBranchId = `draft-${groupId}`
      binding.journal.commit(binding.journal.head(), [{
        kind: 'fork',
        turnId: '',
        branch: draftBranchId,
        parent: resolvedSeq,
        source: sourceBranch,
        requestId: `${req.requestId}:fork`,
        mode: 'readonly-think',
        ...(sourceTurnNodeId ? { anchorNodeId: sourceTurnNodeId } : {}),
      }])
      binding.onBranchForked?.({ branchId: draftBranchId, sourceBranch, parentSeq: resolvedSeq })
      try {
        store.upsertBranchMeta({
          sessionId: binding.sessionId,
          branchId: draftBranchId,
          anchorNodeId: sourceTurnNodeId,
          forkMode: 'readonly-think',
          baseSnapshotId: null,
          baseWorkspaceFingerprint: null,
          worktreePath: null,
        })
      } catch { /* non-fatal */ }
      proposalBranch = draftBranchId
    }
    const releaseReadonly = ctx.draftReadonlyTracker.enter(binding.sessionId, proposalBranch)
    try {
      const promptText = buildDraftProposalPrompt({
        goal: req.goal,
        ...(req.contextHint !== undefined ? { contextHint: req.contextHint } : {}),
      })
      const enq = binding.actor.enqueue({
        requestId: req.requestId,
        text: promptText,
        branch: proposalBranch,
      })
      pendingDraftProposals.set(enq.turnId, {
        sessionId: binding.sessionId,
        groupId,
        workspaceKey: wsKey,
        sourceBranch,
        sourceSeq: resolvedSeq,
        sourceTurnNodeId,
        goal: req.goal,
        proposalBranch,
        releaseReadonly,
      })
      enq.run.catch(() => {
        const pend = pendingDraftProposals.get(enq.turnId)
        if (pend) {
          pend.releaseReadonly?.()
          pendingDraftProposals.delete(enq.turnId)
        }
      })
      const out: OwnerV2DraftProposeResult = {
        sessionId: binding.sessionId,
        groupId,
        branchId: proposalBranch,
        turnId: enq.turnId,
        readonlyEnforced: true,
      }
      draftProposeIdempotency.set(`${binding.sessionId}:${req.requestId}`, out)
      ctx.transport.sendOk(conn, req.rpcId, out)
    } catch (e) {
      releaseReadonly()
      ctx.transport.sendError(conn, req.rpcId, 'bad-request', formatUnknownError(e))
    }
  }

  function handleDraftConfirm(conn: ClientConn, binding: OwnerV2SessionBinding, req: OwnerV2DraftConfirmRequest): void {
    const store = requireCanvasStore(ctx, conn, req.rpcId)
    if (!store) return
    const cached = draftConfirmIdempotency.get(`${binding.sessionId}:${req.requestId}`)
    if (cached) {
      ctx.transport.sendOk(conn, req.rpcId, { ...cached, duplicate: true })
      return
    }
    const wsKey = req.workspaceKey ?? ctx.options.stage3?.defaultWorkspaceKey ?? binding.workspace ?? ctx.options.canvas?.workspace ?? 'default'
    const snap = store.getLayout(wsKey, binding.sessionId)
    const target = snap.nodes.find((n) => n.nodeId === req.nodeId)
    if (!target || target.nodeKind !== 'draft') {
      ctx.transport.sendError(conn, req.rpcId, 'bad-request', `draft node not found: ${req.nodeId}`)
      return
    }
    const body = parseDraftBodyJson(target.bodyJson)
    if (!body) {
      ctx.transport.sendError(conn, req.rpcId, 'bad-request', `invalid draft payload: ${req.nodeId}`)
      return
    }
    if (body.status !== 'pending' && body.status !== 'confirmed') {
      ctx.transport.sendError(conn, req.rpcId, 'conflict', `draft node is ${body.status} and cannot be confirmed again`)
      return
    }
    const forkMode = req.forkMode ?? body.forkMode ?? 'readonly-think'
    const execPrompt = req.promptOverride ?? body.prompt
    const wsForConfirm = binding.workspace ?? ctx.options.canvas?.workspace
    let targetBranch = body.sourceBranch
    let baseSnapshotId: string | undefined
    let baseWorkspaceFingerprint: string | undefined
    let baseGitHead: string | undefined
    const canForkFromSource = body.sourceSeq !== null && body.sourceSeq !== undefined
      && binding.journal.hasBranch(body.sourceBranch)
      && validateForkPoint(binding.journal, body.sourceBranch, body.sourceSeq).ok

    if (canForkFromSource && body.sourceSeq !== null && body.sourceSeq !== undefined) {
      const newBranchId = `draft-exec-${randomUUID().slice(0, 8)}`
      if (forkMode === 'workspace-write') {
        const baseline = captureWriteForkBaseline(ctx, binding, {
          sourceBranch: body.sourceBranch,
          atSeq: body.sourceSeq,
          newBranchId,
          workspace: wsForConfirm,
        })
        baseSnapshotId = baseline.baseSnapshotId
        baseWorkspaceFingerprint = baseline.baseWorkspaceFingerprint
        baseGitHead = baseline.baseGitHead
        if (wsForConfirm && wsForConfirm.trim() !== '') {
          const check = checkSharedBranchDriftOrError(ctx, conn, req.rpcId, binding, {
            branchId: newBranchId,
            workspace: wsForConfirm,
            journalForkMeta: {
              mode: forkMode,
              baseSnapshotId: baseSnapshotId ?? null,
              baseWorkspaceFingerprint: baseWorkspaceFingerprint ?? null,
              baseGitHead: baseGitHead ?? null,
            },
            message: () => '检测到工作区磁盘状态已相对于草案来源基线发生漂移，未展开执行。',
          })
          if (!check.ok) return
        }
      }
      binding.journal.commit(binding.journal.head(), [{
        kind: 'fork',
        turnId: '',
        branch: newBranchId,
        parent: body.sourceSeq,
        source: body.sourceBranch,
        requestId: `${req.requestId}:fork`,
        mode: forkMode,
        ...(body.sourceTurnNodeId ? { anchorNodeId: body.sourceTurnNodeId } : {}),
        ...(baseSnapshotId !== undefined ? { baseSnapshotId } : {}),
        ...(baseWorkspaceFingerprint !== undefined ? { baseWorkspaceFingerprint } : {}),
        ...(baseGitHead !== undefined ? { baseGitHead } : {}),
      }])
      binding.onBranchForked?.({ branchId: newBranchId, sourceBranch: body.sourceBranch, parentSeq: body.sourceSeq })
      try {
        store.upsertBranchMeta({
          sessionId: binding.sessionId,
          branchId: newBranchId,
          anchorNodeId: body.sourceTurnNodeId ?? null,
          forkMode,
          baseSnapshotId: baseSnapshotId ?? null,
          baseWorkspaceFingerprint: baseWorkspaceFingerprint ?? null,
          worktreePath: null,
        })
      } catch { /* non-fatal */ }
      targetBranch = newBranchId
    } else if (forkMode === 'workspace-write' && wsForConfirm && wsForConfirm.trim() !== '') {
      const forkEv = findLatestForkEvent(binding.journal.events(), targetBranch)
      const check = checkSharedBranchDriftOrError(ctx, conn, req.rpcId, binding, {
        branchId: targetBranch,
        workspace: wsForConfirm,
        ...(forkEv ? { journalForkMeta: forkMetaFromEvent(forkEv) } : {}),
        message: () => `检测到工作区磁盘状态已相对于分支「${targetBranch}」基线发生漂移，未展开执行。`,
      })
      if (!check.ok) return
    }

    if (wsForConfirm && wsForConfirm.trim() !== '' && forkMode === 'workspace-write') {
      ctx.driftTracker.setPreTurnFingerprint(binding.sessionId, targetBranch, computeWorkspaceFingerprint(wsForConfirm).hash)
    }
    const enq = binding.actor.enqueue({
      requestId: req.requestId,
      text: execPrompt,
      branch: targetBranch,
    })
    enq.run.catch(() => {})
    upsertDraftNode(store, wsKey, target, {
      ...body,
      status: 'expanded' as const,
      forkMode,
      expandedBranchId: targetBranch,
      expandedTurnId: enq.turnId,
      updatedAtMs: Date.now(),
    })
    ctx.bus.recordStatePatch(binding.sessionId, {
      domain: 'canvas',
      op: 'draft.expanded',
      patch: { workspaceKey: wsKey, nodeId: target.nodeId, branchId: targetBranch, turnId: enq.turnId, forkMode },
      receipt: `已确认并展开草案「${target.title ?? target.nodeId}」至分支 ${targetBranch}`,
      ts: Date.now(),
    })
    const out: OwnerV2DraftConfirmResult = {
      sessionId: binding.sessionId,
      nodeId: target.nodeId,
      branchId: targetBranch,
      turnId: enq.turnId,
      forkMode,
      status: 'expanded',
    }
    draftConfirmIdempotency.set(`${binding.sessionId}:${req.requestId}`, out)
    ctx.transport.sendOk(conn, req.rpcId, out)
  }

  return {
    clearSessionDrafts,
    handleDraftTurnCommit,
    handleDraftDismiss,
    handleDraftPropose,
    handleDraftConfirm,
  }
}
