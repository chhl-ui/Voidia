/**
 * 跨领域问题结构方法论与多态演进资产图谱（ADR-19 / ADR-20 / P3-b）：
 *
 * - **向上抽象 + 向下结晶**：统一承接去领域化的 `methodology`（问题结构方法论）、
 *   `antipattern`（反例图谱），以及特化的 `skill`、`worker-blueprint`、`cordis-plugin`。
 * - **软硬分级准入（ADR-20）**：
 *   - 软资产（`tier = 'soft'`）：通过 Shadow Replay + 未知 Holdout 双门禁后可进入 `canary`
 *     灰度观察并可一键 `rollback`；
 *   - 硬资产（`tier = 'hard'`，例如 `cordis-plugin`）：必须附带合法 `CapabilityManifest`
 *     与沙箱测试回执，禁止 `promoteToCanary`，仅允许 `{ kind: 'owner' }` 调用
 *     `approveAndActivate` 批准生效，并同步追加 `asset.hard-approved` 进 `AuditLog`。
 * - **只追加哈希链 + 可重建投影**：独立 `meta-assets.sqlite`，使用 `chain` 原语保证篡改可检。
 */
import { randomUUID } from 'node:crypto'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { AuditLog } from '../audit/index.ts'
import { appendChained, canonicalJson, verifyChainRows, type ChainVerifyResult } from '../chain/index.ts'
import { raise } from '../ledger/errors.ts'

import {
  SCHEMA,
  VALID_KINDS,
  applyMetaAssetEvent,
  ensureSimColumns,
  isGateReceiptPassing,
  nonEmpty,
  normalizeTokenList,
  stringList,
  validateManifest,
  withReceipt,
  type MetaAssetDbRow,
  type MetaAssetEventKind,
  type MetaAssetEventRow,
} from './meta-graph-store.ts'
import type {
  AssetActor,
  AssetKind,
  AssetPhase,
  AssetTier,
  CapabilityManifest,
  EvolutionGateReceipt,
  MetaAssetProposal,
  MetaAssetRef,
  MetaAssetSnapshot,
  ProblemAttempt,
  ProblemAttemptLedger,
  ProblemAttemptTerminal,
  StructuralSearchHit,
  StructuralSearchOptions,
} from './meta-graph-types.ts'

export type {
  AssetActor,
  AssetKind,
  AssetPhase,
  AssetTier,
  CapabilityManifest,
  EvolutionGateReceipt,
  MetaAssetProposal,
  MetaAssetRef,
  MetaAssetSnapshot,
  ParetoMetricsSummary,
  ProblemAttempt,
  ProblemAttemptLedger,
  ProblemAttemptTerminal,
  StructuralSearchHit,
  StructuralSearchOptions,
} from './meta-graph-types.ts'

/** 哨兵自动回滚的固定常量 actor（只经 `rollbackCanaryBySentinel` 使用）。 */
export const SENTINEL_ACTOR = { kind: 'system', component: 'sentinel' } as const

const PROBLEM_KEY_MAX = 64

/** 根因归类键规范化：小写、空白/下划线转连字符，仅保留 `[a-z0-9:-]`，≤64；非法返回 undefined。 */
export function normalizeProblemKey(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const s = raw.trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/-+/g, '-')
  if (s === '' || !/^[a-z0-9:-]+$/.test(s)) return undefined
  const cut = s.slice(0, PROBLEM_KEY_MAX).replace(/^[-:]+|[-:]+$/g, '')
  return cut === '' ? undefined : cut
}

/** 从 `sourceRefs` 中提取合法的 `refines:<assetId>` 演进谱系引用（去重）。 */
export function extractRefinedAssetIds(sourceRefs: readonly string[]): string[] {
  const out = new Set<string>()
  for (const raw of sourceRefs) {
    if (typeof raw !== 'string' || !raw.startsWith('refines:')) continue
    const id = raw.slice('refines:'.length).trim()
    if (id !== '') out.add(id)
  }
  return [...out]
}

export class MetaAssetGraph {
  private readonly db: DatabaseSync
  private readonly auditLog?: AuditLog

