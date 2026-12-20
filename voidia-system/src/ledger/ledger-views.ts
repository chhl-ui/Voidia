/**
 * ledger.ts 的只读视图：行映射与查询函数（接收 DatabaseSync，不持有可变状态）。
 * 由 Ledger 的只读方法委托，保持原 SQL / 返回结构与字段顺序。
 */
import type { DatabaseSync } from 'node:sqlite'
import { verifyChainRows } from '../chain/index.ts'
import { raise } from './errors.ts'
import { applyEvent } from './fold.ts'
import { eventOf, ledgerEventFields } from './ledger-schema.ts'
import type {
  CheckpointRow,
  EventDbRow,
  IrreversibleActionRow,
  StepRow,
  TaskRow,
  WorkspaceSnapshotRow,
} from './ledger-schema.ts'
import type {
  AcceptanceSpec,
  Budget,
  CheckpointArtifactRef,
  EvidenceRecord,
  FailureTombstoneSummary,
  IrreversibleActionRecord,
  LedgerEventRow,
  LedgerExportDoc,
  RelayTriggerKind,
  ReproCapsule,
  StepRecord,
  TaskBlockedReason,
  TaskCheckpoint,
  TaskId,
  TaskPhase,
  TaskReviewBrief,
  TaskSnapshot,
  Usage,
  VerifyChainResult,
  WorkspaceSnapshotBackend,
  WorkspaceSnapshotKind,
  WorkspaceSnapshotRecord,
  WorkspaceUndoRecord,
} from './types.ts'

