import { useLayoutEffect, useRef, useState, type ComponentProps } from 'react'
import { pages, sessionName, type Page } from '../lib/workspace'
import type { SessionRow } from '../lib/projects'
import { Icon } from './Icon'

interface Destination {
  name:string
  icon:ComponentProps<typeof Icon>['name']
  hint:string
  open:()=>void
}
interface Props {
  sessions:SessionRow[]
  onDismiss:()=>void
  previewSession:(id:string)=>void
  navigate:(route:string)=>void
  openFreeboard:()=>void
  openSynapse?:()=>void
  openStarMap?:()=>void
}

// Navigation only. Conversation results open history, leaving the active session and draft alone.
export function QuickJump({sessions,onDismiss,previewSession,navigate,openFreeboard,openSynapse,openStarMap}:Props) {
  const ref = useRef<HTMLDialogElement>(null)
  const [query,setQuery] = useState('')
  const [index,select] = useState(0)
  const options:Destination[] = (Object.keys(pages) as Page[]).map(key=>({
    name:pages[key][0], icon:key, hint:pages[key][1], open:key==='whiteboard'?openSynapse ?? openFreeboard:()=>navigate(key),
  }))
  options.push({name:'自由白板',icon:'whiteboard',hint:'认知画布',open:openFreeboard})
  if (openSynapse) options.push({name:'神经画布',icon:'nodes',hint:'认知画布',open:openSynapse})
  if (openStarMap) options.push({name:'远景星图',icon:'nodes',hint:'认知画布',open:openStarMap})
  for (const [key,name,icon] of [
    ['kb','活知识库','book'],['intents','意图与提醒','proactive'],['proactive','主动与边注','sticky'],
    ['evolution','演进与插件','evolution'],['devices','设备','devices'],
  ] as const) {
    options.push({name,icon,hint:key==='evolution'||key==='devices'?'系统与扩展':'记忆与提醒',open:()=>navigate(key)})
  }
  const q = query.trim().toLowerCase()
  const results = options.filter(o=>o.name.toLowerCase().includes(q))
  for (const s of sessions) {
    const name = sessionName(s)
    if (name.toLowerCase().includes(q)) results.push({name,icon:'chat',hint:'会话记录',open:()=>previewSession(s.sessionId)})
    if (results.length>=40) break
  }
  const selected = Math.min(index,results.length-1)
  useLayoutEffect(()=>{
    const el = ref.current
    el.showModal()
    return ()=>el.close()
  },[])
  useLayoutEffect(()=>{
    ref.current.querySelector('[aria-selected=true]')?.scrollIntoView({block:'nearest'})
  },[selected,query])
  const choose = (entry:Destination) => {
    ref.current.close()
    onDismiss()
    entry.open()
  }
  return <dialog ref={ref} className="jump-dialog" aria-label="快速查找"
    onCancel={onDismiss} onClick={e=>{if(e.target===e.currentTarget) onDismiss()}}>
    <header>
      <Icon name="search" size={20}/>
      <input role="combobox" spellCheck={false} aria-label="查找功能或会话" placeholder="查找功能或会话…"
        value={query} onChange={e=>{setQuery(e.target.value);select(0)}}
        aria-expanded="true" aria-controls="jump-results" aria-autocomplete="list"
        aria-activedescendant={selected>=0 ? 'jump-'+selected : undefined}
        onKeyDown={e=>{
          if (e.nativeEvent.isComposing || !results.length) return
          if (e.key==='Enter') { e.preventDefault(); choose(results[selected]) }
          if (e.key==='ArrowUp' || e.key==='ArrowDown') {
            e.preventDefault()
            select((selected+(e.key==='ArrowDown'?1:-1)+results.length)%results.length)
          }
        }}/>
      <button className="icon-btn" aria-label="关闭查找" onClick={onDismiss}><Icon name="close"/></button>
    </header>
    <div id="jump-results" role="listbox" aria-label="查找结果">
      {results.map((r,i)=><button key={i} id={'jump-'+i} role="option" aria-selected={selected===i}
        tabIndex={-1} onClick={()=>choose(r)}>
        <Icon name={r.icon}/><span className="truncate">{r.name}</span><small>{r.hint}</small>
      </button>)}
      {!results.length && <p className="muted">没有匹配的功能或会话</p>}
    </div>
    <footer><span>↑ ↓ 选择</span><span>Enter 打开</span><span>Esc 关闭</span></footer>
  </dialog>
}
