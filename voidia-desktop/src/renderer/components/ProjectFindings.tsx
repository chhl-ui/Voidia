import {useContext,useEffect,useState} from 'react'
import {AtlasContext} from '../lib/atlasContext'
import {refOf} from '../lib/atlas'
import {saveFinding,statusText,when,type Finding,type FindingDraft,type Source} from '../lib/research'
import type {ProjectModel} from '../lib/useResearch'
import {Icon} from './Icon'
import {removeFinding} from '../lib/projectHistory'
import {SourceList,SourcePicker,type Inspect} from './ProjectSources'

export function needsCheck(m:ProjectModel,f:Finding) {
  return f.sources.some(s=>m.check(s)!=='ok')
}
const blank=(source?:Source):FindingDraft=>({text:source?.excerpt??'',status:'open',next:'',sources:source?[source]:[]})
type Props={lab:(id:string)=>void;m:ProjectModel;inspect:Inspect;initial?:string;source?:Source;decision:(id:string)=>void;editing:(b:boolean)=>void;study:(id:string)=>void}

export function ProjectFindings({m,lab,inspect,initial,source,decision,editing,study}:Props) {
  const atlas=useContext(AtlasContext)
  const [draft,edit]=useState<FindingDraft>(source?blank(source):null)
  const [selected,choose]=useState(initial)
  const [filter,setFilter]=useState('')
  const [query,search]=useState('')
  const [peek,hold]=useState(false)
  const [expanded,toggle]=useState(false)
  const [confirmDelete,ask]=useState(false)
  const list=m.book.findings.filter(f=>(!filter || (filter==='stale'?needsCheck(m,f):f.status===filter)) &&
    [f.text,f.next,...f.sources.map(s=>s.kind==='file'?s.path:m.name(s.session))].join(' ').toLowerCase().includes(query.toLowerCase().trim()))
  const current=list.find(f=>f.id===selected)??list[0]
  const analysis=current && m.lab().book.analyses.find(a=>a.finding===current.id)
  const step=current && m.book.steps.find(s=>s.finding===current.id)
  useEffect(()=>{editing(!!draft)},[!!draft])
  useEffect(()=>{ask(false);toggle(false)},[current?.id])
  useEffect(()=>{
    if(!current || draft)return
    const press=(e:KeyboardEvent)=>{
      if(e.code!=='Space'||e.isComposing||e.metaKey||e.altKey||e.ctrlKey||e.shiftKey ||
        document.querySelector('.ph-preview[open]') ||
        (e.target as HTMLElement)?.closest?.('input,textarea,select,button:not(.ph-finding),[contenteditable]'))return
      e.preventDefault();hold(true)
    }
    const release=(e:KeyboardEvent)=>{if(e.code==='Space')hold(false)}
    const blur=()=>hold(false)
    window.addEventListener('keydown',press);window.addEventListener('keyup',release);window.addEventListener('blur',blur)
    return ()=>{window.removeEventListener('keydown',press);window.removeEventListener('keyup',release);window.removeEventListener('blur',blur)}
  },[current?.id,!!draft])
  const start=(next:FindingDraft)=>{m.report('');hold(false);ask(false);edit(next)}
  if(draft){
    const set=(v:Partial<FindingDraft>)=>edit({...draft,...v})
    const ready=draft.text.trim() && draft.sources.length>0 && draft.sources.every(s=>m.check(s)==='ok')
    return <div className="ph-compose">
      <div className="ph-line"><h2>{draft.id?'修订结论':'新建结论'}</h2><div className="spacer"/>
        <button className="btn" onClick={()=>start(null)}>取消</button>
        <button className="btn primary" disabled={!ready || m.busy} data-save-finding onClick={()=>m.save(draft.sources,signed=>{
          let id=''
          if(m.edit(b=>{const next=saveFinding(b,{...draft,sources:draft.sources.map(signed)});id=next.findings[0].id;return next})){
            choose(id);edit(null);search('');setFilter('')
          }
        })}>保存结论</button>
      </div>
      <div className="ph-columns">
        <section className="ph-card ph-fields">
          <label>结论<textarea aria-label="结论正文" rows={3} maxLength={4000} value={draft.text} placeholder="写下可以验证的判断" onChange={e=>set({text:e.target.value})}/></label>
          <label>验证状态<select aria-label="验证状态" value={draft.status} onChange={e=>set({status:e.target.value as Finding['status']})}>
            {Object.entries(statusText).map(([id,label])=><option value={id} key={id}>{label}</option>)}</select></label>
          <label>待验证的问题<textarea aria-label="待验证的问题" rows={2} maxLength={4000} placeholder="需要哪些补充实验或反例？" value={draft.next} onChange={e=>set({next:e.target.value})}/></label>
          <h3>引用来源 · {draft.sources.length}</h3>
          <SourceList m={m} sources={draft.sources} update={sources=>set({sources})} inspect={inspect}/>
          {!draft.sources.length?<small>从右侧选取至少一条依据，跨会话引用将在保存时写入本项目。</small>:
            draft.sources.some(s=>m.check(s)!=='ok') && <p className="ph-warning">来源尚未核实。可刷新，或核对后移除旧引用并添加当前版本。</p>}
        </section>
        <section className="ph-card"><h3>添加依据</h3><SourcePicker m={m} inspect={inspect} sources={draft.sources} update={sources=>set({sources})}/></section>
      </div>
    </div>
  }
  const show=peek||expanded
  return <>
    <div className="ph-line ph-filters">
      <input type="search" placeholder="查找结论、会话或文件" aria-label="搜索结论" value={query} onChange={e=>search(e.target.value)}/>
      <select aria-label="结论筛选" value={filter} onChange={e=>setFilter(e.target.value)}>
        <option value="">所有状态</option><option value="stale">待复核</option>
        {Object.entries(statusText).map(([id,label])=><option value={id} key={id}>{label}</option>)}</select>
      <div className="spacer"/><button className="btn primary" data-new-finding onClick={()=>start(blank())}><Icon name="plus" size={16}/>新建结论</button>
    </div>
    {current?<div className="ph-columns ph-findings">
      <section className="ph-list">{list.map(f=><button className="ph-finding" key={f.id} aria-pressed={f===current}
        onClick={()=>choose(f.id)} onFocus={()=>choose(f.id)}>
        <span className="ph-line"><span className="ph-tag" data-warn={needsCheck(m,f)}>{needsCheck(m,f)?'待复核':statusText[f.status]}</span>
          <time>{when(f.time)}</time></span>
        <strong>{f.text}</strong>
        <small>{f.sources.length} 条来源　{f.sources.some(s=>s.counter)?'含反证　':''}{f.decision?'来自分支决策':''}</small>
      </button>)}</section>
      <section className="ph-card ph-detail">
        <div className="ph-line"><span className="ph-tag">{statusText[current.status]}</span><small>第 {current.revision} 版</small>
          <div className="spacer"/><button className="link" onClick={()=>start(current)}>修订</button>
          <button aria-label="移除结论" className="icon-btn" onClick={()=>ask(!confirmDelete)}><Icon name="trash" size={15}/></button></div>
        {confirmDelete && <div className="ph-line"><span>从当前列表移除，时间轴保留历次判断和摘录。</span>
          <button className="btn danger" onClick={()=>m.edit(b=>removeFinding(b,current))}>确认移除</button></div>}
        <h2>{current.text}</h2>
        {analysis && <button className="link" data-analysis-link onClick={()=>lab(analysis.id)}>查看实验图表 <Icon name="arrow" size={14}/></button>}
        {step && <button className="link" onClick={()=>study(step.id)}>查看推演过程 <Icon name="arrow" size={14}/></button>}
        {atlas && <div className="ph-line">
          <button className="link" data-at-relate onClick={()=>atlas({home:m.project,tab:'discover',focus:refOf(m.project,current)})}>
            <Icon name="connect" size={15}/>关联其他项目</button>
          <button className="link" onClick={()=>atlas({home:m.project,tab:'trail',focus:refOf(m.project,current)})}>
            <Icon name="clock" size={15}/>研究脉络</button></div>}
        {needsCheck(m,current) && <p className="ph-warning">待复核 · 来源有变化或未能核对，原判断保留。</p>}
        {!!current.next && <div className="ph-next"><b>待验证的问题</b><p>{current.next}</p></div>}
        {current.decision && <button className="link" onClick={()=>decision(current.decision)}>查看决策理由 <Icon name="arrow" size={14}/></button>}
        <div className="ph-line"><h3>原始依据</h3><div className="spacer"/>
          <button className="link" aria-expanded={show} onClick={()=>toggle(!expanded)}>{expanded?'收起':'展开'}依据</button></div>
        <div className="ph-summary" hidden={show}>选中一条结论，按住 <kbd>空格</kbd> 速览，松开返回。<br/>
          {current.sources.filter(s=>s.kind==='turn').length} 条会话回答　{current.sources.filter(s=>s.kind==='file').length} 份文件引用</div>
        {show && <div data-peeking={peek}><SourceList m={m} sources={current.sources} inspect={inspect}/></div>}
      </section>
    </div>:<div className="ph-empty"><Icon name="book" size={32}/><h2>{m.book.findings.length?'没有匹配的结论':'从一条有依据的判断开始'}</h2>
      <p>点「新建结论」，从项目对话中选择回答，或引用一份文件的具体页码。</p></div>}
  </>
}
