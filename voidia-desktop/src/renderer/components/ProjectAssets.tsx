import {useEffect,useState} from 'react'
import {fileSource,versionStatus,when,type DocumentSource,type Version,type VersionDraft,type VersionStatus} from '../lib/research'
import {captureVersion,latestVersions,markVersion,versionLabel} from '../lib/projectHistory'
import {SourceList,SourcePicker} from './ProjectSources'
import {VersionDiff,type HistoryProps} from './ProjectHistoryParts'
import {Icon} from './Icon'

type Props=HistoryProps & {seed?:DocumentSource}
const fmt=(n:number)=>n<1024?n+' B':n<1048576?(n/1024).toFixed(1)+' KiB':(n/1048576).toFixed(1)+' MiB'
const tail=(s:string)=>s.split('/').pop()
export function ProjectAssets(props:Props){
  const {m,initial,seed,editing,inspect}=props
  const {versions}=m.book
  const [mode,change]=useState<'select'|'capture'|'export'|'browse'>(seed?'capture':'browse')
  const [file,pick]=useState(seed)
  const [selected,select]=useState(initial)
  const [term,search]=useState(''),[filter,show]=useState('')
  const [receipt,report]=useState('')
  const [cart,add]=useState<string[]>([])
  const matches=versions.filter(v=>(!filter || v.status===filter) && [v.title,v.file.path,v.note].some(s=>s.toLowerCase().includes(term.trim().toLowerCase())))
  const rows=latestVersions({...m.book,versions:matches})
  const current=matches.find(v=>v.id===selected)??rows[0]
  const last=versions.find(v=>v.file.path===file?.path)
  useEffect(()=>{editing(mode==='capture')},[mode])
  const stop=()=>{m.report('');change('browse')}
  const begin=(s:DocumentSource)=>{pick(s);change('capture');report('')}
  const saved=(id:string)=>{search('');show('');select(id);stop();m.reload()}
  if(mode==='capture')return <Capture {...props} file={file} last={last} stop={stop} saved={saved}/>
  if(mode==='select')return <div className="ph-card ph-fields ph-file-select">
    <div className="ph-line"><h2>选择项目文件</h2><div className="spacer"/><button className="btn" onClick={stop}>取消</button></div>
    <small>按相对路径管理版本。同路径的新内容会作为下一版留存。</small>
    <SourcePicker m={m} sources={[]} inspect={inspect} pickFile={begin}/>
  </div>
  if(mode==='export'){
    const chosen=versions.filter(v=>cart.includes(v.id))
    const bytes=chosen.reduce((n,v)=>n+v.file.size,0)
    return <section className="ph-card ph-fields">
      <div className="ph-line"><h2>导出成果包</h2><div className="spacer"/>
        <button className="btn" onClick={stop}>取消</button>
        <button className="btn primary" data-write-zip disabled={!chosen.length||chosen.length>50||bytes>200*1024*1024} onClick={()=>m.run(async()=>{
          const result=await m.fileRequest({op:'export',versions:chosen.map(v=>({title:v.title,note:v.note,path:v.file.path,
            digest:v.file.digest,time:v.time,version:v.version,status:v.status}))})
          if(!result.ok)throw Error(result.error)
          stop();report(result.relPath);m.reload()
        })}>生成 ZIP</button></div>
      <p>将 {chosen.length} 个版本（{fmt(bytes)}）和版本清单写入「{m.project}」目录。清单含标题、说明、原路径、状态和内容摘要，省略会话原文。最多 50 个版本、共 200 MiB。</p>
      <div className="ph-line"><button className="link" onClick={()=>add(versions.filter(v=>v.status==='official').map(v=>v.id))}>仅选正式版</button>
        <button className="link" onClick={()=>add(latestVersions(m.book).map(v=>v.id))}>仅选最新版</button></div>
      {versions.map(v=><label className="ph-check ph-pack" key={v.id}><input type="checkbox" checked={cart.includes(v.id)}
        onChange={e=>add(e.target.checked?[...cart,v.id]:cart.filter(id=>id!==v.id))}/>
        <b>{versionLabel(v)}</b><small>{v.file.path}　{versionStatus[v.status]}</small><div className="spacer"/><small>{fmt(v.file.size)}</small></label>)}
    </section>
  }
  return <>
    <div className="ph-line ph-filters">
      <input type="search" aria-label="查找成果" placeholder="查找成果、文件或版本说明" value={term} onChange={e=>search(e.target.value)}/>
      <select aria-label="成果状态" value={filter} onChange={e=>show(e.target.value)}><option value="">全部状态</option>
        {Object.entries(versionStatus).map(([k,v])=><option value={k} key={k}>{v}</option>)}</select>
      <div className="spacer"/>
      <button className="btn" data-export disabled={!current} onClick={()=>{add([current.id]);change('export')}}>导出成果包</button>
      <button className="btn primary" data-new-asset onClick={()=>change('select')}><Icon name="plus" size={15}/>登记成果</button>
    </div>
    {receipt && <div role="status" className="ph-next ph-receipt">已导出到 {receipt}</div>}
    {current?<div className="ph-records ph-library">
      <section className="ph-card">
        <div className="ph-line"><h3>项目成果</h3><div className="spacer"/><small>{rows.length} 项 · {matches.length} 个版本</small></div>
        {rows.map(v=>{
          const active=current.file.path===v.file.path
          const row=active?current:v
          const pending=m.changes.some(h=>!h.review&&h.targets.some(t=>t.kind==='version'&&t.id===row.id))
          return <button className="ph-asset" data-asset={v.file.path} key={v.file.path} aria-pressed={active} onClick={()=>select(v.id)}>
            <span className="ph-line"><Icon name="files" size={17}/><strong className="truncate">{row.title}</strong><div className="spacer"/><small>v{row.version}</small></span>
            <small className="truncate">{row.file.path.slice(m.project.length+1)}</small>
            <span className="ph-line"><span className="ph-tag" data-warn={pending}>{pending?'待复核':versionStatus[row.status]}</span><div className="spacer"/><small>{when(row.time)}</small></span>
          </button>
        })}
      </section>
      <AssetDetail key={current.id} {...props} v={current} select={id=>{select(id);search('');show('')}} begin={begin}/>
    </div>:<section className="ph-empty"><Icon name="files" size={32}/><h2>{versions.length?'没有匹配的成果':'为重要文件保存一个版本'}</h2>
      <p>从项目文件中选择报告、图表、代码或模型，关联来源和结论。原文件修改后仍可回看已留存的内容。</p></section>}
  </>
}

