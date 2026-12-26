/** 共享追加式哈希链模块：K1 账本与 K4 审计同一条链原语。 */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { canonicalJson, sha256hex, ZERO_HASH } from './canonical.ts'

export { canonicalJson, jsonlChainHash, sha256File, sha256hex, ZERO_HASH } from './canonical.ts'
export { eventHash } from './canonical.ts'
export type { HashableEvent } from './canonical.ts'
export { enableWal, openReadOnlyDb, openSqliteDb, runImmediateTx, ensureColumn } from './sqlite-util.ts'
export type { OpenSqliteOptions } from './sqlite-util.ts'

export function chainHash(prevHash: string, fields: Record<string, unknown>): string {
  return sha256hex(prevHash + canonicalJson(fields))
}

export interface ChainedRow {
  seq: number
  prev_hash: string
  hash: string
}

/**
 * 在调用方事务内追加一条链上事件：取 MAX(seq)+1 与上一条 hash，
 * 计算本条 hash，INSERT，返回 {seq, prev_hash, hash}。
 * 哈希输入 = {seq, ...fields}；encode 把完整字段（含 seq/prev_hash/hash）映射为列值。
 */
export function appendChained(
  db: DatabaseSync,
  table: string,
  fields: Record<string, unknown>,
  encode: (fields: Record<string, unknown>) => Record<string, SQLInputValue>,
): ChainedRow {
  const last = db.prepare(`SELECT seq + 1 AS next_seq, hash FROM ${table} ORDER BY seq DESC LIMIT 1`)
    .get() as { next_seq: number; hash: string } | undefined
  const seq = last?.next_seq ?? 1
  const prev_hash = last?.hash ?? ZERO_HASH
  const hash = chainHash(prev_hash, { ...fields, seq })
  const cols = encode({ ...fields, seq, prev_hash, hash })
  const names = Object.keys(cols)
  db.prepare(`INSERT INTO ${table} (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`)
    .run(...names.map((n) => cols[n]))
  return { seq, prev_hash, hash }
}

export type ChainVerifyResult =
  | { ok: true; events: number }
  | { ok: false; brokenAtSeq: number }

/**
 * 按 seq 升序逐行验链。onVerified 只接收验过的事件，复用解析结果。
 * 后续行仍可能断链，写投影的调用方必须在同一事务内检查结果，失败即回滚。
 */
export function verifyChainRows<Row extends ChainedRow, Fields extends Record<string, unknown>>(
  rows: Iterable<Row>,
  toFields: (row: Row) => Fields,
  onVerified?: (event: Fields & ChainedRow) => void,
): ChainVerifyResult {
  let prev = ZERO_HASH
  let events = 0
  for (const r of rows) {
    if (r.prev_hash !== prev) return { ok: false, brokenAtSeq: r.seq }
    let fields: Fields
    try {
      fields = toFields(r)
    } catch (err) {
      // 事件列中的 JSON 损坏也要报告断点，不把正文带进启动错误。
      if (err instanceof SyntaxError) return { ok: false, brokenAtSeq: r.seq }
      throw err
    }
    if (chainHash(prev, fields) !== r.hash) return { ok: false, brokenAtSeq: r.seq }
    onVerified?.({ ...fields, seq: r.seq, prev_hash: r.prev_hash, hash: r.hash })
    prev = r.hash
    events++
  }
  return { ok: true, events }
}
