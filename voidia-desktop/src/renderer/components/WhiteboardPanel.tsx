import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useBoardLibrary } from '../lib/boardStore'
import { historyFor, type History } from '../lib/whiteboard'
import type { CommsPhase, DriftBlockState, useComms } from '../lib/useComms'
import type { SemanticTier, StarMapFilter } from '../lib/semanticZoom'
import type { LocatorOrigin } from '../lib/neuralView'
import type { CanvasView, Scene } from '../lib/workbench'
import type { SessionGraphLike } from '../lib/canvasLayout'
import type { SessionRow } from '../lib/projects'
import { BoardCanvas } from './BoardCanvas'
import { SynapseCanvas } from './SynapseCanvas'
import './whiteboard.css'
import './neural.css'
import './branches.css'

export interface WhiteboardSynapseProps extends Pick<ReturnType<typeof useComms>, 'frozenBranches' | 'setBranchFrozen'> {
  workspaceKey: string
  sessionId?: string | null
  link: 'up' | 'down' | 'retry'
  canvasLayoutSupported: boolean
  graph: SessionGraphLike | null
  branchId: string
  phase: CommsPhase
  selectedNodeId: string | null
  revealSource?: import('../lib/research').Turn
  consumeSource?:()=>void
  onSelectNode: (nodeId: string | null) => void
  onJumpToLinear: (branchId: string) => void
  onSteer: (text: string) => Promise<unknown>
  onFork: ReturnType<typeof useComms>['forkFrom']
  onSynthesize: ReturnType<typeof useComms>['synthesizeToMain']
  projectById?: ReadonlyMap<string,string>
  branchBusy: boolean
  onNotify?: (msg: string) => void
  runs?: any[]
  teams?: any[]
  sessions?: SessionRow[]
  tasks?: any[]
  kb?: any
  proactive?: any
  continuity?: any
  view?: 'prts' | 'priestess'
  featureFlags?: { showPriestessNotes: boolean; enableMacroStarMap: boolean }
  onOpenArtifactMicro?: (payload: { relPath: string; nodeId: string; startLine?: number; endLine?: number }) => void
  onSelectClusterSession?: (sessionId: string) => void
  mutate?: (op: any, args: Record<string, unknown>, done?: (err?: string) => void) => void
  driftBlock?: DriftBlockState | null
  onResolveDrift?: (action: 'upgrade-to-write' | 'adopt-current' | 'spawn-worktree' | 'undo-to-base', opts?: { branchId?: string; createWorktree?: boolean; reason?: string }) => Promise<unknown>
  onDismissDrift?: () => void
  onRetryDrift?: () => Promise<unknown> | void
  onUpgradeBranch?: (branchId?: string, createWorktree?: boolean) => Promise<unknown>
  onCleanupWorktree?: (branchId: string) => Promise<unknown>
  readonlyBlocked?: string | null
  onClearReadonlyBlocked?: () => void
}

