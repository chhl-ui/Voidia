/**
 * Pure spatial layout, visibility filtering, viewport culling, chunked mount planning,
 * and Active Context Halo computation (zero DOM dependency).
 */
import { RegionIndex, type Rect } from './canvasCache.ts'
import {
  parseDraftNodeBody,
  projectPriestessMarginNotes,
  type DraftNodeMeta,
  type PriestessMarginNoteView,
} from './semanticZoom.ts'

export const SWIMLANE_X_GAP = 356
export const TURN_Y_GAP = 200
export const DEFAULT_CARD_W = 300
export const DEFAULT_CARD_H = 190
export const OVERVIEW_ZOOM_THRESHOLD = 0.55
export const MAX_DETAIL_DOM_NODES = 80
export const MAX_OVERVIEW_DOM_NODES = 320
export const MOUNT_BUDGET_MS = 6

// The last scale with full card content should be reachable from any auto-fit.
export function canvasZoomStep(zoom: number, direction: -1 | 1) {
  const next = Math.max(.18, Math.min(2.5, zoom * (direction < 0 ? .85 : 1.15)))
  const boundary = OVERVIEW_ZOOM_THRESHOLD
  return (zoom - boundary) * (next - boundary) < 0 ? boundary : next
}

export function canvasZoomPercent(zoom: number) {
  const percent = Math.round(zoom * 100)
  return zoom < OVERVIEW_ZOOM_THRESHOLD
    ? Math.min(percent, Math.round(OVERVIEW_ZOOM_THRESHOLD * 100) - 1)
    : percent
}

export interface GraphBranch {
  branchId: string
  sourceBranchId: string | null
  parentSeq: number | null
  parentNodeId?: string | null
  forkMode?: 'readonly-think' | 'workspace-write'
  baseSnapshotId?: string | null
  baseWorkspaceFingerprint?: string | null
  worktreePath?: string | null
  worktreeCreatedAtMs?: number | null
  worktreeReclaimSuggested?: boolean
  latestTurnSeq?: number
}

export interface LineageNodeImpactLike {
  nodeId: string
  freshness: 'fresh' | 'stale' | 'unverified'
  stale: boolean
  direct: boolean
  rootCauses: Array<{ kind: string; path?: string; nodeId?: string; detail?: string }>
  artifactPath?: string | null
  recordedSha256?: string | null
  currentSha256?: string | null
  canRecompute?: boolean
  taskId?: string | null
}

export function extractTombstoneLines(tb: any): string[] {
  if (typeof tb?.summary === 'string' && tb.summary.trim() !== '') {
    return tb.summary.split(/\r?\n/).map((s: string) => s.trim()).filter(Boolean).slice(0, 5)
  }
  if (Array.isArray(tb?.summaryLines)) {
    return tb.summaryLines.map((s: unknown) => String(s).trim()).filter(Boolean).slice(0, 5)
  }
  if (typeof tb?.reason === 'string' && tb.reason.trim() !== '') {
    return tb.reason.split(/\r?\n/).map((s: string) => s.trim()).filter(Boolean).slice(0, 5)
  }
  return []
}

export interface ExplorationNodeMeta {
  kind: 'branch' | 'tombstone' | 'team' | 'blackboard'
  runId?: string
  teamId?: string
  branchId?: string
  status?: string
  angle?: string
  summary?: string
  summaryLines?: string[]
  falsificationCriterion?: string
  sourceTrust?: string
  artifacts?: Array<{ path: string; relPath?: string; label?: string }>
  members?: any[]
  boardEntries?: Array<{ entryId?: string; seq?: number; kind?: string; title?: string; content?: string; branchId?: string; sourceTrust?: string }>
}

export interface GlobalLayoutExtras {
  compact?: boolean
  runs?: any[]
  teams?: any[]
  lineageByNodeId?: Record<string, LineageNodeImpactLike>
  proactive?: any
  showPriestessNotes?: boolean
}

export interface GraphNode {
  nodeId: string
  branchId: string
  turnId?: string
  turnIndex?: number
  userSeq: number
  answerSeq?: number | null
  synthesisMeta?: { sourceBranch: string; sourceSeqs: number[]; evidenceRefs?: string[] }
  kind?: string
  status?: string
  userPreview?: string
  answerPreview?: string
  userTruncated?: boolean
  answerTruncated?: boolean
  toolCount?: number
  toolFailedCount?: number
  snapshotId?: string | null
  taintFlags?: string[]
  sensitivity?: 'normal' | 'local-only'
  createdAtMs?: number
}

export interface GraphEdge {
  fromNodeId: string
  toNodeId: string
  kind: 'trunk' | 'fork' | 'synthesis' | 'exploration' | 'draft'
}

export interface SessionGraphLike {
  sessionId?: string
  branches?: GraphBranch[]
  nodes?: GraphNode[]
  edges?: GraphEdge[]
  cursorSeq?: number
}

