/**
 * Stage 4 pure Semantic Zoom state machine, Star Map layout, draft card parser,
 * and Scheme-A-safe Priestess margin note projector (zero DOM dependency).
 *
 * Zoom threshold invariant (U6 compatibility):
 * - Meso overview threshold stays `< 0.55` (up to 320 cards).
 * - Auto-transition to Macro Star Map enters ONLY at `zoom < 0.28` and exits at `zoom > 0.32`
 *   (hysteresis), keeping `zoom = 0.4` strictly in Meso overview mode.
 */

export type SemanticTier = 'macro' | 'meso' | 'micro'
export type StarMapFilter = 'all' | 'alerts' | 'active'

export const MACRO_ENTER_ZOOM = 0.28
export const MACRO_EXIT_ZOOM = 0.32

export interface CameraState {
  x: number
  y: number
  zoom: number
}

// Fit the filtered layout, including unmounted nodes. The inspector is outside the stage.
export function fitCanvas(
  nodes: readonly {nodeId:string; x:number; y:number; w:number; h:number}[],
  positions: Record<string,{x:number; y:number}>,
  stage: {width:number; height:number},
): CameraState | null {
  if (!nodes.length || !stage.width || !stage.height) return null
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity
  for (const node of nodes) {
    const {x,y} = positions[node.nodeId] ?? node
    left = Math.min(left,x)
    top = Math.min(top,y)
    right = Math.max(right,x+node.w)
    bottom = Math.max(bottom,y+node.h)
  }
  const zoom = Math.min(1.1,(stage.width-48)/(right-left),(stage.height-108)/(bottom-top))
  return {x:(left+right)/2,y:(top+bottom)/2,zoom:Math.max(.18,zoom)}
}

export interface Stage4FeatureFlags {
  enableMacroStarMap: boolean
  showPriestessNotes: boolean
}

export type MicroTarget =
  | { kind: 'branch'; branchId: string; nodeId?: string }
  | { kind: 'artifact'; relPath: string; nodeId: string; startLine?: number; endLine?: number }

export interface SemanticZoomState {
  tier: SemanticTier
  mesoCamera: CameraState
  macroCamera: CameraState
  focusedBranchId: string | null
  collapsedIds: readonly string[]
  selectedNodeId: string | null
  microTarget: MicroTarget | null
  macroFilter: StarMapFilter
  featureFlags: Stage4FeatureFlags
}

export type SemanticZoomAction =
  | { type: 'set-tier'; tier: SemanticTier }
  | { type: 'enter-micro-branch'; branchId: string; nodeId?: string }
  | { type: 'enter-micro-artifact'; relPath: string; nodeId: string; startLine?: number; endLine?: number }
  | { type: 'return-meso' }
  | { type: 'set-meso-camera'; camera: CameraState }
  | { type: 'set-macro-camera'; camera: CameraState }
  | { type: 'set-focused-branch'; branchId: string | null }
  | { type: 'set-collapsed'; collapsedIds: readonly string[] }
  | { type: 'set-selected'; nodeId: string | null }
  | { type: 'set-macro-filter'; filter: StarMapFilter }
  | { type: 'set-flags'; flags: Partial<Stage4FeatureFlags> }

export function createInitialSemanticZoomState(
  overrides: Partial<SemanticZoomState> = {},
): SemanticZoomState {
  return {
    tier: overrides.tier ?? 'meso',
    mesoCamera: overrides.mesoCamera ?? { x: 240, y: 180, zoom: 0.9 },
    macroCamera: overrides.macroCamera ?? { x: 0, y: 0, zoom: 1 },
    focusedBranchId: overrides.focusedBranchId ?? null,
    collapsedIds: overrides.collapsedIds ? [...overrides.collapsedIds] : [],
    selectedNodeId: overrides.selectedNodeId ?? null,
    microTarget: overrides.microTarget ?? null,
    macroFilter: overrides.macroFilter ?? 'all',
    featureFlags: {
      enableMacroStarMap: overrides.featureFlags?.enableMacroStarMap ?? true,
      showPriestessNotes: overrides.featureFlags?.showPriestessNotes ?? true,
    },
  }
}

