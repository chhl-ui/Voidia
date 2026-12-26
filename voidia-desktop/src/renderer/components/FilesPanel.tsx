import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type RefObject } from 'react'
import type { Location } from '../lib/workbench'
import { CaptureContext } from '../lib/useDesk'
import { Icon } from './Icon'
import { FileIcon, type FileEntry } from './FileIcon'
import { FilePreview } from './FilePreview'
import { FileEditor, NameDialog, type Draft, type NameRequest } from './FileDialogs'
import { droppedPaths, endDrag, fmtBytes, fmtWhen, startDrag, workspaceDrag } from '../lib/files'
import './files.css'

type Listing = {
  workspaceRoot:string
  ok: boolean
  entries: FileEntry[]
  breadcrumbs: {name:string; relPath:string}[]
  parentRelPath: string | null
  truncated: boolean
  error?: string
}

const viewKey = 'prts.files.view'
const names = new Intl.Collator('zh-CN',{numeric:true})

function moveFocus(e: KeyboardEvent<HTMLDivElement>) {
  if (e.altKey || e.metaKey || e.ctrlKey) return
  const grid = e.currentTarget
  if (!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(e.key)) return
  const cells = Array.from(grid.querySelectorAll<HTMLButtonElement>('.desk-item'))
  const index = cells.indexOf(e.target as HTMLButtonElement)
  if (index<0) return
  const columns = getComputedStyle(grid).gridTemplateColumns.split(' ').length
  const to = { ArrowLeft:index-1, ArrowRight:index+1, ArrowUp:index-columns, ArrowDown:index+columns,
    Home:0, End:cells.length-1 }[e.key]
  if (to===undefined) return
  e.preventDefault()
  cells[to]?.focus()
}

