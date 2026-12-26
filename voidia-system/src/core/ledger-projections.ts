import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { openSqliteDb } from '../chain/sqlite-util.ts'
import type { ChainVerifyResult } from '../chain/index.ts'
import { applyEvent } from '../ledger/fold.ts'
import {
  SCHEMA,
  ensureEvidenceReproColumn,
  ensureTasksReviewColumn,
} from '../ledger/ledger-schema.ts'
import { verifyLedgerChainView } from '../ledger/ledger-views.ts'

interface ProjectionSpec {
  table: string
  optional: boolean
  requiredColumns: readonly string[]
  legacyNullColumns?: readonly string[]
  jsonColumns: readonly string[]
  selectExpr: (cols: ReadonlySet<string>) => string
  orderBy: string
}

const LEDGER_PROJECTIONS: readonly ProjectionSpec[] = [
  {
    table: 'tasks',
    optional: false,
    requiredColumns: [
      'task_id', 'revision', 'title', 'objective', 'phase', 'blocked_json', 'last_rejection',
      'acceptance_json', 'budget_json', 'usage_json', 'resume_json', 'created_at', 'updated_at',
    ],
    legacyNullColumns: ['review_json'],
    jsonColumns: ['blocked_json', 'acceptance_json', 'budget_json', 'usage_json', 'resume_json', 'review_json'],
    selectExpr: (cols) => [
      'task_id', 'revision', 'title', 'objective', 'phase', 'blocked_json',
      cols.has('review_json') ? 'review_json' : 'NULL AS review_json',
      'last_rejection', 'acceptance_json', 'budget_json', 'usage_json', 'resume_json',
      'created_at', 'updated_at',
    ].join(', '),
    orderBy: 'task_id',
  },
  {
    table: 'task_steps',
    optional: false,
    requiredColumns: ['task_id', 'step_no', 'name', 'idempotent', 'status', 'tool_call_ref', 'output_ref'],
    jsonColumns: [],
    selectExpr: () => 'task_id, step_no, name, idempotent, status, tool_call_ref, output_ref',
    orderBy: 'task_id, step_no',
  },
  {
    table: 'task_bindings',
    optional: true,
    requiredColumns: ['task_id', 'session_id', 'bound_at'],
    jsonColumns: [],
    selectExpr: () => 'task_id, session_id, bound_at',
    orderBy: 'task_id',
  },
  {
    table: 'evidence',
    optional: false,
    requiredColumns: ['task_id', 'artifact_path', 'sha256', 'produced_by', 'recorded_at'],
    legacyNullColumns: ['repro_json'],
    jsonColumns: ['repro_json'],
    selectExpr: (cols) => [
      'task_id', 'artifact_path', 'sha256', 'produced_by', 'recorded_at',
      cols.has('repro_json') ? 'repro_json' : 'NULL AS repro_json',
    ].join(', '),
    orderBy: 'task_id, artifact_path, sha256, produced_by, recorded_at',
  },
  {
    table: 'task_checkpoints',
    optional: true,
    requiredColumns: [
      'checkpoint_id', 'task_id', 'epoch', 'parent_checkpoint_id', 'trigger', 'source_session_id',
      'hard_constraints_json', 'completed_milestones_json', 'artifacts_json', 'tombstones_json',
      'next_action', 'progress_signature', 'created_at',
    ],
    jsonColumns: ['hard_constraints_json', 'completed_milestones_json', 'artifacts_json', 'tombstones_json'],
    selectExpr: () => [
      'checkpoint_id', 'task_id', 'epoch', 'parent_checkpoint_id', 'trigger', 'source_session_id',
      'hard_constraints_json', 'completed_milestones_json', 'artifacts_json', 'tombstones_json',
      'next_action', 'progress_signature', 'created_at',
    ].join(', '),
    orderBy: 'checkpoint_id',
  },
  {
    table: 'task_snapshots',
    optional: true,
    requiredColumns: [
      'snapshot_id', 'task_id', 'step_no', 'backend', 'kind', 'tool_name', 'ref',
      'workspace_hash', 'affected_paths_json', 'created_at',
    ],
    jsonColumns: ['affected_paths_json'],
    selectExpr: () => [
      'snapshot_id', 'task_id', 'step_no', 'backend', 'kind', 'tool_name', 'ref',
      'workspace_hash', 'affected_paths_json', 'created_at',
    ].join(', '),
    orderBy: 'snapshot_id',
  },
  {
    table: 'task_irreversible_actions',
    optional: true,
    requiredColumns: ['task_id', 'step_no', 'tool_name', 'action_summary', 'capabilities_json', 'recorded_at'],
    jsonColumns: ['capabilities_json'],
    selectExpr: () => 'task_id, step_no, tool_name, action_summary, capabilities_json, recorded_at',
    orderBy: 'seq',
  },
]

