import {useEffect,useRef,useState,type CSSProperties,type DragEvent,type KeyboardEvent as ReactKeyboardEvent} from 'react'
import {addClips,clipText,deskKey,moveClip,type Clip,type ClipInput} from '../lib/workbench'
import {workspaceDrag,droppedPaths} from '../lib/files'
import type {DeskState} from '../lib/useDesk'
import {Icon} from './Icon'

const trayHeightKey = 'voidia.tray.height'
const MIN_TRAY_H = 78
const MAX_TRAY_H = 220
const clampTray = (h: number) => Math.round(Math.min(MAX_TRAY_H, Math.max(MIN_TRAY_H, h)))
function loadTrayHeight(): number {
  try {
    const raw = Number(localStorage.getItem(trayHeightKey))
    return Number.isFinite(raw) && raw >= MIN_TRAY_H && raw <= MAX_TRAY_H ? Math.round(raw) : 0
  } catch { return 0 }
}

const titles={file:'文件',message:'对话',text:'想法',node:'节点'}
const symbols={file:'files',message:'chat',text:'sticky',node:'branch'} as const
type ImportResult={ok:boolean;files?:{name:string;relPath:string}[];file?:{name:string;relPath:string};error?:string;errors?:string[]}
function imported(result:ImportResult):ClipInput[] {
  if(!result.ok) throw Error(result.error||'材料未导入')
  return (result.files??[result.file]).filter(Boolean).map(f=>({kind:'file',title:f.name,path:f.relPath,text:''}))
}
async function importImage(image:File) {
  const base64=await new Promise<string>((resolve,reject)=>{
    const reader=new FileReader()
    reader.onload=()=>resolve(String(reader.result))
    reader.onerror=()=>reject(reader.error)
    reader.readAsDataURL(image)
  })
  return window.voidia.saveClipboardImage({base64,mimeType:image.type})
}

