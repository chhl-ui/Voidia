/**
 * MemoryStore 回合、摘要、画像、话题、注入账本与投影重建子模块。
 */
import { randomUUID } from 'node:crypto'
import { sha256hex } from '../chain/index.ts'
import { extractEntities } from './extract.ts'
import { applyMemoryEvent } from './fold.ts'
import { ensureSessionsBuilt } from './schema.ts'
import { parseTime } from './time.ts'
import { coerceSourceTrust, isValidSourceTrust } from './trust.ts'
import { writeProfile, writeSummary } from './write.ts'
import { SCOPE, type StoreInternalContext } from './store-context.ts'
import { turnEntitiesSql } from './store-helpers.ts'
import type {
  ActorKind,
  MemoryEventRow,
  Origin,
  RecentSummary,
  RecentTurn,
  RecordInjectionInput,
  RecordTurnInput,
  SourceTrust,
  TurnEntityMention,
  UpdateSpokenOffsetInput,
} from './types.ts'


/**
 * 近期情景：跨会话按**发生时刻**倒序的 turn 切片（⑦ 跨会话连续 S4 的数据基础）。
 *
 * 为什么不走 `search()`：那是相关性检索——没有查询词时「最近」是纯时间语义，
 * 硬塞给 BM25 只会得到按字面重叠排序的结果。这里不筛内容，由调用方决定渲染谁。
 *
 * 过滤口径：
 * - 只 `live`：基准数据的 turn 不进注入/验收路径（设计稿 §6.4）
 * - 已删除、正文为空的跳过：注进去只有壳没有内容
 * - `occurred_at_ms` 为 NULL 的排最后（`COALESCE(..., 0) DESC`）——时间缺失
 *   不等于「很早」，但更不等于「刚刚」，排最后是唯一不撒谎的位置
 */
/** 返回指定会话最新写入的一条未删除 turn_id（供 voidia_memory_recall 过滤当前提问自回声，保留同会话早期轮次）。 */
export function latestTurnIdOfSession(ctx: StoreInternalContext, sessionId: string, scope = SCOPE): string | null {
  if (sessionId.trim() === '') return null
  const row = ctx.db.prepare(
    `SELECT turn_id FROM mem_turns
      WHERE scope = ? AND session_id = ? AND deleted_at_ms IS NULL
      ORDER BY turn_index DESC, rowid DESC
      LIMIT 1`,
  ).get(scope, sessionId) as { turn_id?: string } | undefined
  return typeof row?.turn_id === 'string' ? row.turn_id : null
}


export function recentTurns(ctx: StoreInternalContext, opts: {
  limit?: number
  sinceMs?: number
  excludeSessionId?: string
  speaker?: string
  excludeSyntheticSessions?: boolean
} = {}): RecentTurn[] {
  // 非法 limit 回落 1 而不是 0：0 条与「库里没有数据」不可区分，调用方会误读成空库。
  const rawLimit = opts.limit ?? 5
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.floor(rawLimit) : 1
  const where: string[] = [
    't.scope = ?',
    "t.origin = 'live'",
    't.deleted_at_ms IS NULL',
    'b.body IS NOT NULL',
    "b.body <> ''",
  ]
  const params: Array<string | number> = [SCOPE]
  if (opts.excludeSyntheticSessions === true) {
    where.push("t.session_id NOT LIKE 'subtask-%'")
    where.push("t.session_id NOT LIKE 'voidia-clock-%'")
  }
  if (opts.sinceMs !== undefined && Number.isFinite(opts.sinceMs)) {
    // 非有限数不当窗口用：`>= NaN` 在 SQLite 里恒假，会静默返回空数组。
    where.push('t.occurred_at_ms >= ?')
    params.push(opts.sinceMs)
  }
  if (opts.excludeSessionId !== undefined) {
    where.push('t.session_id <> ?')
    params.push(opts.excludeSessionId)
  }
  if (opts.speaker !== undefined) {
    where.push('t.speaker = ?')
    params.push(opts.speaker)
  }
  const rows = ctx.db.prepare(
    `SELECT t.turn_id AS turnId, t.session_id AS sessionId, t.turn_index AS turnIndex,
            t.speaker AS speaker, t.occurred_at_ms AS occurredAtMs, t.sensitivity AS sensitivity, b.body AS text
       FROM mem_turns t JOIN mem_bodies b ON b.body_ref = t.body_ref
      WHERE ${where.join(' AND ')}
      ORDER BY COALESCE(t.occurred_at_ms, 0) DESC, t.turn_id
      LIMIT ?`,
  ).all(...params, limit) as Array<{
    turnId: string
    sessionId: string
    turnIndex: number
    speaker: string
    occurredAtMs: number | null
    sensitivity: string
    text: string
  }>
  return rows.map((r) => ({
    turnId: r.turnId,
    sessionId: r.sessionId,
    turnIndex: r.turnIndex,
    speaker: r.speaker,
    text: r.text,
    occurredAtMs: r.occurredAtMs,
    ...(r.sensitivity === 'local-only' ? { sensitivity: 'local-only' as const } : {}),
  }))
}


