// Cross-project data contains versioned pointers only. Resolve every endpoint
// against the active workspace and persona before projecting or changing it.
import {activeWorkspace,type SessionRow} from './projects.ts'
import {readDesk,deskKey,validPath,type Scene} from './workbench.ts'
import {readBook,researchKey,type Source,type Book,type Finding} from './research.ts'
import {decisionSources} from './projectHistory.ts'
import {visibleStudies} from './studies.ts'
import {chartRuns,runSources} from './experiments.ts'

export type Directory={root:string;scope:string;persona:string;names:string[];sessions:SessionRow[]}
export type Ref={project:string;id?:string;rev?:number}
export const refOf=(project:string,f?:Finding):Ref=>f?{project,id:f.id,rev:f.revision}:{project}
export const pointKey=(ref:Ref)=>JSON.stringify([ref.project,ref.id??null])
export const samePoint=(a:Ref,b:Ref)=>a && b && a.project===b.project && a.id===b.id
export const relationNames={support:'支持',compare:'对照',counter:'反证'}
export const operationNames={cite:'建立引用',keep:'保留原版',update:'更新引用',unlink:'解除引用'}
export type Relation=keyof typeof relationNames
type Step={op:keyof typeof operationNames;at:number;rev:number;seen:number}
export type Citation={id:string;from:Ref;to:Ref;kind:Relation;steps:Step[]}
type Index={links:Citation[];excluded:string[]}
export type AtlasAction=
  | {type:'link';from:Ref;to:Ref;kind:Relation}
  | {type:'exclude';project:string;hide:boolean}
  | {type:'review';id:string;step:number;latest:number;op:'keep'|'update'|'unlink'}
export type Library=Index & {projects:string[];books:Map<string,Book>;scenes:Map<string,Scene[]>;issues:string[];members:Map<string,string>}
export const activeLink=(l:Citation)=>l.steps.at(-1).op!=='unlink'
export function atlasKey(scope:string,persona:string){
  if(!scope || !['prts','priestess'].includes(persona))throw Error('请先确认工作区与人格')
  return JSON.stringify(['voidia.atlas.v1',scope,persona])
}
const name=(v:string)=>validPath(v) && !v.includes('/')
const version=(v:number)=>Number.isSafeInteger(v) && v>0
const validRef=(p:Ref,optional=false)=>p && name(p.project) && (
  optional && p.id===undefined && p.rev===undefined ||
  typeof p.id==='string' && !!p.id.trim() && p.id.length<=4000 && version(p.rev))
function validLink(l:Citation){
  if(!l || typeof l.id!=='string' || !l.id || !validRef(l.from) || !validRef(l.to,true) ||
    l.to.project===l.from.project || !Object.hasOwn(relationNames,l.kind) ||
    !Array.isArray(l.steps) || !l.steps.length)return false
  return l.steps.every((s,i)=>{
    if(!s || !version(s.at) || !version(s.rev) || !(version(s.seen)||s.seen===0))return false
    if(!i)return s.op==='cite' && s.rev===l.from.rev && s.seen===s.rev
    const prev=l.steps[i-1]
    return prev.op!=='unlink' && s.at>=prev.at && (s.op==='update'?s.rev===s.seen:
      (s.op==='keep'||s.op==='unlink') && s.rev===prev.rev)
  })
}
function parse(raw:string|null):Index{
  if(raw===null)return {links:[],excluded:[]}
  let v:Index
  try{v=JSON.parse(raw)}catch{/* keep damaged data untouched */}
  if(!Array.isArray(v?.links) || !v.links.every(validLink) || new Set(v.links.map(l=>l.id)).size!==v.links.length ||
    !Array.isArray(v.excluded) || !v.excluded.every(name))throw Error('本机知识网络记录不可用，原记录已保留')
  return v
}

