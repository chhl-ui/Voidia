import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { projectShelves, readProject, saveProject } from '../lib/projects'
import type { Mutate } from '../lib/workspace'
import type { ProjectCatalog } from './ProjectsPanel'
import { ProviderDialog, type Provider } from './ProviderDialog'
import { Icon } from './Icon'

type Menu = 'project' | 'model'
type Target = 'cloud' | 'local'
const effortNames = {off:'关闭',low:'轻量',high:'深度',max:'极限'} as const
type Effort = keyof typeof effortNames
interface ModelState {
  model: string
  reasoningEffort?: Effort
  efforts?: Effort[]
  sessionId?: string
  builtinModels?: Record<Target,string>
  routing?: { provider?: string; activeTarget: Target; mode?: string }
  providers?: Provider[]
  __error?: { message: string }
}
export interface ChoiceProps {
  sessionId: string
  model?: ModelState
  catalog?: ProjectCatalog
  refreshProjects: () => void
  disabled: boolean
  mutate: Mutate
  dismissPalette: () => void
  focusInput: () => void
  modelMenuSignal?: number
  onModelMenuChange?: (open: boolean) => void
}

export function modelRoute(model:ModelState | undefined, sessionId:string) {
  const current = model?.sessionId && model.sessionId !== sessionId ? undefined : model
  const active = current?.providers?.find(p=>p.id === current.routing?.provider)
  const url = active && URL.parse(active.baseUrl)
  const local = url ? ['127.0.0.1','localhost','[::1]'].includes(url.hostname) : current?.routing?.activeTarget==='local'
  const label = active && !url ? undefined : local ? '本地模型' : url ? '远程接口' :
    current?.routing?.activeTarget==='cloud' ? '云端模型' : undefined
  return {current,active,url,local,label}
}

