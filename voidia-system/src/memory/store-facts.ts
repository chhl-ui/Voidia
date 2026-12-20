/**
 * MemoryStore 语义事实 CRUD、生命周期、置顶、纠错与 LLM 事实巩固子模块。
 */
import { randomUUID } from 'node:crypto'
import { sha256hex } from '../chain/index.ts'
import { extractFacts, type FactPromptTurn } from './consolidate-facts.ts'
import { looksLikeCorrection, normalizeSlotKey } from './correction.ts'
import { executeCorrectFact } from './forget-ops.ts'
import type { TextGenerator } from './generate.ts'
import {
  IMPORTANCE_HALF_LIFE_DAYS,
  importanceFromValence,
  RETIRE_IMPORTANCE_FLOOR,
  RETIRE_MIN_AGE_DAYS,
  shouldRetire,
  type RetireCandidate,
} from './lifecycle.ts'
import { runObserver, type ObserverTurn } from './observer.ts'
import {
  detectWritebackConflicts,
  hasProtectedSlotOwner,
  readMemoryHeadSeq,
  type WritebackScope,
} from './optimistic-writeback.ts'
import { parseTime } from './time.ts'
import { coerceSourceTrust, isValidSourceTrust, minSourceTrust } from './trust.ts'
import { coerceMemorySensitivity } from './sensitivity.ts'
import { canonicalizeSubjectNorm, isAdditiveWorldSlot } from './world-model.ts'
import { SCOPE, type StoreInternalContext } from './store-context.ts'
import { BASELINE_FACT_IMPORTANCE, resolvePersonaScope, rowImportance } from './store-helpers.ts'
import { recordObservation } from './store-observations.ts'
import type {
  ActorKind,
  AssertFactInput,
  ConfirmationBasis,
  FactMeta,
  MemoryHit,
  Origin,
  PersonaScope,
  PinnedFactView,
  Provenance,
  SourceTrust,
} from './types.ts'


export { listPinnedFacts, listProposedPins, pinFact, proposePinFact, unpinFact } from './store-pins.ts'

/**
 * 写入一条语义事实。
 *
 * 正文（object）外置到 `mem_bodies`，事件 payload 只存 `body_ref` 与
 * `body_sha256`——这样删除时清 body 即可，链保持完整（设计稿 §七 路线 D）。
 */
export function assertFact(ctx: StoreInternalContext, input: AssertFactInput): string {
  if (input.pinned === true && input.actor !== 'owner') {
    throw new Error('FORBIDDEN: only owner can pin facts')
  }
  if (input.sourceTrust !== undefined && !isValidSourceTrust(input.sourceTrust)) {
    throw new Error(`assertFact: invalid sourceTrust ${String(input.sourceTrust)}`)
  }
  if (input.sourceTrust === 'owner' && input.actor !== 'owner') {
    throw new Error('FORBIDDEN: only owner can write sourceTrust=owner')
  }
  const now = Date.now()
  const factId = `fact-${randomUUID()}`
  const bodyRef = `body-${randomUUID()}`
  const bodySha = sha256hex(input.object)
  const origin: Origin = input.origin ?? 'live'

  const payload = {
    fact_id: factId,
    subject: input.subject,
    predicate: input.predicate,
    // 身份键用于**去重**，不是判定「更新」：含 object 才算同一条事实。
    // 但**不能用 object 明文**——payload 在事件链上，正文外置（路线 D）的全部意义
    // 就是链上只留 body_ref + sha256，链上形状是唯一不可逆点（§八 不变量 9，M14 钉住）。
    // 用 body_sha256 当 object 的指纹：相同正文 → 相同键，不同正文 → 不同键。
    identity_key: `${input.subject.trim().toLowerCase()}|${input.predicate.trim().toLowerCase()}|${bodySha}`,
    body_ref: bodyRef,
    body_sha256: bodySha,
    provenance: input.provenance,
    confirmation_basis: input.confirmationBasis,
    origin,
    confidence: input.confidence ?? null,
    applicable_when: input.applicableWhen ?? null,
    retention_class: input.retentionClass ?? 'clearable',
    source_turn_ids: input.sourceTurnIds ?? [],
    importance: input.importance ?? 0.5,
    valid_from_ms: input.validFromMs ?? null,
    valid_to_ms: input.validToMs ?? null,
    // 规范化后空串统一落 NULL——「无槽」与「空槽」在库层不区分。
    slot: input.slot === undefined ? null : normalizeSlotKey(input.slot) || null,
    ...(input.pinned === true ? { pinned: true } : {}),
    ...(input.sourceTrust === undefined ? {} : { source_trust: input.sourceTrust }),
    ...(input.sensitivity === 'local-only' ? { sensitivity: 'local-only' } : {}),
    // DESIGN-08 记忆↔学习：派生来源（taskId + 结局 seq）只在提供时进载荷。
    // fold 的 fact.asserted 不读这两个字段（投影无对应列）→ 重建不变；
    // 缺省时不写键，旧调用方的载荷逐字节不变。
    ...(input.derivedFromTaskId === undefined ? {} : { derived_from_task_id: input.derivedFromTaskId }),
    ...(input.outcomeSeq === undefined ? {} : { outcome_seq: input.outcomeSeq }),
  }

  ctx.db.exec('BEGIN IMMEDIATE')
  try {
    ctx.db.prepare(
      `INSERT INTO mem_bodies (body_ref, sha256, body, byte_length, written_at_ms)
       VALUES (?,?,?,?,?)`,
    ).run(bodyRef, bodySha, input.object, Buffer.byteLength(input.object, 'utf8'), now)

    ctx.appendEvent({
      kind: 'fact.asserted',
      actor: input.actor,
      recordedAtMs: now,
      occurredAtMs: payload.valid_from_ms,
      payload,
    })

    // 同槽取代（显式开启才走）：把同 subject|predicate、不同正文的在役旧事实
    // 退役并记 superseded_by。三条闸缺一不可：
    //  - `identity_key <> 新键`：同一句更正被重复抽取时，库里的在役同文行就是
    //    当前值本身，把它退役等于刚记住就忘掉（V1-06 F10 修复的直接回归点）。
    //  - model-inferred 不取代非 model-inferred：模型抽错一句话就把主人明说
    //    （owner-stated）或验证器确认的事实顶掉，是不可接受的失败形态。
    //  - 全部在同一事务内：投影与事件同生共死，重放 rebuild 得到同一结果。
    const slotKey = payload.slot
    if (input.supersedeSameSlot === true && typeof slotKey === 'string' && slotKey !== '') {
      const slot = ctx.db.prepare(
        `SELECT fact_id, confirmation_basis, pinned FROM mem_facts
           WHERE scope = ? AND deleted_at_ms IS NULL AND retired_at_ms IS NULL
             AND fact_id <> ? AND identity_key <> ?
             AND lower(trim(subject)) = ? AND lower(trim(slot)) = ?`,
      ).all(
        SCOPE, factId, payload.identity_key,
        input.subject.trim().toLowerCase(), slotKey,
      ) as Array<{ fact_id: string; confirmation_basis: string; pinned: number }>
      for (const row of slot) {
        if (row.pinned !== 0 && input.actor !== 'owner') continue
        if (input.confirmationBasis === 'model-inferred' && row.confirmation_basis !== 'model-inferred') continue
        ctx.appendEvent({
          kind: 'fact.retired',
          actor: input.actor,
          recordedAtMs: now,
          payload: {
            fact_id: row.fact_id,
            reason: `superseded-by-slot: ${factId}`,
            superseded_by: factId,
            ...(typeof payload.valid_from_ms === 'number' && Number.isFinite(payload.valid_from_ms)
              ? { valid_to_ms: payload.valid_from_ms }
              : {}),
          },
        })
      }
    }

    ctx.db.exec('COMMIT')
    return factId
  } catch (e) {
    ctx.db.exec('ROLLBACK')
    throw e
  }
}


