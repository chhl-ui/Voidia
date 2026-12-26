import { useEffect, useRef, useState } from 'react'
import { actions, phaseLabels, taskActions, taskEvidence, type EvidenceResult, type LedgerEvidence, type LedgerTask, type TaskAction } from '../lib/tasks'
import { EvidencePreview } from './EvidencePreview'
import { Icon } from './Icon'

export function Phase({task}:{task:LedgerTask}) {
  return <span className="task-phase" data-phase={task.phase}>{phaseLabels[task.phase] || task.phase}</span>
}

function useEvidence(taskId:string,revision:number) {
  const container = useRef<HTMLElement>(null)
  const [response,setResponse] = useState<{revision:number;result:EvidenceResult}>()
  const [attempt,retry] = useState(0)
  useEffect(()=>{
    // A narrow workspace only shows the list until a row is opened.
    const observer = new IntersectionObserver(entries=>{
      if (entries.some(e=>e.isIntersecting)) {
        observer.disconnect()
        window.voidia.query(id,'provenance',{taskId})
      }
    })
    const id = crypto.randomUUID()
    const off = window.voidia.onPush(p=>{
      if (p.type!=='query.result' || p.id!==id || p.what!=='provenance') return
      off()
      setResponse({revision,result:taskEvidence(p,taskId)})
    })
    observer.observe(container.current)
    return ()=>{observer.disconnect();off()}
  },[taskId,revision,attempt])
  const result = response?.revision===revision ? response.result : undefined
  const remember = (id:string,preview:LedgerEvidence['preview'])=>{
    setResponse({revision,result:{items:result.items.map(e=>e.id===id?{...e,preview}:e)}})
  }
  return {container,result,remember,reload:()=>{setResponse(undefined);retry(n=>n+1)}}
}

function Evidence({result,reload,remember}:ReturnType<typeof useEvidence>) {
  const [preview,show] = useState<LedgerEvidence>()
  return <section className="task-evidence">
    <h3><Icon name="files" size={16}/>账本证据{result?.items && <small>{result.items.length} 份</small>}</h3>
    {!result && <p role="status" className="muted">正在读取证据…</p>}
    {result?.error && <div className="line" role="alert"><span className="danger">{result.error}</span>
      <button className="link" onClick={reload}>重新读取</button></div>}
    {result?.items?.length===0 && <p data-no-evidence className="muted">账本中没有记录交付证据。</p>}
    {result?.items?.map(e=><div key={e.id} className="evidence-file">
      <div className="line"><b>{e.path}</b>
        <button className="link" aria-label="预览证据文件" title={e.path} onClick={()=>show(e)}>预览并核对<Icon name="right" size={14}/></button>
      </div>
      <small>{e.producedBy} · {new Date(e.recordedAt).toLocaleString('zh-CN')}</small>
      <code>SHA-256　<span>{e.sha256}</span></code>
      {e.preview && <small className={e.preview==='match'?'':'danger'}>
        上次预览 · {{match:'摘要一致',changed:'摘要不一致',unknown:'未能核对摘要'}[e.preview]}
      </small>}
    </div>)}
    {preview && <EvidencePreview item={preview} close={status=>{remember(preview.id,status);show(undefined)}}/>}
  </section>
}

function Fact({label,value}:{label:string; value?:string|string[]}) {
  if (!value?.length) return null
  return <div className="task-fact"><dt>{label}</dt><dd>{Array.isArray(value) ?
    value.map((v,i)=><p key={i}>{v}</p>) : value}</dd></div>
}

