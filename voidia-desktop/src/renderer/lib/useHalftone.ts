import { useEffect, useRef, useState } from 'react'
import { HALFTONE_MAX, halftoneNext } from './motion'

/**
 * 四档渐变网点悬停：pointerover 每 55ms 升一档到 4；pointerout 每 45ms 降一档到 0。
 * 不改 opacity、不设 CSS transition（档位只能走一档并夹在 0..4）。
 */
export function useHalftone(): { level: number; bind: Record<string, any> } {
  const [level, setLevel] = useState(0)
  const levelRef = useRef(0)
  const timerRef = useRef<any>(0)
  const insideRef = useRef(false)

  const clear = () => { if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = 0 } }
  const apply = (n: number) => { levelRef.current = n; setLevel(n) }
  const reduced = (): boolean => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

  const rise = () => {
    clear()
    if (!insideRef.current) return
    const next = halftoneNext(levelRef.current, 1)
    if (next === levelRef.current) return
    apply(next)
    if (next < HALFTONE_MAX) timerRef.current = setTimeout(rise, 55)
  }
  const fall = () => {
    clear()
    const next = halftoneNext(levelRef.current, -1)
    if (next === levelRef.current) { apply(0); return }
    apply(next)
    if (next > 0) timerRef.current = setTimeout(fall, 45)
  }

  const onPointerEnter = () => {
    insideRef.current = true
    if (reduced()) { apply(HALFTONE_MAX); return }
    rise()
  }
  const onPointerLeave = () => {
    insideRef.current = false
    clear()
    if (reduced()) { apply(0); return }
    fall()
  }

  useEffect(() => () => clear(), [])

  return {
    level,
    bind: {
      onPointerEnter,
      onPointerLeave,
      ...(level > 0 ? { 'data-hover-dots': String(level) } : {}),
    },
  }
}
