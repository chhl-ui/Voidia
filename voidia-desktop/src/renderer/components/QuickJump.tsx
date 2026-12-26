import { useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from 'react'
import {
  buildJumpItems,
  filterJumpItems,
  groupJumpItems,
  readRecentJumpIds,
  recordRecentJumpId,
  type JumpActionKind,
  type JumpContext,
  type JumpItem,
} from '../lib/quickJump'
import type { SessionRow } from '../lib/projects'
import { Icon } from './Icon'

type IconName = ComponentProps<typeof Icon>['name']

interface Props {
  online: boolean
  locked: boolean
  canCreate: boolean
  view: 'prts' | 'priestess'
  mode: 'closed' | 'split' | 'wide'
  compact: boolean
  canvasLayoutSupported: boolean
  hasStarMap: boolean
  deskReady: boolean
  deskEnabled: boolean
  trayOpen: boolean
  canOpenAtlas: boolean
  currentProject?: string
  projectNames?: string[]
  projectById?: Map<string, string>
  currentSessionId?: string
  sessions: SessionRow[]
  onDismiss: () => void
  onExecute: (action: JumpActionKind) => void
}

// Navigation and quick actions. Session rows keep Enter -> read-only history preview,
// while live/resumable sessions add Ctrl+Enter / inline switch for direct switching.
export function QuickJump(props: Props) {
  const { onDismiss, onExecute } = props
  const ref = useRef<HTMLDialogElement>(null)
  const [query, setQuery] = useState('')
  const [index, select] = useState(0)
  const [recentIds] = useState(() => readRecentJumpIds(typeof localStorage === 'undefined' ? null : localStorage))

  const allItems = useMemo(() => {
    const ctx: JumpContext = {
      online: props.online,
      locked: props.locked,
      canCreate: props.canCreate,
      view: props.view,
      mode: props.mode,
      compact: props.compact,
      canvasLayoutSupported: props.canvasLayoutSupported,
      hasStarMap: props.hasStarMap,
      deskReady: props.deskReady,
      deskEnabled: props.deskEnabled,
      trayOpen: props.trayOpen,
      canOpenAtlas: props.canOpenAtlas,
      currentProject: props.currentProject,
      projectNames: props.projectNames,
      currentSessionId: props.currentSessionId,
      sessions: props.sessions.map(s => ({
        sessionId: s.sessionId,
        title: s.title,
        preview: s.preview,
        turnCount: s.turnCount,
        live: s.live,
        resumable: s.resumable,
        project: props.projectById?.get(s.sessionId),
      })),
      recentIds,
    }
    return buildJumpItems(ctx)
  }, [
    props.online,
    props.locked,
    props.canCreate,
    props.view,
    props.mode,
    props.compact,
    props.canvasLayoutSupported,
    props.hasStarMap,
    props.deskReady,
    props.deskEnabled,
    props.trayOpen,
    props.canOpenAtlas,
    props.currentProject,
    props.projectNames,
    props.projectById,
    props.currentSessionId,
    props.sessions,
    recentIds,
  ])

  const results = useMemo(() => filterJumpItems(allItems, query), [allItems, query])
  const grouped = useMemo(() => (query.trim() ? null : groupJumpItems(results)), [results, query])
  const flatItems = useMemo(() => (grouped ? grouped.flatMap(g => g.items) : results), [grouped, results])
  const selected = flatItems.length ? Math.min(index, flatItems.length - 1) : -1
  const currentItem = selected >= 0 ? flatItems[selected] : undefined

  useLayoutEffect(() => {
    const el = ref.current
    el?.showModal()
    return () => el?.close()
  }, [])

  useLayoutEffect(() => {
    ref.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' })
  }, [selected, query])

  const choose = (entry: JumpItem, useSecondary = false) => {
    const action = useSecondary && entry.secondary ? entry.secondary.action : entry.primary
    if (typeof localStorage !== 'undefined') recordRecentJumpId(localStorage, entry.id)
    ref.current?.close()
    onDismiss()
    onExecute(action)
  }

  const renderRow = (r: JumpItem, flatIdx: number) => (
    <div
      key={r.id}
      id={'jump-' + flatIdx}
      role="option"
      className="jump-option"
      aria-selected={selected === flatIdx}
      tabIndex={-1}
      onClick={() => choose(r, false)}
    >
      <Icon name={r.icon as IconName} />
      <span className="truncate jump-name">{r.name}</span>
      <small className="truncate jump-hint">{r.hint}</small>
      {r.shortcut && <kbd className="jump-kbd">{r.shortcut}</kbd>}
      {r.secondary && (
        <button
          type="button"
          className="jump-switch"
          title={`${r.secondary.label} · ${r.secondary.shortcut}`}
          onClick={e => {
            e.stopPropagation()
            choose(r, true)
          }}
        >
          {r.secondary.label}
        </button>
      )}
    </div>
  )

  let cursor = 0

  return (
    <dialog
      ref={ref}
      className="jump-dialog"
      aria-label="快速查找"
      onCancel={onDismiss}
      onClick={e => {
        if (e.target === e.currentTarget) onDismiss()
      }}
    >
      <header>
        <Icon name="search" size={20} />
        <input
          role="combobox"
          spellCheck={false}
          aria-label="查找功能、项目或会话"
          placeholder="查找功能、项目、实验室或会话…"
          value={query}
          onChange={e => {
            setQuery(e.target.value)
            select(0)
          }}
          aria-expanded="true"
          aria-controls="jump-results"
          aria-autocomplete="list"
          aria-activedescendant={selected >= 0 ? 'jump-' + selected : undefined}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || !flatItems.length) return
            if (e.key === 'Enter') {
              e.preventDefault()
              const item = flatItems[selected]
              if (item) choose(item, (e.ctrlKey || e.metaKey) && !!item.secondary)
            } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
              e.preventDefault()
              select((selected + (e.key === 'ArrowDown' ? 1 : -1) + flatItems.length) % flatItems.length)
            } else if (e.key === 'Home') {
              e.preventDefault()
              select(0)
            } else if (e.key === 'End') {
              e.preventDefault()
              select(flatItems.length - 1)
            }
          }}
        />
        <button type="button" className="icon-btn" aria-label="关闭查找" onClick={onDismiss}>
          <Icon name="close" />
        </button>
      </header>
      <div id="jump-results" role="listbox" aria-label="查找结果">
        {grouped
          ? grouped.map(section => (
              <div key={section.group} className="jump-section">
                <div className="jump-group-label" aria-hidden="true">
                  {section.label}
                </div>
                {section.items.map(item => renderRow(item, cursor++))}
              </div>
            ))
          : flatItems.map((item, idx) => renderRow(item, idx))}
        {!flatItems.length && <p className="muted">没有匹配的功能、项目或会话</p>}
      </div>
      <footer>
        <span>↑ ↓ 选择</span>
        <span>Enter 打开</span>
        {currentItem?.secondary && <span className="jump-foot-accent">Ctrl+Enter 直接切换会话</span>}
        <span>Esc 关闭</span>
        <button
          type="button"
          className="link jump-foot-help"
          onClick={() => {
            ref.current?.close()
            onDismiss()
            onExecute({ kind: 'shortcuts' })
          }}
        >
          快捷键 Ctrl+/
        </button>
      </footer>
    </dialog>
  )
}