/**
 * 删除一条事实。
 *
 * 追加两条事件（`memory.deleted` + `deletion.derivative-done`）；投影与正文
 * 在同一事务内更新。**链保持完整**——删除是追加，不是改历史（设计稿 §6.6）。
 */
export function deleteFact(ctx: StoreInternalContext, input: { actor: ActorKind; factId: string }): string {
  const now = Date.now()
  const deletionId = `del-${randomUUID()}`

  ctx.db.exec('BEGIN IMMEDIATE')
  try {
    ctx.appendEvent({
      kind: 'memory.deleted',
      actor: input.actor,
      recordedAtMs: now,
      payload: {
        deletion_id: deletionId,
        target_kind: 'fact',
        target_id: input.factId,
        derivatives: ['body', 'projection'],
      },
    })
    ctx.appendEvent({
      kind: 'deletion.derivative-done',
      actor: input.actor,
      recordedAtMs: now,
      payload: { deletion_id: deletionId },
    })
    ctx.db.exec('COMMIT')
    return deletionId
  } catch (e) {
    ctx.db.exec('ROLLBACK')
    throw e
  }
}


/**
 * 生命周期作业：把「已淡忘」的事实置为退役（Wave 5）。
 *
 * 只处理 `origin='live'` 且 `retention_class <> 'permanent'` 的行：
 * - benchmark 是评测数据，不该被生产作业改写；
 * - permanent 是身份性事实，淡忘它等于人格漂移。
 *
 * 幂等：已退役的行不在候选里，重复跑不会追加第二条事件。`dryRun` 只算不写，
 * 用来在真机上先看会退役多少条——退役虽然可逆，但批量改检索可见性之前先看数。
 *
 * 判定用的是 `shouldRetire()` 的**折算后**重要性，`mem_facts.importance` 本身不动
 * （衰减不写回，理由见 lifecycle.ts 头部）。
 */
