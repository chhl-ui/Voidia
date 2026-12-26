import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { DeskPanels } from './components/DeskPanels'
import { DeskManager } from './components/DeskManager'
import {LifePage,type LifeFocus} from './components/LifePage'
import {PersonalShelf} from './components/LifeTimeline'
import { ProjectHub } from './components/ProjectHub'
import { ResearchAtlas } from './components/ResearchAtlas'
import { AtlasContext,type AtlasSeed } from './lib/atlasContext'
import { CompanionContext,CompanionRail,CompanionOverlay } from './components/Companion'
import { useCompanion } from './lib/useCompanion'
import { ProjectContext } from './lib/useResearch'
import { graphTurns,turnMatches,type HubSeed,type Turn } from './lib/research'
import { ClipTray } from './components/ClipTray'
import { CaptureContext,navigationDialog,useDesk } from './lib/useDesk'
import { deskKey,draftWithClips,presetNames,restoreTarget,validPath,type Panel,type Layout as PanelLayout,type Scene,type Clip } from './lib/workbench'
import type { JumpActionKind } from './lib/quickJump'
import { ShortcutsDialog } from './components/ShortcutsDialog'
import { sessionName } from './lib/workspace'
import './components/workbench.css'
import { EvolutionPanel } from './components/EvolutionPanel'
import { CommsPanel, type CommsDraft } from './components/CommsPanel'
import { DevicesPanel } from './components/DevicesPanel'
import { ExplorePanel } from './components/ExplorePanel'
import { FilesPanel } from './components/FilesPanel'
import { Icon, Mark } from './components/Icon'
import { MemoryPanel } from './components/MemoryPanel'
import { Overview } from './components/Overview'
import { TasksPanel } from './components/TasksPanel'
import { QuickJump } from './components/QuickJump'
import { ProjectsPanel, SessionHistory, type ProjectCatalog } from './components/ProjectsPanel'
import { SentinelPanel } from './components/SentinelPanel'
import { WhiteboardPanel } from './components/WhiteboardPanel'
import { activeWorkspace } from './lib/projects'
import { backlog, clock, dayKey, minuteOf, onDay } from './lib/life'
import { useComms } from './lib/useComms'
import { pages, resolvePageRoute, useWorkspace, type MemorySubTab, type Page, type SentinelSubTab } from './lib/workspace'
import type { ProactiveFeatureFlags } from './components/ProactivePanel'

const STAGE4_FLAGS_KEY = 'prts.stage4.flags.v1'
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
const pageKeys = (Object.keys(pages) as Page[]).filter(key=>key!=='tasks')
const numbered:Page[] = ['overview','projects','files','memory','explore','sentinel','life']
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
    narrow:localStorage.getItem('prts.rail.narrow')!=='expanded',
    desktop:localStorage.getItem('prts.rail.desktop')==='compact',
  }))
  const key = narrow?'narrow':'desktop'
  const compact = preferences[key]
  return {compact,toggle:()=>{
    setPreferences(prev=>({...prev,[key]:!compact}))
    localStorage.setItem('prts.rail.'+key,compact?'expanded':'compact')
  }}
}