  private constructor(db: DatabaseSync, auditLog?: AuditLog) {
    this.db = db
    this.auditLog = auditLog
  }

  static open(dbPath: string, opts: { auditLog?: AuditLog } = {}): MetaAssetGraph {
    if (typeof dbPath !== 'string' || dbPath === '') {
      raise('INVALID_INPUT', `meta-assets dbPath must be non-empty string`)
    }
    const db = new DatabaseSync(dbPath)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec(SCHEMA)
    ensureSimColumns(db)
    return new MetaAssetGraph(db, opts.auditLog)
  }

  close(): void {
    try {
      this.db.close()
    } catch { /* 已关闭则忽略 */ }
  }

  propose(actor: AssetActor, input: MetaAssetProposal): MetaAssetSnapshot {
    this.requireActor(actor, 'propose')
    const kind = nonEmpty(input?.kind, 'kind')
    if (!VALID_KINDS.has(kind)) raise('INVALID_INPUT', `unknown asset kind: ${kind}`)
    const requestedTier = input?.tier
    if (requestedTier !== undefined && requestedTier !== 'soft' && requestedTier !== 'hard') {
      raise('INVALID_INPUT', `unknown tier: ${String(requestedTier)}`)
    }
    if (kind === 'cordis-plugin' && requestedTier === 'soft') {
      raise('INVALID_INPUT', 'cordis-plugin cannot be marked as soft tier')
    }
    const tier: AssetTier = kind === 'cordis-plugin' ? 'hard' : (requestedTier ?? 'soft')
    const manifest = input.manifest !== undefined ? validateManifest(input.manifest) : undefined
    if (tier === 'hard' && manifest === undefined) {
      raise('INVALID_INPUT', 'hard-tier asset requires CapabilityManifest')
    }

    const title = nonEmpty(input?.title, 'title')
    const summary = nonEmpty(input?.summary, 'summary')
    const structuralTags = normalizeTokenList(input?.structuralTags, 'structuralTags', true)
    const sourceDomains = normalizeTokenList(input?.sourceDomains, 'sourceDomains', true)
    const steps = stringList(input?.steps, 'steps', true)
    const antipatterns = stringList(input?.antipatterns, 'antipatterns', false)
    const sourceRefs = stringList(input?.sourceRefs, 'sourceRefs', false)
    const canaryWindowRuns = typeof input.canaryWindowRuns === 'number' && Number.isInteger(input.canaryWindowRuns) && input.canaryWindowRuns >= 1
      ? input.canaryWindowRuns
      : 3

    // SIM 投影字段（全部可选；缺省时 payload 与旧版字节一致）
    let problemKey: string | undefined
    if (input.problemKey !== undefined) {
      problemKey = normalizeProblemKey(input.problemKey)
      if (problemKey === undefined) raise('INVALID_INPUT', `invalid problemKey: ${String(input.problemKey)}`)
    }
    const rationale = typeof input.rationale === 'string' && input.rationale.trim() !== ''
      ? input.rationale.trim().slice(0, 400)
      : undefined
    const predictedTaskIds = input.predictedTaskIds === undefined
      ? undefined
      : [...new Set(stringList(input.predictedTaskIds, 'predictedTaskIds', false).map((s) => s.slice(0, 128)))].slice(0, 20)
    const proposerModel = typeof input.proposerModel === 'string' && input.proposerModel.trim() !== ''
      ? input.proposerModel.trim().slice(0, 120)
      : undefined

    const id = `ast-${randomUUID()}`
    return this.tx(() => {
      this.append(id, 1, 'asset.proposed', actor, {
        kind,
        tier,
        title,
        summary,
        structuralTags,
        sourceDomains,
        steps,
        antipatterns,
        canaryWindowRuns,
        ...(manifest === undefined ? {} : { manifest }),
        sourceRefs,
        ...(problemKey === undefined ? {} : { problemKey }),
        ...(rationale === undefined ? {} : { rationale }),
        ...(predictedTaskIds === undefined || predictedTaskIds.length === 0 ? {} : { predictedTaskIds }),
        ...(proposerModel === undefined ? {} : { proposerModel }),
      })
      return this.requireSnapshot(id)
    })
  }

