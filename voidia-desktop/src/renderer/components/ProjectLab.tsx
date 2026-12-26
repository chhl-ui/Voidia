import {useRef,useState} from 'react'
import {when,type DocumentSource} from '../lib/research'
import {stepNames} from '../lib/studies'
import {addExperiment,chartBy,chartRuns,copySetup,expName,parameterDiff,parameters,parameterText,runBy,runSources,
  type Experiment,type ExperimentDraft} from '../lib/experiments'
import {dataPath} from '../lib/experimentData'
import {SourceList,SourcePicker} from './ProjectSources'
import {ExperimentAnalysis} from './ExperimentAnalysis'
import {ExperimentReports} from './ExperimentReports'
import type {HistoryProps} from './ProjectHistoryParts'
import {Icon} from './Icon'

const tabs={runs:'实验记录',charts:'数据分析',reports:'科研报告'}
type Tab=keyof typeof tabs
type Props=HistoryProps & {study:(id:string)=>void}
export type LabProps=Props & {open:(tab:Tab,id?:string)=>void}
export function ProjectLab(props:Props){
  const {m,initial,editing}=props
  const root=useRef<HTMLDivElement>(null)
  const [busy,setBusy]=useState(false)
  const [view,show]=useState({tab:(chartBy(m.book,initial)?'charts':m.book.reports.some(r=>r.id===initial)?'reports':'runs') as Tab,id:initial})
  const edit=(flag:boolean)=>{setBusy(flag);editing(flag)}
  const open=(tab:Tab,id?:string)=>{
    edit(false);m.report('');show({tab,id})
    root.current?.closest('.ph-body')?.scrollTo(0,0)
  }
  const next={...props,editing:edit,initial:view.id,open}
  const counts=[m.book.experiments.length,m.book.analyses.length,m.book.reports.length]
  return <div className="ex-lab ph-stack" ref={root}>
    <div className="ph-line ex-header"><div className="segments">{(Object.keys(tabs) as Tab[]).map((t,i)=>
      <button key={t} data-ex-tab={t} disabled={busy} aria-pressed={t===view.tab} onClick={()=>{if(t!==view.tab)open(t)}}>
        {tabs[t]} <small>{counts[i]}</small></button>)}</div>
      <div className="spacer"/><small>{busy?'正在编辑 · 保存或取消后可切换':m.scanning?'正在核对实验来源…':'本项目 · 本机留存'}</small>
    </div>
    {view.tab==='runs'?<Runs {...next}/>:view.tab==='charts'?<ExperimentAnalysis {...next}/>:<ExperimentReports {...next}/>}
  </div>
}
function Runs(p:LabProps){
  const {m,initial,open,inspect,study,editing,archive}=p
  const {experiments:runs,steps,analyses}=m.book
  const seed=steps.find(s=>s.id===initial)
  const [id,pick]=useState(runBy(m.book,initial)?.id??runs.find(r=>r.step===seed?.id)?.id)
  const [base,compare]=useState<string>()
  const [term,search]=useState('')
  const [draft,edit]=useState<ExperimentDraft>()
  const list=runs.filter(r=>[expName(r),r.title,r.purpose,parameterText(r.params),r.issue].join(' ').toLowerCase().includes(term.trim().toLowerCase()))
  const r=list.find(r=>r.id===id)??list[0]
  const other=list.length>0?runs.filter(v=>v!==r):[]
  const prior=other.find(v=>v.id===(base??r?.copyOf))??other[0]
  const diff=prior?parameterDiff(prior.params,r.params):[]
  const step=steps.find(s=>s.id===r?.step)
  const scene=m.scenes.find(v=>v.id===r?.scene && m.rows.some(s=>s.sessionId===v.session))
  const choose=(v:Experiment)=>{pick(v.id);compare(undefined)}
  const start=(v?:Experiment)=>{
    editing(true)
    edit(v?copySetup(v):{title:'',purpose:'',params:[],environment:'',status:'done',result:'',next:'',sources:[],step:seed?.id})
  }
  if(draft)return <RunEditor {...p} draft={draft} close={v=>{
    if(v){choose(v);search('')}
    editing(false);edit(undefined)
  }}/>
  return <div className="ex-columns">
    <div className="ph-stack">
      <button className="btn primary" data-ex-new onClick={()=>start()}><Icon name="plus" size={16}/>{seed?'按推演新建实验':'新建实验'}</button>
      {seed&&<small>已关联{stepNames[seed.kind]} · {seed.text}</small>}
      {!!runs.length&&<input type="search" placeholder="查找编号、名称或参数" value={term} onChange={e=>search(e.target.value)}/>}
      <div className="ex-menu">{list.map(v=><button key={v.id} data-ex-run={v.no} className="ph-finding" aria-pressed={v===r} onClick={()=>choose(v)}>
        <span className="ph-line"><strong>{expName(v)}</strong><div className="spacer"/><small>{when(v.time)}</small></span>
        <b>{v.title}</b><span><span className="ph-tag" data-counter={v.status==='failed'}>{v.status==='failed'?'失败':'完成'}</span>
          {v.data?'　'+v.data.path.split('/').pop():''}</span>
      </button>)}</div>
    </div>
    {!r?<div className="ph-card ex-empty"><Icon name="files" size={28}/><h2>{term?'没有匹配的实验':'从第一次观测开始'}</h2>
      <p>保留参数、环境和原始数据，复测时可以直接复制配置。失败的实验也能作为报告依据。</p></div>:
    <article className="ph-card ph-stack">
      <div className="ph-line"><span className="ph-tag">{expName(r)}</span><h2>{r.title}</h2><div className="spacer"/>
        <button className="btn" data-ex-copy onClick={()=>start(r)}>复制配置</button>
        {r.data&&<button className="btn primary" data-ex-analyse onClick={()=>open('charts',r.id)}>分析数据</button>}
      </div>
      <p className="ex-text">{r.purpose}</p>
      <div className="ex-links">
        {step&&<button className="link" onClick={()=>study(step.id)}>{stepNames[step.kind]} · {step.text.slice(0,42)} ↗</button>}
        {scene&&<button className="link" disabled={m.props.locked} onClick={()=>m.run(()=>m.props.resume(scene))}>恢复现场 · {scene.title}</button>}
        {r.scene&&!scene&&<small>原现场已不可用</small>}
        <button className="link" data-ex-write onClick={()=>open('reports',r.id)}>编写报告 ↗</button>
      </div>
      <div className="ph-line"><h3>实验条件</h3><div className="spacer"/>{prior&&<>
        <small>比较</small><select aria-label="参数对照实验" value={prior.id} onChange={e=>compare(e.target.value)}>
          {other.map(v=><option key={v.id} value={v.id}>{expName(v)} · {v.title}</option>)}</select>
      </>}</div>
      {r.environment&&<div className="ex-text">{r.environment}</div>}
      {!!(r.params.length||prior?.params.length)&&<table className="ex-params"><thead><tr><th>参数</th>{prior&&<th>{expName(prior)}</th>}<th>{expName(r)}</th></tr></thead>
        <tbody>{[...new Set([...r.params,...(prior?.params??[])].map(v=>v.name))].map(k=>
          <tr data-changed={diff.some(v=>v.name===k)} key={k}><td>{k}</td>{prior&&<td>{prior.params.find(v=>v.name===k)?.value??'—'}</td>}
            <td>{r.params.find(v=>v.name===k)?.value??'—'}</td></tr>)}</tbody></table>}
      <div className="ex-result" data-failed={r.status==='failed'}>
        {r.result&&<><b>实验结果</b><p>{r.result}</p></>}
        {r.issue&&<><b>失败原因</b><p>{r.issue}</p></>}
        {r.next&&<><b>下一步</b><p>{r.next}</p></>}
      </div>
      <div className="ph-line"><h3>原始数据与依据</h3><div className="spacer"/>
        {r.data&&<button className="link" onClick={()=>archive(r.data)}>查看留存原件</button>}</div>
      <SourceList m={m} inspect={inspect} sources={runSources(r)}/>
      {analyses.filter(a=>chartRuns(a).includes(r.id)).map(a=><button className="link" key={a.id} onClick={()=>open('charts',a.id)}>查看图表 · {a.title} ↗</button>)}
    </article>}
  </div>
}