export interface PersistedCanvasNode {
  nodeId: string
  sessionId?: string | null
  branchId?: string | null
  nodeKind: string
  x: number | null
  y: number | null
  w: number | null
  h: number | null
  locked: boolean
  collapsed: boolean
  color?: number
  title?: string | null
  bodyJson?: string | null
  sensitivity?: 'normal' | 'local-only'
}

export interface PersistedCanvasWire {
  wireId: string
  fromNodeId: string
  toNodeId: string
  wireKind: 'context-ref' | 'synthesis-source' | 'visual-only'
  enabled: boolean
  label?: string | null
  sensitivity?: 'normal' | 'local-only'
}

export interface LayoutNode {
  nodeId: string
  nodeKind: string
  branchId: string | null
  x: number
  y: number
  w: number
  h: number
  locked: boolean
  collapsed: boolean
  color: number
  title: string | null
  bodyJson: string | null
  sensitivity: 'normal' | 'local-only'
  graphNode?: GraphNode
  lineage?: LineageNodeImpactLike
  explorationMeta?: ExplorationNodeMeta
  draftMeta?: DraftNodeMeta
  priestessMeta?: PriestessMarginNoteView
}

export interface GlobalLayoutResult {
  nodes: LayoutNode[]
  byId: Map<string, LayoutNode>
  edges: GraphEdge[]
  branchLane: Map<string, number>
  regionIndex: RegionIndex
}

/** Shared ordering for the stage, navigation strip, and side-by-side tracks. */
export function branchLanes(branches:readonly GraphBranch[]) {
  const byId = new Set(branches.map(b=>b.branchId))
  const children = new Map<string,GraphBranch[]>()
  for (const b of branches) {
    if (!b.sourceBranchId) continue
    const group = children.get(b.sourceBranchId) ?? []
    group.push(b)
    children.set(b.sourceBranchId,group)
  }
  for (const group of children.values()) {
    group.sort((a,b)=>(a.parentSeq ?? 0)-(b.parentSeq ?? 0) || a.branchId.localeCompare(b.branchId))
  }
  const lanes = new Map<string,number>()
  const visit = (start:string) => {
    const stack = [start]
    while (stack.length) {
      const id = stack.pop()!
      if (lanes.has(id)) continue
      lanes.set(id,lanes.size)
      const next = children.get(id) ?? []
      for (let i=next.length-1; i>=0; i--) stack.push(next[i].branchId)
    }
  }
  if (byId.has('main')) visit('main')
  for (const b of branches) if (!b.sourceBranchId || !byId.has(b.sourceBranchId)) visit(b.branchId)
  for (const b of branches) visit(b.branchId)
  return lanes
}

