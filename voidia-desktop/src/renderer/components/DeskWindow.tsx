import {useEffect,useState} from 'react'
import {createPortal} from 'react-dom'
import type {DeskState} from '../lib/useDesk'
import type {Location,Panel} from '../lib/workbench'
import {PreviewContents,type Preview} from './FilePreview'
import {Icon} from './Icon'

// The secondary document is a rendering surface. All actions use the parent
// React tree and the existing checked workspace preview API.
type Popout={win:Window;mount:HTMLElement;key:string;panel:Panel;file?:Location}
export function useDeskWindow(desk:DeskState) {
  const [pop,set]=useState<Popout>()
  const close=()=>set(undefined)
  useEffect(()=>{
    if(!pop) return
    const {win}=pop
    const exit=()=>set(value=>value===pop?undefined:value)
    const dispose=()=>{if(!win.closed)win.close()}
    win.addEventListener('pagehide',exit)
    window.addEventListener('pagehide',dispose)
    return ()=>{
      win.removeEventListener('pagehide',exit)
      window.removeEventListener('pagehide',dispose)
      dispose()
    }
  },[pop])
  useEffect(()=>{if(pop && pop.key!==desk.key)close()},[desk.key,pop])
  const detach=(panel:Panel)=>{
    const file=desk.file.current
    if(panel==='files' && !file?.path){desk.notify('先打开要对照的文件');return}
    if(pop && !pop.win.closed && pop.panel===panel && (panel==='notes'||file?.path===pop.file?.path)){
      pop.win.focus();return
    }
    const win=window.open('about:blank','voidia-reference-'+crypto.randomUUID(),'width=800,height=740')
    if(!win) {desk.notify('独立窗口未打开');return}
    win.opener=null
    const doc=win.document
    doc.documentElement.lang='zh-CN'
    doc.title=(panel==='files'?file.path:'项目笔记')+' · Voidia'
    doc.body.dataset.view=desk.persona
    for(const link of document.querySelectorAll<HTMLLinkElement>('link[rel=stylesheet]')) {
      const css=doc.createElement('link')
      css.rel='stylesheet'
      css.href=link.href
      doc.head.append(css)
    }
    const mount=doc.createElement('div')
    doc.body.append(mount)
    set({win,mount,panel,key:desk.key,file:panel==='files'?{...file}:undefined})
  }
  return {detach,popout:!pop || pop.key!==desk.key || pop.win.closed?null:(notes:React.ReactNode)=>createPortal(
    <div className="desk-window">
      <header><Icon name={pop.file?'files':'edit'} size={16}/><strong className="truncate">{pop.file?.path || '项目笔记'}</strong>
        <small className="truncate">{desk.project || '未分组'}</small><div className="spacer"/>
        <button className="link" onClick={close}>关闭窗口</button></header>
      {pop.file?<ReferenceFile key={pop.file.path} file={pop.file}/>:notes}
    </div>,pop.mount)}
}

function ReferenceFile({file}:{file:Location}) {
  const [data,load]=useState<Preview & {kind:string;name:string;mtimeMs:number}>()
  useEffect(()=>{
    let active=true
    window.voidia.previewWorkspaceFile(file.path).then(r=>{if(active)load(r)})
      .catch(()=>{if(active)load({ok:false,error:'文件不可用'} as typeof data)})
    return ()=>{active=false}
  },[file.path])
  return <PreviewContents entry={data || {name:file.path,kind:''}} data={data} find={false} closeFind={()=>{}}
    initialPage={file.mtime===data?.mtimeMs?file.page:undefined}/>
}
