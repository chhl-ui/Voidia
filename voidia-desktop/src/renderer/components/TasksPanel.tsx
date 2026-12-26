import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { actions, needsReview, taskAvailable, taskList, taskRequest, type LedgerTask, type EvidenceResult, type TaskAction, type TaskFilter, type TaskSnapshot } from '../lib/tasks'
import { when, type Mutate } from '../lib/workspace'
import { Icon } from './Icon'
import { Phase, TaskDetail } from './TaskDetail'
import './tasks.css'

interface Props {
  snapshot?:TaskSnapshot
  sessionId:string
  initialId:string
  locked:boolean
  awaiting:boolean
  mutate:Mutate
  reload:()=>void
  onQuote:(text:string)=>void
  quoteBlocked?:string
}

interface Decision {action:TaskAction; task:LedgerTask|null; evidence?:EvidenceResult}

function Confirm({decision,snapshot,sessionId,mutate,locked,reload,close}:Pick<Props,'snapshot'|'sessionId'|'mutate'|'locked'|'reload'> & {
  decision:Decision
  close:(success?:boolean)=>void
}) {
  const {task,action,evidence} = decision
  const dialog = useRef<HTMLDialogElement>(null)
  const [text,setText] = useState('')
  const [pending,setPending] = useState(false)
  const [error,setError] = useState('')
  const field = action==='create'?'任务目标':action==='reject'?'驳回原因':''
  const request = taskRequest(action,task,text,snapshot,sessionId)
  const stale = !taskAvailable(action,task,snapshot,sessionId)
  const changed = evidence?.items?.filter(e=>e.preview==='changed').length
  const unchecked = evidence?.items?.filter(e=>e.preview==='unknown').length
  const [name,hint] = actions[action]
  useLayoutEffect(()=>{
    const el = dialog.current
    el.showModal()
    el.querySelector('textarea')?.focus()
    return ()=>el.close()
  },[])
  return <dialog className="task-confirm" ref={dialog} aria-label={name} onCancel={e=>{
    e.preventDefault()
    if (!pending) close()
  }}>
    <form onSubmit={event=>{
      event.preventDefault()
      if (!request || pending || locked) return
      setPending(true)
      setError('')
      mutate(request.op,request.args,message=>{
        setPending(false)
        if (message) { setError(message); reload() }
        else close(true)
      })
    }}>
      <h2>{name}</h2>
      {task && <div className="confirm-target"><b>{task.title}</b><small>{task.id} · 版本 {task.revision}</small></div>}
      <p>{hint}</p>
      {action==='accept' && <p className={evidence?.items?.length && !changed && !unchecked?'muted':'task-warning'}>
        {changed ? '上次预览有 '+changed+' 份文件与账本摘要不一致，请先核对版本。' :
          unchecked ? '上次预览有 '+unchecked+' 份文件未能核对摘要。' :
          evidence?.error?'未能读取证据，请先自行核对交付内容。':evidence?.items?.length ?
          '账本记录了 '+evidence.items.length+' 份交付证据。':'账本中没有交付证据，仍要验收吗？'}
      </p>}
      {field && <label>{field}<textarea rows={4} required value={text} disabled={pending}
        onChange={e=>setText(e.target.value)} placeholder={action==='create'?'描述要完成的工作和交付物':'说明还需补充或修正的内容'}/></label>}
      {(error || stale) && !pending && <p role="alert" className="danger">{error || '任务或会话已更改，请返回核对后再操作。'}</p>}
      <footer>
        <button type="button" className="btn" disabled={pending} onClick={()=>close()}>返回</button>
        <button type="submit" className={'btn '+(action==='cancel'?'task-danger':'primary')}
          disabled={!request || locked || pending}>{pending?'提交中…':'确认'+name}</button>
      </footer>
    </form>
  </dialog>
}

