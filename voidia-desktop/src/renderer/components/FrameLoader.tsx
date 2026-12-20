import { useEffect, useRef, useState, type JSX } from 'react'
import { FRAME_LOADER_CELLS, loaderPercent } from '../lib/motion'
import { PixelIcon } from './PixelIcon'

/**
 * 20 格帧加载条：每次查询开始（busy 变为 true）从 0 逐帧点亮到 18 格（90%）停住；
 * busy 结束（complete）后继续逐帧到 20 格（100%）并显示像素对勾。
 * aria-valuemin/max/now 与百分比严格同步。
 */
export function FrameLoader({ busy, runId = 0, className = '' }: { busy: boolean; runId?: number; className?: string }): JSX.Element {
  const [cells, setCells] = useState(0)
  const [done, setDone] = useState(false)
  const cellsRef = useRef(0)
  const rafRef = useRef(0)

  useEffect(() => {
    cancelAnimationFrame(rafRef.current)
    const reduced = typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    if (busy) {
      setDone(false)
      if (reduced) { cellsRef.current = 18; setCells(18); return }
      cellsRef.current = 0
      setCells(0)
      const step = () => {
        const next = Math.min(18, cellsRef.current + 1)
        cellsRef.current = next
        setCells(next)
        if (next < 18) rafRef.current = requestAnimationFrame(step)
      }
      rafRef.current = requestAnimationFrame(step)
      return () => cancelAnimationFrame(rafRef.current)
    }
    if (reduced) { cellsRef.current = FRAME_LOADER_CELLS; setCells(FRAME_LOADER_CELLS); setDone(true); return }
    const stepDone = () => {
      const next = Math.min(FRAME_LOADER_CELLS, cellsRef.current + 1)
      cellsRef.current = next
      setCells(next)
      if (next < FRAME_LOADER_CELLS) rafRef.current = requestAnimationFrame(stepDone)
      else setDone(true)
    }
    rafRef.current = requestAnimationFrame(stepDone)
    return () => cancelAnimationFrame(rafRef.current)
  }, [busy, runId])

  const pct = loaderPercent(cells)
  return (
    <span className={`frame-loader${done ? ' is-done' : ''}${className ? ' ' + className : ''}`} role="progressbar" aria-valuemin={0} aria-valuemax={FRAME_LOADER_CELLS} aria-valuenow={cells} data-state={done ? 'done' : 'loading'}>
      <span className="fl-cells">
        {Array.from({ length: FRAME_LOADER_CELLS }, (_unused, i) => <i key={i} className={i < cells ? 'is-on' : ''} />)}
      </span>
      <span className="fl-pct">{Math.round(pct)}%</span>
      <span className="fl-check"><PixelIcon name="check" /></span>
    </span>
  )
}