export function computeGlobalLayout(
  graph: SessionGraphLike | null | undefined,
  persistedNodes: readonly PersistedCanvasNode[] = [],
  extras?: GlobalLayoutExtras,
): GlobalLayoutResult {
  const persistedById = new Map<string, PersistedCanvasNode>()
  for (const p of persistedNodes) persistedById.set(p.nodeId, p)

  const branches = Array.isArray(graph?.branches) ? graph!.branches! : []
  const gNodes = Array.isArray(graph?.nodes) ? graph!.nodes! : []
  const edges = Array.isArray(graph?.edges) ? graph!.edges! : []
  const byBranch = new Set(gNodes.map(n => n.branchId))
  const incoming = new Map<string, string[]>()
  for (const edge of edges) {
    if (edge.kind !== 'fork' && edge.kind !== 'synthesis') continue
    const ids = incoming.get(edge.toNodeId) ?? []
    ids.push(edge.fromNodeId)
    incoming.set(edge.toNodeId, ids)
  }

  const branchLane = branchLanes(branches)
  let nextLane = branchLane.size

  const regionIndex = new RegionIndex()
  const out: LayoutNode[] = []
  const byId = new Map<string, LayoutNode>()

  const placeWithoutOverlap = (desiredX: number, desiredY: number, w: number, h: number): { x: number; y: number } => {
    let y = desiredY
    for (;;) {
      const hits = regionIndex.findOverlaps({ x: desiredX, y, w, h })
      if (!hits.length) break
      for (const id of hits) {
        const obstacle = regionIndex.get(id)!
        y = Math.max(y, obstacle.y + obstacle.h + 24)
      }
    }
    return { x: desiredX, y }
  }

  // Pass 1: place manually locked nodes first so auto-layout avoids them
  const placedIds = new Set<string>()
  for (const gn of gNodes) {
    const p = persistedById.get(gn.nodeId)
    if (p && p.locked && p.x !== null && p.y !== null) {
      const w = p.w ?? DEFAULT_CARD_W
      const h = p.h ?? 152
      const ln: LayoutNode = {
        nodeId: gn.nodeId,
        nodeKind: p.nodeKind || 'turn',
        branchId: gn.branchId,
        x: p.x,
        y: p.y,
        w,
        h,
        locked: true,
        collapsed: p.collapsed,
        color: p.color ?? 0,
        title: p.title ?? null,
        bodyJson: null,
        sensitivity: p.sensitivity === 'local-only' || gn.sensitivity === 'local-only' ? 'local-only' : 'normal',
        graphNode: gn,
      }
      out.push(ln)
      byId.set(ln.nodeId, ln)
      regionIndex.set(ln.nodeId, ln)
      placedIds.add(ln.nodeId)
    }
  }
  for (const p of persistedNodes) {
    if (placedIds.has(p.nodeId)) continue
    if (p.nodeKind !== 'turn' && p.x !== null && p.y !== null) {
      const w = p.w ?? DEFAULT_CARD_W
      const h = p.h ?? DEFAULT_CARD_H
      const ln: LayoutNode = {
        nodeId: p.nodeId,
        nodeKind: p.nodeKind,
        branchId: p.branchId ?? null,
        x: p.x,
        y: p.y,
        w,
        h,
        locked: p.locked,
        collapsed: p.collapsed,
        color: p.color ?? 0,
        title: p.title ?? null,
        bodyJson: p.bodyJson ?? null,
        sensitivity: p.sensitivity ?? 'normal',
      }
      out.push(ln)
      byId.set(ln.nodeId, ln)
      regionIndex.set(ln.nodeId, ln)
      placedIds.add(ln.nodeId)
    }
  }

  // Pass 2: assign deterministic DFS swimlane coordinates to unlocked turn nodes
  // A fork and the parent continuation share a row. Synthesis waits for the
  // last contributing answer, even if the trunk has fewer turns.
  const turnHeight = extras?.compact ? 86 : 152
  const gap = extras?.compact ? 36 : TURN_Y_GAP - turnHeight
  const laneBottom = new Map<string, number>()
  const after = (n: LayoutNode) => n.y + n.h + gap
  const sortedTurns = [...gNodes].sort((a, b) => a.userSeq - b.userSeq || a.nodeId.localeCompare(b.nodeId))
  for (const gn of sortedTurns) {
    if (placedIds.has(gn.nodeId)) {
      laneBottom.set(gn.branchId, Math.max(laneBottom.get(gn.branchId) ?? 0, after(byId.get(gn.nodeId)!)))
      continue
    }
    const p = persistedById.get(gn.nodeId)
    const lane = branchLane.get(gn.branchId) ?? (() => {
      const assigned = nextLane++
      branchLane.set(gn.branchId, assigned)
      return assigned
    })()
    const w = p?.w ?? DEFAULT_CARD_W
    const h = extras?.compact ? turnHeight : p?.h ?? turnHeight
    let baseY = laneBottom.get(gn.branchId) ?? 0
    for (const id of incoming.get(gn.nodeId) ?? []) {
      const parent = byId.get(id)
      if (parent) baseY = Math.max(baseY, after(parent))
    }
    const pos = placeWithoutOverlap(lane * SWIMLANE_X_GAP, baseY, w, h)
    laneBottom.set(gn.branchId, pos.y + h + gap)
    const ln: LayoutNode = {
      nodeId: gn.nodeId,
      nodeKind: 'turn',
      branchId: gn.branchId,
      x: pos.x,
      y: pos.y,
      w,
      h,
      locked: false,
      collapsed: p?.collapsed ?? false,
      color: p?.color ?? 0,
      title: p?.title ?? null,
      bodyJson: null,
      sensitivity: p?.sensitivity === 'local-only' || gn.sensitivity === 'local-only' ? 'local-only' : 'normal',
      graphNode: gn,
    }
    out.push(ln)
    byId.set(ln.nodeId, ln)
    regionIndex.set(ln.nodeId, ln)
    placedIds.add(ln.nodeId)
  }

  // A newly created branch exists before its first turn. Its start is a
  // view-only navigation target, never a persisted node or message selector.
  const outEdges: GraphEdge[] = [...edges]
  for (const b of branches) {
    if (!b.sourceBranchId || byBranch.has(b.branchId)) continue
    const parentId = b.parentNodeId ?? (b.parentSeq != null
      ? gNodes.find(n => n.branchId === b.sourceBranchId && n.answerSeq === b.parentSeq)?.nodeId : null)
    const parent = parentId ? byId.get(parentId) : undefined
    const nodeId = `start:${graph?.sessionId ?? ''}:${b.branchId}`
    const w = DEFAULT_CARD_W, h = 86
    const pos = placeWithoutOverlap(branchLane.get(b.branchId)! * SWIMLANE_X_GAP, parent ? after(parent) : 0, w, h)
    const entry: LayoutNode = {
      nodeId, nodeKind:'branch_start', branchId:b.branchId, ...pos, w, h,
      title:b.branchId, locked:false, collapsed:false, color:0, bodyJson:null, sensitivity:'normal',
    }
    out.push(entry)
    byId.set(nodeId, entry)
    regionIndex.set(nodeId, entry)
    placedIds.add(nodeId)
    if (parent) outEdges.push({kind:'fork', fromNodeId:parent.nodeId, toNodeId:nodeId})
  }

  // Pass 3: unlocked non-turn persisted nodes without saved coords get deterministic placement
  let noteIdx = 0
  let draftIdxByAnchor = new Map<string, number>()
  for (const p of persistedNodes) {
    if (placedIds.has(p.nodeId)) continue
    if (p.nodeKind === 'turn') continue
    if (p.nodeKind === 'priestess_note') continue
    const w = p.w ?? DEFAULT_CARD_W
    const h = p.h ?? (p.nodeKind === 'draft' ? 168 : DEFAULT_CARD_H)
    let pos: { x: number; y: number }
    const draftMeta = p.nodeKind === 'draft' ? parseDraftNodeBody(p.bodyJson) ?? undefined : undefined
    if (draftMeta) {
      const anchorNode = draftMeta.sourceTurnNodeId ? byId.get(draftMeta.sourceTurnNodeId) : undefined
      const anchorKey = anchorNode?.nodeId ?? 'root'
      const col = draftIdxByAnchor.get(anchorKey) ?? draftMeta.order
      draftIdxByAnchor.set(anchorKey, col + 1)
      const baseX = anchorNode ? anchorNode.x + (col - 1) * (w + 24) : col * (w + 24)
      const baseY = anchorNode ? anchorNode.y + anchorNode.h + 64 : 120
      pos = placeWithoutOverlap(baseX, baseY, w, h)
    } else {
      pos = placeWithoutOverlap(-SWIMLANE_X_GAP, noteIdx * (DEFAULT_CARD_H + 40), w, h)
      noteIdx++
    }
    const ln: LayoutNode = {
      nodeId: p.nodeId,
      nodeKind: p.nodeKind,
      branchId: p.branchId ?? null,
      x: pos.x,
      y: pos.y,
      w,
      h,
      locked: p.locked,
      collapsed: p.collapsed,
      color: p.color ?? 0,
      title: p.title ?? null,
      bodyJson: p.bodyJson ?? null,
      sensitivity: p.sensitivity ?? 'normal',
      ...(draftMeta ? { draftMeta } : {}),
    }
    out.push(ln)
    byId.set(ln.nodeId, ln)
    regionIndex.set(ln.nodeId, ln)
    placedIds.add(ln.nodeId)
  }

  // Attach draftMeta to pre-placed (locked) draft nodes as well
  for (const ln of out) {
    if (ln.nodeKind === 'draft' && !ln.draftMeta) {
      const dm = parseDraftNodeBody(ln.bodyJson)
      if (dm) ln.draftMeta = dm
    }
  }

  // Pass 4: live exploration branches, <=5-line tombstones, shared blackboards, and team runs (anchored from initiating turn)
  const expX = Math.max(1, nextLane) * SWIMLANE_X_GAP
  let expRow = 0
  const resolveRunAnchor = (run: any): LayoutNode | null => {
    if (sortedTurns.length === 0) return null
    const mainTurns = sortedTurns.filter((t) => t.branchId === 'main')
    const candidates = mainTurns.length > 0 ? mainTurns : sortedTurns
    const runCreated = typeof run?.createdAtMs === 'number' ? run.createdAtMs : null
    if (runCreated !== null) {
      const prior = candidates.filter((t) => typeof t.createdAtMs === 'number' && t.createdAtMs <= runCreated)
      if (prior.length > 0) return byId.get(prior[prior.length - 1].nodeId) ?? null
    }
    return byId.get(candidates[candidates.length - 1].nodeId) ?? null
  }
  const latestAnchor = sortedTurns.length > 0 ? byId.get(sortedTurns[sortedTurns.length - 1].nodeId) ?? null : null
  const runs = Array.isArray(extras?.runs) ? extras!.runs! : []
  for (const item of runs) {
    const runId = String(item?.run?.runId ?? '')
    if (!runId) continue
    const anchor = resolveRunAnchor(item?.run)
    const runStartY = anchor ? Math.max(anchor.y, expRow * (168 + 20)) : expRow * (168 + 20)
    let runOffset = 0
    const branchesList: any[] = Array.isArray(item?.branches) ? item.branches : []
    const artifactManifest: any[] = Array.isArray(item?.integration?.artifactManifest) ? item.integration.artifactManifest : []
    for (const b of branchesList) {
      const bid = String(b?.branchId ?? '')
      if (!bid) continue
      const nodeId = `exp:${runId}:${bid}`
      if (placedIds.has(nodeId)) continue
      const p = persistedById.get(nodeId)
      const w = p?.w ?? DEFAULT_CARD_W
      const h = p?.h ?? 150
      const pos = p && p.x !== null && p.y !== null
        ? { x: p.x, y: p.y }
        : placeWithoutOverlap(expX, runStartY + runOffset * (168 + 20), w, h)
      runOffset++
      expRow++
      const artifacts = artifactManifest
        .filter((a) => !a.branchId || a.branchId === bid)
        .map((a) => ({ path: String(a.path ?? a.sourcePath ?? ''), relPath: a.relPath ? String(a.relPath) : undefined, label: a.label ? String(a.label) : undefined }))
        .filter((a) => a.path !== '')
      const ln: LayoutNode = {
        nodeId,
        nodeKind: 'exploration_ref',
        branchId: null,
        x: pos.x,
        y: pos.y,
        w,
        h,
        locked: p?.locked ?? false,
        collapsed: p?.collapsed ?? false,
        color: p?.color ?? 0,
        title: `探索 · ${bid}`,
        bodyJson: null,
        sensitivity: p?.sensitivity ?? 'normal',
        explorationMeta: {
          kind: 'branch',
          runId,
          branchId: bid,
          status: String(b?.status ?? ''),
          angle: String(b?.angle ?? ''),
          summary: typeof b?.summary === 'string' ? b.summary : undefined,
          falsificationCriterion: typeof b?.falsificationCriterion === 'string' ? b.falsificationCriterion : undefined,
          artifacts,
        },
      }
      out.push(ln)
      byId.set(ln.nodeId, ln)
      regionIndex.set(ln.nodeId, ln)
      placedIds.add(ln.nodeId)
      if (anchor) outEdges.push({ fromNodeId: anchor.nodeId, toNodeId: nodeId, kind: 'exploration' })
    }

    const tombstones: any[] = Array.isArray(item?.tombstones) ? item.tombstones : []
    for (const tb of tombstones) {
      const tid = String(tb?.tombstoneId ?? tb?.branchId ?? '')
      if (!tid) continue
      const nodeId = `tomb:${runId}:${tid}`
      if (placedIds.has(nodeId)) continue
      const p = persistedById.get(nodeId)
      const w = p?.w ?? DEFAULT_CARD_W
      const h = p?.h ?? 138
      const pos = p && p.x !== null && p.y !== null
        ? { x: p.x, y: p.y }
        : placeWithoutOverlap(expX + SWIMLANE_X_GAP * 0.12, runStartY + runOffset * (156 + 18), w, h)
      runOffset++
      expRow++
      const lines = extractTombstoneLines(tb)
      const ln: LayoutNode = {
        nodeId,
        nodeKind: 'exploration_ref',
        branchId: null,
        x: pos.x,
        y: pos.y,
        w,
        h,
        locked: p?.locked ?? false,
        collapsed: p?.collapsed ?? false,
        color: p?.color ?? 0,
        title: `墓碑 · ${String(tb?.branchId ?? tid)}`,
        bodyJson: null,
        sensitivity: p?.sensitivity ?? 'normal',
        explorationMeta: {
          kind: 'tombstone',
          runId,
          branchId: String(tb?.branchId ?? tid),
          status: String(tb?.outcome ?? 'failed'),
          summaryLines: lines,
          falsificationCriterion: typeof tb?.falsificationCriterion === 'string' ? tb.falsificationCriterion : undefined,
          sourceTrust: typeof tb?.sourceTrust === 'string' ? tb.sourceTrust : undefined,
        },
      }
      out.push(ln)
      byId.set(ln.nodeId, ln)
      regionIndex.set(ln.nodeId, ln)
      placedIds.add(ln.nodeId)
      if (anchor) outEdges.push({ fromNodeId: anchor.nodeId, toNodeId: nodeId, kind: 'exploration' })
    }

    const boardEntries: any[] = Array.isArray(item?.boardEntries) ? item.boardEntries : []
    if (boardEntries.length > 0) {
      const nodeId = `board:${runId}`
      if (!placedIds.has(nodeId)) {
        const p = persistedById.get(nodeId)
        const w = p?.w ?? DEFAULT_CARD_W
        const h = p?.h ?? 150
        const pos = p && p.x !== null && p.y !== null
          ? { x: p.x, y: p.y }
          : placeWithoutOverlap(expX, runStartY + runOffset * (168 + 18), w, h)
        runOffset++
        expRow++
        const ln: LayoutNode = {
          nodeId,
          nodeKind: 'exploration_ref',
          branchId: null,
          x: pos.x,
          y: pos.y,
          w,
          h,
          locked: p?.locked ?? false,
          collapsed: p?.collapsed ?? false,
          color: p?.color ?? 0,
          title: `黑板 · ${runId}`,
          bodyJson: null,
          sensitivity: p?.sensitivity ?? 'normal',
          explorationMeta: {
            kind: 'blackboard',
            runId,
            status: `${boardEntries.length} 条`,
            boardEntries,
          },
        }
        out.push(ln)
        byId.set(ln.nodeId, ln)
        regionIndex.set(ln.nodeId, ln)
        placedIds.add(ln.nodeId)
        if (anchor) outEdges.push({ fromNodeId: anchor.nodeId, toNodeId: nodeId, kind: 'exploration' })
      }
    }
  }

  const teams = Array.isArray(extras?.teams) ? extras!.teams! : []
  for (const tm of teams) {
    const teamId = String(tm?.teamId ?? '')
    if (!teamId) continue
    const nodeId = `team:${teamId}`
    if (placedIds.has(nodeId)) continue
    const p = persistedById.get(nodeId)
    const w = p?.w ?? DEFAULT_CARD_W
    const h = p?.h ?? 138
    const pos = p && p.x !== null && p.y !== null
      ? { x: p.x, y: p.y }
      : placeWithoutOverlap(expX, expRow * (156 + 18), w, h)
    expRow++
    const ln: LayoutNode = {
      nodeId,
      nodeKind: 'exploration_ref',
      branchId: null,
      x: pos.x,
      y: pos.y,
      w,
      h,
      locked: p?.locked ?? false,
      collapsed: p?.collapsed ?? false,
      color: p?.color ?? 0,
      title: `编队 · ${teamId}`,
      bodyJson: null,
      sensitivity: p?.sensitivity ?? 'normal',
      explorationMeta: {
        kind: 'team',
        teamId,
        status: String(tm?.status ?? ''),
        members: Array.isArray(tm?.members) ? tm.members : [],
        boardEntries: Array.isArray(tm?.boardEntries) ? tm.boardEntries : [],
        summary: `成员 ${Array.isArray(tm?.members) ? tm.members.length : 0} · 黑板 ${Number(tm?.boardCount ?? 0)} 条`,
      },
    }
    out.push(ln)
    byId.set(ln.nodeId, ln)
    regionIndex.set(ln.nodeId, ln)
    placedIds.add(ln.nodeId)
    if (latestAnchor) outEdges.push({ fromNodeId: latestAnchor.nodeId, toNodeId: nodeId, kind: 'exploration' })
  }

  // Pass 4b: draft dashed edges & Priestess margin notes (toggle-gated, Scheme-A safe)
  for (const ln of out) {
    if (ln.nodeKind === 'draft' && ln.draftMeta) {
      if (ln.draftMeta.sourceTurnNodeId && byId.has(ln.draftMeta.sourceTurnNodeId)) {
        outEdges.push({ fromNodeId: ln.draftMeta.sourceTurnNodeId, toNodeId: ln.nodeId, kind: 'draft' })
      }
      if (ln.draftMeta.status === 'expanded' && ln.draftMeta.expandedBranchId) {
        const firstBranchTurn = gNodes.find((g) => g.branchId === ln.draftMeta!.expandedBranchId)
        if (firstBranchTurn && byId.has(firstBranchTurn.nodeId)) {
          outEdges.push({ fromNodeId: ln.nodeId, toNodeId: firstBranchTurn.nodeId, kind: 'trunk' })
        }
      }
    }
  }
  const marginNotes = projectPriestessMarginNotes(extras?.proactive, extras?.showPriestessNotes === true)
  if (marginNotes.length > 0) {
    const marginX = Math.max(expX + SWIMLANE_X_GAP, 2 * SWIMLANE_X_GAP)
    marginNotes.forEach((mn, idx) => {
      if (placedIds.has(mn.nodeId)) return
      const p = persistedById.get(mn.nodeId)
      const w = p?.w ?? 268
      const h = p?.h ?? (mn.locked ? 96 : 148)
      const pos = p && p.x !== null && p.y !== null
        ? { x: p.x, y: p.y }
        : placeWithoutOverlap(marginX, idx * (h + 24), w, h)
      const ln: LayoutNode = {
        nodeId: mn.nodeId,
        nodeKind: 'priestess_note',
        branchId: null,
        x: pos.x,
        y: pos.y,
        w,
        h,
        locked: p?.locked ?? false,
        collapsed: p?.collapsed ?? mn.locked,
        color: p?.color ?? 3,
        title: mn.title,
        bodyJson: null,
        sensitivity: 'normal',
        priestessMeta: mn,
      }
      out.push(ln)
      byId.set(ln.nodeId, ln)
      regionIndex.set(ln.nodeId, ln)
      placedIds.add(ln.nodeId)
    })
  }

  // Pass 5: overlay lineage freshness/stale metadata
  if (extras?.lineageByNodeId) {
    for (const ln of out) {
      const imp = extras.lineageByNodeId[ln.nodeId]
      if (imp) ln.lineage = imp
    }
  }

  return { nodes: out, byId, edges: outEdges, branchLane, regionIndex }
}

