import {useEffect,useLayoutEffect,useRef,useState} from 'react'
import {branchId,decide,when,type Alternative,type Choice,type Turn,type Source} from '../lib/research'
import type {ProjectModel} from '../lib/useResearch'
import {sourceTitle,SourceList,SourcePicker,TurnPicker,type Inspect} from './ProjectSources'
import {Icon} from './Icon'

const option=(turn:Turn):Alternative=>({turn,approach:turn.question,performance:'',risk:'',evidence:[]})
const make=(t?:Turn):Choice=>({title:'',options:t?[option(t)]:[],winner:-1,why:'',common:'',difference:'',next:''})
const letter=(i:number)=>'ABCD'[i]
const dimensions=[['approach','方案思路'],['performance','表现与收益'],['risk','风险与代价']] as const
const reasons=[['difference','主要分歧'],['why','选择理由'],['common','共同结论'],['next','后续验证']] as const
type Props={m:ProjectModel;inspect:Inspect;initial?:string;seed?:Turn;editing:(b:boolean)=>void;finding:(id:string)=>void}
export function ProjectDecisions({m,inspect,initial,seed,editing,finding}:Props) {
  const [draft,edit]=useState<Choice>(seed?make(seed):null)
  const [selected,choose]=useState(initial)
  const [picker,pick]=useState<number|null>(null)
  const panel=useRef<HTMLElement>(null)
  useLayoutEffect(()=>{panel.current?.scrollIntoView({block:'nearest'})},[picker])
  const {decisions,findings}=m.book
  const record=decisions.find(d=>d.id===selected)??decisions[0]
  const current=draft??record
  const options=useRef<HTMLDivElement>(null)
  const previous=useRef(0)
  const count=current?.options.length??0
  useLayoutEffect(()=>{
    const row=options.current
    if(row && draft && count>previous.current)row.scrollLeft=row.scrollWidth
    if(row && !draft) {
      const winner=row.children[record.winner] as HTMLElement
      row.scrollLeft=winner.offsetLeft
    }
    previous.current=count
  },[count,!!draft,record?.id])
  const linked=findings.find(f=>f.decision===record?.id)
  useEffect(()=>{editing(!!draft)},[!!draft])
  const start=(d:Choice)=>{pick(d && d.options.length<2?-1:null);m.report('');edit(d)}
  const set=(v:Partial<Choice>)=>edit({...draft,...v})
  const amend=(i:number,v:Partial<Alternative>)=>set({options:draft.options.map((o,n)=>i===n?{...o,...v}:o)})
  const remove=(i:number)=>{
    pick(null)
    set({options:draft.options.filter((_,n)=>n!==i),winner:draft.winner===i?-1:draft.winner>i?draft.winner-1:draft.winner})
  }
  const ready=(sources:Source[])=>sources.every(s=>m.check(s)==='ok')
  const valid=draft && draft.title.trim() && draft.common.trim() && draft.why.trim() && draft.winner>=0 &&
    draft.options.length>=2 && draft.options.every(o=>ready([o.turn,...o.evidence]))
  const save=()=>m.save(draft.options.flatMap(o=>[o.turn,...o.evidence]),signed=>{
    let id=''
    const options=draft.options.map(o=>({...o,evidence:o.evidence.map(signed)}))
    if(m.edit(b=>{const next=decide(b,{...draft,options});id=next.decisions[0].id;return next})){
      choose(id);start(null)
    }
  })
  return <>
    <div className="ph-line ph-decision-head">
      {draft?<><input aria-label="决策名称" maxLength={140} placeholder="给这次决策命名" value={draft.title} onChange={e=>set({title:e.target.value})}/>
        <button className="btn" onClick={()=>start(null)}>取消</button>
        <button className="btn primary" data-save-decision disabled={!valid || m.busy} onClick={save}>确认决策并保存结论</button></>:
      <>{record && <select aria-label="历史决策" value={record.id} onChange={e=>choose(e.target.value)}>
        {decisions.map((d,i)=><option key={d.id} value={d.id}>#{decisions.length-i}　{d.title} · {when(d.time)}</option>)}</select>}
        <div className="spacer"/>
        {record && <button className="btn" onClick={()=>start({...record,winner:-1,why:''})}>重新评估</button>}
        <button className="btn primary" data-new-decision onClick={()=>start(make())}><Icon name="plus" size={15}/>新建对照</button></>}
    </div>
    {!current?<div className="ph-empty"><Icon name="branch" size={34}/><h2>把不同的方案放在一起</h2>
      <p>选择同一项目内 2 至 4 条分支，对照回答、补充依据，再决定采用哪一条。</p></div>:<>
      {draft?<div className="ph-line ph-help">
        <span>选择不同分支的回答，标记采用方案。确认后会在本项目新增一条待验证结论。</span><div className="spacer"/>
        {draft.options.length<4 && <button className="link" data-add-option onClick={()=>pick(picker===-1?null:-1)}>
          {picker===-1?'收起选择器':'+ 添加方案'}</button>}
      </div>:<div className="ph-verdict">
        <div><small>采用方案 {letter(current.winner)}　·　{when(record.time)}</small>
          <h2>{current.title}</h2><p>{current.why}</p></div>
        {linked && <button className="btn" data-linked-finding onClick={()=>finding(linked.id)}>查看结论 <Icon name="arrow" size={14}/></button>}
      </div>}
      {draft && picker===-1 && <section ref={panel} className="ph-card ph-choice-picker">
        <TurnPicker m={m} exclude={t=>draft.options.some(o=>branchId(o.turn)===branchId(t))}
          pick={t=>{set({options:[...draft.options,option(t)]});if(draft.options.length>=1)pick(null)}}/>
      </section>}
      {draft && picker!=null && picker>=0 && <section ref={panel} className="ph-card ph-choice-picker">
        <div className="ph-line"><h3>为方案 {letter(picker)} 添加证据</h3><div className="spacer"/><button className="link" onClick={()=>pick(null)}>完成</button></div>
        <SourcePicker key={picker} m={m} inspect={inspect} sources={draft.options[picker].evidence}
          update={evidence=>{amend(picker,{evidence});pick(null)}}/>
      </section>}
      {!!current.options.length && <div ref={options} className="ph-options">
        {current.options.map((o,i)=>{
          const selected=current.winner===i,t=o.turn,outside=m.check(t)==='outside'
          return <section className="ph-option ph-card" data-chosen={selected} data-option={letter(i)} key={branchId(t)}>
            <div className="ph-line"><b>方案 {letter(i)}</b>
              {draft?<button className="ph-tag" data-pick-winner={letter(i)} aria-pressed={selected} onClick={()=>set({winner:i})}>
                {selected?'已选择':'采用此方案'}</button>:<span className="ph-tag">{selected?'已采用':'保留备选'}</span>}
              <div className="spacer"/>
              <button className="link" disabled={m.props.locked || m.check(t)!=='ok'} data-freeze={t.branch}
                title="切换该分支的本机冻结状态，保留全部对话" onClick={()=>m.freeze(t)}>
                <Icon name="freeze" size={14}/>{m.frozen(t)?'解冻':'冻结'}</button>
              {draft && <button aria-label={'移除方案 '+letter(i)} className="icon-btn" onClick={()=>remove(i)}><Icon name="close" size={14}/></button>}
            </div>
            <button className="ph-original" disabled={outside} onClick={()=>inspect(t)}>
              <small>{sourceTitle(m,t)}</small><span>{outside?'原会话不可用':t.excerpt||t.question}</span></button>
            {!ready([t,...o.evidence]) && <p className="ph-warning">来源待复核</p>}
            {dimensions.map(([key,label])=>draft?<label key={key}>{label}<textarea rows={2} aria-label={letter(i)+label}
              value={o[key]} maxLength={4000} onChange={e=>amend(i,{[key]:e.target.value})} placeholder={'填写'+label}/></label>:
              <div className="ph-dimension" key={key}><small>{label}</small><p>{o[key]||'未填写'}</p></div>)}
            <div className="ph-line"><b>补充证据 · {o.evidence.length}</b><div className="spacer"/>
              {draft && <button className="link" onClick={()=>pick(i)}>添加依据</button>}</div>
            <SourceList m={m} sources={o.evidence} inspect={inspect} update={draft?evidence=>amend(i,{evidence}):null}/>
          </section>
        })}
      </div>}
      {!!current.options.length && <section className="ph-card ph-reasons">
        {reasons.map(([key,label])=>draft?<label key={key}>{label}{['why','common'].includes(key)?' *':''}
          <textarea rows={2} maxLength={4000} aria-label={label} value={draft[key]} onChange={e=>set({[key]:e.target.value})}/></label>:
          key!=='why' && current[key] && <div key={key}><small>{label}</small><p>{current[key]}</p></div>)}
      </section>}
      {draft && <p className="ph-help">决策只保存在本机，保留全部原分支。冻结和解冻单独生效。重新评估会保留原决策。</p>}
    </>}
  </>
}