/**
 * 近期归档摘要：跨会话按生成时刻倒序取 `mem_summaries` 切片（⑦ 跨会话连续 S4）。
 *
 * 默认仅取 `subject_kind = 'session'`（排除 `compaction` 压缩中间态，避免把半截上下文
 * 当成已归档进展），且可按 `excludeSubjectId` / `excludeSyntheticSessions` 排除当前与合成会话。
 */
export function recentSummaries(ctx: StoreInternalContext, opts: {
  limit?: number
  sinceMs?: number
  subjectKinds?: readonly string[]
  excludeSubjectId?: string
  excludeSyntheticSessions?: boolean
} = {}): RecentSummary[] {
  const rawLimit = opts.limit ?? 3
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.floor(rawLimit) : 1
  const kinds = (opts.subjectKinds ?? ['session']).filter((k) => k.trim() !== '')
  if (kinds.length === 0) return []
  const where: string[] = [
    's.scope = ?',
    "s.origin = 'live'",
    's.deleted_at_ms IS NULL',
    'b.body IS NOT NULL',
    "b.body <> ''",
    `s.subject_kind IN (${kinds.map(() => '?').join(',')})`,
  ]
  const params: Array<string | number> = [SCOPE, ...kinds]
  if (opts.excludeSyntheticSessions === true) {
    where.push("s.subject_id NOT LIKE 'subtask-%'")
    where.push("s.subject_id NOT LIKE 'voidia-clock-%'")
  }
  if (opts.sinceMs !== undefined && Number.isFinite(opts.sinceMs)) {
    where.push('s.generated_at_ms >= ?')
    params.push(opts.sinceMs)
  }
  if (opts.excludeSubjectId !== undefined) {
    where.push('s.subject_id <> ?')
    params.push(opts.excludeSubjectId)
  }
  const rows = ctx.db.prepare(
    `SELECT s.summary_id AS summaryId, s.subject_kind AS subjectKind, s.subject_id AS subjectId,
            s.generated_at_ms AS generatedAtMs, s.sensitivity AS sensitivity, b.body AS text
       FROM mem_summaries s JOIN mem_bodies b ON b.body_ref = s.body_ref
      WHERE ${where.join(' AND ')}
      ORDER BY s.generated_at_ms DESC, s.summary_id
      LIMIT ?`,
  ).all(...params, limit) as Array<{
    summaryId: string
    subjectKind: string
    subjectId: string
    generatedAtMs: number
    sensitivity: string
    text: string
  }>
  return rows.map((r) => ({
    summaryId: r.summaryId,
    subjectKind: r.subjectKind,
    subjectId: r.subjectId,
    text: r.text,
    generatedAtMs: r.generatedAtMs,
    ...(r.sensitivity === 'local-only' ? { sensitivity: 'local-only' as const } : {}),
  }))
}


/**
 * turn 命中的实体提及（`mem_mentions` × `mem_entities`）。
 * 阅读阶段拿它做主题卡聚合键；`mentionCount` 供消费方过滤枢纽实体。
 *
 * **SQL 抽成常量是为了让它可被计划测试钉住**：`e.scope = ?` 写成 JOIN 条件时，
 * SQLite 会选「先扫 scope='voidia' 的全部实体、再逐个回查 mentions」——基准库上
 * 单次 646ms；`CROSS JOIN` 强制先按 turn_id 筛（1.0ms）。这条差异只能靠
 * `EXPLAIN QUERY PLAN` 断言，所以查询文本必须能被测试拿到。
 * 见 `test/memory/turn-entities-plan.test.ts`。
 */
