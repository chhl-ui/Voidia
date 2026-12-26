import { createContext, useContext, useLayoutEffect, useRef, useState } from 'react'
import { identity, mergeChecks, type Cue } from '../lib/companion'
import type { Companion } from '../lib/useCompanion'
import { Seal,Sky } from './Presence'
import { Icon } from './Icon'
import './companion.css'

export const CompanionContext=createContext<Companion>(null)
export function MergeMargin({session,branch,answers}:{session:string;branch:string;answers?:ReadonlySet<number>}){
  const model=useContext(CompanionContext)
  if(!model || model.quiet)return null
  const checks=mergeChecks(model.findings,session,branch,answers)
  if(!checks.length)return null
  return <details className="merge-margin">
    <summary><Icon name="sticky" size={14}/>{model.view==='priestess'?'合并前，再看一眼依据':'合并前核对'} · {checks.length} 条</summary>
    {checks.map(f=><div key={f.id}>
      <b>{f.status==='rejected'?'已否定':f.status==='open'?'待验证':'已核实'}{f.sources.some(s=>s.counter)?' · 含反证':''}</b>
      <p>{f.text}</p>{f.next && <small>{f.next}</small>}
    </div>)}
  </details>
}

export function CompanionRail({m}:{m:Companion}){
  const count=m.rows.length
  return <div className="companion-rail">
    <button aria-label="随手记" className="companion-quick" title={'随手记'+(m.hotkey?' · '+m.hotkey:'')} onClick={m.quick}>
      <Icon name="pen" size={17}/><span>随手记</span>{m.hotkey && <kbd>{m.hotkey==='Ctrl+Alt+Space'?'Ctrl Alt 空格':m.hotkey}</kbd>}
    </button>
    <button aria-label="陪伴与提醒" aria-haspopup="dialog" className="companion-identity"
      title={identity(m.view)+' · '+m.railStatus+' · '+count+' 项待看'} onClick={m.reveal}>
      <Seal view={m.view} active={m.status==='执行中'}/>
      <span><b>{identity(m.view)}</b><small aria-live="polite">{m.railStatus}</small></span>
      {count>0 && !m.quiet?<i>{count>99?'99+':count}</i>:<Icon name={m.quiet?'freeze':'proactive'} size={16}/>}
    </button>
  </div>
}

