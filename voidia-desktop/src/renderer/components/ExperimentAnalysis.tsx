import {useEffect,useMemo,useState} from 'react'
import {loadData,type Dataset} from '../lib/experimentData'
import {indexStudies} from '../lib/studies'
import {when} from '../lib/research'
import {compareSeries,label,modes,questionFor,selectPoints,seriesFor,type Mode,type Series,type Point} from '../lib/measurements'
import {addAnalysis,chartBy,chartRuns,expName,runBy,runSources,seriesSummary,type Analysis} from '../lib/experiments'
import {ExperimentPlot,colors} from './ExperimentPlot'
import type {LabProps} from './ProjectLab'

type Input={id:string;x?:number;y?:number;data?:Dataset;sheet?:number}
function SourceControl({m,input,update,n,remove,move,delta}:Pick<LabProps,'m'> & {
  input:Input;update:(v:Partial<Input>)=>void;n:number;remove:()=>void;move:()=>void;delta:boolean
}){
  const r=runBy(m.book,input.id),d=input.data,t=d?.table
  useEffect(()=>{
    if(d)return
    let live=true
    loadData(m.fileRequest,r.data,input.sheet).then(data=>{
      const cols=data.table?.columns.flatMap((c,i)=>c.numeric?[i]:[])??[]
      if(live)update({data,x:cols.length>1?cols[0]:-1,y:cols[1]??cols[0]})
    }).catch(e=>{if(live)update({data:{sheets:[],error:e.message||'读取失败'}})})
    return ()=>{live=false}
  },[r.id,r.data.digest,input.sheet])
  return <div className="ex-input" data-ex-input={n}>
    <div className="ph-line"><b style={{color:delta&&!n?'#556360':colors[delta?n-1:n]}}>{expName(r)}</b>
      <span className="truncate" title={r.title}>{r.title}</span><div className="spacer"/>
      {n>0?<button className="link" title="移到首位作为基准" onClick={move}>设基准</button>:<small>基准</small>}
      <button className="link" aria-label={'移除 '+expName(r)} onClick={remove}>×</button></div>
    <small className="truncate">{r.data.path.split('/').pop()}{t?' · '+t.rows.length+' 行':''}</small>
    {!d&&<small>读取留存数据…</small>}
    {!!d?.sheets.length&&<select aria-label="数据工作表" value={d.index} onChange={e=>update({data:undefined,sheet:Number(e.target.value)})}>
      {d.sheets.map(s=><option key={s.index} value={s.index}>{s.name}</option>)}</select>}
    {d?.error&&<p className="ph-warning">{d.error}</p>}
    {t&&<><div className="ph-columns">{(['x','y'] as const).map(axis=>
      <label key={axis}>{axis.toUpperCase()} 轴<select data-ex-axis={axis} value={input[axis]} onChange={e=>update({[axis]:Number(e.target.value)})}>
        {axis==='x'&&<option value={-1}>行号</option>}
        {t.columns.map((c,i)=><option key={i} disabled={!c.numeric} value={i}>{label(c.name,c.unit)}</option>)}</select></label>)}</div>
      {!!t.formulas&&<small>含 {t.formulas} 个公式 · 仅读取缓存值，未重新计算</small>}
      <details><summary>查看列与缺失值</summary>{t.columns.map((c,i)=>
        <small key={i}>{label(c.name,c.unit)}　{c.numeric} 数值 · {c.missing} 缺失 · {c.invalid} 非数值</small>)}</details>
    </>}
  </div>
}

