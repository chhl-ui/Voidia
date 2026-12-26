import {useEffect,useLayoutEffect,useRef,useState} from 'react'
import {fileSource,healthText,originalTurn,sourceId,when,type Source,type Turn,type DocumentSource,type FileInfo} from '../lib/research'
import {branchLabel} from '../lib/neuralView'
import {matchingVersion} from '../lib/projectHistory'
import {searchProjectFiles,type ProjectModel} from '../lib/useResearch'
import {PreviewContents,type Preview} from './FilePreview'
import {Icon} from './Icon'

export type Inspect=(s:Source,usePage?:(page:number)=>void,archived?:boolean)=>void
export function sourceTitle(m:ProjectModel,s:Source) {
  if(s.kind==='file')return s.path.slice(m.project.length+1)+(s.page?' · '+(/\.xlsx?$/i.test(s.path)?'工作表 ':'第 ')+s.page+(/\.xlsx?$/i.test(s.path)?'':' 页'):'')
  return m.name(s.session)+' / '+branchLabel(s.branch)+' · #'+s.seq
}

export function SourceList({m,sources,inspect,update,fixed}:{m:ProjectModel;sources:Source[];inspect:Inspect;update?:(s:Source[])=>void;fixed?:boolean}){
  return <div className="ph-sources">{sources.map((s,i)=>{
    const health=m.check(s)
    const copy=s.kind==='file' && matchingVersion(m.book.versions,s)
    return <div key={i} className="ph-source" data-health={health}>
      <button type="button" onClick={()=>inspect(s)} disabled={health==='outside'} title={sourceTitle(m,s)}>
        <Icon name={s.kind==='turn'?'branch':'files'} size={16}/>
        <span><b className="truncate">{sourceTitle(m,s)}</b>
        {health!=='outside' && !!s.excerpt && <small>{s.excerpt}</small>}</span>
      </button>
      {health!=='ok' && <em>{healthText[health]}</em>}
      {copy && !update && <button type="button" className="link" data-saved-source title="打开引用时的留存文件"
        onClick={()=>inspect(s,undefined,true)}>留存 v{copy.version}</button>}
      {update?<><button className="ph-tag" type="button" data-counter={!!s.counter} disabled={fixed}
        title="切换支持或反向证据" onClick={()=>update(sources.map((a,n)=>i===n?{...s,counter:!a.counter}:a))}>{s.counter?'反证':'依据'}</button>
        <button className="icon-btn" type="button" aria-label="移除这条来源" onClick={()=>update(sources.filter((_,n)=>n!==i))}><Icon name="close" size={14}/></button></>
        :s.counter && <em>反证</em>}
    </div>
  })}</div>
}

export function TurnPicker({m,pick,exclude=()=>false}:{m:ProjectModel;pick:(t:Turn)=>void;exclude?:(t:Turn)=>boolean}){
  const [sid,choose]=useState('')
  const [term,search]=useState('')
  const [limit,expand]=useState(16)
  const items=m.turns.filter(t=>(!sid || t.session===sid) && !exclude(t) &&
    [m.name(t.session),t.branch,t.question,t.excerpt].join(' ').toLowerCase().includes(term.trim().toLowerCase()))
  return <div className="ph-picker">
    <div className="ph-line">
      <select aria-label="来源会话" value={sid} onChange={e=>choose(e.target.value)}><option value="">全部会话</option>
        {m.rows.map(r=><option key={r.sessionId} value={r.sessionId} disabled={!r.track?.graph}>{m.name(r.sessionId)}{!r.track?.graph?' · 无可用分支图':''}</option>)}
      </select>
      <input type="search" aria-label="查找分支或回答" value={term} onChange={e=>search(e.target.value)} placeholder="搜索分支、问题或回答"/>
    </div>
    {items.slice(0,limit).map(t=><button className="ph-turn" type="button" key={sourceId(t)}
      data-turn={t.node} data-session={t.session} onClick={()=>pick(t)}>
      <span><small>{sourceTitle(m,t)}{m.frozen(t)?' · 已冻结':''}</small>
        <b>{t.question || '对话节点'}</b><span>{t.excerpt || '查看原会话'}</span></span><Icon name="plus" size={16}/></button>)}
    {!items.length && <p className="ph-empty">暂无可选的已完成回答</p>}
    {items.length>limit && <button type="button" className="link" onClick={()=>expand(limit+24)}>显示更多回答</button>}
    {m.moreTracks && <button type="button" className="link" onClick={m.moreTracks}>载入更多会话</button>}
  </div>
}

