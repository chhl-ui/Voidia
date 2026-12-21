import { useEffect, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from './Icon'
import type { Mutate } from '../lib/workspace'

export interface Provider {
  id: string
  name: string
  baseUrl: string
  model: string
  contextWindow: number
  needsKey: boolean
}

interface Props {
  provider?: Provider
  sessionId: string
  mutate: Mutate
  disabled: boolean
  close: () => void
}

export function ProviderDialog({ provider, sessionId, mutate, disabled, close }: Props) {
  const modal = useRef<HTMLDialogElement>(null)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  useEffect(() => {
    const el = modal.current
    el.showModal()
    el.querySelector('input')?.focus()
    return () => el.close()
  }, [])

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    e.stopPropagation() // Portals still bubble to the message form.
    if (pending || disabled) return
    const fields = new FormData(e.currentTarget)
    const args = provider ? { id: provider.id } : {
      name: fields.get('name'), model: fields.get('model'), baseUrl: fields.get('baseUrl'),
      contextWindow: Number(fields.get('contextWindow')),
    }
    setError('')
    setPending(true)
    mutate('model.connect', { ...args, sessionId, apiKey: fields.get('apiKey') }, message => {
      setPending(false)
      if (message) setError(message)
      else close()
    })
  }

  const title = provider ? '输入服务商密钥' : '添加模型服务商'
  return createPortal(<dialog ref={modal} className="provider-dialog" aria-label={title}
    onCancel={e=>{ e.preventDefault(); if (!pending) close() }}>
    <form autoComplete="off" onSubmit={submit}>
      <header>
        <h2>{title}</h2>
        <button type="button" className="icon-btn" aria-label="关闭" disabled={pending} onClick={close}><Icon name="close"/></button>
      </header>
      {provider ? <div className="provider-summary">
        <strong>{provider.name} · {provider.model}</strong><p>{provider.baseUrl}</p>
      </div> : <>
        <p className="muted">支持 OpenAI 兼容的 Chat Completions 接口。</p>
        <label>服务商名称
          <input name="name" required maxLength={60} placeholder="例如，实验室服务器"/>
        </label>
        <label>接口地址
          <input name="baseUrl" type="url" required maxLength={512} placeholder="https://api.example.com/v1" spellCheck={false}/>
          <small>非回环地址（含局域网）须使用 HTTPS，本机回环地址可用 HTTP。</small>
        </label>
        <div className="provider-fields">
          <label>模型 ID<input name="model" required maxLength={160} placeholder="服务商提供的模型 ID" spellCheck={false}/></label>
          <label>上下文窗口<input name="contextWindow" type="number" required min={4096} max={10000000} defaultValue={32768}/></label>
        </div>
        <small>实际生效上限受当前引擎上下文窗口配置约束（默认 1M）。</small>
      </>}
      <label>API Key
        <input name="apiKey" type="password" autoComplete="new-password" required={!!provider} maxLength={4096}
          placeholder={provider ? '输入 API Key' : '无需鉴权时可留空'}/>
        <small>密钥仅保留在内存中，服务重启后需重新输入。</small>
      </label>
      <p className="provider-note">发送下条消息时，服务商会收到当前会话上下文。远程费用按本机配置的云端单价估算。</p>
      {error && <p role="alert" className="danger">{error}</p>}
      <footer>
        <button type="button" className="btn" disabled={pending} onClick={close}>取消</button>
        <button type="submit" className="btn primary" disabled={disabled || pending}>{pending ? '正在切换…' : provider ? '使用模型' : '添加并使用'}</button>
      </footer>
    </form>
  </dialog>, document.body)
}
