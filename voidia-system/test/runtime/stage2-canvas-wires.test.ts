import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AuditLog } from '../../src/audit/index.ts'
import { Authority } from '../../src/authority/index.ts'
import { CANVAS_LAYOUT_DB_FILE, CanvasLayoutStore } from '../../src/canvas/index.ts'
import { openCoreDb } from '../../src/core/init.ts'
import { ExplorationStore } from '../../src/exploration/index.ts'
import type { RecordInjectionInput } from '../../src/memory/types.ts'
import { createCanvasWiresProvider } from '../../src/runtime/context/canvas-wires-inject.ts'
import { NativeProviderRegistry } from '../../src/runtime/context/declarative-providers.ts'
import { NativeCompilerPipeline } from '../../src/runtime/context/native-compiler-pipeline.ts'

function withFixture(fn: (ctx: {
  dir: string
  workspace: string
  secretDir: string
  store: CanvasLayoutStore
  authority: Authority
  close: () => void
}) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'voidia-s2-wires-'))
  const dataRoot = join(dir, 'data')
  const workspace = join(dir, 'ws')
  const secretDir = join(workspace, 'private-notes')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(secretDir, { recursive: true })
  writeFileSync(join(secretDir, 'secret.txt'), 'local only secret', 'utf8')
  const coreDb = openCoreDb(join(dataRoot, 'core.sqlite'))
  const authority = Authority.fromAudit(AuditLog.fromDb(coreDb), {
    workspaceRoots: [workspace],
    protectedRoots: [dataRoot],
    localOnlyRoots: [secretDir],
  })
  const store = CanvasLayoutStore.open(join(dataRoot, CANVAS_LAYOUT_DB_FILE))
  const close = () => {
    store.close()
    authority.close()
    coreDb.close()
    rmSync(dir, { recursive: true, force: true })
  }
  return Promise.resolve()
    .then(() => fn({ dir, workspace, secretDir, store, authority, close }))
    .finally(close)
}

test('canvas-wires injects nothing for unwired notes, visual-only edges, or disabled wires', async () => {
  await withFixture(async ({ store, authority, workspace }) => {
    store.patchLayout({
      workspaceKey: 'ws',
      ops: [
        { op: 'node.upsert', node: { nodeId: 'note:unwired', nodeKind: 'note', title: 'Private', bodyJson: JSON.stringify({ text: 'secret draft' }) } },
        { op: 'node.upsert', node: { nodeId: 'note:visual', nodeKind: 'note', title: 'Visual', bodyJson: JSON.stringify({ text: 'visual only' }) } },
        { op: 'node.upsert', node: { nodeId: 'note:disabled', nodeKind: 'note', title: 'Off', bodyJson: JSON.stringify({ text: 'disabled ref' }) } },
        { op: 'wire.upsert', wire: { wireId: 'w-vis', fromNodeId: 'note:visual', toNodeId: 'branch:s1:main', wireKind: 'visual-only', enabled: true } },
        { op: 'wire.upsert', wire: { wireId: 'w-off', fromNodeId: 'note:disabled', toNodeId: 'branch:s1:main', wireKind: 'context-ref', enabled: false } },
      ],
    })
    const provider = createCanvasWiresProvider({ store, authority, workspace })
    const msgs = await provider.read({
      agent: {},
      session: { id: 's1', cwd: workspace },
      user: { role: 'user', content: 'hi' },
      history: [],
      turn: 1,
      step: 0,
      branch: 'main',
    }, new AbortController().signal)
    assert.equal(msgs.length, 0)
  })
})