/** The desktop is a view over workspace-relative paths. Only the main process reads files. */
export function FilesPanel({
  initialDir,
  revision,
  refreshProjects,
  onPinToCanvas,
  canPinToCanvas = false,
  onAttachFile,
  openFileRequest,
  cursor,
  bookmark,
  tabs,
  openTabs,
  onReturnToCanvas,
}: {
  initialDir: string
  cursor?: RefObject<Location>
  bookmark?: Location
  tabs?: RefObject<Location[]>
  openTabs?:Location[]
  revision: number
  refreshProjects: () => void
  onPinToCanvas?: (payload: { relPath: string; title: string; excerpt: string; startLine?: number; endLine?: number }) => Promise<void> | void
  canPinToCanvas?: boolean
  onAttachFile?: (relPath: string) => Promise<void> | void
  openFileRequest?: { relPath: string; startLine?: number; endLine?: number; fromCanvas?: boolean; token?: number } | null
  onReturnToCanvas?: () => void
}) {
  const capture = useContext(CaptureContext)
  const [rel,setRel] = useState(bookmark?.dir ?? initialDir)
  const [input,setInput] = useState('')
  const [query,setQuery] = useState('')
  const [recent,setRecent] = useState(false)
  const [sort,setSort] = useState('mtime')
  const [list,setList] = useState(()=>localStorage.getItem(viewKey)==='list')
  const [listing,setListing] = useState<Listing>()
  const [busy,setBusy] = useState(true)
  const [selected,setSelected] = useState(bookmark?.path ?? '')
  const pendingBookmark=useRef(bookmark)
  // Only the active reader is mounted. Keep each tab's location, never
  // cached document bytes. FilePreview updates this position on scroll.
  const [marks,setMarks]=useState<Location[]>(openTabs??[])
  useLayoutEffect(()=>{
    if(tabs) tabs.current=marks
  },[marks,tabs])
  useLayoutEffect(()=>{
    if(cursor) cursor.current=selected && cursor.current?.path===selected ? cursor.current : {dir:rel,path:selected}
  },[rel,selected,cursor])
  useEffect(() => {
    if (!openFileRequest?.relPath) return
    const parts = openFileRequest.relPath.replace(/\\/g, '/').split('/')
    const parentDir = parts.slice(0, -1).join('/')
    setRel(parentDir)
    setInput('')
    setRecent(false)
    setQuery('')
    setSelected(openFileRequest.relPath.replace(/\\/g, '/'))
  }, [openFileRequest?.relPath, openFileRequest?.token])
  const [hover,setHover] = useState<FileEntry>()
  const [menu,setMenu] = useState<{entry:FileEntry; x:number; y:number} | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const grid = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const [request,setRequest] = useState<NameRequest>()
  const [draft,setDraft] = useState<Draft>()
  const [feedback,setFeedback] = useState<{message:string;error?:boolean;undo?:()=>void}>()
  const [drop,setDrop] = useState<{dir:string;copy:boolean}>()
  const [working,setWorking] = useState(false)
  const [updates,refresh] = useState(0)
  const reload = ()=>refresh(n=>n+1)
  // Returning from an external editor refreshes metadata. Keep the page for unchanged files.
  const [focusRevision,refreshOnFocus] = useState(0)
  useEffect(()=>{
    const update = ()=>refreshOnFocus(n=>n+1)
    window.addEventListener('focus',update)
    return ()=>window.removeEventListener('focus',update)
  },[])
  useEffect(()=>{
    if (!feedback) return
    const timer = setTimeout(()=>setFeedback(undefined),feedback.undo || feedback.error ? 9000 : 4000)
    return ()=>clearTimeout(timer)
  },[feedback])
  useEffect(()=>()=>endDrag(),[])

  const fail = (error:Error)=>setFeedback({message:error.message,error:true})
  const rename = (entry:FileEntry)=>{
    if (entry.isDir && !entry.relPath.includes('/')) {
      setFeedback({message:'一级文件夹关联项目和会话，不能在此移动或改名'})
      return
    }
    setRequest({op:'rename',path:entry.relPath,folder:entry.isDir})
  }
  const changedName = async (path:string)=>{
    setRequest(undefined)
    if (request.op==='create') {
      navigate(rel)
      try {
        const file = await window.voidia.previewWorkspaceFile(path)
        if (!file.version) throw Error(file.error || '无法编辑新文件')
        setDraft({path,text:file.rawText??file.text,version:file.version})
      } catch (err) {fail(err)}
    } else if (request.op==='mkdir') {
      navigate(rel)
      if (!rel) refreshProjects()
      setFeedback({message:'已新建文件夹 · '+path})
    } else {
      if (request.op==='rename' && selected===request.path) setSelected(path)
      setFeedback({message:'已重命名为 '+path.split('/').at(-1)})
    }
    reload()
  }
  const move = async (path:string,dir:string,stamp?:string)=>{
    const parent = path.split('/').slice(0,-1).join('/')
    if (dir===parent) return
    setWorking(true)
    try {
      const result = await window.voidia.changeWorkspace({op:'move',path,dir,stamp})
      if (!result.ok) throw Error(result.error)
      setFeedback(stamp ? {message:'已撤销移动'} : {
        message:path.split('/').at(-1)+' 已移至 '+(dir || '工作区根目录'),
        undo:()=>move(result.relPath,parent,result.stamp),
      })
      reload()
    } catch (err) {fail(err)}
    finally {setWorking(false)}
  }
  const importFiles = async (dir:string,paths?:string[])=>{
    setWorking(true)
    try {
      const opts = {targetRelDir:dir}
      const result = await (paths ? window.voidia.stageFiles(paths,opts) : window.voidia.pickFiles(opts))
      if (result.canceled) return
      if (!result.ok) throw Error(result.error || '导入失败')
      const errors = result.errors?.join(' · ')
      const names = result.files.map(f=>f.name).join('、')
      setFeedback({message:'已导入 '+names+' 至 '+(dir || '工作区根目录')+(errors?' · '+errors:''),error:!!errors})
      if (dir===rel) navigate(dir)
      reload()
    } catch (err) {fail(err)}
    finally {setWorking(false)}
  }
  const destination = (e:DragEvent)=> (e.target as Element).closest<HTMLElement>('[data-dir]')?.dataset.dir ?? rel
  const dragOver = (e:DragEvent)=>{
    const entry = workspaceDrag(e.dataTransfer)
    if (!entry && !e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    const dir = destination(e)
    e.dataTransfer.dropEffect = working ? 'none' : entry ? 'move' : 'copy'
    if (working || drop?.dir===dir) return
    setDrop({dir,copy:!entry})
  }
  const dropped = (e:DragEvent)=>{
    e.preventDefault()
    setDrop(undefined)
    if (working) return
    const dir = destination(e)
    const source = workspaceDrag(e.dataTransfer)
    if (source) void move(source.path,dir)
    else if (e.dataTransfer.files.length) void importFiles(dir,droppedPaths(e.dataTransfer))
  }

  useEffect(()=>{
    const timer = setTimeout(()=>setQuery(input.trim()),220)
    return ()=>clearTimeout(timer)
  },[input])
  useEffect(()=>{
    let active = true
    setBusy(true)
    async function load() {
      try {
        const result = await window.voidia.listWorkspace(rel,{recent,query})
        if (!active) return
        setListing(result)
        if(pendingBookmark.current?.path && result.ok) {
          const saved=pendingBookmark.current
          pendingBookmark.current=null
          const entry=result.entries.find(f=>f.relPath===saved.path && !f.isDir)
          if(!entry) setFeedback({message:'现场中的文件已移动或不可用',error:true})
        }
        setSelected(prev=>result?.entries?.some((file:FileEntry)=>file.relPath===prev) ? prev : '')
      } catch (error) {
        if (active) setListing({ok:false,error:String(error)} as Listing)
      } finally {
        if (active) setBusy(false)
      }
    }
    void load()
    return ()=>{active=false}
  },[rel,recent,query,revision,updates,focusRevision])

  useEffect(()=>{
    grid.current?.scrollTo(0,0)
    setHover(undefined)
    setMenu(null)
  },[rel,recent,query,sort,list])

  const closeMenu = (restoreFocus = false) => {
    const path = menu?.entry.relPath
    setMenu(null)
    if (restoreFocus && path) {
      requestAnimationFrame(() => {
        grid.current?.querySelector<HTMLButtonElement>('[data-path="' + CSS.escape(path) + '"]')?.focus()
      })
    }
  }

  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return
    const el = menuRef.current
    const rect = el.getBoundingClientRect()
    const left = Math.max(8, Math.min(menu.x, window.innerWidth - rect.width - 8))
    const top = Math.max(8, Math.min(menu.y, window.innerHeight - rect.height - 8))
    el.style.left = left + 'px'
    el.style.top = top + 'px'
    el.querySelector<HTMLButtonElement>('[role=menuitem]:not(:disabled)')?.focus({ preventScroll: true })
  }, [menu])

  useEffect(() => {
    if (!menu) return
    const onPointer = (e: Event) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenu(null)
    }
    const dismiss = () => setMenu(null)
    document.addEventListener('pointerdown', onPointer, true)
    window.addEventListener('resize', dismiss)
    window.addEventListener('blur', dismiss)
    window.addEventListener('scroll', dismiss, true)
    return () => {
      document.removeEventListener('pointerdown', onPointer, true)
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('blur', dismiss)
      window.removeEventListener('scroll', dismiss, true)
    }
  }, [menu])

  const openExternal = async (relPath: string, mode: 'open' | 'reveal') => {
    try {
      const result = await window.voidia.openWorkspacePath(relPath, mode)
      if (!result?.ok) throw Error(result?.error || (mode === 'open' ? '无法打开文件' : '无法定位文件'))
    } catch (err) {
      fail(err instanceof Error ? err : Error(String(err)))
    }
  }

  const copyRelPath = async (relPath: string) => {
    try {
      await navigator.clipboard.writeText(relPath)
      setFeedback({ message: '已复制路径 · ' + relPath })
    } catch {
      fail(Error('复制路径失败'))
    }
  }

  const onMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      closeMenu(true)
      return
    }
    const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role=menuitem]:not(:disabled)'))
    if (!items.length) return
    const i = items.indexOf(document.activeElement as HTMLButtonElement)
    if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus() }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i <= 0 ? items.length : i) - 1].focus() }
    else if (e.key === 'Home') { e.preventDefault(); items[0].focus() }
    else if (e.key === 'End') { e.preventDefault(); items[items.length - 1].focus() }
  }

  const entries = useMemo(()=>{
    if (!listing?.ok) return []
    if (sort==='mtime') return listing.entries
    return [...listing.entries].sort((a,b)=> Number(b.isDir)-Number(a.isDir)
      || (sort==='size' ? b.size-a.size : 0) || names.compare(a.name,b.name))
  },[listing,sort])
  const files = useMemo(()=>entries.filter(e=>!e.isDir),[entries])
  const selectedIndex = selected ? files.findIndex(e=>e.relPath===selected) : -1
  const visited=(pos:Location)=>{
    if(!tabs)return
    setMarks(list=>list.some(v=>v.path===pos.path)?list.map(v=>v.path===pos.path?pos:v):[...list,pos])
  }
  useLayoutEffect(()=>{
    if(tabs && selected && cursor?.current?.path===selected && !marks.some(v=>v.path===selected))
      visited(cursor.current)
  },[tabs])
  const openTab=(pos:Location)=>{
    if(pos.path===selected)return
    const reload=pos.dir!==rel || recent || !!query
    if(!reload && !files.some(f=>f.relPath===pos.path)){
      setSelected('')
      setFeedback({message:'标签中的文件已移动或不可用',error:true})
      return
    }
    pendingBookmark.current=reload?pos:null
    navigate(pos.dir)
    setSelected(pos.path)
  }
  const currentMark=marks.find(v=>v.path===selected) ?? (bookmark?.path===selected?bookmark:undefined)
  const crumbs = listing?.breadcrumbs ?? [{name:'工作区',relPath:''}]
  const subdir = !!rel
  const showPath = recent || !!query
  const navigate = (path:string) => {
    setHover(undefined)
    setRel(path)
    setInput('')
    setQuery('')
    setRecent(false)
    setSelected('')
  }
  const changeView = (asList:boolean) => {
    setList(asList)
    localStorage.setItem(viewKey,asList ? 'list' : 'grid')
  }
  const closePreview = () => {
    setSelected('')
    requestAnimationFrame(()=>{
      if (document.activeElement!==document.body) return
      grid.current?.querySelector<HTMLButtonElement>('[data-path="'+CSS.escape(selected)+'"]')?.focus()
    })
  }
  const path = <nav className="desk-path" aria-label="文件路径">
    {subdir && <button className="icon-btn" aria-label="返回上一级" data-dir={listing?.parentRelPath ?? ""} title="返回上一级" onClick={()=>navigate(listing?.parentRelPath ?? '')}><Icon name="up" size={15}/></button>}
    {crumbs.map((crumb,i)=><span key={crumb.relPath}>
      <Icon name={i===0?'projects':'right'} size={i===0?16:13}/>
      <button data-dir={crumb.relPath} className={drop?.dir===crumb.relPath?'drag-target':''} title={crumb.relPath || crumb.name} onClick={()=>navigate(crumb.relPath)}>{crumb.name}</button>
    </span>)}
  </nav>

  return <>
    <div className="page-title">
      <h1>文件</h1>
      {openFileRequest?.fromCanvas && onReturnToCanvas && (
        <button type="button" className="btn" data-testid="files-return-canvas" onClick={onReturnToCanvas}>
          ← 返回中景画布
        </button>
      )}
      {selectedIndex===-1 && <div className="desk-actions">
        <button title="新建文件夹" aria-label="新建文件夹" disabled={working} onClick={()=>setRequest({op:'mkdir',dir:rel})}>
          <Icon name="folderPlus" size={17}/><span>新建文件夹</span>
        </button>
        <button title="新建文本文件" aria-label="新建文件" disabled={working} onClick={()=>setRequest({op:'create',dir:rel})}>
          <Icon name="plus" size={17}/><span>新建文件</span>
        </button>
        <button title="导入文件到当前文件夹" aria-label="导入文件" disabled={working} onClick={()=>importFiles(rel)}>
          <Icon name="upload" size={16}/><span>导入</span>
        </button>
      </div>}
      <div className="spacer"/>
      <form className="search" onSubmit={e=>{e.preventDefault();setQuery(input.trim());setSelected('')}}>
        <Icon name="search" size={16}/>
        <input ref={search} type="search" aria-label="检索工作区文件名" placeholder="搜索文件或文件夹" value={input}
          onChange={e=>{setInput(e.target.value);setSelected('')}}/>
        {input && <button type="button" aria-label="清除搜索" onClick={()=>{setInput('');setQuery('');search.current?.focus()}}><Icon name="close" size={15}/></button>}
      </form>
    </div>
    <div className="desk-tools">
      <div className="desk-tabs">
        {(['桌面','最近修改'] as const).map((label,i)=><button key={label} aria-label={label}
          aria-pressed={recent===!!i} onClick={()=>{setRecent(!!i);setSort('mtime');setSelected('')}}>
          <Icon name={i?'clock':'devices'} size={16}/>{label}
        </button>)}
      </div>
      <div className="spacer"/>
      <label className="desk-sort" title="排序方式">
        <Icon name="sort" size={17}/>
        <select aria-label="排序方式" value={sort} onChange={e=>setSort(e.target.value)}>
          <option value="mtime">修改时间</option><option value="name">名称</option><option value="size">大小</option>
        </select>
        <Icon name="down" size={13}/>
      </label>
      <div className="segments">
        <button aria-label="图标视图" title="图标视图" aria-pressed={!list} onClick={()=>changeView(false)}><Icon name="grid" size={16}/></button>
        <button aria-label="列表视图" title="列表视图" aria-pressed={list} onClick={()=>changeView(true)}><Icon name="list" size={16}/></button>
      </div>
    </div>

    {tabs && marks.length>0 && <div className="file-tabs" role="group" aria-label="打开的文件">
      {marks.map(mark=><div key={mark.path} data-active={selected===mark.path}>
        <button data-file-tab={mark.path} title={mark.path} className="truncate" aria-pressed={selected===mark.path}
          onClick={()=>openTab(mark)}>{mark.path.split('/').pop()}</button>
        <button aria-label={'关闭标签 '+mark.path} onClick={()=>{
          setMarks(list=>list.filter(f=>f.path!==mark.path))
          if(selected===mark.path)closePreview()
        }}><Icon name="close" size={13}/></button>
      </div>)}
      <button aria-label="浏览其他文件" title="浏览其他文件" onClick={()=>closePreview()}><Icon name="plus" size={15}/></button>
    </div>}
    <section className={'desk'+(list?' is-list':'')} aria-label="工作区文件">
      <div className={'desk-body'+(drop?' dropping':'')} inert={selectedIndex!==-1}
        onDragOver={dragOver} onDrop={dropped}
        onDragLeave={e=>{if (!e.currentTarget.contains(e.relatedTarget as Node)) setDrop(undefined)}}>
        {drop && <div className="desk-drop">{drop.copy?'复制到':'移动到'} · {drop.dir || '工作区根目录'}</div>}
        {subdir && path}
        {listing && !listing.ok ? <div className="desk-empty" role="alert">
          {listing.error || '读取目录失败'}<button className="btn" onClick={()=>navigate('')}>返回工作区</button>
        </div> : !entries.length ? <div className="desk-empty">
          <Icon name={query?'search':'projects'} size={34}/>
          {busy ? '正在读取工作区…' : query ? '没有找到匹配的文件' : recent ? '这里还没有文件' : '此文件夹为空'}
        </div> : <div className="desk-items" ref={grid} onKeyDown={moveFocus} aria-busy={busy}
            onMouseLeave={()=>setHover(undefined)} onBlur={()=>setHover(undefined)}>
          {entries.map(entry=>{
            const parent = entry.relPath.slice(0,-entry.name.length).replace(/\/$/,'') || crumbs[0].name
            return <button className={'desk-item'+(entry.isDir && drop?.dir===entry.relPath?' drag-target':'')} key={entry.relPath}
              data-path={entry.relPath} data-dir={entry.isDir?entry.relPath:undefined}
              draggable={!working && (!entry.isDir || entry.relPath.includes('/'))}
              onDragStart={e=>startDrag(e.dataTransfer,listing.workspaceRoot,entry.relPath,entry.isDir)}
              onDragEnd={()=>{endDrag();setDrop(undefined)}}
              onKeyDown={e=>{if (e.key==='F2') {e.preventDefault();rename(entry)}}}
              onContextMenu={e=>{e.preventDefault();setMenu({entry,x:e.clientX,y:e.clientY})}}
              title={[entry.relPath, entry.isDir?'文件夹':fmtBytes(entry.size),new Date(entry.mtimeMs).toLocaleString('zh-CN'),entry.isDir&&!entry.relPath.includes('/')?'右键打开菜单 · 拖入文件到此目录':'右键打开菜单 · F2 重命名'].join('\n')}
              aria-label={entry.name+(entry.isDir?' 文件夹':'')}
              onMouseEnter={()=>setHover(entry)} onMouseLeave={()=>setHover(undefined)} onFocus={()=>setHover(entry)}
              onClick={()=>entry.isDir ? navigate(entry.relPath) : setSelected(entry.relPath)}>
              <FileIcon entry={entry}/>
              <span className="desk-caption">
                <span>{entry.name}</span>
                {showPath && <small>{parent}</small>}
              </span>
              {list && <><small>{entry.isDir?'':fmtBytes(entry.size)}</small><time>{fmtWhen(entry.mtimeMs)}</time></>}
            </button>
          })}
        </div>}
        <div className="desk-status">
          {!subdir && path}
          <span className="desk-detail">{hover ? [hover.name,hover.isDir?'':fmtBytes(hover.size),fmtWhen(hover.mtimeMs)].filter(Boolean).join(' · ') : working ? '处理中…' : query || recent ? '' : '拖入文件导入 · 拖到文件夹移动'}</span>
          <span role="status">{busy ? '读取中…' : listing?.ok && (entries.length+' 项'+(listing.truncated?' · 部分结果':''))}</span>
        </div>
      </div>
      {feedback && selectedIndex<0 && <div className="desk-feedback" role={feedback.error?'alert':'status'}>
        <span title={feedback.message}>{feedback.message}</span>
        {feedback.undo && <button className="link" disabled={working} onClick={feedback.undo}>撤销</button>}
        <button className="icon-btn" title="关闭提示" onClick={()=>setFeedback(undefined)}><Icon name="close" size={14}/></button>
      </div>}
      {selectedIndex>=0 && <FilePreview files={files} index={selectedIndex} select={setSelected} close={closePreview}
        cursor={cursor} bookmark={currentMark} record={visited}
        revision={updates} edit={setDraft} rename={()=>rename(files[selectedIndex])} onPinToCanvas={onPinToCanvas}/>}
    </section>
    {menu && <div ref={menuRef} className="file-context-menu" role="menu" aria-label={menu.entry.name + ' 操作菜单'}
      style={{ left: menu.x, top: menu.y }} onKeyDown={onMenuKeyDown}>
      {menu.entry.isDir ? (
        <button type="button" role="menuitem" onClick={() => { const p = menu.entry.relPath; closeMenu(); navigate(p) }}>
          <Icon name="projects" size={15}/><span>打开文件夹</span>
        </button>
      ) : (
        <>
          <button type="button" role="menuitem" onClick={() => { const p = menu.entry.relPath; closeMenu(); setSelected(p) }}>
            <Icon name="files" size={15}/><span>预览文件</span>
          </button>
          {capture && (
            <button type="button" role="menuitem" onClick={() => {
              const entry = menu.entry
              closeMenu()
              capture({ kind: 'file', title: entry.name, path: entry.relPath, text: '' })
            }}>
              <Icon name="tray" size={15}/><span>暂存到思考区</span>
            </button>
          )}
          {onAttachFile && (
            <button type="button" role="menuitem" onClick={() => {
              const p = menu.entry.relPath
              closeMenu()
              void onAttachFile(p)
            }}>
              <Icon name="attach" size={15}/><span>加入对话附件</span>
            </button>
          )}
          {onPinToCanvas && canPinToCanvas && (
            <button type="button" role="menuitem" onClick={() => {
              const entry = menu.entry
              closeMenu()
              void Promise.resolve(onPinToCanvas({ relPath: entry.relPath, title: entry.name, excerpt: '' }))
                .catch((err) => fail(err instanceof Error ? err : Error(String(err))))
            }}>
              <Icon name="nodes" size={15}/><span>钉上画布</span>
            </button>
          )}
        </>
      )}
      <hr/>
      <button type="button" role="menuitem"
        disabled={menu.entry.isDir && !menu.entry.relPath.includes('/')}
        title={menu.entry.isDir && !menu.entry.relPath.includes('/') ? '一级项目文件夹不能改名' : '重命名 · F2'}
        onClick={() => { const entry = menu.entry; closeMenu(); rename(entry) }}>
        <Icon name="edit" size={15}/><span>重命名</span><kbd>F2</kbd>
      </button>
      <button type="button" role="menuitem" onClick={() => { const p = menu.entry.relPath; closeMenu(); void copyRelPath(p) }}>
        <Icon name="copy" size={15}/><span>复制路径</span>
      </button>
      {!menu.entry.isDir && (
        <button type="button" role="menuitem" onClick={() => { const p = menu.entry.relPath; closeMenu(); void openExternal(p, 'open') }}>
          <Icon name="external" size={15}/><span>系统打开</span>
        </button>
      )}
      <button type="button" role="menuitem" onClick={() => { const p = menu.entry.relPath; closeMenu(); void openExternal(p, 'reveal') }}>
        <Icon name="projects" size={15}/><span>在资源管理器中定位</span>
      </button>
    </div>}
    {request && <NameDialog request={request} close={()=>setRequest(undefined)} done={changedName}/>}
    {draft && <FileEditor draft={draft} close={()=>{setDraft(undefined);reload()}} saved={path=>{
      setDraft(undefined)
      if (path!==draft.path) navigate(path.split('/').slice(0,-1).join('/'))
      setSelected(path)
      reload()
    }}/>}
  </>
}
