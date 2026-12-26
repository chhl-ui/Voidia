import type {Cue} from './companion.ts'

// Persist local calendar dates and wall-clock minutes, not UTC intervals.
// An exception keeps the original date as its identity even after a move.
export const repeats={none:'不重复',daily:'每天',workdays:'工作日',weekends:'周末',weekly:'每周',monthly:'每月',yearly:'每年'}
export const categories={buy:'想买',visit:'想去',watch:'书影音与游戏',skill:'想学',promise:'答应的事',idea:'小项目',other:'其他'}
export const periods={
  any:['不限时段',480,1350],morning:['上午',480,720],afternoon:['下午',780,1020],
  dusk:['傍晚',1020,1140],evening:['晚上',1140,1350],
} as const
export type Period=keyof typeof periods
export type Repeat=keyof typeof repeats
export type Category=keyof typeof categories
export type Item={day:string;minute:number|null;duration:number;kind:'todo'|'event';title:string;remind:boolean}
export type Draft=Item & {repeat:Repeat;until?:string}
type Exception={source:string;item:(Item & {done:boolean})|null}
export type Plan=Draft & {id:string;rev:number;exceptions:Exception[];wish?:string}
export type Occurrence=Draft & {id:string;rev:number;source:string;done:boolean;wish?:string;local?:boolean}
export type WishInput={category:Category;period?:Period;title:string;note:string;duration:number;star:boolean}
export type Wish=WishInput & {id:string;rev:number;done:boolean}
export type Life={plans:Plan[];wishes:Wish[]}
export const lifeKey=(scope:string,view:string)=>scope && ['prts','priestess'].includes(view)?JSON.stringify(['voidia.life.v1',scope,view]):null
const pad=(v:number)=>String(v).padStart(2,'0')
export const dayKey=(d:Date)=>[String(d.getFullYear()).padStart(4,'0'),pad(d.getMonth()+1),pad(d.getDate())].join('-')
export const dateOf=(day:string)=>new Date(day+'T12:00:00')
export const validDay=(day:string)=>typeof day==='string' && /^[1-9]\d{3}-\d\d-\d\d$/.test(day)&&dayKey(dateOf(day))===day
export const clock=(minute:number)=>minute===null?'不限时':pad(Math.floor(minute/60))+':'+pad(minute%60)
export const atTime=(s:Item)=>+new Date(s.day+'T'+clock(s.minute??0)+':00')
export const minuteOf=(d:Date)=>d.getHours()*60+d.getMinutes()
export function shift(day:string,days:number){
  const date=dateOf(day)
  date.setDate(date.getDate()+days)
  return dayKey(date)
}
export function monthShift(day:string,months:number){
  const date=dateOf(day),n=date.getDate()
  date.setMonth(date.getMonth()+months+1,0)
  date.setDate(Math.min(n,date.getDate()))
  return dayKey(date)
}
export const weekIndex=(day:string)=>(dateOf(day).getDay()+6)%7
export const monday=(day:string)=>shift(day,-weekIndex(day))
export const daysFrom=(day:string,count:number)=>Array.from({length:count},(_,i)=>shift(day,i))
export const weekend=(day:string)=>weekIndex(day)>=5?day:shift(monday(day),5)
export const readable=(day:string)=>dateOf(day).toLocaleDateString('zh-CN',{month:'long',day:'numeric',weekday:'short'})
export function matches(s:Draft,day:string){
  if(day<s.day||s.until&&day>s.until)return false
  switch(s.repeat){
    case 'none':return day===s.day
    case 'daily':return true
    case 'weekly':return weekIndex(day)===weekIndex(s.day)
    case 'workdays':return weekIndex(day)<5
    case 'weekends':return weekIndex(day)>=5
    case 'monthly':return day.slice(-2)===s.day.slice(-2)
    case 'yearly':return day.slice(-5)===s.day.slice(-5)
  }
}
const text=(v:unknown,n:number):v is string=>typeof v==='string'&&v.length<=n
const named=(s:string)=>text(s,180)&&!!s.trim()
const duration=(n:number)=>Number.isInteger(n)&&n>=1&&n<=1440
const validItem=(v:Item)=>v&&named(v.title)&&validDay(v.day)&&duration(v.duration)&&typeof v.remind==='boolean'&&
  (v.kind==='todo'||v.kind==='event')&&(v.minute===null?v.kind==='todo'&&!v.remind:
    Number.isInteger(v.minute)&&v.minute>=0&&v.minute+v.duration<=1440 && minuteOf(new Date(atTime(v)))===v.minute)