export function SourcePicker({m,sources,update,inspect,pickFile,fixed}:{m:ProjectModel;sources:Source[];update?:(s:Source[])=>void;inspect:Inspect;pickFile?:(s:DocumentSource)=>void;fixed?:boolean}){
  const [tab,show]=useState<'file'|'turn'>(pickFile || sources[0]?.kind==='turn'?'file':'turn')
  const [term,search]=useState('')
  const [selected,choose]=useState<FileInfo>()
  const path=selected?.relPath??''
  const [page,to]=useState<number>()
  const [excerpt,write]=useState('')
  const [counter,contra]=useState(false)
  const query=tab==='file' && m.listing?.partial?term.trim():''
  const [results,showResults]=useState<ProjectModel['listing']>()
  useEffect(()=>{
    showResults(undefined)
    if(!query)return
    let active=true
    const timer=setTimeout(()=>searchProjectFiles(m.project,query)
      .then(r=>{if(active)showResults(r)})
      .catch(e=>{if(active)showResults({files:[],error:e.message})}),220)
    return ()=>{active=false;clearTimeout(timer)}
  },[query,m.project,m.listing])
  const items=query?results:m.listing
  const match=(items?.files??[]).filter(f=>f.relPath.toLowerCase().includes(term.toLowerCase().trim()))
  const paged=/\.(pdf|docx?|xlsx?|pptx?)$/i.test(path)
  const add=(s:Source)=>{
    if(sources.some(x=>sourceId(s)===sourceId(x))) {m.report('已包含这条来源');return}
    if(s.kind==='file')m.include(s.path)
    update([...sources,{...s,counter}]);m.report('');write('');to(undefined);choose(undefined);contra(false)
  }
  return <div className="ph-add">
    {!pickFile && <div className="ph-line"><div className="segments">
      <button type="button" data-add="turn" aria-pressed={tab==='turn'} onClick={()=>show('turn')}>会话回答</button>
      <button type="button" data-add="file" aria-pressed={tab==='file'} onClick={()=>show('file')}>项目文件</button>
    </div><div className="spacer"/>{!fixed && <label className="ph-check"><input type="checkbox" checked={counter} onChange={e=>contra(e.target.checked)}/>作为反证</label>}</div>}
    {tab==='turn'?<TurnPicker m={m} pick={add} exclude={t=>sources.some(s=>sourceId(s)===sourceId(t))}/>:
      <div className="ph-picker">
        <input type="search" aria-label="查找项目资料" placeholder="按文件名查找" value={term} onChange={e=>search(e.target.value)}/>
        {match.map(f=><button key={f.relPath} aria-pressed={f.relPath===path} data-evidence-path={f.relPath} className="ph-doc" type="button"
          onClick={()=>{if(pickFile){m.include(f.relPath);pickFile(fileSource(m.project,f));return}choose(f);to(undefined);write('')}}><Icon name="files" size={15}/><span>{f.relPath.slice(m.project.length+1)}</span><time>{when(f.mtimeMs)}</time></button>)}
        {!match.length && <p className="ph-empty">{items?.error || (items?'没有匹配的资料':'正在查找…')}</p>}
        {items?.partial && <small>只显示部分结果。可缩小搜索范围，或从文件预览直接记录结论。</small>}
      </div>}
    {tab==='file' && selected && <div className="ph-file-fields">
      <div className="ph-line"><b className="truncate">{selected.name}</b><div className="spacer"/>
        {page && <small>{/\.xlsx?$/i.test(path)?'工作表 '+page:'第 '+page+' 页'}</small>}
        <button type="button" data-browse-evidence className="link" onClick={()=>inspect(fileSource(m.project,selected,page),paged?to:undefined)}>
          {paged?'预览选页':'预览'}</button></div>
      <textarea rows={2} aria-label="证据摘录" maxLength={4000} value={excerpt} onChange={e=>write(e.target.value)} placeholder="关键数据或摘录（可选）"/>
      <button type="button" className="btn" onClick={()=>add(fileSource(m.project,selected,page,excerpt.trim()))}>加入文件依据</button>
    </div>}
  </div>
}

