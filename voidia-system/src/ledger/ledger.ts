import type { DatabaseSync } from 'node:sqlite'
import { closeSync, existsSync, openSync, readSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import { appendChained, canonicalJson } from '../chain/index.ts'
import { openSqliteDb, runImmediateTx } from '../chain/sqlite-util.ts'
import { blockingArtifactProblems, isStructuredDeliverablePath, verifyArtifact } from '../artifacts/index.ts'
import { raise } from './errors.ts'
import { applyEvent, usageExceeded } from './fold.ts'
import {
  REQUIRED_REPRO_FIELDS,
  buildLineageDag,
  checkReproCompleteness,
  type ResearchLineageDag,
} from './lineage.ts'
import { evaluateLineageImpact, type LineageImpact, type LineageImpactOptions } from './lineage-status.ts'
import type {
  AcceptanceSpec,
  Actor,
  BeginStepResult,
  Budget,
  CheckSpec,
  EvidenceRecord,
  IrreversibleActionRecord,
  LedgerExportDoc,
  ReproCapsule,
  SaveTaskCheckpointInput,
  StepRecord,
  TaskCheckpoint,
  TaskId,
  TaskPhase,
  TaskRef,
  TaskReviewBrief,
  TaskSnapshot,
  Usage,
  VerifyChainResult,
  WorkspaceSnapshotBackend,
  WorkspaceSnapshotKind,
  WorkspaceSnapshotRecord,
  WorkspaceUndoRecord,
} from './types.ts'
import {
  SCHEMA,
  ensureEvidenceReproColumn,
  ensureTasksReviewColumn,
  TERMINAL,
  STOPPED,
  MODEL_OPS,
  MODEL_TASK_LIMIT,
  OWNER,
  VERIFIER,
  BUDGET,
  STOP,
  AUTHORITY,
  RELAY,
  type TaskRow,
  type StepRow,
} from './ledger-schema.ts'
import {
  nonEmpty,
  absolutePath,
  checkBudget,
  sanitizeStringList,
  validateReproCapsule,
  validateTaskReviewBrief,
} from './ledger-validate.ts'
import {
  toSnapshot,
  listTasksView,
  listStepsView,
  hasRetryableStepsView,
  listEvidenceView,
  listAllEvidenceView,
  latestCheckpointView,
  getCheckpointView,
  listCheckpointsView,
  getWorkspaceSnapshotView,
  listWorkspaceSnapshotsView,
  listIrreversibleActionsView,
  listWorkspaceUndosView,
  verifyLedgerChainView,
  exportDocView,
  listOutcomeEventsView,
  taskForSessionView,
  recentClosedTasksForSessionView,
  rebuildProjectionsView,
} from './ledger-views.ts'
import {
  saveCheckpointOp,
  recordWorkspaceSnapshotOp,
  markStepIrreversibleOp,
  recordWorkspaceUndoOp,
  type LedgerWriteContext,
} from './ledger-checkpoint-writes.ts'
import {
  beginStepOp,
  retryUnknownStepOp,
  ownerConfirmStepOp,
  endStepOp,
  recoverOnStartupOp,
  type LedgerStepContext,
} from './ledger-steps.ts'
import { validateImportEvents } from './ledger-import.ts'
import { runCheck } from './ledger-checks.ts'

export {
  SCHEMA,
  ensureEvidenceReproColumn,
  ensureTasksReviewColumn,
} from './ledger-schema.ts'
export {
  clampTombstoneSummary,
  computeCheckpointProgressSignature,
  validateTaskReviewBrief,
} from './ledger-validate.ts'

const HASH_CHUNK_BYTES = 1 << 20

/** 证据可能很大；按块哈希，避免整文件缓冲，也不额外持有第二份内容。 */
function sha256File(path: string): string {
  const hash = createHash('sha256')
  const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES)
  const fd = openSync(path, 'r')
  try {
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, null)
      if (read <= 0) break
      hash.update(chunk.subarray(0, read))
    }
  } finally { closeSync(fd) }
  return hash.digest('hex')
}

export class Ledger {
  private readonly db: DatabaseSync
  private readonly now: () => number
  private readonly readOnly: boolean
  private readonly ownsDb: boolean

  private constructor(db: DatabaseSync, now: () => number, readOnly: boolean, ownsDb = true) {
    this.db = db
    this.now = now
    this.readOnly = readOnly
    this.ownsDb = ownsDb
  }

