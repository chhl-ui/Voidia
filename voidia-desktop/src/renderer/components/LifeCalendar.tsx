import {useState,type DragEvent} from 'react'
import {addPlan,bookWish,changeOne,clock,conflicts,daysFrom,freeMinute,matches,monday,monthShift,onDay,range,readable,
  repeats,replaceFuture,same,shift,validDay,validateDraft,weekIndex,type Draft,type Occurrence,type Repeat,type Wish} from '../lib/life'
import type {LifeModel} from './LifePage'
import {Icon} from './Icon'
import {LifeDialog,Remove} from './LifeParts'

function asDraft(row:Occurrence):Draft{
  return {day:row.day,title:row.title,minute:row.minute,duration:row.duration,kind:row.kind,remind:row.remind,
    repeat:row.repeat,...(row.until?{until:row.until}:{})}
}
type EditProps={v:LifeModel;draft:Draft;original?:Occurrence;wish?:Wish;close:()=>void;done:(d?:Draft)=>void}
const sorted=(rows:Occurrence[])=>rows.sort((a,b)=>(a.minute??1440)-(b.minute??1440))
const rowsFor=(v:LifeModel,day:string)=>sorted([...onDay(v.book,day),...v.local.filter(r=>r.day===day)])
const minute=(t:string)=>t?Number(t.slice(0,2))*60+Number(t.slice(3)):null
function preview(v:LifeModel,d:Draft,original?:Occurrence){
  try{validateDraft(d)}catch(e){return {error:e.message,hits:[] as Occurrence[]}}
  const days=d.repeat==='none'?1:56
  const rows=[...range(v.book,d.day,days),...v.local]
  const hits=daysFrom(d.day,days).filter(day=>matches(d,day)).flatMap(day=>
    conflicts(rows.filter(r=>!original||r.id!==original.id||r.source<original.source),{...d,day}))
  return {error:'',hits}
}
export function PlanEditor({v,draft,original:r,wish,close,done}:EditProps){
  const [d,write]=useState(draft),[error,warn]=useState('')
  const [remind,preferReminder]=useState(draft.minute===null||draft.remind)
  const series=r&&r.repeat!=='none'
  const [future,apply]=useState(false),[accepted,accept]=useState('')
  const only=series&&!future
  const change=(p:Partial<Draft>)=>{write({...d,...p});accept('');warn('')}
  const single={...d,repeat:'none' as const,until:undefined}
  const effective=only?single:d
  const check=preview(v,effective,only?undefined:r)
  const hits=check.hits.filter(x=>!same(x,r))
  const collision=JSON.stringify(hits.map(h=>[h.id,h.source,h.rev,h.minute]))
  const needs=hits.length>0&&accepted!==collision
  const linked=wish||r?.wish
  const dirty=d!==draft||future
  const commit=(remove=false)=>{
    if(!remove&&(check.error||needs)){warn(check.error||'请先核对冲突时间');return}
    try{
      v.m.planner.edit(b=>{
        if(!r)return wish?bookWish(b,wish,d):addPlan(b,d)
        if(only||r.repeat==='none'&&d.repeat==='none')return changeOne(b,r,remove?null:single)
        return replaceFuture(b,r,remove?null:d)
      })
      done(remove?undefined:d)
    }catch(e){warn(e.message)}
  }
  const conflictsDay=validDay(d.day)?rowsFor(v,d.day).filter(x=>!same(x,r)):[]
  const available=freeMinute(conflictsDay,d.duration,d.day===v.today?v.now+5:540)
  return <LifeDialog title={r?'编辑安排':wish?'给心愿留点时间':'确认新安排'} close={close} dirty={dirty}>
    <form className="lf-form" onSubmit={e=>{e.preventDefault();commit()}}>
      <div className="lf-row"><div className="segments">{(['event','todo'] as const).map(k=><button type="button" key={k} data-kind={k}
        aria-pressed={d.kind===k} onClick={()=>change({kind:k,...(k==='event'&&d.minute===null?{minute:540,remind}:{})})}>
        {k==='event'?'日程':'待办'}</button>)}</div>
        <div className="spacer"/>
        {series&&<select aria-label="修改范围" value={future?'future':'one'} onChange={e=>{apply(e.target.value==='future');accept('')}}>
          <option value="one">仅本次</option><option value="future">本次及以后</option></select>}</div>
      <label>事项<input data-initial data-lf-title required maxLength={180} value={d.title} placeholder="准备做什么？" onChange={e=>change({title:e.target.value})}/></label>
      <div className="lf-fields">
        <label>日期<input data-lf-date type="date" required value={d.day} onChange={e=>change({day:e.target.value})}/></label>
        <label>开始时间<input data-lf-time type="time" required={d.kind==='event'} value={d.minute===null?'':clock(d.minute)}
          onChange={e=>change({minute:minute(e.target.value),remind:!!e.target.value&&remind})}/></label>
      </div>
      <div className="lf-fields">
        <label>预计用时（分钟）<input type="number" min={1} max={1440} required data-lf-duration value={d.duration||''}
          onChange={e=>change({duration:Number(e.target.value)})}/></label>
        {!only&&!linked?<label>重复<select data-lf-repeat value={d.repeat} onChange={e=>{
          const repeat=e.target.value as Repeat
          let day=d.day
          if(validDay(day)&&repeat==='workdays'&&weekIndex(day)>4)day=shift(monday(day),7)
          if(validDay(day)&&repeat==='weekends'&&weekIndex(day)<5)day=shift(monday(day),5)
          change({repeat,day,until:repeat==='none'?undefined:d.until})
        }}>{Object.entries(repeats).map(([id,text])=><option key={id} value={id}>{text}</option>)}</select></label>:
        <small>{only?repeats[r.repeat]+' · 只修改这一次':'与心愿完成状态同步'}</small>}
      </div>
      {!only&&d.repeat!=='none'&&<label>重复至（可留空）<input type="date" min={d.day} value={d.until??''} onChange={e=>change({until:e.target.value||undefined})}/></label>}
      {future&&<div className="lf-alert">会从原定的 {r.source} 起替换后续安排，包含之后单独改过的日期。</div>}
      <div className="lf-row">
        {d.kind==='todo'&&<label className="lf-check"><input type="checkbox" checked={d.minute===null} onChange={e=>change({minute:e.target.checked?null:540,remind:!e.target.checked&&remind})}/>不限时间</label>}
        {d.minute!==null&&<label className="lf-check"><input type="checkbox" data-lf-remind checked={d.remind} onChange={e=>{preferReminder(e.target.checked);change({remind:e.target.checked})}}/>开始时提醒</label>}
        <div className="spacer"/>
        {available!==null&&available!==d.minute&&<button className="link" type="button" onClick={()=>change({minute:available})}>可用空档 {clock(available)}</button>}
      </div>
      {hits.length>0&&<div className="lf-alert" data-lf-conflict role="alert">
        <b>{effective.repeat==='none'?'时间冲突':'未来 8 周内有时间冲突'} · {hits.length} 项</b>
        {hits.slice(0,3).map(h=><p key={h.id+h.source}>{h.day}　{clock(h.minute)}　{h.title}</p>)}
        <label className="lf-check"><input type="checkbox" checked={!needs} onChange={e=>accept(e.target.checked?collision:'')}/>仍按这个时间安排</label>
      </div>}
      {error&&<p className="lf-alert" role="alert">{error}</p>}
      <small>本机提醒沿用陪伴面板的静音与稍后规则。桌面需保持运行。</small>
      <div className="lf-row lf-actions">{r&&<Remove action={()=>commit(true)} text={future?'移除本次及之后的安排？':'移除这次安排？'}/>}
        <div className="spacer"/><button type="submit" data-life-save className="btn primary" disabled={needs}>保存安排</button></div>
    </form>
  </LifeDialog>
}

