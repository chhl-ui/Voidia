import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { healthLabels, sessionName, when } from '../lib/workspace'
import { nextReminder, workFeed, workSummary, type FeedView, type Handoff } from '../lib/workFeed'
import type { activeWorkspace, SessionRow } from '../lib/projects'
import { Icon } from './Icon'
import { TokenHeatmap } from './TokenHeatmap'

export interface LifeSummary {
  todayTotal: number
  todayRemaining: number
  overdue: number
  nextTitle?: string
  nextTime?: string
}

interface Props {
  data: Record<string,any>
  active?: ReturnType<typeof activeWorkspace>
  error?: string
  current?: SessionRow
  sessionId: string
  canCreate: boolean
  branch: string
  phase: string
  openStarMap?: ()=>void
  openTask: (id:string)=>void
  openProject?: (name:string)=>void
  openProjectFiles?: (name:string)=>void
  lifeSummary?: LifeSummary
  onContinue: ()=>void
  onQuote: (text:string)=>void
  quoteBlocked?: string
  onResume?: (id:string)=>void
  onNew: ()=>void
  navigate: (page:string)=>void
  previewSession: (id:string)=>void
  findSession: ()=>void
}

function reminderTime(ms:number) {
  const date = new Date(ms)
  const clock = date.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})
  if (date.toDateString()===new Date().toDateString()) return clock
  return (date.getMonth()+1)+'/'+date.getDate()+' '+clock
}

function Activity({data,navigate,openStarMap,openTask,onQuote,quoteBlocked}:Pick<Props,'data'|'navigate'|'openStarMap'|'openTask'|'onQuote'|'quoteBlocked'>) {
  const [view,setView] = useState<FeedView>('preview')
  const [selected,select] = useState('')
  const [now,setNow] = useState(Date.now)
  const handoff:Handoff = data.continuity?.returnHandoff ?? data.proactive?.returnHandoff
  const rows = workFeed(handoff,now)
  const {visible,attention,hidden} = workSummary(rows,view)
  const canFilter = attention>0 && attention<rows.length
  const filtered = view==='attention' && canFilter
  useEffect(()=>{
    const next = nextReminder(handoff,now)
    if (next===undefined) return
    const timer = setTimeout(()=>setNow(Date.now()),Math.max(1,Math.min(86400000,next-Date.now())))
    return ()=>clearTimeout(timer)
  },[handoff,now])
  useEffect(()=>{
    if ((!canFilter && view==='attention') || (!hidden && view==='all')) setView('preview')
  },[canFilter,hidden,view])
  if (!rows.length) return data.continuity?.__error && !handoff ?
    <p className="muted">暂时无法读取工作动态，按 F5 重试。</p> : null
  return <section className="activity" data-testid="overview-return-handoff">
    <div className="section-head">
      <h2 title={handoff.absenceLabel}>{handoff.isCrossDay?'归来交接':'工作动态'}</h2>
      {attention>0 && (canFilter ?
        <button className="attention-filter" aria-label="只看需关注" aria-pressed={filtered}
          title={filtered?'返回工作动态':'只看需关注的事项'} onClick={()=>setView(filtered?'preview':'attention')}>
          <Icon name={filtered?'check':'alert'} size={14}/>需关注 {attention}
        </button> : <span className="attention-filter">需关注 {attention}</span>)}
      <div className="spacer"/>
      {openStarMap && <button className="link" aria-label="打开星图" onClick={openStarMap}>
        <Icon name="nodes" size={15}/>打开星图
      </button>}
      {(hidden>0 || filtered) && <button className="link" aria-label={view==='all'?'收起动态':'展开全部动态'}
        aria-expanded={view==='all'} onClick={()=>setView(view==='all'?'preview':'all')}>
        {view==='all'?'收起':'全部 '+rows.length+' 项'}<Icon name="down" size={14}/>
      </button>}
    </div>
    {visible.map(r=>{
      const task = r.target==='task'
      const open = task && selected===r.id
      const detail = task && data.continuity?.openTasks?.find(t=>t.id===r.id)
      const reason = detail?.blockedReason?.message
      const next = detail?.resume?.next
      const hint = r.attention && (reason || next)
      return <div key={r.icon+':'+r.id} className="activity-item">
        <button className="work-row" data-work={r.target} data-attention={r.attention} data-finished={r.finished}
          aria-expanded={task?open:undefined} title={r.title} onClick={()=>task ? select(open?'':r.id) : navigate(r.target)}>
          <span className="row-icon"><Icon name={r.attention && task?'alert':r.icon} size={17}/></span>
          <span className="work-copy">
            <span className={open?'':'truncate'}>{r.title}</span>
            {!open && hint && <small className="truncate">{reason || '下一步　'+next}</small>}
          </span>
          <span className="work-status">{r.status}</span>
          <time title={r.at?new Date(r.at).toLocaleString('zh-CN'):undefined}>
            {r.target==='intents' && r.at ? reminderTime(r.at) : when(r.at)}
          </time>
          <Icon name={task?'down':'right'} size={15}/>
        </button>
        {open && <div className="work-detail">
          {detail?.objective && detail.objective!==r.title && <p>{detail.objective}</p>}
          {reason && <p>受阻原因　{reason}</p>}
          {next && <p>下一步　{next}</p>}
          {detail?.lastRejection && <p>上次驳回　{detail.lastRejection}</p>}
          <div className="work-footer">
            {r.at && <small>更新于 {new Date(r.at).toLocaleString('zh-CN')}</small>}
            <button className="link" aria-label="查看任务详情" onClick={()=>openTask(r.id)}>查看任务<Icon name="right" size={14}/></button>
            <button className="btn" aria-label="引用到对话" disabled={!!quoteBlocked}
              title={quoteBlocked || '把标题、受阻原因和下一步放进当前草稿，发送前可移除'}
              onClick={()=>onQuote([r.title,reason && '受阻原因　'+reason,next && '下一步　'+next].filter(Boolean).join('\n'))}>
              <Icon name="quote" size={15}/>引用到对话
            </button>
          </div>
        </div>}
      </div>
    })}
  </section>
}

