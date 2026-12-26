import { workFeed, type Handoff, type WorkRow } from './workFeed.ts'
import type { Finding } from './research.ts'

export type Persona='prts'|'priestess'
export const identity=(view:Persona)=>view==='priestess'?'普瑞赛斯':'Voidia'
type Reminder={id:string;title:string;at:number;project:string}
export type Agenda={local:Reminder[];seen:string[];hidden:string[];later:{key:string;at:number}[];muted:boolean}
export type Cue={
  key:string;id:string;title:string;detail:string;label:string;project?:string;at?:number
  lifeDay?:string;target:WorkRow['target']|'life'|'findings'|'next'|'local'|'atlas'
}
export type Facts={life?:Cue[];handoff?:Handoff;project?:string;next?:string;findings?:Finding[];reviews?:{project:string;id:string;revision:number;step:number}[]}
export const agendaKey=(scope:string,persona:Persona)=>scope?JSON.stringify(['voidia.agenda.v1',scope,persona]):null
const time=(v:number)=>Number.isSafeInteger(v) && v>0 && v<=8640000000000000
const str=(v:unknown)=>typeof v==='string' && v.length<=8192

export function readAgenda(raw:string|null):Agenda {
  if(raw===null)return {local:[],hidden:[],seen:[],later:[],muted:false}
  let a:Agenda
  try {a=JSON.parse(raw)} catch { /* keep original data */ }
  if(!a || typeof a.muted!=='boolean' || !Array.isArray(a.local) || !Array.isArray(a.later)
    || !a.local.every(v=>v && str(v.id) && v.id && str(v.title) && v.title.trim() && time(v.at) && str(v.project))
    || !a.later.every(v=>v && str(v.key) && time(v.at))
    || ![a.seen,a.hidden].every(ids=>Array.isArray(ids) && ids.every(str)))throw Error('本机提醒记录不可用，已保留原记录')
  return a
}
export function saveAgenda(store:Pick<Storage,'getItem'|'setItem'>,key:string,edit:(a:Agenda)=>Agenda){
  if(!key)throw Error('工作区尚未就绪')
  const raw=JSON.stringify(edit(readAgenda(store.getItem(key))))
  const next=readAgenda(raw)
  store.setItem(key,raw)
  return next
}
export function plan(a:Agenda,title:string,at:number,project:string,now=Date.now()):Agenda{
  if(!title.trim() || title.length>500)throw Error('提醒内容限 1 至 500 字')
  if(!time(at) || at<=now)throw Error('请设置未来的提醒时间')
  if(a.local.length>=200)throw Error('请先清理已完成的本机提醒')
  return {...a,local:[...a.local,{id:crypto.randomUUID(),title:title.trim(),at,project}]}
}
export function mergeChecks(findings:Finding[],session:string,branch:string,answers?:ReadonlySet<number>){
  return findings.filter(f=>(f.status!=='verified' || f.sources.some(s=>s.counter)) &&
    f.sources.some(s=>s.kind==='turn' && s.session===session && s.branch===branch && (!answers || answers.has(s.answerSeq))))
}
function rank(r:Cue,persona:Persona) {
  const order=persona==='priestess'?['proactive','atlas','findings','kb','task','explore','next']:['task','explore','next','atlas','findings','kb','proactive']
  return order.indexOf(r.target)
}
export function collect(persona:Persona,facts:Facts,a:Agenda,now:number){
  const {handoff,project,next,findings=[]}=facts
  const list:Cue[]=a.local.map(r=>({...r,target:'local',detail:r.project || '本机',key:'local:'+r.id,label:'定时提醒'}))
  for(const v of facts.life??[])list.push({...v})
  for(const r of facts.reviews??[])list.push({key:JSON.stringify(['atlas',r.project,r.id,r.step,r.revision]),id:r.id,
    target:'atlas',project:r.project,label:'跨项目复核',title:r.revision?'引用的上游结论已修订':'引用的上游结论已移除',
    detail:r.project+' · '+(r.revision?'新版本 v'+r.revision:'保留引用时的版本')})
  // Explicit whitelist. A locked note's body never crosses this boundary.
  for(const r of workFeed(handoff,now)){
    if((!r.attention && r.target!=='intents') || (r.target==='intents' && !time(r.at))) continue
    const at=r.target==='intents'?r.at:undefined
    list.push({key:JSON.stringify([r.target,r.id,r.at,r.target==='kb'?r.title:'']),id:r.id,target:r.target,
      title:r.title,at,label:at?'核心意图':r.status,detail:({task:'任务账本',explore:'探索与后台',kb:'活知识库',proactive:'普瑞赛斯边注',intents:'意图与提醒'})[r.target]})
  }
  if(next?.trim())list.push({key:JSON.stringify(['next',project,next]),id:'next',title:next,detail:project||'工作台',label:'下一步',target:'next',project})
  for(const f of findings){
    const counter=f.sources.filter(s=>s.counter).length
    if(f.status==='rejected' || (f.status==='verified' && !counter))continue
    list.push({key:JSON.stringify(['finding',project,f.id,f.revision]),id:f.id,title:f.text,
      detail:[counter?counter+' 条反证':'',f.next||project].filter(Boolean).join(' · '),
      label:counter?'含反证':'待验证',target:'findings',project})
  }
  const upcoming:Cue[]=[],current:Cue[]=[]
  const seen=new Set(a.hidden),later=new Map(a.later.map(r=>[r.key,r.at]))
  for(const row of list){
    if(seen.has(row.key))continue
    seen.add(row.key)
    if(later.has(row.key))row.at=later.get(row.key)
    if(row.at>now)upcoming.push(row)
    else current.push(row)
  }
  current.sort((x,y)=>Number(!x.at)-Number(!y.at) || (x.at||0)-(y.at||0) || rank(x,persona)-rank(y,persona))
  upcoming.sort((x,y)=>x.at-y.at)
  return {current,upcoming}
}
const tag=(r:Cue)=>JSON.stringify([r.key,r.at])
// A reminder can be completed, rescheduled or renamed during its toast.
export function liveFlash(flashed:Cue[],current:Cue[]){
  const shown=new Set(flashed.map(tag))
  return current.filter(row=>shown.has(tag(row)))
}
type Gates={focus?:boolean;blocked?:boolean;confirmedAt?:number;budget?:{focusSilent?:boolean;dayCount?:number;dailyCap?:number;nextAllowedAtMs?:number}}
export function needsConfirmation(row:Cue,confirmedAt:number){
  return row.at>confirmedAt && !['local','life','next','findings','atlas'].includes(row.target)
}
export function dueAlerts(rows:Cue[],a:Agenda,gates:Gates,now:number){
  const b=gates.budget
  if(a.muted || gates.focus || gates.blocked || b?.focusSilent)return []
  return rows.filter(r=>r.at && r.at<=now && !needsConfirmation(r,gates.confirmedAt) && !a.seen.includes(tag(r)) &&
    (r.target==='local' || r.target==='life' || a.later.some(l=>l.key===r.key) ||
      !(b?.nextAllowedAtMs===null || b?.nextAllowedAtMs>now || b?.dayCount>=b?.dailyCap)))
}
export function stampDue(a:Agenda,rows:Cue[]){
  return {...a,seen:[...new Set([...rows.map(tag),...a.seen])].slice(0,600)}
}
export function changeCue(a:Agenda,r:Cue,op:'later'|'dismiss'|'now',now=Date.now()):Agenda {
  const later=a.later.filter(v=>v.key!==r.key)
  if(op==='later')return {...a,later:[{key:r.key,at:now+600000},...later].slice(0,300)}
  if(op==='now')return {...a,later}
  if(r.target==='local')return {...a,later,local:a.local.filter(v=>v.id!==r.id)}
  return {...a,later,hidden:[r.key,...a.hidden].slice(0,500)}
}
export function localTime(ms:number){
  const d=new Date(ms)
  return new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16)
}
export function laterToday(by:'10'|'60'|'tomorrow'){
  const d=new Date()
  if(by==='tomorrow'){d.setDate(d.getDate()+1);d.setHours(9,0,0,0)}
  else d.setTime(Math.ceil(d.getTime()/60000)*60000+Number(by)*60000)
  return localTime(d.getTime())
}