export function retireFacts(ctx: StoreInternalContext, opts: {
  actor?: ActorKind
  nowMs?: number
  limit?: number
  dryRun?: boolean
  floor?: number
  minAgeDays?: number
  halfLifeDays?: number
} = {}): { scanned: number; candidates: RetireCandidate[]; retired: string[] } {
  const nowMs = opts.nowMs ?? Date.now()
  const limit = Math.max(1, opts.limit ?? 500)
  const minAgeDays = opts.minAgeDays ?? RETIRE_MIN_AGE_DAYS
  const floor = opts.floor ?? RETIRE_IMPORTANCE_FLOOR
  const rows = ctx.db.prepare(
    `SELECT fact_id, importance, recorded_at_ms, retention_class
       FROM mem_facts
      WHERE scope = ? AND origin = 'live'
        AND deleted_at_ms IS NULL AND retired_at_ms IS NULL
        AND retention_class <> 'permanent'
        AND pinned = 0
        AND recorded_at_ms <= ?
      ORDER BY recorded_at_ms ASC
      LIMIT ?`,
  ).all(SCOPE, nowMs - minAgeDays * 86_400_000, limit) as Array<{
    fact_id: string
    importance: number
    recorded_at_ms: number
    retention_class: string
  }>

  const candidates: RetireCandidate[] = []
  for (const r of rows) {
    const c = shouldRetire(
      {
        factId: r.fact_id,
        importance: r.importance,
        recordedAtMs: r.recorded_at_ms,
        retentionClass: r.retention_class,
      },
      nowMs,
      { floor, minAgeDays, halfLifeDays: opts.halfLifeDays },
    )
    if (c !== null) candidates.push(c)
  }
  if (opts.dryRun === true || candidates.length === 0) {
    return { scanned: rows.length, candidates, retired: [] }
  }

  const actor = opts.actor ?? 'system'
  const retired: string[] = []
  ctx.db.exec('BEGIN IMMEDIATE')
  try {
    for (const c of candidates) {
      ctx.appendEvent({
        kind: 'fact.retired',
        actor,
        recordedAtMs: nowMs,
        payload: {
          fact_id: c.factId,
          reason: `importance-decay: ${c.effective.toFixed(4)} < ${floor}`,
          threshold: floor,
          // 判定依据必须进链：只记「退役了」，事后无法复查阈值是否合理。
          effective_importance: Number(c.effective.toFixed(6)),
          age_days: Number(c.ageDays.toFixed(3)),
          importance_at_write: c.importance,
          half_life_days: opts.halfLifeDays ?? IMPORTANCE_HALF_LIFE_DAYS,
        },
      })
      retired.push(c.factId)
    }
    ctx.db.exec('COMMIT')
  } catch (e) {
    ctx.db.exec('ROLLBACK')
    throw e
  }
  return { scanned: rows.length, candidates, retired }
}


/**
 * 恢复退役项（可逆档）。只处理当前确实处于退役状态的行。
 *
 * 返回**实际恢复条数**：传入已删除（正文已清空）或未退役的 id 不计入。
 * 静默返回 0 会让「我以为恢复了」变成无证据的错觉，调用方要据此判断有没有白跑。
 */
export function restoreFacts(ctx: StoreInternalContext, input: { actor?: ActorKind; factIds: string[]; reason?: string }): number {
  if (input.factIds.length === 0) return 0
  const now = Date.now()
  const actor = input.actor ?? 'owner'
  const rows = ctx.db.prepare(
    `SELECT fact_id FROM mem_facts
      WHERE fact_id IN (${input.factIds.map(() => '?').join(',')})
        AND deleted_at_ms IS NULL AND retired_at_ms IS NOT NULL
        AND superseded_by IS NULL`,
  ).all(...input.factIds) as Array<{ fact_id: string }>
  if (rows.length === 0) return 0

  ctx.db.exec('BEGIN IMMEDIATE')
  try {
    for (const r of rows) {
      ctx.appendEvent({
        kind: 'fact.restored',
        actor,
        recordedAtMs: now,
        payload: { fact_id: r.fact_id, reason: input.reason ?? 'manual-restore' },
      })
    }
    ctx.db.exec('COMMIT')
  } catch (e) {
    ctx.db.exec('ROLLBACK')
    throw e
  }
  return rows.length
}


/**
 * 用进废退：把「被检索命中」的事实强化一次。
 *
 * 为什么不在 `search()` 里自动做：检索是纯只读路径，写库会让「查一次就改一次库」，
 * 违反读路径无副作用的约定，也让每次检索多一次写事务。改由调用方显式触发——
 * 目前是 `voidia_memory_recall` 工具：模型真的拿到了这些记忆才算「用过」。
 *
 * 计数以**绝对量**写进事件，`rebuildProjections()` 后能精确还原。
 * 已删除的事实不参与（正文已清空，强化它没有意义）。
 */
export function reinforceFacts(ctx: StoreInternalContext, input: { actor?: ActorKind; factIds: string[]; nowMs?: number }): number {
  if (input.factIds.length === 0) return 0
  const now = input.nowMs ?? Date.now()
  const actor = input.actor ?? 'system'
  // 去重：同一个 fact 在一次检索里可能被多路召回，重复计数会把强化效果放大
  const unique = [...new Set(input.factIds)]
  const rows = ctx.db.prepare(
    `SELECT fact_id, access_count, confirmation_basis, confidence, pinned, proposed_pin FROM mem_facts
      WHERE fact_id IN (${unique.map(() => '?').join(',')}) AND deleted_at_ms IS NULL`,
  ).all(...unique) as Array<{
    fact_id: string
    access_count: number
    confirmation_basis: string
    confidence: number
    pinned: number
    proposed_pin: number
  }>
  if (rows.length === 0) return 0

  ctx.db.exec('BEGIN IMMEDIATE')
  try {
    for (const r of rows) {
      const nextCount = r.access_count + 1
      ctx.appendEvent({
        kind: 'fact.reinforced',
        actor,
        recordedAtMs: now,
        payload: { fact_id: r.fact_id, access_count: nextCount, last_access_ms: now },
      })
      // M1 半自动晋升提案：高置信推断事实跨 >= 3 次强化后提议 pin（绝不越权置 pinned=1）
      if (
        nextCount >= 3
        && r.pinned === 0
        && r.proposed_pin === 0
        && r.confirmation_basis === 'model-inferred'
        && r.confidence >= 0.75
      ) {
        ctx.appendEvent({
          kind: 'fact.pin-proposed',
          actor,
          recordedAtMs: now,
          payload: { fact_id: r.fact_id, reason: `auto-reinforced-x${nextCount}` },
        })
      }
    }
    ctx.db.exec('COMMIT')
  } catch (e) {
    ctx.db.exec('ROLLBACK')
    throw e
  }
  return rows.length
}


