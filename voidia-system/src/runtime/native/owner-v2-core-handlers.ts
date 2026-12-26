/**
 * Core Owner Protocol v2 RPC handlers:
 * hello, snapshot, subscribe, stop, domain.{query,mutate}, session.{switch,new,graph,bodies,fork},
 * branch.synthesize, turn.{submit,steer}, approval.answer, task.verify, and approval/snapshot queries.
 */
import { randomUUID } from 'node:crypto'
import { canonicalJson } from '../../chain/index.ts'
import { formatUnknownError } from '../../core/error-text.ts'
import { computeApprovalId, type PendingApprovalDescriptor } from './owner-v2-bus.ts'
import {
  captureWriteForkBaseline,
  checkSharedBranchDriftOrError,
  findLatestForkEvent,
  forkMetaFromEvent,
} from './owner-v2-fork-drift.ts'
import {
  OWNER_V2_CAPABILITIES,
  OWNER_V2_MAJOR,
  OWNER_V2_MINOR,
  buildApprovalDecisionSummary,
  type OwnerV2ApprovalAnswerRequest,
  type OwnerV2BranchSynthesizeRequest,
  type OwnerV2BranchSynthesizeResult,
  type OwnerV2DomainMutateRequest,
  type OwnerV2DomainMutateResult,
  type OwnerV2DomainQueryRequest,
  type OwnerV2DomainQueryResult,
  type OwnerV2HelloRequest,
  type OwnerV2HelloResult,
  type OwnerV2SessionBodiesRequest,
  type OwnerV2SessionForkRequest,
  type OwnerV2SessionForkResult,
  type OwnerV2SessionGraphRequest,
  type OwnerV2SessionNewRequest,
  type OwnerV2SessionNewResult,
  type OwnerV2SessionSnapshot,
  type OwnerV2SessionSwitchRequest,
  type OwnerV2SessionSwitchResult,
  type OwnerV2SnapshotResult,
  type OwnerV2StopRequest,
  type OwnerV2SubscribeRequest,
  type OwnerV2TaskVerifyRequest,
  type OwnerV2TurnSteerRequest,
  type OwnerV2TurnSubmitRequest,
} from './owner-v2-protocol.ts'
import {
  DEFAULT_PAGE_SIZE,
  domainErrorCode,
  effectArgsDigest,
  effectToolName,
} from './owner-v2-server-helpers.ts'
import type {
  ClientConn,
  OwnerV2ServerCtx,
  OwnerV2SessionBinding,
  SubscriptionState,
} from './owner-v2-server-types.ts'
import { NON_PATH_REF_PREFIX, validateWorkspacePathBounds } from './owner-v2-stage3.ts'
import {
  buildSessionGraph,
  readSessionBodies,
  validateForkPoint,
  validateSynthesisSources,
} from './session-dag.ts'

