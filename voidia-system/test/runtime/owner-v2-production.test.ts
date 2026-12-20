/**
 * Owner Protocol v2 Production Wiring Integration Suite (OP1–OP6).
 * Verifies real production `startRuntime({ engine: 'native' })` + `startOwnerV2Production()`:
 * - OP1: Atomic `<dataRoot>/owner-v2.endpoint` publish & reverse-order cleanup on close.
 * - OP2: Pure Owner v2 client drives real Native turn + tool execution, reviewed event flow, and reconnect replay.
 * - OP3: Production `approval/request` bridge -> `approval.pending`, stale-approval rejection, and fail-closed disconnect.
 * - OP4: Dynamically opened primary sessions auto-attach; worker/subagent sessions stay hidden.
 * - OP5: Independent `stop(S2)` under backpressure plus `task.verify` -> `task.verified`.
 * - OP6: `resolveOwnerV2Enabled` respects engine/env gates and production bridge loads zero `@deepseek-ai/*`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { startRuntime } from '../../src/runtime/start.ts'
import { createStopHooks } from '../../src/runtime/guards/stop-hooks.ts'
import { StopController } from '../../src/stop/index.ts'
import { connectOwnerV2, OwnerV2RpcError } from '../../src/runtime/native/owner-v2-client.ts'
import {
  OWNER_V2_ENDPOINT_FILE,
  readOwnerV2Endpoint,
  type OwnerV2EventEnvelope,
  type OwnerV2Frame,
} from '../../src/runtime/native/owner-v2-protocol.ts'
import {
  resolveOwnerV2Enabled,
  startOwnerV2Production,
} from '../../src/runtime/native/owner-v2-production.ts'
import { makeTmp } from '../support/tmp.ts'
import {
  installNativeScriptedLlm,
  openNativePrimarySession,
  REPO_ROOT,
  waitFor,
  WIN,
} from '../support/owner-v2-production-fixture.ts'
test('OP1 atomic owner-v2.endpoint publish and reverse-order cleanup', { skip: !WIN }, async () => {
  const tmp = makeTmp('voidia-op1-')
  const dataRoot = join(tmp.dir, 'data')
  const workspace = join(tmp.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(workspace, { recursive: true })

  const app = await startRuntime({ dataRoot, workspace, mode: 'normal' })
  const v2 = startOwnerV2Production({ app, dataRoot })
  try {
    const epPath = join(dataRoot, OWNER_V2_ENDPOINT_FILE)
    assert.equal(existsSync(epPath), true, 'owner-v2.endpoint should exist after start')
    const ep = readOwnerV2Endpoint(dataRoot)
    assert.ok(ep, 'readOwnerV2Endpoint should parse valid endpoint')
    assert.equal(ep.version, '2.2')
    assert.equal(ep.engine, 'native')
    assert.equal(ep.pipe, v2.pipeName)
    assert.equal(ep.pid, process.pid)

    const client = await connectOwnerV2(ep.pipe)
    try {
      const hello = await client.hello({ major: 2, minor: 0 })
      assert.equal(hello.major, 2)
      assert.equal(hello.minor, 2)
    } finally {
      client.close()
    }
  } finally {
    v2.close()
    assert.equal(existsSync(join(dataRoot, OWNER_V2_ENDPOINT_FILE)), false, 'endpoint must be removed on close')
    assert.equal(readOwnerV2Endpoint(dataRoot), undefined)
    await app.dispose()
    tmp.cleanup()
  }
})

test('OP2 pure Owner v2 drives Native turn + real tool execution and reconnect replay', { skip: !WIN }, async () => {
  const tmp = makeTmp('voidia-op2-')
  const dataRoot = join(tmp.dir, 'data')
  const workspace = join(tmp.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(workspace, { recursive: true })

  const outFile = join(workspace, 'hello-v2.txt')
  const app = await startRuntime({ dataRoot, workspace, mode: 'normal' })
  installNativeScriptedLlm(app, [
    {
      text: 'writing file',
      toolCalls: [{ id: 'tc-write-1', name: 'write', arguments: { file_path: outFile, content: 'owner-v2-ok' } }],
    },
    { text: 'file written via owner v2' },
  ])
  const sid = 'op2-primary'
  await openNativePrimarySession(app, sid, workspace)
  const v2 = startOwnerV2Production({ app, dataRoot })
  try {
    const client1 = await connectOwnerV2(v2.pipeName)
    const durableEvents: OwnerV2EventEnvelope[] = []
    const deltas: string[] = []
    const frames: OwnerV2Frame[] = []
    client1.onFrame((f) => {
      frames.push(f)
      if (f.type === 'event') durableEvents.push(f.event)
      if (f.type === 'ephemeral' && f.kind === 'delta') deltas.push(f.text)
    })

    const hello = await client1.hello({ major: 2, minor: 0 })
    assert.ok(hello.visibleSessions.includes(sid), 'primary session should be visible')
    await client1.subscribe({ afterSeq: 0, expectedEpoch: hello.epoch })
    await waitFor(() => frames.find((f) => f.type === 'synced'), 5_000, 'initial synced')

    const sub = await client1.submit({
      sessionId: sid,
      requestId: 'op2-req-1',
      expectedEpoch: hello.epoch,
      text: 'write hello-v2.txt',
    })
    assert.equal(sub.duplicate, false)

    const doneEv = await waitFor(
      () => durableEvents.find((e) => e.kind === 'turn.completed' && e.turnId === sub.turnId),
      10_000,
      'turn.completed',
    )
    assert.equal(doneEv.payload.authoritativeCompletion, false)
    assert.equal(readFileSync(outFile, 'utf8'), 'owner-v2-ok')

    const kinds = durableEvents.filter((e) => e.turnId === sub.turnId).map((e) => e.kind)
    for (const reqKind of ['input.accepted', 'turn.started', 'step.planned', 'effect.settled', 'turn.completed'] as const) {
      assert.ok(kinds.includes(reqKind), `missing durable event ${reqKind}; got ${kinds.join(', ')}`)
    }
    const settled = durableEvents.find((e) => e.kind === 'effect.settled' && e.turnId === sub.turnId)
    assert.ok(settled, 'expected effect.settled from production observation')
    assert.equal(settled.payload.tool, 'write')
    assert.equal(settled.payload.outcome, 'succeeded')
    assert.ok(deltas.join('').includes('file written via owner v2'), 'expected streamed text deltas')

    // Reconnect from mid-cursor and verify zero duplicates and complete tail replay.
    const midSeq = settled.eventSeq
    client1.close()

    const client2 = await connectOwnerV2(v2.pipeName)
    const replayed: OwnerV2EventEnvelope[] = []
    let synced2 = false
    client2.onFrame((f) => {
      if (f.type === 'event') replayed.push(f.event)
      if (f.type === 'synced') synced2 = true
    })
    try {
      const hello2 = await client2.hello({ major: 2, minor: 0 })
      await client2.subscribe({ afterSeq: midSeq, expectedEpoch: hello2.epoch })
      await waitFor(() => (synced2 ? true : undefined), 5_000, 'reconnect synced')
      assert.ok(replayed.every((e) => e.eventSeq > midSeq), 'replayed events must be strictly after cursor')
      assert.ok(replayed.some((e) => e.kind === 'turn.completed' && e.turnId === sub.turnId))
      const seqs = replayed.map((e) => e.eventSeq)
      assert.equal(new Set(seqs).size, seqs.length, 'replayed eventSeq must have no duplicates')
    } finally {
      client2.close()
    }
  } finally {
    v2.close()
    await app.dispose()
    tmp.cleanup()
  }
})

test('OP3 production approval/request bridges to approval.pending/answer and fails closed on disconnect', { skip: !WIN }, async () => {
  const tmp = makeTmp('voidia-op3-')
  const dataRoot = join(tmp.dir, 'data')
  const workspace = join(tmp.dir, 'ws')
  const outsideDir = join(tmp.dir, 'outside')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
  const outsideFile1 = join(outsideDir, 'approved-note.txt')
  const outsideFile2 = join(outsideDir, 'denied-note.txt')

  const app = await startRuntime({ dataRoot, workspace, mode: 'normal' })
  installNativeScriptedLlm(app, [
    // Turn 1: outside write -> owner approves via v2 -> succeeds
    { toolCalls: [{ id: 'tc-out-1', name: 'write', arguments: { file_path: outsideFile1, content: 'approved-outside-content' } }] },
    { text: 'write approved ok' },
    // Turn 2: outside write -> owner disconnects -> fail-closed denied
    { toolCalls: [{ id: 'tc-out-2', name: 'write', arguments: { file_path: outsideFile2, content: 'denied-outside-content' } }] },
    { text: 'after denial' },
  ])
  const sid = 'op3-primary'
  await openNativePrimarySession(app, sid, workspace)
  const v2 = startOwnerV2Production({ app, dataRoot })
  try {
    const client = await connectOwnerV2(v2.pipeName)
    const events: OwnerV2EventEnvelope[] = []
    client.onFrame((f) => {
      if (f.type === 'event') events.push(f.event)
    })
    const hello = await client.hello({ major: 2, minor: 0 })
    await client.subscribe({ afterSeq: 0, expectedEpoch: hello.epoch })

    const turn1 = await client.submit({
      sessionId: sid,
      requestId: 'op3-turn-1',
      expectedEpoch: hello.epoch,
      text: 'read outside file',
    })
    const pendingEv = await waitFor(
      () => events.find((e) => e.kind === 'approval.pending' && e.turnId === turn1.turnId),
      10_000,
      'approval.pending',
    )
    const approvalId = String(pendingEv.payload.approvalId)
    const effectId = String(pendingEv.payload.effectId)
    const argsDigest = String(pendingEv.payload.argsDigest)

    // Wrong approvalId must fail closed with stale-approval.
    await assert.rejects(
      () => client.answerApproval({
        sessionId: sid,
        requestId: 'op3-bad-ans',
        expectedEpoch: hello.epoch,
        approvalId: 'wrong-id',
        turnId: turn1.turnId,
        effectId,
        argsDigest,
        allow: true,
      }),
      (err: unknown) => err instanceof OwnerV2RpcError && err.code === 'stale-approval',
    )

    // Snapshot must expose the pending approval.
    const snap = await client.snapshot()
    const sSnap = snap.sessions.find((s) => s.sessionId === sid)
    assert.ok(sSnap && sSnap.pendingApprovals.some((p) => p.approvalId === approvalId))

    // Valid owner approval unblocks execution and commits Authority once decision.
    const ans = await client.answerApproval({
      sessionId: sid,
      requestId: 'op3-good-ans',
      expectedEpoch: hello.epoch,
      approvalId,
      turnId: turn1.turnId,
      effectId,
      argsDigest,
      allow: true,
    })
    assert.equal(ans.accepted, true)
    assert.equal(ans.allow, true)

    await waitFor(
      () => events.find((e) => e.kind === 'turn.completed' && e.turnId === turn1.turnId),
      10_000,
      'turn1 completed',
    )
    const settled1 = events.find((e) => e.kind === 'effect.settled' && e.turnId === turn1.turnId)
    assert.ok(settled1)
    assert.equal(settled1.payload.tool, 'write')
    assert.equal(settled1.payload.outcome, 'succeeded')
    assert.equal(existsSync(outsideFile1), true)
    assert.equal(readFileSync(outsideFile1, 'utf8'), 'approved-outside-content')

    // Turn 2: disconnect while awaiting approval -> must fail closed (denied, never auto-approved).
    const turn2 = await client.submit({
      sessionId: sid,
      requestId: 'op3-turn-2',
      expectedEpoch: hello.epoch,
      text: 'write outside again',
    })
    await waitFor(
      () => events.find((e) => e.kind === 'approval.pending' && e.turnId === turn2.turnId),
      10_000,
      'turn2 approval.pending',
    )
    client.close()
    await waitFor(
      () => (v2.server.stats().activeConnections === 0 ? true : undefined),
      5_000,
      'client1 disconnect observed',
    )

    // Reconnect and verify tool execution failed closed (denied), never wrote outsideFile2.
    const client2 = await connectOwnerV2(v2.pipeName)
    const events2: OwnerV2EventEnvelope[] = []
    client2.onFrame((f) => {
      if (f.type === 'event') events2.push(f.event)
    })
    try {
      const h2 = await client2.hello({ major: 2, minor: 0 })
      await client2.subscribe({ afterSeq: 0, expectedEpoch: h2.epoch })
      await waitFor(
        () => events2.find((e) => e.kind === 'turn.completed' && e.turnId === turn2.turnId),
        10_000,
        'turn2 completed after fail-closed disconnect',
      )
      const settled2 = events2.find((e) => e.kind === 'effect.settled' && e.turnId === turn2.turnId)
      assert.ok(settled2)
      assert.equal(settled2.payload.outcome, 'failed')
      assert.ok(String(settled2.payload.receipt ?? '').includes('approval denied'))
      assert.equal(existsSync(outsideFile2), false)
      assert.ok(v2.server.stats().disconnectedPendingApprovalsFailClosed >= 1)
    } finally {
      client2.close()
    }
  } finally {
    v2.close()
    await app.dispose()
    tmp.cleanup()
  }
})

test('OP4 dynamic primary session auto-attaches while worker/subagent sessions stay isolated', { skip: !WIN }, async () => {
  const tmp = makeTmp('voidia-op4-')
  const dataRoot = join(tmp.dir, 'data')
  const workspace = join(tmp.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(workspace, { recursive: true })

  const app = await startRuntime({ dataRoot, workspace, mode: 'normal' })
  installNativeScriptedLlm(app, [{ text: 'dynamic session reply' }])
  const v2 = startOwnerV2Production({ app, dataRoot })
  try {
    const primarySid = 'op4-dynamic-primary'
    const workerSid = 'op4-subagent-worker'
    await openNativePrimarySession(app, primarySid, workspace)

    app.authority.registerSessionRoots(workerSid, [workspace], primarySid)
    const agents = (app.ctx as { get(name: string): unknown }).get('agents') as {
      create(opts: {
        sessionId: string
        meta: { cwd: string; origin: string; parentSession: string; delegationDepth: number }
        agentOptions: { provider: string; model: string }
      }): Promise<{ agent: unknown; dispose(): Promise<void> }>
    }
    await agents.create({
      sessionId: workerSid,
      meta: { cwd: workspace, origin: 'subagent', parentSession: primarySid, delegationDepth: 1 },
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
    })

    const client = await connectOwnerV2(v2.pipeName)
    const events: OwnerV2EventEnvelope[] = []
    client.onFrame((f) => {
      if (f.type === 'event') events.push(f.event)
    })
    try {
      const hello = await client.hello({ major: 2, minor: 0 })
      assert.ok(hello.visibleSessions.includes(primarySid), 'dynamically opened primary session must be visible')
      assert.equal(hello.visibleSessions.includes(workerSid), false, 'worker session must never be visible')
      await client.subscribe({ afterSeq: 0, expectedEpoch: hello.epoch })
      const sub = await client.submit({
        sessionId: primarySid,
        requestId: 'op4-req-1',
        expectedEpoch: hello.epoch,
        text: 'hello dynamic',
      })
      await waitFor(
        () => events.find((e) => e.kind === 'turn.completed' && e.turnId === sub.turnId),
        10_000,
        'dynamic session turn.completed',
      )
      await assert.rejects(
        () => client.submit({
          sessionId: workerSid,
          requestId: 'op4-req-worker',
          expectedEpoch: hello.epoch,
          text: 'forbidden',
        }),
        (err: unknown) => err instanceof OwnerV2RpcError && err.code === 'session-not-visible',
      )
    } finally {
      client.close()
    }
  } finally {
    v2.close()
    await app.dispose()
    tmp.cleanup()
  }
})

test('OP5 independent stop(S2) under backpressure and K1 task.verify -> task.verified', { skip: !WIN }, async () => {
  const tmp = makeTmp('voidia-op5-')
  const dataRoot = join(tmp.dir, 'data')
  const workspace = join(tmp.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(workspace, { recursive: true })

  const app = await startRuntime({ dataRoot, workspace, mode: 'normal' })
  let turnStarted = false
  installNativeScriptedLlm(app, [
    {
      holdUntilAbort: true,
      onStarted: () => { turnStarted = true },
    },
  ])
  const sid = 'op5-primary'
  await openNativePrimarySession(app, sid, workspace)
  const owner = { kind: 'owner' } as const
  const task = app.ledger.create(owner, {
    title: 'OP5 verify task',
    objective: 'confirm K1 task.verified',
    acceptance: { kind: 'owner-confirm' },
  })
  app.ledger.activate(owner, task)
  app.ledger.bindSession(owner, app.ledger.get(task.id), sid)
  app.ledger.claimDone({ kind: 'model', sessionId: sid }, app.ledger.get(task.id))

  const stopController = new StopController({
    hooks: createStopHooks(app.ctx),
    ledger: app.ledger,
    audit: app.authority.auditLog,
  })
  let stopS2Called = false
  const v2 = startOwnerV2Production({
    app,
    dataRoot,
    stopController,
    onStopS2: () => { stopS2Called = true },
  })
  try {
    const slowClient = await connectOwnerV2(v2.pipeName)
    const ctrlClient = await connectOwnerV2(v2.pipeName)
    const ctrlEvents: OwnerV2EventEnvelope[] = []
    ctrlClient.onFrame((f) => {
      if (f.type === 'event') ctrlEvents.push(f.event)
    })
    try {
      const hSlow = await slowClient.hello({ major: 2, minor: 0 })
      await slowClient.subscribe({ afterSeq: 0, expectedEpoch: hSlow.epoch })
      const hCtrl = await ctrlClient.hello({ major: 2, minor: 0 })
      await ctrlClient.subscribe({ afterSeq: 0, expectedEpoch: hCtrl.epoch })

      // Verify K1 ownerAccept -> task.verified first.
      const ver = await ctrlClient.verifyTask({
        sessionId: sid,
        requestId: 'op5-verify-1',
        expectedEpoch: hCtrl.epoch,
        taskId: task.id,
        note: 'accepted via owner v2',
      })
      assert.equal(ver.phase, 'done')
      assert.equal(app.ledger.get(task.id).phase, 'done')
      await waitFor(
        () => ctrlEvents.find((e) => e.kind === 'task.verified' && e.payload.taskId === task.id),
        5_000,
        'task.verified',
      )

      // Pause slowClient to induce backpressure, submit a hanging turn, and issue independent stop(S2).
      slowClient.pauseRead()
      const sub = await ctrlClient.submit({
        sessionId: sid,
        requestId: 'op5-hang-1',
        expectedEpoch: hCtrl.epoch,
        text: 'long running turn',
      })
      await waitFor(() => (turnStarted ? true : undefined), 5_000, 'turn started')
      for (let i = 0; i < 64; i++) {
        v2.server.emitEphemeral(sid, sub.turnId, 'delta', 'x'.repeat(2048))
      }

      const stopRes = await ctrlClient.stop({ level: 'S2', sessionId: sid })
      assert.equal(stopRes.level, 'S2')
      assert.ok(stopRes.interruptedTurns.includes(sub.turnId))
      await waitFor(() => (stopS2Called ? true : undefined), 3_000, 'onStopS2 callback')
      await waitFor(
        () => ctrlEvents.find((e) => e.kind === 'turn.interrupted' && e.turnId === sub.turnId),
        5_000,
        'turn.interrupted',
      )
    } finally {
      slowClient.close()
      ctrlClient.close()
    }
  } finally {
    v2.close()
    await app.dispose()
    tmp.cleanup()
  }
})

test('OP6 resolveOwnerV2Enabled respects engine/env gates and production bridge loads zero @deepseek-ai/*', () => {
  assert.equal(resolveOwnerV2Enabled('native', {}), true)
  assert.equal(resolveOwnerV2Enabled('native', { VOIDIA_OWNER_V2: '1' }), true)
  assert.equal(resolveOwnerV2Enabled('native', { VOIDIA_OWNER_V2: '0' }), false)
  assert.equal(resolveOwnerV2Enabled('native', { VOIDIA_OWNER_V2: 'false' }), false)
  assert.equal(resolveOwnerV2Enabled('dsh' as never, {}), false)
  assert.equal(resolveOwnerV2Enabled('dsh' as never, { VOIDIA_OWNER_V2: '1' }), false)

  const modUrl = pathToFileURL(join(REPO_ROOT, 'src/runtime/native/owner-v2-production.ts')).href
  const probe = `
    import { registerHooks } from 'node:module'
    const loaded = []
    registerHooks({
      resolve(specifier, ctx, next) {
        if (specifier.startsWith('@deepseek-ai/')) loaded.push(specifier)
        return next(specifier, ctx)
      }
    })
    await import(${JSON.stringify(modUrl)})
    console.log(JSON.stringify({ loaded }))
  `
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 15_000,
  })
  assert.equal(r.status, 0, r.stderr)
  const parsed = JSON.parse(r.stdout.trim()) as { loaded: string[] }
  assert.deepEqual(parsed.loaded, [], `unexpected @deepseek-ai/* imports: ${parsed.loaded.join(', ')}`)
})
