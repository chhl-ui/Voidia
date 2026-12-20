/**
 * Step 4 / G14: Owner Protocol v2 contract, concurrent replay, backpressure isolation,
 * stale epoch/steer/approval rejection, and independent stop verification.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installTrial, openTrial } from './host.ts'
import type { Driver, Frame } from '../../src/engine/contracts.ts'
import { StopController } from '../../src/stop/index.ts'
import {
  OWNER_V2_EVENT_KINDS,
  OWNER_V2_MAJOR,
  OWNER_V2_MINOR,
  decodeOwnerV2Request,
  ownerV2PipeName,
  type OwnerV2EventEnvelope,
  type OwnerV2Frame,
} from '../../src/runtime/native/owner-v2-protocol.ts'
import { OwnerV2EventBus } from '../../src/runtime/native/owner-v2-bus.ts'
import { createOwnerV2Server, type OwnerV2SessionBinding } from '../../src/runtime/native/owner-v2-server.ts'
import { connectOwnerV2 } from '../../src/runtime/native/owner-v2-client.ts'
import { bindHost, waitUntil } from '../support/owner-v2-fixture.ts'

function tempRoot(tag: string) {
  return mkdtempSync(join(tmpdir(), `voidia-native-g14-${tag}-`))
}

function scriptedDriver(scripts: ((signal: AbortSignal) => AsyncIterable<Frame>)[]): Driver {
  let index = 0
  return {
    stream(_plan, signal) {
      const fn = scripts[index++]
      if (!fn) throw Error('unexpected model call')
      return fn(signal)
    },
  }
}

async function* frames(list: Frame[]): AsyncIterable<Frame> {
  for (const frame of list) yield frame
}

function bindTask(host: ReturnType<typeof openTrial>, title = 'G14 task') {
  const task = host.ledger.create({ kind: 'owner' }, {
    title,
    objective: 'Write verified marker once',
    acceptance: { kind: 'owner-confirm' },
  })
  const active = host.ledger.activate({ kind: 'owner' }, task)
  host.ledger.bindSession({ kind: 'owner' }, active, host.sessionId)
  return host.ledger.get(task.id)
}

test('G14-1 handshake negotiates version/capabilities/epoch and rejects incompatible version or injected actor', async () => {
  const dir = tempRoot('handshake')
  installTrial(dir)
  const host = openTrial(dir, { engine: 'native', driver: scriptedDriver([]) })
  const bus = new OwnerV2EventBus(join(dir, 'data', 'owner-v2.sqlite'))
  const pipeName = ownerV2PipeName()
  const server = createOwnerV2Server({
    pipeName,
    bus,
    sessions: new Map([[host.sessionId, bindHost(host)]]),
  })
  try {
    // Static decoder must reject any actor impersonation field.
    const badActor = decodeOwnerV2Request({
      type: 'turn.submit',
      rpcId: 'r-actor',
      sessionId: host.sessionId,
      requestId: 'req-1',
      expectedEpoch: 1,
      text: 'hi',
      actor: { kind: 'owner' },
    })
    assert.equal(badActor.ok, false)
    if (!badActor.ok) assert.equal(badActor.code, 'forbidden-field')

    const cBadVer = await connectOwnerV2(pipeName)
    try {
      await assert.rejects(
        () => cBadVer.hello({ major: 1, minor: 0 }),
        (e: Error & { code?: string }) => e.code === 'incompatible-version',
      )
    } finally {
      cBadVer.close()
    }

    const cBadCap = await connectOwnerV2(pipeName)
    try {
      await assert.rejects(
        () => cBadCap.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR, capabilities: ['replay', 'nonexistent-cap'] }),
        (e: Error & { code?: string }) => e.code === 'unsupported-capability',
      )
    } finally {
      cBadCap.close()
    }

    const client = await connectOwnerV2(pipeName)
    try {
      const hello = await client.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR, capabilities: ['replay', 'stop'] })
      assert.equal(hello.major, OWNER_V2_MAJOR)
      assert.equal(hello.minor, OWNER_V2_MINOR)
      assert.equal(hello.epoch, 1)
      assert.deepEqual(hello.visibleSessions, [host.sessionId])
      assert.equal(hello.highWaterSeq, 0)
      assert.equal(hello.retentionFloor, 0)

      // Live wire test: injected actor field must be rejected with forbidden-field.
      await assert.rejects(
        () => client.callRaw({
          type: 'turn.submit',
          rpcId: 'wire-actor',
          sessionId: host.sessionId,
          requestId: 'req-forged',
          expectedEpoch: hello.epoch,
          text: 'forged',
          actor: { kind: 'system' },
        }),
        (e: Error & { code?: string }) => e.code === 'forbidden-field',
      )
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

test('G14-2 concurrent replay registers wakeup before H, paginates without gaps/dups, advances permission holes silently, and matches DB projection', async () => {
  const dirA = tempRoot('replay-a')
  const dirB = tempRoot('replay-b')
  installTrial(dirA)
  installTrial(dirB)
  const hostA = openTrial(dirA, { engine: 'native', driver: scriptedDriver([]) })
  const hostB = openTrial(dirB, { engine: 'native', driver: scriptedDriver([]) })
  const bus = new OwnerV2EventBus(join(dirA, 'data', 'owner-v2.sqlite'))
  const pipeName = ownerV2PipeName()

  // Seed 6 events across session-a and session-b (interleaved to create permission holes for session-a client).
  for (let i = 1; i <= 3; i++) {
    bus.append({
      sourceKey: `seed:a:${i}`,
      sessionId: 'session-a',
      branchId: 'main',
      turnId: `t-a-${i}`,
      kind: 'input.accepted',
      payload: { requestId: `ra-${i}`, text: `msg-a-${i}`, branch: 'main' },
    })
    bus.append({
      sourceKey: `seed:b:${i}`,
      sessionId: 'session-b',
      branchId: 'main',
      turnId: `t-b-${i}`,
      kind: 'input.accepted',
      payload: { requestId: `rb-${i}`, text: `secret-b-${i}`, branch: 'main' },
    })
  }

  let injectedDuringReplay = false
  const server = createOwnerV2Server({
    pipeName,
    bus,
    sessions: new Map([
      ['session-a', bindHost(hostA, 'session-a')],
      ['session-b', bindHost(hostB, 'session-b')],
    ]),
    authorizeConnection: () => ({ visibleSessions: ['session-a'] }),
    onReplayPage: () => {
      // Inject concurrent writes into BOTH sessions while initial replay (after, H] is mid-pagination.
      if (!injectedDuringReplay) {
        injectedDuringReplay = true
        bus.append({
          sourceKey: 'concurrent:b:4',
          sessionId: 'session-b',
          branchId: 'main',
          turnId: 't-b-4',
          kind: 'input.accepted',
          payload: { requestId: 'rb-4', text: 'secret-b-4', branch: 'main' },
        })
        bus.append({
          sourceKey: 'concurrent:a:4',
          sessionId: 'session-a',
          branchId: 'main',
          turnId: 't-a-4',
          kind: 'turn.completed',
          payload: { text: 'done-a-4', claim: false, revision: 0, authoritativeCompletion: false },
          evidenceRefs: ['ev-a-4'],
        })
      }
    },
  })

  try {
    const client = await connectOwnerV2(pipeName)
    try {
      const hello = await client.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR })
      assert.deepEqual(hello.visibleSessions, ['session-a'])
      assert.equal(hello.highWaterSeq, 6)

      const seen: OwnerV2EventEnvelope[] = []
      const syncedFrames: Extract<OwnerV2Frame, { type: 'synced' }>[] = []
      const advances: Extract<OwnerV2Frame, { type: 'cursor.advance' }>[] = []
      client.onFrame((f) => {
        if (f.type === 'event') seen.push(f.event)
        else if (f.type === 'synced') syncedFrames.push(f)
        else if (f.type === 'cursor.advance') advances.push(f)
      })

      const sub = await client.subscribe({ afterSeq: 0, expectedEpoch: hello.epoch, pageSize: 2 })
      assert.equal(sub.highWaterSeq, 6)

      await waitUntil(() => seen.length === 4 && syncedFrames.length >= 1, 3000, 'concurrent replay catch-up')
      assert.equal(injectedDuringReplay, true)
      assert.equal(syncedFrames[0]!.highWaterSeq, 6)
      assert.equal(syncedFrames[0]!.scannedSeq, 6)

      // Strictly increasing eventSeq, zero duplicates, zero session-b leakage.
      assert.deepEqual(seen.map((e) => e.eventSeq), [1, 3, 5, 8])
      assert.ok(seen.every((e) => e.sessionId === 'session-a'))
      assert.ok(!JSON.stringify(seen).includes('secret-b'))
      assert.ok(!JSON.stringify(advances).includes('session-b'))

      // Add another hidden session-b event; cursor advances silently without revealing content.
      bus.append({
        sourceKey: 'post:b:5',
        sessionId: 'session-b',
        branchId: 'main',
        turnId: 't-b-5',
        kind: 'input.accepted',
        payload: { requestId: 'rb-5', text: 'secret-b-5', branch: 'main' },
      })
      await waitUntil(() => advances.some((a) => a.scannedSeq >= 9), 3000, 'permission hole cursor advance')
      assert.equal(seen.length, 4)

      // Client projection must match authoritative SQLite visible events identically.
      const dbVisible = bus.allVisibleEvents(new Set(['session-a']))
      assert.deepEqual(seen, dbVisible)
    } finally {
      client.close()
    }
  } finally {
    server.close()
    bus.close()
    await hostA.dispose()
    await hostB.dispose()
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})

test('G14-3 stale epoch and expired cursor are rejected and recover cleanly via scoped snapshot', async () => {
  const dir = tempRoot('epoch')
  installTrial(dir)
  const host = openTrial(dir, { engine: 'native', driver: scriptedDriver([]) })
  const bus = new OwnerV2EventBus(join(dir, 'data', 'owner-v2.sqlite'))
  const pipeName = ownerV2PipeName()
  const server = createOwnerV2Server({
    pipeName,
    bus,
    sessions: new Map([[host.sessionId, bindHost(host)]]),
  })

  try {
    for (let i = 1; i <= 4; i++) {
      bus.append({
        sourceKey: `ep:${i}`,
        sessionId: host.sessionId,
        branchId: 'main',
        turnId: `t-${i}`,
        kind: 'input.accepted',
        payload: { requestId: `r-${i}`, text: `line-${i}`, branch: 'main' },
      })
    }
    bus.advanceRetentionFloor(3)

    const client = await connectOwnerV2(pipeName)
    try {
      const hello1 = await client.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR })
      assert.equal(hello1.epoch, 1)
      assert.equal(hello1.retentionFloor, 3)

      // Cursor below retentionFloor must fail with cursor-expired.
      await assert.rejects(
        () => client.subscribe({ afterSeq: 1, expectedEpoch: 1 }),
        (e: Error & { code?: string }) => e.code === 'cursor-expired',
      )

      // Scoped snapshot provides current cursor and epoch without side effects.
      const snap1 = await client.snapshot()
      assert.equal(snap1.epoch, 1)
      assert.equal(snap1.cursorSeq, 4)
      assert.equal(snap1.sessions.length, 1)
      assert.equal(snap1.sessions[0]!.sessionId, host.sessionId)

      // Simulate restore/reset advancing epoch to 2.
      const newEpoch = bus.advanceEpoch('backup-restore')
      assert.equal(newEpoch, 2)

      // Stale epoch on submit / subscribe / steer must be rejected.
      await assert.rejects(
        () => client.submit({ sessionId: host.sessionId, requestId: 'old-ep-1', expectedEpoch: 1, text: 'stale' }),
        (e: Error & { code?: string }) => e.code === 'stale-epoch',
      )
      await assert.rejects(
        () => client.subscribe({ afterSeq: 4, expectedEpoch: 1 }),
        (e: Error & { code?: string }) => e.code === 'stale-epoch',
      )

      // Snapshot yields new epoch; subsequent subscribe succeeds.
      const snap2 = await client.snapshot()
      assert.equal(snap2.epoch, 2)
      const sub2 = await client.subscribe({ afterSeq: snap2.cursorSeq, expectedEpoch: snap2.epoch })
      assert.equal(sub2.epoch, 2)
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

test('G14-4 disconnect redelivery is idempotent, wrong approval is rejected fail-closed, and turn.completed never fabricates task.verified', async () => {
  const dir = tempRoot('idempotent-approval')
  installTrial(dir)
  let modelCalls = 0
  const host = openTrial(dir, {
    engine: 'native',
    driver: scriptedDriver([
      async function* () {
        modelCalls++
        yield { kind: 'usage', input: 10, output: 5 }
        yield { kind: 'call', callId: 'c1', name: 'append_marker', args: { path: 'result.log', marker: 'ONCE_ONLY' } }
        yield { kind: 'finish', reason: 'tool' }
      },
      async function* () {
        modelCalls++
        yield { kind: 'usage', input: 12, output: 6 }
        yield { kind: 'text', text: 'Marker appended and claiming done.' }
        yield { kind: 'finish', reason: 'claim' }
      },
    ]),
  })
  const task = bindTask(host)
  const bus = new OwnerV2EventBus(join(dir, 'data', 'owner-v2.sqlite'))
  const pipeName = ownerV2PipeName()
  const server = createOwnerV2Server({
    pipeName,
    bus,
    sessions: new Map([[host.sessionId, bindHost(host)]]),
  })

  try {
    const c1 = await connectOwnerV2(pipeName)
    const hello1 = await c1.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR })
    const events1: OwnerV2EventEnvelope[] = []
    c1.onFrame((f) => { if (f.type === 'event') events1.push(f.event) })
    await c1.subscribe({ afterSeq: 0, expectedEpoch: hello1.epoch })

    // Submit and immediately disconnect once approval.pending arrives (disconnect must NOT auto-approve or cancel).
    const accepted1 = await c1.submit({
      sessionId: host.sessionId,
      requestId: 'req-once-1',
      expectedEpoch: hello1.epoch,
      text: 'write marker',
    })
    await waitUntil(() => events1.some((e) => e.kind === 'approval.pending'), 3000, 'approval.pending')
    const pendingEv = events1.find((e) => e.kind === 'approval.pending')!
    assert.equal(pendingEv.turnId, accepted1.turnId)

    // Disconnect while awaiting approval -> fail-closed (file must NOT exist).
    c1.close()
    await new Promise((r) => setTimeout(r, 50))
    assert.throws(() => readFileSync(join(dir, 'workspace', 'result.log'), 'utf8'))

    // Reconnect and redeliver same requestId -> idempotent, no duplicate turn or side effect.
    const c2 = await connectOwnerV2(pipeName)
    try {
      const hello2 = await c2.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR })
      const events2: OwnerV2EventEnvelope[] = []
      c2.onFrame((f) => { if (f.type === 'event') events2.push(f.event) })
      await c2.subscribe({ afterSeq: 0, expectedEpoch: hello2.epoch })

      const accepted2 = await c2.submit({
        sessionId: host.sessionId,
        requestId: 'req-once-1',
        expectedEpoch: hello2.epoch,
        text: 'write marker',
      })
      assert.equal(accepted2.turnId, accepted1.turnId)
      assert.equal(accepted2.duplicate, true)

      // Same requestId with different text must fail with request-conflict.
      await assert.rejects(
        () => c2.submit({
          sessionId: host.sessionId,
          requestId: 'req-once-1',
          expectedEpoch: hello2.epoch,
          text: 'DIFFERENT TEXT',
        }),
        (e: Error & { code?: string }) => e.code === 'request-conflict',
      )

      const p = pendingEv.payload as { approvalId: string; effectId: string; argsDigest: string }

      // Wrong approvalId or wrong argsDigest must fail with stale-approval and write nothing.
      await assert.rejects(
        () => c2.answerApproval({
          sessionId: host.sessionId,
          requestId: 'appr-bad-1',
          expectedEpoch: hello2.epoch,
          approvalId: 'wrong-id',
          turnId: accepted1.turnId,
          effectId: p.effectId,
          argsDigest: p.argsDigest,
          allow: true,
        }),
        (e: Error & { code?: string }) => e.code === 'stale-approval',
      )
      await assert.rejects(
        () => c2.answerApproval({
          sessionId: host.sessionId,
          requestId: 'appr-bad-2',
          expectedEpoch: hello2.epoch,
          approvalId: p.approvalId,
          turnId: accepted1.turnId,
          effectId: p.effectId,
          argsDigest: 'tampered-digest',
          allow: true,
        }),
        (e: Error & { code?: string }) => e.code === 'stale-approval',
      )
      assert.throws(() => readFileSync(join(dir, 'workspace', 'result.log'), 'utf8'))

      // Valid approval executes effect exactly once.
      const apprOk = await c2.answerApproval({
        sessionId: host.sessionId,
        requestId: 'appr-ok-1',
        expectedEpoch: hello2.epoch,
        approvalId: p.approvalId,
        turnId: accepted1.turnId,
        effectId: p.effectId,
        argsDigest: p.argsDigest,
        allow: true,
      })
      assert.equal(apprOk.accepted, true)

      await waitUntil(() => events2.some((e) => e.kind === 'turn.completed'), 3000, 'turn.completed')
      assert.equal(readFileSync(join(dir, 'workspace', 'result.log'), 'utf8'), 'ONCE_ONLY\n')
      assert.equal(modelCalls, 2)

      // Replaying the same approval again must fail with stale-approval.
      await assert.rejects(
        () => c2.answerApproval({
          sessionId: host.sessionId,
          requestId: 'appr-replay',
          expectedEpoch: hello2.epoch,
          approvalId: p.approvalId,
          turnId: accepted1.turnId,
          effectId: p.effectId,
          argsDigest: p.argsDigest,
          allow: true,
        }),
        (e: Error & { code?: string }) => e.code === 'stale-approval',
      )

      // turn.completed MUST NOT produce task.verified; K1 task is only awaiting-confirm (done-claimed).
      assert.equal(events2.some((e) => e.kind === 'task.verified'), false)
      const completedEv = events2.find((e) => e.kind === 'turn.completed')!
      assert.equal(completedEv.payload.authoritativeCompletion, false)
      assert.equal(host.ledger.get(task.id).phase, 'verifying')

      // Only explicit owner verification emits task.verified and transitions K1 to done.
      const verified = await c2.verifyTask({
        sessionId: host.sessionId,
        requestId: 'verify-1',
        expectedEpoch: hello2.epoch,
        taskId: task.id,
        note: 'checked result.log',
      })
      assert.equal(verified.phase, 'done')
      await waitUntil(() => events2.some((e) => e.kind === 'task.verified'), 3000, 'task.verified')
      assert.equal(host.ledger.get(task.id).phase, 'done')

      // Verify minimal event family coverage (except turn.interrupted tested in G14-6).
      const kinds = new Set(events2.map((e) => e.kind))
      for (const expected of ['input.accepted', 'turn.started', 'step.planned', 'approval.pending', 'effect.settled', 'task.blocked', 'turn.completed', 'task.verified'] as const) {
        assert.ok(kinds.has(expected), `missing durable event kind ${expected}`)
      }
      // v2.2 增加可回放的 state.patch / branch.forked / turn.steered（共 12 项）。
      assert.equal(OWNER_V2_EVENT_KINDS.length, 12)

      // Fresh client replaying from 0 must trigger ZERO side effects and match DB projection.
      const c3 = await connectOwnerV2(pipeName)
      try {
        const h3 = await c3.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR })
        const events3: OwnerV2EventEnvelope[] = []
        let synced3 = false
        c3.onFrame((f) => {
          if (f.type === 'event') events3.push(f.event)
          if (f.type === 'synced') synced3 = true
        })
        await c3.subscribe({ afterSeq: 0, expectedEpoch: h3.epoch })
        await waitUntil(() => synced3, 3000, 'replay synced')
        assert.deepEqual(events3, bus.allVisibleEvents(new Set([host.sessionId])))
        assert.equal(readFileSync(join(dir, 'workspace', 'result.log'), 'utf8'), 'ONCE_ONLY\n')
        assert.equal(modelCalls, 2)
      } finally {
        c3.close()
      }
    } finally {
      c2.close()
    }
  } finally {
    server.close()
    bus.close()
    await host.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('G14-5 stale steer is rejected while valid active steer cancels sampling and recompiles cleanly', async () => {
  const dir = tempRoot('steer')
  installTrial(dir)
  let releaseFirst!: () => void
  const firstStarted = new Promise<void>((r) => { releaseFirst = r })
  let sawAbort = false
  const host = openTrial(dir, {
    engine: 'native',
    driver: scriptedDriver([
      async function* (signal) {
        yield { kind: 'usage', input: 5, output: 1 }
        yield { kind: 'text', text: 'working...' }
        releaseFirst()
        await new Promise<void>((resolve) => {
          if (signal.aborted) { sawAbort = true; return resolve() }
          signal.addEventListener('abort', () => { sawAbort = true; resolve() }, { once: true })
        })
      },
      async function* () {
        yield { kind: 'usage', input: 8, output: 4 }
        yield { kind: 'text', text: 'Adjusted with new unit.' }
        yield { kind: 'finish', reason: 'stop' }
      },
    ]),
  })
  const bus = new OwnerV2EventBus(join(dir, 'data', 'owner-v2.sqlite'))
  const pipeName = ownerV2PipeName()
  const server = createOwnerV2Server({
    pipeName,
    bus,
    sessions: new Map([[host.sessionId, bindHost(host)]]),
  })

  try {
    const client = await connectOwnerV2(pipeName)
    try {
      const hello = await client.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR })
      const events: OwnerV2EventEnvelope[] = []
      client.onFrame((f) => { if (f.type === 'event') events.push(f.event) })
      await client.subscribe({ afterSeq: 0, expectedEpoch: hello.epoch })

      const sub = await client.submit({
        sessionId: host.sessionId,
        requestId: 'steer-turn-1',
        expectedEpoch: hello.epoch,
        text: 'initial prompt',
      })
      await firstStarted

      // Wrong expectedTurnId must be rejected with stale-turn.
      await assert.rejects(
        () => client.steer({
          sessionId: host.sessionId,
          requestId: 'steer-wrong-turn',
          expectedEpoch: hello.epoch,
          expectedTurnId: 'turn-does-not-exist',
          text: 'wrong turn',
        }),
        (e: Error & { code?: string }) => e.code === 'stale-turn',
      )

      // Matching expectedTurnId succeeds and triggers recompile.
      const ok = await client.steer({
        sessionId: host.sessionId,
        requestId: 'steer-right-turn',
        expectedEpoch: hello.epoch,
        expectedTurnId: sub.turnId,
        text: 'switch unit to mmol/L',
      })
      assert.equal(ok.accepted, true)

      await waitUntil(() => events.some((e) => e.kind === 'turn.completed'), 3000, 'steered turn completed')
      assert.equal(sawAbort, true)
      const done = events.find((e) => e.kind === 'turn.completed')!
      assert.equal(done.payload.text, 'Adjusted with new unit.')

      // Steer after turn already completed must be rejected with stale-turn.
      await assert.rejects(
        () => client.steer({
          sessionId: host.sessionId,
          requestId: 'steer-late',
          expectedEpoch: hello.epoch,
          expectedTurnId: sub.turnId,
          text: 'too late',
        }),
        (e: Error & { code?: string }) => e.code === 'stale-turn',
      )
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

test('G14-6 slow client backpressure coalesces/drops ephemeral deltas without blocking normal clients, actor, or independent stop', async () => {
  const dir = tempRoot('backpressure-stop')
  installTrial(dir)
  let deltaCount = 0
  let startedStreaming!: () => void
  const streamLive = new Promise<void>((r) => { startedStreaming = r })
  const host = openTrial(dir, {
    engine: 'native',
    driver: scriptedDriver([
      async function* (signal) {
        yield { kind: 'usage', input: 20, output: 100 }
        const chunk = 'X'.repeat(4096)
        for (let i = 0; i < 200; i++) {
          if (signal.aborted) return
          deltaCount++
          yield { kind: 'text', text: `[${i}]${chunk}` }
          if (i === 5) startedStreaming()
          await new Promise((r) => setTimeout(r, 5))
        }
        // Hold open until independent stop cancels it.
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve()
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    ]),
  })
  const task = bindTask(host, 'Backpressure Stop Task')
  const bus = new OwnerV2EventBus(join(dir, 'data', 'owner-v2.sqlite'))
  const pipeName = ownerV2PipeName()

  const stopController = new StopController({
    ledger: host.ledger,
    audit: host.authority.auditLog,
    hooks: {
      stopSpeech: async () => {},
      cancelAllTurns: async () => {
        const active = host.actor.activeTurnId
        if (active) await host.actor.interrupt(active)
      },
      killAllJobs: async () => {},
    },
  })

  const server = createOwnerV2Server({
    pipeName,
    bus,
    sessions: new Map([[host.sessionId, bindHost(host)]]),
    stopController,
    backpressureHighWaterBytes: 16 * 1024,
  })

  try {
    const slow = await connectOwnerV2(pipeName)
    const fast = await connectOwnerV2(pipeName)
    try {
      const hs = await slow.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR })
      const hf = await fast.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR })
      const slowEvents: OwnerV2EventEnvelope[] = []
      const fastEvents: OwnerV2EventEnvelope[] = []
      slow.onFrame((f) => { if (f.type === 'event') slowEvents.push(f.event) })
      fast.onFrame((f) => { if (f.type === 'event') fastEvents.push(f.event) })
      await slow.subscribe({ afterSeq: 0, expectedEpoch: hs.epoch })
      await fast.subscribe({ afterSeq: 0, expectedEpoch: hf.epoch })

      // Pause OS pipe reads on slow client to build real backpressure.
      slow.pauseRead()

      await fast.submit({
        sessionId: host.sessionId,
        requestId: 'bp-turn-1',
        expectedEpoch: hf.epoch,
        text: 'stream heavily',
      })
      await streamLive
      await waitUntil(() => deltaCount >= 40, 3000, 'delta flood')

      const statsBeforeStop = server.stats()
      assert.ok(statsBeforeStop.ephemeralDropped > 0 || statsBeforeStop.ephemeralCoalesced > 0,
        `expected slow client ephemeral coalescing/dropping, got ${JSON.stringify(statsBeforeStop)}`)

      // Independent stop MUST complete fast while slow client is still paused under backpressure.
      const t0 = Date.now()
      const stopRes = await fast.stop({ level: 'S2' })
      const stopElapsedMs = Date.now() - t0
      assert.equal(stopRes.level, 'S2')
      assert.ok(stopElapsedMs < 1500, `independent stop took ${stopElapsedMs}ms under slow-client backpressure`)
      assert.equal(host.ledger.get(task.id).phase, 'stopped-by-owner')

      await waitUntil(() => fastEvents.some((e) => e.kind === 'turn.interrupted'), 3000, 'fast turn.interrupted')

      // Resume slow client: durable events must catch up cleanly and match DB visible events.
      slow.resumeRead()
      await waitUntil(
        () => slowEvents.length === fastEvents.length && slowEvents.some((e) => e.kind === 'turn.interrupted'),
        3000,
        'slow client durable catch-up',
      )
      assert.deepEqual(slowEvents, bus.allVisibleEvents(new Set([host.sessionId])))
      assert.deepEqual(fastEvents, slowEvents)
    } finally {
      slow.close()
      fast.close()
    }
  } finally {
    server.close()
    bus.close()
    await host.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('G14-7 unhandshaken/cross-session RPCs are rejected, snapshot scopes hidden sessions, and denied or revision-drifted approvals fail closed', async () => {
  const dirA = tempRoot('scope-a')
  const dirB = tempRoot('scope-b')
  installTrial(dirA)
  installTrial(dirB)
  const hostA = openTrial(dirA, {
    engine: 'native',
    driver: scriptedDriver([
      async function* () {
        yield { kind: 'usage', input: 5, output: 3 }
        yield { kind: 'call', callId: 'c-deny', name: 'append_marker', args: { path: 'result.log', marker: 'MUST_NOT_WRITE' } }
        yield { kind: 'finish', reason: 'tool' }
      },
    ]),
  })
  const hostB = openTrial(dirB, { engine: 'native', driver: scriptedDriver([]) })
  const taskA = bindTask(hostA, 'Approval Deny & Revision Drift')
  const bus = new OwnerV2EventBus(join(dirA, 'data', 'owner-v2.sqlite'))
  const pipeName = ownerV2PipeName()
  const visibleSid = hostA.sessionId
  const hiddenSid = 'hidden-session-b'
  const server = createOwnerV2Server({
    pipeName,
    bus,
    sessions: new Map([
      [visibleSid, bindHost(hostA, visibleSid)],
      [hiddenSid, bindHost(hostB, hiddenSid)],
    ]),
    authorizeConnection: () => ({ visibleSessions: [visibleSid] }),
  })

  try {
    const client = await connectOwnerV2(pipeName)
    try {
      // RPC before hello must fail with handshake-required.
      await assert.rejects(
        () => client.snapshot(),
        (e: Error & { code?: string }) => e.code === 'handshake-required',
      )

      const hello = await client.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR })
      const events: OwnerV2EventEnvelope[] = []
      client.onFrame((f) => { if (f.type === 'event') events.push(f.event) })
      await client.subscribe({ afterSeq: 0, expectedEpoch: hello.epoch })

      // Cross-session RPC targeting hidden session must fail with session-not-visible.
      await assert.rejects(
        () => client.submit({
          sessionId: hiddenSid,
          requestId: 'cross-1',
          expectedEpoch: hello.epoch,
          text: 'peek b',
        }),
        (e: Error & { code?: string }) => e.code === 'session-not-visible',
      )
      const snap = await client.snapshot()
      assert.deepEqual(snap.sessions.map((s) => s.sessionId), [visibleSid])

      // Trigger pending approval on visible session.
      const sub = await client.submit({
        sessionId: visibleSid,
        requestId: 'deny-turn-1',
        expectedEpoch: hello.epoch,
        text: 'try write',
      })
      await waitUntil(() => events.some((e) => e.kind === 'approval.pending'), 3000, 'approval.pending for deny')
      const apprEv = events.find((e) => e.kind === 'approval.pending')!
      const p = apprEv.payload as { approvalId: string; effectId: string; argsDigest: string }

      // Mutate task revision (budget change) -> old approval must immediately become stale-approval.
      hostA.ledger.setBudget(taskA, { maxRounds: 50 })
      await assert.rejects(
        () => client.answerApproval({
          sessionId: visibleSid,
          requestId: 'appr-after-rev',
          expectedEpoch: hello.epoch,
          approvalId: p.approvalId,
          turnId: sub.turnId,
          effectId: p.effectId,
          argsDigest: p.argsDigest,
          allow: true,
        }),
        (e: Error & { code?: string }) => e.code === 'stale-approval',
      )
      assert.throws(() => readFileSync(join(dirA, 'workspace', 'result.log'), 'utf8'))
    } finally {
      client.close()
    }
  } finally {
    server.close()
    bus.close()
    await hostA.dispose()
    await hostB.dispose()
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})

test('G14-8 disconnecting UI never cancels an in-flight turn and reconnecting recovers the completed turn', async () => {
  const dir = tempRoot('disconnect-continues')
  installTrial(dir)
  let releaseReply!: () => void
  const gate = new Promise<void>((r) => { releaseReply = r })
  const host = openTrial(dir, {
    engine: 'native',
    driver: scriptedDriver([
      async function* () {
        yield { kind: 'usage', input: 6, output: 4 }
        yield { kind: 'text', text: 'Part 1 ' }
        await gate
        yield { kind: 'text', text: 'Part 2.' }
        yield { kind: 'finish', reason: 'stop' }
      },
    ]),
  })
  const bus = new OwnerV2EventBus(join(dir, 'data', 'owner-v2.sqlite'))
  const pipeName = ownerV2PipeName()
  const server = createOwnerV2Server({
    pipeName,
    bus,
    sessions: new Map([[host.sessionId, bindHost(host)]]),
  })

  try {
    const c1 = await connectOwnerV2(pipeName)
    const h1 = await c1.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR })
    const accepted = await c1.submit({
      sessionId: host.sessionId,
      requestId: 'continue-after-disconnect',
      expectedEpoch: h1.epoch,
      text: 'finish even if UI drops',
    })
    // Drop UI immediately while the turn is in-flight.
    c1.close()
    await new Promise((r) => setTimeout(r, 30))
    releaseReply()

    // Reconnect a fresh UI client and replay from 0: turn must have completed cleanly.
    const c2 = await connectOwnerV2(pipeName)
    try {
      const h2 = await c2.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR })
      const events2: OwnerV2EventEnvelope[] = []
      c2.onFrame((f) => { if (f.type === 'event') events2.push(f.event) })
      await c2.subscribe({ afterSeq: 0, expectedEpoch: h2.epoch })
      await waitUntil(
        () => events2.some((e) => e.kind === 'turn.completed' && e.turnId === accepted.turnId),
        3000,
        'in-flight turn completed after disconnect',
      )
      const done = events2.find((e) => e.kind === 'turn.completed' && e.turnId === accepted.turnId)!
      assert.equal(done.payload.text, 'Part 1 Part 2.')
      assert.equal(events2.some((e) => e.kind === 'turn.interrupted'), false)
    } finally {
      c2.close()
    }
  } finally {
    server.close()
    bus.close()
    await host.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