// Do not surface a mixed-source record if any of its sessions is outside
// the current project. Older revisions must not expose a hidden successor.
export function visibleBook(b:Book,accept:(s:Source)=>boolean):Book{
  const decisions=b.decisions.filter(d=>decisionSources(d).every(accept))
  const ids=new Set(decisions.map(d=>d.id))
  const hidden=new Set([...b.findings,...b.past].filter(f=>!f.sources.every(accept) || f.decision && !ids.has(f.decision)).map(f=>f.id))
  const steps=visibleStudies(b.steps,accept)
  const allowed=new Set(steps.map(s=>s.id))
  for(const s of b.steps)if(s.finding && !allowed.has(s.id))hidden.add(s.finding)
  const runs=new Set<string>()
  for(const r of [...b.experiments].reverse()){
    if((!r.copyOf||runs.has(r.copyOf)) && (!r.step||allowed.has(r.step)) && runSources(r).every(accept))runs.add(r.id)
  }
  const experiments=b.experiments.filter(r=>runs.has(r.id))
  const analyses=b.analyses.filter(a=>{
    if(chartRuns(a).every(id=>runs.has(id)) && (!a.step||allowed.has(a.step)) && !hidden.has(a.finding))return true
    hidden.add(a.finding)
    return false
  })
  const charts=new Set(analyses.map(a=>a.id))
  const reports=b.reports.filter(r=>r.sections.every(s=>s.runs.every(id=>runs.has(id))&&s.charts.every(id=>charts.has(id))&&s.links.every(l=>!hidden.has(l.id))))
  const visible=(f:{id:string})=>!hidden.has(f.id)
  const versions=b.versions.filter(v=>v.sources.every(accept) && v.links.every(visible))
  const saved=new Set(versions.map(v=>v.id))
  return {...b,steps,experiments,analyses,reports,decisions,versions,tasks:[],findings:b.findings.filter(visible),past:b.past.filter(visible),
    removed:b.removed.filter(visible),milestones:b.milestones.filter(m=>!m.turn||accept(m.turn)),
    labels:b.labels.filter(v=>saved.has(v.versionId))}
}
export const eligibleSession=(s:SessionRow & {privacyTier?:string;synthetic?:boolean})=>!s.synthetic && s.privacyTier!=='private'
export function library(store:Storage,c:Directory,only?:Set<string>,includeScenes=!only):Library{
  const data=parse(store.getItem(atlasKey(c.scope,c.persona)))
  if(!c.root)throw Error('工作区不可用')
  const active=activeWorkspace(store,c.root,c.names,c.sessions.filter(eligibleSession))
  const projects=[...new Set(active.projectNames.filter(name))]
  const books=new Map<string,Book>(),scenes=new Map<string,Scene[]>(),issues:string[]=[]
  for(const p of projects){
    if(data.excluded.includes(p) || only && !only.has(p))continue
    const current=(id:string)=>active.projectById.get(id)===p
    try{
      const b=readBook(store.getItem(researchKey(c.scope,c.persona,p)),p)
      books.set(p,visibleBook(b,s=>s.kind==='file'||current(s.session)))
    }catch{issues.push(p+' 的研究记录无法读取');continue}
    if(includeScenes)try{
      const desk=readDesk(store.getItem(deskKey(c.scope,c.persona,p,null)))
      scenes.set(p,desk.scenes.filter(s=>current(s.session)))
    }catch{issues.push(p+' 的工作现场无法读取')}
  }
  const links=data.links.filter(l=>[l.from,l.to].every(p=>{
    const book=books.get(p.project)
    return book && (!p.id || book.findings.some(f=>f.id===p.id) || book.past.some(f=>f.id===p.id))
  }))
  return {projects,books,scenes,links,excluded:data.excluded,issues,members:active.projectById}
}
export function resolve(lib:Library,p:Ref,rev?:number){
  const b=lib.books.get(p.project)
  const match=(f:Finding)=>f.id===p.id && (rev===undefined || rev===f.revision)
  return b?.findings.find(match)??(rev?b?.past.find(match):undefined)
}
export function linkState(lib:Library,l:Citation){
  const step=l.steps.at(-1)
  const pin=resolve(lib,l.from,step.rev),latest=resolve(lib,l.from)
  return {pin,latest,target:resolve(lib,l.to,l.to.rev),step,
    pending:activeLink(l) && (!pin || step.seen!==(latest?.revision??0))}
}
export function reviewSignals(store:Storage,c:Directory,project:string){
  const links=parse(store.getItem(atlasKey(c.scope,c.persona))).links.filter(l=>activeLink(l) && l.to.project===project)
  if(!links.length)return []
  const lib=library(store,c,new Set([project,...links.map(l=>l.from.project)]))
  return lib.links.filter(l=>l.to.project===project && linkState(lib,l).pending).map(l=>({
    id:l.id,project,revision:resolve(lib,l.from)?.revision??0,step:l.steps.length
  }))
}
export function commitAtlas(store:Storage,c:Directory,action:AtlasAction,now=Date.now()){
  const key=atlasKey(c.scope,c.persona)
  const data=parse(store.getItem(key))
  const link=action.type==='review'?data.links.find(l=>l.id===action.id):undefined
  const pair=action.type==='link'?action:link
  const lib=library(store,c,new Set(pair?[pair.from.project,pair.to.project]:[]))
  if(action.type==='exclude'){
    if(!lib.projects.includes(action.project))throw Error('项目已移出工作区')
    const set=new Set(data.excluded)
    if(action.hide)set.add(action.project)
    else set.delete(action.project)
    data.excluded=[...set]
  }else if(action.type==='link'){
    const {from,to,kind}=action
    if(!validRef(from) || !validRef(to,true) || from.project===to.project ||
      !Object.hasOwn(relationNames,kind))throw Error('请选择不同项目和有效的引用类型')
    for(const p of [from,to])if(!lib.books.has(p.project) || p.id && resolve(lib,p)?.revision!==p.rev)
      throw Error('项目或结论版本已变更，请刷新后重新核对')
    if(data.links.some(l=>activeLink(l) && samePoint(l.from,from) && samePoint(l.to,to)))
      throw Error('已有相同引用，请在已引用列表中核对')
    data.links.push({id:crypto.randomUUID(),from:refOf(from.project,resolve(lib,from)),to:refOf(to.project,resolve(lib,to)),kind,
      steps:[{op:'cite',at:now,rev:from.rev,seen:from.rev}]})
  }else{
    const l=lib.links.find(v=>v.id===action.id)
    if(!l || !activeLink(l) || l.steps.length!==action.step)throw Error('引用已变更，请刷新后重试')
    const {pin,latest,step}=linkState(lib,l)
    const seen=latest?.revision??0
    if(action.latest!==seen || action.op==='update' && !latest || !pin && action.op!=='unlink')
      throw Error('上游结论已变化或无法核对，请重新打开')
    link.steps.push({op:action.op,at:Math.max(now,step.at),rev:action.op==='update'?seen:step.rev,seen})
  }
  const raw=JSON.stringify(data)
  parse(raw)
  store.setItem(key,raw)
}

