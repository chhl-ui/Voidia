import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openTrial } from './host.ts'
import { setup, script, finish, usage, propose, start, input } from './fixture.ts'
import { headroomForWindow, resolveCompactionBudget } from '../../src/runtime/context/compaction-budget.ts'
import { compile, pressure } from '../../src/engine/compiler.ts'

const long = 'aurora orbital constraints ' + '星图'.repeat(4470)
const ok = [{ kind: 'text' as const, text: 'confirmed' }, usage, finish]
const summary = '已确认轨道参数，后续需要保留校正记录与单位，使用原测量数据。'.repeat(4)
const ask = { text: 'aurora', requestId: 'recall' }
const seed = { text: long, requestId: 'seed' }

test('G06 compressed request recalls real indexed evidence, replay and deletion follow source nodes', async t => {
  const tmp = setup()
  const driver = script(ok, ok, ok, ok)
  let h = openTrial(tmp.dir, { engine: 'native', driver })
  t.after(() => tmp.cleanup(h))
  await h.actor.submit(seed)
  await h.actor.submit(ask)
  const plan = driver.plans[1]
  assert.match(plan.zones[2], /"summary"/)
  assert.match(plan.zones[3], /memory.*aurora orbital/)
  assert.ok(plan.estimatedTokens <= 32768 - 2048 - 1024)
  assert.equal(h.history()[0].text, long)
  const seq = h.history()[0].seq
  h.close()
  h = openTrial(tmp.dir, { engine: 'native', driver })
  await h.actor.submit({ ...ask, requestId: 'again' })
  assert.match(driver.plans[2].zones[3], /aurora orbital/)
  assert.equal(h.journal.events().filter(e => e.kind === 'summary').length, 1)
  h.erase(h.previewErasure(seq))
  h.close()
  h = openTrial(tmp.dir, { engine: 'native', driver })
  await h.actor.submit({ ...ask, requestId: 'last' })
  assert.doesNotMatch(JSON.stringify([driver.plans[3], h.journal.events()]), /orbital|星图/)
})

test('G06 both personas isolate history, forks and recall without changing K1 or authority', async t => {
  const tmp = setup()
  const driver = script(ok, ok, ok)
  let h = start(tmp.dir, driver)
  t.after(() => tmp.cleanup(h))
  await h.actor.submit(seed)
  const before = h.ledger.taskForSession(h.sessionId)
  h.fork('fork', h.history().at(-1)!.seq)
  h.switchPersona('priestess')
  assert.deepEqual(h.ledger.taskForSession(h.sessionId), before)
  h.close()
  h = openTrial(tmp.dir, { engine: 'native', driver, profile: 'thin' })
  await h.actor.submit({ ...ask, branch: 'fork' })
  assert.match(driver.plans[1].zones[0], /普瑞赛斯.*mandatory/)
  assert.doesNotMatch(JSON.stringify(driver.plans[1]), /orbital|星图/)
  h.switchPersona('voidia')
  await h.actor.submit({ ...ask, branch: 'fork', requestId: 'again' })
  assert.equal(driver.plans[2].reused, 0)
  assert.match(driver.plans[2].zones[3], /aurora orbital/)
  assert.deepEqual(h.authority.activeGrants(), [])
})

test('G06 invalid or truncated summaries never replace history and hard overflow blocks sampling', async () => {
  for (const bad of [{ text: '' }, { text: '先看看' }, { text: summary, truncated: true },
    { text: summary, hasToolCall: true }, { text: summary + '<tool_call>' }, { text: summary, source: 'broken' }]) {
    const tmp = setup()
    const driver = script(ok, ok, ok)
    const h = openTrial(tmp.dir, { engine: 'native', driver, summarize: ({ source }) => ({ source, ...bad }) })
    try {
      await h.actor.submit(seed)
      await h.actor.submit(ask)
      assert.match(driver.plans[1].zones[2], /orbital/)
      const r = await h.actor.submit({ requestId: 'overflow', text: '满'.repeat(1200) })
      assert.equal(r.reason, 'window requires compaction')
      assert.equal(driver.plans.length, 2)
      assert.ok(!h.journal.events().some(e => e.kind === 'summary'))
      assert.equal(h.history()[0].text, long)
    } finally { tmp.cleanup(h) }
  }
})

