import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import type { AgentActor } from '../../src/engine/actor.ts'
import type { NativeLlmRequest, NativeStreamChunk } from '../../src/runtime/native/actor-session.ts'
import type { NativeToolDefinition } from '../../src/runtime/native/native-tools.ts'
import type { SessionJournal } from '../../src/runtime/native/journal.ts'
import { createNativeHost } from '../../src/runtime/native/native-host.ts'
import { parseVoidiaConfig } from '../../src/runtime/config/voidia-config.ts'
import { makeTmp } from '../support/tmp.ts'
import { startRuntime } from '../../src/runtime/start.ts'

const sid = 'progress'
const call = (name: string, callId: string, args: Record<string, unknown>): NativeStreamChunk =>
  ({ type: 'tool-call', name, callId, arguments: args })
const read = (path: string, id: string) => call('read', id, { path })
const write = (path: string, content: string) => call('write', 'w', { path, content })
type Script = (req: NativeLlmRequest, step: number) => NativeStreamChunk[] | string
async function setup(t: TestContext, maxAttempts = 32) {
  const tmp = makeTmp('voidia-progress-')
  const workspace = tmp.db('ws')
  mkdirSync(workspace)
  const opts = { workspace, dataRoot: tmp.db('data'), sandboxBackend: 'local' as const,
    voidiaConfig: parseVoidiaConfig({ engine: { maxAttempts } }) }
  let host = createNativeHost(opts)
  t.after(async () => { try { await host.dispose() } finally { tmp.cleanup() } })
  const open = async () => {
    const ctx = host.ctx as unknown as {
      agents: { create(opts: { sessionId: string }): Promise<unknown> }
      tools: { get(name: string): NativeToolDefinition; register(def: unknown): void; guard(fn: (e: { name: string }) => string | undefined): void }
      sessionActor(id: string): AgentActor
      sessionJournal(id: string): SessionJournal
      llm: { setTestResponder(fn: (req: NativeLlmRequest) => AsyncIterable<NativeStreamChunk>): void }
    }
    await ctx.agents.create({ sessionId: sid })
    const actor = ctx.sessionActor(sid)
    const journal = ctx.sessionJournal(sid)
    const requests: NativeLlmRequest[] = []
    const run = (script: Script, text = 'inspect files', id = 'input') => {
      ctx.llm.setTestResponder(async function* (req) {
        requests.push(req)
        const out = script(req, requests.length)
        if (typeof out === 'string') yield { type: 'text-delta', text: out }
        else yield* out
        yield { type: 'finish', reason: typeof out === 'string' ? 'stop' : 'tool_calls',
          usage: { inputTokens: 1, outputTokens: 1 } }
      })
      return actor.submit({ requestId: id, text })
    }
    return { host, ctx, actor, journal, requests, run }
  }
  return { ...await open(), workspace, async reopen() {
    await host.dispose()
    host = createNativeHost(opts)
    return open()
  } }
}

test('P1 reads overlap, share only raw work after each guard, retain provider order and stop at writes', async t => {
  const { ctx, run, requests, workspace, journal } = await setup(t)
  for (const p of ['a', 'b']) writeFileSync(join(workspace, p), p)
  let active = 0, peak = 0, physical = 0, guarded = 0
  ctx.tools.guard(e => { if (e.name === 'read') guarded++; return undefined })
  const tool = ctx.tools.get('read')
  const original = tool.execute
  tool.execute = async (args, context) => {
    physical++
    peak = Math.max(peak, ++active)
    await tick()
    if (args.path === 'a') await tick()
    try { return await original(args, context) } finally { active-- }
  }
  const result = await run((_, n) => n === 1 ? [
    call('read', '1', { limit: 1, path: 'a' }), read('b', '2'), call('read', '3', { path: 'a', limit: 1 }),
    write('a', 'changed'), call('read', '4', { path: 'a', limit: 1 }),
  ] : 'done')
  assert.equal(result.status, 'completed')
  assert.equal(peak, 2)
  assert.equal(guarded, 4)
  assert.equal(physical, 3)
  const wire = requests[1].messages as { role: string; toolCallId?: string; content: string; toolCalls?: unknown[] }[]
  assert.equal(wire.find(m => m.role === 'assistant')?.toolCalls?.length, 5)
  assert.deepEqual(wire.filter(m => m.role === 'tool').map(m => m.toolCallId), ['1', '2', '3', 'w', '4'])
  assert.equal(wire.filter(m => m.role === 'tool').at(-1)?.content, '1: changed')
  assert.equal(new Set(journal.events().filter(e => e.kind === 'invocation').map(e => e.id)).size, 5)
})

