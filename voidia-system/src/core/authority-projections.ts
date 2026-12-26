import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { SCHEMA, verifyAuditChainView } from '../audit/audit.ts'
import { applyAuditEvent } from '../audit/fold.ts'
import { openSqliteDb } from '../chain/sqlite-util.ts'
import type { ChainVerifyResult } from '../chain/index.ts'

const projections = [
  ['audit_grants', 'grant_id', ['grant_id', 'subject', 'capability', 'expires_at', 'issued_at', 'revoked_at', 'revoke_reason']],
  ['audit_once', 'call_id', ['call_id', 'session_id', 'tool', 'capabilities_json', 'consumed']],
  ['audit_sessions', 'session_id', ['session_id', 'kind', 'roots_json', 'parent_session', 'registered_at_ms', 'released_at_ms']],
] as const

const authorityEvents = new Set([
  'grant.issued', 'grant.revoked', 'approval.decided', 'approval.consumed',
  'session.registered', 'session.released',
])

/** 主键顺序逐行比对，缺行、多行或字段不一致都拒绝。 */
function matches(db: DatabaseSync, replay: DatabaseSync, [table, key, required]: typeof projections[number]): boolean {
  const schema = db.prepare('SELECT type FROM sqlite_master WHERE name = ?').get(table)
  // 旧版尚无会话表等投影时，仅在没有对应历史事件的情况下允许后续建表。
  if (!schema) return replay.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get() === undefined
  if (schema.type !== 'table') return false
  const columns = db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name)
  if (!required.every(col => columns.includes(col))) return false
  // 对齐 AuditLog.listGrants 对旧库的只读解释，不在 K5 执行迁移。
  const legacySelect = table === 'audit_grants'
    ? [
        ...(columns.includes('session_id') ? [] : ['NULL AS session_id']),
        ...(columns.includes('origin') ? [] : ['NULL AS origin']),
      ]
    : []
  const actual = db.prepare(`SELECT *${legacySelect.length === 0 ? '' : `, ${legacySelect.join(', ')}`} FROM ${table} ORDER BY ${key}`).iterate()
  try {
    for (const row of replay.prepare(`SELECT * FROM ${table} ORDER BY ${key}`).iterate()) {
      if (!isDeepStrictEqual(actual.next().value, row)) return false
    }
    return actual.next().done === true
  } finally {
    actual.return?.()
  }
}

/**
 * 守卫直接读三张授权投影。用刚验过的事件在内存库复用 K4 的 fold，
 * 不写源库，不再读一遍审计历史，也不把会话或授权内容带入诊断。
 */
export function verifyAuditForStartup(db: DatabaseSync, problems: string[]): ChainVerifyResult {
  const replay = openSqliteDb(':memory:')
  try {
    replay.exec(SCHEMA)
    let failedAt: number | undefined
    const chain = verifyAuditChainView(db, event => {
      if (failedAt !== undefined || !authorityEvents.has(event.kind)) return
      try {
        applyAuditEvent(replay, event)
      } catch {
        // 冲突时停止回放，仍继续验链，避免把两类问题混为一谈。
        failedAt = event.seq
      }
    })
    if (failedAt !== undefined) {
      problems.push(`audit_events authority projection replay failed at seq ${failedAt}`)
    } else if (chain.ok) {
      for (const projection of projections) {
        if (!matches(db, replay, projection)) problems.push(`${projection[0]} projection differs from audit_events`)
      }
    }
    return chain
  } finally {
    replay.close()
  }
}
