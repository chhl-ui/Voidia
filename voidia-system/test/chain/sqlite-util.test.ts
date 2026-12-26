/**
 * 统一 SQLite 打开策略与哈希原语：
 * - openSqliteDb 的可写/只读 PRAGMA 政策；
 * - openReadOnlyDb 缺失文件回落 undefined；
 * - sha256File 与 sha256hex 一致（含大文件流式路径）；
 * - jsonlChainHash 与既有 m4-trial 公式逐字节兼容。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openSqliteDb, openReadOnlyDb } from '../../src/chain/sqlite-util.ts'
import { canonicalJson, jsonlChainHash, sha256File, sha256hex, ZERO_HASH } from '../../src/chain/index.ts'
import { makeTmp } from '../support/tmp.ts'

function pragma(db: ReturnType<typeof openSqliteDb>, name: string): unknown {
  const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined
  return row === undefined ? undefined : Object.values(row)[0]
}

test('SU1 可写打开统一 WAL / FULL / foreign_keys / busy_timeout=5000', () => {
  const t = makeTmp('voidia-sqlite-open-')
  try {
    const db = openSqliteDb(t.db('policy.sqlite'))
    try {
      assert.equal(String(pragma(db, 'journal_mode')).toLowerCase(), 'wal')
      assert.equal(Number(pragma(db, 'synchronous')), 2, 'synchronous 应为 FULL(2)')
      assert.equal(Number(pragma(db, 'foreign_keys')), 1)
      assert.equal(Number(pragma(db, 'busy_timeout')), 5000)
    } finally {
      db.close()
    }
  } finally {
    t.cleanup()
  }
})

test('SU2 显式 wal:false / secureDelete / exclusiveLocking 保留特例库语义', () => {
  const t = makeTmp('voidia-sqlite-exclusive-')
  try {
    const db = openSqliteDb(t.db('journal.sqlite'), {
      wal: false,
      secureDelete: true,
      exclusiveLocking: true,
    })
    try {
      assert.equal(String(pragma(db, 'journal_mode')).toLowerCase(), 'delete')
      assert.equal(String(pragma(db, 'locking_mode')).toLowerCase(), 'exclusive')
      assert.equal(Number(pragma(db, 'secure_delete')), 1)
      assert.equal(Number(pragma(db, 'busy_timeout')), 5000)
    } finally {
      db.close()
    }
  } finally {
    t.cleanup()
  }
})

test('SU3 只读打开与缺失文件回落', () => {
  const t = makeTmp('voidia-sqlite-readonly-')
  try {
    const missing = t.db('missing.sqlite')
    assert.equal(openReadOnlyDb(missing), undefined)
    const created = openSqliteDb(t.db('data.sqlite'))
    created.exec('CREATE TABLE t (x INTEGER)')
    created.close()

    const ro = openSqliteDb(t.db('data.sqlite'), { readOnly: true })
    try {
      assert.equal(Number(pragma(ro, 'busy_timeout')), 5000)
      assert.throws(() => ro.exec('INSERT INTO t VALUES (1)'))
    } finally {
      ro.close()
    }
    const bestEffort = openReadOnlyDb(t.db('data.sqlite'))
    assert.ok(bestEffort !== undefined)
    bestEffort.close()
  } finally {
    t.cleanup()
  }
})

test('SU4 sha256File 与整文件哈希一致且支持大文件分块', () => {
  const t = makeTmp('voidia-sha256file-')
  try {
    const small = join(t.dir, 'small.bin')
    writeFileSync(small, 'voidia-hash')
    assert.equal(sha256File(small), createHash('sha256').update('voidia-hash').digest('hex'))
    const big = join(t.dir, 'big.bin')
    const buf = Buffer.alloc((1 << 20) + 123, 7)
    writeFileSync(big, buf)
    assert.equal(sha256File(big), createHash('sha256').update(buf).digest('hex'))
  } finally {
    t.cleanup()
  }
})

test('SU5 jsonlChainHash 与既有 m4-trial 公式逐字节兼容', () => {
  const body = { schema: 'prts.m4-trial-event.v1', seq: 1, kind: 'start', atMs: 123 }
  const legacy = sha256hex(`${ZERO_HASH}\n${canonicalJson(body)}`)
  assert.equal(jsonlChainHash(ZERO_HASH, body), legacy)
  // 键顺序不影响结果。
  const reordered = { atMs: 123, kind: 'start', seq: 1, schema: 'prts.m4-trial-event.v1' }
  assert.equal(jsonlChainHash(ZERO_HASH, reordered), legacy)
})