test('P1 duplicate does not inherit a grant and malformed calls never borrow valid results', async t => {
  const { ctx, run, workspace, journal } = await setup(t)
  writeFileSync(join(workspace, 'a'), 'sensitive')
  let guards = 0
  ctx.tools.guard(() => ++guards === 2 ? 'approval denied' : undefined)
  await run((_, n) => n === 1 ? [read('a', '1'), read('a', '2'), { ...read('a', '3'), malformedArgsError: 'invalid JSON' }] : 'stop')
  const obs = journal.events().filter(e => e.kind === 'observation')
  assert.deepEqual(obs.map(e => e.outcome), ['ok', 'error', 'error'])
  assert.equal(guards, 2)
  assert.match(obs[1].receipt, /permission/)
  assert.doesNotMatch(obs[1].receipt + obs[2].receipt, /sensitive/)
  assert.match(obs[2].receipt, /arguments/)
})

test('P1 unknown parallel outcome drains siblings and prevents the following mutation', async t => {
  const { ctx, run, journal, workspace, host } = await setup(t)
  writeFileSync(join(workspace, 'b'), 'good')
  host.host.hooks.on('tools/pre-execute', async (exec, next) => {
    if (exec.args.path === 'a') throw Error('private diagnostic')
    return next()
  })
  const result = await run(() => [read('a', '1'), read('b', '2'), write('b', 'bad')])
  assert.equal(result.reason, 'unknown')
  const obs = journal.events().filter(e => e.kind === 'observation')
  assert.deepEqual(obs.map(e => e.outcome), ['unknown', 'ok'])
  assert.doesNotMatch(JSON.stringify(obs), /private diagnostic/)
  assert.equal(readFileSync(join(workspace, 'b'), 'utf8'), 'good')
})

test('P1 repeated identical observations trigger an early tool-free conclusion, distinct reads count as progress', async t => {
  const { run, requests, workspace } = await setup(t)
  for (const p of ['a', 'b', 'c', 'd']) writeFileSync(join(workspace, p), p)
  const result = await run((req, n) => req.tools?.length ? [read('abcd'[(n - 1) % 4], 'r')] : 'summarized')
  assert.equal(result.text, 'summarized')
  assert.ok(requests.length > 5 && requests.length < 12)
  assert.match(JSON.stringify(requests.at(-1)?.messages), /停滞/)
})

test('P1 reserves final attempt for an honest handoff and rejects stray effects', async t => {
  const { run, requests, journal } = await setup(t, 3)
  const result = await run((_, n) => n === 3 ? [write('oops', 'oops')] : [read('missing' + n, 'r')])
  assert.equal(result.reason, 'attempt limit')
  assert.equal(requests[2].tools?.length, 0)
  assert.match(JSON.stringify(requests[2].messages), /预算/)
  assert.equal(journal.events().filter(e => e.kind === 'invocation').length, 2)
})

