import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CANVAS_LAYOUT_DB_FILE, CanvasLayoutStore } from '../../src/canvas/index.ts'
import type { Driver, Frame } from '../../src/engine/contracts.ts'
import { OwnerV2EventBus } from '../../src/runtime/native/owner-v2-bus.ts'
import { connectOwnerV2, OwnerV2RpcError } from '../../src/runtime/native/owner-v2-client.ts'
import {
  OWNER_V2_MAJOR,
  OWNER_V2_MINOR,
  ownerV2PipeName,
  type OwnerV2EventEnvelope,
} from '../../src/runtime/native/owner-v2-protocol.ts'
import { createOwnerV2Server } from '../../src/runtime/native/owner-v2-server.ts'
import { createDraftReadonlyTracker, parseDraftBodyJson } from '../../src/runtime/native/owner-v2-stage4.ts'
import { StopController } from '../../src/stop/index.ts'
import { installTrial, openTrial } from './host.ts'
import { bindHost, waitUntil } from '../support/owner-v2-fixture.ts'

function scriptedDriver(scripts: Array<(signal?: AbortSignal) => AsyncIterable<Frame>>): Driver {
  let idx = 0
  return {
    stream(_plan, signal) {
      const fn = scripts[idx++]
      if (!fn) throw Error('unexpected extra model call')
      return fn(signal)
    },
  }
}

async function* textFrames(text: string): AsyncIterable<Frame> {
  yield { kind: 'usage', input: 5, output: 5 }
  yield { kind: 'text', text }
  yield { kind: 'finish', reason: 'stop' }
}

test('server extra: stop with/without stopController, filters, and onStopS2', async () => {
  for (const withController of [false, true]) {
    const root = mkdtempSync(join(tmpdir(), 'voidia-native-srv-stop-'))
    installTrial(root)
    const dataRoot = join(root, 'data')
    const workspace = join(root, 'workspace')
    mkdirSync(workspace, { recursive: true })
    let turnStarted = false
    const host = openTrial(root, {
      engine: 'native',
      driver: scriptedDriver([
        async function* (signal) {
          turnStarted = true
          await new Promise<void>((resolve) => {
            if (signal?.aborted) return resolve()
            signal?.addEventListener('abort', () => resolve(), { once: true })
          })
          yield { kind: 'usage', input: 1, output: 0 }
          yield { kind: 'finish', reason: 'stop' }
        },
      ]),
    })
    const bus = new OwnerV2EventBus(join(dataRoot, 'owner-v2.sqlite'))
    const pipeName = ownerV2PipeName()
    let s2Count = 0
    const stopController = withController
      ? new StopController({
        hooks: {
          stopSpeech: async () => {},
          cancelAllTurns: async () => {},
          killAllJobs: async () => {},
        },
        ledger: host.ledger,
        audit: host.authority.auditLog,
      })
      : undefined
    const server = createOwnerV2Server({
      pipeName,
      bus,
      sessions: new Map([[host.sessionId, { ...bindHost(host), workspace }]]),
      ...(stopController ? { stopController } : {}),
      onStopS2: () => { s2Count += 1 },
    })
    const client = await connectOwnerV2(pipeName)
    try {
      const hello = await client.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR })
      const sub = await client.submit({
        sessionId: host.sessionId,
        requestId: 'stop-req-1',
        expectedEpoch: hello.epoch,
        text: 'long turn',
      })
      await waitUntil(() => turnStarted, 5000, 'turn started')

      // Filtered to another sessionId must not interrupt active turn.
      const miss = await client.stop({ level: 'S1', sessionId: 'other-session' })
      assert.deepEqual(miss.interruptedTurns, [])
      assert.equal(host.actor.activeTurnId, sub.turnId)

      // Matching S2 interrupts turn and triggers onStopS2.
      const hit = await client.stop({ level: 'S2', sessionId: host.sessionId, turnId: sub.turnId })
      assert.deepEqual(hit.interruptedTurns, [sub.turnId])
      await waitUntil(() => s2Count === 1, 5000, 'onStopS2 called')
      await waitUntil(() => !host.actor.activeTurnId, 5000, 'turn settled')
    } finally {
      client.close()
      server.close()
      bus.close()
      host.close()
      rmSync(root, { recursive: true, force: true })
    }
  }
})

