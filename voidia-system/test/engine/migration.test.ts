import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readSessionTranscriptFromDisk } from '../../src/runtime/cognition/session-table.ts'
import { setup, start, script, finish, usage, input, lines } from './fixture.ts'

function reply(text: string) { return [{ kind: 'text' as const, text }, usage, finish] }

test('G10 old backup plus current erasure and delta: SQLite replay, legacy reader and import agree', async t => {
  const tmp = setup()
  t.after(() => tmp.cleanup())
  const h = start(tmp.dir, script(reply('old secret'), reply('fresh')))
  const source = join(tmp.dir, 'snapshot.jsonl')
  writeFileSync(source, JSON.stringify({ type: 'user/message', data: { message: {
    id: 'u', source: { kind: 'user' }, content: 'legacy' } } }))
  try {
    assert.equal(h.importSnapshot('legacy'), 1)
    await h.actor.submit({ requestId: 'x', text: 'secret' })
    const old = h.migration.backup()
    const target = h.history()[0].seq
    h.erase(h.previewErasure(target))
    await h.actor.submit({ requestId: 'y', text: 'current' })
    assert.match(old, /secret/)
    assert.throws(() => h.migration.restore(old, ''), /watermark/)
    const pin = h.migration.watermark()
    assert.throws(() => h.migration.restore(old.replace('secret', 'tamper'), pin), /digest/)
    const result = h.migration.restore(old, pin)
    assert.ok(result.delta.length)
    assert.deepEqual(result.history.main, h.history())
    assert.deepEqual(result.history.legacy, h.history('legacy'))
    assert.doesNotMatch(JSON.stringify(result), /secret/)
    const turns = readSessionTranscriptFromDisk(result.root, 'main').turns
    assert.deepEqual(turns.map(r => r.text), ['current', 'fresh'])
    assert.deepEqual(readSessionTranscriptFromDisk(result.root, 'legacy').turns.map(r => r.text), ['legacy'])
    const copy = setup()
    try {
      writeFileSync(join(copy.dir, 'snapshot.jsonl'), readFileSync(join(result.root, 'rollback', 'main', 'session.v4.jsonl')))
      const restored = start(copy.dir)
      try {
        assert.equal(restored.importSnapshot('restored'), 2)
        assert.equal(restored.importSnapshot('restored'), 0)
        assert.deepEqual(restored.history('restored').map(m => m.text), ['current', 'fresh'])
        assert.deepEqual(lines(copy.dir), [])
      } finally { restored.close() }
    } finally { copy.cleanup() }
    h.erase(h.previewErasure())
    assert.equal(existsSync(result.root), false)
    assert.throws(() => h.migration.restore(old, pin), /watermark/)
    const gone = h.migration.restore(old, h.migration.watermark())
    assert.deepEqual(gone.history.main, [])
    assert.doesNotMatch(JSON.stringify(gone.history), /legacy|secret|fresh/)
    assert.equal(readSessionTranscriptFromDisk(gone.root, 'main').turns.length, 0)
    assert.throws(() => h.importSnapshot('legacy'), /erased/)
  } finally { h.close() }
})

test('G10 no cross-root restore, unsettled approval or replayed effect', async t => {
  const tmp = setup(), other = setup()
  const h = start(tmp.dir), second = start(other.dir)
  t.after(() => { tmp.cleanup(h); other.cleanup(second) })
  const backup = h.migration.backup()
  assert.throws(() => second.migration.restore(backup, second.migration.watermark()), /lineage/)
  const turn = await h.actor.submit(input)
  assert.throws(() => h.migration.backup(), /busy/)
  h.approve(turn.turnId)
  await h.actor.resume(turn.turnId)
  const result = h.migration.restore(backup, h.migration.watermark())
  assert.equal(result.steps[0].status, 'succeeded')
  assert.equal(result.steps.length, 1)
  assert.equal(result.delta.filter(r => r.kind === 'result').length, 1)
  assert.deepEqual(lines(tmp.dir), ['marker'])
  assert.deepEqual(result.history.main, h.history())
})