test('P1 live K1 budget pressure is visible before the next request and does not double charge', { skip: process.platform !== 'win32' }, async t => {
  const tmp = makeTmp('voidia-progress-k1-')
  const workspace = tmp.db('ws')
  mkdirSync(workspace)
  const app = await startRuntime({ workspace, dataRoot: tmp.db('data'), mode: 'normal', engine: 'native' })
  t.after(async () => { try { await app.dispose() } finally { tmp.cleanup() } })
  const owner = { kind: 'owner' } as const
  const task = app.ledger.create(owner, { title: 'budget', objective: 'verify a',
    acceptance: { kind: 'owner-confirm' }, budget: { maxRounds: 2, maxMs: 1000000 } })
  const active = app.ledger.activate(owner, task)
  const bound = app.ledger.bindSession(owner, active, sid)
  app.ledger.chargeUsage(bound.id, { rounds: 1, ms: 910000, costUsd: 0 })
  const ctx = app.ctx as unknown as Awaited<ReturnType<typeof setup>>['ctx']
  await ctx.agents.create({ sessionId: sid })
  const requests: NativeLlmRequest[] = []
  ctx.llm.setTestResponder(async function* (req) {
    requests.push(req)
    yield { type: 'text-delta', text: 'handoff' }
    yield { type: 'finish', reason: 'stop' }
  })
  const result = await ctx.sessionActor(sid).submit({ requestId: 'meter', text: 'continue' })
  assert.equal(result.text, 'handoff')
  assert.equal(requests[0].tools?.length, 0)
  assert.match(JSON.stringify(requests[0].messages), /任务预算/)
  assert.equal(app.ledger.get(task.id).usage.rounds, 2)
})

test('P1 interrupted checkpoint resumes on explicit input only, identifies unknown work and never replays', async t => {
  const f = await setup(t)
  f.journal.commit(f.journal.head(), [
    { kind: 'accepted', turnId: 'old', branch: 'main', text: '生成 final.csv', requestId: 'old' },
    { kind: 'claimedInput', turnId: 'old' },
    { kind: 'invocation', turnId: 'old', id: 'ok', call: { name: 'read', callId: 'a', args: { path: 'in' } }, text: '' },
    { kind: 'observation', turnId: 'old', id: 'ok', outcome: 'ok', receipt: 'data' },
    { kind: 'invocation', turnId: 'old', id: 'pending', call: { name: 'write', callId: 'b', args: {} }, text: '' },
  ])
  const { run, requests, actor } = await f.reopen()
  assert.equal(actor.lookup('old')?.status, 'interrupted')
  assert.equal(requests.length, 0)
  await run(() => 'check first', '继续')
  assert.match(JSON.stringify(requests[0].messages), /检查点.*read.*write.*核对/)
  await run(() => 'ok', 'new', 'new')
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /检查点/)
})

test('P1 detects off-target output and corrects an invalid deliverable before publishing success', async t => {
  const { run, journal, requests, workspace, actor } = await setup(t)
  const deltas: string[] = []
  actor.onDelta((_, text) => deltas.push(text))
  const result = await run((_, step) => {
    if (step === 1) return [write('wrong.json', '{}')]
    if (step === 2) return [write('final.json', '{bad')]
    if (step === 3) return 'premature success'
    if (step === 4) return [write('final.json', '{"ok":true}')]
    return 'verified'
  }, '请生成 final.json')
  assert.match(JSON.stringify(requests[1].messages), /目标偏移.*final.json/)
  assert.equal(result.text, 'verified')
  assert.equal(deltas.join(''), 'verified')
  assert.match(JSON.stringify(requests[3].messages), /修正.*json/i)
  assert.equal(journal.events().filter(e => e.kind === 'usage').length, 5)
  assert.equal(readFileSync(join(workspace, 'final.json'), 'utf8'), '{"ok":true}')
})

test('P1 correction is bounded and cannot commit an invalid delivery, even after reopening', async t => {
  const f = await setup(t)
  const result = await f.run((_, step) => step === 1 ? [write('报告.json', '{bad')] : 'done', '请生成 报告.json')
  assert.equal(result.status, 'blocked')
  assert.equal(result.reason, 'deliverable verification failed')
  assert.equal(f.requests.length, 3)
  assert.equal(f.journal.events().some(e => e.kind === 'settling'), false)
  const next = await f.reopen()
  const answer = await next.run((_, step) => step === 1 ? [read('报告.json', 'r'), write('报告.json', '{}')] : 'ok', '继续', 'next')
  assert.match(JSON.stringify(next.requests[0].messages), /检查点.*报告.json.*修正/)
  assert.equal(answer.text, 'ok')
})