export function validateDraft(s:Draft){
  if(!validItem(s)||!Object.hasOwn(repeats,s.repeat))throw Error('请核对标题、日期与时间，结束时间不能晚于当天 24 点')
  if(s.until!==undefined && (!validDay(s.until)||s.until<s.day||s.repeat==='none'))throw Error('请核对重复的结束日期')
  if(!matches(s,s.day))throw Error('开始日期与重复规则不符，请更改日期')
}
function validate(life:Life){
  const ids=new Set<string>()
  const fresh=(r:{id:string;rev:number})=>{
    if(!r||!named(r.id)||ids.has(r.id)||!Number.isSafeInteger(r.rev)||r.rev<=0)throw Error('生活记录编号无效')
    ids.add(r.id)
  }
  const linked=new Set<string>()
  for(const w of life.wishes){
    fresh(w)
    if(w.period!==undefined&&!Object.hasOwn(periods,w.period)||!named(w.title)||!text(w.note,3000)||!Object.hasOwn(categories,w.category)||!duration(w.duration)||
      typeof w.star!=='boolean'||typeof w.done!=='boolean')throw Error('请核对心愿、分类和预计用时')
  }
  const wishes=new Set(ids)
  for(const p of life.plans){
    fresh(p);validateDraft(p)
    if(p.wish!==undefined){
      if(!wishes.has(p.wish)||linked.has(p.wish)||p.repeat!=='none')throw Error('心愿关联已变化')
      linked.add(p.wish)
    }
    const seen=new Set<string>()
    for(const x of p.exceptions){
      if(!validDay(x.source)||seen.has(x.source)||!matches(p,x.source)||
        x.item!==null&&(!validItem(x.item)||typeof x.item.done!=='boolean'))throw Error('日程变更记录无效')
      seen.add(x.source)
    }
  }
  return life
}
export function readLife(raw:string|null):Life{
  if(raw===null)return {plans:[],wishes:[]}
  try{
    const v=JSON.parse(raw)
    if(Array.isArray(v?.plans)&&Array.isArray(v.wishes)&&v.plans.every(p=>Array.isArray(p?.exceptions)))return validate(v)
  }catch{ /* fail closed on unreadable storage */ }
  throw Error('无法读取生活记录，已保留原数据')
}
export function writeLife(store:Pick<Storage,'getItem'|'setItem'>,key:string,edit:(p:Life)=>Life){
  if(!key)throw Error('生活空间尚未就绪')
  const data=validate(edit(readLife(store.getItem(key))))
  store.setItem(key,JSON.stringify(data))
  return data
}
function item(d:Item):Item{
  const {day,minute,duration,kind,title,remind}=d
  return {day,minute,duration,kind,title:title.trim(),remind}
}
export function addPlan(b:Life,d:Draft,wish?:string):Life{
  validateDraft(d)
  const p:Plan={...item(d),repeat:d.repeat,id:crypto.randomUUID(),rev:1,exceptions:[],
    ...(d.until?{until:d.until}:{}),...(wish?{wish}:{})}
  return {...b,plans:[...b.plans,p]}
}
function occurrence(p:Plan,source:string,v?:Exception['item']):Occurrence{
  return {...item(v??p),day:v?.day??source,id:p.id,rev:p.rev,source,done:v?.done??false,repeat:p.repeat,until:p.until,wish:p.wish}
}
const compare=(a:Occurrence,b:Occurrence)=>a.day.localeCompare(b.day)||(a.minute??1440)-(b.minute??1440)||a.title.localeCompare(b.title)
export function range(b:Life,start:string,count:number){
  const days=daysFrom(start,count),set=new Set(days),rows:Occurrence[]=[]
  for(const p of b.plans){
    const changed=new Set(p.exceptions.map(x=>x.source))
    for(const x of p.exceptions)if(x.item&&set.has(x.item.day))rows.push(occurrence(p,x.source,x.item))
    for(const day of days)if(matches(p,day)&&!changed.has(day))rows.push(occurrence(p,day))
  }
  return rows.sort(compare)
}
export const onDay=(b:Life,day:string)=>range(b,day,1)
export const same=(a:Occurrence,b:Occurrence)=>!!a&&!!b&&a.id===b.id&&a.source===b.source&&!!a.local===!!b.local
function current(b:Life,row:Occurrence){
  const p=b.plans.find(p=>p.id===row.id)
  if(!p||p.rev!==row.rev||row.local||!matches(p,row.source)||p.exceptions.some(x=>x.source===row.source&&!x.item))
    throw Error('日程已修改，请重新打开')
  return p
}
export function changeOne(b:Life,row:Occurrence,patch:Partial<Item & {done:boolean}>|null):Life{
  const p=current(b,row)
  if(p.repeat==='none'&&!patch)return replaceFuture(b,row,null)
  const next=patch?{...item({...row,...patch}),done:patch.done??row.done}:null
  if(next&&!validItem(next))throw Error('请核对时间，日程须在当天结束')
  const exceptions=[...p.exceptions.filter(x=>x.source!==row.source),{source:row.source,item:next}]
  const plans=b.plans.map(v=>v===p?{...p,exceptions,rev:p.rev+1}:v)
  const wishes=p.wish&&next&&next.done!==row.done?b.wishes.map(w=>w.id===p.wish?{...w,done:next.done,rev:w.rev+1}:w):b.wishes
  return {plans,wishes}
}
export function replaceFuture(b:Life,row:Occurrence,d:Draft|null):Life{
  const p=current(b,row),until=shift(row.source,-1)
  const plans=b.plans.flatMap(v=>v!==p?[v]:row.source===p.day?[]:[{...p,until,rev:p.rev+1,exceptions:p.exceptions.filter(x=>x.source<row.source)}])
  if(!d)return {...b,plans}
  if(p.wish&&d.repeat!=='none')throw Error('已关联心愿的安排只保留一次')
  return addPlan({...b,plans},d,p.wish)
}
export function conflicts(rows:Occurrence[],proposed:Item,skip?:Occurrence){
  if(proposed.minute===null)return []
  return rows.filter(v=>v.day===proposed.day&&!same(v,skip)&&!v.done&&v.minute!==null&&
    v.minute<proposed.minute+proposed.duration&&v.minute+v.duration>proposed.minute)
}
export function freeMinute(rows:Occurrence[],length:number,from:number,end=1350):number|null{
  let t=Math.max(480,Math.ceil(from/5)*5)
  for(const r of [...rows].sort(compare)){
    if(r.done||r.minute===null||r.minute+r.duration<=t)continue
    if(t+length<=r.minute)break
    t=r.minute+r.duration
  }
  return t+length<=end?t:null
}

