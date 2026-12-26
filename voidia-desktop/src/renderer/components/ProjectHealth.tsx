import {useContext,useMemo,useState} from 'react'
import {AtlasContext} from '../lib/atlasContext'
import {library} from '../lib/atlas'
import {healthGroups,researchHealth,type HealthGroup,type HealthItem} from '../lib/researchHealth'
import {SourceList} from './ProjectSources'
import type {HistoryProps} from './ProjectHistoryParts'
import {Icon} from './Icon'

const names={experiments:'实验报告',studies:'推演节点',findings:'结论',assets:'成果版本',links:'跨项目引用',decisions:'分支决策'}
const hints:Record<HealthGroup,string>={
  pending:'这里列出仍待验证的结论，以及还没有阶段判断的假设。',
  conflicts:'只提示已标记的反证或同一问题下的正反记录，具体判断由你作出。',
  stale:'核对文件变化、报告引用的旧版结论以及尚未复核的跨项目引用。',
  unchecked:'来源暂时无法定位时，可以刷新文件和会话后再核对。',
  verified:'只统计已标记核实且所有来源都可定位的结论。',
  reuse:'列出已有实验结果且依据可定位的方案，包括假设被推翻的实验。'
}
type Props=HistoryProps & {study:(id?:string)=>void}
export function ProjectHealth({m,lab,study,inspect,finding,asset,decision,timeline,impact}:Props){
  const atlas=useContext(AtlasContext)
  const directory=m.props.directory
  const {lib,error}=useMemo(()=>{
    if(!directory || !atlas)return {}
    try{
      const lib=library(localStorage,directory,undefined,false)
      return {lib,error:lib.issues.length?'部分跨项目记录无法核对。':''}
    }catch{return {error:'知识网络暂时无法读取，仅显示本项目记录。'}}
  },[directory,atlas,m.book])
  const groups=researchHealth(m.book,m.check,m.changes,lib,m.project)
  const keys=Object.keys(healthGroups) as HealthGroup[]
  const [chosen,choose]=useState<HealthGroup>()
  const group=chosen??keys.find(k=>groups[k].length)??'pending'
  const [selected,select]=useState('')
  const [query,search]=useState('')
  const [limit,more]=useState(40)
  const list=groups[group].filter(r=>(r.title+' '+r.reason+' '+r.action).toLowerCase().includes(query.trim().toLowerCase()))
  const key=(a:HealthItem)=>JSON.stringify([a.tab,a.id,a.path,a.pinned])
  const active=list.find(a=>key(a)===selected)??list[0]
  const open=(a:HealthItem)=>{
    if(a.tab==='links')atlas({home:m.project,tab:'links',link:a.id})
    else if(a.tab==='experiments')lab(a.id)
    else if(a.tab==='assets')asset(a.id)
    else if(a.tab==='studies')study(a.id)
    else if(a.tab==='decisions')decision(a.id)
    else finding(a.id)
  }
  return <>
    <div className="ph-line lab-toolbar">
      <h2>研究体检</h2><small>{m.scanning?'正在核对文件…':'按已记录的来源与版本核对'}</small>
      <div className="spacer"/><button className="link" onClick={()=>study()}><Icon name="branch" size={15}/>研究推演</button>
      <button className="btn" disabled={m.scanning} onClick={m.reload}><Icon name="refresh" size={15}/>重新核对</button>
    </div>
    {error && <p className="ph-warning">{error}</p>}
    <div className="lab-groups" aria-label="体检分类">{keys.map(k=>
      <button key={k} data-health-group={k} aria-pressed={group===k} onClick={()=>{choose(k);select('');search('');more(40)}}>
        <b>{groups[k].length}</b><span>{healthGroups[k]}</span>
      </button>)}</div>
    <div className="ph-line lab-info"><p>{hints[group]}</p><div className="spacer"/>
      <input type="search" aria-label="搜索体检记录" value={query} placeholder="查找记录或依据" onChange={e=>search(e.target.value)}/></div>
    {m.moreTracks && group==='unchecked' && <button className="link" onClick={m.moreTracks}>核对更多会话</button>}
    {active?<div className="ph-columns lab-results">
      <section className="ph-list">{list.slice(0,limit).map(r=>
        <button key={key(r)} data-health-row={r.tab} className="ph-finding" aria-pressed={active===r} onClick={()=>select(key(r))}>
          <span className="ph-line"><span className="ph-tag" data-warn={group==='conflicts'||group==='stale'}>{names[r.tab]}</span>
            <small className="truncate">{r.reason}</small></span>
          <strong>{r.title}</strong>
        </button>)}
        {list.length>limit && <button className="link" onClick={()=>more(limit+40)}>显示更多</button>}
      </section>
      <section className="ph-card ph-detail lab-inspector" key={key(active)}>
        <h2>{active.title}</h2><p>{active.reason}</p>
        <div className="ph-next"><b>复核建议</b><p>{active.action}</p></div>
        <div className="lab-actions">
          <button className="btn primary" data-health-open onClick={()=>open(active)}>查看{names[active.tab]}<Icon name="arrow" size={14}/></button>
          {active.path && <button className="btn" data-health-impact onClick={()=>impact(active.path)}>追踪影响</button>}
          {active.pinned && <button className="btn" data-health-pinned onClick={()=>timeline(active.pinned)}>查看引用时的结论</button>}
        </div>
        {!!active.sources?.length && <><h3>相关依据</h3><SourceList m={m} sources={active.sources} inspect={inspect}/></>}
      </section>
    </div>:<div className="ph-empty"><Icon name="sentinel" size={30}/>
      <h2>{query?'没有匹配项':m.scanning?'正在核对来源':'暂无「'+healthGroups[group]+'」记录'}</h2>
      {!query && <button className="link" onClick={()=>study()}>进入推演工作台 <Icon name="arrow" size={14}/></button>}
    </div>}
  </>
}
