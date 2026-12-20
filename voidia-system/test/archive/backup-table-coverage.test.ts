/**
 * M1–M3 加固 · 备份计数清单覆盖守卫。
 *
 * 旧 TABLE_GROUPS 是手写白名单，只覆盖主要事件/状态表；回归时新增表不会自动纳入
 * manifest.counts，恢复校验也会悄悄跳过。这里要求备份按实际库结构枚举全部逻辑表
 * （含 FTS 虚拟表、不含 FTS shadow 表），并与库内真实行数逐一核对。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ALL_BACKUP_DBS, createEncryptedBackup, restoreEncryptedBackup } from '../../src/archive/backup.ts'
import { CanvasLayoutStore } from '../../src/canvas/index.ts'
import { initCoreDb } from '../../src/core/init.ts'
import { openCostStore } from '../../src/cost/index.ts'
import { EmotionStore } from '../../src/emotion/index.ts'
import { ExplorationStore } from '../../src/exploration/index.ts'
import { KbStore } from '../../src/kb/index.ts'
import { MemoryStore } from '../../src/memory/index.ts'
import { PersonaStore } from '../../src/persona/index.ts'
import { openChannelNoteStore, openProactiveStore } from '../../src/proactive/index.ts'
import { openReminderStore } from '../../src/reminders/index.ts'
import { EpisodeStore } from '../../src/runtime/evolution/episode-recorder.ts'
import { OwnerV2EventBus } from '../../src/runtime/native/owner-v2-bus.ts'
import { MetaAssetGraph, SkillStore } from '../../src/skills/index.ts'
import { makeTmp } from '../support/tmp.ts'

/** PRAGMA table_list 的 type: table / virtual / shadow；只取逻辑表。 */
function logicalTables(dbPath: string): string[] {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rows = db.prepare('PRAGMA table_list').all() as Array<{ schema: string; name: string; type: string }>
    return rows
      .filter((r) => r.schema === 'main' && (r.type === 'table' || r.type === 'virtual'))
      .map((r) => r.name)
      .filter((n) => !n.startsWith('sqlite_'))
      .sort()
  } finally {
    db.close()
  }
}

function seedAllDbs(dataRoot: string): void {
  mkdirSync(dataRoot, { recursive: true })
  MemoryStore.open(join(dataRoot, 'memory.sqlite')).close()
  initCoreDb(join(dataRoot, 'core.sqlite'))
  PersonaStore.open(join(dataRoot, 'persona.sqlite')).close()
  SkillStore.open(join(dataRoot, 'skills.sqlite')).close()
  EmotionStore.open(join(dataRoot, 'emotion.sqlite')).close()
  KbStore.open(join(dataRoot, 'kb.sqlite')).close()

  const proactivePath = join(dataRoot, 'proactive.sqlite')
  openProactiveStore(proactivePath).close()
  openChannelNoteStore(proactivePath).close()

  openReminderStore(join(dataRoot, 'reminders.sqlite')).close()
  openCostStore(join(dataRoot, 'cost.sqlite')).close()
  MetaAssetGraph.open(join(dataRoot, 'meta-assets.sqlite')).close()
  ExplorationStore.open(join(dataRoot, 'exploration.sqlite')).close()
  EpisodeStore.open(join(dataRoot, 'episodes.sqlite')).close()
  new OwnerV2EventBus(join(dataRoot, 'owner-v2.sqlite')).close()
  CanvasLayoutStore.open(join(dataRoot, 'canvas-layout.sqlite')).close()
}

test('BT1 备份/恢复计数覆盖全部备份库的全部逻辑表，且与真实行数一致', () => {
  const t = makeTmp('voidia-bt1-')
  try {
    const dataRoot = join(t.dir, 'data')
    seedAllDbs(dataRoot)

    // 未来新增的表也必须被动态纳入（不是再手写一份白名单）。
    const extra = new DatabaseSync(join(dataRoot, 'proactive.sqlite'))
    try {
      extra.exec('CREATE TABLE custom_future_table (id INTEGER PRIMARY KEY, note TEXT)')
      extra.prepare('INSERT INTO custom_future_table (id, note) VALUES (1, ?)').run('future-proof')
    } finally {
      extra.close()
    }

    const expected = new Map<string, number>()
    const owner = new Map<string, string>()
    for (const dbName of ALL_BACKUP_DBS) {
      const dbPath = join(dataRoot, dbName)
      assert.equal(existsSync(dbPath), true, `测试夹具必须为 ${dbName} 建库`)
      const tables = logicalTables(dbPath)
      assert.ok(tables.length > 0, `${dbName} 应至少有一张逻辑表`)
      for (const table of tables) {
        assert.equal(owner.has(table), false, `表名 ${table} 同时出现在 ${owner.get(table)} 与 ${dbName}，裸表名计数会冲突`)
        owner.set(table, dbName)
        const raw = new DatabaseSync(dbPath, { readOnly: true })
        try {
          expected.set(table, (raw.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get() as { c: number }).c)
        } finally {
          raw.close()
        }
      }
    }

    const backupRoot = join(t.dir, 'backups')
    const passphrase = 'voidia-backup-coverage-2026'
    const snap = createEncryptedBackup({
      dataRoot,
      backupRoot,
      passphrase,
      snapshotId: 'snap-bt1',
      nowMs: 1000,
    })

    for (const [table, count] of expected) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(snap.manifest.counts, table),
        true,
        `manifest.counts 缺少表 ${table}`,
      )
      assert.equal(snap.manifest.counts[table], count, `manifest.counts[${table}] 与真实行数不一致`)
    }
    assert.equal(snap.manifest.counts.custom_future_table, 1, '动态新增表也必须进入计数清单')

    const restored = restoreEncryptedBackup({
      backupRoot,
      snapshotId: 'snap-bt1',
      targetDataRoot: join(t.dir, 'restored'),
      passphrase,
    })
    for (const [table, count] of expected) {
      assert.equal(restored.counts[table], count, `恢复后 counts[${table}] 必须与快照一致`)
    }
    assert.ok(restored.restoredFiles.includes('proactive.sqlite'))
  } finally {
    t.cleanup()
  }
})