  static open(dbPath: string, opts?: { now?: () => number; readOnly?: boolean }): Ledger {
    const readOnly = Boolean(opts?.readOnly)
    const db = openSqliteDb(dbPath, {
      readOnly,
      foreignKeys: true,
      init: readOnly ? undefined : (d) => {
        d.exec(SCHEMA)
        ensureEvidenceReproColumn(d)
        ensureTasksReviewColumn(d)
      },
    })
    return new Ledger(db, opts?.now ?? (() => Date.now()), readOnly, true)
  }

  /** 基于调用方持有的 core.sqlite 连接构造 Ledger；close() 不关闭外部连接。 */
  static fromDb(db: DatabaseSync, opts?: { now?: () => number; readOnly?: boolean }): Ledger {
    const readOnly = Boolean(opts?.readOnly)
    db.exec('PRAGMA foreign_keys = ON')
    if (!readOnly) {
      db.exec(SCHEMA)
      ensureEvidenceReproColumn(db)
      ensureTasksReviewColumn(db)
    }
    return new Ledger(db, opts?.now ?? (() => Date.now()), readOnly, false)
  }

  close(): void {
    if (this.ownsDb) this.db.close()
  }

  // ---------- 内部上下文与事务 ----------

  private tx<T>(fn: () => T): T {
    if (this.readOnly) raise('READ_ONLY', 'ledger opened read-only')
    return runImmediateTx(this.db, fn)
  }

  private writeContext(): LedgerWriteContext {
    return {
      now: this.now,
      tx: (fn) => this.tx(fn),
      mustTask: (id) => this.mustTask(id),
      appendEvent: (taskId, revision, kind, actor, payload) => this.appendEvent(taskId, revision, kind, actor, payload),
      latestCheckpoint: (taskId) => this.latestCheckpoint(taskId),
      getCheckpoint: (checkpointId) => this.getCheckpoint(checkpointId),
      getWorkspaceSnapshot: (snapshotId) => this.getWorkspaceSnapshot(snapshotId),
      listIrreversibleActions: (taskId, opts) => this.listIrreversibleActions(taskId, opts),
      listWorkspaceUndos: (taskId) => this.listWorkspaceUndos(taskId),
    }
  }

  private stepContext(): LedgerStepContext {
    return {
      tx: (fn) => this.tx(fn),
      mustTask: (id) => this.mustTask(id),
      perm: (actor, op) => this.perm(actor, op),
      checkRevision: (row, ref) => this.checkRevision(row, ref),
      checkStepGate: (row) => this.checkStepGate(row),
      stepRow: (taskId, stepNo) => this.stepRow(taskId, stepNo),
      listStartedSteps: () => this.db.prepare(
        "SELECT * FROM task_steps WHERE status = 'started' ORDER BY task_id, step_no",
      ).all() as unknown as StepRow[],
      appendEvent: (taskId, revision, kind, actor, payload) => this.appendEvent(taskId, revision, kind, actor, payload),
    }
  }

  /** 必须在事务内调用：追加一条事件并把投影折叠进去。 */
  private appendEvent(taskId: string, revision: number, kind: string, actor: Actor, payload: unknown): void {
    const ts = this.now()
    const { seq, prev_hash, hash } = appendChained(
      this.db,
      'ledger_events',
      { task_id: taskId, revision, kind, actor, payload, ts },
      (f) => ({
        seq: f.seq as number,
        task_id: taskId,
        revision,
        kind,
        actor_json: JSON.stringify(actor),
        payload_json: canonicalJson(payload),
        ts,
        prev_hash: f.prev_hash as string,
        hash: f.hash as string,
      }),
    )
    applyEvent(this.db, { seq, task_id: taskId, revision, kind, actor, payload, ts, prev_hash, hash })
  }

  // ---------- 读侧 ----------

  private taskRow(id: string): TaskRow | undefined {
    return this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(id) as TaskRow | undefined
  }

  private mustTask(id: string): TaskRow {
    const row = this.taskRow(id)
    if (!row) raise('NOT_FOUND', `task not found: ${id}`)
    return row
  }

  private snapshot(id: string): TaskSnapshot {
    return toSnapshot(this.mustTask(id))
  }

  get(id: TaskId): TaskSnapshot {
    return this.snapshot(id)
  }

  list(filter?: { phase?: TaskPhase }): TaskSnapshot[] {
    return listTasksView(this.db, filter?.phase)
  }