/**
 * 生命周期现状。`permanentLive` 单独报出来：它永不退役，混在 live 总数里
 * 会让「为什么退役作业没动那批」看不出原因。
 */
export function lifecycleStats(ctx: StoreInternalContext, nowMs: number = Date.now()): {
  live: number
  retired: number
  deleted: number
  permanentLive: number
  liveByClass: Array<{ retentionClass: string; live: number }>
  nearestCandidate: RetireCandidate | null
} {
  const one = (sql: string): number => (ctx.db.prepare(sql).get(SCOPE) as { c: number }).c
  const live = one(
    "SELECT count(*) c FROM mem_facts WHERE scope = ? AND deleted_at_ms IS NULL AND retired_at_ms IS NULL",
  )
  const retired = one(
    "SELECT count(*) c FROM mem_facts WHERE scope = ? AND deleted_at_ms IS NULL AND retired_at_ms IS NOT NULL",
  )
  const deleted = one('SELECT count(*) c FROM mem_facts WHERE scope = ? AND deleted_at_ms IS NOT NULL')
  const permanentLive = one(
    "SELECT count(*) c FROM mem_facts WHERE scope = ? AND deleted_at_ms IS NULL AND retired_at_ms IS NULL AND retention_class = 'permanent'",
  )
  const liveByClass = (ctx.db.prepare(
    `SELECT retention_class AS retentionClass, count(*) AS live FROM mem_facts
      WHERE scope = ? AND deleted_at_ms IS NULL AND retired_at_ms IS NULL
      GROUP BY retention_class ORDER BY retention_class`,
  ).all(SCOPE) as Array<{ retentionClass: string; live: number }>)

  // 最接近退役的一条：给阈值调参提供依据，避免「跑一次才知道会杀多少」。
  const rows = ctx.db.prepare(
    `SELECT fact_id, importance, recorded_at_ms, retention_class FROM mem_facts
      WHERE scope = ? AND origin = 'live' AND deleted_at_ms IS NULL AND retired_at_ms IS NULL
        AND retention_class <> 'permanent'`,
  ).all(SCOPE) as Array<{
    fact_id: string
    importance: number
    recorded_at_ms: number
    retention_class: string
  }>
  let nearestCandidate: RetireCandidate | null = null
  for (const r of rows) {
    const effective = rowImportance(r, nowMs)
    if (nearestCandidate === null || effective < nearestCandidate.effective) {
      nearestCandidate = {
        factId: r.fact_id,
        importance: r.importance,
        recordedAtMs: r.recorded_at_ms,
        effective,
        ageDays: Math.max(0, (nowMs - r.recorded_at_ms) / 86_400_000),
      }
    }
  }
  return { live, retired, deleted, permanentLive, liveByClass, nearestCandidate }
}


/** 当前库里的 fact 条数（含已删除）。 */
export function countFacts(ctx: StoreInternalContext): number {
  return (ctx.db.prepare('SELECT count(*) c FROM mem_facts WHERE scope = ?').get(SCOPE) as { c: number }).c
}


function factCursor(ctx: StoreInternalContext): number {
  const row = ctx.db.prepare(
    'SELECT fact_cursor_turn_rowid AS c FROM mem_consolidation WHERE scope = ?',
  ).get(SCOPE) as { c: number } | undefined
  return row?.c ?? 0
}


function setFactCursor(ctx: StoreInternalContext, rowid: number): void {
  ctx.db.prepare(
    `INSERT INTO mem_consolidation
       (scope, cursor_turn_rowid, cursor_event_seq, updated_at_ms, budget_spent, fact_cursor_turn_rowid)
     VALUES (?,?,?,?,?,?)
     ON CONFLICT(scope) DO UPDATE SET
       fact_cursor_turn_rowid = excluded.fact_cursor_turn_rowid,
       updated_at_ms = excluded.updated_at_ms`,
  ).run(SCOPE, 0, 0, Date.now(), 0, rowid)
}


/**
 * 模型层事实抽取（Wave 3 的 fact 部分）。
 *
 * 存在的理由：`assertFact` 此前零生产调用方，`mem_facts` 长期为 0，导致生命周期、
 * 用进废退、检索的 fact 通道全部空转。这里把它接上真实 turn。
 *
 * 三条纪律：
 * - **只抽 `live`**：benchmark 对话不进生产事实库。
 * - **幂等靠去重不靠水位线**：同一句重复抽取写入同一 identity_key，不会产生第二条；
 *   水位线只为省成本，中途失败重跑是安全的。
 * - **水位线按批推进**：一批写完才前进，模型报错时该批不会被跳过。
 *
 * `stop === 'budget'` 表示还有未处理的 turn，再调一次即可。
 */