export function turnEntities(ctx: StoreInternalContext, turnIds: readonly string[]): Map<string, TurnEntityMention[]> {
  const out = new Map<string, TurnEntityMention[]>()
  if (turnIds.length === 0) return out
  const rows = ctx.db.prepare(turnEntitiesSql(turnIds.length)).all(...turnIds, SCOPE) as Array<{
    turn_id: string
    entity_key: string
    name: string
    mention_count: number
  }>
  for (const r of rows) {
    const list = out.get(r.turn_id) ?? []
    list.push({ key: r.entity_key, name: r.name, mentionCount: r.mention_count })
    out.set(r.turn_id, list)
  }
  return out
}


/**
 * 记录一条对话回合。
 *
 * 正文外置到 `mem_bodies`；事件的 `occurred_raw` 保留原始时间串，
 * `occurred_at_ms` 由 `parseTime` 解析——**解析失败也不丢原始串**（设计稿 §6.3）。
 */
export function recordTurn(ctx: StoreInternalContext, input: RecordTurnInput): string {
  if (input.sourceTrust !== undefined && !isValidSourceTrust(input.sourceTrust)) {
    throw new Error(`recordTurn: invalid sourceTrust ${String(input.sourceTrust)}`)
  }
  if (
    input.spokenOffset !== undefined
    && (typeof input.spokenOffset !== 'number' || !Number.isInteger(input.spokenOffset) || input.spokenOffset < 0)
  ) {
    throw new Error(`recordTurn: spokenOffset 必须是非负整数，收到 ${String(input.spokenOffset)}`)
  }
  const now = Date.now()
  const turnId = input.dedupeKey === undefined
    ? `turn-${randomUUID()}`
    : `turn-${sha256hex(input.dedupeKey).slice(0, 32)}`

  // 幂等：同一 dedupeKey 已存在就直接返回，不重写 body、不追加事件。
  if (ctx.db.prepare('SELECT 1 AS x FROM mem_turns WHERE turn_id = ?').get(turnId) !== undefined) {
    return turnId
  }
  const bodyRef = `body-${randomUUID()}`
  const bodySha = sha256hex(input.text)
  if (input.occurredAtMs !== undefined && !Number.isFinite(input.occurredAtMs)) {
    throw new Error('recordTurn: occurredAtMs 必须是有限数')
  }
  const occurredAtMs = input.occurredAtMs ?? (input.occurredRaw === undefined ? null : parseTime(input.occurredRaw))
  const occurredRaw = input.occurredRaw ?? (input.occurredAtMs === undefined ? null : new Date(input.occurredAtMs).toISOString())

  ctx.db.exec('BEGIN IMMEDIATE')
  try {
    ctx.db.prepare(
      `INSERT INTO mem_bodies (body_ref, sha256, body, byte_length, written_at_ms)
       VALUES (?,?,?,?,?)`,
    ).run(bodyRef, bodySha, input.text, Buffer.byteLength(input.text, 'utf8'), now)

    ctx.appendEvent({
      kind: 'turn.recorded',
      actor: input.actor,
      recordedAtMs: now,
      occurredAtMs,
      occurredRaw,
      payload: {
        turn_id: turnId,
        session_id: input.sessionId,
        turn_index: input.turnIndex,
        external_id: input.externalId ?? null,
        speaker: input.speaker,
        body_ref: bodyRef,
        body_sha256: bodySha,
        origin: input.origin ?? 'live',
        is_evidence: input.isEvidence ?? false,
        ...(input.sourceTrust === undefined ? {} : { source_trust: input.sourceTrust }),
        ...(input.sensitivity === 'local-only' ? { sensitivity: 'local-only' } : {}),
        ...(input.spokenOffset === undefined ? {} : { spoken_offset: input.spokenOffset }),
      },
    })
    ctx.db.exec('COMMIT')
    return turnId
  } catch (e) {
    ctx.db.exec('ROLLBACK')
    throw e
  }
}


/**
 * 补写语音播报打断边界（ADR-16 / P3-c）：
 * 追加 `turn.spoken-offset-updated` 事件并同步更新 `mem_turns.spoken_offset`。
 */
