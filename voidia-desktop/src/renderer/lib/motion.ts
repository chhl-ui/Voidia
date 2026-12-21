/**
 * Voidia · DOT GRID 帧驱动动效纯算法（从 renderer/pixel/motion.js 移植，可单测）。
 * 约束：所有动效按离散帧改写，不使用 CSS transition / animation。
 */

export const FRAME_MS = 40
export const DISSOLVE_MS = 400
export const HALFTONE_MAX = 4
export const FRAME_LOADER_CELLS = 20
export const TYPE_BLINK_MS = 280
export const TYPE_BLINK_STEP_MS = 70
export const TYPE_MAX_MS = 2600

export const DIGIT_ROWS: Record<string, string[]> = {
  0: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  3: ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  5: ['11111', '10000', '10000', '11110', '00001', '00001', '11110'],
  6: ['01110', '10000', '10000', '11110', '10001', '10001', '01110'],
  7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  9: ['01110', '10001', '10001', '01111', '00001', '00001', '01110'],
}

export const ICON_ROWS: Record<string, string[]> = {
  mark: ['..###..', '.#####.', '##.#.##', '###o###', '##.#.##', '.#####.', '..###..'],
  plus: ['...#...', '...#...', '...#...', '#######', '...#...', '...#...', '...#...'],
  close: ['##...##', '.##.##.', '..###..', '...#...', '..###..', '.##.##.', '##...##'],
  refresh: ['..####.', '.#....#', '#......', '#...###', '#.....#', '.#...#.', '..###..'],
  expand: ['##...##', '#.....#', '.......', '.......', '.......', '#.....#', '##...##'],
  collapse: ['#######', '#.....#', '#.....#', '#.....#', '#.....#', '#.....#', '#######'],
  stop: ['#######', '#######', '#######', '#######', '#######', '#######', '#######'],
  send: ['...#...', '....#..', '#######', '#######', '....#..', '...#...', '.......'],
  attach: ['...###.', '..#...#', '..#...#', '..#...#', '..#...#', '..#...#', '...#.#.'],
  xray: ['...#...', '.#.#.#.', '#..#..#', '#.###.#', '#..#..#', '.#.#.#.', '...#...'],
  back: ['...#...', '..##...', '.#####.', '#######', '.#####.', '..##...', '...#...'],
  check: ['......#', '.....##', '#...##.', '##.##..', '.###...', '..#....', '.......'],
  dot: ['.......', '.......', '..###..', '..###..', '..###..', '.......', '.......'],
  arrow: ['#......', '##.....', '###....', '####...', '###....', '##.....', '#......'],
}

export function clamp(n: number, a: number, b: number): number {
  return Math.max(a, Math.min(b, n))
}

export function mod(n: number, m: number): number {
  return ((n % m) + m) % m
}

export function mulberry32(seed: number): () => number {
  let a = (Number(seed) >>> 0) || 1
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 确定性 Fisher–Yates 洗牌；溶解转场的旧/新格子顺序由此生成。 */
export function seededShuffle(n: number, seed: number): number[] {
  const out = Array.from({ length: Math.max(0, n | 0) }, (_, i) => i)
  const rnd = mulberry32(seed)
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1))
    const t = out[i]; out[i] = out[j]; out[j] = t
  }
  return out
}

/** 把一组网格索引拼成可交给 clip-path:path() 的多子路径。按行合并连续格，减少字符串长度。 */
export function dissolveClipPath(indices: number[], cols: number, rows: number, cellW: number, cellH: number): string {
  const set = new Set(indices)
  const parts: string[] = []
  for (let r = 0; r < rows; r++) {
    let c = 0
    while (c < cols) {
      if (!set.has(r * cols + c)) { c++; continue }
      const start = c
      while (c < cols && set.has(r * cols + c)) c++
      const x = (start * cellW).toFixed(2)
      const y = (r * cellH).toFixed(2)
      const x2 = (c * cellW).toFixed(2)
      const y2 = ((r + 1) * cellH).toFixed(2)
      parts.push(`M${x} ${y}H${x2}V${y2}H${x}Z`)
    }
  }
  return parts.join('')
}

/** 将数量字符串解析为数值，仅用于判断数字滚动方向；解析不了时默认向上。 */
export function looseNumber(s: unknown): number {
  const m = String(s ?? '').replace(/,/g, '').match(/-?\d+(?:\.\d+)?/)
  return m ? Number(m[0]) : NaN
}

