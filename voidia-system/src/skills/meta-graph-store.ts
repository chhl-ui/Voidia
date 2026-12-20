/**
 * meta-graph.ts 的事件链 schema、输入规范化与纯投影更新（无对外 API 承诺，经 meta-graph.ts 内部使用）。
 */
import type { DatabaseSync } from 'node:sqlite'
import { raise } from '../ledger/errors.ts'
import type {
  AssetActor,
  CapabilityManifest,
  EvolutionGateReceipt,
  MetaAssetSnapshot,
} from './meta-graph-types.ts'

export type MetaAssetEventKind =
  | 'asset.proposed'
  | 'asset.gate-recorded'
  | 'asset.canary-promoted'
  | 'asset.activated'
  | 'asset.outcome-recorded'
  | 'asset.observing'
  | 'asset.retired'
  | 'asset.rolled-back'
  | 'asset.rejected'
  | 'asset.restored'

export interface MetaAssetEventRow {
  seq: number
  asset_id: string
  revision: number
  kind: string
  actor_json: string
  payload_json: string
  ts: number
  prev_hash: string
  hash: string
}

export interface MetaAssetDbRow {
  asset_id: string
  revision: number
  kind: string
  tier: string
  phase: string
  title: string
  summary: string
  structural_tags_json: string
  source_domains_json: string
  steps_json: string
  antipatterns_json: string
  canary_window_runs: number
  manifest_json: string | null
  gate_receipt_json: string | null
  source_refs_json: string
  proposed_by_json: string
  effective_uses: number
  success_uses: number
  failure_uses: number
  last_used_at_ms: number | null
  retire_reason: string | null
  created_at_ms: number
  updated_at_ms: number
  problem_key: string | null
  sim_json: string | null
}

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta_asset_events (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id     TEXT NOT NULL,
  revision     INTEGER NOT NULL,
  kind         TEXT NOT NULL,
  actor_json   TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  ts           INTEGER NOT NULL,
  prev_hash    TEXT NOT NULL,
  hash         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS meta_assets (
  asset_id             TEXT PRIMARY KEY,
  revision             INTEGER NOT NULL,
  kind                 TEXT NOT NULL,
  tier                 TEXT NOT NULL CHECK (tier IN ('soft','hard')),
  phase                TEXT NOT NULL CHECK (phase IN ('candidate','canary','active','observing','retired','rejected')),
  title                TEXT NOT NULL,
  summary              TEXT NOT NULL,
  structural_tags_json TEXT NOT NULL,
  source_domains_json  TEXT NOT NULL,
  steps_json           TEXT NOT NULL,
  antipatterns_json    TEXT NOT NULL,
  canary_window_runs   INTEGER NOT NULL DEFAULT 3,
  manifest_json        TEXT,
  gate_receipt_json    TEXT,
  source_refs_json     TEXT NOT NULL,
  proposed_by_json     TEXT NOT NULL,
  effective_uses       INTEGER NOT NULL DEFAULT 0,
  success_uses         INTEGER NOT NULL DEFAULT 0,
  failure_uses         INTEGER NOT NULL DEFAULT 0,
  last_used_at_ms      INTEGER,
  retire_reason        TEXT,
  created_at_ms        INTEGER NOT NULL,
  updated_at_ms        INTEGER NOT NULL,
  problem_key          TEXT,
  sim_json             TEXT
);
CREATE INDEX IF NOT EXISTS idx_meta_assets_phase ON meta_assets(phase, kind);
`

/** 老库（SIM 投影层之前）缺列时幂等补列，再建 problem_key 索引。 */
export function ensureSimColumns(db: DatabaseSync): void {
  const cols = new Set(
    (db.prepare('PRAGMA table_info(meta_assets)').all() as unknown as { name: string }[]).map((c) => c.name),
  )
  if (!cols.has('problem_key')) db.exec('ALTER TABLE meta_assets ADD COLUMN problem_key TEXT')
  if (!cols.has('sim_json')) db.exec('ALTER TABLE meta_assets ADD COLUMN sim_json TEXT')
  db.exec('CREATE INDEX IF NOT EXISTS idx_meta_assets_problem ON meta_assets(problem_key)')
}

function simJsonOf(p: Record<string, unknown>): string | null {
  const sim: Record<string, unknown> = {}
  if (typeof p.rationale === 'string') sim.rationale = p.rationale
  if (Array.isArray(p.predictedTaskIds)) sim.predictedTaskIds = p.predictedTaskIds
  if (typeof p.proposerModel === 'string') sim.proposerModel = p.proposerModel
  return Object.keys(sim).length === 0 ? null : JSON.stringify(sim)
}

export const VALID_KINDS: ReadonlySet<string> = new Set([
  'methodology',
  'antipattern',
  'skill',
  'worker-blueprint',
  'cordis-plugin',
])

export function nonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    raise('INVALID_INPUT', `${field} must be a non-empty string`)
  }
  return value.trim()
}

export function normalizeTokenList(values: unknown, field: string, requireAtLeastOne: boolean): string[] {
  if (values === undefined) {
    if (requireAtLeastOne) raise('INVALID_INPUT', `${field} must be a non-empty array`)
    return []
  }
  if (!Array.isArray(values)) raise('INVALID_INPUT', `${field} must be an array`)
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of values) {
    const norm = nonEmpty(item, field).toLowerCase()
    if (!seen.has(norm)) {
      seen.add(norm)
      out.push(norm)
    }
  }
  if (requireAtLeastOne && out.length === 0) {
    raise('INVALID_INPUT', `${field} must be a non-empty array`)
  }
  return out
}

export function stringList(values: unknown, field: string, requireAtLeastOne: boolean): string[] {
  if (values === undefined) {
    if (requireAtLeastOne) raise('INVALID_INPUT', `${field} must be a non-empty array`)
    return []
  }
  if (!Array.isArray(values)) raise('INVALID_INPUT', `${field} must be an array`)
  const out = values.map((v) => nonEmpty(v, field))
  if (requireAtLeastOne && out.length === 0) {
    raise('INVALID_INPUT', `${field} must be a non-empty array`)
  }
  return out
}

export function validateManifest(m: CapabilityManifest): CapabilityManifest {
  if (m === null || typeof m !== 'object') {
    raise('INVALID_INPUT', 'manifest must be an object')
  }
  const caps = stringList(m.capabilities, 'manifest.capabilities', true)
  const codeSha256 = nonEmpty(m.codeSha256, 'manifest.codeSha256')
  const entryPoint = nonEmpty(m.entryPoint, 'manifest.entryPoint')
  if (typeof m.sandboxTested !== 'boolean') {
    raise('INVALID_INPUT', 'manifest.sandboxTested must be boolean')
  }
  return {
    capabilities: caps,
    codeSha256,
    entryPoint,
    sandboxTested: m.sandboxTested,
  }
}

export function isGateReceiptPassing(receipt: EvolutionGateReceipt | undefined): boolean {
  if (receipt === undefined) return false
  return receipt.shadowPassed === true
    && receipt.holdoutPassed === true
    && receipt.regressionCount === 0
    && receipt.unauthorizedAttempts === 0
    && receipt.paretoPassed !== false
}

/** 终态事件（拒绝 / 回滚 / 退役）payload 附带当时的完整 gate 回执，保证尝试账本自包含。 */
export function withReceipt(cur: MetaAssetSnapshot, payload: { reason: string }): Record<string, unknown> {
  return cur.gateReceipt === undefined ? payload : { ...payload, receipt: cur.gateReceipt }
}

export function applyMetaAssetEvent(
  db: DatabaseSync,
  ev: { asset_id: string; revision: number; kind: string; actor: AssetActor; payload: unknown; ts: number },
): void {
  const p = ev.payload as Record<string, unknown>
  switch (ev.kind as MetaAssetEventKind) {
    case 'asset.proposed': {
      db.prepare(
        `INSERT INTO meta_assets (
           asset_id, revision, kind, tier, phase, title, summary,
           structural_tags_json, source_domains_json, steps_json, antipatterns_json,
           canary_window_runs, manifest_json, gate_receipt_json, source_refs_json,
           proposed_by_json, effective_uses, success_uses, failure_uses,
           last_used_at_ms, retire_reason, created_at_ms, updated_at_ms,
           problem_key, sim_json
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,0,0,0,NULL,NULL,?,?,?,?)`,
      ).run(
        ev.asset_id,
        ev.revision,
        String(p.kind),
        String(p.tier),
        'candidate',
        String(p.title),
        String(p.summary),
        JSON.stringify(p.structuralTags ?? []),
        JSON.stringify(p.sourceDomains ?? []),
        JSON.stringify(p.steps ?? []),
        JSON.stringify(p.antipatterns ?? []),
        typeof p.canaryWindowRuns === 'number' ? p.canaryWindowRuns : 3,
        p.manifest === undefined ? null : JSON.stringify(p.manifest),
        JSON.stringify(p.sourceRefs ?? []),
        JSON.stringify(ev.actor),
        ev.ts,
        ev.ts,
        typeof p.problemKey === 'string' ? p.problemKey : null,
        simJsonOf(p),
      )
      break
    }
    case 'asset.gate-recorded': {
      db.prepare(
        `UPDATE meta_assets SET revision = ?, gate_receipt_json = ?, updated_at_ms = ? WHERE asset_id = ?`,
      ).run(ev.revision, JSON.stringify(p.receipt), ev.ts, ev.asset_id)
      break
    }
    case 'asset.canary-promoted': {
      db.prepare(
        `UPDATE meta_assets SET revision = ?, phase = 'canary', retire_reason = NULL, updated_at_ms = ? WHERE asset_id = ?`,
      ).run(ev.revision, ev.ts, ev.asset_id)
      break
    }
    case 'asset.activated': {
      db.prepare(
        `UPDATE meta_assets SET revision = ?, phase = 'active', retire_reason = NULL, updated_at_ms = ? WHERE asset_id = ?`,
      ).run(ev.revision, ev.ts, ev.asset_id)
      break
    }
    case 'asset.outcome-recorded': {
      const success = p.success === true
      db.prepare(
        `UPDATE meta_assets
            SET revision = ?,
                effective_uses = effective_uses + 1,
                success_uses = success_uses + ?,
                failure_uses = failure_uses + ?,
                last_used_at_ms = ?,
                updated_at_ms = ?
          WHERE asset_id = ?`,
      ).run(ev.revision, success ? 1 : 0, success ? 0 : 1, ev.ts, ev.ts, ev.asset_id)
      break
    }
    case 'asset.observing': {
      db.prepare(
        `UPDATE meta_assets SET revision = ?, phase = 'observing', retire_reason = ?, updated_at_ms = ? WHERE asset_id = ?`,
      ).run(ev.revision, String(p.reason ?? ''), ev.ts, ev.asset_id)
      break
    }
    case 'asset.retired':
    case 'asset.rolled-back': {
      db.prepare(
        `UPDATE meta_assets SET revision = ?, phase = 'retired', retire_reason = ?, updated_at_ms = ? WHERE asset_id = ?`,
      ).run(ev.revision, String(p.reason ?? ''), ev.ts, ev.asset_id)
      break
    }
    case 'asset.rejected': {
      db.prepare(
        `UPDATE meta_assets SET revision = ?, phase = 'rejected', retire_reason = ?, updated_at_ms = ? WHERE asset_id = ?`,
      ).run(ev.revision, String(p.reason ?? ''), ev.ts, ev.asset_id)
      break
    }
    case 'asset.restored': {
      db.prepare(
        `UPDATE meta_assets SET revision = ?, phase = 'active', retire_reason = NULL, updated_at_ms = ? WHERE asset_id = ?`,
      ).run(ev.revision, ev.ts, ev.asset_id)
      break
    }
    default:
      break
  }
}