function normalizeRow(raw: Record<string, unknown>, jsonCols: ReadonlySet<string>): Record<string, unknown> | null {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (jsonCols.has(k) && v !== null && v !== undefined) {
      if (typeof v !== 'string') return null
      try {
        out[k] = JSON.parse(v)
      } catch {
        return null
      }
    } else {
      out[k] = v
    }
  }
  return out
}

function matches(db: DatabaseSync, replay: DatabaseSync, spec: ProjectionSpec): boolean {
  const schema = db.prepare('SELECT type FROM sqlite_master WHERE name = ?').get(spec.table)
  if (!schema) {
    if (!spec.optional) return false
    return replay.prepare(`SELECT 1 FROM ${spec.table} LIMIT 1`).get() === undefined
  }
  if (schema.type !== 'table') return false
  const cols = new Set(
    (db.prepare(`PRAGMA table_info(${spec.table})`).all() as Array<{ name: string }>).map((r) => r.name),
  )
  if (!spec.requiredColumns.every((c) => cols.has(c))) return false
  if (spec.table === 'task_irreversible_actions' && !cols.has('seq')) return false

  const jsonCols = new Set(spec.jsonColumns)
  const replayCols = new Set(
    (replay.prepare(`PRAGMA table_info(${spec.table})`).all() as Array<{ name: string }>).map((r) => r.name),
  )
  const actual = db.prepare(`SELECT ${spec.selectExpr(cols)} FROM ${spec.table} ORDER BY ${spec.orderBy}`).iterate()
  try {
    for (const expectedRaw of replay.prepare(`SELECT ${spec.selectExpr(replayCols)} FROM ${spec.table} ORDER BY ${spec.orderBy}`).iterate()) {
      const next = actual.next()
      if (next.done) return false
      const actualNorm = normalizeRow(next.value as Record<string, unknown>, jsonCols)
      const expectedNorm = normalizeRow(expectedRaw as Record<string, unknown>, jsonCols)
      if (actualNorm === null || expectedNorm === null) return false
      if (!isDeepStrictEqual(actualNorm, expectedNorm)) return false
    }
    return actual.next().done === true
  } finally {
    actual.return?.()
  }
}

/**
 * K5 启动检查（K1 账本投影核对）：用刚验过哈希链的事件在内存库复用 applyEvent 回放，
 * 与源库全部 7 张投影表按确定性顺序做语义比对（JSON 列按解析后深相等比较），不写源库。
 */
export function verifyLedgerForStartup(db: DatabaseSync, problems: string[]): ChainVerifyResult {
  const replay = openSqliteDb(':memory:')
  try {
    replay.exec(SCHEMA)
    ensureEvidenceReproColumn(replay)
    ensureTasksReviewColumn(replay)
    let failedAt: number | undefined
    const chain = verifyLedgerChainView(db, (event) => {
      if (failedAt !== undefined) return
      try {
        applyEvent(replay, event)
      } catch {
        // 冲突时停止回放，仍继续验链，避免把两类问题混为一谈。
        failedAt = event.seq
      }
    })
    if (failedAt !== undefined) {
      problems.push(`ledger_events projection replay failed at seq ${failedAt}`)
    } else if (chain.ok) {
      for (const spec of LEDGER_PROJECTIONS) {
        if (!matches(db, replay, spec)) {
          problems.push(`${spec.table} projection differs from ledger_events`)
        }
      }
    }
    return chain
  } finally {
    replay.close()
  }
}