const icons={life:'life',next:'arrow',task:'tasks',intents:'calendar',findings:'nodes',atlas:'connect',proactive:'sticky',local:'clock',explore:'explore',kb:'book'} as const
export function readableTime(at:number){
  return new Date(at).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})
}
function Card({row:r,m,upcoming}:{row:Cue;m:Companion;upcoming:boolean}){
  const local=r.target==='local',late=m.agenda.later.some(item=>item.key===r.key)
  const [expanded,show]=useState(false)
  return <article className="companion-row" data-target={r.target} data-due={!!r.at && !upcoming}>
    <div className="cue-label"><Icon name={icons[r.target]} size={15}/>{late?'稍后提醒':r.label}
      {r.at && <time>{upcoming?'':'已到期 · '}{readableTime(r.at)}</time>}</div>
    <button className="cue-text" aria-expanded={expanded} onClick={()=>show(!expanded)}>
      <strong>{r.title}</strong>
      {r.detail && <small>{r.detail}</small>}
    </button>
    <div className="cue-actions">
      {!local && <button className="link" onClick={()=>m.go(r)}>{r.target==='life'?'打开日历':r.target==='findings'?'查看证据':r.target==='atlas'?'对照版本':r.target==='next'?'打开现场管理':'查看来源'}<Icon name="right" size={13}/></button>}
      {local && m.projects.includes(r.project) && <button className="link" onClick={()=>m.go(r)}>打开项目<Icon name="right" size={13}/></button>}
      <div className="spacer"/>
      {!upcoming && <button onClick={()=>m.change(r,'later')}><Icon name="clock" size={13}/>10 分钟后</button>}
      {upcoming && late && <button onClick={()=>m.change(r,'now')}>取消稍后</button>}
      <button title={local?'从本机提醒中移除':'仅在此收起，来源保持不变'} onClick={()=>m.change(r,'dismiss')}>
        {local?(upcoming?'取消提醒':'完成'):'不再提示'}
      </button>
    </div>
  </article>
}
function Panel({m}:{m:Companion}){
  const modal=useRef<HTMLDialogElement>(null)
  const night=m.view==='priestess'
  const [later,setLater]=useState(!m.rows.length && !!m.upcoming.length)
  const rows=later?m.upcoming:m.rows
  const due=m.rows.filter(v=>v.at).length
  const quiet=m.agenda.muted?'本机提醒已静音':m.focus?'专注布局中':m.silent?'核心专注静默中':''
  useLayoutEffect(()=>{
    const el=modal.current;el.showModal();el.focus()
    return ()=>el.close()
  },[])
  return <dialog ref={modal} className="companion-dialog" aria-label="陪伴与提醒" tabIndex={-1}
    onCancel={e=>{e.preventDefault();m.close()}} onClick={e=>{if(e.target===modal.current)m.close()}}>
    <div className="companion-sheet">
      <header><Sky view={m.view}/>
        <div className="companion-head">
          <Seal view={m.view} size={38} active={m.status==='执行中'}/>
          <b>{identity(m.view)}</b><span>{m.status}</span><div className="spacer"/>
          <button className="icon-btn" aria-label="关闭陪伴与提醒" onClick={m.close}><Icon name="close" size={18}/></button>
        </div>
        <h2>{due?due+' 项提醒已到时间':night?'有哪些前提值得再看？':'下一步，从这里继续'}</h2>
        <button className="companion-switch" aria-label="切换陪伴人格" disabled={m.locked} onClick={m.switchView}>
          <Icon name="switch" size={14}/>切换至{night?' Voidia':'普瑞赛斯'}
        </button>
      </header>
      <div className="companion-tabs">
        <button aria-pressed={!later} onClick={()=>setLater(false)}>现在 <b>{m.rows.length}</b></button>
        <button aria-pressed={later} onClick={()=>setLater(true)}>稍后 <b>{m.upcoming.length}</b></button>
        <div className="spacer"/>
        <button className="link" onClick={()=>{m.close();m.quick()}}><Icon name="plus" size={15}/>随手记</button>
      </div>
      <div className="companion-body" key={String(later)}>
        {m.issue && <p className="danger">{m.issue}</p>}
        {quiet && <p className="companion-info">{quiet}，到期事项保留在这里。</p>}
        {rows.map(r=><Card key={r.key} row={r} m={m} upcoming={later}/>)}
        {!rows.length && <div className="companion-empty">
          <Seal view={m.view} size={46}/>
          <b>{later?'还没有定时提醒':'暂时没有需要处理的事项'}</b>
          <span>{later?'在随手记中选择「提醒」，设定一个时间。':m.upcoming[0]?'下次提醒 · '+readableTime(m.upcoming[0].at):'项目的下一步、待验证结论和工作提醒会出现在这里。'}</span>
        </div>}
      </div>
      <footer>
        <button className="btn" aria-pressed={m.agenda.muted} disabled={!m.ready} onClick={m.toggleQuiet}>
          <Icon name={m.agenda.muted?'proactive':'freeze'} size={15}/>{m.agenda.muted?'恢复提醒':'本机静音'}</button>
        <div><b>{m.project || '本机工作区'}</b><small>本机提醒随人格切换</small></div>
      </footer>
    </div>
  </dialog>
}
export function CompanionOverlay({m}:{m:Companion}){
  if(m.open)return <Panel key={m.key} m={m}/>
  if(!m.flash?.length)return null
  const first=m.flash[0]
  return <div role="status" className="companion-flash">
    <Seal view={m.view}/>
    <button onClick={m.reveal}><small>{identity(m.view)} · {m.flash.length} 项提醒到期</small><b>{first.title}</b></button>
    {m.flash.length===1 && <button className="link" onClick={()=>m.change(first,'later')}>10 分钟后</button>}
    <button className="icon-btn" aria-label="关闭到期提示" onClick={m.hideFlash}><Icon name="close" size={16}/></button>
  </div>
}