function Capture({m,inspect,file,last,stop,saved}:Props & {file:DocumentSource;last?:Version;stop:()=>void;saved:(id:string)=>void}){
  const [expected]=useState(last?.id??null)
  const [d,set]=useState<VersionDraft>({file,title:last?.title??tail(file.path),note:'',sources:last?.sources??[],links:last?.links??[]})
  const stale=d.links.some(l=>!m.book.findings.some(f=>f.id===l.id&&f.revision===l.revision))
  const ok=d.title.trim() && !stale && file.size<=100*1024*1024 && d.sources.every(s=>m.check(s)==='ok')
  const commit=()=>m.save(d.sources,async signed=>{
    const r=await m.fileRequest({op:'capture',path:file.path,size:file.size,mtime:file.mtime,digest:file.digest})
    if(!r?.ok)throw Error(r?.error||'无法留存文件')
    let id=''
    if(m.edit(b=>{
      const book=captureVersion(b,{...d,file:{...file,digest:r.digest},sources:d.sources.map(signed)},expected)
      id=book.versions[0].id
      return book
    }))saved(id)
  })
  return <div className="ph-compose">
    <div className="ph-line"><h2>{last?'保存新版本 · v'+(last.version+1):'登记成果 · v1'}</h2><div className="spacer"/>
      <button className="btn" onClick={stop}>取消</button>
      <button className="btn primary" data-save-version disabled={!ok||m.busy} onClick={commit}>保存文件快照</button></div>
    <div className="ph-columns">
      <div className="ph-card ph-fields">
        <div className="ph-next"><b>{file.path}</b>{fmt(file.size)}　留存一份本机副本，单文件上限 100 MiB。</div>
        <label>成果标题<input aria-label="成果标题" value={d.title} maxLength={240} onChange={e=>set({...d,title:e.target.value})}/></label>
        <label>版本说明<textarea aria-label="版本说明" rows={3} maxLength={2000} placeholder="这版做了哪些修改？" value={d.note} onChange={e=>set({...d,note:e.target.value})}/></label>
        <h3>关联结论</h3>
        {stale && <button className="link" onClick={()=>set({...d,links:d.links.filter(l=>m.book.findings.some(f=>f.id===l.id&&f.revision===l.revision))})}>移除已失效的关联，再选择当前结论</button>}
        <div className="ph-checklist">{m.book.findings.map(f=><label key={f.id} className="ph-check">
          <input type="checkbox" checked={d.links.some(l=>l.id===f.id && l.revision===f.revision)}
            onChange={e=>set({...d,links:[...d.links.filter(l=>l.id!==f.id),...(e.target.checked?[{id:f.id,revision:f.revision}]:[])]})}/>
          <span>{f.text}</span></label>)}
          {!m.book.findings.length && <small>暂无项目结论</small>}</div>
      </div>
      <div className="ph-card ph-fields"><h3>来源会话与参考资料</h3>
        <SourceList m={m} inspect={inspect} sources={d.sources} update={sources=>set({...d,sources})}/>
        {d.sources.some(s=>m.check(s)!=='ok') && <p className="ph-warning">来源尚未核对，请刷新或重新选择。</p>}
        <SourcePicker m={m} inspect={inspect} sources={d.sources} update={sources=>{
          if(sources.some(s=>s.kind==='file' && s.path===file.path)){m.report('请选择这份成果以外的参考资料');return}
          set({...d,sources})
        }}/>
      </div>
    </div>
  </div>
}

