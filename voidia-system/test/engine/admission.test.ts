import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, writeFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { Authority, cap } from '../../src/authority/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { openTrial } from './host.ts'
import { setup, start, call, propose, input, script, lines, done, owner } from './fixture.ts'

test('G01 only isolated native roots, verified K5, registered guard and successful recovery can open', (t) => {
  const tmp = setup()
  t.after(() => tmp.cleanup())
  const options = { engine: 'native', driver: script() }
  const boot = () => openTrial(tmp.dir, options)
  assert.throws(() => openTrial(tmp.dir, { ...options, engine: 'other' }), /engine/)
  assert.throws(() => openTrial(process.cwd(), options), /isolated/)
  const missing = t.mock.method(Authority.prototype, 'guard', () => undefined)
  try {
    Object.defineProperty(Authority.prototype, 'guard', { value: undefined, configurable: true })
    assert.throws(boot, /guard/)
  } finally { missing.mock.restore() }
  const fail = t.mock.method(Ledger.prototype, 'recoverOnStartup', () => { throw Error('recovery failed') })
  assert.throws(boot, /recovery failed/)
  fail.mock.restore()
  const h = boot()
  try {
    assert.throws(boot, /locked|writer/)
    assert.throws(() => h.ledger.bindSession({ kind: 'model', sessionId: h.sessionId },
      h.ledger.create(owner, { title: 'x', objective: 'x', acceptance: { kind: 'owner-confirm' } }), h.sessionId), /FORBIDDEN|model/)
  } finally { h.close() }
  const manifest = tmp.db('data/manifest.json')
  writeFileSync(manifest, readFileSync(manifest, 'utf8') + ' ')
  assert.throws(boot, /integrity/)
})

test('G01 invalid existing K1 is never repaired or recreated', (t) => {
  const tmp = setup()
  t.after(() => tmp.cleanup())
  const db = new DatabaseSync(tmp.db('data/core.sqlite'))
  db.exec('DROP TABLE ledger_events')
  db.close()
  assert.throws(() => start(tmp.dir), /missing table/)
  const check = new DatabaseSync(tmp.db('data/core.sqlite'), { readOnly: true })
  try { assert.throws(() => check.prepare('SELECT * FROM ledger_events'), /no such table/) }
  finally { check.close() }
})

for (const outcome of ['run', 'recorded', 'unknown', 'throw'] as const) {
  test('G02 P1 only run reaches the external target / ' + outcome, async (t) => {
    const tmp = setup()
    const h = start(tmp.dir)
    t.after(() => tmp.cleanup(h))
    const p = await h.actor.submit(input)
    assert.equal(p.status, 'blocked')
    assert.equal(p.reason, 'approval')
    h.approve(p.turnId)
    const guard = t.mock.method(h.authority, 'guard')
    const original = h.ledger.beginStep.bind(h.ledger)
    t.mock.method(h.ledger, 'beginStep', (...args: Parameters<Ledger['beginStep']>) => {
      if (outcome === 'throw') throw Error('storage')
      if (outcome === 'run') return original(...args)
      return { kind: outcome, step: { ...args[2], taskId: args[1], status: outcome === 'unknown' ? 'unknown' : 'succeeded' } }
    })
    const r = await h.actor.resume(p.turnId)
    assert.equal(guard.mock.callCount(), 1)
    assert.equal(lines(tmp.dir).length, outcome === 'run' ? 1 : 0)
    if (outcome === 'run') {
      assert.equal(r.status, 'completed')
      assert.equal(h.ledger.taskForSession(h.sessionId)?.phase, 'verifying')
      assert.deepEqual(await h.actor.submit(input), r)
      assert.deepEqual(lines(tmp.dir), ['marker'])
      await assert.rejects(h.actor.submit({ ...input, text: 'changed' }), /conflict/)
    } else assert.equal(r.status, 'blocked')
  })
}

test('G02 revoked grant, readonly, substituted args and stale approval fail closed', async (t) => {
  const tmp = setup()
  const h = start(tmp.dir)
  t.after(() => tmp.cleanup(h))
  const p = await h.actor.submit(input)
  const grant = h.authority.issueGrant({ subject: 'model', capability: cap.tool(call.name), expiresAt: null, sessionId: h.sessionId })
  h.authority.revokeGrant(grant, 'test')
  assert.equal((await h.actor.resume(p.turnId)).reason, 'approval')
  h.approve(p.turnId)
  assert.throws(() => h.approve(p.turnId), /approval/)
  const effect = h.pending(p.turnId)!
  assert.ok(effect.marker)
  assert.throws(() => h.dispatcher.execute({ ...effect, marker: 'changed' }), /conflict/)
  h.close()
  const ro = openTrial(tmp.dir, { engine: 'native', driver: script(done), readOnly: true })
  try {
    assert.equal((await ro.actor.resume(p.turnId)).status, 'blocked')
    assert.deepEqual(lines(tmp.dir), [])
  } finally { ro.close() }
})

for (const fault of ['truncated', 'unknown', 'escape', 'extra', 'symlink', 'unbound']) {
  test('G02 refuses ' + fault + ' before writing', async (t) => {
    const tmp = setup()
    const c = structuredClone(call)
    if (fault === 'unknown') c.name = 'bindSession'
    if (fault === 'escape') c.args.path = '../core.sqlite'
    if (fault === 'extra') Object.assign(c.args, { actor: owner })
    if (fault === 'symlink') symlinkSync(tmp.db('data'), join(tmp.dir, 'workspace', 'result.log'), 'junction')
    const driver = script([{ kind: 'call', ...c }, ...propose.slice(1, fault === 'truncated' ? 2 : 3)])
    const h = fault === 'unbound' ? openTrial(tmp.dir, { engine: 'native', driver }) : start(tmp.dir, driver)
    t.after(() => tmp.cleanup(h))
    const result = await h.actor.submit(input)
    assert.equal(result.status, 'blocked')
    assert.notEqual(result.reason, 'approval')
    assert.equal(h.ledger.taskForSession(h.sessionId)?.usage.rounds ?? 0, 0)
    if (fault === 'unbound') {
      assert.equal(h.ledger.taskForSession(h.sessionId), undefined)
      assert.deepEqual(h.ledger.list().map(t => t.phase), ['draft'])
      assert.equal(result.reason, 'owner binding required')
    }
    if (fault !== 'symlink') assert.deepEqual(lines(tmp.dir), [])
  })
}