export function App() {
  const [lifeFocus,focusLife]=useState<LifeFocus>()
  const [page, setPage] = useState<Page>('overview')
  const [memoryTab, setMemoryTab] = useState<MemorySubTab>('memory')
  const [sentinelTab, setSentinelTab] = useState<SentinelSubTab>('health')
  const [fileFocusRequest, setFileFocusRequest] = useState<{ relPath: string; startLine?: number; endLine?: number; fromCanvas?: boolean; token: number } | null>(null)
  const [microFromCanvas, setMicroFromCanvas] = useState(false)
  const [tierRequest, setTierRequest] = useState<{tier:'meso'|'macro'}>()
  const [jumpOpen,setJumpOpen] = useState(false)
  const [shortcutsOpen,setShortcutsOpen] = useState(false)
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
  const [taskId, focusTask] = useState('')
  const [fileDirectory, openDirectory] = useState('')
  const [width, setWidth] = useState(()=>Number(localStorage.getItem(widthKey)) || 0)
  const shell = useRef<HTMLDivElement>(null)
  const chat = useRef<HTMLDivElement>(null)
  const main = useRef<HTMLElement>(null)
  const routePanel=useRef<(page:Page)=>boolean>(null)
  const [fileMark,markFile]=useState<Scene['file']>()
  const [fileTabs,markTabs]=useState<Scene['files']>()
  const [fileEpoch,reopenFile]=useState(0)
  const navigate = useCallback((next: string) => {
    if (document.querySelector('.file-editor[open]')) return
    const route = resolvePageRoute(String(next))
    if (!route) return
    const keepFiles=routePanel.current?.(route.page)
    setPage(route.page)
    focusLife(undefined)
    focusTask('')
    if (route.memoryTab) setMemoryTab(route.memoryTab)
    if (route.sentinelTab) setSentinelTab(route.sentinelTab)
    if (route.page !== 'files') setFileFocusRequest(null)
    if (route.page==='whiteboard') main.current?.querySelector<HTMLElement>('.wb-stage')?.focus({preventScroll:true})
    setMode(m=>m === 'wide' ? 'split' : m)
    previewSession('')
    setSearchSessions(false)
    if(!keepFiles) {openDirectory('');markFile(null);markTabs(undefined)}
    main.current?.scrollTo(0,0)
  },[])
  const ws = useWorkspace(page,navigate)
  const openPolicy = useCallback(() => {
    setSentinelTab('evolution')
    navigate('sentinel')
  }, [navigate])
  const { data,link,message,view,sessionId,phase,changing,notify } = ws
  const online = link === 'up'
  const [catalog,setCatalog] = useState<ProjectCatalog>()
  const comms = useComms(sessionId,catalog?.root)
  const [drafts, setDrafts] = useState<Record<string, CommsDraft>>({})
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  useEffect(() => { setSelectedNodeId(null) }, [sessionId,catalog?.root])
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
    routePanel.current?.('files')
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
  const reloadPage = useCallback(()=>{
    ws.reload()
    if ((page==='whiteboard' || main.current?.querySelector('.syn-root')) && boardSubMode==='synapse') comms.refreshGraph()
  },[ws.reload,page,boardSubMode,comms.refreshGraph])
  const locked = busy || !sessionId
  const canCreate = !busy && (!!sessionId || !!data.sessions)
  const awaiting = phase==='awaiting-approval'
  const changeLayout = useCallback((next:Layout)=>{
    if (next==='closed' && awaiting) return
    setMode(next)
    if (next==='wide' || (mode==='closed' && next==='split')) focusChat({sessionId})
  },[mode,awaiting,sessionId])
  useEffect(()=>{
    const isEditable = (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement)) return false
      return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
    }
    const key = (e:KeyboardEvent) => {
      if (e.isComposing || e.repeat) return
      if (e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && e.key === '/') {
        const scDialog = document.querySelector('.shortcuts-dialog[open]')
        if (scDialog) {
          e.preventDefault()
          setShortcutsOpen(false)
          return
        }
        if (!navigationDialog() && phase !== 'awaiting-approval') {
          e.preventDefault()
          setShortcutsOpen(true)
        }
        return
      }
      const dialog = navigationDialog()
      if (dialog && !(e.key==='F5' && dialog.classList.contains('file-look'))) return
      if (!e.ctrlKey && !e.altKey && !e.metaKey && e.key === '?' && !isEditable(e.target)) {
        if (phase !== 'awaiting-approval') {
          e.preventDefault()
          setShortcutsOpen(true)
        }
        return
      }
      if (e.key==='F5') { e.preventDefault(); reloadPage(); return }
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
          navigate('overview')
        } else {
          openSynapse()
        }
        return
      }
      if (e.shiftKey && e.key.toLowerCase()==='p' && !locked) {
        e.preventDefault()
        ws.mutate('persona.switch',{preset:view==='prts'?'priestess':'prts'})
      }
      const target = e.key.toLowerCase()==='t' ? 'tasks' : e.key.toLowerCase()==='b' ? 'whiteboard' : e.key==='0' ? 'sentinel' : numbered[Number(e.key)-1]
      if (target && !e.shiftKey) {
        e.preventDefault()
        if (target==='whiteboard') openFreeboard()
        else navigate(target)
      }
    }
    window.addEventListener('keydown',key)
    return () => window.removeEventListener('keydown',key)
  },[mode,changeLayout,navigate,reloadPage,ws.mutate,view,locked,page,boardSubMode,openSynapse,phase,canvasLayoutSupported,openFreeboard])
  useEffect(()=>{
    document.body.dataset.view = view
    window.voidia?.chrome({color:'#ffffff',symbolColor:'#263531'})
  },[view])
  useEffect(()=>{
    if (!online || awaiting) previewSession('')
    if (awaiting) {
      setJumpOpen(false)
      setShortcutsOpen(false)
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
  const project=active?.projectById.get(sessionId)
  // A fresh renderer starts in 'retry' before it has heard from the owner.
  // Don't expose the local-only desk during that initial connection.
  const scopeReady=online ? !!sessionId || (!!data.sessions && !data.sessions.__error) : link==='down' || !!message
  const desk=useDesk(scopeReady?window.voidia?.boardScope:undefined,view,project,sessionId,notify)
  const [hub,showHub]=useState<HubSeed>(null)
  const [atlas,showAtlas]=useState<AtlasSeed>(null)
  const confirmedPersona=data.persona?.active===view || data.persona?.active===null && view==='prts'
  const directory=useMemo(()=>online && !awaiting && confirmedPersona && active && window.voidia?.boardScope &&
    (!data.persona.currentSessionId || data.persona.currentSessionId===sessionId)
      ? {root:catalog.root,scope:window.voidia.boardScope,persona:view,names:catalog.names,sessions}:null,
    [online,awaiting,confirmedPersona,active,catalog,sessions,view,data.persona?.currentSessionId,sessionId])
  const openAtlas=useCallback((seed:AtlasSeed)=>{
    if(!directory || changing){notify('请等待项目与人格同步完成');return}
    showHub(null);showAtlas({home:project,...seed})
  },[directory,project,changing,notify])
  useLayoutEffect(()=>{showAtlas(null)},[view,online,catalog?.root,awaiting])
  const [destination,locate]=useState<{session:string;project:string;turn?:Turn}>(null)
  const [reveal,requestReveal]=useState<Turn>(null)
  const links=useMemo(()=>project?{
    project,open:(seed:Omit<HubSeed,'project'>)=>showHub({...seed,project}),
    answer:(branch:string,seq:number)=>{
      const turn=comms.graph?.sessionId===sessionId && graphTurns(sessionId,comms.graph).find(t=>t.branch===branch && t.answerSeq===seq)
      if(turn)showHub({tab:'findings',project,source:turn})
      else notify('尚未在会话图中定位到回答，请刷新后重试')
    }
  }:null,[project,sessionId,comms.graph,notify])
  useLayoutEffect(()=>{showHub(null);locate(null);requestReveal(null)},[view,online,catalog?.root])
  useLayoutEffect(()=>{if(awaiting)showHub(null)},[awaiting])
  useEffect(()=>{
    if(!destination)return
    const {session,turn,project:name}=destination
    if(awaiting || !online || (project!==undefined && session===sessionId && project!==name)){
      locate(null);notify('会话或项目已变化，已取消定位');return
    }
    if(session!==sessionId || project===undefined || (turn && comms.graph?.sessionId!==session)){
      const timer=setTimeout(()=>{locate(null);notify('原会话尚未就绪，未定位来源')},8000)
      return ()=>clearTimeout(timer)
    }
    locate(null)
    if(turn){
      if(!graphTurns(session,comms.graph).some(t=>turnMatches(t,turn))){notify('原回答已不可用');return}
      comms.setBranch(turn.branch)
      requestReveal(turn)
    }
    openSynapse()
  },[destination,sessionId,project,awaiting,online,comms.graph])
  const projectTarget=async(id:string,name:string)=>{
    if(locked || active?.projectById.get(id)!==name || !active.sessions.some(s=>s.sessionId===id && (s.live || s.resumable || id===sessionId)))
      throw Error('请核对会话归属与当前状态')
    if(id!==sessionId)await ws.submit('/switch '+id)
  }
  const deskLayout=desk.enabled && desk.key?desk.doc.layout:null
  const [exitedDesk,setExitedDesk]=useState<{layout:PanelLayout;key:string;mode:Layout;dir:string;file?:Scene['file'];files?:Scene['files']} | null>(null)
  useEffect(()=>{ setExitedDesk(null) },[desk.key])
  const [pendingScene,queueScene]=useState<{scene:Scene;key:string}>(null)
  const [trayInput,setTrayInput]=useState<Record<string,string>>({})
  const regular:Panel=page==='whiteboard'?'canvas':page==='files'?'files':'overview'
  const setPanels=(layout:PanelLayout)=>{
    if(!desk.edit(s=>({...s,layout}))) return false
    setExitedDesk(null)
    desk.setEnabled(true)
    if(layout.active!=='notes') setPage(layout.active==='canvas'?'whiteboard':layout.active)
    return true
  }
  const exitDeskWithRestore=(label?:string)=>{
    if(deskLayout && desk.key) {
      const hasFiles=deskLayout.panels.includes('files')
      setExitedDesk({
        layout:deskLayout,key:desk.key,mode,dir:fileDirectory,
        ...(hasFiles?{
          file:desk.file.current?{...desk.file.current}:null,
          files:desk.files.current.map(f=>({...f})),
        }:{}),
      })
      const presetLabel=presetNames[deskLayout.name] || '多面板'
      notify(label ? `已退出「${presetLabel}」并切至${label}` : `已退出「${presetLabel}」布局`, 'info', { key: 'restore-desk', label: '恢复刚才布局' })
    }
    desk.setEnabled(false)
  }
  routePanel.current=next=>{
    const panel=next==='whiteboard'?'canvas':next
    if(deskLayout && deskLayout.panels.some(p=>p===panel)) {
      setPanels({...deskLayout,active:panel as Panel})
      return deskLayout.panels.includes('files')
    }
    if(deskLayout) exitDeskWithRestore(pages[next][0])
    else desk.setEnabled(false)
    return false
  }
  const applyLayout=(layout:PanelLayout,reset:boolean,keepOpen=false)=>{
    if(reset || !deskLayout){
      setMode(layout.name==='focus' || !online?'closed':'split')
      if(layout.name!=='focus' || page!=='whiteboard')
        setBoardSubMode(layout.name==='create'?'freeboard':canvasLayoutSupported?'synapse':'freeboard')
      setMicroFromCanvas(false)
      if(layout.name==='focus' && page==='whiteboard') layout={...layout,panels:['canvas'],active:'canvas'}
      if(layout.panels.includes('files') && page!=='files' && !deskLayout?.panels.includes('files')){
        setFileFocusRequest(null);markFile(null);markTabs(undefined);openDirectory(project||'')
      }
    }
    if(mode==='wide' && !reset && online) setMode('split')
    setPanels(layout)
    if(!keepOpen) desk.setTools(false)
  }
  const saveScene=(title:string,next:string)=>{
    const stream=chat.current?.querySelector<HTMLElement>('.stream')
    const file=deskLayout?deskLayout.panels.includes('files'):page==='files'
    const canvas=deskLayout?deskLayout.panels.includes('canvas'):page==='whiteboard'
    const scene:Scene={
      id:crypto.randomUUID(),time:Date.now(),title,next,page,session:sessionId,branch:comms.branchId,
      mode,width,layout:deskLayout,boardMode:boardSubMode,
      ...(canvas?{canvas:desk.canvas.current,node:selectedNodeId}:{}),
      notes:desk.doc.notes,
      ...(file?{file:desk.file.current,files:deskLayout?desk.files.current:[]}:{}),
      ...(stream?.clientHeight && stream.scrollHeight-stream.clientHeight-stream.scrollTop>25?{chatTop:Math.max(0,stream.scrollTop)}:{}),
    }
    return desk.edit(d=>({...d,scenes:[scene,...d.scenes]}))
  }
  const sceneBusy=changing || phase!=='idle' || !desk.key
  const canRestore=(s:Scene)=>!!desk.key && (!s.session?!sessionId:
    project!==undefined && active?.projectById.get(s.session)===project &&
    (s.session===sessionId || active.sessions.some(t=>t.sessionId===s.session && (t.live || t.resumable))))
  const resumeScene=async(scene:Scene)=>{
    if(sceneBusy || !canRestore(scene)) throw Error('请确认原会话仍在当前项目中且可以切换')
    if(scene.session!==sessionId) await ws.submit('/switch '+scene.session)
    queueScene({scene,key:desk.key})
    desk.setTools(false)
  }
  useEffect(()=>{
    if(!pendingScene) return
    const {scene,key}=pendingScene
    const stop=(msg:string)=>{queueScene(null);notify(msg)}
    if(awaiting || (!online && scene.session) || (scene.session===sessionId && desk.key && desk.key!==key)) {stop('工作区状态已变化，现场恢复已取消');return}
    const target=restoreTarget(scene,sessionId,comms.graph)
    if(sceneBusy || target==='switch' || target==='wait'){
      const timer=setTimeout(()=>stop('原会话或分支尚不可用，未应用现场'),8000)
      return ()=>clearTimeout(timer)
    }
    const route=resolvePageRoute(scene.page)
    if(!route || !canRestore(scene) || target==='missing'){stop('原会话或分支不可用，未应用现场');return}
    if(scene.layout && !desk.edit(d=>({...d,layout:scene.layout}))) {queueScene(null);return}
    desk.setEnabled(!!scene.layout)
    setPage(route.page);setMode(scene.mode);resize(scene.width)
    setFileFocusRequest(null);openDirectory(scene.file?.dir||'')
    markFile(scene.file);markTabs(scene.files);reopenFile(n=>n+1)
    setBoardSubMode(scene.boardMode)
    setMicroFromCanvas(false)
    comms.setBranch(scene.branch)
    setSelectedNodeId(scene.node??null)
    desk.setRestore({...scene})
    stop(scene.next?'现场已恢复 · '+scene.next:'已恢复「'+scene.title+'」')
  },[pendingScene,desk.key,sceneBusy,sessionId,comms.graph,online,awaiting])
  useLayoutEffect(()=>{
    if(awaiting){desk.setTools(false);desk.setTray(false)}
  },[awaiting])
  useEffect(()=>{if(desk.restore && desk.restore.session!==sessionId)desk.setRestore(null)},[sessionId])
  const peers=project?active.sessions.filter(s=>s.sessionId!==sessionId && active.projectById.get(s.sessionId)===project && (s.live || s.resumable)):[]
  const canAppend=(id:string)=>!!id && !!desk.key && !locked && (id===sessionId || peers.some(s=>s.sessionId===id))
  const deskLive=useRef({key:desk.key,sessionId,canAppend,drafts,branch:comms.branchId})
  deskLive.current={key:desk.key,sessionId,canAppend,drafts,branch:comms.branchId}
  const toDraft=async(items:Clip[],id:string)=>{
    if(!canAppend(id)) throw Error('会话不可用')
    const before=drafts[id]
    draftWithClips(before,items,[])
    const paths=Array.from(new Set(items.filter(c=>c.path && !c.text).map(c=>c.path)))
    if(paths.some(p=>!validPath(p))) throw Error('文件位置不可用')
    const files=paths.length?await window.voidia.stageFiles(paths.map(p=>catalog.root+'/'+p)):null
    if(files && (!files.ok || files.errors?.length || files.files?.length!==paths.length)) throw Error(files.error || files.errors?.join(' · ') || '文件不可用')
    const live=deskLive.current
    if(live.key!==desk.key || live.sessionId!==sessionId || live.branch!==comms.branchId || !live.canAppend(id) || live.drafts[id]!==before)
      throw Error('会话或草稿已经变化，请核对后重新加入')
    const entry=draftWithClips(before,items,(files?.files||[]).map(f=>({path:f.absPath||f.relPath,name:f.name,kind:f.kind==='image'?'image':'file',mimeType:f.mime})))
    setDrafts(d=>d[id]===before?{...d,[id]:entry}:d)
    if(id===sessionId) showChat(id)
    notify('已加入'+(id===sessionId?'当前':'所选会话的')+'草稿，尚未发送')
  }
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
      text:'',files:[],...prev[sessionId],quote:{author:page==='tasks'?'任务账本':'工作动态',text},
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
  const executeJump = (action: JumpActionKind) => {
    switch (action.kind) {
      case 'route': navigate(action.route); break
      case 'freeboard': openFreeboard(); break
      case 'synapse': openSynapse(); break
      case 'starmap': openStarMap?.(); break
      case 'hub': showAtlas(null); showHub({ project: action.project, tab: action.tab }); break
      case 'atlas': openAtlas({ tab: 'map' }); break
      case 'desk-tools': desk.setTools(true); break
      case 'clip-tray': desk.setTray(!desk.showTray); break
      case 'shortcuts': setShortcutsOpen(true); break
      case 'layout': changeLayout(action.mode); break
      case 'persona': if (!locked) ws.mutate('persona.switch', { preset: view === 'prts' ? 'priestess' : 'prts' }); break
      case 'new-session': startChat(); break
      case 'toggle-rail': toggleRail(); break
      case 'preview-session': previewSession(action.sessionId); break
      case 'switch-session': void switchSession(action.sessionId).catch(e => notify(e.message)); break
    }
  }
  const findSession = () => { navigate('projects'); setSearchSessions(true) }
  const goFiles = (name:string) => { navigate('files'); openDirectory(name) }
  const attachWorkspaceFile = useCallback(async (relPath: string) => {
    if (locked || !sessionId || !catalog?.root) {
      notify('当前会话不可添加附件，请等待操作结束', 'warn')
      return
    }
    if (!validPath(relPath)) {
      notify('文件路径不可用', 'error')
      return
    }
    const res = await window.voidia.stageFiles([catalog.root + '/' + relPath])
    if (!res?.ok || !res.files?.length) {
      notify(res?.error || res?.errors?.join(' · ') || '添加附件失败', 'error')
      return
    }
    const staged = res.files[0]
    const absPath = staged.absPath || staged.relPath
    if (!absPath) { notify('附件路径不可用', 'error'); return }
    let overflow = false
    setDrafts((prev) => {
      const cur = prev[sessionId] ?? { text: '', files: [] }
      const map = new Map(cur.files.map((f) => [f.path, f]))
      map.set(absPath, { path: absPath, name: staged.name, kind: staged.kind === 'image' ? 'image' : 'file', mimeType: staged.mime })
      if (map.size > 16) { overflow = true; return prev }
      return { ...prev, [sessionId]: { ...cur, files: [...map.values()] } }
    })
    if (overflow) { notify('每条消息最多添加 16 个附件', 'warn'); return }
    setMode((m) => m === 'closed' ? 'split' : m)
    focusChat({ sessionId })
    notify(`已加入对话附件：${staged.name}`, 'success')
  }, [locked, sessionId, catalog?.root, notify])
  const companion=useCompanion({ws,comms,desk,current,project,root:catalog?.root,projects:active?.projectNames??[],
    focus:deskLayout?.name==='focus',hubOpen:!!hub || !!atlas,directory,refresh:refreshProjects,
    go:r=>{
      if(r.target==='life'){navigate('life');focusLife({day:r.lifeDay});return}
      if(r.target==='atlas'){openAtlas({tab:'links',home:r.project,link:r.id});return}
      if(r.target==='next'){desk.setTools(true);return}
      if(r.target==='task'){navigate('tasks');focusTask(r.id);return}
      if(r.target==='findings' || r.target==='local'){
        if(!active?.projectNames.includes(r.project) || !online){notify('原项目暂不可用');return}
        showHub({project:r.project,tab:r.target==='local'?'home':'findings',id:r.id})
        return
      }
      navigate(r.target)
    }})
  const lifeSummary = useMemo(() => {
    if (!companion.planner.key) return undefined
    const now = new Date(companion.now)
    const today = dayKey(now)
    const nowMin = minuteOf(now)
    const localToday = companion.agenda.local
      .map((v) => {
        const d = new Date(companion.agenda.later.find((t) => t.key === 'local:' + v.id)?.at ?? v.at)
        return { day: dayKey(d), minute: minuteOf(d), title: v.title, done: false }
      })
      .filter((r) => r.day === today)
    const rows = [...onDay(companion.planner.book, today), ...localToday]
      .sort((a, b) => (a.minute ?? 1440) - (b.minute ?? 1440))
    const pendingRows = rows.filter((r) => !r.done)
    const upcoming = pendingRows.find((r) => r.minute === null || r.minute >= nowMin) ?? pendingRows[0]
    const overdue = backlog(companion.planner.book, today).length
    return {
      todayTotal: rows.length,
      todayRemaining: pendingRows.length,
      overdue,
      nextTitle: upcoming?.title,
      nextTime: upcoming && upcoming.minute !== null ? clock(upcoming.minute) : undefined,
    }
  }, [companion.planner.key, companion.planner.book, companion.agenda, companion.now])
  const offline = <div className="empty offline">
    <Icon name="offline" size={28}/><h2>{link === 'retry' ? '正在连接 Voidia' : '连接已断开'}</h2>
    <p>服务恢复后会自动连接。文件、白板和生活可以离线使用。</p>
    <div className="line lf-wrap">
      <button className="btn" onClick={()=>goFiles('')}><Icon name="files" size={16}/>浏览文件</button>
      <button className="btn" onClick={openFreeboard}><Icon name="whiteboard" size={16}/>无限白板</button>
      <button className="btn" data-open-life onClick={()=>navigate('life')}><Icon name="life" size={16}/>生活</button>
    </div>
    {message && <details><summary>连接详情</summary>{message}</details>}
  </div>
  return <AtlasContext.Provider value={directory && !atlas && active?.projectCount?openAtlas:null}><CompanionContext.Provider value={companion}><ProjectContext.Provider value={links}><CaptureContext.Provider value={desk.capture}><div className={'desktop' + (compact ? ' compact' : '')+(desk.showTray?' tray-open':'')}>
    <div className="rail">
      <div className="brand drag"><Mark size={30}/><strong>Voidia</strong></div>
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
            const tip = key==='whiteboard'
              ? (canvasLayoutSupported ? '认知画布 · Ctrl+M 神经画布 / Ctrl+B 自由白板' : '认知画布 · Ctrl+B 自由白板')
              : label+' · Ctrl+'+shortcut
            return <button key={key} title={tip} aria-label={key==='whiteboard'?'打开认知画布':label} data-page={key}
              aria-current={(page===key || (page==='tasks' && key==='projects')) && mode!=='wide' ? 'page' : undefined}
              onClick={key==='whiteboard' && canvasLayoutSupported ? openSynapse : ()=>navigate(key)}>
              <Icon name={key}/><span>{label}</span>
            </button>
          })}
        </section>)}
      </nav>
      <CompanionRail m={companion}/>
      <div className="connection" role="status" aria-label={state} title={online ? String(data.model?.model || state) : message}>
        <i className={online ? 'online' : ''}/><span>{state}{online && data.model?.model &&
          <small className="truncate">{data.model.model}</small>}</span>
        <button type="button" className="rail-help" aria-label="快捷键速查" title="快捷键速查 · Ctrl+/"
          disabled={awaiting} onClick={()=>setShortcutsOpen(true)}>
          <Icon name="help" size={16}/>
        </button>
      </div>
    </div>
    <header className="titlebar drag">
      <button className="icon-btn" aria-label="切换侧栏" title={compact?'展开侧栏':'收起侧栏'} aria-expanded={!compact} onClick={toggleRail}><Icon name="panel"/></button>
      {page==='tasks' && mode!=='wide' && <button className="link" aria-label="返回项目与会话"
        onClick={()=>navigate('projects')}><Icon name="left" size={16}/>项目与会话</button>}
      <b>{mode==='wide' ? '对话' : deskLayout?'工作台':title}</b>
      {deskLayout && mode!=='wide' && (
        <span className="desk-badge" title={'当前多面板预设 · '+(presetNames[deskLayout.name] || '多面板')}>
          <span>{presetNames[deskLayout.name] || '多面板'}</span>
          <button type="button" aria-label="退出多面板" title="退出多面板，回到单页视图"
            onClick={()=>{ exitDeskWithRestore(); setMode('split') }}>
            <Icon name="close" size={12}/>
          </button>
        </span>
      )}
      {page==='overview' && mode!=='wide' && <span className="today">
        {new Date().toLocaleDateString('zh-CN',{month:'long',day:'numeric',weekday:'long'})}
      </span>}
      <div className="spacer"/>
      {ws.notice==='已更新' && <span className="updated" role="status"><Icon name="check" size={14}/>已更新</span>}
      <div className="desk-buttons">
        {project && <button aria-label="项目全景" title={'项目全景 · '+project} disabled={awaiting} onClick={()=>showHub({project,tab:'home'})}>
          <Icon name="nodes" size={16}/><span>项目全景</span></button>}
        <button disabled={!desk.key || awaiting} aria-label="工作台布局与现场" aria-pressed={!!deskLayout}
          title={desk.key?'布局与工作现场':'打开项目会话后可用'} onClick={()=>desk.setTools(true)}>
          <Icon name="desk" size={16}/><span>{deskLayout?'布局与现场':'工作台'}</span><Icon name="down" size={12}/></button>
        <button disabled={!desk.key || awaiting} aria-label="思考暂存区" aria-expanded={desk.showTray}
          title="思考暂存区" onClick={()=>desk.setTray(!desk.showTray)}>
          <Icon name="tray" size={16}/><span>暂存</span>{desk.doc.clips.length>0 && <small>{desk.doc.clips.length}</small>}</button>
      </div>
      <button className="icon-btn" title="刷新页面 · F5" aria-label="刷新页面" disabled={ws.loading || (!online && page !== 'files')} onClick={reloadPage}><Icon name="refresh" size={16}/></button>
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
        <DeskPanels desk={desk} layout={deskLayout} regular={regular} setLayout={setPanels} hidden={mode==='wide'}
          files={<div className="content files-content">
            <FilesPanel key={JSON.stringify([fileDirectory,fileEpoch])} initialDir={fileDirectory}
              tabs={deskLayout?desk.files:undefined} openTabs={fileTabs}
              cursor={desk.file} bookmark={fileMark} revision={ws.revision} refreshProjects={refreshProjects}
              onPinToCanvas={pinFileToCanvas} canPinToCanvas={canvasLayoutSupported}
              onAttachFile={!locked && sessionId && catalog?.root ? attachWorkspaceFile : undefined}
              openFileRequest={fileFocusRequest} onReturnToCanvas={openSynapse} />
          </div>}
          canvas={visible=><WhiteboardPanel
          active={visible}
          viewRef={desk.canvas}
          scene={desk.restore}
          subMode={boardSubMode}
          onModeChange={setBoardSubMode}
          tierRequest={tierRequest}
          synapse={{
            workspaceKey: catalog?.root || 'default',
            sessionId,
            link,
            canvasLayoutSupported,
            graph: comms.graph?.sessionId === sessionId ? comms.graph : null,
            projectById: active?.projectById,
            frozenBranches: comms.frozenBranches,
            setBranchFrozen: comms.setBranchFrozen,
            branchBusy: locked,
            branchId: comms.branchId,
            phase: comms.phase,
            selectedNodeId,
            revealSource:reveal?.session===sessionId?reveal:null,
            consumeSource:()=>requestReveal(null),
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
              const target = active?.sessions.find(s=>s.sessionId===sid)
              if (target?.live || target?.resumable) {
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
        />}
        overview={<div className={'content '+(deskLayout?'overview':page)+'-content'}>
          <h1 className="sr-only">{deskLayout?'总览':title}</h1>
          {page==='life'&&!deskLayout?<LifePage key={companion.planner.key} m={companion} focus={lifeFocus} notify={notify}/> :
            !online ? offline :
            (deskLayout || page==='overview') ? <Overview key={sessionId} data={data} active={active} error={catalog?.error || data.sessions?.__error?.message}
              branch={comms.branchId} phase={phase} openStarMap={openStarMap}
              openProject={name=>showHub({project:name,tab:'home'})} openProjectFiles={goFiles} lifeSummary={lifeSummary}
              onQuote={quoteWork} quoteBlocked={quoteBlocked}
              onResume={!locked ? id=>void switchSession(id).catch(e=>notify(e.message)) : undefined}
              current={current} sessionId={sessionId} canCreate={canCreate} onContinue={()=>showChat(sessionId,phase==='running')} onNew={startChat}
              navigate={navigate} openTask={id=>{navigate('tasks');focusTask(id)}} previewSession={previewSession} findSession={findSession}/> :
            page==='tasks' ? <TasksPanel key={sessionId} snapshot={data.tasks} sessionId={sessionId} initialId={taskId}
              locked={locked} awaiting={awaiting} mutate={ws.mutate} reload={ws.reload}
              onQuote={quoteWork} quoteBlocked={quoteBlocked}/> :
            page==='projects' ? <ProjectsPanel sessions={sessions} synthetic={(data.sessions?.sessions ?? []).filter(s=>s.synthetic)} current={sessionId} previewSession={previewSession} focusSearch={searchSessions}
              openProject={name=>showHub({project:name,tab:'home'})} openTasks={()=>navigate('tasks')}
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
                 sentinelTab === 'evolution' ? <EvolutionPanel assets={data.assets} plugins={data.plugins} mcp={data.mcp}
                   policy={data['policy.effective']} grants={data.grants} catalog={data['tools.catalog']}
                   notify={ws.notify} mutate={ws.mutate} busy={changing} /> :
                 <DevicesPanel data={data.devices}/>}
              </div>
            ) :
            page==='memory' ? <MemoryPanel personal={companion.planner.key&&memoryTab==='memory'?<PersonalShelf key={companion.planner.key} scope={companion.planner.key}
              open={v=>{navigate('life');focusLife({moment:v.id,day:v.day})}}/>:null} data={data} initial={ws.lookup} onSearch={ws.search} tab={memoryTab} onTabChange={setMemoryTab}
              view={view} mutate={ws.mutate} busy={changing} notify={notify} featureFlags={featureFlags} onToggleFeatureFlag={toggleFeatureFlag}/> :
            <ExplorePanel data={data} mutate={ws.mutate} notify={notify}/>}
        </div>}/>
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
        <CommsPanel view={view} link={link} sessionId={sessionId} scene={desk.restore}
          research={{directory,project,covered:!!hub||!!atlas||!visible,inspect:showHub}}
          disabled={locked} changing={changing} model={data.model} mutate={ws.mutate} send={ws.submit} catalog={catalog} refreshProjects={refreshProjects}
          canCreate={canCreate} session={current} sessions={active?.sessions} focusRequest={focusRequest} onNew={startChat}
          comms={comms} drafts={drafts} setDrafts={setDrafts} canvasLayoutSupported={canvasLayoutSupported} onOpenSynapse={openSynapse}
          microFromCanvas={microFromCanvas} onReturnToCanvas={openSynapse}
          policy={data['policy.effective']} onOpenPolicy={openPolicy}
          onSwitch={()=>ws.mutate('persona.switch',{preset:view==='prts'?'priestess':'prts'})}/>
      </div>
    </div>
    {atlas && directory && <ResearchAtlas key={JSON.stringify([directory.scope,view])} seed={atlas} directory={directory}
      close={()=>showAtlas(null)} covered={!!hub} inspect={showHub} locked={changing} refresh={refreshProjects}/>}
    {hub && !awaiting && online && active?.projectNames.includes(hub.project) && <ProjectHub
      key={JSON.stringify([hub.project,view,catalog.root])} seed={hub} scope={window.voidia.boardScope} root={catalog.root} persona={view}
      directory={directory}
      current={sessionId} sessions={active.sessions.filter(s=>active.projectById.get(s.sessionId)===hub.project)}
      locked={locked} frozen={comms.frozenBranches} setFrozen={comms.setBranchFrozen}
      ask={project===hub.project && canAppend(sessionId) && !comms.frozenBranches.has(comms.branchId)?async text=>{
        await toDraft([{id:crypto.randomUUID(),time:Date.now(),kind:'text',title:'实验数据选区',text}],sessionId)
        showAtlas(null);showHub(null)
      }:undefined}
      fork={async(t,name)=>{
        if(locked || t.session!==sessionId || project!==hub.project || comms.graph?.sessionId!==sessionId ||
          !graphTurns(sessionId,comms.graph).some(v=>turnMatches(v,t)))throw Error('来源已变化，请先回到原会话核对')
        const fork=await comms.forkFrom({sourceBranch:t.branch,atSeq:t.answerSeq,anchorNodeId:t.node,
          mode:'readonly-think',...(name?{newBranchId:name}:{})})
        showAtlas(null);showHub(null);openSynapse();notify('已创建只读思考分支「'+fork.branchId+'」')
      }}
      close={()=>showHub(null)} history={id=>{showAtlas(null);showHub(null);previewSession(id)}}
      openFiles={()=>{showAtlas(null);showHub(null);setFileFocusRequest(null);markFile(null);markTabs(undefined);reopenFile(n=>n+1);goFiles(hub.project)}}
      openTask={id=>{showAtlas(null);showHub(null);navigate('tasks');focusTask(id)}}
      resume={async scene=>{
        if(sceneBusy || pendingScene)throw Error('请等待当前操作完成')
        await projectTarget(scene.session,hub.project)
        queueScene({scene,key:deskKey(window.voidia.boardScope,view,hub.project,scene.session)})
        showAtlas(null);showHub(null)
      }}
      go={async (session,turn)=>{
        if(!canvasLayoutSupported) throw Error('当前服务不支持神经画布')
        await projectTarget(session,hub.project)
        locate({session,project:hub.project,turn});showAtlas(null);showHub(null)
      }}/>}
    {desk.key && desk.showTray && <ClipTray key={desk.key} desk={desk} toDraft={toDraft} locked={locked}
      idea={trayInput[desk.key]??''} write={value=>setTrayInput(prev=>({...prev,[desk.key]:value}))}
      projects={active?.projectNames??[]} openPath={relPath=>{navigate('files');markFile(null);setFileFocusRequest({relPath,token:Date.now()})}}
      targets={peers.map(s=>({id:s.sessionId,name:sessionName(s)}))}/>}
    {desk.key && desk.showTools && <DeskManager key={desk.key} desk={desk} current={current?sessionName(current):'当前工作区'}
      layout={deskLayout} apply={applyLayout} basic={()=>{desk.setEnabled(false);setMode('split')}} save={saveScene}
      resume={resumeScene} canRestore={canRestore} blocked={sceneBusy || !!pendingScene}/>}
    {history && <SessionHistory key={historyId} session={history} close={()=>previewSession('')}
      disabled={locked || historyId===sessionId || !active?.projectById.has(historyId)} switchSession={switchSession}/>}
    {jumpOpen && <QuickJump
      online={online}
      locked={locked}
      canCreate={canCreate}
      view={view}
      mode={mode}
      compact={compact}
      canvasLayoutSupported={canvasLayoutSupported}
      hasStarMap={!!openStarMap}
      deskReady={!!desk.key}
      deskEnabled={!!deskLayout}
      trayOpen={desk.showTray}
      canOpenAtlas={!!(directory && !atlas && active?.projectCount)}
      currentProject={project}
      projectNames={active?.projectNames}
      projectById={active?.projectById}
      currentSessionId={sessionId}
      sessions={online ? active?.sessions ?? [] : []}
      onDismiss={()=>setJumpOpen(false)}
      onExecute={executeJump}
    />}
    {shortcutsOpen && <ShortcutsDialog onDismiss={()=>setShortcutsOpen(false)}/>}
    <CompanionOverlay m={companion}/>
    {ws.notices.length > 0 && (
      <div className="notice-stack" aria-label="系统提示">
        {ws.notices.map((n) => {
          const isPinned = !!pinnedNodeToast && n.text === `已钉上画布：${pinnedNodeToast.title}`
          return (
            <div key={n.id} className="notice" data-tone={n.tone} role={n.tone === 'error' ? 'alert' : 'status'}>
              <Icon name={n.tone === 'error' || n.tone === 'warn' ? 'alert' : 'check'} size={15}/>
              <span>{n.text}</span>
              {isPinned && pinnedNodeToast && (
                <button
                  type="button"
                  className="btn-xs notice-action"
                  onClick={() => {
                    setSelectedNodeId(pinnedNodeToast.nodeId)
                    setPinnedNodeToast(null)
                    ws.dismissNotice(n.id)
                    openSynapse()
                  }}
                >
                  打开神经画布
                </button>
              )}
              {n.action?.key === 'restore-desk' && exitedDesk && exitedDesk.key === desk.key && (
                <button
                  type="button"
                  className="btn-xs notice-action"
                  disabled={awaiting}
                  onClick={() => {
                    if (awaiting) return
                    const saved = exitedDesk
                    if (!setPanels(saved.layout)) return
                    ws.dismissNotice(n.id)
                    setMicroFromCanvas(false)
                    if (saved.layout.panels.includes('files')) {
                      setFileFocusRequest(null)
                      openDirectory(saved.file?.dir || saved.dir || '')
                      markFile(saved.file ?? null)
                      markTabs(saved.files)
                      reopenFile((k) => k + 1)
                    }
                    if (saved.mode !== 'wide' && !(saved.mode === 'closed' && awaiting)) setMode(saved.mode)
                    notify(`已恢复「${presetNames[saved.layout.name] || '多面板'}」布局`, 'success')
                  }}
                >
                  {n.action.label}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  if (isPinned) setPinnedNodeToast(null)
                  if (n.action?.key === 'restore-desk') setExitedDesk(null)
                  ws.dismissNotice(n.id)
                }}
                aria-label="关闭提示"
              >
                <Icon name="close" size={15}/>
              </button>
            </div>
          )
        })}
      </div>
    )}
  </div></CaptureContext.Provider></ProjectContext.Provider></CompanionContext.Provider></AtlasContext.Provider>
}
