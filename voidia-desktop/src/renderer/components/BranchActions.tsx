import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { GraphNode, LayoutNode, SessionGraphLike } from '../lib/canvasLayout'
import { branchLabel, completedAnswer } from '../lib/neuralView'
import type { useComms } from '../lib/useComms'
import { Icon } from './Icon'
import { MergeMargin } from './Companion'

type Comms = ReturnType<typeof useComms>
type Action = 'fork' | 'merge'
interface BranchProps {
  graph: SessionGraphLike
  node: LayoutNode
  busy: boolean
  frozenBranches: Comms['frozenBranches']
  setBranchFrozen: Comms['setBranchFrozen']
  fork: Comms['forkFrom']
  merge: Comms['synthesizeToMain']
  reveal: (target:{nodeId?:string;branchId?:string})=>void
  focus: ()=>void
  focused: boolean
  chat: ()=>void
  notify: (message:string)=>void
}

export function BranchActions(props:BranchProps) {
  const {graph,node,busy,frozenBranches,setBranchFrozen,focus,focused,chat,notify} = props
  const [action,setAction] = useState<Action | null>(null)
  const id = node.branchId
  const frozen = frozenBranches.has(id)
  const targetFrozen = frozenBranches.has('main')
  const canUse = node.graphNode && completedAnswer(node.graphNode) !== null
  const meta = graph?.branches?.find(b=>b.branchId===id)
  const hint = busy ? '等待当前操作结束' : frozen ? '解冻后可操作' : !canUse ? '请选择已完成的回答' : ''
  return <>
    <div className="syn-action-row">
      <button type="button" data-action="chat" className="syn-emphasis" onClick={chat} disabled={busy}>
        <Icon name="chat" size={14}/>{frozen ? '查看对话' : '进入对话'}
      </button>
      <button type="button" aria-pressed={focused} onClick={focus}><Icon name="fit" size={14}/>{focused?'退出聚焦':'聚焦分支'}</button>
      <button type="button" data-action={frozen?'thaw':'freeze'} disabled={busy}
        title="在本机暂停此分支的发言、分叉与合并，可随时解冻" onClick={()=>{
          try {
            setBranchFrozen(id,!frozen)
            notify(`已${frozen?'解冻':'在本机冻结'}「${branchLabel(id)}」`)
          } catch { notify('无法保存本机冻结状态，请检查工作区和本机存储') }
        }}><Icon name={frozen?'restore':'freeze'} size={14}/>{frozen?'解冻':'冻结'}</button>
    </div>
    {node.graphNode && <div className="syn-action-row">
      <button type="button" data-action="fork" disabled={!!hint} title={hint} onClick={()=>setAction('fork')}>
        <Icon name="branch" size={15}/>从此分叉
      </button>
      {id !== 'main' && <button type="button" data-action="merge" disabled={!!hint || targetFrozen}
        title={targetFrozen?'请先解冻主干':hint} onClick={()=>setAction('merge')}>
        <Icon name="merge" size={15}/>合并到主干
      </button>}
    </div>}
    {(frozen || (targetFrozen && id!=='main') || (!canUse && node.graphNode)) &&
      <small>{frozen?'本机已冻结，可查看和定位。':targetFrozen?'解冻主干后可合并。':'请选择已完成的回答进行分叉或合并。'}</small>}
    {action && <BranchDialog {...props} turn={node.graphNode} action={action} close={()=>setAction(null)}
      busy={busy || frozen || (action==='merge' && targetFrozen) || !canUse} />}
    {meta?.worktreeReclaimSuggested && <small>此分支的工作树已超过 7 天，建议检查后回收。</small>}
  </>
}

