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
  foreignKeys?: boolean
  busyTimeoutMs?: number
  init?: (db: DatabaseSync) => void
}

/** 打开 SQLite 连接并统一设置 busy_timeout / foreign_keys / WAL；初始化失败时关闭句柄防泄漏。 */
export function openSqliteDb(dbPath: string, opts?: OpenSqliteOptions): DatabaseSync {
  const readOnly = opts?.readOnly === true
  const db = readOnly ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath)
  try {
    const busyTimeout = opts?.busyTimeoutMs ?? 5000
    if (!readOnly) db.exec('PRAGMA journal_mode = WAL')
    if (opts?.foreignKeys) db.exec('PRAGMA foreign_keys = ON')
    db.exec(`PRAGMA busy_timeout = ${busyTimeout}`)
    if (!readOnly && opts?.init !== undefined) {
      runImmediateTx(db, () => opts.init!(db))
    }
    return db
  } catch (err) {
    try { db.close() } catch { /* preserve original error */ }
    throw err
  }
}

/** 幂等补列：仅在 PRAGMA table_info 显示缺列时执行 ALTER TABLE ADD COLUMN。 */
export function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
  }
}
