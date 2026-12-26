/**
 * Shared constants, error classes, and public record/patch types for Spatial Canvas
 * (`<dataRoot>/canvas-layout.sqlite`).
 *
 * Leaf module: zero internal dependencies so `layout-codec.ts` and `layout-store.ts`
 * form a strict acyclic DAG (AB6).
 */

export const CANVAS_LAYOUT_DB_FILE = 'canvas-layout.sqlite'
export const CANVAS_SCHEMA_VERSION = '1'
export const MAX_CANVAS_BODY_BYTES = 32 * 1024
export const MAX_CANVAS_TITLE_CHARS = 200
export const MAX_CANVAS_LABEL_CHARS = 120
export const MAX_CANVAS_PATCH_OPS = 200
export const WORKTREE_RECLAIM_AGE_MS = 7 * 24 * 60 * 60 * 1000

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
