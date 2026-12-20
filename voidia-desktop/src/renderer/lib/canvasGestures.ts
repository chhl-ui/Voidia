/**
 * Pure gesture, wheel/scroll conflict resolution, and layered Escape close stack.
 * Encodes the 5 hard gesture rules borrowed from dsh-synapse (zero DOM dependency).
 */

export const DRAG_THRESHOLD_PX = 5

/** Rule 1: Only enter drag after moving >= DRAG_THRESHOLD_PX in screen pixels. */
export function exceededDragThreshold(startX: number, startY: number, curX: number, curY: number): boolean {
  const dx = curX - startX
  const dy = curY - startY
  return Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX
}

/** Rule 2: Selectable card body text never hijacks pointerdown for dragging. */
export function shouldStartCardDrag(input: { targetInSelectableBody: boolean; button: number }): boolean {
  if (input.button !== 0) return false
  if (input.targetInSelectableBody) return false
  return true
}

/** Rule 3: Native scroll wins over canvas zoom inside scrollable card bodies (unless Ctrl/Meta held). */
export function decideWheelAction(input: {
  ctrlKey: boolean
  metaKey: boolean
  targetCanScrollVertically: boolean
  deltaY: number
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}): 'zoom' | 'native-scroll' {
  if (input.ctrlKey || input.metaKey) return 'zoom'
  if (!input.targetCanScrollVertically) return 'zoom'
  if (input.scrollHeight <= input.clientHeight) return 'zoom'
  const atTop = input.scrollTop <= 0 && input.deltaY < 0
  const atBottom = input.scrollTop + input.clientHeight >= input.scrollHeight - 1 && input.deltaY > 0
  if (atTop || atBottom) return 'native-scroll' // contain inside card body (overscroll-behavior: contain)
  return 'native-scroll'
}

/** Rule 4: Single-click handler ignores double-click/multi-click (detail > 1) and post-drag clicks. */
export function shouldHandleCardClick(input: { detail: number; dragged: boolean }): boolean {
  if (input.dragged) return false
  if (input.detail > 1) return false
  return true
}

/** Rule 5: On pointercancel/blur, commit current card drag position instead of snapping back; cancel wire drag. */
export function decidePointerEndAction(
  kind: 'pointerup' | 'pointercancel' | 'blur',
  mode: 'drag-card' | 'pan' | 'wire',
): 'commit' | 'cancel' {
  if (kind === 'pointerup') return 'commit'
  if (mode === 'drag-card' || mode === 'pan') return 'commit'
  return 'cancel'
}

export type EscapeLayer = 'wiring' | 'contextMenu' | 'inspector' | 'selection' | 'focusBranch'

export const ESCAPE_LAYER_ORDER: readonly EscapeLayer[] = [
  'wiring',
  'contextMenu',
  'inspector',
  'selection',
  'focusBranch',
]

export function popEscapeLayer(active: Readonly<Record<EscapeLayer, boolean>>): EscapeLayer | null {
  for (const layer of ESCAPE_LAYER_ORDER) {
    if (active[layer]) return layer
  }
  return null
}
