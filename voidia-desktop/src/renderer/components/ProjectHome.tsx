import {useState} from 'react'
import {branchLabel,branchTone} from '../lib/neuralView'
import type {SessionGraphLike} from '../lib/canvasLayout'
import type {ProjectModel} from '../lib/useResearch'
import {phaseLabels} from '../lib/tasks'
import {fileSource,when,type Turn} from '../lib/research'
import {needsCheck} from './ProjectFindings'
import type {Inspect} from './ProjectSources'
import {Icon} from './Icon'

// A bounded strip of the actual graph. Never draw edges between sessions or
// infer lineage from display order when the owner's graph is incomplete.
function Trail({graph}:{graph:SessionGraphLike}){
  const nodes=[...graph.nodes].sort((a,b)=>a.userSeq-b.userSeq).slice(-14)
  const lanes=[...new Set(nodes.map(n=>n.branchId))]
  const points=new Map(nodes.map((n,i)=>[n.nodeId,{x:10+i*Math.min(38,166/Math.max(1,nodes.length-1)),y:10+lanes.indexOf(n.branchId)*14,lane:lanes.indexOf(n.branchId)}]))
  if(!nodes.length)return null
  return <svg className="ph-trail" viewBox={'0 0 186 '+Math.max(38,lanes.length*14+6)} role="img" aria-label="最近的分支关系">
    {graph.edges?.map((e,i)=>{
      const a=points.get(e.fromNodeId),b=points.get(e.toNodeId)
      if(!a||!b)return null
      const mid=(a.x+b.x)/2
      return <path key={i} fill="none" strokeWidth={1.65} stroke={e.kind==='synthesis'?'#8662a6':branchTone(b.lane)}
        strokeDasharray={e.kind==='synthesis'?'4 2':undefined} d={`M${a.x} ${a.y} C${mid} ${a.y},${mid} ${b.y},${b.x} ${b.y}`}/>
    })}
    {nodes.map(n=>{
      const p=points.get(n.nodeId)
      return <circle key={n.nodeId} cx={p.x} cy={p.y} r="4.5" stroke="white" strokeWidth={1.5} fill={branchTone(p.lane)}>
        <title>{branchLabel(n.branchId)} · {n.userPreview}</title></circle>
    })}
  </svg>
}

function ProjectTasks({m}:{m:ProjectModel}){
  const [pick,toggle]=useState(false)
  const [id,choose]=useState('')
  const available=m.snapshot?.tasks.filter(t=>!m.book.tasks.includes(t.id))??[]
  return <section className="ph-card">
    <div className="ph-line"><h3>项目任务 · {m.tasks.length}</h3><div className="spacer"/>
      <button className="link" disabled={!available.length} onClick={()=>toggle(!pick)}>{pick?'取消':'关联任务'}</button></div>
    {pick && <div className="ph-attach"><small>从任务账本选择，仅关联到本机项目，不改变会话绑定。</small><div className="ph-line">
      <select aria-label="选择账本任务" value={id} onChange={e=>choose(e.target.value)}><option value="">选择任务</option>
        {available.map(t=><option key={t.id} value={t.id}>{t.title||t.objective}</option>)}</select>
      <button className="btn" disabled={!available.some(t=>t.id===id)} onClick={()=>{
        if(m.edit(b=>({...b,tasks:[...new Set([...b.tasks,id])]}))){toggle(false);choose('')}
      }}>确认关联</button></div></div>}
    {!m.tasks.length && <p className="ph-note">{m.snapshot===undefined?'正在核对账本…':m.snapshot?'当前会话未绑定项目任务，可从账本关联。':'任务账本暂不可用'}</p>}
    {m.tasks.map(t=><div key={t.id} className="ph-line ph-task">
      <button className="ph-row" onClick={()=>m.props.openTask(t.id)}><Icon name="tasks" size={16}/>
        <span className="truncate">{t.title||t.objective}</span><small>{phaseLabels[t.phase]||t.phase}</small></button>
      {m.book.tasks.includes(t.id)?<button className="icon-btn" title="取消项目关联，保留任务和绑定" aria-label="取消项目关联"
        onClick={()=>m.edit(b=>({...b,tasks:b.tasks.filter(x=>x!==t.id)}))}><Icon name="close" size={14}/></button>:<small>当前绑定</small>}
    </div>)}
  </section>
}

