import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startRuntime } from '../../src/runtime/start.ts'
import { setTimeout as sleep } from 'node:timers/promises'
import { AgentActor } from '../../src/engine/actor.ts'
import { removals } from '../../src/engine/history.ts'
import { createNativeHost } from '../../src/runtime/native/native-host.ts'
import { SessionJournal } from '../../src/runtime/native/journal.ts'
import { createWorkerAgent, resumeWorkerAgent } from '../../src/runtime/workers/worker-agent.ts'
import { assistantAfterSeq } from '../../src/runtime/execution/agent-turn.ts'
import { makeTmp } from '../support/tmp.ts'

interface Request { messages: unknown[]; tools: { name: string }[]; signal: AbortSignal }
interface Agent { status: string; followup(m: unknown): void; cancel(c?: unknown): void }
interface Handle { agent: Agent; dispose(): Promise<void> }
interface Context {
  events: { on(name: string, fn: () => void): () => void }
  agents: { create(o: unknown): Promise<Handle>; resume(o: unknown): Promise<Handle>; get(id: string): unknown }
  llm: { setTestResponder(fn: (req: Request) => AsyncIterable<unknown>): void }
  sessionJournal(id: string): SessionJournal
  sessionActor(id: string): AgentActor
  tools: { register(def: unknown): () => void; schemas(agent: unknown): { name: string }[] }
}
const sid = 'unified'
const finish = { type: 'finish', reason: 'stop', usage: { inputTokens: 10, outputTokens: 2 } }
const delta = (text: string) => ({ type: 'text-delta', text })
const call = (name: string, callId: string) => ({ type: 'tool-call', name, callId, arguments: {} })
async function idle(agent: { status: string }) {
  for (let i = 0; i < 500 && agent.status !== 'idle'; i++) await sleep(5)
  assert.equal(agent.status, 'idle')
}
async function fixture(run: (open: () => Promise<Context>, root: string, cwd: string) => Promise<void>) {
  const tmp = makeTmp('voidia-unified-')
  const dataRoot = join(tmp.dir, 'data')
  const workspace = join(tmp.dir, 'ws')
  mkdirSync(workspace)
  let host: ReturnType<typeof createNativeHost> | undefined
  try {
    await run(async () => {
      await host?.dispose()
      host = createNativeHost({ dataRoot, workspace, sandboxBackend: 'local' })
      return host.ctx as unknown as Context
    }, dataRoot, workspace)
  } finally {
    try { await host?.dispose() } finally { tmp.cleanup() }
  }
}

test('Native 盲验只发送给定题面，不注入工作区、工具和历史，不复用已有会话', async () => {
  await fixture(async (open, _root, cwd) => {
    const ctx = await open()
    const requests: Request[] = []
    ctx.llm.setTestResponder(async function* (req) {
      requests.push(req)
      yield delta('{"checks":[]}')
      yield finish
    })
    const options = {
      agents: ctx.agents, cwd, sessionId: 'subtask-fanout-v-fresh', parentSessionId: sid,
      provider: 'stub', model: 'fixture', profile: 'verifier' as const, blindFanout: true,
      env: { VOIDIA_SUBTASK_TOOLS: 'off' },
    }
    const h = await createWorkerAgent(options)
    try {
      await h.agent.followup({ id: 'q', role: 'user', content: [{ type: 'text', text: 'recompute [3,4]' }] })
      await idle(h.agent)
      assert.equal(requests.length, 1)
      assert.deepEqual(requests[0]?.tools, [])
      assert.deepEqual(requests[0]?.messages, [{role:'user',content:'recompute [3,4]'}])
    } finally { await h.dispose() }
    await assert.rejects(createWorkerAgent(options), /fresh verifier/)
  })
})