function SourceFile({s,choose,m,archived}:{s:DocumentSource;choose?:(page:number)=>void;m:ProjectModel;archived?:boolean}){
  const [data,load]=useState<Preview & {kind?:string;name?:string}>()
  const reader=useRef<HTMLDivElement>(null)
  const [page,setPage]=useState<number>()
  useLayoutEffect(()=>{
    if(!choose)return
    const host=reader.current
    const sync=()=>setPage(Number(host.querySelector<HTMLElement>('.pdf-page canvas[data-page],.office-view[data-ready]')?.dataset.page)||undefined)
    const observer=new MutationObserver(sync)
    observer.observe(host,{childList:true,subtree:true,attributes:true,attributeFilter:['data-page','data-ready']})
    sync()
    return ()=>observer.disconnect()
  },[choose])
  useEffect(()=>{
    let active=true
    const read=archived?m.fileRequest({op:'preview',path:s.path,digest:s.digest}):window.voidia.previewWorkspaceFile(s.path,true)
    read.then(r=>{
      if(active) load(r?.ok && r.relPath===s.path?r:{ok:false,error:r?.error||'无法确认文件来源'})
    }).catch(()=>{if(active)load({ok:false,error:'读取失败'})})
    return ()=>{active=false}
  },[s,archived])
  const changed=!archived && data?.ok && (s.digest && data.sha256?data.sha256!==s.digest:data.mtimeMs!==s.mtime || data.size!==s.size)
  return <>
    {changed && <p className="ph-warning">文件已更新，下面显示当前版本。请核对原摘录和页码。</p>}
    {s.excerpt && <blockquote>{s.excerpt}</blockquote>}
    <div className="ph-reader" ref={reader}><PreviewContents entry={{name:data?.name??s.path,kind:data?.kind??''}} data={data} initialPage={changed?undefined:s.page} find={false} closeFind={()=>{}}/></div>
    {choose && <footer><small>{changed?'请刷新项目后重新选页':'切换到对应页面或工作表后引用'}</small>
      <button className="btn primary" data-use-page disabled={changed || !page} onClick={()=>choose(page)}>
        {data?.kind==='xlsx'?'引用当前工作表':'引用当前页'}</button></footer>}
  </>
}
function Original({turn,available}:{turn:Turn;available:boolean}){
  const [body,show]=useState<ReturnType<typeof originalTurn>>()
  useEffect(()=>{
    if(!available)return
    let active=true
    // Read only the explicitly opened source. A graph preview alone is
    // never authority to fetch the rest of another conversation.
    window.voidia.sessionBodies({sessionId:turn.session,selectors:[{branchId:turn.branch,seq:turn.seq}],limit:1})
      .then(res=>{if(active)show(res.ok?originalTurn(turn,res.data):null)})
      .catch(()=>{if(active)show(null)})
    return ()=>{active=false}
  },[available,turn])
  const verified=available && body
  return <section className="ph-turn-preview">
    <small>提问 · #{turn.seq}</small><p>{verified?body.question:turn.question}</p>
    <small>{verified?'原回答':'回答预览'} · #{turn.answerSeq}{verified && body.partial?' · 正文已截断':''}</small>
    <p>{verified?body.answer:turn.excerpt}</p>
    {(!available || body===null) && <p className="ph-warning">当前无法核对正文，仅显示保存时的预览。</p>}
  </section>
}
export function SourceDialog({m,s,close,editing,usePage,archived}:{m:ProjectModel;s:Source;close:()=>void;editing:boolean;usePage?:(page:number)=>void;archived?:boolean}) {
  const modal=useRef<HTMLDialogElement>(null)
  useLayoutEffect(()=>{const d=modal.current;d.showModal();return ()=>d.close()},[])
  const health=m.check(s)
  return <dialog ref={modal} className="ph-preview" aria-label="查看原始依据" onCancel={e=>{e.stopPropagation();close()}}>
    <div className="ph-line"><Icon name={s.kind==='file'?'files':'branch'}/><b className="truncate">{sourceTitle(m,s)}</b>
      <div className="spacer"/><button aria-label="关闭依据" className="icon-btn" onClick={close}><Icon name="close"/></button></div>
    {archived && <small className="ph-snapshot">留存版本 · 只读</small>}
    {s.kind==='file'?<SourceFile s={s} m={m} archived={archived} choose={usePage?page=>{usePage(page);close()}:undefined}/>:health==='outside'?<p className="ph-warning">来源会话已移出当前项目。</p>:<>
      <Original turn={s} available={health==='ok'}/>
      <footer>{editing && <small>保存或取消编辑后可跳转到原会话</small>}<button className="btn primary" disabled={editing || m.props.locked || m.busy || health!=='ok'}
        onClick={()=>m.run(()=>m.props.go(s.session,s))}>{s.session===m.props.current?'在神经画布定位':'切换到来源会话并定位'}</button></footer>
    </>}
    {m.error && <p role="alert" className="ph-warning">{m.error}</p>}
  </dialog>
}
