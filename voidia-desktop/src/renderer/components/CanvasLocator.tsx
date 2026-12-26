import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { LayoutNode } from '../lib/canvasLayout'
import type { CameraState } from '../lib/semanticZoom'
import { cameraForNode, findCanvas, indexCanvas, type LocatorOrigin } from '../lib/neuralView'
import { Icon } from './Icon'
import { navigationDialog } from '../lib/useDesk'

const PAGE_SIZE = 24

interface LocatorProps {
  visible: boolean
  wiring: boolean
  nodes: readonly LayoutNode[]
  positions: Record<string, { x: number; y: number }>
  camera: CameraState
  selectedId: string | null
  origin: LocatorOrigin | null
  setOrigin: (value: LocatorOrigin | null) => void
  restore?: (value: LocatorOrigin) => void
  move: (camera: CameraState) => void
  select: (nodeId: string | null) => void
}

export function CanvasLocator({ visible, wiring, nodes, positions, camera, selectedId, origin, setOrigin, move, select, restore }: LocatorProps) {
  const [open, setOpen] = useState(false)
  const toggleRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const enabled = visible && !wiring
  useEffect(() => {
    if (!enabled) { setOpen(false); return }
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || !event.shiftKey ||
          !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'f') return
      if ((event.target as Element)?.closest?.('input,textarea,select,[contenteditable=true],dialog') ||
          navigationDialog() || document.querySelector('[aria-modal=true]')) return
      event.preventDefault()
      setOpen(true)
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [enabled])

  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => {
      const target = event.target as Node
      if (!panelRef.current?.contains(target) && !toggleRef.current?.contains(target)) setOpen(false)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])

  if (!visible) return null
  const close = () => {
    setOpen(false)
    toggleRef.current?.focus()
  }
  const locate = (node: LayoutNode) => {
    setOrigin(origin ?? { camera, selectedId })
    move(cameraForNode(node, positions[node.nodeId], camera.zoom))
    select(node.nodeId)
    close()
  }
  return (
    <>
      <button type="button" className="btn-sm syn-locate" ref={toggleRef} disabled={wiring} aria-label="查找节点"
        aria-expanded={open} aria-keyshortcuts="Control+Shift+F" title={wiring ? '结束连线后可查找节点' : '查找节点  Ctrl+Shift+F'}
        onClick={() => setOpen(v => !v)}>
        <Icon name="search" size={14} />查找节点
      </button>
      {origin && (
        <button type="button" className="btn-sm syn-locate" aria-label="返回原处" disabled={wiring} onClick={() => {
          move(origin.camera)
          if (origin.scope && restore) restore(origin)
          else select(nodes.some(n => n.nodeId === origin.selectedId) ? origin.selectedId : null)
          setOrigin(null)
          close()
        }}><Icon name="undo" size={14} />返回原处</button>
      )}
      {enabled && open && (
        <div className="syn-find-panel" ref={panelRef} onKeyDown={event => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
          event.stopPropagation()
          event.preventDefault()
          close()
        }}>
          <SearchResults nodes={nodes} locate={locate} close={close} />
        </div>
      )}
    </>
  )
}

function SearchResults({ nodes, locate, close }: {
  nodes: readonly LayoutNode[]
  locate: (node: LayoutNode) => void
  close: () => void
}) {
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  const id = useId()
  const index = useMemo(() => indexCanvas(nodes), [nodes])
  const results = useMemo(() => findCanvas(index, query), [index, query])
  const active = Math.min(cursor, results.length - 1)
  const start = Math.floor(Math.max(0, active) / PAGE_SIZE) * PAGE_SIZE
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    document.getElementById(id + active)?.scrollIntoView({ block: 'nearest' })
  }, [id, active, query])

  return (
    <>
      <div className="syn-find-input">
        <Icon name="search" size={16} />
        <input ref={input} autoFocus value={query} placeholder="查找提问、预览、文件或分支" aria-label="搜索画布节点"
          role="combobox" aria-expanded="true" aria-controls={id} aria-autocomplete="list"
          aria-activedescendant={active >= 0 ? id + active : undefined}
          onChange={event => { setQuery(event.target.value); setCursor(0) }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || !results.length) return
            if (event.key === 'Enter') locate(results[active].node)
            else if (event.key === 'ArrowDown') setCursor((active + 1) % results.length)
            else if (event.key === 'ArrowUp') setCursor((active + results.length - 1) % results.length)
            else return
            event.preventDefault()
            event.stopPropagation()
          }} />
        <button type="button" aria-label="关闭节点查找" onClick={close}><Icon name="close" size={15} /></button>
      </div>
      <div className="syn-node-results" role="listbox" id={id} aria-label="匹配节点">
        {results.slice(start, start + PAGE_SIZE).map((result, i) => (
          <button type="button" key={result.node.nodeId} id={id + (i + start)} role="option" tabIndex={-1}
            aria-selected={active === i + start} onClick={() => locate(result.node)}>
            <span>{result.type}</span>
            <div><b>{result.title}</b>{result.preview && <small>{result.preview}</small>}</div>
            <Icon name="fit" size={15} />
          </button>
        ))}
      </div>
      {!results.length && <p>当前范围没有匹配节点。可尝试展开折叠分支或调整关键词。</p>}
      <div className="syn-find-footer">
        <span role="status">可见分支 · {results.length} 个匹配</span>
        {results.length > PAGE_SIZE ? (
          <div>
            <button type="button" aria-label="上一页节点" disabled={!start}
              onClick={() => { setCursor(start - PAGE_SIZE); input.current?.focus() }}><Icon name="left" size={14}/></button>
            {start / PAGE_SIZE + 1} / {Math.ceil(results.length / PAGE_SIZE)}
            <button type="button" aria-label="下一页节点" disabled={start + PAGE_SIZE >= results.length}
              onClick={() => { setCursor(start + PAGE_SIZE); input.current?.focus() }}><Icon name="right" size={14}/></button>
          </div>
        ) : <span>↑ ↓ 选择　Enter 定位</span>}
      </div>
    </>
  )
}
