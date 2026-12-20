/**
 * ledger.ts 的步骤生命周期与启动恢复操作。
 * 仅通过 LedgerStepContext 回调访问 Ledger 事务与原语，不直接持有数据库。
 */
import { raise } from './errors.ts'
import { OWNER, RECOVERY, type StepRow, type TaskRow } from './ledger-schema.ts'
import { nonEmpty, positiveInt } from './ledger-validate.ts'
import { toStep } from './ledger-views.ts'
import type { Actor, BeginStepResult, StepRecord, TaskId, TaskRef } from './types.ts'

export interface LedgerStepContext {
  tx<T>(fn: () => T): T
  mustTask(id: string): TaskRow
  perm(actor: Actor, op: string): void
  checkRevision(row: TaskRow, ref: TaskRef): void
  checkStepGate(row: TaskRow): void
  stepRow(taskId: string, stepNo: number): StepRow | undefined
  listStartedSteps(): StepRow[]
  appendEvent(taskId: string, revision: number, kind: string, actor: Actor, payload: unknown): void
}

export function beginStepOp(
  ctx: LedgerStepContext,
  actor: Actor,
  taskId: TaskId,
  s: { stepNo: number; name: string; idempotent: boolean; toolCallRef?: string },
): BeginStepResult {
  ctx.perm(actor, 'beginStep')
  positiveInt(s?.stepNo, 'stepNo')
  nonEmpty(s?.name, 'name')
  if (typeof s.idempotent !== 'boolean') raise('INVALID_INPUT', 'idempotent must be a boolean')
  return ctx.tx(() => {
    const row = ctx.mustTask(taskId)
    ctx.checkStepGate(row)
    const existing = ctx.stepRow(taskId, s.stepNo)
    if (existing) {
      if (existing.name !== s.name) {
        raise('UNEXPECTED_STEP', `step ${s.stepNo} recorded as '${existing.name}', got '${s.name}'`)
      }
      if (existing.status === 'succeeded' || existing.status === 'failed') {
        return { kind: 'recorded', step: toStep(existing) }
      }
      if (existing.status === 'unknown') {
        return { kind: 'unknown', step: toStep(existing) }
      }
      raise('UNEXPECTED_STEP', `step ${s.stepNo} is already in-flight ('started')`)
    }
    ctx.appendEvent(taskId, row.revision + 1, 'step.begun', actor, {
      stepNo: s.stepNo,
      name: s.name,
      idempotent: s.idempotent,
      toolCallRef: s.toolCallRef,
    })
    return { kind: 'run' }
  }) as BeginStepResult
}

export function retryUnknownStepOp(
  ctx: LedgerStepContext,
  actor: Actor,
  taskId: TaskId,
  stepNo: number,
): void {
  ctx.perm(actor, 'beginStep')
  positiveInt(stepNo, 'stepNo')
  ctx.tx(() => {
    const row = ctx.mustTask(taskId)
    // verifying 也放行（仅 owner）：模型 claim_done 之后账本仍可能带悬空 unknown 步骤，
    // 而模型对非幂等步骤无权重试——此时 owner 是唯一能补救的人。终态仍由 checkStepGate 拒。
    if (row.phase === 'verifying') {
      if (actor.kind !== 'owner') {
        raise('FORBIDDEN', 'verifying: only owner may retry a step')
      }
    } else {
      ctx.checkStepGate(row)
    }
    const step = ctx.stepRow(taskId, stepNo)
    if (!step) raise('NOT_FOUND', `step ${stepNo} not found on task ${taskId}`)
    if (step.status !== 'unknown') {
      raise('INVALID_TRANSITION', `step ${stepNo} is '${step.status}', not 'unknown'`)
    }
    if (!step.idempotent && actor.kind !== 'owner') {
      raise('FORBIDDEN', `step ${stepNo} is not idempotent; only owner may retry an unknown step`)
    }
    ctx.appendEvent(taskId, row.revision + 1, 'step.retried', actor, { stepNo })
  })
}

export function ownerConfirmStepOp(
  ctx: LedgerStepContext,
  ref: TaskRef,
  receipt: { stepNo: number; toolCallRef: string; outputRef: string },
): void {
  positiveInt(receipt?.stepNo, 'stepNo')
  nonEmpty(receipt?.toolCallRef, 'toolCallRef')
  if (typeof receipt.outputRef !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.outputRef)) {
    raise('INVALID_INPUT', 'expected SHA-256 receipt')
  }
  ctx.tx(() => {
    const row = ctx.mustTask(ref.id)
    ctx.checkRevision(row, ref)
    ctx.checkStepGate(row)
    const step = ctx.stepRow(ref.id, receipt.stepNo)
    if (!step || step.status !== 'unknown' || step.tool_call_ref !== receipt.toolCallRef) {
      raise('UNEXPECTED_STEP', 'expected matching recovered call')
    }
    ctx.appendEvent(ref.id, row.revision + 1, 'step.ended', OWNER, {
      stepNo: receipt.stepNo, status: 'succeeded', outputRef: receipt.outputRef, resolution: 'owner-confirmed',
    })
  })
}

export function endStepOp(
  ctx: LedgerStepContext,
  actor: Actor,
  taskId: TaskId,
  stepNo: number,
  r: { status: 'succeeded' | 'failed'; outputRef?: string },
): void {
  ctx.perm(actor, 'endStep')
  positiveInt(stepNo, 'stepNo')
  if (r?.status !== 'succeeded' && r?.status !== 'failed') {
    raise('INVALID_INPUT', "status must be 'succeeded' or 'failed'")
  }
  ctx.tx(() => {
    const row = ctx.mustTask(taskId)
    const step = ctx.stepRow(taskId, stepNo)
    if (!step || step.status !== 'started') {
      raise('STEP_NOT_STARTED', `step ${stepNo} is not 'started'`)
    }
    ctx.appendEvent(taskId, row.revision + 1, 'step.ended', actor, {
      stepNo,
      status: r.status,
      outputRef: r.outputRef,
    })
  })
}

export function recoverOnStartupOp(ctx: LedgerStepContext): StepRecord[] {
  return ctx.tx(() => {
    const started = ctx.listStartedSteps()
    for (const s of started) {
      const row = ctx.mustTask(s.task_id)
      ctx.appendEvent(s.task_id, row.revision + 1, 'step.recovered', RECOVERY, { stepNo: s.step_no })
    }
    return started.map((s) => toStep(ctx.stepRow(s.task_id, s.step_no) as StepRow))
  })
}