test('P1 a same-named deliverable in another directory cannot clear validation', async t => {
  const { run, journal, requests, workspace } = await setup(t)
  mkdirSync(join(workspace, 'sub'))
  const result = await run((_, n) => {
    if (n === 1) return [write('sub/final.json', '{bad')]
    if (n === 2) return 'premature success'
    if (n === 3) return [write('final.json', '{"ok":true}')]
    return 'verified'
  }, '请生成 final.json')
  assert.equal(result.status, 'blocked')
  assert.equal(result.reason, 'deliverable verification failed')
  assert.equal(journal.events().some(e => e.kind === 'settling'), false)
  assert.match(JSON.stringify(requests.at(-1)?.messages), /sub\/final\.json/)
  assert.equal(readFileSync(join(workspace, 'final.json'), 'utf8'), '{"ok":true}')
})

test('P1 advisory markdown layout is reported without blocking a verified delivery', async t => {
  const { run, journal, workspace } = await setup(t)
  const result = await run((_, n) => n === 1 ? [write('note.md', '# Title\n\n### Skipped\n')] : 'done', '请生成 note.md')
  assert.equal(result.status, 'completed')
  assert.equal(result.text, 'done')
  const receipt = journal.events().find(e => e.kind === 'observation' && e.outcome === 'ok')
  assert.match(receipt && 'receipt' in receipt ? receipt.receipt : '', /md-heading-skip/)
  assert.equal(readFileSync(join(workspace, 'note.md'), 'utf8'), '# Title\n\n### Skipped\n')
})

test('P1 an observed-version failure directs one correction without blindly retrying the write', async t => {
  const { run, requests, workspace } = await setup(t)
  writeFileSync(join(workspace, 'final.json'), '{}')
  const result = await run((_, n) => {
    if (n === 1) return [write('final.json', 'bad')]
    if (n === 2) return 'premature success'
    if (n === 3) return [read('final.json', 'read'), write('final.json', '{"fixed":true}')]
    return 'verified'
  }, '更新 final.json')
  assert.equal(result.text, 'verified')
  assert.match(JSON.stringify(requests[2].messages), /定向修正.*read/)
  assert.equal(readFileSync(join(workspace, 'final.json'), 'utf8'), '{"fixed":true}')
})

test('P1 interrupted wave drains all started calls and never starts the next wave', async t => {
  const { ctx, journal, actor, run } = await setup(t)
  let count = 0
  ctx.tools.get('read').execute = async () => {
    if (++count === 4) await actor.interrupt(actor.activeTurnId!)
    await tick()
    return 'drained'
  }
  const result = await run(() => Array.from({ length: 9 }, (_, i) => read('p' + i, String(i))))
  assert.equal(result.status, 'interrupted')
  assert.equal(count, 4)
  assert.equal(journal.events().filter(e => e.kind === 'observation').length, 4)
})

test('P1 tools registered over a read name stay serial, even for identical arguments', async t => {
  const { ctx, run } = await setup(t)
  let active = 0, count = 0, peak = 0
  ctx.tools.register({ name: 'read', async execute() {
    count++
    peak = Math.max(peak, ++active)
    await tick()
    active--
    return 'ok'
  } })
  await run((_, n) => n === 1 ? [read('a', 'x'), read('a', 'y')] : 'answer')
  assert.deepEqual([count, peak], [2, 1])
})

test('P1 already exhausted cost stops before another inference', async t => {
  const { host, run, requests } = await setup(t)
  host.setTaskProgress(() => ({ budget: { maxCostUsd: 1 }, usage: { rounds: 0, ms: 0, costUsd: 1 }, targets: [] }))
  const result = await run(() => 'bad')
  assert.equal(result.reason, 'budget')
  assert.equal(requests.length, 0)
})

