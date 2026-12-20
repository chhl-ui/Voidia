import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentActor } from '../../src/engine/actor.ts'
import type { Call, Driver, Frame, Plan, Ports } from '../../src/engine/contracts.ts'
import { SessionJournal } from '../../src/runtime/native/journal.ts'

function makeDir(tag: string) {
  return mkdtempSync(join(tmpdir(), `voidia-s1-steer-${tag}-`))
}

function makeJournal(dir: string) {
  return new SessionJournal(join(dir, 'session.sqlite'), true)
}

function makeDeferred<T = void>() {
  let resolve!: (v: T | PromiseLike<T>) => void
  let reject!: (e?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

test('S1-1 steer during sampling aborts and returns aborted-resample', async () => {
  const dir = makeDir('sampling')
  const journal = makeJournal(dir)
  let seq = 0
  const started = makeDeferred()
  let aborted = false
  let step = 0
  const driver: Driver = {
    async *stream(_plan: Plan, signal: AbortSignal): AsyncIterable<Frame> {
      step++
      yield { kind: 'usage', input: 5, output: 1 }
      if (step === 1) {
        started.resolve()
        await new Promise<void>(r => {
          if (signal.aborted) { aborted = true; return r() }
          signal.addEventListener('abort', () => { aborted = true; r() }, { once: true })
        })
        return
      }
      yield { kind: 'text', text: 'resampled answer' }
      yield { kind: 'finish', reason: 'stop' }
    },
  }
  const actor = new AgentActor({
    journal,
    driver,
    uid: () => `u-${++seq}`,
    boundTask: () => undefined,
    revision: () => 0,
    compile: async () => ({ model: 'm', zones: [], keys: [], dropped: [], estimatedTokens: 1, reused: 0 }),
    execution: {
      kind: 'runtime',
      invoke: async () => ({ content: 'ok', isError: false }),
    },
  })
  try {
    const ticket = actor.enqueue({ requestId: 'r1', text: 'initial' })
    await started.promise
    const res = await actor.steer({ expectedTurnId: ticket.turnId, requestId: 'st-1', text: 'fix it' })
    assert.deepEqual(res, { mode: 'aborted-resample', duplicate: false })
    const dup = await actor.steer({ expectedTurnId: ticket.turnId, requestId: 'st-1', text: 'fix it' })
    assert.deepEqual(dup, { mode: 'aborted-resample', duplicate: true })
    await assert.rejects(
      actor.steer({ expectedTurnId: ticket.turnId, requestId: 'st-1', text: 'different' }),
      /request conflict/,
    )
    const receipt = await ticket.run
    assert.equal(aborted, true)
    assert.equal(receipt.status, 'completed')
    assert.equal(receipt.text, 'resampled answer')
  } finally {
    actor.close()
    journal.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('S1-2 steer during single tool execution queues without aborting and injects before next compile', async () => {
  const dir = makeDir('single-tool')
  const journal = makeJournal(dir)
  let seq = 0
  const toolEntered = makeDeferred()
  const releaseTool = makeDeferred()
  let toolAborted = false
  let correctedText: string | undefined
  let step = 0
  let sawEventsAtStep2: string[] = []
  const driver: Driver = {
    async *stream(_plan: Plan): AsyncIterable<Frame> {
      step++
      yield { kind: 'usage', input: 5, output: 1 }
      if (step === 1) {
        yield { kind: 'call', callId: 'c1', name: 'read', args: { path: 'a.txt' } }
        yield { kind: 'finish', reason: 'tool' }
        return
      }
      sawEventsAtStep2 = journal.events().map(e => e.kind)
      yield { kind: 'text', text: 'done with correction' }
      yield { kind: 'finish', reason: 'stop' }
    },
  }
  const actor = new AgentActor({
    journal,
    driver,
    uid: () => `u-${++seq}`,
    boundTask: () => undefined,
    revision: () => 0,
    compile: async () => ({ model: 'm', zones: [], keys: [], dropped: [], estimatedTokens: 1, reused: 0 }),
    execution: {
      kind: 'runtime',
      corrected(t) { correctedText = t },
      async invoke(_call: Call, signal: AbortSignal) {
        signal.addEventListener('abort', () => { toolAborted = true }, { once: true })
        toolEntered.resolve()
        await releaseTool.promise
        return { content: 'file content', isError: false }
      },
    },
  })
  try {
    const ticket = actor.enqueue({ requestId: 'r1', text: 'read file' })
    await toolEntered.promise
    const res = await actor.steer({ expectedTurnId: ticket.turnId, requestId: 'st-q', text: 'use mm units' })
    assert.deepEqual(res, { mode: 'queued-after-tools', duplicate: false })
    assert.equal(toolAborted, false)
    // Duplicate while queued
    const dup = await actor.steer({ expectedTurnId: ticket.turnId, requestId: 'st-q', text: 'use mm units' })
    assert.deepEqual(dup, { mode: 'queued-after-tools', duplicate: true })
    // Conflict while queued
    await assert.rejects(
      actor.steer({ expectedTurnId: ticket.turnId, requestId: 'st-q', text: 'conflict text' }),
      /request conflict/,
    )
    // Not yet committed to journal before tool finishes
    assert.equal(journal.events().some(e => e.kind === 'correction'), false)
    releaseTool.resolve()
    const receipt = await ticket.run
    assert.equal(receipt.status, 'completed')
    assert.equal(receipt.text, 'done with correction')
    assert.equal(toolAborted, false)
    assert.equal(correctedText, 'use mm units')
    const obsIdx = sawEventsAtStep2.indexOf('observation')
    const corrIdx = sawEventsAtStep2.indexOf('correction')
    assert.ok(obsIdx >= 0 && corrIdx > obsIdx, `expected correction after observation, got ${sawEventsAtStep2.join(',')}`)
  } finally {
    actor.close()
    journal.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('S1-3 steer during parallel read batch (I1, I2, O1 pending I2) queues cleanly', async () => {
  const dir = makeDir('parallel-read')
  const journal = makeJournal(dir)
  let seq = 0
  const bothEntered = makeDeferred()
  const releaseSlow = makeDeferred()
  let entered = 0
  let step = 0
  let abortedCount = 0
  const driver: Driver = {
    async *stream(): AsyncIterable<Frame> {
      step++
      yield { kind: 'usage', input: 5, output: 1 }
      if (step === 1) {
        yield { kind: 'call', callId: 'c1', name: 'read', args: { p: 1 } }
        yield { kind: 'call', callId: 'c2', name: 'read', args: { p: 2 } }
        yield { kind: 'finish', reason: 'tool' }
        return
      }
      yield { kind: 'text', text: 'parallel done' }
      yield { kind: 'finish', reason: 'stop' }
    },
  }
  const actor = new AgentActor({
    journal,
    driver,
    uid: () => `u-${++seq}`,
    boundTask: () => undefined,
    revision: () => 0,
    compile: async () => ({ model: 'm', zones: [], keys: [], dropped: [], estimatedTokens: 1, reused: 0 }),
    execution: {
      kind: 'runtime',
      parallelRead: () => true,
      async invoke(call: Call, signal: AbortSignal) {
        signal.addEventListener('abort', () => { abortedCount++ }, { once: true })
        entered++
        if (entered === 2) bothEntered.resolve()
        if ((call.args as { p: number }).p === 2) {
          await releaseSlow.promise
        }
        return { content: `ok-${(call.args as { p: number }).p}`, isError: false }
      },
    },
  })
  try {
    const ticket = actor.enqueue({ requestId: 'r1', text: 'read two' })
    await bothEntered.promise
    const res = await actor.steer({ expectedTurnId: ticket.turnId, requestId: 'st-p', text: 'compare both' })
    assert.deepEqual(res, { mode: 'queued-after-tools', duplicate: false })
    releaseSlow.resolve()
    const receipt = await ticket.run
    assert.equal(receipt.status, 'completed')
    assert.equal(abortedCount, 0)
    const evs = journal.events()
    const lastObs = evs.findLastIndex(e => e.kind === 'observation')
    const corrIdx = evs.findIndex(e => e.kind === 'correction')
    assert.ok(corrIdx > lastObs, 'correction must be committed after all parallel observations')
    assert.equal(evs.filter(e => e.kind === 'observation').length, 2)
  } finally {
    actor.close()
    journal.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('S1-4 interrupt discards queued corrections without committing them', async () => {
  const dir = makeDir('interrupt')
  const journal = makeJournal(dir)
  let seq = 0
  const toolEntered = makeDeferred()
  const releaseTool = makeDeferred()
  const driver: Driver = {
    async *stream(): AsyncIterable<Frame> {
      yield { kind: 'usage', input: 5, output: 1 }
      yield { kind: 'call', callId: 'c1', name: 'read', args: {} }
      yield { kind: 'finish', reason: 'tool' }
    },
  }
  const actor = new AgentActor({
    journal,
    driver,
    uid: () => `u-${++seq}`,
    boundTask: () => undefined,
    revision: () => 0,
    compile: async () => ({ model: 'm', zones: [], keys: [], dropped: [], estimatedTokens: 1, reused: 0 }),
    execution: {
      kind: 'runtime',
      async invoke() {
        toolEntered.resolve()
        await releaseTool.promise
        return { content: 'ok', isError: false }
      },
    },
  })
  try {
    const ticket = actor.enqueue({ requestId: 'r1', text: 'go' })
    await toolEntered.promise
    await actor.steer({ expectedTurnId: ticket.turnId, requestId: 'st-drop', text: 'should drop' })
    await actor.interrupt(ticket.turnId)
    releaseTool.resolve()
    const receipt = await ticket.run
    assert.equal(receipt.status, 'interrupted')
    assert.equal(journal.events().some(e => e.kind === 'correction'), false)
  } finally {
    actor.close()
    journal.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('S1-5 effect mode preserves stale correction rejection when pendingEffect exists', async () => {
  const dir = makeDir('effect')
  const journal = makeJournal(dir)
  const ports: Ports = {
    journal,
    uid: () => 'u1',
    boundTask: () => 't1',
    revision: () => 1,
    compile: async () => ({ model: 'm', zones: [], keys: [], dropped: [], estimatedTokens: 1, reused: 0 }),
    driver: {
      async *stream(): AsyncIterable<Frame> {
        yield { kind: 'usage', input: 1, output: 1 }
        yield { kind: 'call', callId: 'c1', name: 'append_marker', args: { marker: 'x' } }
        yield { kind: 'finish', reason: 'tool' }
      },
    },
    execution: {
      kind: 'effect',
      dispatcher: {
        requestBinding: () => 'd1',
        prepare: (turnId, taskId) => ({ id: 'eff-1', callId: 'c1', taskId, revision: 1, turnId, stepNo: 1, marker: 'x', receipt: 'ok' }),
        execute: () => 'stop-here',
      },
      settle: () => {},
    },
  }
  const actor = new AgentActor(ports)
  try {
    const ticket = actor.enqueue({ requestId: 'r1', text: 'do effect' })
    await ticket.run
    await assert.rejects(
      actor.steer({ expectedTurnId: ticket.turnId, requestId: 's1', text: 'nope' }),
      /stale correction/,
    )
  } finally {
    actor.close()
    journal.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
