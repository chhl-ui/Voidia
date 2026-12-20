import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { SessionJournal } from '../../src/runtime/native/journal.ts'
import { OwnerV2EventBus } from '../../src/runtime/native/owner-v2-bus.ts'
import { makeTmp } from '../support/tmp.ts'

test('OwnerV2EventBus sets PRAGMA busy_timeout=5000 and survives brief write contention', async () => {
  const tmp = makeTmp('voidia-bus-busy-')
  const dbPath = join(tmp.dir, 'owner-v2.sqlite')
  const bus = new OwnerV2EventBus(dbPath)
  try {
    // Hold an IMMEDIATE write lock on a separate worker thread for ~200ms.
    // Without busy_timeout, bus.append() throws SQLITE_BUSY immediately.
    const lockReady = new Promise<void>((resolve, reject) => {
      const worker = new Worker(
        `
        const { DatabaseSync } = require('node:sqlite');
        const { parentPort, workerData } = require('node:worker_threads');
        const db = new DatabaseSync(workerData.dbPath);
        db.exec('PRAGMA journal_mode=WAL; BEGIN IMMEDIATE;');
        parentPort.postMessage('locked');
        setTimeout(() => {
          try {
            db.exec("INSERT INTO owner_meta(key, value) VALUES ('lock_test', '1'); COMMIT;");
          } finally {
            db.close();
          }
          parentPort.postMessage('done');
        }, 200);
        `,
        { eval: true, workerData: { dbPath } },
      )
      worker.on('message', (msg) => {
        if (msg === 'locked') {
          try {
            const res = bus.append({
              sourceKey: 's:busy:1',
              sessionId: 'sess-1',
              branchId: 'main',
              turnId: 't1',
              kind: 'input.accepted',
              payload: { requestId: 'r1', text: 'after-lock', branch: 'main' },
            })
            assert.equal(res.inserted, true)
            assert.equal(bus.headSeq(), 1)
          } catch (err) {
            reject(err)
          }
        } else if (msg === 'done') {
          resolve()
        }
      })
      worker.on('error', reject)
    })
    await lockReady
  } finally {
    bus.close()
    tmp.cleanup()
  }
})

test('OwnerV2EventBus attachJournal batches multi-hundred-event commits atomically and notifies post-COMMIT idempotently', () => {
  const tmp = makeTmp('voidia-bus-batch-')
  const dbPath = join(tmp.dir, 'owner-v2.sqlite')
  const journalPath = join(tmp.dir, 'session.sqlite')
  const bus = new OwnerV2EventBus(dbPath)
  const observer = new DatabaseSync(dbPath)
  const journal = new SessionJournal(journalPath, true)
  try {
    const observedAtListener: Array<{ seq: number; rowCount: number }> = []
    const unsubCommit = bus.onCommit((seq) => {
      const cnt = observer.prepare('SELECT COUNT(*) AS n FROM owner_events').get() as { n: number }
      observedAtListener.push({ seq, rowCount: cnt.n })
    })

    const entries = Array.from({ length: 250 }, (_, i) => ({
      kind: 'accepted' as const,
      turnId: `turn-${i}`,
      requestId: `req-${i}`,
      text: `msg-${i}`,
      branch: 'main',
    }))
    const detach = bus.attachJournal('sess-batch', journal)
    assert.equal(bus.headSeq(), 0)

    journal.commit(journal.head(), entries)
    assert.equal(bus.headSeq(), 250)
    assert.equal(observedAtListener.length, 250)
    // All 250 rows are committed in ONE transaction before any commit listener fires.
    assert.equal(observedAtListener[0]!.rowCount, 250)
    assert.equal(observedAtListener[249]!.rowCount, 250)

    // Re-attaching the same journal is strictly idempotent.
    observedAtListener.length = 0
    const detach2 = bus.attachJournal('sess-batch', journal)
    assert.equal(bus.headSeq(), 250)
    assert.equal(observedAtListener.length, 0)

    detach2()
    detach()
    unsubCommit()
  } finally {
    journal.close()
    observer.close()
    bus.close()
    tmp.cleanup()
  }
})