  recordGateReceipt(actor: AssetActor, ref: MetaAssetRef, receipt: EvolutionGateReceipt): MetaAssetSnapshot {
    this.requireActor(actor, 'recordGateReceipt')
    if (receipt === null || typeof receipt !== 'object') {
      raise('INVALID_INPUT', 'receipt must be an object')
    }
    nonEmpty(receipt.basis, 'receipt.basis')
    return this.tx(() => {
      const cur = this.mustAsset(ref)
      if (cur.phase === 'rejected' || cur.phase === 'retired') {
        raise('INVALID_TRANSITION', `asset ${cur.id} is '${cur.phase}'`)
      }
      this.append(cur.id, cur.revision + 1, 'asset.gate-recorded', actor, { receipt })
      return this.requireSnapshot(cur.id)
    })
  }

  promoteToCanary(actor: AssetActor, ref: MetaAssetRef): MetaAssetSnapshot {
    this.requireActor(actor, 'promoteToCanary')
    return this.tx(() => {
      const cur = this.mustAsset(ref)
      if (cur.tier === 'hard') {
        raise('FORBIDDEN', `hard asset ${cur.id} cannot enter canary automatically; owner approval required`)
      }
      if (cur.phase !== 'candidate') {
        raise('INVALID_TRANSITION', `asset ${cur.id} is '${cur.phase}', not candidate`)
      }
      if (!isGateReceiptPassing(cur.gateReceipt)) {
        raise('INVALID_TRANSITION', `asset ${cur.id} has not passed Shadow Replay + Holdout gate`)
      }
      this.append(cur.id, cur.revision + 1, 'asset.canary-promoted', actor, {})
      return this.requireSnapshot(cur.id)
    })
  }

  approveAndActivate(
    actor: AssetActor,
    ref: MetaAssetRef,
    opts: { auditLog?: AuditLog; basis?: string } = {},
  ): MetaAssetSnapshot {
    this.requireActor(actor, 'approveAndActivate')
    const curSnapshot = this.mustAsset(ref)
    if (curSnapshot.tier === 'hard') {
      if (actor.kind !== 'owner') {
        raise('FORBIDDEN', `hard asset ${curSnapshot.id} requires owner approval`)
      }
      if (curSnapshot.manifest === undefined || curSnapshot.manifest.sandboxTested !== true) {
        raise('INVALID_TRANSITION', `hard asset ${curSnapshot.id} must have sandboxTested=true manifest`)
      }
      if (!isGateReceiptPassing(curSnapshot.gateReceipt)) {
        raise('INVALID_TRANSITION', `hard asset ${curSnapshot.id} has not passed Shadow Replay + Holdout gate`)
      }
    } else {
      if (curSnapshot.phase !== 'canary' && curSnapshot.phase !== 'candidate') {
        raise('INVALID_TRANSITION', `soft asset ${curSnapshot.id} is '${curSnapshot.phase}', expected candidate or canary`)
      }
      if (!isGateReceiptPassing(curSnapshot.gateReceipt)) {
        raise('INVALID_TRANSITION', `soft asset ${curSnapshot.id} has not passed Shadow Replay + Holdout gate`)
      }
    }

    const updated = this.tx(() => {
      const cur = this.mustAsset(ref)
      this.append(cur.id, cur.revision + 1, 'asset.activated', actor, {
        basis: opts.basis ?? cur.gateReceipt?.basis ?? 'gate-passed',
      })
      return this.requireSnapshot(cur.id)
    })

    if (updated.tier === 'hard') {
      const log = opts.auditLog ?? this.auditLog
      log?.append({ kind: 'owner' }, {
        kind: 'asset.hard-approved',
        assetId: updated.id,
        codeSha256: updated.manifest!.codeSha256,
        capabilities: [...updated.manifest!.capabilities],
        basis: opts.basis ?? updated.gateReceipt?.basis ?? 'owner-approved',
      })
    }
    return updated
  }