export function resolveSemanticTierTransition(
  current: SemanticTier,
  zoom: number,
  opts: { enableMacroStarMap: boolean; isBenchMode?: boolean },
): SemanticTier {
  if (!opts.enableMacroStarMap || opts.isBenchMode) {
    return current === 'macro' ? 'meso' : current
  }
  if (current === 'micro') return 'micro'
  if (current === 'meso' && zoom < MACRO_ENTER_ZOOM) return 'macro'
  if (current === 'macro' && zoom > MACRO_EXIT_ZOOM) return 'meso'
  return current
}

export function semanticZoomReducer(
  state: SemanticZoomState,
  action: SemanticZoomAction,
): SemanticZoomState {
  switch (action.type) {
    case 'set-tier': {
      if (action.tier === 'macro' && !state.featureFlags.enableMacroStarMap) return state
      return {
        ...state,
        tier: action.tier,
        ...(action.tier !== 'micro' ? { microTarget: null } : {}),
      }
    }
    case 'enter-micro-branch':
      return {
        ...state,
        tier: 'micro',
        microTarget: {
          kind: 'branch',
          branchId: action.branchId,
          ...(action.nodeId !== undefined ? { nodeId: action.nodeId } : {}),
        },
        ...(action.nodeId !== undefined ? { selectedNodeId: action.nodeId } : {}),
      }
    case 'enter-micro-artifact':
      return {
        ...state,
        tier: 'micro',
        selectedNodeId: action.nodeId,
        microTarget: {
          kind: 'artifact',
          relPath: action.relPath,
          nodeId: action.nodeId,
          ...(action.startLine !== undefined ? { startLine: action.startLine } : {}),
          ...(action.endLine !== undefined ? { endLine: action.endLine } : {}),
        },
      }
    case 'return-meso':
      return {
        ...state,
        tier: 'meso',
        microTarget: null,
      }
    case 'set-meso-camera':
      return { ...state, mesoCamera: action.camera }
    case 'set-macro-camera':
      return { ...state, macroCamera: action.camera }
    case 'set-focused-branch':
      return { ...state, focusedBranchId: action.branchId }
    case 'set-collapsed':
      return { ...state, collapsedIds: [...action.collapsedIds] }
    case 'set-selected':
      return { ...state, selectedNodeId: action.nodeId }
    case 'set-macro-filter':
      return { ...state, macroFilter: action.filter }
    case 'set-flags': {
      const nextFlags = { ...state.featureFlags, ...action.flags }
      return {
        ...state,
        featureFlags: nextFlags,
        tier: !nextFlags.enableMacroStarMap && state.tier === 'macro' ? 'meso' : state.tier,
      }
    }
    default:
      return state
  }
}

export interface DraftNodeMeta {
  status: 'pending' | 'confirmed' | 'expanded' | 'dismissed'
  groupId: string
  order: number
  goal: string
  approach: string
  risk: 'low' | 'medium' | 'high'
  estimatedCost: string
  forkMode: 'readonly-think' | 'workspace-write'
  prompt: string
  sourceBranch: string
  sourceSeq: number | null
  sourceTurnNodeId: string | null
  expandedBranchId: string | null
  expandedTurnId: string | null
  dismissReason: string | null
}