export function ComposerChoices({ sessionId, model, catalog, refreshProjects, disabled, mutate, dismissPalette, focusInput, modelMenuSignal = 0, onModelMenuChange }: ChoiceProps) {
  const [menu, setMenu] = useState<Menu>()
  const [dialog, setDialog] = useState<Provider | 'new'>()
  const [filter, setFilter] = useState('')
  const [error, setError] = useState('')
  const root = useRef<HTMLDivElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const lastModelSignal = useRef(modelMenuSignal)
  const {current,active,url,local} = modelRoute(model,sessionId)
  const effort = current?.reasoningEffort
  const levels = (current?.efforts || []).filter(e=>Object.hasOwn(effortNames,e))
  const effortHint = local ? '本地模型仅区分关闭与默认思考'
    : url && !(url.protocol==='https:' && url.hostname==='api.deepseek.com')
      ? '仅记录会话偏好，当前接口不发送强度参数' : '当前会话 · 下条消息生效'
  // Avoid scanning every project's local storage entry on each keystroke or streamed token.
  const names = useMemo(()=>catalog?.root
    ? projectShelves(localStorage, catalog.root, catalog.names, []).active.map(g=>g.name)
    : [], [catalog])
  const saved = catalog?.root && sessionId ? readProject(localStorage,catalog.root,sessionId) : ''
  const project = names.includes(saved) ? saved : ''
  const query = filter.trim().toLowerCase()
  const filtered = query ? names.filter(n=>(n || '未归类').toLowerCase().includes(query)) : names

  useEffect(()=>{
    onModelMenuChange?.(menu==='model')
  },[menu,onModelMenuChange])
  useEffect(()=>{
    if (modelMenuSignal === lastModelSignal.current) return
    lastModelSignal.current = modelMenuSignal
    if (disabled) return
    dismissPalette()
    setFilter('')
    setError('')
    setMenu(m => m === 'model' ? undefined : 'model')
  },[modelMenuSignal,disabled,dismissPalette])
  useEffect(()=>{
    if (!menu) return
    const dismiss = (e: Event) => {
      const target = e.target as Element | null
      if (!root.current?.contains(target) && !target?.closest?.('.route-label')) setMenu(undefined)
    }
    const onEscape = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return
      const target = e.target as Element | null
      if (target?.closest?.('.route-label')) {
        e.preventDefault()
        setMenu(undefined)
        setDialog(undefined)
        focusInput()
      }
    }
    document.addEventListener('pointerdown',dismiss)
    document.addEventListener('focusin',dismiss)
    document.addEventListener('keydown',onEscape)
    const first = popup.current?.querySelector<HTMLElement>('input, [aria-pressed=true]') ?? popup.current?.querySelector('button')
    first?.focus()
    return ()=>{
      document.removeEventListener('pointerdown',dismiss)
      document.removeEventListener('focusin',dismiss)
      document.removeEventListener('keydown',onEscape)
    }
  },[menu,focusInput])
  function toggle(next: Menu) {
    dismissPalette()
    setFilter('')
    setError('')
    if (next === 'project') refreshProjects()
    setMenu(menu === next ? undefined : next)
  }
  function finish() {
    setMenu(undefined)
    setDialog(undefined)
    focusInput()
  }
  function pickProject(name: string) {
    if (disabled || !catalog?.root) return
    try {
      saveProject(localStorage,catalog.root,sessionId,name)
      refreshProjects()
      finish()
    } catch (e) { setError(e.message) }
  }
  function select(choice: Target | Provider) {
    if (disabled) return
    if (typeof choice !== 'string' && choice.needsKey) { openDialog(choice); return }
    const done = (message?:string) => message ? setError(message) : finish()
    setError('')
    if (typeof choice === 'string') mutate('model.route',{mode:choice,sessionId},done)
    else mutate('model.connect',{id:choice.id,sessionId},done)
  }
  function openDialog(value: Provider | 'new') {
    setMenu(undefined)
    setDialog(value)
  }
  function chooseEffort(next: Effort) {
    if (disabled) return
    if (next === effort) { finish(); return }
    setError('')
    mutate('model.effort',{sessionId,effort:next},message=>message ? setError(message) : finish())
  }
  function keydown(e: KeyboardEvent) {
    if (!menu || e.nativeEvent.isComposing) return
    if (e.key === 'Escape') { e.preventDefault(); finish(); return }
    const buttons = [...popup.current.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
    if (e.key === 'Enter' && e.target instanceof HTMLInputElement) {
      e.preventDefault()
      buttons[0]?.click()
    }
    const horizontal = (e.target as HTMLElement).closest('.effort-options') && ['ArrowLeft','ArrowRight'].includes(e.key)
    if (horizontal) {
      e.preventDefault()
      const choices = buttons.filter(b=>b.dataset.effort)
      const index = choices.indexOf(document.activeElement as HTMLButtonElement)
      if (index!==-1) choices[(index+(e.key==='ArrowRight'?1:-1)+choices.length)%choices.length].focus()
      return
    }
    if (!buttons.length || !['ArrowDown','ArrowUp'].includes(e.key)) return
    e.preventDefault()
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const next = e.key === 'ArrowDown' ? i+1 : i < 0 ? -1 : i-1
    buttons[(next+buttons.length)%buttons.length].focus()
  }
  return <div className="composer-choices" ref={root} onKeyDown={keydown}>
    <button type="button" className="choice-trigger project-trigger" aria-label="选择项目" title={'当前会话归类 · '+(project || '未归类')}
      aria-expanded={menu==='project'} disabled={disabled} onClick={()=>toggle('project')}>
      <Icon name="projects" size={15}/><span className="truncate">{project || '未归类'}</span><Icon name="down" size={12}/>
    </button>
    <button type="button" className="choice-trigger model-trigger" aria-label="选择模型"
      data-effort={effort} title={(active ? active.name+' · ' : '')+(current?.model || '选择模型')+(effort ? ' · 思考强度「'+effortNames[effort]+'」' : '')}
      aria-expanded={menu==='model'} disabled={disabled} onClick={()=>toggle('model')}>
      <Icon name="model" size={15}/><span className="truncate">{current?.model || '选择模型'}</span>
      {effort && <span className="effort-tag">{effortNames[effort]}</span>}<Icon name="down" size={12}/>
    </button>
    {menu && <div className={'choice-popup '+menu+'-popup'} ref={popup} role="group" aria-label={menu==='model'?'可用模型':'项目列表'}>
      {menu==='project' ? <>
        <h3>将当前会话归入项目</h3>
        {catalog?.error ? <p role="alert" className="danger">{catalog.error}</p> : !catalog ? <p>正在读取项目…</p> : <>
          <label className="search"><Icon name="search" size={15}/>
            <input placeholder="搜索项目" aria-label="搜索项目" value={filter} onChange={e=>setFilter(e.target.value)}/>
          </label>
          <div className="choice-list">
            {filtered.map(name=><button key={name} type="button" data-project={name} disabled={disabled}
              title={name || '未归类'} aria-pressed={name===project} onClick={()=>pickProject(name)}>
              <Icon name="projects" size={16}/><span className="truncate">{name || '未归类'}</span>
              {name===project && <Icon name="check" size={16}/>}
            </button>)}
            {!filtered.length && <p>没有匹配的项目</p>}
          </div>
          <p>{names.length<=1 ? '工作区暂无可选的项目文件夹。' : '仅在本机归类，不改变工作目录。'}</p>
        </>}
      </> : <>
        <h3>当前会话的模型</h3>
        <div className="choice-list">
          {(['cloud','local'] as const).map(mode=>{
            const selected = !active && current?.routing?.activeTarget===mode
            const id = current?.builtinModels?.[mode] || (mode==='cloud'?'DeepSeek':'Strata')
            return <button type="button" key={mode} data-mode={mode} aria-pressed={selected}
              disabled={disabled} title={id} onClick={()=>select(mode)}>
              <Icon name="model" size={17}/>
              <span><b className="truncate">{id}</b><small>{mode==='cloud'?'云端':'本地 · 需启动模型服务'}{selected && current.routing.mode==='auto'?' · 自动路由':''}</small></span>
              {selected && <Icon name="check" size={16}/>}
            </button>
          })}
          {current?.providers?.map(p=><div className="provider-row" key={p.id}>
            <button type="button" title={p.name+' · '+p.model+' · '+p.baseUrl} disabled={disabled}
              aria-pressed={active?.id===p.id} onClick={()=>select(p)}>
              <Icon name="model" size={17}/><span><b className="truncate">{p.model}</b>
                <small className="truncate">{p.name} · {p.needsKey?'需输入密钥':(URL.parse(p.baseUrl)?.host ?? p.baseUrl)}</small></span>
              {active?.id===p.id && <Icon name="check" size={16}/>}
            </button>
            <button className="icon-btn" type="button" disabled={disabled} aria-label={'更新密钥 '+p.name} title="更新密钥并使用" onClick={()=>openDialog(p)}>
              <Icon name="edit" size={15}/>
            </button>
          </div>)}
        </div>
        {levels.length>0 && <div className="effort-picker" role="group" aria-label="思考强度">
          <div className="section-head"><b>思考强度</b>{!active && <small>{effortHint}</small>}</div>
          <div className="effort-options">
            {levels.map((level,i)=><button key={level} type="button" data-effort={level} aria-pressed={level===effort}
              title={effortNames[level]+' · '+level} disabled={disabled} onClick={()=>chooseEffort(level)}>
              <span aria-hidden="true">{[1,2,3].map(n=><i key={n} className={n<=i?'lit':''}/>)}</span>
              {effortNames[level]}
            </button>)}
          </div>
          {active && <small>{effortHint}</small>}
        </div>}
        {current?.__error && <p role="alert" className="danger">{current.__error.message}</p>}
        {current && !current.providers && !current.__error && <p>重启 Voidia 服务后可添加服务商。</p>}
        <button type="button" className="add-provider" aria-label="添加模型服务商" disabled={disabled || !current?.providers}
          onClick={()=>openDialog('new')}><Icon name="plus" size={16}/>添加模型服务商</button>
      </>}
      {error && <p role="alert" className="danger">{error}</p>}
    </div>}
    {dialog && <ProviderDialog provider={dialog==='new' ? undefined : dialog} sessionId={sessionId}
      mutate={mutate} disabled={disabled} close={finish}/>}
  </div>
}