test('U1 production uses AgentActor, records batches, deduplicates requests and restores projected history', async () => {
  await fixture(async (open, root) => {
    const ctx = await open()
    let calls = 0
    ctx.tools.register({ name: 'counter', execute: () => 'count-' + (++calls) })
    let step = 0
    ctx.llm.setTestResponder(async function* () {
      if (++step === 1) {
        yield call('counter', 'a')
        yield call('counter', 'b')
        yield { ...finish, reason: 'tool_calls' }
      } else { yield delta('first answer'); yield finish }
    })
    const { agent } = await ctx.agents.create({ sessionId: sid })
    const msg = { id: 'stable', content: 'first question' }
    agent.followup(msg)
    await idle(agent)
    assert.equal(calls, 2)
    const kinds = ctx.sessionJournal(sid).events().map(e => e.kind)
    assert.equal(kinds.filter(k => k === 'attempt').length, 2)
    assert.equal(kinds.filter(k => k === 'usage').length, 2)
    assert.ok(ctx.sessionActor(sid) instanceof AgentActor)
    assert.equal(ctx.sessionActor(sid).lookup('stable')?.status, 'completed')
    assert.equal(assistantAfterSeq(root, sid, 0).text, 'first answer')
    const reopened = await open()
    const seen: Request[] = []
    reopened.llm.setTestResponder(async function* (req) {
      seen.push(req)
      yield delta('second answer'); yield finish
    })
    const next = await reopened.agents.create({ sessionId: sid })
    next.agent.followup(msg)
    next.agent.followup({ id: 'second', content: 'next' })
    await idle(next.agent)
    assert.equal(seen.length, 1)
    const history = JSON.stringify(seen[0].messages)
    for (const text of ['first question', 'first answer', 'count-1', 'count-2', 'next']) assert.ok(history.includes(text), text)
    assert.equal(calls, 2)
    assert.throws(() => next.agent.followup({ id: 'stable', content: 'changed' }), /conflict/)
  })
})

test('U2 worker restrictions apply to schema and execution, stay local, survive resume and handle disposal', async () => {
  await fixture(async (open, root, cwd) => {
    let ctx = await open()
    let hits = 0
    const schemas: string[][] = []
    function install() {
      ctx.tools.register({ name: 'counter', execute: () => { hits++; return 'ok' } })
      const sessions = new Set<string>()
      ctx.llm.setTestResponder(async function* (req) {
        schemas.push(req.tools.map(t => t.name))
        const text = JSON.stringify(req.messages)
        const key = text.includes('continuation') ? 'resumed' : text.includes('parent') ? 'parent' : 'initial'
        if (!sessions.has(key)) {
          sessions.add(key)
          yield call('counter', key)
          yield { ...finish, reason: 'tool_calls' }
        } else { yield delta('answered ' + key); yield finish }
      })
    }
    install()
    const opts = { sessionId: sid, parentSessionId: 'parent', cwd, provider: 'script', model: 'local', allowedTools: ['read'] }
    const child = await createWorkerAgent({ ...opts, agents: ctx.agents })
    await child.agent.followup('initial')
    await idle(child.agent)
    assert.deepEqual(schemas[0], ['read'])
    assert.deepEqual(ctx.tools.schemas(child.agent).map(t => t.name), ['read'])
    assert.equal(hits, 0)
    assert.equal(assistantAfterSeq(root, sid, 0).text, 'answered initial')
    const parent = await ctx.agents.create({ sessionId: 'parent' })
    parent.agent.followup('parent')
    await idle(parent.agent)
    assert.equal(hits, 1)
    await child.dispose()
    assert.equal(ctx.agents.get(sid), undefined)
    ctx = await open()
    install()
    const resumed = await resumeWorkerAgent({ ...opts, agents: ctx.agents, allowedTools: ['read', 'counter'] })
    await resumed.agent.followup('continuation')
    await idle(resumed.agent)
    assert.deepEqual(schemas.at(-1), ['read'])
    assert.equal(hits, 1)
    assert.match(assistantAfterSeq(root, sid, 0).text, /answered resumed/)
    await resumed.dispose()
    await assert.rejects(ctx.agents.resume({ resumeSessionId: 'missing' }))
  })
})

