import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { highlightCode, renderMarkdownHtml } from '../lib/markdown'
import { fmtBytes, fmtWhen } from '../lib/files'
import type { FileEntry } from './FileIcon'
import type { Draft } from './FileDialogs'
import { Icon } from './Icon'

const OfficePreview = lazy(()=>import('./OfficePreview'))
const PdfPreview = lazy(()=>import('./PdfPreview'))

type Preview = {
  ok: boolean
  error?: string
  summary?: string
  text?: string
  lang?: string
  dataUrl?: string
  pdfBytes?: Uint8Array
  truncated?: boolean
  table?: {headers:string[]; rows:string[][]}
  officeBytes?:Uint8Array
  version?:string
  rawText?:string
}

function Contents({entry,data,find,closeFind}:{entry:FileEntry;data?:Preview;find:boolean;closeFind:()=>void}) {
  const [raw,setRaw] = useState(false)
  const [zoom,setZoom] = useState(false)
  const [badImage,setBadImage] = useState(false)
  const markdown = entry.kind==='markdown'
  const html = useMemo(()=>{
    if (!data?.text || data.text.length>100_000) return ''
    if (markdown) return renderMarkdownHtml(data.text)
    return data.lang ? highlightCode(data.text,data.lang) : ''
  },[data,markdown])

  if (!data) return <div className="desk-empty">正在读取预览…</div>
  if (!data.ok || badImage) return <div className="desk-empty" role="alert">{data.error || '无法显示此文件，请用系统程序打开。'}</div>
  if (data.officeBytes) return <Suspense fallback={<div className="desk-empty">正在打开文档…</div>}>
    <OfficePreview find={find} closeFind={closeFind} kind={entry.kind} bytes={data.officeBytes}/>
  </Suspense>
  if (data.pdfBytes) return <Suspense fallback={<div className="desk-empty">正在打开 PDF…</div>}>
    <PdfPreview find={find} closeFind={closeFind} bytes={data.pdfBytes}/>
  </Suspense>
  if (data.dataUrl) return <div className={'look-image'+(zoom?' actual':'')}>
    <button onClick={()=>setZoom(!zoom)} title={zoom?'适应窗口':'原始大小'}>
      <img src={data.dataUrl} alt={entry.name} onError={()=>setBadImage(true)}/>
    </button>
  </div>
  const {table,text} = data
  return <div className="look-content">
    {data.summary && <p className="look-summary">{data.summary}</p>}
    {html && markdown && <button className="btn look-raw" onClick={()=>setRaw(!raw)}>{raw?'排版':'原文'}</button>}
    {table?.headers.length ? <div className="look-table">
      <table>
        <thead><tr>{table.headers.slice(0,100).map((h,i)=><th key={i}>{h}</th>)}</tr></thead>
        <tbody>{table.rows.map((row,i)=><tr key={i}>{table.headers.slice(0,100).map((_,j)=><td key={j}>{row[j]}</td>)}</tr>)}</tbody>
      </table>
      {table.headers.length>100 && <p>仅展示前 100 列</p>}
    </div> : html && !raw ? markdown ?
      <article className="md" onClick={e=>{if ((e.target as Element).closest('a')) e.preventDefault()}} dangerouslySetInnerHTML={{__html:html}}/> :
      <pre className="md" dangerouslySetInnerHTML={{__html:html}}/> :
      text!==undefined && <pre>{text || '空文件'}</pre>}
    {data.truncated && <p className="look-summary">仅显示部分内容，查看完整文件请用系统打开。</p>}
  </div>
}

type Props = {
  files:FileEntry[]; index:number; select:(path:string)=>void; close:()=>void
  edit:(draft:Draft)=>void; rename:()=>void; revision:number
  onPinToCanvas?: (payload: { relPath: string; title: string; excerpt: string; startLine?: number; endLine?: number }) => Promise<void> | void
}

