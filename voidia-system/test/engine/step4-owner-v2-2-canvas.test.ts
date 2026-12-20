import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { realpathBestEffort } from '../../src/authority/index.ts'
import { CANVAS_LAYOUT_DB_FILE, CanvasLayoutStore } from '../../src/canvas/index.ts'
import type { Driver, Frame } from '../../src/engine/contracts.ts'
import { OwnerV2EventBus } from '../../src/runtime/native/owner-v2-bus.ts'
import { connectOwnerV2 } from '../../src/runtime/native/owner-v2-client.ts'
import {
  OWNER_V2_CAPABILITIES,
  OWNER_V2_MAJOR,
  OWNER_V2_MINOR,
  decodeOwnerV2Request,
  ownerV2PipeName,
} from '../../src/runtime/native/owner-v2-protocol.ts'
import { createOwnerV2Server } from '../../src/runtime/native/owner-v2-server.ts'
import { installTrial, openTrial } from './host.ts'
import { bindHost, waitUntil } from '../support/owner-v2-fixture.ts'

function tempRoot(tag: string): string {
  return mkdtempSync(join(tmpdir(), `voidia-native-canvas-${tag}-`))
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

test('V22-C1 canvas-layout capability and strict decoder reject actor impersonation and turn bodyJson', () => {
  assert.ok((OWNER_V2_CAPABILITIES as readonly string[]).includes('canvas-layout'))

  const badActor = decodeOwnerV2Request({
    type: 'canvas.layout.get',
    rpcId: 'r1',
    workspaceKey: 'ws',
    actor: { kind: 'owner' },
  })
  assert.equal(badActor.ok, false)
  if (!badActor.ok) assert.equal(badActor.code, 'forbidden-field')

  const badTurnBody = decodeOwnerV2Request({
    type: 'canvas.layout.patch',
    rpcId: 'r2',
    workspaceKey: 'ws',
    ops: [{ op: 'node.upsert', node: { nodeId: 'turn:1', nodeKind: 'turn', bodyJson: '{}' } }],
  })
  assert.equal(badTurnBody.ok, false)
  if (!badTurnBody.ok) assert.equal(badTurnBody.code, 'bad-request')
})

test('V22-C2 canvas.layout.* RPC roundtrip, path bounds, local-only tagging, fork sync & journal rebuild', async () => {
  const root = tempRoot('rpc')
  installTrial(root)
  const dataRoot = join(root, 'data')
  const workspace = join(root, 'workspace')
  const secretDir = join(workspace, 'secret')
  mkdirSync(secretDir, { recursive: true })
  writeFileSync(join(secretDir, 'note.md'), 'private', 'utf8')

  const host = openTrial(root, {
    engine: 'native',
    driver: scriptedDriver([
      async function* () {
        yield { kind: 'usage', input: 5, output: 5 }
        yield { kind: 'text', text: 'Answer on main' }
        yield { kind: 'finish', reason: 'stop' }
      },
    ]),
  })
  const bus = new OwnerV2EventBus(join(dataRoot, 'owner-v2.sqlite'))
  const dbPath = join(dataRoot, CANVAS_LAYOUT_DB_FILE)
  const store = CanvasLayoutStore.open(dbPath)
  const pipeName = ownerV2PipeName()
  const server = createOwnerV2Server({
    pipeName,
    bus,
    sessions: new Map([[host.sessionId, bindHost(host)]]),
    canvas: {
      store,
      workspace,
      protectedRoots: [dataRoot],
      checkLocalOnlyPath: (abs) => abs.toLowerCase().startsWith(realpathBestEffort(secretDir).toLowerCase()),
    },
  })

  try {
    const client = await connectOwnerV2(pipeName)
    try {
      const hello = await client.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR, capabilities: ['canvas-layout'] })
      assert.ok(hello.capabilities.includes('canvas-layout'))
      const events: Array<{ kind: string }> = []
      client.onFrame((f) => { if (f.type === 'event') events.push(f.event) })
      await client.subscribe({ afterSeq: 0, expectedEpoch: hello.epoch })

      // Reject path traversal outside workspace
      await assert.rejects(
        () => client.canvasLayoutPatch({
          workspaceKey: 'ws',
          ops: [{
            op: 'node.upsert',
            node: { nodeId: 'artifact:bad', nodeKind: 'artifact', bodyJson: JSON.stringify({ path: '../escape.txt' }) },
          }],
        }),
        (e: Error & { code?: string }) => e.code === 'bad-request',
      )

      // Reject dataRoot path
      await assert.rejects(
        () => client.canvasLayoutPatch({
          workspaceKey: 'ws',
          ops: [{
            op: 'node.upsert',
            node: { nodeId: 'artifact:data', nodeKind: 'artifact', bodyJson: JSON.stringify({ path: join(dataRoot, 'owner-v2.sqlite') }) },
          }],
        }),
        (e: Error & { code?: string }) => e.code === 'bad-request',
      )

      // Auto-tag local-only path
      await client.canvasLayoutPatch({
        workspaceKey: 'ws',
        ops: [{
          op: 'node.upsert',
          node: {
            nodeId: 'artifact:sec',
            nodeKind: 'artifact',
            title: 'Secret Note',
            bodyJson: JSON.stringify({ path: join(secretDir, 'note.md') }),
            sensitivity: 'normal',
          },
        }],
      })
      const layout = await client.canvasLayoutGet({ workspaceKey: 'ws', sessionId: host.sessionId })
      assert.equal(layout.nodes.find((n) => n.nodeId === 'artifact:sec')?.sensitivity, 'local-only')

      // Fork syncs canvas_branch_meta
      await client.submit({
        sessionId: host.sessionId,
        requestId: 'c-turn-1',
        expectedEpoch: hello.epoch,
        text: 'hello main',
      })
      await waitUntil(() => events.some((e) => e.kind === 'turn.completed'), 3000, 'turn completed')
      const completedSeq = host.journal.events().findLast((e) => e.kind === 'completed')!.seq
      await client.forkSession({
        sessionId: host.sessionId,
        requestId: 'c-fork-1',
        expectedEpoch: hello.epoch,
        sourceBranch: 'main',
        atSeq: completedSeq,
        newBranchId: 'alt-canvas',
        mode: 'readonly-think',
      })
      const afterFork = await client.canvasLayoutGet({ workspaceKey: 'ws', sessionId: host.sessionId })
      assert.ok(afterFork.branchMeta.some((b) => b.branchId === 'alt-canvas'))

      const resetRes = await client.canvasLayoutReset({ workspaceKey: 'ws', scope: 'all' })
      assert.ok(resetRes.affected >= 1)
    } finally {
      client.close()
    }
  } finally {
    server.close()
    store.close()
    bus.close()
    host.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('V22-C3 corrupted canvas-layout.sqlite makes RPCs fail closed preserving original bytes', async () => {
  const root = tempRoot('corrupt')
  installTrial(root)
  const dataRoot = join(root, 'data')
  const dbPath = join(dataRoot, CANVAS_LAYOUT_DB_FILE)
  writeFileSync(dbPath, 'CORRUPT-BYTES-DO-NOT-TOUCH')
  const before = createHash('sha256').update(readFileSync(dbPath)).digest('hex')

  const host = openTrial(root, { engine: 'native', driver: scriptedDriver([]) })
  const bus = new OwnerV2EventBus(join(dataRoot, 'owner-v2.sqlite'))
  const pipeName = ownerV2PipeName()
  const server = createOwnerV2Server({
    pipeName,
    bus,
    sessions: new Map([[host.sessionId, bindHost(host)]]),
    canvas: { error: 'invalid SQLite header magic' },
  })
  try {
    const client = await connectOwnerV2(pipeName)
    try {
      await client.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR })
      await assert.rejects(
        () => client.canvasLayoutGet({ workspaceKey: 'ws' }),
        (e: Error & { code?: string }) => e.code === 'unavailable' && e.message.includes('原文件已保留'),
      )
      await assert.rejects(
        () => client.canvasLayoutPatch({
          workspaceKey: 'ws',
          ops: [{ op: 'node.upsert', node: { nodeId: 'note:x', nodeKind: 'note' } }],
        }),
        (e: Error & { code?: string }) => e.code === 'unavailable',
      )
    } finally {
      client.close()
    }
    const after = createHash('sha256').update(readFileSync(dbPath)).digest('hex')
    assert.equal(after, before)
  } finally {
    server.close()
    bus.close()
    host.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('V22-C4 deleting canvas-layout.sqlite still rebuilds branch topology from SessionJournal on reopen', async () => {
  const root = tempRoot('rebuild')
  installTrial(root)
  const dataRoot = join(root, 'data')
  const host = openTrial(root, {
    engine: 'native',
    driver: scriptedDriver([
      async function* () {
        yield { kind: 'usage', input: 5, output: 5 }
        yield { kind: 'text', text: 'Main reply' }
        yield { kind: 'finish', reason: 'stop' }
      },
    ]),
  })
  const bus = new OwnerV2EventBus(join(dataRoot, 'owner-v2.sqlite'))
  const dbPath = join(dataRoot, CANVAS_LAYOUT_DB_FILE)
  const freshStore = CanvasLayoutStore.open(dbPath)
  const pipeName = ownerV2PipeName()
  const server = createOwnerV2Server({
    pipeName,
    bus,
    sessions: new Map([[host.sessionId, bindHost(host)]]),
    canvas: { store: freshStore },
  })
  try {
    const client = await connectOwnerV2(pipeName)
    try {
      const hello = await client.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR })
      const events: Array<{ kind: string }> = []
      client.onFrame((f) => { if (f.type === 'event') events.push(f.event) })
      await client.subscribe({ afterSeq: 0, expectedEpoch: hello.epoch })
      await client.submit({ sessionId: host.sessionId, requestId: 'r-t1', expectedEpoch: hello.epoch, text: 'hi' })
      await waitUntil(() => events.some((e) => e.kind === 'turn.completed'), 3000, 'turn done')
      const seq = host.journal.events().findLast((e) => e.kind === 'completed')!.seq
      host.journal.commit(host.journal.head(), [{
        kind: 'fork',
        turnId: '',
        branch: 'from-journal',
        parent: seq,
        source: 'main',
        requestId: 'direct-journal-fork',
        mode: 'readonly-think',
      }])
      const snap = await client.canvasLayoutGet({ workspaceKey: 'ws', sessionId: host.sessionId })
      assert.ok(snap.branchMeta.some((b) => b.branchId === 'main'))
      assert.ok(snap.branchMeta.some((b) => b.branchId === 'from-journal'))
    } finally {
      client.close()
    }
  } finally {
    server.close()
    freshStore.close()
    bus.close()
    host.close()
    rmSync(root, { recursive: true, force: true })
  }
})