function Statistics({series,name}:{series:Series[];name:(id:string)=>string}){
  return <div className="ex-stats">{series.map((s,i)=><div key={s.run}>
    <b style={{color:colors[i]}}>{name(s.run)}</b><span>{seriesSummary(s)}</span>
    <small>原表 {s.missing} 缺失 · {s.invalid} 无效 · {s.unmatched} 未配对</small></div>)}</div>
}
function analyse(inputs:Input[],delta:boolean,mode:Mode){
  if(!inputs.length || inputs.some(v=>!v.data?.table))return {}
  try{
    const values=inputs.map(v=>seriesFor(v.data.table,v.id,v.x,v.y))
    const series=compareSeries(values,delta)
    if(mode==='heat'&&series.some(s=>new Set(s.points.map(p=>p.x)).size!==s.points.length))
      throw Error('热力图需要唯一的横轴值，请先汇总重复测量')
    const {points,...basis}=values[0]
    return {series,basis:delta?basis:undefined}
  }catch(e){return {error:e.message}}
}
export function ExperimentAnalysis(p:LabProps){
  const {m,initial}=p
  const [saved,view]=useState(chartBy(m.book,initial)?.id)
  const a=chartBy(m.book,saved)
  const [editing,edit]=useState(false)
  return <>
    {!editing&&m.book.analyses.length>0&&<div className="ph-line ex-browse">
      <h3>分析工作台</h3><div className="spacer"/>
      <select aria-label="留存图表" value={a?.id??''} onChange={e=>view(e.target.value)}>
        <option value="">新分析</option>{m.book.analyses.map(v=><option key={v.id} value={v.id}>{v.title} · {when(v.time)}</option>)}</select>
      {a&&<button className="btn" data-ex-plot-new onClick={()=>view(undefined)}>新分析</button>}</div>}
    {a?<SavedChart {...p} a={a}/>:<Workbench {...p} editing={flag=>{p.editing(flag);edit(flag)}} done={view}/>}
  </>
}
function SavedChart({m,a,open,finding,study,timeline}:LabProps & {a:Analysis}){
  const name=(id:string)=>expName(runBy(m.book,id))
  return <div className="ex-columns" data-ex-chart>
    <div className="ph-stack ph-card">
      <h3>实验与证据</h3>
      {chartRuns(a).map(id=><button className="link" key={id} onClick={()=>open('runs',id)}>{name(id)} · {runBy(m.book,id).title} ↗</button>)}
      <button className="btn" data-ex-finding onClick={()=>m.book.findings.some(f=>f.id===a.finding)?finding(a.finding):timeline('finding:'+a.finding+':1')}>查看结论与证据</button>
      {a.step&&<button className="btn" data-ex-study onClick={()=>study(a.step)}>查看推演 · {a.counter?'反证':'支持'}</button>}
      <button className="btn primary" data-ex-report onClick={()=>open('reports',a.id)}>加入新报告</button>
    </div>
    <article className="ph-card ph-stack">
      <div className="ph-line"><h2>{a.title}</h2><div className="spacer"/><small>{when(a.time)}</small></div>
      {chartRuns(a).some(id=>runSources(runBy(m.book,id)).some(s=>m.check(s)!=='ok'))&&<div className="ph-warning">来源待核对 · 此处展示保存时的数据</div>}
      <ExperimentPlot series={a.series} mode={a.mode} name={name} delta={a.difference?name(a.baseline):undefined}/>
      <Statistics series={a.series} name={name}/>
      <p className="ex-text">{a.note}</p>
      <details><summary>查看原始行号和数值</summary>{a.series.map(s=><p key={s.run} className="ex-text">
        {name(s.run)}　{s.tab}　{label(s.xName,s.xUnit)} / {label(s.yName,s.yUnit)}{'\n'}
        {s.points.map(p=>'#'+p.row+(p.baseRow?' − #'+p.baseRow:'')+'　'+p.x+'　'+p.y).join('\n')}</p>)}</details>
    </article>
  </div>
}

