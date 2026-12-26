import {
  canvasZoomPercent,
  canvasZoomStep,
  type computeActiveContextHalo,
  type filterVisibleSubtree,
  type LayoutNode,
  type PersistedCanvasWire,
} from '../lib/canvasLayout'
import { canvasEdgePath } from '../lib/neuralView'

interface SynapseEdgeLayerProps {
  visibleEdges: ReturnType<typeof filterVisibleSubtree>['visibleEdges']
  visibleNodeIds: Set<string>
  byId: Map<string, LayoutNode>
  wires: PersistedCanvasWire[]
  cardPositions: Record<string, { x: number; y: number }>
  selectionMode: 'overview' | 'detail'
  haloTargetId: string | null
  hasHalo: boolean
  halo: ReturnType<typeof computeActiveContextHalo>
  toneOf: (branchId: string) => string
  onToggleWire: (wire: PersistedCanvasWire) => void
}

export function SynapseEdgeLayer({
  visibleEdges,
  visibleNodeIds,
  byId,
  wires,
  cardPositions,
  selectionMode,
  haloTargetId,
  hasHalo,
  halo,
  toneOf,
  onToggleWire,
}: SynapseEdgeLayerProps) {
  return (
    <svg className="syn-edges" width="1" height="1">
      <defs>
        {['trunk', 'fork', 'synthesis'].map((kind) => (
          <marker
            key={kind}
            id={`syn-tip-${kind}`}
            orient="auto"
            markerUnits="userSpaceOnUse"
            markerWidth="11"
            markerHeight="12"
            refX="10"
            refY="6"
            viewBox="0 0 11 12"
          >
            <path d="M0 1 L10 6 L0 11 L2 6Z" fill="context-stroke" />
          </marker>
        ))}
      </defs>
      {visibleEdges.map((e) => {
        const a = byId.get(e.fromNodeId)
        const b = byId.get(e.toNodeId)
        if (!a || !b) return null
        const related = e.fromNodeId === haloTargetId || e.toNodeId === haloTargetId
        const onHalo = hasHalo && (related || (halo.ancestorNodeIds.has(e.fromNodeId) && halo.ancestorNodeIds.has(e.toNodeId)))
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
            d={canvasEdgePath(a, b, cardPositions, selectionMode, e.kind)}
            markerEnd={['trunk', 'fork', 'synthesis'].includes(e.kind) ? `url(#syn-tip-${e.kind})` : undefined}
            style={e.kind === 'fork' ? { stroke: toneOf(b.branchId) } : undefined}
            className={`${cls}${onHalo ? ' syn-edge-halo' : hasHalo ? ' syn-edge-dim' : ''}`}
          />
        )
      })}
      {wires.map((w) => {
        if (!visibleNodeIds.has(w.fromNodeId) || !visibleNodeIds.has(w.toNodeId)) return null
        const a = byId.get(w.fromNodeId)
        const b = byId.get(w.toNodeId)
        if (!a || !b) return null
        const d = canvasEdgePath(a, b, cardPositions, selectionMode)
        const onHalo = hasHalo && halo.activeWireIds.has(w.wireId)
        const cls = !w.enabled
          ? 'syn-edge-wire-disabled'
          : w.wireKind === 'context-ref'
            ? 'syn-edge-wire-context'
            : 'syn-edge-wire-visual'
        return (
          <g key={w.wireId} data-wire-id={w.wireId} data-halo={onHalo ? 'active' : hasHalo ? 'dim' : 'none'}>
            <path d={d} className={`${cls}${onHalo ? ' syn-edge-halo' : hasHalo ? ' syn-edge-dim' : ''}`} />
            <path d={d} className="syn-edge-hit" onClick={() => onToggleWire(w)} />
          </g>
        )
      })}
    </svg>
  )
}

interface SynapseZoomFloatProps {
  zoom: number
  hasVisibleNodes: boolean
  onStepZoom: (dir: 1 | -1) => void
  onFitCanvas: () => void
  onResetView: () => void
}

export function SynapseZoomFloat({
  zoom,
  hasVisibleNodes,
  onStepZoom,
  onFitCanvas,
  onResetView,
}: SynapseZoomFloatProps) {
  return (
    <div className="syn-zoom-float" role="group" aria-label="画布视图">
      <button type="button" aria-label="缩小" onClick={() => onStepZoom(-1)}>−</button>
      <span>{canvasZoomPercent(zoom)}%</span>
      <button type="button" aria-label="放大" onClick={() => onStepZoom(1)}>+</button>
      <button type="button" aria-label="适应窗口" disabled={!hasVisibleNodes} onClick={onFitCanvas}>适应窗口</button>
      <button type="button" aria-label="复位视图" onClick={onResetView}>复位</button>
    </div>
  )
}

export { canvasZoomStep }