function RunEditor({m,inspect,draft,close}:LabProps & {draft:ExperimentDraft;close:(r?:Experiment)=>void}){
  const [d,edit]=useState(draft),[fields,setFields]=useState(parameterText(d.params))
  const change=(v:Partial<ExperimentDraft>)=>edit({...d,...v})
  const put=(data:DocumentSource)=>{
    if(!dataPath.test(data.path)){m.report('请选择 CSV、TSV、TXT、DAT、JSON 或 Excel 数据文件');return}
    if(data.size>12*1024**2){m.report('数据文件超过 12 MiB，请分表留存');return}
    change({data});m.report('')
  }
  const save=()=>m.save(d.data?[d.data,...d.sources]:d.sources,async signed=>{
    const data=d.data?signed(d.data) as DocumentSource:undefined
    const next={...d,params:parameters(fields),sources:d.sources.map(signed),data}
    addExperiment(m.book,next)
    if(data){
      const {size,mtime,path,digest}=data
      const r=await m.fileRequest({op:'capture',path,size,mtime,digest})
      if(!r.ok||r.digest!==digest)throw Error(r.error||'原始数据未能留存')
    }
    let saved:Experiment
    if(m.edit(b=>{const v=addExperiment(b,next);saved=v.experiments[0];return v}))close(saved)
  })
  return <div className="ph-stack">
    <div className="ph-line"><h2>{d.copyOf?'复制配置 · 新实验':'新建实验'}</h2><div className="spacer"/>
      <button className="btn" onClick={()=>close()}>取消</button>
      <button className="btn primary" data-ex-save onClick={save}>保存实验</button></div>
    <div className="ph-columns">
      <div className="ph-card ph-fields">
        <label>实验名称<input data-ex-title maxLength={160} value={d.title} onChange={e=>change({title:e.target.value})}/></label>
        <label>目的<textarea data-ex-purpose maxLength={4000} rows={2} value={d.purpose} onChange={e=>change({purpose:e.target.value})}/></label>
        <label>关联研究推演<select data-ex-step value={d.step??''} onChange={e=>change({step:e.target.value||undefined})}><option value="">独立实验</option>
          {m.book.steps.filter(v=>v.kind==='plan'||v.kind==='hypothesis').map(v=><option key={v.id} value={v.id}>{stepNames[v.kind]} · {v.text.slice(0,90)}</option>)}</select></label>
        <label>参数 · 每行一项<textarea data-ex-params rows={4} placeholder={'波长 = 633 nm\n温度 = 20 °C'} value={fields} onChange={e=>setFields(e.target.value)}/></label>
        <label>运行环境<input data-ex-env maxLength={4000} placeholder="仪器、版本或环境条件" value={d.environment} onChange={e=>change({environment:e.target.value})}/></label>
        <label>工作现场<select aria-label="工作现场" value={d.scene??''} onChange={e=>change({scene:e.target.value||undefined})}><option value="">不关联现场</option>
          {m.scenes.filter(v=>m.rows.some(r=>r.sessionId===v.session)).map(v=><option key={v.id} value={v.id}>{v.title} · {m.name(v.session)} / {v.branch}</option>)}</select></label>
        <label>实验状态<select data-ex-status value={d.status} onChange={e=>change({status:e.target.value as ExperimentDraft['status'],issue:''})}>
          <option value="done">完成</option><option value="failed">失败</option></select></label>
        <label>结果<textarea data-ex-result maxLength={4000} value={d.result} onChange={e=>change({result:e.target.value})}/></label>
        {d.status==='failed'&&<label>失败原因<textarea data-ex-issue maxLength={4000} value={d.issue??''} onChange={e=>change({issue:e.target.value})}/></label>}
        <label>改进与下一步<textarea data-ex-next maxLength={4000} value={d.next} onChange={e=>change({next:e.target.value})}/></label>
      </div>
      <div className="ph-stack">
        <div className="ph-card ph-stack" data-ex-data>
          <h3>原始数据</h3><small>保存后留存一份原件 · CSV / TSV / TXT / DAT / JSON / Excel，最大 12 MiB</small>
          {d.data?<><SourceList m={m} inspect={inspect} sources={[d.data]}/><button className="link" onClick={()=>change({data:undefined})}>重新选择</button></>:
            <SourcePicker m={m} inspect={inspect} sources={[]} pickFile={put}/>}
        </div>
        <div className="ph-card ph-stack"><h3>关联会话、代码和其他依据</h3>
          <SourceList m={m} inspect={inspect} sources={d.sources} update={sources=>change({sources})} fixed/>
          <SourcePicker m={m} inspect={inspect} sources={d.sources} update={sources=>change({sources})} fixed/>
        </div>
      </div>
    </div>
  </div>
}
