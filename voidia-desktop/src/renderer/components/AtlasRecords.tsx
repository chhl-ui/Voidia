import {useEffect,useMemo,useState,type ReactNode} from 'react'
import {activeLink,candidates,linkState,operationNames,pointKey,refOf,relationNames,resolve,samePoint,type Ref,type Relation} from '../lib/atlas'
import {detailSeed,fullDate,type AtlasModel} from '../lib/atlasContext'
import {timeline} from '../lib/atlasMap'
import {statusText,type Finding,type Source} from '../lib/research'
import {LineDiff} from './ProjectHistoryParts'
import {Icon} from './Icon'

export function AtlasEmpty({title,children}:{title:string;children?:ReactNode}){
  return <div className="at-empty"><Icon name="nodes" size={30}/><h3>{title}</h3>{children}</div>
}
export const evidenceTitle=(s:Source)=>s.kind==='file'?s.path.split('/').pop()+(s.page?' · 第 '+s.page+' 页':''):
  (s.branch==='main'?'主干':s.branch)+' · 回答 #'+s.answerSeq
export function Badge({f}:{f:Finding}){
  return <span className="at-badge" data-state={f.status}>{statusText[f.status]}</span>
}
function Search({value,write,label}:{value:string;write:(v:string)=>void;label:string}){
  return <label className="at-search"><Icon name="search" size={16}/><input type="search" aria-label={label} value={value} onChange={e=>write(e.target.value)} placeholder={label}/></label>
}
function RecordCard({m,p,f,title}:{m:AtlasModel;p:string;f:Finding;title?:string}){
  return <section className="at-card">
    <div className="at-row"><span className="at-eyebrow">{title??p}</span><Badge f={f}/><small>v{f.revision}</small><div className="spacer"/><small>{fullDate(f.time)}</small></div>
    <h3>{f.text}</h3>
    {f.next && <p className="at-muted">{f.next}</p>}
    <div className="at-row"><button className="link" onClick={()=>m.inspect(detailSeed(refOf(p,f)))}>查看原始依据 <Icon name="right" size={14}/></button>
      <div className="spacer"/><small>{f.sources.length} 条来源　{f.sources.filter(s=>s.counter).length} 条反证</small></div>
  </section>
}
export function AtlasDiscover({m}:{m:AtlasModel}){
  const {lib,home,focus}=m
  const [query,search]=useState(''),[project,filter]=useState(''),[status,limit]=useState('')
  const [picked,choose]=useState<Ref>(focus?.project!==home?focus:undefined)
  const [kind,relate]=useState<Relation>('compare')
  const local=lib.books.get(home).findings
  const anchor=focus?.project===home && local.find(f=>f.id===focus.id)
  const dest=refOf(home,anchor||undefined)
  const rows=useMemo(()=>candidates(lib,home,anchor?anchor.text:'',query).filter(r=>
    (!project||r.project===project) && (!status||r.f.status===status)),[lib,home,anchor,query,project,status])
  const chosen=rows.find(r=>picked && samePoint(refOf(r.project,r.f),picked))??rows[0]
  const from=chosen && refOf(chosen.project,chosen.f)
  const existing=from && lib.links.find(l=>activeLink(l) && samePoint(l.from,from) && samePoint(l.to,dest))
  const [compare,split]=useState(false)
  const overlap=rows.filter(r=>r.terms.length)
  const [count,more]=useState(50)
  return <>
    <div className="at-tools">
      <Search label="搜索其他项目的结论、文件或问题" value={query} write={search}/>
      <select value={project} aria-label="来源项目" onChange={e=>filter(e.target.value)}><option value="">全部来源项目</option>
        {[...lib.books.keys()].filter(p=>p!==home).map(p=><option key={p}>{p}</option>)}</select>
      <select value={status} aria-label="核实状态" onChange={e=>limit(e.target.value)}><option value="">全部状态</option>
        {Object.entries(statusText).map(([k,v])=><option value={k} key={k}>{v}</option>)}</select>
      <div className="spacer"/><small>{anchor?'匹配 '+overlap.length+' 条 · '+overlap.filter(r=>r.f.status==='verified').length+' 条已核实 · '+
        overlap.reduce((n,r)=>n+r.f.sources.filter(s=>s.counter).length,0)+' 条反证':'仅搜索已记录的结论'}</small>
    </div>
    <div className="at-split">
      <section className="at-index at-scroll">
        <div className="at-row"><b>相关结论</b><small>{rows.length} 条</small><div className="spacer"/>{anchor && <small>相同词语优先</small>}</div>
        {rows.slice(0,count).map(r=><button className="at-entry" data-at-result={r.f.id} key={pointKey(refOf(r.project,r.f))}
          aria-pressed={r===chosen} onClick={()=>choose(refOf(r.project,r.f))}>
          <div className="at-row"><span className="truncate">{r.project}</span><div className="spacer"/><Badge f={r.f}/></div>
          <strong>{r.f.text}</strong>
          <small>{r.f.sources.length} 条来源　{r.versions.length} 份成果　{r.terms.length?'匹配「'+r.terms.slice(0,2).join('、')+'」':fullDate(r.f.time)}</small>
        </button>)}
        {count<rows.length && <button className="link" onClick={()=>more(count+50)}>继续显示</button>}
        {!rows.length && <AtlasEmpty title="没有匹配的结论"><p>调整筛选条件，或在其他项目中保存结论与依据。</p></AtlasEmpty>}
      </section>
      <div className="at-reader">
        <div className="at-scroll at-article" key={chosen?pointKey(from):'blank'}>
          <div className="at-target"><div className="at-row"><Icon name="connect" size={17}/><b>引用到 · {home}</b></div>
            <select aria-label="引用目标" value={anchor?anchor.id:''} onChange={e=>m.select(refOf(home,local.find(f=>f.id===e.target.value)))}>
              <option value="">仅关联项目</option>{local.map(f=><option key={f.id} value={f.id}>v{f.revision} · {f.text}</option>)}</select>
          </div>
          {chosen && <>
            <div className="at-row"><b>来源与证据</b><div className="spacer"/>
              {anchor && <button className="link" data-at-compare aria-pressed={compare} onClick={()=>split(!compare)}>{compare?'收起对照':'并排对照'}</button>}
              <button className="link" onClick={()=>m.move('trail',from)}>研究脉络 <Icon name="right" size={14}/></button></div>
            <div className={compare && anchor?'at-pair':''}>
              <RecordCard m={m} p={chosen.project} f={chosen.f}/>
              {compare && anchor && <RecordCard m={m} p={home} f={anchor}/>}
            </div>
            {chosen.f.sources.map((s,i)=><button key={i} className="at-evidence" onClick={()=>m.inspect(detailSeed(from))}>
              <Icon name={s.kind==='turn'?'branch':'files'} size={17}/><div><b>{s.counter?'反证 · ':''}{evidenceTitle(s)}</b>
                <p>{s.excerpt || (s.kind==='turn'?s.question:'查看原文')}</p></div><Icon name="right" size={15}/></button>)}
            {chosen.versions.map(v=><button className="link" key={v.id} onClick={()=>m.inspect({project:chosen.project,tab:'assets',id:v.id})}>
              <Icon name="snapshot" size={15}/>关联成果 · {v.title} v{v.version}</button>)}
          </>}
        </div>
        {chosen && <footer className="at-row at-actions">{existing?<button className="link" onClick={()=>m.move('links',dest,existing.id)}>已引用 · 查看保留版本</button>:<>
          <span>关系</span><div className="at-segments">{Object.entries(relationNames).map(([k,v])=><button key={k} data-at-kind={k}
            aria-pressed={kind===k} onClick={()=>relate(k as Relation)}>{v}</button>)}</div><div className="spacer"/>
          <button className="btn primary" data-at-cite onClick={()=>m.propose({type:'link',from,to:dest,kind})}><Icon name="quote" size={15}/>引用到当前项目</button>
        </>}</footer>}
      </div>
    </div>
  </>
}

