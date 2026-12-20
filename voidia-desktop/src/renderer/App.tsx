import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { EvolutionPanel } from './components/EvolutionPanel'
import { CommsPanel, type CommsDraft } from './components/CommsPanel'
import { DevicesPanel } from './components/DevicesPanel'
import { ExplorePanel } from './components/ExplorePanel'
import { FilesPanel } from './components/FilesPanel'
import { Icon, Mark } from './components/Icon'
import { MemoryPanel } from './components/MemoryPanel'
import { Overview } from './components/Overview'
import { QuickJump } from './components/QuickJump'
import { ProjectsPanel, SessionHistory, type ProjectCatalog } from './components/ProjectsPanel'
import { SentinelPanel } from './components/SentinelPanel'
import { WhiteboardPanel } from './components/WhiteboardPanel'
import { activeWorkspace } from './lib/projects'
import { useComms } from './lib/useComms'
import { pages, resolvePageRoute, useWorkspace, type MemorySubTab, type Page, type SentinelSubTab } from './lib/workspace'
import type { ProactiveFeatureFlags } from './components/ProactivePanel'

const STAGE4_FLAGS_KEY = 'voidia.stage4.flags.v1'
function loadStage4Flags(): ProactiveFeatureFlags {
  try {
    const raw = localStorage.getItem(STAGE4_FLAGS_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ProactiveFeatureFlags>
      return {
        showPriestessNotes: parsed.showPriestessNotes !== false,
        enableMacroStarMap: parsed.enableMacroStarMap !== false,
      }
    }
  } catch { /* ignore */ }
  return { showPriestessNotes: true, enableMacroStarMap: true }
}

const widthKey = 'voidia.grid.commsWidth'
const groups = [...new Set(Object.values(pages).map(p=>p[1]))]
const pageKeys = Object.keys(pages) as Page[]
const numbered = pageKeys.filter(key=>key!=='whiteboard')
type Layout = 'split' | 'wide' | 'closed'

function useRail() {
  const [query] = useState(()=>matchMedia('(max-width: 1020px)'))
  const [narrow,setNarrow] = useState(query.matches)
  useEffect(()=>{
    const sync = ()=>setNarrow(query.matches)
    query.addEventListener('change',sync)
    return ()=>query.removeEventListener('change',sync)
  },[query])
  // Expanding the icon rail on a small display shouldn't collapse it on a large display.
  const [preferences,setPreferences] = useState(()=>({
    narrow:localStorage.getItem('voidia.rail.narrow')!=='expanded',
    desktop:localStorage.getItem('voidia.rail.desktop')==='compact',
  }))
  const key = narrow?'narrow':'desktop'
  const compact = preferences[key]
  return {compact,toggle:()=>{
    setPreferences(prev=>({...prev,[key]:!compact}))
    localStorage.setItem('voidia.rail.'+key,compact?'expanded':'compact')
  }}
}