function Progress({task,evidence}:{task:LedgerTask;evidence:ReturnType<typeof useEvidence>}) {
  const {review,blockedReason:reason,resume,usage,budget,acceptance} = task
  const notes = reason || resume?.next || resume?.open?.length || task.lastRejection || resume?.lastCompletedStep!=null
  return <>
    {notes && <dl className="task-notes">
      <Fact label="受阻原因" value={reason?.message}/>
      <Fact label="已核实" value={reason?.verifiedFacts}/>
      <Fact label="缺少证据" value={reason?.missingEvidence}/>
      <Fact label="上次驳回" value={task.lastRejection}/>
      <Fact label="下一步" value={resume?.next}/>
      <Fact label="未解决" value={resume?.open}/>
      {resume?.lastCompletedStep!=null && <Fact label="完成至" value={'第 '+resume.lastCompletedStep+' 步'}/>}
    </dl>}
    {review && <section>
      <h3><Icon name="tasks" size={16}/>提交说明</h3>
      <dl>
        <Fact label="关键假设" value={review.assumptions}/>
        <Fact label="未验证" value={review.blindSpots}/>
        <Fact label="风险边界" value={review.riskBoundary}/>
        <Fact label="取舍" value={review.tradeoffs}/>
        <Fact label="独立复核" value={review.verification==='none'?'未做独立复核':review.verification}/>
      </dl>
    </section>}
    <Evidence key={task.revision} {...evidence}/>
    <section className="task-meta">
      <dl>
        <Fact label="验收方式" value={acceptance?.kind==='checks'?'文件检查':acceptance?.kind==='owner-confirm'?'所有者确认':undefined}/>
        {acceptance?.kind==='checks' && acceptance.checks.map((check,i)=>
          <Fact key={i} label={check.kind==='file-exists'?'文件存在':'文件摘要'} value={[check.path,check.sha256].filter(Boolean)}/>)}
        {usage && <>
          <Fact label="回合" value={usage.rounds+(budget?.maxRounds!=null?' / '+budget.maxRounds:'')+' 轮'}/>
          <Fact label="费用" value={'$'+usage.costUsd.toFixed(4)+(budget?.maxCostUsd!=null?' / $'+budget.maxCostUsd:'')}/>
          <Fact label="用时" value={Math.round(usage.ms/1000)+(budget?.maxMs!=null?' / '+budget.maxMs/1000:'')+' 秒'}/>
        </>}
        <Fact label="任务 ID" value={task.id}/>
        <Fact label="版本" value={String(task.revision)}/>
      </dl>
    </section>
  </>
}

interface Props {
  task:LedgerTask
  bound:string|null
  back:()=>void
  locked:boolean
  onAction:(action:TaskAction,evidence?:EvidenceResult)=>void
  onQuote:(text:string)=>void
  quoteBlocked?:string
}

export function TaskDetail({task,bound,back,locked,onAction,onQuote,quoteBlocked}:Props) {
  const {title,objective,blockedReason,resume,lastRejection} = task
  const options = taskActions(task,bound)
  const evidence = useEvidence(task.id,task.revision)
  const quote = [title,objective!==title && objective,blockedReason && '受阻原因　'+blockedReason.message,
    resume?.next && '下一步　'+resume.next,lastRejection && '上次驳回　'+lastRejection].filter(Boolean).join('\n')
  return <article ref={evidence.container} className="task-detail" data-task-detail={task.id} aria-label="任务详情">
    <header>
      <button className="icon-btn task-back" aria-label="返回任务列表" onClick={back}><Icon name="left"/></button>
      <Phase task={task}/>
      {bound===task.id && <span className="task-bound">本会话</span>}
      <div className="spacer"/>
      <button className="link" aria-label="引用到对话" onClick={()=>onQuote(quote)} disabled={!!quoteBlocked}
        title={quoteBlocked || '将任务信息加入当前草稿'}><Icon name="quote" size={15}/>引用到对话</button>
    </header>
    <div className="task-body" tabIndex={0}>
      <h2>{title || '未命名任务'}</h2>
      <small>更新于 {new Date(task.updatedAt).toLocaleString('zh-CN')}</small>
      {objective && objective!==title && <p className="task-objective">{objective}</p>}
      <Progress task={task} evidence={evidence}/>
      {task.phase==='stopped-by-owner' && <p className="muted">此任务已由所有者停止，需先解除停止状态。</p>}
    </div>
    {!!options.length && <footer className="task-actions">
      {options.map(action=><button key={action} data-task-action={action} disabled={locked || (action==='accept' && !evidence.result)}
        className={action==='cancel'?'link danger':action==='reject'||action==='bind'?'btn':'btn primary'}
        onClick={()=>onAction(action,evidence.result)}>{actions[action][0]}</button>)}
    </footer>}
  </article>
}