export function updateSpokenOffset(ctx: StoreInternalContext, input: UpdateSpokenOffsetInput): void {
  if (typeof input.turnId !== 'string' || input.turnId.trim() === '') {
    throw new Error('updateSpokenOffset: turnId 必须是非空字符串')
  }
  if (
    typeof input.spokenOffset !== 'number'
    || !Number.isInteger(input.spokenOffset)
    || input.spokenOffset < 0
  ) {
    throw new Error(`updateSpokenOffset: spokenOffset 必须是非负整数，收到 ${String(input.spokenOffset)}`)
  }
  const existing = ctx.db.prepare(
    'SELECT turn_id FROM mem_turns WHERE turn_id = ? AND deleted_at_ms IS NULL',
  ).get(input.turnId) as { turn_id: string } | undefined
  if (existing === undefined) {
    throw new Error(`updateSpokenOffset: turn 不存在或已删除 ${input.turnId}`)
  }
  const now = input.recordedAtMs ?? Date.now()
  ctx.db.exec('BEGIN IMMEDIATE')
  try {
    ctx.appendEvent({
      kind: 'turn.spoken-offset-updated',
      actor: input.actor,
      recordedAtMs: now,
      payload: {
        turn_id: input.turnId,
        spoken_offset: input.spokenOffset,
      },
    })
    ctx.db.exec('COMMIT')
  } catch (e) {
    ctx.db.exec('ROLLBACK')
    throw e
  }
}


/**
 * 写入一条归纳画像（Wave 3）。
 *
 * 为什么单独一张表而不是塞进 mem_facts：`gold` 是画像不是事实——实测同一批 10 题，
 * fact 组 1/10、画像组 4/10，差别只在产物形态。混进 fact 池还会被字面匹配挤掉
 * （v2.15 的画像闸门就是为此而加）。
 *
 * 传 `profileId` 时是幂等覆盖，便于巩固管线重跑同一批 turn。
 */
export function putProfile(ctx: StoreInternalContext, input: {
  subject: string
  aspect: string
  profileText: string
  evidenceFactIds?: string[]
  confidence?: number
  origin?: Origin
  profileId?: string
}): string {
  // 实现抽到 write.ts：巩固管线只拿得到 DatabaseSync、拿不到 store 实例，
  // 两处各写一份 SQL 迟早漂移（FTS 少同步一行就静默查不到）。
  ctx.db.exec('BEGIN IMMEDIATE')
  try {
    const id = writeProfile(ctx.db, input)
    ctx.db.exec('COMMIT')
    return id
  } catch (e) {
    ctx.db.exec('ROLLBACK')
    throw e
  }
}


/**
 * 写入一条情景摘要（Wave B）。
 *
 * 在此之前 `mem_summaries` 是**零写入**：表建了、`rebuildProjections` 里会清它，
 * 但全仓没有一处往里写。正文走 `mem_bodies`（与 fact/turn 同一条外置路线），
 * FTS 在同一事务里同步——不同步的话摘要条目永远检索不到。
 */
export function putSummary(ctx: StoreInternalContext, input: {
  subjectKind: string
  subjectId: string
  text: string
  sourceTurnIds?: string[]
  origin?: Origin
  summaryId?: string
  sensitivity?: import('./types.ts').MemorySensitivity
}): string {
  ctx.db.exec('BEGIN IMMEDIATE')
  try {
    const id = writeSummary(ctx.db, input)
    ctx.db.exec('COMMIT')
    return id
  } catch (e) {
    ctx.db.exec('ROLLBACK')
    throw e
  }
}



/**
 * 博士最后一次真实发言的时刻（§G2 ④ 长时间未见的判定数据源）。
 *
 * 排除 `voidia-clock-*` / `subtask-*`：这两类合成会话的 user 消息也落
 * mem_turns（时钟 followup、子任务派工），不排除的话系统自己说话会把
 * 「未见时长」清零。occurred_at_ms 为 NULL 的行不算「见过」——时间缺失
 * 不能当成在场。
 */
export function lastOwnerTurnAtMs(ctx: StoreInternalContext): number | undefined {
  const row = ctx.db.prepare(
    `SELECT MAX(t.occurred_at_ms) AS lastAtMs
       FROM mem_turns t
      WHERE t.scope = ? AND t.speaker = 'user' AND t.deleted_at_ms IS NULL
        AND t.occurred_at_ms IS NOT NULL
        AND t.session_id NOT LIKE 'voidia-clock-%'
        AND t.session_id NOT LIKE 'subtask-%'`,
  ).get(SCOPE) as { lastAtMs: number | null }
  return row.lastAtMs === null ? undefined : row.lastAtMs
}


/**
 * 按会话取 turn（含正文），供摘要生成使用。
 *
 * 正文走 `mem_bodies`（与 `readBodyForForget` 同一条外置路线），所以这里 LEFT JOIN。
 * 顺序按 `turn_index` 升序——摘要要顺着对话推进读，倒序会把结论放在最前面。
 */