test('G06 compact only completed groups, retain latest revision and whole current tool exchange', async t => {
  const tmp = setup()
  const driver = script(ok, propose, ok)
  const h = start(tmp.dir, driver)
  t.after(() => tmp.cleanup(h))
  await h.actor.submit(seed)
  const pending = await h.actor.submit(input)
  h.approve(pending.turnId)
  await h.actor.resume(pending.turnId)
  assert.match(driver.plans[2].zones[2], /"summary".*写一行 marker.*toolCall.*toolResult/)
})

test('G06 duplicate calls cannot disguise an unmatched tool result', () => {
  const call = { type: 'toolCall' as const, effectId: 'x', name: 'tool', args: {} }
  assert.throws(() => compile({ scope: 's', policy: 'v', profile: 'guided', toolSchemas: [], facts: [],
    authority: 'a', persona: 'p', erasure: 0, reserve: 1, margin: 1, tailLimit: 1, tail: [],
    history: [{ version: 1, role: 'assistant', origin: 'model', persist: 'history', parts: [call, call] },
      { version: 1, role: 'tool', origin: 'tool', persist: 'history', parts: [{ type: 'toolResult', effectId: 'x', receipt: 'r' }] }],
  }, { id: 's', window: 32768, local: true, price: 0, available: true, tools: true }, s => s), /duplicate/)
})

test('G06 stale head while summarizing never publishes, resume preserves the last correction', async t => {
  const tmp = setup()
  let stale = true
  let ready!: () => void
  const gate = new Promise<void>(resolve => { ready = resolve })
  const plans: string[][] = []
  const h = openTrial(tmp.dir, { engine: 'native', driver: { async *stream(plan, signal) {
    plans.push([...plan.zones])
    if (plans.length === 1) {
      ready()
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    }
    yield* ok
  } }, summarize: ({ source }) => {
    if (stale) {
      stale = false
      h.fork('concurrent', h.history().at(-2)!.seq)
    }
    return { source, text: summary }
  } })
  t.after(() => tmp.cleanup(h))
  const first = h.actor.submit(seed)
  await gate
  await h.actor.steer({ expectedTurnId: h.lookup('seed')!.turnId, requestId: 'revision', text: '使用新单位 mm' })
  assert.equal((await first).status, 'completed')
  const r = await h.actor.submit(ask)
  assert.equal(r.status, 'blocked')
  assert.ok(!h.journal.events().some(e => e.kind === 'summary'))
  assert.equal((await h.actor.resume(r.turnId)).status, 'completed')
  const plan = plans.at(-1)!
  assert.match(plan[1], /使用新单位 mm/)
  assert.match(plan[2], /"summary"/)
  assert.doesNotMatch(plan[3], /orbital/)
})

test('G06 128K, 256K, 512K, 1M use routed limits, count UTF-8 framing and drop optional tail first', () => {
  const budget = resolveCompactionBudget({})
  for (const window of [131072, 262144, 524288, 1048576]) {
    const model = { id: 'local', local: true, tools: true, available: true, price: 0, window }
    const margin = headroomForWindow(window, budget)
    const base = { scope: 's', persona: 'voidia', policy: 'v', profile: 'thin' as const, authority: 'a',
      erasure: 0, toolSchemas: [], history: [], facts: ['汉'], tail: [], reserve: budget.maxTokens, margin, tailLimit: 64 }
    const overhead = compile(base, model, s => String(s.length)).estimatedTokens
    const limit = window - budget.maxTokens - Math.floor(window / 16)
    const at = (size: number) => ({ ...base, facts: ['汉' + 'a'.repeat(size - overhead)] })
    const threshold = Math.floor(window * 0.8)
    assert.equal(pressure(at(threshold - 1), model), false)
    assert.equal(pressure(at(threshold), model), true)
    const result = compile({ ...at(limit), tail: [{ id: 'memory', text: 'candidate' }] }, model, s => String(s.length))
    assert.equal(result.estimatedTokens, limit)
    assert.deepEqual(result.dropped, ['memory'])
    assert.throws(() => compile(at(limit + 1), model, s => String(s.length)), /window/)
  }
})