export interface SubtreeFilterResult {
  visibleNodes: LayoutNode[]
  visibleNodeIds: Set<string>
  hiddenDescendantCount: Map<string, number>
  visibleEdges: GraphEdge[]
}

/**
 * Filters visibility AFTER global layout so focusing or collapsing NEVER changes
 * any node's world `(x, y)` coordinates or jumps the camera.
 * Uses cycle-safe O(n) DFS for descendant counts even if synthesis edges create diamonds/cycles.
 */
export function filterVisibleSubtree(
  layout: GlobalLayoutResult,
  opts: { focusedBranchId?: string | null; collapsedNodeIds?: ReadonlySet<string> } = {},
): SubtreeFilterResult {
  const collapsed = opts.collapsedNodeIds ?? new Set<string>()
  const children = new Map<string, string[]>()
  const parents = new Map<string, string[]>()
  for (const e of layout.edges) {
    if (e.kind !== 'trunk' && e.kind !== 'fork') continue
    let ch = children.get(e.fromNodeId)
    if (!ch) { ch = []; children.set(e.fromNodeId, ch) }
    ch.push(e.toNodeId)
    let pa = parents.get(e.toNodeId)
    if (!pa) { pa = []; parents.set(e.toNodeId, pa) }
    pa.push(e.fromNodeId)
  }

  // Optional branch focus scoping (focused branch + its ancestor trunk/fork path + non-turn notes)
  let focusAllowed: Set<string> | null = null
  if (opts.focusedBranchId) {
    focusAllowed = new Set<string>()
    const stack: string[] = []
    for (const n of layout.nodes) {
      if ((n.nodeKind !== 'turn' && n.nodeKind !== 'branch_start') || n.branchId === opts.focusedBranchId) {
        focusAllowed.add(n.nodeId)
        stack.push(n.nodeId)
      }
    }
    while (stack.length > 0) {
      const id = stack.pop()!
      for (const p of parents.get(id) ?? []) {
        if (!focusAllowed.has(p)) {
          focusAllowed.add(p)
          stack.push(p)
        }
      }
    }
  }

  // Compute hidden descendants using iterative BFS/memo with cycle guard
  const hiddenIds = new Set<string>()
  const hiddenDescendantCount = new Map<string, number>()

  for (const rootId of collapsed) {
    if (!layout.byId.has(rootId)) continue
    const visited = new Set<string>([rootId])
    const stack = [...(children.get(rootId) ?? [])]
    let count = 0
    while (stack.length > 0) {
      const cur = stack.pop()!
      if (visited.has(cur)) continue
      visited.add(cur)
      if (!focusAllowed || focusAllowed.has(cur)) {
        count++
        hiddenIds.add(cur)
      }
      for (const nxt of children.get(cur) ?? []) {
        if (!visited.has(nxt)) stack.push(nxt)
      }
    }
    hiddenDescendantCount.set(rootId, count)
  }

  const visibleNodes: LayoutNode[] = []
  const visibleNodeIds = new Set<string>()
  for (const n of layout.nodes) {
    if (focusAllowed && !focusAllowed.has(n.nodeId)) continue
    if (hiddenIds.has(n.nodeId)) continue
    visibleNodes.push(n)
    visibleNodeIds.add(n.nodeId)
  }
  const visibleEdges = layout.edges.filter(
    (e) => visibleNodeIds.has(e.fromNodeId) && visibleNodeIds.has(e.toNodeId),
  )
  return { visibleNodes, visibleNodeIds, hiddenDescendantCount, visibleEdges }
}

