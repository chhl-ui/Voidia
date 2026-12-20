/**
 * MemoryStore 意图提醒（V1-14）读写与到期查询子模块。
 */
import { randomUUID } from 'node:crypto'
import { SCOPE, type StoreInternalContext } from './store-context.ts'
import { toIntentRow, validateFireAt, type RawIntentRow } from './store-helpers.ts'
import type { ActorKind, CreateIntentInput, IntentRow, IntentStatus } from './types.ts'


/** 向量覆盖情况——排查「为什么向量路没效果」时第一个要看的东西。 */
// ---- V1-14 前瞻记忆：意图 ----

/**
 * 建一条前瞻意图。时间校验是硬闸门（见 `validateFireAt`）——
 * 中文时间解析走「模型给绝对时刻 + 本地校验」（`docs/design-intent-memory-v1-14.md` 决策 1），
 * 模型的时间算术不可全信，越界一律拒绝而不是静默接受。
 */
export function createIntent(ctx: StoreInternalContext, input: CreateIntentInput): string {
  const now = Date.now()
  validateFireAt(input.fireAtMs, now)
  const conditionRaw = input.conditionRaw.trim()
  const action = input.action.trim()
  if (conditionRaw === '') throw new Error('intent: condition_raw 不能为空')
  if (action === '') throw new Error('intent: action 不能为空')
  const intentId = `int-${randomUUID()}`
  ctx.appendEvent({
    kind: 'intent.created',
    actor: input.actor,
    recordedAtMs: now,
    payload: {
      intent_id: intentId,
      condition_raw: conditionRaw,
      action,
      fire_at_ms: input.fireAtMs,
      created_at_ms: now,
      source_turn_id: input.sourceTurnId ?? null,
    },
  })
  return intentId
}


export function getIntent(ctx: StoreInternalContext, intentId: string): IntentRow | undefined {
  const row = ctx.db.prepare(
    `SELECT intent_id, condition_raw, action, fire_at_ms, status, created_at_ms,
            fired_at_ms, cancelled_at_ms, source_turn_id, session_id
       FROM mem_intents WHERE intent_id = ?`,
  ).get(intentId) as unknown as RawIntentRow | undefined
  return row === undefined ? undefined : toIntentRow(row)
}


/**
 * 取消未触发的意图。
 *
 * 终态纪律：已 fired 的拒绝（状态不可倒退）；已 cancelled 的**幂等无操作**，
 * 且不改写首次记录的 `cancelled_at_ms`——重复取消不该让历史时刻漂移。
 */
export function cancelIntent(ctx: StoreInternalContext, input: { actor: ActorKind; intentId: string }): void {
  const row = getIntent(ctx, input.intentId)
  if (row === undefined) throw new Error(`intent: 不存在 ${input.intentId}`)
  if (row.status === 'fired') throw new Error('intent: 已触发的意图不能取消（状态不可倒退）')
  if (row.status === 'cancelled') return
  ctx.appendEvent({
    kind: 'intent.cancelled',
    actor: input.actor,
    recordedAtMs: Date.now(),
    payload: { intent_id: input.intentId, cancelled_at_ms: Date.now() },
  })
}


/**
 * 记一次**投递**。`firedAtMs` 是实际触发时刻，可能与计划时刻差很远
 * （方案 B：进程不在时下次启动补发）。非 pending 状态视为无操作——补触发可能重放。
 *
 * `sessionId` 是这条提醒被念给的那个会话。留痕只能由「真的进了本轮的 messages」
 * 触发（`intent-trigger.ts` 的 `markDelivered`），所以这个参数不是装饰：
 * 没有它，事后无法回答「这条提醒到底有没有说出口、说给了谁」。
 */
export function markFired(ctx: StoreInternalContext, input: { actor: ActorKind; intentId: string; firedAtMs: number; sessionId?: string }): void {
  const row = getIntent(ctx, input.intentId)
  if (row === undefined) throw new Error(`intent: 不存在 ${input.intentId}`)
  if (row.status !== 'pending') return
  ctx.appendEvent({
    kind: 'intent.fired',
    actor: input.actor,
    recordedAtMs: Date.now(),
    payload: {
      intent_id: input.intentId,
      fired_at_ms: input.firedAtMs,
      session_id: input.sessionId ?? null,
    },
  })
}


export function listIntents(ctx: StoreInternalContext, opts: { status?: IntentStatus } = {}): IntentRow[] {
  const base = `SELECT intent_id, condition_raw, action, fire_at_ms, status, created_at_ms,
                       fired_at_ms, cancelled_at_ms, source_turn_id, session_id
                  FROM mem_intents`
  const rows = (opts.status === undefined
    ? ctx.db.prepare(`${base} ORDER BY created_at_ms DESC`).all()
    : ctx.db.prepare(`${base} WHERE status = ? ORDER BY created_at_ms DESC`).all(opts.status)) as unknown as RawIntentRow[]
  return rows.map(toIntentRow)
}


/**
 * 已到点、仍 pending 的意图，按计划时刻升序。
 * W3 的调度器在启动时用它做补触发，运行中用同一个查询判断是否到点。
 */
export function dueIntents(ctx: StoreInternalContext, nowMs: number): IntentRow[] {
  const rows = ctx.db.prepare(
    `SELECT intent_id, condition_raw, action, fire_at_ms, status, created_at_ms,
            fired_at_ms, cancelled_at_ms, source_turn_id, session_id
       FROM mem_intents
      WHERE status = 'pending' AND fire_at_ms <= ?
      ORDER BY fire_at_ms ASC`,
  ).all(nowMs) as unknown as RawIntentRow[]
  return rows.map(toIntentRow)
}
