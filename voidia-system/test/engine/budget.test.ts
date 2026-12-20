import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setup, start, script, finish, usage, input, propose } from './fixture.ts'
import type { Driver } from '../../src/engine/contracts.ts'

const answer = [{ kind: 'text' as const, text: 'ok' }, usage, usage, finish]
const metered = { input: 10, output: 5 }
const waitForAbort: Driver = { async *stream(_, signal) {
  if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
  yield* answer
} }

test('G08 two workers contend for the last reservation, only one can sample, cancelled usage settles once', async t => {
  const tmp = setup()
  const h = start(tmp.dir)
  t.after(() => tmp.cleanup(h))
  const a = h.jobs.create(h.sessionId, 'private')
  const b = h.jobs.create(h.sessionId, 'benchmark')
  const task = h.ledger.taskForSession(h.sessionId)!
  h.ledger.setBudget(task, { maxCostUsd: 0.004096, maxRounds: 1 })
  const first = h.jobs.run(a, waitForAbort, 'private prompt')
  const other = script(answer)
  await assert.rejects(h.jobs.run(b, other, 'second'), /budget/)
  assert.equal(other.plans.length, 0)
  assert.throws(() => h.jobs.release(a), /busy/)
  assert.throws(() => h.close(), /busy/)
  assert.equal((await h.actor.submit(input)).reason, 'budget')
  h.jobs.cancel(a)
  const result = await first
  assert.equal(result.status, 'interrupted')
  assert.equal(h.jobs.report(result.attemptId, metered), false)
  assert.throws(() => h.jobs.report(result.attemptId, { ...metered, input: 9 }), /conflict/)
  const actual = h.ledger.get(task.id).usage
  assert.equal(actual.rounds, 1)
  assert.equal(actual.costUsd, 0.000015)
  assert.equal(h.usage().input, 10)
  assert.doesNotMatch(JSON.stringify(h.journal.events()), /private prompt/)
  assert.ok(h.authority.isSubagentSession(a))
})

test('G08 missing usage survives restart, late report settles parent, same child resumes and releases', async t => {
  const tmp = setup()
  let h = start(tmp.dir)
  t.after(() => tmp.cleanup(h))
  const child = h.jobs.create(h.sessionId, 'private')
  const d = script([{ kind: 'text', text: 'unpaid' }, finish])
  const r = await h.jobs.run(child, d, 'pending')
  assert.equal(r.status, 'blocked')
  assert.equal(r.text, undefined)
  h.close()
  h = start(tmp.dir)
  await assert.rejects(h.jobs.run(child, script(answer), 'again'), /pending/)
  assert.throws(() => h.jobs.release(child), /pending/)
  assert.equal(h.jobs.report(r.attemptId, metered), true)
  assert.equal(h.jobs.report(r.attemptId, metered), false)
  const next = await h.jobs.run(child, script(answer), 'again')
  assert.equal(next.status, 'completed')
  assert.equal(next.text, 'ok')
  assert.ok(!h.authority.isSubagentSession(child))
  assert.equal(h.ledger.taskForSession(h.sessionId)?.usage.rounds, 2)
  assert.equal(h.usage().output, 10)
})

test('G08 loss between K1 and receipt recovers exactly once without another request', async t => {
  const tmp = setup()
  let h = start(tmp.dir)
  t.after(() => tmp.cleanup(h))
  const child = h.jobs.create(h.sessionId, 'private')
  const charge = h.ledger.chargeUsage.bind(h.ledger)
  t.mock.method(h.ledger, 'chargeUsage', (...args: Parameters<typeof charge>) => {
    charge(...args)
    throw Error('lost receipt')
  })
  await assert.rejects(h.jobs.run(child, script(answer), 'question'), /lost receipt/)
  h.close()
  h = start(tmp.dir)
  assert.equal(h.ledger.taskForSession(h.sessionId)?.usage.rounds, 1)
  assert.equal(h.usage().input, 10)
  assert.equal(h.ledger.verifyChain().ok, true)
  assert.equal((await h.jobs.run(child, script(answer), 'retry')).status, 'completed')
  assert.equal(h.ledger.taskForSession(h.sessionId)?.usage.rounds, 2)
})

test('G08 budget reduction aborts siblings, prevents new calls and still meters late frames', async t => {
  const tmp = setup()
  const h = start(tmp.dir)
  t.after(() => tmp.cleanup(h))
  const a = h.jobs.create(h.sessionId, 'private')
  const b = h.jobs.create(h.sessionId, 'private')
  const first = h.jobs.run(a, waitForAbort, 'one')
  const second = h.jobs.run(b, waitForAbort, 'two')
  const task = h.ledger.taskForSession(h.sessionId)!
  const since = Date.now()
  h.ledger.setBudget(task, { maxCostUsd: 0.000030 })
  const results = await Promise.all([first, second])
  assert.ok(Date.now() - since < 2000, 'budget cancellation must beat the worker deadline')
  assert.deepEqual(results.map(r => r.status), ['interrupted', 'interrupted'])
  assert.equal(h.usage().input, 20)
  assert.equal(h.ledger.get(task.id).usage.rounds, 2)
  await assert.rejects(h.jobs.run(a, script(answer), 'again'), /budget/)
})

