import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { LedgerEvidence } from '../lib/tasks'
import { PreviewContents, type Preview } from './FilePreview'
import { Icon } from './Icon'

type EvidenceFile = Preview & {kind?:string;sha256?:string}

// The digest covers the bytes loaded for this preview, not the live file after it closes.
export function EvidencePreview({item,close}:{item:LedgerEvidence;close:(status:LedgerEvidence['preview'])=>void}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [file,setFile] = useState<EvidenceFile>()
  const [find,setFind] = useState(false)
  const canFind = !!(file?.pdfBytes || file?.officeBytes)
  useLayoutEffect(()=>{
    const el = dialog.current
    el.showModal()
    return ()=>el.close()
  },[])
  useEffect(()=>{
    let active = true
    window.voidia.previewWorkspaceFile(item.path,true)
      .then(result=>{if (active) setFile(result)})
      .catch(error=>{if (active) setFile({ok:false,error:String(error)})})
    return ()=>{active=false}
  },[item.path])
  const match = !file?.sha256 ? 'unknown' : file.sha256===item.sha256.toLowerCase() ? 'match' : 'changed'
  const label = {unknown:'未读取完整文件，无法核对摘要',match:'本次预览与账本摘要一致',changed:'文件与账本摘要不一致，请核对版本'}[match]
  return <dialog className="file-look evidence-look" ref={dialog} aria-label="只读证据预览"
    onCancel={e=>{ e.preventDefault(); if(find) setFind(false); else close(match) }}
    onKeyDown={e=>{
      if (canFind && e.ctrlKey && e.key.toLowerCase()==='f') {e.preventDefault();setFind(true)}
    }}>
    <header>
      <div className="look-name">
        <h3 title={item.path}>{item.path}</h3>
        <small>只读预览 · {item.producedBy}</small>
      </div>
      {canFind && <button className="icon-btn" aria-label="查找正文" aria-pressed={find} onClick={()=>setFind(v=>!v)}><Icon name="search"/></button>}
      <button className="icon-btn" aria-label="关闭证据预览" onClick={()=>close(match)}><Icon name="close"/></button>
    </header>
    <PreviewContents entry={{kind:file?.kind,name:item.path}} data={file} find={find} closeFind={()=>setFind(false)}/>
    {file?.ok && <footer data-digest={match}>
      <Icon name={match==='match'?'check':'alert'} size={16}/>{label}
    </footer>}
  </dialog>
}