export function App() {
  const [page, setPage] = useState<Page>('overview')
  const [memoryTab, setMemoryTab] = useState<MemorySubTab>('memory')
  const [sentinelTab, setSentinelTab] = useState<SentinelSubTab>('health')
  const [fileFocusRequest, setFileFocusRequest] = useState<{ relPath: string; startLine?: number; endLine?: number; fromCanvas?: boolean; token: number } | null>(null)
  const [microFromCanvas, setMicroFromCanvas] = useState(false)
  const [tierRequest, setTierRequest] = useState<{tier:'meso'|'macro'}>()
  const [jumpOpen,setJumpOpen] = useState(false)
  const [featureFlags, setFeatureFlags] = useState<ProactiveFeatureFlags>(loadStage4Flags)
  const toggleFeatureFlag = useCallback((key: keyof ProactiveFeatureFlags, next: boolean) => {
    setFeatureFlags((prev) => {
      const updated = { ...prev, [key]: next }
      try { localStorage.setItem(STAGE4_FLAGS_KEY, JSON.stringify(updated)) } catch { /* ignore */ }
      return updated
    })
  }, [])
  const [focusRequest,focusChat] = useState<{sessionId:string; showProgress?:boolean}>()
  const [searchSessions,setSearchSessions] = useState(false)
  const [mode, setMode] = useState<Layout>('split')
  const {compact,toggle:toggleRail} = useRail()
  const [historyId, previewSession] = useState('')
  const [directory, openDirectory] = useState('')
  const [width, setWidth] = useState(()=>Number(localStorage.getItem(widthKey)) || 0)
  const shell = useRef<HTMLDivElement>(null)
  const chat = useRef<HTMLDivElement>(null)
  const main = useRef<HTMLElement>(null)
  const navigate = useCallback((next: string) => {
    if (document.querySelector('.file-editor[open]')) return
    const route = resolvePageRoute(String(next))
    if (!route) return
    setPage(route.page)
    if (route.memoryTab) setMemoryTab(route.memoryTab)
    if (route.sentinelTab) setSentinelTab(route.sentinelTab)
    if (route.page !== 'files') setFileFocusRequest(null)
    if (route.page==='whiteboard') main.current?.querySelector<HTMLElement>('.wb-stage')?.focus({preventScroll:true})
    setMode(m=>m === 'wide' ? 'split' : m)
    previewSession('')
    setSearchSessions(false)
    openDirectory('')
    main.current?.scrollTo(0,0)
  },[])
  const ws = useWorkspace(page,navigate)
  const { data,link,message,view,sessionId,phase,changing,notify } = ws
  const online = link === 'up'
  const comms = useComms(sessionId)
  const [drafts, setDrafts] = useState<Record<string, CommsDraft>>({})
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [pinnedNodeToast, setPinnedNodeToast] = useState<{ nodeId: string; title: string } | null>(null)
  const [boardSubMode, setBoardSubMode] = useState<'synapse' | 'freeboard'>('freeboard')
  const [serverCaps, setServerCaps] = useState<string[]>([])
  const canvasLayoutSupported = online && serverCaps.includes('canvas-layout')
  useEffect(() => {
    if (!online || !window.voidia?.serverCapabilities) {
      setServerCaps([])
      return
    }
    let alive = true
    window.voidia.serverCapabilities().then((caps) => {
      if (alive && Array.isArray(caps)) setServerCaps(caps)
    }).catch(() => { if (alive) setServerCaps([]) })
    return () => { alive = false }
  }, [online])
  const openCanvas = useCallback((tier:'meso'|'macro') => {
    setMicroFromCanvas(false)
    setTierRequest({tier})
    setBoardSubMode('synapse')
    navigate('whiteboard')
  }, [navigate])
  const openSynapse = useCallback(()=>openCanvas('meso'),[openCanvas])
  const openFreeboard = useCallback(()=>{
    setBoardSubMode('freeboard')
    navigate('whiteboard')
  },[navigate])
  const openStarMap = canvasLayoutSupported && featureFlags.enableMacroStarMap ? ()=>openCanvas('macro') : undefined
  const jumpToLinear = useCallback((branchId: string) => {
    comms.setBranch(branchId)
    setMicroFromCanvas(true)
    setMode(m => m === 'closed' ? 'split' : m)
  }, [comms])
  const openArtifactMicro = useCallback((payload: { relPath: string; nodeId: string; startLine?: number; endLine?: number }) => {
    setSelectedNodeId(payload.nodeId)
    setMicroFromCanvas(true)
    setFileFocusRequest({
      relPath: payload.relPath,
      ...(payload.startLine !== undefined ? { startLine: payload.startLine } : {}),
      ...(payload.endLine !== undefined ? { endLine: payload.endLine } : {}),
      fromCanvas: true,
      token: Date.now(),
    })
    setPage('files')
    setMode(m => m === 'wide' ? 'split' : m)
  }, [])
  const [catalog,setCatalog] = useState<ProjectCatalog>()
  const pinFileToCanvas = useCallback(async (payload: { relPath: string; title: string; excerpt: string; startLine?: number; endLine?: number }) => {
    if (!canvasLayoutSupported || !window.voidia?.canvasLayoutPatch) {
      throw Error('当前服务端未启用 canvas-layout 能力，无法钉上画布')
    }
    const workspaceKey = catalog?.root || 'default'
    const nodeId = `art:${payload.relPath.replace(/[^a-zA-Z0-9._-]+/g, '-')}:${Date.now().toString(36)}`
    const res = await window.voidia.canvasLayoutPatch({
      workspaceKey,
      ops: [{
        op: 'node.upsert',
        node: {
          nodeId,
          sessionId: sessionId || null,
          branchId: comms.branchId || 'main',
          nodeKind: 'artifact',
          title: payload.title.slice(0, 120),
          bodyJson: JSON.stringify({
            artifactPath: payload.relPath,
            excerpt: payload.excerpt,
            ...(payload.startLine !== undefined ? { startLine: payload.startLine } : {}),
            ...(payload.endLine !== undefined ? { endLine: payload.endLine } : {}),
          }),
        },
      }],
    })
    if (!res?.ok) throw Error(res?.error || '钉上画布失败')
    setSelectedNodeId(nodeId)
    setPinnedNodeToast({ nodeId, title: payload.title })
    notify(`已钉上画布：${payload.title}`)
  }, [canvasLayoutSupported, catalog?.root, sessionId, comms.branchId, notify])
  useEffect(() => {
    if (!pinnedNodeToast) return
    const timer = window.setTimeout(() => setPinnedNodeToast(null), 9000)
    return () => window.clearTimeout(timer)
  }, [pinnedNodeToast])
  const [projectRevision,setProjectRevision] = useState(0)
  const refreshProjects = useCallback(()=>setProjectRevision(n=>n+1),[])
  useEffect(()=>{
    if (!online) return
    let active = true
    window.voidia.projects().then(r=>{if(active) setCatalog(r)})
      .catch(e=>{if(active) setCatalog({root:'',names:[],error:e.message})})
    return ()=>{active=false}
  },[online,ws.revision,projectRevision])
  const busy = !online || changing || phase !== 'idle'
  const locked = busy || !sessionId
  const canCreate = !busy && (!!sessionId || !!data.sessions)
  const awaiting = phase==='awaiting-approval'
  const changeLayout = useCallback((next:Layout)=>{
    if (next==='closed' && awaiting) return
    setMode(next)
    if (next==='wide' || (mode==='closed' && next==='split')) focusChat({sessionId})
  },[mode,awaiting,sessionId])
  useEffect(()=>{
    const key = (e:KeyboardEvent) => {
      if (e.isComposing || e.repeat) return
      const dialog = document.querySelector('dialog:modal') ?? document.querySelector('dialog[open]')
      if (dialog && !(e.key==='F5' && dialog.classList.contains('file-look'))) return
      if (e.key==='F5') { e.preventDefault(); ws.reload(); return }
      if (!e.ctrlKey || e.altKey || e.metaKey) return
      if (!e.shiftKey && e.key.toLowerCase()==='k') {
        e.preventDefault()
        if (phase !== 'awaiting-approval') setJumpOpen(true)
        return
      }
      if (!e.shiftKey && e.key === '\\') { e.preventDefault(); changeLayout(mode==='wide'?'split':'wide'); return }
      if (e.key.toLowerCase() === 'm' && !e.shiftKey) {
        e.preventDefault()
        if (!canvasLayoutSupported) {
          openFreeboard()
        } else if (page === 'whiteboard' && boardSubMode === 'synapse') {
          setMode('split')
          setPage('overview')
        } else {
          openSynapse()
        }
        return
      }
      if (e.shiftKey && e.key.toLowerCase()==='p' && !locked) {
        e.preventDefault()
        ws.mutate('persona.switch',{preset:view==='voidia'?'priestess':'voidia'})
      }
      const target = e.key.toLowerCase()==='b' ? 'whiteboard' : e.key==='0' ? 'sentinel' : numbered[Number(e.key)-1]
      if (target && !e.shiftKey) {
        e.preventDefault()
        if (target==='whiteboard') openFreeboard()
        else navigate(target)
      }
    }
    window.addEventListener('keydown',key)
    return () => window.removeEventListener('keydown',key)
  },[mode,changeLayout,navigate,ws.reload,ws.mutate,view,locked,page,boardSubMode,openSynapse,phase,canvasLayoutSupported,openFreeboard])
  useEffect(()=>{
    document.body.dataset.view = view
    window.voidia?.chrome({color:'#ffffff',symbolColor:'#263531'})
  },[view])
  useEffect(()=>{
    if (!online || awaiting) previewSession('')
    if (awaiting) {
      setJumpOpen(false)
      setMode(m=>m === 'closed' ? 'split' : m)
    }
  },[online,awaiting])
  const resize = (w:number) => {
    const value = w ? Math.round(Math.max(324, Math.min((shell.current?.clientWidth ?? 960)-442,w))) : 0
    setWidth(value)
  }
  useEffect(()=>{
    if (!width) localStorage.removeItem(widthKey)
    else localStorage.setItem(widthKey,String(width))
  },[width])
  const title = pages[page][0]
  const state = online ? '已连接' : link === 'retry' ? '正在重连' : '未连接'
  const sessions = useMemo(()=>(data.sessions?.sessions ?? []).filter(s=>!s.synthetic),[data.sessions])
  const active = useMemo(()=>catalog && !catalog.error && data.sessions && !data.sessions.__error
    ? activeWorkspace(localStorage,catalog.root,catalog.names,sessions) : undefined,[catalog,sessions,data.sessions])
  const current = sessions.find(s=>s.sessionId===sessionId)
  const history = historyId && sessions.find(s=>s.sessionId===historyId)
  const visible = mode !== 'closed'
  const showChat = (id:string,showProgress=false) => {
    setMode(m=>m === 'closed' ? 'split' : m)
    focusChat({sessionId:id,showProgress})
  }
  const draft = drafts[sessionId]
  const quoteBlocked = locked ? '请在会话空闲时引用' :
    draft?.quote || draft?.forkTarget ? '请先移除已有引用或分叉' :
    draft?.text.trimStart().startsWith('/') ? '命令草稿不能添加引用' : undefined
  const quoteWork = (text:string) => {
    if (quoteBlocked) return
    setDrafts(prev=>({...prev,[sessionId]:{
      text:'',files:[],...prev[sessionId],quote:{author:'工作动态',text},
    }}))
    showChat(sessionId)
  }
  const newSession = async () => {
    if (!canCreate) throw Error('当前不能新建会话，请等待操作结束')
    const id = await ws.submit('/new')
    if (typeof id!=='string' || !id) throw Error('新建会话失败，请检查连接')
    showChat(id)
    return id
  }
  const switchSession = async (id:string) => {
    if (locked) throw Error('当前不能切换会话，请等待操作结束')
    await ws.submit('/switch '+id)
    showChat(id)
  }
  const startChat = () => newSession().catch(e=>notify(e.message))
  const findSession = () => { navigate('projects'); setSearchSessions(true) }
  const goFiles = (name:string) => { navigate('files'); openDirectory(name) }
  const offline = <div className="empty offline">
    <Icon name="offline" size={28}/><h2>{link === 'retry' ? '正在连接 VOIDIA' : '连接已断开'}</h2>
    <p>服务恢复后会自动连接。文件和白板可以离线使用。</p>
    <div className="line">
      <button className="btn" onClick={()=>goFiles('')}><Icon name="files" size={16}/>浏览文件</button>
      <button className="btn" onClick={openFreeboard}><Icon name="whiteboard" size={16}/>无限白板</button>
    </div>
    {message && <details><summary>连接详情</summary>{message}</details>}
  </div>
  return <div className={'desktop' + (compact ? ' compact' : '')}>
    <div className="rail">
      <div className="brand drag"><Mark size={30}/><strong>空想 · Voidia</strong></div>
      <div className="rail-search">
        <button className="jump-trigger" title="快速查找 · Ctrl+K" aria-label="快速查找"
          disabled={phase==='awaiting-approval'} onClick={()=>setJumpOpen(true)}>
          <Icon name="search" size={17}/><span>快速查找</span><kbd>Ctrl K</kbd>
        </button>
      </div>
      <nav aria-label="模块">
        {groups.map(group=><section key={group}>
          <h2>{group}</h2>
          {pageKeys.filter(k=>pages[k][1]===group).map(key=>{
            const label = pages[key][0]
            const shortcut = key==='whiteboard' ? (canvasLayoutSupported?'M':'B') : numbered.indexOf(key)+1
            return <button key={key} title={label+' · Ctrl+'+shortcut} aria-label={key==='whiteboard'?'打开认知画布':label} data-page={key}
              aria-current={page===key && mode!=='wide' ? 'page' : undefined}
              onClick={key==='whiteboard' && canvasLayoutSupported ? openSynapse : ()=>navigate(key)}>
              <Icon name={key}/><span>{label}</span>
            </button>
          })}
        </section>)}
      </nav>
      <div className="connection" role="status" aria-label={state} title={online ? String(data.model?.model || state) : message}>
        <i className={online ? 'online' : ''}/><span>{state}{online && data.model?.model &&
          <small className="truncate">{data.model.model}</small>}</span>
      </div>
    </div>
    <header className="titlebar drag">
      <button className="icon-btn" aria-label="切换侧栏" title={compact?'展开侧栏':'收起侧栏'} aria-expanded={!compact} onClick={toggleRail}><Icon name="panel"/></button>
      <b>{mode==='wide' ? '对话' : title}</b>
      {page==='overview' && mode!=='wide' && <span className="today">
        {new Date().toLocaleDateString('zh-CN',{month:'long',day:'numeric',weekday:'long'})}
      </span>}
      <div className="spacer"/>
      {ws.notice==='已更新' && <span className="updated" role="status"><Icon name="check" size={14}/>已更新</span>}
      <button className="icon-btn" title="刷新页面 · F5" aria-label="刷新页面" disabled={ws.loading || (!online && page !== 'files')} onClick={ws.reload}><Icon name="refresh" size={16}/></button>
      <div className="layout-picker" role="group" aria-label="工作台布局">
        <button data-layout="closed" aria-pressed={!visible} aria-label={visible?'收起对话':'仅工作区'}
          title={awaiting?'审批时需要保留对话':'只显示工作区'} disabled={awaiting} onClick={()=>changeLayout('closed')}>
          <Icon name="single" size={16}/>工作区
        </button>
        <button data-layout="split" aria-pressed={mode==='split'} aria-label={mode==='wide'?'还原对话':visible?'并排':'显示对话'}
          title="工作区和对话并排显示" onClick={()=>changeLayout('split')}>
          <Icon name="split" size={16}/>并排
        </button>
        <button data-layout="wide" aria-pressed={mode==='wide'} aria-label={mode==='wide'?'仅对话':'展开对话'}
          title="只显示对话 · Ctrl+\" onClick={()=>changeLayout('wide')}>
          <Icon name="chat" size={16}/>对话
          {!visible && phase==='running' && <span className="running" role="status">执行中</span>}
        </button>
      </div>
    </header>
    <div ref={shell} className={'workspace '+mode}>
      <main hidden={mode==='wide'} ref={main}>
        <WhiteboardPanel
          active={page==='whiteboard' && mode!=='wide'}
          subMode={boardSubMode}
          onModeChange={setBoardSubMode}
          tierRequest={tierRequest}
          synapse={{
            workspaceKey: catalog?.root || 'default',
            sessionId,
            link,
            canvasLayoutSupported,
            graph: comms.graph,
            branchId: comms.branchId,
            phase: comms.phase,
            selectedNodeId,
            onSelectNode: setSelectedNodeId,
            onJumpToLinear: jumpToLinear,
            onSteer: comms.steer,
            onFork: comms.forkFrom,
            onSynthesize: comms.synthesizeToMain,
            onNotify: notify,
            runs: Array.isArray(data.runs?.runs) ? data.runs.runs : [],
            teams: Array.isArray(data.teams?.teams) ? data.teams.teams : [],
            sessions:active?.sessions ?? [],
            tasks: Array.isArray(data.tasks?.tasks) ? data.tasks.tasks : [],
            kb: data.kb,
            proactive: data.proactive,
            continuity: data.continuity,
            view,
            featureFlags,
            onOpenArtifactMicro: openArtifactMicro,
            onSelectClusterSession: locked ? undefined : (sid: string) => {
              if (active?.sessions.find(s=>s.sessionId===sid)?.live) {
                void switchSession(sid).then(openSynapse).catch(e=>notify(e.message))
              } else previewSession(sid)
            },
            mutate: ws.mutate,
            driftBlock: comms.driftBlock,
            onResolveDrift: comms.resolveDrift,
            onDismissDrift: comms.clearDriftBlock,
            onRetryDrift: comms.driftBlock ? async () => {
              await ws.submit(comms.driftBlock!.text, comms.driftBlock!.attachments, comms.driftBlock!.branchId !== 'main' ? { branch: comms.driftBlock!.branchId } : undefined)
            } : undefined,
            onUpgradeBranch: comms.upgradeBranchToWrite,
            onCleanupWorktree: comms.cleanupWorktree,
            readonlyBlocked: comms.readonlyBlocked,
            onClearReadonlyBlocked: comms.clearReadonlyBlocked,
          }}
        />
        {page!=='whiteboard' && <div className={'content '+page+'-content'}>
          {page!=='files' && <h1 className="sr-only">{title}</h1>}
          {page==='files' ? <FilesPanel key={directory} initialDir={directory} revision={ws.revision} refreshProjects={refreshProjects} onPinToCanvas={pinFileToCanvas} openFileRequest={fileFocusRequest} onReturnToCanvas={openSynapse} /> :
            !online ? offline :
            page==='overview' ? <Overview key={sessionId} data={data} active={active} error={catalog?.error || data.sessions?.__error?.message}
              branch={comms.branchId} phase={phase} openStarMap={openStarMap}
              onQuote={quoteWork} quoteBlocked={quoteBlocked}
              onResume={!locked ? id=>void switchSession(id).catch(e=>notify(e.message)) : undefined}
              current={current} sessionId={sessionId} canCreate={canCreate} onContinue={()=>showChat(sessionId,phase==='running')} onNew={startChat}
              navigate={navigate} previewSession={previewSession} findSession={findSession}/> :
            page==='projects' ? <ProjectsPanel sessions={sessions} synthetic={(data.sessions?.sessions ?? []).filter(s=>s.synthetic)} current={sessionId} previewSession={previewSession} focusSearch={searchSessions}
              catalog={catalog} onChange={refreshProjects} canCreate={canCreate}
              error={data.sessions?.__error?.message} loading={!data.sessions} disabled={locked} revision={ws.revision}
              openFiles={goFiles} newSession={newSession} switchSession={switchSession} notify={notify} refresh={ws.reload}/> :
            page==='sentinel' ? (
              <div className="stack">
                <div className="segments" role="tablist" aria-label="系统与扩展子视图">
                  {([
                    ['health', '系统健康'],
                    ['evolution', '演进与插件'],
                    ['devices', '设备'],
                  ] as const).map(([key, name]) => (
                    <button key={key} role="tab" aria-selected={sentinelTab === key} aria-pressed={sentinelTab === key} data-subtab={key} onClick={() => setSentinelTab(key)}>
                      {name}
                    </button>
                  ))}
                </div>
                {sentinelTab === 'health' ? <SentinelPanel data={data.health}/> :
                 sentinelTab === 'evolution' ? <EvolutionPanel assets={data.assets} plugins={data.plugins} mcp={data.mcp} mutate={ws.mutate} busy={changing} /> :
                 <DevicesPanel data={data.devices}/>}
              </div>
            ) :
            page==='memory' ? <MemoryPanel data={data} initial={ws.lookup} onSearch={ws.search} tab={memoryTab} onTabChange={setMemoryTab}
              view={view} mutate={ws.mutate} busy={changing} notify={notify} featureFlags={featureFlags} onToggleFeatureFlag={toggleFeatureFlag}/> :
            <ExplorePanel data={data} mutate={ws.mutate} notify={notify}/>}
        </div>}
      </main>
      {mode==='split' && <div role="separator" className="divider" aria-label="调整对话栏宽度" aria-orientation="vertical"
        tabIndex={0} title="拖动调整宽度，双击复位" onDoubleClick={()=>resize(0)}
        onPointerDown={e=>{if (e.button===0) e.currentTarget.setPointerCapture(e.pointerId)}}
        onPointerMove={e=>{if (e.currentTarget.hasPointerCapture(e.pointerId)) resize(shell.current.getBoundingClientRect().right-e.clientX)}}
        onKeyDown={e=>{
          if (!['Home','Enter','ArrowLeft','ArrowRight'].includes(e.key)) return
          e.preventDefault()
          if (e.key==='Home'||e.key==='Enter') resize(0)
          if (e.key==='ArrowLeft'||e.key==='ArrowRight') resize(chat.current.offsetWidth+(e.key==='ArrowLeft'?24:-24))
        }}/>}
      <div ref={chat} className="chat-column" hidden={!visible} style={width && mode==='split' ? {width} : undefined}>
        <CommsPanel view={view} link={link} sessionId={sessionId}
          disabled={locked} changing={changing} model={data.model} mutate={ws.mutate} send={ws.submit} catalog={catalog} refreshProjects={refreshProjects}
          canCreate={canCreate} session={current} sessions={active?.sessions} focusRequest={focusRequest} onNew={startChat}
          comms={comms} drafts={drafts} setDrafts={setDrafts} canvasLayoutSupported={canvasLayoutSupported} onOpenSynapse={openSynapse}
          microFromCanvas={microFromCanvas} onReturnToCanvas={openSynapse}
          onSwitch={()=>ws.mutate('persona.switch',{preset:view==='voidia'?'priestess':'voidia'})}/>
      </div>
    </div>
    {history && <SessionHistory key={historyId} session={history} close={()=>previewSession('')}
      disabled={locked || historyId===sessionId || !active?.projectById.has(historyId)} switchSession={switchSession}/>}
    {jumpOpen && <QuickJump sessions={online ? active?.sessions ?? [] : []} openFreeboard={openFreeboard}
      onDismiss={()=>setJumpOpen(false)} previewSession={previewSession} navigate={navigate}
      openSynapse={canvasLayoutSupported ? openSynapse : undefined} openStarMap={openStarMap}/>}
    {ws.notice && ws.notice!=='已更新' && (
      <div className="notice" role="status">
        <span>{ws.notice}</span>
        {pinnedNodeToast && (
          <button
            type="button"
            className="btn-xs"
            onClick={() => {
              setSelectedNodeId(pinnedNodeToast.nodeId)
              setPinnedNodeToast(null)
              notify('')
              openSynapse()
            }}
          >
            打开神经画布
          </button>
        )}
        <button type="button" onClick={() => { setPinnedNodeToast(null); notify('') }} aria-label="关闭提示">
          <Icon name="close" size={15}/>
        </button>
      </div>
    )}
  </div>
}
