import {useEffect,useState} from 'react'
import {healthText,when,type Turn} from '../lib/research'
import {affectsTurn,matchingVersion,projectReferences,recordReview,targetKey as token,type Impact,type Affected} from '../lib/projectHistory'
import {VersionDiff,type HistoryProps} from './ProjectHistoryParts'
import {Icon} from './Icon'

const labels={finding:'结论',decision:'决策',version:'成果'}
export function ProjectImpact(props:HistoryProps & {focus?:Turn}){
  const {m,initial}=props
  const [selected,select]=useState(initial)
  const [filter,show]=useState('')
  const [origin,scope]=useState(props.focus)
  const [draft,drafting]=useState(false)
  useEffect(()=>{props.editing(draft)},[draft])
  const list=m.changes.filter(h=>(!filter||!!h.review===(filter==='done')) &&
    (!origin||h.targets.some(t=>affectsTurn(m.book,t,origin))))
  const current=list.find(h=>h.path===selected)??list[0]
  const unknown=new Set(projectReferences(m.book).flatMap(s=>s.kind==='file'&&m.check(s)==='unknown'?[s.path]:[]))
  return <>
    <div className="ph-line ph-filters">
      <select aria-label="影响筛选" value={filter} disabled={draft} onChange={e=>show(e.target.value)}>
        <option value="">全部变化</option><option value="open">待复核</option><option value="done">已记录意见</option></select>
      {origin?<><small>来源节点 · {m.name(origin.session)} / {origin.branch} #{origin.seq}</small>
        <button className="link" disabled={draft} onClick={()=>scope(undefined)}>查看整个项目</button></>:<small>沿文件引用与结论关联追踪，复核由你确认。</small>}<div className="spacer"/>
      <button className="btn" data-scan disabled={m.scanning} onClick={m.reload}><Icon name="refresh" size={15}/>{m.scanning?'正在核对':'重新核对'}</button>
    </div>
    {!m.scanning && unknown.size>0 && <details className="ph-warning"><summary>{unknown.size} 份来源暂无法核对</summary>
      {[...unknown].map(s=><p key={s}>{s}</p>)}</details>}
    {current?<div className="ph-records ph-impact">
      <section className="ph-card">
        <div className="ph-line"><h3>变化来源</h3><div className="spacer"/><small>{list.length} 份文件</small></div>
        {list.map(h=><button className="ph-asset" disabled={draft} key={h.path} data-impact={h.path} aria-pressed={current===h} onClick={()=>select(h.path)}>
          <span className="ph-line"><Icon name="files" size={16}/><strong className="truncate">{h.path.slice(m.project.length+1)}</strong></span>
          <span className="ph-line"><span className="ph-tag" data-warn={!h.review}>{h.review?'已复核':healthText[h.reason]}</span><div className="spacer"/><small>涉及 {h.targets.length} 项</small></span>
        </button>)}
      </section>
      <ImpactDetail key={current.path} hit={current} {...props} editing={drafting}/>
    </div>:<div className="ph-empty"><Icon name="nodes" size={32}/><h2>{m.scanning?'正在核对已记录的文件':'暂无匹配的文件变化'}</h2>
      <p>在结论或决策中引用文件，或在成果中心留存版本。修改文件后可点「重新核对」。</p></div>}
  </>
}
function ImpactDetail({hit,m,inspect,archive,asset,decision,finding,timeline,editing}:HistoryProps & {hit:Impact}){
  const [chosen,pick]=useState('')
  const [note,write]=useState('')
  const [compare,toggle]=useState(false)
  const [writing,review]=useState(false)
  useEffect(()=>{editing(writing);return ()=>editing(false)},[writing])
  useEffect(()=>{toggle(false)},[hit.key])
  const t=hit.targets.find(r=>token(r)===chosen)??hit.targets[0]
  const old=t.source??hit.before,now=hit.after
  const copy=matchingVersion(m.book.versions,old)
  const direct=hit.targets.filter(t=>t.direct),related=hit.targets.filter(t=>!t.direct)
  const jump=(t:Affected)=>t.kind==='finding'?
    m.book.findings.some(f=>f.id===t.id && f.revision===t.revision)?finding(t.id):timeline('finding:'+t.id+':'+t.revision):
    t.kind==='decision'?decision(t.id):asset(t.id)
  const branches=(items:Affected[])=>!!items.length && <div className="ph-children">
    {items.map(v=><div className="ph-edge" key={token(v)}>
      <button aria-pressed={t===v} data-affected={v.kind} onClick={()=>{pick(token(v));toggle(false)}}>
        <small>{labels[v.kind]}{v.revision?' v'+v.revision:''}　·　{v.direct?'直接':'间接'}</small><b>{v.title}</b></button>
      {branches(related.filter(r=>r.parent===token(v)))}
    </div>)}
  </div>
  const save=()=>m.run(async()=>{
    const r=await m.fileRequest({op:'probe',path:hit.path})
    if(now?!r.ok || (now.digest?r.digest!==now.digest:r.mtime!==now.mtime||r.size!==now.size):!r.missing){
      m.reload();throw Error('文件状态已变化，请重新复核')
    }
    if(m.edit(b=>recordReview(b,hit,note))){review(false);write('')}
  })
  return <div className="ph-stack">
    <section className="ph-card ph-fields ph-impact-detail">
      <div className="ph-line"><span className="ph-tag" data-warn={!hit.review}>{hit.review?'已复核':'待复核'}</span>
        <h2 className="truncate">{hit.path.slice(m.project.length+1)}</h2>
        <div className="spacer"/>{now && <button className="link" onClick={()=>inspect({...now,page:old.page})}>打开当前文件</button>}</div>
      <div className="ph-versions">
        <div><small>引用时　{when(old.mtime)}</small><b>{old.size} 字节　{old.digest?.slice(0,10)}</b></div>
        <Icon name="arrow" size={16}/>
        <div><small>{now?'当前　'+when(now.mtime):'当前'}</small><b>{now?now.size+' 字节　'+(now.digest?.slice(0,10)??''):'文件缺失'}</b></div>
      </div>
      {copy?<div className="ph-line"><button className="link" onClick={()=>archive({...copy.file,page:old.page})}>查看留存 v{copy.version}</button>
        <div className="spacer"/>{now && <button className="link" data-compare-current onClick={()=>toggle(!compare)}>{compare?'收起差异':'与当前文件对比'}</button>}</div>:
        <small>引用时未保存完整文件，可回看已记录的摘录。</small>}
      {old.excerpt && <div className="ph-next">{old.counter?'反证':'原摘录'}　{old.excerpt}</div>}
      {compare && now && copy && <VersionDiff m={m} left={copy.file} right={now} live/>}
      <div className="ph-line"><h3>影响路径</h3><div className="spacer"/><small>直接关联 {direct.length}　间接关联 {related.length}</small></div>
      <div className="ph-map">
        <div className="ph-root"><Icon name="files" size={19}/><span>{hit.path.split('/').pop()}</span></div>
        {branches(direct)}
      </div>
      <div className="ph-next ph-path"><b>{labels[t.kind]}　{t.title}</b>
        <div className="ph-line"><span>{t.direct?t.via:'经「'+t.via+'」关联'}</span><div className="spacer"/>
          <button className="link" data-open-affected onClick={()=>jump(t)}>查看{labels[t.kind]} →</button></div></div>
      {hit.review && <p className="ph-copy">复核意见 · {when(hit.review.time)}　{hit.review.note}</p>}
      {writing?<><label>复核意见<textarea maxLength={2000} rows={2} aria-label="复核意见" value={note} onChange={e=>write(e.target.value)}
        placeholder="变化是否影响原判断？还需要验证什么？"/></label><div className="ph-line">
        <button className="link" onClick={()=>review(false)}>取消</button><div className="spacer"/>
        <button className="btn primary" data-save-review disabled={!note.trim()||m.scanning} onClick={save}>确认复核</button></div></>:
        <div className="ph-line"><small>只记录本次文件变化的意见，保留原结论及引用。</small><div className="spacer"/>
          <button className="btn primary" data-review onClick={()=>review(true)}>{hit.review?'追加意见':'记录复核意见'}</button></div>}
    </section>
  </div>
}
