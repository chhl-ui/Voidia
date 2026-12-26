/**
 * 权限治理 Phase 2 · 输入框模式胶囊：四档模式热切 + 只读叠压 / 安全锁徽标。
 * 与 ComposerChoices 紧邻，断连或运行中自动禁用（fail-closed）。
 */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react'
import {
  POLICY_MODES,
  modeInfo,
  readonlyLayerLabel,
  type EffectivePolicyData,
  type PermissionMode,
} from '../lib/policy'
import type { Mutate } from '../lib/workspace'
import { Icon } from './Icon'

interface Props {
  sessionId: string
  policy?: EffectivePolicyData
  disabled: boolean
  mutate: Mutate
  onOpenPolicy?: () => void
}

export function PolicyCapsule({ sessionId, policy, disabled, mutate, onOpenPolicy }: Props) {
  const [menu, setMenu] = useState(false)
  const [error, setError] = useState('')
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const mode = (policy?.mode ?? 'standard') as PermissionMode
  const info = modeInfo(mode)
  const readonlyLayers = Array.isArray(policy?.readonlyLayers) ? policy!.readonlyLayers! : []
  const locks = policy?.securityLocks ?? {}
  const hostFull = mode === 'host-full'

  useLayoutEffect(() => {
    if (!menu) return
    const panel = popup.current
    const toolbar = root.current.closest<HTMLElement>('.chat-tools')
    const aside = toolbar.closest('aside')
    const fit = () => {
      const space = toolbar.getBoundingClientRect().top - aside.getBoundingClientRect().top - 15
      panel.style.setProperty('--policy-space', Math.max(0, Math.floor(space)) + 'px')
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(toolbar)
    observer.observe(aside)
    observer.observe(aside.querySelector('.composer'))
    panel.querySelector<HTMLButtonElement>('[data-policy-mode][aria-pressed=true]')?.focus()
    return () => observer.disconnect()
  }, [menu])

  useEffect(() => {
    if (!menu) return
    const dismiss = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) setMenu(false)
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('focusin', dismiss)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('focusin', dismiss)
    }
  }, [menu])

  function switchMode(next: PermissionMode, approval?: 'strict' | 'balanced' | 'autonomous') {
    if (disabled || !sessionId) return
    if (next === mode && approval === undefined) { setMenu(false); return }
    setError('')
    mutate('policy.mode', { mode: next, ...(approval ? { approval } : {}) }, (message) => {
      if (message) { setError(message); return }
      setMenu(false)
    })
  }

  function clearTaint(e: ReactMouseEvent) {
    e.stopPropagation()
    if (disabled || !sessionId) return
    setError('')
    mutate('taint.clear', { sessionId }, (message) => { if (message) setError(message) })
  }

  function keydown(e: KeyboardEvent) {
    if (e.nativeEvent.isComposing) return
    if (menu && e.key === 'Escape') {
      e.preventDefault()
      setMenu(false)
      trigger.current.focus()
      return
    }
    if (disabled || !['ArrowUp','ArrowDown'].includes(e.key)) return
    e.preventDefault()
    if (!menu) { setMenu(true); return }
    const options = [...popup.current.querySelectorAll<HTMLButtonElement>('button:enabled')]
    const index = options.indexOf(document.activeElement as HTMLButtonElement)
    options[(index+(e.key==='ArrowDown'?1:-1)+options.length)%options.length]?.focus()
  }

  return (
    <div className="policy-capsule" ref={root} onKeyDown={keydown}>
      <button ref={trigger} type="button" className="choice-trigger policy-trigger" aria-label="权限模式"
        aria-expanded={menu} data-mode={mode} disabled={disabled}
        title={`会话权限模式：${info.label}（${mode}）${policy?.executionScope ? ` · scope=${policy.executionScope}` : ''}${policy?.approvalPolicy ? ` · approval=${policy.approvalPolicy}` : ''}`}
        onClick={() => { setError(''); setMenu(!menu) }}>
        <Icon name="shield" size={15}/><span>{info.short}</span><Icon name="down" size={12}/>
      </button>
      {readonlyLayers.map((layer) => (
        <span key={layer} className="policy-chip readonly" data-layer={layer} title={`只读叠压命中：${layer}`}>
          {readonlyLayerLabel(layer)}
        </span>
      ))}
      {hostFull && <span className="policy-chip danger" data-lock="host-full" title="全权排障：脱离 OS 沙箱，不跨重启">沙箱外</span>}
      {locks.localOnly && <span className="policy-chip lock" data-lock="local-only" title="涉密锁：云端、外网、MCP 与 shell 物理阻断">涉密锁</span>}
      {locks.tainted && (
        <span className="policy-chip taint" data-lock="taint:external" title="会话含外部污点：跨边界动作强制逐次审批">
          污点
          <button type="button" aria-label="清除外部污点" title="清除本会话外部污点标记" disabled={disabled}
            onClick={clearTaint}>×</button>
        </span>
      )}
      {menu && (
        <div ref={popup} className="choice-popup policy-popup" role="group" aria-label="权限模式">
          <h3>会话权限模式</h3>
          <div className="choice-list">
            {POLICY_MODES.map((m) => (
              <button type="button" key={m.id} data-policy-mode={m.id} aria-pressed={m.id === mode}
                disabled={disabled} title={m.desc} onClick={() => switchMode(m.id)}>
                <Icon name="shield" size={17}/>
                <span><b>{m.label}</b><small>{m.desc}</small></span>
                {m.id === mode && <Icon name="check" size={16}/>}
              </button>
            ))}
          </div>
          {hostFull && (
            <div className="policy-approval-picker" role="group" aria-label="全权排障审批策略">
              <span>全权排障审批</span>
              {(['strict', 'balanced'] as const).map((level) => (
                <button type="button" key={level} data-host-approval={level}
                  aria-pressed={policy?.approvalPolicy === level} disabled={disabled}
                  onClick={() => switchMode('host-full', level)}>
                  {level === 'strict' ? '严格' : '协作'}
                </button>
              ))}
            </div>
          )}
          <p>只读叠压与安全锁优先于模式：{readonlyLayers.length > 0 ? readonlyLayers.map(readonlyLayerLabel).join('、') : '当前无叠压'}。全权排障重启后自动回落。</p>
          {error && <p role="alert" className="danger">{error}</p>}
          {onOpenPolicy && (
            <button type="button" className="add-provider" onClick={() => { setMenu(false); onOpenPolicy() }}>
              打开「权限与工具」面板
            </button>
          )}
        </div>
      )}
    </div>
  )
}
