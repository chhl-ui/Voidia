/**
 * P0-2 · 灾备与 V1-12 归档的覆盖面回归：
 * - 加密备份/恢复纳入 `native-sessions/*.sqlite`（离线库走 VACUUM INTO，在线库退化为原始热拷贝，
 *   恢复后做 integrity_check + 哈希链校验）；
 * - 归档导出/导入按数据根实际内容动态搬全部 sqlite 库（不再漏 proactive / reminders / cost /
 *   owner-v2 / canvas-layout）与 native-sessions，篡改任一归档库都会被 sha256 拒绝。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createEncryptedBackup, restoreEncryptedBackup } from '../../src/archive/backup.ts'
import { CanvasLayoutStore } from '../../src/canvas/index.ts'
import { exportArchive, importArchive } from '../../src/cli/archive.ts'
import { initCoreDb } from '../../src/core/init.ts'
import { openCostStore } from '../../src/cost/index.ts'
import { MemoryStore } from '../../src/memory/index.ts'
import { openChannelNoteStore, openProactiveStore } from '../../src/proactive/index.ts'
import { openReminderStore } from '../../src/reminders/index.ts'
import { SessionJournal } from '../../src/runtime/native/journal.ts'
import { OwnerV2EventBus } from '../../src/runtime/native/owner-v2-bus.ts'
import { makeTmp } from '../support/tmp.ts'

function seedJournal(file: string, sessionId: string): SessionJournal {
  mkdirSync(dirname(file), { recursive: true })
  const journal = new SessionJournal(file, true)
  journal.commit(0, [
    { turnId: 't1', kind: 'sessionScope', sessionId, cwd: 'C:/voidia-ws', worker: false },
    { turnId: 't1', kind: 'accepted', requestId: 'req-1', text: `hello ${sessionId}`, branch: 'main' },
  ])
  return journal
}

test('P0-2a 加密备份/恢复纳入 native-sessions：离线库 VACUUM、在线库热拷贝，恢复后链可验', () => {
  const t = makeTmp('voidia-p0-backup-')
  let openJournal: SessionJournal | undefined
  try {
    const dataRoot = join(t.dir, 'data')
    const backupRoot = join(t.dir, 'backups')
    mkdirSync(dataRoot, { recursive: true })
    initCoreDb(join(dataRoot, 'core.sqlite'))
    const sessionsDir = join(dataRoot, 'native-sessions')
    seedJournal(join(sessionsDir, 'voidia-closed.sqlite'), 'closed').close()
    // 保持打开：独占锁让 VACUUM INTO 失败，走原始文件热拷贝分支。
    openJournal = seedJournal(join(sessionsDir, 'voidia-open.sqlite'), 'open')

    const passphrase = 'voidia-p0-backup-2026'
    const snap = createEncryptedBackup({ dataRoot, backupRoot, passphrase, snapshotId: 'snap-p0', nowMs: 1 })
    assert.equal(snap.manifest.files['native-sessions/voidia-closed.sqlite']?.kind, 'payload')
    assert.equal(snap.manifest.files['native-sessions/voidia-open.sqlite']?.kind, 'payload')
    assert.equal(snap.manifest.chains['native-sessions/voidia-closed.sqlite']?.ok, true)
    assert.ok(snap.writtenFiles.includes('native-sessions/voidia-closed.sqlite'))

    const restoredRoot = join(t.dir, 'restored')
    const res = restoreEncryptedBackup({
      backupRoot,
      snapshotId: 'snap-p0',
      targetDataRoot: restoredRoot,
      passphrase,
    })
    assert.ok(res.restoredFiles.includes('native-sessions/voidia-closed.sqlite'))
    assert.ok(res.restoredFiles.includes('native-sessions/voidia-open.sqlite'))
    assert.equal(res.chains['native-sessions/voidia-closed.sqlite']?.ok, true)
    assert.equal(res.chains['native-sessions/voidia-open.sqlite']?.ok, true)

    // 恢复后的会话库能正常打开并读出原事件。
    for (const name of ['voidia-closed.sqlite', 'voidia-open.sqlite']) {
      const check = new SessionJournal(join(restoredRoot, 'native-sessions', name))
      try {
        assert.equal(check.head(), 2, `${name} 恢复后应保留 2 条会话事件`)
      } finally {
        check.close()
      }
    }
  } finally {
    openJournal?.close()
    t.cleanup()
  }
})

test('P0-2b 归档导出/导入覆盖数据根全部 sqlite 库与 native-sessions（含在线会话热拷贝）', () => {
  const t = makeTmp('voidia-p0-archive-')
  let openJournal: SessionJournal | undefined
  try {
    const dataRoot = join(t.dir, 'data')
    mkdirSync(dataRoot, { recursive: true })
    MemoryStore.open(join(dataRoot, 'memory.sqlite')).close()
    initCoreDb(join(dataRoot, 'core.sqlite'))
    openProactiveStore(join(dataRoot, 'proactive.sqlite')).close()
    openChannelNoteStore(join(dataRoot, 'proactive.sqlite')).close()
    openReminderStore(join(dataRoot, 'reminders.sqlite')).close()
    openCostStore(join(dataRoot, 'cost.sqlite')).close()
    new OwnerV2EventBus(join(dataRoot, 'owner-v2.sqlite')).close()
    CanvasLayoutStore.open(join(dataRoot, 'canvas-layout.sqlite')).close()
    seedJournal(join(dataRoot, 'native-sessions', 'voidia-a.sqlite'), 'archive-a').close()
    openJournal = seedJournal(join(dataRoot, 'native-sessions', 'voidia-b.sqlite'), 'archive-b')

    const outDir = join(t.dir, 'archive')
    const exported = exportArchive({ dataRoot, outDir })
    const dbs = ['memory.sqlite', 'core.sqlite', 'proactive.sqlite', 'reminders.sqlite', 'cost.sqlite', 'owner-v2.sqlite', 'canvas-layout.sqlite']
    for (const db of dbs) {
      assert.equal(typeof exported.sha256[db], 'string', `归档缺少 ${db}`)
      assert.equal(existsSync(join(outDir, db)), true, `归档目录缺少 ${db}`)
    }
    assert.equal(typeof exported.sha256['native-sessions/voidia-a.sqlite'], 'string', '归档缺少离线会话日志')
    assert.equal(typeof exported.sha256['native-sessions/voidia-b.sqlite'], 'string', '归档缺少在线会话日志')
    assert.equal(existsSync(join(outDir, 'native-sessions', 'voidia-b.sqlite')), true)

    const manifest = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8')) as {
      counts: Record<string, number>
      sha256: Record<string, string>
    }
    for (const table of [
      'owner_events', 'owner_meta', 'priestess_notes', 'proactive_mentions',
      'reminders', 'cost_entries', 'canvas_nodes', 'canvas_wires',
    ]) {
      assert.equal(Object.prototype.hasOwnProperty.call(manifest.counts, table), true, `manifest.counts 缺少 ${table}`)
    }

    const targetRoot = join(t.dir, 'fresh-install')
    const imported = importArchive({ archiveDir: outDir, dataRoot: targetRoot })
    for (const db of dbs) {
      assert.equal(existsSync(join(targetRoot, db)), true, `导入后缺少 ${db}`)
    }
    assert.equal(imported.counts.reminders, manifest.counts.reminders)
    assert.equal(imported.counts.cost_entries, manifest.counts.cost_entries)
    for (const name of ['voidia-a.sqlite', 'voidia-b.sqlite']) {
      const restored = new SessionJournal(join(targetRoot, 'native-sessions', name))
      try {
        assert.equal(restored.head(), 2, `${name} 导入后应保留 2 条会话事件`)
      } finally {
        restored.close()
      }
    }

    // 新增库被篡改时导入必须拒绝（sha 钉住全部库，不只是旧白名单里的库）。
    const costPath = join(outDir, 'cost.sqlite')
    writeFileSync(costPath, Buffer.concat([readFileSync(costPath), Buffer.from([0])]))
    assert.throws(
      () => importArchive({ archiveDir: outDir, dataRoot: join(t.dir, 'tampered') }),
      /cost\.sqlite 的 sha256 校验不通过/,
    )
    assert.equal(existsSync(join(t.dir, 'tampered', 'cost.sqlite')), false, '校验失败时不得落任何字节')
  } finally {
    openJournal?.close()
    t.cleanup()
  }
})
