/**
 * COMMS 对话列（React 渲染层）：消息流 + 审批卡片 + 运行中纠偏 + 多分支切换/回流 + 透视 + 中止。
 */

import { useCallback, useEffect, useRef, useState, type FormEvent, type JSX, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Icon,Mark } from './Icon'
import { MergeMargin } from './Companion'
import { Seal } from './Presence'
import { ComposerChoices, modelRoute, type ChoiceProps } from './ComposerChoices'
import { PolicyCapsule } from './PolicyCapsule'
import { RelayControl } from './RelayControl'
import { ChatMessage, DraftQuote, SelectionQuote, type ForkQuote, type Quote } from './ChatMessage'
import { ChatFind } from './ChatFind'
import { ConfirmDialog } from './ConfirmDialog'
import { useChatScroll } from '../lib/useChatScroll'
import { composeReply } from '../lib/chatText'
import { ResearchPicks,type ContextProps } from './ResearchPicks'
import { composeResearch,confirmPicks,consumeBasket,type Basket } from '../lib/contextPicks'
import { completedAnswer } from '../lib/neuralView'
import { useComms, type ApprovalDecision, type ApprovalInfo, type ChatItem, type DraftTaskInfo } from '../lib/useComms'
import { canGrantApproval, riskTierOfApproval, type EffectivePolicyData } from '../lib/policy'
import { WorkspaceDriftCard } from './WorkspaceDriftCard'
import type { SessionRow } from '../lib/projects'
import { suggestions, type Suggestion } from '../lib/suggestions'
import { droppedPaths,workspaceDrag } from '../lib/files'
import type { Submit } from '../lib/workspace'

interface CommsPanelProps extends Pick<ChoiceProps,'model'|'mutate'|'catalog'|'refreshProjects'> {
  scene?:import('../lib/workbench').Scene
  research?:ContextProps
  disabled: boolean
  changing?: boolean
  send: Submit
  session?: SessionRow
  sessions?: SessionRow[]
  canCreate: boolean
  focusRequest?: {sessionId:string; showProgress?:boolean}
  onNew: ()=>void
  onSwitch: ()=>void
  view: 'prts' | 'priestess'
  link: 'up' | 'down' | 'retry'
  sessionId?: string | null
  comms?: ReturnType<typeof useComms>
  drafts?: Record<string, Draft>
  setDrafts?: React.Dispatch<React.SetStateAction<Record<string, Draft>>>
  canvasLayoutSupported?: boolean
  onOpenSynapse?: () => void
  microFromCanvas?: boolean
  onReturnToCanvas?: () => void
  policy?: EffectivePolicyData
  onOpenPolicy?: () => void
}

const LEVEL_CLASS: Record<string, string> = {
  info: 'stream-note stream-note-info',
  warn: 'stream-note stream-note-warn',
  err: 'stream-note stream-note-err',
}