export function turnsForSession(ctx: StoreInternalContext, sessionId: string, opts: { limit?: number } = {}): Array<{
  turnId: string
  turnIndex: number
  speaker: string
  text: string
  occurredAtMs: number | null
  sourceTrust: SourceTrust
  sensitivity?: 'local-only'
  spokenOffset: number | null
}> {
  const rows = ctx.db.prepare(
    `SELECT t.turn_id AS turnId, t.turn_index AS turnIndex, t.speaker AS speaker, t.occurred_at_ms AS occurredAtMs,
            t.source_trust AS sourceTrust, t.sensitivity AS sensitivity, t.spoken_offset AS spokenOffset, b.body AS body
       FROM mem_turns t LEFT JOIN mem_bodies b ON b.body_ref = t.body_ref
      WHERE t.scope = ? AND t.session_id = ? AND t.deleted_at_ms IS NULL
      ORDER BY t.turn_index ASC LIMIT ?`,
  ).all(SCOPE, sessionId, opts.limit ?? 40) as Array<{
    turnId: string
    turnIndex: number
    speaker: string
    occurredAtMs: number | null
    sourceTrust: string
    sensitivity: string
    spokenOffset: number | null
    body: string | null
  }>
  return rows.map((r) => ({
    turnId: r.turnId,
    turnIndex: r.turnIndex,
    speaker: r.speaker,
    text: r.body ?? '',
    occurredAtMs: r.occurredAtMs,
    sourceTrust: coerceSourceTrust(r.sourceTrust),
    ...(r.sensitivity === 'local-only' ? { sensitivity: 'local-only' as const } : {}),
    spokenOffset: r.spokenOffset ?? null,
  }))
}


/**
 * M3：按中心轮次取邻域对话窗口 `[centerIndex - radius, centerIndex + radius]`，
 * 解决长会话（>40 轮）后段原文无法回读的断桥。`radius` 默认 6，上限 20。
 */
export function turnsAroundSessionIndex(
  ctx: StoreInternalContext,
  sessionId: string,
  centerIndex: number,
  radius = 6,
): Array<{
  turnId: string
  turnIndex: number
  speaker: string
  text: string
  occurredAtMs: number | null
  sourceTrust: SourceTrust
  sensitivity?: 'local-only'
}> {
  const center = Math.max(0, Math.floor(centerIndex))
  const r = Math.max(0, Math.min(20, Math.floor(radius)))
  const lo = Math.max(0, center - r)
  const hi = center + r
  const rows = ctx.db.prepare(
    `SELECT t.turn_id AS turnId, t.turn_index AS turnIndex, t.speaker AS speaker,
            t.occurred_at_ms AS occurredAtMs, t.source_trust AS sourceTrust, t.sensitivity AS sensitivity, b.body AS body
       FROM mem_turns t LEFT JOIN mem_bodies b ON b.body_ref = t.body_ref
      WHERE t.scope = ? AND t.session_id = ? AND t.deleted_at_ms IS NULL
        AND t.turn_index >= ? AND t.turn_index <= ?
      ORDER BY t.turn_index ASC`,
  ).all(SCOPE, sessionId, lo, hi) as Array<{
    turnId: string
    turnIndex: number
    speaker: string
    occurredAtMs: number | null
    sourceTrust: string
    sensitivity: string
    body: string | null
  }>
  return rows.map((row) => ({
    turnId: row.turnId,
    turnIndex: row.turnIndex,
    speaker: row.speaker,
    text: row.body ?? '',
    occurredAtMs: row.occurredAtMs,
    sourceTrust: coerceSourceTrust(row.sourceTrust),
    ...(row.sensitivity === 'local-only' ? { sensitivity: 'local-only' as const } : {}),
  }))
}


/**
 * 列出现有会话（按最近活动倒序），每个带轮数与首条消息；M3 支持可选日期区间过滤。
 */