// Rank only local text shared with the selected finding. Show the matching
// words and keep user-written counterexamples alongside verified results.
export function terms(text:string){
  const words=new Set<string>()
  for(const token of text.toLowerCase().match(/[\p{Script=Han}]+|[a-z\d][a-z\d.-]+/gu)??[]){
    if(/^[a-z\d]/.test(token))words.add(token)
    else for(let i=1;i<token.length;i++)words.add(token.slice(i-1,i+1))
  }
  return words
}
export function candidates(lib:Library,home:string,topic:string,query:string){
  const words=terms(topic)
  const q=query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const rows=Array.from(lib.books).flatMap(([project,b])=>project===home?[]:b.findings.flatMap(f=>{
    const body=[f.text,f.next,...f.sources.map(s=>s.kind==='file'?s.path:s.question)].join(' ')
    const text=project.toLowerCase()+' '+body.toLowerCase()
    if(!q.every(w=>text.includes(w)))return []
    const matched=words.size?[...terms(f.text)].filter(t=>words.has(t)):[]
    return [{project,f,terms:matched,versions:b.versions.filter(v=>v.links.some(l=>l.id===f.id && l.revision===f.revision))}]
  }))
  return rows.sort((a,b)=>b.terms.length-a.terms.length || Number(b.f.status==='verified')-Number(a.f.status==='verified') || b.f.time-a.f.time)
}
