import { useEffect, useRef, useState } from 'react'
import { Icon } from './Icon'

export type SearchProps = {find:boolean;closeFind:()=>void;initialPage?:number}

type Search = {
  search:(query:string,signal:AbortSignal)=>Promise<number>
  step:(backward:boolean)=>Promise<unknown>
  clear?:()=>void
  pages?:boolean
  close:()=>void
}

export function ReaderFind({search,step,clear,pages,close}:Search) {
  const input = useRef<HTMLInputElement>(null)
  const request = useRef<AbortController>(null)
  const [count,setCount] = useState<number>()
  const [busy,setBusy] = useState(false)
  const [failed,setFailed] = useState(false)
  useEffect(()=>{
    input.current.focus()
    return ()=>{request.current?.abort();clear?.()}
  },[])
  const reset = ()=>{
    request.current?.abort()
    clear?.()
    setCount(undefined)
    setBusy(false)
    setFailed(false)
  }
  const find = async (backward=false)=>{
    const query = input.current.value.trim()
    if (busy || !query) return
    const job = new AbortController()
    request.current = job
    setBusy(true)
    try {
      const matches = count ?? await search(query,job.signal)
      if (job.signal.aborted) return
      setCount(matches)
      if (matches) await step(backward)
    } catch { if (!job.signal.aborted) setFailed(true) }
    finally { if (!job.signal.aborted) setBusy(false) }
  }
  return <form className="reader-find" onSubmit={e=>{e.preventDefault();void find()}}
    onKeyDown={e=>{
      if (e.nativeEvent.isComposing) return
      if (e.key==='Escape') {e.stopPropagation();e.preventDefault();close()}
      if (e.key==='Enter' && e.shiftKey) {e.preventDefault();void find(true)}
    }}>
    <Icon name="search" size={16}/>
    <input ref={input} aria-label="查找内容" placeholder="输入关键词，按回车" maxLength={200} onInput={reset}/>
    <output>{busy?'查找中…':failed?'查找失败':count===0?'未找到':count ? count+(pages?' 页':' 处'):''}</output>
    <button type="button" className="icon-btn" aria-label="上一处" title="上一处 · Shift+Enter" disabled={busy} onClick={()=>find(true)}><Icon name="left" size={16}/></button>
    <button type="submit" className="icon-btn" aria-label="下一处" title="下一处 · Enter" disabled={busy}><Icon name="right" size={16}/></button>
    <button type="button" className="icon-btn" aria-label="关闭查找" onClick={close}><Icon name="close" size={16}/></button>
  </form>
}
