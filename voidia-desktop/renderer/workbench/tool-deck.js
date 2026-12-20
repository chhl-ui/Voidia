/**
 * VOIDIA 战术工具遥测盒与工作脉络纯逻辑辅助模块（零 DOM 依赖，浏览器与 Node 单测共用）。
 *
 * 导出：window.VOIDIAToolDeck / module.exports
 * - KIND_META / inferKind：8 类工具语义配色、缩写代码与图标路径
 * - fmtDuration：毫秒级/秒级/分钟级耗时格式化
 * - inferLangFromPath：从文件路径推断语法高亮语言
 * - buildUnifiedDiff：轻量行级红绿 Diff 构造（带前后上下文、加减计数与截断保护）
 * - parseSummaryFields：解析 mem_summaries 结构化键值行（当前状态 / 下一步待办 / 产物路径等）
 */
'use strict'

;((root) => {
  const KIND_META = {
    shell: { label: '终端', code: 'SH', tone: 'shell', icon: 'M4 17l6-5-6-5M12 19h8' },
    read: { label: '读取', code: 'RD', tone: 'read', icon: 'M6 3h8l5 5v13H6zM14 3v5h5M9 13h6M9 17h4' },
    edit: { label: '变更', code: 'DF', tone: 'edit', icon: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z' },
    search: { label: '检索', code: 'SR', tone: 'search', icon: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-3.5-3.5' },
    memory: { label: '记忆', code: 'MM', tone: 'memory', icon: 'M12 3l8 4.5v9L12 21l-8-4.5v-9z' },
    task: { label: '任务', code: 'TK', tone: 'task', icon: 'M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01' },
    web: { label: '网络', code: 'WB', tone: 'web', icon: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zM2 12h20' },
    other: { label: '工具', code: 'TL', tone: 'other', icon: 'M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17l3 3 5.3-5.3a4 4 0 0 0 5.4-5.4l-2.3 2.3-2-2z' },
  }

  function inferKind(name, explicitKind) {
    if (explicitKind && KIND_META[explicitKind]) return explicitKind
    const n = String(name || '')
    if (n === 'pwsh' || n === 'bash') return 'shell'
    if (n === 'read' || n === 'voidia_doc_inspect') return 'read'
    if (n === 'write' || n === 'edit') return 'edit'
    if (n === 'glob' || n === 'grep' || n === 'voidia_kb_search') return 'search'
    if (n.startsWith('voidia_memory_') || n.startsWith('voidia_intent_')) return 'memory'
    if (n.startsWith('voidia_task_') || n.startsWith('voidia_step_') || n.startsWith('voidia_explore_') || n === 'voidia_subtask') return 'task'
    if (n.startsWith('voidia_web_')) return 'web'
    return 'other'
  }

  function fmtDuration(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return ''
    if (ms < 1000) return `${Math.round(ms)}ms`
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
    const m = Math.floor(ms / 60_000)
    const s = Math.round((ms % 60_000) / 1000)
    return `${m}m ${s}s`
  }

  function inferLangFromPath(pathStr) {
    const s = String(pathStr || '').toLowerCase()
    const ext = s.includes('.') ? s.slice(s.lastIndexOf('.') + 1) : ''
    const map = {
      js: 'js', cjs: 'js', mjs: 'js', jsx: 'js',
      ts: 'ts', tsx: 'ts',
      py: 'python',
      ps1: 'pwsh', psm1: 'pwsh',
      sh: 'bash', bash: 'bash',
      json: 'json',
      css: 'css',
      html: 'html', htm: 'html', xml: 'html', svg: 'html',
      sql: 'sql',
      yml: 'yaml', yaml: 'yaml',
      md: 'text', txt: 'text',
    }
    return map[ext] || 'text'
  }

  /**
   * 轻量行级 Diff：去公共前后缀 + 保留最多 2 行上下文；大块变更直接做有序删增对齐，
   * 绝不跑 O(N*M) 超长 DP 卡死渲染线程。
   */
  function buildUnifiedDiff(oldText, newText, maxLines = 90) {
    const a = oldText === '' || oldText === undefined ? [] : String(oldText).split(/\r?\n/)
    const b = newText === '' || newText === undefined ? [] : String(newText).split(/\r?\n/)

    let prefix = 0
    while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1

    let aEnd = a.length - 1
    let bEnd = b.length - 1
    while (aEnd >= prefix && bEnd >= prefix && a[aEnd] === b[bEnd]) {
      aEnd -= 1
      bEnd -= 1
    }

    const lines = []
    const ctxStart = Math.max(0, prefix - 2)
    for (let i = ctxStart; i < prefix; i += 1) {
      lines.push({ type: 'ctx', oldNo: i + 1, newNo: i + 1, text: a[i] })
    }

    let removed = 0
    for (let i = prefix; i <= aEnd; i += 1) {
      removed += 1
      lines.push({ type: 'del', oldNo: i + 1, newNo: null, text: a[i] })
    }

    let added = 0
    for (let i = prefix; i <= bEnd; i += 1) {
      added += 1
      lines.push({ type: 'add', oldNo: null, newNo: i + 1, text: b[i] })
    }

    const suffixCount = Math.min(2, a.length - 1 - aEnd)
    for (let k = 1; k <= suffixCount; k += 1) {
      lines.push({ type: 'ctx', oldNo: aEnd + k + 1, newNo: bEnd + k + 1, text: a[aEnd + k] })
    }

    const truncated = lines.length > maxLines
    return {
      added,
      removed,
      truncated,
      lines: truncated ? lines.slice(0, maxLines) : lines,
    }
  }

  /** 解析归档摘要里的结构化行（如 `当前状态：...`、`下一步待办：...`）。 */
  function parseSummaryFields(text) {
    const rawLines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    const fields = []
    const plain = []
    for (const line of rawLines) {
      const m = line.match(/^([^：:]{2,14})[：:]\s*(.+)$/)
      if (m) fields.push({ key: m[1].trim(), value: m[2].trim() })
      else plain.push(line)
    }
    return { fields, plain }
  }

  // ---- Token 活动计量纯函数（每日热力图 / 每周柱状 / 累计曲线）

  function fmtCompactTokens(n) {
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '0'
    if (n < 1000) return String(Math.round(n))
    if (n < 1_000_000) {
      const v = n / 1000
      return v >= 100 ? `${Math.round(v)}K` : `${v.toFixed(1).replace(/\.0$/, '')}K`
    }
    if (n < 1_000_000_000) {
      const v = n / 1_000_000
      return v >= 100 ? `${Math.round(v)}M` : `${v.toFixed(1).replace(/\.0$/, '')}M`
    }
    const v = n / 1_000_000_000
    return v >= 100 ? `${Math.round(v)}B` : `${v.toFixed(1)}B`
  }

  function parseDayKey(key) {
    const m = typeof key === 'string' ? key.match(/^(\d{4})-(\d{2})-(\d{2})$/) : null
    if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
    const now = new Date()
    return new Date(now.getFullYear(), now.getMonth(), now.getDate())
  }

  function formatDayKey(d) {
    const y = d.getFullYear()
    const m = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    return `${y}-${m}-${day}`
  }

  function addDays(d, delta) {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + delta)
  }

  function intensityLevel(val, peak) {
    if (!val || val <= 0 || !peak || peak <= 0) return 0
    if (val >= peak) return 4
    const ratio = Math.log1p(val) / Math.log1p(peak)
    if (ratio <= 0.32) return 1
    if (ratio <= 0.58) return 2
    if (ratio <= 0.82) return 3
    return 4
  }

  function indexDays(days) {
    const map = new Map()
    for (const row of Array.isArray(days) ? days : []) {
      if (row && typeof row.day === 'string') map.set(row.day, row)
    }
    return map
  }

  /**
   * 构造近一年（365 天）的 7 行 × N 列热力图网格 + 月份刻度。
   * 行序：0=周日 .. 6=周六；窗口外格子标记 inWindow=false。
   */
  function buildTokenHeatmap(days, todayKey) {
    const endDate = parseDayKey(todayKey)
    const startDate = addDays(endDate, -364)
    const gridStart = addDays(startDate, -startDate.getDay())
    const gridEnd = addDays(endDate, 6 - endDate.getDay())
    const byDay = indexDays(days)

    let peak = 0
    for (const row of byDay.values()) {
      if (row.totalTokens > peak) peak = row.totalTokens
    }

    const weeks = []
    const months = []
    let lastMonthCol = -99
    let cur = gridStart
    let col = 0

    while (cur <= gridEnd) {
      const cells = []
      let monthMark = null
      for (let row = 0; row < 7; row += 1) {
        const d = addDays(cur, row)
        const key = formatDayKey(d)
        const inWindow = d >= startDate && d <= endDate
        const rec = inWindow ? byDay.get(key) : undefined
        const totalTokens = rec ? Number(rec.totalTokens || 0) : 0
        const inputTokens = rec ? Number(rec.inputTokens || 0) : 0
        const outputTokens = rec ? Number(rec.outputTokens || 0) : 0
        const cacheReadTokens = rec ? Number(rec.cacheReadTokens || 0) : 0
        const cacheWriteTokens = rec ? Number(rec.cacheWriteTokens || 0) : 0
        const calls = rec ? Number(rec.calls || 0) : 0
        const usd = rec ? Number(rec.usd || 0) : 0
        cells.push({
          day: key,
          inWindow,
          totalTokens,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          calls,
          usd,
          level: inWindow ? intensityLevel(totalTokens, peak) : -1,
        })
        if (inWindow && (d.getDate() === 1 || (col === 0 && row === startDate.getDay()))) {
          monthMark = `${d.getMonth() + 1}月`
        }
      }
      if (monthMark !== null && col - lastMonthCol >= 3) {
        months.push({ col, label: monthMark })
        lastMonthCol = col
      }
      weeks.push(cells)
      cur = addDays(cur, 7)
      col += 1
    }

    return {
      weeks,
      months,
      peakTokens: peak,
      todayKey: formatDayKey(endDate),
      startKey: formatDayKey(startDate),
    }
  }

  /** 按周汇总近一年 Token 柱状序列（每列对应热力图同一周）。 */
  function buildWeeklySeries(days, todayKey) {
    const hm = buildTokenHeatmap(days, todayKey)
    let maxWeekTokens = 0
    const bars = hm.weeks.map((cells) => {
      const inWin = cells.filter((c) => c.inWindow)
      const startDay = inWin[0]?.day ?? cells[0].day
      const endDay = inWin[inWin.length - 1]?.day ?? cells[6].day
      let totalTokens = 0
      let inputTokens = 0
      let outputTokens = 0
      let cacheReadTokens = 0
      let cacheWriteTokens = 0
      let calls = 0
      for (const c of inWin) {
        totalTokens += c.totalTokens
        inputTokens += c.inputTokens
        outputTokens += c.outputTokens
        cacheReadTokens += c.cacheReadTokens
        cacheWriteTokens += c.cacheWriteTokens
        calls += c.calls
      }
      if (totalTokens > maxWeekTokens) maxWeekTokens = totalTokens
      return { startDay, endDay, totalTokens, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, calls }
    })
    return { bars, months: hm.months, maxWeekTokens }
  }

  /** 按周采样构造近一年累计 Token 曲线点列。 */
  function buildCumulativeSeries(days, todayKey) {
    const wk = buildWeeklySeries(days, todayKey)
    let acc = 0
    let accIn = 0
    let accOut = 0
    let accCache = 0
    const points = wk.bars.map((b) => {
      acc += b.totalTokens
      accIn += b.inputTokens + b.cacheReadTokens + b.cacheWriteTokens
      accOut += b.outputTokens
      accCache += b.cacheReadTokens
      return {
        day: b.endDay,
        startDay: b.startDay,
        weekTokens: b.totalTokens,
        cumulativeTokens: acc,
        cumulativeInput: accIn,
        cumulativeOutput: accOut,
        cumulativeCacheRead: accCache,
      }
    })
    return { points, months: wk.months, totalTokens: acc }
  }

  const api = {
    KIND_META,
    inferKind,
    fmtDuration,
    inferLangFromPath,
    buildUnifiedDiff,
    parseSummaryFields,
    fmtCompactTokens,
    buildTokenHeatmap,
    buildWeeklySeries,
    buildCumulativeSeries,
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = api
  if (root) root.VOIDIAToolDeck = api
})(typeof globalThis !== 'undefined' ? globalThis : window)
