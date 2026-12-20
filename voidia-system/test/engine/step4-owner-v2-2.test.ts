/**
 * Stage 1 / Owner Protocol v2.2：
 * - 握手兼容（v2.1 客户端仍可连接 v2.2 服务端）
 * - session.fork（幂等、冲突、非 completed 拒分叉、branch.forked、initialPrompt）
 * - session.graph（<=280 预览、工具折叠计数、trunk/fork/synthesis 边、branchFilter）
 * - session.bodies（512 KiB/包、128 KiB/条、64 KiB/正文、8 KiB/工具字段、<=12 process、UTF-8 安全）
 * - branch.synthesize（<=500 字、防自环、受保护路径拒收、污点与 local-only 单调传染、目标前缀回流）
 * - U1 基准：1,000 轮合成 SessionJournal 上单页与双并发 session.bodies 延迟实测
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installTrial, openTrial } from './host.ts'
import type { Driver, Entry, Frame } from '../../src/engine/contracts.ts'
import { project } from '../../src/engine/history.ts'
import { SessionJournal } from '../../src/runtime/native/journal.ts'
import { OwnerV2EventBus } from '../../src/runtime/native/owner-v2-bus.ts'
import { createOwnerV2Server } from '../../src/runtime/native/owner-v2-server.ts'
import { connectOwnerV2 } from '../../src/runtime/native/owner-v2-client.ts'
import {
  OWNER_V2_CAPABILITIES,
  OWNER_V2_EVENT_KINDS,
  OWNER_V2_MAJOR,
  OWNER_V2_MINOR,
  decodeOwnerV2Request,
  ownerV2PipeName,
  type OwnerV2EventEnvelope,
} from '../../src/runtime/native/owner-v2-protocol.ts'
import {
  MAX_MESSAGE_BYTES,
  MAX_PROCESS_PER_MESSAGE,
  MAX_RESPONSE_BYTES,
  MAX_TEXT_BYTES,
  MAX_TOOL_FIELD_BYTES,
  readSessionBodies,
  truncateUtf8Bytes,
} from '../../src/runtime/native/session-dag.ts'
import { bindHost, waitUntil } from '../support/owner-v2-fixture.ts'

function tempRoot(tag: string): string {
  return mkdtempSync(join(tmpdir(), `voidia-native-v22-${tag}-`))
}

function scriptedDriver(scripts: Array<() => AsyncIterable<Frame>>): Driver {
  let idx = 0
  return {
    stream() {
      const fn = scripts[idx++]
      if (!fn) throw Error('unexpected extra model call')
      return fn()
    },
  }
}

test('V22-1 协议 2.2 声明与严格解码校验（禁自环、限 500 字、限 40 selectors、禁 actor）', () => {
  assert.equal(OWNER_V2_MAJOR, 2)
  assert.equal(OWNER_V2_MINOR, 2)
  for (const c of ['dag-fork', 'bounded-bodies', 'branch-synthesize']) {
    assert.ok((OWNER_V2_CAPABILITIES as readonly string[]).includes(c), `missing cap ${c}`)
  }
  for (const k of ['branch.forked', 'turn.steered']) {
    assert.ok((OWNER_V2_EVENT_KINDS as readonly string[]).includes(k), `missing event ${k}`)
  }

  assert.equal(decodeOwnerV2Request({
    type: 'session.fork', rpcId: 'f1', sessionId: 's1', requestId: 'rf1',
    expectedEpoch: 1, sourceBranch: 'main', atSeq: 3, actor: { kind: 'model' },
  }).ok, false)
  assert.equal(decodeOwnerV2Request({
    type: 'session.fork', rpcId: 'f2', sessionId: 's1', requestId: 'rf2',
    expectedEpoch: 1, sourceBranch: 'main', atSeq: 3, newBranchId: 'main',
  }).ok, false)
  assert.equal(decodeOwnerV2Request({
    type: 'session.fork', rpcId: 'f3', sessionId: 's1', requestId: 'rf3',
    expectedEpoch: 1, sourceBranch: 'main', atSeq: 3, newBranchId: 'branch-ok', mode: 'readonly-think',
  }).ok, true)

  assert.equal(decodeOwnerV2Request({
    type: 'branch.synthesize', rpcId: 'sy1', sessionId: 's1', requestId: 'rsy1',
    expectedEpoch: 1, sourceBranch: 'branch-a', targetBranch: 'branch-a', sourceSeqs: [1], summary: 'self',
  }).ok, false)
  assert.equal(decodeOwnerV2Request({
    type: 'branch.synthesize', rpcId: 'sy2', sessionId: 's1', requestId: 'rsy2',
    expectedEpoch: 1, sourceBranch: 'branch-a', targetBranch: 'main', sourceSeqs: [1], summary: 'x'.repeat(501),
  }).ok, false)
  assert.equal(decodeOwnerV2Request({
    type: 'branch.synthesize', rpcId: 'sy3', sessionId: 's1', requestId: 'rsy3',
    expectedEpoch: 1, sourceBranch: 'branch-a', targetBranch: 'main', sourceSeqs: [1], summary: '   ',
  }).ok, false)

  assert.equal(decodeOwnerV2Request({
    type: 'session.bodies', rpcId: 'b1', sessionId: 's1',
    selectors: Array.from({ length: 41 }, (_, i) => ({ branchId: 'main', seq: i + 1 })),
  }).ok, false)
  assert.equal(decodeOwnerV2Request({
    type: 'session.bodies', rpcId: 'b2', sessionId: 's1',
    selectors: [{ branchId: 'main', seq: 1 }], limit: 21,
  }).ok, false)

  // UTF-8 surrogate safety check (emoji + CJK)
  const mixed = '你好😀世界🚀'.repeat(10)
  const cut = truncateUtf8Bytes(mixed, 19)
  assert.equal(cut.truncated, true)
  assert.ok(Buffer.byteLength(cut.text, 'utf8') <= 19)
  assert.ok(!cut.text.includes('\uFFFD'))
  assert.equal(Buffer.from(cut.text, 'utf8').toString('utf8'), cut.text)
})

test('V22-2 v2.1 客户端兼容 + session.fork + session.graph + branch.synthesize + 污点/local-only 传染', async () => {
  const dir = tempRoot('e2e')
  installTrial(dir)
  const ws = join(dir, 'workspace')
  const secretDir = join(ws, 'secret-local')
  mkdirSync(secretDir, { recursive: true })
  writeFileSync(join(secretDir, 'note.txt'), 'TOP_SECRET', 'utf8')

  const host = openTrial(dir, {
    engine: 'native',
    driver: scriptedDriver([
      async function* () {
        yield { kind: 'usage', input: 10, output: 10 }
        yield { kind: 'text', text: 'A'.repeat(400) }
        yield { kind: 'finish', reason: 'stop' }
      },
      async function* () {
        yield { kind: 'usage', input: 12, output: 12 }
        yield { kind: 'text', text: 'Branch answer explaining mechanism X.' }
        yield { kind: 'finish', reason: 'stop' }
      },
    ]),
  })
  const bus = new OwnerV2EventBus(join(dir, 'data', 'owner-v2.sqlite'))
  const pipeName = ownerV2PipeName()
  const baseBinding = bindHost(host)
  const server = createOwnerV2Server({
    pipeName,
    bus,
    sessions: new Map([[host.sessionId, {
      ...baseBinding,
      workspace: ws,
      protectedRoots: [join(dir, 'data')],
      checkLocalOnlyPath: (p) => p.toLowerCase().includes('secret-local'),
    }]]),
  })

  try {
    // 1) v2.1 legacy client handshake still works seamlessly
    const legacy = await connectOwnerV2(pipeName)
    try {
      const hLegacy = await legacy.hello({
        major: 2,
        minor: 1,
        capabilities: ['replay', 'snapshot', 'steer', 'approval', 'stop', 'verify', 'domain-query', 'domain-mutate'],
      })
      assert.equal(hLegacy.major, 2)
      assert.equal(hLegacy.minor, 2)
    } finally {
      legacy.close()
    }

    // 2) Full v2.2 workflow
    const client = await connectOwnerV2(pipeName)
    try {
      const hello = await client.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR })
      const events: OwnerV2EventEnvelope[] = []
      client.onFrame(f => { if (f.type === 'event') events.push(f.event) })
      await client.subscribe({ afterSeq: 0, expectedEpoch: hello.epoch })

      // Main turn 1
      await client.submit({
        sessionId: host.sessionId,
        requestId: 'm-turn-1',
        expectedEpoch: hello.epoch,
        text: 'Explain optical baseline',
      })
      await waitUntil(() => events.some(e => e.kind === 'turn.completed'), 3000, 'main turn 1 completed')
      const completedMainSeq = host.journal.events().findLast(e => e.kind === 'completed')!.seq

      // Non-completed seq rejected
      await assert.rejects(
        () => client.forkSession({
          sessionId: host.sessionId,
          requestId: 'fk-bad',
          expectedEpoch: hello.epoch,
          sourceBranch: 'main',
          atSeq: 1,
        }),
        (e: Error & { code?: string }) => e.code === 'bad-request',
      )

      // Fork with initialPrompt
      const fork1 = await client.forkSession({
        sessionId: host.sessionId,
        requestId: 'fk-1',
        expectedEpoch: hello.epoch,
        sourceBranch: 'main',
        atSeq: completedMainSeq,
        newBranchId: 'branch-x',
        mode: 'readonly-think',
        quoteText: 'baseline',
        initialPrompt: 'Dive into mechanism X',
      })
      assert.equal(fork1.branchId, 'branch-x')
      assert.equal(fork1.duplicate, false)
      assert.ok(fork1.initialTurnId)

      // Idempotent retry
      const forkDup = await client.forkSession({
        sessionId: host.sessionId,
        requestId: 'fk-1',
        expectedEpoch: hello.epoch,
        sourceBranch: 'main',
        atSeq: completedMainSeq,
        newBranchId: 'branch-x',
      })
      assert.equal(forkDup.duplicate, true)
      assert.equal(forkDup.branchId, 'branch-x')

      // Conflict with different params
      await assert.rejects(
        () => client.forkSession({
          sessionId: host.sessionId,
          requestId: 'fk-1',
          expectedEpoch: hello.epoch,
          sourceBranch: 'main',
          atSeq: completedMainSeq,
          newBranchId: 'branch-other',
        }),
        (e: Error & { code?: string }) => e.code === 'request-conflict',
      )

      await waitUntil(
        () => events.some(e => e.kind === 'branch.forked' && e.branchId === 'branch-x')
          && events.some(e => e.kind === 'turn.completed' && e.branchId === 'branch-x'),
        3000,
        'branch-x forked and completed',
      )

      // Graph check (<= 280 preview, trunk + fork edges)
      const g = await client.sessionGraph({ sessionId: host.sessionId })
      assert.equal(g.branches.length, 2)
      const mainNode = g.nodes.find(n => n.branchId === 'main')!
      assert.equal(mainNode.answerTruncated, true)
      assert.ok(mainNode.answerPreview.length <= 280)
      assert.ok(g.edges.some(e => e.kind === 'fork' && e.fromNodeId === mainNode.nodeId))

      // branchFilter hides unrelated branches
      const gf = await client.sessionGraph({ sessionId: host.sessionId, branchFilter: 'main' })
      assert.deepEqual(gf.branches.map(b => b.branchId), ['main'])

      // Protected path ref rejected
      const branchDoneSeq = host.journal.events().findLast(e => e.kind === 'completed')!.seq
      await assert.rejects(
        () => client.synthesizeBranch({
          sessionId: host.sessionId,
          requestId: 'syn-bad-path',
          expectedEpoch: hello.epoch,
          sourceBranch: 'branch-x',
          sourceSeqs: [branchDoneSeq],
          targetBranch: 'main',
          summary: 'bad ref',
          evidenceRefs: [join(dir, 'data', 'core.sqlite')],
        }),
        (e: Error & { code?: string }) => e.code === 'bad-request',
      )

      // Local-only path propagates sensitivity monotonically
      const syn = await client.synthesizeBranch({
        sessionId: host.sessionId,
        requestId: 'syn-1',
        expectedEpoch: hello.epoch,
        sourceBranch: 'branch-x',
        sourceSeqs: [branchDoneSeq],
        targetBranch: 'main',
        summary: 'Mechanism X confirmed with local note.',
        evidenceRefs: ['secret-local/note.txt'],
      })
      assert.equal(syn.sensitivity, 'local-only')
      assert.equal(host.authority.isSessionLocalOnly(host.sessionId), true)

      // Projected into main history without dumping branch-x intermediate turns
      const mainProj = project(host.journal.events(), 'main')
      assert.ok(mainProj.some(n => n.text.includes('Mechanism X confirmed with local note.')))
      assert.ok(!mainProj.some(n => n.text.includes('Dive into mechanism X')))

      const gAfter = await client.sessionGraph({ sessionId: host.sessionId })
      assert.ok(gAfter.edges.some(e => e.kind === 'synthesis' && e.toNodeId === syn.nodeId))
    } finally {
      client.close()
    }
  } finally {
    server.close()
    bus.close()
    await host.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('V22-3 session.bodies 严守字节与折叠 process 上限', () => {
  const dir = tempRoot('bodies-cap')
  const journal = new SessionJournal(join(dir, 'session.sqlite'), true)
  try {
    // 1 massive turn with 16 tools and 100 KB user/answer text
    const turnId = 't-big'
    const entries: Entry[] = [
      { kind: 'accepted', turnId, requestId: 'r-big', text: 'U'.repeat(90_000), branch: 'main' },
      { kind: 'claimedInput', turnId },
    ]
    for (let i = 0; i < 16; i++) {
      entries.push(
        { kind: 'invocation', turnId, batchId: 'b1', id: `eff-${i}`, call: { callId: `c-${i}`, name: 'read', args: { blob: 'A'.repeat(20_000) } }, text: '' },
        { kind: 'observation', turnId, id: `eff-${i}`, outcome: 'ok', receipt: 'R'.repeat(20_000) },
      )
    }
    entries.push(
      { kind: 'settling', turnId, revision: 0, text: 'S'.repeat(90_000), claim: false },
      { kind: 'completed', turnId },
    )
    journal.commit(journal.head(), entries)

    const bodyRes = readSessionBodies({
      sessionId: 's1',
      journal,
      selectors: [{ branchId: 'main', seq: 2 }],
    })
    const payload = bodyRes.messages['main:2']!
    assert.ok(payload)
    assert.equal(payload.userTruncated, true)
    assert.equal(payload.answerTruncated, true)
    assert.ok(Buffer.byteLength(payload.userText, 'utf8') <= MAX_TEXT_BYTES)
    assert.ok(Buffer.byteLength(payload.answerText, 'utf8') <= MAX_TEXT_BYTES)
    assert.ok(payload.process.length <= MAX_PROCESS_PER_MESSAGE)
    assert.ok(payload.omittedProcess >= 4)
    for (const p of payload.process) {
      assert.ok(Buffer.byteLength(p.argsPreview, 'utf8') <= MAX_TOOL_FIELD_BYTES)
      assert.ok(Buffer.byteLength(p.receiptPreview, 'utf8') <= MAX_TOOL_FIELD_BYTES)
    }
    assert.ok(Buffer.byteLength(JSON.stringify(payload), 'utf8') <= MAX_MESSAGE_BYTES)
    assert.ok(Buffer.byteLength(JSON.stringify(bodyRes), 'utf8') <= MAX_RESPONSE_BYTES)
  } finally {
    journal.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('V22-4 turn.steer 在工具在途排队并仅广播 1 条去重 turn.steered', async () => {
  const dir = tempRoot('steer-dedup')
  installTrial(dir)
  let releaseTool!: () => void
  let toolEntered!: () => void
  const entered = new Promise<void>((r) => { toolEntered = r })
  const gate = new Promise<void>((r) => { releaseTool = r })
  let step = 0
  const host = openTrial(dir, {
    engine: 'native',
    driver: scriptedDriver([
      async function* () {
        step++
        yield { kind: 'usage', input: 5, output: 1 }
        yield { kind: 'call', callId: 'c1', name: 'read', args: { path: 'a.txt' } }
        yield { kind: 'finish', reason: 'tool' }
      },
      async function* () {
        step++
        yield { kind: 'usage', input: 8, output: 4 }
        yield { kind: 'text', text: 'Steered after tools done.' }
        yield { kind: 'finish', reason: 'stop' }
      },
    ]),
  })
  // Override actor invoke via a direct AgentActor test harness over real Owner v2 server
  const { AgentActor } = await import('../../src/engine/actor.ts')
  const toolJournal = new SessionJournal(join(dir, 'data', 'tool-steer.sqlite'), true)
  const toolActor = new AgentActor({
    journal: toolJournal,
    uid: (() => { let n = 0; return () => `ts-${++n}` })(),
    boundTask: () => undefined,
    revision: () => 0,
    compile: async () => ({ model: 'm', zones: [], keys: [], dropped: [], estimatedTokens: 1, reused: 0 }),
    driver: scriptedDriver([
      async function* () {
        yield { kind: 'usage', input: 5, output: 1 }
        yield { kind: 'call', callId: 'c1', name: 'read', args: { path: 'a.txt' } }
        yield { kind: 'finish', reason: 'tool' }
      },
      async function* () {
        yield { kind: 'usage', input: 8, output: 4 }
        yield { kind: 'text', text: 'Steered after tools done.' }
        yield { kind: 'finish', reason: 'stop' }
      },
    ]),
    execution: {
      kind: 'runtime',
      async invoke() {
        toolEntered()
        await gate
        return { content: 'ok', isError: false }
      },
    },
  })
  const bus = new OwnerV2EventBus(join(dir, 'data', 'owner-v2.sqlite'))
  const pipeName = ownerV2PipeName()
  const baseBinding = bindHost(host)
  const server = createOwnerV2Server({
    pipeName,
    bus,
    sessions: new Map([['s-tool', { ...baseBinding, sessionId: 's-tool', actor: toolActor, journal: toolJournal }]]),
  })
  try {
    const client = await connectOwnerV2(pipeName)
    try {
      const hello = await client.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR })
      const events: OwnerV2EventEnvelope[] = []
      client.onFrame((f) => { if (f.type === 'event') events.push(f.event) })
      await client.subscribe({ afterSeq: 0, expectedEpoch: hello.epoch })
      const sub = await client.submit({
        sessionId: 's-tool',
        requestId: 'r-tool',
        expectedEpoch: hello.epoch,
        text: 'read then explain',
      })
      await entered
      const steered = await client.steer({
        sessionId: 's-tool',
        requestId: 'st-tool-1',
        expectedEpoch: hello.epoch,
        expectedTurnId: sub.turnId,
        text: 'answer in Chinese',
      })
      assert.equal(steered.mode, 'queued-after-tools')
      releaseTool()
      await waitUntil(() => events.some((e) => e.kind === 'turn.completed'), 3000, 'steered turn completed')
      const steeredEvents = events.filter((e) => e.kind === 'turn.steered')
      assert.equal(steeredEvents.length, 1, 'turn.steered must be deduplicated across live emit and journal commit')
      assert.equal(steeredEvents[0]!.payload.mode, 'queued-after-tools')
      assert.equal(toolJournal.events().some((e) => e.kind === 'correction' && e.requestId === 'st-tool-1'), true)
      assert.equal(step, 0)
    } finally {
      client.close()
    }
  } finally {
    server.close()
    bus.close()
    await toolActor.drain()
    toolJournal.close()
    await host.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('U1-BENCH 1,000 轮合成 SessionJournal 上 session.bodies 分页延迟基准', async () => {
  const dir = tempRoot('u1-bench')
  const journal = new SessionJournal(join(dir, 'session.sqlite'), true)
  try {
    const selectors: Array<{ branchId: string; seq: number }> = []
    for (let i = 0; i < 1000; i++) {
      const turnId = `t-${i}`
      const head = journal.head()
      journal.commit(head, [
        { kind: 'accepted', turnId, requestId: `r-${i}`, text: `Question ${i}: ` + 'x'.repeat(200), branch: 'main' },
        { kind: 'claimedInput', turnId },
        { kind: 'settling', turnId, revision: 0, text: `Answer ${i}: ` + 'y'.repeat(600), claim: false },
        { kind: 'completed', turnId },
      ])
      if (i % 50 === 0) selectors.push({ branchId: 'main', seq: head + 2 })
    }
    // Single-page samples
    const samples: number[] = []
    for (let iter = 0; iter < 20; iter++) {
      const t0 = performance.now()
      const res = readSessionBodies({ sessionId: 'bench', journal, selectors: selectors.slice(0, 10), limit: 10 })
      samples.push(performance.now() - t0)
      assert.equal(Object.keys(res.messages).length, 10)
    }
    // 2-concurrent reads
    const concSamples: number[] = []
    for (let iter = 0; iter < 10; iter++) {
      const t0 = performance.now()
      const [a, b] = await Promise.all([
        Promise.resolve().then(() => readSessionBodies({ sessionId: 'bench', journal, selectors: selectors.slice(0, 10), limit: 10 })),
        Promise.resolve().then(() => readSessionBodies({ sessionId: 'bench', journal, selectors: selectors.slice(10, 20), limit: 10 })),
      ])
      concSamples.push(performance.now() - t0)
      assert.equal(Object.keys(a.messages).length, 10)
      assert.equal(Object.keys(b.messages).length, 10)
    }
    samples.sort((a, b) => a - b)
    concSamples.sort((a, b) => a - b)
    const p50 = samples[Math.floor(samples.length * 0.5)]!
    const p95 = samples[Math.floor(samples.length * 0.95)]!
    const cp95 = concSamples[Math.floor(concSamples.length * 0.95)]!
    console.log(`[U1-BENCH] 1000 turns: single p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms | 2-concurrent p95=${cp95.toFixed(2)}ms`)
    assert.ok(p95 < 500, `unexpected pathological latency: p95=${p95}ms`)
  } finally {
    journal.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