test('canvas-wires orders pinned > artifact > note, drops over-budget whole wires into manifest, and preserves Zone 0/1/2 bytes', async () => {
  await withFixture(async ({ store, authority, workspace }) => {
    const records: RecordInjectionInput[] = []
    const registry = new NativeProviderRegistry()
    registry.register(createCanvasWiresProvider({
      store,
      authority,
      workspace,
      maxTokens: 120,
      estimateTokens: (text) => Math.ceil(text.length / 2),
    }))
    const pipeline = new NativeCompilerPipeline({
      registry,
      coalesceEphemeral: () => true,
      ephemeralTailEnabled: () => true,
      buildTier1: () => ({ version: 'v1', text: 'TIER1-IDENTITY-FROZEN', entries: [{ id: 'tier1-id', tokens: 10 }], localOnlyIds: [] }),
      record: (entry) => records.push(entry),
    })

    const baseHistory = [
      { seq: 1, message: { id: 'u1', role: 'user' as const, content: [{ type: 'text' as const, text: 'Turn 1 question' }] } },
      { seq: 2, message: { id: 'a1', role: 'assistant' as const, content: [{ type: 'text' as const, text: 'Turn 1 answer' }] } },
      { seq: 3, message: { id: 'u2', role: 'user' as const, content: [{ type: 'text' as const, text: 'Turn 2 question' }] } },
    ]
    const compile = () => pipeline.compileStep({
      session: { id: 's-kv', cwd: workspace },
      branch: 'main',
      agent: {},
      turn: 2,
      step: 0,
      user: baseHistory[2]!.message,
      entries: baseHistory,
      system: 'SYSTEM-ZONE-0',
      freshToolNames: new Set(['read']),
      isToolPermitted: () => true,
      resolveSchemas: (names) => [...names].map((n) => ({ name: n })),
      signal: new AbortController().signal,
    })

    // First compile without wires
    const noWire = await compile()

    // Add pinned, artifact, and oversized normal note wires
    store.patchLayout({
      workspaceKey: 'ws',
      nowMs: 1000,
      ops: [
        { op: 'node.upsert', node: { nodeId: 'note:pin', nodeKind: 'note', title: 'Pin', bodyJson: JSON.stringify({ pinned: true, text: 'PINNED_KEEP' }) } },
        { op: 'node.upsert', node: { nodeId: 'artifact:art', nodeKind: 'artifact', title: 'Art', bodyJson: JSON.stringify({ text: 'ARTIFACT_KEEP' }) } },
        { op: 'node.upsert', node: { nodeId: 'note:drop', nodeKind: 'note', title: 'Huge', bodyJson: JSON.stringify({ text: 'X'.repeat(400) }) } },
        { op: 'wire.upsert', wire: { wireId: 'w-drop', fromNodeId: 'note:drop', toNodeId: 'branch:s-kv:main', wireKind: 'context-ref', enabled: true } },
        { op: 'wire.upsert', wire: { wireId: 'w-art', fromNodeId: 'artifact:art', toNodeId: 'branch:s-kv:main', wireKind: 'context-ref', enabled: true } },
        { op: 'wire.upsert', wire: { wireId: 'w-pin', fromNodeId: 'note:pin', toNodeId: 'branch:s-kv:main', wireKind: 'context-ref', enabled: true } },
      ],
    })

    const withWire = await compile()

    // Zone 0 (schemas) & Zone 1/2 (history prefix) must remain byte-for-byte identical
    assert.deepEqual(withWire.schemas, noWire.schemas)
    const isTail = (m: { id?: unknown; role?: string }) =>
      String(m.id ?? '').startsWith('ephemeral-tail-') || String(m.id ?? '').startsWith('canvas-wire-')
    const noWireHistory = JSON.stringify(noWire.messages.filter((m) => !isTail(m)))
    const withWireHistory = JSON.stringify(withWire.messages.filter((m) => !isTail(m)))
    assert.equal(withWireHistory, noWireHistory)

    // Pinned and artifact kept; huge normal note dropped whole (not silently truncated)
    const tailText = JSON.stringify(withWire.messages.filter((m) => isTail(m)))
    assert.match(tailText, /PINNED_KEEP/)
    assert.match(tailText, /ARTIFACT_KEEP/)
    assert.doesNotMatch(tailText, /XXXXXXXXXX/)
    assert.ok(tailText.indexOf('PINNED_KEEP') < tailText.indexOf('ARTIFACT_KEEP'), 'pinned must precede artifact')

    // Assembly manifest explicitly lists dropped wire id with dropReason 'wire-budget'
    const lastAssembly = records.at(-1)
    assert.ok(lastAssembly?.entries?.some((e) => e.id === 'wire:w-drop' && e.kept === false && e.dropReason === 'wire-budget'))
  })
})