export function AtlasLinks({m}:{m:AtlasModel}){
  const {lib,home}=m
  const [filter,limit]=useState('all')
  const rows=lib.links.filter(l=>activeLink(l) && (l.to.project===home || l.from.project===home)).map(l=>({l,...linkState(lib,l)}))
    .sort((a,b)=>Number(b.pending)-Number(a.pending)||b.step.at-a.step.at)
  const list=rows.filter(({l,pending})=>filter==='all'||(filter==='pending'?pending:filter==='in'?l.to.project===home:l.from.project===home))
  const item=list.find(r=>r.l.id===m.link)??list[0]
  const {l,pin,latest,target,step,pending}=item??{}
  const review=(op:'update'|'keep'|'unlink')=>m.propose({type:'review',id:l.id,step:l.steps.length,latest:latest?.revision??0,op})
  return <>
    <div className="at-tools"><div className="at-segments">
      {Object.entries({all:'全部关联',pending:'待复核',in:'引用其他项目',out:'被其他项目引用'}).map(([k,v])=>
        <button key={k} aria-pressed={filter===k} onClick={()=>limit(k)}>{v}</button>)}
    </div><div className="spacer"/><button className="link" onClick={()=>m.move('discover',refOf(home))}><Icon name="plus" size={15}/>建立引用</button></div>
    {!item?<AtlasEmpty title={filter==='pending'?'没有待复核的引用':'暂无关联记录'}><p>在「跨项目关联」中选择来源和接收项目，确认后即可连线。</p></AtlasEmpty>:
    <div className="at-split">
      <section className="at-index at-scroll"><div className="at-row"><b>{home}</b><small>{list.length} 条关联</small></div>
        {list.map(r=><button className="at-entry" key={r.l.id} aria-pressed={r===item} onClick={()=>m.pickLink(r.l.id)}>
          <div className="at-row"><span className="truncate">{r.l.from.project} → {r.l.to.project}</span>
            <div className="spacer"/><span className="at-badge" data-state={r.pending?'open':'verified'}>{r.pending?'待复核':relationNames[r.l.kind]}</span></div>
          <strong>{r.pin?.text??'原版本不可用'}</strong><small>引用 v{r.step.rev}　{r.latest?'上游 v'+r.latest.revision:'上游已移除'}</small>
        </button>)}
      </section>
      <div className="at-reader"><div className="at-scroll at-article" key={l.id}>
        <div className="at-row"><b>{l.from.project} → {l.to.project}</b><span className="at-badge">{relationNames[l.kind]}</span><div className="spacer"/>
          <button className="link" onClick={()=>m.move('map',l.from)}>在图谱中定位 <Icon name="nodes" size={15}/></button></div>
        {target && <div className="at-note">引用目标 · v{target.revision}　{target.text}</div>}
        {pending && <div className="at-warning"><Icon name="alert" size={17}/>{latest?'上游有新版本，请核对依据。':'上游已移除结论，原引用仍可查阅。'}</div>}
        {pin && <RecordCard m={m} p={l.from.project} f={pin} title="引用版本"/>}
        {latest && latest.revision!==step.rev && <>
          <RecordCard m={m} p={l.from.project} f={latest} title="上游当前版本"/>
          {pin && <LineDiff a={pin.text+'\n'+pin.next} b={latest.text+'\n'+latest.next}/>}
        </>}
        <h3>引用记录</h3>
        {[...l.steps].reverse().map((s,i)=><div key={i} className="at-row at-log"><small>{fullDate(s.at)}</small>
          <b>{operationNames[s.op]}</b><small>v{s.rev}　{s.seen?'核对至 v'+s.seen:'上游已移除'}</small></div>)}
      </div>
      <footer className="at-row at-actions"><button className="link" onClick={()=>review('unlink')}>解除引用</button><div className="spacer"/>
        {pending && pin && <button className="btn" onClick={()=>review('keep')}>保留原版</button>}
        {latest && latest.revision!==step.rev && <button className="btn primary" data-at-update onClick={()=>review('update')}>更新到 v{latest.revision}</button>}
        {!pending && <button className="btn" onClick={()=>m.move('trail',l.from)}>回看脉络</button>}
      </footer></div>
    </div>}
  </>
}

