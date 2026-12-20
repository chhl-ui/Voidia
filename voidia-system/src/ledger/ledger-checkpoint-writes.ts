/**
 * ledger.ts 的检查点 / 工作区不可逆动作 / 撤销写入 helper。
 * 仅通过 LedgerWriteContext 调用 Ledger 的事务与追加原语，不直接持有数据库。
 */
import { randomUUID } from 'node:crypto'
import { raise } from './errors.ts'
import {
  RELAY_TRIGGER_SET,
  TERMINAL,
  OWNER,
  UNDO_SYS,
  type TaskRow,
} from './ledger-schema.ts'
import {
  nonEmpty,
  positiveInt,
  clipText,
  sanitizeConstraintList,
  sanitizeArtifactRefs,
  sanitizeTombstones,
  computeCheckpointProgressSignature,
} from './ledger-validate.ts'
import type {
  Actor,
  IrreversibleActionRecord,
  SaveTaskCheckpointInput,
  TaskCheckpoint,
  TaskId,
  WorkspaceSnapshotBackend,
  WorkspaceSnapshotKind,
  WorkspaceSnapshotRecord,
  WorkspaceUndoRecord,
} from './types.ts'

export interface LedgerWriteContext {
  now: () => number
  tx<T>(fn: () => T): T
  mustTask(id: string): TaskRow
  appendEvent(taskId: string, revision: number, kind: string, actor: Actor, payload: unknown): void
  latestCheckpoint(taskId: TaskId): TaskCheckpoint | undefined
  getCheckpoint(checkpointId: string): TaskCheckpoint | undefined
  getWorkspaceSnapshot(snapshotId: string): WorkspaceSnapshotRecord | undefined
  listIrreversibleActions(taskId: TaskId, opts?: { fromStepNo?: number; fromTs?: number }): IrreversibleActionRecord[]
  listWorkspaceUndos(taskId: TaskId): WorkspaceUndoRecord[]
}