test('canvas-wires monotonically locks session local-only when reading local-only wire or path', async () => {
  await withFixture(async ({ store, authority, workspace, secretDir }) => {
    const secretFile = join(secretDir, 'secret.txt')
    store.patchLayout({
      workspaceKey: 'ws',
      ops: [
        {
          op: 'node.upsert',
          node: {
            nodeId: 'artifact:local',
            nodeKind: 'artifact',
            title: 'Local Slice',
            bodyJson: JSON.stringify({ path: secretFile, snippet: 'sensitive reading' }),
            sensitivity: 'normal',
          },
        },
        {
          op: 'wire.upsert',
          wire: {
            wireId: 'w-local',
            fromNodeId: 'artifact:local',
            toNodeId: 'turn:s-lock:main:4',
            wireKind: 'context-ref',
            enabled: true,
          },
        },
      ],
    })
    assert.equal(authority.isSessionLocalOnly('s-lock'), false)
    const provider = createCanvasWiresProvider({ store, authority, workspace })
    const msgs = await provider.read({
      agent: {},
      session: { id: 's-lock', cwd: workspace },
      user: { role: 'user', content: 'analyze' },
      history: [],
      turn: 2,
      step: 0,
      branch: 'main',
      tipUserSeq: 4,
    }, new AbortController().signal)
    assert.equal(msgs.length, 1)
    assert.equal(authority.isSessionLocalOnly('s-lock'), true)
  })
})

test('canvas-wires injects artifactPath + excerpt, locks local-only artifactPath, and drops escaped artifactPath', async () => {
  await withFixture(async ({ store, authority, workspace, secretDir }) => {
    const publicArt = join(workspace, 'metrics.json')
    writeFileSync(publicArt, '{"loss": 0.42}\n', 'utf8')
    const secretFile = join(secretDir, 'secret.txt')
    store.patchLayout({
      workspaceKey: 'ws',
      ops: [
        {
          op: 'node.upsert',
          node: {
            nodeId: 'art:pub',
            nodeKind: 'artifact',
            title: 'metrics.json:2-4',
            bodyJson: JSON.stringify({ artifactPath: 'metrics.json', excerpt: 'loss = 0.42', startLine: 2, endLine: 4 }),
            sensitivity: 'normal',
          },
        },
        {
          op: 'node.upsert',
          node: {
            nodeId: 'art:escape',
            nodeKind: 'artifact',
            title: 'escape',
            bodyJson: JSON.stringify({ artifactPath: '../outside.txt', excerpt: 'should be dropped' }),
            sensitivity: 'normal',
          },
        },
        {
          op: 'wire.upsert',
          wire: { wireId: 'w-pub', fromNodeId: 'art:pub', toNodeId: 'branch:s-art:main', wireKind: 'context-ref', enabled: true },
        },
        {
          op: 'wire.upsert',
          wire: { wireId: 'w-esc', fromNodeId: 'art:escape', toNodeId: 'branch:s-art:main', wireKind: 'context-ref', enabled: true },
        },
      ],
    })
    const provider = createCanvasWiresProvider({ store, authority, workspace })
    const msgs = await provider.read({
      agent: {},
      session: { id: 's-art', cwd: workspace },
      user: { role: 'user', content: 'check' },
      history: [],
      turn: 1,
      step: 0,
      branch: 'main',
    }, new AbortController().signal)
    assert.equal(msgs.length, 1)
    const txt = JSON.stringify(msgs[0])
    assert.match(txt, /metrics\.json/)
    assert.match(txt, /L2-L4/)
    assert.match(txt, /loss = 0\.42/)
    assert.doesNotMatch(txt, /should be dropped/)
    assert.ok(provider.lastDroppedEntries?.({
      agent: {}, session: { id: 's-art', cwd: workspace }, user: { role: 'user', content: '' }, history: [], turn: 1, step: 0, branch: 'main',
    }).some((e) => e.id === 'wire:w-esc' && e.dropReason === 'path-denied'))
    assert.equal(authority.isSessionLocalOnly('s-art'), false)

    // Wiring an artifactPath inside localOnlyRoots locks session local-only.
    store.patchLayout({
      workspaceKey: 'ws',
      ops: [
        {
          op: 'node.upsert',
          node: {
            nodeId: 'art:sec',
            nodeKind: 'artifact',
            title: 'secret.txt',
            bodyJson: JSON.stringify({ artifactPath: secretFile, excerpt: 'private val' }),
            sensitivity: 'normal',
          },
        },
        {
          op: 'wire.upsert',
          wire: { wireId: 'w-sec', fromNodeId: 'art:sec', toNodeId: 'branch:s-art-loc:main', wireKind: 'context-ref', enabled: true },
        },
      ],
    })
    await provider.read({
      agent: {},
      session: { id: 's-art-loc', cwd: workspace },
      user: { role: 'user', content: 'check' },
      history: [],
      turn: 1,
      step: 0,
      branch: 'main',
    }, new AbortController().signal)
    assert.equal(authority.isSessionLocalOnly('s-art-loc'), true)
  })
})