export function toSnapshot(row: TaskRow): TaskSnapshot {
  const snap: TaskSnapshot = {
    id: row.task_id as TaskId,
    revision: row.revision,
    title: row.title,
    objective: row.objective,
    phase: row.phase as TaskPhase,
    acceptance: JSON.parse(row.acceptance_json) as AcceptanceSpec,
    budget: JSON.parse(row.budget_json) as Budget,
    usage: JSON.parse(row.usage_json) as Usage,
    resume: JSON.parse(row.resume_json) as TaskSnapshot['resume'],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
  if (row.phase === 'blocked' && row.blocked_json) {
    // 存的是 {code, message, by, missingEvidence?, verifiedFacts?}（fold.ts 的 task.blocked 分支从事件 actor 取 by）。
    // 按快照声明的完整形状断言，别在这里窄化——窄化会让 `by` 在类型上消失。
    snap.blockedReason = JSON.parse(row.blocked_json) as TaskBlockedReason
  }
  if (typeof row.review_json === 'string' && row.review_json !== '') {
    snap.review = JSON.parse(row.review_json) as TaskReviewBrief
  }
  if (row.last_rejection !== null) {
    snap.lastRejection = row.last_rejection
  }
  return snap
}

export function listTasksView(db: DatabaseSync, phase?: TaskPhase): TaskSnapshot[] {
  const rows = phase
    ? db.prepare('SELECT * FROM tasks WHERE phase = ? ORDER BY created_at, task_id').all(phase)
    : db.prepare('SELECT * FROM tasks ORDER BY created_at, task_id').all()
  return (rows as unknown as TaskRow[]).map((r) => toSnapshot(r))
}

export function toStep(row: StepRow): StepRecord {
  const rec: StepRecord = {
    taskId: row.task_id as TaskId,
    stepNo: row.step_no,
    name: row.name,
    idempotent: row.idempotent !== 0,
    status: row.status as StepRecord['status'],
  }
  if (row.tool_call_ref !== null) rec.toolCallRef = row.tool_call_ref
  if (row.output_ref !== null) rec.outputRef = row.output_ref
  return rec
}

export function listStepsView(db: DatabaseSync, taskId: TaskId): StepRecord[] {
  const rows = db.prepare('SELECT * FROM task_steps WHERE task_id = ? ORDER BY step_no').all(taskId) as unknown as StepRow[]
  return rows.map((r) => toStep(r))
}

export function hasRetryableStepsView(db: DatabaseSync, taskId: TaskId): boolean {
  return db.prepare(
    "SELECT 1 FROM task_steps WHERE task_id = ? AND status IN ('failed', 'unknown') LIMIT 1",
  ).get(taskId) !== undefined
}

export function mapEvidenceRow(r: {
  task_id: string
  artifact_path: string
  sha256: string
  produced_by: string
  recorded_at: number
  repro_json?: string | null
}): EvidenceRecord {
  const rec: EvidenceRecord = {
    taskId: r.task_id as TaskId,
    artifactPath: r.artifact_path,
    sha256: r.sha256,
    producedBy: r.produced_by,
    recordedAt: r.recorded_at,
  }
  if (typeof r.repro_json === 'string' && r.repro_json !== '') {
    rec.repro = JSON.parse(r.repro_json) as ReproCapsule
  }
  return rec
}

export function listEvidenceView(db: DatabaseSync, taskId: TaskId): EvidenceRecord[] {
  const rows = db.prepare('SELECT * FROM evidence WHERE task_id = ? ORDER BY rowid').all(taskId) as {
    task_id: string; artifact_path: string; sha256: string; produced_by: string; recorded_at: number; repro_json?: string | null
  }[]
  return rows.map((r) => mapEvidenceRow(r))
}

export function listAllEvidenceView(db: DatabaseSync): EvidenceRecord[] {
  const rows = db.prepare('SELECT * FROM evidence ORDER BY rowid').all() as {
    task_id: string; artifact_path: string; sha256: string; produced_by: string; recorded_at: number; repro_json?: string | null
  }[]
  return rows.map((r) => mapEvidenceRow(r))
}

export function toCheckpoint(row: CheckpointRow): TaskCheckpoint {
  return {
    checkpointId: row.checkpoint_id,
    taskId: row.task_id as TaskId,
    epoch: row.epoch,
    ...(row.parent_checkpoint_id === null ? {} : { parentCheckpointId: row.parent_checkpoint_id }),
    trigger: row.trigger as RelayTriggerKind,
    ...(row.source_session_id === null ? {} : { sourceSessionId: row.source_session_id }),
    hardConstraints: JSON.parse(row.hard_constraints_json) as string[],
    completedMilestones: JSON.parse(row.completed_milestones_json) as string[],
    artifacts: JSON.parse(row.artifacts_json) as CheckpointArtifactRef[],
    tombstones: JSON.parse(row.tombstones_json) as FailureTombstoneSummary[],
    nextAction: row.next_action,
    progressSignature: row.progress_signature,
    createdAt: row.created_at,
  }
}

export function latestCheckpointView(db: DatabaseSync, taskId: TaskId): TaskCheckpoint | undefined {
  const row = db.prepare(
    'SELECT * FROM task_checkpoints WHERE task_id = ? ORDER BY epoch DESC LIMIT 1',
  ).get(taskId) as CheckpointRow | undefined
  return row === undefined ? undefined : toCheckpoint(row)
}

export function getCheckpointView(db: DatabaseSync, checkpointId: string): TaskCheckpoint | undefined {
  const row = db.prepare(
    'SELECT * FROM task_checkpoints WHERE checkpoint_id = ?',
  ).get(checkpointId) as CheckpointRow | undefined
  return row === undefined ? undefined : toCheckpoint(row)
}

export function listCheckpointsView(db: DatabaseSync, taskId: TaskId): TaskCheckpoint[] {
  const rows = db.prepare(
    'SELECT * FROM task_checkpoints WHERE task_id = ? ORDER BY epoch ASC',
  ).all(taskId) as unknown as CheckpointRow[]
  return rows.map((r) => toCheckpoint(r))
}

export function toWorkspaceSnapshot(row: WorkspaceSnapshotRow): WorkspaceSnapshotRecord {
  return {
    snapshotId: row.snapshot_id,
    taskId: row.task_id as TaskId,
    stepNo: row.step_no,
    backend: row.backend as WorkspaceSnapshotBackend,
    kind: row.kind as WorkspaceSnapshotKind,
    toolName: row.tool_name,
    ref: row.ref,
    workspaceHash: row.workspace_hash,
    affectedPaths: JSON.parse(row.affected_paths_json) as string[],
    createdAt: row.created_at,
  }
}

export function toIrreversibleAction(row: IrreversibleActionRow): IrreversibleActionRecord {
  return {
    seq: row.seq,
    taskId: row.task_id as TaskId,
    stepNo: row.step_no,
    toolName: row.tool_name,
    actionSummary: row.action_summary,
    capabilities: JSON.parse(row.capabilities_json) as string[],
    recordedAt: row.recorded_at,
  }
}

export function getWorkspaceSnapshotView(db: DatabaseSync, snapshotId: string): WorkspaceSnapshotRecord | undefined {
  const row = db.prepare(
    'SELECT * FROM task_snapshots WHERE snapshot_id = ?',
  ).get(snapshotId) as WorkspaceSnapshotRow | undefined
  return row === undefined ? undefined : toWorkspaceSnapshot(row)
}

export function listWorkspaceSnapshotsView(db: DatabaseSync, taskId: TaskId): WorkspaceSnapshotRecord[] {
  const rows = db.prepare(
    'SELECT * FROM task_snapshots WHERE task_id = ? ORDER BY created_at ASC, rowid ASC',
  ).all(taskId) as unknown as WorkspaceSnapshotRow[]
  return rows.map((r) => toWorkspaceSnapshot(r))
}

export function listIrreversibleActionsView(
  db: DatabaseSync,
  taskId: TaskId,
  opts?: { fromStepNo?: number; fromTs?: number },
): IrreversibleActionRecord[] {
  const clauses = ['task_id = ?']
  const params: Array<string | number> = [taskId]
  if (opts?.fromStepNo !== undefined) {
    clauses.push('step_no >= ?')
    params.push(opts.fromStepNo)
  }
  if (opts?.fromTs !== undefined) {
    clauses.push('recorded_at >= ?')
    params.push(opts.fromTs)
  }
  const rows = db.prepare(
    `SELECT * FROM task_irreversible_actions WHERE ${clauses.join(' AND ')} ORDER BY step_no ASC, seq ASC`,
  ).all(...params) as unknown as IrreversibleActionRow[]
  return rows.map((r) => toIrreversibleAction(r))
}

export function listWorkspaceUndosView(db: DatabaseSync, taskId: TaskId): WorkspaceUndoRecord[] {
  const rows = db.prepare(
    "SELECT payload_json, ts FROM ledger_events WHERE task_id = ? AND kind = 'workspace.undo-performed' ORDER BY seq ASC",
  ).all(taskId) as unknown as Array<{ payload_json: string; ts: number }>
  return rows.map((r) => {
    const p = JSON.parse(r.payload_json) as Omit<WorkspaceUndoRecord, 'taskId' | 'performedAt'>
    return {
      ...p,
      taskId,
      performedAt: r.ts,
    }
  })
}

function ledgerRows(db: DatabaseSync): Iterable<EventDbRow> {
  return db.prepare('SELECT * FROM ledger_events ORDER BY seq').iterate() as unknown as Iterable<EventDbRow>
}

export function verifyLedgerChainView(db: DatabaseSync, onVerified?: (event: LedgerEventRow) => void): VerifyChainResult {
  return verifyChainRows(ledgerRows(db), ledgerEventFields, onVerified)
}

export function exportDocView(db: DatabaseSync): LedgerExportDoc {
  return { format: 'voidia-ledger/1', events: Array.from(ledgerRows(db), eventOf) }
}

export function listOutcomeEventsView(db: DatabaseSync): Array<{ seq: number; taskId: TaskId; outcome: 'success' | 'failure'; ts: number }> {
  const rows = db.prepare(
    `SELECT seq, task_id, kind, payload_json, ts FROM ledger_events
      WHERE kind IN ('task.owner-accepted', 'task.owner-rejected', 'task.verified') ORDER BY seq`,
  ).all() as unknown as Array<{ seq: number; task_id: string; kind: string; payload_json: string; ts: number }>
  const out: Array<{ seq: number; taskId: TaskId; outcome: 'success' | 'failure'; ts: number }> = []
  for (const r of rows) {
    const outcome: 'success' | 'failure' = r.kind === 'task.owner-accepted'
      ? 'success'
      : r.kind === 'task.owner-rejected'
        ? 'failure'
        : ((JSON.parse(r.payload_json) as { ok?: unknown }).ok === true ? 'success' : 'failure')
    out.push({ seq: r.seq, taskId: r.task_id as TaskId, outcome, ts: r.ts })
  }
  return out
}

export function taskForSessionView(db: DatabaseSync, sessionId: string): TaskSnapshot | undefined {
  const row = db.prepare(
    `SELECT t.* FROM tasks t JOIN task_bindings b ON b.task_id = t.task_id
      WHERE b.session_id = ? AND t.phase NOT IN ('done','cancelled','stopped-by-owner')`,
  ).get(sessionId) as TaskRow | undefined
  return row === undefined ? undefined : toSnapshot(row)
}

export function recentClosedTasksForSessionView(db: DatabaseSync, sessionId: string, limit = 2): TaskSnapshot[] {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') return []
  const n = typeof limit === 'number' && Number.isFinite(limit)
    ? Math.max(1, Math.min(10, Math.floor(limit)))
    : 2
  const rows = db.prepare(
    `SELECT t.* FROM tasks t JOIN task_bindings b ON b.task_id = t.task_id
      WHERE b.session_id = ? AND t.phase IN ('done','cancelled','stopped-by-owner')
      ORDER BY t.updated_at DESC, t.task_id DESC LIMIT ?`,
  ).all(sessionId, n) as unknown as TaskRow[]
  return rows.map((r) => toSnapshot(r))
}

export function rebuildProjectionsView(db: DatabaseSync): void {
  db.exec('DELETE FROM task_irreversible_actions')
  const hasSeq = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'").get()
  if (hasSeq !== undefined) db.exec("DELETE FROM sqlite_sequence WHERE name = 'task_irreversible_actions'")
  db.exec('DELETE FROM task_snapshots')
  db.exec('DELETE FROM task_checkpoints')
  db.exec('DELETE FROM evidence')
  db.exec('DELETE FROM task_steps')
  db.exec('DELETE FROM task_bindings')
  db.exec('DELETE FROM tasks')
  const result = verifyLedgerChainView(db, event => applyEvent(db, event))
  if (!result.ok) raise('CHAIN_BROKEN', `ledger hash chain broken at seq ${result.brokenAtSeq}`)
}
