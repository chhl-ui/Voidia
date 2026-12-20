import { useEffect, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from './Icon'
import { RelayProgress } from './RelayProgress'
import { parked, relayStatus, running, useRelay, type BoundTask, type RelayJob } from '../lib/relay'
import type { Mutate } from '../lib/workspace'

interface Props {
  sessionId:string
  disabled:boolean
  mutate:Mutate
  draft:string
  extras:string
}
type Run = (op:'bg.relay'|'bg.resume'|'bg.cancel', args:Record<string,unknown>)=>void

function RelayForm({draft,extras,disabled,task,run}: Pick<Props,'draft'|'extras'|'disabled'> & {task?:BoundTask;run:Run}) {
  const [limit,setLimit] = useState(8)
  const [goal,setGoal] = useState((draft.trim().startsWith('/') ? '' : draft.trim()) || task?.objective || '')
  function submit(e:FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (disabled || !goal.trim()) return
    const constraints = new FormData(e.currentTarget).get('constraints') as string
    run('bg.relay',{
      ...(task ? {taskId:task.id} : {createTask:true}), prompt:goal.trim(), maxEpochs:limit,
      hardConstraints:[...new Set(constraints.split(/\r?\n/).map(s=>s.trim()).filter(Boolean))],
    })
  }
  if (task && task.phase!=='active') {
    const phases = {paused:'已暂停',blocked:'受阻',verifying:'等待验收',draft:'尚未激活'}
    return <div className="relay-form"><strong>{task.objective}</strong>
      <p>当前任务{phases[task.phase] || task.phase}，暂时无法启动接力。</p>
      {task.reason && <p>{task.reason}</p>}
      <p className="muted">可以新建会话，单独启动另一项接力。</p></div>
  }
  return <form className="relay-form" onSubmit={submit}>
    <p className="relay-intro">后台分阶段执行。每次换棒都会带上固定约束、已完成的步骤和下一步计划。</p>
    {task && <p className="relay-bound">当前任务 · {task.objective}</p>}
    <label>{task?'本次指示':'任务目标'}
      <textarea name="prompt" required rows={3} value={goal} onChange={e=>setGoal(e.target.value)}
        placeholder="例如，核对三组实验数据，列出异常项并写一份报告" disabled={disabled}/>
    </label>
    {extras && <p className="muted">接力只使用这里填写的文字，{extras}仍保留在对话草稿中。</p>}
    <label>固定约束 <small>选填，每行一条，后续各棒都会保留</small>
      <textarea name="constraints" rows={2} placeholder="例如，保留原始记录，每个结论都注明数据来源" disabled={disabled}/>
    </label>
    <div className="section-head"><b>本次最多执行</b>
      <div className="segments" role="group" aria-label="接力棒数上限">
        {[2,4,8,16].map(n=><button type="button" key={n} data-limit={n} aria-pressed={limit===n}
          disabled={disabled} onClick={()=>setLimit(n)}>{n} 棒</button>)}
      </div>
    </div>
    <p className="muted">按后台策略选择模型，费用计入任务。完成后提前结束，连续两棒无进展或需要授权时暂停。</p>
    <footer>
      <button className="btn primary" type="submit" disabled={disabled || !goal.trim()}>
        <Icon name="relay" size={16}/>{task?'启动接力':'新建任务并启动接力'}
      </button>
    </footer>
  </form>
}

function JobActions({job,disabled,run,again}:{job:RelayJob;disabled:boolean;run:Run;again:()=>void}) {
  const [confirm,setConfirm] = useState<'cancel'|'approve'>()
  const [instruction,setInstruction] = useState('')
  const card = job.actionCard
  const resume = () => run('bg.resume',{
    jobId:job.jobId, ...(instruction.trim() ? {prompt:instruction.trim()} : {}),
    ...(card ? {approveActionCard:true,cardId:card.cardId} : {}),
  })
  if (!running(job) && !parked(job)) return <footer>
    <button className="btn" data-action="again" disabled={disabled} onClick={again}>发起下一次接力<Icon name="arrow" size={15}/></button>
  </footer>
  if (confirm) return <div className="relay-confirm">
    <p>{confirm==='cancel'?'停止后将保留任务和已保存的检查点，本次作业无法直接恢复。':'确认向当前子会话授予上方列出的权限并继续执行？'}</p>
    <footer><button className="btn" disabled={disabled} onClick={()=>setConfirm(undefined)}>返回</button>
      <button className={'btn '+(confirm==='cancel'?'danger':'primary')} data-action="confirm" disabled={disabled}
        onClick={()=>confirm==='cancel'? run('bg.cancel',{jobId:job.jobId}) : resume()}>
        {confirm==='cancel'?'确认停止':'授权并继续'}
      </button>
    </footer>
  </div>
  return <>
    {parked(job) && <label>补充指示 <small>选填</small>
      <textarea name="instruction" value={instruction} rows={2} disabled={disabled}
        onChange={e=>setInstruction(e.target.value)} placeholder="说明下一棒需要调整的方向…"/>
    </label>}
    <footer>
      <button className="btn danger" data-action="cancel" disabled={disabled} onClick={()=>setConfirm('cancel')}>
        <Icon name="stop" size={14}/>停止接力</button>
      {parked(job) && <button className="btn primary" data-action={card?'approve':'resume'} disabled={disabled}
        onClick={()=>card ? setConfirm('approve') : resume()}>{card?'核对并授权':'继续接力'}</button>}
    </footer>
  </>
}

function RelayDialog({state,close,sessionId,disabled,mutate,draft,extras}:Props & {state:ReturnType<typeof useRelay>;close:()=>void}) {
  const {snapshot,latest,refresh,error} = state
  const [create,setCreate] = useState(false)
  const [selected,setSelected] = useState('')
  const [sending,setSending] = useState(false)
  const [failure,setFailure] = useState('')
  const modal = useRef<HTMLDialogElement>(null)
  const job = snapshot?.jobs.find(j=>j.jobId===selected) ?? latest
  const showJob = job && (!create || parked(latest) || running(latest))
  useEffect(()=>{
    const el = modal.current
    el.showModal()
    return ()=>el.close()
  },[])
  const run:Run = (op,args)=>{
    if (sending || disabled || error) return
    setSending(true)
    setFailure('')
    mutate(op,{...args,sessionId},message=>{
      setSending(false)
      if (message) setFailure(message)
      else { setCreate(false); setSelected('') }
      refresh()
    })
  }
  const locked = disabled || sending || !!error
  return createPortal(<dialog ref={modal} aria-label="长程接力" className="relay-dialog"
    onCancel={e=>{e.preventDefault();if (!sending) close()}}>
    <header>
      <span className="relay-symbol"><Icon name="relay" size={20}/></span>
      <h2>长程接力</h2>
      <div className="spacer"/>
      <button className="icon-btn" title="刷新接力" aria-label="刷新接力" disabled={sending} onClick={refresh}><Icon name="refresh" size={16}/></button>
      <button className="icon-btn" aria-label="关闭" disabled={sending} onClick={close}><Icon name="close"/></button>
    </header>
    <div className="relay-body">
      {!snapshot && !error && <p className="muted">正在读取当前会话的接力…</p>}
      {snapshot && (showJob ? <>
        {snapshot.jobs.length>1 && <div className="relay-history">接力记录
          <select aria-label="接力记录" value={job.jobId} disabled={sending}
            onChange={e=>{setSelected(e.target.value);setFailure('')}}>
            {snapshot.jobs.map(j=><option value={j.jobId} key={j.jobId}>
              {new Date(j.createdAtMs).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})}
              {' · '+relayStatus[j.status]+' · '+j.prompt.slice(0,40)}
            </option>)}
          </select>
        </div>}
        <RelayProgress job={job}/>
        {job===latest ? <JobActions key={[job.jobId,job.status,job.actionCard?.cardId].join('/')}
          job={job} disabled={locked} run={run} again={()=>{setCreate(true);setFailure('')}}/>
          : <footer><button className="btn" onClick={()=>setSelected('')}>返回最近接力</button></footer>}
      </> : <RelayForm draft={draft} extras={extras} disabled={locked} task={snapshot.boundTask} run={run}/>)}
      {(failure || error) && <p role="alert" className="danger">{failure || error}</p>}
    </div>
  </dialog>, document.body)
}

export function RelayControl(props:Props) {
  const [open,setOpen] = useState(false)
  const state = useRelay(props.sessionId)
  const job = state.latest
  return <div className="relay-entry">
    <button type="button" aria-label="长程接力" aria-haspopup="dialog" aria-expanded={open}
      className="relay-trigger" data-status={job?.status} disabled={!props.sessionId}
      title={job?.prompt || '把长任务交给后台分阶段执行，随时查看进度'}
      onClick={()=>{state.refresh();setOpen(true)}}>
      <Icon name="relay" size={16}/>长程接力
      {job && <span className="truncate">{state.error ? '刷新失败' : job.actionCard ? '待授权' : relayStatus[job.status]}
        {running(job) && ' · 第 '+job.relay.currentEpoch+' 棒'}</span>}
      <Icon name="right" size={13}/>
    </button>
    {open && <RelayDialog {...props} state={state} close={()=>setOpen(false)}/>}
  </div>
}
