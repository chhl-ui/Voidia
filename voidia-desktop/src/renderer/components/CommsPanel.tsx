/**
 * COMMS 对话列（React 渲染层）：消息流 + 审批卡片 + 运行中纠偏 + 多分支切换/回流 + 透视 + 中止。
 */

import { useCallback, useEffect, useRef, useState, type FormEvent, type JSX, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Icon,Mark } from './Icon'
import { ComposerChoices, modelRoute, type ChoiceProps } from './ComposerChoices'
import { RelayControl } from './RelayControl'
import { ChatMessage, DraftQuote, SelectionQuote, type ForkQuote, type Quote } from './ChatMessage'
import { ChatFind } from './ChatFind'
import { useChatScroll } from '../lib/useChatScroll'
import { composeReply } from '../lib/chatText'
import { useComms, type ApprovalInfo, type ChatItem } from '../lib/useComms'
import { WorkspaceDriftCard } from './WorkspaceDriftCard'
import type { SessionRow } from '../lib/projects'
import { suggestions, type Suggestion } from '../lib/suggestions'
import { droppedPaths,workspaceDrag } from '../lib/files'
import type { Submit } from '../lib/workspace'

interface CommsPanelProps extends Pick<ChoiceProps,'model'|'mutate'|'catalog'|'refreshProjects'> {
  disabled: boolean
  changing?: boolean
  send: Submit
  session?: SessionRow
  sessions?: SessionRow[]
  canCreate: boolean
  focusRequest?: {sessionId:string; showProgress?:boolean}
  onNew: ()=>void
  onSwitch: ()=>void
  view: 'voidia' | 'priestess'
  link: 'up' | 'down' | 'retry'
  sessionId?: string | null
  comms?: ReturnType<typeof useComms>
  drafts?: Record<string, Draft>
  setDrafts?: React.Dispatch<React.SetStateAction<Record<string, Draft>>>
  canvasLayoutSupported?: boolean
  onOpenSynapse?: () => void
  microFromCanvas?: boolean
  onReturnToCanvas?: () => void
}

const LEVEL_CLASS: Record<string, string> = {
  info: 'border-line-strong text-ink-3',
  warn: 'border-accent text-ink-2',
  err: 'border-[#b3261e] text-[#b3261e]',
}

