import { useContext, useEffect, useRef, useState, type FormEvent } from 'react'
import {AtlasContext} from '../lib/atlasContext'
import { clearTrashKeys, moveProject, moveSession, projectShelves, saveProject, sessionShelf, trashItems, type SessionRow } from '../lib/projects'
import { sessionName, when } from '../lib/workspace'
import { ConfirmDialog } from './ConfirmDialog'
import { Icon } from './Icon'

function GitSummary({ name }: {name:string}) {
  const [state,set] = useState<any>()
  const [busy,setBusy] = useState(false)
  const [askInit,setAskInit] = useState(false)
  useEffect(()=>{
    let active = true
    window.voidia.projectGit(name).then(r=>{ if(active) set(r) }).catch(e=>{ if(active) set({error:e.message}) })
    return ()=>{active=false}
  },[name])
  async function init() {
    setAskInit(false)
    setBusy(true)
    try { await window.voidia.initProjectGit(name); set(await window.voidia.projectGit(name)) }
    catch (e) { set({error:e.message}) }
    finally { setBusy(false) }
  }
  if (!state || state.error) return <p className="muted">{state?.error || '正在读取 Git…'}</p>
  if (!state.repo) return <>
    <button className="link" disabled={busy} onClick={()=>setAskInit(true)}>初始化 Git 仓库</button>
    {askInit && <ConfirmDialog
      title="初始化本地 Git 仓库"
      message={`为「${name}」创建本地 Git 仓库？`}
      detail="将使用 main 分支，不会自动暂存或提交文件。"
      confirmLabel="确认初始化"
      busy={busy}
      onConfirm={()=>void init()}
      onCancel={()=>setAskInit(false)}
    />}
  </>
  return <details className="git">
    <summary>Git · {state.branch} · {state.changes.length} 项变更</summary>
    <pre>{state.changes.join('\n') || '工作区干净'}</pre>
    <h3>最近提交</h3><pre>{state.commits.join('\n') || '尚无提交'}</pre>
  </details>
}

export function SessionHistory({ session, close, disabled, switchSession }: {session:SessionRow;close:()=>void;disabled:boolean;switchSession:(id:string)=>Promise<void>}) {
  const switching = useRef(false)
  const [switchError,setSwitchError] = useState('')
  const [result,set] = useState<any>()
  const modal = useRef<HTMLDialogElement>(null)
  useEffect(()=>{
    const dialog = modal.current
    dialog.showModal()
    const id = crypto.randomUUID()
    const off = window.voidia.onPush(p=>{if(p.type==='query.result' && p.id===id) set(p)})
    window.voidia.query(id,'transcript',{sessionId:session.sessionId,limit:200})
    return ()=>{off(); dialog.close()}
  },[session.sessionId])
  return <dialog ref={modal} onCancel={close} aria-label="会话记录">
    <header><h2 className="truncate">{sessionName(session)}</h2><button className="icon-btn" onClick={close} aria-label="关闭"><Icon name="close"/></button></header>
    <div className="history">
      <p className="muted">{session.sessionId} · 最多显示最近 200 条</p>
      {!result ? '正在读取…' : result.error?.message || (!result.data?.turns?.length ? '暂无消息。' :
        result.data.turns.map((t,i)=><section key={i}><b>{t.role==='user'?'博士':'助手'}</b><p>{t.text}</p></section>))}
    </div>
    {switchError && <p className="danger" role="alert">{switchError}</p>}
    <footer>{(session.live || session.resumable) ? <button className="btn primary" disabled={disabled} onClick={async ()=>{
      if (disabled || switching.current) return
      switching.current = true
      setSwitchError('')
      try { await switchSession(session.sessionId); close() }
      catch (e) { setSwitchError(e instanceof Error ? e.message : '切换会话失败') }
      finally { switching.current = false }
    }}>切换会话</button> : <span className="muted">历史记录仅供查看</span>}</footer>
  </dialog>
}

