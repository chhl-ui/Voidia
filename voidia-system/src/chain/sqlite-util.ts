import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

/** 在写事务（BEGIN IMMEDIATE）内执行回调；若 SQLite 已自动回滚则不掩盖原始错误。 */
export function runImmediateTx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (err) {
    if (db.isTransaction) {
      try { db.exec('ROLLBACK') } catch { /* preserve original error */ }
    }
    throw err
  }
}

export interface OpenSqliteOptions {
  readOnly?: boolean
  /** 可写连接默认开启；显式 false 可关闭（如遗留库）。 */
  foreignKeys?: boolean
  /** 默认 5000；只读与可写连接统一。 */
  busyTimeoutMs?: number
  /** 可写连接默认切 WAL；维护连接（VACUUM INTO）或独占日志库可传 false 保持原日志模式。 */
  wal?: boolean
  /** 可写连接默认 FULL；显式降级须给出理由。 */
  synchronous?: 'FULL' | 'NORMAL'
  /** 删除内容立即覆零（memory / 会话日志等隐私库）。 */
  secureDelete?: boolean
  /** 打开即取独占 lease（会话日志防并发写者）；须配 wal:false 或独立库。 */
  exclusiveLocking?: boolean
  init?: (db: DatabaseSync) => void
}

/**
 * 全仓唯一的 SQLite 打开入口：
 * - 可写：WAL（除非 wal:false）→ synchronous=FULL → foreign_keys=ON → 可选 secure_delete / 独占 lease → busy_timeout；
 * - 只读：只设 busy_timeout，不改日志模式、不建表；
 * - 初始化失败一律关闭句柄防泄漏。
 */
export function openSqliteDb(dbPath: string, opts?: OpenSqliteOptions): DatabaseSync {
  const readOnly = opts?.readOnly === true
  const db = readOnly ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath)
  try {
    if (!readOnly) {
      if (opts?.wal !== false) db.exec('PRAGMA journal_mode = WAL')
      db.exec(`PRAGMA synchronous = ${opts?.synchronous ?? 'FULL'}`)
      if (opts?.foreignKeys !== false) db.exec('PRAGMA foreign_keys = ON')
      if (opts?.secureDelete === true) db.exec('PRAGMA secure_delete = ON')
      if (opts?.exclusiveLocking === true) {
        db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT')
      }
    }
    db.exec(`PRAGMA busy_timeout = ${opts?.busyTimeoutMs ?? 5000}`)
    if (!readOnly && opts?.init !== undefined) {
      runImmediateTx(db, () => opts.init!(db))
    }
    return db
  } catch (err) {
    try { db.close() } catch { /* preserve original error */ }
    throw err
  }
}

/** 校验通过后再切 WAL（损坏/不兼容库校验期间保持文件字节不动）。 */
export function enableWal(db: DatabaseSync): void {
  db.exec('PRAGMA journal_mode = WAL')
}

/**
 * 尽力只读打开：文件不存在或打开失败返回 undefined（报表/扫描类调用方用）。
 * 需要把错误抛给调用方的场景直接用 `openSqliteDb(path, { readOnly: true })`。
 */
export function openReadOnlyDb(
  dbPath: string,
  opts?: { busyTimeoutMs?: number },
): DatabaseSync | undefined {
  if (!existsSync(dbPath)) return undefined
  try {
    return openSqliteDb(dbPath, { readOnly: true, busyTimeoutMs: opts?.busyTimeoutMs })
  } catch {
    return undefined
  }
}

/** 幂等补列：仅在 PRAGMA table_info 显示缺列时执行 ALTER TABLE ADD COLUMN。 */
export function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
  }
}