export function parseDraftNodeBody(bodyJson: string | null | undefined): DraftNodeMeta | null {
  if (typeof bodyJson !== 'string' || bodyJson.trim() === '') return null
  try {
    const o = JSON.parse(bodyJson) as Record<string, unknown>
    if (!o || typeof o !== 'object' || Array.isArray(o)) return null
    const st = o.status
    const status: DraftNodeMeta['status'] =
      st === 'pending' || st === 'confirmed' || st === 'expanded' || st === 'dismissed'
        ? st
        : 'pending'
    const risk = o.risk === 'medium' || o.risk === 'high' ? o.risk : 'low'
    const forkMode = o.forkMode === 'workspace-write' ? 'workspace-write' : 'readonly-think'
    return {
      status,
      groupId: typeof o.groupId === 'string' ? o.groupId : '',
      order: typeof o.order === 'number' && Number.isFinite(o.order) ? o.order : 0,
      goal: typeof o.goal === 'string' ? o.goal : '',
      approach: typeof o.approach === 'string' ? o.approach : '',
      risk,
      estimatedCost: typeof o.estimatedCost === 'string' ? o.estimatedCost : '',
      forkMode,
      prompt: typeof o.prompt === 'string' ? o.prompt : '',
      sourceBranch: typeof o.sourceBranch === 'string' ? o.sourceBranch : 'main',
      sourceSeq: typeof o.sourceSeq === 'number' ? o.sourceSeq : null,
      sourceTurnNodeId: typeof o.sourceTurnNodeId === 'string' ? o.sourceTurnNodeId : null,
      expandedBranchId: typeof o.expandedBranchId === 'string' ? o.expandedBranchId : null,
      expandedTurnId: typeof o.expandedTurnId === 'string' ? o.expandedTurnId : null,
      dismissReason: typeof o.dismissReason === 'string' ? o.dismissReason : null,
    }
  } catch {
    return null
  }
}

export interface PriestessMarginNoteView {
  nodeId: string
  noteId: string
  title: string
  status: 'pending' | 'hinted' | 'read' | 'dismissed'
  triggerReason: string
  hint: string
  locked: boolean
  content: string | null
  createdAtMs: number
}

/**
 * Strictly Scheme-A safe projection of Priestess margin notes for the Meso canvas:
 * - Returns [] when `showPriestessNotes` is false.
 * - Never exposes note `content` unless `activePersona === 'priestess'` AND the note
 *   is present in `proactiveData.unlockedNotes`.
 */
export function projectPriestessMarginNotes(
  proactiveData: any,
  showPriestessNotes: boolean,
): PriestessMarginNoteView[] {
  if (!showPriestessNotes || !proactiveData || proactiveData.__error) return []
  const activePersona = String(proactiveData.activePersona ?? 'voidia').toLowerCase()
  const isUnlockedPersona = activePersona === 'priestess'
  const unlockedMap = new Map<string, string>()
  if (isUnlockedPersona && Array.isArray(proactiveData.unlockedNotes)) {
    for (const u of proactiveData.unlockedNotes) {
      if (u && typeof u.noteId === 'string' && typeof u.content === 'string') {
        unlockedMap.set(u.noteId, u.content)
      }
    }
  }
  const hintText = typeof proactiveData.pendingHint?.hint === 'string'
    ? proactiveData.pendingHint.hint
    : '检测到普瑞赛斯有留言，是否切换？'
  const metaList: any[] = Array.isArray(proactiveData.notes) ? proactiveData.notes : []
  const out: PriestessMarginNoteView[] = []
  for (const m of metaList) {
    if (!m || typeof m.noteId !== 'string') continue
    if (m.status === 'dismissed') continue
    const content = isUnlockedPersona ? (unlockedMap.get(m.noteId) ?? null) : null
    out.push({
      nodeId: `pnote:${m.noteId}`,
      noteId: m.noteId,
      title: '普瑞赛斯边注',
      status: m.status,
      triggerReason: String(m.triggerReason ?? ''),
      hint: hintText,
      locked: content === null,
      content,
      createdAtMs: Number(m.createdAtMs) || 0,
    })
  }
  return out
}

export interface StarMapClusterNode {
  id: string
  kind: 'cluster'
  sessionId: string
  label: string
  openTaskCount: number
  blockedCount: number
  activeRunCount: number
  lastModifiedMs: number
  x: number
  y: number
}

export interface StarMapKbNode {
  id: string
  kind: 'kb'
  uri: string
  title: string
  version: number
  status: 'active' | 'conflicted' | 'superseded' | 'retracted'
  weight: number
  replacementUri: string | null
  conflictsWith: string[]
  x: number
  y: number
}

export interface StarMapKbEdge {
  id: string
  fromId: string
  toId: string
  kind: 'supersedes' | 'retracts' | 'conflicts'
  note: string
}

export interface StarMapLayout {
  clusters: StarMapClusterNode[]
  kbNodes: StarMapKbNode[]
  kbEdges: StarMapKbEdge[]
  alertCount: number
}