export async function consolidateFacts(ctx: StoreInternalContext, opts: {
  generator: TextGenerator
  /** 本次最多处理多少条 turn，默认 200。 */
  limit?: number
  /** 每批多少条 turn 一次 prompt，默认 20。 */
  batchSize?: number
  actor?: ActorKind
  signal?: AbortSignal
  /** 写入冲突最大重试次数，默认 2。 */
  maxConflictRetries?: number
  /**
   * 写入时的情绪效价（-1..1）提供者。
   *
   * **记忆库不 import 情感库**——那是 `emotion/store.ts:24` 明写的隔离约束
   * （「情感不污染事实」）。所以这里只接一个取值函数，由装配层接线：
   * start.ts 传 `() => emotion?.get()?.valence`。
   *
   * 缺席 / 读失败 → 事实落 0.5（旧行为不变）。有值时按
   * `lifecycle.ts:importanceFromValence` 折算，负效价下写入的事实更轻。
   * 入参 `atMs` 为该事实来源 turn 的发生时刻（`occurred_at_ms`）；未记录时为 `undefined`。
   */
  emotionValence?: (atMs?: number) => number | undefined
  /**
   * 将来源会话 id 映射到观察人格域（`shared | voidia | priestess`）。
   * 未提供时默认落 `'shared'`。
   */
  resolveSessionPersonaScope?: (sessionId: string) => PersonaScope
  /** M3 复检：目标生成端点非回环时，禁止把 local-only 来源的 turn 送入云端巩固。 */
  skipLocalOnly?: boolean
}): Promise<{
  turns: number
  extracted: number
  added: number
  skipped: number
  cursor: number
  conflicts: number
  retries: number
  stop: 'done' | 'budget' | 'cancelled' | 'conflict'
}> {
  const limit = Math.max(1, opts.limit ?? 200)
  const batchSize = Math.max(1, opts.batchSize ?? 20)
  const actor = opts.actor ?? 'system'
  const maxRetries = Math.max(0, Math.floor(opts.maxConflictRetries ?? 2))
  let cursor = factCursor(ctx)
  const before = countFacts(ctx)
  const rows = ctx.db.prepare(
    `SELECT t.rowid AS rid, t.turn_id AS tid, t.session_id AS session_id, t.speaker AS speaker,
            t.occurred_at_ms AS occurred_at_ms, t.source_trust AS source_trust,
            t.sensitivity AS sensitivity, b.body AS body
       FROM mem_turns t JOIN mem_bodies b ON b.body_ref = t.body_ref
      WHERE t.rowid > ? AND t.deleted_at_ms IS NULL AND t.origin = 'live'
        AND b.body IS NOT NULL AND b.body <> ''${opts.skipLocalOnly === true ? " AND t.sensitivity <> 'local-only'" : ''}
      ORDER BY t.rowid ASC LIMIT ?`,
  ).all(cursor, limit) as Array<{
    rid: number
    tid: string
    session_id: string
    speaker: string
    occurred_at_ms: number | null
    source_trust: string
    sensitivity: string
    body: string
  }>

  let turns = 0
  let extracted = 0
  let skipped = 0
  let conflicts = 0
  let retries = 0
  // 取满 limit 说明后面大概率还有，不要谎报 done
  let stop: 'done' | 'budget' | 'cancelled' | 'conflict' = rows.length < limit ? 'done' : 'budget'
  const isAborted = (): boolean => opts.signal?.aborted === true

  for (let i = 0; i < rows.length; i += batchSize) {
    if (isAborted()) {
      stop = 'cancelled'
      break
    }
    const origBatch = rows.slice(i, i + batchSize)
    const origRids = origBatch.map((r) => r.rid)
    const batchLastRid = origBatch[origBatch.length - 1]!.rid
    const placeholders = origRids.map(() => '?').join(',')
    const selectBatchSql =
      `SELECT t.rowid AS rid, t.turn_id AS tid, t.session_id AS session_id, t.speaker AS speaker,
              t.occurred_at_ms AS occurred_at_ms, t.source_trust AS source_trust,
              t.sensitivity AS sensitivity, b.body AS body
         FROM mem_turns t JOIN mem_bodies b ON b.body_ref = t.body_ref
        WHERE t.rowid IN (${placeholders})
          AND t.deleted_at_ms IS NULL AND t.origin = 'live'
          AND b.body IS NOT NULL AND b.body <> ''
        ORDER BY t.rowid ASC`

    let abortedOnConflict = false
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (isAborted()) {
        stop = 'cancelled'
        break
      }
      const baseSeq = readMemoryHeadSeq(ctx.db)
      const batch = ctx.db.prepare(selectBatchSql).all(...origRids) as typeof rows
      if (batch.length === 0) {
        cursor = batchLastRid
        setFactCursor(ctx, cursor)
        break
      }
      const promptTurns: ObserverTurn[] = batch.map((r, k) => ({
        index: k,
        speaker: r.speaker,
        text: r.body,
        occurredAtMs: r.occurred_at_ms,
      }))
      // 已登记 slot 喂给模型：跨批次的更正必须复用同一主题名，
      // 否则它自己造近义词（相机→主力相机），旧值漏退役。
      const existingSlots = (ctx.db.prepare(
        `SELECT DISTINCT slot FROM mem_facts
           WHERE scope = ? AND deleted_at_ms IS NULL AND retired_at_ms IS NULL
             AND slot IS NOT NULL AND slot <> '' LIMIT 200`,
      ).all(SCOPE) as Array<{ slot: string }>).map(r => r.slot)
      const parsed = await runObserver(opts.generator, promptTurns, existingSlots)

      const scope: WritebackScope = {
        sourceTurnIds: batch.map((r) => r.tid),
        slots: [
          ...parsed.facts.map((f) => f.slot).filter((s) => s !== ''),
          ...parsed.preferences.map((p) => p.domain).filter((s) => s !== ''),
        ],
        subjectPredicates: parsed.facts.map(
          (f) => `${f.subject.trim().toLowerCase()}|${f.predicate.trim().toLowerCase()}`,
        ),
      }
      const hitConflicts = detectWritebackConflicts(ctx.db, baseSeq, scope)
      if (hitConflicts.length > 0) {
        conflicts++
        if (attempt < maxRetries) {
          retries++
          continue
        }
        abortedOnConflict = true
        stop = 'conflict'
        break
      }

      skipped += parsed.skipped
      extracted += parsed.facts.length + parsed.preferences.length
      // 按来源 turn 的发生时刻（occurred_at_ms）查询当时的情绪效价，同批内相同时间戳缓存复用；
      // 若模型未给有效 sourceIndex，回退到本批最后一条带时间戳的 turn（无则为 undefined）。
      // 读失败按「没有情绪」处理——情绪库打不开不该让巩固整批失败。
      let fallbackBatchAtMs: number | undefined
      for (const r of batch) {
        if (typeof r.occurred_at_ms === 'number' && Number.isFinite(r.occurred_at_ms)) {
          fallbackBatchAtMs = r.occurred_at_ms
        }
      }
      const importanceCache = new Map<number | undefined, number>()
      const importanceForAt = (atMs: number | undefined): number => {
        const hit = importanceCache.get(atMs)
        if (hit !== undefined) return hit
        let valence: number | undefined
        try { valence = opts.emotionValence?.(atMs) } catch { valence = undefined }
        const imp = importanceFromValence(valence)
        importanceCache.set(atMs, imp)
        return imp
      }
      for (const f of parsed.facts) {
        if (hasProtectedSlotOwner(ctx.db, SCOPE, f.subject, f.slot)) continue
        const srcTurn = f.sourceIndex === null ? undefined : batch[f.sourceIndex]
        const turnAtMs = (typeof srcTurn?.occurred_at_ms === 'number' && Number.isFinite(srcTurn.occurred_at_ms))
          ? srcTurn.occurred_at_ms
          : fallbackBatchAtMs
        const baseImp = importanceForAt(turnAtMs)
        // M1：P0 核心目标/硬约束基准上浮至 0.62（仍钳制在 [0.1, 0.95]），使其可触达 lonelyFacts 门槛
        const factImportance = f.priority === 'P0' ? Math.min(0.95, Math.max(baseImp, 0.62)) : baseImp
        // ADR-15 单调防洗白：巩固事实的 source_trust 必须取来源 turn（若缺失 sourceIndex 则取整批）与 local 的最小值
        const derivedTrust = srcTurn !== undefined
          ? minSourceTrust([coerceSourceTrust(srcTurn.source_trust), 'local'])
          : minSourceTrust([...batch.map((r) => coerceSourceTrust(r.source_trust)), 'local'])
        const derivedSensitivity = srcTurn !== undefined
          ? (srcTurn.sensitivity === 'local-only' ? 'local-only' as const : 'standard' as const)
          : (batch.some((r) => r.sensitivity === 'local-only') ? 'local-only' as const : 'standard' as const)
        const validFromMs = f.validFromMs ?? turnAtMs
        const explicitCorrection = srcTurn !== undefined && looksLikeCorrection(srcTurn.body)
        const allowReplace = explicitCorrection || (f.mode === 'replace' && f.slot !== '' && !isAdditiveWorldSlot(f.slot))
        assertFact(ctx, {
          actor,
          subject: f.subject,
          predicate: f.predicate,
          object: f.object,
          slot: f.slot,
          importance: factImportance,
          confidence: f.confidence,
          provenance: 'inferred',
          confirmationBasis: 'model-inferred',
          origin: 'live',
          ...(derivedTrust === 'local' ? {} : { sourceTrust: derivedTrust }),
          ...(derivedSensitivity === 'local-only' ? { sensitivity: 'local-only' as const } : {}),
          ...(validFromMs === undefined ? {} : { validFromMs }),
          ...(f.validFromRaw === null ? {} : { validFromRaw: f.validFromRaw }),
          ...(f.validToMs === null ? {} : { validToMs: f.validToMs }),
          ...(f.validToRaw === null ? {} : { validToRaw: f.validToRaw }),
          ...(srcTurn === undefined ? {} : { sourceTurnIds: [srcTurn.tid] }),
          ...(allowReplace ? { supersedeSameSlot: true } : {}),
        })
      }
      // M1：统一 Observer 抽取的长期偏好顺手落库为 mem_facts，交由 PolicyMem 投影
      for (const p of parsed.preferences) {
        if (hasProtectedSlotOwner(ctx.db, SCOPE, '博士', p.domain)) continue
        const srcTurn = p.sourceIndex === null ? undefined : batch[p.sourceIndex]
        const turnAtMs = (typeof srcTurn?.occurred_at_ms === 'number' && Number.isFinite(srcTurn.occurred_at_ms))
          ? srcTurn.occurred_at_ms
          : fallbackBatchAtMs
        const derivedTrust = srcTurn !== undefined
          ? minSourceTrust([coerceSourceTrust(srcTurn.source_trust), 'local'])
          : minSourceTrust([...batch.map((r) => coerceSourceTrust(r.source_trust)), 'local'])
        const derivedSensitivity = srcTurn !== undefined
          ? (srcTurn.sensitivity === 'local-only' ? 'local-only' as const : 'standard' as const)
          : (batch.some((r) => r.sensitivity === 'local-only') ? 'local-only' as const : 'standard' as const)
        const prefObj = p.appliesWhen ? `${p.statement}（适用：${p.appliesWhen}）` : p.statement
        assertFact(ctx, {
          actor,
          subject: '博士',
          predicate: '偏好',
          object: prefObj,
          slot: p.domain,
          importance: importanceForAt(turnAtMs),
          confidence: p.confidence,
          provenance: 'inferred',
          confirmationBasis: 'model-inferred',
          origin: 'live',
          ...(derivedTrust === 'local' ? {} : { sourceTrust: derivedTrust }),
          ...(derivedSensitivity === 'local-only' ? { sensitivity: 'local-only' as const } : {}),
          ...(turnAtMs === undefined ? {} : { validFromMs: turnAtMs }),
          ...(srcTurn === undefined ? {} : { sourceTurnIds: [srcTurn.tid] }),
        })
      }
      // M2：统一 Observer 抽取的观察同步落入热层观察账本 mem_observations
      for (const obs of parsed.observations) {
        const srcTurn = obs.sourceIndex === null ? undefined : batch[obs.sourceIndex]
        const turnAtMs = (typeof srcTurn?.occurred_at_ms === 'number' && Number.isFinite(srcTurn.occurred_at_ms))
          ? srcTurn.occurred_at_ms
          : fallbackBatchAtMs
        const derivedTrust = srcTurn !== undefined
          ? minSourceTrust([coerceSourceTrust(srcTurn.source_trust), 'local'])
          : minSourceTrust([...batch.map((r) => coerceSourceTrust(r.source_trust)), 'local'])
        const derivedSensitivity = srcTurn !== undefined
          ? (srcTurn.sensitivity === 'local-only' ? 'local-only' as const : 'standard' as const)
          : (batch.some((r) => r.sensitivity === 'local-only') ? 'local-only' as const : 'standard' as const)
        const sourceTurnIds = srcTurn !== undefined ? [srcTurn.tid] : batch.map((r) => r.tid)
        const resolveBatchScope = (): PersonaScope => {
          if (opts.resolveSessionPersonaScope === undefined) return 'shared'
          if (srcTurn !== undefined && srcTurn.session_id !== '') {
            return opts.resolveSessionPersonaScope(srcTurn.session_id)
          }
          const scopes = new Set(
            batch
              .map((r) => r.session_id)
              .filter((sid) => sid !== '')
              .map((sid) => opts.resolveSessionPersonaScope!(sid)),
          )
          return scopes.size === 1 ? [...scopes][0]! : 'shared'
        }
        const personaScope: PersonaScope = resolveBatchScope()
        recordObservation(ctx, {
          entityKey: obs.entity,
          summary: obs.summary,
          priority: obs.priority,
          personaScope,
          eventDateMs: obs.eventDateMs ?? turnAtMs ?? null,
          eventDateRaw: obs.eventDateRaw,
          sourceTrust: derivedTrust,
          ...(derivedSensitivity === 'local-only' ? { sensitivity: 'local-only' as const } : {}),
          sourceTurnIds,
        })
      }
      turns += batch.length
      cursor = batchLastRid
      setFactCursor(ctx, cursor)
      break
    }

    if (stop === 'cancelled' || abortedOnConflict) break
  }

  return { turns, extracted, added: countFacts(ctx) - before, skipped, cursor, conflicts, retries, stop }
}


