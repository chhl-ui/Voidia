/**
 * M4-1 / Owner Protocol v2.1：domain.query / domain.mutate 薄封套、
 * context.xray / provenance 查询、审批拍板摘要与可回放 state.patch 事件。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installTrial, openTrial } from './host.ts'
import type { Driver } from '../../src/engine/contracts.ts'
import { MemoryStore } from '../../src/memory/index.ts'
import { createOwnerQuery } from '../../src/runtime/owner/owner-query.ts'
import { OwnerV2EventBus, type PendingApprovalDescriptor } from '../../src/runtime/native/owner-v2-bus.ts'
import { createOwnerV2Server, type OwnerV2SessionBinding } from '../../src/runtime/native/owner-v2-server.ts'
import { connectOwnerV2 } from '../../src/runtime/native/owner-v2-client.ts'
import {
  OWNER_V2_CAPABILITIES,
  OWNER_V2_EVENT_KINDS,
  OWNER_V2_MAJOR,
  OWNER_V2_MINOR,
  decodeOwnerV2Request,
  ownerV2PipeName,
  type OwnerV2ApprovalDecisionSummary,
  type OwnerV2EventEnvelope,
  type OwnerV2Frame,
} from '../../src/runtime/native/owner-v2-protocol.ts'
import { bindHost, waitUntil } from '../support/owner-v2-fixture.ts'

function tempRoot(tag: string): string {
  return mkdtempSync(join(tmpdir(), `voidia-native-v21-${tag}-`))
}

function idleDriver(): Driver {
  return {
    stream() {
      throw Error('unexpected model call')
    },
  }
}

test('V21-1 协议升级到 2.1 且 domain.query / domain.mutate 严格解码', () => {
  assert.equal(OWNER_V2_MAJOR, 2)
  assert.equal(OWNER_V2_MINOR, 2)
  for (const capability of ['domain-query', 'domain-mutate', 'context-xray', 'provenance', 'approval-summary', 'state-patch']) {
    assert.ok((OWNER_V2_CAPABILITIES as readonly string[]).includes(capability), `缺少能力 ${capability}`)
  }
  assert.ok((OWNER_V2_EVENT_KINDS as readonly string[]).includes('state.patch'))

  const query = decodeOwnerV2Request({
    type: 'domain.query',
    rpcId: 'q1',
    what: 'context.xray',
    args: { sessionId: 's1', limit: 3 },
  })
  assert.equal(query.ok, true)
  if (query.ok) {
    assert.equal(query.request.type, 'domain.query')
    if (query.request.type === 'domain.query') {
      assert.equal(query.request.what, 'context.xray')
      assert.deepEqual(query.request.args, { sessionId: 's1', limit: 3 })
    }
  }

  const mutate = decodeOwnerV2Request({
    type: 'domain.mutate',
    rpcId: 'm1',
    op: 'task.activate',
    args: { taskId: 't1' },
  })
  assert.equal(mutate.ok, true)
  if (mutate.ok) assert.equal(mutate.request.type, 'domain.mutate')

  const submit = decodeOwnerV2Request({
    type: 'turn.submit',
    rpcId: 's1',
    sessionId: 'sess-1',
    requestId: 'req-1',
    expectedEpoch: 1,
    text: '看看这张图',
    attachments: [
      { path: ' out/pic.png ', kind: 'image', name: ' pic.png ', mimeType: ' image/png ' },
      { path: '', kind: 'file' },
    ],
  })
  assert.equal(submit.ok, true)
  if (submit.ok && submit.request.type === 'turn.submit') {
    assert.deepEqual(submit.request.attachments, [
      { path: 'out/pic.png', kind: 'image', name: 'pic.png', mimeType: 'image/png' },
    ])
  }

  for (const bad of [
    { type: 'domain.query', rpcId: 'q2', what: '' },
    { type: 'domain.query', rpcId: 'q3', what: 'tasks', args: null },
    { type: 'domain.query', rpcId: 'q4', what: 'tasks', args: ['not-object'] },
    { type: 'domain.mutate', rpcId: 'm2', op: '' },
    { type: 'domain.mutate', rpcId: 'm3', op: 'task.activate', args: 'not-object' },
    { type: 'turn.submit', rpcId: 's2', sessionId: 'sess-1', requestId: 'req-2', expectedEpoch: 1, text: 'x', attachments: 'not-array' },
    { type: 'turn.submit', rpcId: 's3', sessionId: 'sess-1', requestId: 'req-3', expectedEpoch: 1, text: 'x', attachments: [{ path: '' }] },
    {
      type: 'turn.submit', rpcId: 's4', sessionId: 'sess-1', requestId: 'req-4', expectedEpoch: 1, text: 'x',
      attachments: Array.from({ length: 17 }, (_, i) => ({ path: `f${i}.png`, kind: 'image' })),
    },
  ]) {
    const decoded = decodeOwnerV2Request(bad)
    assert.equal(decoded.ok, false, `应拒绝 ${JSON.stringify(bad)}`)
    if (!decoded.ok) assert.equal(decoded.code, 'bad-request')
  }

  // 薄封套不能成为绕过固定 actor 的入口：嵌套 args 里的 actor 也必须被拒。
  const forged = decodeOwnerV2Request({
    type: 'domain.mutate',
    rpcId: 'm4',
    op: 'task.activate',
    args: { taskId: 't1', nested: { actor: { kind: 'system' } } },
  })
  assert.equal(forged.ok, false)
  if (!forged.ok) assert.equal(forged.code, 'forbidden-field')
})

test('V21-2 纯 v2 连接经薄封套调用 domain.query / domain.mutate，错误码原样映射', async () => {
  const dir = tempRoot('wire')
  installTrial(dir)
  const host = openTrial(dir, { engine: 'native', driver: idleDriver() })
  const bus = new OwnerV2EventBus(join(dir, 'data', 'owner-v2.sqlite'))
  const pipeName = ownerV2PipeName()
  const seen: Array<{ kind: string; value: string; args?: Record<string, unknown> }> = []
  let server = createOwnerV2Server({
    pipeName,
    bus,
    sessions: new Map([[host.sessionId, bindHost(host)]]),
    domain: {
      query: async (what, args) => {
        seen.push({ kind: 'query', value: what, ...(args === undefined ? {} : { args }) })
        if (what === 'missing') return { ok: false, code: 'unavailable', message: '数据源未配置' }
        if (what === 'explode') throw new Error('boom')
        return { ok: true, data: { what, args: args ?? null, tasks: [{ id: 't1' }] } }
      },
      mutate: async (op, args) => {
        seen.push({ kind: 'mutate', value: op, ...(args === undefined ? {} : { args }) })
        if (op === 'task.reject') return { ok: false, code: 'conflict', message: '修订冲突' }
        return { ok: true, data: { activated: op, args: args ?? null }, receipt: `已执行 ${op}` }
      },
    },
  })
  const client = await connectOwnerV2(pipeName)
  try {
    // handshake-required 先于任何 domain 调用。
    await assert.rejects(
      () => client.domainQuery({ what: 'tasks' }),
      (e: Error & { code?: string }) => e.code === 'handshake-required',
    )

    // 2.0 客户端（只报旧 minor、不带新 capability）仍可握手；服务端回 2.1 能力表。
    const hello = await client.hello({ major: 2, minor: 0, capabilities: ['replay', 'snapshot', 'stop'] })
    assert.equal(hello.major, 2)
    assert.equal(hello.minor, OWNER_V2_MINOR)
    assert.ok(hello.capabilities.includes('domain-query'))
    assert.ok(hello.capabilities.includes('domain-mutate'))
    assert.equal(hello.epoch, 1)

    const q = await client.domainQuery({ what: 'context.xray', args: { sessionId: host.sessionId, limit: 3 } })
    assert.deepEqual(q, {
      what: 'context.xray',
      data: { what: 'context.xray', args: { sessionId: host.sessionId, limit: 3 }, tasks: [{ id: 't1' }] },
    })

    const m = await client.domainMutate({ op: 'task.activate', args: { taskId: 't1', expectedRevision: 2 } })
    assert.deepEqual(m, {
      op: 'task.activate',
      data: { activated: 'task.activate', args: { taskId: 't1', expectedRevision: 2 } },
      receipt: '已执行 task.activate',
    })

    assert.deepEqual(seen, [
      { kind: 'query', value: 'context.xray', args: { sessionId: host.sessionId, limit: 3 } },
      { kind: 'mutate', value: 'task.activate', args: { taskId: 't1', expectedRevision: 2 } },
    ])

    await assert.rejects(
      () => client.domainQuery({ what: 'missing' }),
      (e: Error & { code?: string }) => e.code === 'unavailable',
    )
    await assert.rejects(
      () => client.domainMutate({ op: 'task.reject' }),
      (e: Error & { code?: string }) => e.code === 'conflict',
    )
    await assert.rejects(
      () => client.domainQuery({ what: 'explode' }),
      (e: Error & { code?: string }) => e.code === 'internal',
    )
  } finally {
    client.close()
    server.close()
  }

  // 未注入 domain 处理器的服务端明确回 unsupported-capability，而不是静默成功。
  server = createOwnerV2Server({
    pipeName: ownerV2PipeName(),
    bus,
    sessions: new Map([[host.sessionId, bindHost(host)]]),
  })
  const client2 = await connectOwnerV2(server.pipeName)
  try {
    const hello = await client2.hello({ major: 2, minor: 1 })
    assert.equal(hello.minor, OWNER_V2_MINOR)
    await assert.rejects(
      () => client2.domainQuery({ what: 'tasks' }),
      (e: Error & { code?: string }) => e.code === 'unsupported-capability',
    )
    await assert.rejects(
      () => client2.domainMutate({ op: 'task.activate' }),
      (e: Error & { code?: string }) => e.code === 'unsupported-capability',
    )
  } finally {
    client2.close()
    server.close()
    bus.close()
    await host.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('V21-3 approval.pending 携带拍板摘要（快照同源），state.patch 是可回放事件', async () => {
  const dir = tempRoot('events')
  installTrial(dir)
  const host = openTrial(dir, { engine: 'native', driver: idleDriver() })
  const bus = new OwnerV2EventBus(join(dir, 'data', 'owner-v2.sqlite'))
  const descriptor: PendingApprovalDescriptor = {
    approvalId: 'appr-test-1',
    callId: 'call-1',
    turnId: 'turn-1',
    effectId: 'effect-1',
    taskId: 'task-1',
    stepNo: 2,
    taskRevision: 5,
    tool: 'pwsh',
    argsDigest: 'a'.repeat(64),
    capabilities: ['tool:pwsh'],
    reason: '需要执行工作区脚本\n 并读取测试结果',
  }
  const binding: OwnerV2SessionBinding = {
    ...bindHost(host),
    liveApproval: {
      listPending: () => [descriptor],
      find: (turnId, approvalId) =>
        turnId === descriptor.turnId && approvalId === descriptor.approvalId ? descriptor : undefined,
      answer: () => true,
    },
  }
  const pipeName = ownerV2PipeName()
  const server = createOwnerV2Server({ pipeName, bus, sessions: new Map([[host.sessionId, binding]]) })
  const approvalEvent = bus.recordPendingApproval(host.sessionId, 'main', descriptor)
  const patchEvent1 = bus.recordStatePatch(host.sessionId, {
    domain: 'tasks',
    op: 'task.activate',
    patch: { task: { id: 'task-1', phase: 'active' } },
    receipt: '已激活 task-1',
    ts: 1000,
  })
  const patchEvent2 = bus.recordStatePatch(host.sessionId, {
    domain: 'tasks',
    op: 'task.pause',
    patch: { task: { id: 'task-1', phase: 'paused' } },
    receipt: '已暂停 task-1',
    ts: 2000,
  })
  assert.equal(approvalEvent.kind, 'approval.pending')
  const summary = approvalEvent.payload.decisionSummary as OwnerV2ApprovalDecisionSummary
  assert.equal(summary.headline, '允许 pwsh 执行这一步？')
  assert.equal(summary.reason, '需要执行工作区脚本 并读取测试结果')
  assert.deepEqual(summary.scope, ['tool:pwsh'])
  assert.match(summary.consequence, /仅批准这一次调用/)
  assert.equal(summary.digestShort, 'a'.repeat(16))
  assert.equal(summary.stepNo, 2)
  assert.equal(summary.taskRevision, 5)
  assert.ok(patchEvent2.eventSeq > patchEvent1.eventSeq)
  assert.equal(patchEvent1.kind, 'state.patch')
  assert.deepEqual(patchEvent1.payload, {
    domain: 'tasks',
    op: 'task.activate',
    patch: { task: { id: 'task-1', phase: 'active' } },
    receipt: '已激活 task-1',
    ts: 1000,
  })

  const client = await connectOwnerV2(pipeName)
  const events: OwnerV2EventEnvelope[] = []
  const frames: OwnerV2Frame[] = []
  client.onFrame((frame) => {
    frames.push(frame)
    if (frame.type === 'event') events.push(frame.event)
  })
  try {
    const hello = await client.hello({ major: 2, minor: 1 })
    const snap = await client.snapshot()
    const pending = snap.sessions.find((s) => s.sessionId === host.sessionId)?.pendingApprovals ?? []
    assert.equal(pending.length, 1)
    assert.equal(pending[0]!.approvalId, descriptor.approvalId)
    assert.equal(pending[0]!.decisionSummary?.headline, summary.headline)
    assert.deepEqual(pending[0]!.decisionSummary?.scope, summary.scope)

    await client.subscribe({ afterSeq: 0, expectedEpoch: hello.epoch })
    await waitUntil(() => events.length >= 3, 5000, 'initial replay events')
    assert.deepEqual(events.slice(0, 3).map((e) => e.kind), ['approval.pending', 'state.patch', 'state.patch'])
    assert.deepEqual(events.slice(0, 3).map((e) => e.eventSeq), [
      approvalEvent.eventSeq,
      patchEvent1.eventSeq,
      patchEvent2.eventSeq,
    ])
    assert.equal((events[0]!.payload.decisionSummary as OwnerV2ApprovalDecisionSummary).digestShort, 'a'.repeat(16))
    assert.equal(events[1]!.payload.op, 'task.activate')
    assert.equal((events[2]!.payload.patch as { task: { phase: string } }).task.phase, 'paused')
    // state.patch 不冒充审批/验证事件：每条事件仍是带 eventSeq 的独立 envelope。
    assert.ok(frames.some((f) => f.type === 'synced'))

    // 重启回归：新总线必须从现有水位继续编号，不能因 statePatchSeq 归零撞旧 source_key 丢补丁。
    client.close()
    server.close()
    bus.close()
    const reopenedBus = new OwnerV2EventBus(join(dir, 'data', 'owner-v2.sqlite'))
    try {
      const patchEvent3 = reopenedBus.recordStatePatch(host.sessionId, {
        domain: 'tasks',
        op: 'task.cancel',
        patch: { task: { id: 'task-1', phase: 'cancelled' } },
        receipt: '已取消 task-1',
        ts: 3000,
      })
      assert.ok(patchEvent3.eventSeq > patchEvent2.eventSeq)
      assert.equal(patchEvent3.payload.op, 'task.cancel')
      assert.equal(reopenedBus.headSeq(), patchEvent3.eventSeq)
    } finally {
      reopenedBus.close()
    }
  } finally {
    client.close()
    server.close()
    bus.close()
    await host.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('V21-5 session.switch / session.new：校验 epoch 与可见性，处理器只做会话槽位控制', async () => {
  const dir = tempRoot('sessions')
  installTrial(dir)
  const host = openTrial(dir, { engine: 'native', driver: idleDriver() })
  const bus = new OwnerV2EventBus(join(dir, 'data', 'owner-v2.sqlite'))
  const pipeName = ownerV2PipeName()
  const switches: string[] = []
  let createCalls = 0
  const server = createOwnerV2Server({
    pipeName,
    bus,
    sessions: new Map([[host.sessionId, bindHost(host)]]),
    sessionControl: {
      switch: async (sessionId) => {
        switches.push(sessionId)
        return { ok: true, switched: sessionId === host.sessionId }
      },
      create: async () => {
        createCalls += 1
        return { ok: true, sessionId: `created-${createCalls}` }
      },
    },
  })
  const client = await connectOwnerV2(pipeName)
  try {
    const hello = await client.hello({ major: 2, minor: 1 })
    assert.ok(hello.capabilities.includes('session-control'))

    await assert.rejects(
      () => client.switchSession({ expectedEpoch: hello.epoch + 1, sessionId: host.sessionId }),
      (e: Error & { code?: string }) => e.code === 'stale-epoch',
    )
    assert.deepEqual(switches, [], 'stale-epoch must reject before invoking session handler')
    await assert.rejects(
      () => client.switchSession({ expectedEpoch: hello.epoch, sessionId: 'ghost-session' }),
      (e: Error & { code?: string }) => e.code === 'session-not-visible',
    )

    assert.deepEqual(
      await client.switchSession({ expectedEpoch: hello.epoch, sessionId: host.sessionId }),
      { sessionId: host.sessionId, switched: true },
    )
    assert.deepEqual(switches, [host.sessionId])

    const created = await client.newSession({ expectedEpoch: hello.epoch })
    assert.deepEqual(created, { sessionId: 'created-1', created: true })
    assert.equal(createCalls, 1)
    await assert.rejects(
      () => client.newSession({ expectedEpoch: hello.epoch + 1 }),
      (e: Error & { code?: string }) => e.code === 'stale-epoch',
    )
    assert.equal(createCalls, 1, 'stale-epoch must reject before creating a session')
  } finally {
    client.close()
    server.close()
    bus.close()
    await host.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('V21-4 context.xray 读注入清单（不含正文）且 provenance 返回账本硬标签', async () => {
  const dir = tempRoot('query')
  installTrial(dir)
  const host = openTrial(dir, { engine: 'native', driver: idleDriver() })
  const store = MemoryStore.open(join(dir, 'data', 'memory.sqlite'))
  try {
    // 绑定任务 + 一个真实证据文件。
    const created = host.ledger.create({ kind: 'owner' }, {
      title: 'X-Ray 任务',
      objective: '给出可追溯结论',
      acceptance: { kind: 'owner-confirm' },
    })
    const active = host.ledger.activate({ kind: 'owner' }, created)
    host.ledger.bindSession({ kind: 'owner' }, active, host.sessionId)
    mkdirSync(join(dir, 'workspace', 'out'), { recursive: true })
    const artifact = join(dir, 'workspace', 'out', 'report.md')
    writeFileSync(artifact, '# result\nvalue=42\n', 'utf8')
    host.ledger.addEvidence({ kind: 'owner' }, host.ledger.get(created.id), {
      artifactPath: artifact,
      producedBy: 'owner-test',
    })
    const task = host.ledger.get(created.id)

    store.recordInjection({
      sessionId: host.sessionId,
      turn: 2,
      step: 1,
      injected: 2,
      hitIds: ['fact-xray'],
      kinds: { fact: 1 },
      usedChars: 123,
      limit: 6,
      outcome: 'injected',
      chain: 'assembly',
      chains: ['memory', 'skill'],
      droppedChains: ['proactive'],
      ephemeralChains: ['epilogue'],
      budgetTokens: 1000,
      tierTokens: { tier0: 200, tier1: 100, tier2: 150, tier3: 400 },
      tier1Version: 'v1-test',
      entries: [
        { id: 'e-kept', chain: 'memory', tier: 2, version: 'rev1', tokens: 50, kept: true, delivery: 'persistent' },
        { id: 'e-dropped', chain: 'proactive', tier: 3, tokens: 60, kept: false, dropReason: 'budget' },
      ],
      cacheReadTokens: 512,
    })
    // 一条更晚的非总账注入：xray.latest 仍应优先取 assembly 总账。
    store.recordInjection({
      sessionId: host.sessionId,
      turn: 3,
      step: 0,
      injected: 1,
      hitIds: ['fact-only'],
      kinds: { fact: 1 },
      usedChars: 40,
      limit: 6,
      outcome: 'injected',
      chain: 'memory',
    })

    const query = createOwnerQuery({
      ledger: host.ledger,
      memory: store,
      sessionsRoot: join(dir, 'sessions'),
      currentSessionId: () => host.sessionId,
    })

    const xray = await query({ type: 'query', id: 'x1', what: 'context.xray' })
    assert.equal(xray.ok, true)
    if (xray.ok) {
      const data = xray.data as {
        sessionId: string
        task: { id: string; objective: string; phase: string; revision: number } | null
        latest: { turn: number; chain?: string } | null
        attention: {
          usedTokens: number
          remainingTokens: number
          budgetTokens: number
          layers: Array<{ tier: string; tokens: number }>
          entries: Array<{ id: string; kept: boolean }>
          droppedChains: string[]
          cacheReadTokens: number
          keptChains: string[]
        } | null
        recent: Array<{ turn: number; usedTokens: number | null }>
      }
      assert.equal(data.sessionId, host.sessionId)
      assert.equal(data.task?.id, task?.id)
      assert.equal(data.task?.objective, '给出可追溯结论')
      assert.equal(data.task?.phase, task?.phase)
      assert.equal(data.latest?.turn, 2)
      assert.equal(data.latest?.chain, 'assembly')
      assert.equal(data.attention?.usedTokens, 850)
      assert.equal(data.attention?.remainingTokens, 150)
      assert.equal(data.attention?.budgetTokens, 1000)
      assert.deepEqual(data.attention?.layers, [
        { tier: 'tier0', tokens: 200 },
        { tier: 'tier1', tokens: 100 },
        { tier: 'tier2', tokens: 150 },
        { tier: 'tier3', tokens: 400 },
      ])
      assert.deepEqual(data.attention?.keptChains, ['memory', 'skill'])
      assert.deepEqual(data.attention?.droppedChains, ['proactive'])
      assert.equal(data.attention?.cacheReadTokens, 512)
      assert.equal(data.attention?.entries.length, 2)
      assert.equal(data.recent.length, 2)
      assert.equal(data.recent[0]!.turn, 3)
      assert.equal(data.recent[0]!.usedTokens, null)
      // 返回值只有元数据：记录里没有正文 text 字段，hitIds 只是命中标识。
      assert.equal(Object.hasOwn(data.latest as object, 'text'), false)
    }

    const empty = await query({ type: 'query', id: 'x2', what: 'context.xray', args: { sessionId: 'no-such-session' } })
    assert.equal(empty.ok, true)
    if (empty.ok) {
      const data = empty.data as { latest: unknown; attention: unknown; task: unknown; recent: unknown[] }
      assert.equal(data.latest, null)
      assert.equal(data.attention, null)
      assert.equal(data.task, null)
      assert.deepEqual(data.recent, [])
    }

    const prov = await query({ type: 'query', id: 'p1', what: 'provenance' })
    assert.equal(prov.ok, true)
    if (prov.ok) {
      const data = prov.data as {
        taskId: string
        items: Array<{
          kind: string
          source: string
          path: string
          sha256: string
          tag: string
          producedBy: string
          recordedAt: number
        }>
        review: unknown
        lastRejection: unknown
      }
      assert.equal(data.taskId, created.id)
      assert.equal(data.items.length, 1)
      const evidence = host.ledger.evidence(created.id)[0]!
      assert.equal(data.items[0]!.kind, 'evidence')
      assert.equal(data.items[0]!.source, 'ledger.evidence')
      assert.equal(data.items[0]!.path, artifact)
      assert.equal(data.items[0]!.sha256, evidence.sha256)
      assert.equal(data.items[0]!.tag, `file-sha256:${evidence.sha256}`)
      assert.equal(data.items[0]!.producedBy, 'owner-test')
      assert.equal(data.items[0]!.recordedAt, evidence.recordedAt)
      assert.equal(data.review, null)
    }

    const badProv = await query({ type: 'query', id: 'p2', what: 'provenance', args: { taskId: 'no-such-task' } })
    assert.equal(badProv.ok, false)
    if (!badProv.ok) assert.equal(badProv.error.code, 'bad-request')
  } finally {
    store.close()
    await host.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
