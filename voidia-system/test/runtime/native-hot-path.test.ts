import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import type { AgentActor } from '../../src/engine/actor.ts'
import type { Entry } from '../../src/engine/contracts.ts'
import { removals } from '../../src/engine/history.ts'
import { SessionJournal } from '../../src/runtime/native/journal.ts'
import { canonicalJson, sha256hex } from '../../src/chain/index.ts'
import { estimateNativeTokens, NativeHistory } from '../../src/runtime/native/native-history.ts'
import { resolveActiveSummary, selectCompactionCutIndex } from '../../src/runtime/native/native-compactor.ts'
import { createNativeHost } from '../../src/runtime/native/native-host.ts'
import type { NativeLlmRequest, NativeStreamChunk } from '../../src/runtime/native/actor-session.ts'
import { OwnerV2EventBus } from '../../src/runtime/native/owner-v2-bus.ts'
import { makeTmp } from '../support/tmp.ts'

const sid = 'hot'
const finish = { type: 'finish', reason: 'stop', usage: { inputTokens: 10, outputTokens: 2 } } as const
function history(turnId: string): Entry[] {
  return [
    { kind: 'accepted', turnId, requestId: turnId, text: '提问-' + turnId, branch: 'main' },
    { kind: 'claimedInput', turnId },
    { kind: 'settling', turnId, text: '回答-' + turnId, claim: false, revision: 0 },
    { kind: 'completed', turnId },
  ]
}

async function fixture() {
  const tmp = makeTmp('voidia-native-hot-')
  const workspace = tmp.db('ws')
  mkdirSync(workspace)
  const host = createNativeHost({ workspace, dataRoot: tmp.db('data'), sandboxBackend: 'local' })
  const ctx = host.ctx as unknown as {
    agents: { create(o: { sessionId: string }): Promise<unknown> }
    sessionJournal(id: string): SessionJournal
    sessionActor(id: string): AgentActor
    tools: { register(def: unknown): void }
    systemPrompt: { registerSection(s: { id: string; order: number; render(): string }): () => void }
    llm: { setTestResponder(fn: (req: NativeLlmRequest) => AsyncIterable<NativeStreamChunk>): void }
  }
  const dispose = async () => { try { await host.dispose() } finally { tmp.cleanup() } }
  try {
    await ctx.agents.create({ sessionId: sid })
    return { tmp, ctx, journal: ctx.sessionJournal(sid), actor: ctx.sessionActor(sid), dispose }
  } catch (e) { await dispose(); throw e }
}

test('NH1 warm runtime and Owner v2 only read the tail, with durable tool boundaries and atomic final text', async t => {
  const { tmp, ctx, actor, journal, dispose } = await fixture()
  const bus = new OwnerV2EventBus(tmp.db('owner.sqlite'))
  const detach = bus.attachJournal(sid, journal)
  t.after(async () => { detach(); bus.close(); await dispose() })
  const batches: string[][] = []
  journal.onCommit(batch => batches.push(batch.map(e => e.kind)))
  let step = 0
  let beforeTool: string[] | undefined
  ctx.tools.register({ name: 'small', execute() { beforeTool = batches.at(-1); return 'receipt' } })
  ctx.llm.setTestResponder(async function* () {
    if (++step === 2) {
      yield { type: 'tool-call', callId: 'provider', name: 'small', arguments: {} }
      yield { ...finish, reason: 'tool_calls' }
    } else { yield { type: 'text-delta', text: 'answer' }; yield finish }
  })
  await actor.submit({ requestId: 'warm', text: 'warm' })
  // At the first compile the input was claimed, but the attempt had not been written yet.
  const floor = journal.events().findLast(e => e.kind === 'claimedInput')!.seq
  const read = journal.readAfter.bind(journal)
  const starts: number[] = []
  journal.readAfter = (after, through) => { starts.push(after); return read(after, through) }
  batches.length = 0
  const input = { requestId: 'next', text: 'next' }
  const turn = await actor.submit(input)
  assert.equal(turn.status, 'completed')
  assert.deepEqual(actor.lookup(input.requestId), turn)
  assert.deepEqual(await actor.submit(input), turn)
  assert.deepEqual(beforeTool, ['invocation'])
  assert.ok(starts.every(n => n >= floor), JSON.stringify(starts))
  assert.deepEqual(batches, [
    ['accepted'], ['claimedInput'], ['attempt'], ['usage'], ['invocation'], ['observation'],
    ['attempt'], ['usage'], ['settling', 'completed'],
  ])
  const events = bus.readPage({ afterSeq: 0, throughSeq: bus.headSeq(), visibleSessions: new Set([sid]), limit: 50 })
    .events.filter(e => e.turnId === turn.turnId)
  assert.equal(events.find(e => e.kind === 'effect.settled')?.payload.callId, 'provider')
  assert.equal(events.at(-1)?.payload.text, 'answer')
  assert.equal(events.at(-1)?.evidenceRefs.length, 1)
})