const dragType='application/x-voidia-life'
function start(e:DragEvent,r:Occurrence){
  if(r.done||r.local){e.preventDefault();return}
  e.dataTransfer.setData(dragType,JSON.stringify([r.id,r.source,r.rev,r.day]))
  e.dataTransfer.effectAllowed='move'
}
function move(v:LifeModel,r:Occurrence,day:string,minute=r.minute){
  if(day===r.day&&minute===r.minute)return
  const draft={...asDraft(r),day,minute}
  if(conflicts(rowsFor(v,day),draft,r).length||minute!==null&&minute+r.duration>1440){
    v.show({kind:'plan',original:r,draft});return
  }
  if(v.save(b=>changeOne(b,r,{day,minute})))v.pick(day)
}
function drop(v:LifeModel,day:string,time?:number){
  return {onDragOver:(e:DragEvent)=>{
    if(e.dataTransfer.types.includes(dragType)){e.preventDefault();e.dataTransfer.dropEffect='move';e.currentTarget.setAttribute('data-over','true')}
  },onDragLeave:(e:DragEvent)=>e.currentTarget.removeAttribute('data-over'),onDrop:(e:DragEvent)=>{
    e.currentTarget.removeAttribute('data-over')
    if(!e.dataTransfer.types.includes(dragType))return
    e.preventDefault()
    try{
      const [id,source,rev,date]=JSON.parse(e.dataTransfer.getData(dragType))
      if(!validDay(date))return
      const row=onDay(v.book,date).find(r=>r.id===id&&r.rev===rev&&r.source===source)
      if(row&&!row.done)move(v,row,day,time)
    }catch{ /* unrelated drag */ }
  }}
}
export function PlanList({v,rows,overdue=false}:{v:LifeModel;rows:Occurrence[];overdue?:boolean}){
  return <div className="lf-tasks">{rows.map(r=><div key={r.id+r.source} className="lf-task" data-done={r.done} data-lf-task={r.id}
    draggable={!r.done&&!r.local} onDragStart={e=>start(e,r)}>
    {!r.local?<button className="lf-tick" aria-pressed={r.done} aria-label={r.done?'撤销完成':'标记完成'}
      onClick={()=>v.save(b=>changeOne(b,r,{done:!r.done}))}>{r.done&&<Icon name="check" size={13}/>}</button>:<Icon name="clock" size={17}/>}
    <button className="lf-subject" title={r.local?'在陪伴面板中查看':r.title} onClick={()=>r.local?v.m.reveal():v.show({kind:'plan',original:r,draft:asDraft(r)})}>
      <time>{overdue?r.day.slice(5):clock(r.minute)}</time><span>{r.title}
        {r.local?<small>随手记提醒</small>:<small>{[r.kind==='todo'?'待办':'',r.minute===null?'':r.duration+' 分钟',r.repeat==='none'?'':repeats[r.repeat],r.remind?'提醒':'',r.wish?'心愿':''].filter(Boolean).join(' · ')}</small>}</span>
    </button>
    {!r.done&&!r.local&&<button className="link lf-next" aria-label={overdue?'顺延到今天':'顺延一天'}
      onClick={()=>move(v,r,overdue?v.today:shift(r.day,1))}>{overdue?'移到今天':'顺延'}</button>}
  </div>)}</div>
}