export function sessionsWithTurns(
  ctx: StoreInternalContext,
  limit = 20,
  opts: { fromMs?: number; toMs?: number } = {},
): Array<{
  sessionId: string
  turnCount: number
  lastAtMs: number | null
  firstText: string
}> {
  const having: string[] = []
  const havingArgs: number[] = []
  if (opts.fromMs !== undefined && Number.isFinite(opts.fromMs)) {
    having.push('MAX(t.occurred_at_ms) >= ?')
    havingArgs.push(opts.fromMs)
  }
  if (opts.toMs !== undefined && Number.isFinite(opts.toMs)) {
    having.push('MAX(t.occurred_at_ms) <= ?')
    havingArgs.push(opts.toMs)
  }
  const havingClause = having.length > 0 ? `HAVING ${having.join(' AND ')}` : ''
  const rows = ctx.db.prepare(
    `SELECT t.session_id AS sessionId,
            COUNT(*) AS turnCount,
            MAX(t.occurred_at_ms) AS lastAtMs,
            (SELECT b2.body FROM mem_turns t2
               LEFT JOIN mem_bodies b2 ON b2.body_ref = t2.body_ref
              WHERE t2.scope = t.scope AND t2.session_id = t.session_id
                AND t2.deleted_at_ms IS NULL
              ORDER BY t2.turn_index ASC LIMIT 1) AS firstText
       FROM mem_turns t
      WHERE t.scope = ? AND t.deleted_at_ms IS NULL
      GROUP BY t.session_id
      ${havingClause}
      ORDER BY lastAtMs DESC
      LIMIT ?`,
  ).all(SCOPE, ...havingArgs, limit) as Array<{
    sessionId: string
    turnCount: number
    lastAtMs: number | null
    firstText: string | null
  }>
  return rows.map((r) => ({
    sessionId: r.sessionId,
    turnCount: r.turnCount,
    lastAtMs: r.lastAtMs,
    firstText: r.firstText ?? '',
  }))
}


