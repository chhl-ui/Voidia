import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compile, route, collect, type Snapshot } from '../../src/engine/compiler.ts'
import { sha256hex } from '../../src/chain/index.ts'
import { start, setup, input, done, propose, finish, usage, script, lines } from './fixture.ts'
import type { Driver } from '../../src/engine/contracts.ts'

const local = { id: 'local', local: true, tools: true, available: true, window: 4096, price: 0 }
const base: Snapshot = {
  scope: 's', persona: 'Voidia', profile: 'guided', policy: 'v1', toolSchemas: ['append_marker'],
  facts: ['a'], authority: 'a', erasure: 0, history: [], tail: [{ id: 'meter', text: '12:00' }],
  reserve: 256, margin: 64, tailLimit: 512,
}
const render = (changes: Partial<Snapshot> = {}, model = local) => compile({ ...base, ...changes }, model, sha256hex)

test('G04 deterministic four zones and scoped prefix invalidation', () => {
  const a = render()
  assert.deepEqual(render(), a)
  assert.deepEqual(render({ tail: [{ id: 'meter', text: '13:00' }] }).keys.slice(0, 3), a.keys.slice(0, 3))
  assert.notEqual(render({ tail: [] }).keys[3], a.keys[3])
  for (const x of [{ authority: 'b' }, { erasure: 2 }, { scope: 'other' }]) {
    assert.equal(render(x).keys[0], a.keys[0])
    assert.notEqual(render(x).keys[1], a.keys[1])
  }
  for (const x of [{ persona: '普瑞赛斯' }, { toolSchemas: [] }, { profile: 'thin' as const }]) {
    assert.notEqual(render(x).keys[0], a.keys[0])
    assert.match(render(x).zones[0], /approval/)
  }
  assert.notEqual(render({}, { ...local, id: 'other' }).keys[0], a.keys[0])
  assert.throws(() => render({ reserve: 4096 }), /window/)
  assert.throws(() => render({ reserve: NaN }), /window/)
  assert.deepEqual(render({ tailLimit: 0 }).dropped, ['meter'])
  const cloud = { ...local, id: 'cloud', local: false }
  assert.throws(() => route([cloud], { private: true }), /route/)
  assert.throws(() => route([cloud, local], { private: true, selected: 'cloud' }), /route/)
  assert.equal(route([cloud, local], { private: true }).id, 'local')
})

test('G04 middleware dependencies, timeouts and disposal', async () => {
  const log: string[] = []
  const item = (id: string, after: string[] = []) => ({
    id, after, timeoutMs: 500, read: () => { log.push(id); return id }, dispose: () => { log.push('-' + id) },
  })
  const slow = { ...item('slow'), timeoutMs: 10, read: () => new Promise<string>(() => {}) }
  const result = await collect([item('b', ['a']), item('a'), slow])
  assert.deepEqual(result.missing, ['slow'])
  assert.deepEqual(log, ['a', 'b', '-slow', '-b', '-a'])
  await assert.rejects(collect([item('a', ['b']), item('b', ['a'])]), /dependency/)
  await assert.rejects(collect([{ ...slow, required: true }]), /timeout/)
})

test('G04 retries retain plan and separate usage, invalid finish cannot dispatch', async (t) => {
  const tmp = setup()
  const driver = script([usage, usage, { kind: 'retry' }], [{ kind: 'text', text: 'ok' }, usage, finish])
  const h = start(tmp.dir, driver)
  t.after(() => tmp.cleanup(h))
  const result = await h.actor.submit(input)
  assert.equal(result.status, 'completed')
  assert.deepEqual(driver.plans[0].keys, driver.plans[1].keys)
  assert.equal(driver.plans[0].reused, 0)
  assert.equal(driver.plans[1].reused, 3)
  assert.notEqual(driver.plans[0].attemptId, driver.plans[1].attemptId)
  assert.equal(h.usage().input, 20)
  assert.equal(h.ledger.taskForSession(h.sessionId)?.usage.rounds, 1)
})

test('G04 steer cancels stale sampling, followup is queued, interrupt persists', async (t) => {
  const tmp = setup()
  let ready!: () => void
  const gate = new Promise<void>(resolve => { ready = resolve })
  const observed: string[] = []
  const driver: Driver = { async *stream(plan, signal) {
    observed.push(plan.zones[2])
    if (observed.length === 1 || observed.length === 3) {
      ready()
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      yield { kind: 'text', text: 'stale reply' }
      yield* propose
    } else yield* [{ kind: 'text' as const, text: 'ok' }, usage, finish]
  } }
  const h = start(tmp.dir, driver)
  t.after(() => tmp.cleanup(h))
  const visible: string[] = []
  h.actor.onDelta((_id, text) => visible.push(text))
  const first = h.actor.submit(input)
  await gate
  const turnId = h.lookup(input.requestId)!.turnId
  const second = h.actor.submit({ requestId: 'r2', text: 'later' })
  await assert.rejects(h.actor.steer({ expectedTurnId: 'stale', text: 'bad', requestId: 's' }), /stale/)
  await h.actor.steer({ expectedTurnId: turnId, text: 'corrected', requestId: 's' })
  assert.equal((await first).status, 'completed')
  assert.match(observed[1], /corrected/)
  assert.doesNotMatch(observed[1], /later/)
  await new Promise(resolve => setImmediate(resolve))
  const next = h.lookup('r2')!
  await h.actor.interrupt(next.turnId)
  assert.equal((await second).status, 'interrupted')
  assert.equal(observed.length, 3)
  assert.deepEqual(visible, ['ok'])
  assert.equal(h.usage().input, 30, 'late usage still counts after steering and interruption')
  assert.deepEqual(lines(tmp.dir), [])
})