  private stepRow(taskId: string, stepNo: number): StepRow | undefined {
    return this.db.prepare('SELECT * FROM task_steps WHERE task_id = ? AND step_no = ?')
      .get(taskId, stepNo) as StepRow | undefined
  }

  steps(taskId: TaskId): StepRecord[] {
    return listStepsView(this.db, taskId)
  }

  hasRetryableSteps(taskId: TaskId): boolean {
    return hasRetryableStepsView(this.db, taskId)
  }

  evidence(taskId: TaskId): EvidenceRecord[] {
    return listEvidenceView(this.db, taskId)
  }

  /** 全账本证据列表（按写入顺序），供跨任务科研血缘构图。 */
  allEvidence(): EvidenceRecord[] {
    return listAllEvidenceView(this.db)
  }

  /** 构筑科研血缘图 DAG（传 taskId 取单任务子图，省略取全账本跨任务图）。 */
  lineageGraph(taskId?: TaskId): ResearchLineageDag {
    return buildLineageDag(taskId === undefined ? this.allEvidence() : this.evidence(taskId))
  }

  lineageImpact({ taskId, ...evalOptions }: LineageImpactOptions & { taskId?: TaskId } = {}): LineageImpact {
    return evaluateLineageImpact(this.lineageGraph(taskId), evalOptions)
  }

  latestCheckpoint(taskId: TaskId): TaskCheckpoint | undefined {
    return latestCheckpointView(this.db, taskId)
  }

  getCheckpoint(checkpointId: string): TaskCheckpoint | undefined {
    return getCheckpointView(this.db, checkpointId)
  }

  listCheckpoints(taskId: TaskId): TaskCheckpoint[] {
    return listCheckpointsView(this.db, taskId)
  }

  getWorkspaceSnapshot(snapshotId: string): WorkspaceSnapshotRecord | undefined {
    return getWorkspaceSnapshotView(this.db, snapshotId)
  }

  listWorkspaceSnapshots(taskId: TaskId): WorkspaceSnapshotRecord[] {
    return listWorkspaceSnapshotsView(this.db, taskId)
  }

  listIrreversibleActions(
    taskId: TaskId,
    opts?: { fromStepNo?: number; fromTs?: number },
  ): IrreversibleActionRecord[] {
    return listIrreversibleActionsView(this.db, taskId, opts)
  }

  listWorkspaceUndos(taskId: TaskId): WorkspaceUndoRecord[] {
    return listWorkspaceUndosView(this.db, taskId)
  }

  // ---------- 校验辅助 ----------

  private perm(actor: Actor, op: string): void {
    if (actor?.kind === 'owner') return
    if (actor?.kind === 'model') {
      if (MODEL_OPS.has(op)) return
      raise('FORBIDDEN', `model actor may not ${op}`)
    }
    if (actor?.kind === 'system') {
      raise('FORBIDDEN', `system actor goes through fixed-actor paths, not ${op}`)
    }
    raise('INVALID_INPUT', `unknown actor kind: ${String((actor as { kind?: unknown })?.kind)}`)
  }

  private checkRevision(row: TaskRow, ref: TaskRef): void {
    if (row.revision !== ref.revision) {
      raise('STALE_REVISION', `task ${ref.id}: expected revision ${ref.revision}, current ${row.revision}`)
    }
  }

  private checkPhase(row: TaskRow, allowed: readonly string[], op: string): void {
    if (!allowed.includes(row.phase)) {
      raise('INVALID_TRANSITION', `${op}: task ${row.task_id} is '${row.phase}'`)
    }
  }

  private checkStepGate(row: TaskRow): void {
    if (STOPPED.has(row.phase)) {
      raise('TASK_STOPPED', `task ${row.task_id} is '${row.phase}'`)
    }
    if (row.phase !== 'active') {
      raise('INVALID_TRANSITION', `steps require 'active', task ${row.task_id} is '${row.phase}'`)
    }
  }

  /** model 在 resume/unblock 前的预算门：usage 已超时拒绝；owner 不受限。 */
  private checkBudgetGate(actor: Actor, row: TaskRow, op: string): void {
    if (actor.kind !== 'model') return
    const exceeded = usageExceeded(
      JSON.parse(row.usage_json) as Usage,
      JSON.parse(row.budget_json) as Budget,
    )
    if (exceeded.length > 0) {
      raise('BUDGET_EXCEEDED', `${op}: usage already over budget: ${exceeded.join('; ')}`)
    }
  }