  recordOutcome(actor: AssetActor, assetId: string, success: boolean): MetaAssetSnapshot {
    this.requireActor(actor, 'recordOutcome')
    return this.tx(() => {
      const cur = this.get(assetId)
      if (cur === undefined) raise('NOT_FOUND', `asset ${assetId} not found`)
      this.append(cur.id, cur.revision + 1, 'asset.outcome-recorded', actor, { success: Boolean(success) })
      return this.requireSnapshot(cur.id)
    })
  }

  markObserving(actor: AssetActor, ref: MetaAssetRef, reason: string): MetaAssetSnapshot {
    this.requireActor(actor, 'markObserving')
    const why = nonEmpty(reason, 'reason')
    return this.tx(() => {
      const cur = this.mustAsset(ref)
      if (cur.phase !== 'active' && cur.phase !== 'canary') {
        raise('INVALID_TRANSITION', `asset ${cur.id} is '${cur.phase}', cannot mark observing`)
      }
      this.append(cur.id, cur.revision + 1, 'asset.observing', actor, { reason: why })
      return this.requireSnapshot(cur.id)
    })
  }

  /**
   * 哨兵自动回滚：只允许软资产且处于 canary；硬资产 / active / 其他相位一律拒绝。
   * actor 固定为 `SENTINEL_ACTOR`，写 `asset.rolled-back` 事件，并向审计链追加
   * `asset.canary-rolled-back`。`approveAndActivate` 的 owner 约束不受影响。
   */
  rollbackCanaryBySentinel(
    ref: MetaAssetRef,
    reason: string,
    opts: { auditLog?: AuditLog; alertId?: string; metric?: string } = {},
  ): MetaAssetSnapshot {
    const why = nonEmpty(reason, 'reason')
    const updated = this.tx(() => {
      const cur = this.mustAsset(ref)
      if (cur.tier !== 'soft') {
        raise('FORBIDDEN', `sentinel cannot roll back hard asset ${cur.id}`)
      }
      if (cur.phase !== 'canary') {
        raise('INVALID_TRANSITION', `asset ${cur.id} is '${cur.phase}', sentinel only rolls back canary`)
      }
      this.append(cur.id, cur.revision + 1, 'asset.rolled-back', SENTINEL_ACTOR, withReceipt(cur, { reason: why }))
      return this.requireSnapshot(cur.id)
    })
    const log = opts.auditLog ?? this.auditLog
    try {
      log?.append(SENTINEL_ACTOR, {
        kind: 'asset.canary-rolled-back',
        assetId: updated.id,
        alertId: opts.alertId ?? 'sentinel',
        metric: opts.metric ?? 'unknown',
        reason: why,
      })
    } catch { /* 审计写失败不撤销已落链的回滚 */ }
    return updated
  }

  rollback(actor: AssetActor, ref: MetaAssetRef, reason: string): MetaAssetSnapshot {
    this.requireActor(actor, 'rollback')
    const why = nonEmpty(reason, 'reason')
    return this.tx(() => {
      const cur = this.mustAsset(ref)
      if (cur.phase !== 'canary' && cur.phase !== 'active' && cur.phase !== 'observing') {
        raise('INVALID_TRANSITION', `asset ${cur.id} is '${cur.phase}', cannot rollback`)
      }
      this.append(cur.id, cur.revision + 1, 'asset.rolled-back', actor, withReceipt(cur, { reason: why }))
      return this.requireSnapshot(cur.id)
    })
  }

  retire(actor: AssetActor, ref: MetaAssetRef, reason: string): MetaAssetSnapshot {
    this.requireActor(actor, 'retire')
    const why = nonEmpty(reason, 'reason')
    return this.tx(() => {
      const cur = this.mustAsset(ref)
      if (cur.phase === 'retired' || cur.phase === 'rejected') {
        raise('INVALID_TRANSITION', `asset ${cur.id} is already '${cur.phase}'`)
      }
      this.append(cur.id, cur.revision + 1, 'asset.retired', actor, withReceipt(cur, { reason: why }))
      return this.requireSnapshot(cur.id)
    })
  }

