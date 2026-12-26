import {useEffect,useState} from 'react'
import {lookupFiles} from '../lib/useResearch'
import {sourceId,statusText,when,type Book,type DocumentSource} from '../lib/research'
import {chartBy,chartRuns,expName,runBy,type LabReport,type SavedReport} from '../lib/experiments'
import {buildReport,exportReport,references,reportSources,reportWarnings,sectionFacts,storeReport} from '../lib/labReports'
import {captureVersion} from '../lib/projectHistory'
import {ExperimentPlot,chartPNG} from './ExperimentPlot'
import {SourceList} from './ProjectSources'
import type {LabProps} from './ProjectLab'

const formats={md:'Markdown',docx:'Word',pdf:'PDF'}
type Format=keyof typeof formats
const tags=['实验记录','分析图表','结论与证据']
function chart(b:Book,id:string){
  const a=chartBy(b,id),name=(key:string)=>expName(runBy(b,key))
  return {series:a.series,mode:a.mode,name,delta:a.difference?name(a.baseline):undefined}
}
function uniqueSources(b:Book,r:LabReport){
  return [...new Map(reportSources(b,r).map(s=>[JSON.stringify([sourceId(s),s.kind==='file'?s.digest:null,s.counter]),s])).values()]
}
export function ExperimentReports(p:LabProps){
  const {m,initial,editing,open}=p
  const b=m.book,a=chartBy(b,initial),run=runBy(b,initial)
  const [id,view]=useState(initial??b.reports[0]?.id)
  const [selection,pick]=useState<string[][]>([a?chartRuns(a):run?[run.id]:[],a?[a.id]:[],a&&b.findings.some(v=>v.id===a.finding)?[a.finding]:[]])
  const [draft,edit]=useState<LabReport>()
  const r=b.reports.find(v=>v.id===id)
  const flagged=new Set(r?reportWarnings(b,r,m.check).map(v=>v.index):[])
  const compose=()=>{
    try{edit(buildReport(b,selection[0],selection[1],selection[2]));editing(true);m.report('')}
    catch(e){m.report(e.message)}
  }
  const cancel=()=>{editing(false);edit(undefined);m.report('')}
  const save=()=>m.save(uniqueSources(b,draft),()=>{
    let result:SavedReport
    if(m.edit(book=>{const next=storeReport(book,draft);result=next.reports[0];return next})){
      view(result.id);cancel()
    }
  })
  const choices=[
    b.experiments.map(v=>({id:v.id,text:expName(v)+' · '+v.title+(v.status==='failed'?' · 失败':'')})),
    b.analyses.map(v=>({id:v.id,text:v.title})),
    b.findings.map(v=>({id:v.id,text:statusText[v.status]+' · '+v.text}))
  ]
  if(!b.experiments.length)return <div className="ph-card ex-empty"><h2>报告从实验记录开始</h2>
    <button className="btn primary" onClick={()=>open('runs')}>前往实验记录</button></div>
  if(draft)return <Reader {...p} doc={draft} edit={edit} cancel={cancel} save={save}/>
  return <div className="ex-columns ex-reports">
    <div className="ph-stack ex-library">
      <button data-ex-new-report className="btn primary" onClick={()=>{view(undefined);pick([[],[],[]])}}>＋ 新建报告</button>
      <div className="ex-menu">{b.reports.map(v=><button className="ph-finding" data-ex-saved-report key={v.id} aria-pressed={r===v} onClick={()=>view(v.id)}>
        <b>{v.title}</b><small>{when(v.time)} · {v.sections.length} 节</small></button>)}</div>
      {r&&<nav className="ex-index" aria-label="报告目录">
        <div className="ph-line"><h3>章节目录</h3><div className="spacer"/>
          <button className="link" onClick={e=>e.currentTarget.closest('.ph-body')?.scrollTo(0,0)}>回到顶部 ↑</button>
        </div>
        {r.sections.map((s,i)=><button key={i} title={s.title} data-ex-jump={i} data-warn={flagged.has(i)}
          onClick={()=>document.getElementById('ex-section-'+i)?.scrollIntoView({block:'start'})}>
          <span>{String(i+1).padStart(2,'0')}</span><span className="truncate">{s.title}</span>
          {flagged.has(i)&&<small>待复核</small>}
        </button>)}
      </nav>}
    </div>
    {r?<Reader key={r.id} {...p} doc={r} duplicate={()=>{edit({title:r.title.slice(0,150)+' · 修订',sections:r.sections});editing(true)}}/>:
      <div className="ph-card ph-stack">
        <div className="ph-line"><h2>选择报告材料</h2><div className="spacer"/><button className="btn primary" data-ex-build onClick={compose}>生成可编辑草稿</button></div>
        <small>选择图表会自动带入对应实验。生成后可逐节编辑，每次保存均保留独立版本。</small>
        {choices.map((items,i)=><div className="ex-choices" key={i}><h3>{tags[i]} · {selection[i].length}</h3>
          {!items.length&&<small>暂无记录</small>}
          {items.map(v=><label key={v.id} className="ph-check" title={v.text}>
            <input type="checkbox" data-ex-choice={i} checked={selection[i].includes(v.id)} onChange={e=>pick(selection.map((ids,j)=>
              i!==j?ids:e.target.checked?[...ids,v.id]:ids.filter(id=>id!==v.id)))}/><span>{v.text.slice(0,130)}</span></label>)}
        </div>)}
      </div>}
  </div>
}

