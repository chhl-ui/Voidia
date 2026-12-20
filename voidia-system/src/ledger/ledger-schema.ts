/**
 * ledger.ts 的 DDL schema、行类型、常量与迁移（纯 schema / helper，不持有状态）。
 * 校验与规范化函数已拆至 ledger-validate.ts，此处保留 re-export 以兼容既有调用方。
 */
import type { DatabaseSync } from 'node:sqlite'
import { ensureColumn } from '../chain/sqlite-util.ts'
import {
  RELAY_TRIGGER_KINDS,
  type Actor,
  type LedgerEventRow,
} from './types.ts'

export {
  MAX_TOMBSTONE_LINES,
  MAX_TOMBSTONE_CHARS,
  MAX_CHECKPOINT_LIST,
  REPRO_FIELDS,
  REVIEW_FIELDS,
  MAX_REVIEW_LIST_ITEMS,
  MAX_REVIEW_ITEM_CHARS,
  MAX_REVIEW_TEXT_CHARS,
  clampTombstoneSummary,
  computeCheckpointProgressSignature,
  sanitizeConstraintList,
  sanitizeArtifactRefs,
  sanitizeTombstones,
  clipText,
  sanitizeStringList,
  validateTaskReviewBrief,
  validateReproCapsule,
  nonEmpty,
  positiveInt,
  absolutePath,
  checkBudget,
} from './ledger-validate.ts'

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS ledger_events (
  seq INTEGER PRIMARY KEY,
  task_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  kind TEXT NOT NULL,
  actor_json TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  ts INTEGER NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  title TEXT NOT NULL,
  objective TEXT NOT NULL,
  phase TEXT NOT NULL,
  blocked_json TEXT,
  review_json TEXT,
  last_rejection TEXT,
  acceptance_json TEXT NOT NULL,
  budget_json TEXT NOT NULL,
  usage_json TEXT NOT NULL,
  resume_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS task_steps (
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  step_no INTEGER NOT NULL,
  name TEXT NOT NULL,
  idempotent INTEGER NOT NULL,
  status TEXT NOT NULL,
  tool_call_ref TEXT,
  output_ref TEXT,
  PRIMARY KEY (task_id, step_no)
);
CREATE TABLE IF NOT EXISTS evidence (
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  artifact_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  produced_by TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  repro_json TEXT
);
CREATE TABLE IF NOT EXISTS task_bindings (
  task_id TEXT PRIMARY KEY REFERENCES tasks(task_id),
  session_id TEXT NOT NULL,
  bound_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS task_bindings_session ON task_bindings(session_id);
CREATE TABLE IF NOT EXISTS task_checkpoints (
  checkpoint_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  epoch INTEGER NOT NULL,
  parent_checkpoint_id TEXT,
  trigger TEXT NOT NULL,
  source_session_id TEXT,
  hard_constraints_json TEXT NOT NULL,
  completed_milestones_json TEXT NOT NULL,
  artifacts_json TEXT NOT NULL,
  tombstones_json TEXT NOT NULL,
  next_action TEXT NOT NULL,
  progress_signature TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(task_id, epoch)
);
CREATE INDEX IF NOT EXISTS task_checkpoints_task_epoch ON task_checkpoints(task_id, epoch);
CREATE TABLE IF NOT EXISTS task_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  step_no INTEGER,
  backend TEXT NOT NULL,
  kind TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  ref TEXT NOT NULL,
  workspace_hash TEXT NOT NULL,
  affected_paths_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS task_snapshots_task_created ON task_snapshots(task_id, created_at);
CREATE TABLE IF NOT EXISTS task_irreversible_actions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  step_no INTEGER NOT NULL,
  tool_name TEXT NOT NULL,
  action_summary TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  recorded_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS task_irreversible_task_step ON task_irreversible_actions(task_id, step_no);
`

export interface TaskRow {
  task_id: string
  revision: number
  title: string
  objective: string
  phase: string
  blocked_json: string | null
  review_json?: string | null
  last_rejection: string | null
  acceptance_json: string
  budget_json: string
  usage_json: string
  resume_json: string
  created_at: number
  updated_at: number
}

export interface EventDbRow {
  seq: number
  task_id: string
  revision: number
  kind: string
  actor_json: string
  payload_json: string
  ts: number
  prev_hash: string
  hash: string
}

export interface StepRow {
  task_id: string
  step_no: number
  name: string
  idempotent: number
  status: string
  tool_call_ref: string | null
  output_ref: string | null
}

export interface CheckpointRow {
  checkpoint_id: string
  task_id: string
  epoch: number
  parent_checkpoint_id: string | null
  trigger: string
  source_session_id: string | null
  hard_constraints_json: string
  completed_milestones_json: string
  artifacts_json: string
  tombstones_json: string
  next_action: string
  progress_signature: string
  created_at: number
}

export interface WorkspaceSnapshotRow {
  snapshot_id: string
  task_id: string
  step_no: number | null
  backend: string
  kind: string
  tool_name: string
  ref: string
  workspace_hash: string
  affected_paths_json: string
  created_at: number
}

export interface IrreversibleActionRow {
  seq: number
  task_id: string
  step_no: number
  tool_name: string
  action_summary: string
  capabilities_json: string
  recorded_at: number
}

export const TERMINAL: ReadonlySet<string> = new Set(['done', 'cancelled'])
export const STOPPED: ReadonlySet<string> = new Set(['cancelled', 'stopped-by-owner'])

/** model 经自由 actor 参数允许的操作；owner 全可；system 一律 FORBIDDEN。 */
export const MODEL_OPS = new Set([
  'create', 'note', 'setResume', 'beginStep', 'endStep', 'addEvidence',
  'claimDone', 'block', 'unblock', 'pause', 'resume',
])

// 注意：**不含 `bindSession`**。「模型永不绑定」要的不只是工具面不暴露——
// 库层也必须拒 model actor，否则任何新工具或内部调用走到 `bindSession` 就会
// 静默失去这条不变量（工具面的负向断言验的是工具名，验不到这里）。
// 回归：test/ledger/task-binding.test.ts 的「model actor 不能 bindSession」用例。

/** 模型侧未结任务上限（draft / active / paused / blocked）。owner 通道不受限。 */
export const MODEL_TASK_LIMIT = 4

export const OWNER: Actor = { kind: 'owner' }
export const VERIFIER: Actor = { kind: 'system', component: 'verifier' }
export const BUDGET: Actor = { kind: 'system', component: 'budget' }
export const STOP: Actor = { kind: 'system', component: 'stop' }
export const RECOVERY: Actor = { kind: 'system', component: 'recovery' }
export const AUTHORITY: Actor = { kind: 'system', component: 'authority' }
export const RELAY: Actor = { kind: 'system', component: 'relay' }
export const UNDO_SYS: Actor = { kind: 'system', component: 'undo' }

export const RELAY_TRIGGER_SET: ReadonlySet<string> = new Set(RELAY_TRIGGER_KINDS)

export function ensureEvidenceReproColumn(db: DatabaseSync): void {
  ensureColumn(db, 'evidence', 'repro_json', 'TEXT')
}

export function ensureTasksReviewColumn(db: DatabaseSync): void {
  ensureColumn(db, 'tasks', 'review_json', 'TEXT')
}

export function ledgerEventFields(row: EventDbRow): Omit<LedgerEventRow, 'prev_hash' | 'hash'> {
  return {
    seq: row.seq,
    task_id: row.task_id,
    revision: row.revision,
    kind: row.kind,
    actor: JSON.parse(row.actor_json) as Actor,
    payload: JSON.parse(row.payload_json),
    ts: row.ts,
  }
}

export function eventOf(row: EventDbRow): LedgerEventRow {
  return { ...ledgerEventFields(row), prev_hash: row.prev_hash, hash: row.hash }
}
