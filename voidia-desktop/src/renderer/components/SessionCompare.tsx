import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { branchLanes, type SessionGraphLike } from '../lib/canvasLayout'
import type { SessionRow } from '../lib/projects'
import { branchLabel, branchTone } from '../lib/neuralView'
import { sessionName } from '../lib/workspace'
import { Icon } from './Icon'

type Transcript = {role:string; text:string}[]
type PeerView = { graph:SessionGraphLike } | { turns:Transcript } | { error:string }
const PAGE_SIZE = 40

// Keep the two graphs separate. Do not read the peer's canvas, bodies, context
// or drafts, and never substitute the active session on an ambiguous response.
function PeerPreview({ row }: {row:SessionRow}) {
  const [result,setResult] = useState<PeerView | null>(null)
  const [attempt,retry] = useState(0)
  const {sessionId,live} = row
  useEffect(() => {
    let disposed = false
    let off: (()=>void) | undefined
    setResult(null)
    const finish = (value:PeerView) => {
      if (disposed) return
      disposed = true
      off?.()
      window.clearTimeout(timeout)
      setResult(value)
    }
    const timeout = window.setTimeout(() => finish({error:'读取会话超时'}), 18000)
    const load = async () => {
      if (live && window.voidia?.sessionGraph) {
        const res = await window.voidia.sessionGraph({sessionId})
        if (disposed) return
        if (res?.ok && res.data) {
          if (res.data.sessionId !== sessionId || !Array.isArray(res.data.nodes) || !Array.isArray(res.data.branches)) {
            finish({error:'无法确认会话图的来源'})
          } else finish({graph:res.data})
          return
        }
      }
      // Closed journals have no live DAG. Present the owner's bounded
      // transcript as messages only, without guessing branches or edges.
      const id = crypto.randomUUID()
      off = window.voidia.onPush(p => {
        if (p.type !== 'query.result' || p.id !== id) return
        if (!p.ok || p.data?.sessionId !== sessionId || !Array.isArray(p.data.turns)) {
          finish({error:'无法读取此会话记录'})
        } else finish({turns:p.data.turns})
      })
      window.voidia.query(id,'transcript',{sessionId,limit:40})
    }
    void load().catch(() => finish({error:'会话读取失败'}))
    return () => { disposed = true; off?.(); window.clearTimeout(timeout) }
  },[sessionId,live,attempt])

  if (!result) return <p className="syn-compare-status" role="status">正在读取会话…</p>
  if ('error' in result) return <p className="syn-compare-status" role="alert">{result.error}　<button className="link" onClick={()=>retry(n=>n+1)}>重试</button></p>
  if ('graph' in result) return <SessionTrack graph={result.graph} />
  return <>
    <div className="syn-track-meta">历史时间线 · 最近 {result.turns.length} 条消息 · 无分支数据</div>
    <div className="syn-past-turns">{result.turns.length ? result.turns.map((t,i) =>
      <section key={i}><b>{t.role==='user'?'博士':'助手'}</b><p>{t.text}</p></section>) : '暂无消息'}</div>
  </>
}

