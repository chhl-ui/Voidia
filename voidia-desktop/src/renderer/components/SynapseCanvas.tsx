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
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type Dispatch,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
  type SetStateAction,
} from 'react'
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
  type PersistedCanvasWire,
  type SessionGraphLike,
} from '../lib/canvasLayout'
import { shouldHandleCardClick } from '../lib/canvasGestures'
import {
  computeStarMapLayout,
  fitCanvas,
  resolveSemanticTierTransition,
  type SemanticTier,
  type StarMapFilter,
} from '../lib/semanticZoom'
import {
  branchTone, cameraForNode, keepNodeInView,
  restoreScope, sessionPeers, turnLinks, type LocatorOrigin,
} from '../lib/neuralView'
import { useSynapseData } from '../lib/useSynapseData'
import { useSynapseGestures } from '../lib/useSynapseGestures'
import type { WhiteboardSynapseProps } from './WhiteboardPanel'
import { SessionCompare } from './SessionCompare'
import { Icon } from './Icon'
import { SynapseCard } from './SynapseCard'
import { SynapseInspector } from './SynapseInspector'
import { SynapseEdgeLayer, SynapseZoomFloat, canvasZoomStep } from './SynapseStageLayer'
import { SynapseStarMap } from './SynapseStarMap'
import { SynapseToolbar } from './SynapseToolbar'
import { CaptureContext } from '../lib/useDesk'
import { ProjectContext } from '../lib/useResearch'
import { AtlasContext } from '../lib/atlasContext'
import { graphTurns } from '../lib/research'