test('server extra: draft idempotency, parse-failed patch, interrupted readonly release, and detachSession cleanup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'voidia-native-srv-draft-'))
  installTrial(root)
  const dataRoot = join(root, 'data')
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const validDraft = [
    '```voidia-draft-cards',
    JSON.stringify({
      version: 1,
      goal: 'g',
      cards: [
        {
          id: 'c1',
          title: 'Card 1',
          approach: 'Read only check',
          risk: 'low',
          estimatedCost: '2 min',
          forkMode: 'readonly-think',
          prompt: 'RUN_C1',
        },
        {
          id: 'c2',
          title: 'Card 2',
          approach: 'Alternative read only check',
          risk: 'medium',
          estimatedCost: '5 min',
          forkMode: 'readonly-think',
          prompt: 'RUN_C2',
        },
      ],
    }),
    '```',
  ].join('\n')
  let interruptSignalSeen = false
  const host = openTrial(root, {
    engine: 'native',
    driver: scriptedDriver([
      () => textFrames(validDraft),
      () => textFrames('executed c1'),
      () => textFrames('not valid draft json at all'),
      async function* (signal) {
        interruptSignalSeen = true
        await new Promise<void>((resolve) => {
          if (signal?.aborted) return resolve()
          signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        yield { kind: 'usage', input: 1, output: 0 }
        yield { kind: 'finish', reason: 'stop' }
      },
    ]),
  })
  const bus = new OwnerV2EventBus(join(dataRoot, 'owner-v2.sqlite'))
  const store = CanvasLayoutStore.open(join(dataRoot, CANVAS_LAYOUT_DB_FILE))
  const readonlyTracker = createDraftReadonlyTracker()
  const pipeName = ownerV2PipeName()
  const server = createOwnerV2Server({
    pipeName,
    bus,
    sessions: new Map([[host.sessionId, { ...bindHost(host), workspace, protectedRoots: [dataRoot] }]]),
    canvas: { store, workspace, protectedRoots: [dataRoot] },
    stage3: { defaultWorkspaceKey: workspace },
    stage4: { draftReadonlyTracker: readonlyTracker },
  })
  const client = await connectOwnerV2(pipeName)
  const events: OwnerV2EventEnvelope[] = []
  client.onFrame((f) => {
    if (f.type === 'event') events.push(f.event)
  })
  try {
    const hello = await client.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR })
    await client.subscribe({ afterSeq: 0, expectedEpoch: hello.epoch })

    // 1) draft.propose idempotency
    const p1 = await client.draftPropose({
      sessionId: host.sessionId,
      requestId: 'dp-idem-1',
      expectedEpoch: hello.epoch,
      workspaceKey: workspace,
      goal: 'goal 1',
    })
    const p1Dup = await client.draftPropose({
      sessionId: host.sessionId,
      requestId: 'dp-idem-1',
      expectedEpoch: hello.epoch,
      workspaceKey: workspace,
      goal: 'goal 1',
    })
    assert.equal(p1Dup.duplicate, true)
    assert.equal(p1Dup.turnId, p1.turnId)

    await waitUntil(() => events.some((e) => e.kind === 'state.patch' && e.payload.op === 'draft.proposed'), 5000, 'draft.proposed')
    const draftNode = store.getLayout(workspace).nodes.find((n) => n.nodeKind === 'draft')
    assert.ok(draftNode)
    assert.ok(parseDraftBodyJson(draftNode.bodyJson))

    // 2) draft.confirm idempotency
    const c1 = await client.draftConfirm({
      sessionId: host.sessionId,
      requestId: 'dc-idem-1',
      expectedEpoch: hello.epoch,
      workspaceKey: workspace,
      nodeId: draftNode.nodeId,
    })
    const c1Dup = await client.draftConfirm({
      sessionId: host.sessionId,
      requestId: 'dc-idem-1',
      expectedEpoch: hello.epoch,
      workspaceKey: workspace,
      nodeId: draftNode.nodeId,
    })
    assert.equal(c1Dup.duplicate, true)
    assert.equal(c1Dup.turnId, c1.turnId)
    await waitUntil(() => host.journal.events().filter((e) => e.kind === 'completed').length === 2, 5000, 'confirm done')

    // 3) malformed draft emits draft.parse-failed
    await client.draftPropose({
      sessionId: host.sessionId,
      requestId: 'dp-bad-1',
      expectedEpoch: hello.epoch,
      workspaceKey: workspace,
      goal: 'goal bad',
    })
    await waitUntil(
      () => events.some((e) => e.kind === 'state.patch' && e.payload.op === 'draft.parse-failed'),
      5000,
      'draft.parse-failed',
    )

    // 4) interrupted draft releases draftReadonlyTracker
    const pInt = await client.draftPropose({
      sessionId: host.sessionId,
      requestId: 'dp-int-1',
      expectedEpoch: hello.epoch,
      workspaceKey: workspace,
      goal: 'goal interrupt',
    })
    assert.equal(readonlyTracker.isActive(host.sessionId, pInt.branchId), true)
    await waitUntil(() => interruptSignalSeen, 5000, 'interrupt turn running')
    await client.stop({ level: 'S1', sessionId: host.sessionId, turnId: pInt.turnId })
    await waitUntil(() => !readonlyTracker.isActive(host.sessionId, pInt.branchId), 5000, 'readonly released on interrupt')

    // 5) detachSession cleans caches & readonly tracker
    server.detachSession(host.sessionId)
    assert.equal(readonlyTracker.isActive(host.sessionId, pInt.branchId), false)
  } finally {
    client.close()
    server.close()
    store.close()
    bus.close()
    host.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('server extra: lineage.recompute concurrent conflict and restricted authorizeConnection', async () => {
  const root = mkdtempSync(join(tmpdir(), 'voidia-native-srv-conc-'))
  installTrial(root)
  const dataRoot = join(root, 'data')
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(workspace, 'data.txt'), 'abc\n', 'utf8')
  const host = openTrial(root, { engine: 'native', driver: scriptedDriver([]) })
  const bus = new OwnerV2EventBus(join(dataRoot, 'owner-v2.sqlite'))
  const pipeName = ownerV2PipeName()

  let releaseRunner!: () => void
  let runnerEntered!: () => void
  const entered = new Promise<void>((r) => { runnerEntered = r })
  const hold = new Promise<void>((r) => { releaseRunner = r })

  const server = createOwnerV2Server({
    pipeName,
    bus,
    sessions: new Map([[host.sessionId, { ...bindHost(host), workspace, protectedRoots: [dataRoot] }]]),
    stage3: {
      sandboxBackend: 'local',
      defaultWorkspaceKey: workspace,
      runCommand: async () => {
        runnerEntered()
        await hold
        return { exitCode: 0, timedOut: false, stdout: 'ok', stderr: '', durationMs: 5, error: null }
      },
    },
    authorizeConnection: (connIdx) => ({
      visibleSessions: connIdx === 1 ? [host.sessionId] : [],
    }),
  })
  const c1 = await connectOwnerV2(pipeName)
  const c2 = await connectOwnerV2(pipeName)
  try {
    const h1 = await c1.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR })
    const h2 = await c2.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR })
    assert.deepEqual(h1.visibleSessions, [host.sessionId])
    assert.deepEqual(h2.visibleSessions, [])

    const first = c1.lineageRecompute({ target: 'data.txt', command: 'echo 1' })
    await entered
    await assert.rejects(
      () => c1.lineageRecompute({ target: 'data.txt', command: 'echo 2' }),
      (e: unknown) => e instanceof OwnerV2RpcError && e.code === 'conflict',
    )
    releaseRunner()
    const res = await first
    assert.equal(res.ok, true)

    await assert.rejects(
      () => c2.sessionGraph({ sessionId: host.sessionId }),
      (e: unknown) => e instanceof OwnerV2RpcError && e.code === 'session-not-visible',
    )
  } finally {
    releaseRunner()
    c1.close()
    c2.close()
    server.close()
    bus.close()
    host.close()
    rmSync(root, { recursive: true, force: true })
  }
})
