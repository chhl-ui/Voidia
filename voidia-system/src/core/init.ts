import type { DatabaseSync } from 'node:sqlite'
import { ensureEvidenceReproColumn, ensureTasksReviewColumn, SCHEMA as LEDGER_SCHEMA } from '../ledger/ledger-schema.ts'
import { SCHEMA as AUDIT_SCHEMA, migrateSessionScope } from '../audit/audit.ts'
import { openSqliteDb } from '../chain/sqlite-util.ts'

/**
 * 打开（并幂等建表）K1 + K4 共用的 core.sqlite 连接。
 * 运行时启动顺序：startupCheck → 正常则 openCoreDb → Ledger.fromDb / AuditLog.fromDb 共享同一句柄。
 * 只读模式下不得调用。
 */
export function openCoreDb(dbPath: string): DatabaseSync {
  return openSqliteDb(dbPath, {
    foreignKeys: true,
    init(db) {
      db.exec(LEDGER_SCHEMA)
      ensureEvidenceReproColumn(db)
      ensureTasksReviewColumn(db)
      db.exec(AUDIT_SCHEMA)
      migrateSessionScope(db)
    },
  })
}

/** 幂等建齐 K1 + K4 的全部表后即关闭连接。 */
export function initCoreDb(dbPath: string): void {
  openCoreDb(dbPath).close()
}