export function createOwnerV2CoreHandlers(ctx: OwnerV2ServerCtx) {
  function resolvePendingApproval(binding: OwnerV2SessionBinding, turnId: string): PendingApprovalDescriptor | undefined {
    const events = binding.journal.events()
    const last = events.findLast((e) => e.turnId === turnId)
    if (last?.kind !== 'blocked' || last.reason !== 'approval') return undefined
    const effect = binding.pending(turnId)
    if (!effect || effect.calculation) return undefined
    const task = binding.ledger.taskForSession(binding.sessionId)
    if (!task || task.id !== effect.taskId || task.revision !== effect.revision) return undefined
    if (binding.ledger.steps(task.id).some((s) => s.stepNo === effect.stepNo)) return undefined
    const argsDigest = effectArgsDigest(effect)
    const tool = effectToolName(effect)
    const approvalId = computeApprovalId({
      epoch: ctx.bus.epoch(),
      sessionId: binding.sessionId,
      turnId,
      effectId: effect.id,
      argsDigest,
      taskRevision: task.revision,
    })
    return {
      approvalId,
      callId: effect.callId,
      turnId,
      effectId: effect.id,
      taskId: effect.taskId,
      stepNo: effect.stepNo,
      taskRevision: task.revision,
      tool,
      argsDigest,
      capabilities: [`tool:${tool}`],
      reason: 'owner approval required',
    }
  }

  function listPendingApprovals(binding: OwnerV2SessionBinding): PendingApprovalDescriptor[] {
    const events = binding.journal.events()
    const turnIds = [...new Set(events.filter((e) => e.kind === 'blocked' && e.reason === 'approval').map((e) => e.turnId))]
    const out: PendingApprovalDescriptor[] = []
    const seen = new Set<string>()
    for (const turnId of turnIds) {
      const desc = resolvePendingApproval(binding, turnId)
      if (desc && !ctx.rejectedApprovals.has(desc.approvalId) && !seen.has(desc.approvalId)) {
        seen.add(desc.approvalId)
        out.push(desc)
      }
    }
    if (binding.liveApproval) {
      for (const desc of binding.liveApproval.listPending()) {
        if (!ctx.rejectedApprovals.has(desc.approvalId) && !seen.has(desc.approvalId)) {
          seen.add(desc.approvalId)
          out.push(desc)
        }
      }
    }
    return out
  }

  function buildSnapshot(conn: ClientConn): OwnerV2SnapshotResult {
    const sessionSnapshots: OwnerV2SessionSnapshot[] = []
    for (const sid of conn.visibleSessions) {
      const binding = ctx.sessions.get(sid)
      if (!binding) continue
      const task = binding.ledger.taskForSession(sid)
      const pendingApprovals = listPendingApprovals(binding).map((p) => ({
        approvalId: p.approvalId,
        turnId: p.turnId,
        effectId: p.effectId,
        argsDigest: p.argsDigest,
        tool: p.tool,
        stepNo: p.stepNo,
        taskRevision: p.taskRevision,
        decisionSummary: buildApprovalDecisionSummary(p),
      }))
      sessionSnapshots.push({
        sessionId: sid,
        activeTurnId: binding.actor.activeTurnId ?? null,
        task: task
          ? { id: task.id, phase: task.phase, revision: task.revision, objective: task.objective }
          : null,
        pendingApprovals,
        historyCount: binding.history('main').length,
      })
    }
    return {
      epoch: ctx.bus.epoch(),
      retentionFloor: ctx.bus.retentionFloor(),
      cursorSeq: ctx.bus.headSeq(),
      sessions: sessionSnapshots,
    }
  }

  function handleHello(conn: ClientConn, req: OwnerV2HelloRequest): void {
    if (req.major !== OWNER_V2_MAJOR) {
      ctx.transport.sendError(conn, req.rpcId, 'incompatible-version',
        `unsupported major version ${req.major}; server requires ${OWNER_V2_MAJOR}`, {
          serverMajor: OWNER_V2_MAJOR,
          serverMinor: OWNER_V2_MINOR,
        })
      return
    }
    const requested = req.capabilities ?? []
    const unsupported = requested.filter((c) => !ctx.capabilitySet.has(c))
    if (unsupported.length > 0) {
      ctx.transport.sendError(conn, req.rpcId, 'unsupported-capability',
        `unsupported capabilities: ${unsupported.join(', ')}`, { unsupported })
      return
    }
    conn.handshaken = true
    const result: OwnerV2HelloResult = {
      major: OWNER_V2_MAJOR,
      minor: OWNER_V2_MINOR,
      capabilities: OWNER_V2_CAPABILITIES,
      epoch: ctx.bus.epoch(),
      retentionFloor: ctx.bus.retentionFloor(),
      highWaterSeq: ctx.bus.headSeq(),
      visibleSessions: [...conn.visibleSessions],
    }
    ctx.transport.sendOk(conn, req.rpcId, result)
  }

  function handleSnapshot(conn: ClientConn, rpcId: string): void {
    ctx.transport.sendOk(conn, rpcId, buildSnapshot(conn))
  }

  async function handleDomainQuery(conn: ClientConn, req: OwnerV2DomainQueryRequest): Promise<void> {
    if (ctx.options.domain?.query === undefined) {
      ctx.transport.sendError(conn, req.rpcId, 'unsupported-capability', 'domain.query is not exposed by this server')
      return
    }
    try {
      const result = await ctx.options.domain.query(req.what, req.args)
      if (!result.ok) {
        ctx.transport.sendError(conn, req.rpcId, domainErrorCode(result.code), result.message, { what: req.what })
        return
      }
      const data: OwnerV2DomainQueryResult = { what: req.what, data: result.data }
      ctx.transport.sendOk(conn, req.rpcId, data)
    } catch (e) {
      ctx.transport.sendError(conn, req.rpcId, 'internal', formatUnknownError(e), { what: req.what })
    }
  }

  async function handleDomainMutate(conn: ClientConn, req: OwnerV2DomainMutateRequest): Promise<void> {
    if (ctx.options.domain?.mutate === undefined) {
      ctx.transport.sendError(conn, req.rpcId, 'unsupported-capability', 'domain.mutate is not exposed by this server')
      return
    }
    try {
      const result = await ctx.options.domain.mutate(req.op, req.args)
      if (!result.ok) {
        ctx.transport.sendError(conn, req.rpcId, domainErrorCode(result.code), result.message, { op: req.op })
        return
      }
      const data: OwnerV2DomainMutateResult = { op: req.op, data: result.data, receipt: result.receipt }
      ctx.transport.sendOk(conn, req.rpcId, data)
    } catch (e) {
      ctx.transport.sendError(conn, req.rpcId, 'internal', formatUnknownError(e), { op: req.op })
    }
  }

  async function handleSessionSwitch(conn: ClientConn, req: OwnerV2SessionSwitchRequest): Promise<void> {
    if (!ctx.checkEpoch(conn, req.rpcId, req.expectedEpoch)) return
    const mayResume = ctx.options.authorizeConnection === undefined
      && ctx.options.sessionControl?.canResume?.(req.sessionId) === true
    if (!conn.visibleSessions.has(req.sessionId) && !mayResume) {
      ctx.transport.sendError(conn, req.rpcId, 'session-not-visible', `session "${req.sessionId}" is not visible to this connection`)
      return
    }
    if (ctx.options.sessionControl?.switch === undefined) {
      ctx.transport.sendError(conn, req.rpcId, 'unsupported-capability', 'session.switch is not exposed by this server')
      return
    }
    try {
      const result = await ctx.options.sessionControl.switch(req.sessionId)
      if (!result.ok) {
        ctx.transport.sendError(conn, req.rpcId, domainErrorCode(result.code), result.message)
        return
      }
      const data: OwnerV2SessionSwitchResult = { sessionId: req.sessionId, switched: result.switched }
      ctx.transport.sendOk(conn, req.rpcId, data)
    } catch (e) {
      ctx.transport.sendError(conn, req.rpcId, 'internal', formatUnknownError(e))
    }
  }

  async function handleSessionNew(conn: ClientConn, req: OwnerV2SessionNewRequest): Promise<void> {
    if (!ctx.checkEpoch(conn, req.rpcId, req.expectedEpoch)) return
    if (ctx.options.sessionControl?.create === undefined) {
      ctx.transport.sendError(conn, req.rpcId, 'unsupported-capability', 'session.new is not exposed by this server')
      return
    }
    try {
      const result = await ctx.options.sessionControl.create()
      if (!result.ok) {
        ctx.transport.sendError(conn, req.rpcId, domainErrorCode(result.code), result.message)
        return
      }
      const data: OwnerV2SessionNewResult = { sessionId: result.sessionId, created: true }
      ctx.transport.sendOk(conn, req.rpcId, data)
    } catch (e) {
      ctx.transport.sendError(conn, req.rpcId, 'internal', formatUnknownError(e))
    }
  }

  function handleSubscribe(conn: ClientConn, req: OwnerV2SubscribeRequest): void {
    if (!ctx.checkEpoch(conn, req.rpcId, req.expectedEpoch)) return
    const floor = ctx.bus.retentionFloor()
    if (req.afterSeq < floor) {
      ctx.transport.sendError(conn, req.rpcId, 'cursor-expired',
        `cursor ${req.afterSeq} is behind retention floor ${floor}; fetch a scoped snapshot`, {
          retentionFloor: floor,
          epoch: ctx.bus.epoch(),
        })
      return
    }
    ctx.transport.stopSubscription(conn)
    // §8 ordering: register durable commit wakeup BEFORE capturing high-water H.
    const sub: SubscriptionState = {
      epoch: req.expectedEpoch,
      cursor: req.afterSeq,
      deliveredSeq: req.afterSeq,
      highWaterSeq: 0,
      pageSize: req.pageSize ?? DEFAULT_PAGE_SIZE,
      syncedSent: false,
      dirty: false,
      pumping: false,
      stopped: false,
      unsubscribeCommit: () => {},
      unsubscribeEpoch: () => {},
    }
    sub.unsubscribeCommit = ctx.bus.onCommit((_seq, epoch) => {
      if (sub.stopped || conn.closed || epoch !== sub.epoch) return
      sub.dirty = true
      ctx.transport.pumpSubscription(conn, sub)
    })
    sub.unsubscribeEpoch = ctx.bus.onEpochChange(() => {
      sub.stopped = true
    })
    const highWaterSeq = ctx.bus.headSeq()
    if (req.afterSeq > highWaterSeq) {
      sub.unsubscribeCommit()
      sub.unsubscribeEpoch()
      ctx.transport.sendError(conn, req.rpcId, 'bad-request', `afterSeq ${req.afterSeq} exceeds highWaterSeq ${highWaterSeq}`)
      return
    }
    sub.highWaterSeq = highWaterSeq
    conn.sub = sub
    ctx.transport.sendOk(conn, req.rpcId, {
      epoch: sub.epoch,
      highWaterSeq,
      scannedSeq: req.afterSeq,
    })
    ctx.transport.pumpSubscription(conn, sub)
  }

  async function handleStop(conn: ClientConn, req: OwnerV2StopRequest): Promise<void> {
    // Independent stop bypass: never queued behind actor loop or slow-client backpressure.
    const t0 = Date.now()
    const report = ctx.options.stopController ? await ctx.options.stopController.stop(req.level) : undefined
    const interruptedTurns: string[] = []
    for (const binding of ctx.sessions.values()) {
      if (req.sessionId && binding.sessionId !== req.sessionId) continue
      const active = binding.actor.activeTurnId
      if (active && (!req.turnId || req.turnId === active)) {
        try {
          await binding.actor.interrupt(active)
          interruptedTurns.push(active)
        } catch { /* already settled */ }
      }
    }
    ctx.transport.sendOk(conn, req.rpcId, {
      level: report?.level ?? req.level,
      durationMs: report?.durationMs ?? (Date.now() - t0),
      stoppedTasks: report?.stoppedTasks ?? [],
      interruptedTurns,
    })
    if (req.level === 'S2' && ctx.options.onStopS2) {
      const onStopS2 = ctx.options.onStopS2
      setImmediate(() => onStopS2())
    }
  }

  function handleSessionGraph(conn: ClientConn, req: OwnerV2SessionGraphRequest): void {
    const target = ctx.requireSession(conn, req.rpcId, req.sessionId)
    if (!target) return
    if (req.branchFilter !== undefined && !target.journal.hasBranch(req.branchFilter)) {
      ctx.transport.sendError(conn, req.rpcId, 'bad-request', `branchFilter "${req.branchFilter}" does not exist`)
      return
    }
    const snapshots = target.listSnapshots?.()
    const graph = buildSessionGraph({
      sessionId: target.sessionId,
      journal: target.journal,
      cursorSeq: ctx.bus.headSeq(),
      ...(req.branchFilter !== undefined ? { branchFilter: req.branchFilter } : {}),
      ...(snapshots !== undefined ? { snapshots } : {}),
      sessionTainted: target.authority.isSessionTainted(target.sessionId),
      sessionLocalOnly: target.authority.isSessionLocalOnly(target.sessionId),
    })
    if (ctx.options.canvas?.store) {
      const metaMap = new Map(ctx.options.canvas.store.listBranchMeta(target.sessionId).map((m) => [m.branchId, m]))
      for (const br of graph.branches) {
        const meta = metaMap.get(br.branchId)
        if (!meta) continue
        br.forkMode = meta.forkMode
        if (meta.baseSnapshotId !== null) br.baseSnapshotId = meta.baseSnapshotId
        br.baseWorkspaceFingerprint = meta.baseWorkspaceFingerprint ?? br.baseWorkspaceFingerprint ?? null
        br.worktreePath = meta.worktreePath ?? null
        br.worktreeCreatedAtMs = meta.worktreeCreatedAtMs ?? null
        br.worktreeReclaimSuggested = meta.reclaimSuggested === true
      }
    }
    ctx.transport.sendOk(conn, req.rpcId, graph)
  }

  function handleSessionBodies(conn: ClientConn, req: OwnerV2SessionBodiesRequest): void {
    const target = ctx.requireSession(conn, req.rpcId, req.sessionId)
    if (!target) return
    const bodyResult = readSessionBodies({
      sessionId: target.sessionId,
      journal: target.journal,
      selectors: req.selectors,
      ...(req.cursor !== undefined ? { cursor: req.cursor } : {}),
      ...(req.limit !== undefined ? { limit: req.limit } : {}),
    })
    ctx.transport.sendOk(conn, req.rpcId, bodyResult)
  }

  async function handleTurnSubmit(conn: ClientConn, binding: OwnerV2SessionBinding, req: OwnerV2TurnSubmitRequest): Promise<void> {
    const targetBranch = req.branch ?? 'main'
    const wsForDrift = binding.workspace ?? ctx.options.canvas?.workspace
    if (wsForDrift && wsForDrift.trim() !== '' && !req.text.trim().startsWith('/') && binding.journal.hasBranch(targetBranch)) {
      const forkEv = findLatestForkEvent(binding.journal.events(), targetBranch)
      const check = checkSharedBranchDriftOrError(ctx, conn, req.rpcId, binding, {
        branchId: targetBranch,
        workspace: wsForDrift,
        ...(forkEv ? { journalForkMeta: forkMetaFromEvent(forkEv) } : {}),
        message: (d) => `检测到工作区磁盘状态已相对于分支「${targetBranch}」基线发生漂移（${d.baseFingerprint.slice(0, 10)} → ${d.currentFingerprint.slice(0, 10)}），请选择处理方式。`,
      })
      if (!check.ok) return
      ctx.driftTracker.setPreTurnFingerprint(binding.sessionId, targetBranch, check.currentFingerprint)
    }
    try {
      let outcome: { turnId: string; status: string; duplicate: boolean }
      if (binding.submitInput !== undefined) {
        outcome = await binding.submitInput(req)
      } else {
        const enq = binding.actor.enqueue({
          requestId: req.requestId,
          text: req.text,
          ...(req.branch !== undefined ? { branch: req.branch } : {}),
        })
        enq.run.catch(() => {})
        outcome = { turnId: enq.turnId, status: enq.status, duplicate: enq.duplicate }
      }
      ctx.transport.sendOk(conn, req.rpcId, {
        sessionId: binding.sessionId,
        turnId: outcome.turnId,
        status: outcome.status,
        duplicate: outcome.duplicate,
      })
    } catch (e) {
      const msg = formatUnknownError(e)
      const coded = (e as { code?: unknown } | null)?.code
      const errDetails = (e as { details?: Record<string, unknown> } | null)?.details
      if (
        coded === 'request-conflict' || coded === 'erased' || coded === 'bad-request'
        || coded === 'unavailable' || coded === 'conflict' || coded === 'workspace-drift' || coded === 'internal'
      ) {
        ctx.transport.sendError(conn, req.rpcId, coded, msg, errDetails)
      } else if (msg === 'request conflict') ctx.transport.sendError(conn, req.rpcId, 'request-conflict', msg)
      else if (msg === 'erased request' || msg === 'erased') ctx.transport.sendError(conn, req.rpcId, 'erased', msg)
      else ctx.transport.sendError(conn, req.rpcId, 'bad-request', msg)
    }
  }

  async function handleTurnSteer(conn: ClientConn, binding: OwnerV2SessionBinding, req: OwnerV2TurnSteerRequest): Promise<void> {
    try {
      const res = await binding.actor.steer({
        expectedTurnId: req.expectedTurnId,
        requestId: req.requestId,
        text: req.text,
      })
      const turnBranch = binding.journal
        .turnEvents(req.expectedTurnId)
        .find((e) => e.kind === 'accepted')?.branch ?? 'main'
      ctx.bus.recordTurnSteered(binding.sessionId, turnBranch, {
        turnId: req.expectedTurnId,
        requestId: req.requestId,
        mode: res.mode,
        text: req.text,
      })
      ctx.transport.sendOk(conn, req.rpcId, {
        accepted: true,
        turnId: req.expectedTurnId,
        mode: res.mode,
        ...(res.duplicate ? { duplicate: true } : {}),
      })
    } catch (e) {
      const msg = formatUnknownError(e)
      if (msg === 'stale correction') ctx.transport.sendError(conn, req.rpcId, 'stale-turn', msg)
      else if (msg === 'request conflict') ctx.transport.sendError(conn, req.rpcId, 'request-conflict', msg)
      else ctx.transport.sendError(conn, req.rpcId, 'bad-request', msg)
    }
  }

  function handleSessionFork(conn: ClientConn, binding: OwnerV2SessionBinding, req: OwnerV2SessionForkRequest): void {
    const existing = binding.journal.requestEvent(req.requestId)
    if (existing !== undefined) {
      if (
        existing.kind !== 'fork'
        || existing.source !== req.sourceBranch
        || existing.parent !== req.atSeq
        || (req.newBranchId !== undefined && existing.branch !== req.newBranchId)
      ) {
        ctx.transport.sendError(conn, req.rpcId, 'request-conflict', 'requestId reused with different fork parameters')
        return
      }
      const initEv = binding.journal.requestEvent(`${req.requestId}:init`)
      const data: OwnerV2SessionForkResult = {
        sessionId: binding.sessionId,
        branchId: existing.branch,
        sourceBranchId: existing.source,
        parentSeq: existing.parent,
        forkMode: existing.mode ?? 'readonly-think',
        ...(existing.baseSnapshotId !== undefined ? { baseSnapshotId: existing.baseSnapshotId } : {}),
        ...(initEv?.kind === 'accepted' ? { initialTurnId: initEv.turnId } : {}),
        duplicate: true,
      }
      ctx.transport.sendOk(conn, req.rpcId, data)
      return
    }
    const check = validateForkPoint(binding.journal, req.sourceBranch, req.atSeq)
    if (!check.ok) {
      ctx.transport.sendError(conn, req.rpcId, 'bad-request', check.message)
      return
    }
    const branchId = req.newBranchId ?? `branch-${randomUUID().slice(0, 8)}`
    if (binding.journal.hasBranch(branchId)) {
      ctx.transport.sendError(conn, req.rpcId, 'conflict', `branch "${branchId}" already exists`)
      return
    }
    const mode = req.mode ?? 'readonly-think'
    const wsForFork = binding.workspace ?? ctx.options.canvas?.workspace
    const baseline = mode === 'workspace-write'
      ? captureWriteForkBaseline(ctx, binding, {
        sourceBranch: req.sourceBranch,
        atSeq: req.atSeq,
        newBranchId: branchId,
        workspace: wsForFork,
      })
      : {}
    try {
      binding.journal.commit(binding.journal.head(), [{
        kind: 'fork',
        turnId: '',
        branch: branchId,
        parent: req.atSeq,
        source: req.sourceBranch,
        requestId: req.requestId,
        mode,
        ...(req.anchorNodeId !== undefined ? { anchorNodeId: req.anchorNodeId } : {}),
        ...(req.quoteText !== undefined ? { quoteText: req.quoteText } : {}),
        ...(baseline.baseSnapshotId !== undefined ? { baseSnapshotId: baseline.baseSnapshotId } : {}),
        ...(baseline.baseWorkspaceFingerprint !== undefined ? { baseWorkspaceFingerprint: baseline.baseWorkspaceFingerprint } : {}),
        ...(baseline.baseGitHead !== undefined ? { baseGitHead: baseline.baseGitHead } : {}),
      }])
      binding.onBranchForked?.({ branchId, sourceBranch: req.sourceBranch, parentSeq: req.atSeq })
      try {
        ctx.options.canvas?.store?.upsertBranchMeta({
          sessionId: binding.sessionId,
          branchId,
          anchorNodeId: req.anchorNodeId ?? null,
          forkMode: mode,
          baseSnapshotId: baseline.baseSnapshotId ?? null,
          baseWorkspaceFingerprint: baseline.baseWorkspaceFingerprint ?? null,
          worktreePath: null,
        })
      } catch { /* canvas layout cache failure never breaks durable session fork */ }
      let initialTurnId: string | undefined
      if (req.initialPrompt !== undefined && req.initialPrompt.trim() !== '') {
        if (mode === 'workspace-write' && wsForFork && wsForFork.trim() !== '') {
          const driftCheck = checkSharedBranchDriftOrError(ctx, conn, req.rpcId, binding, {
            branchId,
            workspace: wsForFork,
            journalForkMeta: {
              mode,
              baseSnapshotId: baseline.baseSnapshotId ?? null,
              baseWorkspaceFingerprint: baseline.baseWorkspaceFingerprint ?? null,
              baseGitHead: baseline.baseGitHead ?? null,
            },
            message: () => `检测到工作区磁盘状态已相对于历史分支「${branchId}」基线发生漂移，请选择处理方式。`,
            extraDetails: { forkedBranchId: branchId },
          })
          if (!driftCheck.ok) return
          ctx.driftTracker.setPreTurnFingerprint(binding.sessionId, branchId, driftCheck.currentFingerprint)
        }
        const enq = binding.actor.enqueue({
          requestId: `${req.requestId}:init`,
          text: req.initialPrompt,
          branch: branchId,
        })
        enq.run.catch(() => {})
        initialTurnId = enq.turnId
      }
      const data: OwnerV2SessionForkResult = {
        sessionId: binding.sessionId,
        branchId,
        sourceBranchId: req.sourceBranch,
        parentSeq: req.atSeq,
        forkMode: mode,
        ...(baseline.baseSnapshotId !== undefined ? { baseSnapshotId: baseline.baseSnapshotId } : {}),
        ...(initialTurnId !== undefined ? { initialTurnId } : {}),
        duplicate: false,
      }
      ctx.transport.sendOk(conn, req.rpcId, data)
    } catch (e) {
      ctx.transport.sendError(conn, req.rpcId, 'internal', formatUnknownError(e))
    }
  }

  function handleBranchSynthesize(conn: ClientConn, binding: OwnerV2SessionBinding, req: OwnerV2BranchSynthesizeRequest): void {
    const existing = binding.journal.requestEvent(req.requestId)
    if (existing !== undefined) {
      if (
        existing.kind !== 'synthesis'
        || existing.sourceBranch !== req.sourceBranch
        || existing.targetBranch !== req.targetBranch
        || existing.summary !== req.summary
        || canonicalJson(existing.sourceSeqs) !== canonicalJson(req.sourceSeqs)
      ) {
        ctx.transport.sendError(conn, req.rpcId, 'request-conflict', 'requestId reused with different synthesis parameters')
        return
      }
      const data: OwnerV2BranchSynthesizeResult = {
        sessionId: binding.sessionId,
        seq: existing.seq,
        nodeId: `synth:${binding.sessionId}:${existing.targetBranch}:${existing.seq}`,
        sourceBranch: existing.sourceBranch,
        targetBranch: existing.targetBranch,
        taintFlags: [...existing.taintFlags],
        sensitivity: existing.sensitivity,
        duplicate: true,
      }
      ctx.transport.sendOk(conn, req.rpcId, data)
      return
    }
    if (!binding.journal.hasBranch(req.targetBranch)) {
      ctx.transport.sendError(conn, req.rpcId, 'bad-request', `targetBranch "${req.targetBranch}" does not exist`)
      return
    }
    const srcCheck = validateSynthesisSources(binding.journal, req.sourceBranch, req.sourceSeqs)
    if (!srcCheck.ok) {
      ctx.transport.sendError(conn, req.rpcId, 'bad-request', srcCheck.message)
      return
    }
    const refs = req.evidenceRefs ?? []
    let sensitivity: 'normal' | 'local-only' = srcCheck.inheritedSensitivity
    if (binding.authority.isSessionLocalOnly(binding.sessionId)) sensitivity = 'local-only'
    if (binding.workspace !== undefined && binding.workspace !== '') {
      const protectedRoots = binding.protectedRoots ?? []
      for (const ref of refs) {
        if (NON_PATH_REF_PREFIX.test(ref)) continue
        const bounds = validateWorkspacePathBounds(ref, binding.workspace, protectedRoots)
        if (!bounds.ok) {
          ctx.transport.sendError(conn, req.rpcId, 'bad-request', `evidenceRef path outside allowed workspace bounds: ${ref}`)
          return
        }
        if (binding.checkLocalOnlyPath?.(bounds.abs)) sensitivity = 'local-only'
      }
    }
    const taintSet = new Set(srcCheck.inheritedTaint)
    if (binding.authority.isSessionTainted(binding.sessionId)) taintSet.add('external')
    const taintFlags = [...taintSet]
    if (taintFlags.includes('external')) {
      try {
        binding.authority.markSessionTainted(binding.sessionId, {
          source: 'branch-synthesis',
          taintId: `synth-${req.requestId}`,
        })
      } catch { /* non-fatal if already tainted or unsupported */ }
    }
    if (sensitivity === 'local-only') {
      try {
        binding.authority.markSessionLocalOnly(binding.sessionId, {
          source: 'branch-synthesis',
          lockId: `synth-local-${req.requestId}`,
        })
      } catch { /* fail-closed lock attempted */ }
    }
    try {
      const seq = binding.journal.commit(binding.journal.head(), [{
        kind: 'synthesis',
        turnId: '',
        requestId: req.requestId,
        sourceBranch: req.sourceBranch,
        sourceSeqs: [...req.sourceSeqs],
        targetBranch: req.targetBranch,
        summary: req.summary,
        evidenceRefs: [...refs],
        taintFlags,
        sensitivity,
      }])
      const nodeId = `synth:${binding.sessionId}:${req.targetBranch}:${seq}`
      ctx.bus.recordStatePatch(binding.sessionId, {
        domain: 'session',
        op: 'branch.synthesize',
        patch: { seq, nodeId, sourceBranch: req.sourceBranch, targetBranch: req.targetBranch },
        receipt: `已将支线 ${req.sourceBranch} 结论回流至 ${req.targetBranch}`,
        ts: Date.now(),
      })
      const data: OwnerV2BranchSynthesizeResult = {
        sessionId: binding.sessionId,
        seq,
        nodeId,
        sourceBranch: req.sourceBranch,
        targetBranch: req.targetBranch,
        taintFlags,
        sensitivity,
        duplicate: false,
      }
      ctx.transport.sendOk(conn, req.rpcId, data)
    } catch (e) {
      ctx.transport.sendError(conn, req.rpcId, 'internal', formatUnknownError(e))
    }
  }

  function handleApprovalAnswer(conn: ClientConn, binding: OwnerV2SessionBinding, req: OwnerV2ApprovalAnswerRequest): void {
    const dedupKey = `${binding.sessionId}:${req.requestId}`
    const decision = req.decision ?? (req.allow ? 'allow-once' : 'deny')
    const prev = ctx.answeredApprovals.get(dedupKey)
    if (prev) {
      if (
        prev.approvalId !== req.approvalId || prev.allow !== req.allow
        || prev.turnId !== req.turnId || prev.effectId !== req.effectId
        || (prev.decision !== undefined && prev.decision !== decision)
      ) {
        ctx.transport.sendError(conn, req.rpcId, 'request-conflict', 'requestId reused with different approval payload')
        return
      }
      ctx.transport.sendOk(conn, req.rpcId, { accepted: true, allow: prev.allow, turnId: prev.turnId, effectId: prev.effectId })
      return
    }
    const livePending = binding.liveApproval?.find(req.turnId, req.approvalId)
    if (livePending) {
      if (
        ctx.rejectedApprovals.has(livePending.approvalId)
        || livePending.approvalId !== req.approvalId
        || livePending.effectId !== req.effectId
        || livePending.argsDigest !== req.argsDigest
      ) {
        ctx.transport.sendError(conn, req.rpcId, 'stale-approval', 'approval token is stale, mismatched, or already settled')
        return
      }
      const answered = binding.liveApproval!.answer(livePending.approvalId, {
        allow: req.allow,
        decision,
        ...(req.ttlMs === undefined ? {} : { ttlMs: req.ttlMs }),
        ...(req.feedback === undefined ? {} : { feedback: req.feedback }),
        ...(req.narrowedScope === undefined ? {} : { narrowedScope: req.narrowedScope }),
      })
      if (!answered) {
        ctx.transport.sendError(conn, req.rpcId, 'stale-approval', 'approval token is stale, mismatched, or already settled')
        return
      }
      if (!req.allow) ctx.rejectedApprovals.set(livePending.approvalId, binding.sessionId)
      ctx.answeredApprovals.set(dedupKey, {
        approvalId: livePending.approvalId, allow: req.allow, turnId: req.turnId, effectId: req.effectId, decision,
      })
      ctx.transport.sendOk(conn, req.rpcId, { accepted: true, allow: req.allow, turnId: req.turnId, effectId: req.effectId })
      return
    }
    const pending = resolvePendingApproval(binding, req.turnId)
    if (
      !pending || ctx.rejectedApprovals.has(pending.approvalId)
      || pending.approvalId !== req.approvalId || pending.effectId !== req.effectId || pending.argsDigest !== req.argsDigest
    ) {
      ctx.transport.sendError(conn, req.rpcId, 'stale-approval', 'approval token is stale, mismatched, or already settled')
      return
    }
    if (!req.allow) {
      ctx.rejectedApprovals.set(pending.approvalId, binding.sessionId)
      ctx.answeredApprovals.set(dedupKey, {
        approvalId: pending.approvalId, allow: false, turnId: req.turnId, effectId: req.effectId, decision,
      })
      ctx.transport.sendOk(conn, req.rpcId, { accepted: true, allow: false, turnId: req.turnId, effectId: req.effectId })
      return
    }
    try {
      if (decision === 'allow-session' || decision === 'allow-grant') {
        binding.authority.recordOwnerDecision({
          sessionId: binding.sessionId,
          callId: pending.callId,
          tool: pending.tool,
          capabilities: [...pending.capabilities],
          outcome: 'allowed-always',
          decision,
          ...(req.ttlMs === undefined ? {} : { ttlMs: req.ttlMs }),
          ...(req.feedback === undefined ? {} : { feedback: req.feedback }),
          ...(req.narrowedScope === undefined ? {} : { narrowedScope: req.narrowedScope }),
        })
      }
      binding.approve(req.turnId)
    } catch (e) {
      ctx.transport.sendError(conn, req.rpcId, 'stale-approval', formatUnknownError(e))
      return
    }
    ctx.answeredApprovals.set(dedupKey, {
      approvalId: pending.approvalId, allow: true, turnId: req.turnId, effectId: req.effectId, decision,
    })
    binding.actor.resume(req.turnId).catch(() => {})
    ctx.transport.sendOk(conn, req.rpcId, { accepted: true, allow: true, turnId: req.turnId, effectId: req.effectId })
  }

  function handleTaskVerify(conn: ClientConn, binding: OwnerV2SessionBinding, req: OwnerV2TaskVerifyRequest): void {
    try {
      const task = binding.ledger.get(req.taskId as never)
      const target = task.phase === 'done' ? task : binding.ledger.ownerAccept(task)
      ctx.bus.recordTaskVerified(binding.sessionId, {
        taskId: target.id,
        revision: target.revision,
        verifiedBy: 'owner',
        note: req.note,
      })
      ctx.transport.sendOk(conn, req.rpcId, { taskId: target.id, phase: target.phase, revision: target.revision })
    } catch (e) {
      ctx.transport.sendError(conn, req.rpcId, 'bad-request', formatUnknownError(e))
    }
  }

  return {
    resolvePendingApproval,
    listPendingApprovals,
    buildSnapshot,
    handleHello,
    handleSnapshot,
    handleSubscribe,
    handleStop,
    handleDomainQuery,
    handleDomainMutate,
    handleSessionSwitch,
    handleSessionNew,
    handleSessionGraph,
    handleSessionBodies,
    handleSessionFork,
    handleBranchSynthesize,
    handleTurnSubmit,
    handleTurnSteer,
    handleApprovalAnswer,
    handleTaskVerify,
  }
}