test('P1 three unrelated searches prompt a goal check, then an aligned query clears the warning', async t => {
  const { ctx, run, requests } = await setup(t)
  ctx.tools.register({ name: 'voidia_kb_search', execute: () => 'ok' })
  const queries = ['太阳活动', '火星地貌', '海洋温度', '半导体材料']
  await run((_, n) => n <= 4 ? [call('voidia_kb_search', 's', { query: queries[n - 1] })] : 'done', '调研半导体的光学特性')
  assert.match(JSON.stringify(requests[3].messages), /目标偏移/)
  assert.doesNotMatch(JSON.stringify(requests[4].messages), /目标偏移/)
  assert.ok(requests[3].tools?.length)
})

test('P1 checkpoints survive another interruption, restore pending validation, and respect redaction', async t => {
  const f = await setup(t)
  await f.run((_, n) => n === 1 ? [write('out.csv', 'a,b\n1')] : 'done', '请生成 out.csv')
  const a = await f.reopen()
  assert.ok(a.journal.events().some(e => e.kind === 'observation' && 'pendingDelivery' in e))
  assert.equal(a.journal.stoppedTurn('other').length, 0)
  assert.equal(a.journal.stoppedTurn('main', 'different-task').length, 0)
  const parked = await a.run((_, n) => n === 1 ? [read('out.csv', 'r')] : 'done', '继续', 'middle')
  assert.equal(parked.status, 'blocked')
  const b = await f.reopen()
  const last = await b.run(() => 'done', '继续', 'later')
  assert.equal(last.status, 'blocked')
  assert.match(JSON.stringify(b.requests[0].messages), /检查点.*out.csv.*修正/)
  const { removals } = await import('../../src/engine/history.ts')
  const j = b.journal
  const target = j.events().find(e => e.kind === 'claimedInput')!.seq
  j.commit(j.head(), [{ kind: 'forgotten', turnId: '', target, refs: removals(j.events(), target) }])
  assert.doesNotMatch(JSON.stringify(j.stoppedTurn('main')), /out.csv/)
})

test('a tool-free continuation cannot wash away a failed delivery on the next restart', async t => {
  const f = await setup(t)
  const first = await f.run((_, n) => n === 1 ? [write('out.csv', 'a,b\n1')] : 'done', '生成 out.csv')
  assert.equal(first.status, 'blocked')
  for (const id of ['second', 'third']) {
    const next = await f.reopen()
    const answer = await next.run(() => 'premature', '继续', id)
    assert.equal(answer.reason, 'deliverable verification failed', id)
    assert.match(JSON.stringify(next.requests[0].messages), /检查点.*out.csv.*修正/)
    assert.equal(next.journal.events().some(e => e.kind === 'settling'), false)
  }
  const last = await f.reopen()
  const repaired = await last.run((_, n) => n === 1
    ? [read('out.csv', 'r'), write('out.csv', 'a,b\n1,2')] : 'fixed', 'resume', 'fixed')
  assert.equal(repaired.text, 'fixed')
  assert.deepEqual(last.journal.stoppedTurn('main'), [])
})

