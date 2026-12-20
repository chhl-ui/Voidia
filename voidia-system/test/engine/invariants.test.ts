import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { linkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setup, start, input, lines, script, usage, finish, owner, propose, done, call } from './fixture.ts'
import { cap } from '../../src/authority/index.ts'
import { openTrial } from './host.ts'

const answer = [{ kind: 'text' as const, text: 'ok' }, usage, finish]

test('G01 only owner binding of the exact draft allows a fresh proposal, never an automatic write', async t => {
  const tmp = setup()
  const driver = script(propose, propose, done)
  const h = openTrial(tmp.dir, { engine: 'native', driver })
  t.after(() => tmp.cleanup(h))
  const r = await h.actor.submit(input)
  assert.equal(r.reason, 'owner binding required')
  assert.equal((await h.actor.resume(r.turnId)).reason, 'owner binding required')
  assert.equal(driver.plans.length, 1)
  const [draft] = h.ledger.list()
  h.ledger.activate(owner, h.ledger.bindSession(owner, draft, h.sessionId))
  const pending = await h.actor.resume(r.turnId)
  assert.equal(pending.reason, 'approval')
  assert.deepEqual(lines(tmp.dir), [])
  h.approve(r.turnId)
  assert.equal((await h.actor.resume(r.turnId)).status, 'completed')
  assert.deepEqual(lines(tmp.dir), ['marker'])
})

test('G01 modified session body prevents reopen without re-anchoring', async () => {
  const tmp = setup()
  try {
    const h = start(tmp.dir, script(answer))
    try { await h.actor.submit(input) } finally { h.close() }
    const db = new DatabaseSync(tmp.db('data/session.sqlite'))
    try { db.exec("UPDATE payloads SET payload='{}' WHERE seq=1") } finally { db.close() }
    assert.throws(() => start(tmp.dir), /digest/)
  } finally { tmp.cleanup() }
})

test('G02 changed task after approval invalidates the old proposal without spending once', async t => {
  const tmp = setup()
  const h = start(tmp.dir)
  t.after(() => tmp.cleanup(h))
  const p = await h.actor.submit(input)
  h.approve(p.turnId)
  h.ledger.note(owner, h.ledger.taskForSession(h.sessionId)!, 'revised')
  assert.equal((await h.actor.resume(p.turnId)).status, 'blocked')
  assert.equal(h.authority.auditLog.query({ kinds: ['approval.consumed'] }).length, 0)
  assert.deepEqual(lines(tmp.dir), [])
})

test('G02 a revoked grant is not resurrected on a history fork, and a late link cannot redirect approval', async t => {
  const tmp = setup()
  const h = start(tmp.dir, script(answer, propose, done))
  t.after(() => tmp.cleanup(h))
  const grant = h.authority.issueGrant({ subject: 'model', capability: cap.tool(call.name), expiresAt: null, sessionId: h.sessionId })
  await h.actor.submit(input)
  h.authority.revokeGrant(grant, 'expired')
  h.fork('new', h.history().at(-1)!.seq)
  const p = await h.actor.submit({ requestId: 'r2', branch: 'new', text: 'again' })
  assert.equal(p.reason, 'approval')
  h.approve(p.turnId)
  const original = tmp.db('outside')
  writeFileSync(original, 'unrelated')
  linkSync(original, join(tmp.dir, 'workspace', 'result.log'))
  assert.equal((await h.actor.resume(p.turnId)).status, 'blocked')
  assert.deepEqual(lines(tmp.dir), ['unrelated'])
})

test('G02 no second dispatch after an identical effect, distinct call parameters conflict', async t => {
  const tmp = setup()
  const h = start(tmp.dir)
  t.after(() => tmp.cleanup(h))
  const p = await h.actor.submit(input)
  const effect = h.pending(p.turnId)!
  h.approve(p.turnId)
  assert.equal(h.dispatcher.execute(effect), undefined)
  assert.equal(h.dispatcher.execute(effect), undefined)
  assert.throws(() => h.dispatcher.execute({ ...effect, callId: 'another' }), /conflict/)
  assert.equal((await h.actor.resume(p.turnId)).status, 'completed')
  assert.deepEqual(lines(tmp.dir), ['marker'])
  assert.equal(h.authority.auditLog.query({ kinds: ['approval.consumed'] }).length, 1)
})

test('G04 both profiles block before sampling when rounds exhausted', async () => {
  for (const profile of ['guided', 'thin'] as const) {
    const tmp = setup()
    const driver = script(answer)
    const h = openTrial(tmp.dir, { engine: 'native', profile, driver })
    try {
      const d = h.ledger.create(owner, { title: 'bounded', objective: 'one', budget: { maxRounds: 1 }, acceptance: { kind: 'owner-confirm' } })
      h.ledger.bindSession(owner, h.ledger.activate(owner, d), h.sessionId)
      await h.actor.submit(input)
      assert.equal((await h.actor.submit({ requestId: 'r2', text: 'two' })).reason, 'budget')
      assert.equal(driver.plans.length, 1)
    } finally { tmp.cleanup(h) }
  }
})

test('G04 script failure cannot leak provider errors into history or block reasons', async t => {
  const tmp = setup()
  const host = start(tmp.dir, { async *stream() { throw Error('sensitive-provider-exception') } })
  t.after(() => tmp.cleanup(host))
  const r = await host.actor.submit(input)
  assert.equal(r.status, 'blocked')
  assert.doesNotMatch(JSON.stringify(host.journal.events()), /sensitive-provider-exception/)
})

test('G05 imported content is view-only, checked for duplicates and sequence gaps', t => {
  const tmp = setup()
  const h = start(tmp.dir)
  t.after(() => tmp.cleanup(h))
  const msg = { type: 'user/message', seq: 1, data: { message: { id: 'q', source: { kind: 'user' }, content: 'one' } } }
  for (const extra of [{ ...msg, seq: 2 }, { ...msg, seq: 4 }, { type: 'foreign', seq: 2 }]) {
    writeFileSync(tmp.db('snapshot.jsonl'), [msg, extra].map(x => JSON.stringify(x)).join('\n'))
    assert.throws(() => h.importSnapshot('legacy'), /quarantine/)
    assert.deepEqual(h.history('legacy'), [])
  }
})

test('G04 conflicting driver usage blocks with usage conflict reason', async t => {
  const tmp = setup()
  const host = start(tmp.dir, {
    async *stream() {
      yield { kind: 'usage', input: 10, output: 5 }
      yield { kind: 'usage', input: 11, output: 5 }
      yield { kind: 'text', text: 'ok' }
      yield { kind: 'finish', reason: 'stop' }
    },
  })
  t.after(() => tmp.cleanup(host))
  const r = await host.actor.submit(input)
  assert.equal(r.status, 'blocked')
  assert.equal(r.reason, 'usage conflict')
})