  reject(actor: AssetActor, ref: MetaAssetRef, reason: string): MetaAssetSnapshot {
    this.requireActor(actor, 'reject')
    const why = nonEmpty(reason, 'reason')
    return this.tx(() => {
      const cur = this.mustAsset(ref)
      if (cur.phase !== 'candidate') {
        raise('INVALID_TRANSITION', `asset ${cur.id} is '${cur.phase}', not candidate`)
      }
      this.append(cur.id, cur.revision + 1, 'asset.rejected', actor, withReceipt(cur, { reason: why }))
      return this.requireSnapshot(cur.id)
    })
  }

  restore(actor: AssetActor, ref: MetaAssetRef, reason: string): MetaAssetSnapshot {
    this.requireActor(actor, 'restore')
    const why = nonEmpty(reason, 'reason')
    return this.tx(() => {
      const cur = this.mustAsset(ref)
      if (cur.phase !== 'retired') {
        raise('INVALID_TRANSITION', `asset ${cur.id} is '${cur.phase}', not retired`)
      }
      if (cur.tier === 'hard' && actor.kind !== 'owner') {
        raise('FORBIDDEN', `hard asset ${cur.id} restore requires owner`)
      }
      this.append(cur.id, cur.revision + 1, 'asset.restored', actor, { reason: why })
      return this.requireSnapshot(cur.id)
    })
  }

  get(assetId: string): MetaAssetSnapshot | undefined {
    const row = this.db.prepare('SELECT * FROM meta_assets WHERE asset_id = ?').get(assetId) as MetaAssetDbRow | undefined
    return row === undefined ? undefined : this.toSnapshot(row)
  }