test('an unknown effect on resume retains both the warning and the last known repair', async t => {
  const f = await setup(t)
  await f.run((_, n) => n === 1 ? [write('bad.json', '{')] : 'done', '生成 bad.json')
  f.journal.commit(f.journal.head(), [
    { kind: 'accepted', turnId: 'again', branch: 'main', text: 'continue', requestId: 'again' },
    { kind: 'claimedInput', turnId: 'again' },
    { kind: 'invocation', turnId: 'again', id: 'pending', call: { name: 'edit', callId: 'e', args: {} }, text: '' },
  ])
  const next = await f.reopen()
  const answer = await next.run(() => 'premature', '继续', 'next')
  assert.match(JSON.stringify(next.requests[0].messages), /检查点.*未知 edit#.*bad.json.*修正/)
  assert.equal(answer.status, 'blocked')
  assert.equal(next.journal.events().filter(e => e.kind === 'invocation').length, 2)
})

test('a completed turn for another bound task does not delete the suspended task checkpoint', async t => {
  const f = await setup(t)
  const j = f.journal
  j.commit(j.head(), [
    { kind: 'accepted', turnId: 'a', branch: 'main', taskId: 'A', text: '生成 a.csv', requestId: 'a' },
    { kind: 'claimedInput', turnId: 'a' },
    { kind: 'invocation', turnId: 'a', id: 'w', call: { name: 'write', callId: 'w', args: {} }, text: '' },
    { kind: 'observation', turnId: 'a', id: 'w', outcome: 'ok', receipt: 'written',
      pendingDelivery: [{ name: 'a.csv', cause: 'verification' }] },
    { kind: 'blocked', turnId: 'a', reason: 'deliverable verification failed' },
    { kind: 'accepted', turnId: 'b', branch: 'main', taskId: 'B', text: 'new', requestId: 'b' },
    { kind: 'claimedInput', turnId: 'b' },
    { kind: 'completed', turnId: 'b' },
  ])
  const { journal } = await f.reopen()
  assert.deepEqual(journal.stoppedTurn('main', 'B'), [])
  assert.deepEqual(journal.stoppedTurn('main'), [])
  assert.deepEqual(journal.stoppedTurn('main', 'A'), journal.turnEvents('a'))
})

test('Native accepts multiline CSV and withholds success for an unterminated quoted field', async t => {
  const f = await setup(t)
  const valid = await f.run((_, n) => n === 1 ? [write('ok.csv', 'id,note\r\n1,"a\r\nb"')] : 'ready', '生成 ok.csv')
  assert.equal(valid.text, 'ready')
  const next = await f.reopen()
  const invalid = await next.run((_, n) => n === 1 ? [write('bad.csv', 'id,note\n1,"oops')] : 'ready', '生成 bad.csv', 'bad')
  assert.equal(invalid.reason, 'deliverable verification failed')
  assert.match(JSON.stringify(next.requests[1].messages), /csv-unclosed-quote/)
})

test('new input and steering clear an earlier repair even when the replacement is interrupted', async t => {
  for (const steer of [false, true]) {
    const f = await setup(t)
    await f.run((_, n) => n === 1 ? [write('bad.json', '{')] : 'done', '生成 bad.json')
    const j = f.journal
    j.commit(j.head(), [
      { kind: 'accepted', turnId: 'new', branch: 'main', text: steer ? '继续' : 'new topic', requestId: 'new' },
      { kind: 'claimedInput', turnId: 'new' },
    ])
    if (steer) j.commit(j.head(), [{ kind: 'correction', turnId: 'new', requestId: 'steer', text: 'new topic' }])
    const next = await f.reopen()
    const answer = await next.run(() => 'ready', '继续', 'next')
    assert.equal(answer.status, 'completed')
    assert.doesNotMatch(JSON.stringify(next.requests[0].messages), /恢复检查点/)
  }
})

test('mid-turn steer inside a branch worktree preserves session.cwd in TurnProgress', async t => {
  const f = await setup(t)
  const wtDir = join(f.workspace, '.wt-branch')
  mkdirSync(wtDir, { recursive: true })
  const wtFile = join(wtDir, 'out.txt')
  await f.run(() => 'main ready', 'seed main', 'seed-1')
  const mainDoneSeq = f.journal.events().findLast((e) => e.kind === 'completed')!.seq
  f.host.setBranchPolicyResolver((sessionId, branchId) => (
    sessionId === sid && branchId === 'wt-br'
      ? { branchId, forkMode: 'workspace-write', worktreePath: wtDir, baseWorkspaceFingerprint: null }
      : null
  ))
  f.journal.commit(f.journal.head(), [
    { kind: 'fork', turnId: '', branch: 'wt-br', parent: mainDoneSeq, source: 'main', mode: 'workspace-write' },
  ])
  let steerSent = false
  let stepCount = 0
  f.ctx.llm.setTestResponder(async function* (req) {
    f.requests.push(req)
    stepCount += 1
    if (!steerSent) {
      steerSent = true
      await f.actor.steer({ expectedTurnId: f.actor.activeTurnId!, requestId: 'wt-steer-1', text: 'write out.txt' })
      await new Promise((resolve) => {
        if (req.signal?.aborted) return resolve(undefined)
        req.signal?.addEventListener('abort', () => resolve(undefined), { once: true })
      })
      yield { type: 'finish', reason: 'aborted', usage: { inputTokens: 1, outputTokens: 0 } }
      return
    }
    if (stepCount === 2) {
      yield call('write', 'w-wt', { path: wtFile, content: 'inside-worktree' })
      yield { type: 'finish', reason: 'tool_calls', usage: { inputTokens: 5, outputTokens: 5 } }
      return
    }
    yield { type: 'text-delta', text: 'worktree done' }
    yield { type: 'finish', reason: 'stop', usage: { inputTokens: 6, outputTokens: 4 } }
  })
  const result = await f.actor.submit({ requestId: 'wt-req-1', text: 'start in worktree', branch: 'wt-br' })
  assert.equal(result.status, 'completed', `expected completed, got ${result.status} (${result.reason ?? 'no reason'})`)
  assert.equal(readFileSync(wtFile, 'utf8'), 'inside-worktree')
  // If corrected() dropped session.cwd and fell back to workspace root, out.txt inside wtDir
  // would trigger an off-target warning in the follow-up step.
  const followUp = f.requests.at(-1)
  assert.doesNotMatch(JSON.stringify(followUp?.messages ?? []), /目标偏移/)
})

test('tokenMeter.measure uses active forked branch usage and release clears activeBranchBySession', async t => {
  const f = await setup(t)
  const tokenMeter = (f.ctx as unknown as {
    tokenMeter: { measure(session: unknown): { totalTokens: number } | undefined }
    agents: { get(id: string): { session: { id: string; activeBranch?: string } } | undefined; create(opts: { sessionId: string }): Promise<{ agent: { session: { id: string; activeBranch?: string } }; dispose(): Promise<void> }> }
  }).tokenMeter
  const agents = (f.ctx as unknown as {
    agents: { get(id: string): { session: { id: string; activeBranch?: string } } | undefined; create(opts: { sessionId: string }): Promise<{ agent: { session: { id: string; activeBranch?: string } }; dispose(): Promise<void> }> }
  }).agents

  const s = await agents.create({ sessionId: 'branch-meter-s' })
  const j = f.ctx.sessionJournal('branch-meter-s')
  const a = f.ctx.sessionActor('branch-meter-s')
  let callNum = 0
  f.ctx.llm.setTestResponder(async function* () {
    callNum += 1
    yield { type: 'text-delta', text: `ok-${callNum}` }
    yield { type: 'finish', reason: 'stop', usage: { inputTokens: callNum === 1 ? 100 : 777, outputTokens: 5 } }
  })
  await a.submit({ requestId: 'bm-main', text: 'main turn' })
  const doneSeq = j.events().findLast((e) => e.kind === 'completed')!.seq
  j.commit(j.head(), [
    { kind: 'fork', turnId: '', branch: 'fk-meter', parent: doneSeq, source: 'main', mode: 'readonly-think' },
  ])
  await a.submit({ requestId: 'bm-fork', text: 'fork turn', branch: 'fk-meter' })
  const measured = tokenMeter.measure(s.agent.session)
  assert.ok(measured)
  assert.ok(measured.totalTokens >= 777, `expected forked branch usage >= 777, got ${measured.totalTokens}`)

  // Closing the session must clear activeBranchBySession so a reopened session starts on 'main'.
  await s.dispose()
  const reopened = await agents.create({ sessionId: 'branch-meter-s' })
  // Pass an object without explicit activeBranch so measure() consults activeBranchBySession.
  const measuredReopened = tokenMeter.measure({ id: 'branch-meter-s' })
  assert.ok(measuredReopened)
  assert.ok(measuredReopened.totalTokens < 777, `expected reopened session not to inherit stale fk-meter usage, got ${measuredReopened.totalTokens}`)
  await reopened.dispose()
})