  /** 通用 ref 写操作：权限→修订→阶段→事件→快照，全部在一个事务里。 */
  private transition(
    actor: Actor,
    ref: TaskRef,
    op: string,
    allowedPhases: readonly string[],
    kind: string,
    payload: unknown,
  ): TaskSnapshot {
    return this.tx(() => {
      const row = this.mustTask(ref.id)
      this.perm(actor, op)
      this.checkRevision(row, ref)
      this.checkPhase(row, allowedPhases, op)
      this.appendEvent(row.task_id, row.revision + 1, kind, actor, payload)
      return this.snapshot(row.task_id)
    })
  }

  private systemBlock(
    actor: Actor,
    op: string,
    taskId: TaskId,
    reason: { code: string; message: string },
  ): TaskSnapshot {
    nonEmpty(reason?.code, 'reason.code')
    nonEmpty(reason?.message, 'reason.message')
    return this.tx(() => {
      const row = this.mustTask(taskId)
      if (row.phase === 'blocked') return this.snapshot(row.task_id)
      this.checkPhase(row, ['active'], op)
      this.appendEvent(row.task_id, row.revision + 1, 'task.blocked', actor, reason)
      return this.snapshot(row.task_id)
    })
  }

  // ---------- 任务生命周期 ----------

  create(actor: Actor, input: {
    title: string
    objective: string
    acceptance: AcceptanceSpec
    budget?: Budget
  }): TaskSnapshot {
    this.perm(actor, 'create')
    nonEmpty(input?.title, 'title')
    nonEmpty(input?.objective, 'objective')
    if (input.acceptance?.kind !== 'owner-confirm' && input.acceptance?.kind !== 'checks') {
      raise('INVALID_INPUT', 'acceptance.kind must be owner-confirm or checks')
    }
    if (input.acceptance.kind === 'checks' && !Array.isArray(input.acceptance.checks)) {
      raise('INVALID_INPUT', 'acceptance.checks must be an array')
    }
    if (input.acceptance.kind === 'checks') {
      for (const check of input.acceptance.checks) {
        if (check?.kind === 'file-exists') {
          absolutePath(check.path, 'check.path')
        } else if (check?.kind === 'file-sha256') {
          absolutePath(check.path, 'check.path')
          if (typeof check.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(check.sha256)) {
            raise('INVALID_INPUT', 'check.sha256 must be 64 lowercase hex characters')
          }
        } else {
          raise('INVALID_INPUT', `unknown check kind: ${String((check as { kind?: unknown })?.kind)}`)
        }
      }
    }
    checkBudget(input.budget)
    const id = `task-${randomUUID()}` as TaskId
    return this.tx(() => {
      if (actor.kind === 'model') {
        const row = this.db
          .prepare("SELECT COUNT(*) AS c FROM tasks WHERE phase NOT IN ('done','cancelled','stopped-by-owner')")
          .get() as { c: number }
        if (row.c >= MODEL_TASK_LIMIT) {
          raise('TASK_LIMIT', `model may hold at most ${MODEL_TASK_LIMIT} unfinished tasks (current ${row.c})`)
        }
      }
      this.appendEvent(id, 1, 'task.created', actor, {
        title: input.title,
        objective: input.objective,
        acceptance: input.acceptance,
        budget: input.budget ?? {},
      })
      return this.snapshot(id)
    })
  }

  activate(actor: Actor, ref: TaskRef): TaskSnapshot {
    return this.transition(actor, ref, 'activate', ['draft'], 'task.activated', {})
  }

  bindSession(actor: Actor, ref: TaskRef, sessionId: string): TaskSnapshot {
    nonEmpty(sessionId, 'sessionId')
    return this.tx(() => {
      const row = this.mustTask(ref.id)
      this.perm(actor, 'bindSession')
      this.checkRevision(row, ref)
      this.checkPhase(row, ['draft', 'active', 'paused', 'blocked'], 'bindSession')
      const existing = this.taskForSession(sessionId)
      if (existing !== undefined && existing.id !== row.task_id) {
        raise('INVALID_TRANSITION', `session ${sessionId} already bound to task ${existing.id}`)
      }
      this.appendEvent(row.task_id, row.revision + 1, 'task.session-bound', actor, { sessionId })
      return this.snapshot(row.task_id)
    })
  }

  taskForSession(sessionId: string): TaskSnapshot | undefined {
    return taskForSessionView(this.db, sessionId)
  }

  recentClosedTasksForSession(sessionId: string, limit = 2): TaskSnapshot[] {
    return recentClosedTasksForSessionView(this.db, sessionId, limit)
  }

