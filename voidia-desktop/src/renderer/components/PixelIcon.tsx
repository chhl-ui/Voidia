import type { CSSProperties, JSX } from 'react'
import { ICON_ROWS } from '../lib/motion'

/** 7×7 方块点阵图标（currentColor 取墨色；'o' 位取橙色）。 */
export function PixelIcon({ name, className = '', style }: { name: string; className?: string; style?: CSSProperties }): JSX.Element {
  const rows = ICON_ROWS[name] ?? ICON_ROWS.mark
  const w = Math.max(...rows.map((r) => r.length))
  const cells: JSX.Element[] = []
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      const ch = row[x]
      if (ch !== '#' && ch !== 'o') continue
      cells.push(<rect key={`${x}-${y}`} className={ch === 'o' ? 'px-o' : 'px-i'} x={x} y={y} width={1.04} height={1.04} />)
    }
  })
  return (
    <svg className={`px-icon${className ? ' ' + className : ''}`} viewBox={`0 0 ${w} ${rows.length}`} shapeRendering="crispEdges" aria-hidden="true" focusable="false" style={style}>
      {cells}
    </svg>
  )
}