/**
 * 近期带更正标记的用户 turn（注入层的预留名额数据源，V1-06 F10）。
 *
 * 为什么不走 `search()`：更正句往往不含查询的关键词（「改喝拿铁」里没有「咖啡」），
 * BM25/FTS 在语义检索落地前召不回它；而「主人最近说要改」恰恰是最不能让模型
 * 错过的信号。这里按时间倒序取少量候选，用 `correction.ts` 的同一张词表过滤。
 *
 * 返回 MemoryHit 形状是为了直接进注入管线（sessionId 供同会话过滤）；
 * `recallPath` 标 `'correction'`，审计时能分清它是钉进去的还是检索出来的。
 */
export function recentCorrections(ctx: StoreInternalContext, opts: { sinceMs?: number; limit?: number; excludeSessionId?: string } = {}): MemoryHit[] {
  const sinceMs = opts.sinceMs ?? Date.now() - 30 * 86_400_000
  // `Math.max(1, NaN)` 仍是 NaN，会被原样带进 SQL 绑定层。同一缺陷模式
  // （`recentTurns` 已按规格回落）：非有限数落回默认值，0/负数的既有语义（→1）不动。
  const rawLimit = opts.limit ?? 5
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.floor(rawLimit)) : 5
  // 多取 10 倍给标记过滤留损耗——更正句是稀疏信号，窗口内绝大多数 turn 会被滤掉。
  const rows = ctx.db.prepare(
    `SELECT t.turn_id AS id, t.session_id AS sessionId,
            t.occurred_at_ms AS atMs, t.occurred_raw AS raw, t.sensitivity AS sensitivity, b.body AS body
       FROM mem_turns t JOIN mem_bodies b ON b.body_ref = t.body_ref
      WHERE t.scope = ? AND t.origin = 'live' AND t.deleted_at_ms IS NULL
        AND t.speaker = 'user' AND t.occurred_at_ms >= ?
        AND b.body IS NOT NULL AND b.body <> ''
      ORDER BY t.occurred_at_ms DESC LIMIT ?`,
  ).all(SCOPE, sinceMs, limit * 10) as Array<{
    id: string; sessionId: string; atMs: number | null; raw: string | null; sensitivity: string; body: string
  }>
  const out: MemoryHit[] = []
  for (const r of rows) {
    if (opts.excludeSessionId !== undefined && r.sessionId === opts.excludeSessionId) continue
    if (!looksLikeCorrection(r.body)) continue
    out.push({
      kind: 'turn', id: r.id, score: 0, origin: 'live',
      sessionId: r.sessionId, occurredAtMs: r.atMs,
      ...(r.raw === null ? {} : { occurredRaw: r.raw }),
      text: r.body, recallPath: 'correction',
      ...(r.sensitivity === 'local-only' ? { sensitivity: 'local-only' as const } : {}),
    })
    if (out.length >= limit) break
  }
  return out
}