test('canvas-wires resolves virtual tombstone wire from ExplorationStore and propagates external taint', async () => {
  await withFixture(async ({ dir, store, authority, workspace }) => {
    const expStore = ExplorationStore.open(join(dir, 'data', 'exploration.sqlite'))
    try {
      expStore.upsertRun({
        runId: 'run-t1',
        taskId: 'task-1' as never,
        parentSessionId: 's-tomb',
        goal: 'Test tombstone wire',
        phase: 'done',
        budget: { maxBranches: 2, maxConcurrent: 1, maxRoundsPerBranch: 4, maxTotalCostUsd: 0.5, maxWallMs: 60_000 },
        spentUsd: 0,
        createdAtMs: 1,
        updatedAtMs: 1,
      })
      expStore.appendTombstone({
        tombstoneId: 'tomb-ext-1',
        runId: 'run-t1',
        branchId: 'b-fail',
        angle: 'ZnS coating',
        falsificationCriterion: 'R > 1.5%',
        outcome: 'dead_end',
        summary: 'Tried ZnS\nMeasured R=2.3%\nFalsified',
        sourceTrust: 'external',
        createdAtMs: 2,
      })
      store.patchLayout({
        workspaceKey: 'ws',
        ops: [{
          op: 'wire.upsert',
          wire: {
            wireId: 'w-tomb',
            fromNodeId: 'tomb:run-t1:tomb-ext-1',
            toNodeId: 'branch:s-tomb:main',
            wireKind: 'context-ref',
            enabled: true,
          },
        }],
      })
      assert.equal(authority.isSessionTainted('s-tomb'), false)
      const provider = createCanvasWiresProvider({ store, authority, workspace, explorationStore: expStore })
      const msgs = await provider.read({
        agent: {},
        session: { id: 's-tomb', cwd: workspace },
        user: { role: 'user', content: 'next try' },
        history: [],
        turn: 1,
        step: 0,
        branch: 'main',
      }, new AbortController().signal)
      assert.equal(msgs.length, 1)
      const txt = JSON.stringify(msgs[0])
      assert.match(txt, /Tried ZnS/)
      assert.match(txt, /R > 1\.5%/)
      assert.equal(authority.isSessionTainted('s-tomb'), true)

      // Regression guard: dragging a tombstone creates a position-only canvas_nodes row (bodyJson=null).
      // Virtual tomb:* resolution and external taint MUST still fire.
      store.patchLayout({
        workspaceKey: 'ws',
        ops: [
          {
            op: 'node.upsert',
            node: { nodeId: 'tomb:run-t1:tomb-ext-1', nodeKind: 'exploration_ref', x: 500, y: 200, locked: true },
          },
          {
            op: 'wire.upsert',
            wire: {
              wireId: 'w-tomb-dragged',
              fromNodeId: 'tomb:run-t1:tomb-ext-1',
              toNodeId: 'branch:s-tomb-drag:main',
              wireKind: 'context-ref',
              enabled: true,
            },
          },
        ],
      })
      assert.equal(authority.isSessionTainted('s-tomb-drag'), false)
      const draggedMsgs = await provider.read({
        agent: {},
        session: { id: 's-tomb-drag', cwd: workspace },
        user: { role: 'user', content: 'next try' },
        history: [],
        turn: 1,
        step: 0,
        branch: 'main',
      }, new AbortController().signal)
      assert.equal(draggedMsgs.length, 1)
      assert.match(JSON.stringify(draggedMsgs[0]), /Tried ZnS/)
      assert.equal(authority.isSessionTainted('s-tomb-drag'), true)
    } finally {
      expStore.close()
    }
  })
})
