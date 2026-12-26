import {pointKey,refOf,samePoint,resolve,operationNames,relationNames,type Ref,type Citation,type Library} from './atlas.ts'
import {projectEvents,eventNames,type ProjectEvent} from './projectHistory.ts'
import {sourceId,type Source,type Finding,type HubSeed} from './research.ts'

export type Moment={id:string;time:number;project:string;title:string;label:string;note:string;event?:ProjectEvent;link?:Citation;rev?:number;source?:Ref}
type Arc={link:Citation;rev:number;pending:boolean}
type Group={project:string;findings:Finding[];removed:Set<string>}
export type Network={groups:Group[];arcs:Arc[]}
// A missing historical id must never silently open the newest item.
export function canOpen(lib:Library,seed:HubSeed){
  const b=lib.books.get(seed.project)
  if(!b)return false
  if(seed.tab==='timeline')return projectEvents(b,lib.scenes.get(seed.project)??[],[]).some(e=>e.id===seed.id)
  if(seed.tab==='assets')return b.versions.some(v=>v.id===seed.id)
  return seed.tab==='home'
}
const edges=(links:Citation[])=>{
  const adj=new Map<string,Ref[]>()
  const add=(a:Ref,b:Ref)=>{
    const key=pointKey(a)
    if(!adj.has(key))adj.set(key,[])
    adj.get(key).push(b)
  }
  for(const l of links){add(l.from,l.to);add(l.to,l.from)}
  return adj
}
export function route(net:Network,from:Ref,to:Ref){
  const adj=edges(net.arcs.map(a=>a.link))
  const parent=new Map<string,Ref>()
  const queue:Ref[]=[]
  for(const p of from.id?[from]:net.arcs.flatMap(a=>[a.link.from,a.link.to]).filter(p=>p.project===from.project)){
    if(!parent.has(pointKey(p)))queue.push(p)
    parent.set(pointKey(p),null)
  }
  for(let i=0;i<queue.length;i++){
    const p=queue[i]
    if(samePoint(p,to) || !to.id && p.project===to.project){
      const path:Ref[]=[]
      for(let at=p;at;at=parent.get(pointKey(at)))path.push(at)
      return path.reverse()
    }
    if(!p.id && parent.get(pointKey(p)))continue
    for(const next of adj.get(pointKey(p))??[]){
      if(parent.has(pointKey(next)))continue
      parent.set(pointKey(next),p)
      queue.push(next)
    }
  }
  return []
}
// A trail follows recorded links (including withdrawn ones), never similar
// phrases or coincident dates. A project endpoint does not join all its ideas.
function family(lib:Library,focus:Ref){
  const set=new Set<string>()
  const queue=[focus],adj=edges(lib.links)
  if(!focus.id){
    const b=lib.books.get(focus.project)
    if(b)for(const f of [...b.findings,...b.past])queue.push(refOf(focus.project,f))
  }
  for(let i=0;i<queue.length;i++){
    const key=pointKey(queue[i])
    if(set.has(key))continue
    set.add(key)
    if(!queue[i].id && !samePoint(queue[i],focus))continue
    for(const next of adj.get(key)??[])if(!set.has(pointKey(next)))queue.push(next)
  }
  return set
}
export function timeline(lib:Library,focus?:Ref){
  const connected=focus?family(lib,focus):null
  const rows:Moment[]=[]
  for(const [project,b] of lib.books){
    const all=!focus || !focus.id && focus.project===project
    const matches=(id:string)=>all || connected.has(pointKey({project,id}))
    const revisions=[...b.findings,...b.past].filter(f=>matches(f.id))
    if(!all && !revisions.length)continue
    const decisions=new Set(revisions.map(f=>f.decision).filter(Boolean))
    const sources=revisions.flatMap(f=>f.sources)
    const turns=new Set(sources.filter(s=>s.kind==='turn').map(sourceId))
    const files=new Set(sources.flatMap(s=>s.kind==='file' && s.digest?[JSON.stringify([s.path,s.digest])]:[]))
    const scenes=lib.scenes.get(project)??[]
    const linkedScenes=new Set(b.milestones.filter(m=>m.turn && turns.has(sourceId(m.turn))).map(m=>m.sceneId))
    const nodes=new Set(sources.filter(s=>s.kind==='turn').map(s=>JSON.stringify([s.session,s.branch,s.node])))
    for(const e of projectEvents(b,scenes,[])){
      if(!all && !(e.finding && matches(e.finding.id) || e.decision && decisions.has(e.decision.id) ||
        e.version && (e.version.links.some(l=>revisions.some(f=>f.id===l.id && f.revision===l.revision)) ||
          files.has(JSON.stringify([e.version.file.path,e.version.file.digest]))) ||
        e.mark?.turn && turns.has(sourceId(e.mark.turn)) ||
        e.scene && (linkedScenes.has(e.scene.id) || nodes.has(JSON.stringify([e.scene.session,e.scene.branch,e.scene.node])))))continue
      rows.push({id:JSON.stringify([project,e.id]),project,time:e.time,title:e.title,label:eventNames[e.kind],
        note:e.note,event:e,source:e.finding?refOf(project,e.finding):undefined})
    }
  }
  for(const l of lib.links){
    if(connected && !connected.has(pointKey(l.from)))continue
    for(const [i,s] of l.steps.entries()){
      const f=resolve(lib,l.from,s.rev)
      if(!f)continue
      rows.push({id:JSON.stringify([l.id,i]),time:s.at,project:l.to.project,label:operationNames[s.op],
        title:f.text,note:l.from.project+' · v'+s.rev+' → '+l.to.project+' · '+relationNames[l.kind],
        link:l,source:refOf(l.from.project,f),rev:s.rev})
    }
  }
  return rows.sort((a,b)=>a.time-b.time)
}
// Start with only the revisions in existence at the cursor. A removed but
// still cited endpoint remains identifiable and is never marked current.
export function networkAt(lib:Library,at=Infinity):Network{
  const groups:Group[]=[],arcs:Arc[]=[]
  const index=new Map<string,Finding>(),byName=new Map<string,Group>()
  for(const [project,b] of lib.books){
    const revisions=new Map<string,Finding>(),created=new Map<string,number>()
    for(const f of [...b.past,...b.findings])if(f.time<=at){
      if(!revisions.has(f.id)||revisions.get(f.id).revision<f.revision)revisions.set(f.id,f)
      created.set(f.id,Math.min(created.get(f.id)??Infinity,f.time))
    }
    for(const r of b.removed)if(r.time<=at && revisions.get(r.id)?.revision<=r.revision)revisions.delete(r.id)
    if(at!==Infinity && !revisions.size && ![...b.milestones,...b.versions,...b.decisions,...b.past,...(lib.scenes.get(project)??[])].some(r=>r.time<=at))continue
    const group={project,findings:[...revisions.values()].sort((a,b)=>created.get(a.id)-created.get(b.id)),removed:new Set<string>()}
    for(const f of group.findings)index.set(pointKey(refOf(project,f)),f)
    groups.push(group);byName.set(project,group)
  }
  for(const link of lib.links){
    const step=link.steps.findLast(s=>s.at<=at)
    if(!step || step.op==='unlink')continue
    const pin=resolve(lib,link.from,step.rev),dest=link.to.id && resolve(lib,link.to,link.to.rev)
    if(!pin || pin.time>at || link.to.id && (!dest || dest.time>at))continue
    for(const [project,f] of [[link.from.project,pin],[link.to.project,dest]] as [string,Finding][]){
      if(!byName.has(project)){
        const group:Group={project,findings:[],removed:new Set()}
        groups.push(group);byName.set(project,group)
      }
      const g=byName.get(project)
      if(f && !index.has(pointKey(refOf(project,f))) && !g.removed.has(f.id)){
        g.findings.push(f);g.removed.add(f.id)
      }
    }
    arcs.push({link,rev:step.rev,pending:step.seen!==(index.get(pointKey(link.from))?.revision??0)})
  }
  return {groups,arcs}
}