type Props={m:ProjectModel;inspect:Inspect;finding:(id?:string)=>void;decision:(id?:string,source?:Turn)=>void;asset:(id?:string)=>void;impact:()=>void;timeline:()=>void}
export function ProjectHome({m,inspect,finding,decision,asset,impact,timeline}:Props) {
  const [term,search]=useState('')
  const [all,expand]=useState(false)
  const rows=m.rows.filter(s=>m.name(s.sessionId).toLowerCase().includes(term.trim().toLowerCase()))
  const {props,book,listing,scenes}=m
  const [sceneId,select]=useState('')
  const scene=scenes.find(s=>s.id===sceneId)??scenes[0]
  const target=scene && m.rows.find(s=>s.sessionId===scene.session)
  const canResume=target && (target.live || target.resumable || scene.session===props.current)
  const review=book.findings.filter(f=>f.status==='open'||needsCheck(m,f))
  const files=listing?.files??[]
  return <>
    <div className="ph-metrics">
      <div><Icon name="chat"/><strong>{m.rows.length}</strong>会话</div>
      <button onClick={props.openFiles}><Icon name="files"/><strong>{listing?.files?files.length+(listing.partial?'+':''):'—'}</strong>项目文件</button>
      <div><Icon name="tasks"/><strong>{m.snapshot?m.tasks.length:'—'}</strong>任务</div>
      <button onClick={()=>finding()}><Icon name="book"/><strong>{book.findings.length}</strong>结论</button>
      <button onClick={()=>decision()}><Icon name="branch"/><strong>{book.decisions.length}</strong>决策</button>
      <button onClick={()=>asset()}><Icon name="snapshot"/><strong>{new Set(book.versions.map(v=>v.file.path)).size}</strong>成果</button>
    </div>
    <div className="ph-grid">
      <div className="ph-stack">
        <section className="ph-card">
          <div className="ph-line"><h3>会话与分支</h3><div className="spacer"/>
            <input type="search" aria-label="在项目中查找会话" placeholder="查找会话" value={term} onChange={e=>search(e.target.value)}/></div>
          <div className="ph-sessions">
            {rows.slice(0,all?rows.length:5).map(row=>{
              const id=row.sessionId,here=id===props.current,graph=row.track?.graph
              const branches=graph?.branches??[]
              return <article className="ph-session" key={id} data-current={here}>
                <div className="ph-line"><button className="ph-session-name truncate" onClick={()=>props.history(id)}>{m.name(id)}</button>
                  {here && <span className="ph-tag">当前</span>}<div className="spacer"/>
                  {row.lastModifiedMs>0 && <small>{when(row.lastModifiedMs)}</small>}
                  {row.live||row.resumable||here?<button className="link" disabled={props.locked} onClick={()=>m.run(()=>props.go(id))}>{here?'画布':'切换会话'}</button>:
                    <button className="link" onClick={()=>props.history(id)}>查看记录</button>}
                </div>
                {graph?<div className="ph-lanes"><Trail graph={graph}/>
                  <div>{branches.map((b,i)=>{
                    const t=row.track.turns.find(s=>s.branch===b.branchId)
                    return <button key={b.branchId} style={{color:branchTone(i)}} disabled={!t} title={t?'查看最新完成的回答':'暂无已完成回答'}
                      onClick={()=>inspect(t)}>{branchLabel(b.branchId)}{t && m.frozen(t)?' · 冻结':''}</button>
                  })}</div>
                </div>:<small>{row.track?.error?row.track.error:row.live||here?'分支图待载入':'历史记录 · '+(row.turnCount??0)+' 轮'}</small>}
                {row.track?.turns[0] && <div className="ph-line ph-last"><button className="truncate" onClick={()=>inspect(row.track.turns[0])}>{row.track.turns[0].question}</button>
                  <div className="spacer"/><button className="link" onClick={()=>decision(null,row.track.turns[0])}>加入对照</button></div>}
              </article>
            })}
            {!rows.length && <p className="ph-note">没有匹配的项目会话</p>}
          </div>
          {rows.length>5 && <button className="link" onClick={()=>expand(!all)}>{all?'收起':'显示全部会话'}</button>}
          {m.moreTracks && <button className="link" onClick={m.moreTracks}>载入更多分支图</button>}
        </section>
        <section className="ph-card">
          <div className="ph-line"><h3>最近文件</h3><div className="spacer"/><button className="link" onClick={props.openFiles}>浏览目录 <Icon name="arrow" size={14}/></button></div>
          {files.slice(0,6).map(f=><button key={f.relPath} className="ph-row" onClick={()=>inspect(fileSource(m.project,f))}>
            <Icon name="files" size={16}/><span className="truncate">{f.relPath.slice(m.project.length+1)}</span><time>{when(f.mtimeMs)}</time></button>)}
          {!files.length && <p className="ph-note">{listing?.error || (listing?'暂无文件':'正在读取…')}</p>}
          {listing?.partial && <small>只显示已扫描到的部分文件。</small>}
        </section>
      </div>
      <div className="ph-stack">
        <section className="ph-card ph-resume">
          <div className="ph-line"><Icon name="snapshot" size={17}/><h3>工作现场</h3><div className="spacer"/>
            {scenes.length>1 && <select aria-label="选择保存的现场" value={scene.id} onChange={e=>select(e.target.value)}>
              {scenes.map(s=><option key={s.id} value={s.id}>{s.title}</option>)}</select>}</div>
          {scene?<><h2>{scene.title}</h2>
            <small>{m.name(scene.session)} · {branchLabel(scene.branch)}　{when(scene.time)}</small>
            {scene.file?.path && <p className="truncate">{scene.file.path}{scene.file.page?' · 第 '+scene.file.page+' 页':''}</p>}
            {(scene.next||m.next) && <p>{scene.next||m.next}</p>}
            <button className="btn primary" disabled={!canResume||props.locked||m.busy} onClick={()=>m.run(()=>props.resume(scene))}>
              {!canResume?'原会话不可用':scene.session===props.current?'继续工作':'切换会话并恢复'}<Icon name="arrow" size={15}/></button></>:
            <p>{m.next || '从顶栏「工作台」保存现场，下次可以接着读文件、看画布。'}</p>}
        </section>
        <section className="ph-card">
          <div className="ph-line"><h3>待验证与复核 · {review.length}</h3><div className="spacer"/>
            <button className="link" onClick={()=>finding()}>全部结论</button></div>
          {review.slice(0,4).map(f=><button key={f.id} className="ph-review" onClick={()=>finding(f.id)}>
            <span>{f.next||f.text}</span><small>{needsCheck(m,f)?'待复核':f.sources.length+' 条来源'}</small></button>)}
          {!review.length && <p className="ph-note">暂无待验证的问题</p>}
        </section>
        <ProjectTasks m={m}/>
        {!!(book.versions.length || book.milestones.length || m.changes.length) && <section className="ph-card">
          <div className="ph-line"><h3>近期变化</h3><div className="spacer"/><button className="link" onClick={()=>timeline()}>查看时间轴</button></div>
          {m.changes.some(h=>!h.review) && <button className="ph-row ph-alert-row" onClick={()=>impact()}>{m.changes.filter(h=>!h.review).length} 份资料有变化，查看影响</button>}
          {book.versions.slice(0,2).map(v=><button key={v.id} className="ph-row" onClick={()=>asset(v.id)}><span className="truncate">{v.title}</span><small>v{v.version}</small></button>)}
        </section>}
        {!!book.decisions.length && <section className="ph-card"><h3>最近决策</h3>
          {book.decisions.slice(0,3).map(d=><button className="ph-row" key={d.id} onClick={()=>decision(d.id)}>
            <Icon name="branch" size={15}/><span className="truncate">{d.title}</span><small>采用 {'ABCD'[d.winner]}</small></button>)}</section>}
      </div>
    </div>
  </>
}