function ApprovalCard({ ap, busy, onDecide }: { ap: ApprovalInfo; busy: boolean; onDecide: (decision: ApprovalDecision, options?: { ttlMs?: number; feedback?: string; narrowedScope?: string }) => void }): JSX.Element {
  const [now, setNow] = useState(() => Date.now())
  const [feedback, setFeedback] = useState('')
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
  const risk = riskTierOfApproval(ap)
  const grantable = canGrantApproval(ap)
  const narrowed = typeof ds?.narrowedScope === 'string' ? ds.narrowedScope : ''
  const metaParts: string[] = []
  if (ds?.digestShort) metaParts.push(`args ${ds.digestShort}`)
  if (typeof ds?.stepNo === 'number') metaParts.push(`step ${ds.stepNo}`)
  if (typeof ds?.taskRevision === 'number') metaParts.push(`rev ${ds.taskRevision}`)
  const narrowOption = narrowed !== '' ? { narrowedScope: narrowed } : undefined
  return (
    <div className="approval box" role="alertdialog" tabIndex={-1} aria-label="需要批准一次操作">
      <div className="approval-head">
        <span className="approval-eyebrow">操作审批</span>
        <span role="timer" className={`approval-timer${left > 0 ? '' : ' overdue'}`}>{left > 0 ? `${left}s` : '已超过 30 秒 · 仍不会自动放行'}</span>
      </div>
      <h2 className="approval-title">{headline}</h2>
      <div className="approval-meta">
        <span className="approval-chip approval-tool">{ap.tool}</span>
        <span className={`approval-risk risk-${risk.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`} data-risk={risk}>风险级 {risk}</span>
        <span className="approval-grant-note">{grantable ? '可签发本会话或限时授权' : '仅单次允许 · 不产生持久授权'}</span>
      </div>
      <div className="approval-section">
        <div className="approval-section-label">请求原因</div>
        <p className="approval-reason">{reason}</p>
      </div>
      {scope.length > 0 ? (
        <div className="approval-scopes">
          {scope.map((c) => (
            <span key={c} className="approval-chip">{c}</span>
          ))}
        </div>
      ) : null}
      {narrowed !== '' ? (
        <div className="approval-narrowed" data-testid="approval-narrowed-scope">自动收窄范围：<code>{narrowed}</code></div>
      ) : null}
      {consequence !== '' ? (
        <div className="approval-consequence">{consequence}</div>
      ) : null}
      {metaParts.length > 0 ? (
        <div className="approval-digest">{metaParts.map((m) => <span key={m}>{m}</span>)}</div>
      ) : null}
      <div className="approval-feedback">
        <label htmlFor={`approval-feedback-${ap.callId}`}>拒绝纠偏说明（选填）</label>
        <input id={`approval-feedback-${ap.callId}`} aria-label="拒绝纠偏说明" value={feedback} maxLength={500}
          disabled={busy} onChange={(e) => setFeedback(e.target.value)}
          placeholder="例如：不要删除该文件，改用追加写入"
          className="approval-input"/>
      </div>
      <div className="approval-foot">
        <span className="approval-hint">Y 单次允许 · N 拒绝 · 本会话/持久授权可在「权限与工具」一键吊销 · 倒计时仅展示，不自动放行</span>
        <div className="approval-actions">
          <button type="button" disabled={busy}
            onClick={() => onDecide('deny', feedback.trim() !== '' ? { feedback: feedback.trim() } : undefined)}
            className="comms-btn comms-btn-secondary">拒绝</button>
          <button type="button" disabled={busy} onClick={() => onDecide('allow-once', narrowOption)}
            className="comms-btn comms-btn-primary">允许一次</button>
          {grantable && (
            <button type="button" disabled={busy} onClick={() => onDecide('allow-session', narrowOption)}
              className="comms-btn comms-btn-secondary">本会话允许</button>
          )}
          {grantable && (
            <button type="button" disabled={busy}
              onClick={() => onDecide('allow-grant', { ttlMs: 30 * 60_000, ...(narrowed !== '' ? { narrowedScope: narrowed } : {}) })}
              className="comms-btn comms-btn-secondary">持久授权 30 分</button>
          )}
        </div>
      </div>
    </div>
  )
}

function DraftTaskCard({ task, busy, onApprove, onDismiss }: { task: DraftTaskInfo; busy: boolean; onApprove: () => void; onDismiss: () => void }): JSX.Element {
  return (
    <div className="draft-task-card box" data-testid="draft-task-card" role="group" aria-label="待批准任务草案">
      <div className="approval-head">
        <span className="approval-eyebrow">任务草案</span>
        <span className="approval-grant-note">模型提出 · 待博士批准</span>
      </div>
      <h2 className="approval-title">{task.title || '未命名任务'}</h2>
      {task.objective !== '' && <p className="approval-reason">{task.objective}</p>}
      <div className="approval-foot">
        <span className="approval-hint">批准后激活并绑定当前会话；模型不能自行批准。</span>
        <div className="approval-actions">
          <button type="button" disabled={busy} onClick={onDismiss}
            className="comms-btn comms-btn-secondary">稍后处理</button>
          <button type="button" disabled={busy} onClick={onApprove} aria-label="批准并开工"
            className="comms-btn comms-btn-primary">批准并开工</button>
        </div>
      </div>
    </div>
  )
}

type Attachment = {path:string;name:string;kind:string;mimeType:string}
type Draft = {text:string;files:Attachment[];quote?:Quote;forkTarget?:ForkQuote;basket?:Basket}

export type CommsDraft = Draft
export type { Attachment as CommsAttachment }

