/**
 * SQLite schema DDL, raw-row mappers, and pure input validators for `CanvasLayoutStore`.
 */
import { closeSync, openSync, readSync } from 'node:fs'
import {
  CANVAS_NODE_KINDS,
  CANVAS_WIRE_KINDS,
  CanvasLayoutError,
  MAX_CANVAS_BODY_BYTES,
  MAX_CANVAS_LABEL_CHARS,
  MAX_CANVAS_TITLE_CHARS,
  WORKTREE_RECLAIM_AGE_MS,
  type CanvasBranchMetaRecord,
  type CanvasForkMode,
  type CanvasNodeKind,
  type CanvasNodePatchInput,
  type CanvasNodeRecord,
  type CanvasSensitivity,
  type CanvasViewRecord,
  type CanvasWireKind,
  type CanvasWirePatchInput,
  type CanvasWireRecord,
} from './layout-types.ts'

export const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii')

export const SCHEMA_SQL = `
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

export const ALLOWED_TABLES = new Set([
  'canvas_meta',
  'canvas_nodes',
  'canvas_wires',
  'canvas_branch_meta',
  'canvas_views',
])

export function isFiniteOrNull(v: unknown): v is number | null {
  return v === null || (typeof v === 'number' && Number.isFinite(v))
}

export function readHeaderMagic(filePath: string): Buffer {
  const fd = openSync(filePath, 'r')
  try {
    const buf = Buffer.alloc(16)
    const read = readSync(fd, buf, 0, 16, 0)
    return buf.subarray(0, read)
  } finally {
    closeSync(fd)
  }
}

export function mergeSensitivity(a: CanvasSensitivity, b: CanvasSensitivity): CanvasSensitivity {
  return a === 'local-only' || b === 'local-only' ? 'local-only' : 'normal'
}

export interface RawNodeRow {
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

export interface RawWireRow {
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

export interface RawBranchMetaRow {
  session_id: string
  branch_id: string
  anchor_node_id: string | null
  fork_mode: CanvasForkMode
  base_snapshot_id: string | null
  base_workspace_fingerprint: string | null
  worktree_path: string | null
  worktree_created_at_ms: number | null
}

export interface RawViewRow {
  workspace_key: string
  camera_x: number
  camera_y: number
  zoom: number
  focused_branch_key: string | null
  updated_at_ms: number
}

export function mapNode(row: RawNodeRow): CanvasNodeRecord {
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

export function mapWire(row: RawWireRow): CanvasWireRecord {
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

export function mapBranchMeta(row: RawBranchMetaRow, nowMs = Date.now()): CanvasBranchMetaRecord {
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

export function mapView(row: RawViewRow): CanvasViewRecord {
  return {
    workspaceKey: row.workspace_key,
    cameraX: row.camera_x,
    cameraY: row.camera_y,
    zoom: row.zoom,
    focusedBranchKey: row.focused_branch_key,
    updatedAtMs: row.updated_at_ms,
  }
}

export function assertNodeInput(node: CanvasNodePatchInput): void {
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

export function assertWireInput(wire: CanvasWirePatchInput): void {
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
