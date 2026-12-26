import { DatabaseSync } from 'node:sqlite'
import { appendChained, canonicalJson, verifyChainRows, type ChainVerifyResult } from '../chain/index.ts'
import { ensureColumn, openSqliteDb, runImmediateTx } from '../chain/sqlite-util.ts'
import { raise } from './errors.ts'
import { applyAuditEvent } from './fold.ts'
import { validateEvent } from './validate.ts'
import type {
  AuditActor,
  AuditEvent,
  AuditEventRow,
  AuditExportDoc,
  AuditRecord,
  PackageEvent,
  DeletionState,
  RegisterSessionInput,
  SessionKind,
  SessionRow,
} from './types.ts'

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS audit_events (
  seq INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  actor_json TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  ts INTEGER NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_events_kind ON audit_events(kind);
CREATE TABLE IF NOT EXISTS audit_deletions (
  deletion_id TEXT PRIMARY KEY,
  target_json TEXT NOT NULL,
  derivatives_json TEXT NOT NULL,
  completed INTEGER NOT NULL,
  requested_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE TABLE IF NOT EXISTS audit_grants (
  grant_id TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  capability TEXT NOT NULL,
  expires_at INTEGER,
  issued_at INTEGER NOT NULL,
  revoked_at INTEGER,
  revoke_reason TEXT,
  session_id TEXT,
  origin TEXT
);
CREATE TABLE IF NOT EXISTS audit_once (
  call_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  consumed INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_sessions (
  session_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('primary','subagent')),
  roots_json TEXT NOT NULL,
  parent_session TEXT,
  registered_at_ms INTEGER NOT NULL,
  released_at_ms INTEGER
);
`

const DELETION_ACTOR: AuditActor = { kind: 'system', component: 'deletion' }

/**
 * 幂等迁移：`audit_grants` 增可选列 `session_id`（grant 的会话归属）。
 *
 * 不能只改 SCHEMA：老库的 `CREATE TABLE IF NOT EXISTS` 不会补列，而 grant 的会话
 * 归属必须对既有授权链生效。所以先 `PRAGMA table_info` 看真实列，缺了才
 * `ALTER TABLE ... ADD COLUMN`——重复打开不报错，也不会重置已有数据。
 * 只读打开不做迁移（写不了）；读侧对缺失列按 null（全局授予）处理。
 */
export function migrateSessionScope(db: DatabaseSync): void {
  ensureColumn(db, 'audit_grants', 'session_id', 'TEXT')
  ensureColumn(db, 'audit_grants', 'origin', 'TEXT')
}

interface EventDbRow {
  seq: number
  kind: string
  actor_json: string
  payload_json: string
  ts: number
  prev_hash: string
  hash: string
}

function auditEventFields(r: EventDbRow): Omit<AuditEventRow, 'prev_hash' | 'hash'> {
  return {
    seq: r.seq,
    kind: r.kind,
    actor: JSON.parse(r.actor_json) as AuditActor,
    payload: JSON.parse(r.payload_json),
    ts: r.ts,
  }
}

function auditRows(db: DatabaseSync): Iterable<EventDbRow> {
  return db.prepare('SELECT * FROM audit_events ORDER BY seq').iterate() as unknown as Iterable<EventDbRow>
}

export function verifyAuditChainView(db: DatabaseSync, onVerified?: (event: AuditEventRow) => void): ChainVerifyResult {
  return verifyChainRows(auditRows(db), auditEventFields, onVerified)
}

export class AuditLog {
  private readonly db: DatabaseSync
  private readonly now: () => number
  private readonly readOnly: boolean
  private readonly ownsDb: boolean

  private constructor(db: DatabaseSync, now: () => number, readOnly: boolean, ownsDb = true) {
    this.db = db; this.now = now; this.readOnly = readOnly; this.ownsDb = ownsDb
  }

  static open(dbPath: string, opts?: { now?: () => number; readOnly?: boolean }): AuditLog {
    const readOnly = Boolean(opts?.readOnly)
    const db = openSqliteDb(dbPath, {
      readOnly,
      init: readOnly ? undefined : (d) => {
        d.exec(SCHEMA)
        migrateSessionScope(d)
      },
    })
    return new AuditLog(db, opts?.now ?? (() => Date.now()), readOnly, true)
  }

  /** 基于调用方持有的 core.sqlite 连接构造 AuditLog；close() 不关闭外部连接。 */
  static fromDb(db: DatabaseSync, opts?: { now?: () => number; readOnly?: boolean }): AuditLog {
    const readOnly = Boolean(opts?.readOnly)
    if (!readOnly) {
      db.exec(SCHEMA)
      migrateSessionScope(db)
    }
    return new AuditLog(db, opts?.now ?? (() => Date.now()), readOnly, false)
  }

  close(): void { if (this.ownsDb) this.db.close() }

  private tx<T>(fn: () => T): T {
    if (this.readOnly) raise('READ_ONLY', 'audit log opened read-only')
    return runImmediateTx(this.db, fn)
  }

  private writeEvent(actor: AuditActor, e: AuditEvent): AuditRecord {
    if (e.kind === 'package.changed') {
      if (actor.kind !== 'owner') raise('INVALID_INPUT', 'owner required')
      const row = this.db.prepare(`SELECT payload_json FROM audit_events WHERE kind='package.changed'
        AND json_extract(payload_json,'$.pluginId')=? ORDER BY seq DESC LIMIT 1`).get(e.pluginId)
      const prev = row && JSON.parse(String(row.payload_json)) as PackageEvent
      const current = prev?.action === 'uninstall' ? undefined : prev
      if (e.revision !== (prev?.revision ?? 0) + 1 || (!current && e.action !== 'install')) {
        raise('INVALID_TRANSITION', 'package revision conflict')
      }
    }
    const ts = this.now()
    const { seq, prev_hash, hash } = appendChained(
      this.db, 'audit_events',
      { kind: e.kind, actor, payload: e, ts },
      (f) => ({ seq: f.seq as number, kind: e.kind, actor_json: JSON.stringify(actor), payload_json: canonicalJson(e), ts, prev_hash: f.prev_hash as string, hash: f.hash as string }),
    )
    applyAuditEvent(this.db, { seq, kind: e.kind, actor, payload: e, ts, prev_hash, hash })
    return { seq, ts, actor, event: e, hash }
  }

  append(actor: AuditActor, event: AuditEvent): AuditRecord {
    validateEvent(event)
    return this.tx(() => {
      this.checkTransitions(event)
      const rec = this.writeEvent(actor, event)
      this.afterWrite(event)
      return rec
    })
  }

  /** 一次事务内顺序追加多条事件（recordOwnerDecision 等复合写入用）。 */
  appendBatch(entries: { actor: AuditActor; event: AuditEvent }[]): AuditRecord[] {
    for (const e of entries) validateEvent(e.event)
    return this.tx(() => {
      const out: AuditRecord[] = []
      for (const { actor, event } of entries) {
        this.checkTransitions(event)
        out.push(this.writeEvent(actor, event))
        this.afterWrite(event)
      }
      return out
    })
  }

  private checkTransitions(event: AuditEvent): void {
    if (event.kind === 'grant.issued' && this.grantRow(event.grantId)) {
      raise('INVALID_TRANSITION', `grant ${event.grantId} already issued`)
    }
    if (event.kind === 'grant.revoked') {
      const row = this.grantRow(event.grantId)
      if (!row) raise('NOT_FOUND', `grant ${event.grantId} not found`)
      if (row.revoked_at !== null) raise('INVALID_TRANSITION', `grant ${event.grantId} already revoked`)
    }
    if (event.kind === 'approval.decided'
      && (event.outcome === 'allowed-once' || event.outcome === 'allowed-always')
      && this.onceRow(event.callId)) {
      raise('INVALID_TRANSITION', `approval for callId ${event.callId} already recorded`)
    }
    if (event.kind === 'approval.consumed') {
      const row = this.onceRow(event.callId)
      if (!row) raise('NOT_FOUND', `approval for callId ${event.callId} not found`)
      if (row.consumed) raise('INVALID_TRANSITION', `approval for callId ${event.callId} already consumed`)
    }
    if (event.kind === 'deletion.requested' && this.deletionRow(event.deletionId)) {
      raise('INVALID_TRANSITION', `deletion ${event.deletionId} already requested`)
    }
    if (event.kind === 'session.registered' && this.getSession(event.sessionId)) {
      raise('INVALID_TRANSITION', `session ${event.sessionId} already registered`)
    }
    if (event.kind === 'deletion.derivative-done') {
      const row = this.deletionRow(event.deletionId)
      if (!row) raise('NOT_FOUND', `deletion ${event.deletionId} not found`)
      const derivs = JSON.parse(row.derivatives_json) as { done: boolean }[]
      if (event.index >= derivs.length) raise('INVALID_INPUT', `index ${event.index} out of range`)
      if (row.completed) raise('INVALID_TRANSITION', `deletion ${event.deletionId} already completed`)
      if (derivs[event.index].done) raise('INVALID_TRANSITION', `derivative ${event.index} already done`)
    }
  }

  /** writeEvent 之后的联动：最后一个派生项完成 → 同事务自动追加 deletion.completed。 */
  private afterWrite(event: AuditEvent): void {
    if (event.kind !== 'deletion.derivative-done') return
    const row = this.deletionRow(event.deletionId) as { derivatives_json: string; completed: number }
    const derivs = JSON.parse(row.derivatives_json) as { done: boolean }[]
    if (derivs.every((d) => d.done) && !row.completed) {
      this.writeEvent(DELETION_ACTOR, { kind: 'deletion.completed', deletionId: event.deletionId })
    }
  }

  packageEvents(): PackageEvent[] {
    const rows = this.db.prepare(`SELECT payload_json FROM audit_events
      WHERE kind='package.changed' AND json_extract(actor_json,'$.kind')='owner' ORDER BY seq`).all()
    return rows.map(r => JSON.parse(String(r.payload_json)) as PackageEvent)
  }

  /** Match the owner's hard-asset receipt without materializing the audit history. */
  hasHardApproval(assetId: string, codeSha256: string): boolean {
    return this.db.prepare(`SELECT 1 FROM audit_events
      WHERE kind = 'asset.hard-approved' AND json_extract(actor_json, '$.kind') = 'owner'
        AND json_extract(payload_json, '$.assetId') = ? AND json_extract(payload_json, '$.codeSha256') = ?
      LIMIT 1`).get(assetId, codeSha256) !== undefined
  }

  private deletionRow(id: string): { derivatives_json: string; completed: number } | undefined {
    return this.db.prepare('SELECT derivatives_json, completed FROM audit_deletions WHERE deletion_id = ?')
      .get(id) as { derivatives_json: string; completed: number } | undefined
  }

  private grantRow(id: string): { revoked_at: number | null } | undefined {
    return this.db.prepare('SELECT revoked_at FROM audit_grants WHERE grant_id = ?')
      .get(id) as { revoked_at: number | null } | undefined
  }

  private onceRow(callId: string): { consumed: number } | undefined {
    return this.db.prepare('SELECT consumed FROM audit_once WHERE call_id = ?')
      .get(callId) as { consumed: number } | undefined
  }

  /** 注册一个会话（事件 + 投影同事务）。actor 固定 system：这是宿主事实，不是模型可发起的动作。 */
  registerSession(actor: AuditActor, input: RegisterSessionInput): void {
    this.append(actor, {
      kind: 'session.registered',
      sessionId: input.sessionId,
      sessionKind: input.kind,
      roots: [...input.roots],
      ...(input.parentSession === undefined ? {} : { parentSession: input.parentSession }),
    })
  }

  /** 释放一个会话：写事件，投影置 released_at_ms；行保留（审计只追加）。 */
  releaseSession(actor: AuditActor, sessionId: string): void {
    this.append(actor, { kind: 'session.released', sessionId })
  }

  private mapSessionRow(r: {
    session_id: string; kind: SessionKind; roots_json: string; parent_session: string | null
    registered_at_ms: number; released_at_ms: number | null
  }): SessionRow {
    return {
      sessionId: r.session_id,
      kind: r.kind,
      roots: JSON.parse(r.roots_json) as string[],
      parentSession: r.parent_session,
      registeredAtMs: Number(r.registered_at_ms),
      releasedAtMs: r.released_at_ms === null ? null : Number(r.released_at_ms),
    }
  }

  /** 按主键读取单条会话投影（O(1)）。 */
  getSession(sessionId: string): SessionRow | undefined {
    const r = this.db.prepare(
      `SELECT session_id, kind, roots_json, parent_session, registered_at_ms, released_at_ms
         FROM audit_sessions WHERE session_id = ?`,
    ).get(sessionId) as unknown as {
      session_id: string; kind: SessionKind; roots_json: string; parent_session: string | null
      registered_at_ms: number; released_at_ms: number | null
    } | undefined
    return r === undefined ? undefined : this.mapSessionRow(r)
  }

  /** 读会话投影（判定与诊断用）。无进程内缓存——与 grant 判定同一不变量。 */
  listSessions(): SessionRow[] {
    const rows = this.db.prepare(
      `SELECT session_id, kind, roots_json, parent_session, registered_at_ms, released_at_ms
         FROM audit_sessions ORDER BY registered_at_ms, session_id`,
    ).all() as unknown as Array<{
      session_id: string; kind: SessionKind; roots_json: string; parent_session: string | null
      registered_at_ms: number; released_at_ms: number | null
    }>
    return rows.map((r) => this.mapSessionRow(r))
  }

  /** 投影读取（K2a 判定用）：全部授予行，含已撤销/过期，由调用方按时间判定。 */
  listGrants(): { grantId: string; subject: string; capability: string; expiresAt: number | null; issuedAt: number; revokedAt: number | null; revokeReason: string | null; sessionId: string | null; origin?: import('./types.ts').GrantOrigin | null }[] {
    const rows = this.db.prepare('SELECT * FROM audit_grants ORDER BY issued_at').all() as {
      grant_id: string; subject: string; capability: string; expires_at: number | null
      issued_at: number; revoked_at: number | null; revoke_reason: string | null
      session_id?: string | null
      origin?: string | null
    }[]
    return rows.map((r) => ({
      grantId: r.grant_id, subject: r.subject, capability: r.capability,
      expiresAt: r.expires_at, issuedAt: r.issued_at, revokedAt: r.revoked_at, revokeReason: r.revoke_reason,
      // 老库（迁移前建的）只读打开时没有这一列 → undefined，按全局授予处理
      sessionId: r.session_id ?? null,
      ...(r.origin === undefined || r.origin === null
        ? {}
        : { origin: r.origin as import('./types.ts').GrantOrigin }),
    }))
  }

  /** 投影读取：某 callId 的一次性批准记录。 */
  getOnce(callId: string): { callId: string; sessionId: string; tool: string; capabilities: string[]; consumed: boolean } | null {
    const r = this.db.prepare('SELECT * FROM audit_once WHERE call_id = ?').get(callId) as
      | { call_id: string; session_id: string; tool: string; capabilities_json: string; consumed: number }
      | undefined
    if (!r) return null
    return {
      callId: r.call_id, sessionId: r.session_id, tool: r.tool,
      capabilities: JSON.parse(r.capabilities_json) as string[],
      consumed: r.consumed !== 0,
    }
  }

  /**
   * 原子「检查 + 消费」：BEGIN IMMEDIATE 内重读 audit_once，
   * 未消费才追加 approval.consumed 并置位；不存在或已消费返回 false（不抛）。
   * 用于并发同 callId 的守卫消费：抢输一方得到 false。
   */
  consumeOnce(actor: AuditActor, callId: string): boolean {
    return this.tx(() => {
      const row = this.onceRow(callId)
      if (!row || row.consumed !== 0) return false
      this.writeEvent(actor, { kind: 'approval.consumed', callId })
      return true
    })
  }

  query(filter?: { kinds?: AuditEvent['kind'][]; since?: number; until?: number; limit?: number }): AuditRecord[] {
    const { kinds, since, until, limit } = filter ?? {}
    const clauses: string[] = []
    const params: (string | number)[] = []
    if (kinds) {
      const unique = [...new Set(kinds)]
      if (!unique.length) return []
      clauses.push(`kind IN (${unique.map(() => '?').join(',')})`)
      params.push(...unique)
    }
    if (since !== undefined) { clauses.push('ts >= ?'); params.push(since) }
    if (until !== undefined) { clauses.push('ts <= ?'); params.push(until) }
    const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : ''
    // seq 是 INTEGER PRIMARY KEY，kind 索引内同类事件也按 seq 排列。
    // 先倒序取末尾 N 条再翻转。其余 limit 保留历史 slice(-limit) 语义。
    const tail = limit !== undefined && Number.isSafeInteger(limit) && limit > 0
    if (tail) params.push(limit)
    const order = tail ? 'DESC LIMIT ?' : 'ASC'
    const rows = this.db.prepare(`SELECT * FROM audit_events${where} ORDER BY seq ${order}`)
      .iterate(...params) as unknown as Iterable<EventDbRow>
    const records = Array.from(rows, row => {
      const { seq, ts, actor, payload } = auditEventFields(row)
      return { seq, ts, actor, event: payload as AuditEvent, hash: row.hash }
    })
    if (tail) return records.reverse()
    return limit === undefined ? records : records.slice(-limit)
  }

  deletion(deletionId: string): DeletionState {
    const row = this.db.prepare('SELECT * FROM audit_deletions WHERE deletion_id = ?').get(deletionId) as
      | { target_json: string; derivatives_json: string; completed: number; requested_at: number; completed_at: number | null }
      | undefined
    if (!row) raise('NOT_FOUND', `deletion ${deletionId} not found`)
    const derivatives = JSON.parse(row.derivatives_json) as { kind: string; ref: string; done: boolean }[]
    return {
      target: JSON.parse(row.target_json) as { kind: string; id: string },
      derivatives,
      completed: row.completed !== 0,
      requestedAt: row.requested_at,
      completedAt: row.completed_at,
    }
  }

  verifyChain(): ChainVerifyResult {
    return verifyAuditChainView(this.db)
  }

  rebuildProjections(): void {
    this.tx(() => {
      this.db.exec('DELETE FROM audit_deletions')
      this.db.exec('DELETE FROM audit_grants')
      this.db.exec('DELETE FROM audit_once')
      this.db.exec('DELETE FROM audit_sessions')
      const result = verifyAuditChainView(this.db, event => applyAuditEvent(this.db, event))
      if (!result.ok) raise('CHAIN_BROKEN', `audit hash chain broken at seq ${result.brokenAtSeq}`)
    })
  }

  exportDoc(): AuditExportDoc {
    const events = Array.from(auditRows(this.db), row => ({
      ...auditEventFields(row), prev_hash: row.prev_hash, hash: row.hash,
    }))
    return { format: 'voidia-audit/1', events }
  }

  static importDoc(dbPath: string, doc: AuditExportDoc): AuditLog {
    if (doc === null || typeof doc !== 'object' || (doc.format !== 'voidia-audit/1' && doc.format !== 'prts-audit/1') || !Array.isArray(doc.events)) {
      raise('INVALID_INPUT', "doc must be { format: 'voidia-audit/1', events: [] }")
    }
    let lastSeq = 0
    for (const e of doc.events) {
      if (e === null || typeof e !== 'object' || !Number.isInteger(e.seq) || e.seq <= lastSeq
        || typeof e.kind !== 'string' || e.actor === null || typeof e.actor !== 'object'
        || typeof e.ts !== 'number' || typeof e.prev_hash !== 'string' || typeof e.hash !== 'string') {
        raise('INVALID_INPUT', 'malformed audit event')
      }
      lastSeq = e.seq
    }
    const verified = verifyChainRows(doc.events, (e) => ({
      seq: e.seq, kind: e.kind, actor: e.actor, payload: e.payload, ts: e.ts,
    }))
    if (!verified.ok) {
      raise('CHAIN_BROKEN', `audit hash chain broken at seq ${verified.brokenAtSeq}`)
    }
    const log = AuditLog.open(dbPath)
    try {
      log.tx(() => {
        const cnt = (log.db.prepare('SELECT COUNT(*) AS c FROM audit_events').get() as { c: number }).c
        if (cnt !== 0) raise('INVALID_INPUT', `target audit table not empty (${cnt} events)`)
        const insert = log.db.prepare(
          'INSERT INTO audit_events (seq,kind,actor_json,payload_json,ts,prev_hash,hash) VALUES (?,?,?,?,?,?,?)',
        )
        for (const e of doc.events) {
          insert.run(e.seq, e.kind, JSON.stringify(e.actor), canonicalJson(e.payload), e.ts, e.prev_hash, e.hash)
          applyAuditEvent(log.db, { seq: e.seq, kind: e.kind, actor: e.actor, payload: e.payload, ts: e.ts, prev_hash: e.prev_hash, hash: e.hash })
        }
      })
      return log
    } catch (err) {
      try { log.close() } catch { /* ignore */ }
      throw err
    }
  }
}