export function CommsPanel({ scene, research, disabled, changing = false, model, mutate, send, catalog, refreshProjects, session, sessions=[], canCreate, focusRequest, onNew, onSwitch, view, link, sessionId, comms: liftedComms, drafts: liftedDrafts, setDrafts: liftedSetDrafts, canvasLayoutSupported = false, onOpenSynapse, microFromCanvas = false, onReturnToCanvas, policy, onOpenPolicy }: CommsPanelProps): JSX.Element {
  const localComms = useComms(liftedComms ? null : sessionId)
  const {
    items, phase, activeToolLabel, toolTrail, graph, branchId, branches, setBranch, frozenBranches, setBranchFrozen,
    answer, abort, steer, forkFrom, synthesizeToMain,
    driftBlock, setDriftBlock, clearDriftBlock, resolveDrift, upgradeBranchToWrite, cleanupWorktree,
    readonlyBlocked, clearReadonlyBlocked,
    draftTask, clearDraftTask,
  } = liftedComms ?? localComms
  const activeBranchMeta = branches.find((b) => b.branchId === branchId)
  const frozen = frozenBranches.has(branchId)
  const canMerge = branchId !== 'main' && !frozen && !frozenBranches.has('main') &&
    graph?.nodes?.some(n=>n.branchId===branchId && completedAnswer(n)!==null)
  const [localDrafts,setLocalDrafts] = useState<Record<string,Draft>>({})
  const drafts = liftedDrafts ?? localDrafts
  const setDrafts = liftedSetDrafts ?? setLocalDrafts
  const {text,files,quote,forkTarget,basket} = drafts[sessionId] ?? {text:'',files:[]}
  const target={session:sessionId,project:research?.project,branch:branchId}
  const [sending,setSending] = useState(false)
  const submitting = useRef(false)
  const [dropping,setDropping] = useState(false)
  const [staging,setStaging] = useState(false)
  const [error,setError] = useState('')
  const {streamRef,jump,onScroll,away,unread} = useChatScroll(sessionId,items)
  const restored=useRef<typeof scene>(null)
  useEffect(()=>{
    if(!scene || scene===restored.current || scene.session!==sessionId || scene.branch!==branchId || !items.length) return
    if(phase==='awaiting-approval' || scene.mode==='closed'){restored.current=scene;return}
    const frame=requestAnimationFrame(()=>{
      const stream=streamRef.current
      if(!stream?.clientHeight) return
      restored.current=scene
      stream.scrollTop=scene.chatTop??stream.scrollHeight
      onScroll()
    })
    return ()=>cancelAnimationFrame(frame)
  },[scene,sessionId,branchId,items,phase])
  const [finding,setFinding] = useState(false)

  // On-demand context.xray, provenance, snapshots, and synthesis drawer states.
  const [xrayOpen, setXrayOpen] = useState(false)
  const [xrayData, setXrayData] = useState<any>(null)
  const [provOpen, setProvOpen] = useState(false)
  const [provData, setProvData] = useState<{ taskId: string | null; items: any[] } | null>(null)
  const [synthOpen, setSynthOpen] = useState(false)
  const [modelMenuSignal, setModelMenuSignal] = useState(0)
  const [modelMenuOpen, setModelMenuOpen] = useState(false)
  const dismissPalette = useCallback(() => setPaletteDismissed(true), [])
  const focusInput = useCallback(() => inputRef.current?.focus(), [])
  const [synthText, setSynthText] = useState('')
  const [synthBusy, setSynthBusy] = useState(false)
  const [pendingUndoSnapshot, setPendingUndoSnapshot] = useState<string | null>(null)
  useEffect(()=>{setSynthOpen(false);setSynthText('')},[branchId])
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
    setPendingUndoSnapshot(null)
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
    setPendingUndoSnapshot(snapshotId)
  }, [provData?.taskId])

  const confirmUndoSnapshot = useCallback(() => {
    if (!pendingUndoSnapshot || !provData?.taskId) { setPendingUndoSnapshot(null); return }
    const snapshotId = pendingUndoSnapshot
    setPendingUndoSnapshot(null)
    mutate('workspace.undo', { taskId: provData.taskId, snapshotId }, (err) => {
      if (err) setError(err)
    })
  }, [pendingUndoSnapshot, provData?.taskId, mutate])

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
  const personaName = view === 'priestess' ? '普瑞赛斯' : 'Voidia'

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
        if (answering !== ap.callId) { setAnswering(ap.callId); answer(ap.callId, 'allow-once') }
      } else if (e.key === 'n' || e.key === 'N') {
        e.preventDefault()
        if (answering !== ap.callId) { setAnswering(ap.callId); answer(ap.callId, 'deny') }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [items, answering, answer, sessionId, link])

  // Idle send lock vs running full-duplex steer capability.
  const locked = disabled || sending || staging || link !== 'up' || phase !== 'idle'
  const extras = [quote && '引用', files.length>0 && '附件',basket && '研究资料'].filter(Boolean).join('和')
  const paletteOpen = !locked && !extras && !forkTarget && !paletteDismissed
  const paletteItems = paletteOpen ? suggestions(text,sessions,sessionId) : []
  const commandConflict = !!extras && text.trim().startsWith('/')
  const canSend = !locked && !frozen && !frozenBranches.has(forkTarget?.branchId) && !commandConflict && !(forkTarget && basket) && text.trim() !== '' && text.trim() !== '/'
  const canSteer = !frozen && !!sessionId && link === 'up' && !changing && !sending && !staging && phase === 'running'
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
        const excerpt=basket?confirmPicks(localStorage,research?.directory,target,basket):''
        const raw = composeResearch(text,quote?.text,excerpt)
        const opts=branchId !== 'main' ? { branch: branchId } : undefined
        await send(raw, files.length ? files : undefined,basket?{...opts,expectedSession:sessionId}:opts)
      }
      jump()
      setFinding(false)
      setDrafts(d=>{
        const next=consumeBasket(d[submittedSession],submittedDraft)
        return next===d[submittedSession]?d:{...d,[submittedSession]:next}
      })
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
          retryFromDraft:!!basket,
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
    if (synthBusy || locked || !canMerge) return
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
        onFork={!frozen && !frozenBranches.has(it.branchId) && phase==='idle' && link==='up' ? startFork : undefined}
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
          onDecide={(decision, options) => { setAnswering(ap.callId); answer(ap.callId, decision, options) }}
        />
      )
    }
    return (
      <div key={it.id} className={LEVEL_CLASS[it.level ?? 'info']}>
        {it.text}
      </div>
    )
  }

  const attention = xrayData?.attention
  const route = modelRoute(model,sessionId)
  const canForkInHeader = !frozen && link === 'up' && phase === 'idle'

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
      else if (forkTarget && e.key==='Escape') {e.preventDefault();setForkMode('readonly-think');updateDraft({forkTarget:undefined})}
      else if (quote && e.key==='Escape') {e.preventDefault();setQuote()}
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
            title={'切换到'+(view==='prts'?'普瑞赛斯':'Voidia')+'的独立频道 · Ctrl+Shift+P'}>
            <Seal view={view} size={24} active={phase==='running'}/>{personaName}<Icon name="switch" size={14}/>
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
          disabled={!sessionId || link!=='up'} onClick={openXray}><Icon name="xray" size={16}/></button>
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
        <div className="branch-strip" role="region" aria-label="对话分支">
          <div className="branch-pills" role="group" aria-label="切换分支">
            {branches.map((b) => (
              <button key={b.branchId} type="button" data-chat-branch={b.branchId} aria-pressed={b.branchId===branchId}
                disabled={locked || synthBusy} onClick={() => setBranch(b.branchId)}
                className="branch-pill">
                <span className="truncate">{b.branchId === 'main' ? '主干' : b.branchId}{frozenBranches.has(b.branchId) ? ' · 已冻结' : ''}</span>
              </button>
            ))}
          </div>
          {((!frozen && branchId !== 'main' && activeBranchMeta?.forkMode === 'readonly-think') ||
            (!frozen && activeBranchMeta?.worktreePath) || canMerge) && (
            <div className="branch-actions">
              {!frozen && branchId !== 'main' && activeBranchMeta?.forkMode === 'readonly-think' && (
                <>
                  <button type="button" className="branch-action"
                    onClick={() => void upgradeBranchToWrite(branchId).catch((e) => setError(e instanceof Error ? e.message : String(e)))}>
                    升级为写分叉
                  </button>
                  <button type="button" className="branch-action"
                    onClick={() => void upgradeBranchToWrite(branchId, true).catch((e) => setError(e instanceof Error ? e.message : String(e)))}>
                    升级并建工作树
                  </button>
                </>
              )}
              {!frozen && activeBranchMeta?.worktreePath && (
                <span className="branch-wt" title={activeBranchMeta.worktreePath}>
                  <span>WT{activeBranchMeta.worktreeReclaimSuggested ? ' · 建议回收' : ''}</span>
                  <button type="button" className="link" onClick={() => void cleanupWorktree(branchId).catch((e) => setError(e instanceof Error ? e.message : String(e)))}>
                    回收工作树
                  </button>
                </span>
              )}
              {canMerge && (
                <button type="button" className="branch-action branch-merge" aria-expanded={synthOpen}
                  onClick={() => setSynthOpen((v) => !v)}>
                  提炼回主干
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {frozen && <div className="comms-banner">
        <span className="truncate">此分支已在本机冻结，草稿仍保留。</span>
        <button type="button" className="link" onClick={() => {
          try { setBranchFrozen(branchId,false) } catch { setError('无法更新本机冻结状态') }
        }}>解冻分支</button>
      </div>}
      {!frozen && forkTarget && frozenBranches.has(forkTarget.branchId) && <p className="muted">分叉来源已冻结，请先解冻或取消分叉。</p>}
      {!frozen && readonlyBlocked && branchId !== 'main' && (
        <div className="comms-banner comms-banner-warn" role="alert">
          <span className="truncate">{readonlyBlocked}</span>
          <button type="button" className="btn-xs" onClick={() => void upgradeBranchToWrite(branchId).catch((e) => setError(e instanceof Error ? e.message : String(e)))}>升级为写分叉</button>
          <button type="button" className="btn-xs" onClick={() => void upgradeBranchToWrite(branchId, true).catch((e) => setError(e instanceof Error ? e.message : String(e)))}>升级并建工作树</button>
          <button type="button" className="btn-xs" onClick={clearReadonlyBlocked}>关闭</button>
        </div>
      )}
      {driftBlock && !frozenBranches.has(driftBlock.branchId) && (
        <WorkspaceDriftCard
          drift={driftBlock}
          onResolve={resolveDrift}
          onDismiss={clearDriftBlock}
          onRetry={async () => {
            await send(driftBlock.text, driftBlock.attachments, driftBlock.branchId !== 'main' ? { branch: driftBlock.branchId } : undefined)
          }}
        />
      )}
      {synthOpen && canMerge && (
        <form className="comms-drawer" onSubmit={handleSynthSubmit}>
          <div className="comms-drawer-head">
            <span>提炼支线结论至主干（{synthText.trim().length}/500）</span>
            <button type="button" className="link" onClick={() => setSynthOpen(false)}>取消</button>
          </div>
          <MergeMargin session={sessionId} branch={branchId} answers={new Set<number>(graph.nodes.filter(n=>n.branchId===branchId)
            .map(completedAnswer).filter(seq=>seq!==null).slice(-20))}/>
          <textarea rows={2} maxLength={500} value={synthText} onChange={(e) => setSynthText(e.target.value)}
            placeholder="仅写关键结论与依据，勿粘贴整段排查过程…"
            className="comms-drawer-input"/>
          <div className="comms-drawer-foot">
            <button type="submit" disabled={locked || synthBusy || synthText.trim().length < 1 || synthText.trim().length > 500}
              className="comms-btn comms-btn-primary">
              回流至主干
            </button>
          </div>
        </form>
      )}
      {xrayOpen && (
        <section className="comms-drawer" aria-label="上下文透视面板">
          <div className="comms-drawer-head">
            <b>上下文透视（仅元数据）</b>
            <button type="button" className="link" onClick={() => setXrayOpen(false)}>关闭</button>
          </div>
          {!xrayData ? <p className="muted">加载中…</p>
            : xrayData.__error ? <p className="danger">{xrayData.__error}</p>
            : !attention ? <p className="muted">暂无注入记录。</p>
            : <>
              <div className="comms-drawer-chips">
                {Array.isArray(attention.layers) && attention.layers.map((l: any) => (
                  <span key={l.tier} className="approval-chip">{l.tier}: {l.tokens} tok</span>
                ))}
                {attention.cacheReadTokens !== null && <span className="approval-chip">缓存读: {attention.cacheReadTokens}</span>}
              </div>
              <div className="truncate">保留链：{(attention.keptChains ?? []).join(', ') || '—'}</div>
              {(attention.droppedChains ?? []).length > 0 && <div className="truncate danger">裁剪链：{attention.droppedChains.join(', ')}</div>}
            </>}
        </section>
      )}
      {provOpen && provData && (
        <section className="comms-drawer comms-drawer-scroll" aria-label="来源证据面板">
          <div className="comms-drawer-head">
            <b>账本硬来源（{provData.items.length}）</b>
            <button type="button" className="link" onClick={() => setProvOpen(false)}>关闭</button>
          </div>
          {provData.items.length === 0 ? <p className="muted">无登记证据。</p> : provData.items.map((ev: any) => (
            <div key={ev.id} className="comms-evidence-row">
              <div>{ev.path}</div>
              <div className="muted">sha256: {ev.sha256} · {ev.producedBy}</div>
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
          {draftTask && (
            <DraftTaskCard
              task={draftTask}
              busy={disabled || changing || link !== 'up'}
              onDismiss={clearDraftTask}
              onApprove={() => mutate('task.approve', { taskId: draftTask.id, sessionId, expectedRevision: draftTask.revision }, (err) => {
                if (err) setError(err)
                else clearDraftTask()
              })}
            />
          )}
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
        <PolicyCapsule key={'policy:'+sessionId} sessionId={sessionId} policy={policy} disabled={locked} mutate={mutate} onOpenPolicy={onOpenPolicy}/>
        <RelayControl key={sessionId} sessionId={sessionId} mutate={mutate} draft={text} extras={extras} disabled={locked}/>
        {route.label && <button type="button" className="route-label" disabled={locked}
          aria-haspopup="true" aria-expanded={modelMenuOpen}
          title={(route.url?.host || route.current?.model || route.label) + ' · 点击切换模型或路由'}
          onClick={() => setModelMenuSignal((n) => n + 1)}>
          <Icon name={route.local?'devices':'cloud'} size={15}/><span>{route.label}</span>
        </button>}
        {away && <button className="jump-latest" aria-label="回到最新" data-unread={unread} onClick={jump}>
          <Icon name="send" size={15}/>{unread?'有新消息':'回到最新'}
        </button>}
      </div>
      <form className="composer" onSubmit={submit}>
        <ResearchPicks key={JSON.stringify([view,sessionId,branchId,research?.project])} {...research}
          target={target} query={text} manual={quote?.text} enabled={!locked&&!frozen&&!forkTarget} disabled={sending}
          basket={basket} update={basket=>updateDraft({basket})} report={setError}/>
        {forkTarget && basket && <p className="muted">请先移除研究资料，再创建分叉。</p>}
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
            <div className="fork-mode-switch" role="group" aria-label="分叉模式">
              <button type="button" aria-pressed={forkMode === 'readonly-think'}
                onClick={() => setForkMode('readonly-think')}>只读推演</button>
              <button type="button" aria-pressed={forkMode === 'workspace-write'}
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
              dismissPalette={dismissPalette} focusInput={focusInput}
              modelMenuSignal={modelMenuSignal} onModelMenuChange={setModelMenuOpen}/>}
          {phase === 'running' && (
            <button className="comms-btn comms-btn-primary steer-btn" type="submit"
              aria-label="纠偏" title="插入纠偏（工具执行中会自动排队等待完成）" disabled={!canSteer}>
              纠偏
            </button>
          )}
          {phase!=='idle' ? <button className="send" type="button" aria-label="中止" title="中止当前回合" disabled={link!=='up'} onClick={abort}><Icon name="stop"/></button>
            : <button className="send" type="submit" aria-label="发送" title={sending?'正在提交…':'Enter 发送，Shift+Enter 换行'} disabled={!canSend}><Icon name="send"/></button>}
        </div>
      </form>
      {pendingUndoSnapshot && (
        <ConfirmDialog
          title="撤回工作区快照"
          message={`确认将工作区撤回至快照 ${pendingUndoSnapshot}？`}
          detail="已提交的外部不可逆动作仍会被拦截。"
          confirmLabel="确认撤回"
          danger
          busy={disabled || changing}
          onConfirm={confirmUndoSnapshot}
          onCancel={() => setPendingUndoSnapshot(null)}
        />
      )}
    </aside>
  )
}