export interface ViewportSelectionResult {
  mode: 'overview' | 'detail'
  nodes: LayoutNode[]
  totalInViewport: number
  capped: boolean
}

export function selectViewportNodes(
  visibleNodes: readonly LayoutNode[],
  regionIndex: RegionIndex,
  viewportWorld: Rect,
  zoom: number,
  priorityIds: ReadonlySet<string> = new Set(),
): ViewportSelectionResult {
  const mode: 'overview' | 'detail' = zoom < OVERVIEW_ZOOM_THRESHOLD ? 'overview' : 'detail'
  const cap = mode === 'overview' ? MAX_OVERVIEW_DOM_NODES : MAX_DETAIL_DOM_NODES
  const visibleSet = new Map<string, LayoutNode>()
  for (const n of visibleNodes) visibleSet.set(n.nodeId, n)

  const hits = regionIndex.query(viewportWorld)
  const inView: LayoutNode[] = []
  for (const id of hits) {
    const n = visibleSet.get(id)
    if (n) inView.push(n)
  }
  // Ensure priority nodes (selected/active) stay mounted even if slightly off-center
  for (const pid of priorityIds) {
    const n = visibleSet.get(pid)
    if (n && !inView.some((x) => x.nodeId === pid)) inView.push(n)
  }

  const cx = viewportWorld.x + viewportWorld.w / 2
  const cy = viewportWorld.y + viewportWorld.h / 2
  if (inView.length <= cap) {
    return { mode, nodes: inView, totalInViewport: inView.length, capped: false }
  }
  inView.sort((a, b) => {
    const pa = priorityIds.has(a.nodeId) ? 0 : 1
    const pb = priorityIds.has(b.nodeId) ? 0 : 1
    if (pa !== pb) return pa - pb
    const da = (a.x + a.w / 2 - cx) ** 2 + (a.y + a.h / 2 - cy) ** 2
    const db = (b.x + b.w / 2 - cx) ** 2 + (b.y + b.h / 2 - cy) ** 2
    return da - db
  })
  return { mode, nodes: inView.slice(0, cap), totalInViewport: inView.length, capped: true }
}

