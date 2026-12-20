import { DISSOLVE_MS, dissolveClipPath, seededShuffle } from './motion'

export interface DissolveHandle {
  cancel(): void
}

export interface RunDissolveOptions {
  /** 覆盖层挂载宿主（position 会被设为 relative）。 */
  host: HTMLElement
  /** 切换前的面板 DOM 快照。 */
  oldClone: HTMLElement
  /** 切换后的面板 DOM 快照。 */
  newClone: HTMLElement
  /** 切换前面板的视口矩形。 */
  rect: DOMRect
  /** 可选种子（测试/回放）；缺省取当前时间。 */
  seed?: number
}

const EMPTY_CLIP = 'polygon(0 0, 0 0, 0 0)'
const CELL = 24

/**
 * 400ms 像素溶解转场（DESIGN.md 设计签名 #3）。
 * 24px 网格切分面板：0–200ms 旧页面按 seededShuffle(old) 逐格消失；200–400ms 新页面按
 * seededShuffle(new) 逐格出现；clip-path:path() 每帧改写；400ms 兜底移除覆盖层。
 * 覆盖层 data-phase / data-removed / data-shown 留调试值。返回句柄可提前取消（再次切页时）。
 */
export function runDissolve(opts: RunDissolveOptions): DissolveHandle {
  const { host, oldClone, newClone, rect } = opts
  const width = Math.max(1, rect.width)
  const height = Math.max(1, rect.height)
  const cols = Math.max(1, Math.ceil(width / CELL))
  const rows = Math.max(1, Math.ceil(height / CELL))
  const total = cols * rows
  const cellW = width / cols
  const cellH = height / rows
  const seed = opts.seed ?? (Date.now() & 0x7fffffff)
  const oldOrder = seededShuffle(total, seed)
  const newOrder = seededShuffle(total, (seed ^ 0x9e3779b9) >>> 0 || 1)
  const half = DISSOLVE_MS / 2

  const overlay = document.createElement('div')
  overlay.className = 'dissolve-overlay'
  overlay.style.position = 'fixed'
  overlay.style.left = `${rect.left}px`
  overlay.style.top = `${rect.top}px`
  overlay.style.width = `${width}px`
  overlay.style.height = `${height}px`
  overlay.dataset.phase = 'out'
  overlay.dataset.removed = '0'
  overlay.dataset.shown = '0'

  const cover = document.createElement('div')
  cover.className = 'dissolve-cover'
  const newLayer = newClone
  newLayer.classList.add('dissolve-layer', 'dissolve-new')
  newLayer.style.clipPath = EMPTY_CLIP
  const oldLayer = oldClone
  oldLayer.classList.add('dissolve-layer', 'dissolve-old')

  overlay.append(cover, newLayer, oldLayer)
  host.appendChild(overlay)

  let raf = 0
  let finished = false
  const finish = (): void => {
    if (finished) return
    finished = true
    cancelAnimationFrame(raf)
    overlay.remove()
  }
  const start = performance.now()
  const allIndices: number[] = Array.from({ length: total }, (_, i) => i)

  const frame = (now: number): void => {
    if (finished) return
    const elapsed = now - start
    if (elapsed >= DISSOLVE_MS) { finish(); return }
    if (elapsed < half) {
      const removedCount = Math.min(total, Math.floor((elapsed / half) * total))
      const removed = new Set(oldOrder.slice(0, removedCount))
      const keep = removedCount === 0 ? allIndices : removedCount >= total ? [] : allIndices.filter((i) => !removed.has(i))
      if (keep.length === 0) {
        oldLayer.style.visibility = 'hidden'
      } else {
        oldLayer.style.clipPath = `path("${dissolveClipPath(keep, cols, rows, cellW, cellH)}")`
      }
      overlay.dataset.phase = 'out'
      overlay.dataset.removed = String(removedCount)
      overlay.dataset.shown = '0'
    } else {
      oldLayer.style.visibility = 'hidden'
      const shownCount = Math.min(total, Math.floor(((elapsed - half) / half) * total))
      const shown = shownCount >= total ? allIndices : newOrder.slice(0, shownCount)
      newLayer.style.clipPath = shown.length === 0 ? EMPTY_CLIP : `path("${dissolveClipPath(shown, cols, rows, cellW, cellH)}")`
      overlay.dataset.phase = 'in'
      overlay.dataset.removed = String(total)
      overlay.dataset.shown = String(shownCount)
    }
    raf = requestAnimationFrame(frame)
  }
  raf = requestAnimationFrame(frame)
  return { cancel: finish }
}
