import { useEffect, useRef, useState, type JSX } from 'react'
import { DIGIT_ROWS, FRAME_MS, digitRollPlan, rollDirection, type RollPlan } from '../lib/motion'

export type DotNumVariant = 'xs' | 'sm' | 'md' | 'lg' | 'hero' | 'index' | 'nav'

const isDigit = (ch: string): boolean => ch >= '0' && ch <= '9'
const reducedMotion = (): boolean => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

/** 点阵数字：数值变化时各位橙点滚动，个位先停、高位后停，停稳回落墨色。 */
export function DotNum({ value, variant = 'md', className = '' }: { value: string | number; variant?: DotNumVariant; className?: string }): JSX.Element {
  const target = String(value ?? '')
  const [display, setDisplay] = useState<string>(target)
  const [rolling, setRolling] = useState<boolean>(false)
  const prevRef = useRef<string>('')
  const rafRef = useRef<number>(0)

  useEffect(() => {
    const from = prevRef.current
    prevRef.current = target
    cancelAnimationFrame(rafRef.current)
    if (!isDigitOrSep(target) || !isDigitOrSep(from) || reducedMotion()) {
      setDisplay(target)
      setRolling(false)
      return
    }
    const fromDigits = (from || '').padStart(target.length, '0').slice(-target.length)
    const plans = digitRollPlan(fromDigits, target, rollDirection(fromDigits, target), FRAME_MS)
    const active = plans.filter((p): p is RollPlan => p !== null)
    if (active.length === 0) {
      setDisplay(target)
      setRolling(false)
      return
    }
    const totalMs = Math.max(...active.map((p) => p.finishMs))
    const start = performance.now()
    setRolling(true)
    const tick = (now: number) => {
      const elapsed = now - start
      const finished = elapsed >= totalMs
      if (finished) {
        setDisplay(target)
        setRolling(false)
        return
      }
      const chars = target.split('')
      plans.forEach((plan, i) => {
        if (!plan) return
        const f = Math.min(plan.steps, Math.floor(elapsed / FRAME_MS))
        chars[i] = String(plan.frames[Math.min(f, plan.frames.length - 1)])
      })
      setDisplay(chars.join(''))
      rafRef.current = requestAnimationFrame(tick)
    }
    rafRef.current = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(rafRef.current)
  }, [target])

  const chars = display.split('')
  return (
    <span className={`dm dm--${variant}${rolling ? ' is-rolling' : ''}${className ? ' ' + className : ''}`} role="img" aria-label={target}>
      {chars.map((ch, i) => (isDigit(ch) ? (
        <span className="dm-digit" key={i}>
          {DIGIT_ROWS[ch].map((row, y) => (
            <span key={y} className="contents">
              {row.split('').map((bit, x) => (
                <i key={x} className={bit === '1' ? 'on' : ''} />
              ))}
            </span>
          ))}
        </span>
      ) : (
        <span className="dm-sep" key={i}>{ch}</span>
      )))}
    </span>
  )
}

function isDigitOrSep(s: string): boolean {
  return s.length > 0 && s.length <= 24
}
