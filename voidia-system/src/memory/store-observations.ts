/**
 * MemoryStore 观察区（观测记忆 / 反思提交）子模块。
 */
import { randomUUID } from 'node:crypto'
import { detectWritebackConflicts } from './optimistic-writeback.ts'
import { coerceSourceTrust } from './trust.ts'
import { tokenize } from './tokenize.ts'
import { SCOPE, type StoreInternalContext } from './store-context.ts'
import { escapeLike, visiblePersonaScopes } from './store-helpers.ts'
import type {
  ObservationRow,
  ObservationTier,
  Origin,
  PersonaScope,
  RecordObservationInput,
  SourceTrust,
} from './types.ts'


// ---- M2：热层观察账本（mem_observations + mem_fts_observations） ----

export function recordObservation(ctx: StoreInternalContext, input: RecordObservationInput): string {
  const obsId = `obs-${randomUUID()}`
  const now = input.observedAtMs ?? Date.now()
  const origin = input.origin ?? 'live'
  const personaScope: PersonaScope = input.personaScope ?? 'shared'
  const tier: ObservationTier = input.tier ?? 'active'
  const priority = input.priority ?? 'P1'
  const sourceTrust = coerceSourceTrust(input.sourceTrust ?? 'local')
  const sensitivity = input.sensitivity === 'local-only' ? 'local-only' : 'standard'
  const entityKey = input.entityKey.trim().slice(0, 60)
  const summary = input.summary.trim().slice(0, 320)
  const sourceTurnIds = JSON.stringify([...new Set(input.sourceTurnIds)])
  const sourceFactIds = JSON.stringify([...new Set(input.sourceFactIds ?? [])])

  ctx.db.exec('BEGIN IMMEDIATE')
  try {
    const info = ctx.db.prepare(
      `INSERT INTO mem_observations (
         obs_id, scope, origin, persona_scope, tier, priority, entity_key, summary,
         event_date_ms, event_date_raw, observed_at_ms, source_trust, sensitivity,
         source_turn_ids, source_fact_ids, supersedes_obs_id, updated_at_ms
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      obsId, SCOPE, origin, personaScope, tier, priority, entityKey, summary,
      input.eventDateMs ?? null, input.eventDateRaw ?? null, now, sourceTrust, sensitivity,
      sourceTurnIds, sourceFactIds, input.supersedesObsId ?? null, now,
    )
    const ftsBody = `${entityKey} ${summary}`
    ctx.db.prepare('INSERT INTO mem_fts_observations(rowid, body) VALUES (?, ?)').run(info.lastInsertRowid, ftsBody)
    ctx.db.exec('COMMIT')
    return obsId
  } catch (e) {
    ctx.db.exec('ROLLBACK')
    throw e
  }
}


function mapObservationRow(r: {
  obs_id: string
  scope: string
  origin: Origin
  persona_scope: PersonaScope
  tier: ObservationTier
  priority: 'P0' | 'P1' | 'P2'
  entity_key: string
  summary: string
  event_date_ms: number | null
  event_date_raw: string | null
  observed_at_ms: number
  source_trust: SourceTrust
  sensitivity: string
  source_turn_ids: string
  source_fact_ids: string
  supersedes_obs_id: string | null
  updated_at_ms: number
}): ObservationRow {
  const parseArr = (raw: string): string[] => {
    try {
      const v = JSON.parse(raw)
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
    } catch { return [] }
  }
  return {
    obsId: r.obs_id,
    scope: r.scope,
    origin: r.origin,
    personaScope: r.persona_scope,
    tier: r.tier,
    priority: r.priority,
    entityKey: r.entity_key,
    summary: r.summary,
    eventDateMs: r.event_date_ms,
    eventDateRaw: r.event_date_raw,
    observedAtMs: r.observed_at_ms,
    sourceTrust: r.source_trust,
    sensitivity: r.sensitivity === 'local-only' ? 'local-only' : 'standard',
    sourceTurnIds: parseArr(r.source_turn_ids),
    sourceFactIds: parseArr(r.source_fact_ids),
    supersedesObsId: r.supersedes_obs_id,
    updatedAtMs: r.updated_at_ms,
  }
}


export function listHotObservations(ctx: StoreInternalContext, opts: {
  limit?: number
  personaScope?: PersonaScope
  personaScopes?: readonly PersonaScope[]
  includeArchived?: boolean
  includeExternal?: boolean
  entity?: string
  fromMs?: number
  toMs?: number
} = {}): ObservationRow[] {
  const limit = Math.max(1, Math.min(500, opts.limit ?? 60))
  const tiers = opts.includeArchived ? "('active','reflected','archived')" : "('active','reflected')"
  const where: string[] = [
    'scope = ?',
    "origin = 'live'",
    'deleted_at_ms IS NULL',
    `tier IN ${tiers}`,
  ]
  const args: Array<string | number> = [SCOPE]
  if (opts.includeExternal !== true) {
    where.push("source_trust <> 'external'")
  }
  if (opts.personaScopes !== undefined && opts.personaScopes.length > 0) {
    where.push(`persona_scope IN (${opts.personaScopes.map(() => '?').join(',')})`)
    args.push(...opts.personaScopes)
  } else if (opts.personaScope !== undefined) {
    where.push('persona_scope = ?')
    args.push(opts.personaScope)
  }
  if (opts.entity !== undefined && opts.entity.trim() !== '') {
    where.push('lower(entity_key) LIKE ?')
    args.push(`%${opts.entity.trim().toLowerCase()}%`)
  }
  if (opts.fromMs !== undefined && Number.isFinite(opts.fromMs)) {
    where.push('COALESCE(event_date_ms, observed_at_ms) >= ?')
    args.push(opts.fromMs)
  }
  if (opts.toMs !== undefined && Number.isFinite(opts.toMs)) {
    where.push('COALESCE(event_date_ms, observed_at_ms) <= ?')
    args.push(opts.toMs)
  }
  const rows = ctx.db.prepare(
    `SELECT obs_id, scope, origin, persona_scope, tier, priority, entity_key, summary,
            event_date_ms, event_date_raw, observed_at_ms, source_trust, sensitivity,
            source_turn_ids, source_fact_ids, supersedes_obs_id, updated_at_ms
       FROM mem_observations
      WHERE ${where.join(' AND ')}
      ORDER BY COALESCE(event_date_ms, observed_at_ms) ASC, observed_at_ms ASC
      LIMIT ?`,
  ).all(...args, limit) as unknown as Parameters<typeof mapObservationRow>[0][]
  return rows.map((r) => mapObservationRow(r))
}


export function searchObservations(ctx: StoreInternalContext, opts: {
  text: string
  limit?: number
  tiers?: ObservationTier[]
  personaScopes?: readonly PersonaScope[]
  entity?: string
  fromMs?: number
  toMs?: number
  includeExternal?: boolean
}): ObservationRow[] {
  const limit = Math.max(1, Math.min(100, opts.limit ?? 10))
  const tiers = opts.tiers && opts.tiers.length > 0 ? opts.tiers : ['active', 'reflected', 'archived']
  const tierClause = `o.tier IN (${tiers.map(() => '?').join(',')})`
  const tokens = tokenize(opts.text).filter((t) => t.length >= 2)
  const whereBase: string[] = [
    'o.scope = ?',
    "o.origin = 'live'",
    'o.deleted_at_ms IS NULL',
    tierClause,
  ]
  const baseArgs: Array<string | number> = [SCOPE, ...tiers]
  if (opts.includeExternal !== true) whereBase.push("o.source_trust <> 'external'")
  if (opts.personaScopes !== undefined && opts.personaScopes.length > 0) {
    whereBase.push(`o.persona_scope IN (${opts.personaScopes.map(() => '?').join(',')})`)
    baseArgs.push(...opts.personaScopes)
  }
  if (opts.entity !== undefined && opts.entity.trim() !== '') {
    whereBase.push('lower(o.entity_key) LIKE ?')
    baseArgs.push(`%${opts.entity.trim().toLowerCase()}%`)
  }
  if (opts.fromMs !== undefined && Number.isFinite(opts.fromMs)) {
    whereBase.push('COALESCE(o.event_date_ms, o.observed_at_ms) >= ?')
    baseArgs.push(opts.fromMs)
  }
  if (opts.toMs !== undefined && Number.isFinite(opts.toMs)) {
    whereBase.push('COALESCE(o.event_date_ms, o.observed_at_ms) <= ?')
    baseArgs.push(opts.toMs)
  }

  const found = new Map<string, ObservationRow>()
  // 1) FTS5 trigram（针对 >= 3 字符词）
  const ftsTokens = tokens.filter((t) => t.length >= 3).slice(0, 8)
  if (ftsTokens.length > 0) {
    const matchExpr = ftsTokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ')
    try {
      const ftsRows = ctx.db.prepare(
        `SELECT o.obs_id, o.scope, o.origin, o.persona_scope, o.tier, o.priority, o.entity_key, o.summary,
                o.event_date_ms, o.event_date_raw, o.observed_at_ms, o.source_trust, o.sensitivity,
                o.source_turn_ids, o.source_fact_ids, o.supersedes_obs_id, o.updated_at_ms
           FROM mem_fts_observations f
           JOIN mem_observations o ON o.rowid = f.rowid
          WHERE mem_fts_observations MATCH ? AND ${whereBase.join(' AND ')}
          ORDER BY bm25(mem_fts_observations) ASC
          LIMIT ?`,
      ).all(matchExpr, ...baseArgs, limit) as unknown as Parameters<typeof mapObservationRow>[0][]
      for (const r of ftsRows) found.set(r.obs_id, mapObservationRow(r))
    } catch { /* FTS 解析异常时回落 LIKE */ }
  }

  // 2) LIKE 兜底（覆盖 2 字中文与短词）
  if (found.size < limit && tokens.length > 0) {
    const pats = tokens.slice(0, 6).map((t) => `%${escapeLike(t)}%`)
    const likeConds = pats.map(() => "(o.entity_key LIKE ? ESCAPE '\\' OR o.summary LIKE ? ESCAPE '\\')").join(' OR ')
    const likeRows = ctx.db.prepare(
      `SELECT o.obs_id, o.scope, o.origin, o.persona_scope, o.tier, o.priority, o.entity_key, o.summary,
              o.event_date_ms, o.event_date_raw, o.observed_at_ms, o.source_trust, o.sensitivity,
              o.source_turn_ids, o.source_fact_ids, o.supersedes_obs_id, o.updated_at_ms
         FROM mem_observations o
        WHERE ${whereBase.join(' AND ')} AND (${likeConds})
        ORDER BY COALESCE(o.event_date_ms, o.observed_at_ms) DESC
        LIMIT ?`,
    ).all(...baseArgs, ...pats.flatMap((p) => [p, p]), limit) as unknown as Parameters<typeof mapObservationRow>[0][]
    for (const r of likeRows) {
      if (!found.has(r.obs_id)) found.set(r.obs_id, mapObservationRow(r))
    }
  }

  // 3) 若查询词为空但给了 entity/日期范围，直接按时间列出
  if (found.size === 0 && tokens.length === 0) {
    const rows = ctx.db.prepare(
      `SELECT o.obs_id, o.scope, o.origin, o.persona_scope, o.tier, o.priority, o.entity_key, o.summary,
              o.event_date_ms, o.event_date_raw, o.observed_at_ms, o.source_trust, o.sensitivity,
              o.source_turn_ids, o.source_fact_ids, o.supersedes_obs_id, o.updated_at_ms
         FROM mem_observations o
        WHERE ${whereBase.join(' AND ')}
        ORDER BY COALESCE(o.event_date_ms, o.observed_at_ms) DESC
        LIMIT ?`,
    ).all(...baseArgs, limit) as unknown as Parameters<typeof mapObservationRow>[0][]
    for (const r of rows) found.set(r.obs_id, mapObservationRow(r))
  }

  return [...found.values()].slice(0, limit)
}


export function archiveObservations(ctx: StoreInternalContext, obsIds: readonly string[]): number {
  if (obsIds.length === 0) return 0
  const now = Date.now()
  const placeholders = obsIds.map(() => '?').join(',')
  const info = ctx.db.prepare(
    `UPDATE mem_observations SET tier = 'archived', updated_at_ms = ?
      WHERE obs_id IN (${placeholders}) AND deleted_at_ms IS NULL AND tier <> 'archived'`,
  ).run(now, ...obsIds)
  return Number(info.changes ?? 0)
}


export function applyReflectionCommit(ctx: StoreInternalContext, opts: {
  baseSeq: number
  sourceTurnIds: string[]
  archiveIds: string[]
  create: RecordObservationInput[]
}): { ok: boolean; conflicted?: boolean } {
  ctx.db.exec('BEGIN IMMEDIATE')
  try {
    const conflicts = detectWritebackConflicts(ctx.db, opts.baseSeq, { sourceTurnIds: opts.sourceTurnIds })
    if (conflicts.length > 0) {
      ctx.db.exec('ROLLBACK')
      return { ok: false, conflicted: true }
    }
    const now = Date.now()
    if (opts.archiveIds.length > 0) {
      const ph = opts.archiveIds.map(() => '?').join(',')
      ctx.db.prepare(
        `UPDATE mem_observations SET tier = 'archived', updated_at_ms = ?
          WHERE obs_id IN (${ph}) AND deleted_at_ms IS NULL`,
      ).run(now, ...opts.archiveIds)
    }
    const insertStmt = ctx.db.prepare(
      `INSERT INTO mem_observations (
         obs_id, scope, origin, persona_scope, tier, priority, entity_key, summary,
         event_date_ms, event_date_raw, observed_at_ms, source_trust, sensitivity,
         source_turn_ids, source_fact_ids, supersedes_obs_id, updated_at_ms
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    const ftsStmt = ctx.db.prepare('INSERT INTO mem_fts_observations(rowid, body) VALUES (?, ?)')
    for (const input of opts.create) {
      const obsId = `obs-${randomUUID()}`
      const entityKey = input.entityKey.trim().slice(0, 60)
      const summary = input.summary.trim().slice(0, 320)
      const info = insertStmt.run(
        obsId, SCOPE, input.origin ?? 'live', input.personaScope ?? 'shared',
        input.tier ?? 'reflected', input.priority ?? 'P1', entityKey, summary,
        input.eventDateMs ?? null, input.eventDateRaw ?? null, input.observedAtMs ?? now,
        coerceSourceTrust(input.sourceTrust ?? 'local'),
        input.sensitivity === 'local-only' ? 'local-only' : 'standard',
        JSON.stringify([...new Set(input.sourceTurnIds)]),
        JSON.stringify([...new Set(input.sourceFactIds ?? [])]),
        input.supersedesObsId ?? null, now,
      )
      ftsStmt.run(info.lastInsertRowid, `${entityKey} ${summary}`)
    }
    ctx.db.exec('COMMIT')
    return { ok: true }
  } catch (e) {
    ctx.db.exec('ROLLBACK')
    throw e
  }
}
