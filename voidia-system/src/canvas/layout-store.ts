/**
 * Spatial Canvas projection & layout store (`<dataRoot>/canvas-layout.sqlite`).
 *
 * Truth boundary:
 * - `SessionJournal`, `Ledger`, `ExplorationStore`, and `KB` are the sole append-only facts.
 * - `canvas-layout.sqlite` stores only manual layout coordinates, collapse state, private notes,
 *   artifact/draft anchors, user-drawn `canvas_wires`, branch fork metadata cache, and camera views.
 * - Deleting this file loses no conversation facts; restarting rebuilds turns & trunk/fork edges.
 * - Opening a corrupted or non-SQLite existing file MUST fail closed with
 *   `CanvasLayoutCorruptedError` without truncating, overwriting, or deleting the file.
 */
import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const CANVAS_LAYOUT_DB_FILE = 'canvas-layout.sqlite'
export const CANVAS_SCHEMA_VERSION = '1'
export const MAX_CANVAS_BODY_BYTES = 32 * 1024
export const MAX_CANVAS_TITLE_CHARS = 200
export const MAX_CANVAS_LABEL_CHARS = 120
export const MAX_CANVAS_PATCH_OPS = 200
export const WORKTREE_RECLAIM_AGE_MS = 7 * 24 * 60 * 60 * 1000

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii')

export type CanvasNodeKind =
  | 'turn'
  | 'note'
  | 'artifact'
  | 'draft'
  | 'anchor'
  | 'exploration_ref'
  | 'priestess_note'

export type CanvasWireKind = 'context-ref' | 'synthesis-source' | 'visual-only'
export type CanvasSensitivity = 'normal' | 'local-only'
export type CanvasForkMode = 'readonly-think' | 'workspace-write'
export type CanvasResetScope = 'positions' | 'view' | 'all'

export const CANVAS_NODE_KINDS: readonly CanvasNodeKind[] = [
  'turn',
  'note',
  'artifact',
  'draft',
  'anchor',
  'exploration_ref',
  'priestess_note',
]

export const CANVAS_WIRE_KINDS: readonly CanvasWireKind[] = [
  'context-ref',
  'synthesis-source',
  'visual-only',
]

export class CanvasLayoutCorruptedError extends Error {
  readonly code = 'unavailable' as const
  readonly dbPath: string

  constructor(dbPath: string, message: string) {
    super(`canvas-layout.sqlite corrupted (${dbPath}): ${message}`)
    this.name = 'CanvasLayoutCorruptedError'
    this.dbPath = dbPath
  }
}

export class CanvasLayoutError extends Error {
  readonly code: 'bad-request' | 'conflict'

  constructor(code: 'bad-request' | 'conflict', message: string) {
    super(message)
    this.name = 'CanvasLayoutError'
    this.code = code
  }
}

export interface CanvasNodeRecord {
  nodeId: string
  workspaceKey: string
  sessionId: string | null
  branchId: string | null
  nodeKind: CanvasNodeKind
  x: number | null
  y: number | null
  w: number | null
  h: number | null
  locked: boolean
  collapsed: boolean
  color: number
  title: string | null
  bodyJson: string | null
  sensitivity: CanvasSensitivity
  updatedAtMs: number
}

export interface CanvasWireRecord {
  wireId: string
  workspaceKey: string
  fromNodeId: string
  toNodeId: string
  wireKind: CanvasWireKind
  enabled: boolean
  label: string | null
  sensitivity: CanvasSensitivity
  createdAtMs: number
}

export interface CanvasBranchMetaRecord {
  sessionId: string
  branchId: string
  anchorNodeId: string | null
  forkMode: CanvasForkMode
  baseSnapshotId: string | null
  baseWorkspaceFingerprint: string | null
  worktreePath: string | null
  worktreeCreatedAtMs?: number | null
  reclaimSuggested?: boolean
}

export interface CanvasViewRecord {
  workspaceKey: string
  cameraX: number
  cameraY: number
  zoom: number
  focusedBranchKey: string | null
  updatedAtMs: number
}

export interface CanvasLayoutSnapshot {
  workspaceKey: string
  updatedAtMs: number
  view: CanvasViewRecord | null
  nodes: CanvasNodeRecord[]
  wires: CanvasWireRecord[]
  branchMeta: CanvasBranchMetaRecord[]
}

export interface CanvasNodePatchInput {
  nodeId: string
  sessionId?: string | null
  branchId?: string | null
  nodeKind: CanvasNodeKind
  x?: number | null
  y?: number | null
  w?: number | null
  h?: number | null
  locked?: boolean
  collapsed?: boolean
  color?: number
  title?: string | null
  bodyJson?: string | null
  sensitivity?: CanvasSensitivity
}

export interface CanvasWirePatchInput {
  wireId: string
  fromNodeId: string
  toNodeId: string
  wireKind: CanvasWireKind
  enabled?: boolean
  label?: string | null
  sensitivity?: CanvasSensitivity
}

export type CanvasLayoutPatchOp =
  | { op: 'node.upsert'; node: CanvasNodePatchInput }
  | { op: 'node.delete'; nodeId: string }
  | { op: 'wire.upsert'; wire: CanvasWirePatchInput }
  | { op: 'wire.delete'; wireId: string }
  | {
      op: 'view.set'
      view: { cameraX: number; cameraY: number; zoom: number; focusedBranchKey?: string | null }
    }
  | { op: 'branchMeta.upsert'; meta: CanvasBranchMetaRecord }