export function FilePreview({files,index,select,close,edit,rename,revision,onPinToCanvas}:Props) {
  const entry = files[index]
  const stamp = JSON.stringify([entry.relPath,entry.mtimeMs,revision])
  const [loaded,setLoaded] = useState<{stamp:string;data:Preview}>()
  const data = loaded?.stamp===stamp ? loaded.data : undefined
  useEffect(()=>{
    let active = true
    window.voidia.previewWorkspaceFile(entry.relPath)
      .then(result=>{if(active) setLoaded({stamp,data:result})})
      .catch(error=>{if(active) setLoaded({stamp,data:{ok:false,error:String(error)}})})
    return ()=>{active=false}
  },[stamp])
  const dialog = useRef<HTMLDialogElement>(null)
  const [find,setFind] = useState(false)
  const canFind = !!(data?.officeBytes || data?.pdfBytes)
  const closeFind = ()=>{setFind(false);dialog.current.focus()}
  const showFind = ()=>{
    setFind(true)
    dialog.current.querySelector<HTMLInputElement>('.reader-find input')?.select()
  }
  const [large,setLarge] = useState(false)
  const [error,setError] = useState('')
  const [selText,setSelText] = useState('')
  const [pinBusy,setPinBusy] = useState(false)

  const handlePin = async (overrideExcerpt?: string) => {
    if (!onPinToCanvas || pinBusy) return
    setPinBusy(true)
    setError('')
    try {
      const rawSel = (overrideExcerpt ?? window.getSelection()?.toString() ?? '').trim()
      const fullText = data?.rawText ?? data?.text ?? ''
      const excerpt = (rawSel || fullText.slice(0, 600)).slice(0, 2000)
      let startLine: number | undefined
      let endLine: number | undefined
      if (rawSel && fullText) {
        const idx = fullText.indexOf(rawSel)
        if (idx >= 0) {
          startLine = fullText.slice(0, idx).split(/\r?\n/).length
          endLine = startLine + rawSel.split(/\r?\n/).length - 1
        }
      }
      await onPinToCanvas({
        relPath: entry.relPath,
        title: startLine ? `${entry.name}:${startLine}${endLine && endLine !== startLine ? `-${endLine}` : ''}` : entry.name,
        excerpt,
        ...(startLine !== undefined ? { startLine } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
      })
      setSelText('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setPinBusy(false)
    }
  }
  useLayoutEffect(()=>{
    const el = dialog.current
    if (large) el.showModal()
    else el.show()
    el.focus()
    return ()=>el.close()
  },[large])
  const step = (n:number) => {
    if (!files[index+n]) return
    setError('')
    setFind(false)
    select(files[index+n].relPath)
    dialog.current.focus()
  }
  const open = async (mode:'open'|'reveal') => {
    try {
      const result = await window.voidia.openWorkspacePath(entry.relPath,mode)
      if (!result?.ok) setError(result?.error || '无法打开文件')
    } catch (err) { setError(String(err)) }
  }

  return <dialog ref={dialog} className="file-look" aria-label={'预览 '+entry.name}
    onCancel={e=>{e.preventDefault();close()}}
    onKeyDown={e=>{
      if (canFind && (e.ctrlKey || e.metaKey) && e.key.toLowerCase()==='f') {e.preventDefault();showFind();return}
      if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return
      if (e.key==='F2') rename()
      else if (e.key==='Escape') find ? closeFind() : close()
      else if (e.target instanceof HTMLInputElement) return
      else if (e.key==='ArrowLeft') step(-1)
      else if (e.key==='ArrowRight') step(1)
      else return
      e.preventDefault()
    }}>
    <header>
      <div className="look-name" title={entry.relPath}>
        <h3>{entry.name}</h3><small>{entry.relPath.includes('/') ? entry.relPath.slice(0,-entry.name.length-1)+' · ' : ''}{fmtBytes(entry.size)} · {fmtWhen(entry.mtimeMs)}</small>
      </div>
      {canFind && <button className="icon-btn" aria-label="查找正文" title="查找正文 · Ctrl+F" aria-pressed={find} onClick={()=>find ? closeFind() : showFind()}><Icon name="search" size={16}/></button>}
      <button className="icon-btn" title="上一个文件 · ←" aria-label="上一个文件" disabled={!index} onClick={()=>step(-1)}><Icon name="left"/></button>
      <small>{index+1} / {files.length}</small>
      <button className="icon-btn" title="下一个文件 · →" aria-label="下一个文件" disabled={index===files.length-1} onClick={()=>step(1)}><Icon name="right"/></button>
      <button className="icon-btn" title={large?'还原预览':'放大预览'} aria-label={large?'还原预览':'放大预览'} onClick={()=>setLarge(!large)}><Icon name={large?'restore':'expand'} size={16}/></button>
      <button className="icon-btn" title="关闭预览 · Esc" aria-label="关闭预览" onClick={close}><Icon name="close"/></button>
    </header>
    <div
      style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', position: 'relative' }}
      onMouseUp={() => {
        const t = window.getSelection()?.toString()?.trim() ?? ''
        setSelText(t && t.length <= 2000 ? t : '')
      }}
    >
      <Contents key={stamp} entry={entry} data={data} find={find} closeFind={closeFind}/>
      {onPinToCanvas && selText && (
        <button
          type="button"
          className="btn primary"
          style={{ position: 'absolute', right: 16, bottom: 16, zIndex: 5 }}
          disabled={pinBusy}
          onClick={() => void handlePin(selText)}
        >
          钉上画布（选区）
        </button>
      )}
    </div>
    {error && <small role="alert" className="look-error">{error}</small>}
    <footer>
      {data?.version && <button className="btn primary" aria-label="编辑文件" onClick={()=>edit({
        path:entry.relPath,version:data.version,text:data.rawText??data.text
      })}><Icon name="edit" size={15}/>编辑</button>}
      {onPinToCanvas && (
        <button className="btn" disabled={pinBusy} onClick={() => void handlePin()}>
          钉上画布
        </button>
      )}
      <button className="btn" onClick={rename} title="重命名 · F2">重命名</button>
      <div className="spacer"/>
      <button className="btn" onClick={()=>open('reveal')}><Icon name="projects" size={15}/>定位</button>
      <button className="btn" onClick={()=>open('open')}><Icon name="external" size={15}/>系统打开</button>
    </footer>
  </dialog>
}