  pause(actor: Actor, ref: TaskRef): TaskSnapshot {
    return this.transition(actor, ref, 'pause', ['active'], 'task.paused', {})
  }

  block(
    actor: Actor,
    ref: TaskRef,
    reason: { code: string; message: string; missingEvidence?: string[]; verifiedFacts?: string[] },
  ): TaskSnapshot {
    nonEmpty(reason?.code, 'reason.code')
    nonEmpty(reason?.message, 'reason.message')
    const payload: Record<string, unknown> = {
      code: reason.code.trim(),
      message: reason.message.trim(),
    }
    if (reason.missingEvidence !== undefined) {
      const clean = sanitizeStringList(reason.missingEvidence, 'reason.missingEvidence')
      if (clean.length > 0) payload.missingEvidence = clean
    }
    if (reason.verifiedFacts !== undefined) {
      const clean = sanitizeStringList(reason.verifiedFacts, 'reason.verifiedFacts')
      if (clean.length > 0) payload.verifiedFacts = clean
    }
    return this.transition(actor, ref, 'block', ['active'], 'task.blocked', payload)
  }

  unblock(actor: Actor, ref: TaskRef): TaskSnapshot {
    return this.tx(() => {
      const row = this.mustTask(ref.id)
      this.perm(actor, 'unblock')
      this.checkRevision(row, ref)
      this.checkPhase(row, ['blocked'], 'unblock')
      const blocked = JSON.parse(row.blocked_json ?? '{}') as { by?: string }
      if (actor.kind === 'model' && blocked.by !== 'model') {
        raise('FORBIDDEN', `model may only unblock self-imposed blocks (by='${blocked.by ?? '?'}')`)
      }
      this.checkBudgetGate(actor, row, 'unblock')
      this.appendEvent(row.task_id, row.revision + 1, 'task.unblocked', actor, {})
      return this.snapshot(row.task_id)
    })
  }

  resume(actor: Actor, ref: TaskRef): TaskSnapshot {
    return this.tx(() => {
      const row = this.mustTask(ref.id)
      this.perm(actor, 'resume')
      this.checkRevision(row, ref)
      this.checkPhase(row, ['paused'], 'resume')
      this.checkBudgetGate(actor, row, 'resume')
      this.appendEvent(row.task_id, row.revision + 1, 'task.resumed', actor, {})
      return this.snapshot(row.task_id)
    })
  }

  /** 固定 owner 通道：重设预算上限；非终态任务可用，不查修订号。 */
  setBudget(ref: TaskRef, budget: Budget): TaskSnapshot {
    checkBudget(budget)
    return this.tx(() => {
      const row = this.mustTask(ref.id)
      if (TERMINAL.has(row.phase)) {
        raise('INVALID_TRANSITION', `setBudget: task ${row.task_id} is terminal '${row.phase}'`)
      }
      this.appendEvent(row.task_id, row.revision + 1, 'task.budget-set', OWNER, { budget: budget ?? {} })
      return this.snapshot(row.task_id)
    })
  }

  claimDone(
    actor: Actor,
    ref: TaskRef,
    opts?: { requireReproCapsule?: boolean; verifyArtifacts?: boolean; review?: TaskReviewBrief },
  ): TaskSnapshot {
    const review = opts?.review === undefined ? undefined : validateTaskReviewBrief(opts.review)
    const payload = review === undefined ? {} : { review }
    if (!opts?.requireReproCapsule && !opts?.verifyArtifacts) {
      return this.transition(actor, ref, 'claimDone', ['active'], 'task.done-claimed', payload)
    }
    return this.tx(() => {
      const row = this.mustTask(ref.id)
      this.perm(actor, 'claimDone')
      this.checkRevision(row, ref)
      this.checkPhase(row, ['active'], 'claimDone')
      const records = this.evidence(ref.id)
      if (opts?.requireReproCapsule) {
        if (records.length === 0) {
          raise(
            'EVIDENCE_MISSING',
            `claimDone: task ${row.task_id} requires complete repro capsule (no evidence attached; missing: ${REQUIRED_REPRO_FIELDS.join(', ')})`,
          )
        }
        const results = records.map((ev) => checkReproCompleteness(ev.repro))
        if (!results.some((r) => r.ok)) {
          const firstMissing = results[0]?.missing ?? [...REQUIRED_REPRO_FIELDS]
          raise(
            'EVIDENCE_MISSING',
            `claimDone: task ${row.task_id} requires complete repro capsule (0/${records.length} complete; missing: ${firstMissing.join(', ')})`,
          )
        }
      }
      if (opts?.verifyArtifacts) {
        const latest = new Map(records.map((ev) => [ev.artifactPath, ev.sha256]))
        for (const [p, digest] of latest) {
          if (!existsSync(p)) raise('EVIDENCE_MISSING', `claimDone: missing evidence (${p})`)
          if (isStructuredDeliverablePath(p)) {
            const blocking = blockingArtifactProblems(verifyArtifact(p))
            if (blocking.length) {
              const detail = blocking.slice(0, 5).map((pr) => `[${pr.code}] ${pr.detail}`).join('; ')
              raise('ARTIFACT_INVALID', `claimDone: structured deliverable failed validation (${p}): ${detail}`)
            }
          }
          if (sha256File(p) !== digest) {
            raise('ARTIFACT_INVALID', `ARTIFACT_STALE: ${p} 已变化。核对后重新调用 voidia_task_add_evidence。`)
          }
        }
      }
      this.appendEvent(row.task_id, row.revision + 1, 'task.done-claimed', actor, payload)
      return this.snapshot(row.task_id)
    })
  }

