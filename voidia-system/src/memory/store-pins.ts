/**
 * MemoryStore 事实置顶生命周期：owner pin/unpin、propose pin 与只读列表查询。
 * 事务追加事件后由台账投影回读；由 store-facts.ts 继续重导出为原入口。
 */
import { SCOPE, type StoreInternalContext } from './store-context.ts'
import { coerceMemorySensitivity } from './sensitivity.ts'
import { coerceSourceTrust } from './trust.ts'
import type {
  ActorKind,
  ConfirmationBasis,
  PinnedFactView,
  Provenance,
} from './types.ts'

function assertFactEligible(ctx: StoreInternalContext, factId: string, requireNotRetired: boolean, op: string): void {
  const row = ctx.db.prepare(
    'SELECT deleted_at_ms, retired_at_ms FROM mem_facts WHERE fact_id = ?',
  ).get(factId) as { deleted_at_ms: number | null; retired_at_ms: number | null } | undefined
  if (row === undefined || row.deleted_at_ms !== null) {
    throw new Error(`${op}：${factId} 不存在或已删除`)
  }
  if (requireNotRetired && row.retired_at_ms !== null) {
    throw new Error(`${op}：${factId} 已退役`)
  }
}


function appendFactLifecycleTx(
  ctx: StoreInternalContext,
  kind: 'fact.pinned' | 'fact.unpinned' | 'fact.pin-proposed',
  actor: ActorKind,
  payload: Record<string, unknown>,
): void {
  const now = Date.now()
  ctx.db.exec('BEGIN IMMEDIATE')
  try {
    ctx.appendEvent({ kind, actor, recordedAtMs: now, payload })
    ctx.db.exec('COMMIT')
  } catch (e) {
    ctx.db.exec('ROLLBACK')
    throw e
  }
}


/** 仅 owner 可永久钉住一条未删未退役的事实（L3 遗忘豁免）。 */
export function pinFact(ctx: StoreInternalContext, input: { actor: ActorKind; factId: string; reason?: string }): void {
  if (input.actor !== 'owner') throw new Error('FORBIDDEN: only owner can pin facts')
  assertFactEligible(ctx, input.factId, true, 'pinFact')
  const reason = input.reason?.trim()
  appendFactLifecycleTx(ctx, 'fact.pinned', input.actor, {
    fact_id: input.factId,
    ...(reason !== undefined && reason !== '' ? { reason } : {}),
  })
}


/** 仅 owner 可解除钉住（目标需存在且未删除）。 */
export function unpinFact(ctx: StoreInternalContext, input: { actor: ActorKind; factId: string; reason?: string }): void {
  if (input.actor !== 'owner') throw new Error('FORBIDDEN: only owner can unpin facts')
  assertFactEligible(ctx, input.factId, false, 'unpinFact')
  const reason = input.reason?.trim()
  appendFactLifecycleTx(ctx, 'fact.unpinned', input.actor, {
    fact_id: input.factId,
    ...(reason !== undefined && reason !== '' ? { reason } : {}),
  })
}


/** 允许 model/system/owner 提议钉住：仅标记 proposed_pin，绝不越权置 pinned=1。 */
export function proposePinFact(ctx: StoreInternalContext, input: { actor: ActorKind; factId: string; reason: string }): void {
  const reason = input.reason.trim()
  if (reason === '') throw new Error('proposePinFact: reason must be non-empty')
  assertFactEligible(ctx, input.factId, true, 'proposePinFact')
  appendFactLifecycleTx(ctx, 'fact.pin-proposed', input.actor, {
    fact_id: input.factId,
    reason,
  })
}


function queryPinViews(ctx: StoreInternalContext, whereClause: string, limit?: number): PinnedFactView[] {
  const cap = typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 100
  const rows = ctx.db.prepare(
    `SELECT f.fact_id, f.subject, f.predicate, COALESCE(b.body, '') AS body,
            f.slot, f.provenance, f.confirmation_basis, f.pinned, f.proposed_pin,
            f.source_trust, f.sensitivity, f.recorded_at_ms
       FROM mem_facts f
       LEFT JOIN mem_bodies b ON b.body_ref = f.body_ref
      WHERE f.scope = ? AND f.origin = 'live' AND f.deleted_at_ms IS NULL
        AND f.retired_at_ms IS NULL AND ${whereClause}
      ORDER BY f.recorded_at_ms DESC, f.fact_id ASC
      LIMIT ?`,
  ).all(SCOPE, cap) as Array<{
    fact_id: string
    subject: string
    predicate: string
    body: string
    slot: string | null
    provenance: Provenance
    confirmation_basis: ConfirmationBasis
    pinned: number
    proposed_pin: number
    source_trust: string
    sensitivity: string
    recorded_at_ms: number
  }>
  return rows.map((r) => ({
    factId: r.fact_id,
    subject: r.subject,
    predicate: r.predicate,
    object: r.body,
    slot: r.slot,
    provenance: r.provenance,
    confirmationBasis: r.confirmation_basis,
    pinned: r.pinned !== 0,
    proposedPin: r.proposed_pin !== 0,
    sourceTrust: coerceSourceTrust(r.source_trust),
    sensitivity: coerceMemorySensitivity(r.sensitivity),
    recordedAtMs: r.recorded_at_ms,
  }))
}


export function listPinnedFacts(ctx: StoreInternalContext, opts: { limit?: number } = {}): PinnedFactView[] {
  return queryPinViews(ctx, 'f.pinned = 1', opts.limit)
}


export function listProposedPins(ctx: StoreInternalContext, opts: { limit?: number } = {}): PinnedFactView[] {
  return queryPinViews(ctx, 'f.proposed_pin = 1 AND f.pinned = 0', opts.limit)
}
