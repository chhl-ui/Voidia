import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { filterShortcutGroups } from '../lib/shortcuts'
import { Icon } from './Icon'

interface Props {
  onDismiss: () => void
}

export function ShortcutsDialog({ onDismiss }: Props) {
  const ref = useRef<HTMLDialogElement>(null)
  const [query, setQuery] = useState('')
  const groups = useMemo(() => filterShortcutGroups(query), [query])

  useLayoutEffect(() => {
    const el = ref.current
    el?.showModal()
    return () => el?.close()
  }, [])

  return (
    <dialog
      ref={ref}
      className="shortcuts-dialog"
      aria-label="快捷键速查"
      onCancel={onDismiss}
      onClick={e => {
        if (e.target === e.currentTarget) onDismiss()
      }}
    >
      <header className="sc-head">
        <Icon name="help" size={19} />
        <h2>快捷键速查</h2>
        <div className="sc-search">
          <Icon name="search" size={15} />
          <input
            type="search"
            spellCheck={false}
            aria-label="筛选快捷键"
            placeholder="筛选操作或按键…"
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
        </div>
        <button type="button" className="icon-btn" aria-label="关闭快捷键速查" onClick={onDismiss}>
          <Icon name="close" />
        </button>
      </header>
      <div className="sc-body">
        {groups.map(group => (
          <section key={group.id} className="sc-group">
            <h3>{group.title}</h3>
            <ul>
              {group.items.map(item => (
                <li key={item.label}>
                  <div className="sc-copy">
                    <span>{item.label}</span>
                    {item.note && <small>{item.note}</small>}
                  </div>
                  <div className="sc-keys">
                    {item.keys.map((k, idx) =>
                      k === '…' ? (
                        <span key={idx} className="sc-sep">…</span>
                      ) : (
                        <kbd key={idx}>{k}</kbd>
                      ),
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ))}
        {!groups.length && <p className="muted sc-empty">没有匹配的快捷键</p>}
      </div>
      <footer className="sc-foot">
        <span>提示：在输入框内部分单键快捷键（如 Y / N / ?）会自动让位</span>
        <span>Esc 关闭</span>
      </footer>
    </dialog>
  )
}