test('NH2 unchanged history is estimated once, with exact wire estimates including escapes and current input', async t => {
  const { ctx, actor, journal, dispose } = await fixture()
  t.after(dispose)
  journal.commit(journal.head(), history('old'))
  const stringify = JSON.stringify
  let estimates = 0
  t.mock.method(JSON, 'stringify', (value: unknown, ...args: []) => {
    if ((value as { content?: unknown } | null)?.content === '提问-old') estimates++
    return stringify(value, ...args)
  })
  const expected: number[] = []
  ctx.llm.setTestResponder(async function* (req) {
    expected.push(Math.ceil([req.system, req.tools, ...req.messages].reduce<number>((n, m) => n + stringify(m).length, 0) / 3.2))
    yield { type: 'text-delta', text: '答\n"😃"' }
    yield finish
  })
  for (const id of ['one', 'two', 'three']) {
    const result = await actor.submit({ requestId: id, text: '😃\n"\\' + id })
    assert.equal(result.status, 'completed')
  }
  assert.deepEqual(journal.events().filter(e => e.kind === 'attempt').map(e => e.estimate), expected)
  assert.ok(estimates <= 1, 'old message individually serialized ' + estimates + ' times')
})

test('NH3 warm history isolates request mutations, queued inputs, fork prefixes, and forgotten payloads', async t => {
  const { ctx, actor, journal, dispose } = await fixture()
  t.after(dispose)
  const parent = journal.commit(journal.head(), history('private'))
  journal.commit(parent, [{ kind: 'fork', turnId: '', branch: 'copy', source: 'main', parent }, ...history('later')])
  const requests: string[] = []
  ctx.tools.register({ name: 'small', execute: () => 'secret receipt' })
  ctx.llm.setTestResponder(async function* (req) {
    requests.push(JSON.stringify(req.messages))
    if (requests.length === 1) {
      yield { type: 'tool-call', callId: 'c', name: 'small', arguments: { nested: { n: 42 } } }
      yield { ...finish, reason: 'tool_calls' }
      return
    }
    if (requests.length === 2) {
      const msgs = req.messages as { content: string; toolCalls?: { arguments: { nested: { n: number } } }[] }[]
      msgs[0].content = 'tampered'
      msgs.find(m => m.toolCalls)!.toolCalls![0].arguments.nested.n = 99
    }
    yield { type: 'text-delta', text: 'ok' }
    yield finish
  })
  const first = actor.submit({ requestId: 'first', text: 'first' })
  const queued = actor.submit({ requestId: 'future', text: 'future' })
  assert.equal((await first).status, 'completed')
  assert.equal((await queued).status, 'completed')
  assert.doesNotMatch(requests[1], /future/)
  assert.match(requests[2], /"n":42/)
  assert.doesNotMatch(requests[2], /tampered/)
  await actor.submit({ requestId: 'fork', text: 'fork', branch: 'copy' })
  assert.match(requests[3], /回答-private/)
  assert.doesNotMatch(requests[3], /later|future|receipt/)
  const target = parent - 2
  journal.commit(journal.head(), [{ kind: 'forgotten', turnId: '', target, refs: removals(journal.events(), target) }])
  assert.throws(() => actor.enqueue({ requestId: 'private', text: '提问-private' }), /erased/)
  assert.equal(actor.lookup('private'), undefined)
  await actor.submit({ requestId: 'after', text: 'after', branch: 'copy' })
  await actor.submit({ requestId: 'main', text: 'main' })
  assert.doesNotMatch(requests.slice(4).join(''), /private|secret receipt|nested|回答-later/)
  assert.match(requests[5], /提问-later/)
  journal.commit(journal.head(), [{ kind: 'erased', turnId: '' }])
  assert.throws(() => actor.lookup('main'), /erased/)
})