function ApprovalCard({ ap, busy, onAllow, onDeny }: { ap: ApprovalInfo; busy: boolean; onAllow: () => void; onDeny: () => void }): JSX.Element {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 250)
    return () => window.clearInterval(t)
  }, [])
  const left = Math.max(0, 30 - Math.floor((now - ap.shownAt) / 1000))
  const ds = ap.decisionSummary
  const headline = ds?.headline && ds.headline.trim() !== '' ? ds.headline : '需要你的批准'
  const scope = ds?.scope && ds.scope.length > 0 ? ds.scope : ap.capabilities
  const reason = ds?.reason && ds.reason.trim() !== '' ? ds.reason : (ap.reason || '模型请求越过授权边界。')
  const consequence = ds?.consequence ?? ''
  const metaParts: string[] = []
  if (ds?.digestShort) metaParts.push(`args ${ds.digestShort}`)
  if (typeof ds?.stepNo === 'number') metaParts.push(`step ${ds.stepNo}`)
  if (typeof ds?.taskRevision === 'number') metaParts.push(`rev ${ds.taskRevision}`)
  return (
    <div className="approval box" role="alertdialog" tabIndex={-1} aria-label="需要批准一次操作">
      <div className="flex items-center justify-between gap-2 text-[12px] tracking-[0.08em] text-ink-3">
        <span>操作审批</span>
        <span role="timer" className={`tabular-nums ${left > 0 ? 'text-ink' : 'text-[#b3261e]'}`}>{left > 0 ? `${left}s` : '已超过 30 秒 · 仍不会自动放行'}</span>
      </div>
      <h2 className="mt-1.5 text-[13px] font-bold leading-snug text-ink">{headline}</h2>
      <div className="mt-1 flex flex-wrap items-center gap-1.5">
        <span className="border border-line bg-surface-2 px-1.5 py-0.5 text-[12px] text-ink">{ap.tool}</span>
        <span className="text-[12px] tracking-[0.04em] text-ink-3">一次性批准 · 不产生持久授权</span>
      </div>
      <div className="mt-2">
        <div className="text-[12px] tracking-[0.08em] text-ink-3">请求原因</div>
        <p className="mt-0.5 whitespace-pre-wrap break-words text-[13px] leading-4 text-ink-2">{reason}</p>
      </div>
      {scope.length > 0 ? (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {scope.map((c) => (
            <span key={c} className="border border-line bg-surface-2 px-1 py-0.5 text-[12px] text-ink-2">{c}</span>
          ))}
        </div>
      ) : null}
      {consequence !== '' ? (
        <div className="mt-1.5 border-l-2 border-accent bg-accent-faint px-2 py-1 text-[13px] leading-4 text-ink-2">{consequence}</div>
      ) : null}
      {metaParts.length > 0 ? (
        <div className="mt-1.5 flex flex-wrap gap-3 text-[12px] text-ink-3">{metaParts.map((m) => <span key={m}>{m}</span>)}</div>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <span className="text-[12px] text-ink-3">Y 允许 · N 拒绝 · 倒计时仅展示，不自动放行</span>
        <div className="flex gap-1.5">
          <button type="button" disabled={busy} onClick={onDeny} className="border border-line-strong bg-surface px-2.5 py-1 text-[12px] text-ink hover:border-line disabled:opacity-40">拒绝</button>
          <button type="button" disabled={busy} onClick={onAllow} className="border border-line bg-accent px-2.5 py-1 text-[12px] text-white hover:brightness-95 disabled:opacity-40">允许一次</button>
        </div>
      </div>
    </div>
  )
}

type Attachment = {path:string;name:string;kind:string;mimeType:string}
type Draft = {text:string;files:Attachment[];quote?:Quote;forkTarget?:ForkQuote}

export type CommsDraft = Draft
export type { Attachment as CommsAttachment }

export function CommsPanel({ disabled, changing = false, model, mutate, send, catalog, refreshProjects, session, sessions=[], canCreate, focusRequest, onNew, onSwitch, view, link, sessionId, comms: liftedComms, drafts: liftedDrafts, setDrafts: liftedSetDrafts, canvasLayoutSupported = false, onOpenSynapse, microFromCanvas = false, onReturnToCanvas }: CommsPanelProps): JSX.Element {
  const localComms = useComms(liftedComms ? null : sessionId)
  const {
    items, phase, activeToolLabel, toolTrail, branchId, branches, setBranch,
    answer, abort, steer, forkFrom, synthesizeToMain,
    driftBlock, setDriftBlock, clearDriftBlock, resolveDrift, upgradeBranchToWrite, cleanupWorktree,
    readonlyBlocked, clearReadonlyBlocked,
  } = liftedComms ?? localComms
  const activeBranchMeta = branches.find((b) => b.branchId === branchId)
  const [localDrafts,setLocalDrafts] = useState<Record<string,Draft>>({})
  const drafts = liftedDrafts ?? localDrafts
  const setDrafts = liftedSetDrafts ?? setLocalDrafts
  const {text,files,quote,forkTarget} = drafts[sessionId] ?? {text:'',files:[]}
  const [sending,setSending] = useState(false)
  const submitting = useRef(false)
  const [dropping,setDropping] = useState(false)
  const [staging,setStaging] = useState(false)
  const [error,setError] = useState('')
  const {streamRef,jump,onScroll,away,unread} = useChatScroll(sessionId,items)
  const [finding,setFinding] = useState(false)

  // On-demand context.xray, provenance, snapshots, and synthesis drawer states.
  const [xrayOpen, setXrayOpen] = useState(false)
  const [xrayData, setXrayData] = useState<any>(null)
  const [provOpen, setProvOpen] = useState(false)
  const [provData, setProvData] = useState<{ taskId: string | null; items: any[] } | null>(null)
  const [synthOpen, setSynthOpen] = useState(false)
  const [synthText, setSynthText] = useState('')
  const [synthBusy, setSynthBusy] = useState(false)
  const [forkMode, setForkMode] = useState<'readonly-think' | 'workspace-write'>('readonly-think')

  const updateDraft = useCallback((change:Partial<Draft>)=>{
    setDrafts(d=>({...d,[sessionId]:{text:'',files:[],...d[sessionId],...change}}))
    setError('')
  },[sessionId])
  const setText = (text:string)=>updateDraft({text})
  const setFiles = (files:Attachment[])=>updateDraft({files})

  // Load bounded metadata for provenance counts when session changes while online.
  useEffect(() => {
    setXrayOpen(false)
    setXrayData(null)
    setProvOpen(false)
    setProvData(null)
    setSynthOpen(false)
    setSynthText('')
    if (!sessionId || link !== 'up' || !window.voidia) return
    const qid = `comms-prov-${crypto.randomUUID()}`
    const off = window.voidia.onPush((p: any) => {
      if (p?.type === 'query.result' && p.id === qid && p.ok && p.data) {
        setProvData({
          taskId: typeof p.data.taskId === 'string' ? p.data.taskId : null,
          items: Array.isArray(p.data.items) ? p.data.items : [],
        })
      }
    })
    window.voidia.query(qid, 'provenance')
    return () => { off() }
  }, [sessionId, link])

  const openXray = useCallback(() => {
    if (xrayOpen) { setXrayOpen(false); return }
    setXrayOpen(true)
    if (!sessionId || !window.voidia) return
    const qid = `comms-xray-${crypto.randomUUID()}`
    const off = window.voidia.onPush((p: any) => {
      if (p?.type === 'query.result' && p.id === qid) {
        off()
        setXrayData(p.ok ? p.data : { __error: p.error?.message || '读取失败' })
      }
    })
    window.voidia.query(qid, 'context.xray', { sessionId, limit: 5 })
  }, [xrayOpen, sessionId])

  const handleUndoSnapshot = useCallback((snapshotId: string) => {
    if (!provData?.taskId) { setError('当前会话未绑定任务，无法撤回快照'); return }
    if (!window.confirm(`确认将工作区撤回至快照 ${snapshotId}？（已提交的外部不可逆动作仍会被拦截）`)) return
    mutate('workspace.undo', { taskId: provData.taskId, snapshotId }, (err) => {
      if (err) setError(err)
    })
  }, [provData?.taskId, mutate])

  async function attach(load:()=>Promise<any>) {
    if (locked) return
    setStaging(true)
    try {
      const res = await load()
      if (res?.canceled) return
      if (!res?.ok) throw Error(res?.error || '添加附件失败')
      const all = new Map(files.map(f=>[f.path,f]))
      for (const f of res.files || [res.file]) {
        const path = f.absPath || f.relPath
        if (path) all.set(path,{path,name:f.name,kind:f.kind==='image'?'image':'file',mimeType:f.mime})
      }
      if (all.size>16) throw Error('每条消息最多添加 16 个附件。')
      setFiles([...all.values()])
      if (res.errors?.length) setError(res.errors.join(' · '))
    } catch (e) { setError(e.message) }
    finally { setStaging(false) }
  }
  useEffect(()=>{setFinding(false);setError('')},[sessionId])
  const [answering, setAnswering] = useState<string | null>(null)
  const [paletteSel, setPaletteSel] = useState(0)
  const [paletteDismissed, setPaletteDismissed] = useState(false)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const setQuote = useCallback((quote?:Quote)=>{
    updateDraft({quote, forkTarget: undefined})
    inputRef.current?.focus({preventScroll:true})
  },[updateDraft])
  const startFork = useCallback((target: ForkQuote)=>{
    updateDraft({forkTarget: target, quote: undefined})
    inputRef.current?.focus({preventScroll:true})
  },[updateDraft])
  function closeFind() {
    setFinding(false)
    inputRef.current?.focus({preventScroll:true})
  }
  const focused = useRef(focusRequest)
  useEffect(()=>{
    if (focusRequest && focusRequest!==focused.current && sessionId && focusRequest.sessionId===sessionId) {
      const approval = streamRef.current?.querySelector<HTMLElement>('[role=alertdialog]')
      if (approval) {
        approval.scrollIntoView({block:'start'})
        approval.focus({preventScroll:true})
      } else if (focusRequest.showProgress) {
        jump()
        streamRef.current?.focus({preventScroll:true})
      } else inputRef.current?.focus({preventScroll:true})
      focused.current = focusRequest
    }
  },[focusRequest,sessionId,jump,streamRef])
  useEffect(()=>{
    setPaletteSel(0)
    setPaletteDismissed(false)
  },[sessionId])
  const personaName = view === 'priestess' ? '普瑞赛斯' : '空想 (Voidia)'

  useEffect(() => {
    if (answering === null) return
    const stillThere = items.some((it) => it.role === 'approval' && it.approval?.callId === answering)
    if (!stillThere || items.at(-1)?.level==="err") setAnswering(null)
  }, [items, answering])

  useEffect(() => {
    const pending = items.find((it) => it.role === 'approval')
    const ap = pending?.approval
    if (!ap || link!=='up' || answering || (ap.sessionId && ap.sessionId!==sessionId)) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.isComposing || (e.target as HTMLElement)?.closest?.('textarea,input,select,[contenteditable]') || document.querySelector('dialog[open]')) return
      if (e.ctrlKey || e.altKey || e.metaKey || e.repeat) return
      if (e.key === 'y' || e.key === 'Y') {
        e.preventDefault()
        if (answering !== ap.callId) { setAnswering(ap.callId); answer(ap.callId, true) }
      } else if (e.key === 'n' || e.key === 'N') {
        e.preventDefault()
        if (answering !== ap.callId) { setAnswering(ap.callId); answer(ap.callId, false) }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [items, answering, answer, sessionId, link])

  // Idle send lock vs running full-duplex steer capability.
  const locked = disabled || sending || staging || link !== 'up' || phase !== 'idle'
  const extras = [quote && '引用', files.length>0 && '附件'].filter(Boolean).join('和')
  const paletteOpen = !locked && !extras && !forkTarget && !paletteDismissed
  const paletteItems = paletteOpen ? suggestions(text,sessions,sessionId) : []
  const commandConflict = !!extras && text.trim().startsWith('/')
  const canSend = !locked && !commandConflict && text.trim() !== '' && text.trim() !== '/'
  const canSteer = !!sessionId && link === 'up' && !changing && !sending && !staging && phase === 'running'
    && text.trim() !== '' && !text.trim().startsWith('/') && !extras && !forkTarget
  const paletteSelClamped = paletteItems.length > 0 ? Math.min(paletteSel, paletteItems.length - 1) : 0
  useEffect(()=>{
    inputRef.current?.parentElement?.querySelector('[aria-selected=true]')?.scrollIntoView({block:'nearest'})
  },[paletteSelClamped,text])
  const pickCommand = (c: Suggestion): void => {
    setPaletteDismissed(c.value!=='/switch ')
    setPaletteSel(0)
    setText(c.value)
    inputRef.current?.focus()
  }

  const submit = async (e?: FormEvent): Promise<void> => {
    e?.preventDefault()
    if (submitting.current) return
    const submittedSession = sessionId
    const submittedDraft = drafts[submittedSession]
    if (phase === 'running') {
      if (!canSteer) return
      submitting.current = true
      setSending(true)
      setError('')
      try {
        await steer(text)
        setDrafts(d=>d[submittedSession]===submittedDraft ? {...d,[submittedSession]:{text:'',files:[]}} : d)
      } catch (err) {
        setError(err instanceof Error ? err.message : '纠偏失败')
      } finally {
        submitting.current = false
        setSending(false)
      }
      return
    }
    if (!canSend) return
    submitting.current = true
    setSending(true)
    setError('')
    try {
      if (forkTarget) {
        await forkFrom({
          atSeq: forkTarget.atSeq,
          sourceBranch: forkTarget.branchId,
          quoteText: forkTarget.text,
          initialPrompt: composeReply(text, forkTarget.text),
          mode: forkMode,
        })
        setForkMode('readonly-think')
      } else if (/^\/draft\s+\S+/i.test(text.trim()) && canvasLayoutSupported && window.voidia?.draftPropose) {
        const goal = text.trim().replace(/^\/draft\s+/i, '').trim()
        const res = await window.voidia.draftPropose({
          sessionId: sessionId || undefined,
          workspaceKey: catalog?.root || 'default',
          sourceBranch: branchId || 'main',
          goal,
        })
        if (!res?.ok) throw Error(res?.error || '草案起草失败')
        onOpenSynapse?.()
      } else {
        const raw = composeReply(text, quote?.text)
        await send(raw, files.length ? files : undefined, branchId !== 'main' ? { branch: branchId } : undefined)
      }
      jump()
      setFinding(false)
      setDrafts(d=>d[submittedSession]===submittedDraft ? {...d,[submittedSession]:{text:'',files:[]}} : d)
      setPaletteSel(0)
      setPaletteDismissed(false)
    } catch (err) {
      const coded = err as { code?: string; details?: any; message?: string } | null
      if (coded?.code === 'workspace-drift' && coded.details) {
        const nextBranch = typeof coded.details.branchId === 'string' && coded.details.branchId
          ? coded.details.branchId
          : (typeof coded.details.forkedBranchId === 'string' && coded.details.forkedBranchId
            ? coded.details.forkedBranchId
            : branchId)
        setDriftBlock({
          text: forkTarget ? composeReply(text, forkTarget.text) : composeReply(text, quote?.text),
          attachments: files.length ? files : undefined,
          branchId: nextBranch,
          message: coded.message || '检测到磁盘漂移，请选择处理方式',
          details: coded.details,
        })
        if (forkTarget) {
          setForkMode('readonly-think')
          setDrafts(d=>d[submittedSession]===submittedDraft ? {...d,[submittedSession]:{text:'',files:[]}} : d)
        }
      } else {
        setError(err instanceof Error ? err.message : '发送失败，请重试')
      }
    } finally {
      submitting.current = false
      setSending(false)
    }
  }

  const handleSynthSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (synthBusy) return
    setSynthBusy(true)
    setError('')
    try {
      await synthesizeToMain(synthText)
      setSynthText('')
      setSynthOpen(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : '回流失败')
    } finally {
      setSynthBusy(false)
    }
  }

  const onKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.nativeEvent.isComposing || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return
    if (e.key==='Enter' && e.repeat) { e.preventDefault(); return }
    if (paletteItems.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setPaletteSel((paletteSelClamped + 1) % paletteItems.length)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setPaletteSel((paletteSelClamped - 1 + paletteItems.length) % paletteItems.length)
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        pickCommand(paletteItems[paletteSelClamped])
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setPaletteDismissed(true)
        return
      }
    }
    if (e.key !== 'Enter') return
    e.preventDefault()
    if (phase === 'running' ? canSteer : canSend) submit()
  }

  const renderItem = (it: ChatItem): JSX.Element => {
    if (it.role==='user' || it.role==='assistant') {
      return <ChatMessage key={it.id} item={it} persona={personaName} onQuote={setQuote}
        onFork={phase==='idle' && link==='up' ? startFork : undefined}
        provenanceCount={provData?.items.length ?? 0}
        onShowProvenance={() => setProvOpen((v) => !v)}
        onUndoSnapshot={provData?.taskId ? handleUndoSnapshot : undefined}/>
    }
    if (it.role === 'approval' && it.approval) {
      const ap = it.approval
      const busy = !!answering || link!=='up' || (!!ap.sessionId && ap.sessionId!==sessionId)
      return (
        <ApprovalCard
          key={it.id}
          ap={ap}
          busy={busy}
          onAllow={() => { setAnswering(ap.callId); answer(ap.callId, true) }}
          onDeny={() => { setAnswering(ap.callId); answer(ap.callId, false) }}
        />
      )
    }
    return (
      <div key={it.id} className={`mb-2 whitespace-pre-wrap break-words border-l-2 px-2 py-0.5 text-[12px] leading-4 ${LEVEL_CLASS[it.level ?? 'info']}`}>
        {it.text}
      </div>
    )
  }

  const attention = xrayData?.attention
  const route = modelRoute(model,sessionId)
  const canForkInHeader = link === 'up' && phase === 'idle'

  return (
    <aside aria-label="对话" className={dropping?'drop-attachment':''} onKeyDown={e=>{
      if (e.defaultPrevented || e.nativeEvent.isComposing || (e.target as Element).closest('dialog')) return
      if (sessionId && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase()==='f') {
        e.preventDefault()
        setFinding(true)
        e.currentTarget.querySelector<HTMLInputElement>('.chat-find input')?.select()
      }
      if (finding && e.key==='Escape') {e.preventDefault();closeFind()}
      else if (xrayOpen && e.key==='Escape') {e.preventDefault();setXrayOpen(false)}
      else if (provOpen && e.key==='Escape') {e.preventDefault();setProvOpen(false)}
      else if (synthOpen && e.key==='Escape') {e.preventDefault();setSynthOpen(false)}
    }} onDragOver={e=>{
      const entry = workspaceDrag(e.dataTransfer)
      if (!entry && !e.dataTransfer.types.includes('Files')) return
      e.preventDefault()
      const allowed = !locked && !entry?.folder
      e.dataTransfer.dropEffect = allowed ? 'copy' : 'none'
      setDropping(allowed)
    }} onDragLeave={e=>{if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropping(false)}} onDrop={e=>{
      e.preventDefault()
      setDropping(false)
      const entry = workspaceDrag(e.dataTransfer)
      if (entry?.folder) return
      const paths = entry ? [entry.absolute] : droppedPaths(e.dataTransfer)
      if (paths.length) void attach(()=>window.voidia.stageFiles(paths))
    }}>
      <header className="chat-head">
        <div className="chat-identity">
          <button className="persona" disabled={locked} onClick={onSwitch} aria-label="切换人格"
            title={'切换到'+(view==='voidia'?'普瑞赛斯':'空想 (Voidia)')+'的独立频道 · Ctrl+Shift+P'}>
            <Mark size={20}/>{personaName}<Icon name="switch" size={14}/>
          </button>
          <span className="muted truncate" title={sessionId}>{sessionId ?
            <><span className="sr-only">当前会话 · </span>{session?.title || session?.preview || '新会话'}</> :
            link==='up' ? '尚未打开会话' : '尚未连接会话'}</span>
        </div>
        {canvasLayoutSupported && onOpenSynapse && (
          <button className="icon-btn" title="神经画布 · Ctrl+M" aria-label="神经画布"
            onClick={onOpenSynapse}><Icon name="whiteboard" size={16}/></button>
        )}
        <button className="icon-btn" title="上下文透视" aria-label="上下文透视" aria-pressed={xrayOpen}
          disabled={!sessionId || link!=='up'} onClick={openXray}><Icon name="overview" size={15}/></button>
        <button className="icon-btn" title="查找对话 · Ctrl+F" aria-label="查找对话" aria-pressed={finding}
          disabled={!sessionId} onClick={()=>finding?closeFind():setFinding(true)}><Icon name="search" size={16}/></button>
        <button className="icon-btn chat-new" title="新建会话" aria-label="新建会话" onClick={onNew} disabled={!canCreate || staging || sending}><Icon name="edit" size={17}/><span>新会话</span></button>
      </header>
      {microFromCanvas && onReturnToCanvas && (
        <button type="button" className="return-canvas link" data-testid="comms-return-canvas" onClick={onReturnToCanvas}>
          <Icon name="left" size={15}/>返回中景画布
        </button>
      )}
      {branches.length > 1 && (
        <div className="flex flex-wrap items-center gap-1 border-b border-line px-3 py-1 text-[11px] bg-surface-2">
          {branches.map((b) => (
            <button key={b.branchId} type="button" onClick={() => setBranch(b.branchId)}
              className={`border px-1.5 py-0.5 truncate max-w-[140px] ${b.branchId === branchId ? 'border-accent bg-accent-faint text-ink font-semibold' : 'border-line text-ink-3 hover:text-ink'}`}>
              {b.branchId === 'main' ? '主干' : b.branchId}
            </button>
          ))}
          {branchId !== 'main' && activeBranchMeta?.forkMode === 'readonly-think' && (
            <>
              <button type="button" className="border border-line-strong px-1.5 py-0.5 text-ink hover:border-accent"
                onClick={() => void upgradeBranchToWrite(branchId).catch((e) => setError(e instanceof Error ? e.message : String(e)))}>
                升级为写分叉
              </button>
              <button type="button" className="border border-line-strong px-1.5 py-0.5 text-ink hover:border-accent"
                onClick={() => void upgradeBranchToWrite(branchId, true).catch((e) => setError(e instanceof Error ? e.message : String(e)))}>
                升级并建工作树
              </button>
            </>
          )}
          {activeBranchMeta?.worktreePath && (
            <span className="inline-flex items-center gap-1 border border-line bg-surface px-1.5 py-0.5 text-ink-2" title={activeBranchMeta.worktreePath}>
              <span>WT{activeBranchMeta.worktreeReclaimSuggested ? ' · 建议回收' : ''}</span>
              <button type="button" className="underline text-ink" onClick={() => void cleanupWorktree(branchId).catch((e) => setError(e instanceof Error ? e.message : String(e)))}>
                回收工作树
              </button>
            </span>
          )}
          {branchId !== 'main' && (
            <button type="button" className="ml-auto border border-line-strong px-1.5 py-0.5 text-ink hover:border-accent"
              onClick={() => setSynthOpen((v) => !v)}>
              提炼回主干
            </button>
          )}
        </div>
      )}
      {readonlyBlocked && branchId !== 'main' && (
        <div className="flex items-center gap-2 border-b border-line bg-[#fff7e0] px-3 py-1.5 text-[11px] text-[#5b4408]" role="alert">
          <span className="flex-1 truncate">{readonlyBlocked}</span>
          <button type="button" className="btn-xs" onClick={() => void upgradeBranchToWrite(branchId).catch((e) => setError(e instanceof Error ? e.message : String(e)))}>升级为写分叉</button>
          <button type="button" className="btn-xs" onClick={() => void upgradeBranchToWrite(branchId, true).catch((e) => setError(e instanceof Error ? e.message : String(e)))}>升级并建工作树</button>
          <button type="button" className="btn-xs" onClick={clearReadonlyBlocked}>关闭</button>
        </div>
      )}
      {driftBlock && (
        <WorkspaceDriftCard
          drift={driftBlock}
          onResolve={resolveDrift}
          onDismiss={clearDriftBlock}
          onRetry={async () => {
            await send(driftBlock.text, driftBlock.attachments, driftBlock.branchId !== 'main' ? { branch: driftBlock.branchId } : undefined)
          }}
        />
      )}
      {synthOpen && branchId !== 'main' && (
        <form className="border-b border-line px-3 py-2 bg-surface-2 space-y-1.5" onSubmit={handleSynthSubmit}>
          <div className="flex items-center justify-between text-[11px] text-ink-3">
            <span>提炼支线结论至主干（{synthText.trim().length}/500）</span>
            <button type="button" className="underline" onClick={() => setSynthOpen(false)}>取消</button>
          </div>
          <textarea rows={2} maxLength={500} value={synthText} onChange={(e) => setSynthText(e.target.value)}
            placeholder="仅写关键结论与依据，勿粘贴整段排查过程…"
            className="w-full border border-line bg-surface px-2 py-1 text-[12px] text-ink"/>
          <div className="flex justify-end">
            <button type="submit" disabled={synthBusy || synthText.trim().length < 1 || synthText.trim().length > 500}
              className="border border-line bg-accent px-2 py-0.5 text-[12px] text-white disabled:opacity-40">
              回流至主干
            </button>
          </div>
        </form>
      )}
      {xrayOpen && (
        <section className="border-b border-line bg-surface-2 px-3 py-2 text-[11px] text-ink-2 space-y-1" aria-label="上下文透视面板">
          <div className="flex items-center justify-between">
            <b className="text-ink">上下文透视（仅元数据）</b>
            <button type="button" className="underline text-ink-3" onClick={() => setXrayOpen(false)}>关闭</button>
          </div>
          {!xrayData ? <p className="text-ink-3">加载中…</p>
            : xrayData.__error ? <p className="danger">{xrayData.__error}</p>
            : !attention ? <p className="text-ink-3">暂无注入记录。</p>
            : <>
              <div className="flex flex-wrap gap-2">
                {Array.isArray(attention.layers) && attention.layers.map((l: any) => (
                  <span key={l.tier} className="border border-line bg-surface px-1 py-0.5">{l.tier}: {l.tokens} tok</span>
                ))}
                {attention.cacheReadTokens !== null && <span className="border border-line bg-surface px-1 py-0.5">缓存读: {attention.cacheReadTokens}</span>}
              </div>
              <div className="truncate">保留链：{(attention.keptChains ?? []).join(', ') || '—'}</div>
              {(attention.droppedChains ?? []).length > 0 && <div className="truncate text-[#b3261e]">裁剪链：{attention.droppedChains.join(', ')}</div>}
            </>}
        </section>
      )}
      {provOpen && provData && (
        <section className="border-b border-line bg-surface-2 px-3 py-2 text-[11px] text-ink-2 space-y-1 max-h-[160px] overflow-auto" aria-label="来源证据面板">
          <div className="flex items-center justify-between">
            <b className="text-ink">账本硬来源（{provData.items.length}）</b>
            <button type="button" className="underline text-ink-3" onClick={() => setProvOpen(false)}>关闭</button>
          </div>
          {provData.items.length === 0 ? <p className="text-ink-3">无登记证据。</p> : provData.items.map((ev: any) => (
            <div key={ev.id} className="border border-line bg-surface px-1.5 py-1 break-all">
              <div>{ev.path}</div>
              <div className="text-ink-3">sha256: {ev.sha256} · {ev.producedBy}</div>
            </div>
          ))}
        </section>
      )}
      {finding && <ChatFind stream={streamRef} items={items} close={closeFind}/>}
      <div className="stream-frame">
        <div className="stream" tabIndex={0} role="log" aria-label="消息流" ref={streamRef} onScroll={onScroll}>
          {!items.length && phase==='idle' && <div className="welcome">
            <div className="welcome-mark"><Mark size={38}/></div>
            <h2>{link!=='up' ? '等待连接' : sessionId ? (view==='priestess'?'博士，我在。':'博士，今天从哪里开始？') : '尚未打开会话'}</h2>
            <p>{link!=='up' ? '连接恢复后即可发送消息。' : sessionId ? '直接输入，或选一项填入草稿' : '点击上方的新建会话按钮开始。'}</p>
            {link==='up' && sessionId && <div className="starters">
              {(view==='priestess' ? [
                ['clock','回顾今天的工作','帮我回顾今天做了什么，哪些事还需要我决定？'],
                ['sticky','整理一段想法','陪我梳理一下这个想法，先听我说完，再一起推敲。'],
                ['calendar','安排明天的日程','结合已有提醒，帮我安排明天的日程，先给我一份草案。'],
              ] as const : [
                ['list','梳理当前进展','总结当前工作的进展，列出尚未解决的问题和下一步建议。'],
                ['book','对比文献与证据','请对比这些文献的研究方法、结论与局限，标明每条结论的依据。'],
                ['report','分析实验数据','请检查实验数据的质量与异常值，并给出可复现的分析步骤。'],
              ] as const).map(([icon,label,prompt])=><button type="button" key={label} title={prompt}
                disabled={locked || !!text || !!quote || !!forkTarget} onClick={()=>{
                  setText(prompt)
                  inputRef.current?.focus()
                }}>
                <Icon name={icon} size={17}/>{label}<Icon name="return" size={14}/>
              </button>)}
            </div>}
          </div>}
          {items.map(renderItem)}
          {phase==='running' && (
            <div className="flex items-center gap-2 text-[12px] min-w-0" role="status">
              <p className="muted truncate min-w-0">正在{activeToolLabel || '处理'}…</p>
              {toolTrail.length > 0 && (
                <details className="shrink-0 text-ink-3">
                  <summary className="cursor-pointer select-none">工具 {toolTrail.length}</summary>
                  <ul className="mt-1 space-y-0.5 text-[11px]">
                    {toolTrail.map((t) => (
                      <li key={t.callId} className="truncate max-w-[240px]">
                        {t.status === 'running' ? '●' : t.status === 'ok' ? '✓' : '!'} {t.label}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}
        </div>
        <SelectionQuote key={sessionId} stream={streamRef} onQuote={setQuote} onFork={canForkInHeader ? startFork : undefined}/>
      </div>
      <div className="chat-tools">
        <RelayControl key={sessionId} sessionId={sessionId} mutate={mutate} draft={text} extras={extras} disabled={locked}/>
        {route.label && <span className="route-label" title={route.url?.host || route.current?.model}>
          <Icon name={route.local?'devices':'cloud'} size={15}/>{route.label}
        </span>}
        {away && <button className="jump-latest" aria-label="回到最新" data-unread={unread} onClick={jump}>
          <Icon name="send" size={15}/>{unread?'有新消息':'回到最新'}
        </button>}
      </div>
      <form className="composer" onSubmit={submit}>
        {!!paletteItems.length && <div role="listbox" className="palette" id="command-options" aria-label="命令建议">
          {paletteItems.map((c,i)=><button key={c.value} id={'command-option-'+i} role="option" tabIndex={-1}
            title={[c.value.trim(),c.args,c.detail].filter(Boolean).join('　')} onMouseDown={e=>e.preventDefault()}
            aria-selected={i===paletteSelClamped} type="button" onClick={()=>pickCommand(c)}>
            <b>{c.label}</b><span>{c.detail}</span>
            {c.args && <small>{c.args}</small>}
          </button>)}
        </div>}
        {forkTarget && (
          <div className="draft-quote">
            <details>
              <summary title="展开或收起分叉摘录">
                <Icon name="switch" size={14}/><b>从 #{forkTarget.atSeq} 开{forkMode === 'workspace-write' ? '写分叉' : '只读分叉'}</b>
                <span className="truncate">{forkTarget.text}</span>
              </summary>
              <p>{forkTarget.text}</p>
            </details>
            <div className="flex items-center gap-1 shrink-0" role="group" aria-label="分叉模式">
              <button type="button" className={`border px-1.5 py-0.5 text-[11px] ${forkMode === 'readonly-think' ? 'border-accent bg-accent-faint text-ink font-semibold' : 'border-line text-ink-3'}`}
                onClick={() => setForkMode('readonly-think')}>只读推演</button>
              <button type="button" className={`border px-1.5 py-0.5 text-[11px] ${forkMode === 'workspace-write' ? 'border-accent bg-accent-faint text-ink font-semibold' : 'border-line text-ink-3'}`}
                onClick={() => setForkMode('workspace-write')}>写分叉</button>
            </div>
            <button className="icon-btn" type="button" aria-label="取消分叉" title="取消分叉" onClick={()=>{ setForkMode('readonly-think'); updateDraft({forkTarget:undefined}) }}><Icon name="close" size={15}/></button>
          </div>
        )}
        {quote && <DraftQuote key={sessionId} quote={quote} remove={()=>setQuote()}/>}
        {!!files.length && <div className="attachments">{files.map(f=><button type="button" key={f.path} title={'移除 '+f.name}
          onClick={()=>setFiles(files.filter(a=>a!==f))}><span className="truncate">{f.name}</span><Icon name="close" size={14}/></button>)}</div>}
        {error && <p className="danger" role="alert">{error}</p>}
        {commandConflict && <p className="muted">请先移除{extras}，再使用命令。</p>}
        <textarea ref={inputRef} rows={2} value={text} aria-label="消息输入"
          placeholder={phase === 'running' ? '运行中：输入内容可插话纠偏，Enter 发送…' : forkTarget ? '输入新分支的首句提问…' : '给 '+personaName+' 发消息…'}
          aria-autocomplete="list" aria-controls={paletteItems.length?'command-options':undefined}
          aria-activedescendant={paletteItems.length?'command-option-'+paletteSelClamped:undefined}
          onBlur={()=>setPaletteDismissed(true)}
          disabled={!sessionId} onChange={e=>{setText(e.target.value);setPaletteSel(0);setPaletteDismissed(false)}} onKeyDown={onKeyDown}
          onPaste={e=>{
            const image = [...e.clipboardData.files].find(f=>f.type.startsWith('image/'))
            if (!image || locked) return
            e.preventDefault()
            void attach(async()=>{
              const base64 = await new Promise((resolve,reject)=>{
                const reader = new FileReader()
                reader.onload=()=>resolve(reader.result)
                reader.onerror=()=>reject(reader.error)
                reader.readAsDataURL(image)
              })
              return window.voidia.saveClipboardImage({base64,mimeType:image.type})
            })
          }}/>
        <div className="composer-actions">
          <button type="button" className="icon-btn" aria-label="添加附件" title="添加附件" disabled={locked}
            onClick={()=>attach(()=>window.voidia.pickFiles())}><Icon name="attach"/></button>
          <button type="button" className="icon-btn" aria-label="命令" title="命令" disabled={locked || !!text || !!extras}
            onClick={()=>{setText('/');setPaletteSel(0);setPaletteDismissed(false);inputRef.current?.focus()}}><Icon name="slash"/></button>
          {staging ? <span className="spacer">正在添加…</span> :
            <ComposerChoices key={sessionId} sessionId={sessionId} model={model} mutate={mutate}
              catalog={catalog} refreshProjects={refreshProjects} disabled={locked}
              dismissPalette={()=>setPaletteDismissed(true)} focusInput={()=>inputRef.current?.focus()}/>}
          {phase === 'running' && (
            <button className="border border-line bg-accent px-2 py-1 text-[12px] text-white disabled:opacity-40 shrink-0" type="submit"
              aria-label="纠偏" title="插入纠偏（工具执行中会自动排队等待完成）" disabled={!canSteer}>
              纠偏
            </button>
          )}
          {phase!=='idle' ? <button className="send" type="button" aria-label="中止" title="中止当前回合" disabled={link!=='up'} onClick={abort}><Icon name="stop"/></button>
            : <button className="send" type="submit" aria-label="发送" title={sending?'正在提交…':'Enter 发送，Shift+Enter 换行'} disabled={!canSend}><Icon name="send"/></button>}
        </div>
      </form>
    </aside>
  )
}