export function planChunkedMount(
  targetIds: readonly string[],
  mountedIds: ReadonlySet<string>,
  startMs: number,
  budgetMs = MOUNT_BUDGET_MS,
  nowFn: () => number = () => performance.now(),
): { toMount: string[]; toUnmount: string[]; remaining: string[] } {
  const targetSet = new Set(targetIds)
  const toUnmount: string[] = []
  for (const id of mountedIds) {
    if (!targetSet.has(id)) toUnmount.push(id)
  }
  const toMount: string[] = []
  const remaining: string[] = []
  for (const id of targetIds) {
    if (mountedIds.has(id)) continue
    if (toMount.length > 0 && nowFn() - startMs >= budgetMs) {
      remaining.push(id)
    } else {
      toMount.push(id)
    }
  }
  return { toMount, toUnmount, remaining }
}

export interface XrayEntryLike {
  id?: string
  chain?: string
  tier?: number
  tokens?: number
  kept?: boolean
  dropReason?: string
}

export interface XrayDataLike {
  attention?: {
    tierTokens?: { tier0?: number; tier1?: number; tier2?: number; tier3?: number }
    entries?: XrayEntryLike[]
  }
  entries?: XrayEntryLike[]
}

export interface ActiveContextHaloResult {
  ancestorNodeIds: Set<string>
  activeWireIds: Set<string>
  droppedWireIds: Set<string>
  activeSourceNodeIds: Set<string>
  tokenBreakdown: {
    tier0: number
    tier1: number
    tier2: number
    wires: number
    memory: number
    other: number
    total: number
  }
}