export function computeStarMapLayout(input: {
  sessions?: any[]
  tasks?: any[]
  currentSessionId?: string
  boundTaskId?: string | null
  kbDocs?: any[]
  kbRelations?: any[]
  runs?: any[]
  filter?: StarMapFilter
}): StarMapLayout {
  const filter = input.filter ?? 'all'
  const sessions = Array.isArray(input.sessions) ? input.sessions.filter((s) => s && !s.synthetic) : []
  const tasks = Array.isArray(input.tasks) ? input.tasks : []
  const runs = Array.isArray(input.runs) ? input.runs : []
  const docs = Array.isArray(input.kbDocs) ? input.kbDocs : []
  const rels = Array.isArray(input.kbRelations) ? input.kbRelations : []

  const clusters: StarMapClusterNode[] = sessions.slice(0, 12).map((s, idx) => {
    const sid = String(s.sessionId ?? `sess-${idx}`)
    // Ledger snapshots carry one explicit binding outside the task rows. Never infer
    // another session's ownership from a title or a shared project.
    const relatedTasks = tasks.filter((t) => t?.sessionId === sid ||
      (sid === input.currentSessionId && !!input.boundTaskId && t?.id === input.boundTaskId))
    const openTaskCount = relatedTasks.filter((t) => ['active', 'paused', 'blocked', 'verifying', 'draft'].includes(String(t?.phase ?? ''))).length
    const blockedCount = relatedTasks.filter((t) => String(t?.phase ?? '') === 'blocked').length
    const activeRunCount = runs.filter((r) => r?.run?.parentSessionId === sid &&
      ['scout','deep','converge','running'].includes(r.run.phase)).length
    const col = idx % 2
    const row = Math.floor(idx / 2)
    return {
      id: `cluster:${sid}`,
      kind: 'cluster',
      sessionId: sid,
      label: String(s.title || s.preview || sid).slice(0, 48),
      openTaskCount,
      blockedCount,
      activeRunCount,
      lastModifiedMs: Number(s.lastModifiedMs) || 0,
      x: 40 + col * 240,
      y: 60 + row * 124,
    }
  })

  const rawKbNodes: StarMapKbNode[] = docs.map((d, idx) => {
    const uri = String(d?.uri ?? `kb-${idx}`)
    const st = String(d?.status ?? 'active')
    const status: StarMapKbNode['status'] =
      st === 'conflicted' || st === 'superseded' || st === 'retracted' ? st : 'active'
    return {
      id: `kb:${uri}`,
      kind: 'kb',
      uri,
      title: String(d?.title || uri).slice(0, 56),
      version: Number(d?.version) || 1,
      status,
      weight: Number.isFinite(Number(d?.weight)) ? Number(d.weight) : 1,
      replacementUri: typeof d?.replacementUri === 'string' ? d.replacementUri : null,
      conflictsWith: Array.isArray(d?.conflictsWith) ? d.conflictsWith.map(String) : [],
      x: 560 + (idx % 2) * 250,
      y: 60 + Math.floor(idx / 2) * 116,
    }
  })

  const alertCount = rawKbNodes.filter((n) => n.status !== 'active').length
  const kbNodes = rawKbNodes.filter((n) => {
    if (filter === 'alerts') return n.status !== 'active'
    if (filter === 'active') return n.status === 'active'
    return true
  })
  const visibleKbUris = new Set(kbNodes.map((n) => n.uri))
  const kbEdges: StarMapKbEdge[] = []
  for (const r of rels) {
    if (!r) continue
    const fromUri = String(r.fromUri ?? '')
    const toUri = String(r.toUri ?? '')
    const kind = r.kind
    if (kind !== 'supersedes' && kind !== 'retracts' && kind !== 'conflicts') continue
    if (!visibleKbUris.has(fromUri) || !visibleKbUris.has(toUri)) continue
    kbEdges.push({
      id: String(r.relationId ?? `${kind}:${fromUri}:${toUri}`),
      fromId: `kb:${fromUri}`,
      toId: `kb:${toUri}`,
      kind,
      note: typeof r.note === 'string' ? r.note : '',
    })
  }

  return { clusters, kbNodes, kbEdges, alertCount }
}