export function rollDirection(prev: unknown, next: unknown): number {
  const a = looseNumber(prev), b = looseNumber(next)
  if (Number.isFinite(a) && Number.isFinite(b) && b < a) return -1
  return 1
}

export interface RollPlan {
  from: number
  to: number
  direction: number
  place: number
  steps: number
  frames: number[]
  finishMs: number
}

/**
 * 点阵数字滚动计划。
 * 规则：每个变化位逐帧 +direction mod 10；所有位同时起跑，但结束帧严格按个位 → 高位递增。
 */
export function digitRollPlan(fromDigits: string, toDigits: string, direction = 1, frameMs = FRAME_MS): (RollPlan | null)[] {
  const to = String(toDigits ?? '')
  const from = String(fromDigits ?? '').padStart(to.length, '0').slice(-to.length)
  const dir = direction < 0 ? -1 : 1
  const plans: (RollPlan | null)[] = new Array(to.length).fill(null)
  let prevFinish = -1
  for (let i = to.length - 1; i >= 0; i--) {
    const a = from.charCodeAt(i) - 48
    const b = to.charCodeAt(i) - 48
    if (!(a >= 0 && a <= 9 && b >= 0 && b <= 9)) continue
    if (a === b) continue
    const place = to.length - 1 - i
    const distance = dir > 0 ? mod(b - a, 10) : mod(a - b, 10)
    let steps = distance || 10
    while (steps < 6 || steps <= prevFinish) steps += 10
    const frames: number[] = []
    for (let f = 0; f <= steps; f++) frames.push(mod(a + dir * f, 10))
    plans[i] = { from: a, to: b, direction: dir, place, steps, frames, finishMs: steps * frameMs }
    prevFinish = steps
  }
  return plans
}

/** 柱状图点亮顺序：先列（左→右），列内自下而上。 */
export function chartRevealOrder(litCounts: number[], rows: number): Array<{ col: number; row: number }> {
  const order: Array<{ col: number; row: number }> = []
  const safeRows = Math.max(1, Number(rows) || 0) || Math.max(1, ...litCounts)
  for (let x = 0; x < litCounts.length; x++) {
    const n = clamp(Math.round(Number(litCounts[x]) || 0), 0, safeRows)
    for (let y = 0; y < n; y++) order.push({ col: x, row: y })
  }
  return order
}

/** 20 格加载条的离散百分比：每格 5%，只在格数变化时跳变。 */
export function loaderPercent(cells: number): number {
  return clamp(Math.round(Number(cells) || 0), 0, FRAME_LOADER_CELLS) * (100 / FRAME_LOADER_CELLS)
}

/** 网点悬停四档：level 只能停在 0..4，每次只走一档。 */
export function halftoneNext(level: number, direction: number): number {
  return clamp((Number(level) || 0) + (direction < 0 ? -1 : 1), 0, HALFTONE_MAX)
}

export interface TypewriterState {
  blinkDone: boolean
  cursorOn: boolean
  shown: number
  complete: boolean
  perChar: number
}

/**
 * 逐字光标的一帧：前 280ms 分 4 个 70ms 帧亮灭两轮；之后逐字露出，流结束且全露出后 complete=true。
 */
export function typewriterFrame(elapsed: number, availableChars: number, streaming: boolean, opts: { blinkMs?: number; blinkStepMs?: number; maxTypeMs?: number } = {}): TypewriterState {
  const e = Math.max(0, Number(elapsed) || 0)
  const available = Math.max(0, Number(availableChars) || 0)
  const blinkMs = opts.blinkMs ?? TYPE_BLINK_MS
  const blinkStep = opts.blinkStepMs ?? TYPE_BLINK_STEP_MS
  const maxMs = opts.maxTypeMs ?? TYPE_MAX_MS
  const blinkDone = e >= blinkMs
  const cursorOn = blinkDone ? true : (Math.floor(e / blinkStep) % 2 === 0)
  const perChar = Math.max(8, Math.min(26, maxMs / Math.max(40, available || 40)))
  let shown = 0
  if (blinkDone) shown = e >= blinkMs + maxMs + 300 ? available : Math.min(available, Math.max(0, Math.floor((e - blinkMs) / perChar)))
  const complete = !streaming && blinkDone && shown >= available
  return { blinkDone, cursorOn, shown, complete, perChar }
}

export function shortDate(day: unknown): string {
  const s = String(day ?? '')
  const m = s.match(/^\d{4}-(\d{2})-(\d{2})$/)
  return m ? `${m[1]}.${m[2]}` : s
}