test('U3 old journals reopen without replaying interrupted work and accept a fresh turn', async () => {
  await fixture(async (open, root) => {
    mkdirSync(join(root, 'native-sessions'), { recursive: true })
    const log = new SessionJournal(join(root, 'native-sessions', sid + '.sqlite'), true)
    log.commit(0, [
      { kind: 'accepted', turnId: 't1', branch: 'main', requestId: 'm1', text: 'old question' },
      { kind: 'claimedInput', turnId: 't1' },
      { kind: 'settling', turnId: 't1', text: 'old answer', revision: 0, claim: false },
      { kind: 'completed', turnId: 't1' },
      { kind: 'accepted', turnId: 't2', branch: 'main', requestId: 'm2', text: 'interrupted work' },
      { kind: 'claimedInput', turnId: 't2' },
    ])
    log.close()
    const ctx = await open()
    const seen: Request[] = []
    ctx.llm.setTestResponder(async function* (req) { seen.push(req); yield delta('continued'); yield finish })
    const { agent } = await ctx.agents.resume({ resumeSessionId: sid })
    assert.equal(seen.length, 0)
    assert.equal(ctx.sessionActor(sid).lookup('m2')?.status, 'interrupted')
    agent.followup('continue')
    await idle(agent)
    assert.equal(seen.length, 1)
    assert.match(JSON.stringify(seen[0].messages), /old answer/)
    assert.equal(ctx.sessionJournal(sid).events().at(-1)?.kind, 'completed')
  })
})

test('U4 blocked native background job reopens after runtime restart with original scope and only new output', {
  skip: process.platform !== 'win32', timeout: 30_000,
}, async () => {
  const tmp = makeTmp('voidia-bg-reopen-')
  const dataRoot = join(tmp.dir, 'data')
  const workspace = join(tmp.dir, 'ws')
  mkdirSync(workspace)
  const open = () => startRuntime({
    dataRoot, workspace, mode: 'normal', engine: 'native',
  })
  let app: Awaited<ReturnType<typeof open>> | undefined
  try {
    app = await open()
    const owner = { kind: 'owner' } as const
    const task = app.ledger.create(owner, { title: 'resume', objective: 'preserve job', acceptance: { kind: 'owner-confirm' } })
    app.ledger.activate(owner, { id: task.id, revision: task.revision })
    const ctx = app.ctx as unknown as Context
    let requests = 0
    ctx.llm.setTestResponder(async function* () {
      requests++
      if (requests === 1) {
        yield { ...call('read', 'approval'), arguments: { file_path: join(dataRoot, 'core.sqlite') } }
        yield { ...finish, reason: 'tool_calls' }
      } else { yield delta('unexpected'); yield finish }
    })
    const job = app.backgroundActors.submit({ taskId: task.id, jobId: 'test-job', parentSessionId: 'parent', prompt: 'original background query' })
    const parked = await app.backgroundActors.waitFor(job.jobId)
    assert.equal(parked.status, 'blocked', JSON.stringify(parked))
    assert.ok(app.authority.hasSessionScope(job.sessionId))
    assert.equal(ctx.agents.get(job.sessionId), undefined)
    await app.dispose()
    app = undefined
    app = await open()
    const reopened = app.ctx as unknown as Context
    const seen: Request[] = []
    reopened.llm.setTestResponder(async function* (req) {
      seen.push(req)
      yield delta('resumed successfully'); yield finish
    })
    assert.equal(app.backgroundActors.get(job.jobId)?.status, 'blocked')
    assert.equal(requests, 1)
    app.backgroundActors.resume(job.jobId, { prompt: 'resume without reading the protected file' })
    const done = await app.backgroundActors.waitFor(job.jobId)
    assert.equal(done.status, 'completed', JSON.stringify(done))
    assert.equal(done.summary, 'resumed successfully')
    assert.equal(seen.length, 1)
    assert.match(JSON.stringify(seen[0].messages), /original background query/)
    assert.ok(!seen[0].tools.some(t => ['voidia_fanout', 'voidia_subtask', 'voidia_explore_start'].includes(t.name)))
    assert.equal(app.authority.hasSessionScope(job.sessionId), false)
    assert.equal(app.ledger.get(task.id).usage.rounds, 2)
    reopened.llm.setTestResponder(async function* () { yield delta('incomplete') })
    const bad = app.backgroundActors.submit({ taskId: task.id, jobId: 'truncated', parentSessionId: 'parent', prompt: 'new work' })
    assert.equal((await app.backgroundActors.waitFor(bad.jobId)).status, 'failed')
  } finally { try { await app?.dispose() } finally { tmp.cleanup() } }
})

