/**
 * COMMS 对话流状态 hook（React 渲染层）。
 *
 * 消费 Owner Protocol v2 / v2.2 直出推送（src/shared/v2-push.ts）：
 * - 优先拉取 session.graph 还原多分支、预览、工具折叠计数与快照锚点；v2.1 服务端回退 transcript。
 * - 运行中追踪全部工具活动（toolTrail），activeToolLabel 仅反映仍在运行中的工具；
 *   工具完成立即清 activeToolLabel，回合结束清空 toolTrail（兼容既有 E2E）。
 * - 支持 turn.steered（立即重采/工具完成后生效）、session.fork 与 branch.synthesize。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { toolActivityLabel, webActivityLabel } from './chatText'
import { branchFreezeKey, completedAnswer, mergeSources, readFrozenBranches } from './neuralView'
import type { GraphNode } from './canvasLayout'

export interface DecisionSummary {
  headline?: string
  reason?: string
  scope?: string[]
  consequence?: string
  digestShort?: string
  stepNo?: number
  taskRevision?: number
  riskTier?: string
  grantable?: boolean
  narrowedScope?: string
}

export type ApprovalDecision = 'allow-once' | 'allow-session' | 'allow-grant' | 'deny'

export interface DraftTaskInfo {
  id: string
  title: string
  objective: string
  revision: number
}

export interface ApprovalInfo {
  sessionId?: string
  approvalId: string
  callId: string
  tool: string
  capabilities: string[]
  reason: string
  decisionSummary?: DecisionSummary
  shownAt: number
}

export interface BranchSummary {
  branchId: string
  sourceBranchId: string | null
  parentSeq: number | null
  forkMode: 'readonly-think' | 'workspace-write'
  baseSnapshotId?: string | null
  baseWorkspaceFingerprint?: string | null
  worktreePath?: string | null
  worktreeCreatedAtMs?: number | null
  worktreeReclaimSuggested?: boolean
  latestTurnSeq: number
}

export interface WorkspaceDriftDetails {
  sessionId: string
  branchId: string
  baseFingerprint: string
  currentFingerprint: string
  baseSnapshotId: string | null
  baseGitHead: string | null
  isGitRepo: boolean
  activeWorktreeCount: number
  maxWorktrees: number
  availableActions: {
    adoptCurrent: { available: boolean }
    spawnWorktree: { available: boolean; reason?: string }
    undoToBase: { available: boolean; reason?: string }
  }
}

export interface DriftBlockState {
  retryFromDraft?: boolean
  text: string
  attachments?: unknown[]
  branchId: string
  message: string
  details: WorkspaceDriftDetails
  irreversibleActions?: any[]
}

export interface ToolTrailEntry {
  callId: string
  name: string
  label: string
  status: 'running' | 'ok' | 'error' | 'unknown'
}

export interface ChatItem {
  id: string
  role: 'user' | 'assistant' | 'event' | 'approval'
  text: string
  done?: boolean
  level?: 'info' | 'warn' | 'err'
  approval?: ApprovalInfo
  turnId?: string
  branchId?: string
  userSeq?: number
  answerSeq?: number | null
  toolCount?: number
  toolFailedCount?: number
  snapshotId?: string | null
  taintFlags?: string[]
  synthesisMeta?: { sourceBranch: string; sourceSeqs: number[]; evidenceRefs: string[] }
}

export type CommsPhase = 'idle' | 'running' | 'awaiting-approval'

function normalizePhase(value: unknown): CommsPhase {
  return value === 'running' || value === 'awaiting-approval' ? value : 'idle'
}

function graphNodesToItems(graph: any, targetBranch: string): ChatItem[] {
  const branches: any[] = Array.isArray(graph?.branches) ? graph.branches : []
  const allowed = new Map<string, number>()
  let cur: string | null = targetBranch
  const seen = new Set<string>()
  let maxSeq = Number.POSITIVE_INFINITY
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    allowed.set(cur, maxSeq)
    const br = branches.find((b) => b?.branchId === cur)
    if (!br || !br.sourceBranchId) break
    maxSeq = typeof br.parentSeq === 'number' ? br.parentSeq : Number.POSITIVE_INFINITY
    cur = br.sourceBranchId
  }
  const nodes: any[] = Array.isArray(graph?.nodes) ? graph.nodes : []
  const out: ChatItem[] = []
  for (const n of nodes) {
    if (!n || !allowed.has(n.branchId)) continue
    if ((n.userSeq ?? 0) > allowed.get(n.branchId)!) continue
    if (n.kind === 'synthesis') {
      out.push({
        id: `gs-${n.userSeq}`,
        role: 'event',
        level: 'info',
        text: `支线回流（${String(n.synthesisMeta?.sourceBranch ?? '')}）：${String(n.userPreview ?? '')}`,
        branchId: n.branchId,
        userSeq: n.userSeq,
        synthesisMeta: n.synthesisMeta,
        taintFlags: Array.isArray(n.taintFlags) ? n.taintFlags : undefined,
      })
      continue
    }
    if (n.userPreview) {
      out.push({
        id: `gu-${n.branchId}-${n.userSeq}`,
        role: 'user',
        text: String(n.userPreview),
        done: true,
        turnId: n.turnId,
        branchId: n.branchId,
        userSeq: n.userSeq,
      })
    }
    if (n.answerPreview) {
      out.push({
        id: `ga-${n.branchId}-${n.answerSeq ?? n.userSeq}`,
        role: 'assistant',
        text: String(n.answerPreview),
        done: n.status === 'completed' || n.status === 'blocked' || n.status === 'interrupted',
        turnId: n.turnId,
        branchId: n.branchId,
        userSeq: n.userSeq,
        answerSeq: typeof n.answerSeq === 'number' ? n.answerSeq : null,
        toolCount: typeof n.toolCount === 'number' ? n.toolCount : 0,
        toolFailedCount: typeof n.toolFailedCount === 'number' ? n.toolFailedCount : 0,
        snapshotId: typeof n.snapshotId === 'string' ? n.snapshotId : null,
        taintFlags: Array.isArray(n.taintFlags) ? n.taintFlags : undefined,
      })
    }
  }
  return out
}

export interface ForkOptions {
  atSeq: number
  sourceBranch: string
  newBranchId?: string
  anchorNodeId?: string
  quoteText?: string
  initialPrompt?: string
  mode?: 'readonly-think' | 'workspace-write'
}

// A local editing preference shared by the canvas and composer. No journal
// events, conversation content, or changes to server permissions.
function useFrozenBranches(workspaceKey?:string, sessionId?:string | null) {
  const key = workspaceKey && sessionId ? branchFreezeKey(workspaceKey,sessionId) : null
  const [revision,refresh] = useState(0)
  useEffect(() => {
    if (!key) return
    const change = (e:StorageEvent) => { if (e.key === key || e.key === null) refresh(n => n+1) }
    window.addEventListener('storage', change)
    return () => window.removeEventListener('storage', change)
  }, [key])
  const frozenBranches = useMemo(() => {
    try { return readFrozenBranches(key && localStorage.getItem(key)) }
    catch { return new Set<string>() }
  }, [key,revision])
  const setBranchFrozen = useCallback((id:string, frozen:boolean) => {
    if (!key) throw Error('工作区尚未就绪')
    const next = readFrozenBranches(localStorage.getItem(key))
    if (frozen) next.add(id)
    else next.delete(id)
    if (next.size) localStorage.setItem(key,JSON.stringify([...next]))
    else localStorage.removeItem(key)
    refresh(n => n+1)
  }, [key])
  return { frozenBranches, setBranchFrozen }
}

export function useComms(sessionId?: string | null, workspaceKey?: string): {
  items: ChatItem[]
  phase: CommsPhase
  webActivity?: string
  activeToolLabel?: string
  toolTrail: ToolTrailEntry[]
  branchId: string
  branches: BranchSummary[]
  graph: any | null
  draftTask: DraftTaskInfo | null
  clearDraftTask: () => void
  setBranch: (nextBranch: string) => void
  answer: (callId: string, decision: boolean | ApprovalDecision, options?: { ttlMs?: number; feedback?: string; narrowedScope?: string }) => void
  abort: () => void
  steer: (text: string) => Promise<{ mode?: string; duplicate?: boolean }>
  frozenBranches: ReadonlySet<string>
  setBranchFrozen: (id:string, frozen:boolean) => void
  forkFrom: (params: ForkOptions) => Promise<{branchId:string}>
  synthesizeToMain: (summary: string, sourceSeqs?: number[], sourceBranch?:string) => Promise<{nodeId:string}>
  refreshGraph: () => void
  driftBlock: DriftBlockState | null
  setDriftBlock: (next: DriftBlockState | null) => void
  clearDriftBlock: () => void
  resolveDrift: (action: 'upgrade-to-write' | 'adopt-current' | 'spawn-worktree' | 'undo-to-base', opts?: { branchId?: string; createWorktree?: boolean; reason?: string }) => Promise<any>
  upgradeBranchToWrite: (targetBranchId?: string, createWorktree?: boolean) => Promise<any>
  cleanupWorktree: (targetBranchId: string) => Promise<any>
  readonlyBlocked: string | null
  clearReadonlyBlocked: () => void
} {
  const [items, setItems] = useState<ChatItem[]>([])
  const [phase, setPhase] = useState<CommsPhase>('idle')
  const [toolTrail, setToolTrail] = useState<ToolTrailEntry[]>([])
  const [branchId, setBranchId] = useState('main')
  const [branches, setBranches] = useState<BranchSummary[]>([])
  const [graph, setGraph] = useState<any | null>(null)
  const { frozenBranches, setBranchFrozen } = useFrozenBranches(workspaceKey, sessionId)
  const [driftBlock, setDriftBlock] = useState<DriftBlockState | null>(null)
  const [readonlyBlocked, setReadonlyBlocked] = useState<string | null>(null)
  const [draftTask, setDraftTask] = useState<DraftTaskInfo | null>(null)
  const draftQidRef = useRef('')
  const draftPendingRef = useRef(false)
  const seqRef = useRef(0)
  const assistantRef = useRef<string | null>(null)
  const seenSeqRef = useRef<Set<number>>(new Set())
  const branchRef = useRef('main')
  const lastSessionRef = useRef<string | null | undefined>(undefined)
  const loadedFromGraphRef = useRef(false)
  const syncGraphMetaRef = useRef<() => void>(() => {})

  const nextId = useCallback((prefix: string): string => `${prefix}-${++seqRef.current}`, [])
  const refreshGraph = useCallback(() => { syncGraphMetaRef.current() }, [])
  const clearDriftBlock = useCallback(() => setDriftBlock(null), [])
  const clearReadonlyBlocked = useCallback(() => setReadonlyBlocked(null), [])
  const clearDraftTask = useCallback(() => setDraftTask(null), [])

  const setBranch = useCallback((nextBranch: string) => {
    const clean = nextBranch.trim() || 'main'
    if (clean === branchRef.current) return
    branchRef.current = clean
    setBranchId(clean)
    setReadonlyBlocked(null)
    setDriftBlock(null)
  }, [])

  // Reset branch back to main when switching sessions.
  if (lastSessionRef.current !== sessionId) {
    lastSessionRef.current = sessionId
    branchRef.current = 'main'
    if (branchId !== 'main') setBranchId('main')
    if (readonlyBlocked !== null) setReadonlyBlocked(null)
    if (driftBlock !== null) setDriftBlock(null)
  }

  useLayoutEffect(() => {
    assistantRef.current = null
    seenSeqRef.current.clear()
    setToolTrail([])
    let currentTurn: string | undefined
    let disposed = false
    loadedFromGraphRef.current = false
    draftPendingRef.current = false
    draftQidRef.current = ''
    setDraftTask(null)
    setGraph((prev:any) => prev?.sessionId === sessionId ? prev : null)
    setBranches(prev => graph?.sessionId === sessionId ? prev : [])
    setItems((prev) => prev.filter((it) => it.role === 'approval' && (!it.approval?.sessionId || it.approval.sessionId === sessionId)))
    const api = window.voidia
    if (!api) return
    const activeBranch = branchId || 'main'
    branchRef.current = activeBranch
    const qid = sessionId ? `comms-tr-${++seqRef.current}` : ''
    const queryDraftTask = () => {
      if (!sessionId || disposed) return
      const id = `comms-draft-${++seqRef.current}`
      draftQidRef.current = id
      api.query(id, 'tasks')
    }

    let graphRequest = 0
    const syncGraphMeta = async () => {
      if (!sessionId || !loadedFromGraphRef.current || typeof api.sessionGraph !== 'function') return
      const request = ++graphRequest
      try {
        const res = await api.sessionGraph({ sessionId })
        if (disposed || request !== graphRequest || !res?.ok || res.data?.sessionId !== sessionId || !Array.isArray(res.data.branches) || !Array.isArray(res.data.nodes)) return
        setGraph(res.data)
        setBranches(res.data.branches.map((b: any) => ({
          branchId: String(b.branchId),
          sourceBranchId: b.sourceBranchId ? String(b.sourceBranchId) : null,
          parentSeq: typeof b.parentSeq === 'number' ? b.parentSeq : null,
          forkMode: b.forkMode === 'workspace-write' ? 'workspace-write' : 'readonly-think',
          baseSnapshotId: typeof b.baseSnapshotId === 'string' ? b.baseSnapshotId : null,
          baseWorkspaceFingerprint: typeof b.baseWorkspaceFingerprint === 'string' ? b.baseWorkspaceFingerprint : null,
          worktreePath: typeof b.worktreePath === 'string' ? b.worktreePath : null,
          worktreeCreatedAtMs: typeof b.worktreeCreatedAtMs === 'number' ? b.worktreeCreatedAtMs : null,
          worktreeReclaimSuggested: b.worktreeReclaimSuggested === true,
          latestTurnSeq: typeof b.latestTurnSeq === 'number' ? b.latestTurnSeq : 0,
        })))
        const byTurn = new Map<string, any>()
        for (const n of res.data.nodes) {
          if (n && n.kind === 'turn' && typeof n.turnId === 'string' && n.turnId !== '') {
            byTurn.set(n.turnId, n)
          }
        }
        setItems((prev) => {
          let changed = false
          const next = prev.map((it) => {
            if (!it.turnId || (it.role !== 'user' && it.role !== 'assistant')) return it
            const node = byTurn.get(it.turnId)
            if (!node) return it
            const userSeq = typeof node.userSeq === 'number' ? node.userSeq : it.userSeq
            const answerSeq = typeof node.answerSeq === 'number' ? node.answerSeq : it.answerSeq
            const toolCount = typeof node.toolCount === 'number' ? node.toolCount : it.toolCount
            const toolFailedCount = typeof node.toolFailedCount === 'number' ? node.toolFailedCount : it.toolFailedCount
            const snapshotId = typeof node.snapshotId === 'string' ? node.snapshotId : it.snapshotId
            const taintFlags = Array.isArray(node.taintFlags) ? node.taintFlags : it.taintFlags
            if (
              userSeq === it.userSeq
              && answerSeq === it.answerSeq
              && toolCount === it.toolCount
              && toolFailedCount === it.toolFailedCount
              && snapshotId === it.snapshotId
            ) {
              return it
            }
            changed = true
            return { ...it, userSeq, answerSeq, toolCount, toolFailedCount, snapshotId, taintFlags }
          })
          // A canvas merge may target the already-open main branch.
          const present = new Set(prev.map(item => item.id))
          for (const n of res.data.nodes) {
            if (n.kind !== 'synthesis' || n.branchId !== activeBranch || present.has(`gs-${n.userSeq}`)) continue
            next.push(...graphNodesToItems({nodes:[n]},activeBranch))
            changed = true
          }
          return changed ? next : prev
        })
      } catch { /* non-fatal live metadata sync */ }
    }
    syncGraphMetaRef.current = () => { void syncGraphMeta() }

    const loadGraphOrTranscript = async () => {
      if (!sessionId) return
      let loadedFromGraph = false
      if (typeof api.sessionGraph === 'function') {
        try {
          const res = await api.sessionGraph({ sessionId })
          if (disposed) return
          if (res?.ok && res.data?.sessionId === sessionId && Array.isArray(res.data.branches) && Array.isArray(res.data.nodes)) {
            loadedFromGraph = true
            loadedFromGraphRef.current = true
            setGraph(res.data)
            setBranches(res.data.branches.map((b: any) => ({
              branchId: String(b.branchId),
              sourceBranchId: b.sourceBranchId ? String(b.sourceBranchId) : null,
              parentSeq: typeof b.parentSeq === 'number' ? b.parentSeq : null,
              forkMode: b.forkMode === 'workspace-write' ? 'workspace-write' : 'readonly-think',
              baseSnapshotId: typeof b.baseSnapshotId === 'string' ? b.baseSnapshotId : null,
              baseWorkspaceFingerprint: typeof b.baseWorkspaceFingerprint === 'string' ? b.baseWorkspaceFingerprint : null,
              worktreePath: typeof b.worktreePath === 'string' ? b.worktreePath : null,
              worktreeCreatedAtMs: typeof b.worktreeCreatedAtMs === 'number' ? b.worktreeCreatedAtMs : null,
              worktreeReclaimSuggested: b.worktreeReclaimSuggested === true,
              latestTurnSeq: typeof b.latestTurnSeq === 'number' ? b.latestTurnSeq : 0,
            })))
            const mapped = graphNodesToItems(res.data, activeBranch)
            // Paginate session.bodies across nextCursor (up to 4 pages) so >20-turn sessions hydrate in full.
            if (mapped.length > 0 && typeof api.sessionBodies === 'function') {
              const selectors = mapped
                .filter((it) => it.role === 'user' && typeof it.userSeq === 'number' && typeof it.branchId === 'string')
                .slice(-40)
                .map((it) => ({ branchId: it.branchId!, seq: it.userSeq! }))
              if (selectors.length > 0) {
                const allMsgs: Record<string, any> = {}
                let cursor: number | null = 0
                let pages = 0
                while (!disposed && cursor !== null && pages < 4) {
                  pages += 1
                  try {
                    const bodyRes = await api.sessionBodies({ sessionId, selectors, cursor, limit: 20 })
                    if (disposed || !bodyRes?.ok || !bodyRes.data?.messages) break
                    Object.assign(allMsgs, bodyRes.data.messages)
                    cursor = typeof bodyRes.data.nextCursor === 'number' ? bodyRes.data.nextCursor : null
                  } catch {
                    break
                  }
                }
                if (!disposed) {
                  for (const it of mapped) {
                    if (!it.branchId || !it.userSeq) continue
                    const b = allMsgs[`${it.branchId}:${it.userSeq}`]
                    if (!b) continue
                    if (it.role === 'user' && typeof b.userText === 'string' && b.userText !== '') it.text = b.userText
                    if (it.role === 'assistant' && typeof b.answerText === 'string' && b.answerText !== '') it.text = b.answerText
                  }
                }
              }
            }
            if (disposed) return
            setItems((prev) => {
              const live = prev.filter((i) => i.role === 'user' || i.role === 'assistant')
              let n = Math.min(live.length, mapped.length)
              while (n && !mapped.slice(-n).every((h, i) => h.role === live[i].role && h.text === live[i].text)) n--
              const approvals = prev.filter((i) => i.role === 'approval')
              if (live.length === 0) return [...mapped, ...approvals]
              return [...mapped.slice(0, mapped.length - n), ...prev]
            })
          }
        } catch { /* fall back to transcript */ }
      }
      if (!loadedFromGraph && !disposed && qid !== '') {
        loadedFromGraphRef.current = false
        setGraph(null)
        setBranches([])
        api.query(qid, 'transcript', { sessionId, limit: 100 })
      }
    }

    const off = api.onPush((push: any) => {
      if (!push || typeof push !== 'object') return
      if (push.type === 'link' && push.state !== 'up') {
        setToolTrail([])
        currentTurn = undefined
        setItems([])
        setBranches([])
        setPhase('idle')
        return
      }
      if ((push.type === 'event' || push.type === 'delta') && push.sessionId && push.sessionId !== sessionId) return
      if (push.type === 'query.result' && draftQidRef.current !== '' && push.id === draftQidRef.current) {
        draftQidRef.current = ''
        if (push.ok && push.data) {
          const d = push.data.draftTask
          if (d && typeof d === 'object' && typeof d.id === 'string' && d.phase === 'draft') {
            setDraftTask({
              id: d.id,
              title: typeof d.title === 'string' ? d.title : '',
              objective: typeof d.objective === 'string' ? d.objective : '',
              revision: typeof d.revision === 'number' ? d.revision : 1,
            })
          } else if (push.data.draftTask === undefined) {
            setDraftTask(null)
          }
        }
        return
      }
      if (qid !== '' && push.type === 'query.result' && push.id === qid) {
        if (push.ok && push.data?.sessionId === sessionId && Array.isArray(push.data.turns)) {
          const history: ChatItem[] = push.data.turns.map((t: any, i: number) => ({
            id: `h-${i}-${String(t?.role ?? 'assistant')}`,
            role: t?.role === 'user' ? 'user' : 'assistant',
            text: String(t?.text ?? ''),
            done: true,
          }))
          setItems((prev) => {
            const live = prev.filter((i) => i.role === 'user' || i.role === 'assistant')
            let n = Math.min(live.length, history.length)
            while (n && !history.slice(-n).every((h, i) => h.role === live[i].role && h.text === live[i].text)) n--
            return [...history.slice(0, history.length - n), ...prev]
          })
        }
        return
      }
      switch (push.type) {
        case 'status':
          if (push.phase === 'idle') setToolTrail([])
          setPhase(normalizePhase(push.phase))
          return

        case 'event': {
          const kind = String(push.kind || '')
          if (typeof push.eventSeq === 'number') {
            if (seenSeqRef.current.has(push.eventSeq)) return
            seenSeqRef.current.add(push.eventSeq)
          }
          const evBranch = typeof push.branchId === 'string' && push.branchId !== '' ? push.branchId : 'main'
          const p = push.payload && typeof push.payload === 'object' ? (push.payload as Record<string, unknown>) : {}
          if (kind === 'state.patch' && (p.op === 'task.approve' || p.op === 'task.cancel')) {
            const id = (p.patch as {task?:{id?:string}})?.task?.id
            if (id) setDraftTask(draft=>draft?.id===id ? null : draft)
            return
          }
          if (kind === 'branch.forked' || (kind === 'state.patch' && p.op === 'branch.synthesize')) {
            if (loadedFromGraphRef.current) void syncGraphMeta()
            return
          }
          if (kind === 'turn.steered') {
            if (evBranch !== branchRef.current) return
            const mode = p.mode === 'queued-after-tools' ? '将在当前工具完成后生效' : '正在重采'
            const id = nextId('e')
            setItems((prev) => [...prev, { id, role: 'event', level: 'info', text: `已插入纠偏（${mode}）` }])
            return
          }
          if (evBranch !== branchRef.current && (kind === 'input.accepted' || kind === 'turn.started' || kind === 'turn.completed' || kind === 'turn.interrupted')) {
            if (kind === 'turn.completed' || kind === 'turn.interrupted') void syncGraphMeta()
            return
          }
          if (kind === 'input.accepted') {
            const text = typeof p.text === 'string' ? p.text : ''
            if (text !== '') {
              const id = nextId('u')
              setItems((prev) => [...prev, { id, role: 'user', text, turnId: push.turnId, branchId: evBranch }])
            }
            return
          }
          if (kind === 'turn.started') {
            currentTurn = push.turnId
            setToolTrail([])
            assistantRef.current = null
            return
          }
          if (kind === 'effect.settled') {
            const cid = typeof p.callId === 'string' ? p.callId : ''
            const outcome = String(p.outcome || '')
            const receipt = typeof p.receipt === 'string' ? p.receipt : ''
            const nextStatus: ToolTrailEntry['status'] = outcome === 'succeeded' || outcome === 'ok'
              ? 'ok'
              : outcome === 'unknown' ? 'unknown' : 'error'
            if (cid !== '') {
              setToolTrail((prev) => prev.map((t) => (t.callId === cid ? { ...t, status: nextStatus } : t)))
            }
            if (receipt.includes('[readonly-think]')) {
              setReadonlyBlocked(receipt)
            } else if (receipt.includes('[workspace-drift]')) {
              if (loadedFromGraphRef.current) void syncGraphMeta()
            }
            if (p.isError === true || outcome === 'failed' || outcome === 'unknown') {
              const label = typeof p.tool === 'string' && p.tool !== '' ? p.tool : String(p.effectId || '效果')
              const isBranchGate = receipt.startsWith('[readonly-think]')
                || receipt.startsWith('[worktree-isolation]')
                || receipt.startsWith('[workspace-drift]')
              const id = nextId('e')
              setItems((prev) => [...prev, {
                id, role: 'event', level: 'warn',
                text: isBranchGate ? `${label} · ${receipt.slice(0, 180)}` : `${label} · ${outcome === 'unknown' ? '结果未知' : '失败'}`,
              }])
            }
            return
          }
          if (kind === 'task.blocked') {
            const reason = typeof p.reason === 'string' ? p.reason : ''
            if (reason !== '' && reason !== 'approval') {
              const id = nextId('e')
              setItems((prev) => [...prev, { id, role: 'event', level: 'warn', text: `任务阻塞：${reason}` }])
            }
            return
          }
          if (kind === 'turn.completed') {
            setToolTrail([])
            currentTurn = undefined
            if (draftPendingRef.current) {
              draftPendingRef.current = false
              queryDraftTask()
            }
            const finalText = typeof p.text === 'string' ? p.text : ''
            const aid = assistantRef.current
            assistantRef.current = null
            const newId = finalText !== '' ? nextId('a') : ''
            setItems((prev) => {
              if (finalText !== '') {
                if (aid !== null && prev.some((it) => it.id === aid)) {
                  return prev.map((it) => (it.id === aid ? { ...it, text: finalText, done: true, branchId: evBranch, turnId: push.turnId } : it))
                }
                return [...prev, { id: newId, role: 'assistant', text: finalText, done: true, branchId: evBranch, turnId: push.turnId }]
              }
              if (aid !== null) return prev.map((it) => (it.id === aid ? { ...it, done: true, branchId: evBranch, turnId: push.turnId } : it))
              return prev
            })
            if (loadedFromGraphRef.current) void syncGraphMeta()
            return
          }
          if (kind === 'turn.interrupted') {
            void syncGraphMeta()
            setToolTrail([])
            currentTurn = undefined
            const aid = assistantRef.current
            assistantRef.current = null
            const id = nextId('e')
            setItems((prev) => {
              const closed = aid !== null ? prev.map((it) => (it.id === aid ? { ...it, done: true } : it)) : prev
              return [...closed, { id, role: 'event', level: 'warn', text: '回合已中断' }]
            })
            return
          }
          return
        }

        case 'delta': {
          const text = typeof push.text === 'string' ? push.text : ''
          if (text === '') return
          let aid = assistantRef.current
          if (aid === null) {
            aid = nextId('a')
            assistantRef.current = aid
            const id = aid
            setItems((prev) => [...prev, { id, role: 'assistant', text, done: false, branchId: branchRef.current }])
          } else {
            const id = aid
            setItems((prev) => prev.map((it) => (it.id === id ? { ...it, text: it.text + text } : it)))
          }
          return
        }

        case 'ui': {
          const payload = push.payload && typeof push.payload === 'object' ? (push.payload as Record<string, unknown>) : null
          if (payload?.type === 'tool.call' && sessionId && push.sessionId === sessionId) {
            if (currentTurn && push.turnId && currentTurn !== push.turnId) return
            const callId = typeof payload.callId === 'string' ? payload.callId : ''
            const name = typeof payload.name === 'string' ? payload.name : ''
            if (name === 'voidia_task_create') draftPendingRef.current = true
            const label = toolActivityLabel(name, payload.title)
            if (callId !== '') {
              setToolTrail((prev) => {
                if (prev.some((t) => t.callId === callId)) {
                  return prev.map((t) => (t.callId === callId ? { ...t, label, name, status: 'running' } : t))
                }
                return [...prev, { callId, name, label, status: 'running' }]
              })
            }
          }
          if (payload && payload.type === 'action.card') {
            const id = nextId('e')
            setItems((prev) => [...prev, {
              id, role: 'event', level: 'warn',
              text: `后台动作卡 [${String(payload.taskId ?? '—')}] ${String(payload.tool ?? '')}：${String(payload.reason ?? '')}`,
            }])
          }
          return
        }

        case 'approval.request': {
          const approvalId = String(push.approvalId || '')
          const callId = String(push.callId || approvalId)
          if (callId === '') return
          const capabilities: string[] = Array.isArray(push.capabilities) ? push.capabilities.map((c: unknown) => String(c)) : []
          const reason = typeof push.reason === 'string' ? push.reason : ''
          const dsRaw = push.decisionSummary && typeof push.decisionSummary === 'object'
            ? (push.decisionSummary as Record<string, unknown>) : null
          const decisionSummary: DecisionSummary | undefined = dsRaw ? {
            headline: typeof dsRaw.headline === 'string' ? dsRaw.headline : undefined,
            reason: typeof dsRaw.reason === 'string' ? dsRaw.reason : undefined,
            scope: Array.isArray(dsRaw.scope) ? dsRaw.scope.map((c: unknown) => String(c)) : undefined,
            consequence: typeof dsRaw.consequence === 'string' ? dsRaw.consequence : undefined,
            digestShort: typeof dsRaw.digestShort === 'string' ? dsRaw.digestShort : undefined,
            stepNo: typeof dsRaw.stepNo === 'number' ? dsRaw.stepNo : undefined,
            taskRevision: typeof dsRaw.taskRevision === 'number' ? dsRaw.taskRevision : undefined,
            riskTier: typeof dsRaw.riskTier === 'string' ? dsRaw.riskTier : undefined,
            grantable: typeof dsRaw.grantable === 'boolean' ? dsRaw.grantable : undefined,
            narrowedScope: typeof dsRaw.narrowedScope === 'string' ? dsRaw.narrowedScope : undefined,
          } : undefined
          const approval: ApprovalInfo = { sessionId: push.sessionId, approvalId, callId, tool: String(push.tool || '未知工具'), capabilities, reason, decisionSummary, shownAt: Date.now() }
          setItems((prev) => {
            if (prev.some((it) => it.role === 'approval' && (it.approval?.approvalId === approvalId || it.approval?.callId === callId))) return prev
            return [...prev, { id: `ap-${approvalId || callId}`, role: 'approval', text: reason, approval }]
          })
          return
        }

        case 'approval.resolved': {
          const approvalId = String(push.approvalId || '')
          const callId = String(push.callId || '')
          setItems((prev) => prev.filter((it) => !(it.role === 'approval' && (it.approval?.approvalId === approvalId || (callId !== '' && it.approval?.callId === callId)))))
          return
        }

        case 'host': {
          const text = typeof push.text === 'string' ? push.text.replace(/\n+$/, '') : ''
          if (text === '') return
          const id = nextId('e')
          setItems((prev) => [...prev, { id, role: 'event', level: 'info', text }])
          return
        }

        case 'error': {
          const code = typeof push.code === 'string' && push.code !== '' ? `[${push.code}] ` : ''
          const message = typeof push.message === 'string' ? push.message : '未知错误'
          if (message.includes('[readonly-think]')) setReadonlyBlocked(message)
          const id = nextId('e')
          setItems((prev) => [...prev, { id, role: 'event', level: 'err', text: `${code}${message}` }])
          return
        }

        default:
          return
      }
    })

    void loadGraphOrTranscript()
    return () => {
      disposed = true
      syncGraphMetaRef.current = () => {}
      try { off() } catch { /* 已卸载 */ }
    }
  }, [nextId, sessionId, branchId])

  const answer = useCallback((callId: string, decision: boolean | ApprovalDecision, options?: { ttlMs?: number; feedback?: string; narrowedScope?: string }): void => {
    window.voidia?.answer(callId, decision, options)
  }, [])

  const abort = useCallback((): void => {
    window.voidia?.abort()
  }, [])

  const steer = useCallback(async (text: string) => {
    if (!window.voidia?.steer) throw new Error('当前客户端不支持运行中纠偏')
    const res = await window.voidia.steer(text)
    if (!res.ok) throw new Error(res.error || '纠偏失败')
    return res.data ?? {}
  }, [])

  const forkFrom = useCallback(async (params: ForkOptions) => {
    if (!sessionId || !window.voidia?.forkSession) throw new Error('当前服务端不支持分支分叉')
    if (frozenBranches.has(params.sourceBranch)) throw Error('请先解冻来源分支')
    const res = await window.voidia.forkSession({
      sessionId,
      sourceBranch: params.sourceBranch,
      atSeq: params.atSeq,
      ...(params.newBranchId ? {newBranchId:params.newBranchId} : {}),
      ...(params.anchorNodeId ? {anchorNodeId:params.anchorNodeId} : {}),
      mode: params.mode ?? 'readonly-think',
      ...(params.quoteText ? { quoteText: params.quoteText } : {}),
      ...(params.initialPrompt ? { initialPrompt: params.initialPrompt } : {}),
    })
    if (lastSessionRef.current !== sessionId) throw Error('会话已切换，请在原会话核对分支')
    if (!res.ok) {
      if (res.code === 'workspace-drift' && res.details) {
        const forked = typeof res.details.forkedBranchId === 'string'
          ? res.details.forkedBranchId
          : (typeof res.details.branchId === 'string' ? res.details.branchId : '')
        if (forked) {
          branchRef.current = forked
          setBranchId(forked)
          syncGraphMetaRef.current()
        }
      }
      const err = new Error(res.error || '分叉失败') as Error & { code?: string; details?: Record<string, any> }
      if (res.code) err.code = res.code
      if (res.details) err.details = res.details
      throw err
    }
    if (!res.data?.branchId) throw Error('未收到分支编号，请刷新确认')
    if (res.data.branchId === branchRef.current) syncGraphMetaRef.current()
    else setBranch(res.data.branchId)
    return res.data
  }, [sessionId, frozenBranches, setBranch])

  const synthesizeToMain = useCallback(async (summary: string, sourceSeqs?: number[], sourceBranch = branchRef.current) => {
    if (!sessionId || !window.voidia?.synthesizeBranch) throw new Error('当前服务端不支持结论回流')
    if (frozenBranches.has(sourceBranch) || frozenBranches.has('main')) throw Error('请先解冻来源分支和主干')
    const trimmed = summary.trim()
    if (trimmed.length < 1 || trimmed.length > 500) throw new Error('结论摘要须在 1..500 字内')
    const nodes:GraphNode[] = graph?.sessionId === sessionId ? graph.nodes : []
    const seqs = mergeSources(nodes,sourceBranch,sourceSeqs ??
      nodes.filter(n => n.branchId === sourceBranch).map(completedAnswer).filter(seq => seq !== null).slice(-20))
    const res = await window.voidia.synthesizeBranch({
      sessionId,
      sourceBranch,
      sourceSeqs: seqs,
      targetBranch: 'main',
      summary: trimmed,
    })
    if (!res.ok) throw new Error(res.error || '结论回流失败')
    if (lastSessionRef.current !== sessionId) throw Error('会话已切换，请在原会话核对合并结果')
    if (branchRef.current === 'main') syncGraphMetaRef.current()
    else setBranch('main')
    return res.data
  }, [sessionId, graph, frozenBranches, setBranch])

  const resolveDrift = useCallback(async (
    action: 'upgrade-to-write' | 'adopt-current' | 'spawn-worktree' | 'undo-to-base',
    opts?: { branchId?: string; createWorktree?: boolean; reason?: string },
  ) => {
    if (!window.voidia?.resolveBranchDrift) throw new Error('当前客户端不支持分支漂移裁定')
    const targetBranch = opts?.branchId || driftBlock?.branchId || branchRef.current
    if (frozenBranches.has(targetBranch)) throw Error('请先解冻分支')
    const res = await window.voidia.resolveBranchDrift({
      ...(sessionId ? { sessionId } : {}),
      branchId: targetBranch,
      action,
      ...(opts?.createWorktree !== undefined ? { createWorktree: opts.createWorktree } : {}),
      ...(opts?.reason ? { reason: opts.reason } : {}),
    })
    if (!res.ok) throw new Error(res.error || '分支裁定失败')
    const data = res.data
    if (data && data.ok === false) {
      if (data.blockedByIrreversible && Array.isArray(data.irreversibleActions)) {
        setDriftBlock((prev) => prev ? { ...prev, irreversibleActions: data.irreversibleActions, message: data.message || prev.message } : prev)
      }
      throw new Error(data.message || '操作被拒绝')
    }
    syncGraphMetaRef.current()
    if (action === 'upgrade-to-write') setReadonlyBlocked(null)
    return data
  }, [sessionId, driftBlock, frozenBranches])

  const upgradeBranchToWrite = useCallback(async (targetBranchId?: string, createWorktree?: boolean) => {
    return await resolveDrift('upgrade-to-write', {
      branchId: targetBranchId || branchRef.current,
      ...(createWorktree !== undefined ? { createWorktree } : {}),
    })
  }, [resolveDrift])

  const cleanupWorktree = useCallback(async (targetBranchId: string) => {
    if (!window.voidia?.cleanupBranchWorktree) throw new Error('当前客户端不支持工作树回收')
    if (frozenBranches.has(targetBranchId)) throw Error('请先解冻分支')
    const res = await window.voidia.cleanupBranchWorktree({
      ...(sessionId ? { sessionId } : {}),
      branchId: targetBranchId,
    })
    if (!res.ok) throw new Error(res.error || '回收工作树失败')
    syncGraphMetaRef.current()
    return res.data
  }, [sessionId, frozenBranches])

  const latestRunning = [...toolTrail].reverse().find((t) => t.status === 'running')
  const webActivity = latestRunning ? webActivityLabel(latestRunning.name, latestRunning.label) : undefined
  const activeToolLabel = latestRunning?.label

  return {
    items,
    phase,
    webActivity,
    activeToolLabel,
    toolTrail,
    branchId,
    branches,
    graph,
    draftTask,
    clearDraftTask,
    frozenBranches,
    setBranchFrozen,
    setBranch,
    answer,
    abort,
    steer,
    forkFrom,
    synthesizeToMain,
    refreshGraph,
    driftBlock,
    setDriftBlock,
    clearDriftBlock,
    resolveDrift,
    upgradeBranchToWrite,
    cleanupWorktree,
    readonlyBlocked,
    clearReadonlyBlocked,
  }
}
