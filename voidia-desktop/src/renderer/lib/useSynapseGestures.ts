import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type SetStateAction,
} from 'react'
import {
  decidePointerEndAction,
  decideWheelAction,
  exceededDragThreshold,
  popEscapeLayer,
  shouldStartCardDrag,
} from './canvasGestures'
import type { LayoutNode, PersistedCanvasNode, SessionGraphLike } from './canvasLayout'
import { zoomAtPoint } from './neuralView'
import { resolveSemanticTierTransition, type SemanticTier } from './semanticZoom'
import { navigationDialog } from './useDesk'

type DragState =
  | { kind: 'pan'; pointerId: number; startX: number; startY: number; originX: number; originY: number; moved: boolean }
  | { kind: 'drag-card'; pointerId: number; nodeId: string; startX: number; startY: number; originX: number; originY: number; curX: number; curY: number; moved: boolean }

interface UseSynapseGesturesArgs {
  active: boolean
  stageRef: RefObject<HTMLDivElement | null>
  camera: { x: number; y: number; zoom: number }
  setCamera: (
    next:
      | { x: number; y: number; zoom: number }
      | ((prev: { x: number; y: number; zoom: number }) => { x: number; y: number; zoom: number }),
    markTouched?: boolean,
  ) => void
  semanticTier: SemanticTier
  setSemanticTier: Dispatch<SetStateAction<SemanticTier>>
  enableMacroStarMap: boolean
  benchGraph: SessionGraphLike | null
  wireMode: { fromNodeId: string; kind: 'context-ref' | 'visual-only' } | null
  setWireMode: Dispatch<SetStateAction<{ fromNodeId: string; kind: 'context-ref' | 'visual-only' } | null>>
  selectedNodeId: string | null
  onSelectNode: (id: string | null) => void
  focusedBranchId: string | null
  setFocusedBranchId: Dispatch<SetStateAction<string | null>>
  cardPositions: Record<string, { x: number; y: number }>
  setCardPositions: Dispatch<SetStateAction<Record<string, { x: number; y: number }>>>
  byId: Map<string, LayoutNode>
  persistedNodes: PersistedCanvasNode[]
  sessionId?: string | null
  patchCanvas: (ops: any[]) => Promise<boolean>
  onNotify?: (msg: string) => void
}

export function useSynapseGestures({
  active,
  stageRef,
  camera,
  setCamera,
  semanticTier,
  setSemanticTier,
  enableMacroStarMap,
  benchGraph,
  wireMode,
  setWireMode,
  selectedNodeId,
  onSelectNode,
  focusedBranchId,
  setFocusedBranchId,
  cardPositions,
  setCardPositions,
  byId,
  persistedNodes,
  sessionId,
  patchCanvas,
  onNotify,
}: UseSynapseGesturesArgs) {
  const dragRef = useRef<DragState | null>(null)
  const draggedRef = useRef(false)

  useEffect(() => {
    if (!active) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || navigationDialog() || (e.target as HTMLElement)?.closest?.('input,textarea,select,dialog')) return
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
  }, [active, wireMode, selectedNodeId, focusedBranchId, onSelectNode, setFocusedBranchId, setWireMode])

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
      const rect = el.getBoundingClientRect()
      const dx = e.clientX - rect.left - rect.width / 2
      const dy = e.clientY - rect.top - rect.height / 2
      setCamera((c) => {
        const nextZoom = Math.max(0.18, Math.min(2.5, c.zoom * factor))
        const nextTier = resolveSemanticTierTransition(semanticTier, nextZoom, {
          enableMacroStarMap,
          isBenchMode: !!benchGraph,
        })
        if (nextTier !== semanticTier) setSemanticTier(nextTier)
        return zoomAtPoint(c, nextZoom, dx, dy)
      })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [active, stageRef, semanticTier, enableMacroStarMap, benchGraph, setCamera, setSemanticTier])

  const handleCardPointerDown = (e: ReactPointerEvent, node: LayoutNode) => {
    draggedRef.current = false
    if (node.nodeKind === 'branch_start' || (e.target as Element).closest('button')) return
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
    e.currentTarget.setPointerCapture(e.pointerId)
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
      draggedRef.current = true
      const node = byId.get(d.nodeId)
      if (node && !benchGraph) {
        const previous = persistedNodes.find((p) => p.nodeId === d.nodeId)
        void patchCanvas([{
          op: 'node.upsert',
          node: {
            nodeId: node.nodeId,
            sessionId: previous ? previous.sessionId ?? null : sessionId ?? null,
            branchId: node.branchId,
            nodeKind: node.nodeKind,
            x: Math.round(d.curX),
            y: Math.round(d.curY),
            locked: true,
          },
        }]).catch((e) => onNotify?.(String(e))).finally(() => {
          setCardPositions((prev) => {
            const pos = prev[d.nodeId]
            if (!pos || pos.x !== d.curX || pos.y !== d.curY) return prev
            const next = { ...prev }
            delete next[d.nodeId]
            return next
          })
        })
      }
    }
  }, [byId, benchGraph, patchCanvas, sessionId, persistedNodes, onNotify, setCardPositions])

  useEffect(() => {
    if (!active) return
    const onBlur = () => finishDrag('blur')
    window.addEventListener('blur', onBlur)
    return () => window.removeEventListener('blur', onBlur)
  }, [active, finishDrag])

  return {
    draggedRef,
    handleCardPointerDown,
    handleStagePointerDown,
    handlePointerMove,
    finishDrag,
  }
}