test('NH4 indexes isolate returned events, ignore rolled-back writes and rebuild from redacted rows', t => {
  const tmp = makeTmp('voidia-hot-index-')
  let j = new SessionJournal(tmp.db(), true)
  t.after(() => tmp.cleanup(j))
  const rows = history('one')
  j.commit(0, [rows[0]])
  j.commit(1, [...history('two'), { kind: 'blocked', turnId: 'one', reason: 'paused' }])
  assert.equal(j.hasEarlierOpen(2, 'runtime'), false)
  assert.equal(j.hasEarlierOpen(2, 'effect'), true)
  const copy = j.requestEvent('one')
  assert.ok(copy?.kind === 'accepted')
  copy.text = 'mutated'
  j.turnEvents('one')[0].turnId = 'mutated'
  assert.deepEqual(j.turnEvents('one')[0], { ...rows[0], seq: 1 })
  assert.throws(() => j.commit(j.head(), [
    ...history('rollback'), { kind: 'invocation', id: 'bad', turnId: 'rollback', text: '',
      call: { callId: 'bad', name: 'bad', args: 1n } },
  ]), /BigInt/)
  assert.equal(j.head(), 6)
  assert.equal(j.requestEvent('rollback'), undefined)
  assert.deepEqual(j.turnEvents('rollback'), [])
  j.commit(6, [{ kind: 'forgotten', turnId: '', target: 3, refs: removals(j.events(), 3) }])
  const redacted = j.turnEvents('two')
  assert.equal(j.requestEvent('two')?.kind, 'tombstone')
  assert.doesNotMatch(JSON.stringify(redacted), /提问|回答/)
  j.close()
  j = new SessionJournal(tmp.db())
  assert.deepEqual(j.turnEvents('two'), redacted)
  assert.equal(j.requestEvent('two')?.kind, 'tombstone')
})

test('NH5 only immutable, unchanged history can reuse a verified summary digest', t => {
  const tmp = makeTmp('voidia-hot-summary-')
  const j = new SessionJournal(tmp.db(), true)
  t.after(() => tmp.cleanup(j))
  const through = j.commit(0, history('one'))
  const fingerprint = [[2, 'user', null, null, '提问-one'], [4, 'assistant', null, null, '回答-one']]
  const source = sha256hex(canonicalJson(['main', 'voidia', fingerprint]))
  j.commit(through, [{ kind: 'summary', turnId: '', branch: 'main', preset: 'voidia', source, through, model: 'test', text: 'summary' }])
  const h = new NativeHistory()
  const read = () => h.read(j, 'main', 'new', { id: 'new', role: 'user', content: 'new' })
  const entries = read()
  assert.equal(resolveActiveSummary(j, entries, 'main', 'voidia')?.cutIndex, 2)
  const stringify = JSON.stringify
  let fingerprints = 0
  t.mock.method(JSON, 'stringify', (value: unknown, ...args: []) => {
    if (value === '提问-one') fingerprints++
    return stringify(value, ...args)
  })
  j.commit(j.head(), history('two'))
  const next = read()
  assert.equal(resolveActiveSummary(j, next, 'main', 'voidia')?.cutIndex, 2)
  assert.equal(fingerprints, 0)
  assert.equal(resolveActiveSummary(j, next, 'main', 'other'), undefined)
  const altered = structuredClone(next)
  altered[0].message.content = 'edited'
  assert.equal(resolveActiveSummary(j, altered, 'main', 'voidia'), undefined)
  j.commit(j.head(), [{ kind: 'forgotten', turnId: '', target: 2, refs: removals(j.events(), 2) }])
  assert.equal(resolveActiveSummary(j, read(), 'main', 'voidia'), undefined)
})

test('NH6 native recent-turn budget visits each message at most once and rounds the combined cost', () => {
  const events = Array.from({ length: 40 }, (_, i) => ({ kind: 'completed' as const, turnId: String(i), seq: i + 1 }))
  let visits = 0
  const entries = events.map(({ seq }) => ({
    seq, message: { id: String(seq), role: 'assistant' as const, get content() { visits++; return '1234' } },
  }))
  const estimate = (messages: readonly unknown[]) => Math.ceil(messages.reduce<number>((n, m) => n + JSON.stringify(m).length, 0) / 3.2)
  const keep = estimate(entries.slice(4).map(e => e.message))
  visits = 0
  assert.equal(selectCompactionCutIndex(events, entries, 0, keep, estimateNativeTokens), 4)
  assert.ok(visits <= entries.length, 'message visits ' + visits)
})

test('NH7 redaction during compilation invalidates the pending request before dispatch', async t => {
  const { ctx, actor, journal, dispose } = await fixture()
  t.after(dispose)
  const target = journal.commit(journal.head(), history('private')) - 2
  const off = ctx.systemPrompt.registerSection({
    id: 'redact', order: 1,
    render() {
      off()
      journal.commit(journal.head(), [{ kind: 'forgotten', turnId: '', target, refs: removals(journal.events(), target) }])
      return ''
    },
  })
  const messages: string[] = []
  ctx.llm.setTestResponder(async function* (req) {
    messages.push(JSON.stringify(req.messages))
    yield { type: 'text-delta', text: 'ok' }
    yield finish
  })
  const result = await actor.submit({ requestId: 'r', text: 'question' })
  assert.equal(messages.length, 0)
  assert.equal(result.status, 'interrupted')
  assert.equal((await actor.submit({ requestId: 'r2', text: 'resume' })).status, 'completed')
  assert.doesNotMatch(messages[0], /private/)
})