function BranchDialog({graph,turn,busy,fork,merge,reveal,notify,action,close}: BranchProps & {
  turn:GraphNode; action:Action; close:()=>void
}) {
  const modal = useRef<HTMLDialogElement>(null)
  const [name,setName] = useState('')
  const [write,setWrite] = useState(false)
  const [summary,setSummary] = useState('')
  const [chosen,choose] = useState(new Set([completedAnswer(turn)]))
  const [pending,setPending] = useState(false)
  const [error,setError] = useState('')
  const inFlight = useRef(false)
  const source = turn.branchId
  const branching = action==='fork'
  const id = name.trim()
  const invalidName = id && (!/^[a-zA-Z0-9._-]{1,64}$/.test(id) ? '可用 1 至 64 位英文字母、数字、点、下划线或短横线'
    : id === 'main' || graph.branches?.some(b=>b.branchId===id) ? '分支名已存在' : '')
  const eligible = branching ? [] : graph.nodes.filter(n=>n.branchId===source && completedAnswer(n)!==null)
  const disabled = busy || pending || (branching ? !!invalidName : !chosen.size || !summary.trim())
  useEffect(()=>{
    const el = modal.current
    el.showModal()
    el.querySelector<HTMLElement>('input:checked')?.scrollIntoView({block:'nearest'})
    return ()=>el.close()
  },[])
  const submit = async (e:FormEvent) => {
    e.preventDefault()
    if (disabled || inFlight.current) return
    inFlight.current = true
    setPending(true)
    setError('')
    try {
      if (branching) {
        const result = await fork({sourceBranch:source, atSeq:completedAnswer(turn), anchorNodeId:turn.nodeId,
          mode:write?'workspace-write':'readonly-think', ...(id ? {newBranchId:id} : {})})
        reveal({branchId:result.branchId})
        notify(`已创建「${result.branchId}」，进入对话后可发送第一条消息`)
      } else {
        const result = await merge(summary.trim(),[...chosen],source)
        reveal({nodeId:result.nodeId,branchId:'main'})
        notify(`已将「${source}」的结论合并到主干，保留原分支`)
      }
      close()
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败，请重试')
    } finally {
      inFlight.current = false
      setPending(false)
    }
  }
  return <dialog ref={modal} className="syn-operation" aria-label={branching?'新建分支':'合并到主干'}
    onCancel={e=>{e.preventDefault(); if(!pending) close()}}>
    <form onSubmit={submit}>
      <header><Icon name={branching?'branch':'merge'} size={20}/><h2>{branching?'新建分支':'合并到主干'}</h2>
        <button type="button" className="icon-btn" aria-label="关闭" disabled={pending} onClick={close}><Icon name="close"/></button>
      </header>
      {branching ? <>
        <div className="syn-source"><b>{branchLabel(source)} · #{turn.userSeq}</b><p>{turn.userPreview}</p></div>
        <label>分支名 <small>可选</small>
          <input autoFocus name="branch" maxLength={64} placeholder="留空自动命名" value={name}
            disabled={pending} onChange={e=>setName(e.target.value)}/>
        </label>
        {invalidName && <p className="danger" role="alert">{invalidName}</p>}
        <div className="syn-tier-switch" role="group" aria-label="分叉模式">
          <button type="button" aria-pressed={!write} disabled={pending} onClick={()=>setWrite(false)}>只读推演</button>
          <button type="button" aria-pressed={write} disabled={pending} onClick={()=>setWrite(true)}>写分叉</button>
        </div>
        <p className="muted">{write?'可在共享工作区修改文件，仍受权限控制。':'只读分支可继续讨论，不会修改工作区文件。'}创建后不会自动发消息。</p>
      </> : <>
        <div className="syn-merge-path"><b>{source}</b><Icon name="arrow" size={16}/><b>主干</b>
          <span>已选 {chosen.size} / 20</span></div>
        <div className="syn-merge-answers" role="group" aria-label="合并来源">
          {eligible.map(n=>{
            const seq = completedAnswer(n)
            return <label key={n.nodeId}>
              <input type="checkbox" checked={chosen.has(seq)} value={seq} disabled={pending || (!chosen.has(seq) && chosen.size>=20)}
                onChange={e=>{
                  const next = new Set(chosen)
                  if (e.target.checked) next.add(seq)
                  else next.delete(seq)
                  choose(next)
                }}/>
              <span><b>#{n.userSeq}　{n.userPreview}</b><small>{n.answerPreview}</small></span>
            </label>
          })}
        </div>
        <MergeMargin session={graph.sessionId} branch={source} answers={chosen}/>
        <label>合并结论 <small>{summary.trim().length} / 500</small>
          <textarea rows={3} maxLength={500} value={summary} disabled={pending} placeholder="写下要带回主干的结论与保留意见" onChange={e=>setSummary(e.target.value)}/>
        </label>
        <p className="muted">只追加结论与来源，保留原分支。不会合并文件或工作树。</p>
      </>}
      {error && <p className="danger" role="alert">{error}</p>}
      <footer>
        <button type="button" className="btn" disabled={pending} onClick={close}>取消</button>
        <button type="submit" className="btn primary" disabled={disabled}>{pending?'提交中…':branching?'创建分支':'确认合并'}</button>
      </footer>
    </form>
  </dialog>
}