  cancel(actor: Actor, ref: TaskRef): TaskSnapshot {
    return this.tx(() => {
      const row = this.mustTask(ref.id)
      this.perm(actor, 'cancel')
      this.checkRevision(row, ref)
      if (TERMINAL.has(row.phase)) {
        raise('INVALID_TRANSITION', `cancel: task ${row.task_id} already '${row.phase}'`)
      }
      this.appendEvent(row.task_id, row.revision + 1, 'task.cancelled', actor, {})
      return this.snapshot(row.task_id)
    })
  }

  stopByOwner(taskId: TaskId): TaskSnapshot | null {
    return this.tx(() => {
      const row = this.mustTask(taskId)
      if (TERMINAL.has(row.phase) || row.phase === 'stopped-by-owner') return null
      this.appendEvent(row.task_id, row.revision + 1, 'task.stopped', STOP, {})
      return this.snapshot(row.task_id)
    })
  }

  /** 后台 Actor 遇未授权动作时的系统级阻塞（固定 system/authority 通道）。 */
  blockForApproval(taskId: TaskId, reason: { code: string; message: string }): TaskSnapshot {
    return this.systemBlock(AUTHORITY, 'blockForApproval', taskId, reason)
  }

  /** M3-1 接力引擎进度闸停滞系统级阻塞（固定 system/relay 通道）。 */
  blockForRelay(taskId: TaskId, reason: { code: string; message: string }): TaskSnapshot {
    return this.systemBlock(RELAY, 'blockForRelay', taskId, reason)
  }

  /** 固定系统接力通道：保存换棒检查点，严禁删改初始硬约束。 */
  saveRelayCheckpoint(taskId: TaskId, input: SaveTaskCheckpointInput): TaskCheckpoint {
    return saveCheckpointOp(this.writeContext(), RELAY, taskId, input)
  }

  /** 带权限矩阵通道：仅 owner 允许直写（可显式修订硬约束），model 一律 FORBIDDEN。 */
  saveCheckpoint(actor: Actor, taskId: TaskId, input: SaveTaskCheckpointInput): TaskCheckpoint {
    this.perm(actor, 'saveCheckpoint')
    return saveCheckpointOp(this.writeContext(), actor, taskId, input)
  }

  recordWorkspaceSnapshot(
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
    return recordWorkspaceSnapshotOp(this.writeContext(), taskId, input)
  }

  markStepIrreversible(
    taskId: TaskId,
    input: {
      stepNo: number
      toolName: string
      actionSummary: string
      capabilities?: readonly string[]
    },
  ): IrreversibleActionRecord {
    return markStepIrreversibleOp(this.writeContext(), taskId, input)
  }

  recordWorkspaceUndo(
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
    return recordWorkspaceUndoOp(this.writeContext(), taskId, input)
  }

  resumeFromStop(actor: Actor, ref: TaskRef): TaskSnapshot {
    return this.transition(actor, ref, 'resumeFromStop', ['stopped-by-owner'], 'task.resumed-from-stop', {})
  }

  // ---------- 验收 ----------