export const WhiteboardPanel = memo(function WhiteboardPanel({
  active,
  synapse,
  subMode,
  onModeChange,
  tierRequest,
  viewRef,
  scene,
}: {
  viewRef?:React.RefObject<CanvasView>
  scene?:Scene
  active: boolean
  synapse?: WhiteboardSynapseProps
  subMode: 'synapse' | 'freeboard'
  onModeChange: (mode: 'synapse' | 'freeboard') => void
  tierRequest?: {tier:'meso'|'macro'}
}) {
  const canSynapse = !!synapse && synapse.link === 'up' && synapse.canvasLayoutSupported
  // Lifted Synapse state survives Micro round-trips even though SynapseCanvas unmounts when hidden (U6 zero-DOM invariant).
  const [semanticTier, setSemanticTier] = useState<SemanticTier>('meso')
  const [mesoCamera, setMesoCameraState] = useState({ x: 240, y: 180, zoom: 0.9 })
  const [locatorOrigin, setLocatorOrigin] = useState<LocatorOrigin | null>(null)
  const [focusedBranchId, setFocusedBranchId] = useState<string | null>(null)
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set())
  const [macroFilter, setMacroFilter] = useState<StarMapFilter>('all')
  const [compact, setCompact] = useState(false)
  const cameraTouchedRef = useRef(false)
  const hydratedScopeRef = useRef('')
  const prevScopeRef = useRef('')
  const scopeKey = `${synapse?.workspaceKey ?? ''}\0${synapse?.sessionId ?? ''}`
  useLayoutEffect(() => {
    if (prevScopeRef.current && prevScopeRef.current !== scopeKey) {
      cameraTouchedRef.current = false
      hydratedScopeRef.current = ''
      setLocatorOrigin(null)
      setMesoCameraState({ x:240, y:180, zoom:.9 })
      setFocusedBranchId(null)
      setCollapsedIds(new Set())
      setSemanticTier('meso')
    }
    prevScopeRef.current = scopeKey
  }, [scopeKey])
  useEffect(() => {
    if (tierRequest) setSemanticTier(tierRequest.tier)
  }, [tierRequest])
  const setMesoCamera = useCallback((
    next: { x: number; y: number; zoom: number } | ((prev: { x: number; y: number; zoom: number }) => { x: number; y: number; zoom: number }),
    markTouched = true,
  ) => {
    if (markTouched) cameraTouchedRef.current = true
    setMesoCameraState(next)
  }, [])

  const effectiveMode: 'synapse' | 'freeboard' = canSynapse ? subMode : 'freeboard'
  const library = useBoardLibrary(active && effectiveMode === 'freeboard')
  const {boards,status} = library
  const restoredBoard=useRef<Scene>(null)
  useLayoutEffect(()=>{
    const c=scene?.canvas
    if(!c || scene.session!==synapse?.sessionId) return
    cameraTouchedRef.current=true
    hydratedScopeRef.current=scopeKey
    setMesoCameraState(c.camera)
    setSemanticTier(c.tier)
    setCompact(c.compact)
    setFocusedBranchId(c.focus)
    setCollapsedIds(new Set(c.folds))
    setLocatorOrigin(null)
  },[scene])
  useEffect(()=>{
    const bookmark=scene?.canvas?.board
    if(!bookmark || !boards.length || restoredBoard.current===scene || scene.session!==synapse?.sessionId) return
    restoredBoard.current=scene
    const found=boards.find(b=>b.id===bookmark.id)
    if(!found) {synapse?.onNotify?.('现场所用白板已不存在，保留当前白板');return}
    library.setBoards(list=>{
      const board=list.find(b=>b.id===bookmark.id)
      return board?[{...board,view:bookmark.view},...list.filter(b=>b!==board)]:list
    })
  },[scene,boards])
  useLayoutEffect(()=>{
    if(!viewRef) return
    viewRef.current={camera:mesoCamera,focus:focusedBranchId,folds:[...collapsedIds],compact,
      tier:semanticTier==='macro'?'macro':'meso',
      ...(effectiveMode==='freeboard' && boards[0]?{board:{id:boards[0].id,view:boards[0].view}}:{})}
  },[mesoCamera,focusedBranchId,collapsedIds,compact,semanticTier,boards,effectiveMode,viewRef])
  // Undo belongs to a board, not the tab or the current chat session.
  const histories = useRef(new Map<string,{current:History}>())
  useEffect(()=>{
    for (const key of histories.current.keys()) {
      if (!boards.some(b=>b.id===key)) histories.current.delete(key)
    }
  },[boards])
  const warning = library.blocked && status==='error' && <SaveWarning dismiss={library.dismiss}/>
  if (!active) return warning || null
  if (effectiveMode === 'synapse' && synapse) {
    return (
      <section className="wb" aria-label="神经画布">
        {warning}
        <SynapseCanvas
          key={scopeKey}
          active={active}
          compact={compact}
          setCompact={setCompact}
          {...synapse}
          onSwitchToFreeboard={() => onModeChange('freeboard')}
          semanticTier={semanticTier}
          onSetSemanticTier={setSemanticTier}
          camera={mesoCamera}
          locatorOrigin={locatorOrigin}
          onSetLocatorOrigin={setLocatorOrigin}
          onSetCamera={setMesoCamera}
          cameraTouchedRef={cameraTouchedRef}
          hydratedScopeRef={hydratedScopeRef}
          focusedBranchId={focusedBranchId}
          onSetFocusedBranchId={setFocusedBranchId}
          collapsedIds={collapsedIds}
          onSetCollapsedIds={setCollapsedIds}
          macroFilter={macroFilter}
          onSetMacroFilter={setMacroFilter}
        />
      </section>
    )
  }
  const board = boards[0]
  if (board && !histories.current.has(board.id)) histories.current.set(board.id,{current:historyFor(board.scene)})
  const modeToggle = canSynapse ? (
    <div className="wb-mode-toggle" role="group" aria-label="画布模式">
      <button type="button" aria-pressed={false} onClick={() => onModeChange('synapse')}>神经画布</button>
      <button type="button" aria-pressed={true}>自由白板</button>
    </div>
  ) : undefined
  return <section className="wb" aria-label="无限白板">
    {warning}
    {board ? <BoardCanvas key={board.id} library={library} history={histories.current.get(board.id)!} modeToggle={modeToggle}/> :
      <div className="wb-loading">{status==='unavailable'?'无法打开本机白板，原数据已保留。请重新启动桌面端。':'正在打开白板…'}</div>}
  </section>
})

function SaveWarning({dismiss}:{dismiss:(allowUnload?:boolean)=>void}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(()=>{
    const el=dialog.current
    el.showModal()
    return ()=>el.close()
  },[])
  return <dialog ref={dialog} className="project-create-dialog" aria-label="白板尚未保存" onCancel={()=>dismiss()}>
    <h2>白板尚未保存</h2>
    <p>已阻止本次退出或重载。请回到白板点击「重试」，或从白板选项导出备份。允许退出后，再次退出或重载会丢失未保存的修改。</p>
    <footer>
      <button className="btn danger" onClick={()=>dismiss(true)}>允许丢弃并退出</button>
      <button className="btn primary" autoFocus onClick={()=>dismiss()}>继续编辑</button>
    </footer>
  </dialog>
}
