import { useCallback, useEffect, useRef, useState } from 'react'
import type { QueryWhat, OwnerMutateOp } from '../../shared/protocol.types'
import { dismissNotice as removeNotice, noticeDurationMs, pruneExpiredNotices, pushNotice, type NoticeAction, type NoticeItem, type NoticeTone } from './notices'

export const pages = {
  overview: ['总览', '工作区', ['cost', 'health', 'continuity', 'proactive']],
  projects: ['项目与会话', '工作区', []],
  tasks: ['任务账本', '工作区', ['tasks']],
  files: ['文件', '工作区', []],
  whiteboard: ['认知画布', '工作区', []],
  life: ['生活', '工作区', []],
  memory: ['记忆与提醒', '智能', ['kb', 'intents', 'proactive']],
  explore: ['探索与后台', '智能', ['runs', 'teams', 'background']],
  sentinel: ['系统与扩展', '系统', ['health', 'assets', 'plugins', 'mcp', 'devices', 'grants', 'tools.catalog']],
} as const
export type Page = keyof typeof pages
export type MemorySubTab = 'memory' | 'kb' | 'intents' | 'proactive'
export type SentinelSubTab = 'health' | 'evolution' | 'devices'

export function resolvePageRoute(raw: string): { page: Page; memoryTab?: MemorySubTab; sentinelTab?: SentinelSubTab } | null {
  if (raw === 'kb' || raw === 'intents') return { page:'memory', memoryTab:raw }
  if (raw === 'proactive') return { page: 'memory', memoryTab: 'proactive' }
  if (raw === 'evolution') return { page: 'sentinel', sentinelTab: 'evolution' }
  if (raw === 'devices') return { page: 'sentinel', sentinelTab: 'devices' }
  if (Object.hasOwn(pages, raw)) return { page: raw as Page }
  return null
}
export type Link = 'up' | 'retry' | 'down'
export type Preset = 'priestess' | 'prts'
type OnResult = (error?: string) => void
export type Mutate = (op: OwnerMutateOp, args: Record<string,unknown>, done?: OnResult) => void
export type Submit = (text:string, attachments?:unknown[], opts?:{ branch?: string;expectedSession?:string }) => Promise<unknown>
export const healthLabels = { healthy: '正常', degraded: '需关注', critical: '异常' }
export const sessionName = (s: any) => s.title || s.preview || (s.turnCount ? s.sessionId : '新会话')
export function when(ms?: number) {
  if (!ms) return ''
  const d = new Date(ms)
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})
    : d.toLocaleDateString('zh-CN',{month:'short',day:'numeric'})
}