  async verify(ref: TaskRef): Promise<TaskSnapshot> {
    if (this.readOnly) raise('READ_ONLY', 'ledger opened read-only')
    const pre = this.mustTask(ref.id)
    if (pre.phase !== 'verifying') {
      raise('INVALID_TRANSITION', `verify: task ${ref.id} is '${pre.phase}', not 'verifying'`)
    }
    const acceptance = JSON.parse(pre.acceptance_json) as AcceptanceSpec
    if (acceptance.kind !== 'checks') {
      raise('INVALID_TRANSITION', `verify: task ${ref.id} acceptance is '${acceptance.kind}', needs owner ruling`)
    }
    const results = (acceptance as { checks: CheckSpec[] }).checks.map((check) => runCheck(check))
    const ok = results.every((r) => r.ok)
    const rejection = ok ? null : results.filter((r) => !r.ok).map((r) => r.detail).join('; ')
    return this.tx(() => {
      const row = this.mustTask(ref.id)
      if (row.phase !== 'verifying') {
        raise('INVALID_TRANSITION', `verify: task ${ref.id} left 'verifying' before commit`)
      }
      this.appendEvent(row.task_id, row.revision + 1, 'task.verified', VERIFIER, { ok, results, rejection })
      return this.snapshot(row.task_id)
    })
  }

  ownerAccept(ref: TaskRef): TaskSnapshot {
    return this.tx(() => {
      const row = this.mustTask(ref.id)
      this.checkPhase(row, ['verifying'], 'ownerAccept')
      this.appendEvent(row.task_id, row.revision + 1, 'task.owner-accepted', OWNER, {})
      return this.snapshot(row.task_id)
    })
  }

  ownerReject(ref: TaskRef, reason: string): TaskSnapshot {
    nonEmpty(reason, 'reason')
    return this.tx(() => {
      const row = this.mustTask(ref.id)
      this.checkPhase(row, ['verifying'], 'ownerReject')
      this.appendEvent(row.task_id, row.revision + 1, 'task.owner-rejected', OWNER, { reason })
      return this.snapshot(row.task_id)
    })
  }

  // ---------- 备注与恢复点 ----------

  note(actor: Actor, ref: TaskRef, text: string): TaskSnapshot {
    if (typeof text !== 'string') raise('INVALID_INPUT', 'text must be a string')
    return this.tx(() => {
      const row = this.mustTask(ref.id)
      this.perm(actor, 'note')
      this.checkRevision(row, ref)
      if (TERMINAL.has(row.phase)) {
        raise('INVALID_TRANSITION', `note: task ${row.task_id} is terminal '${row.phase}'`)
      }
      this.appendEvent(row.task_id, row.revision + 1, 'task.noted', actor, { text })
      return this.snapshot(row.task_id)
    })
  }

  setResume(actor: Actor, ref: TaskRef, r: { next: string | null; open: string[] }): TaskSnapshot {
    if (r === null || typeof r !== 'object' || !Array.isArray(r.open) || !r.open.every((x) => typeof x === 'string')) {
      raise('INVALID_INPUT', 'resume must be { next: string|null, open: string[] }')
    }
    if (r.next !== null && typeof r.next !== 'string') {
      raise('INVALID_INPUT', 'resume.next must be string or null')
    }
    return this.tx(() => {
      const row = this.mustTask(ref.id)
      this.perm(actor, 'setResume')
      this.checkRevision(row, ref)
      if (TERMINAL.has(row.phase)) {
        raise('INVALID_TRANSITION', `setResume: task ${row.task_id} is terminal '${row.phase}'`)
      }
      this.appendEvent(row.task_id, row.revision + 1, 'task.resume-set', actor, { next: r.next, open: r.open })
      return this.snapshot(row.task_id)
    })
  }

  // ---------- 步骤（委托至 ledger-steps.ts） ----------

  beginStep(actor: Actor, taskId: TaskId, s: {
    stepNo: number
    name: string
    idempotent: boolean
    toolCallRef?: string
  }): BeginStepResult {
    return beginStepOp(this.stepContext(), actor, taskId, s)
  }

  retryUnknownStep(actor: Actor, taskId: TaskId, stepNo: number): void {
    retryUnknownStepOp(this.stepContext(), actor, taskId, stepNo)
  }

  ownerConfirmStep(ref: TaskRef, receipt: { stepNo: number; toolCallRef: string; outputRef: string }): void {
    ownerConfirmStepOp(this.stepContext(), ref, receipt)
  }

  endStep(actor: Actor, taskId: TaskId, stepNo: number, r: {
    status: 'succeeded' | 'failed'
    outputRef?: string
  }): void {
    endStepOp(this.stepContext(), actor, taskId, stepNo, r)
  }

