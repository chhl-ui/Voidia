import {activeLink,library,linkState,pointKey,terms,type Directory,type Library} from './atlas.ts'
import {monitoredVersions} from './projectHistory.ts'
import {composeReply} from './chatText.ts'
import {indexStudies,stepNames} from './studies.ts'
import {statusText,versionStatus,type HubSeed} from './research.ts'

export type Destination={project:string;session:string;branch:string}
export type PickItem={key:string;project:string;label:string;text:string;seed:HubSeed}
export type Suggestion=PickItem & {terms:string[];reason:string}
export type Basket={key:string;items:PickItem[]}
export function consumeBasket<T extends {text:string;files:unknown[];basket?:Basket}>(current:T,sent:T){
  if(current===sent)return {text:'',files:[]}
  if(!sent?.basket || current?.basket!==sent.basket)return current
  const {basket,...draft}=current
  return draft
}
export const basketKey=(c:Directory,t:Destination)=>c && t.project && t.session && t.branch?
  JSON.stringify([c.root,c.scope,c.persona,t.project,t.session,t.branch]):''
export const estimateTokens=(s:string)=>Math.ceil((s.replace(/[^\x00-\x7F]/g,'').length/4)+[...s.replace(/[\x00-\x7F]/g,'')].length)
export const quotePicks=(items:PickItem[])=>{
  if(items.length>4 || new Set(items.map(i=>i.key)).size!==items.length)throw Error('每轮最多加入 4 条不同的研究资料')
  return items.map(i=>i.text).join('\n\n')
}
export const composeResearch=(draft:string,manual:string|undefined,excerpt:string)=>
  composeReply(draft,[manual,excerpt].filter(Boolean).join('\n\n'))
const skip=new Set('这个 这些 需要 如何 什么 怎么 是否 请问 一下 可以 问题 进行 分析 the what how and for are with'.split(' '))
const short=(text:string,max=820)=>text.length<=max?text:text.slice(0,max)+'…（节选）'
type Row={item:PickItem;time:number;weight:number;counter:boolean;body:string;related?:string}
function contextRows(lib:Library,home:string):Row[]{
  if(!lib.books.has(home))return []
  const linked=new Map<string,{kind:string;topic:string}>()
  for(const l of lib.links){
    if(l.to.project!==home || !activeLink(l))continue
    const {pin,latest,target,pending}=linkState(lib,l)
    if(pending || !pin || pin!==latest || l.to.id && !target)continue
    const key=pointKey(l.from)
    if(!linked.has(key) || l.kind==='counter')linked.set(key,{kind:l.kind,topic:target?.text})
  }
  const out:Row[]=[]
  for(const [project,b] of lib.books){
    const add=(seed:HubSeed,rev:number,label:string,body:string,time:number,weight:number,counter=false,related?:string)=>{
      const key=JSON.stringify([project,seed.tab,seed.id,rev])
      const text='【'+project+' · '+label+'】\n'+short(body.trim())
      out.push({item:{key,project,seed,label,text},weight,body,time,counter,related})
    }
    for(const f of b.findings){
      const rel=linked.get(pointKey({project,id:f.id}))
      const counter=rel?.kind==='counter'||f.status==='rejected'||f.sources.some(s=>s.counter)
      const label=(counter?'潜在反证 · ':'')+statusText[f.status]+' · 第 '+f.revision+' 版'
      add({tab:'timeline',project,id:'finding:'+f.id+':'+f.revision},f.revision,label,f.text,f.time,
        Number(f.status==='verified')*2+Number(!!rel),counter,rel?.topic)
    }
    const versions=new Map(b.findings.map(f=>[f.id,f.revision]))
    for(const v of monitoredVersions(b)){
      if(v.status==='archived')continue
      const changed=v.links.some(l=>versions.get(l.id)!==l.revision)
      const label='成果 · '+versionStatus[v.status]+' v'+v.version+(changed?' · 引用旧版':'')
      add({tab:'assets',project,id:v.id},v.version,label,
        [v.title,v.file.path.slice(project.length+1),v.note].filter(Boolean).join('\n'),v.time,1)
    }
    const idx=indexStudies(b.steps)
    for(const branch of idx.branches){
      const h=branch.hypothesis,v=branch.verdict,q=idx.root.get(h.id)
      // Include the actual judgement, even for a superseded or disproved hypothesis.
      const kind=v?.kind,negative=kind==='refuted'||branch.counter>0
      const label=(negative?'含反证 · ':'')+'推演 · '+(v?stepNames[kind]:'待验证')
      const counter=branch.trials.flatMap(t=>t.results).findLast(s=>s.kind==='counter')
      const body='问题　'+short(q.text,130)+'\n假设　'+short(h.text,210)+
        (counter?'\n反证　'+short(counter.text,205):'')+(v?'\n'+stepNames[kind]+'　'+short(v.text,210):'')
      add({tab:'studies',project,id:h.id},v?.time??h.time,label,body,v?.time??h.time,0,negative)
    }
  }
  return out
}
export function recommend(lib:Library,home:string,query:string):Suggestion[]{
  const q=query.trim()
  if(!q || q.startsWith('/'))return []
  const words=new Set([...terms(q.slice(0,2000))].filter(t=>!skip.has(t)))
  if(!words.size)return []
  const match=(text:string)=>[...terms(text)].filter(t=>words.has(t))
  const hits=contextRows(lib,home).flatMap(r=>{
    const direct=match(r.body)
    const related=!direct.length && r.related?match(r.related):[]
    const shared=direct.length?direct:related
    if(!shared.length)return []
    const score=shared.length*4+r.weight+(r.item.project===home?1:0)
    return [{row:{...r.item,terms:shared.slice(0,4),reason:related.length?'关联结论':'匹配'},score,time:r.time,counter:r.counter}]
  }).sort((a,b)=>b.score-a.score || b.time-a.time || a.row.key.localeCompare(b.row.key))
  const top=hits.slice(0,6)
  const counter=hits.find(h=>h.counter)
  if(counter && !top.includes(counter))top[top.length-1]=counter
  return top.map(h=>h.row)
}
export function checkedPicks(lib:Library,target:Destination,items:PickItem[]){
  if(lib.members.get(target.session)!==target.project)return false
  const live=new Map(contextRows(lib,target.project).map(r=>[r.item.key,r.item.text]))
  return items.every(i=>live.get(i.key)===i.text)
}
export function confirmPicks(store:Storage,c:Directory,t:Destination,basket:Basket){
  if(!c || !basket.key || basket.key!==basketKey(c,t))throw Error('会话、分支或项目已变化，请移除后重新选择资料')
  const lib=library(store,c,new Set([t.project,...basket.items.map(i=>i.project)]))
  if(!checkedPicks(lib,t,basket.items))throw Error('研究资料已变化或不可见，未发送。请移除后重新选择。')
  return quotePicks(basket.items)
}
