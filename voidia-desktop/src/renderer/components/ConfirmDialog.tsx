import { useLayoutEffect, useRef } from 'react'
import { Icon } from './Icon'

interface ConfirmDialogProps {
  title: string
  message: string
  detail?: string
  confirmLabel: string
  cancelLabel?: string
  danger?: boolean
  busy?: boolean
  onConfirm: () => void
  onCancel: () => void
}

export function ConfirmDialog({
  title,
  message,
  detail,
  confirmLabel,
  cancelLabel = '取消',
  danger = false,
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const modal = useRef<HTMLDialogElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const confirmRef = useRef<HTMLButtonElement>(null)

  useLayoutEffect(() => {
    const el = modal.current
    if (!el) return
    el.showModal()
    ;(danger ? cancelRef.current : confirmRef.current)?.focus({ preventScroll: true })
    return () => { if (el.open) el.close() }
  }, [danger])

  return (
    <dialog
      ref={modal}
      className="confirm-dialog"
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault()
        if (!busy) onCancel()
      }}
      onClick={(e) => {
        if (e.target !== modal.current || busy) return
        const r = modal.current.getBoundingClientRect()
        if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) onCancel()
      }}
    >
      <header>
        <div className="confirm-title">
          {danger && <Icon name="alert" size={18}/>}
          <h2>{title}</h2>
        </div>
        <button type="button" className="icon-btn" aria-label="关闭" disabled={busy} onClick={onCancel}>
          <Icon name="close" size={16}/>
        </button>
      </header>
      <p className="confirm-message">{message}</p>
      {detail && <p className="confirm-detail">{detail}</p>}
      <footer>
        <button ref={cancelRef} type="button" className="btn" disabled={busy} onClick={onCancel}>{cancelLabel}</button>
        <button
          ref={confirmRef}
          type="button"
          data-confirm-ok
          className={'btn ' + (danger ? 'danger' : 'primary')}
          disabled={busy}
          onClick={onConfirm}
        >
          {confirmLabel}
        </button>
      </footer>
    </dialog>
  )
}
