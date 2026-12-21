/**
 * Voidia · DOT GRID — 帧驱动动效与点阵原语。
 *
 * 约束（2026-12-16 冷灰白重构）：
 * - 所有动效都按离散帧改写 DOM / clip-path，不使用 CSS transition / animation；
 * - 纯算法（滚动计划、柱图点亮顺序、溶解裁切、逐字帧函数）单独导出，供 node:test 直接验证；
 * - 浏览器侧原语只操作 DOM，不依赖任何第三方库。
 */
;(function (root, factory) {
  'use strict'
  const api = factory()
  if (typeof module === 'object' && module.exports) module.exports = api
  if (root) root.VoidiaMotion = api
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict'

  // ================================================================ 常量 / 点阵字形
  const DIGIT_ROWS = {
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
  const TINY_DIGITS = {
    0: ['111', '101', '101', '101', '111'],
    1: ['010', '110', '010', '010', '111'],
    2: ['111', '001', '111', '100', '111'],
    3: ['111', '001', '111', '001', '111'],
    4: ['101', '101', '111', '001', '001'],
    5: ['111', '100', '111', '001', '111'],
    6: ['111', '100', '111', '101', '111'],
    7: ['111', '001', '001', '010', '010'],
    8: ['111', '101', '111', '101', '111'],
    9: ['111', '101', '111', '001', '111'],
  }
  const ICON_ROWS = {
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
  const ICON_PATHS = {}
  for (const [name, rows] of Object.entries(ICON_ROWS)) ICON_PATHS[name] = rows.join('')

  const FRAME_MS = 40
  const DISSOLVE_MS = 400
  const HALFTONE_MAX = 4
  const FRAME_LOADER_CELLS = 20
  const TYPE_BLINK_MS = 280
  const TYPE_BLINK_STEP_MS = 70
  const TYPE_MAX_MS = 2600

  // ================================================================ 纯算法（node:test 可直测）
  function clamp(n, a, b) { return Math.max(a, Math.min(b, n)) }
  function mod(n, m) { return ((n % m) + m) % m }
  function escapeHtml(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;')
  }
  function mulberry32(seed) {
    let a = (Number(seed) >>> 0) || 1
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0
      let t = Math.imul(a ^ (a >>> 15), 1 | a)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }
  /** 确定性 Fisher–Yates 洗牌；溶解转场的旧/新格子顺序由此生成。 */
  function seededShuffle(n, seed) {
    const out = Array.from({ length: Math.max(0, n | 0) }, (_, i) => i)
    const rnd = mulberry32(seed)
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1))
      const t = out[i]; out[i] = out[j]; out[j] = t
    }
    return out
  }
  /** 把一组网格索引拼成可交给 clip-path:path() 的多子路径。按行合并连续格，减少字符串长度。 */
  function dissolveClipPath(indices, cols, rows, cellW, cellH) {
    const set = new Set(indices)
    const parts = []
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
  function looseNumber(s) {
    const m = String(s ?? '').replace(/,/g, '').match(/-?\d+(?:\.\d+)?/)
    return m ? Number(m[0]) : NaN
  }
  function rollDirection(prev, next) {
    const a = looseNumber(prev), b = looseNumber(next)
    if (Number.isFinite(a) && Number.isFinite(b) && b < a) return -1
    return 1
  }
  /**
   * 点阵数字滚动计划。
   * fromDigits / toDigits 是等长、仅含 0-9 的字符串（从左到右）。
   * 规则：每个变化位逐帧 +direction mod 10；所有位同时起跑，但结束帧严格按个位 → 高位递增。
   * 所以个位一定先停，高位后停；返回的 frames 包含 from 帧，最后一帧是目标数字。
   */
  function digitRollPlan(fromDigits, toDigits, direction = 1, frameMs = FRAME_MS) {
    const to = String(toDigits ?? '')
    const from = String(fromDigits ?? '').padStart(to.length, '0').slice(-to.length)
    const dir = direction < 0 ? -1 : 1
    const plans = new Array(to.length).fill(null)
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
      const frames = []
      for (let f = 0; f <= steps; f++) frames.push(mod(a + dir * f, 10))
      plans[i] = {
        from: a, to: b, direction: dir, place,
        steps, frames, finishMs: steps * frameMs,
      }
      prevFinish = steps
    }
    return plans
  }
  /** 柱状图点亮顺序：先列（左→右），列内自下而上。litCounts[x] 为第 x 列要点亮的点数。 */
  function chartRevealOrder(litCounts, rows) {
    const order = []
    const safeRows = Math.max(1, Number(rows) || 0) || Math.max(1, ...litCounts)
    for (let x = 0; x < litCounts.length; x++) {
      const n = clamp(Math.round(Number(litCounts[x]) || 0), 0, safeRows)
      for (let y = 0; y < n; y++) order.push({ col: x, row: y })
    }
    return order
  }
  /** 20 格加载条的离散百分比：每格 5%，只在格数变化时跳变。 */
  function loaderPercent(cells) {
    return clamp(Math.round(Number(cells) || 0), 0, FRAME_LOADER_CELLS) * (100 / FRAME_LOADER_CELLS)
  }
  /** 网点悬停四档：level 只能停在 0..4，每次只走一档。 */
  function halftoneNext(level, direction) {
    return clamp((Number(level) || 0) + (direction < 0 ? -1 : 1), 0, HALFTONE_MAX)
  }
  /**
   * 逐字光标的一帧。
   * 前 280ms 分 4 个 70ms 帧亮灭两轮（亮-灭-亮-灭），这里返回 cursorOn；280ms 后开始逐字，
   * 之后光标保持实心，流结束且字符全部出现后 complete=true（调用方移除光标）。
   * 速度按当前可用文本长度自适应：26ms/字 → 8ms/字，最长约 2.6s。
   */
  function typewriterFrame(elapsed, availableChars, streaming, opts = {}) {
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
  function highlightNumbersHtml(text) {
    return escapeHtml(text).replace(/[0-9]+(?:[.,][0-9]+)*%?/g, (m) => `<span class="num">${m}</span>`)
  }
  function shortDate(day) {
    const s = String(day ?? '')
    const m = s.match(/^\d{4}-(\d{2})-(\d{2})$/)
    return m ? `${m[1]}.${m[2]}` : s
  }

  // ================================================================ 点阵 SVG（数字 / 图标）
  function rowsToSvg(rows, opts = {}) {
    const h = rows.length
    const w = Math.max(0, ...rows.map((r) => r.length))
    let rects = ''
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < rows[y].length; x++) {
        const ch = rows[y][x]
        if (ch !== '#' && ch !== 'o') continue
        rects += `<rect class="${ch === 'o' ? 'px-o' : 'px-i'}" x="${x}" y="${y}" width="1.04" height="1.04"/>`
      }
    }
    const cls = opts.className ? ` ${escapeHtml(opts.className)}` : ''
    return `<svg class="px-icon${cls}" viewBox="0 0 ${w} ${h}" shape-rendering="crispEdges" aria-hidden="true" focusable="false">${rects}</svg>`
  }
  function pixelSvg(name, opts = {}) {
    if (ICON_ROWS[name]) return rowsToSvg(ICON_ROWS[name], opts)
    return pixelDigitsSvg(String(name).replace(/\D/g, ''), opts)
  }
  function pixelDigitsSvg(text, opts = {}) {
    const chars = Array.from(String(text ?? '')).filter((c) => /[0-9]/.test(c)).slice(0, 12)
    if (chars.length === 0) return ''
    const rows = Array.from({ length: 5 }, () => '')
    chars.forEach((c, i) => {
      for (let y = 0; y < 5; y++) {
        const bits = TINY_DIGITS[c]?.[y] ?? '...'
        rows[y] += (i > 0 ? '.' : '') + bits.replace(/1/g, '#').replace(/0/g, '.')
      }
    })
    return rowsToSvg(rows, opts)
  }

  // ================================================================ 点阵数字
  const reduced = () => {
    try { return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches } catch { return false }
  }
  const numberValues = new Map()
  const numberAnims = new WeakMap()

  function paintDigit(cell, digit) {
    const glyph = DIGIT_ROWS[Number(digit)] ?? DIGIT_ROWS[0]
    const dots = cell._dots
    if (!dots) return
    let k = 0
    for (let y = 0; y < 7; y++) {
      for (let x = 0; x < 5; x++) dots[k++].className = glyph[y][x] === '1' ? 'on' : ''
    }
    cell.dataset.digit = String(digit)
  }
  function buildNumber(el, target, plans, fromDigits) {
    el.replaceChildren()
    el.classList.add('dm')
    const chars = Array.from(String(target))
    let di = 0
    for (const ch of chars) {
      if (ch >= '0' && ch <= '9') {
        const cell = document.createElement('span')
        cell.className = 'dm-digit'
        const dots = []
        for (let k = 0; k < 35; k++) { const i = document.createElement('i'); dots.push(i); cell.append(i) }
        cell._dots = dots
        const plan = plans ? plans[di] : null
        paintDigit(cell, plan ? fromDigits[di] : ch)
        el.append(cell)
        di++
      } else {
        const sep = document.createElement('span')
        sep.className = 'dm-sep'
        sep.textContent = ch
        el.append(sep)
      }
    }
  }
  function animateNumber(el, target) {
    const key = el.dataset.dmKey || ''
    const prev = numberValues.get(key)
    numberValues.set(key, target)
    el.setAttribute('aria-label', target)
    el.setAttribute('role', 'img')
    el.dataset.dmValue = target
    if (prev === undefined || prev === target || reduced()) {
      buildNumber(el, target, null, '')
      el.classList.remove('is-rolling')
      return
    }
    const dir = rollDirection(prev, target)
    const prevDigits = String(prev).replace(/\D/g, '')
    const nextDigits = String(target).replace(/\D/g, '')
    if (nextDigits === '') { buildNumber(el, target, null, ''); return }
    const padded = prevDigits.padStart(nextDigits.length, '0').slice(-nextDigits.length)
    const plans = digitRollPlan(padded, nextDigits, dir, FRAME_MS)
    const fromDigits = nextDigits.split('').map((_, i) => padded[i])
    buildNumber(el, target, plans, fromDigits)
    const cells = Array.from(el.querySelectorAll('.dm-digit'))
    const old = numberAnims.get(el)
    if (old) cancelAnimationFrame(old)
    const startedAt = performance.now()
    let raf = 0
    const tick = (now) => {
      if (!el.isConnected) return
      const f = Math.floor((now - startedAt) / FRAME_MS)
      let rolling = false
      for (let i = 0; i < cells.length; i++) {
        const plan = plans[i]
        const cell = cells[i]
        if (!plan) { paintDigit(cell, nextDigits[i]); cell.classList.remove('is-rolling'); continue }
        if (f >= plan.steps) {
          paintDigit(cell, plan.to)
          cell.classList.remove('is-rolling')
        } else {
          paintDigit(cell, plan.frames[Math.max(0, f)])
          cell.classList.add('is-rolling')
          rolling = true
        }
      }
      el.classList.toggle('is-rolling', rolling)
      if (rolling) raf = requestAnimationFrame(tick)
      else numberAnims.delete(el)
    }
    numberAnims.set(el, raf)
    raf = requestAnimationFrame(tick)
    numberAnims.set(el, raf)
  }
  /** 扫描 root 下的 [data-dm-key][data-dm-value]，首次直接落值，之后按旧→新逐位翻滚。 */
  function enhanceNumbers(root) {
    if (!root || typeof document === 'undefined') return
    const list = []
    if (root.nodeType === 1 && root.matches('[data-dm-key]')) list.push(root)
    if (root.querySelectorAll) list.push(...root.querySelectorAll('[data-dm-key]'))
    for (const el of list) {
      const target = String(el.dataset.dmValue ?? '')
      if (el.__dmBoundValue === target) continue
      el.__dmBoundValue = target
      animateNumber(el, target)
    }
  }

  // ================================================================ 点阵柱状图
  const chartCtrls = new WeakMap()
  function mountChart(el, values, labels, rows) {
    const cols = values.length
    const max = Math.max(1, ...values)
    const lit = values.map((v) => v > 0 ? Math.max(1, Math.round((v / max) * rows)) : 0)
    el.replaceChildren()
    el.classList.add('dot-chart')
    const grid = document.createElement('div')
    grid.className = 'dc-grid'
    grid.style.setProperty('--dc-cols', String(Math.max(1, cols)))
    const colsEl = []
    for (let x = 0; x < cols; x++) {
      const col = document.createElement('div')
      col.className = 'dc-col'
      col.dataset.col = String(x)
      const date = labels[x] || ''
      col.title = `${date ? date + ' · ' : ''}${Number(values[x]).toLocaleString()} tokens`
      const dots = []
      for (let y = rows - 1; y >= 0; y--) {
        const dot = document.createElement('i')
        dot.className = 'dc-dot'
        dot.dataset.row = String(y)
        col.append(dot)
        if (y < rows) dots[y] = dot
      }
      grid.append(col); colsEl.push(dots)
    }
    el.append(grid)
    if (labels.length > 0) {
      const foot = document.createElement('div')
      foot.className = 'dc-labels'
      const picks = [0, Math.floor((cols - 1) / 3), Math.floor((cols - 1) * 2 / 3), cols - 1]
      for (const idx of [...new Set(picks)]) {
        const s = document.createElement('span')
        s.textContent = shortDate(labels[idx] || '')
        foot.append(s)
      }
      el.append(foot)
    }
    const order = chartRevealOrder(lit, rows)
    let raf = 0, next = 0, latest = null
    const stop = () => { if (raf) cancelAnimationFrame(raf); raf = 0 }
    const finish = () => {
      stop()
      for (const d of el.querySelectorAll('.dc-dot')) d.classList.remove('is-on', 'is-latest')
      if (order.length > 0) {
        for (const p of order) colsEl[p.col][p.row].classList.add('is-on')
        colsEl[order.at(-1).col][order.at(-1).row].classList.add('is-latest')
      }
      el.classList.remove('is-animating')
      el.dataset.ready = 'true'
    }
    const tick = () => {
      if (!el.isConnected) return
      if (next >= order.length) { el.classList.remove('is-animating'); return }
      const p = order[next++]
      if (latest) latest.classList.remove('is-latest')
      const dot = colsEl[p.col][p.row]
      dot.classList.add('is-on', 'is-latest')
      latest = dot
      if (next < order.length) raf = requestAnimationFrame(tick)
      else { el.classList.remove('is-animating'); el.dataset.ready = 'true'; raf = 0 }
    }
    const start = () => {
      stop()
      for (const d of el.querySelectorAll('.dc-dot')) d.classList.remove('is-on', 'is-latest')
      el.dataset.ready = 'false'
      next = 0; latest = null
      if (reduced() || order.length === 0) { finish(); return }
      el.classList.add('is-animating')
      raf = requestAnimationFrame(tick)
    }
    chartCtrls.set(el, { start, finish, order, lit, colsEl })
    start()
  }
  /** 扫描 [data-dot-chart]；data-values 为 JSON 数组，data-dates 可选。 */
  function enhanceCharts(root) {
    if (!root || typeof document === 'undefined') return
    const list = []
    if (root.nodeType === 1 && root.matches('[data-dot-chart]')) list.push(root)
    if (root.querySelectorAll) list.push(...root.querySelectorAll('[data-dot-chart]'))
    for (const el of list) {
      if (el.__chartBound === el.dataset.values + '|' + el.dataset.rows) continue
      let values = []
      let labels = []
      try { values = JSON.parse(el.dataset.values || '[]') } catch { values = [] }
      try { labels = JSON.parse(el.dataset.dates || '[]') } catch { labels = [] }
      if (!Array.isArray(values) || values.length === 0) continue
      const rows = clamp(Number(el.dataset.rows) || 10, 3, 20)
      el.__chartBound = el.dataset.values + '|' + el.dataset.rows
      el.style.setProperty('--dc-rows', String(rows))
      mountChart(el, values.map((v) => Math.max(0, Number(v) || 0)), Array.isArray(labels) ? labels : [], rows)
    }
  }
  function replayCharts(root = document) {
    if (!root || !root.querySelectorAll) return
    for (const el of root.querySelectorAll('[data-dot-chart]')) chartCtrls.get(el)?.start()
  }

  // ================================================================ 像素溶解转场
  let activeDissolve = null
  const EMPTY_CLIP = 'polygon(0 0,0 0,0 0)'
  const pathCss = (d) => d ? `path("${d}")` : EMPTY_CLIP
  function cancelDissolve(panel) {
    if (activeDissolve && (!panel || activeDissolve.panel === panel)) activeDissolve.cancel()
  }
  /**
   * 旧页面随机逐格消失（前 200ms）→ 新页面随机逐格出现（后 200ms），总时长 400ms。
   * 旧/新层各用一份 clone 覆盖在面板区域，裁切用 clip-path:path() 的多个矩形子路径逐帧改写。
   */
  function dissolveReplace(panel, newRoot, opts = {}) {
    const duration = opts.duration ?? DISSOLVE_MS
    cancelDissolve(panel)
    if (!panel || !newRoot || typeof document === 'undefined') return Promise.resolve({ skipped: true })
    const parent = panel.parentElement
    if (reduced() || !panel.isConnected || !parent || !panel.firstChild || !(duration > 0)) {
      panel.replaceChildren(newRoot); panel.scrollTop = 0
      return Promise.resolve({ skipped: true, duration: 0 })
    }
    const rect = panel.getBoundingClientRect()
    const parentRect = parent.getBoundingClientRect()
    if (rect.width < 10 || rect.height < 10) {
      panel.replaceChildren(newRoot); panel.scrollTop = 0
      return Promise.resolve({ skipped: true, duration: 0 })
    }
    const oldScrollTop = panel.scrollTop
    const oldClone = panel.cloneNode(true)
    oldClone.removeAttribute('id')
    oldClone.removeAttribute('tabindex')
    oldClone.classList.add('dissolve-layer')
    oldClone.classList.add('dissolve-old')
    oldClone.setAttribute('aria-hidden', 'true')
    oldClone.setAttribute('inert', '')
    const newClone = newRoot.cloneNode(true)
    newClone.removeAttribute('id')
    newClone.classList.add('dissolve-layer')
    newClone.classList.add('dissolve-new')
    newClone.setAttribute('aria-hidden', 'true')
    newClone.setAttribute('inert', '')
    const cover = document.createElement('div')
    cover.className = 'dissolve-cover'
    const overlay = document.createElement('div')
    overlay.className = 'dissolve-overlay'
    overlay.setAttribute('aria-hidden', 'true')
    overlay.dataset.duration = String(duration)
    overlay.style.left = `${rect.left - parentRect.left}px`
    overlay.style.top = `${rect.top - parentRect.top}px`
    overlay.style.width = `${rect.width}px`
    overlay.style.height = `${rect.height}px`
    overlay.append(cover, newClone, oldClone)
    const cols = Math.max(6, Math.round(rect.width / 24))
    const rows = Math.max(6, Math.round(rect.height / 24))
    const total = cols * rows
    const cw = rect.width / cols
    const ch = rect.height / rows
    const outOrder = seededShuffle(total, (Math.random() * 0xFFFFFFFF) >>> 0)
    const inOrder = seededShuffle(total, (Math.random() * 0xFFFFFFFF) >>> 0)
    overlay.dataset.totalCells = String(total)
    overlay.dataset.cols = String(cols); overlay.dataset.rows = String(rows)
    panel.replaceChildren(newRoot)
    panel.scrollTop = 0
    parent.append(overlay)
    oldClone.scrollTop = oldScrollTop
    newClone.scrollTop = 0
    oldClone.style.clipPath = pathCss(dissolveClipPath(outOrder, cols, rows, cw, ch))
    newClone.style.clipPath = EMPTY_CLIP
    overlay.dataset.phase = 'out'
    overlay.dataset.removed = '0'
    overlay.dataset.shown = '0'
    let settled = false
    let raf = 0, timer = 0
    let resolvePromise
    const promise = new Promise((res) => { resolvePromise = res })
    const started = performance.now()
    const cleanup = () => {
      if (raf) cancelAnimationFrame(raf)
      if (timer) clearTimeout(timer)
      raf = 0; timer = 0
      overlay.remove()
      if (activeDissolve && activeDissolve.overlay === overlay) activeDissolve = null
    }
    const cancel = () => {
      if (settled) return
      settled = true
      cleanup()
      resolvePromise({ cancelled: true, duration: performance.now() - started })
    }
    const finish = () => {
      if (settled) return
      settled = true
      overlay.dataset.phase = 'done'
      overlay.dataset.removed = String(total)
      overlay.dataset.shown = String(total)
      cleanup()
      resolvePromise({ cancelled: false, duration: performance.now() - started, cells: total })
    }
    const tick = (now) => {
      if (settled) return
      const elapsed = Math.max(0, now - started)
      const half = duration / 2
      if (elapsed < half) {
        const k = Math.min(total, Math.max(0, Math.floor((elapsed / half) * total)))
        oldClone.style.clipPath = pathCss(dissolveClipPath(outOrder.slice(k), cols, rows, cw, ch))
        newClone.style.clipPath = EMPTY_CLIP
        overlay.dataset.phase = 'out'
        overlay.dataset.removed = String(k)
        overlay.dataset.shown = '0'
      } else {
        const k = Math.min(total, Math.max(0, Math.floor(((elapsed - half) / half) * total)))
        oldClone.style.clipPath = EMPTY_CLIP
        newClone.style.clipPath = pathCss(dissolveClipPath(inOrder.slice(0, k), cols, rows, cw, ch))
        overlay.dataset.phase = 'in'
        overlay.dataset.removed = String(total)
        overlay.dataset.shown = String(k)
      }
      if (elapsed >= duration) { finish(); return }
      raf = requestAnimationFrame(tick)
    }
    activeDissolve = { panel, overlay, cancel, startedAt: started }
    timer = setTimeout(finish, duration)
    raf = requestAnimationFrame(tick)
    return promise
  }
  function activeDissolveSnapshot() {
    if (!activeDissolve) return null
    const o = activeDissolve.overlay
    return {
      phase: o.dataset.phase, removed: Number(o.dataset.removed), shown: Number(o.dataset.shown),
      totalCells: Number(o.dataset.totalCells), duration: Number(o.dataset.duration),
      elapsed: performance.now() - activeDissolve.startedAt,
    }
  }

  // ================================================================ 四档渐变网点悬停
  const HOVER_SELECTOR = '.card, .stat-tile, .hit, .note-card, .task-item, .session-row, .file-row, .queue-item, .doc-row, .branch-row, .job-row'
  let hoverBinding = null
  let hoverState = { el: null, level: 0, dir: 0, timer: 0, upMs: 55, downMs: 45 }
  function applyHalftone(el, level) {
    if (!el) return
    if (level <= 0) el.removeAttribute('data-hover-dots')
    else el.dataset.hoverDots = String(level)
  }
  function clearHoverTimer() { if (hoverState.timer) { clearTimeout(hoverState.timer); hoverState.timer = 0 } }
  function hoverTick() {
    hoverState.timer = 0
    if (!hoverState.el) return
    if (!hoverState.el.isConnected) { hoverState.el = null; return }
    hoverState.level = halftoneNext(hoverState.level, hoverState.dir)
    applyHalftone(hoverState.el, hoverState.level)
    if (hoverState.dir > 0 && hoverState.level < HALFTONE_MAX) hoverState.timer = setTimeout(hoverTick, hoverState.upMs)
    else if (hoverState.dir < 0 && hoverState.level > 0) hoverState.timer = setTimeout(hoverTick, hoverState.downMs)
    else if (hoverState.dir < 0) { hoverState.el = null }
  }
  function hoverEnter(el) {
    if (!el) return
    if (hoverState.el === el && hoverState.dir > 0) return
    clearHoverTimer()
    if (reduced()) {
      if (hoverState.el && hoverState.el !== el) applyHalftone(hoverState.el, 0)
      hoverState.el = el; hoverState.dir = 1; hoverState.level = HALFTONE_MAX
      applyHalftone(el, HALFTONE_MAX)
      return
    }
    if (hoverState.el && hoverState.el !== el) { applyHalftone(hoverState.el, 0); hoverState.level = 0 }
    hoverState.el = el; hoverState.dir = 1
    if (hoverState.level <= 0) hoverState.level = 0
    if (hoverState.level === 0) { hoverState.level = 1; applyHalftone(el, 1) }
    if (hoverState.level < HALFTONE_MAX) hoverState.timer = setTimeout(hoverTick, hoverState.upMs)
  }
  function hoverLeave(el) {
    if (hoverState.el !== el || hoverState.dir < 0) return
    clearHoverTimer()
    if (reduced()) {
      hoverState.level = 0; hoverState.dir = -1; hoverState.el = null
      applyHalftone(el, 0)
      return
    }
    hoverState.dir = -1
    if (hoverState.level > 0) {
      hoverState.level--
      applyHalftone(el, hoverState.level)
      if (hoverState.level > 0) hoverState.timer = setTimeout(hoverTick, hoverState.downMs)
      else hoverState.el = null
    }
  }
  function resetHalftone() {
    clearHoverTimer()
    if (hoverState.el) applyHalftone(hoverState.el, 0)
    hoverState = { ...hoverState, el: null, level: 0, dir: 0, timer: 0 }
  }
  /** 全局事件委托：pointerover 逐档升（1→2→3→4），pointerout 逐档降（3→2→1→0）。 */
  function bindHalftoneHover(root = document, opts = {}) {
    if (hoverBinding) {
      root.removeEventListener('pointerover', hoverBinding.over)
      root.removeEventListener('pointerout', hoverBinding.out)
    }
    hoverState.upMs = opts.upMs ?? 55
    hoverState.downMs = opts.downMs ?? 45
    const over = (e) => {
      if (e.pointerType === 'touch') return
      const el = e.target && e.target.closest ? e.target.closest(HOVER_SELECTOR) : null
      if (!el) return
      const prev = e.relatedTarget && e.relatedTarget.closest ? e.relatedTarget.closest(HOVER_SELECTOR) : null
      if (prev === el) return
      hoverEnter(el)
    }
    const out = (e) => {
      const el = e.target && e.target.closest ? e.target.closest(HOVER_SELECTOR) : null
      if (!el) return
      const next = e.relatedTarget && e.relatedTarget.closest ? e.relatedTarget.closest(HOVER_SELECTOR) : null
      if (next === el) return
      hoverLeave(el)
    }
    hoverBinding = { over, out, root }
    root.addEventListener('pointerover', over)
    root.addEventListener('pointerout', out)
  }
  function hoverSnapshot() {
    return { level: hoverState.level, direction: hoverState.dir, key: hoverState.el?.dataset?.dmKey ?? null, connected: !!hoverState.el?.isConnected }
  }

  // ================================================================ 20 格帧加载条
  function createFrameLoader(host, opts = {}) {
    if (!host) return null
    const holdAt = Math.min(FRAME_LOADER_CELLS - 1, opts.holdAt ?? 18)
    host.classList.add('frame-loader')
    host.innerHTML =
      `<span class="fl-cells" aria-hidden="true">${Array.from({ length: FRAME_LOADER_CELLS }, () => '<i></i>').join('')}</span>` +
      '<span class="fl-pct">0%</span><span class="fl-check" aria-hidden="true"></span>'
    const cells = Array.from(host.querySelectorAll('.fl-cells i'))
    const pct = host.querySelector('.fl-pct')
    const check = host.querySelector('.fl-check')
    check.innerHTML = pixelSvg('check')
    let count = 0, target = 0, state = 'idle', raf = 0
    function paint() {
      cells.forEach((c, i) => c.classList.toggle('is-on', i < count))
      pct.textContent = `${loaderPercent(count)}%`
      host.dataset.state = state
      host.dataset.cells = String(count)
      host.setAttribute('aria-valuenow', String(count))
      host.setAttribute('aria-valuetext', `${loaderPercent(count)}%${state === 'done' ? ' 完成' : ''}`)
      host.classList.toggle('is-done', state === 'done')
    }
    function stop() { if (raf) cancelAnimationFrame(raf); raf = 0 }
    function tick() {
      // 每个显示帧恰好点亮一格；不用时间差补格，也不做任何宽度补间。
      if (state === 'loading') {
        if (count >= target) { raf = 0; return }
        count++; paint()
        if (count >= target) { raf = 0; return }
        raf = requestAnimationFrame(tick)
        return
      }
      if (state === 'finishing') {
        if (count < target) count++
        if (count >= FRAME_LOADER_CELLS) { state = 'done'; paint(); raf = 0; return }
        paint()
        raf = requestAnimationFrame(tick)
        return
      }
      raf = 0
    }
    function ensure() { if (!raf) raf = requestAnimationFrame(tick) }
    const api = {
      start() {
        stop()
        count = 0; target = holdAt; state = 'loading'
        paint(); ensure()
      },
      complete() {
        if (state === 'idle' || state === 'done') {
          count = FRAME_LOADER_CELLS; target = count; state = 'done'
          paint(); stop(); return
        }
        target = FRAME_LOADER_CELLS
        state = 'finishing'
        ensure()
      },
      reset() { stop(); count = 0; target = 0; state = 'idle'; paint() },
      snapshot() { return { count, state, percent: loaderPercent(count) } },
    }
    host.__frameLoader = api
    api.reset()
    return api
  }

  // ================================================================ 逐字数字高亮
  function highlightDigitsIn(root) {
    if (!root || typeof document === 'undefined' || typeof document.createTreeWalker !== 'function') return root
    if (!root.childNodes || root.childNodes.length === 0) return root
    const skip = new Set(['PRE', 'CODE', 'KBD', 'SAMP', 'SCRIPT', 'STYLE', 'MATH', 'SVG'])
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!/[0-9]/.test(node.nodeValue || '')) return NodeFilter.FILTER_REJECT
        let p = node.parentElement
        while (p && p !== root.parentElement) {
          if (skip.has(p.tagName) || p.classList?.contains('num') || p.classList?.contains('dm')) return NodeFilter.FILTER_REJECT
          p = p.parentElement
        }
        return NodeFilter.FILTER_ACCEPT
      },
    })
    const nodes = []
    while (walker.nextNode()) nodes.push(walker.currentNode)
    for (const node of nodes) {
      const text = node.nodeValue || ''
      const re = /[0-9]+(?:[.,][0-9]+)*%?/g
      const frag = document.createDocumentFragment()
      let at = 0, m
      while ((m = re.exec(text))) {
        if (m.index > at) frag.append(document.createTextNode(text.slice(at, m.index)))
        const span = document.createElement('span')
        span.className = 'num'
        span.textContent = m[0]
        frag.append(span)
        at = m.index + m[0].length
      }
      if (at === 0) continue
      if (at < text.length) frag.append(document.createTextNode(text.slice(at)))
      node.parentNode.replaceChild(frag, node)
    }
    return root
  }
  /**
   * 把已经渲染好的富文本 DOM 截到前 limit 个可见字符，并把游标插在截断位置。
   * 用于流式回复：格式（标题 / 表格 / 数学公式）从一开始就完整排版，只逐字露出。
   */
  function clipDomToChars(root, limit, cursor) {
    if (!root || !cursor) return 0
    const max = Math.max(0, Math.floor(Number(limit) || 0))
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const p = node.parentElement
        if (!p || p.closest('script,style')) return NodeFilter.FILTER_REJECT
        return node.nodeValue && node.nodeValue.length > 0 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
      },
    })
    const nodes = []
    while (walker.nextNode()) nodes.push(walker.currentNode)
    let consumed = 0
    let cut = null
    let cutKeepsText = false
    for (const node of nodes) {
      const text = node.nodeValue || ''
      if (consumed + text.length <= max) { consumed += text.length; continue }
      const remain = max - consumed
      cut = node
      if (remain > 0) {
        node.nodeValue = text.slice(0, remain)
        consumed = max
        cutKeepsText = true
      }
      break
    }
    if (cut) {
      if (cutKeepsText) cut.parentNode.insertBefore(cursor, cut.nextSibling)
      else cut.parentNode.insertBefore(cursor, cut)
      try {
        const range = document.createRange()
        range.setStartAfter(cursor)
        range.setEnd(root, root.childNodes.length)
        range.deleteContents()
      } catch { /* 极端 DOM 变动下就保持 cursor 后的内容 */ }
    } else {
      const tail = nodes[nodes.length - 1]
      ;(tail ? tail.parentNode : root).appendChild(cursor)
    }
    return consumed
  }

  function enhance(root) {
    enhanceNumbers(root)
    enhanceCharts(root)
  }

  return {
    DIGIT_ROWS, ICON_PATHS, TINY_DIGITS,
    FRAME_MS, DISSOLVE_MS, HALFTONE_MAX, FRAME_LOADER_CELLS, TYPE_BLINK_MS, TYPE_MAX_MS,
    seededShuffle, dissolveClipPath, digitRollPlan, rollDirection, chartRevealOrder,
    loaderPercent, halftoneNext, typewriterFrame, highlightNumbersHtml, shortDate, escapeHtml,
    pixelSvg, pixelDigitsSvg, rowsToSvg,
    enhance, enhanceNumbers, enhanceCharts, replayCharts,
    dissolveReplace, cancelDissolve, activeDissolveSnapshot,
    bindHalftoneHover, resetHalftone, hoverSnapshot,
    createFrameLoader,
    highlightDigitsIn,
    clipDomToChars,
  }
})