const modes={day:'日',week:'周',month:'月'}
export function Calendar({v}:{v:LifeModel}){
  const [mode,set]=useState<keyof typeof modes>('week')
  const {day,pick}=v
  const startDay=mode==='month'?monday(day.slice(0,8)+'01'):monday(day)
  const days=daysFrom(startDay,mode==='month'?42:7)
  const all=[...range(v.book,startDay,days.length),...v.local]
  const daily=(day:string)=>sorted(all.filter(r=>r.day===day))
  const change=(n:number)=>pick(mode==='month'?monthShift(day,n):shift(day,n*(mode==='week'?7:1)))
  const conflict=(r:Occurrence)=>!r.done&&conflicts(daily(r.day),r,r).length>0
  const rows=daily(day)
  const heading=mode==='day'?readable(day):mode==='week'?days[0].slice(5)+' 至 '+days[6].slice(5):day.slice(0,4)+' 年 '+Number(day.slice(5,7))+' 月'
  return <div className="lf-col lf-calendar">
    <div className="lf-row lf-wrap">
      <div className="segments">{(Object.keys(modes) as (keyof typeof modes)[]).map(t=>
        <button key={t} data-period={t} aria-pressed={mode===t} onClick={()=>set(t)}>{modes[t]}</button>)}</div>
      <div className="spacer"/><button className="btn" onClick={()=>pick(v.today)}>今天</button>
      <button className="btn primary" data-lf-new-plan onClick={()=>v.newPlan(day)}><Icon name="plus" size={15}/>新建安排</button>
    </div>
    <section className="lf-card">
      <div className="lf-row lf-heading lf-wrap"><button className="icon-btn" aria-label="上一段日期" onClick={()=>change(-1)}><Icon name="left"/></button>
        <h3>{heading}</h3><button className="icon-btn" aria-label="下一段日期" onClick={()=>change(1)}><Icon name="right"/></button>
        <div className="spacer"/><input type="date" aria-label="定位日期" value={day} onChange={e=>{if(validDay(e.target.value))pick(e.target.value)}}/></div>
      {mode!=='day'?<div className="lf-grid" data-mode={mode}>
        {'一二三四五六日'.split('').map(w=><small key={w}>周{w}</small>)}
        {days.map(date=>{
          const list=daily(date),limit=mode==='month'?1:5
          if(list.length>limit)list.sort((a,b)=>Number(a.done)-Number(b.done))
          return <div {...drop(v,date)} key={date} className="lf-cell" data-lf-day={date} data-muted={date.slice(0,7)!==day.slice(0,7)&&mode==='month'}
            data-picked={date===day} data-today={date===v.today} onClick={()=>pick(date)}>
            <button aria-label={date} aria-pressed={date===day} className="lf-date">{Number(date.slice(-2))}</button>
            {list.slice(0,limit).map(r=><button key={r.id+r.source} className="lf-chip" title={clock(r.minute)+' '+r.title} data-done={r.done}
              data-conflict={conflict(r)} draggable={!r.done&&!r.local} onDragStart={e=>start(e,r)}
              onClick={()=>pick(date)}>{mode==='week'&&r.minute!==null&&<time>{clock(r.minute)}</time>}<span className="truncate">{r.title}</span></button>)}
            {list.length>limit&&<small>+{list.length-limit}</small>}
          </div>
        })}
      </div>:<div className="lf-hours">{Array.from({length:24},(_,hour)=>{
        const t=hour*60
        const count=rows.filter(r=>!r.done&&r.minute!==null&&r.minute<t+60&&r.minute+r.duration>t).length
        return <button key={t} data-lf-hour={t} data-busy={!!count} {...drop(v,day,t)} title={count?'这个时段已有安排':'点击添加或拖动到此处'}
          onClick={()=>v.newPlan(day,t)}>{clock(t)}{count?' •':''}</button>
      })}</div>}
      <small className="lf-help">{mode==='day'?'拖动下方事项到整点方格，或点方格新增日程。':'点击日期查看，拖动事项到其他日期可单独调整本次安排。'}</small>
    </section>
    <section className="lf-card">
      <div className="lf-row lf-heading"><h3>{readable(day)}</h3><small>{rows.length} 项</small><div className="spacer"/>
        <button className="link" onClick={()=>v.newPlan(day)}>＋ 添加</button></div>
      {rows.some(conflict)&&<div className="lf-alert">有时间重叠 · {rows.filter(conflict).map(r=>r.title).join('、')}</div>}
      {rows.length?<PlanList rows={rows} v={v}/>:<button className="lf-placeholder" onClick={()=>v.newPlan(day)}>这天还没有安排</button>}
    </section>
  </div>
}
