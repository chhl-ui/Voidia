import {useEffect,useState} from 'react'
import {addMilestone,compareMoments,eventNames,type ProjectEvent} from '../lib/projectHistory'
import {sourceId,when,type Turn} from '../lib/research'
import {Icon} from './Icon'
import {SourceList,TurnPicker,sourceTitle} from './ProjectSources'
import {LineDiff,type HistoryProps} from './ProjectHistoryParts'

const day=(time:number)=>{
  const d=new Date(time)
  return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-')
}
const matches=(e:ProjectEvent,kind:string)=>!kind || e.kind===kind || kind==='version' && e.kind==='label'||kind==='finding' && e.kind==='removed'

export function ProjectTimeline(props:HistoryProps){
  const {m,initial,inspect,editing}=props
  const [kind,filter]=useState(''),[sid,session]=useState(''),[date,pickDate]=useState('')
  const [selected,select]=useState(initial),[base,setBase]=useState('')
  const [adding,add]=useState(false)
  const [title,name]=useState(''),[note,write]=useState(''),[sceneId,link]=useState('')
  const [turn,anchor]=useState<Turn>(),[picking,pick]=useState(false)
  useEffect(()=>{editing(adding)},[adding])
  const rows=m.events.filter(e=>matches(e,kind) && (!sid||e.sessions.includes(sid)) && (!date||day(e.time)===date))
  const current=rows.find(e=>e.id===selected)??rows[0],from=m.events.find(e=>e.id===base)
  const reset=()=>{filter('');session('');pickDate('')}
  const stop=()=>{add(false);name('');write('');link('');anchor(undefined);pick(false);m.report('')}
  const save=()=>{
    let id=''
    if(m.edit(b=>{
      const next=addMilestone(b,{title:title.trim(),note:note.trim(),sceneId:sceneId||undefined,turn})
      id=next.milestones[0].id
      return next
    })){reset();select('milestone:'+id);setBase('');stop()}
  }
  if(adding)return <div className="ph-compose">
    <div className="ph-line"><h2>标记项目里程碑</h2><div className="spacer"/>
      <button className="btn" onClick={stop}>取消</button>
      <button className="btn primary" data-save-mark disabled={!title.trim() || !!turn && m.check(turn)!=='ok'} onClick={save}>保存里程碑</button></div>
    <div className="ph-columns">
      <section className="ph-card ph-fields">
        <label>里程碑名称<input aria-label="里程碑名称" value={title} maxLength={120} placeholder="例如，完成首轮样片复测" onChange={e=>name(e.target.value)}/></label>
        <label>关键进展<textarea aria-label="关键进展" rows={5} maxLength={2000} value={note} placeholder="记录当时的判断、转折或下一步" onChange={e=>write(e.target.value)}/></label>
        <label>关联已保存的工作现场<select aria-label="关联工作现场" value={sceneId} onChange={e=>link(e.target.value)}><option value="">不关联现场</option>
          {m.scenes.map(s=><option key={s.id} value={s.id}>{s.title} · {when(s.time)}</option>)}</select></label>
      </section>
      <section className="ph-card ph-fields"><h3>关联历史回答</h3>
        {turn && <SourceList m={m} inspect={inspect} sources={[turn]}/>}
        {turn && <div className="ph-line"><button className="link" onClick={()=>pick(!picking)}>更换回答</button>
          <button className="link" onClick={()=>anchor(undefined)}>移除回答</button></div>}
        {(!turn||picking) && <TurnPicker m={m} pick={t=>{anchor(t);pick(false)}}/>}
      </section>
    </div>
  </div>
  return <>
    <div className="ph-line ph-filters ph-time-filter">
      <select aria-label="时间轴类型" value={kind} onChange={e=>filter(e.target.value)}>
        <option value="">全部类型</option>{Object.entries(eventNames).filter(([k])=>!['removed','label'].includes(k)).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select>
      <select aria-label="时间轴会话" value={sid} onChange={e=>session(e.target.value)}><option value="">所有会话</option>
        {m.rows.map(r=><option key={r.sessionId} value={r.sessionId}>{m.name(r.sessionId)}</option>)}</select>
      <input type="date" aria-label="时间轴日期" value={date} onChange={e=>pickDate(e.target.value)}/>
      {(sid||kind||date) && <button className="link" onClick={reset}>清除筛选</button>}
      <div className="spacer"/>
      <button className="btn primary" data-new-mark onClick={()=>add(true)}><Icon name="plus" size={15}/>标记里程碑</button>
    </div>
    <div className="ph-records">
      <section className="ph-events ph-card">
        <div className="ph-line"><h3>项目历程</h3><div className="spacer"/><small>{rows.length} 条记录</small></div>
        {rows.map((e,i)=><div key={e.id}>
          {(!i||day(rows[i-1].time)!==day(e.time)) && <h4>{day(e.time)}</h4>}
          <button className="ph-event" data-event={e.kind} aria-pressed={current===e} onClick={()=>select(e.id)}>
            <span className="ph-line"><small>{new Date(e.time).toTimeString().slice(0,5)}</small><b>{eventNames[e.kind]}</b>
              {e.id===base && <small>对比起点</small>}</span>
            <strong className="truncate">{e.title}</strong>
          </button>
        </div>)}
        {!rows.length && <p className="ph-note">暂无匹配记录</p>}
      </section>
      {current?<div className="ph-stack">
        <div className="ph-card ph-fields ph-history">
          <div className="ph-line"><span className="ph-tag">{eventNames[current.kind]}</span><small>{when(current.time)}</small><div className="spacer"/>
            <button className="link" data-base onClick={()=>setBase(base?'':current.id)}>{base?'结束对比':'设为对比起点'}</button></div>
          {from && <div className="ph-next"><b>从「{from.title.slice(0,48)}」开始</b>
            {current===from?'再从左侧选择另一个时间点，查看两次记录之间的变化。':<Changes from={from} to={current} {...props}/>}</div>}
          <EventDetail key={current.id} e={current} {...props}/>
        </div>
        <small>历史默认只读。会话动态显示最近活动，逐版记录从首次留存开始。</small>
      </div>:<div className="ph-empty"><h2>在关键一步留下记录</h2><p>选择会话或工作现场，标记第一个里程碑。</p></div>}
    </div>
  </>
}

function Changes({from,to,m}:HistoryProps & {from:ProjectEvent;to:ProjectEvent}){
  const changes=compareMoments(m.events,from,to)
  return <div className="ph-changes">
    <small>{when(from.time)} → {when(to.time)}　共 {changes.length} 项差异</small>
    {changes.map(({before,after,change})=><div key={(after??before).id}><b>{change} · {eventNames[(after??before).kind]}</b>
      {before && <p>− {before.title}　{before.note}</p>}{after && <p>+ {after.title}　{after.note}</p>}</div>)}
  </div>
}

function EventDetail({e,m,inspect,asset,archive,decision,finding}:HistoryProps & {e:ProjectEvent}){
  const [branch,type]=useState(''),[fork,prepare]=useState(false),[k,choose]=useState('')
  const origin=e.turns.find(t=>sourceId(t)===k)??e.turns[0]
  const f=e.finding,prev=f && m.book.past.find(v=>v.id===f.id && v.revision===f.revision-1)
  const row=e.scene && m.rows.find(r=>r.sessionId===e.scene.session)
  const disabled=m.props.locked||!origin||m.check(origin)!=='ok'||m.frozen(origin)
  const invalid=branch.trim() && (!/^[a-zA-Z0-9._-]{1,64}$/.test(branch.trim()) || m.rows.find(r=>r.sessionId===origin?.session)?.track?.graph?.branches.some(b=>b.branchId===branch.trim()))
  return <>
    <h2>{e.title}</h2>
    {e.note && <p>{e.note}</p>}
    {f && <>
      {f.next && <div className="ph-next">{f.next}</div>}
      {prev && <><h3>与第 {prev.revision} 版的差异</h3><LineDiff a={prev.text+'\n'+prev.next} b={f.text+'\n'+f.next}/></>}
      <SourceList m={m} sources={f.sources} inspect={inspect}/>
      {m.book.findings.some(v=>v.id===f.id) && <button className="link" onClick={()=>finding(f.id)}>查看当前结论</button>}
    </>}
    {e.decision && <button className="link" onClick={()=>decision(e.decision.id)}>回看全部方案和选择理由</button>}
    {e.version && <div className="ph-line"><button className="btn" onClick={()=>archive(e.version.file)}>预览留存版本</button>
      <button className="link" onClick={()=>asset(e.version.id)}>查看成果与版本差异</button></div>}
    {e.kind==='session' && <button className="link" onClick={()=>m.props.history(e.sessions[0])}>查看会话记录</button>}
    {e.mark?.sceneId && !e.scene && <small>原工作现场已移除</small>}
    {e.scene && <section className="ph-next ph-line"><div><b>工作现场 · {e.scene.title}</b>
      {m.name(e.scene.session)}　{e.scene.branch}</div><div className="spacer"/>
      <button className="btn" disabled={m.props.locked||!row||!(row.live||row.resumable||row.sessionId===m.props.current)}
        data-resume-history onClick={()=>m.run(()=>m.props.resume(e.scene))}>恢复现场</button></section>}
    {origin && <div className="ph-fields">
      <h3>历史节点</h3>
      {e.turns.length>1 && <select aria-label="历史回答" value={sourceId(origin)} onChange={ev=>{choose(ev.target.value);prepare(false)}}>
        {e.turns.map((t,i)=><option key={i} value={sourceId(t)}>{sourceTitle(m,t)}　{t.question}</option>)}</select>}
      {!f && <SourceList m={m} inspect={inspect} sources={[origin]}/>}
      <div className="ph-line">
        <button className="link" disabled={m.props.locked || m.check(origin)!=='ok'} onClick={()=>m.run(()=>m.props.go(origin.session,origin))}>
          {origin.session===m.props.current?'定位原节点':'切换会话并定位'}</button>
        <div className="spacer"/>
        {origin.session===m.props.current?<button className="btn" data-prepare-fork disabled={disabled} onClick={()=>prepare(!fork)}>
          {m.frozen(origin)?'来源已冻结':fork?'取消分支':'从这里开分支'}</button>:<small>切换到原会话后可从该节点分叉</small>}
      </div>
      {fork && <div className="ph-fields ph-next"><label>分支名称<input aria-label="历史分支名称" placeholder="可留空自动命名" value={branch} onChange={e=>type(e.target.value)}/></label>
        <small>{invalid?'请使用未被占用的英文、数字、点、短横线或下划线，最长 64 位':'从这条回答创建只读思考分支，保留当前分支和文件。'}</small>
        <button className="btn primary" data-history-fork disabled={disabled||!!invalid} onClick={()=>m.run(()=>m.props.fork(origin,branch.trim()))}>确认创建分支</button></div>}
    </div>}
  </>
}