// Keep only the last query for each domain. Late search replies cannot replace newer results.
export function useWorkspace(page: Page, navigate: (page:string) => void) {
  const [link, setLink] = useState<Link>('retry')
  const [message, setMessage] = useState('')
  const [phase, setPhase] = useState('idle')
  const [data, setData] = useState<Partial<Record<QueryWhat,any>>>({})
  const [loading, setLoading] = useState(false)
  const [changing, setChanging] = useState(false)
  const [notices, setNotices] = useState<NoticeItem[]>([])
  const [updatedAt, setUpdatedAt] = useState(0)
  const notify = useCallback((text: string, tone?: NoticeTone, action?: NoticeAction) => {
    const trimmed = String(text ?? '').trim()
    if (!trimmed) {
      setUpdatedAt(0)
      setNotices([])
      return
    }
    if (trimmed === '已更新') {
      setUpdatedAt(Date.now())
      return
    }
    setNotices((prev) => pushNotice(prev, trimmed, tone, Date.now(), action))
  }, [])
  const dismissNotice = useCallback((id: string) => {
    setNotices((prev) => removeNotice(prev, id))
  }, [])
  const [revision, refresh] = useState(0)
  const [confirmedAt,confirmSignals]=useState(0)
  const signalRequest=useRef(0)
  const [sessionId, setSession] = useState('')
  const [view, setView] = useState<Preset>('prts')
  const pending = useRef(new Map<QueryWhat,string>())
  const mutation = useRef('')
  const activeSession = useRef('')
  const onResult = useRef<OnResult>(undefined)
  const lookup = useRef<Record<string,string>>({})
  const activateSession = useCallback((id:string) => {
    if (!id) return false
    let changed = false
    if (activeSession.current && activeSession.current!==id) {
      for (const what of ['persona','sessions','model','policy.effective','tasks','proactive'] as const) pending.current.delete(what)
      setLoading(!!pending.current.size)
      setData(d=>({...d,model:undefined,'policy.effective':undefined,tasks:undefined,proactive:undefined}))
      changed = true
    }
    activeSession.current = id
    setSession(id)
    return changed
  },[])
  const query = useCallback((what: QueryWhat, args?: Record<string,unknown>) => {
    if (!window.voidia) return
    const id = crypto.randomUUID()
    pending.current.set(what,id)
    if(what==='proactive')signalRequest.current=Date.now()
    setLoading(true)
    window.voidia.query(id, what, args)
  }, [])
  const refreshSignals=useCallback(()=>{
    if(link==='up' && !pending.current.has('proactive'))query('proactive')
  },[link,query])
  const search = useCallback((what:'memory'|'kb', value:string) => {
    const q = value.trim()
    lookup.current[what] = q
    if (what === 'memory' && !q) {
      pending.current.delete(what)
      setLoading(!!pending.current.size)
      setData(d=>({...d,memory:undefined}))
      return
    }
    query(what, q ? {query:q, limit:12} : {})
  }, [query])
  const mutate: Mutate = useCallback((op,args,done) => {
    if (!window.voidia || mutation.current) { done?.('服务忙，请稍后再试'); return }
    mutation.current = crypto.randomUUID()
    onResult.current = done
    setChanging(true)
    window.voidia.mutate(mutation.current,op,args)
  }, [])
  const reload = useCallback(() => refresh(n=>n+1), [])
  const submit: Submit = useCallback(async (text,attachments,opts) => {
    if (!window.voidia) throw Error('桌面桥接未加载')
    if (mutation.current) throw Error('操作正在提交，请稍候')
    const id = crypto.randomUUID()
    mutation.current = id
    setChanging(true)
    try {
      const result = await window.voidia.submit(text,attachments,opts)
      if (!result.ok) {
        const err = Error(result.error || '操作失败') as Error & { code?: string; details?: Record<string, any> }
        if (result.code) err.code = result.code
        if (result.details) err.details = result.details
        throw err
      }
      if (mutation.current!==id) throw Error('连接已变化，请确认当前会话')
      return result.data
    } finally {
      if (mutation.current===id) { mutation.current=''; setChanging(false) }
    }
  },[])
  useEffect(() => {
    const api = window.voidia
    if (!api) { setMessage('桌面桥接未加载，请重新启动客户端。'); setLink('down'); return }
    let timer: number
    // Refresh a changed session or an acknowledged task immediately. Other events may
    // arrive continuously while a worker is running and must not delay these reads.
    const schedule = (immediate=false) => {
      clearTimeout(timer)
      if (immediate) reload()
      else timer = window.setTimeout(reload,120)
    }
    const off = api.onPush(p => {
      if (p.type === 'link') {
        setMessage(p.message ?? '')
        setLink(p.state)
        if (p.state !== 'up') {
          pending.current.clear()
          mutation.current = ''
          onResult.current?.('连接已断开')
          onResult.current = undefined
          setChanging(false)
          setLoading(false)
          setPhase('idle')
          setData({})
          setSession('')
          activeSession.current = ''
        }
      } else if (p.type === 'status') {
        setPhase(p.phase)
      } else if (p.type === 'query.result' && p.id && pending.current.get(p.what) === p.id) {
        pending.current.delete(p.what)
        setLoading(!!pending.current.size)
        if (p.ok && (p.what === 'persona' || p.what === 'sessions')) {
          const sessionChanged = p.data?.currentSessionId ? activateSession(p.data.currentSessionId) : false
          if (p.what === 'persona') setView(p.data.active === 'priestess' ? 'priestess' : 'prts')
          // A query-observed session change has no state/patch behind it. Re-query instead of
          // leaving the replies dropped above (e.g. another client switched sessions).
          if (sessionChanged) schedule(true)
        }
        const value = p.ok ? p.data : { __error: p.error ?? {message:'读取失败'} }
        if(p.what==='proactive')confirmSignals(p.ok?signalRequest.current:0)
        setData(d=>({...d,[p.what]:value}))
      } else if (p.type === 'owner/mutate.result' && p.id === mutation.current) {
        mutation.current = ''
        setChanging(false)
        const done = onResult.current
        onResult.current = undefined
        if (!p.ok) {
          const msg = p.error?.message || '操作失败'
          if (done) done(msg)
          else notify(msg, 'error')
          return
        }
        done?.()
        if (p.op === 'persona.switch') {
          pending.current.delete('proactive')
          setData(d=>({...d,proactive:undefined}))
          setView(p.data.active === 'priestess' ? 'priestess' : 'prts')
          if (p.data.sessionId) activateSession(p.data.sessionId)
        } else if (p.op === 'model.effort' && p.data?.sessionId === activeSession.current) {
          pending.current.delete('model')
          setLoading(!!pending.current.size)
          setData(d=>({...d,model:{...d.model,reasoningEffort:p.data.reasoningEffort}}))
        } else if (p.op === 'model.route' || p.op === 'model.connect') {
          pending.current.delete('model')
          setLoading(!!pending.current.size)
          setData(d=>({...d, model:{...d.model, model:p.data.model, routing:p.data.routing}}))
        } else notify(p.receipt || '已更新')
        schedule(p.op==='persona.switch' || p.op==='policy.mode' || p.op.startsWith('task.'))
      } else if (p.type === 'state/patch') {
        const sid = p.patch?.activeSessionId
        if (sid) activateSession(sid)
        schedule(!!sid)
      } else if (p.type === 'event' && ['state.patch','turn.completed','turn.interrupted','task.verified','task.blocked'].includes(p.kind)) {
        schedule()
      } else if (p.type === 'ui' && p.payload?.type === 'run.progress') {
        schedule()
      } else if (p.type === 'desktop-notice') notify(p.message)
      else if (p.type === 'desktop-action') {
        if (p.action === 'open-panel' && resolvePageRoute(String(p.panel ?? ''))) navigate(String(p.panel))
        if (p.action === 'switch-persona') mutate('persona.switch',{preset:p.preset})
      }
    })
    api.ready()
    return () => { off(); clearTimeout(timer) }
  }, [mutate,navigate,reload,activateSession])

  useEffect(() => {
    if (link !== 'up') return
    for (const what of ['persona','sessions','model','policy.effective'] as const) query(what)
  },[link,revision,query])
  useEffect(() => {
    if (link !== 'up') return
    const domains: QueryWhat[] = [...pages[page][2]]
    if(!domains.includes('proactive')) domains.push('proactive')
    if (page === 'memory' && lookup.current.memory) domains.push('memory')
    for (const what of domains) {
      if (what === 'memory' || what === 'kb') search(what,lookup.current[what] || '')
      else query(what,what === 'intents' ? {all:true} : undefined)
    }
  },[page,link,revision,query,search])
  useEffect(()=>{
    if (page!=='tasks') return
    return ()=>{
      pending.current.delete('tasks')
      setLoading(!!pending.current.size)
      setData(d=>({...d,tasks:undefined}))
    }
  },[page])
  useEffect(()=>{
    if (page!=='explore' || link!=='up' || !data.background?.jobs?.some(j=>j.relay && ['queued','running'].includes(j.status))) return
    const timer = window.setTimeout(()=>{ if (!pending.current.has('background')) query('background') },2500)
    return ()=>window.clearTimeout(timer)
  },[page,link,data.background,query])
  useEffect(() => {
    if (!updatedAt) return
    const id = window.setTimeout(() => setUpdatedAt(0), 6000)
    return () => window.clearTimeout(id)
  }, [updatedAt])
  useEffect(() => {
    if (!notices.length) return
    const now = Date.now()
    const nextExpiry = Math.min(...notices.map((item) => item.at + noticeDurationMs(item.tone, !!item.action)))
    const id = window.setTimeout(() => {
      setNotices((prev) => pruneExpiredNotices(prev, Date.now()))
    }, Math.max(50, nextExpiry - now))
    return () => window.clearTimeout(id)
  }, [notices])

  const notice = updatedAt ? '已更新' : (notices[0]?.text ?? '')
  return { link,message,phase,data,loading,changing,sessionId,view,search,lookup:lookup.current,mutate,submit,notice,notices,notify,dismissNotice,revision,reload,confirmedAt,refreshSignals }
}
