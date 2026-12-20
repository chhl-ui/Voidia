/** Daily token totals from the owner cost query. */

import { useMemo, useState, type CSSProperties, type JSX } from 'react'

interface ActivityDay {
  day?: string
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  totalTokens?: number
  calls?: number
  usd?: number
}

export interface TokenActivity {
  windowDays?: number
  todayKey?: string
  todayTokens?: number
  yearTokens?: number
  peakTokens?: number
  peakDay?: string
  activeDays?: number
  days?: ActivityDay[]
}

const DAY_MS = 86_400_000

function parseDay(value: unknown): Date | null {
  if (typeof value !== 'string') return null
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!m) return null
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
}

function dayKey(d: Date): string {
  return d.toISOString().slice(0, 10)
}

export function fmtCompactTokens(n: number): string {
  const v = Number.isFinite(n) ? Math.max(0, n) : 0
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(1)}B`
  if (v >= 1_000_000) {
    const m = v / 1_000_000
    return `${m >= 100 ? Math.round(m).toString() : m.toFixed(1)}M`
  }
  if (v >= 1_000) return `${Math.round(v / 1_000)}K`
  return String(Math.round(v))
}

function fmtNum(n: number): string {
  const v = Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0
  return v.toLocaleString('en-US')
}

interface CalendarCell {
  key: string
  value: number
  outside: boolean
}

export function TokenHeatmap({ activity }: { activity?: TokenActivity }): JSX.Element {
  const a = activity ?? {}
  const days = useMemo<ActivityDay[]>(() => (Array.isArray(a.days) ? a.days.filter((d) => d && typeof d.day === 'string') : []), [a.days])
  const dayMap = useMemo(() => {
    const m = new Map<string, ActivityDay>()
    for (const d of days) if (d.day) m.set(d.day, d)
    return m
  }, [days])

  const sums = useMemo(() => {
    let total = 0
    let input = 0
    let cacheRead = 0
    let peak = 0
    let active = 0
    for (const d of days) {
      const t = Math.max(0, Number(d.totalTokens) || 0)
      total += t
      input += Math.max(0, Number(d.inputTokens) || 0)
      cacheRead += Math.max(0, Number(d.cacheReadTokens) || 0)
      if (t > peak) peak = t
      if (t > 0) active += 1
    }
    return { total, input, cacheRead, peak, active }
  }, [days])

  const totalAll = a.yearTokens != null && Number.isFinite(Number(a.yearTokens)) ? Math.max(0, Number(a.yearTokens)) : sums.total
  const peakTokens = a.peakTokens != null && Number.isFinite(Number(a.peakTokens)) ? Math.max(0, Number(a.peakTokens)) : sums.peak
  const activeDays = a.activeDays != null && Number.isFinite(Number(a.activeDays)) ? Math.max(0, Number(a.activeDays)) : sums.active
  const todayKey = typeof a.todayKey === 'string' && a.todayKey !== '' ? a.todayKey : (days.length > 0 ? days[days.length - 1].day ?? '' : '')
  const todayTokens = a.todayTokens != null && Number.isFinite(Number(a.todayTokens))
    ? Math.max(0, Number(a.todayTokens))
    : (dayMap.get(todayKey)?.totalTokens ?? 0)

  const cacheShare = totalAll > 0 ? Math.round((sums.cacheRead / totalAll) * 100) : 0
  const cacheHit = sums.cacheRead + sums.input > 0 ? Math.round((sums.cacheRead / (sums.cacheRead + sums.input)) * 100)+'%' : '—'
  const netBilled = Math.max(0, totalAll - sums.cacheRead)

  const end = parseDay(todayKey) ?? parseDay(days.length > 0 ? days[days.length - 1].day : '') ?? new Date()
  const windowDays = Math.max(1, Math.round(Number(a.windowDays) || 365))

  const calendar = useMemo(() => {
    const endUtc = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate())
    const startUtc = endUtc - (windowDays - 1) * DAY_MS
    const startDow = new Date(startUtc).getUTCDay()
    const gridStart = startUtc - startDow * DAY_MS
    const totalSlots = (startDow + windowDays) % 7 === 0 ? startDow + windowDays : Math.ceil((startDow + windowDays) / 7) * 7
    const cols = totalSlots / 7
    const weeks: CalendarCell[][] = []
    for (let c = 0; c < cols; c += 1) {
      const col: CalendarCell[] = []
      for (let r = 0; r < 7; r += 1) {
        const utc = gridStart + (c * 7 + r) * DAY_MS
        const outside = utc < startUtc || utc > endUtc
        const key = dayKey(new Date(utc))
        const rec = dayMap.get(key)
        col.push({ key, value: rec ? Math.max(0, Number(rec.totalTokens) || 0) : 0, outside })
      }
      weeks.push(col)
    }
    const labels: Array<{ col: number; text: string }> = []
    let lastMonth = -1
    for (let c = 0; c < cols; c += 1) {
      const firstDayCell = weeks[c].find((cell) => !cell.outside && parseDay(cell.key)?.getUTCDate() === 1)
      const firstInWindow = weeks[c].find((cell) => !cell.outside)
      if (firstDayCell) {
        const month = parseDay(firstDayCell.key)!.getUTCMonth()
        if (month !== lastMonth) {
          labels.push({ col: c, text: `${month + 1}月` })
          lastMonth = month
        }
      } else if (c === 0 && firstInWindow) {
        const date = parseDay(firstInWindow.key)!
        labels.push({ col: 0, text: `${date.getUTCMonth() + 1}月` })
        lastMonth = date.getUTCMonth()
      }
    }
    if (labels[1]?.col < 4) labels.shift()
    return { weeks, cols, labels }
  }, [dayMap, end, windowDays])

  const defaultDay = todayKey !== '' ? todayKey : dayKey(end)
  const [selectedDay, setSelectedDay] = useState(defaultDay)
  const [hoverDay, setHoverDay] = useState<string | null>(null)
  const activeKey = selectedDay >= calendar.weeks[0][0].key && selectedDay <= todayKey ? selectedDay : defaultDay
  const detailKey = hoverDay ?? activeKey
  const detailRec = dayMap.get(detailKey)

  const levelOf = (v: number): number => {
    if (v <= 0) return 0
    const ratio = v / Math.max(1, peakTokens)
    if (ratio <= 0.2) return 1
    if (ratio <= 0.45) return 2
    if (ratio <= 0.7) return 3
    return 4
  }

  const colStyle = { '--thm-cols': calendar.cols } as CSSProperties

  return (
    <section className="thm-card" aria-label="Token 活动">
      <div className="section-head">
        <h2>Token 用量</h2><span className="muted">近一年 · 缓存命中 {cacheHit}</span>
      </div>
      <div className="thm-stats">
        <div className="thm-stat">
          <div className="thm-stat-k">今日 Token</div>
          <div className="thm-stat-v">{fmtCompactTokens(todayTokens)}</div>
        </div>
        <div className="thm-stat">
          <div className="thm-stat-k">近一年总量</div>
          <div className="thm-stat-v">{fmtCompactTokens(totalAll)}</div>
        </div>
        <div className="thm-stat">
          <div className="thm-stat-k">单日峰值</div>
          <div className="thm-stat-v">{fmtCompactTokens(peakTokens)}</div>
        </div>
        <div className="thm-stat">
          <div className="thm-stat-k">活跃天数</div>
          <div className="thm-stat-v">{activeDays}</div>
        </div>
      </div>

      {days.length > 0 ? (
        <>
          <div className="thm-months" style={colStyle} aria-hidden="true">
            {calendar.labels.map((l) => (
              <span key={`${l.col}-${l.text}`} className="thm-month" style={{ gridColumnStart: l.col + 1 }}>{l.text}</span>
            ))}
          </div>
          <div
            className="thm-grid"
            role="grid"
            aria-label="Token 活动日历热力图"
            style={colStyle}
            onMouseLeave={() => setHoverDay(null)}
          >
            {calendar.weeks.map((week) => week.map((cell) => {
              if (cell.outside) return <i key={cell.key} className="thm-cell is-outside" aria-hidden="true" />
              const lv = levelOf(cell.value)
              const tip = `${cell.key} · ${fmtCompactTokens(cell.value)} Token`
              return (
                <div
                  key={cell.key}
                  role="gridcell"
                  aria-label={tip}
                  title={tip}
                  tabIndex={cell.key===activeKey ? 0 : -1}
                  onKeyDown={e=>{
                    const delta = { ArrowUp:-1, ArrowDown:1, ArrowLeft:-7, ArrowRight:7 }[e.key]
                    if (!delta) return
                    e.preventDefault()
                    const next = dayKey(new Date(parseDay(cell.key).getTime() + delta*DAY_MS))
                    const el = e.currentTarget.parentElement.querySelector<HTMLElement>('[data-day="'+next+'"]')
                    if (el) { setSelectedDay(next); el.focus() }
                  }}
                  data-day={cell.key}
                  data-value={cell.value}
                  data-level={lv}
                  className={`thm-cell lv${lv}${cell.key === activeKey ? ' is-selected' : ''}`}
                  onMouseEnter={() => setHoverDay(cell.key)}
                  onClick={() => setSelectedDay(cell.key)}
                >
                  <span className="sr-only">{tip}</span>
                </div>
              )
            }))}
          </div>

          <div className="thm-detail">
            <span className="thm-detail-text">
              {detailKey} · {fmtCompactTokens(detailRec ? Number(detailRec.totalTokens) || 0 : 0)} Token · 输入 {fmtNum(detailRec ? Number(detailRec.inputTokens) || 0 : 0)} / 输出 {fmtNum(detailRec ? Number(detailRec.outputTokens) || 0 : 0)}
            </span>
            <span className="thm-legend" aria-label="颜色深浅表示 Token 用量">
              少
              {[0, 1, 2, 3, 4].map((n) => <i key={n} className={`thm-legend-cell lv${n}`} />)}
              多
            </span>
          </div>
          <details className="thm-note"><summary>统计说明</summary>本机全部项目日志，含主会话、子任务与旁路请求。缓存读取占总量 {cacheShare}%，扣除缓存后 {fmtNum(netBilled)} Token，未缓存输入 {fmtNum(sums.input)}。</details>
        </>
      ) : (
        <div className="thm-empty">— 暂无用量记录 —</div>
      )}
    </section>
  )
}