// Jump by calendar field rather than replaying all intervening days.
// Include moved instances independently of their original recurrence.
function neighboring(p:Plan,day:string,dir:1|-1){
  const list:Occurrence[]=[]
  const changed=new Set<string>()
  for(const x of p.exceptions){
    changed.add(x.source)
    if(x.item)list.push(occurrence(p,x.source,x.item))
  }
  if(p.repeat==='none'){
    if(!changed.has(p.day))list.push(occurrence(p,p.day))
    return list
  }
  let cursor=dir>0&&day<p.day?p.day:dir<0&&p.until&&day>p.until?p.until:day
  // A shifted cursor may clamp to Feb 28, so compare year/month buckets
  // here. The candidate itself is still checked against the exact bounds.
  const width=p.repeat==='yearly'?4:p.repeat==='monthly'?7:10
  for(let n=0;n<(changed.size+3)*10&&validDay(cursor);n++){
    if(cursor.slice(0,width)<p.day.slice(0,width)||p.until&&cursor.slice(0,width)>p.until.slice(0,width))break
    const candidate=p.repeat==='yearly'?cursor.slice(0,4)+p.day.slice(4):p.repeat==='monthly'?cursor.slice(0,7)+p.day.slice(7):cursor
    if(validDay(candidate)&&matches(p,candidate)&&!changed.has(candidate)&&(dir>0?candidate>=day:candidate<=day)){
      list.push(occurrence(p,candidate))
      break
    }
    cursor=p.repeat==='yearly'?monthShift(cursor,12*dir):p.repeat==='monthly'?monthShift(cursor,dir):shift(cursor,dir)
  }
  return list
}
export function backlog(b:Life,day:string){
  const last=shift(day,-1)
  return b.plans.flatMap(p=>neighboring(p,last,-1).filter(r=>r.day<day && r.kind==='todo' && !r.done)
    .sort(compare).slice(-1)).sort(compare)
}
export function lifeCues(b:Life,now:number):Cue[]{
  const today=dayKey(new Date(now))
  const result:Cue[]=[]
  for(const p of b.plans){
    if(!p.remind&&!p.exceptions.some(e=>e.item?.remind))continue
    // Keep the latest missed date after sleep. Multiple instances moved
    // into today still have independent deadlines and completion states.
    const near=neighboring(p,today,-1)
    const dates=near.filter(v=>v.day===today).sort(compare)
    const active=(v:Occurrence)=>!v.done&&v.remind&&v.minute!==null
    if(!dates.some(v=>v.done||atTime(v)<=now)){
      const before=dates.length?neighboring(p,shift(today,-1),-1):near
      const latest=before.filter(r=>r.day<today).sort(compare).at(-1)
      if(latest)dates.unshift(latest)
    }
    if(!dates.some(v=>active(v)&&atTime(v)>now)){
      const next=neighboring(p,shift(today,1),1).filter(v=>v.day>today&&active(v)).sort(compare)[0]
      if(next)dates.push(next)
    }
    for(const v of dates){
      if(!v||v.done||!v.remind||v.minute===null)continue
      const at=atTime(v)
      result.push({key:JSON.stringify(['life',p.id,v.source,at]),id:p.id,lifeDay:v.day,at,
        label:v.kind==='todo'?'生活待办':'生活日程',title:v.title,target:'life',detail:readable(v.day)+' · '+repeats[v.repeat]})
    }
  }
  return result
}
export function saveWish(b:Life,d:WishInput & Partial<Wish>):Life{
  const old=d.id?b.wishes.find(w=>w.id===d.id):undefined
  if(d.id&&(!old||d.rev!==old.rev))throw Error('心愿已变更，请重新打开')
  const wish:Wish={...d,title:d.title.trim(),note:d.note.trim(),id:old?.id??crypto.randomUUID(),rev:(old?.rev??0)+1,done:d.done??false}
  const wishes=old?b.wishes.map(w=>w===old?wish:w):[wish,...b.wishes]
  const link=old&&old.done!==wish.done&&b.plans.find(p=>p.wish===old.id)
  const next={...b,wishes}
  if(link){
    const row=neighboring(link,link.day,1)[0]
    if(row)return validate({...next,plans:changeOne(b,row,{done:wish.done}).plans})
  }
  return validate(next)
}
export function deleteWish(b:Life,wish:Wish):Life{
  if(!b.wishes.some(w=>w.id===wish.id&&w.rev===wish.rev))throw Error('心愿已变更')
  return {...b,wishes:b.wishes.filter(w=>w.id!==wish.id),plans:b.plans.map(p=>{
    if(p.wish!==wish.id)return p
    const {wish:removed,...rest}=p
    return {...rest,rev:p.rev+1}
  })}
}
export function bookWish(b:Life,w:Wish,d:Draft){
  if(!b.wishes.some(v=>v.id===w.id&&w.rev===v.rev&&!v.done)||b.plans.some(p=>p.wish===w.id)||d.repeat!=='none')
    throw Error('心愿已变更或已有安排')
  return addPlan(b,d,w.id)
}
export function suggestions(b:Life,day:string,from:number,other:Occurrence[]=[]){
  const booked=new Set(b.plans.map(p=>p.wish)),rows=[...onDay(b,day),...other.filter(r=>r.day===day)]
  return b.wishes.filter(w=>!w.done&&!booked.has(w.id)).sort((a,b)=>Number(b.star)-Number(a.star))
    .flatMap(w=>{
      const [,start,end]=periods[w.period??'any']
      const minute=freeMinute(rows,w.duration,Math.max(start,from),end)
      return minute===null?[]:[{wish:w,minute,day}]
    })
}