type ReaderProps=LabProps & {doc:LabReport;edit?:(d:LabReport)=>void;duplicate?:()=>void;cancel?:()=>void;save?:()=>void}
// Check only the parent directories of sources in the open report. The
// expensive digest check runs on change, focus, explicit refresh and export.
function WatchSources({m,doc}:Pick<ReaderProps,'m'|'doc'>){
  const paths=[...new Set(reportSources(m.book,doc).flatMap(s=>s.kind==='file'?[s.path]:[]))]
  const signature=JSON.stringify(paths.map(path=>{
    const file=m.currentFile(path)
    return [path,file?.mtimeMs,file?.size]
  }))
  useEffect(()=>{
    const refs:[string,number,number][]=JSON.parse(signature)
    if(!refs.length)return
    let live=true,timer:number
    const tick=async()=>{
      const files=await lookupFiles(refs.map(([path])=>path),()=>live)
      if(!live)return
      if(refs.some(([path,time,size])=>files.has(path) && (files.get(path)?.mtimeMs!==time||files.get(path)?.size!==size))){
        m.reload()
        return
      }
      timer=window.setTimeout(tick,6000)
    }
    timer=window.setTimeout(tick,6000)
    return ()=>{live=false;clearTimeout(timer)}
  },[signature])
  return null
}
function Reader({m,doc,edit,cancel,save,duplicate,timeline,asset,open,inspect}:ReaderProps){
  const [receipt,show]=useState<{path:string;version?:string}>()
  const b=m.book
  const available=doc.sections.every(s=>s.runs.every(id=>runBy(b,id)) && s.charts.every(id=>chartBy(b,id)) && sectionFacts(b,s).every(Boolean))
  if(!available)return <div className="ph-warning">报告材料已不可用，无法继续。{cancel&&<button className="link" onClick={cancel}>取消编辑</button>}</div>
  const issues=reportWarnings(b,doc,m.check)
  const exportAs=(format:Format)=>m.save(uniqueSources(b,doc),async()=>{
    const report=exportReport(b,doc,id=>chartPNG(chart(b,id)))
    const out=await m.fileRequest({op:'report',format,report})
    if(!out.ok)throw Error(out.error||'未能导出报告')
    const path=out.relPath
    show({path});m.reload()
    const meta=await m.fileRequest({op:'probe',path})
    if(!meta.ok||meta.digest!==out.digest)throw Error('导出后文件发生变化，未登记成果')
    const file:DocumentSource={kind:'file',path,digest:meta.digest,mtime:meta.mtime,size:meta.size,excerpt:''}
    const copy=await m.fileRequest({...file,op:'capture'})
    if(!copy.ok)throw Error('已导出文件，留存版本失败 · '+copy.error)
    const links=[...new Map(doc.sections.flatMap(s=>s.links).map(l=>[l.id,l])).values()]
    let version:string
    if(m.edit(book=>{
      const next=captureVersion(book,{file,title:doc.title,note:'实验室 · '+formats[format],links,sources:uniqueSources(b,doc)},null)
      version=next.versions[0].id
      return next
    }))show({path,version})
  })
  return <article className="ex-document ph-stack">
    {!m.busy&&!m.scanning&&!issues.length&&<WatchSources m={m} doc={doc}/>}
    <div className="ph-card ph-stack ex-cover">
      {edit?<div className="ph-line">
        <input aria-label="报告标题" data-ex-report-title value={doc.title} maxLength={160} onChange={e=>edit({...doc,title:e.target.value})}/>
        <div className="spacer"/><button className="btn" onClick={cancel}>取消</button>
        <button className="btn primary" disabled={!!issues.length} data-ex-report-save onClick={save}>保存报告</button>
      </div>:<>
        <h2>{doc.title}</h2>
        <div className="ph-line"><button className="btn" disabled={!!issues.length} onClick={duplicate}>修订副本</button>
          <div className="spacer"/><small>导出到项目</small>
          {(Object.keys(formats) as Format[]).map(f=><button className="btn" key={f} disabled={!!issues.length||m.scanning}
            data-ex-export={f} onClick={()=>exportAs(f)}>{formats[f]}</button>)}</div>
        {receipt&&<div className="ph-line ex-receipt" role="status"><span>已导出 · {receipt.path}</span><div className="spacer"/>
          {receipt.version&&<button className="link" data-ex-asset onClick={()=>asset(receipt.version)}>查看成果 ↗</button>}</div>}
      </>}
      {issues.length>0&&<div className="ph-warning" data-ex-stale>有 {issues.length} 节需要核对 · {m.scanning?'正在读取来源':'请检查下方标记，来源变更后请用新记录生成报告。'}
        <button className="link" onClick={m.reload}>重新核对</button></div>}
    </div>
    {doc.sections.map((s,i)=>{
      const warn=issues.find(w=>w.index===i)
      const facts=sectionFacts(b,s)
      const update=(key:'title'|'body',value:string)=>edit({...doc,sections:doc.sections.map((v,j)=>i===j?{...v,[key]:value}:v)})
      return <section className="ph-card ph-stack" key={i} id={'ex-section-'+i} data-ex-section={i} data-invalid={!!warn}>
        <div className="ph-line"><span className="ex-n">{String(i+1).padStart(2,'0')}</span>
          {edit?<input value={s.title} aria-label={'第 '+(i+1)+' 节标题'} maxLength={160} onChange={e=>update('title',e.target.value)}/>:<h3>{s.title}</h3>}</div>
        {warn&&<div className="ph-warning">{warn.reason}</div>}
        {s.charts.map(id=><ExperimentPlot key={id} {...chart(b,id)}/>)}
        {edit?<textarea aria-label={s.title+' 正文'} value={s.body} maxLength={30000} rows={Math.min(12,Math.max(3,s.body.split('\n').length+1))}
          onChange={e=>update('body',e.target.value)}/>:<p className="ex-text">{s.body}</p>}
        {!edit&&<div className="ex-links">
          {s.runs.map(id=><button key={id} className="link" onClick={()=>open('runs',id)}>{expName(runBy(b,id))} ↗</button>)}
          {s.charts.map(id=><button key={id} className="link" onClick={()=>open('charts',id)}>查看图表数据 ↗</button>)}
          {facts.map(f=><button key={f.id} className="link" title={f.text} onClick={()=>timeline('finding:'+f.id+':'+f.revision)}>结论 v{f.revision} · {f.text.slice(0,14)} ↗</button>)}
        </div>}
        {(s.runs.length>0||facts.length>0)&&<details><summary>原始依据与版本</summary>
          <SourceList m={m} sources={uniqueSources(b,{title:doc.title,sections:[s]})} inspect={inspect}/>
          {references(b,s).map((v,k)=><small key={k}>{v}</small>)}</details>}
      </section>
    })}
  </article>
}