  // ---------- 证据与预算 ----------

  addEvidence(
    actor: Actor,
    ref: TaskRef,
    e: { artifactPath: string; producedBy: string; repro?: ReproCapsule },
  ): TaskSnapshot {
    this.perm(actor, 'addEvidence')
    nonEmpty(e?.artifactPath, 'artifactPath')
    nonEmpty(e?.producedBy, 'producedBy')
    absolutePath(e.artifactPath, 'artifactPath')
    const cleanRepro = e.repro === undefined ? undefined : validateReproCapsule(e.repro)
    const resolved = resolve(e.artifactPath)
    if (!existsSync(resolved)) {
      raise('EVIDENCE_MISSING', `evidence file not found: ${resolved}`)
    }
    const sha = sha256File(resolved)
    return this.tx(() => {
      const row = this.mustTask(ref.id)
      this.checkRevision(row, ref)
      if (TERMINAL.has(row.phase)) {
        raise('INVALID_TRANSITION', `addEvidence: task ${row.task_id} is terminal '${row.phase}'`)
      }
      this.appendEvent(row.task_id, row.revision + 1, 'evidence.added', actor, {
        artifactPath: e.artifactPath,
        sha256: sha,
        producedBy: e.producedBy,
        ...(cleanRepro === undefined ? {} : { repro: cleanRepro }),
      })
      return this.snapshot(row.task_id)
    })
  }

  chargeUsage(taskId: TaskId, u: Partial<Usage>): TaskSnapshot {
    for (const [k, v] of Object.entries(u ?? {})) {
      if (!['costUsd', 'rounds', 'ms'].includes(k)) {
        raise('INVALID_INPUT', `unknown usage field: ${k}`)
      }
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
        raise('INVALID_INPUT', `usage.${k} must be a non-negative number`)
      }
    }
    return this.tx(() => {
      const row = this.mustTask(taskId)
      if (TERMINAL.has(row.phase)) {
        raise('INVALID_TRANSITION', `chargeUsage: task ${row.task_id} is terminal '${row.phase}'`)
      }
      this.appendEvent(row.task_id, row.revision + 1, 'usage.charged', BUDGET, { delta: u })
      return this.snapshot(row.task_id)
    })
  }

  // ---------- 恢复、校验、迁移 ----------

  recoverOnStartup(): StepRecord[] {
    return recoverOnStartupOp(this.stepContext())
  }

  verifyChain(): VerifyChainResult {
    return verifyLedgerChainView(this.db)
  }

  rebuildProjections(): void {
    this.tx(() => rebuildProjectionsView(this.db))
  }

  exportDoc(): LedgerExportDoc {
    return exportDocView(this.db)
  }

  outcomeEvents(): Array<{ seq: number; taskId: TaskId; outcome: 'success' | 'failure'; ts: number }> {
    return listOutcomeEventsView(this.db)
  }

  static importDoc(dbPath: string, doc: LedgerExportDoc): Ledger {
    if (doc === null || typeof doc !== 'object' || (doc.format !== 'voidia-ledger/1' && doc.format !== 'prts-ledger/1') || !Array.isArray(doc.events)) {
      raise('INVALID_INPUT', "doc must be { format: 'voidia-ledger/1', events: [] }")
    }
    validateImportEvents(doc.events)

    const ledger = Ledger.open(dbPath)
    try {
      ledger.tx(() => {
        const count = (ledger.db.prepare('SELECT COUNT(*) AS c FROM ledger_events').get() as { c: number }).c
        if (count !== 0) {
          raise('INVALID_INPUT', `target database is not empty (${count} events)`)
        }
        const insert = ledger.db.prepare(
          `INSERT INTO ledger_events (seq, task_id, revision, kind, actor_json, payload_json, ts, prev_hash, hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        for (const e of doc.events) {
          insert.run(e.seq, e.task_id, e.revision, e.kind, JSON.stringify(e.actor), canonicalJson(e.payload), e.ts, e.prev_hash, e.hash)
          applyEvent(ledger.db, {
            seq: e.seq,
            task_id: e.task_id,
            revision: e.revision,
            kind: e.kind,
            actor: e.actor,
            payload: e.payload,
            ts: e.ts,
            prev_hash: e.prev_hash,
            hash: e.hash,
          })
        }
      })
      return ledger
    } catch (err) {
      try { ledger.close() } catch { /* 已关 */ }
      throw err
    }
  }
}