test('U5 crash between tool dispatch and receipt never re-executes the effect', async () => {
  await fixture(async (open, root) => {
    mkdirSync(join(root, 'native-sessions'), { recursive: true })
    const log = new SessionJournal(join(root, 'native-sessions', sid + '.sqlite'), true)
    log.commit(0, [
      { kind: 'accepted', turnId: 't', branch: 'main', requestId: 'first', text: 'prior work' },
      { kind: 'claimedInput', turnId: 't' },
      { kind: 'invocation', turnId: 't', id: 'effect', call: { callId: 'call', name: 'counter', args: {} }, text: '' },
    ])
    log.close()
    const ctx = await open()
    let hits = 0
    ctx.tools.register({ name: 'counter', execute: () => ++hits })
    let history = ''
    ctx.llm.setTestResponder(async function* (req) {
      history = JSON.stringify(req.messages)
      yield delta('review'); yield finish
    })
    const { agent } = await ctx.agents.resume({ resumeSessionId: sid })
    assert.equal((await ctx.sessionActor(sid).resume('t')).status, 'interrupted')
    assert.equal(history, '')
    agent.followup('check status')
    await idle(agent)
    assert.match(history, /unknown outcome/)
    assert.equal(hits, 0)
  })
})

test('U6 interrupted streams and exhausted tool loops terminate without fake success', async () => {
  await fixture(async open => {
    const ctx = await open()
    const { agent } = await ctx.agents.create({ sessionId: sid })
    let streams = 0
    ctx.llm.setTestResponder(async function* () { streams++; yield delta('partial') })
    agent.followup({ id: 'bad', content: 'missing finish' })
    await idle(agent)
    assert.equal(ctx.sessionActor(sid).lookup('bad')?.status, 'blocked')
    agent.followup({ id: 'queue', content: 'queued' })
    agent.cancel('stop')
    await idle(agent)
    assert.equal(ctx.sessionActor(sid).lookup('queue')?.status, 'interrupted')
    assert.equal(streams, 1)
    ctx.llm.setTestResponder(async function* () { yield call('counter', 'same'); yield { ...finish, reason: 'tool_calls' } })
    agent.followup({ id: 'loop', content: 'bounded' })
    await idle(agent)
    assert.equal(ctx.sessionActor(sid).lookup('loop')?.reason, 'stalled')
    assert.equal(ctx.sessionJournal(sid).events().filter(e => e.kind === 'invocation').length, 4)
  })
})

test('U7 native child dies after a real append and before returning the tool receipt', async () => {
  await fixture(async (open, root, cwd) => {
    const marker = join(cwd, 'once.log')
    const program = `
      import { appendFileSync } from 'node:fs'
      import { createNativeHost } from '${new URL('../../src/runtime/native/native-host.ts', import.meta.url).href}'
      const [dataRoot, workspace, marker] = process.argv.slice(1)
      const {ctx} = createNativeHost({dataRoot, workspace, sandboxBackend: 'local'})
      ctx.tools.register({name: 'test_append', execute() {
        appendFileSync(marker, 'once')
        process.exit(73)
      }})
      ctx.llm.setTestResponder(async function* () {
        yield {type:'tool-call',name:'test_append',callId:'c',arguments:{}}
        yield {type:'finish',reason:'tool_calls',usage:{inputTokens:1, outputTokens:1}}
      })
      const {agent} = await ctx.agents.create({sessionId:'unified'})
      agent.followup({id:'append',content:'one action'})
      await agent.whenIdle()
    `
    const died = spawnSync(process.execPath, ['--input-type=module', '-e', program, root, cwd, marker],
      { windowsHide: true, encoding: 'utf8', timeout: 15000 })
    assert.equal(died.status, 73, died.stderr)
    const ctx = await open()
    let streams = 0
    ctx.llm.setTestResponder(async function* () { streams++; yield delta('unexpected'); yield finish })
    const { agent } = await ctx.agents.resume({ resumeSessionId: sid })
    agent.followup({ id: 'append', content: 'one action' })
    await idle(agent)
    assert.equal(streams, 0)
    assert.equal(ctx.sessionActor(sid).lookup('append')?.status, 'interrupted')
    assert.equal(readFileSync(marker, 'utf8'), 'once')
    assert.ok(ctx.sessionJournal(sid).events().some(e => e.kind === 'observation' && e.outcome === 'unknown'))
  })
})

