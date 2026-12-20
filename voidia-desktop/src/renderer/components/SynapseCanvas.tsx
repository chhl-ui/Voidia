/**
 * Dual-mode Synapse Spatial Cognitive Canvas (Stage 2).
 *
 * Key invariants:
 * - Zero DOM retention when hidden (`!active` -> pauses `BodyLoader`, cancels RAF, renders `null`).
 * - Shares `comms` (`session.graph` + `event_seq` + `branchId` + unsent draft) with Linear `CommsPanel`.
 * - Viewport-culled via `RegionIndex` (`<0.55` overview <= 320, `>=0.55` detail <= 80, 6ms chunked mount).
 * - Focus/collapse runs AFTER global DFS swimlane layout so world coords never jump.
 * - Strictly enforces the 5 gesture/scroll conflict rules from `canvasGestures.ts` + layered Escape close.
 * - Active Context Halo highlights ancestor `trunk`/`fork` path + enabled `context-ref` wires +
 *   surfaces dropped wire IDs from `context.xray` in the top token breakdown bar.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type PointerEvent as ReactPointerEvent, type SetStateAction } from 'react'
import {
  BODY_CACHE_MAX_BYTES,
  BodyLoader,
  ByteLru,
} from '../lib/canvasCache'
import {
  computeActiveContextHalo,
  computeGlobalLayout,
  filterVisibleSubtree,
  planChunkedMount,
  selectViewportNodes,
  type LayoutNode,
  type LineageNodeImpactLike,
  type PersistedCanvasNode,
  type PersistedCanvasWire,
  type SessionGraphLike,
  type XrayDataLike,
} from '../lib/canvasLayout'
import {
  decidePointerEndAction,
  decideWheelAction,
  exceededDragThreshold,
  popEscapeLayer,
  shouldHandleCardClick,
  shouldStartCardDrag,
} from '../lib/canvasGestures'
import { convertLegacyBoardsToPatchOps, readLegacyIndexedDbBoards } from '../lib/boardImporter'
import {
  computeStarMapLayout,
  fitCanvas,
  resolveSemanticTierTransition,
  type SemanticTier,
  type StarMapFilter,
} from '../lib/semanticZoom'
import type { CommsPhase, DriftBlockState } from '../lib/useComms'
import { WorkspaceDriftCard } from './WorkspaceDriftCard'

interface SynapseCanvasProps {
  active: boolean
  workspaceKey: string
  sessionId?: string | null
  link: 'up' | 'down' | 'retry'
  graph: SessionGraphLike | null
  branchId: string
  phase: CommsPhase
  selectedNodeId: string | null
  onSelectNode: (nodeId: string | null) => void
  onJumpToLinear: (branchId: string) => void
  onSteer: (text: string) => Promise<unknown>
  onFork: (params: { atSeq: number; sourceBranch: string; initialPrompt?: string; mode?: 'readonly-think' | 'workspace-write' }) => Promise<unknown>
  onSynthesize: (summary: string, sourceSeqs?: number[]) => Promise<unknown>
  onSwitchToFreeboard?: () => void
  onNotify?: (msg: string) => void
  runs?: any[]
  teams?: any[]
  sessions?: any[]
  tasks?: any[]
  kb?: any
  proactive?: any
  continuity?: any
  view?: 'voidia' | 'priestess'
  featureFlags?: { showPriestessNotes: boolean; enableMacroStarMap: boolean }
  onOpenArtifactMicro?: (payload: { relPath: string; nodeId: string; startLine?: number; endLine?: number }) => void
  onSelectClusterSession?: (sessionId: string) => void
  mutate?: (op: any, args: Record<string, unknown>, done?: (err?: string) => void) => void
  driftBlock?: DriftBlockState | null
  onResolveDrift?: (action: 'upgrade-to-write' | 'adopt-current' | 'spawn-worktree' | 'undo-to-base', opts?: { branchId?: string; createWorktree?: boolean; reason?: string }) => Promise<unknown>
  onDismissDrift?: () => void
  onRetryDrift?: () => Promise<unknown> | void
  onUpgradeBranch?: (branchId?: string, createWorktree?: boolean) => Promise<unknown>
  onCleanupWorktree?: (branchId: string) => Promise<unknown>
  readonlyBlocked?: string | null
  onClearReadonlyBlocked?: () => void
  semanticTier: SemanticTier
  onSetSemanticTier: Dispatch<SetStateAction<SemanticTier>>
  camera: { x: number; y: number; zoom: number }
  onSetCamera: (next: { x: number; y: number; zoom: number } | ((prev: { x: number; y: number; zoom: number }) => { x: number; y: number; zoom: number }), markTouched?: boolean) => void
  cameraTouchedRef: MutableRefObject<boolean>
  hydratedScopeRef: MutableRefObject<string>
  focusedBranchId: string | null
  onSetFocusedBranchId: Dispatch<SetStateAction<string | null>>
  collapsedIds: Set<string>
  onSetCollapsedIds: Dispatch<SetStateAction<Set<string>>>
  macroFilter: StarMapFilter
  onSetMacroFilter: Dispatch<SetStateAction<StarMapFilter>>
}

type DragState =
  | { kind: 'pan'; pointerId: number; startX: number; startY: number; originX: number; originY: number; moved: boolean }
  | { kind: 'drag-card'; pointerId: number; nodeId: string; startX: number; startY: number; originX: number; originY: number; curX: number; curY: number; moved: boolean }

function edgePath(a: LayoutNode, b: LayoutNode): string {
  const x1 = a.x + a.w / 2
  const y1 = a.y + a.h
  const x2 = b.x + b.w / 2
  const y2 = b.y
  const midY = (y1 + y2) / 2
  if (Math.abs(a.x - b.x) > 40) {
    const sx = a.x + a.w
    const sy = a.y + a.h / 2
    const ex = b.x
    const ey = b.y + b.h / 2
    const dx = Math.max(40, Math.abs(ex - sx) * 0.45)
    return `M${sx} ${sy} C${sx + dx} ${sy},${ex - dx} ${ey},${ex} ${ey}`
  }
  return `M${x1} ${y1} C${x1} ${midY},${x2} ${midY},${x2} ${y2}`
}

function parseNoteText(bodyJson: string | null): string {
  if (!bodyJson) return ''
  try {
    const parsed = JSON.parse(bodyJson) as Record<string, unknown>
    if (typeof parsed?.excerpt === 'string') return parsed.excerpt
    if (typeof parsed?.text === 'string') return parsed.text
    if (typeof parsed?.snippet === 'string') return parsed.snippet
    return bodyJson
  } catch {
    return bodyJson
  }
}

export function SynapseCanvas({
  active,
  workspaceKey,
  sessionId,
  link,
  graph,
  branchId,
  phase,
  selectedNodeId,
  onSelectNode,
  onJumpToLinear,
  onSteer,
  onFork,
  onSynthesize,
  onSwitchToFreeboard,
  onNotify,
  runs: propRuns,
  teams: propTeams,
  sessions: propSessions,
  tasks: propTasks,
  kb: propKb,
  proactive: propProactive,
  continuity: propContinuity,
  view = 'voidia',
  featureFlags = { showPriestessNotes: true, enableMacroStarMap: true },
  onOpenArtifactMicro,
  onSelectClusterSession,
  mutate,
  driftBlock,
  onResolveDrift,
  onDismissDrift,
  onRetryDrift,
  onUpgradeBranch,
  onCleanupWorktree,
  readonlyBlocked,
  onClearReadonlyBlocked,
  semanticTier,
  onSetSemanticTier: setSemanticTier,
  camera,
  onSetCamera: setCamera,
  cameraTouchedRef,
  hydratedScopeRef,
  focusedBranchId,
  onSetFocusedBranchId: setFocusedBranchId,
  collapsedIds,
  onSetCollapsedIds: setCollapsedIds,
  macroFilter,
  onSetMacroFilter: setMacroFilter,
}: SynapseCanvasProps) {
  const stageRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<DragState | null>(null)
  const rafRef = useRef<number | null>(null)
  const mountedIdsRef = useRef<Set<string>>(new Set())

  const [persistedNodes, setPersistedNodes] = useState<PersistedCanvasNode[]>([])
  const [wires, setWires] = useState<PersistedCanvasWire[]>([])
  const [stageSize, setStageSize] = useState({ width: 960, height: 640 })
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null)
  const [wireMode, setWireMode] = useState<{ fromNodeId: string; kind: 'context-ref' | 'visual-only' } | null>(null)
  const [xray, setXray] = useState<XrayDataLike | null>(null)
  const [benchGraph, setBenchGraph] = useState<SessionGraphLike | null>(null)
  const [mountedIds, setMountedIds] = useState<Set<string>>(() => new Set())
  const [cardPositions, setCardPositions] = useState<Record<string, { x: number; y: number }>>({})
  const [legacyCount, setLegacyCount] = useState(0)
  const [legacyBoards, setLegacyBoards] = useState<any[]>([])
  const [steerText, setSteerText] = useState('')
  const [synthText, setSynthText] = useState('')
  const [bodyTick, setBodyTick] = useState(0)
  const [selectedBody, setSelectedBody] = useState<any>(null)
  const [layoutError, setLayoutError] = useState('')
  const [updatedAtMs, setUpdatedAtMs] = useState<number | undefined>(undefined)
  const [lineageByNodeId, setLineageByNodeId] = useState<Record<string, LineageNodeImpactLike>>({})
  const [fetchedRuns, setFetchedRuns] = useState<any[] | null>(null)
  const [fetchedTeams, setFetchedTeams] = useState<any[] | null>(null)
  const [recomputeCmd, setRecomputeCmd] = useState('')
  const [recomputeBusy, setRecomputeBusy] = useState(false)
  const [recomputeResult, setRecomputeResult] = useState<any>(null)
  const [expSteerText, setExpSteerText] = useState('')
  const [promoteSrc, setPromoteSrc] = useState('')
  const [promoteDst, setPromoteDst] = useState('')
  const [expBusy, setExpBusy] = useState(false)
  // Stage 4: Macro Star Map data, Return Handoff island, Dashed Drafts, Priestess notes
  const [handoffOpen, setHandoffOpen] = useState<boolean | null>(null)
  const [fetchedKb, setFetchedKb] = useState<any>(null)
  const [fetchedProactive, setFetchedProactive] = useState<any>(null)
  const [fetchedContinuity, setFetchedContinuity] = useState<any>(null)
  const [fetchedTasks, setFetchedTasks] = useState<{currentSessionId?:string;boundTaskId?:string|null;tasks:any[]} | null>(null)
  const [draftOpen, setDraftOpen] = useState(false)
  const [draftGoal, setDraftGoal] = useState('')
  const [draftBusy, setDraftBusy] = useState(false)
  const [draftStatusMsg, setDraftStatusMsg] = useState('')

  const bodyCacheRef = useRef<ByteLru<any> | null>(null)
  if (!bodyCacheRef.current) {
    bodyCacheRef.current = new ByteLru<any>(BODY_CACHE_MAX_BYTES, (v) => {
      try { return JSON.stringify(v).length * 2 } catch { return 256 }
    })
  }
  const loaderRef = useRef<BodyLoader<any> | null>(null)
  if (!loaderRef.current) {
    loaderRef.current = new BodyLoader<any>({
      cache: bodyCacheRef.current,
      fetchBatch: async (items) => {
        if (!sessionId || !window.voidia?.sessionBodies) return {}
        const res = await window.voidia.sessionBodies({ sessionId, selectors: items, limit: 12 })
        if (!res?.ok || !res.data?.messages) throw new Error(res?.error || 'body load failed')
        return res.data.messages
      },
      onLoaded: () => setBodyTick((t) => t + 1),
    })
  }

  // Pause & release immediately when hidden
  useEffect(() => {
    if (!active) {
      loaderRef.current?.pause()
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      mountedIdsRef.current.clear()
      setMountedIds(new Set())
      return
    }
    loaderRef.current?.resume()
  }, [active])

  // Clear cache & pause on workspace switch
  useEffect(() => {
    loaderRef.current?.clear()
    bodyCacheRef.current?.clear()
    setSelectedBody(null)
  }, [workspaceKey, sessionId])

  // Resize observer for viewport culling
  useEffect(() => {
    if (!active || !stageRef.current) return
    const el = stageRef.current
    const updateSize = () => setStageSize({ width: el.clientWidth || 960, height: el.clientHeight || 640 })
    updateSize()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(updateSize)
    ro.observe(el)
    return () => ro.disconnect()
  }, [active,semanticTier])

  // Load persisted layout + wires from SQLite via Owner v2.2
  const refreshLayout = useCallback(async () => {
    if (!active || link !== 'up' || !window.voidia?.canvasLayoutGet) return
    try {
      const res = await window.voidia.canvasLayoutGet({ workspaceKey, ...(sessionId ? { sessionId } : {}) })
      if (!res?.ok || !res.data) {
        if (res?.supported === false) setLayoutError('')
        else if (res?.error) setLayoutError(res.error)
        return
      }
      setLayoutError('')
      setUpdatedAtMs(typeof res.data.updatedAtMs === 'number' ? res.data.updatedAtMs : undefined)
      setPersistedNodes(Array.isArray(res.data.nodes) ? res.data.nodes : [])
      setWires(Array.isArray(res.data.wires) ? res.data.wires : [])
      if (res.data.view) {
        const scope = `${workspaceKey}\0${sessionId ?? ''}`
        if (!cameraTouchedRef.current) {
          setCamera({
            x: Number(res.data.view.cameraX) || 0,
            y: Number(res.data.view.cameraY) || 0,
            zoom: Number(res.data.view.zoom) > 0 ? Number(res.data.view.zoom) : 1,
          }, false)
        }
        if (hydratedScopeRef.current !== scope) {
          hydratedScopeRef.current = scope
          if (res.data.view.focusedBranchKey) setFocusedBranchId(res.data.view.focusedBranchKey)
        }
      }
    } catch (e) {
      setLayoutError(e instanceof Error ? e.message : String(e))
    }
  }, [active, link, workspaceKey, sessionId, cameraTouchedRef, hydratedScopeRef, setCamera, setFocusedBranchId])

  useEffect(() => {
    void refreshLayout()
  }, [refreshLayout])

  // Pull context.xray for Active Context Halo token bar
  const refreshXray = useCallback(() => {
    if (!active || !sessionId || link !== 'up' || !window.voidia) return
    const qid = `syn-xray-${crypto.randomUUID()}`
    const off = window.voidia.onPush((p: any) => {
      if (p?.type === 'query.result' && p.id === qid) {
        off()
        if (p.ok && p.data) setXray(p.data)
      }
    })
    window.voidia.query(qid, 'context.xray', { sessionId, limit: 5 })
  }, [active, sessionId, link])

  useEffect(() => {
    refreshXray()
  }, [refreshXray, wires.length])

  // Stage 3: fetch live M5-3 lineage impact, runs (+ tombstones), and teams directly when active
  const refreshLineage = useCallback(async () => {
    if (!active || link !== 'up' || benchGraph || !window.voidia?.lineageImpact) return
    try {
      const res = await window.voidia.lineageImpact({ workspaceKey })
      if (!res?.ok || !res.data || !Array.isArray(res.data.nodes)) return
      const map: Record<string, LineageNodeImpactLike> = {}
      for (const n of res.data.nodes) {
        if (n && typeof n.nodeId === 'string') map[n.nodeId] = n
      }
      setLineageByNodeId(map)
    } catch { /* non-fatal when backend lacks lineage-canvas */ }
  }, [active, link, benchGraph, workspaceKey])

  const refreshExploreData = useCallback(() => {
    if (!active || link !== 'up' || benchGraph || !window.voidia) return
    const qRuns = `syn-runs-${crypto.randomUUID()}`
    const qTeams = `syn-teams-${crypto.randomUUID()}`
    let gotRuns = false
    let gotTeams = false
    const off = window.voidia.onPush((p: any) => {
      if (p?.type !== 'query.result') return
      if (p.id === qRuns) {
        gotRuns = true
        if (p.ok && Array.isArray(p.data?.runs)) setFetchedRuns(p.data.runs)
      } else if (p.id === qTeams) {
        gotTeams = true
        if (p.ok && Array.isArray(p.data?.teams)) setFetchedTeams(p.data.teams)
      }
      if (gotRuns && gotTeams) off()
    })
    window.voidia.query(qRuns, 'runs')
    window.voidia.query(qTeams, 'teams')
  }, [active, link, benchGraph])

  useEffect(() => {
    void refreshLineage()
    refreshExploreData()
  }, [refreshLineage, refreshExploreData, wires.length, persistedNodes.length])

  // Stage 4: refresh kb / proactive / continuity / tasks for Star Map, Return Handoff & Priestess notes
  const refreshStage4Data = useCallback(() => {
    if (!active || link !== 'up' || benchGraph || !window.voidia) return
    const qKb = `syn-kb-${crypto.randomUUID()}`
    const qPro = `syn-pro-${crypto.randomUUID()}`
    const qCont = `syn-cont-${crypto.randomUUID()}`
    const qTasks = `syn-tasks-${crypto.randomUUID()}`
    let left = 4
    const off = window.voidia.onPush((p: any) => {
      if (p?.type !== 'query.result') return
      if (p.id === qKb) { left -= 1; if (p.ok && p.data) setFetchedKb(p.data) }
      else if (p.id === qPro) { left -= 1; if (p.ok && p.data) setFetchedProactive(p.data) }
      else if (p.id === qCont) { left -= 1; if (p.ok && p.data) setFetchedContinuity(p.data) }
      else if (p.id === qTasks) { left -= 1; setFetchedTasks(p.ok && Array.isArray(p.data?.tasks) ? p.data : null) }
      if (left <= 0) off()
    })
    window.voidia.query(qKb, 'kb')
    window.voidia.query(qPro, 'proactive')
    window.voidia.query(qCont, 'continuity')
    window.voidia.query(qTasks, 'tasks')
  }, [active, link, benchGraph])

  useEffect(() => {
    refreshStage4Data()
  }, [refreshStage4Data])

  // If macro star map flag is turned off while in macro tier, cleanly fall back to meso
  useEffect(() => {
    if (!featureFlags.enableMacroStarMap && semanticTier === 'macro') {
      setSemanticTier('meso')
    }
  }, [featureFlags.enableMacroStarMap, semanticTier])

  // Subscribe to pushed state.patch & run.progress for zero-polling refresh
  useEffect(() => {
    if (!active || link !== 'up' || benchGraph || !window.voidia) return
    let runsTimer: number | undefined
    const scheduleRuns = () => {
      if (runsTimer !== undefined) window.clearTimeout(runsTimer)
      runsTimer = window.setTimeout(() => {
        runsTimer = undefined
        refreshExploreData()
      }, 200)
    }
    const off = window.voidia.onPush((p: any) => {
      if (!p || typeof p !== 'object') return
      if (p.type === 'event' && p.kind === 'state.patch') {
        const domain = p.payload?.domain
        if (domain === 'canvas') {
          void refreshLayout()
          if (p.payload?.op === 'draft.proposed') {
            setDraftBusy(false)
            setDraftStatusMsg(`已生成 ${p.payload?.patch?.cardCount ?? ''} 张待确认草案卡`)
          } else if (p.payload?.op === 'draft.parse-failed') {
            setDraftBusy(false)
            setDraftStatusMsg(`草案解析失败：${String(p.payload?.patch?.error ?? '')}`)
          }
        } else if (domain === 'lineage') void refreshLineage()
        else if (domain === 'runs') scheduleRuns()
        else if (domain === 'proactive' || domain === 'kb' || domain === 'tasks' || domain === 'persona' || domain === 'silence') {
          refreshStage4Data()
        }
      } else if (p.type === 'event' && p.kind === 'turn.completed') {
        void refreshLineage()
      } else if (p.type === 'ui' && p.payload?.type === 'run.progress') {
        scheduleRuns()
      }
    })
    return () => {
      if (runsTimer !== undefined) window.clearTimeout(runsTimer)
      off()
    }
  }, [active, link, benchGraph, refreshLayout, refreshLineage, refreshExploreData, refreshStage4Data])

  // One-time read-only legacy IndexedDB detector
  useEffect(() => {
    if (!active) return
    const scope = window.voidia?.boardScope
    if (!scope || localStorage.getItem('voidia.synapse.imported.' + scope)) return
    let cancelled = false
    readLegacyIndexedDbBoards(scope).then((boards) => {
      if (cancelled) return
      const nonEmpty = boards.filter((b) => (b?.scene?.notes?.length ?? 0) > 0 || (b?.scene?.strokes?.length ?? 0) > 0)
      setLegacyBoards(nonEmpty)
      setLegacyCount(nonEmpty.length)
    }).catch(() => {})
    return () => { cancelled = true }
  }, [active])

  // Dev/U6 benchmark hook (strictly gated behind --voidia-canvas-bench)
  useEffect(() => {
    if (!active || !window.voidia?.canvasBenchMode) return
    const api = {
      injectGraph(synthetic: SessionGraphLike | null) {
        setBenchGraph(synthetic)
      },
      setCamera(next: { x: number; y: number; zoom: number }) {
        setCamera(next)
      },
      getStats() {
        const root = document.querySelector('.syn-root')
        return {
          mountedCards: document.querySelectorAll('.syn-card').length,
          mode: root?.getAttribute('data-synapse-mode') ?? '',
          camera,
        }
      },
      clear() {
        setBenchGraph(null)
      },
    }
    ;(window as any).__voidiaCanvasBench = api
    return () => {
      if ((window as any).__voidiaCanvasBench === api) delete (window as any).__voidiaCanvasBench
    }
  }, [active, camera])

  const effectiveGraph = benchGraph ?? graph
  const liveRuns = fetchedRuns ?? propRuns ?? []
  const liveTeams = fetchedTeams ?? propTeams ?? []
  const liveKb = fetchedKb ?? propKb ?? null
  const liveProactive = fetchedProactive ?? propProactive ?? null
  const liveContinuity = fetchedContinuity ?? propContinuity ?? null
  const liveTasks = fetchedTasks?.tasks ?? propTasks ?? []
  const liveSessions = propSessions ?? []
  const handoff = liveContinuity?.returnHandoff ?? liveProactive?.returnHandoff ?? null
  const effectiveHandoffOpen = handoffOpen !== null ? handoffOpen : Boolean(handoff?.isCrossDay)
  const starMap = useMemo(
    () => computeStarMapLayout({
      sessions: liveSessions,
      tasks: liveTasks,
      currentSessionId: fetchedTasks?.currentSessionId,
      boundTaskId: fetchedTasks?.boundTaskId,
      kbDocs: liveKb?.docs ?? [],
      kbRelations: liveKb?.relations ?? [],
      runs: liveRuns,
      filter: macroFilter,
    }),
    [liveSessions, liveTasks, fetchedTasks, liveKb, liveRuns, macroFilter],
  )
  const globalLayout = useMemo(
    () => computeGlobalLayout(
      effectiveGraph,
      persistedNodes,
      benchGraph ? undefined : {
        runs: liveRuns,
        teams: liveTeams,
        lineageByNodeId,
        proactive: liveProactive,
        showPriestessNotes: featureFlags.showPriestessNotes,
      },
    ),
    [effectiveGraph, persistedNodes, benchGraph, liveRuns, liveTeams, lineageByNodeId, liveProactive, featureFlags.showPriestessNotes],
  )
  const filtered = useMemo(
    () => filterVisibleSubtree(globalLayout, { focusedBranchId, collapsedNodeIds: collapsedIds }),
    [globalLayout, focusedBranchId, collapsedIds],
  )

  const viewportWorld = useMemo(() => {
    const w = stageSize.width / camera.zoom
    const h = stageSize.height / camera.zoom
    return { x: camera.x - w / 2 - 120, y: camera.y - h / 2 - 120, w: w + 240, h: h + 240 }
  }, [stageSize, camera])

  const priorityIds = useMemo(() => {
    const set = new Set<string>()
    if (selectedNodeId) set.add(selectedNodeId)
    if (hoveredNodeId) set.add(hoveredNodeId)
    return set
  }, [selectedNodeId, hoveredNodeId])

  const selection = useMemo(
    () => selectViewportNodes(filtered.visibleNodes, globalLayout.regionIndex, viewportWorld, camera.zoom, priorityIds),
    [filtered.visibleNodes, globalLayout.regionIndex, viewportWorld, camera.zoom, priorityIds],
  )

  // 6ms frame-budgeted progressive mount scheduler
  useEffect(() => {
    if (!active) return
    const targetIds = selection.nodes.map((n) => n.nodeId)
    const runStep = () => {
      rafRef.current = null
      const plan = planChunkedMount(targetIds, mountedIdsRef.current, performance.now(), 6)
      if (plan.toMount.length === 0 && plan.toUnmount.length === 0) return
      const next = new Set(mountedIdsRef.current)
      for (const id of plan.toUnmount) next.delete(id)
      for (const id of plan.toMount) next.add(id)
      mountedIdsRef.current = next
      setMountedIds(next)
      if (plan.remaining.length > 0) {
        rafRef.current = requestAnimationFrame(runStep)
      }
    }
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
    runStep()
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
    }
  }, [active, selection.nodes])

  const mountedNodes = useMemo(
    () => selection.nodes.filter((n) => mountedIds.has(n.nodeId)),
    [selection.nodes, mountedIds],
  )

  const haloTargetId = hoveredNodeId ?? selectedNodeId
  const halo = useMemo(
    () => computeActiveContextHalo(haloTargetId, effectiveGraph, wires, xray),
    [haloTargetId, effectiveGraph, wires, xray],
  )

  // Priority-0 fetch for selected turn body & clear recompute state on node change
  const selectedLayoutNode = selectedNodeId ? globalLayout.byId.get(selectedNodeId) ?? null : null
  useEffect(() => {
    setRecomputeResult(null)
    setRecomputeCmd('')
    setExpSteerText('')
    if (selectedLayoutNode?.explorationMeta?.artifacts?.[0]) {
      setPromoteSrc(selectedLayoutNode.explorationMeta.artifacts[0].path)
      setPromoteDst(selectedLayoutNode.explorationMeta.artifacts[0].relPath ?? '')
    } else {
      setPromoteSrc('')
      setPromoteDst('')
    }
  }, [selectedNodeId])
  useEffect(() => {
    if (!active || !selectedLayoutNode?.graphNode || !sessionId || benchGraph) {
      setSelectedBody(null)
      return
    }
    const gn = selectedLayoutNode.graphNode
    const key = `${gn.branchId}:${gn.userSeq}`
    const cached = bodyCacheRef.current?.get(key)
    if (cached !== undefined) {
      setSelectedBody(cached)
      return
    }
    setSelectedBody(null)
    loaderRef.current?.enqueue([{ key, branchId: gn.branchId, seq: gn.userSeq, priority: 0 }])
  }, [active, selectedLayoutNode, sessionId, bodyTick, benchGraph])

  // Escape layered close
  useEffect(() => {
    if (!active) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || (e.target as HTMLElement)?.closest?.('input,textarea,select,dialog')) return
      const layer = popEscapeLayer({
        wiring: wireMode !== null,
        contextMenu: false,
        inspector: selectedNodeId !== null,
        selection: selectedNodeId !== null,
        focusBranch: focusedBranchId !== null,
      })
      if (!layer) return
      e.preventDefault()
      if (layer === 'wiring') setWireMode(null)
      else if (layer === 'inspector' || layer === 'selection') onSelectNode(null)
      else if (layer === 'focusBranch') setFocusedBranchId(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active, wireMode, selectedNodeId, focusedBranchId, onSelectNode])

  // Wheel zoom vs native scroll inside card body
  useEffect(() => {
    if (!active) return
    const el = stageRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      const scrollable = (e.target as Element).closest<HTMLElement>('.syn-card-body')
      const action = decideWheelAction({
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        targetCanScrollVertically: !!scrollable,
        deltaY: e.deltaY,
        scrollTop: scrollable?.scrollTop ?? 0,
        scrollHeight: scrollable?.scrollHeight ?? 0,
        clientHeight: scrollable?.clientHeight ?? 0,
      })
      if (action === 'native-scroll') return
      e.preventDefault()
      const factor = Math.exp(-Math.max(-200, Math.min(200, e.deltaY)) * 0.002)
      setCamera((c) => {
        const nextZoom = Math.max(0.18, Math.min(2.5, c.zoom * factor))
        const nextTier = resolveSemanticTierTransition(semanticTier, nextZoom, {
          enableMacroStarMap: featureFlags.enableMacroStarMap,
          isBenchMode: !!benchGraph,
        })
        if (nextTier !== semanticTier) setSemanticTier(nextTier)
        return { ...c, zoom: nextZoom }
      })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [active, semanticTier, featureFlags.enableMacroStarMap, benchGraph])

  const patchCanvas = useCallback(async (ops: any[]) => {
    if (!window.voidia?.canvasLayoutPatch) return false
    const res = await window.voidia.canvasLayoutPatch({
      workspaceKey,
      ...(updatedAtMs !== undefined ? { expectedUpdatedAtMs: updatedAtMs } : {}),
      ops,
    })
    if (!res?.ok) {
      onNotify?.(res?.error || '画布保存失败')
      return false
    }
    await refreshLayout()
    refreshXray()
    return true
  }, [workspaceKey, updatedAtMs, refreshLayout, refreshXray, onNotify])

  const createNote = useCallback(async () => {
    const id = `note:${crypto.randomUUID().slice(0, 8)}`
    const x = Math.round(camera.x - 140)
    const y = Math.round(camera.y - 80)
    await patchCanvas([{
      op: 'node.upsert',
      node: {
        nodeId: id,
        sessionId: sessionId ?? null,
        branchId: branchId || 'main',
        nodeKind: 'note',
        x,
        y,
        w: 280,
        h: 160,
        locked: true,
        color: 0,
        title: '新便签',
        bodyJson: JSON.stringify({ text: '私人草稿（未连线时对模型不可见）' }),
        sensitivity: 'normal',
      },
    }])
    onSelectNode(id)
  }, [camera, sessionId, branchId, patchCanvas, onSelectNode])

  const handleImportLegacy = useCallback(async () => {
    if (legacyBoards.length === 0) return
    const ops = convertLegacyBoardsToPatchOps(legacyBoards, workspaceKey)
    if (ops.length === 0) return
    const ok = await patchCanvas(ops.slice(0, 200))
    if (ok && window.voidia?.boardScope) {
      localStorage.setItem('voidia.synapse.imported.' + window.voidia.boardScope, String(Date.now()))
      setLegacyCount(0)
      setLegacyBoards([])
      onNotify?.(`已只读导入 ${ops.length} 项（原 IndexedDB 未删除）`)
    }
  }, [legacyBoards, workspaceKey, patchCanvas, onNotify])

  const handleCardPointerDown = (e: ReactPointerEvent, node: LayoutNode) => {
    const inBody = !!(e.target as Element).closest('.syn-card-body')
    if (!shouldStartCardDrag({ targetInSelectableBody: inBody, button: e.button })) return
    e.stopPropagation()
    dragRef.current = {
      kind: 'drag-card',
      pointerId: e.pointerId,
      nodeId: node.nodeId,
      startX: e.clientX,
      startY: e.clientY,
      originX: cardPositions[node.nodeId]?.x ?? node.x,
      originY: cardPositions[node.nodeId]?.y ?? node.y,
      curX: cardPositions[node.nodeId]?.x ?? node.x,
      curY: cardPositions[node.nodeId]?.y ?? node.y,
      moved: false,
    }
    stageRef.current?.setPointerCapture(e.pointerId)
  }

  const handleStagePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as Element).closest('.syn-card, .syn-edge-hit, button')) return
    dragRef.current = {
      kind: 'pan',
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: camera.x,
      originY: camera.y,
      moved: false,
    }
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current
    if (!d || d.pointerId !== e.pointerId) return
    if (!d.moved && exceededDragThreshold(d.startX, d.startY, e.clientX, e.clientY)) {
      d.moved = true
    }
    if (!d.moved) return
    const dx = (e.clientX - d.startX) / camera.zoom
    const dy = (e.clientY - d.startY) / camera.zoom
    if (d.kind === 'pan') {
      setCamera((c) => ({ ...c, x: d.originX - dx, y: d.originY - dy }))
    } else {
      d.curX = d.originX + dx
      d.curY = d.originY + dy
      setCardPositions((prev) => ({ ...prev, [d.nodeId]: { x: d.curX, y: d.curY } }))
    }
  }

  const finishDrag = useCallback((kind: 'pointerup' | 'pointercancel' | 'blur') => {
    const d = dragRef.current
    if (!d) return
    dragRef.current = null
    if (d.kind === 'drag-card' && d.moved && decidePointerEndAction(kind, 'drag-card') === 'commit') {
      const node = globalLayout.byId.get(d.nodeId)
      if (node && !benchGraph) {
        void patchCanvas([{
          op: 'node.upsert',
          node: {
            nodeId: node.nodeId,
            sessionId: sessionId ?? null,
            branchId: node.branchId,
            nodeKind: node.nodeKind,
            x: Math.round(d.curX),
            y: Math.round(d.curY),
            locked: true,
          },
        }])
      }
    }
  }, [globalLayout.byId, benchGraph, patchCanvas, sessionId])

  useEffect(() => {
    if (!active) return
    const onBlur = () => finishDrag('blur')
    window.addEventListener('blur', onBlur)
    return () => window.removeEventListener('blur', onBlur)
  }, [active, finishDrag])

  const handleCardClick = async (e: React.MouseEvent, node: LayoutNode) => {
    if (!shouldHandleCardClick({ detail: e.detail, dragged: dragRef.current?.moved ?? false })) return
    if (wireMode) {
      if (wireMode.fromNodeId !== node.nodeId) {
        const wireId = `wire:${crypto.randomUUID().slice(0, 8)}`
        await patchCanvas([{
          op: 'wire.upsert',
          wire: {
            wireId,
            fromNodeId: wireMode.fromNodeId,
            toNodeId: node.nodeId,
            wireKind: wireMode.kind,
            enabled: true,
            label: wireMode.kind === 'context-ref' ? '引用上下文' : null,
          },
        }])
      }
      setWireMode(null)
      return
    }
    onSelectNode(node.nodeId)
  }

  const toggleWireEnabled = async (w: PersistedCanvasWire) => {
    await patchCanvas([{
      op: 'wire.upsert',
      wire: {
        wireId: w.wireId,
        fromNodeId: w.fromNodeId,
        toNodeId: w.toNodeId,
        wireKind: w.wireKind,
        enabled: !w.enabled,
        label: w.label ?? null,
      },
    }])
  }

  // Strictly release ALL DOM when hidden
  if (!active) return null

  const wiredSourceIds = new Set(wires.filter((w) => w.wireKind === 'context-ref' && w.enabled).map((w) => w.fromNodeId))
  const hasHalo = haloTargetId !== null && (halo.ancestorNodeIds.size > 0 || halo.activeWireIds.size > 0)
  const activeBranchObj = Array.isArray(effectiveGraph?.branches)
    ? effectiveGraph!.branches!.find((b: any) => b?.branchId === branchId)
    : undefined

  return (
    <div
      className="syn-root"
      data-synapse-cards={mountedNodes.length}
      data-synapse-mode={selection.mode}
      data-semantic-tier={semanticTier}
      data-halo-active={hasHalo ? 'true' : 'false'}
    >
      <div className="syn-bar">
        {onSwitchToFreeboard && (
          <div className="wb-mode-toggle" role="group" aria-label="画布模式">
            <button type="button" aria-pressed={true}>神经画布</button>
            <button type="button" aria-pressed={false} onClick={onSwitchToFreeboard}>自由白板</button>
          </div>
        )}
        <div className="syn-tier-switch" role="group" aria-label="语义缩放层级">
          {featureFlags.enableMacroStarMap && (
            <button type="button" data-tier="macro" aria-pressed={semanticTier === 'macro'} onClick={() => setSemanticTier('macro')}>
              远景星图
            </button>
          )}
          <button type="button" data-tier="meso" aria-pressed={semanticTier === 'meso'} onClick={() => setSemanticTier('meso')}>
            中景画布
          </button>
          <button
            type="button"
            data-tier="micro"
            aria-pressed={semanticTier === 'micro'}
            onClick={() => {
              if (selectedLayoutNode?.nodeKind === 'artifact' && onOpenArtifactMicro) {
                try {
                  const p = JSON.parse(selectedLayoutNode.bodyJson || '{}')
                  if (typeof p.artifactPath === 'string' && p.artifactPath) {
                    onOpenArtifactMicro({
                      relPath: p.artifactPath,
                      nodeId: selectedLayoutNode.nodeId,
                      ...(typeof p.startLine === 'number' ? { startLine: p.startLine } : {}),
                      ...(typeof p.endLine === 'number' ? { endLine: p.endLine } : {}),
                    })
                    return
                  }
                } catch { /* fallback to branch focus */ }
              }
              setSemanticTier('micro')
              onJumpToLinear(selectedLayoutNode?.graphNode?.branchId ?? branchId)
            }}
          >
            近景专注
          </button>
        </div>
        <button type="button" className="btn-sm" onClick={() => void createNote()}>新建便签</button>
        <button
          type="button"
          className="btn-sm"
          aria-pressed={draftOpen}
          disabled={!sessionId || link !== 'up'}
          onClick={() => { setDraftOpen((v) => !v); setDraftStatusMsg('') }}
        >
          起草方案
        </button>
        <button
          type="button"
          className="btn-sm"
          aria-pressed={wireMode?.kind === 'context-ref'}
          disabled={!selectedNodeId || selectedLayoutNode?.nodeKind === 'priestess_note'}
          title={selectedLayoutNode?.nodeKind === 'priestess_note' ? '普瑞赛斯边注不得连入事实推理上下文' : undefined}
          onClick={() => selectedNodeId && setWireMode((m) => m ? null : { fromNodeId: selectedNodeId, kind: 'context-ref' })}
        >
          {wireMode?.kind === 'context-ref' ? '点击目标卡完成引用连线' : '连入上下文'}
        </button>
        <button
          type="button"
          className="btn-sm"
          aria-pressed={wireMode?.kind === 'visual-only'}
          disabled={!selectedNodeId}
          onClick={() => selectedNodeId && setWireMode((m) => m ? null : { fromNodeId: selectedNodeId, kind: 'visual-only' })}
        >
          视觉连线
        </button>
        {branchId !== 'main' && activeBranchObj?.forkMode === 'readonly-think' && onUpgradeBranch && (
          <>
            <button
              type="button"
              className="btn-sm"
              onClick={() => void onUpgradeBranch(branchId).then(() => onNotify?.(`分支「${branchId}」已升级为写分叉`)).catch((e) => onNotify?.(String(e)))}
            >
              升级为写分叉
            </button>
            <button
              type="button"
              className="btn-sm"
              onClick={() => void onUpgradeBranch(branchId, true).then(() => onNotify?.(`分支「${branchId}」已升级为隔离工作树`)).catch((e) => onNotify?.(String(e)))}
            >
              升级并建工作树
            </button>
          </>
        )}
        {activeBranchObj?.worktreePath && onCleanupWorktree && (
          <span className="syn-badge wt" title={activeBranchObj.worktreePath}>
            WT{activeBranchObj.worktreeReclaimSuggested ? ' · >7天建议回收' : ''}
            {' '}
            <button
              type="button"
              style={{ textDecoration: 'underline', background: 'none', border: 0, cursor: 'pointer', fontSize: 10 }}
              onClick={() => void onCleanupWorktree(branchId).then((r: any) => onNotify?.(r?.removed ? `已回收工作树（改动 ${r?.diff?.changedFiles?.length ?? 0} 个文件）` : '无活跃工作树')).catch((e) => onNotify?.(String(e)))}
            >
              回收
            </button>
          </span>
        )}
        {focusedBranchId && (
          <button type="button" className="btn-sm" onClick={() => setFocusedBranchId(null)}>退出聚焦 ({focusedBranchId})</button>
        )}
        <div className="syn-token-bar" data-testid="syn-token-bar">
          <span>上下文 {halo.tokenBreakdown.total} tok</span>
          <span>· 连线 {halo.tokenBreakdown.wires}</span>
          <span>· 记忆 {halo.tokenBreakdown.memory}</span>
          {halo.droppedWireIds.size > 0 && (
            <span className="dropped">· 已裁切连线: {[...halo.droppedWireIds].join(', ')}</span>
          )}
        </div>
      </div>

      {readonlyBlocked && branchId !== 'main' && onUpgradeBranch && (
        <div className="syn-import-banner" role="alert">
          <span style={{ flex: 1 }}>{readonlyBlocked}</span>
          <button type="button" className="btn-sm" onClick={() => void onUpgradeBranch(branchId).catch((e) => onNotify?.(String(e)))}>升级为写分叉</button>
          <button type="button" className="btn-sm" onClick={() => void onUpgradeBranch(branchId, true).catch((e) => onNotify?.(String(e)))}>升级并建工作树</button>
          {onClearReadonlyBlocked && <button type="button" className="btn-xs" onClick={onClearReadonlyBlocked}>关闭</button>}
        </div>
      )}
      {driftBlock && onResolveDrift && onDismissDrift && (
        <WorkspaceDriftCard
          drift={driftBlock}
          onResolve={onResolveDrift}
          onDismiss={onDismissDrift}
          onRetry={onRetryDrift}
        />
      )}

      {legacyCount > 0 && (
        <div className="syn-import-banner">
          <span>检测到旧自由白板（{legacyCount} 张），可一次性只读导入（不删除原 IndexedDB）。</span>
          <button type="button" className="btn-sm" onClick={() => void handleImportLegacy()}>立即导入</button>
        </div>
      )}
      {layoutError && (
        <div className="syn-import-banner" role="alert">
          <span>画布存储错误（原文件已保留）：{layoutError}</span>
        </div>
      )}

      {draftOpen && (
        <form
          className="syn-import-banner"
          data-testid="syn-draft-form"
          onSubmit={(e) => {
            e.preventDefault()
            if (!draftGoal.trim() || draftBusy || !window.voidia?.draftPropose) return
            setDraftBusy(true)
            setDraftStatusMsg('')
            void window.voidia.draftPropose({
              sessionId: sessionId || undefined,
              workspaceKey,
              sourceBranch: branchId || 'main',
              goal: draftGoal.trim(),
            }).then((res) => {
              if (!res?.ok) {
                setDraftBusy(false)
                setDraftStatusMsg(res?.error || '起草失败')
                return
              }
              setDraftGoal('')
              setDraftOpen(false)
              setDraftBusy(false)
              setDraftStatusMsg('已发起只读方案起草（等待生成 2–4 张虚线草案卡）')
              onNotify?.('已发起只读方案起草')
            }).catch((err) => {
              setDraftBusy(false)
              setDraftStatusMsg(err instanceof Error ? err.message : String(err))
            })
          }}
        >
          <span style={{ fontWeight: 600 }}>只读起草方案</span>
          <input
            value={draftGoal}
            onChange={(e) => setDraftGoal(e.target.value)}
            placeholder="描述目标，生成 2–4 张待确认虚线草案卡（不写盘）…"
            style={{ flex: 1, border: '1px solid var(--line)', padding: '3px 8px', background: 'white', borderRadius: 4 }}
          />
          <button type="submit" className="btn-sm" disabled={draftBusy || !draftGoal.trim()}>
            {draftBusy ? '起草中…' : '生成草案卡'}
          </button>
          <button type="button" className="btn-sm" onClick={() => setDraftOpen(false)}>取消</button>
        </form>
      )}
      {draftStatusMsg && (
        <div className="syn-import-banner" role="status">
          <span style={{ flex: 1 }}>{draftStatusMsg}</span>
          <button type="button" className="btn-xs" onClick={() => setDraftStatusMsg('')}>关闭</button>
        </div>
      )}

      <div className="syn-body">
        {semanticTier === 'macro' && featureFlags.enableMacroStarMap && !benchGraph ? (
          <div className="syn-starmap" data-testid="syn-macro-starmap">
            <div className="syn-starmap-head">
              <b>远景星图</b>
              <div className="syn-tier-switch" role="group" aria-label="知识库过滤">
                {([
                  ['all', `全部 (${liveKb?.docs?.length ?? 0})`],
                  ['alerts', `告警 (${starMap.alertCount})`],
                  ['active', '仅现行'],
                ] as const).map(([key, label]) => (
                  <button key={key} type="button" aria-pressed={macroFilter === key} onClick={() => setMacroFilter(key)}>
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="syn-starmap-grid">
              <section className="syn-starmap-col" aria-label="课题群落">
                {handoff && (
                  <section className="syn-handoff-island" data-testid="syn-handoff-island">
                    <button type="button" className="syn-handoff-toggle" aria-expanded={effectiveHandoffOpen}
                      onClick={() => setHandoffOpen(!effectiveHandoffOpen)}>
                      {handoff.isCrossDay ? '跨天归来交接' : '工作动态'}
                      {handoff.absenceLabel ? ` · ${handoff.absenceLabel}` : ''}
                      <span>{effectiveHandoffOpen ? '−' : '+'}</span>
                    </button>
                    {effectiveHandoffOpen && (
                      <div className="syn-handoff-body">
                        <div>待办 {handoff.openTasks?.length ?? 0}　提醒 {handoff.dueIntents?.length ?? 0}　后台与探索 {handoff.recentBgOrRuns?.length ?? 0}</div>
                        {handoff.openTasks?.map(t=><div key={t.id}>{t.title}</div>)}
                        {handoff.dueIntents?.map(i=><div key={i.intentId}>
                          <time>{new Date(i.fireAtMs).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})}</time>　{i.action}
                        </div>)}
                        <small>撤回 {handoff.kbAlertCounts?.retracted ?? 0} / 冲突 {handoff.kbAlertCounts?.conflicted ?? 0} / 替代 {handoff.kbAlertCounts?.superseded ?? 0}</small>
                        {handoff.pendingPriestessHint && <div>{handoff.pendingPriestessHint.hint}</div>}
                      </div>
                    )}
                  </section>
                )}
                <h3>最近会话 · {starMap.clusters.length}</h3>
                {starMap.clusters.length === 0 ? (
                  <div className="empty">暂无会话群落</div>
                ) : starMap.clusters.map((cl) => (
                  <button
                    key={cl.id}
                    type="button"
                    className="syn-cluster-card"
                    data-cluster-session={cl.sessionId}
                    aria-current={cl.sessionId === sessionId || undefined}
                    disabled={cl.sessionId !== sessionId && !onSelectClusterSession}
                    onClick={() => {
                      if (cl.sessionId !== sessionId) onSelectClusterSession?.(cl.sessionId)
                      else setSemanticTier('meso')
                    }}
                  >
                    <b>{cl.label}</b>
                    <div className="syn-cluster-meta">
                      {cl.sessionId === sessionId && <span>当前会话</span>}
                      {cl.openTaskCount > 0 && <span>待办 {cl.openTaskCount}</span>}
                      {cl.blockedCount > 0 && <span className="syn-badge tomb">阻塞 {cl.blockedCount}</span>}
                      {cl.activeRunCount > 0 && <span className="syn-badge wired">探索 {cl.activeRunCount}</span>}
                    </div>
                  </button>
                ))}
              </section>
              <section className="syn-starmap-col" aria-label="活知识库关系图">
                <h3>活知识库（{starMap.kbNodes.length} 篇 · 关系 {starMap.kbEdges.length} 条）</h3>
                {starMap.kbNodes.length === 0 ? (
                  <div className="empty">当前过滤下无知识库节点</div>
                ) : (
                  <>
                    <div className="syn-kb-grid">
                      {starMap.kbNodes.map((kn) => (
                        <article
                          key={kn.id}
                          className={`syn-kb-node ${kn.status}`}
                          data-kb-node-uri={kn.uri}
                          data-kb-node-status={kn.status}
                        >
                          <div className="syn-kb-node-head">
                            <span className={`syn-kb-badge ${kn.status}`}>
                              {kn.status === 'retracted' ? '已撤回'
                                : kn.status === 'superseded' ? '已替代'
                                  : kn.status === 'conflicted' ? '冲突' : '现行'}
                            </span>
                            <small>v{kn.version} · 权重 {kn.weight.toFixed(2)}</small>
                          </div>
                          <b className={kn.status === 'retracted' ? 'strike' : ''}>{kn.title}</b>
                          <code>{kn.uri}</code>
                          {kn.replacementUri && <div className="syn-kb-rel">→ 替代来源：{kn.replacementUri}</div>}
                          {kn.conflictsWith.length > 0 && <div className="syn-kb-rel">⇄ 冲突：{kn.conflictsWith.join(', ')}</div>}
                        </article>
                      ))}
                    </div>
                    {starMap.kbEdges.length > 0 && (
                      <div className="syn-kb-edge-list" data-testid="syn-kb-edges">
                        {starMap.kbEdges.map((e) => (
                          <div key={e.id} className={`syn-kb-edge-row ${e.kind}`} data-kb-edge-kind={e.kind}>
                            <span className={`syn-kb-badge ${e.kind === 'retracts' ? 'retracted' : e.kind === 'conflicts' ? 'conflicted' : 'superseded'}`}>
                              {e.kind}
                            </span>
                            <code>{e.fromId.slice(3)}</code>
                            <span>{e.kind === 'conflicts' ? '⇄' : '→'}</span>
                            <code>{e.toId.slice(3)}</code>
                            {e.note && <small>{e.note}</small>}
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </section>
            </div>
          </div>
        ) : (
        <div
          ref={stageRef}
          className="syn-stage"
          onPointerDown={handleStagePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={() => finishDrag('pointerup')}
          onPointerCancel={() => finishDrag('pointercancel')}
        >
          <div
            className="syn-world"
            style={{ transform: `scale(${camera.zoom}) translate(${-camera.x}px, ${-camera.y}px)` }}
          >
            <svg className="syn-edges" width="1" height="1">
              {filtered.visibleEdges.map((e) => {
                const a = globalLayout.byId.get(e.fromNodeId)
                const b = globalLayout.byId.get(e.toNodeId)
                if (!a || !b) return null
                const ax = { ...a, ...(cardPositions[a.nodeId] ?? {}) }
                const bx = { ...b, ...(cardPositions[b.nodeId] ?? {}) }
                const onHalo = hasHalo && halo.ancestorNodeIds.has(e.fromNodeId) && halo.ancestorNodeIds.has(e.toNodeId)
                const cls = e.kind === 'fork'
                  ? 'syn-edge-fork'
                  : e.kind === 'synthesis'
                    ? 'syn-edge-synthesis'
                    : e.kind === 'exploration'
                      ? 'syn-edge-exploration'
                      : e.kind === 'draft'
                        ? 'syn-edge-draft'
                        : 'syn-edge-trunk'
                return (
                  <path
                    key={`${e.kind}:${e.fromNodeId}:${e.toNodeId}`}
                    d={edgePath(ax, bx)}
                    className={`${cls}${onHalo ? ' syn-edge-halo' : hasHalo ? ' syn-edge-dim' : ''}`}
                  />
                )
              })}
              {wires.map((w) => {
                const a = globalLayout.byId.get(w.fromNodeId)
                const b = globalLayout.byId.get(w.toNodeId)
                if (!a || !b) return null
                const ax = { ...a, ...(cardPositions[a.nodeId] ?? {}) }
                const bx = { ...b, ...(cardPositions[b.nodeId] ?? {}) }
                const d = edgePath(ax, bx)
                const onHalo = hasHalo && halo.activeWireIds.has(w.wireId)
                const cls = !w.enabled
                  ? 'syn-edge-wire-disabled'
                  : w.wireKind === 'context-ref'
                    ? 'syn-edge-wire-context'
                    : 'syn-edge-wire-visual'
                return (
                  <g key={w.wireId} data-wire-id={w.wireId} data-halo={onHalo ? 'active' : hasHalo ? 'dim' : 'none'}>
                    <path d={d} className={`${cls}${onHalo ? ' syn-edge-halo' : hasHalo ? ' syn-edge-dim' : ''}`} />
                    <path d={d} className="syn-edge-hit" onClick={() => void toggleWireEnabled(w)} />
                  </g>
                )
              })}
            </svg>

            {mountedNodes.map((node) => {
              const pos = cardPositions[node.nodeId]
              const x = pos?.x ?? node.x
              const y = pos?.y ?? node.y
              const isSelected = selectedNodeId === node.nodeId
              const isHaloActive = hasHalo && (halo.ancestorNodeIds.has(node.nodeId) || halo.activeSourceNodeIds.has(node.nodeId))
              const haloState = !hasHalo ? 'none' : isHaloActive ? 'active' : 'dim'
              const hiddenCount = filtered.hiddenDescendantCount.get(node.nodeId) ?? 0
              const gn = node.graphNode
              return (
                <div
                  key={node.nodeId}
                  className="syn-card"
                  data-node-id={node.nodeId}
                  data-node-kind={node.nodeKind}
                  data-exp-kind={node.explorationMeta?.kind}
                  data-draft-status={node.draftMeta?.status}
                  data-priestess-locked={node.priestessMeta ? (node.priestessMeta.locked ? 'true' : 'false') : undefined}
                  data-stale={node.lineage?.stale ? 'true' : 'false'}
                  data-selected={isSelected ? 'true' : 'false'}
                  data-halo={haloState}
                  style={{ left: x, top: y, width: node.w, height: selection.mode === 'overview' ? 54 : node.h }}
                  onPointerDown={(e) => handleCardPointerDown(e, node)}
                  onMouseEnter={() => setHoveredNodeId(node.nodeId)}
                  onMouseLeave={() => setHoveredNodeId((prev) => prev === node.nodeId ? null : prev)}
                  onClick={(e) => void handleCardClick(e, node)}
                  onDoubleClick={() => {
                    if (gn) {
                      setSemanticTier('micro')
                      onJumpToLinear(gn.branchId)
                    } else if (node.nodeKind === 'artifact' && onOpenArtifactMicro) {
                      try {
                        const p = JSON.parse(node.bodyJson || '{}')
                        if (typeof p.artifactPath === 'string' && p.artifactPath) {
                          setSemanticTier('micro')
                          onOpenArtifactMicro({
                            relPath: p.artifactPath,
                            nodeId: node.nodeId,
                            ...(typeof p.startLine === 'number' ? { startLine: p.startLine } : {}),
                            ...(typeof p.endLine === 'number' ? { endLine: p.endLine } : {}),
                          })
                        }
                      } catch { /* ignore */ }
                    }
                  }}
                >
                  {selection.mode === 'overview' ? (
                    <div className="syn-card-overview">
                      {node.lineage?.stale ? '⚠ ' : ''}{gn ? `#${gn.userSeq} ${gn.userPreview || gn.branchId}` : (node.title || node.nodeKind)}
                    </div>
                  ) : (
                    <>
                      <div className="syn-card-head">
                        <b>{gn ? `${gn.branchId} · #${gn.userSeq}` : (node.title || node.nodeKind)}</b>
                        {node.lineage?.stale && (
                          <span
                            className="syn-badge stale"
                            title={node.lineage.rootCauses.map((c) => c.detail || c.path || c.kind).join('；') || '上游证据已变更'}
                          >
                            STALE
                          </span>
                        )}
                        {node.explorationMeta?.kind === 'tombstone' && <span className="syn-badge tomb">墓碑</span>}
                        {node.draftMeta && (
                          <span className={`syn-badge draft ${node.draftMeta.status}`}>
                            {node.draftMeta.status === 'pending' ? 'DRAFT 待确认'
                              : node.draftMeta.status === 'expanded' ? '已展开'
                                : node.draftMeta.status === 'dismissed' ? '已驳回' : '已确认'}
                          </span>
                        )}
                        {node.priestessMeta && (
                          <span className="syn-badge priestess">
                            {node.priestessMeta.locked ? '边注·已锁' : '边注·不改事实'}
                          </span>
                        )}
                        {node.explorationMeta?.kind === 'branch' && node.explorationMeta.status && (
                          <span className="syn-badge">{node.explorationMeta.status}</span>
                        )}
                        {gn && (gn.toolCount ?? 0) > 0 && (
                          <span className={`syn-badge${(gn.toolFailedCount ?? 0) > 0 ? ' err' : ''}`}>工具 {gn.toolCount}</span>
                        )}
                        {gn?.snapshotId && <span className="syn-badge">快照</span>}
                        {node.sensitivity === 'local-only' && <span className="syn-badge local">仅本地</span>}
                        {node.nodeKind === 'note' && (
                          <span className={`syn-badge${wiredSourceIds.has(node.nodeId) ? ' wired' : ''}`}>
                            {wiredSourceIds.has(node.nodeId) ? '已接入' : '仅私人'}
                          </span>
                        )}
                        {gn && (
                          <button
                            type="button"
                            className="syn-badge"
                            title="折叠/展开子树"
                            onClick={(e) => {
                              e.stopPropagation()
                              setCollapsedIds((prev) => {
                                const next = new Set(prev)
                                if (next.has(node.nodeId)) next.delete(node.nodeId)
                                else next.add(node.nodeId)
                                return next
                              })
                            }}
                          >
                            {hiddenCount > 0 ? `+${hiddenCount}` : '−'}
                          </button>
                        )}
                      </div>
                      <div className="syn-card-body">
                        {gn ? (
                          <>
                            <div className="q">{gn.userPreview || ''}</div>
                            <div className="a">{gn.answerPreview || (gn.status === 'running' ? '生成中…' : '')}</div>
                          </>
                        ) : node.explorationMeta?.kind === 'tombstone' ? (
                          <>
                            {(node.explorationMeta.summaryLines ?? []).slice(0, 5).map((line, li) => (
                              <div key={li}>{line}</div>
                            ))}
                            {node.explorationMeta.falsificationCriterion && (
                              <div className="a" style={{ marginTop: 4 }}>证伪：{node.explorationMeta.falsificationCriterion}</div>
                            )}
                          </>
                        ) : node.explorationMeta?.kind === 'branch' ? (
                          <>
                            <div className="q">{node.explorationMeta.angle || '—'}</div>
                            {node.explorationMeta.summary && <div className="a">{node.explorationMeta.summary}</div>}
                          </>
                        ) : node.explorationMeta?.kind === 'team' ? (
                          <div className="a">{node.explorationMeta.summary || node.explorationMeta.status}</div>
                        ) : node.explorationMeta?.kind === 'blackboard' ? (
                          <>
                            {(node.explorationMeta.boardEntries ?? []).slice(-4).map((e, ei) => (
                              <div key={e.entryId ?? ei} style={{ fontSize: 11, marginBottom: 2 }}>
                                <span className="syn-badge" style={{ marginRight: 4 }}>{e.kind || 'entry'}</span>
                                {e.sourceTrust === 'external' && <span className="syn-badge local" style={{ marginRight: 4 }}>external</span>}
                                {e.title || e.content || '—'}
                              </div>
                            ))}
                          </>
                        ) : node.draftMeta ? (
                          <>
                            <div className="q">{node.draftMeta.approach}</div>
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, fontSize: 10, marginTop: 4 }}>
                              <span className={`syn-badge${node.draftMeta.risk === 'high' ? ' err' : ''}`}>风险 {node.draftMeta.risk}</span>
                              <span className="syn-badge">{node.draftMeta.forkMode === 'workspace-write' ? '写分叉' : '只读'}</span>
                              {node.draftMeta.estimatedCost && <span className="syn-badge">{node.draftMeta.estimatedCost}</span>}
                            </div>
                          </>
                        ) : node.priestessMeta ? (
                          node.priestessMeta.locked ? (
                            <div className="a">{node.priestessMeta.hint}</div>
                          ) : (
                            <div className="a">{node.priestessMeta.content}</div>
                          )
                        ) : node.nodeKind === 'artifact' ? (
                          <>
                            {(() => {
                              try {
                                const p = JSON.parse(node.bodyJson || '{}')
                                return (
                                  <>
                                    <div className="q">{String(p.artifactPath ?? node.title ?? '')}{p.startLine ? `:${p.startLine}${p.endLine && p.endLine !== p.startLine ? `-${p.endLine}` : ''}` : ''}</div>
                                    <div className="a">{String(p.excerpt ?? '').slice(0, 260)}</div>
                                  </>
                                )
                              } catch {
                                return parseNoteText(node.bodyJson)
                              }
                            })()}
                          </>
                        ) : (
                          parseNoteText(node.bodyJson)
                        )}
                      </div>
                    </>
                  )}
                </div>
              )
            })}
          </div>

          <div className="syn-zoom-float" role="group" aria-label="画布视图">
            <button type="button" aria-label="缩小" onClick={() => setCamera((c) => {
              const nextZoom = Math.max(0.18, c.zoom * 0.85)
              const nextTier = resolveSemanticTierTransition(semanticTier, nextZoom, { enableMacroStarMap: featureFlags.enableMacroStarMap, isBenchMode: !!benchGraph })
              if (nextTier !== semanticTier) setSemanticTier(nextTier)
              return { ...c, zoom: nextZoom }
            })}>−</button>
            <span>{Math.round(camera.zoom * 100)}%</span>
            <button type="button" aria-label="放大" onClick={() => setCamera((c) => {
              const nextZoom = Math.min(2.5, c.zoom * 1.15)
              const nextTier = resolveSemanticTierTransition(semanticTier, nextZoom, { enableMacroStarMap: featureFlags.enableMacroStarMap, isBenchMode: !!benchGraph })
              if (nextTier !== semanticTier) setSemanticTier(nextTier)
              return { ...c, zoom: nextZoom }
            })}>+</button>
            <button type="button" aria-label="适应窗口" disabled={!filtered.visibleNodes.length} onClick={() => {
              const next = fitCanvas(filtered.visibleNodes,cardPositions,stageSize)
              if (next) {
                setCamera(next)
                setSemanticTier('meso')
                if (next.zoom===.18) onNotify?.('已缩到最小比例，可拖动画布或聚焦单条分支。')
              }
            }}>适应窗口</button>
            <button type="button" aria-label="复位视图" onClick={() => { setCamera({ x: 240, y: 180, zoom: 0.9 }); setSemanticTier('meso') }}>复位</button>
          </div>
        </div>
        )}

        {selectedLayoutNode && (
          <aside className="syn-inspector" aria-label="节点检查器">
            <div className="syn-inspector-head">
              <b>{selectedLayoutNode.graphNode ? `${selectedLayoutNode.graphNode.branchId} · #${selectedLayoutNode.graphNode.userSeq}` : (selectedLayoutNode.title || selectedLayoutNode.nodeKind)}</b>
              <button type="button" onClick={() => onSelectNode(null)}>关闭</button>
            </div>
            <div className="syn-inspector-body">
              {selectedLayoutNode.graphNode ? (
                <>
                  <p><strong>提问：</strong>{selectedBody?.userText ?? selectedLayoutNode.graphNode.userPreview ?? ''}</p>
                  <p style={{ marginTop: 8 }}><strong>回答：</strong>{selectedBody?.answerText ?? selectedLayoutNode.graphNode.answerPreview ?? '加载中…'}</p>
                  {Array.isArray(selectedBody?.process) && selectedBody.process.length > 0 && (
                    <details style={{ marginTop: 8 }}>
                      <summary>工具过程（{selectedBody.process.length}）</summary>
                      {selectedBody.process.map((p: any, idx: number) => (
                        <div key={idx} style={{ fontSize: 11, marginTop: 4 }}>{p.name || p.tool}: {String(p.status || '')}</div>
                      ))}
                    </details>
                  )}
                </>
              ) : selectedLayoutNode.explorationMeta ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div><strong>类型：</strong>{selectedLayoutNode.explorationMeta.kind} · {selectedLayoutNode.explorationMeta.status || '—'}</div>
                  {selectedLayoutNode.explorationMeta.angle && <div><strong>角度：</strong>{selectedLayoutNode.explorationMeta.angle}</div>}
                  {selectedLayoutNode.explorationMeta.summary && <div>{selectedLayoutNode.explorationMeta.summary}</div>}
                  {(selectedLayoutNode.explorationMeta.summaryLines ?? []).slice(0, 5).map((l, i) => (
                    <div key={i} style={{ borderLeft: '2px solid #d47b74', paddingLeft: 6 }}>{l}</div>
                  ))}
                  {selectedLayoutNode.explorationMeta.falsificationCriterion && (
                    <div><strong>证伪条件：</strong>{selectedLayoutNode.explorationMeta.falsificationCriterion}</div>
                  )}
                  {selectedLayoutNode.explorationMeta.kind === 'tombstone' && (
                    <button
                      type="button"
                      className="btn-sm"
                      onClick={() => setWireMode({ fromNodeId: selectedLayoutNode.nodeId, kind: 'context-ref' })}
                    >
                      连入上下文（保留负结果）
                    </button>
                  )}
                  {Array.isArray(selectedLayoutNode.explorationMeta.boardEntries) && selectedLayoutNode.explorationMeta.boardEntries.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}>
                      <strong>共享黑板（{selectedLayoutNode.explorationMeta.boardEntries.length} 条）</strong>
                      {selectedLayoutNode.explorationMeta.boardEntries.map((e, bi) => (
                        <div key={e.entryId ?? bi} style={{ border: '1px solid var(--line)', borderRadius: 4, padding: '4px 6px', fontSize: 11 }}>
                          <div>
                            <span className="syn-badge">#{e.seq ?? bi + 1} {e.kind || 'entry'}</span>
                            {e.sourceTrust === 'external' && <span className="syn-badge local" style={{ marginLeft: 4 }}>external</span>}
                            {e.branchId && <span style={{ marginLeft: 4, color: 'var(--ink-3)' }}>{e.branchId}</span>}
                          </div>
                          {e.title && <div style={{ fontWeight: 600, marginTop: 2 }}>{e.title}</div>}
                          {e.content && <div style={{ marginTop: 2 }}>{e.content}</div>}
                        </div>
                      ))}
                    </div>
                  )}
                  {mutate && selectedLayoutNode.explorationMeta.kind === 'branch' && selectedLayoutNode.explorationMeta.runId && selectedLayoutNode.explorationMeta.branchId && (
                    <div className="syn-recompute-box">
                      {['queued', 'running', 'pending'].includes(selectedLayoutNode.explorationMeta.status ?? '') && (
                        <>
                          <input
                            value={expSteerText}
                            onChange={(e) => setExpSteerText(e.target.value)}
                            placeholder="引导指令（Steer）…"
                            style={{ border: '1px solid var(--line)', padding: '2px 6px' }}
                          />
                          <div style={{ display: 'flex', gap: 6 }}>
                            <button
                              type="button"
                              className="btn-sm"
                              disabled={expBusy || !expSteerText.trim()}
                              onClick={() => {
                                setExpBusy(true)
                                mutate('run.steer', {
                                  runId: selectedLayoutNode.explorationMeta!.runId,
                                  branchId: selectedLayoutNode.explorationMeta!.branchId,
                                  instruction: expSteerText.trim(),
                                }, (err) => {
                                  setExpBusy(false)
                                  if (err) onNotify?.(err)
                                  else { setExpSteerText(''); onNotify?.('已发送探索引导'); refreshExploreData() }
                                })
                              }}
                            >
                              Steer
                            </button>
                            <button
                              type="button"
                              className="btn-sm"
                              disabled={expBusy}
                              onClick={() => {
                                setExpBusy(true)
                                mutate('run.prune', {
                                  runId: selectedLayoutNode.explorationMeta!.runId,
                                  branchId: selectedLayoutNode.explorationMeta!.branchId,
                                  reason: 'pruned from SynapseCanvas',
                                }, (err) => {
                                  setExpBusy(false)
                                  if (err) onNotify?.(err)
                                  else { onNotify?.('已剪枝探索分支'); refreshExploreData() }
                                })
                              }}
                            >
                              Prune
                            </button>
                          </div>
                        </>
                      )}
                      {selectedLayoutNode.explorationMeta.status === 'completed' && (selectedLayoutNode.explorationMeta.artifacts?.length ?? 0) > 0 && (
                        <>
                          <input value={promoteSrc} onChange={(e) => setPromoteSrc(e.target.value)} placeholder="sourcePath" style={{ border: '1px solid var(--line)', padding: '2px 6px' }} />
                          <input value={promoteDst} onChange={(e) => setPromoteDst(e.target.value)} placeholder="destRelPath（可选）" style={{ border: '1px solid var(--line)', padding: '2px 6px' }} />
                          <button
                            type="button"
                            className="btn-sm"
                            disabled={expBusy || !promoteSrc.trim()}
                            onClick={() => {
                              setExpBusy(true)
                              mutate('run.promote', {
                                runId: selectedLayoutNode.explorationMeta!.runId,
                                branchId: selectedLayoutNode.explorationMeta!.branchId,
                                sourcePath: promoteSrc.trim(),
                                ...(promoteDst.trim() ? { destRelPath: promoteDst.trim() } : {}),
                              }, (err) => {
                                setExpBusy(false)
                                if (err) onNotify?.(err)
                                else { onNotify?.('已晋升探索产物'); refreshExploreData() }
                              })
                            }}
                          >
                            Promote 晋升产物
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <>
                  {selectedLayoutNode.draftMeta ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }} data-testid="syn-draft-inspector">
                      <div><strong>状态：</strong>{selectedLayoutNode.draftMeta.status}</div>
                      <div><strong>风险：</strong>{selectedLayoutNode.draftMeta.risk} · <strong>模式：</strong>{selectedLayoutNode.draftMeta.forkMode}</div>
                      {selectedLayoutNode.draftMeta.estimatedCost && <div><strong>估算：</strong>{selectedLayoutNode.draftMeta.estimatedCost}</div>}
                      <div><strong>做法：</strong>{selectedLayoutNode.draftMeta.approach}</div>
                      <pre style={{ margin: 0, padding: 6, border: '1px solid var(--line)', borderRadius: 4, fontSize: 11, whiteSpace: 'pre-wrap' }}>{selectedLayoutNode.draftMeta.prompt}</pre>
                      {selectedLayoutNode.draftMeta.status === 'pending' && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
                          <button
                            type="button"
                            className="btn-sm"
                            onClick={() => {
                              void window.voidia?.draftConfirm?.({
                                sessionId: sessionId || undefined,
                                workspaceKey,
                                nodeId: selectedLayoutNode.nodeId,
                                forkMode: 'readonly-think',
                              }).then((res) => {
                                if (!res?.ok) { onNotify?.(res?.error || '展开失败'); return }
                                onNotify?.(`已展开只读分支 ${res.data?.branchId ?? ''}`)
                                void refreshLayout()
                              })
                            }}
                          >
                            确认展开（只读）
                          </button>
                          <button
                            type="button"
                            className="btn-sm"
                            onClick={() => {
                              void window.voidia?.draftConfirm?.({
                                sessionId: sessionId || undefined,
                                workspaceKey,
                                nodeId: selectedLayoutNode.nodeId,
                                forkMode: 'workspace-write',
                              }).then((res) => {
                                if (!res?.ok) { onNotify?.(res?.error || '展开失败'); return }
                                onNotify?.(`已展开写分叉 ${res.data?.branchId ?? ''}`)
                                void refreshLayout()
                              })
                            }}
                          >
                            确认展开（写分叉）
                          </button>
                          <button
                            type="button"
                            className="btn-sm"
                            onClick={() => {
                              void window.voidia?.draftDismiss?.({
                                workspaceKey,
                                nodeId: selectedLayoutNode.nodeId,
                                reason: 'dismissed from SynapseCanvas',
                              }).then((res) => {
                                if (!res?.ok) { onNotify?.(res?.error || '驳回失败'); return }
                                onNotify?.('已驳回草案卡（零副作用）')
                                void refreshLayout()
                              })
                            }}
                          >
                            驳回
                          </button>
                        </div>
                      )}
                    </div>
                  ) : selectedLayoutNode.priestessMeta ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }} data-testid="syn-priestess-inspector">
                      <div className="syn-badge priestess">{selectedLayoutNode.priestessMeta.locked ? '方案 A 已锁定' : '表达边注 · 不改事实'}</div>
                      <p>{selectedLayoutNode.priestessMeta.locked ? selectedLayoutNode.priestessMeta.hint : selectedLayoutNode.priestessMeta.content}</p>
                      <small style={{ color: 'var(--ink-3)' }}>边注受 SilenceBudget 限流，且物理禁止连入事实推理上下文。</small>
                      {mutate && (
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {selectedLayoutNode.priestessMeta.locked && view !== 'priestess' && (
                            <button
                              type="button"
                              className="btn-sm"
                              onClick={() => {
                                mutate('persona.switch', { preset: 'priestess' }, (err) => {
                                  if (err) { onNotify?.(err); return }
                                  mutate('note.read', { noteId: selectedLayoutNode.priestessMeta!.noteId }, (err2) => {
                                    if (err2) onNotify?.(err2)
                                    else { onNotify?.('已切至普瑞赛斯并解锁边注'); refreshStage4Data() }
                                  })
                                })
                              }}
                            >
                              切人格解锁
                            </button>
                          )}
                          {selectedLayoutNode.priestessMeta.locked && view === 'priestess' && (
                            <button
                              type="button"
                              className="btn-sm"
                              onClick={() => {
                                mutate('note.read', { noteId: selectedLayoutNode.priestessMeta!.noteId }, (err) => {
                                  if (err) onNotify?.(err)
                                  else { onNotify?.('已解锁边注'); refreshStage4Data() }
                                })
                              }}
                            >
                              解锁阅读
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn-sm"
                            onClick={() => {
                              mutate('note.dismiss', { noteId: selectedLayoutNode.priestessMeta!.noteId }, (err) => {
                                if (err) onNotify?.(err)
                                else { onNotify?.('已忽略边注'); onSelectNode(null); refreshStage4Data() }
                              })
                            }}
                          >
                            忽略
                          </button>
                        </div>
                      )}
                    </div>
                  ) : selectedLayoutNode.nodeKind === 'artifact' ? (
                    (() => {
                      let parsed: Record<string, unknown> = {}
                      try { parsed = JSON.parse(selectedLayoutNode.bodyJson || '{}') } catch { parsed = {} }
                      const artPath = typeof parsed.artifactPath === 'string' ? parsed.artifactPath : (selectedLayoutNode.title || '')
                      const lineTag = typeof parsed.startLine === 'number'
                        ? `:${parsed.startLine}${typeof parsed.endLine === 'number' && parsed.endLine !== parsed.startLine ? `-${parsed.endLine}` : ''}`
                        : ''
                      const excerpt = typeof parsed.excerpt === 'string' ? parsed.excerpt : parseNoteText(selectedLayoutNode.bodyJson)
                      return (
                        <div data-testid="syn-artifact-preview" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          {artPath && <div style={{ fontSize: 11 }}><strong>文件：</strong><code>{artPath}{lineTag}</code></div>}
                          <pre style={{ margin: 0, padding: 8, border: '1px solid var(--line)', borderRadius: 6, background: '#f8fafc', fontSize: 11, maxHeight: 200, overflow: 'auto', whiteSpace: 'pre-wrap' }}>{excerpt || '（无摘录）'}</pre>
                        </div>
                      )
                    })()
                  ) : (
                    <textarea
                      key={selectedLayoutNode.nodeId}
                      style={{ width: '100%', minHeight: 120, border: '1px solid var(--line)', padding: 6 }}
                      defaultValue={parseNoteText(selectedLayoutNode.bodyJson)}
                      onBlur={(e) => {
                        const nextText = e.target.value
                        void patchCanvas([{
                          op: 'node.upsert',
                          node: {
                            nodeId: selectedLayoutNode.nodeId,
                            sessionId: sessionId ?? null,
                            branchId: selectedLayoutNode.branchId,
                            nodeKind: selectedLayoutNode.nodeKind,
                            title: nextText.split(/\r?\n/, 1)[0]?.slice(0, 80) || selectedLayoutNode.title || '便签',
                            bodyJson: JSON.stringify({ text: nextText }),
                          },
                        }])
                      }}
                    />
                  )}
                  {(selectedLayoutNode.nodeKind === 'artifact' || selectedLayoutNode.lineage?.stale) && (
                    <div className="syn-recompute-box" data-testid="syn-recompute-drawer">
                      <div>
                        <b>血缘状态：</b>
                        <span className={`syn-badge${selectedLayoutNode.lineage?.stale ? ' stale' : ''}`}>
                          {selectedLayoutNode.lineage?.freshness ?? 'unverified'}
                        </span>
                      </div>
                      {selectedLayoutNode.lineage?.artifactPath && (
                        <div style={{ fontSize: 11 }}>路径：<code>{selectedLayoutNode.lineage.artifactPath}</code></div>
                      )}
                      {selectedLayoutNode.lineage?.recordedSha256 && (
                        <div style={{ fontSize: 11, wordBreak: 'break-all' }}>
                          哈希：<code>{selectedLayoutNode.lineage.recordedSha256.slice(0, 12)}</code> → <code>{(selectedLayoutNode.lineage.currentSha256 ?? '—').slice(0, 12)}</code>
                        </div>
                      )}
                      {(selectedLayoutNode.lineage?.rootCauses?.length ?? 0) > 0 && (
                        <div style={{ fontSize: 11, color: '#92400e' }}>
                          根因：{selectedLayoutNode.lineage!.rootCauses.map((c) => c.detail || c.path || c.kind).join('；')}
                        </div>
                      )}
                      {selectedLayoutNode.lineage?.artifactPath && window.voidia?.lineageRecompute && (
                        <form
                          style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}
                          onSubmit={(e) => {
                            e.preventDefault()
                            const target = selectedLayoutNode.lineage?.artifactPath
                            if (!target || !recomputeCmd.trim() || recomputeBusy) return
                            setRecomputeBusy(true)
                            setRecomputeResult(null)
                            void window.voidia!.lineageRecompute({
                              target,
                              command: recomputeCmd.trim(),
                              keepIsolated: true,
                              ...(selectedLayoutNode.lineage?.taskId ? { taskId: selectedLayoutNode.lineage.taskId } : {}),
                            }).then((res) => {
                              if (!res.ok) setRecomputeResult({ ok: false, error: res.error || '隔离重算失败' })
                              else setRecomputeResult(res.data)
                            }).catch((err) => {
                              setRecomputeResult({ ok: false, error: err instanceof Error ? err.message : String(err) })
                            }).finally(() => setRecomputeBusy(false))
                          }}
                        >
                          <label style={{ fontSize: 11 }}>隔离重算命令（仅由您显式填写并确认）：</label>
                          <input
                            value={recomputeCmd}
                            onChange={(e) => setRecomputeCmd(e.target.value)}
                            placeholder="例如：node recompute.js"
                            style={{ border: '1px solid var(--line)', padding: '3px 6px', fontSize: 11 }}
                          />
                          <button type="submit" className="btn-sm" disabled={recomputeBusy || !recomputeCmd.trim()}>
                            {recomputeBusy ? '正在隔离重算…' : '隔离重算并对比 Diff'}
                          </button>
                        </form>
                      )}
                      {recomputeResult && (
                        <div style={{ fontSize: 11, marginTop: 4 }}>
                          <div>
                            结果：{recomputeResult.ok ? '成功' : '失败'}
                            {' · '}主工作区未改动：{recomputeResult.mainWorkspaceUnchanged ? '是' : '否'}
                          </div>
                          {recomputeResult.oldSha256 && (
                            <div>SHA：<code>{String(recomputeResult.oldSha256).slice(0, 12)}</code> → <code>{String(recomputeResult.newSha256 ?? '—').slice(0, 12)}</code></div>
                          )}
                          {recomputeResult.isolatedDir && <div style={{ wordBreak: 'break-all' }}>隔离目录：<code>{recomputeResult.isolatedDir}</code></div>}
                          {recomputeResult.error && <div style={{ color: '#b3261e' }}>{recomputeResult.error}</div>}
                          {Array.isArray(recomputeResult.numericDiffs) && recomputeResult.numericDiffs.length > 0 && (
                            <table className="syn-diff-table">
                              <thead><tr><th>路径</th><th>旧值</th><th>新值</th><th>Δ</th></tr></thead>
                              <tbody>
                                {recomputeResult.numericDiffs.map((d: any, di: number) => (
                                  <tr key={di}>
                                    <td>{d.path}</td>
                                    <td>{d.oldValue ?? '—'}</td>
                                    <td>{d.newValue ?? '—'}</td>
                                    <td>{d.delta ?? '—'}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
            {selectedLayoutNode.graphNode && (
              <div className="syn-inspector-actions">
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button type="button" className="btn-sm" onClick={() => onJumpToLinear(selectedLayoutNode.graphNode!.branchId)}>跳回线性对话</button>
                  <button type="button" className="btn-sm" onClick={() => setFocusedBranchId(selectedLayoutNode.graphNode!.branchId)}>聚焦分支</button>
                  <button
                    type="button"
                    className="btn-sm"
                    onClick={() => {
                      const gn = selectedLayoutNode.graphNode!
                      void onFork({ atSeq: gn.answerSeq ?? gn.userSeq, sourceBranch: gn.branchId, mode: 'readonly-think' })
                    }}
                  >
                    只读分叉
                  </button>
                  <button
                    type="button"
                    className="btn-sm"
                    onClick={() => {
                      const gn = selectedLayoutNode.graphNode!
                      void onFork({ atSeq: gn.answerSeq ?? gn.userSeq, sourceBranch: gn.branchId, mode: 'workspace-write' })
                    }}
                  >
                    写分叉
                  </button>
                </div>
                {phase === 'running' && (
                  <form style={{ display: 'flex', gap: 4 }} onSubmit={(e) => { e.preventDefault(); if (!steerText.trim()) return; void onSteer(steerText.trim()).then(() => setSteerText('')) }}>
                    <input value={steerText} onChange={(e) => setSteerText(e.target.value)} placeholder="运行中纠偏…" style={{ flex: 1, border: '1px solid var(--line)', padding: '2px 6px' }} />
                    <button type="submit" className="btn-sm">Steer</button>
                  </form>
                )}
                {selectedLayoutNode.graphNode.branchId !== 'main' && (
                  <form style={{ display: 'flex', gap: 4 }} onSubmit={(e) => { e.preventDefault(); if (!synthText.trim()) return; void onSynthesize(synthText.trim(), [selectedLayoutNode.graphNode!.answerSeq ?? selectedLayoutNode.graphNode!.userSeq]).then(() => setSynthText('')) }}>
                    <input value={synthText} onChange={(e) => setSynthText(e.target.value)} maxLength={500} placeholder="提炼结论回主干…" style={{ flex: 1, border: '1px solid var(--line)', padding: '2px 6px' }} />
                    <button type="submit" className="btn-sm">回流</button>
                  </form>
                )}
              </div>
            )}
          </aside>
        )}
      </div>
    </div>
  )
}