function Workbench({m,initial,open,editing,done}:LabProps & {done:(id:string)=>void}){
  const runs=m.book.experiments.filter(r=>r.data)
  const first=runs.find(v=>v.id===initial)??runs[0]
  const [inputs,set]=useState<Input[]>(first?[{id:first.id}]:[])
  const presence=inputs.map(i=>runs.some(r=>r.id===i.id)?'1':'0').join('')
  const active=useMemo(()=>inputs.filter((_,i)=>presence[i]==='1'),[inputs,presence])
  const [mode,plot]=useState<Mode>('line')
  const [difference,diff]=useState(false)
  const delta=difference&&active.length>1
  const [points,select]=useState<Set<Point>>()
  const [entry,write]=useState<{title:string;note:string;plan?:string;expected?:string;counter:boolean}>()
  const idx=indexStudies(m.book.steps)
  const plans=idx.branches.filter(b=>!b.verdict).flatMap(b=>b.trials.map(t=>t.plan))
  const planRef=(id?:string)=>({plan:id||undefined,expected:id?idx.tail.get(idx.root.get(id).id):undefined})
  const {series,error,basis}=useMemo(()=>analyse(active,delta,mode),[active,delta,mode])
  const name=(id:string)=>expName(runBy(m.book,id))
  const base=delta?name(active[0].id):undefined
  const subset=series&&(points?selectPoints(series,p=>points.has(p)):series)
  const sources=()=>[...(delta?[active[0].id]:[]),...subset.map(s=>s.run)].flatMap(id=>runSources(runBy(m.book,id)))
  const change=(id:string,next:Partial<Input>)=>{
    select(undefined);set(old=>old.map(v=>v.id===id?{...v,...next}:v))
  }
  const arrange=(v:Input[])=>{select(undefined);set(v);if(v.length<2)diff(false)}
  const begin=()=>{
    const step=runBy(m.book,subset[0].run).step
    write({title:(delta?'差值 · ':'')+subset[0].yName+' · '+subset.map(s=>name(s.run)).join(' / '),note:'',counter:false,
      ...planRef(plans.find(s=>s.id===step)?.id)})
    editing(true)
  }
  const cancel=()=>{write(undefined);editing(false)}
  const save=()=>m.save(sources(),()=>{
    let saved:string
    if(m.edit(b=>{
      const next=addAnalysis(b,{...entry,series:subset,mode,difference:delta,baseline:basis?.run,basis})
      saved=next.analyses[0].id
      return next
    })){cancel();done(saved)}
  })
  const ask=()=>m.save(sources(),()=>m.props.ask(questionFor(subset,id=>name(id)+' · '+runBy(m.book,id).title,mode,delta,base)))
  if(!runs.length)return <div className="ph-card ex-empty"><h2>还没有实验数据</h2><p>为实验选择原始文件后，可在这里对比数据和留存图表。</p>
    <button className="btn primary" onClick={()=>open('runs')}>前往实验记录</button></div>
  const choices=runs.filter(r=>!active.some(i=>i.id===r.id))
  return <div className="ex-columns ex-workbench">
    <div className="ph-card ph-stack" inert={!!entry}>
      <div className="ph-line"><h3>数据来源</h3><div className="spacer"/><small>{active.length} / 4 组</small></div>
      {active.map((v,n)=><SourceControl m={m} key={v.id} input={v} n={n} delta={delta} update={next=>change(v.id,next)}
        remove={()=>arrange(active.filter(i=>i!==v))} move={()=>arrange([v,...active.filter(i=>i!==v)])}/>)}
      {active.length<4&&!!choices.length&&<select data-ex-add aria-label="添加实验" value="" onChange={e=>arrange([...active,{id:e.target.value}])}>
        <option value="">＋ 添加实验对照</option>{choices.map(v=><option value={v.id} key={v.id}>{expName(v)} · {v.title}</option>)}</select>}
      {delta&&basis&&<small>基准表 · {basis.missing} 缺失，{basis.invalid} 无效。按相同 X 值配对，用各组 Y 减去基准 Y。</small>}
    </div>
    <div className="ph-stack ph-card">
      <div className="ph-line" inert={!!entry}><div className="segments">{(Object.keys(modes) as Mode[]).map(v=>
        <button key={v} data-ex-mode={v} aria-pressed={v===mode} onClick={()=>{if(v!==mode){select(undefined);plot(v)}}}>{modes[v]}</button>)}</div><div className="spacer"/>
        <label className="ph-check"><input data-ex-delta type="checkbox" disabled={active.length<2} checked={delta} onChange={e=>{select(undefined);diff(e.target.checked)}}/>相对基准差值</label>
      </div>
      {error?<p className="ph-warning">{error}</p>:!series?<div className="ex-empty">请在左侧选择数据与坐标列</div>:<>
        <ExperimentPlot key={mode} series={series} name={name} mode={mode} delta={base} selection={points} select={entry?undefined:select}/>
        <div className="ph-line"><small>{!points?'拖动框选或点击数据点 · 默认使用全部有效点':'已选 '+points.size+' 点'}</small>
          {points&&!entry&&<button className="link" data-ex-clear onClick={()=>select(undefined)}>清除选区</button>}
          <div className="spacer"/>
          {!entry&&<>
            <button className="btn" data-ex-ask title={m.props.ask?'仅加入当前会话草稿，不自动发送':'请先打开本项目可用的会话分支'} disabled={!points?.size||!m.props.ask} onClick={ask}>选区问 Voidia</button>
            <button className="btn primary" data-ex-evidence disabled={!subset.length} onClick={begin}>保存为证据</button>
          </>}
        </div>
        <Statistics series={subset} name={name}/>
      </>}
      {entry&&<div className="ph-fields">
        <label>图表标题<input data-ex-caption value={entry.title} maxLength={160} onChange={e=>write({...entry,title:e.target.value})}/></label>
        <label>观察与局限<textarea data-ex-note value={entry.note} maxLength={3400} onChange={e=>write({...entry,note:e.target.value})}/></label>
        <div className="ph-line"><select data-ex-plan aria-label="追加到实验方案" value={entry.plan??''} onChange={e=>write({...entry,...planRef(e.target.value)})}>
          <option value="">仅保存到结论与证据</option>{plans.map(s=><option key={s.id} value={s.id}>关联方案 · {s.text.slice(0,80)}</option>)}</select>
          <label className="ph-check"><input type="checkbox" checked={entry.counter} onChange={e=>write({...entry,counter:e.target.checked})}/>作为反证</label>
          <div className="spacer"/><button className="btn" onClick={cancel}>取消</button>
          <button className="btn primary" data-ex-store disabled={!subset?.length} onClick={save}>留存图表</button></div>
      </div>}
    </div>
  </div>
}