export function saveCheckpointOp(
  ctx: LedgerWriteContext,
  actor: Actor,
  taskId: TaskId,
  input: SaveTaskCheckpointInput,
): TaskCheckpoint {
  if (!RELAY_TRIGGER_SET.has(input?.trigger)) {
    raise('INVALID_INPUT', `unknown relay trigger: ${String(input?.trigger)}`)
  }
  nonEmpty(input?.nextAction, 'nextAction')
  const hardConstraints = sanitizeConstraintList(input.hardConstraints, 'hardConstraints')
  const completedMilestones = sanitizeConstraintList(input.completedMilestones, 'completedMilestones')
  const artifacts = sanitizeArtifactRefs(input.artifacts)
  const nowMs = ctx.now()
  const tombstones = sanitizeTombstones(input.tombstones, nowMs)
  const passedChecks = input.passedChecks === undefined
    ? []
    : sanitizeConstraintList(input.passedChecks, 'passedChecks')
  if (input.allowConstraintOverride === true && actor.kind !== 'owner') {
    raise('FORBIDDEN', 'only owner may override initial hardConstraints on checkpoint')
  }

  return ctx.tx(() => {
    const row = ctx.mustTask(taskId)
    if (TERMINAL.has(row.phase) || row.phase === 'stopped-by-owner') {
      raise('INVALID_TRANSITION', `saveCheckpoint: task ${row.task_id} is '${row.phase}'`)
    }
    const prev = ctx.latestCheckpoint(taskId)
    const expectedEpoch = (prev?.epoch ?? 0) + 1
    if (input.epoch !== undefined && input.epoch !== expectedEpoch) {
      raise('INVALID_INPUT', `checkpoint epoch must be ${expectedEpoch}, got ${input.epoch}`)
    }
    if (prev !== undefined && input.parentCheckpointId !== undefined && input.parentCheckpointId !== prev.checkpointId) {
      raise('INVALID_INPUT', `parentCheckpointId mismatch: expected ${prev.checkpointId}, got ${input.parentCheckpointId}`)
    }

    let effectiveConstraints = hardConstraints
    if (prev !== undefined && prev.hardConstraints.length > 0 && !(actor.kind === 'owner' && input.allowConstraintOverride === true)) {
      if (hardConstraints.length === 0) {
        effectiveConstraints = [...prev.hardConstraints]
      } else {
        const incoming = new Set(hardConstraints)
        const missing = prev.hardConstraints.filter((c) => !incoming.has(c))
        if (missing.length > 0) {
          raise(
            'FORBIDDEN',
            `cannot drop immutable hardConstraints without owner override (missing ${missing.length}: ${missing[0]})`,
          )
        }
        // 保持原有权威约束顺序在前，新增约束附后
        const extras = hardConstraints.filter((c) => !prev.hardConstraints.includes(c))
        effectiveConstraints = [...prev.hardConstraints, ...extras]
      }
    }

    const checkpointId = typeof input.checkpointId === 'string' && input.checkpointId.trim() !== ''
      ? input.checkpointId.trim()
      : `cp-${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const progressSignature = computeCheckpointProgressSignature({
      completedMilestones,
      artifacts,
      tombstones,
      passedChecks,
    })

    const payload: Record<string, unknown> = {
      checkpointId,
      epoch: expectedEpoch,
      ...(prev === undefined ? {} : { parentCheckpointId: prev.checkpointId }),
      trigger: input.trigger,
      ...(typeof input.sourceSessionId === 'string' && input.sourceSessionId.trim() !== ''
        ? { sourceSessionId: input.sourceSessionId.trim() }
        : {}),
      hardConstraints: effectiveConstraints,
      completedMilestones,
      artifacts,
      tombstones,
      nextAction: input.nextAction.trim(),
      progressSignature,
    }

    ctx.appendEvent(row.task_id, row.revision + 1, 'task.checkpoint-saved', actor, payload)
    return ctx.getCheckpoint(checkpointId)!
  })
}

export function recordWorkspaceSnapshotOp(
  ctx: LedgerWriteContext,
  taskId: TaskId,
  input: {
    snapshotId?: string
    stepNo?: number | null
    backend: WorkspaceSnapshotBackend
    kind: WorkspaceSnapshotKind
    toolName: string
    ref: string
    workspaceHash: string
    affectedPaths?: readonly string[]
  },
): WorkspaceSnapshotRecord {
  nonEmpty(input?.toolName, 'toolName')
  nonEmpty(input?.ref, 'ref')
  nonEmpty(input?.workspaceHash, 'workspaceHash')
  if (input.backend !== 'shadow-git' && input.backend !== 'file-cas') {
    raise('INVALID_INPUT', `invalid snapshot backend: ${String(input.backend)}`)
  }
  if (!['pre-write', 'pre-promote', 'pre-undo', 'manual'].includes(input.kind)) {
    raise('INVALID_INPUT', `invalid snapshot kind: ${String(input.kind)}`)
  }
  const snapshotId = typeof input.snapshotId === 'string' && input.snapshotId.trim() !== ''
    ? input.snapshotId.trim()
    : `snap-${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const affectedPaths = [...new Set((input.affectedPaths ?? []).map((p) => p.trim()).filter(Boolean))].slice(0, 200)
  return ctx.tx(() => {
    const row = ctx.mustTask(taskId)
    ctx.appendEvent(row.task_id, row.revision + 1, 'workspace.snapshot-recorded', UNDO_SYS, {
      snapshotId,
      stepNo: input.stepNo ?? null,
      backend: input.backend,
      kind: input.kind,
      toolName: input.toolName.trim(),
      ref: input.ref.trim(),
      workspaceHash: input.workspaceHash.trim(),
      affectedPaths,
    })
    return ctx.getWorkspaceSnapshot(snapshotId)!
  })
}

export function markStepIrreversibleOp(
  ctx: LedgerWriteContext,
  taskId: TaskId,
  input: {
    stepNo: number
    toolName: string
    actionSummary: string
    capabilities?: readonly string[]
  },
): IrreversibleActionRecord {
  positiveInt(input?.stepNo, 'stepNo')
  nonEmpty(input?.toolName, 'toolName')
  nonEmpty(input?.actionSummary, 'actionSummary')
  const capabilities = [...new Set((input.capabilities ?? []).map((c) => c.trim()).filter(Boolean))].slice(0, 32)
  return ctx.tx(() => {
    const row = ctx.mustTask(taskId)
    ctx.appendEvent(row.task_id, row.revision + 1, 'workspace.step-irreversible', UNDO_SYS, {
      stepNo: input.stepNo,
      toolName: input.toolName.trim(),
      actionSummary: clipText(input.actionSummary, 280),
      capabilities,
    })
    const list = ctx.listIrreversibleActions(taskId, { fromStepNo: input.stepNo })
    return list[list.length - 1]!
  })
}

export function recordWorkspaceUndoOp(
  ctx: LedgerWriteContext,
  taskId: TaskId,
  input: {
    undoId?: string
    targetSnapshotId: string
    targetStepNo: number | null
    preUndoSnapshotId: string
    restoredCount: number
    deletedCount: number
    omittedCount?: number
    reason?: string
  },
): WorkspaceUndoRecord {
  nonEmpty(input?.targetSnapshotId, 'targetSnapshotId')
  nonEmpty(input?.preUndoSnapshotId, 'preUndoSnapshotId')
  const undoId = typeof input.undoId === 'string' && input.undoId.trim() !== ''
    ? input.undoId.trim()
    : `undo-${randomUUID().replace(/-/g, '').slice(0, 16)}`
  return ctx.tx(() => {
    const row = ctx.mustTask(taskId)
    const payload: Record<string, unknown> = {
      undoId,
      targetSnapshotId: input.targetSnapshotId.trim(),
      targetStepNo: input.targetStepNo ?? null,
      preUndoSnapshotId: input.preUndoSnapshotId.trim(),
      restoredCount: Math.max(0, Math.floor(input.restoredCount)),
      deletedCount: Math.max(0, Math.floor(input.deletedCount)),
      ...(typeof input.omittedCount === 'number' && Number.isFinite(input.omittedCount)
        ? { omittedCount: Math.max(0, Math.floor(input.omittedCount)) }
        : {}),
      ...(typeof input.reason === 'string' && input.reason.trim() !== ''
        ? { reason: clipText(input.reason, 280) }
        : {}),
    }
    ctx.appendEvent(row.task_id, row.revision + 1, 'workspace.undo-performed', OWNER, payload)
    const undos = ctx.listWorkspaceUndos(taskId)
    return undos[undos.length - 1]!
  })
}