export function ClipTray({desk,toDraft,locked,projects,openPath,targets,idea,write}:{
  idea:string;write:(value:string)=>void
  desk:DeskState;toDraft:(items:Clip[],id:string)=>Promise<void>;locked:boolean;projects:string[]
  openPath:(path:string)=>void;targets:{id:string;name:string}[]
}) {
  const [chosen,choose]=useState<string[]>([])
  const [group,filter]=useState('')
  const [action,setAction]=useState<'group'|'project'|'draft'|'remove'>(null)
  const [target,setTarget]=useState('')
  const [drag,dragging]=useState('')
  const [busy,loading]=useState(false)
  const [error,setError]=useState('')
  const [opened,open]=useState<Clip>(null)
  const [trayHeight,setTrayHeight]=useState(loadTrayHeight)
  const bodyRef=useRef<HTMLDivElement>(null)
  const dragOrigin=useRef<{y:number;h:number} | null>(null)
  useEffect(()=>{
    try {
      if (trayHeight) localStorage.setItem(trayHeightKey, String(trayHeight))
      else localStorage.removeItem(trayHeightKey)
    } catch { /* ignore */ }
  },[trayHeight])
  const onTrayKeyDown=(e:ReactKeyboardEvent<HTMLElement>)=>{
    if(e.key!=='Escape' || e.nativeEvent.isComposing || opened) return
    e.preventDefault()
    e.stopPropagation()
    if(action){setAction(null);setTarget('');return}
    desk.setTray(false)
  }
  const {clips}=desk.doc
  const groups=[...new Set(clips.map(c=>c.group).filter(Boolean))]
  const shown=group && groups.includes(group)?clips.filter(c=>c.group===group):clips
  const selected=shown.filter(c=>chosen.includes(c.id))
  const all=shown.length>0 && shown.length===selected.length
  const block=!selected.length || busy
  const clear=()=>{choose([]);setAction(null);setTarget('');setError('')}
  const pick=(id:string)=>{setAction(null);choose(old=>old.includes(id)?old.filter(a=>a!==id):[...old,id])}
  const attempt=async (fn:()=>Promise<void>)=>{
    if(busy)return
    loading(true);setError('')
    try {await fn()} catch(err){setError(err.message)} finally{loading(false)}
  }
  const add=(items:ClipInput[])=>desk.add(items.map(item=>({...item,group})))
  const storeFiles=async(loader:()=>Promise<ImportResult>)=>{
    await attempt(async()=>{
      const result=await loader()
      if(!result || (result as any).canceled)return
      add(imported(result))
      if(result.errors?.length)setError(result.errors.join(' · '))
    })
  }
  const drop=(e:DragEvent)=>{
    e.preventDefault()
    if(busy || drag)return
    const source=workspaceDrag(e.dataTransfer)
    if(source) {
      if(source.folder) setError('请选择文件')
      else add([{kind:'file',title:source.path.split('/').pop(),path:source.path,text:''}])
    } else if(e.dataTransfer.files.length) {
      const paths=droppedPaths(e.dataTransfer)
      if(paths.length) void storeFiles(()=>window.voidia.stageFiles(paths))
    } else {
      const text=e.dataTransfer.getData('text/plain').trim()
      if(text) add([{kind:'text',title:'摘录',text}])
    }
  }
  const send=(id:string)=>attempt(async()=>{await toDraft(selected,id);clear()})
  const update=()=> {
    if(action==='draft') return void send(target)
    if(action==='project'){
      if(!otherProjects.includes(target)){setError('目标项目已不可用');return}
      const key=deskKey(desk.scope,desk.persona,target,null)
      if(desk.edit(s=>({...s,clips:addClips(s.clips,selected)}),key)){
        desk.notify('已复制到「'+target+'」的暂存区');clear()
      }
      return
    }
    const ids=new Set(selected.map(s=>s.id))
    if(desk.edit(s=>({...s,clips:action==='remove'?s.clips.filter(x=>!ids.has(x.id)):
      s.clips.map(x=>ids.has(x.id)?{...x,group:target.trim()}:x)}))){
      if(action==='group')filter(target.trim())
      clear()
    }
  }
  const otherProjects=projects.filter(p=>p && p!==desk.project)
  const reorder=(from:string,to:string)=>desk.edit(s=>({...s,clips:moveClip(s.clips,from,to)}))
  const trayStyle=trayHeight ? {'--tray-h': trayHeight+'px'} as CSSProperties : undefined
  const compactTray=trayHeight > 0 && trayHeight < 98
  return <section className="clip-tray" aria-label="暂存材料" data-compact={compactTray?'true':undefined}
    style={trayStyle} onKeyDown={onTrayKeyDown} onDragOver={e=>e.preventDefault()} onDrop={drop}>
    <div role="separator" className="clip-resizer" aria-orientation="horizontal" aria-label="调整暂存区高度"
      aria-valuemin={MIN_TRAY_H} aria-valuemax={MAX_TRAY_H} aria-valuenow={trayHeight || 118}
      tabIndex={0} title="拖动调整暂存区高度，双击复位"
      onDoubleClick={()=>setTrayHeight(0)}
      onPointerDown={e=>{
        if(e.button!==0) return
        e.currentTarget.setPointerCapture(e.pointerId)
        dragOrigin.current={y:e.clientY,h:bodyRef.current?.clientHeight || trayHeight || 118}
      }}
      onPointerMove={e=>{
        if(!e.currentTarget.hasPointerCapture(e.pointerId) || !dragOrigin.current) return
        setTrayHeight(clampTray(dragOrigin.current.h + (dragOrigin.current.y - e.clientY)))
      }}
      onLostPointerCapture={()=>{dragOrigin.current=null}}
      onKeyDown={e=>{
        if(e.key==='Home' || e.key==='Enter'){e.preventDefault();setTrayHeight(0);return}
        if(e.key==='ArrowUp'){e.preventDefault();setTrayHeight(h=>clampTray((h||118)+16));return}
        if(e.key==='ArrowDown'){e.preventDefault();setTrayHeight(h=>clampTray((h||118)-16))}
      }}/>
    <header>
      <Icon name="tray" size={17}/><b>思考暂存区</b><small className="truncate">{desk.project || '未分组'} · {clips.length}</small>
      {!!groups.length && <select aria-label="筛选暂存组" value={group} onChange={e=>{filter(e.target.value);clear()}}>
        <option value="">全部分组</option>{groups.map(g=><option key={g}>{g}</option>)}
      </select>}
      <span className="clip-help">仅本机保存，手动加入草稿后才能发送</span>
      <div className="spacer"/>
      <button className="icon-btn" onClick={()=>desk.setTray(false)} aria-label="收起暂存区" title="收起暂存区 · Esc"><Icon name="close" size={16}/></button>
    </header>
    <div ref={bodyRef} className="clip-body">
      <form className="clip-compose" onSubmit={e=>{
        e.preventDefault()
        if(idea.trim() && add([{kind:'text',title:'随手记',text:idea.trim()}]))write('')
      }}>
        <textarea aria-label="临时想法" value={idea} maxLength={100000} onChange={e=>write(e.target.value)}
          placeholder="写想法、粘贴截图或拖入材料" onKeyDown={e=>{
            if(e.key==='Enter' && e.ctrlKey && !e.nativeEvent.isComposing)e.currentTarget.form.requestSubmit()
          }} onPaste={e=>{
            const image=[...e.clipboardData.files].find(f=>f.type.startsWith('image/'))
            if(image){e.preventDefault();void storeFiles(()=>importImage(image))}
          }}/>
        <div><button type="button" title="导入文件到工作区收件箱" disabled={busy} onClick={()=>void storeFiles(()=>window.voidia.pickFiles())}>
          <Icon name="files" size={14}/>导入文件</button>
          <button type="submit" className="link" aria-label="收下想法" disabled={!idea.trim()}><Icon name="plus" size={14}/>收下</button></div>
      </form>
      <div className="clip-row">
        {!shown.length && <p>点消息、文件或神经节点旁的「暂存」。拖到白板可生成文字便签。外部文件和截图会导入工作区收件箱。</p>}
        {shown.map((c,i)=><article className="clip-card" key={c.id} draggable data-selected={chosen.includes(c.id)}
          onDragStart={e=>{dragging(c.id);e.dataTransfer.setData('text/plain',clipText(c));e.dataTransfer.effectAllowed='copyMove'}}
          onDragEnd={()=>dragging('')}
          onDrop={e=>{if(drag){e.stopPropagation();e.preventDefault();reorder(drag,c.id);dragging('')}}}>
          <div><Icon name={symbols[c.kind]} size={14}/><small className="truncate">{titles[c.kind]}{c.group?' · '+c.group:''}</small>
            <input type="checkbox" aria-label={'选择 '+c.title} checked={chosen.includes(c.id)} onChange={()=>pick(c.id)}/></div>
          <button className="clip-summary" onClick={()=>pick(c.id)}><b className="truncate">{c.title}</b><span>{c.text || c.path}</span></button>
          <footer><button className="link" onClick={()=>open(c)}>查看</button>
            <div className="spacer"/><button aria-label="前移" disabled={!i} onClick={()=>reorder(c.id,shown[i-1].id)}><Icon name="left" size={14}/></button>
            <button aria-label="后移" disabled={i===shown.length-1} onClick={()=>reorder(c.id,shown[i+1].id)}><Icon name="right" size={14}/></button>
          </footer>
        </article>)}
      </div>
    </div>
    <footer className="clip-actions">
      {action?<><strong>{action==='group'?'分组':action==='remove'?'移除所选暂存项？保留原件':action==='draft'?'加入其他会话草稿':'复制到项目'}</strong>
        {action==='group'?<input aria-label="分组名" placeholder="留空取消分组" maxLength={60} value={target} onChange={e=>setTarget(e.target.value)}/>:
          action!=='remove' && <select aria-label="选择目标" value={target} onChange={e=>setTarget(e.target.value)}>
            <option value="">请选择</option>{action==='project'?otherProjects.map(p=><option key={p}>{p}</option>):
              targets.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select>}
        <button onClick={()=>{setAction(null);setTarget('')}}>取消</button>
        <button className="btn primary" disabled={block || (action==='draft' && locked) || (['project','draft'].includes(action) && !target)} onClick={update}>确认</button>
      </>:<>
        <button aria-label="选择全部暂存项" disabled={!shown.length} onClick={()=>choose(all?[]:shown.map(c=>c.id))}>{all?'取消全选':'全选'}</button>
        <small>已选 {selected.length}</small>
        <button disabled={block} onClick={()=>setAction('group')}>分组</button>
        <button disabled={block || !otherProjects.length} onClick={()=>setAction('project')}>复制到项目</button>
        <button disabled={block} onClick={()=>setAction('remove')}>移除</button>
        <div className="spacer"/>
        {targets.length>0 && <button disabled={block || locked} onClick={()=>setAction('draft')}>其他会话草稿</button>}
        <button aria-label="加入当前草稿" disabled={block || locked} className="btn primary" onClick={()=>void send(desk.session)}>加入当前草稿</button>
      </>}
    </footer>
    {(error||desk.issue) && <p role="alert" className="clip-error">{error||desk.issue}</p>}
    {opened && <dialog className="clip-detail" aria-label="材料详情" ref={d=>{if(d && !d.open)d.showModal()}} onCancel={()=>open(null)}>
      <header><b>{opened.title}</b><div className="spacer"/>
        <button className="icon-btn" aria-label="关闭" onClick={()=>open(null)}><Icon name="close"/></button></header>
      <p>{opened.text || opened.path}</p>
      {opened.path && <button className="btn" onClick={()=>{open(null);openPath(opened.path)}}>打开文件</button>}
    </dialog>}
  </section>
}
