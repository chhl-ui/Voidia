import { useLayoutEffect, useRef, useState } from 'react'
import { Icon } from './Icon'

export type NameRequest = {op:'create'|'mkdir';dir:string} | {op:'rename';path:string;folder:boolean}
export type Draft = {path:string;text:string;version:string}

function useModal() {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(()=>{
    const el = dialog.current
    el.showModal()
    return ()=>el.close()
  },[])
  return dialog
}

export function NameDialog({request,close,done,copy}:{request:NameRequest;close:()=>void;done:(path:string)=>void;copy?:Draft}) {
  const dialog = useModal()
  const input = useRef<HTMLInputElement>(null)
  const [error,setError] = useState('')
  const [busy,setBusy] = useState(false)
  const title = copy ? '另存副本' : {create:'新建文件',mkdir:'新建文件夹',rename:'重命名'}[request.op]
  const filename = copy ? copy.path.split('/').at(-1).replace(/(\.[^.]+)$/,' - 副本$1') : request.op==='rename' ? request.path.split('/').at(-1) : request.op==='create' ? '未命名.md' : '新建文件夹'
  const folder = request.op==='mkdir' || request.op==='rename' && request.folder
  const dir = request.op==='rename' ? request.path.split('/').slice(0,-1).join('/') : request.dir
  useLayoutEffect(()=>{
    input.current.focus()
    const dot = filename.lastIndexOf('.')
    input.current.setSelectionRange(0,!folder && dot>0 ? dot : filename.length)
  },[])
  return <dialog ref={dialog} className="project-create-dialog file-name-form" aria-label={title}
    onCancel={e=>{e.preventDefault();if(!busy) close()}}>
    <form onSubmit={async e=>{
      e.preventDefault()
      if (busy) return
      setBusy(true)
      try {
        const result = await window.voidia.changeWorkspace({...request,name:input.current.value,...(copy ? {text:copy.text} : {})})
        if (!result.ok) throw Error(result.error)
        done(result.relPath)
      } catch (err) {setError(err.message);setBusy(false)}
    }}>
      <header><h2>{title}</h2><button type="button" className="icon-btn" aria-label="关闭" disabled={busy} onClick={close}><Icon name="close"/></button></header>
      <label><small className="truncate">工作区{dir ? ' / '+dir : ''}</small>
        <input ref={input} aria-label="名称" required maxLength={255} autoComplete="off" defaultValue={filename}/>
        {request.op==='create' && <small>支持 .md、.txt、.csv、.json 和代码文件</small>}
        {request.op==='mkdir' && !dir && <small>一级文件夹会出现在「项目与会话」中</small>}
      </label>
      {error && <small role="alert">{error}</small>}
      <footer><button type="button" className="btn" disabled={busy} onClick={close}>取消</button>
        <button className="btn primary" type="submit" disabled={busy}>{request.op==='rename'?'确定':'创建'}</button></footer>
    </form>
  </dialog>
}

export function FileEditor({draft,close,saved}:{draft:Draft;close:()=>void;saved:(path:string)=>void}) {
  const dialog = useModal()
  useLayoutEffect(()=>{dialog.current.querySelector('textarea').focus()},[])
  const original = draft.text.replace(/\r\n?/g,'\n')
  const [text,setText] = useState(original)
  const [error,setError] = useState('')
  const [copying,setCopying] = useState(false)
  const [discard,setDiscard] = useState(false)
  const [busy,setBusy] = useState(false)
  const dirty = text!==original
  const cancel = ()=>{
    if (busy) return
    if (dirty) setDiscard(true)
    else close()
  }
  useLayoutEffect(()=>{
    if (!dirty) return
    const guard = (event:BeforeUnloadEvent)=>{ event.preventDefault(); event.returnValue=false; setDiscard(true) }
    window.addEventListener('beforeunload',guard)
    return ()=>window.removeEventListener('beforeunload',guard)
  },[dirty])
  const save = async ()=>{
    if (busy) return
    if (!dirty) {close();return}
    setBusy(true)
    try {
      const result = await window.voidia.changeWorkspace({op:'save',path:draft.path,text,version:draft.version})
      if (!result.ok) throw Error(result.error)
      saved(draft.path)
    } catch (err) {setError(err.message);setBusy(false)}
  }
  return <><dialog className="file-editor" ref={dialog} aria-label={'编辑 '+draft.path}
    onCancel={e=>{e.preventDefault();if(discard) setDiscard(false);else cancel()}}
    onKeyDown={e=>{
      if (e.nativeEvent.isComposing) return
      if (e.key==='F5' || (e.ctrlKey && e.key.toLowerCase()==='r')) {e.preventDefault();e.stopPropagation()}
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase()==='s') {e.preventDefault();void save()}
    }}>
    <form onSubmit={e=>{e.preventDefault();void save()}}>
      <header><Icon name="edit" size={17}/><h3 className="truncate" title={draft.path}>{draft.path}</h3>
        {dirty && <small>未保存</small>}<div className="spacer"/>
        <button type="button" className="icon-btn" aria-label="取消编辑" disabled={busy} onClick={cancel}><Icon name="close"/></button></header>
      <textarea aria-label="文件内容" spellCheck={false} value={text} readOnly={busy}
        onChange={e=>{setText(e.target.value);setDiscard(false)}} placeholder="在这里输入内容…"/>
      {error && <p role="alert">{error}</p>}
      <footer>
        {discard ? <>
          <strong>放弃未保存的修改？</strong>
          <button type="button" className="btn" onClick={()=>setDiscard(false)}>继续编辑</button>
          <button type="button" className="btn" aria-label="放弃修改" onClick={close}>放弃修改</button>
        </> : <>
          <small>UTF-8　{1+(text.match(/\n/g)?.length ?? 0)} 行 · {text.length} 字符</small><div className="spacer"/>
          <button type="button" className="btn" disabled={busy} onClick={cancel}>取消</button>
          <button type="button" className="btn" aria-label="另存副本" disabled={busy} onClick={()=>setCopying(true)}>另存副本</button>
        </>}
        <button type="submit" className="btn primary" disabled={busy}>保存 <kbd>Ctrl+S</kbd></button>
      </footer>
    </form>
  </dialog>
    {copying && <NameDialog request={{op:'create',dir:draft.path.split('/').slice(0,-1).join('/')}}
      copy={{...draft,text}} close={()=>setCopying(false)} done={saved}/>}
  </>
}
