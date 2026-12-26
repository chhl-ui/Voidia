import {useState} from 'react'
import {categories,clock,deleteWish,readable,saveWish,periods,shift,suggestions,type Period,type Category,type Wish,type WishInput} from '../lib/life'
import type {LifeModel} from './LifePage'
import {Icon} from './Icon'
import {LifeDialog,Remove} from './LifeParts'

const names={active:'惦记中',booked:'已安排',done:'已实现'}
const timeText=(n:number)=>n%60===0?n/60+' 小时':n+' 分钟'
const byStar=(a:Wish,b:Wish)=>Number(b.star)-Number(a.star)
export function Suggestion({v}:{v:LifeModel}){
  const [index,next]=useState(0)
  const active=v.book.wishes.filter(w=>!w.done).sort(byStar)
  const dates=[...new Set([v.today,v.weekend,shift(v.weekend,1),shift(v.today,1)])]
  const seen=new Set<string>()
  const slots=dates.flatMap(day=>suggestions(v.book,day,day===v.today?v.now+10:540,v.local)).filter(s=>{
    if(seen.has(s.wish.id))return false
    seen.add(s.wish.id)
    return true
  })
  const choice=slots.sort((a,b)=>byStar(a.wish,b.wish))[index%slots.length]
  return <section className="lf-card lf-suggestion">
    <div className="lf-row lf-heading"><h3><Icon name="life"/>最近惦记</h3><small>{active.length}</small><div className="spacer"/>
      <button className="link" onClick={()=>v.go('wishes')}>全部 <Icon name="right" size={14}/></button></div>
    {choice?<div className="lf-gap">
      <small>有段空闲 · {choice.day===v.today?'今天':readable(choice.day)} {clock(choice.minute)}</small>
      <h3>{choice.wish.title}</h3>
      <div className="lf-row"><button className="link" data-lf-suggest onClick={()=>v.schedule(choice.wish,choice.day,choice.minute)}>
        安排 {timeText(choice.wish.duration)} <Icon name="arrow" size={14}/></button><div className="spacer"/>
        {slots.length>1&&<button className="link" onClick={()=>next(index+1)}>换一个</button>}</div>
    </div>:<p className="lf-muted">{active.length?'最近没有匹配的空档。':'想看的电影、要去的地方，都可以先记下来。'}</p>}
    {active.filter(w=>w!==choice?.wish).slice(0,3).map(w=><button className="lf-wish-mini" key={w.id} onClick={()=>v.show({kind:'wish',wish:w})}>
      <small>{categories[w.category]}</small><span className="truncate">{w.title}</span></button>)}
    <button className="link lf-new-wish" onClick={()=>v.show({kind:'wish'})}>＋ 记个心愿</button>
  </section>
}
export function WishEditor({v,wish,close,done}:{v:LifeModel;wish?:Wish;close:()=>void;done:(s:string)=>void}){
  const [d,set]=useState<WishInput>(wish??{title:'',category:'visit',note:'',duration:60,star:false})
  const [dirty,mark]=useState(false),[error,warn]=useState('')
  const change=(delta:Partial<WishInput>)=>{set({...d,...delta});mark(true)}
  const commit=(remove=false)=>{
    try{
      v.m.planner.edit(b=>remove?deleteWish(b,wish):saveWish(b,{...wish,...d}))
      done(remove?'已移除心愿':'已保存心愿')
    }catch(e){warn(e.message)}
  }
  return <LifeDialog title={wish?'编辑心愿':'记个心愿'} close={close} dirty={dirty}>
    <form className="lf-form" onSubmit={e=>{e.preventDefault();commit()}}>
      <label>想做的事<input data-initial data-wish-title value={d.title} maxLength={180} required placeholder="例如，去河边拍一次日落" onChange={e=>change({title:e.target.value})}/></label>
      <div className="lf-fields">
        <label>分类<select data-wish-category value={d.category} onChange={e=>change({category:e.target.value as Category})}>
          {Object.entries(categories).map(([k,text])=><option key={k} value={k}>{text}</option>)}</select></label>
        <label>预计用时（分钟）<input data-wish-duration type="number" min={1} max={1440} required value={d.duration||''} onChange={e=>change({duration:Number(e.target.value)})}/></label>
      </div>
      <label>偏好时段<select data-wish-period value={d.period??'any'} onChange={e=>change({period:e.target.value as Period})}>
        {Object.entries(periods).map(([id,[label,from,end]])=><option key={id} value={id}>{label}　{clock(from)} – {clock(end)}</option>)}</select></label>
      <label>备注<textarea data-wish-note rows={3} value={d.note} maxLength={3000} placeholder="书名、地点、约定或一点灵感" onChange={e=>change({note:e.target.value})}/></label>
      <label className="lf-check"><input data-wish-star type="checkbox" checked={d.star} onChange={e=>change({star:e.target.checked})}/>优先推荐</label>
      <small>根据时段和用时从今天、明天和周末寻找空档。只有确认后才会加入日历。</small>
      {error&&<p className="lf-alert" role="alert">{error}</p>}
      <div className="lf-row lf-actions">{wish&&<Remove text="移除心愿，保留已有日程？" action={()=>commit(true)}/>}
        <div className="spacer"/><button className="btn primary" data-life-save>保存心愿</button></div>
    </form>
  </LifeDialog>
}
export function Wishes({v}:{v:LifeModel}){
  const [term,filter]=useState(''),[category,choose]=useState(''),[tab,set]=useState<keyof typeof names>('active')
  const arranged=new Map(v.book.plans.filter(p=>p.wish).map(p=>[p.wish,p.exceptions[0]?.item??p]))
  const group=(w:Wish)=>w.done?'done':arranged.has(w.id)?'booked':'active'
  const list=v.book.wishes.filter(w=>group(w)===tab&&(!category||category===w.category)&&
    [w.title,w.note,categories[w.category]].join(' ').toLowerCase().includes(term.trim().toLowerCase())).sort(byStar)
  return <div className="lf-col">
    <div className="lf-row lf-wrap">
      <div className="segments">{(Object.keys(names) as (keyof typeof names)[]).map(k=><button key={k} data-wish-tab={k}
        aria-pressed={tab===k} onClick={()=>set(k)}>{names[k]} {v.book.wishes.filter(w=>group(w)===k).length}</button>)}</div>
      <div className="spacer"/><button className="btn primary" data-lf-new-wish onClick={()=>v.show({kind:'wish'})}><Icon name="plus" size={15}/>记个心愿</button>
    </div>
    <div className="lf-row lf-filters"><input type="search" placeholder="搜索心愿、备注" aria-label="查找心愿" value={term} onChange={e=>filter(e.target.value)}/>
      <select aria-label="筛选心愿分类" value={category} onChange={e=>choose(e.target.value)}><option value="">所有分类</option>
        {Object.entries(categories).map(([k,name])=><option key={k} value={k}>{name}</option>)}</select></div>
    {list.length?<div className="lf-wishes">{list.map(w=>{
      const plan=arranged.get(w.id)
      return <article className="lf-card lf-wish" data-wish={w.id} data-category={w.category} key={w.id}>
        <div className="lf-row"><span className="lf-pill">{categories[w.category]}</span><small>{timeText(w.duration)}{w.period&&w.period!=='any'?' · '+periods[w.period][0]:''}</small>
          <div className="spacer"/><button className="icon-btn lf-star" aria-label="优先推荐" aria-pressed={w.star} onClick={()=>v.save(b=>saveWish(b,{...w,star:!w.star}))}><Icon name="star"/></button></div>
        <button className="lf-wish-body" onClick={()=>v.show({kind:'wish',wish:w})}><h3>{w.title}</h3>{w.note&&<p>{w.note}</p>}</button>
        <div className="lf-row lf-wrap"><button className="link" data-wish-done onClick={()=>v.save(b=>saveWish(b,{...w,done:!w.done}))}>
          <Icon name={w.done?'undo':'check'} size={14}/>{w.done?'恢复':'已实现'}</button><div className="spacer"/>
          {plan?<button className="link" data-wish-date onClick={()=>v.go('calendar',plan.day)}>{readable(plan.day)} {clock(plan.minute)} ↗</button>:
            !w.done&&<button className="btn" data-wish-plan onClick={()=>v.schedule(w)}>安排时间</button>}
        </div>
      </article>
    })}</div>:<div className="lf-card lf-empty"><Icon name="life" size={30}/><h3>{term||category?'没有匹配的心愿':tab==='active'?'把想做的事先留在这里':'这里还没有心愿'}</h3>
      <p>{tab==='active'?'想买、想去、想读、想学，或答应过别人的事。':'为心愿安排时间或标记已实现后，可以在这里找回。'}</p></div>}
  </div>
}