test('G08 worker model cannot request effects, claim completion or spawn another worker', async t => {
  const tmp = setup()
  const h = start(tmp.dir)
  t.after(() => tmp.cleanup(h))
  const a = h.jobs.create(h.sessionId, 'private')
  const driver = script(propose)
  const result = await h.jobs.run(a, driver, 'propose')
  assert.equal(result.status, 'blocked')
  assert.doesNotMatch(driver.plans[0].zones[0], /append_marker|subtask|fanout|explore_start/)
  assert.equal(h.ledger.steps(h.ledger.taskForSession(h.sessionId)!.id).length, 0)
  assert.equal(h.usage().input, 10)
})

test('G08 disposal drains active requests, continues past failure, closes stores and rejects new work', async t => {
  const tmp = setup()
  const h = start(tmp.dir)
  t.after(() => tmp.cleanup(h))
  const a = h.jobs.create(h.sessionId, 'private')
  const p = h.jobs.run(a, waitForAbort, 'one')
  const order: string[] = []
  const close = h.journal.close.bind(h.journal)
  t.mock.method(h.journal, 'close', () => { order.push('journal'); close() })
  h.onDispose('hooks', () => { order.push('hook'); throw Error('detach failed') })
  h.onDispose('schedulers', async () => { await Promise.resolve(); order.push('memory scheduler') })
  h.onDispose('memory', () => { order.push('memory') })
  h.onDispose('cost', () => { order.push('cost') })
  h.onDispose('ctx', () => { order.push('ctx') })
  const disposing = h.dispose()
  await assert.rejects(h.actor.submit(input), /closed/)
  await assert.rejects(disposing, /detach failed/)
  assert.equal((await p).status, 'interrupted')
  assert.deepEqual(order, ['hook', 'memory scheduler', 'memory', 'cost', 'journal', 'ctx'])
  await h.dispose()
  const reopened = start(tmp.dir)
  try { assert.equal(reopened.usage().input, 10) } finally { reopened.close() }
})

test('G08 an unreported primary request cannot commit a response or trigger an effect', async t => {
  const tmp = setup()
  const h = start(tmp.dir, script([{ kind: 'text', text: 'missing usage' }, finish]))
  t.after(() => tmp.cleanup(h))
  assert.equal((await h.actor.submit(input)).status, 'blocked')
  assert.equal(h.ledger.taskForSession(h.sessionId)!.usage.rounds, 0)
  assert.deepEqual(h.history().map(m => m.text), [input.text])
})

test('G08 closing an active primary drains it before releasing the journal lease', async t => {
  const tmp = setup()
  const h = start(tmp.dir, waitForAbort)
  t.after(() => tmp.cleanup(h))
  const p = h.actor.submit(input)
  await new Promise(resolve => setImmediate(resolve))
  assert.throws(() => h.close(), /active/)
  await h.dispose()
  assert.equal((await p).status, 'interrupted')
  const resumed = start(tmp.dir, script(answer))
  try {
    const id = resumed.lookup(input.requestId)!.turnId
    assert.equal((await resumed.actor.resume(id)).status, 'completed')
    assert.equal(resumed.usage().input, 20)
  } finally { resumed.close() }
})

test('G08 conflicting usage keeps the reservation until explicit reconciliation', async t => {
  const tmp = setup()
  const h = start(tmp.dir)
  t.after(() => tmp.cleanup(h))
  const child = h.jobs.create(h.sessionId, 'private')
  const driver = script([usage, { kind: 'usage', input: 30, output: 9 }, finish])
  const r = await h.jobs.run(child, driver, 'conflict')
  assert.equal(r.status, 'blocked')
  await assert.rejects(h.jobs.run(child, script(answer), 'retry'), /pending/)
  assert.equal(h.jobs.report(r.attemptId, { input: 30, output: 9 }), true)
  assert.equal(h.usage().input, 30)
  assert.equal(h.ledger.taskForSession(h.sessionId)?.usage.rounds, 1)
})

test('G08 pending primary approval keeps its round and cannot be stranded by a new worker', async t => {
  const tmp = setup()
  const h = start(tmp.dir)
  t.after(() => tmp.cleanup(h))
  const task = h.ledger.taskForSession(h.sessionId)!
  h.ledger.setBudget(task, { maxRounds: 1 })
  const child = h.jobs.create(h.sessionId, 'private')
  const request = await h.actor.submit(input)
  assert.equal(request.reason, 'approval')
  h.approve(request.turnId)
  const worker = script(answer)
  await assert.rejects(h.jobs.run(child, worker, 'competing'), /foreground busy/)
  assert.equal(worker.plans.length, 0)
  assert.equal((await h.actor.resume(request.turnId)).status, 'completed')
  assert.equal(h.ledger.get(task.id).usage.rounds, 1)
})