interface Props {
  openProject:(name:string)=>void
  openTasks:()=>void
  sessions:SessionRow[]; synthetic:SessionRow[]; current:string; previewSession:(id:string)=>void; focusSearch:boolean; canCreate:boolean; error?:string; loading:boolean; disabled:boolean; revision:number
  catalog?: ProjectCatalog; onChange:()=>void
  newSession:()=>Promise<string>; switchSession:(id:string)=>Promise<void>; notify:(message:string)=>void; refresh:()=>void; openFiles:(name:string)=>void
}
const tabs = {active:'全部项目',archive:'已归档',trash:'回收站'}
type Shelf = keyof typeof tabs

export type ProjectCatalog = {root:string;names:string[];error?:string}

export function ProjectsPanel({ sessions,synthetic,current,previewSession,focusSearch,canCreate,error,loading,disabled,revision,newSession,switchSession,notify,refresh,openFiles,openTasks,openProject,catalog,onChange }:Props) {
  const atlas=useContext(AtlasContext)
  const [tab,change] = useState<Shelf>('active')
  const [filter,search] = useState('')
  const [opened,toggle] = useState<Record<string,boolean>>({})
  const [plan,preview] = useState<any>()
  const [confirmation,confirmText] = useState('')
  const [projectName,setProjectName] = useState('')
  const [projectError,setProjectError] = useState('')
  const [trashTarget,setTrashTarget] = useState<{name:string;id?:string} | null>(null)
  const createDialog = useRef<HTMLDialogElement>(null)
  const [busy,wait] = useState(false)
  if (error || catalog?.error) return <div className="empty">{error || catalog.error}</div>
  if (!catalog || loading) return <div className="empty">正在读取项目…</div>
  const {root,names} = catalog
  const shelves = projectShelves(localStorage,root,names,sessions)
  const trash = trashItems(localStorage,root)
  const blocked = busy || disabled
  const q = filter.toLowerCase().trim()
  function update(fn:()=>void) {
    try { fn(); preview(null); onChange() } catch(e) { notify(e.message) }
  }
  function move(name:string,target:Shelf,id?:string) {
    if (target==='trash') {
      setTrashTarget({name,id})
      return
    }
    update(()=>id ? moveSession(localStorage,root,id,target) : moveProject(localStorage,root,name,target))
  }
  function confirmTrash() {
    if (!trashTarget) return
    const {name,id} = trashTarget
    setTrashTarget(null)
    update(()=>id ? moveSession(localStorage,root,id,'trash') : moveProject(localStorage,root,name,'trash'))
  }
  async function run(action:()=>Promise<void>) {
    if (busy) return
    wait(true)
    try { await action() } catch(e) {notify(e.message);preview(null)} finally {wait(false)}
  }
  function openCreateProject() {
    setProjectName('')
    setProjectError('')
    createDialog.current?.showModal()
  }
  async function submitProject(e:FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy) return
    wait(true)
    setProjectError('')
    try {
      const name = projectName.trim()
      const result = await window.voidia.createProject(name)
      if (!result.ok) throw Error(result.error || '创建项目失败')
      toggle(prev=>({...prev,[result.name || name]:true}))
      createDialog.current?.close()
      setProjectName('')
      onChange()
    } catch(e) {
      setProjectError(e instanceof Error ? e.message : '创建项目失败')
    } finally {
      wait(false)
    }
  }
  function create(name:string) {
    void run(async()=>{
      const id = await newSession()
      if (id) { saveProject(localStorage,root,id,name); toggle(prev=>({...prev,[name]:true}));refresh() }
    })
  }
  function prepare() {
    void run(async()=>{
      if (trash.ids.includes(current)) throw Error('请先切换到回收站以外的会话。')
      const result = await window.voidia.previewTrash({root,...trash})
      if (!result.token) throw Error(result.error || '回收站预览失败')
      preview({...result,items:trash,root})
      confirmText('')
    })
  }
  function purge() {
    void run(async()=>{
      if (confirmation!=='永久删除' || plan.root!==root || JSON.stringify(plan.items)!==JSON.stringify(trashItems(localStorage,root)) || plan.items.ids.includes(current)) throw Error('清单已变化，请重新预览。')
      if (await window.voidia.commitTrash(plan.token)) {
        clearTrashKeys(localStorage,root,plan.items)
        refresh()
      }
      preview(null)
    })
  }
  const groups = shelves[tab].map(g=>({...g,hasCurrent:g.sessions.some(s=>s.sessionId===current),sessions:g.sessions.filter(s=>
    g.name.toLowerCase().includes(q) || (sessionName(s)+' '+s.sessionId).toLowerCase().includes(q))
  })).filter(g=>g.sessions.length || (g.name && g.name.toLowerCase().includes(q)))
    .sort((a,b)=>Number(b.hasCurrent)-Number(a.hasCurrent))
  return <div className="stack project-list">
    <div className="toolbar">
      <div className="segments">{Object.entries(tabs).map(([id,label])=>
        <button key={id} aria-pressed={tab===id} onClick={()=>{change(id as Shelf);preview(null);search('')}}>{label}</button>)}</div>
      {tab==='active' && <div className="toolbar-actions">
        {atlas && <button className="btn" disabled={busy} onClick={()=>atlas({tab:'map'})}><Icon name="nodes" size={16}/>知识网络</button>}
        <button className="btn" aria-label="打开任务账本" title="任务账本 · Ctrl+T" onClick={openTasks}><Icon name="tasks" size={16}/>任务账本</button>
        <button className="btn" disabled={busy} onClick={openCreateProject}><Icon name="plus" size={16}/>新建项目</button>
        <button className="btn primary" disabled={busy || !canCreate} onClick={()=>create('')}><Icon name="plus" size={16}/>新建会话</button>
      </div>}
    </div>
    <div className="search"><Icon name="search" size={16}/><input type="search" autoFocus={focusSearch} value={filter} onChange={e=>search(e.target.value)} placeholder="搜索项目或会话" aria-label="搜索项目或会话"/></div>
    <div className="project-path muted">
      <Icon name="projects" size={15}/><span className="truncate" title={root}>{root}</span>
      <span>本机归类不改变工作目录</span>
    </div>
    {tab==='trash' && !!(trash.ids.length+trash.names.length) && <section className="danger-box stack">
      <p>清空将永久删除 {trash.names.length} 个项目的本机文件、未提交改动、Git 历史，以及 {trash.ids.length} 个会话和关联记忆，含项目内单独归档的会话。</p>
      {!plan ? <button className="btn danger" disabled={blocked} onClick={prepare}>预览清空范围</button> : <>
        <pre>{[...plan.items.names.map(n=>root+'\\'+n),...plan.items.ids].join('\n')}</pre>
        <span>{plan.bytes.toLocaleString()} 字节 · {plan.turns} 条消息 · {plan.facts} 条事实</span>
        {!!plan.missing.length && <p>目录已不存在　{plan.missing.join('、')}</p>}
        <input value={confirmation} onChange={e=>confirmText(e.target.value)} placeholder="输入“永久删除”以继续"/>
        <div className="toolbar"><button className="btn" disabled={busy} onClick={()=>preview(null)}>取消</button>
          <button className="btn danger" disabled={blocked || confirmation!=='永久删除'} onClick={purge}>清空回收站</button></div>
      </>}
    </section>}
    {!groups.length && <div className="empty"><Icon name="projects" size={26}/>{q?'没有匹配项':'暂无项目或会话'}</div>}
    {groups.map(({name,sessions:rows,state,hasCurrent})=>{
      const expanded = !!q || (Object.hasOwn(opened,name) ? opened[name] : !name || hasCurrent || tab!=='active')
      const mayMove = !!name && state===tab
      return <section className="project" key={name}>
        <button className="project-heading" aria-expanded={expanded} disabled={!!q} onClick={()=>toggle(p=>({...p,[name]:!expanded}))}>
          <Icon name={expanded?'down':'right'} size={16}/><Icon name="projects"/>
          <b>{name || '未归类'}</b><span className="muted">{rows.length}</span>
        </button>
        {expanded && <>
          {mayMove && <div className="project-tools">
            {tab==='active' && <><button className="link" data-project-home={name} onClick={()=>openProject(name)}><Icon name="nodes" size={15}/>项目全景</button>
              <button disabled={busy || !canCreate} onClick={()=>create(name)}>新建会话</button>
              <button onClick={()=>openFiles(name)}>浏览文件</button><GitSummary name={name} key={revision}/></>}
            <div className="spacer"/>
            <button disabled={blocked || (hasCurrent && tab==='active')} onClick={()=>move(name,tab==='active'?'archive':'active')}>{tab==='active'?'归档项目':'恢复项目'}</button>
            {tab!=='trash' && <button disabled={blocked || hasCurrent} onClick={()=>move(name,'trash')}>删除项目</button>}
          </div>}
          {rows.map(s=>{
            const id = s.sessionId
            const currentRow = id===current
            const own = sessionShelf(localStorage,root,id)
            return <div className="project-row" key={id}>
              <button className="row-title" title={'查看记录 · '+sessionName(s)} aria-current={currentRow || undefined} onClick={()=>previewSession(id)}>
                <span className="truncate">{sessionName(s)}</span>
                <small>{currentRow?'当前会话':(s.live || s.resumable) && tab==='active'?'可继续':'历史记录'}　{s.turnCount!=null ? s.turnCount+' 轮　':''}{when(s.lastModifiedMs)}</small>
              </button>
              {(s.live || s.resumable) && !currentRow && tab==='active' && <button className="resume-session" aria-label="继续此会话"
                disabled={blocked} title={'切换到 '+sessionName(s)} onClick={()=>void run(()=>switchSession(id))}>
                继续<Icon name="arrow" size={14}/>
              </button>}
              {tab==='active' && <select disabled={busy} aria-label="会话归类" value={name} onChange={e=>update(()=>saveProject(localStorage,root,id,e.target.value))}>
                {shelves.active.filter(g=>g.state==='active').map(g=><option key={g.name} value={g.name}>{g.name||'未归类'}</option>)}
              </select>}
              {!currentRow && <select aria-label="会话操作" value="" disabled={blocked} onChange={e=>move(name,e.target.value as Shelf,id)}>
                <option disabled value="">操作</option>
                {own==='active' && tab==='active' && <option value="archive">归档</option>}
                {own!=='active' && <option value="active">恢复到项目</option>}
                {tab!=='trash' && <option value="trash">删除</option>}
              </select>}
            </div>
          })}
        </>}
      </section>
    })}
    {tab==='active' && !!synthetic.length && !q && <details className="box">
      <summary>子会话 · {synthetic.length}</summary>
      {synthetic.map(s=><div className="project-row" key={s.sessionId}>
        <span className="truncate">{s.title || s.sessionId}</span>
        <small>{s.live?'活跃':'历史'}　{s.turnCount ?? '—'} 轮</small><time>{when(s.lastModifiedMs)}</time>
      </div>)}
    </details>}
    <dialog ref={createDialog} className="project-create-dialog" aria-label="新建项目"
      onCancel={e=>{e.preventDefault();if(!busy)createDialog.current?.close()}}>
      <form onSubmit={submitProject}>
        <header><h2>新建项目</h2><button type="button" className="icon-btn" aria-label="关闭" disabled={busy} onClick={()=>createDialog.current?.close()}><Icon name="close"/></button></header>
        <p className="muted">将在工作区下创建一个新的项目文件夹。</p>
        <label>项目名称
          <input autoFocus value={projectName} onChange={e=>setProjectName(e.target.value)} required maxLength={80} placeholder="输入项目名称" />
        </label>
        {projectError && <p className="danger" role="alert">{projectError}</p>}
        <footer>
          <button type="button" className="btn" disabled={busy} onClick={()=>createDialog.current?.close()}>取消</button>
          <button type="submit" className="btn primary" disabled={busy}>{busy?'正在创建…':'创建项目'}</button>
        </footer>
      </form>
    </dialog>
    {trashTarget && <ConfirmDialog
      title="移入本机回收站"
      message={trashTarget.id ? '将该会话移入本机回收站？' : `将项目「${trashTarget.name}」移入本机回收站？`}
      detail="可以随时从回收站恢复，暂时保留本机文件和服务端记录。"
      confirmLabel="移入回收站"
      danger
      busy={blocked}
      onConfirm={confirmTrash}
      onCancel={()=>setTrashTarget(null)}
    />}
  </div>
}