  list(filter: { phase?: AssetPhase; kind?: AssetKind } = {}): MetaAssetSnapshot[] {
    const clauses: string[] = []
    const params: SQLInputValue[] = []
    if (filter.phase !== undefined) {
      clauses.push('phase = ?')
      params.push(filter.phase)
    }
    if (filter.kind !== undefined) {
      clauses.push('kind = ?')
      params.push(filter.kind)
    }
    const where = clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`
    const rows = this.db.prepare(
      `SELECT * FROM meta_assets ${where} ORDER BY created_at_ms ASC`,
    ).all(...params) as unknown as MetaAssetDbRow[]
    return rows.map((r) => this.toSnapshot(r))
  }

  /**
   * 按去领域化问题结构标签检索（支持排除来源域验证跨领域迁移）；
   * 传入 `opts.queryText` 时自动启用轻量词法桥接（ASCII 词元 + CJK 2-gram），
   * 不传时 100% 沿用精确结构标签 Jaccard。
   */
  searchByStructure(queryTags: readonly string[], opts: StructuralSearchOptions = {}): StructuralSearchHit[] {
    const qSet = new Set(queryTags.map((t) => t.trim().toLowerCase()).filter((t) => t !== ''))
    const rawQueryText = opts.queryText?.trim() ?? ''
    const qLex = rawQueryText === '' ? undefined : extractLexicalTerms(rawQueryText)
    if (qSet.size === 0 && (qLex === undefined || qLex.size < 2)) return []
    const excluded = new Set((opts.excludeDomains ?? []).map((d) => d.trim().toLowerCase()).filter((d) => d !== ''))
    const allowedPhases = new Set<AssetPhase>(opts.phases ?? ['active', 'canary', 'observing'])
    const allowedKinds = opts.kinds === undefined ? undefined : new Set<AssetKind>(opts.kinds)
    const limit = Math.max(1, opts.limit ?? 10)

    const hits: StructuralSearchHit[] = []
    for (const asset of this.list()) {
      if (!allowedPhases.has(asset.phase)) continue
      if (allowedKinds !== undefined && !allowedKinds.has(asset.kind)) continue
      if (excluded.size > 0 && asset.sourceDomains.some((d) => excluded.has(d))) continue

      const aSet = new Set(asset.structuralTags)
      let inter = 0
      for (const t of qSet) {
        if (aSet.has(t)) inter += 1
      }
      const union = qSet.size + aSet.size - inter
      const tagJaccard = inter === 0 || union === 0 ? 0 : inter / union

      let similarity = tagJaccard
      if (qLex !== undefined && qLex.size >= 2) {
        const aLex = extractLexicalTerms(`${asset.title} ${asset.summary} ${asset.structuralTags.join(' ')}`)
        let lexInter = 0
        for (const term of qLex) {
          if (aLex.has(term)) lexInter += 1
        }
        const lexSim = lexInter === 0 || aLex.size === 0 ? 0 : (2 * lexInter) / (qLex.size + aLex.size)
        if (inter > 0) {
          similarity = Math.min(1, Math.max(tagJaccard, 0.65 * tagJaccard + 0.35 * lexSim))
        } else if (lexInter >= 2 && lexSim >= 0.08) {
          similarity = 0.65 * lexSim
        } else {
          continue
        }
      } else if (inter === 0) {
        continue
      }

      const total = asset.successUses + asset.failureUses
      const successRate = total === 0 ? 0.5 : asset.successUses / total
      const score = similarity * (0.7 + 0.3 * successRate)
      hits.push({ asset, similarity, successRate, score })
    }

    hits.sort((a, b) => b.score - a.score || b.asset.updatedAtMs - a.asset.updatedAtMs)

    // 演进谱系抑制：若结果中已包含 active 的新版 v2（或得分不低于旧版的 canary v2），
    // 则自动抑制其 `refines:<v1>` 指向的旧版，避免新旧版本同框冲突。
    const scoreById = new Map(hits.map((h) => [h.asset.id, h.score]))
    const suppressed = new Set<string>()
    for (const h of hits) {
      if (h.asset.phase !== 'active' && h.asset.phase !== 'canary') continue
      for (const oldId of extractRefinedAssetIds(h.asset.sourceRefs)) {
        if (oldId === h.asset.id) continue
        if (h.asset.phase === 'active') {
          suppressed.add(oldId)
        } else {
          const oldScore = scoreById.get(oldId)
          if (oldScore !== undefined && h.score >= oldScore) suppressed.add(oldId)
        }
      }
    }
    const filtered = suppressed.size === 0 ? hits : hits.filter((h) => !suppressed.has(h.asset.id))
    return filtered.slice(0, limit)
  }

  /**
   * SIM 投影：按 problemKey 聚合完整尝试账本（含 rejected / retired 资产、全部 gate 回执历史、
   * 拒绝/回滚时的完整回执与模型来源），供反思器与 Critique 读取。按最近活动倒序。
   */
  listAttemptLedgers(opts: { problemKeys?: readonly string[]; limit?: number } = {}): ProblemAttemptLedger[] {
    let keys: string[] | undefined
    if (opts.problemKeys !== undefined) {
      keys = [...new Set(opts.problemKeys.map(normalizeProblemKey).filter((k): k is string => k !== undefined))]
      if (keys.length === 0) return []
    }
    const where = keys === undefined
      ? 'WHERE problem_key IS NOT NULL'
      : `WHERE problem_key IN (${keys.map(() => '?').join(',')})`
    const rows = this.db.prepare(
      `SELECT * FROM meta_assets ${where} ORDER BY created_at_ms ASC, asset_id ASC`,
    ).all(...(keys ?? [])) as unknown as MetaAssetDbRow[]
    const evStmt = this.db.prepare(
      'SELECT kind, payload_json, ts FROM meta_asset_events WHERE asset_id = ? ORDER BY seq ASC',
    )
    const byKey = new Map<string, ProblemAttemptLedger>()
    for (const row of rows) {
      const snap = this.toSnapshot(row)
      const key = snap.problemKey!
      const gateReceipts: EvolutionGateReceipt[] = []
      let terminal: ProblemAttemptTerminal | undefined
      let lastTs = snap.updatedAtMs
      for (const ev of evStmt.all(snap.id) as unknown as { kind: string; payload_json: string; ts: number }[]) {
        lastTs = Math.max(lastTs, ev.ts)
        const p = JSON.parse(ev.payload_json) as { receipt?: EvolutionGateReceipt; reason?: string }
        if (ev.kind === 'asset.gate-recorded' && p.receipt !== undefined) {
          gateReceipts.push(p.receipt)
        } else if (ev.kind === 'asset.rejected' || ev.kind === 'asset.rolled-back' || ev.kind === 'asset.retired') {
          terminal = {
            kind: ev.kind.slice('asset.'.length) as ProblemAttemptTerminal['kind'],
            reason: String(p.reason ?? ''),
            atMs: ev.ts,
            ...(p.receipt === undefined ? {} : { receipt: p.receipt }),
          }
        } else if (ev.kind === 'asset.restored') {
          terminal = undefined
        }
      }
      const latest = gateReceipts[gateReceipts.length - 1]
      const failed = terminal?.kind === 'rejected'
        || terminal?.kind === 'rolled-back'
        || (latest !== undefined && !isGateReceiptPassing(latest))
      const attempt: ProblemAttempt = {
        assetId: snap.id,
        title: snap.title,
        kind: snap.kind,
        phase: snap.phase,
        ...(snap.proposerModel === undefined ? {} : { proposerModel: snap.proposerModel }),
        ...(snap.rationale === undefined ? {} : { rationale: snap.rationale }),
        predictedTaskIds: snap.predictedTaskIds ?? [],
        proposedAtMs: snap.createdAtMs,
        gateReceipts,
        ...(terminal === undefined ? {} : { terminal }),
        failed,
        successUses: snap.successUses,
        failureUses: snap.failureUses,
      }
      const cur = byKey.get(key) ?? { problemKey: key, attempts: [], failedAttempts: 0, models: [], lastActivityMs: 0 }
      cur.attempts.push(attempt)
      if (failed) cur.failedAttempts += 1
      if (attempt.proposerModel !== undefined && !cur.models.includes(attempt.proposerModel)) {
        cur.models.push(attempt.proposerModel)
      }
      cur.lastActivityMs = Math.max(cur.lastActivityMs, lastTs)
      byKey.set(key, cur)
    }
    const limit = Math.max(1, opts.limit ?? 20)
    return [...byKey.values()]
      .sort((a, b) => b.lastActivityMs - a.lastActivityMs || a.problemKey.localeCompare(b.problemKey))
      .slice(0, limit)
  }

  verifyChain(): ChainVerifyResult {
    const rows = this.db.prepare('SELECT * FROM meta_asset_events ORDER BY seq ASC').all() as unknown as MetaAssetEventRow[]
    return verifyChainRows(rows, (r) => ({
      seq: r.seq,
      asset_id: r.asset_id,
      revision: r.revision,
      kind: r.kind,
      actor_json: r.actor_json,
      payload_json: r.payload_json,
      ts: r.ts,
    }))
  }

  rebuildProjections(): number {
    const check = this.verifyChain()
    if (!check.ok) {
      raise('CHAIN_BROKEN', `meta_asset_events chain broken at seq ${String(check.brokenAtSeq)}`)
    }
    const rows = this.db.prepare('SELECT * FROM meta_asset_events ORDER BY seq ASC').all() as unknown as MetaAssetEventRow[]
    return this.tx(() => {
      this.db.exec('DELETE FROM meta_assets')
      for (const row of rows) {
        applyMetaAssetEvent(this.db, {
          asset_id: row.asset_id,
          revision: row.revision,
          kind: row.kind,
          actor: JSON.parse(row.actor_json) as AssetActor,
          payload: JSON.parse(row.payload_json),
          ts: row.ts,
        })
      }
      return rows.length
    })
  }

  private requireActor(actor: AssetActor, op: string): void {
    if (actor?.kind !== 'owner' && actor?.kind !== 'model') {
      raise('FORBIDDEN', `only owner or model may ${op} meta asset`)
    }
  }

  private mustAsset(ref: MetaAssetRef): MetaAssetSnapshot {
    const cur = ref?.id === undefined ? undefined : this.get(ref.id)
    if (cur === undefined) raise('NOT_FOUND', `asset ${String(ref?.id)} not found`)
    if (cur.revision !== ref.revision) {
      raise('STALE_REVISION', `asset ${cur.id} is at revision ${cur.revision}, got ${String(ref.revision)}`)
    }
    return cur
  }

  private requireSnapshot(id: string): MetaAssetSnapshot {
    const cur = this.get(id)
    if (cur === undefined) raise('NOT_FOUND', `asset ${id} vanished after write`)
    return cur
  }

  private append(
    assetId: string,
    revision: number,
    kind: MetaAssetEventKind,
    actor: AssetActor,
    payload: unknown,
  ): void {
    const ts = Date.now()
    appendChained(this.db, 'meta_asset_events', {
      asset_id: assetId,
      revision,
      kind,
      actor_json: canonicalJson(actor),
      payload_json: canonicalJson(payload),
      ts,
    }, (f) => f as Record<string, SQLInputValue>)
    applyMetaAssetEvent(this.db, { asset_id: assetId, revision, kind, actor, payload, ts })
  }

  private toSnapshot(row: MetaAssetDbRow): MetaAssetSnapshot {
    const sim = row.sim_json === null || row.sim_json === undefined
      ? {}
      : JSON.parse(row.sim_json) as { rationale?: string; predictedTaskIds?: string[]; proposerModel?: string }
    return {
      id: row.asset_id,
      revision: row.revision,
      kind: row.kind as AssetKind,
      tier: row.tier as AssetTier,
      phase: row.phase as AssetPhase,
      title: row.title,
      summary: row.summary,
      structuralTags: JSON.parse(row.structural_tags_json) as string[],
      sourceDomains: JSON.parse(row.source_domains_json) as string[],
      steps: JSON.parse(row.steps_json) as string[],
      antipatterns: JSON.parse(row.antipatterns_json) as string[],
      canaryWindowRuns: row.canary_window_runs,
      ...(row.manifest_json === null ? {} : { manifest: JSON.parse(row.manifest_json) as CapabilityManifest }),
      ...(row.gate_receipt_json === null ? {} : { gateReceipt: JSON.parse(row.gate_receipt_json) as EvolutionGateReceipt }),
      sourceRefs: JSON.parse(row.source_refs_json) as string[],
      ...(row.problem_key === null || row.problem_key === undefined ? {} : { problemKey: row.problem_key }),
      ...(sim.rationale === undefined ? {} : { rationale: sim.rationale }),
      ...(sim.predictedTaskIds === undefined ? {} : { predictedTaskIds: sim.predictedTaskIds }),
      ...(sim.proposerModel === undefined ? {} : { proposerModel: sim.proposerModel }),
      proposedBy: JSON.parse(row.proposed_by_json) as AssetActor,
      effectiveUses: row.effective_uses,
      successUses: row.success_uses,
      failureUses: row.failure_uses,
      lastUsedAtMs: row.last_used_at_ms,
      ...(row.retire_reason === null ? {} : { retireReason: row.retire_reason }),
      createdAtMs: row.created_at_ms,
      updatedAtMs: row.updated_at_ms,
    }
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const out = fn()
      this.db.exec('COMMIT')
      return out
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* 事务已回滚 */ }
      throw error
    }
  }
}

const LEX_EN_STOPWORDS: ReadonlySet<string> = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'are', 'was', 'were',
  'not', 'but', 'all', 'can', 'has', 'have', 'had', 'will', 'would', 'should', 'need',
  'use', 'using', 'when', 'then', 'than', 'before', 'after', 'only', 'also', 'more',
])

const LEX_CJK_STOP_CHARS = /[的了是在和与及或把将被让给用对以从到按请帮我你他它这那个些什么怎么如何是否可以能够需要]/g

/** 提取混合召回用的轻量词元集合（小写 ASCII 词元 + CJK 2-gram）。 */
function extractLexicalTerms(text: string): Set<string> {
  const out = new Set<string>()
  const lower = text.toLowerCase()
  for (const m of lower.matchAll(/[a-z0-9]{3,}/g)) {
    const w = m[0]
    if (!LEX_EN_STOPWORDS.has(w)) out.add(w)
  }
  const cjkCleaned = lower.replace(LEX_CJK_STOP_CHARS, ' ')
  for (const m of cjkCleaned.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = m[0]
    for (let i = 0; i < run.length - 1; i += 1) {
      out.add(run.slice(i, i + 2))
    }
  }
  return out
}