export type Box={key:string;kind:'project'|'finding'|'source';point:Ref;x:number;y:number;w:number;h:number;column:number;
  finding?:Finding;source?:Source;removed?:boolean;count?:number}
export type Filter='all'|'linked'|'isolated'
export function atlasLayout(net:Network,opts:{focus?:Ref;expanded?:boolean;collapsed?:Set<string>;filter?:Filter;path?:Ref[]}={}){
  const boxes:Box[]=[]
  const connected=new Set(net.arcs.flatMap(({link:l})=>[pointKey(l.from),pointKey(l.to)]))
  const joins=new Set(net.arcs.flatMap(({link:l})=>[l.from.project,l.to.project]))
  let width=0,height=0
  const byKey=new Map<string,Box>()
  const add=(b:Box)=>{
    width=Math.max(width,b.x+b.w);height=Math.max(height,b.y+b.h)
    boxes.push(b);byKey.set(b.key,b)
  }
  const path=opts.path??[]
  const selected=new Set(path.map(pointKey))
  let column=0
  const groups=path.length?[...net.groups].sort((a,b)=>path.findIndex(p=>p.project===a.project)-path.findIndex(p=>p.project===b.project)):net.groups
  for(const g of groups){
    const point=refOf(g.project)
    const findings=g.findings.filter(f=>{
      const key=pointKey(refOf(g.project,f))
      if(path.length)return selected.has(key)
      return opts.filter==='linked'?connected.has(key):opts.filter==='isolated'?!connected.has(key):true
    })
    if(path.length?!path.some(p=>p.project===g.project):opts.filter==='linked'?!joins.has(g.project):
      opts.filter==='isolated' && !findings.length && joins.has(g.project))continue
    const x=column*296,w=216
    let y=0
    const header:Box={key:pointKey(point),kind:'project',point,x,y,w,h:58,column,count:findings.length}
    add(header);y+=82
    if(!opts.collapsed?.has(g.project) || path.length)for(const f of findings){
      const ref=refOf(g.project,f),key=pointKey(ref)
      add({key,kind:'finding',point:ref,x,y,w,h:94,column,finding:f,removed:g.removed.has(f.id)})
      y+=112
      if(opts.expanded && samePoint(opts.focus,ref)){
        for(const [i,source] of f.sources.entries()){
          add({key:key+':'+i,kind:'source',point:ref,x:x+15,y,w:w-15,h:58,column,source,finding:f})
          y+=68
        }
        y+=8
      }
    }
    column++
  }
  const endpoint=(p:Ref)=>byKey.get(pointKey(p))??byKey.get(pointKey(refOf(p.project)))
  const bundles=new Map<string,Arc & {a:Box;b:Box;members:Arc[]}>()
  for(const arc of net.arcs){
    const {from,to}=arc.link
    if(opts.filter==='isolated' || path.length && !path.some((p,i)=>i>0 &&
      (samePoint(p,from) && samePoint(path[i-1],to) || samePoint(p,to) && samePoint(path[i-1],from))))continue
    const a=endpoint(from),b=endpoint(to)
    if(!a||!b)continue
    const key=JSON.stringify([a.key,b.key])
    const bundle=bundles.get(key)
    if(!bundle)bundles.set(key,{...arc,a,b,members:[arc]})
    else{bundle.members.push(arc);bundle.pending ||= arc.pending}
  }
  const wires=[...bundles.values()]
  return {boxes,byKey,wires,width,height}
}
export type Camera={x:number;y:number;z:number}
export function zoomAround(v:Camera,factor:number,x:number,y:number):Camera{
  const z=Math.min(2.2,Math.max(.12,v.z*factor))
  return {z,x:x-(x-v.x)*z/v.z,y:y-(y-v.y)*z/v.z}
}
