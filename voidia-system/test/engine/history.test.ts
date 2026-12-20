import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync } from 'node:fs'
import { attachAssembly } from '../../src/runtime/context/assembly.ts'
import { attachRuntimeMeterInjection, createSessionMeterTracker } from '../../src/runtime/context/runtime-meter-inject.ts'
import { setup, start, script, input, finish, usage } from './fixture.ts'

test('G05 pending deletion closes the failed writer and finishes before the next reader', async t => {
  const tmp = setup()
  t.after(() => tmp.cleanup())
  const h = start(tmp.dir, script([{ kind: 'text', text: 'derived' }, usage, finish]))
  try {
    await h.actor.submit(input)
    const plan = h.previewErasure(h.history()[0].seq)
    t.mock.method(h.journal, 'commit', () => { throw Error('disk failure') })
    assert.throws(() => h.erase(plan), /disk failure/)
    assert.deepEqual(h.history(), [])
  } finally { h.close() }
  const next = start(tmp.dir)
  try {
    assert.deepEqual(next.history(), [])
    assert.equal(next.authority.auditLog.query({ kinds: ['deletion.completed'] }).length, 1)
  } finally { next.close() }
})

test('G05 forget one message, purge dependent answers across forks, keep other inputs and prevent replay', async t => {
  const tmp = setup()
  t.after(() => tmp.cleanup())
  const answer = (text: string) => [{ kind: 'text' as const, text }, usage, finish]
  const h = start(tmp.dir, script(answer('first'), answer('derived secret'), answer('inherited secret')))
  try {
    await h.actor.submit(input)
    const confidential = { requestId: 'second', text: 'private secret' }
    await h.actor.submit(confidential)
    const target = h.history().at(-2)!.seq
    const old = h.previewErasure(target)
    h.fork('other', h.history().at(-1)!.seq)
    await h.actor.submit({ requestId: 'third', text: 'independent input', branch: 'other' })
    assert.throws(() => h.erase(old), /stale/)
    const plan = h.previewErasure(target)
    assert.equal(plan.count, 3)
    const id = h.erase(plan)
    assert.ok(h.authority.auditLog.deletion(id).completed)
    assert.doesNotMatch(JSON.stringify(h.journal.events()), /secret/)
    assert.deepEqual(h.history().map(m => m.text), [input.text, 'first'])
    await assert.rejects(h.actor.submit(confidential), /erased/)
  } finally { h.close() }
  const again = start(tmp.dir, script(answer('fresh')))
  try {
    assert.deepEqual(again.history('other').map(m => m.text), [input.text, 'first', 'independent input'])
    assert.doesNotMatch(JSON.stringify(again.journal.events()), /secret/)
    assert.equal((await again.actor.submit({ requestId: 'fourth', text: 'new' })).status, 'completed')
    assert.equal(again.ledger.taskForSession(again.sessionId)?.usage.rounds, 4)
  } finally { again.close() }
})

function bus() {
  const callbacks = new Map<string, Function>()
  return { callbacks, on(name: string, fn: Function) {
    callbacks.set(name, fn)
    return () => { callbacks.delete(name) }
  } }
}
for (const mode of ['normal', 'disabled', 'throw']) {
  test('G05 P2 DSH meter, provenance, quarantined tails and idempotent import / ' + mode, async (t) => {
    const tmp = setup()
    const h = start(tmp.dir)
    t.after(() => tmp.cleanup(h))
    const a = bus(), b = bus()
    const outer = attachAssembly(a, mode === 'disabled' ? {} : { onEphemeralTail: () => {
      if (mode === 'throw') throw Error('fixture')
    } })
    const meter = attachRuntimeMeterInjection(b, { tracker: createSessionMeterTracker(), progressReminderEnabled: false })
    t.after(() => { meter.dispose(); outer.dispose() })
    const step = { agent: { session: { id: 'legacy' } }, turn: 1, step: 1 }
    const decision = await a.callbacks.get('agent/pre-step')!(step, () =>
      b.callbacks.get('agent/pre-step')!(step, async () => ({ kind: 'enter', messages: [] })))
    assert.equal(decision.messages.length, mode === 'normal' ? 0 : 1)
    const msgs = [{ id: 'real-user', source: { kind: 'user' }, content: 'control' },
      { id: 'unknown', source: { kind: 'unverified' }, content: 'control' },
      { id: 'context', source: { kind: 'runtime-context' }, content: 'control' }, ...decision.messages]
    const jsonl = msgs.map((message, i) => JSON.stringify({ seq: i + 1, type: 'user/message', data: { message } })).join('\n')
    const file = tmp.db('snapshot.jsonl')
    writeFileSync(file, jsonl + '\n{')
    assert.throws(() => h.importSnapshot('legacy'), /quarantine/)
    assert.deepEqual(h.history('legacy'), [])
    writeFileSync(file, jsonl)
    assert.equal(h.importSnapshot('legacy'), 1)
    assert.equal(h.importSnapshot('legacy'), 0)
    assert.equal(readFileSync(file, 'utf8'), jsonl)
    assert.deepEqual(h.history('legacy').map(m => m.text), ['control'])
    assert.deepEqual(h.history(), [])
    writeFileSync(file, jsonl + '\n{}')
    assert.throws(() => h.importSnapshot('legacy'), /changed|quarantine/)
  })
}

test('G05 branch from committed node, stale CAS, deletion covers branches, replay and reopen', async (t) => {
  const tmp = setup()
  t.after(() => tmp.cleanup())
  const response = [{ kind: 'text' as const, text: 'answer' }, usage, finish]
  const h = start(tmp.dir, script(response, response))
  try {
    await h.actor.submit(input)
    const point = h.history().at(-1)!.seq
    h.fork('correction', point)
    await h.actor.submit({ requestId: 'next', text: 'correction', branch: 'correction' })
    assert.deepEqual(h.history('correction').map(m => m.text), [input.text, 'answer', 'correction', 'answer'])
    assert.deepEqual(h.history().map(m => m.text), [input.text, 'answer'])
    assert.throws(() => h.journal.commit(0, []), /stale/)
    assert.throws(() => h.fork('bad', 99999), /parent/)
    const preview = h.previewErasure()
    assert.ok(preview.count >= 4)
    const id = h.erase(preview)
    assert.ok(h.authority.auditLog.deletion(id).completed)
    assert.deepEqual(h.history('correction'), [])
    assert.doesNotMatch(JSON.stringify(h.journal.events()), /写一行|answer/)
  } finally { h.close() }
  const again = start(tmp.dir)
  try {
    assert.deepEqual(again.history(), [])
    assert.deepEqual(again.history('correction'), [])
    await assert.rejects(again.actor.submit(input), /erased/)
  } finally { again.close() }
})