export function computeActiveContextHalo(
  targetNodeId: string | null | undefined,
  graph: SessionGraphLike | null | undefined,
  wires: readonly PersistedCanvasWire[] = [],
  xray: XrayDataLike | null | undefined = null,
): ActiveContextHaloResult {
  const ancestorNodeIds = new Set<string>()
  const activeWireIds = new Set<string>()
  const droppedWireIds = new Set<string>()
  const activeSourceNodeIds = new Set<string>()

  const entries: XrayEntryLike[] = Array.isArray(xray?.attention?.entries)
    ? xray!.attention!.entries!
    : Array.isArray(xray?.entries)
      ? xray!.entries!
      : []

  const droppedFromXray = new Set<string>()
  let tier0 = xray?.attention?.tierTokens?.tier0 ?? 0
  let tier1 = xray?.attention?.tierTokens?.tier1 ?? 0
  let tier2 = xray?.attention?.tierTokens?.tier2 ?? 0
  let wireTokens = 0
  let memoryTokens = 0
  let otherTokens = 0

  for (const e of entries) {
    if (!e || typeof e !== 'object') continue
    const tok = typeof e.tokens === 'number' && Number.isFinite(e.tokens) ? e.tokens : 0
    const id = typeof e.id === 'string' ? e.id : ''
    if (e.kept === false) {
      if (id.startsWith('wire:')) droppedFromXray.add(id.slice('wire:'.length))
      else if (id.startsWith('canvas-wire-')) droppedFromXray.add(id.slice('canvas-wire-'.length))
      continue
    }
    if (e.chain === 'canvas-wires' || id.startsWith('canvas-wire-') || id.startsWith('wire:')) {
      wireTokens += tok
    } else if (e.chain === 'memory' || e.chain === 'session-recall') {
      memoryTokens += tok
    } else if (e.tier === 0 && !xray?.attention?.tierTokens) {
      tier0 += tok
    } else if (e.tier === 1 && !xray?.attention?.tierTokens) {
      tier1 += tok
    } else if (e.tier === 2 && !xray?.attention?.tierTokens) {
      tier2 += tok
    } else if (e.tier === 3) {
      otherTokens += tok
    }
  }

  for (const wireId of droppedFromXray) droppedWireIds.add(wireId)

  if (targetNodeId) {
    ancestorNodeIds.add(targetNodeId)
    const edges = Array.isArray(graph?.edges) ? graph!.edges! : []
    const gNodes = Array.isArray(graph?.nodes) ? graph!.nodes! : []
    const parents = new Map<string, string[]>()
    for (const edge of edges) {
      if (edge.kind !== 'trunk' && edge.kind !== 'fork') continue
      let list = parents.get(edge.toNodeId)
      if (!list) { list = []; parents.set(edge.toNodeId, list) }
      list.push(edge.fromNodeId)
    }
    const stack = [targetNodeId]
    while (stack.length > 0) {
      const cur = stack.pop()!
      for (const p of parents.get(cur) ?? []) {
        if (!ancestorNodeIds.has(p)) {
          ancestorNodeIds.add(p)
          stack.push(p)
        }
      }
    }

    const targetNode = gNodes.find((n) => n.nodeId === targetNodeId)
    const validTargets = new Set<string>([targetNodeId])
    if (targetNode && graph?.sessionId) {
      validTargets.add(`branch:${graph.sessionId}:${targetNode.branchId}`)
    }
    for (const w of wires) {
      if (w.wireKind !== 'context-ref' || !w.enabled) continue
      if (!validTargets.has(w.toNodeId)) continue
      if (droppedFromXray.has(w.wireId)) {
        droppedWireIds.add(w.wireId)
      } else {
        activeWireIds.add(w.wireId)
        activeSourceNodeIds.add(w.fromNodeId)
      }
    }
  }

  const total = tier0 + tier1 + tier2 + wireTokens + memoryTokens + otherTokens
  return {
    ancestorNodeIds,
    activeWireIds,
    droppedWireIds,
    activeSourceNodeIds,
    tokenBreakdown: { tier0, tier1, tier2, wires: wireTokens, memory: memoryTokens, other: otherTokens, total },
  }
}