function SessionTrack({graph,locate}:{graph:SessionGraphLike;locate?:(id:string)=>void}) {
  const [offset,setOffset] = useState(0)
  const [expanded,expand] = useState<string|null>(null)
  const ordered = useMemo(() => [...(graph?.nodes ?? [])].sort((a,b)=>a.userSeq-b.userSeq),[graph])
  const branches = graph?.branches ?? []
  const lanes = useMemo(()=>branchLanes(branches),[branches])
  const origins = useMemo(()=>{
    const index = new Map(ordered.map(n=>[n.nodeId,n]))
    return new Map((graph?.edges ?? []).filter(e=>e.kind==='fork').map(e=>[e.toNodeId,index.get(e.fromNodeId)]))
  },[graph,ordered])
  const page = Math.min(offset, Math.max(0,Math.ceil(ordered.length/PAGE_SIZE)-1))
  const end = ordered.length - page*PAGE_SIZE
  const rows = ordered.slice(Math.max(0,end-PAGE_SIZE),end)
  const indices = new Map(rows.map((node,i)=>[node.nodeId,i]))
  const step = Math.min(16,72/Math.max(1,lanes.size-1))
  const width = 28+Math.max(0,lanes.size-1)*step
  const x = (i:number)=>12+(lanes.get(rows[i].branchId) ?? 0)*step
  const y = (i:number)=>i*100+23
  const detail = rows.find(n=>n.nodeId===expanded)
  if (!graph) return <p className="syn-compare-status">当前会话暂未提供分支图</p>
  return <>
    <div className="syn-track-meta">
      {branches.length} 条分支 · {ordered.length} 个节点
      {ordered.length>PAGE_SIZE && <div>
        <button disabled={end<=PAGE_SIZE} onClick={()=>setOffset(page+1)}>更早</button>
        <button disabled={!page} onClick={()=>setOffset(page-1)}>更新</button>
      </div>}
    </div>
    <div className="syn-track-scroll" key={page}>
      <div className="syn-track" style={{paddingLeft:width}}>
        <svg width={width} height={rows.length*100} aria-hidden="true">
          {graph.edges?.map((edge,i)=>{
            const a=indices.get(edge.fromNodeId), b=indices.get(edge.toNodeId)
            if (a===undefined || b===undefined) return null
            const bend = edge.kind==='synthesis' ? y(b)-42 : y(a)+42
            return <path key={i} d={`M${x(a)} ${y(a)} C${x(a)} ${bend},${x(b)} ${bend},${x(b)} ${y(b)}`}
              fill="none" stroke={edge.kind==='synthesis'?'#845baa':branchTone(lanes.get(rows[b].branchId) ?? 0)}
              strokeWidth="1.8" strokeDasharray={edge.kind==='synthesis'?'4 3':undefined} />
          })}
          {rows.map((n,i)=><circle key={n.nodeId} cx={x(i)} cy={y(i)} r="5" stroke="white" strokeWidth="2"
            fill={n.synthesisMeta?'#845baa':branchTone(lanes.get(n.branchId) ?? 0)} />)}
        </svg>
        {rows.map(n => <button type="button" key={n.nodeId} aria-expanded={expanded===n.nodeId}
          style={{'--tone':n.synthesisMeta?'#845baa':branchTone(lanes.get(n.branchId) ?? 0)} as CSSProperties}
          onClick={()=>expand(expanded===n.nodeId?null:n.nodeId)}>
          <small>{branchLabel(n.branchId)} · #{n.userSeq}
            {origins.get(n.nodeId) && `　分自 ${branchLabel(origins.get(n.nodeId).branchId)} #${origins.get(n.nodeId).userSeq}`}
            {n.synthesisMeta && '　合并自 '+branchLabel(n.synthesisMeta.sourceBranch)}</small>
          <b>{n.userPreview || '未命名节点'}</b><span>{n.answerPreview || (n.synthesisMeta?'合并结论':'')}</span>
        </button>)}
        {!rows.length && <p className="syn-compare-status">尚无对话节点</p>}
      </div>
    </div>
    {detail && <section className="syn-track-detail">
      <header><b>{branchLabel(detail.branchId)} · #{detail.userSeq}</b>
        {locate && <button type="button" className="link" onClick={()=>locate(detail.nodeId)}>在画布定位</button>}
        <button className="icon-btn" aria-label="收起预览" onClick={()=>expand(null)}><Icon name="close" size={15}/></button>
      </header>
      <p>{detail.userPreview}</p><p>{detail.answerPreview}</p>
    </section>}
  </>
}

export function SessionCompare({project,current,peers,graph,locate,open,close}: {
  project:string; current:SessionRow; peers:SessionRow[]; graph:SessionGraphLike
  locate:(nodeId:string)=>void; open?:(sessionId:string)=>void; close:()=>void
}) {
  const modal = useRef<HTMLDialogElement>(null)
  const [chosen,choose] = useState(peers[0]?.sessionId)
  const peer = peers.find(row=>row.sessionId===chosen) ?? peers[0]
  useEffect(()=>{
    const el = modal.current
    el.showModal()
    return ()=>el.close()
  },[])
  return <dialog className="syn-compare" ref={modal} aria-label="对照项目会话" onCancel={close}>
    <header>
      <Icon name="projects" size={20}/><h2 className="truncate">{project || '未分组'}</h2>
      <span>会话对照</span>
      <button type="button" className="icon-btn" aria-label="关闭" onClick={close}><Icon name="close"/></button>
    </header>
    <div className="syn-compare-grid">
      <section>
        <div className="syn-compare-title"><span>当前会话</span><b className="truncate">{sessionName(current)}</b></div>
        <SessionTrack graph={graph} locate={locate}/>
      </section>
      <section>
        {peer ? <>
          <div className="syn-compare-title">
            <span>对照会话</span>
            <select aria-label="选择对照会话" value={peer.sessionId} onChange={event=>choose(event.target.value)}>
              {peers.map(s=><option key={s.sessionId} value={s.sessionId}>{sessionName(s)}</option>)}
            </select>
            <button type="button" className="link" disabled={!open} onClick={()=>{close();open?.(peer.sessionId)}}>
              {peer.live || peer.resumable ? '切换会话' : '查看记录'}
            </button>
          </div>
          <PeerPreview key={peer.sessionId} row={peer}/>
        </> : <p className="syn-compare-status">此项目暂无其他会话</p>}
      </section>
    </div>
  </dialog>
}