interface SynapseCanvasProps extends Omit<WhiteboardSynapseProps,'canvasLayoutSupported'> {
  compact: boolean
  setCompact: (next:boolean)=>void
  active: boolean
  onSwitchToFreeboard?: () => void
  semanticTier: SemanticTier
  onSetSemanticTier: Dispatch<SetStateAction<SemanticTier>>
  camera: { x: number; y: number; zoom: number }
  locatorOrigin: LocatorOrigin | null
  onSetLocatorOrigin: (value: LocatorOrigin | null) => void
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

export function SynapseCanvas({
  active,
  workspaceKey,
  sessionId,
  link,
  graph,
  branchId,
  phase,
  selectedNodeId,
  revealSource,consumeSource,
  onSelectNode,
  onJumpToLinear,
  onSteer,
  onFork,
  onSynthesize,
  compact,
  setCompact,
  frozenBranches,
  setBranchFrozen,
  branchBusy,
  projectById,
  onSwitchToFreeboard,
  onNotify,
  runs: propRuns,
  teams: propTeams,
  sessions: propSessions,
  tasks: propTasks,
  kb: propKb,
  proactive: propProactive,
  continuity: propContinuity,
  view = 'prts',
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
  locatorOrigin,
  onSetLocatorOrigin,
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
  const rafRef = useRef<number | null>(null)
  const mountedIdsRef = useRef<Set<string>>(new Set())

  const [stageSize, setStageSize] = useState({ width: 960, height: 640 })
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null)
  const [wireMode, setWireMode] = useState<{ fromNodeId: string; kind: 'context-ref' | 'visual-only' } | null>(null)
  const [benchGraph, setBenchGraph] = useState<SessionGraphLike | null>(null)
  const [mountedIds, setMountedIds] = useState<Set<string>>(() => new Set())
  const [cardPositions, setCardPositions] = useState<Record<string, { x: number; y: number }>>({})
  const [comparing, setComparing] = useState(false)
  const [reveal, setReveal] = useState<{nodeId?:string;branchId?:string} | null>(null)
  const [bodyTick, setBodyTick] = useState(0)
  const [loadedBody, setSelectedBody] = useState<{id:string;body:any}|null>(null)
  const selectedBody = loadedBody?.id === selectedNodeId ? loadedBody?.body : null
  const capture=useContext(CaptureContext)
  const projectActions=useContext(ProjectContext)
  const atlas=useContext(AtlasContext)
  const evidenceTurn=useMemo(()=>projectActions && selectedNodeId && graph?.sessionId===sessionId?
    graphTurns(sessionId,graph).find(t=>t.node===selectedNodeId):null,[projectActions,selectedNodeId,sessionId,graph])
  useEffect(()=>{
    if(revealSource?.session===sessionId && revealSource){
      setReveal({nodeId:revealSource.node})
      consumeSource?.()
    }
  },[revealSource,sessionId])
  const inspectRequest = useRef<string|null>(null)
  // Stage 4: Return Handoff toggle & Dashed Drafts form
  const [handoffOpen, setHandoffOpen] = useState<boolean | null>(null)
  const [draftOpen, setDraftOpen] = useState(false)
  const [draftGoal, setDraftGoal] = useState('')
  const [draftBusy, setDraftBusy] = useState(false)
  const [draftStatusMsg, setDraftStatusMsg] = useState('')

  const handleDraftProposed = useCallback((cardCount: unknown) => {
    setDraftBusy(false)
    setDraftStatusMsg(`已生成 ${cardCount ?? ''} 张待确认草案卡`)
  }, [])
  const handleDraftParseFailed = useCallback((error: unknown) => {
    setDraftBusy(false)
    setDraftStatusMsg(`草案解析失败：${String(error ?? '')}`)
  }, [])

  const {
    persistedNodes,
    wires,
    xray,
    legacyCount,
    layoutError,
    layoutReady,
    lineageByNodeId,
    fetchedRuns,
    fetchedTeams,
    fetchedKb,
    fetchedProactive,
    fetchedContinuity,
    fetchedTasks,
    refreshLayout,
    refreshExploreData,
    refreshStage4Data,
    patchCanvas,
    handleImportLegacy,
  } = useSynapseData({
    active,
    link,
    workspaceKey,
    sessionId,
    benchGraph,
    cameraTouchedRef,
    hydratedScopeRef,
    setCamera,
    setFocusedBranchId,
    onNotify,
    onDraftProposed: handleDraftProposed,
    onDraftParseFailed: handleDraftParseFailed,
  })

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

  // If macro star map flag is turned off while in macro tier, cleanly fall back to meso
  useEffect(() => {
    if (!featureFlags.enableMacroStarMap && semanticTier === 'macro') {
      setSemanticTier('meso')
    }
  }, [featureFlags.enableMacroStarMap, semanticTier])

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
      benchGraph ? {compact} : {
        compact,
        runs: liveRuns,
        teams: liveTeams,
        lineageByNodeId,
        proactive: liveProactive,
        showPriestessNotes: featureFlags.showPriestessNotes,
      },
    ),
    [effectiveGraph, persistedNodes, benchGraph, liveRuns, liveTeams, lineageByNodeId, liveProactive, featureFlags.showPriestessNotes, compact],
  )
  const filtered = useMemo(
    () => filterVisibleSubtree(globalLayout, {
      focusedBranchId:globalLayout.branchLane.has(focusedBranchId) ? focusedBranchId : null,
      collapsedNodeIds:collapsedIds,
    }),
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

  // Preserve the user's viewpoint when opening a detail panel or following a link.
  const selectedLayoutNode = selectedNodeId ? globalLayout.byId.get(selectedNodeId) ?? null : null
  const stageBounds = () => ({
    width:stageRef.current?.clientWidth || stageSize.width,
    height:stageRef.current?.clientHeight || stageSize.height,
  })
  useLayoutEffect(()=>{
    // On a new canvas frame small forks together, leaving a readable scale
    // on long histories. Never override a user camera or a saved view.
    if (!layoutReady || benchGraph || !stageRef.current || cameraTouchedRef.current ||
        hydratedScopeRef.current || globalLayout.branchLane.size<2 || selectedNodeId) return
    const bounds = stageBounds()
    const fit = fitCanvas(filtered.visibleNodes,cardPositions,bounds)
    if (fit && fit.zoom>=.64 && (fit.x!==camera.x || fit.y!==camera.y || fit.zoom!==camera.zoom)) setCamera(fit,false)
  },[layoutReady,stageSize,globalLayout,filtered,benchGraph])
  useLayoutEffect(()=>{
    if (!selectedLayoutNode || inspectRequest.current!==selectedNodeId) return
    inspectRequest.current = null
    setCamera(keepNodeInView(selectedLayoutNode,cardPositions[selectedNodeId],camera,stageBounds()))
  },[selectedNodeId])
  const branchIndex = useMemo(() => {
    const lanes = new Map<string,{last:LayoutNode;count:number}>()
    const origins = new Map<string, LayoutNode>()
    const expandable = new Set<string>()
    for (const node of globalLayout.nodes) {
      if (!node.graphNode && node.nodeKind!=='branch_start') continue
      const id = node.branchId
      const prev = lanes.get(id)
      const last = (prev?.last.graphNode?.userSeq ?? -1) > (node.graphNode?.userSeq ?? -1) ? prev.last : node
      lanes.set(id,{last,count:(prev?.count ?? 0)+Number(!!node.graphNode)})
    }
    for (const edge of globalLayout.edges) {
      if (edge.kind==='fork') origins.set(edge.toNodeId,globalLayout.byId.get(edge.fromNodeId))
      if (edge.kind==='fork' || edge.kind==='trunk') expandable.add(edge.fromNodeId)
    }
    return {lanes,origins,expandable}
  },[globalLayout])
  const links = useMemo(()=>selectedLayoutNode ? turnLinks(globalLayout,selectedNodeId) : [],[globalLayout,selectedNodeId,selectedLayoutNode])
  const navigateTo = (node:LayoutNode,remember=true) => {
    if (wireMode) return
    if (remember) {
      const origin = locatorOrigin ?? {camera,selectedId:selectedNodeId}
      if (!origin.scope) onSetLocatorOrigin({...origin,scope:{focusedBranchId,collapsedIds}})
    }
    if (!filtered.visibleNodeIds.has(node.nodeId)) {
      const scope = restoreScope(globalLayout,node.nodeId,focusedBranchId,collapsedIds)
      setFocusedBranchId(scope.focusedBranchId)
      setCollapsedIds(scope.collapsedIds)
    }
    setHoveredNodeId(null)
    setCamera(cameraForNode(node,cardPositions[node.nodeId], Math.min(camera.zoom,1.25)))
    onSelectNode(node.nodeId)
    setSemanticTier('meso')
  }
  const startBranch = useRef<string|null>(null)
  useEffect(()=>{
    // Replace a selected empty start with the first real answer when it arrives.
    const id = startBranch.current
    startBranch.current = selectedLayoutNode?.nodeKind==='branch_start' ? selectedLayoutNode.branchId : null
    if (id && selectedNodeId===`start:${sessionId}:${id}` && !selectedLayoutNode) {
      const target = branchIndex.lanes.get(id)?.last
      if (target?.graphNode) navigateTo(target,false)
    } else if (selectedLayoutNode && !filtered.visibleNodeIds.has(selectedNodeId)) {
      onSelectNode(null)
    }
  },[selectedNodeId,selectedLayoutNode,filtered])
  // Follow the receipt after the authoritative graph refresh, never invent a
  // turn, a merge, or a branch based on a pending request.
  useEffect(()=>{
    if (!reveal) return
    const target = reveal.nodeId ? globalLayout.byId.get(reveal.nodeId) : branchIndex.lanes.get(reveal.branchId)?.last
    if (target) {
      navigateTo(target)
      setReveal(null)
    }
  },[reveal,globalLayout])
  useEffect(()=>{
    if (!reveal) return
    const timer = window.setTimeout(()=>{ setReveal(null); onNotify?.('画布尚未收到更新，请刷新后核对分支') },8000)
    return ()=>window.clearTimeout(timer)
  },[reveal])
  const densityAnchor = useRef<string|null>(null)
  useLayoutEffect(()=>{
    const anchor = globalLayout.byId.get(densityAnchor.current)
    if (!anchor) return
    densityAnchor.current = null
    const pos = cardPositions[anchor.nodeId] ?? anchor
    setCamera(c=>({...c,x:pos.x+anchor.w/2,y:pos.y+anchor.h/2}))
  },[compact])
  useEffect(() => {
    if (!active || !selectedLayoutNode?.graphNode || !sessionId || benchGraph) {
      setSelectedBody(null)
      return
    }
    const gn = selectedLayoutNode.graphNode
    const key = `${gn.branchId}:${gn.userSeq}`
    const cached = bodyCacheRef.current?.get(key)
    if (cached !== undefined) {
      setSelectedBody({id:gn.nodeId,body:cached})
      return
    }
    setSelectedBody(null)
    loaderRef.current?.enqueue([{ key, branchId: gn.branchId, seq: gn.userSeq, priority: 0 }])
  }, [active, selectedLayoutNode, sessionId, bodyTick, benchGraph])

  const {
    draggedRef,
    handleCardPointerDown,
    handleStagePointerDown,
    handlePointerMove,
    finishDrag,
  } = useSynapseGestures({
    active,
    stageRef,
    camera,
    setCamera,
    semanticTier,
    setSemanticTier,
    enableMacroStarMap: featureFlags.enableMacroStarMap,
    benchGraph,
    wireMode,
    setWireMode,
    selectedNodeId,
    onSelectNode,
    focusedBranchId,
    setFocusedBranchId,
    cardPositions,
    setCardPositions,
    byId: globalLayout.byId,
    persistedNodes,
    sessionId,
    patchCanvas,
    onNotify,
  })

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

  const handleCardClick = async (e: React.MouseEvent, node: LayoutNode) => {
    if (!shouldHandleCardClick({ detail: e.detail, dragged: e.detail>0 && draggedRef.current })) return
    if (wireMode) {
      if (node.nodeKind === 'branch_start') { onNotify?.('分支起点不能连线，请选择一个对话节点'); return }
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
    if (node.graphNode || node.nodeKind==='branch_start') inspectRequest.current = node.nodeId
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
  const activeFrozen = frozenBranches.has(branchId)
  const draftFrozen = frozenBranches.has(selectedLayoutNode?.draftMeta?.sourceBranch)
  const blocked = branchBusy || phase!=='idle' || !!wireMode
  const current = liveSessions.find(s=>s.sessionId===sessionId)
  const peers = sessionPeers(liveSessions,projectById,sessionId)
  const project = projectById?.get(sessionId)
  const isStart = selectedLayoutNode?.nodeKind === 'branch_start'
  const branchSelected = !!selectedLayoutNode?.graphNode || isStart
  const selectedBranch = selectedLayoutNode?.branchId
  const tone = (id:string) => branchTone(globalLayout.branchLane.get(id) ?? 0)

  const handleCardDoubleClick = (event: ReactMouseEvent, node: LayoutNode) => {
    if ((event.target as Element).closest('button') || draggedRef.current) return
    const gn = node.graphNode
    const start = node.nodeKind === 'branch_start'
    if (gn || start) {
      if (blocked) return
      setSemanticTier('micro')
      onJumpToLinear(node.branchId)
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
  }

  const handleToggleCollapse = (nodeId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev)
      if (next.has(nodeId)) next.delete(nodeId)
      else next.add(nodeId)
      return next
    })
  }

  const submitDraftProposal = () => {
    if (!draftGoal.trim() || draftBusy || activeFrozen || !window.voidia?.draftPropose) return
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
  }

  return (
    <div
      className="syn-root"
      data-synapse-cards={mountedNodes.length}
      data-synapse-mode={selection.mode}
      data-semantic-tier={semanticTier}
      data-compact={compact}
      data-halo-active={hasHalo ? 'true' : 'false'}
    >
      <SynapseToolbar
        workspaceKey={workspaceKey}
        sessionId={sessionId}
        link={link}
        branchId={branchId}
        semanticTier={semanticTier}
        onSetSemanticTier={setSemanticTier}
        enableMacroStarMap={featureFlags.enableMacroStarMap}
        onSwitchToFreeboard={onSwitchToFreeboard}
        blocked={blocked}
        selectedLayoutNode={selectedLayoutNode}
        selectedNodeId={selectedNodeId}
        isStart={isStart}
        branchSelected={branchSelected}
        selectedBranch={selectedBranch}
        onOpenArtifactMicro={onOpenArtifactMicro}
        onJumpToLinear={onJumpToLinear}
        atlas={atlas}
        visibleNodes={filtered.visibleNodes}
        cardPositions={cardPositions}
        camera={camera}
        locatorOrigin={locatorOrigin}
        onSetLocatorOrigin={onSetLocatorOrigin}
        onMoveCamera={setCamera}
        onSelectNode={onSelectNode}
        onRestoreLocator={({ scope, selectedId }) => {
          if (scope) {
            setFocusedBranchId(scope.focusedBranchId)
            setCollapsedIds(scope.collapsedIds)
          }
          onSelectNode(selectedId && globalLayout.byId.has(selectedId) ? selectedId : null)
        }}
        wireMode={wireMode}
        onSetWireMode={setWireMode}
        onCreateNote={() => void createNote()}
        draftOpen={draftOpen}
        onToggleDraftOpen={() => { setDraftOpen((v) => !v); setDraftStatusMsg('') }}
        draftGoal={draftGoal}
        onSetDraftGoal={setDraftGoal}
        draftBusy={draftBusy}
        onSubmitDraft={submitDraftProposal}
        onCloseDraft={() => setDraftOpen(false)}
        draftStatusMsg={draftStatusMsg}
        onClearDraftStatus={() => setDraftStatusMsg('')}
        activeFrozen={activeFrozen}
        focusedBranchId={focusedBranchId}
        onExitFocusedBranch={() => setFocusedBranchId(null)}
        halo={halo}
        readonlyBlocked={readonlyBlocked}
        onUpgradeBranch={onUpgradeBranch}
        onClearReadonlyBlocked={onClearReadonlyBlocked}
        driftBlock={driftBlock}
        frozenBranches={frozenBranches}
        onResolveDrift={onResolveDrift}
        onDismissDrift={onDismissDrift}
        onRetryDrift={onRetryDrift}
        legacyCount={legacyCount}
        onImportLegacy={() => void handleImportLegacy()}
        layoutError={layoutError}
        onNotify={onNotify}
        project={project}
        currentSession={current}
        peerCount={peers.length}
        onOpenCompare={() => setComparing(true)}
        branchLaneIds={[...globalLayout.branchLane.keys()]}
        branchLanes={branchIndex.lanes}
        toneOf={tone}
        onNavigateTo={navigateTo}
        collapsedCount={collapsedIds.size}
        onExpandAll={() => setCollapsedIds(new Set())}
        compact={compact}
        onToggleCompact={() => {
          densityAnchor.current = selectedLayoutNode?.nodeId ?? mountedNodes.reduce<LayoutNode | null>((best, n) => {
            const distance = (a: LayoutNode) => Math.hypot(a.x + a.w / 2 - camera.x, a.y + a.h / 2 - camera.y)
            return !best || distance(n) < distance(best) ? n : best
          }, null)?.nodeId ?? null
          onSetLocatorOrigin(null)
          setCompact(!compact)
        }}
      />
      {comparing && current && project!==undefined &&
        <SessionCompare project={project} current={current} peers={peers} graph={effectiveGraph}
          locate={id=>{setComparing(false);const n=globalLayout.byId.get(id);if(n) navigateTo(n)}}
          open={onSelectClusterSession} close={()=>setComparing(false)} />}

      <div className="syn-body">
        {semanticTier === 'macro' && featureFlags.enableMacroStarMap && !benchGraph ? (
          <SynapseStarMap
            starMap={starMap}
            kbDocCount={liveKb?.docs?.length ?? 0}
            macroFilter={macroFilter}
            onSetMacroFilter={setMacroFilter}
            handoff={handoff}
            handoffOpen={effectiveHandoffOpen}
            onToggleHandoff={() => setHandoffOpen(!effectiveHandoffOpen)}
            sessionId={sessionId}
            onSelectClusterSession={onSelectClusterSession}
            onEnterMeso={() => setSemanticTier('meso')}
          />
        ) : (
        <div
          ref={stageRef}
          className="syn-stage"
          onPointerDown={handleStagePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={() => finishDrag('pointerup')}
          onPointerCancel={() => finishDrag('pointercancel')}
        >
          {!filtered.visibleNodes.length && layoutReady && <div className="syn-empty">
            <Icon name="nodes" size={30}/>
            <b>{effectiveGraph?'此会话还没有对话节点':'服务尚未提供会话图'}</b>
            {effectiveGraph && <button type="button" className="link" disabled={blocked} onClick={()=>onJumpToLinear(branchId)}>进入对话</button>}
            {peers.length>0 && <button type="button" className="link" onClick={()=>setComparing(true)}>查看同项目会话</button>}
          </div>}
          <div
            className="syn-world"
            style={{ '--syn-zoom': camera.zoom, transform: `scale(${camera.zoom}) translate(${-camera.x}px, ${-camera.y}px)` } as CSSProperties}
          >
            <SynapseEdgeLayer
              visibleEdges={filtered.visibleEdges}
              visibleNodeIds={filtered.visibleNodeIds}
              byId={globalLayout.byId}
              wires={wires}
              cardPositions={cardPositions}
              selectionMode={selection.mode}
              haloTargetId={haloTargetId}
              hasHalo={hasHalo}
              halo={halo}
              toneOf={tone}
              onToggleWire={(w) => void toggleWireEnabled(w)}
            />

            {mountedNodes.map((node) => {
              const pos = cardPositions[node.nodeId]
              const isHaloActive = hasHalo && (halo.ancestorNodeIds.has(node.nodeId) || halo.activeSourceNodeIds.has(node.nodeId))
              const gn = node.graphNode
              const start = node.nodeKind === 'branch_start'
              return (
                <SynapseCard
                  key={node.nodeId}
                  node={node}
                  x={pos?.x ?? node.x}
                  y={pos?.y ?? node.y}
                  selectionMode={selection.mode}
                  compact={compact}
                  isSelected={selectedNodeId === node.nodeId}
                  haloState={!hasHalo ? 'none' : isHaloActive ? 'active' : 'dim'}
                  hiddenCount={filtered.hiddenDescendantCount.get(node.nodeId) ?? 0}
                  origin={branchIndex.origins.get(node.nodeId)}
                  expandable={branchIndex.expandable.has(node.nodeId)}
                  collapsed={collapsedIds.has(node.nodeId)}
                  frozen={Boolean((gn || start) && frozenBranches.has(node.branchId))}
                  wiredSource={wiredSourceIds.has(node.nodeId)}
                  tone={tone(node.branchId)}
                  onPointerDown={handleCardPointerDown}
                  onMouseEnter={setHoveredNodeId}
                  onMouseLeave={(id) => setHoveredNodeId((prev) => prev === id ? null : prev)}
                  onClick={(e, n) => void handleCardClick(e, n)}
                  onDoubleClick={handleCardDoubleClick}
                  onToggleCollapse={handleToggleCollapse}
                />
              )
            })}
          </div>

          {branchIndex.lanes.size>1 && <div className="syn-legend">
            <span><i/>延续</span><span><i/>分叉</span>
            {filtered.visibleEdges.some(e=>e.kind==='synthesis') && <span><i/>结论合并</span>}
          </div>}
          <SynapseZoomFloat
            zoom={camera.zoom}
            hasVisibleNodes={filtered.visibleNodes.length > 0}
            onStepZoom={(dir) => setCamera((c) => {
              const nextZoom = canvasZoomStep(c.zoom, dir)
              const nextTier = resolveSemanticTierTransition(semanticTier, nextZoom, { enableMacroStarMap: featureFlags.enableMacroStarMap, isBenchMode: !!benchGraph })
              if (nextTier !== semanticTier) setSemanticTier(nextTier)
              return { ...c, zoom: nextZoom }
            })}
            onFitCanvas={() => {
              const next = fitCanvas(filtered.visibleNodes, cardPositions, stageBounds())
              if (next) {
                setCamera(next)
                setSemanticTier('meso')
                if (next.zoom === .18) onNotify?.('已缩到最小比例，可拖动画布或聚焦单条分支。')
              }
            }}
            onResetView={() => { onSetLocatorOrigin(null); setCamera({ x: 240, y: 180, zoom: 0.9 }); setSemanticTier('meso') }}
          />
        </div>
        )}

        {semanticTier !== 'macro' && selectedLayoutNode && (
          <SynapseInspector
            node={selectedLayoutNode}
            effectiveGraph={effectiveGraph}
            sessionId={sessionId}
            workspaceKey={workspaceKey}
            branchId={branchId}
            phase={phase}
            view={view}
            blocked={blocked}
            wiring={!!wireMode}
            activeFrozen={activeFrozen}
            draftFrozen={draftFrozen}
            frozenBranches={frozenBranches}
            setBranchFrozen={setBranchFrozen}
            focusedBranchId={focusedBranchId}
            onSetFocusedBranchId={setFocusedBranchId}
            selectedBody={selectedBody}
            links={links}
            persistedNodes={persistedNodes}
            evidenceTurn={evidenceTurn}
            projectActions={projectActions}
            capture={capture}
            mutate={mutate}
            onClose={() => onSelectNode(null)}
            onNavigateTo={navigateTo}
            onJumpToLinear={onJumpToLinear}
            onSteer={onSteer}
            onFork={onFork}
            onSynthesize={onSynthesize}
            onNotify={onNotify}
            onReveal={setReveal}
            onFocusNode={(n) => setCamera(cameraForNode(n, cardPositions[n.nodeId], camera.zoom))}
            onStartContextWire={(fromNodeId) => setWireMode({ fromNodeId, kind: 'context-ref' })}
            onUpgradeBranch={onUpgradeBranch}
            onCleanupWorktree={onCleanupWorktree}
            onPatchCanvas={patchCanvas}
            onClearCardPosition={(id) => setCardPositions((prev) => { const next = { ...prev }; delete next[id]; return next })}
            onRefreshLayout={refreshLayout}
            onRefreshExploreData={refreshExploreData}
            onRefreshStage4Data={refreshStage4Data}
          />
        )}
      </div>
    </div>
  )
}
