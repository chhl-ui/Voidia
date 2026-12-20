import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import {
  CANVAS_LAYOUT_DB_FILE,
  CanvasLayoutCorruptedError,
  CanvasLayoutError,
  CanvasLayoutStore,
  MAX_CANVAS_BODY_BYTES,
  MAX_CANVAS_PATCH_OPS,
} from '../../src/canvas/index.ts'

function withTmp(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'voidia-canvas-store-'))
  try {
    fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function sha256(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

test('CanvasLayoutStore creates WAL + FULL schema and roundtrips nodes/wires/view/branchMeta', () => {
  withTmp((dir) => {
    const dbPath = join(dir, CANVAS_LAYOUT_DB_FILE)
    const store = CanvasLayoutStore.open(dbPath)
    try {
      const p1 = store.patchLayout({
        workspaceKey: 'ws-alpha',
        nowMs: 1000,
        ops: [
          {
            op: 'node.upsert',
            node: {
              nodeId: 'note:n1',
              nodeKind: 'note',
              x: 120,
              y: 240,
              w: 280,
              h: 160,
              locked: true,
              title: 'Experiment Note',
              bodyJson: JSON.stringify({ text: 'Check lens drift at 532nm' }),
            },
          },
          {
            op: 'node.upsert',
            node: {
              nodeId: 'turn:s1:main:2',
              sessionId: 's1',
              branchId: 'main',
              nodeKind: 'turn',
              x: 500,
              y: 200,
              locked: false,
            },
          },
          {
            op: 'wire.upsert',
            wire: {
              wireId: 'w1',
              fromNodeId: 'note:n1',
              toNodeId: 'turn:s1:main:2',
              wireKind: 'context-ref',
              enabled: true,
              label: 'optics constraint',
            },
          },
          {
            op: 'view.set',
            view: { cameraX: -40, cameraY: 80, zoom: 0.75, focusedBranchKey: 's1:main' },
          },
          {
            op: 'branchMeta.upsert',
            meta: {
              sessionId: 's1',
              branchId: 'alt-1',
              anchorNodeId: 'turn:s1:main:2',
              forkMode: 'readonly-think',
              baseSnapshotId: null,
              baseWorkspaceFingerprint: null,
              worktreePath: null,
            },
          },
        ],
      })
      assert.equal(p1.applied, 5)
      assert.equal(p1.updatedAtMs, 1000)

      const snap = store.getLayout('ws-alpha', 's1')
      assert.equal(snap.nodes.length, 2)
      assert.equal(snap.wires.length, 1)
      assert.equal(snap.view?.zoom, 0.75)
      assert.equal(snap.view?.focusedBranchKey, 's1:main')
      assert.equal(snap.branchMeta.length, 1)
      assert.equal(snap.branchMeta[0]?.branchId, 'alt-1')

      const activeWires = store.listActiveContextWires(['turn:s1:main:2'])
      assert.equal(activeWires.length, 1)
      assert.equal(activeWires[0]?.wire.wireId, 'w1')
      assert.equal(activeWires[0]?.sourceNode?.nodeId, 'note:n1')

      store.resetLayout('ws-alpha', 'positions', 2000)
      const afterPos = store.getLayout('ws-alpha', 's1')
      assert.equal(afterPos.nodes.every((n) => n.x === null && n.y === null && !n.locked), true)
      assert.equal(afterPos.view?.zoom, 0.75)

      store.resetLayout('ws-alpha', 'view', 2100)
      assert.equal(store.getLayout('ws-alpha', 's1').view, null)

      store.resetLayout('ws-alpha', 'all', 2200)
      const afterAll = store.getLayout('ws-alpha', 's1')
      assert.equal(afterAll.nodes.length, 0)
      assert.equal(afterAll.wires.length, 0)
      assert.equal(afterAll.branchMeta.length, 1)
    } finally {
      store.close()
    }

    const raw = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const jm = raw.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
      assert.equal(jm.journal_mode.toLowerCase(), 'wal')
    } finally {
      raw.close()
    }
  })
})

test('CanvasLayoutStore enforces turn body prohibition, self-loop reject, size/op caps, and optimistic lock', () => {
  withTmp((dir) => {
    const store = CanvasLayoutStore.open(join(dir, CANVAS_LAYOUT_DB_FILE))
    try {
      assert.throws(
        () => store.patchLayout({
          workspaceKey: 'ws-1',
          ops: [{
            op: 'node.upsert',
            node: { nodeId: 'turn:s1:main:1', nodeKind: 'turn', bodyJson: '{"text":"forbidden"}' },
          }],
        }),
        (err: unknown) => err instanceof CanvasLayoutError && err.code === 'bad-request',
      )

      assert.throws(
        () => store.patchLayout({
          workspaceKey: 'ws-1',
          ops: [{
            op: 'wire.upsert',
            wire: { wireId: 'self', fromNodeId: 'note:a', toNodeId: 'note:a', wireKind: 'context-ref' },
          }],
        }),
        (err: unknown) => err instanceof CanvasLayoutError && err.code === 'bad-request',
      )

      assert.throws(
        () => store.patchLayout({
          workspaceKey: 'ws-1',
          ops: [{
            op: 'node.upsert',
            node: { nodeId: 'note:big', nodeKind: 'note', bodyJson: 'x'.repeat(MAX_CANVAS_BODY_BYTES + 1) },
          }],
        }),
        (err: unknown) => err instanceof CanvasLayoutError && err.code === 'bad-request',
      )

      const tooMany = Array.from({ length: MAX_CANVAS_PATCH_OPS + 1 }, (_, i) => ({
        op: 'node.delete' as const,
        nodeId: `note:${i}`,
      }))
      assert.throws(
        () => store.patchLayout({ workspaceKey: 'ws-1', ops: tooMany }),
        (err: unknown) => err instanceof CanvasLayoutError && err.code === 'bad-request',
      )

      const ok = store.patchLayout({
        workspaceKey: 'ws-1',
        nowMs: 500,
        ops: [{ op: 'node.upsert', node: { nodeId: 'note:ok', nodeKind: 'note', title: 'first' } }],
      })
      assert.throws(
        () => store.patchLayout({
          workspaceKey: 'ws-1',
          expectedUpdatedAtMs: 1,
          nowMs: 600,
          ops: [{ op: 'node.upsert', node: { nodeId: 'note:rolled-back', nodeKind: 'note', title: 'nope' } }],
        }),
        (err: unknown) => err instanceof CanvasLayoutError && err.code === 'conflict',
      )
      assert.equal(store.getLayout('ws-1').nodes.length, 1)
      assert.equal(store.getLayout('ws-1').updatedAtMs, ok.updatedAtMs)
    } finally {
      store.close()
    }
  })
})

test('CanvasLayoutStore enforces monotonic local-only sensitivity and propagates to wires', () => {
  withTmp((dir) => {
    const store = CanvasLayoutStore.open(join(dir, CANVAS_LAYOUT_DB_FILE))
    try {
      store.patchLayout({
        workspaceKey: 'ws-sec',
        ops: [
          { op: 'node.upsert', node: { nodeId: 'note:src', nodeKind: 'note', sensitivity: 'normal' } },
          { op: 'node.upsert', node: { nodeId: 'note:dst', nodeKind: 'note', sensitivity: 'normal' } },
          { op: 'wire.upsert', wire: { wireId: 'w-sec', fromNodeId: 'note:src', toNodeId: 'note:dst', wireKind: 'context-ref', sensitivity: 'normal' } },
        ],
      })
      store.patchLayout({
        workspaceKey: 'ws-sec',
        ops: [{ op: 'node.upsert', node: { nodeId: 'note:src', nodeKind: 'note', sensitivity: 'local-only' } }],
      })
      // Attempt downgrade back to normal -> ignored, stays local-only
      store.patchLayout({
        workspaceKey: 'ws-sec',
        ops: [
          { op: 'node.upsert', node: { nodeId: 'note:src', nodeKind: 'note', sensitivity: 'normal' } },
          { op: 'wire.upsert', wire: { wireId: 'w-sec', fromNodeId: 'note:src', toNodeId: 'note:dst', wireKind: 'context-ref', sensitivity: 'normal' } },
        ],
      })
      const snap = store.getLayout('ws-sec')
      const src = snap.nodes.find((n) => n.nodeId === 'note:src')
      const wire = snap.wires.find((w) => w.wireId === 'w-sec')
      assert.equal(src?.sensitivity, 'local-only')
      assert.equal(wire?.sensitivity, 'local-only')
    } finally {
      store.close()
    }
  })
})

test('CanvasLayoutStore fails closed on corrupted non-SQLite file without modifying bytes', () => {
  withTmp((dir) => {
    const dbPath = join(dir, CANVAS_LAYOUT_DB_FILE)
    const garbage = Buffer.from('not a sqlite database at all — preserve me byte for byte!')
    writeFileSync(dbPath, garbage)
    const before = sha256(dbPath)
    assert.throws(
      () => CanvasLayoutStore.open(dbPath),
      (err: unknown) => err instanceof CanvasLayoutCorruptedError,
    )
    assert.equal(sha256(dbPath), before)
  })
})

test('CanvasLayoutStore fails closed on corrupted schema_version without modifying bytes', () => {
  withTmp((dir) => {
    const dbPath = join(dir, CANVAS_LAYOUT_DB_FILE)
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE canvas_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);')
    db.prepare("INSERT INTO canvas_meta (key, value) VALUES ('schema_version', '999')").run()
    db.close()
    const before = sha256(dbPath)
    assert.throws(
      () => CanvasLayoutStore.open(dbPath),
      (err: unknown) => err instanceof CanvasLayoutCorruptedError,
    )
    assert.equal(sha256(dbPath), before)
  })
})
