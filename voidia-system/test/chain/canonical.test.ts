import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import {
  ZERO_HASH,
  appendChained,
  canonicalJson,
  chainHash,
  eventHash,
  sha256hex,
  verifyChainRows,
} from '../../src/chain/index.ts'

test('canonicalJson sorts keys recursively and drops undefined object properties', () => {
  assert.equal(canonicalJson(undefined), 'null')
  assert.equal(canonicalJson(null), 'null')
  assert.equal(canonicalJson({ b: 2, a: 1, skip: undefined }), '{"a":1,"b":2}')
  assert.equal(
    canonicalJson([{ z: 1, a: { d: 4, c: 3, u: undefined } }, undefined]),
    '[{"a":{"c":3,"d":4},"z":1},null]',
  )
})

test('chainHash and eventHash are deterministic and independent of key order', () => {
  const h1 = chainHash(ZERO_HASH, { b: 2, a: 1 })
  const h2 = chainHash(ZERO_HASH, { a: 1, b: 2 })
  assert.equal(h1, h2)
  assert.equal(h1, sha256hex(ZERO_HASH + '{"a":1,"b":2}'))

  const e1 = { seq: 1, task_id: 't1', revision: 1, kind: 'task.created', actor: { kind: 'owner' }, payload: { y: 2, x: 1 }, ts: 10 }
  const e2 = { seq: 1, task_id: 't1', revision: 1, kind: 'task.created', actor: { kind: 'owner' }, payload: { x: 1, y: 2 }, ts: 10 }
  assert.equal(eventHash(e1, ZERO_HASH), eventHash(e2, ZERO_HASH))
})

test('appendChained and verifyChainRows chain sequentially and detect tampering', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE ev (seq INTEGER PRIMARY KEY, val TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL)')
    const r1 = appendChained(db, 'ev', { val: 'first' }, (f) => ({
      seq: f.seq as number, val: 'first', prev_hash: f.prev_hash as string, hash: f.hash as string,
    }))
    const r2 = appendChained(db, 'ev', { val: 'second' }, (f) => ({
      seq: f.seq as number, val: 'second', prev_hash: f.prev_hash as string, hash: f.hash as string,
    }))
    assert.equal(r1.seq, 1)
    assert.equal(r1.prev_hash, ZERO_HASH)
    assert.equal(r2.seq, 2)
    assert.equal(r2.prev_hash, r1.hash)

    const seen: number[] = []
    const rows = () => db.prepare('SELECT seq, val, prev_hash, hash FROM ev ORDER BY seq').iterate() as Iterable<{
      seq: number; val: string; prev_hash: string; hash: string
    }>
    const ok = verifyChainRows(rows(), (r) => ({ seq: r.seq, val: r.val }), (ev) => seen.push(ev.seq))
    assert.deepEqual(ok, { ok: true, events: 2 })
    assert.deepEqual(seen, [1, 2])

    db.exec("UPDATE ev SET val = 'tampered' WHERE seq = 2")
    const bad = verifyChainRows(rows(), (r) => ({ seq: r.seq, val: r.val }))
    assert.deepEqual(bad, { ok: false, brokenAtSeq: 2 })
  } finally {
    db.close()
  }
})