export function AtlasTrail({m}:{m:AtlasModel}){
  const {lib,focus}=m
  const [all,unfocus]=useState(!focus?.id)
  const [query,write]=useState(''),[selected,select]=useState(''),[kind,filter]=useState('')
  const events=useMemo(()=>timeline(lib,all?undefined:focus),[lib,focus,all])
  const list=events.filter(e=>(!kind || e.label===kind) && [e.title,e.note,e.project].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
  const current=list.find(e=>e.id===selected)??list.at(-1)
  useEffect(()=>{if(!selected)document.querySelector('.at-stops [aria-pressed=true]')?.scrollIntoView({block:'nearest'})},[all,kind,query,selected])
  const origin=current?.link?detailSeed(current.source):current?{project:current.project,tab:'timeline' as const,id:current.event.id}:null
  const topic=focus?.id && resolve(lib,focus,focus.rev)
  return <>
    <div className="at-tools"><div className="at-segments">
      <button aria-pressed={!all} onClick={()=>unfocus(false)}>{topic?'关联脉络':'本项目脉络'}</button>
      <button aria-pressed={all} onClick={()=>unfocus(true)}>全部项目</button>
    </div><Search label="搜索研究记录" value={query} write={write}/>
      <select aria-label="研究记录类型" value={kind} onChange={e=>filter(e.target.value)}><option value="">全部类型</option>
        {[...new Set(events.map(e=>e.label))].map(k=><option key={k}>{k}</option>)}</select>
      <div className="spacer"/><small>{list.length} 条记录 · {new Set(list.map(e=>e.project)).size} 个项目</small>
    </div>
    {!current?<AtlasEmpty title="暂无匹配的研究记录"><p>切换到全部项目，或调整搜索条件。</p></AtlasEmpty>:
      <div className="at-split at-trail"><section className="at-index at-scroll at-stops">
        {list.map((row,i)=><button className="at-stop" key={row.id} data-at-event={row.event?.id??'link'} aria-pressed={current===row} onClick={()=>select(row.id)}>
          <span className="at-point" data-link={!!row.link}/><time>{!i||fullDate(row.time)!==fullDate(list[i-1].time)?fullDate(row.time):new Date(row.time).toTimeString().slice(0,5)}</time>
          <div><div className="at-row"><b>{row.label}</b><small className="truncate">{row.project}</small></div>
            <strong>{row.title}</strong></div>
        </button>)}
      </section>
      <div className="at-scroll at-article" key={current.id}>
        <div className="at-eyebrow">{all?'全部项目':focus.project+' · 关联脉络'}</div>
        {!all && topic && <p className="at-note">{topic.text}</p>}
        <div className="at-row"><span className="at-badge">{current.label}</span><b>{current.project}</b><div className="spacer"/>
          <small>{fullDate(current.time)}　{new Date(current.time).toTimeString().slice(0,5)}</small></div>
        <h2>{current.title}</h2>
        {current.note && <p>{current.note}</p>}
        {current.event?.finding?.sources.map((s,i)=><div className="at-evidence" key={i}>
          <Icon name={s.kind==='file'?'files':'branch'} size={16}/><div><b>{s.counter?'反证 · ':''}{evidenceTitle(s)}</b><p>{s.excerpt}</p></div></div>)}
        {current.event?.scene && <p className="at-note">工作现场 · {current.event.scene.title}</p>}
        <div className="at-row"><button className="btn primary" data-at-origin onClick={()=>m.inspect(origin)}>查看原始记录 <Icon name="right" size={15}/></button>
          {current.source && <button className="link" onClick={()=>m.move('map',current.source)}>在图谱中查看</button>}
        </div>
        {current.source && (!samePoint(current.source,focus) || all) &&
          <button className="link" onClick={()=>{m.select(current.source);unfocus(false);write('');filter('');select('')}}>沿这条结论追踪</button>}
      </div></div>}
  </>
}