export interface ActiveContextWire {
  wire: CanvasWireRecord
  sourceNode: CanvasNodeRecord | null
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS canvas_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS canvas_nodes (
  node_id TEXT PRIMARY KEY,
  workspace_key TEXT NOT NULL,
  session_id TEXT,
  branch_id TEXT,
  node_kind TEXT NOT NULL CHECK (node_kind IN ('turn', 'note', 'artifact', 'draft', 'anchor', 'exploration_ref', 'priestess_note')),
  x REAL,
  y REAL,
  w REAL,
  h REAL,
  locked INTEGER NOT NULL DEFAULT 0,
  collapsed INTEGER NOT NULL DEFAULT 0,
  color INTEGER NOT NULL DEFAULT 0,
  title TEXT,
  body_json TEXT,
  sensitivity TEXT NOT NULL DEFAULT 'normal' CHECK (sensitivity IN ('normal', 'local-only')),
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS canvas_wires (
  wire_id TEXT PRIMARY KEY,
  workspace_key TEXT NOT NULL,
  from_node_id TEXT NOT NULL,
  to_node_id TEXT NOT NULL,
  wire_kind TEXT NOT NULL CHECK (wire_kind IN ('context-ref', 'synthesis-source', 'visual-only')),
  enabled INTEGER NOT NULL DEFAULT 1,
  label TEXT,
  sensitivity TEXT NOT NULL DEFAULT 'normal' CHECK (sensitivity IN ('normal', 'local-only')),
  created_at_ms INTEGER NOT NULL,
  UNIQUE(from_node_id, to_node_id, wire_kind)
);

CREATE TABLE IF NOT EXISTS canvas_branch_meta (
  session_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  anchor_node_id TEXT,
  fork_mode TEXT NOT NULL DEFAULT 'readonly-think' CHECK (fork_mode IN ('readonly-think', 'workspace-write')),
  base_snapshot_id TEXT,
  base_workspace_fingerprint TEXT,
  worktree_path TEXT,
  worktree_created_at_ms INTEGER,
  PRIMARY KEY (session_id, branch_id)
);

CREATE TABLE IF NOT EXISTS canvas_views (
  workspace_key TEXT PRIMARY KEY,
  camera_x REAL NOT NULL DEFAULT 0,
  camera_y REAL NOT NULL DEFAULT 0,
  zoom REAL NOT NULL DEFAULT 1,
  focused_branch_key TEXT,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_canvas_nodes_ws ON canvas_nodes(workspace_key);
CREATE INDEX IF NOT EXISTS idx_canvas_wires_to ON canvas_wires(to_node_id, enabled);
`

const ALLOWED_TABLES = new Set([
  'canvas_meta',
  'canvas_nodes',
  'canvas_wires',
  'canvas_branch_meta',
  'canvas_views',
])

function isFiniteOrNull(v: unknown): v is number | null {
  return v === null || (typeof v === 'number' && Number.isFinite(v))
}

function readHeaderMagic(filePath: string): Buffer {
  const fd = openSync(filePath, 'r')
  try {
    const buf = Buffer.alloc(16)
    const read = readSync(fd, buf, 0, 16, 0)
    return buf.subarray(0, read)
  } finally {
    closeSync(fd)
  }
}

function mergeSensitivity(a: CanvasSensitivity, b: CanvasSensitivity): CanvasSensitivity {
  return a === 'local-only' || b === 'local-only' ? 'local-only' : 'normal'
}

interface RawNodeRow {
  node_id: string
  workspace_key: string
  session_id: string | null
  branch_id: string | null
  node_kind: CanvasNodeKind
  x: number | null
  y: number | null
  w: number | null
  h: number | null
  locked: number
  collapsed: number
  color: number
  title: string | null
  body_json: string | null
  sensitivity: CanvasSensitivity
  updated_at_ms: number
}

interface RawWireRow {
  wire_id: string
  workspace_key: string
  from_node_id: string
  to_node_id: string
  wire_kind: CanvasWireKind
  enabled: number
  label: string | null
  sensitivity: CanvasSensitivity
  created_at_ms: number
}

interface RawBranchMetaRow {
  session_id: string
  branch_id: string
  anchor_node_id: string | null
  fork_mode: CanvasForkMode
  base_snapshot_id: string | null
  base_workspace_fingerprint: string | null
  worktree_path: string | null
  worktree_created_at_ms: number | null
}

interface RawViewRow {
  workspace_key: string
  camera_x: number
  camera_y: number
  zoom: number
  focused_branch_key: string | null
  updated_at_ms: number
}

function mapNode(row: RawNodeRow): CanvasNodeRecord {
  return {
    nodeId: row.node_id,
    workspaceKey: row.workspace_key,
    sessionId: row.session_id,
    branchId: row.branch_id,
    nodeKind: row.node_kind,
    x: row.x,
    y: row.y,
    w: row.w,
    h: row.h,
    locked: row.locked !== 0,
    collapsed: row.collapsed !== 0,
    color: row.color,
    title: row.title,
    bodyJson: row.body_json,
    sensitivity: row.sensitivity,
    updatedAtMs: row.updated_at_ms,
  }
}

function mapWire(row: RawWireRow): CanvasWireRecord {
  return {
    wireId: row.wire_id,
    workspaceKey: row.workspace_key,
    fromNodeId: row.from_node_id,
    toNodeId: row.to_node_id,
    wireKind: row.wire_kind,
    enabled: row.enabled !== 0,
    label: row.label,
    sensitivity: row.sensitivity,
    createdAtMs: row.created_at_ms,
  }
}

function mapBranchMeta(row: RawBranchMetaRow, nowMs = Date.now()): CanvasBranchMetaRecord {
  const createdAt = row.worktree_created_at_ms === undefined || row.worktree_created_at_ms === null
    ? null
    : Number(row.worktree_created_at_ms)
  const reclaimSuggested = Boolean(
    row.worktree_path
    && createdAt !== null
    && Number.isFinite(createdAt)
    && nowMs - createdAt >= WORKTREE_RECLAIM_AGE_MS,
  )
  return {
    sessionId: row.session_id,
    branchId: row.branch_id,
    anchorNodeId: row.anchor_node_id,
    forkMode: row.fork_mode,
    baseSnapshotId: row.base_snapshot_id,
    baseWorkspaceFingerprint: row.base_workspace_fingerprint,
    worktreePath: row.worktree_path,
    worktreeCreatedAtMs: createdAt,
    reclaimSuggested,
  }
}

function mapView(row: RawViewRow): CanvasViewRecord {
  return {
    workspaceKey: row.workspace_key,
    cameraX: row.camera_x,
    cameraY: row.camera_y,
    zoom: row.zoom,
    focusedBranchKey: row.focused_branch_key,
    updatedAtMs: row.updated_at_ms,
  }
}

function assertNodeInput(node: CanvasNodePatchInput): void {
  if (!node.nodeId || typeof node.nodeId !== 'string' || node.nodeId.trim() === '' || node.nodeId.length > 256) {
    throw new CanvasLayoutError('bad-request', 'invalid nodeId')
  }
  if (!CANVAS_NODE_KINDS.includes(node.nodeKind)) {
    throw new CanvasLayoutError('bad-request', `invalid nodeKind: ${String(node.nodeKind)}`)
  }
  if (node.nodeKind === 'turn' && node.bodyJson !== undefined && node.bodyJson !== null) {
    throw new CanvasLayoutError('bad-request', 'turn nodes cannot store bodyJson in canvas-layout.sqlite')
  }
  if (node.bodyJson !== undefined && node.bodyJson !== null) {
    if (typeof node.bodyJson !== 'string') {
      throw new CanvasLayoutError('bad-request', 'bodyJson must be a string or null')
    }
    if (Buffer.byteLength(node.bodyJson, 'utf8') > MAX_CANVAS_BODY_BYTES) {
      throw new CanvasLayoutError('bad-request', `bodyJson exceeds ${MAX_CANVAS_BODY_BYTES} bytes`)
    }
  }
  if (node.title !== undefined && node.title !== null) {
    if (typeof node.title !== 'string' || node.title.length > MAX_CANVAS_TITLE_CHARS) {
      throw new CanvasLayoutError('bad-request', `title exceeds ${MAX_CANVAS_TITLE_CHARS} chars`)
    }
  }
  if (node.x !== undefined && !isFiniteOrNull(node.x)) throw new CanvasLayoutError('bad-request', 'x must be finite or null')
  if (node.y !== undefined && !isFiniteOrNull(node.y)) throw new CanvasLayoutError('bad-request', 'y must be finite or null')
  if (node.w !== undefined && !isFiniteOrNull(node.w)) throw new CanvasLayoutError('bad-request', 'w must be finite or null')
  if (node.h !== undefined && !isFiniteOrNull(node.h)) throw new CanvasLayoutError('bad-request', 'h must be finite or null')
  if (node.color !== undefined && (!Number.isInteger(node.color) || node.color < 0 || node.color > 32)) {
    throw new CanvasLayoutError('bad-request', 'color must be an integer 0..32')
  }
  if (node.sensitivity !== undefined && node.sensitivity !== 'normal' && node.sensitivity !== 'local-only') {
    throw new CanvasLayoutError('bad-request', 'invalid sensitivity')
  }
}

function assertWireInput(wire: CanvasWirePatchInput): void {
  if (!wire.wireId || typeof wire.wireId !== 'string' || wire.wireId.trim() === '' || wire.wireId.length > 256) {
    throw new CanvasLayoutError('bad-request', 'invalid wireId')
  }
  if (!wire.fromNodeId || typeof wire.fromNodeId !== 'string' || wire.fromNodeId.trim() === '') {
    throw new CanvasLayoutError('bad-request', 'invalid fromNodeId')
  }
  if (!wire.toNodeId || typeof wire.toNodeId !== 'string' || wire.toNodeId.trim() === '') {
    throw new CanvasLayoutError('bad-request', 'invalid toNodeId')
  }
  if (wire.fromNodeId === wire.toNodeId) {
    throw new CanvasLayoutError('bad-request', 'self-loop wire is not allowed')
  }
  if (!CANVAS_WIRE_KINDS.includes(wire.wireKind)) {
    throw new CanvasLayoutError('bad-request', `invalid wireKind: ${String(wire.wireKind)}`)
  }
  if (wire.label !== undefined && wire.label !== null) {
    if (typeof wire.label !== 'string' || wire.label.length > MAX_CANVAS_LABEL_CHARS) {
      throw new CanvasLayoutError('bad-request', `label exceeds ${MAX_CANVAS_LABEL_CHARS} chars`)
    }
  }
  if (wire.sensitivity !== undefined && wire.sensitivity !== 'normal' && wire.sensitivity !== 'local-only') {
    throw new CanvasLayoutError('bad-request', 'invalid sensitivity')
  }
}

export class CanvasLayoutStore {
  readonly #db: DatabaseSync
  readonly #dbPath: string
  #closed = false

  private constructor(db: DatabaseSync, dbPath: string) {
    this.#db = db
    this.#dbPath = dbPath
  }

  get dbPath(): string {
    return this.#dbPath
  }

  static open(dbPath: string): CanvasLayoutStore {
    mkdirSync(dirname(dbPath), { recursive: true })
    const existed = existsSync(dbPath)
    const nonEmpty = existed && statSync(dbPath).size > 0
    if (nonEmpty) {
      let magic: Buffer
      try {
        magic = readHeaderMagic(dbPath)
      } catch (err) {
        throw new CanvasLayoutCorruptedError(dbPath, err instanceof Error ? err.message : String(err))
      }
      if (magic.length < 16 || !magic.equals(SQLITE_MAGIC)) {
        throw new CanvasLayoutCorruptedError(dbPath, 'invalid SQLite header magic')
      }
    }

    let db: DatabaseSync | undefined
    try {
      db = new DatabaseSync(dbPath)
      db.exec('PRAGMA busy_timeout = 5000;')
      db.exec('PRAGMA foreign_keys = ON;')

      if (nonEmpty) {
        const check = db.prepare('PRAGMA quick_check(1)').get() as Record<string, unknown> | undefined
        const checkVal = check ? Object.values(check)[0] : undefined
        if (checkVal !== 'ok') {
          throw new CanvasLayoutCorruptedError(dbPath, `quick_check failed: ${String(checkVal)}`)
        }
        const tables = (db.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
        ).all() as Array<{ name: string }>).map((r) => r.name)
        if (tables.length > 0) {
          for (const name of tables) {
            if (!ALLOWED_TABLES.has(name)) {
              throw new CanvasLayoutCorruptedError(dbPath, `unexpected table: ${name}`)
            }
          }
          if (!tables.includes('canvas_meta')) {
            throw new CanvasLayoutCorruptedError(dbPath, 'missing canvas_meta table')
          }
          const verRow = db.prepare("SELECT value FROM canvas_meta WHERE key = 'schema_version'").get() as
            | { value: string }
            | undefined
          if (!verRow || verRow.value !== CANVAS_SCHEMA_VERSION) {
            throw new CanvasLayoutCorruptedError(
              dbPath,
              `unsupported schema_version: ${verRow ? verRow.value : 'missing'}`,
            )
          }
        }
      }

      db.exec('PRAGMA journal_mode = WAL;')
      db.exec('PRAGMA synchronous = FULL;')
      db.exec(SCHEMA_SQL)

      // Migration-safe additive column for existing canvas-layout.sqlite files.
      const branchCols = db.prepare('PRAGMA table_info(canvas_branch_meta)').all() as Array<{ name: string }>
      if (!branchCols.some((c) => c.name === 'worktree_created_at_ms')) {
        db.exec('ALTER TABLE canvas_branch_meta ADD COLUMN worktree_created_at_ms INTEGER')
      }

      const nowMs = Date.now()
      db.prepare("INSERT OR IGNORE INTO canvas_meta (key, value) VALUES ('schema_version', ?)").run(CANVAS_SCHEMA_VERSION)
      db.prepare("INSERT OR IGNORE INTO canvas_meta (key, value) VALUES ('updated_at_ms', ?)").run(String(nowMs))

      return new CanvasLayoutStore(db, dbPath)
    } catch (err) {
      if (db !== undefined) {
        try { db.close() } catch { /* ignore */ }
      }
      if (err instanceof CanvasLayoutCorruptedError) throw err
      throw new CanvasLayoutCorruptedError(dbPath, err instanceof Error ? err.message : String(err))
    }
  }

  #wsMetaKey(workspaceKey: string): string {
    return `ws_updated:${workspaceKey}`
  }

  #getWorkspaceUpdatedAt(workspaceKey: string): number {
    const meta = this.#db.prepare('SELECT value FROM canvas_meta WHERE key = ?').get(this.#wsMetaKey(workspaceKey)) as
      | { value: string }
      | undefined
    if (meta) {
      const parsed = Number(meta.value)
      if (Number.isFinite(parsed) && parsed >= 0) return parsed
    }
    const view = this.#db.prepare('SELECT updated_at_ms FROM canvas_views WHERE workspace_key = ?').get(workspaceKey) as
      | { updated_at_ms: number }
      | undefined
    return view?.updated_at_ms ?? 0
  }

  #setWorkspaceUpdatedAt(workspaceKey: string, updatedAtMs: number): void {
    this.#db.prepare('INSERT INTO canvas_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(this.#wsMetaKey(workspaceKey), String(updatedAtMs))
    this.#db.prepare("INSERT INTO canvas_meta (key, value) VALUES ('updated_at_ms', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(String(updatedAtMs))
  }

  getLayout(workspaceKey: string, sessionId?: string): CanvasLayoutSnapshot {
    const nodes = (this.#db.prepare(
      'SELECT * FROM canvas_nodes WHERE workspace_key = ? ORDER BY updated_at_ms ASC, node_id ASC',
    ).all(workspaceKey) as unknown as RawNodeRow[]).map(mapNode)

    const wires = (this.#db.prepare(
      'SELECT * FROM canvas_wires WHERE workspace_key = ? ORDER BY created_at_ms ASC, wire_id ASC',
    ).all(workspaceKey) as unknown as RawWireRow[]).map(mapWire)

    const viewRow = this.#db.prepare(
      'SELECT * FROM canvas_views WHERE workspace_key = ?',
    ).get(workspaceKey) as unknown as RawViewRow | undefined

    let branchMeta: CanvasBranchMetaRecord[] = []
    if (sessionId !== undefined && sessionId.trim() !== '') {
      branchMeta = (this.#db.prepare(
        'SELECT * FROM canvas_branch_meta WHERE session_id = ? ORDER BY branch_id ASC',
      ).all(sessionId.trim()) as unknown as RawBranchMetaRow[]).map(mapBranchMeta)
    } else {
      const sids = [...new Set(nodes.map((n) => n.sessionId).filter((s): s is string => typeof s === 'string' && s !== ''))]
      if (sids.length > 0) {
        const placeholders = sids.map(() => '?').join(', ')
        branchMeta = (this.#db.prepare(
          `SELECT * FROM canvas_branch_meta WHERE session_id IN (${placeholders}) ORDER BY session_id ASC, branch_id ASC`,
        ).all(...sids) as unknown as RawBranchMetaRow[]).map(mapBranchMeta)
      }
    }

    return {
      workspaceKey,
      updatedAtMs: this.#getWorkspaceUpdatedAt(workspaceKey),
      view: viewRow ? mapView(viewRow) : null,
      nodes,
      wires,
      branchMeta,
    }
  }

  patchLayout(input: {
    workspaceKey: string
    expectedUpdatedAtMs?: number
    ops: readonly CanvasLayoutPatchOp[]
    nowMs?: number
  }): { updatedAtMs: number; applied: number } {
    const { workspaceKey, expectedUpdatedAtMs, ops } = input
    if (!workspaceKey || workspaceKey.trim() === '' || workspaceKey.length > 256) {
      throw new CanvasLayoutError('bad-request', 'invalid workspaceKey')
    }
    if (!Array.isArray(ops) || ops.length > MAX_CANVAS_PATCH_OPS) {
      throw new CanvasLayoutError('bad-request', `ops must be an array of at most ${MAX_CANVAS_PATCH_OPS} items`)
    }
    const nowMs = input.nowMs ?? Date.now()

    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const currentUpdatedAt = this.#getWorkspaceUpdatedAt(workspaceKey)
      if (expectedUpdatedAtMs !== undefined && currentUpdatedAt !== expectedUpdatedAtMs) {
        throw new CanvasLayoutError(
          'conflict',
          `canvas layout conflict: expected updatedAtMs=${expectedUpdatedAtMs}, actual=${currentUpdatedAt}`,
        )
      }

      let applied = 0
      const selectNode = this.#db.prepare('SELECT workspace_key, sensitivity, x, y, w, h, locked, collapsed, color, title, body_json, session_id, branch_id FROM canvas_nodes WHERE node_id = ?')
      const upsertNode = this.#db.prepare(`
        INSERT INTO canvas_nodes (
          node_id, workspace_key, session_id, branch_id, node_kind,
          x, y, w, h, locked, collapsed, color, title, body_json, sensitivity, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(node_id) DO UPDATE SET
          workspace_key = excluded.workspace_key,
          session_id = excluded.session_id,
          branch_id = excluded.branch_id,
          node_kind = excluded.node_kind,
          x = excluded.x,
          y = excluded.y,
          w = excluded.w,
          h = excluded.h,
          locked = excluded.locked,
          collapsed = excluded.collapsed,
          color = excluded.color,
          title = excluded.title,
          body_json = excluded.body_json,
          sensitivity = excluded.sensitivity,
          updated_at_ms = excluded.updated_at_ms
      `)
      const lockTouchingWires = this.#db.prepare(
        "UPDATE canvas_wires SET sensitivity = 'local-only' WHERE from_node_id = ? OR to_node_id = ?",
      )
      const selectWire = this.#db.prepare('SELECT sensitivity, created_at_ms, workspace_key FROM canvas_wires WHERE wire_id = ?')
      const selectWireByTuple = this.#db.prepare(
        'SELECT wire_id, sensitivity, created_at_ms FROM canvas_wires WHERE from_node_id = ? AND to_node_id = ? AND wire_kind = ?',
      )
      const upsertWire = this.#db.prepare(`
        INSERT INTO canvas_wires (
          wire_id, workspace_key, from_node_id, to_node_id, wire_kind,
          enabled, label, sensitivity, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(from_node_id, to_node_id, wire_kind) DO UPDATE SET
          workspace_key = excluded.workspace_key,
          enabled = excluded.enabled,
          label = excluded.label,
          sensitivity = excluded.sensitivity
      `)
      const selectNodeSensitivity = this.#db.prepare('SELECT sensitivity FROM canvas_nodes WHERE node_id = ?')

      for (const item of ops) {
        switch (item.op) {
          case 'node.upsert': {
            const n = item.node
            assertNodeInput(n)
            const prev = selectNode.get(n.nodeId) as
              | {
                  workspace_key: string
                  sensitivity: CanvasSensitivity
                  x: number | null
                  y: number | null
                  w: number | null
                  h: number | null
                  locked: number
                  collapsed: number
                  color: number
                  title: string | null
                  body_json: string | null
                  session_id: string | null
                  branch_id: string | null
                }
              | undefined
            if (prev && prev.workspace_key !== workspaceKey) {
              throw new CanvasLayoutError('conflict', `node ${n.nodeId} belongs to another workspace`)
            }
            const nextSensitivity = mergeSensitivity(prev?.sensitivity ?? 'normal', n.sensitivity ?? 'normal')
            upsertNode.run(
              n.nodeId,
              workspaceKey,
              n.sessionId !== undefined ? n.sessionId : (prev?.session_id ?? null),
              n.branchId !== undefined ? n.branchId : (prev?.branch_id ?? null),
              n.nodeKind,
              n.x !== undefined ? n.x : (prev?.x ?? null),
              n.y !== undefined ? n.y : (prev?.y ?? null),
              n.w !== undefined ? n.w : (prev?.w ?? null),
              n.h !== undefined ? n.h : (prev?.h ?? null),
              (n.locked !== undefined ? n.locked : (prev?.locked !== 0 && prev !== undefined)) ? 1 : 0,
              (n.collapsed !== undefined ? n.collapsed : (prev?.collapsed !== 0 && prev !== undefined)) ? 1 : 0,
              n.color !== undefined ? n.color : (prev?.color ?? 0),
              n.title !== undefined ? n.title : (prev?.title ?? null),
              n.nodeKind === 'turn' ? null : (n.bodyJson !== undefined ? n.bodyJson : (prev?.body_json ?? null)),
              nextSensitivity,
              nowMs,
            )
            if (nextSensitivity === 'local-only') {
              lockTouchingWires.run(n.nodeId, n.nodeId)
            }
            applied++
            break
          }
          case 'node.delete': {
            if (!item.nodeId || typeof item.nodeId !== 'string') {
              throw new CanvasLayoutError('bad-request', 'invalid nodeId')
            }
            this.#db.prepare('DELETE FROM canvas_wires WHERE workspace_key = ? AND (from_node_id = ? OR to_node_id = ?)')
              .run(workspaceKey, item.nodeId, item.nodeId)
            this.#db.prepare('DELETE FROM canvas_nodes WHERE workspace_key = ? AND node_id = ?')
              .run(workspaceKey, item.nodeId)
            applied++
            break
          }
          case 'wire.upsert': {
            const w = item.wire
            assertWireInput(w)
            const prevById = selectWire.get(w.wireId) as
              | { sensitivity: CanvasSensitivity; created_at_ms: number; workspace_key: string }
              | undefined
            if (prevById && prevById.workspace_key !== workspaceKey) {
              throw new CanvasLayoutError('conflict', `wire ${w.wireId} belongs to another workspace`)
            }
            const prevByTuple = selectWireByTuple.get(w.fromNodeId, w.toNodeId, w.wireKind) as
              | { wire_id: string; sensitivity: CanvasSensitivity; created_at_ms: number }
              | undefined
            const fromNode = selectNodeSensitivity.get(w.fromNodeId) as { sensitivity: CanvasSensitivity } | undefined
            const toNode = selectNodeSensitivity.get(w.toNodeId) as { sensitivity: CanvasSensitivity } | undefined
            let effectiveSensitivity: CanvasSensitivity = w.sensitivity ?? 'normal'
            effectiveSensitivity = mergeSensitivity(effectiveSensitivity, prevById?.sensitivity ?? 'normal')
            effectiveSensitivity = mergeSensitivity(effectiveSensitivity, prevByTuple?.sensitivity ?? 'normal')
            effectiveSensitivity = mergeSensitivity(effectiveSensitivity, fromNode?.sensitivity ?? 'normal')
            effectiveSensitivity = mergeSensitivity(effectiveSensitivity, toNode?.sensitivity ?? 'normal')
            upsertWire.run(
              w.wireId,
              workspaceKey,
              w.fromNodeId,
              w.toNodeId,
              w.wireKind,
              w.enabled === false ? 0 : 1,
              w.label ?? null,
              effectiveSensitivity,
              prevByTuple?.created_at_ms ?? prevById?.created_at_ms ?? nowMs,
            )
            applied++
            break
          }
          case 'wire.delete': {
            if (!item.wireId || typeof item.wireId !== 'string') {
              throw new CanvasLayoutError('bad-request', 'invalid wireId')
            }
            this.#db.prepare('DELETE FROM canvas_wires WHERE workspace_key = ? AND wire_id = ?')
              .run(workspaceKey, item.wireId)
            applied++
            break
          }
          case 'view.set': {
            const v = item.view
            if (
              !v
              || typeof v.cameraX !== 'number' || !Number.isFinite(v.cameraX)
              || typeof v.cameraY !== 'number' || !Number.isFinite(v.cameraY)
              || typeof v.zoom !== 'number' || !Number.isFinite(v.zoom) || v.zoom <= 0
            ) {
              throw new CanvasLayoutError('bad-request', 'invalid view coordinates or zoom')
            }
            this.#db.prepare(`
              INSERT INTO canvas_views (workspace_key, camera_x, camera_y, zoom, focused_branch_key, updated_at_ms)
              VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT(workspace_key) DO UPDATE SET
                camera_x = excluded.camera_x,
                camera_y = excluded.camera_y,
                zoom = excluded.zoom,
                focused_branch_key = excluded.focused_branch_key,
                updated_at_ms = excluded.updated_at_ms
            `).run(workspaceKey, v.cameraX, v.cameraY, v.zoom, v.focusedBranchKey ?? null, nowMs)
            applied++
            break
          }
          case 'branchMeta.upsert': {
            this.#upsertBranchMetaRaw(item.meta)
            applied++
            break
          }
          default:
            throw new CanvasLayoutError('bad-request', `unknown canvas patch op: ${String((item as { op?: unknown }).op)}`)
        }
      }

      const nextUpdatedAt = nowMs > currentUpdatedAt ? nowMs : currentUpdatedAt + 1
      this.#setWorkspaceUpdatedAt(workspaceKey, nextUpdatedAt)
      this.#db.exec('COMMIT')
      return { updatedAtMs: nextUpdatedAt, applied }
    } catch (err) {
      try { this.#db.exec('ROLLBACK') } catch { /* ignore */ }
      throw err
    }
  }

  resetLayout(workspaceKey: string, scope: CanvasResetScope, nowMs = Date.now()): { updatedAtMs: number; affected: number } {
    if (!workspaceKey || workspaceKey.trim() === '') {
      throw new CanvasLayoutError('bad-request', 'invalid workspaceKey')
    }
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const currentUpdatedAt = this.#getWorkspaceUpdatedAt(workspaceKey)
      let affected = 0
      if (scope === 'positions') {
        const res = this.#db.prepare('UPDATE canvas_nodes SET x = NULL, y = NULL, locked = 0, updated_at_ms = ? WHERE workspace_key = ?')
          .run(nowMs, workspaceKey)
        affected = Number(res.changes)
      } else if (scope === 'view') {
        const res = this.#db.prepare('DELETE FROM canvas_views WHERE workspace_key = ?').run(workspaceKey)
        affected = Number(res.changes)
      } else if (scope === 'all') {
        affected += Number(this.#db.prepare('DELETE FROM canvas_wires WHERE workspace_key = ?').run(workspaceKey).changes)
        affected += Number(this.#db.prepare('DELETE FROM canvas_nodes WHERE workspace_key = ?').run(workspaceKey).changes)
        affected += Number(this.#db.prepare('DELETE FROM canvas_views WHERE workspace_key = ?').run(workspaceKey).changes)
      } else {
        throw new CanvasLayoutError('bad-request', `invalid reset scope: ${String(scope)}`)
      }
      const nextUpdatedAt = nowMs > currentUpdatedAt ? nowMs : currentUpdatedAt + 1
      this.#setWorkspaceUpdatedAt(workspaceKey, nextUpdatedAt)
      this.#db.exec('COMMIT')
      return { updatedAtMs: nextUpdatedAt, affected }
    } catch (err) {
      try { this.#db.exec('ROLLBACK') } catch { /* ignore */ }
      throw err
    }
  }

  #upsertBranchMetaRaw(meta: CanvasBranchMetaRecord): void {
    if (!meta.sessionId || !meta.branchId) {
      throw new CanvasLayoutError('bad-request', 'branchMeta requires sessionId and branchId')
    }
    if (meta.forkMode !== 'readonly-think' && meta.forkMode !== 'workspace-write') {
      throw new CanvasLayoutError('bad-request', `invalid forkMode: ${String(meta.forkMode)}`)
    }
    const prev = this.#db.prepare(
      'SELECT worktree_path, worktree_created_at_ms FROM canvas_branch_meta WHERE session_id = ? AND branch_id = ?',
    ).get(meta.sessionId, meta.branchId) as
      | { worktree_path: string | null; worktree_created_at_ms: number | null }
      | undefined
    const nextWt = meta.worktreePath ?? null
    let nextCreatedAt: number | null = null
    if (nextWt !== null && nextWt !== '') {
      if (meta.worktreeCreatedAtMs !== undefined && meta.worktreeCreatedAtMs !== null) {
        nextCreatedAt = meta.worktreeCreatedAtMs
      } else if (prev && prev.worktree_path === nextWt && prev.worktree_created_at_ms !== null) {
        nextCreatedAt = Number(prev.worktree_created_at_ms)
      } else {
        nextCreatedAt = Date.now()
      }
    }
    this.#db.prepare(`
      INSERT INTO canvas_branch_meta (
        session_id, branch_id, anchor_node_id, fork_mode,
        base_snapshot_id, base_workspace_fingerprint, worktree_path, worktree_created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id, branch_id) DO UPDATE SET
        anchor_node_id = excluded.anchor_node_id,
        fork_mode = excluded.fork_mode,
        base_snapshot_id = excluded.base_snapshot_id,
        base_workspace_fingerprint = excluded.base_workspace_fingerprint,
        worktree_path = excluded.worktree_path,
        worktree_created_at_ms = excluded.worktree_created_at_ms
    `).run(
      meta.sessionId,
      meta.branchId,
      meta.anchorNodeId ?? null,
      meta.forkMode,
      meta.baseSnapshotId ?? null,
      meta.baseWorkspaceFingerprint ?? null,
      nextWt,
      nextCreatedAt,
    )
  }

  upsertBranchMeta(meta: CanvasBranchMetaRecord): void {
    this.#upsertBranchMetaRaw(meta)
  }

  getBranchMeta(sessionId: string, branchId: string, nowMs = Date.now()): CanvasBranchMetaRecord | null {
    const row = this.#db.prepare(
      'SELECT * FROM canvas_branch_meta WHERE session_id = ? AND branch_id = ?',
    ).get(sessionId, branchId) as unknown as RawBranchMetaRow | undefined
    return row ? mapBranchMeta(row, nowMs) : null
  }

  listBranchMeta(sessionId?: string, nowMs = Date.now()): CanvasBranchMetaRecord[] {
    if (sessionId !== undefined && sessionId.trim() !== '') {
      return (this.#db.prepare(
        'SELECT * FROM canvas_branch_meta WHERE session_id = ? ORDER BY branch_id ASC',
      ).all(sessionId.trim()) as unknown as RawBranchMetaRow[]).map((r) => mapBranchMeta(r, nowMs))
    }
    return (this.#db.prepare(
      'SELECT * FROM canvas_branch_meta ORDER BY session_id ASC, branch_id ASC',
    ).all() as unknown as RawBranchMetaRow[]).map((r) => mapBranchMeta(r, nowMs))
  }

  listActiveWorktrees(workspacePrefix?: string, nowMs = Date.now()): CanvasBranchMetaRecord[] {
    const rows = (this.#db.prepare(
      "SELECT * FROM canvas_branch_meta WHERE worktree_path IS NOT NULL AND worktree_path != '' ORDER BY worktree_created_at_ms ASC, session_id ASC, branch_id ASC",
    ).all() as unknown as RawBranchMetaRow[]).map((r) => mapBranchMeta(r, nowMs))
    if (!workspacePrefix || workspacePrefix.trim() === '') return rows
    const norm = (p: string) => {
      const s = p.replace(/\\/g, '/').replace(/\/+$/, '')
      return process.platform === 'win32' ? s.toLowerCase() : s
    }
    const prefix = norm(workspacePrefix)
    return rows.filter((r) => {
      if (!r.worktreePath) return false
      const wp = norm(r.worktreePath)
      return wp === prefix || wp.startsWith(`${prefix}/`)
    })
  }

  listDraftNodeIds(sessionId: string, branchId: string): string[] {
    const rows = this.#db.prepare(
      "SELECT node_id, body_json FROM canvas_nodes WHERE node_kind = 'draft' AND session_id = ? AND (branch_id = ? OR branch_id IS NULL) ORDER BY node_id ASC",
    ).all(sessionId, branchId) as Array<{ node_id: string; body_json: string | null }>
    const out: string[] = []
    for (const r of rows) {
      if (r.body_json !== null && r.body_json.trim() !== '') {
        try {
          const parsed = JSON.parse(r.body_json) as Record<string, unknown>
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const st = parsed.status
            if (st === 'dismissed' || st === 'expanded') continue
          }
        } catch { /* legacy non-JSON draft node remains active for Stage 2 compatibility */ }
      }
      out.push(r.node_id)
    }
    return out
  }

  recordTurnFingerprint(sessionId: string, branchId: string, seq: number, fingerprint: string): void {
    const sid = sessionId.trim()
    const bid = branchId.trim()
    const hash = fingerprint.trim()
    if (sid === '' || bid === '' || hash === '' || !Number.isFinite(seq)) return
    const key = `turn_fp:${sid}`
    const existing = this.#db.prepare('SELECT value FROM canvas_meta WHERE key = ?').get(key) as { value?: string } | undefined
    let entries: Array<{ branchId: string; seq: number; hash: string }> = []
    if (existing?.value) {
      try {
        const parsed = JSON.parse(existing.value) as { entries?: unknown }
        if (Array.isArray(parsed.entries)) {
          entries = parsed.entries.filter(
            (e): e is { branchId: string; seq: number; hash: string } =>
              e !== null && typeof e === 'object'
              && typeof (e as Record<string, unknown>).branchId === 'string'
              && typeof (e as Record<string, unknown>).seq === 'number'
              && typeof (e as Record<string, unknown>).hash === 'string',
          )
        }
      } catch {
        entries = []
      }
    }
    const idx = entries.findIndex((e) => e.branchId === bid && e.seq === seq)
    if (idx >= 0) entries[idx] = { branchId: bid, seq, hash }
    else entries.push({ branchId: bid, seq, hash })
    if (entries.length > 200) entries = entries.slice(-200)
    this.#db.prepare('INSERT OR REPLACE INTO canvas_meta(key, value) VALUES (?, ?)').run(key, JSON.stringify({ entries }))
  }

  getTurnFingerprint(sessionId: string, branchId: string, atSeq: number): string | null {
    const sid = sessionId.trim()
    const bid = branchId.trim()
    if (sid === '' || bid === '' || !Number.isFinite(atSeq)) return null
    const row = this.#db.prepare('SELECT value FROM canvas_meta WHERE key = ?').get(`turn_fp:${sid}`) as { value?: string } | undefined
    if (!row?.value) return null
    try {
      const parsed = JSON.parse(row.value) as { entries?: unknown }
      if (!Array.isArray(parsed.entries)) return null
      let bestSeq = -Infinity
      let bestHash: string | null = null
      for (const e of parsed.entries) {
        if (!e || typeof e !== 'object') continue
        const rec = e as { branchId?: unknown; seq?: unknown; hash?: unknown }
        if (rec.branchId !== bid || typeof rec.seq !== 'number' || typeof rec.hash !== 'string') continue
        if (rec.seq <= atSeq && rec.seq >= bestSeq) {
          bestSeq = rec.seq
          bestHash = rec.hash
        }
      }
      return bestHash
    } catch {
      return null
    }
  }

  listActiveContextWires(toNodeIds: readonly string[], workspaceKey?: string): ActiveContextWire[] {
    const uniqueTargets = [...new Set(toNodeIds.filter((id) => typeof id === 'string' && id !== ''))]
    if (uniqueTargets.length === 0) return []
    const placeholders = uniqueTargets.map(() => '?').join(', ')
    const wsClause = workspaceKey !== undefined ? ' AND w.workspace_key = ?' : ''
    const params: string[] = [...uniqueTargets]
    if (workspaceKey !== undefined) params.push(workspaceKey)

    const rows = this.#db.prepare(`
      SELECT
        w.wire_id AS w_wire_id,
        w.workspace_key AS w_workspace_key,
        w.from_node_id AS w_from_node_id,
        w.to_node_id AS w_to_node_id,
        w.wire_kind AS w_wire_kind,
        w.enabled AS w_enabled,
        w.label AS w_label,
        w.sensitivity AS w_sensitivity,
        w.created_at_ms AS w_created_at_ms,
        n.node_id AS n_node_id,
        n.workspace_key AS n_workspace_key,
        n.session_id AS n_session_id,
        n.branch_id AS n_branch_id,
        n.node_kind AS n_node_kind,
        n.x AS n_x,
        n.y AS n_y,
        n.w AS n_w,
        n.h AS n_h,
        n.locked AS n_locked,
        n.collapsed AS n_collapsed,
        n.color AS n_color,
        n.title AS n_title,
        n.body_json AS n_body_json,
        n.sensitivity AS n_sensitivity,
        n.updated_at_ms AS n_updated_at_ms
      FROM canvas_wires w
      LEFT JOIN canvas_nodes n ON n.node_id = w.from_node_id
      WHERE w.wire_kind = 'context-ref'
        AND w.enabled = 1
        AND w.to_node_id IN (${placeholders})${wsClause}
      ORDER BY w.created_at_ms ASC, w.wire_id ASC
    `).all(...params) as Array<Record<string, unknown>>

    return rows.map((r) => {
      const wire: CanvasWireRecord = {
        wireId: String(r.w_wire_id),
        workspaceKey: String(r.w_workspace_key),
        fromNodeId: String(r.w_from_node_id),
        toNodeId: String(r.w_to_node_id),
        wireKind: r.w_wire_kind as CanvasWireKind,
        enabled: Number(r.w_enabled) !== 0,
        label: r.w_label === null ? null : String(r.w_label),
        sensitivity: r.w_sensitivity as CanvasSensitivity,
        createdAtMs: Number(r.w_created_at_ms),
      }
      const sourceNode: CanvasNodeRecord | null = r.n_node_id === null
        ? null
        : {
            nodeId: String(r.n_node_id),
            workspaceKey: String(r.n_workspace_key),
            sessionId: r.n_session_id === null ? null : String(r.n_session_id),
            branchId: r.n_branch_id === null ? null : String(r.n_branch_id),
            nodeKind: r.n_node_kind as CanvasNodeKind,
            x: r.n_x === null ? null : Number(r.n_x),
            y: r.n_y === null ? null : Number(r.n_y),
            w: r.n_w === null ? null : Number(r.n_w),
            h: r.n_h === null ? null : Number(r.n_h),
            locked: Number(r.n_locked) !== 0,
            collapsed: Number(r.n_collapsed) !== 0,
            color: Number(r.n_color),
            title: r.n_title === null ? null : String(r.n_title),
            bodyJson: r.n_body_json === null ? null : String(r.n_body_json),
            sensitivity: r.n_sensitivity as CanvasSensitivity,
            updatedAtMs: Number(r.n_updated_at_ms),
          }
      return { wire, sourceNode }
    })
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#db.close()
  }
}