const filters = {open:'未结束',attention:'需处理',closed:'已结束',all:'全部'} as const
const batch = 50
export function TasksPanel({snapshot,sessionId,initialId,locked,awaiting,mutate,reload,onQuote,quoteBlocked}:Props) {
  const [query,setQuery] = useState('')
  const [filter,setFilter] = useState<TaskFilter>(initialId?'all':'open')
  const [selected,select] = useState(initialId)
  const [limit,setLimit] = useState(batch)
  const [decision,decide] = useState<Decision>()
  const [submitted,setSubmitted] = useState<TaskSnapshot>()
  const list = useRef<HTMLDivElement>(null)
  const tasks = snapshot?.tasks
  const bound = snapshot?.boundTaskId
  const rows = useMemo(()=>Array.isArray(tasks)?taskList(tasks,bound,filter,query):[],[tasks,bound,filter,query])
  const current = selected ? rows.find(t=>t.id===selected) : rows[0]
  const total = tasks?.length ?? 0
  const attention = useMemo(()=>Array.isArray(tasks)?tasks.filter(needsReview).length:0,[tasks])
  const busy = locked || snapshot===submitted
  const reset = ()=>{
    select('')
    setLimit(batch)
    list.current?.scrollTo(0,0)
  }
  useEffect(()=>{ if (awaiting) decide(undefined) },[awaiting])
  useEffect(()=>{
    if (submitted && submitted!==snapshot) setSubmitted(undefined)
  },[submitted,snapshot])
  useEffect(()=>{
    if (selected && current) {
      const pos = rows.indexOf(current)
      if (pos>=limit) setLimit(Math.ceil((pos+1)/batch)*batch)
      else list.current?.querySelector('[aria-current=true]')?.scrollIntoView({block:'nearest'})
    }
  },[selected,current,rows,limit])
  if (!snapshot) return <p role="status" className="muted">正在读取任务账本…</p>
  if (snapshot.__error || !Array.isArray(tasks) || snapshot.currentSessionId!==sessionId) return <section className="empty">
    <p role="alert">{snapshot.__error?.message || '会话已更改，请重新读取任务。'}</p>
    <button className="btn" onClick={reload}><Icon name="refresh" size={16}/>重新读取</button>
  </section>
  return <div className="task-page" data-detail={!!selected && !!current}>
    <div className="task-toolbar">
      <div className="segments" role="group" aria-label="筛选任务">
        {(Object.keys(filters) as TaskFilter[]).map(key=><button key={key} aria-pressed={filter===key}
          data-task-filter={key} onClick={()=>{setFilter(key);reset()}}>
          {filters[key]}{key==='attention' && attention>0 && <span>{attention}</span>}
        </button>)}
      </div>
      <button className="btn primary" data-task-action="create" disabled={busy || !!bound}
        title={bound?'当前会话已有任务，请新建会话或先结束当前任务':'创建并绑定到当前会话'}
        onClick={()=>decide({action:'create',task:null})}><Icon name="plus" size={16}/>新建任务</button>
    </div>
    <div className="task-layout">
      <section className="task-index" aria-label="任务列表">
        <div className="search">
          <Icon name="search" size={16}/>
          <input aria-label="搜索任务" placeholder="搜索标题、目标或 ID" spellCheck={false} value={query}
            onChange={e=>{setQuery(e.target.value);reset()}}/>
          {query && <button aria-label="清除搜索" onClick={()=>{setQuery('');reset()}}><Icon name="close" size={16}/></button>}
        </div>
        <div className="task-count" role="status">{selected && !current?'任务已更新或移出当前列表。':''}显示 {rows.length} / {total} 项</div>
        <div className="task-list" ref={list}>
          {rows.slice(0,limit).map(t=><button key={t.id} className="task-row" data-task-id={t.id} title={t.title}
            aria-current={t===current} onClick={()=>select(t.id)}>
            <span className="line">
              <Phase task={t}/>{t.id===bound && <span className="task-bound">本会话</span>}
              <time>{when(t.updatedAt)}</time>
            </span>
            <strong>{t.title || '未命名任务'}</strong>
          </button>)}
          {limit<rows.length && <button className="btn" onClick={()=>setLimit(n=>n+batch)}>再显示 {Math.min(batch,rows.length-limit)} 项</button>}
          {!rows.length && <p className="muted">{query?'没有匹配的任务':total?'此分组暂无任务':'还没有任务。点击「新建任务」开始。'}</p>}
        </div>
      </section>
      {current ? <TaskDetail key={current.id+':'+awaiting} task={current} bound={bound} back={()=>select('')} locked={busy}
        onAction={(action,evidence)=>decide({action,task:current,evidence})} onQuote={onQuote} quoteBlocked={quoteBlocked}/> :
        <div className="empty"><Icon name="tasks" size={28}/>{rows.length?'请选择一项任务':'暂无任务可显示'}</div>}
    </div>
    {decision && !awaiting && <Confirm decision={decision} snapshot={snapshot} sessionId={sessionId}
      mutate={mutate} locked={busy} reload={reload} close={success=>{
        decide(undefined)
        if (!success) return
        setSubmitted(snapshot)
        if (decision.action==='create') {setQuery('');setFilter('open');reset()}
        if (decision.action==='accept' || decision.action==='cancel' ||
            (filter==='attention' && decision.action!=='bind')) reset()
      }}/>}
  </div>
}