/**
 * 阅读阶段（`reading.ts`，roadmap P1）的事实元数据二阶补查。
 *
 * 不挂 `MemoryHit`：`search()` 的投影面已横跨四张表，而 subject/slot/
 * sourceTurnIds 只有注入与召回这两个「组织上下文」的消费方才用。
 * IN 查询走主键，调用方按命中条数传参（注入 ≤ limit、召回 ≤ 20），代价可忽略。
 */
export function factMeta(ctx: StoreInternalContext, factIds: readonly string[]): Map<string, FactMeta> {
  const out = new Map<string, FactMeta>()
  if (factIds.length === 0) return out
  const rows = ctx.db.prepare(
    `SELECT fact_id, subject, predicate, slot, valid_from_ms, recorded_at_ms, source_turn_ids,
            confidence, applicable_when
       FROM mem_facts
      WHERE scope = ? AND fact_id IN (${factIds.map(() => '?').join(',')})`,
  ).all(SCOPE, ...factIds) as Array<{
    fact_id: string
    subject: string
    predicate: string
    slot: string | null
    valid_from_ms: number | null
    recorded_at_ms: number | null
    source_turn_ids: string | null
    confidence: number | null
    applicable_when: string | null
  }>
  for (const r of rows) {
    let sourceTurnIds: string[] = []
    if (r.source_turn_ids !== null) {
      try {
        const parsed = JSON.parse(r.source_turn_ids) as unknown
        if (Array.isArray(parsed)) sourceTurnIds = parsed.filter((x): x is string => typeof x === 'string')
      } catch { /* 投影损坏时按无来源处理，不阻断阅读阶段 */ }
    }
    out.set(r.fact_id, {
      subject: r.subject, predicate: r.predicate, slot: r.slot,
      validFromMs: r.valid_from_ms, recordedAtMs: r.recorded_at_ms, sourceTurnIds,
      confidence: r.confidence, applicableWhen: r.applicable_when,
    })
  }
  return out
}


