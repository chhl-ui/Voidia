import {useEffect,useMemo,useState} from 'react'
import {clock,dayKey,minuteOf,readable,shift,weekend,suggestions,backlog,freeMinute,onDay,
  type Draft,type Life,type Occurrence,type Wish} from '../lib/life'
import type {Moment} from '../lib/lifeJournal'
import {parsePlan} from '../lib/lifeText'
import {useMoments} from '../lib/useLife'
import type {Companion} from '../lib/useCompanion'
import {identity} from '../lib/companion'
import {Landscape} from './LifeParts'
import {Calendar,PlanEditor,PlanList} from './LifeCalendar'
import {Timeline,MomentEditor,MiniTimeline} from './LifeTimeline'
import {Wishes,WishEditor,Suggestion} from './LifeWishes'
import {Icon} from './Icon'
import './life.css'

export type LifeFocus={day:string;moment?:string}
const tabs={today:'今天',calendar:'日历',journal:'时光轴',wishes:'心愿清单'}
type Tab=keyof typeof tabs
type Editor={kind:'plan';draft:Draft;original?:Occurrence;wish?:Wish;quick?:boolean}|{kind:'journal';entry?:Moment}|{kind:'wish';wish?:Wish}
export type LifeModel={
  m:Companion;book:Life;today:string;now:number;day:string;pick:(day:string)=>void;local:Occurrence[]
  go:(tab:Tab,day?:string)=>void;save:(f:(b:Life)=>Life)=>boolean;show:(e:Editor)=>void
  moments:ReturnType<typeof useMoments>;newPlan:(date?:string,minute?:number)=>void
  schedule:(wish:Wish,date?:string,minute?:number)=>void;weekend:string
}
function locals(m:Companion):Occurrence[]{
  return m.agenda.local.map(v=>{
    const d=new Date(m.agenda.later.find(t=>t.key==='local:'+v.id)?.at??v.at)
    const day=dayKey(d)
    return {id:v.id,local:true,day,source:day,minute:minuteOf(d),duration:1,kind:'todo',remind:true,repeat:'none',title:v.title,done:false,rev:1}
  })
}
function blankDraft(day:string,minute:number=null,title='',duration=30):Draft{
  return {title,day,minute,duration,kind:minute===null?'todo':'event',repeat:'none',remind:minute!==null}
}
export function LifePage({m,focus,notify}:{m:Companion;focus?:LifeFocus;notify:(s:string)=>void}){
  const {key,book,edit,issue}=m.planner
  const [tab,switchTo]=useState<Tab>('today')
  const now=new Date(m.now),today=dayKey(now),time=minuteOf(now)
  const [day,pick]=useState(today),[target,locate]=useState<string>()
  const [editor,show]=useState<Editor>()
  const [line,type]=useState(''),[error,report]=useState('')
  const moments=useMoments(key)
  const local=useMemo(()=>locals(m),[m.agenda])
  const go=(tab:Tab,date=today)=>{
    switchTo(tab);pick(date);locate(undefined);report('')
  }
  useEffect(()=>{
    if(!focus)return
    go(focus.moment?'journal':'calendar',focus.day)
    locate(focus.moment)
  },[focus])
  const save=(change:(b:Life)=>Life)=>{
    try{edit(change);report('');return true}
    catch(e){report(e.message);return false}
  }
  const weekendDay=weekend(today)
  const free=(date:string,duration:number)=>freeMinute([...onDay(book,date),...local.filter(r=>r.day===date)],duration,date===today?time+5:540)
  const schedule=(wish:Wish,date=weekendDay,minute?:number)=>{
    if(minute===undefined){
      const choice=[date,shift(date,1),shift(today,1)].flatMap(day=>
        suggestions(book,day,day===today?time+10:540,local)).find(s=>s.wish.id===wish.id)
      date=choice?.day??date
      minute=choice?.minute??null
    }
    show({kind:'plan',wish,draft:blankDraft(date,minute,wish.title,wish.duration)})
  }
  const newPlan=(date=today,minute=free(date,30))=>show({kind:'plan',draft:blankDraft(date,minute)})
  const v:LifeModel={m,book,today,now:time,day,pick,local,go,save,show,moments,newPlan,schedule,weekend:weekendDay}
  if(!key)return <div className="empty">正在确认生活空间…</div>
  const rows=[...onDay(book,today),...local.filter(r=>r.day===today)].sort((a,b)=>(a.minute??1440)-(b.minute??1440))
  const late=backlog(book,today)
  const count=rows.filter(r=>!r.done).length
  const night=now.getHours()>=18||now.getHours()<6
  const greeting=now.getHours()<6?'夜深了':now.getHours()<11?'早上好':now.getHours()<14?'中午好':night?'晚上好':'下午好'
  const quick=()=>{
    try{const draft=parsePlan(line,new Date());report('');show({kind:'plan',draft,quick:true})}
    catch(e){report(e.message)}
  }
  const close=()=>show(undefined)
  const saved=(msg:string)=>{close();report('');notify(msg)}
  return <div className="lf-root">
    <div className="lf-row lf-tabs">
      <div className="lf-nav">{(Object.keys(tabs) as Tab[]).map(t=><button key={t} aria-pressed={tab===t} data-life-tab={t} onClick={()=>go(t)}>{tabs[t]}</button>)}</div>
      <div className="spacer"/><span className="lf-identity">{identity(m.view)} · 本机私存</span>
    </div>
    {(issue||error||moments.error)&&<div className="lf-alert lf-row" role="alert">{issue||error||moments.error}
      {error&&<button className="link" onClick={()=>report('')}>知道了</button>}</div>}
    {tab==='today'?<>
      <section className="lf-hero" data-night={night}>
        <Landscape night={night}/>
        <div><small>{readable(today)}</small>
          <h2>{greeting}，博士</h2>
          <p>{count?'今天还有 '+count+' 件事，慢慢来。':rows.length?'今天的安排都完成了。':'今天还没有安排，留点时间给自己。'}</p>
        </div>
      </section>
      <form className="lf-quick lf-row" onSubmit={e=>{e.preventDefault();if(line.trim())quick();else newPlan()}}>
        <Icon name="calendar" size={19}/>
        <input data-life-quick aria-label="一句话安排" value={line} maxLength={240} onChange={e=>{type(e.target.value);report('')}} placeholder="试试「每周六上午十点去游泳，持续一小时」"/>
        <button className="btn primary" data-life-add><Icon name="plus" size={16}/>{line.trim()?'预览安排':'新建安排'}</button>
      </form>
      <div className="lf-home">
        <div className="lf-col">
          <section className="lf-card">
            <div className="lf-row lf-heading"><h3><Icon name="clock"/>今日安排</h3><small>{rows.length-count} / {rows.length}</small><div className="spacer"/>
              <button className="link" onClick={()=>go('calendar')}>日历 <Icon name="right" size={14}/></button></div>
            {rows.length>0?<PlanList v={v} rows={rows}/>:<button className="lf-placeholder" onClick={()=>newPlan()}>＋ 安排今天的第一件事</button>}
            {late.length>0&&<details className="lf-late" open><summary>之前的待办 · {late.length}</summary>
              <PlanList v={v} rows={late} overdue/></details>}
          </section>
          <MiniTimeline v={v}/>
        </div>
        <div className="lf-col">
          <Suggestion v={v}/>
          <section className="lf-card"><div className="lf-row lf-heading"><h3><Icon name="calendar"/>接下来七天</h3></div>
            <Ahead v={v}/>
          </section>
        </div>
      </div>
    </>:tab==='calendar'?<Calendar v={v}/>:tab==='wishes'?<Wishes v={v}/>:<Timeline key={target??'all'} v={v} target={target}/>}
    {editor?.kind==='plan'&&<PlanEditor v={v} draft={editor.draft} original={editor.original} wish={editor.wish} close={close}
      done={d=>{
        if(editor.quick)type('')
        if(d&&(d.day!==today||tab!=='today'))go('calendar',d.day)
        saved(d?'已保存安排 · '+readable(d.day)+(d.minute!==null?' '+clock(d.minute):''):'已移除安排')
      }}/>}
    {editor?.kind==='journal'&&<MomentEditor v={v} entry={editor.entry} close={close} done={saved}/>}
    {editor?.kind==='wish'&&<WishEditor v={v} wish={editor.wish} close={close} done={saved}/>}
  </div>
}
function Ahead({v}:{v:LifeModel}){
  const dates=Array.from({length:7},(_,i)=>shift(v.today,i+1))
  const items=dates.flatMap(day=>[...onDay(v.book,day),...v.local.filter(r=>r.day===day)].filter(r=>!r.done)
    .sort((a,b)=>(a.minute??1440)-(b.minute??1440))).slice(0,5)
  return items.length?<div className="lf-later">{items.map(r=><button key={r.id+r.source} onClick={()=>v.go('calendar',r.day)}>
    <small>{r.day===dates[0]?'明天':'周'+'日一二三四五六'[new Date(r.day+'T12:00:00').getDay()]}　{clock(r.minute)}</small>
    <span className="truncate">{r.title}</span></button>)}</div>:
    <button className="lf-placeholder" onClick={()=>v.go('calendar',dates[0])}>查看下周的空档 →</button>
}
