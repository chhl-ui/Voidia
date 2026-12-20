import { useEffect, useMemo, useState, type CSSProperties, type JSX } from 'react'
import { chartRevealOrder } from '../lib/motion'

/**
 * 点阵柱图：每列固定 rows 个圆点，按「先列左→右，列内自下而上」逐帧点亮；
 * 每帧一个点，最新点点橙，完成后最后一点保持橙色。空列保留未点亮底点。
 */
export function DotChart({ values, labels, rows = 10, className = '' }: { values: number[]; labels?: string[]; rows?: number; className?: string }): JSX.Element {
  const safeValues = useMemo(() => (Array.isArray(values) ? values.map((v) => Math.max(0, Number(v) || 0)) : []), [values])
  const max = Math.max(1, ...safeValues)
  const litCounts = useMemo(() => safeValues.map((n) => {
    if (n <= 0) return 0
    const scaled = Math.round((n / max) * rows)
    return Math.min(rows, Math.max(1, scaled))
  }), [safeValues, max, rows])

  const order = useMemo(() => chartRevealOrder(litCounts, rows), [litCounts, rows])
  const posMap = useMemo(() => {
    const m = new Map<string, number>()
    order.forEach((p, i) => m.set(`${p.col}:${p.row}`, i + 1))
    return m
  }, [order])

  const [lit, setLit] = useState(0)

  useEffect(() => {
    const reduced = typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    if (reduced || order.length === 0) {
      setLit(order.length)
      return
    }
    setLit(0)
    let k = 0
    let raf = 0
    let cancelled = false
    const step = () => {
      if (cancelled) return
      k += 1
      setLit(k)
      if (k < order.length) raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => { cancelled = true; cancelAnimationFrame(raf) }
  }, [order])

  const gridStyle = { '--dc-cols': Math.max(1, safeValues.length) } as CSSProperties
  const firstLabel = labels && labels.length > 0 ? labels[0] : ''
  const lastLabel = labels && labels.length > 0 ? labels[labels.length - 1] : ''

  return (
    <div className={`dot-chart${className ? ' ' + className : ''}`}>
      <div className="dc-grid" style={gridStyle} role="img" aria-label={`点阵柱图 ${safeValues.length} 列`}>
        {safeValues.map((_, x) => (
          <div className="dc-col" key={x}>
            {Array.from({ length: rows }, (_unused, r) => {
              const y = rows - 1 - r
              const pos = posMap.get(`${x}:${y}`) ?? 0
              const on = pos > 0 && pos <= lit
              const latest = on && pos === lit
              return <i key={y} className={`dc-dot${on ? ' is-on' : ''}${latest ? ' is-latest' : ''}`} />
            })}
          </div>
        ))}
      </div>
      {(firstLabel || lastLabel) && (
        <div className="dc-labels">
          <span>{firstLabel}</span>
          <span>{lastLabel}</span>
        </div>
      )}
    </div>
  )
}
