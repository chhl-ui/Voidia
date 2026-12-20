/**
 * 窗口几何状态持久化（window-state.json）。
 * 解析/收敛/可见性判定均为纯函数；attachWindowStatePersistence 接受最小 WindowLike，
 * 单测用假对象即可覆盖，不依赖 Electron。
 */
import * as fs from 'node:fs'
import * as path from 'node:path'

export interface DefaultWindow {
  width: number
  height: number
  minWidth: number
  minHeight: number
}

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface WindowState {
  width: number
  height: number
  maximized: boolean
  x?: number
  y?: number
}

export interface WindowLike {
  on(event: string, listener: (...args: any[]) => void): unknown
  isDestroyed(): boolean
  isMaximized(): boolean
  getBounds(): Rect
  getNormalBounds(): Rect
}

export interface ScreenLike {
  getDisplayMatching(rect: Rect): { workArea: Rect } | undefined
}

export function windowStatePath(userDataDir: string): string {
  return path.join(userDataDir, 'window-state.json')
}

/** 把磁盘 JSON 文本收敛为合法窗口状态（尺寸下限/取整/maximized 布尔/x、y 有限数）。坏数据回落到默认。 */
export function parseWindowState(rawText: string | null | undefined, def: DefaultWindow): WindowState {
  const fallback: WindowState = { width: def.width, height: def.height, maximized: false }
  try {
    const raw = JSON.parse(String(rawText ?? ''))
    if (!raw || typeof raw !== 'object') return fallback
    const width = typeof raw.width === 'number' && raw.width >= def.minWidth ? Math.round(raw.width) : def.width
    const height = typeof raw.height === 'number' && raw.height >= def.minHeight ? Math.round(raw.height) : def.height
    const out: WindowState = { width, height, maximized: raw.maximized === true }
    if (typeof raw.x === 'number' && typeof raw.y === 'number' && Number.isFinite(raw.x) && Number.isFinite(raw.y)) {
      out.x = Math.round(raw.x)
      out.y = Math.round(raw.y)
    }
    return out
  } catch {
    return fallback
  }
}

/** 保存的窗口位置是否在某显示器工作区内仍可见（至少留出足够区域可抓取）。 */
export function isVisibleOnWorkArea(pos: Rect, wa: Rect): boolean {
  return pos.x + pos.width > wa.x + 80
    && pos.x < wa.x + wa.width - 80
    && pos.y >= wa.y - 20
    && pos.y < wa.y + wa.height - 60
}

export function serializeWindowState(state: { x?: number; y?: number; width: number; height: number; maximized: boolean }): string {
  return JSON.stringify({
    x: state.x,
    y: state.y,
    width: state.width,
    height: state.height,
    maximized: state.maximized === true,
  })
}

export function loadWindowState(opts: {
  filePath: string
  defaults: DefaultWindow
  shot?: boolean
  screen?: ScreenLike | null
}): WindowState {
  const def = opts.defaults
  const fallback: WindowState = { width: def.width, height: def.height, maximized: false }
  if (opts.shot) return fallback
  let rawText: string | undefined
  try {
    rawText = fs.readFileSync(opts.filePath, 'utf8')
  } catch {
    return fallback
  }
  const st = parseWindowState(rawText, def)
  if (st.x !== undefined && st.y !== undefined) {
    const disp = opts.screen ? opts.screen.getDisplayMatching({ x: st.x, y: st.y, width: st.width, height: st.height }) : undefined
    const wa = disp?.workArea
    if (!wa || !isVisibleOnWorkArea({ x: st.x, y: st.y, width: st.width, height: st.height }, wa)) {
      delete st.x
      delete st.y
    }
  }
  return st
}

export function attachWindowStatePersistence(bw: WindowLike, opts: { filePath: string; shot?: boolean; debounceMs?: number }): void {
  if (opts.shot) return
  const debounceMs = typeof opts.debounceMs === 'number' ? opts.debounceMs : 260
  let saveTimer: any = null
  const persist = () => {
    if (!bw || bw.isDestroyed()) return
    const maximized = bw.isMaximized()
    const bounds = maximized ? bw.getNormalBounds() : bw.getBounds()
    try {
      fs.mkdirSync(path.dirname(opts.filePath), { recursive: true })
      fs.writeFileSync(opts.filePath, serializeWindowState({ ...bounds, maximized }), 'utf8')
    } catch { /* 忽略持久化写入异常 */ }
  }
  const schedule = () => {
    clearTimeout(saveTimer)
    saveTimer = setTimeout(persist, debounceMs)
  }
  bw.on('resize', schedule)
  bw.on('move', schedule)
  bw.on('maximize', schedule)
  bw.on('unmaximize', schedule)
  bw.on('close', persist)
}