/**
 * 按 `identity_key` 找在役事实（T1-a 会话卡去重）。
 *
 * `assertFact` 本身不做跨行去重：同一句话重复抽取会插两条事件。会话卡是
 * 周期性重跑的蒸馏产物，必须在写入前自己判重——否则每跑一次就多一份「偏好」，
 * 注入名额被自己复制品挤满。
 */
export function factIdByIdentity(ctx: StoreInternalContext, subject: string, predicate: string, object: string): string | undefined {
  const key = `${subject.trim().toLowerCase()}|${predicate.trim().toLowerCase()}|${sha256hex(object)}`
  const row = ctx.db.prepare(
    `SELECT fact_id FROM mem_facts
      WHERE scope = ? AND identity_key = ? AND deleted_at_ms IS NULL AND retired_at_ms IS NULL
      LIMIT 1`,
  ).get(SCOPE, key) as { fact_id: string } | undefined
  return row?.fact_id
}


/** 所有者纠正：新 fact 顶替旧值；旧行退役且记 superseded_by（可逆）。turn 只能删不能改。 */
export function correctFact(ctx: StoreInternalContext, input: { factId: string; object: string; actor?: ActorKind }): string {
  return executeCorrectFact(ctx.db, (e) => ctx.appendEvent(e), input)
}


/** 只读查询某条 (subject, predicate, object) 当前是否已有未删未退役的事实。 */
export function findActiveFact(
  ctx: StoreInternalContext,
  subject: string,
  predicate: string,
  object: string,
): { factId: string; pinned: boolean; proposedPin: boolean } | null {
  const bodySha = sha256hex(object)
  const identityKey = `${subject.trim().toLowerCase()}|${predicate.trim().toLowerCase()}|${bodySha}`
  const row = ctx.db.prepare(
    `SELECT fact_id, pinned, proposed_pin
       FROM mem_facts
      WHERE scope = ? AND identity_key = ? AND deleted_at_ms IS NULL AND retired_at_ms IS NULL
      LIMIT 1`,
  ).get(SCOPE, identityKey) as { fact_id: string; pinned: number; proposed_pin: number } | undefined
  if (row === undefined) return null
  return {
    factId: row.fact_id,
    pinned: row.pinned !== 0,
    proposedPin: row.proposed_pin !== 0,
  }
}