/** 取一条摘要的来源轮次 id（`source_turn_ids` 存的是 JSON 数组串）。 */
export function summarySourceTurns(ctx: StoreInternalContext, summaryId: string): string[] {
  const row = ctx.db.prepare(
    'SELECT source_turn_ids AS s FROM mem_summaries WHERE summary_id = ?',
  ).get(summaryId) as { s: string | null } | undefined
  if (row?.s == null || row.s === '') return []
  try {
    const parsed: unknown = JSON.parse(row.s)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}


/** 统计摘要数量。 */
export function countSummaries(ctx: StoreInternalContext, opts: { origin?: Origin } = {}): number {
  const row = (opts.origin === undefined
    ? ctx.db.prepare('SELECT COUNT(*) AS c FROM mem_summaries WHERE scope = ? AND deleted_at_ms IS NULL').get(SCOPE)
    : ctx.db.prepare('SELECT COUNT(*) AS c FROM mem_summaries WHERE scope = ? AND deleted_at_ms IS NULL AND origin = ?').get(SCOPE, opts.origin)) as { c: number }
  return row.c
}


/** 统计画像数量——排查「画像路为什么没结果」时先看这个。 */
export function countProfiles(ctx: StoreInternalContext, opts: { origin?: Origin } = {}): number {
  const sql = opts.origin === undefined
    ? 'SELECT COUNT(*) AS c FROM mem_profiles WHERE scope = ? AND deleted_at_ms IS NULL'
    : 'SELECT COUNT(*) AS c FROM mem_profiles WHERE scope = ? AND deleted_at_ms IS NULL AND origin = ?'
  const row = (opts.origin === undefined
    ? ctx.db.prepare(sql).get(SCOPE)
    : ctx.db.prepare(sql).get(SCOPE, opts.origin)) as { c: number }
  return row.c
}


/** 只读查询主题目录（`mem_topics`），供 Tier 1 开场快照与诊断复用。 */
export function listTopics(ctx: StoreInternalContext, opts: { limit?: number } = {}): Array<{
  topic: string
  entryCount: number
  lastSeenMs: number | null
  sourceKind: string
}> {
  const cap = typeof opts.limit === 'number' && Number.isFinite(opts.limit) && opts.limit > 0
    ? Math.floor(opts.limit)
    : 20
  const rows = ctx.db.prepare(
    `SELECT topic, entry_count, last_seen_ms, source_kind
       FROM mem_topics
      WHERE scope = ?
      ORDER BY entry_count DESC, COALESCE(last_seen_ms, 0) DESC, topic ASC
      LIMIT ?`,
  ).all(SCOPE, cap) as Array<{
    topic: string
    entry_count: number
    last_seen_ms: number | null
    source_kind: string
  }>
  return rows.map((r) => ({
    topic: r.topic,
    entryCount: r.entry_count,
    lastSeenMs: r.last_seen_ms,
    sourceKind: r.source_kind,
  }))
}


export function rebuildProjections(ctx: StoreInternalContext): void {
  ctx.db.exec('BEGIN IMMEDIATE')
  try {
    // 全文索引也是投影：重建时先清空，再由 applyMemoryEvent 逐条重建。
    ctx.db.exec('DELETE FROM mem_fts_sessions; DELETE FROM mem_sessions; DELETE FROM mem_fts_turns; DELETE FROM mem_fts_facts; DELETE FROM mem_turns; DELETE FROM mem_facts; DELETE FROM mem_deletions')
    // mem_topics / mem_profiles / mem_summaries 都不在清理范围内：它们由巩固管线写入，
    // 与 mem_profiles 同类，是**链外派生项**而不是事件序列的纯函数（巩固依赖 turn 正文，
    // 而正文外置在 mem_bodies）。这里删掉它们会造成难查的丢失：游标不跟着重置，
    // 巩固不会重算已跳过的 turn，派生项于是永久消失且无任何报错。
    const rows = ctx.db.prepare('SELECT * FROM memory_events ORDER BY seq')
      .all() as unknown as MemoryEventRow[]
    for (const r of rows) applyMemoryEvent(ctx.db, r)
    // 重放时逐 turn 重算 session 会退化成 O(n²)；这里一次性补齐。
    ctx.db.exec('DELETE FROM mem_fts_sessions; DELETE FROM mem_sessions;')
    ensureSessionsBuilt(ctx.db, true)
    ctx.db.exec('COMMIT')
  } catch (e) {
    ctx.db.exec('ROLLBACK')
    throw e
  }
}


/**
 * 记录一次记忆注入的清单（工作区装配 ⑧ 的第一刀，`docs/context-assembly-status.md` 三-S2）。
 *
 * **只观测，不决策**：写一条事件，不改任何投影行（`fold.ts` 里是显式 no-op）。
 * 不记录正文——这条链只追加不可改，正文写进去就删不掉；要内容按 `hit_ids` 回投影取。
 *
 * 代价（评审时称量过，不是没想过）：
 * - `memory_events` 每轮多一条，与 `turn.recorded` 同量级，不是数量级变化；
 * - 链断即记忆面 fail-closed 的暴露面不会因多一种 kind 扩大——同一写入路径、同一哈希链；
 * - `rebuildProjections` 重放要多扫过这些行，所以它们必须能被 fold 安全跳过（已接住）。
 *
 * 收益：将来标定注入预算时有真实分布可用（`usedChars`），而不是拍一个常量。
 */
export function recordInjection(ctx: StoreInternalContext, input: RecordInjectionInput): void {
  const now = Date.now()
  ctx.db.exec('BEGIN IMMEDIATE')
  try {
    ctx.appendEvent({
      kind: 'injection.recorded',
      // actor 固定 system：这是宿主自己的观测，不是主人或模型的发言。
      actor: 'system',
      recordedAtMs: now,
      payload: {
        session_id: input.sessionId,
        turn: input.turn,
        step: input.step,
        injected: input.injected,
        hit_ids: [...input.hitIds],
        kinds: { ...input.kinds },
        used_chars: input.usedChars,
        limit: input.limit,
        outcome: input.outcome,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
        ...(input.chain === undefined ? {} : { chain: input.chain }),
        ...(input.chains === undefined ? {} : { chains: [...input.chains] }),
        ...(input.droppedChains === undefined ? {} : { dropped_chains: [...input.droppedChains] }),
        ...(input.ephemeralChains === undefined ? {} : { ephemeral_chains: [...input.ephemeralChains] }),
        ...(input.budgetTokens === undefined ? {} : { budget_tokens: input.budgetTokens }),
        ...(input.tierTokens === undefined ? {} : { tier_tokens: { ...input.tierTokens } }),
        ...(input.tier1Version === undefined ? {} : { tier1_version: input.tier1Version }),
        ...(input.entries === undefined ? {} : { entries: input.entries.map((entry) => ({ ...entry })) }),
        ...(input.cacheReadTokens === undefined ? {} : { cache_read_tokens: input.cacheReadTokens }),
        ...(input.toolDomainSwitch === undefined ? {} : { tool_domain_switch: input.toolDomainSwitch }),
      },
    })
    ctx.db.exec('COMMIT')
  } catch (e) {
    ctx.db.exec('ROLLBACK')
    throw e
  }
}
