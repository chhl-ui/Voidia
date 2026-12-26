import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import { convertLegacyBoardsToPatchOps, readLegacyIndexedDbBoards } from './boardImporter'
import type {
  LineageNodeImpactLike,
  PersistedCanvasNode,
  PersistedCanvasWire,
  SessionGraphLike,
  XrayDataLike,
} from './canvasLayout'
import { sessionLayout } from './neuralView'

interface UseSynapseDataArgs {
  active: boolean
  link: string
  workspaceKey: string
  sessionId?: string | null
  benchGraph: SessionGraphLike | null
  cameraTouchedRef: MutableRefObject<boolean>
  hydratedScopeRef: MutableRefObject<string>
  setCamera: (
    next:
      | { x: number; y: number; zoom: number }
      | ((prev: { x: number; y: number; zoom: number }) => { x: number; y: number; zoom: number }),
    markTouched?: boolean,
  ) => void
  setFocusedBranchId: Dispatch<SetStateAction<string | null>>
  onNotify?: (msg: string) => void
  onDraftProposed?: (cardCount: unknown) => void
  onDraftParseFailed?: (error: unknown) => void
}

export function useSynapseData({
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
  onDraftProposed,
  onDraftParseFailed,
}: UseSynapseDataArgs) {
  const layoutRequest = useRef(0)
  const [persistedNodes, setPersistedNodes] = useState<PersistedCanvasNode[]>([])
  const [wires, setWires] = useState<PersistedCanvasWire[]>([])
  const [xray, setXray] = useState<XrayDataLike | null>(null)
  const [legacyCount, setLegacyCount] = useState(0)
  const [legacyBoards, setLegacyBoards] = useState<any[]>([])
  const [layoutError, setLayoutError] = useState('')
  const [layoutReady, setLayoutReady] = useState(false)
  const [updatedAtMs, setUpdatedAtMs] = useState<number | undefined>(undefined)
  const [lineageByNodeId, setLineageByNodeId] = useState<Record<string, LineageNodeImpactLike>>({})
  const [fetchedRuns, setFetchedRuns] = useState<any[] | null>(null)
  const [fetchedTeams, setFetchedTeams] = useState<any[] | null>(null)
  const [fetchedKb, setFetchedKb] = useState<any>(null)
  const [fetchedProactive, setFetchedProactive] = useState<any>(null)
  const [fetchedContinuity, setFetchedContinuity] = useState<any>(null)
  const [fetchedTasks, setFetchedTasks] = useState<{
    currentSessionId?: string
    boundTaskId?: string | null
    tasks: any[]
  } | null>(null)

  const refreshLayout = useCallback(async () => {
    if (!active || link !== 'up' || !window.voidia?.canvasLayoutGet) return
    const request = ++layoutRequest.current
    try {
      const res = await window.voidia.canvasLayoutGet({ workspaceKey, ...(sessionId ? { sessionId } : {}) })
      if (request !== layoutRequest.current) return
      if (!res?.ok || !res.data) {
        if (res?.supported === false) setLayoutError('')
        else if (res?.error) setLayoutError(res.error)
        return
      }
      setLayoutError('')
      setUpdatedAtMs(typeof res.data.updatedAtMs === 'number' ? res.data.updatedAtMs : undefined)
      const snapshot = sessionLayout(res.data, sessionId)
      setPersistedNodes(snapshot.nodes)
      setWires(snapshot.wires)
      setLayoutReady(true)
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
      if (request === layoutRequest.current) setLayoutError(e instanceof Error ? e.message : String(e))
    }
  }, [active, link, workspaceKey, sessionId, cameraTouchedRef, hydratedScopeRef, setCamera, setFocusedBranchId])

  useEffect(() => {
    void refreshLayout()
    return () => { layoutRequest.current++ }
  }, [refreshLayout])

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
          if (p.payload?.op === 'draft.proposed') onDraftProposed?.(p.payload?.patch?.cardCount)
          else if (p.payload?.op === 'draft.parse-failed') onDraftParseFailed?.(p.payload?.patch?.error)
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
  }, [active, link, benchGraph, refreshLayout, refreshLineage, refreshExploreData, refreshStage4Data, onDraftProposed, onDraftParseFailed])

  useEffect(() => {
    if (!active) return
    const scope = window.voidia?.boardScope
    if (!scope || localStorage.getItem('prts.synapse.imported.' + scope)) return
    let cancelled = false
    readLegacyIndexedDbBoards(scope).then((boards) => {
      if (cancelled) return
      const nonEmpty = boards.filter((b) => (b?.scene?.notes?.length ?? 0) > 0 || (b?.scene?.strokes?.length ?? 0) > 0)
      setLegacyBoards(nonEmpty)
      setLegacyCount(nonEmpty.length)
    }).catch(() => {})
    return () => { cancelled = true }
  }, [active])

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

  const handleImportLegacy = useCallback(async () => {
    if (legacyBoards.length === 0) return
    const ops = convertLegacyBoardsToPatchOps(legacyBoards, workspaceKey)
    if (ops.length === 0) return
    const ok = await patchCanvas(ops.slice(0, 200))
    if (ok && window.voidia?.boardScope) {
      localStorage.setItem('prts.synapse.imported.' + window.voidia.boardScope, String(Date.now()))
      setLegacyCount(0)
      setLegacyBoards([])
      onNotify?.(`已只读导入 ${ops.length} 项（原 IndexedDB 未删除）`)
    }
  }, [legacyBoards, workspaceKey, patchCanvas, onNotify])

  return {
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
  }
}