test('U8 direct actor and followup share one lifecycle, unique host effects and forgettable tool history', async () => {
  await fixture(async open => {
    const ctx = await open()
    const { agent } = await ctx.agents.create({ sessionId: sid })
    const stops: number[] = []
    ctx.events.on('agent/turn-stopping', () => stops.push(Date.now()))
    const ids: string[] = []
    ctx.tools.register({ name: 'counter', execute: (_args: unknown, tool: { callId: string }) => {
      ids.push(tool.callId)
      return 'private receipt'
    } })
    let step = 0
    ctx.llm.setTestResponder(async function* () {
      if (step++ % 2 === 0) {
        yield call('counter', 'provider-id')
        yield { ...finish, reason: 'tool_calls' }
      } else { yield delta('answer'); yield finish }
    })
    await ctx.sessionActor(sid).submit({ requestId: 'direct', text: 'direct text' })
    agent.followup('second input')
    await idle(agent)
    assert.equal(stops.length, 2)
    assert.equal(new Set(ids).size, 2)
    const journal = ctx.sessionJournal(sid)
    const target = journal.events().find(e => e.kind === 'claimedInput')!.seq
    journal.commit(journal.head(), [{ kind: 'forgotten', turnId: 'forget', target, refs: removals(journal.events(), target) }])
    const next = await open()
    const resumed = await next.agents.resume({ resumeSessionId: sid })
    let history = ''
    next.llm.setTestResponder(async function* (req) {
      history = JSON.stringify(req.messages)
      yield delta('done'); yield finish
    })
    resumed.agent.followup('check')
    await idle(resumed.agent)
    assert.doesNotMatch(history, /private receipt|direct text|provider-id/)
    assert.match(history, /second input/)
  })
})

test('U9 malformed batches and unsuccessful finish reasons cannot dispatch or claim success', async () => {
  await fixture(async open => {
    const ctx = await open()
    let hits = 0
    ctx.tools.register({ name: 'counter', execute: () => ++hits })
    await ctx.agents.create({ sessionId: sid })
    const actor = ctx.sessionActor(sid)
    const cases = [
      [call('counter', 'a'), { ...finish, reason: 'content_filter' }],
      [call('counter', 'a'), finish],
      [delta('partial'), { ...finish, reason: 'tool_calls' }],
      [delta('partial'), { ...finish, reason: 'unexpected' }],
      [call('counter', 'a'), call('', 'b'), { ...finish, reason: 'tool-calls' }],
      [call('counter', 'a'), call('counter', 'a'), { ...finish, reason: 'tool_calls' }],
    ]
    for (const [i, chunks] of cases.entries()) {
      let attempts = 0
      ctx.llm.setTestResponder(async function* () {
        if (++attempts === 1) yield* chunks
        else { yield delta('unexpected continuation'); yield finish }
      })
      const result = await actor.submit({ requestId: 'invalid-' + i, text: 'check response' })
      assert.equal(hits, 0)
      assert.equal(attempts, 1)
      assert.equal(result.status, 'blocked')
      assert.equal(ctx.sessionJournal(sid).events().filter(e => e.kind === 'usage' && e.turnId === result.turnId).length, 1)
    }
    assert.ok(!ctx.sessionJournal(sid).events().some(e => e.kind === 'invocation'))
  })
})

test('U10 interrupted sampling accounts for late finish usage without emitting stale output', async () => {
  await fixture(async open => {
    const ctx = await open()
    await ctx.agents.create({ sessionId: sid })
    const actor = ctx.sessionActor(sid)
    const seen: string[] = []
    actor.onDelta((_id, text) => seen.push(text))
    ctx.llm.setTestResponder(async function* () {
      yield delta('visible')
      await actor.interrupt(actor.activeTurnId!)
      yield { ...finish, reason: 'aborted' }
    })
    assert.equal((await actor.submit({ requestId: 'interrupt', text: 'start' })).status, 'interrupted')
    assert.deepEqual(seen, ['visible'])
    const usage = ctx.sessionJournal(sid).events().filter(e => e.kind === 'usage')
    assert.deepEqual(usage.map(e => [e.input, e.output]), [[10, 2]])
  })
})