export function Overview({data,active,error,current,sessionId,canCreate,phase,branch,openStarMap,openTask,openProject,openProjectFiles,lifeSummary,onContinue,onQuote,quoteBlocked,onResume,onNew,navigate,previewSession,findSession}:Props) {
  const [usage,setUsage] = useState(false)
  const usageRef = useRef<HTMLElement>(null)
  useLayoutEffect(()=>{
    if (usage) usageRef.current?.scrollIntoView({block:'nearest'})
  },[usage])
  const recent = active?.sessions.filter(s=>s.sessionId!==sessionId).slice(0,3)
  const project = active?.projectById.get(sessionId)
  const title = current ? sessionName(current) : !data.sessions ? '正在连接会话…' :
    data.sessions.__error?.message || (sessionId ? '新会话' : '尚未打开会话')
  const cost = data.cost?.todayUsd
  const state = data.health?.status
  const status = phase==='awaiting-approval'?'等待审批':phase==='running'?'执行中':'当前会话'
  const action = phase==='awaiting-approval'?'查看审批':phase==='running'?'查看进展':'继续对话'
  const lifeText = lifeSummary
    ? lifeSummary.todayRemaining > 0
      ? `今日还有 ${lifeSummary.todayRemaining} 项安排` +
        (lifeSummary.nextTitle ? ` · ${lifeSummary.nextTime ? lifeSummary.nextTime + ' ' : ''}${lifeSummary.nextTitle}` : '') +
        (lifeSummary.overdue > 0 ? ` · 另有 ${lifeSummary.overdue} 项之前待办` : '')
      : lifeSummary.todayTotal > 0
        ? `今日 ${lifeSummary.todayTotal} 项安排已完成` + (lifeSummary.overdue > 0 ? ` · 另有 ${lifeSummary.overdue} 项之前待办` : '')
        : lifeSummary.overdue > 0
          ? `有 ${lifeSummary.overdue} 项之前待办待处理`
          : '今天暂无安排'
    : ''
  return <div className="overview">
    <section className="focus-block">
      <div className="focus-copy">
        <div className="eyebrow"><span className="focus-status"><i/>{sessionId?status:'工作区'}</span>
          {project && (openProject
            ? <button type="button" className="eyebrow-link truncate" title={'打开项目全景 · '+project} onClick={()=>openProject(project)}>{project}</button>
            : <span className="truncate" title={project}>{project}</span>)}
          {sessionId && <span className="truncate" title={branch}><Icon name="branch" size={14}/>{branch==='main'?'主干':branch}</span>}
        </div>
        <h2 title={title}>{title}</h2>
        <div className="focus-actions">
          {sessionId && <button className="btn primary" onClick={onContinue} aria-label={action}>
            {action}<Icon name="arrow" size={16}/>
          </button>}
          <button className={sessionId ? 'btn' : 'btn primary'} disabled={!canCreate} onClick={onNew} aria-label="新建会话">
            <Icon name="plus" size={16}/>新建会话
          </button>
          {project && openProject && <button className="btn" onClick={()=>openProject(project)} aria-label="打开项目全景">
            <Icon name="nodes" size={15}/>项目全景
          </button>}
          {project && openProjectFiles && <button className="btn" onClick={()=>openProjectFiles(project)} aria-label="打开项目文件">
            <Icon name="files" size={15}/>项目文件
          </button>}
        </div>
      </div>
    </section>
    <div className="overview-lists">
      <Activity data={data} navigate={navigate} openStarMap={openStarMap} openTask={openTask} onQuote={onQuote} quoteBlocked={quoteBlocked}/>
      <section className="recents">
        <div className="section-head"><h2>最近会话</h2><button className="link" onClick={findSession}>全部会话<Icon name="right" size={14}/></button></div>
        {recent?.map(s=>{
          const resume = (s.live || s.resumable) && onResume
          return <button className="recent" key={s.sessionId} title={(resume?'切换至':'查看记录 · ')+sessionName(s)}
            onClick={()=>resume ? resume(s.sessionId) : previewSession(s.sessionId)}>
            <Icon name={resume?'chat':'clock'} size={17}/><span className="truncate">{sessionName(s)}</span>
            <time>{when(s.lastModifiedMs)}</time>
            <span className="recent-action" data-resume={!!resume}>{resume?'继续对话':'查看记录'}<Icon name={resume?'arrow':'right'} size={14}/></span>
          </button>
        })}
        {!recent?.length && <p className="muted">{error || (!active ? '正在读取会话…' : '还没有其他会话。')}</p>}
      </section>
    </div>
    {lifeSummary && (
      <button type="button" className="overview-life" onClick={()=>navigate('life')} aria-label="查看今日生活">
        <span className="overview-life-badge"><Icon name="life" size={15}/>今日生活</span>
        <span className="overview-life-copy truncate" title={lifeText}>{lifeText}</span>
        <span className="overview-life-go">打开生活<Icon name="right" size={14}/></span>
      </button>
    )}
    <section className="overview-usage" ref={usageRef} aria-label="工作区概况">
      <div className="summary">
        <button onClick={()=>navigate('projects')}><span><Icon name="projects" size={15}/>项目</span><b>{active?.projectCount ?? '—'}</b></button>
        <button onClick={findSession}><span><Icon name="chat" size={15}/>会话</span><b>{active?.sessions.length ?? '—'}</b></button>
        <button aria-expanded={usage} aria-label={usage?'收起用量明细':'展开用量明细'} onClick={()=>setUsage(v=>!v)}
          title={data.cost?.__error?.message || (data.cost?.capUsd ? '费用上限 $'+data.cost.capUsd : '查看 Token 用量')}>
          <span><Icon name="bill" size={15}/>今日费用<Icon name="down" size={14}/></span>
          <b>{Number.isFinite(cost) ? '$'+cost.toFixed(cost && cost<.1 ? 4 : 2) : '—'}</b>
        </button>
        <button onClick={()=>navigate('sentinel')} title={data.health?.__error?.message}><span><Icon name="sentinel" size={15}/>系统健康</span><b>{state && <i className={state==='healthy'?'online':''}/>}{healthLabels[state] || state || '—'}</b></button>
      </div>
      {usage && (data.cost?.activity ? <TokenHeatmap activity={data.cost.activity}/> :
        <p className="muted">{data.cost?.__error?.message || (data.cost ? '暂无用量记录。' : '正在读取用量…')}</p>)}
    </section>
  </div>
}