function AssetDetail({v,m,inspect,archive,timeline,impact,select,begin}:Props & {v:Version;select:(id:string)=>void;begin:(f:DocumentSource)=>void}){
  const all=m.book.versions.filter(r=>r.file.path===v.file.path)
  const head=all[0],official=all.find(r=>r.status==='official')
  const [other,compare]=useState('')
  const [state,mark]=useState(v.status)
  const hit=m.changes.find(h=>h.targets.some(t=>t.kind==='version'&&t.id===v.id))
  const current=m.currentFile(v.file.path)
  const alt=all.find(r=>r.id===other)
  const old=alt && alt.version>v.version?v:alt
  const next=old===v?alt:v
  const capture=()=>m.run(async()=>{
    const r=await m.fileRequest({op:'probe',path:v.file.path})
    if(!r.ok)throw Error(r.error)
    if(r.digest===head.file.digest)throw Error('文件与最新留存版本相同，无需重复保存')
    begin({kind:'file',path:v.file.path,size:r.size,mtime:r.mtime,digest:r.digest,excerpt:''})
  })
  return <section className="ph-card ph-fields ph-asset-detail">
    <div className="ph-line"><span className="ph-tag">{versionStatus[v.status]}</span><small>版本 {v.version} / {head.version}</small><div className="spacer"/>
      <button className="link" onClick={()=>timeline('version:'+v.id)}>时间轴</button>
      <button className="btn" data-save-next onClick={capture}>保存新版本</button></div>
    <h2>{v.title}</h2>
    <small>{v.file.path}　·　{fmt(v.file.size)}　·　{when(v.time)}</small>
    {v.note && <p className="ph-copy">{v.note}</p>}
    <div className="ph-line ph-version-bar">{all.map(r=><button key={r.id} data-version={r.version} aria-pressed={r===v}
      title={when(r.time)+'　'+r.note} onClick={()=>select(r.id)}>v{r.version}{r.status==='official'?' · 正式':r.status==='archived'?' · 归档':''}</button>)}</div>
    <div className="ph-line">
      <button className="btn primary" data-preview-version onClick={()=>archive(v.file)}>预览留存版本</button>
      <button className="link" onClick={()=>inspect(v.file)}>查看当前文件</button><div className="spacer"/>
      <select aria-label="对比版本" value={other} onChange={e=>compare(e.target.value)}>
        <option value="">对比版本…</option>
        {all.filter(r=>r!==v).map(r=><option key={r.id} value={r.id}>v{r.version} · {when(r.time)}</option>)}
        {current && <option value="live">当前工作文件</option>}
      </select>
    </div>
    {alt && <><b>版本差异　v{old.version} → v{next.version}</b><VersionDiff m={m} left={old.file} right={next.file}/></>}
    {other==='live' && current && <VersionDiff m={m} left={v.file} right={{...fileSource(m.project,current),digest:current.digest}} live/>}
    {hit && <button className="ph-next ph-alert-row" onClick={()=>impact(hit.path)}>{hit.review?'已记录复核意见':'存在关联变化'}　·　查看影响路径 →</button>}
    <div className="ph-line ph-status"><label>版本状态<select aria-label="修改版本状态" value={state} onChange={e=>mark(e.target.value as VersionStatus)}>
      {Object.entries(versionStatus).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
      {state==='official' && official && official!==v && <small>原正式版 v{official.version} 将归档</small>}
      <div className="spacer"/><button className="btn" data-mark-version disabled={state===v.status}
        onClick={()=>m.edit(b=>markVersion(b,v.id,state))}>确认标记</button>
    </div>
    <h3>来源与关联结论</h3>
    <SourceList m={m} inspect={inspect} sources={v.sources}/>
    {v.links.map(l=>{
      const f=[...m.book.findings,...m.book.past].find(r=>r.id===l.id && r.revision===l.revision)
      const active=m.book.findings.includes(f)
      return <button key={l.id} className="ph-row" disabled={!f} onClick={()=>timeline('finding:'+l.id+':'+l.revision)}>
        <span className="truncate">{f?.text||'来源不可用'}</span><small>第 {l.revision} 版{!active?' · 历史引用':''}</small></button>
    })}
    {!v.links.length&&!v.sources.length && <small>此版本未关联其他材料。</small>}
    <small className="ph-digest" title={v.file.digest}>SHA-256　{v.file.digest}</small>
  </section>
}
