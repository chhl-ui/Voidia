/**
 * MemoryStore 内部子模块共享上下文与事件链写入原语（供 store-* 内部模块共用，不对外暴露）。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { appendChained } from '../chain/index.ts'
import { applyMemoryEvent } from './fold.ts'
import type { ActorKind, MemoryEventKind } from './types.ts'

export const SCOPE = 'voidia'
export const DEFAULT_LIMIT = 20

export interface AppendMemoryEventInput {
  kind: MemoryEventKind
  actor: ActorKind
  recordedAtMs: number
  payload: Record<string, unknown>
  occurredAtMs?: number | null
  occurredRaw?: string | null
}

export interface StoreInternalContext {
  readonly db: DatabaseSync
  appendEvent(input: AppendMemoryEventInput): void
}

/** 追加一条事件并把投影、正文在同一事务内更新（调用方负责 BEGIN/COMMIT）。 */
export function appendMemoryEvent(db: DatabaseSync, input: AppendMemoryEventInput): void {
  const fields = {
    event_id: `evt-${randomUUID()}`,
    kind: input.kind,
    occurred_at_ms: input.occurredAtMs ?? null,
    occurred_raw: input.occurredRaw ?? null,
    recorded_at_ms: input.recordedAtMs,
    actor_kind: input.actor,
    scope: SCOPE,
    payload_json: JSON.stringify(input.payload),
  }
  const chained = appendChained(db, 'memory_events', fields, (f) => ({
    event_id: f.event_id as string,
    kind: f.kind as string,
    occurred_at_ms: f.occurred_at_ms as number | null,
    occurred_raw: f.occurred_raw as string | null,
    recorded_at_ms: f.recorded_at_ms as number,
    actor_kind: f.actor_kind as string,
    scope: f.scope as string,
    payload_json: f.payload_json as string,
    seq: f.seq as number,
    prev_hash: f.prev_hash as string,
    hash: f.hash as string,
  }))
  applyMemoryEvent(db, {
    seq: chained.seq,
    event_id: fields.event_id,
    kind: input.kind,
    occurred_at_ms: fields.occurred_at_ms,
    occurred_raw: fields.occurred_raw,
    recorded_at_ms: fields.recorded_at_ms,
    actor_kind: input.actor,
    scope: SCOPE,
    payload_json: fields.payload_json,
    prev_hash: chained.prev_hash,
    hash: chained.hash,
  })
}
