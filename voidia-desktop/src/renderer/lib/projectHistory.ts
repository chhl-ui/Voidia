import {versionStatus,statusText,type Book,type Source,type Finding,type Decision,type Milestone,type Version,type VersionDraft,type VersionStatus,type Review,type DocumentSource,type Turn} from './research.ts'
import type {Scene} from './workbench.ts'
import {runSources} from './experiments.ts'

const stamp=()=>({id:crypto.randomUUID(),time:Date.now()})
export function removeFinding(b:Book,f:Finding,time=Date.now()):Book {
  const current=b.findings.find(v=>v.id===f.id)
  if(!current || current.revision!==f.revision)throw Error('结论已变更，请重新打开')
  return {...b,findings:b.findings.filter(v=>v!==current),past:[current,...b.past],
    removed:[{id:f.id,revision:f.revision,time},...b.removed]}
}
export function addMilestone(b:Book,data:Omit<Milestone,'id'|'time'>):Book {
  if(!data.title.trim())throw Error('请填写里程碑名称')
  return {...b,milestones:[{...structuredClone(data),...stamp()},...b.milestones]}
}
export const latestVersions=(b:Book)=>{
  const seen=new Set<string>()
  return b.versions.filter(v=>!seen.has(v.file.path) && seen.add(v.file.path))
}
export function captureVersion(b:Book,d:VersionDraft,expected:string|null):Book {
  const old=b.versions.find(v=>v.file.path===d.file.path)
  if(!d.title.trim() || !d.file.digest)throw Error('请核对成果标题和文件')
  if((old?.id??null)!==expected)throw Error('已有新版本，请重新打开')
  if(old?.file.digest===d.file.digest)throw Error('文件内容和最新版本相同')
  if(d.links.some(l=>!b.findings.some(f=>f.id===l.id && f.revision===l.revision)))throw Error('关联结论已变更，请重新选择')
  const v:Version={...structuredClone(d),...stamp(),title:d.title.trim(),version:(old?.version??0)+1,status:'active'}
  return {...b,versions:[v,...b.versions]}
}
export function markVersion(b:Book,id:string,status:VersionStatus):Book {
  const target=b.versions.find(v=>v.id===id)
  if(!target || !Object.hasOwn(versionStatus,status))throw Error('找不到成果版本')
  if(target.status===status)return b
  const labels=[...b.labels]
  const versions=b.versions.map(v=>{
    const change=v===target?status:status==='official' && v.file.path===target.file.path && v.status==='official'?'archived':null
    if(!change)return v
    labels.unshift({...stamp(),versionId:v.id,status:change})
    return {...v,status:change}
  })
  return {...b,versions,labels}
}

export type EventKind='finding'|'decision'|'milestone'|'version'|'label'|'removed'|'scene'|'session'|'review'
export const eventNames:Record<EventKind,string>={finding:'结论',decision:'决策',milestone:'里程碑',version:'成果',label:'版本标记',removed:'移除结论',scene:'工作现场',session:'会话动态',review:'复核记录'}
export type ProjectEvent={
  id:string;kind:EventKind;time:number;title:string;note:string;turns:Turn[];sessions:string[]
  finding?:Finding;decision?:Decision;version?:Version;scene?:Scene;mark?:Milestone;review?:Review
}
export const versionLabel=(v:Version)=>v.title+' · v'+v.version
export const matchingVersion=(versions:Version[],s:DocumentSource)=>versions.find(v=>
  s.digest && v.file.path===s.path && v.file.digest===s.digest)
export const decisionSources=(d:Decision)=>d.options.flatMap(o=>[o.turn,...o.evidence])
export function projectEvents(b:Book,scenes:Scene[],rows:{sessionId:string;lastModifiedMs?:number;title?:string;track?:{turns:Turn[]}}[]) {
  const events:ProjectEvent[]=[]
  const add=(e:Omit<ProjectEvent,'turns'|'sessions'>,sources:Source[]=[],ids:string[]=[])=>{
    const turns=sources.filter(s=>s.kind==='turn')
    events.push({...e,id:e.kind+':'+e.id,turns,sessions:[...new Set([...ids,...turns.map(t=>t.session)])]})
  }
  const revisions=[...b.findings,...b.past]
  for(const r of b.removed) {
    const f=b.past.find(f=>f.id===r.id && f.revision===r.revision)
    if(f)add({kind:'removed',...r,title:f.text,note:'从当前结论中移除，保留历史版本',finding:f},f.sources)
  }
  for(const r of b.reviews)add({kind:'review',id:r.id,time:r.time,title:r.path,note:r.note,review:r})
  for(const l of b.labels){
    const v=b.versions.find(v=>v.id===l.versionId)
    if(v)add({kind:'label',id:l.id,time:l.time,title:versionLabel(v),note:versionStatus[l.status],version:{...v,status:l.status}},v.sources)
  }
  for(const m of b.milestones){
    const scene=scenes.find(s=>s.id===m.sceneId)
    add({kind:'milestone',id:m.id,time:m.time,title:m.title,note:m.note,mark:m,scene},m.turn?[m.turn]:[],scene?[scene.session]:[])
  }
  for(const v of b.versions) {
    const links=v.links.flatMap(l=>revisions.find(f=>f.id===l.id && f.revision===l.revision)?.sources??[])
    add({kind:'version',id:v.id,time:v.time,title:versionLabel(v),note:v.note,version:{...v,status:'active'}},[...v.sources,...links])
  }
  for(const f of revisions)add({kind:'finding',id:f.id+':'+f.revision,time:f.time,title:f.text,
    note:'第 '+f.revision+' 版 · '+statusText[f.status],finding:f},f.sources)
  for(const d of b.decisions)add({kind:'decision',id:d.id,time:d.time,title:d.title,note:d.why,decision:d},decisionSources(d))
  for(const scene of scenes)add({kind:'scene',id:scene.id,title:scene.title,note:scene.next,time:scene.time,scene},[],[scene.session])
  for(const row of rows)if(row.lastModifiedMs>0)add({kind:'session',id:row.sessionId,time:row.lastModifiedMs,
    title:row.title||'会话更新',note:'当前可见的最后活动时间'},row.track?.turns??[],[row.sessionId])
  return events.sort((a,b)=>b.time-a.time)
}
// Reconstruct only recorded facts. A session's last activity is not its creation time.
function stateAt(events:ProjectEvent[],end:ProjectEvent) {
  const state=new Map<string,ProjectEvent>()
  if(!end)return state
  for(const e of events.slice(events.indexOf(end)).reverse()){
    if(e.kind==='session')continue
    if(e.finding) {
      if(e.kind==='removed')state.delete('f:'+e.finding.id)
      else state.set('f:'+e.finding.id,e)
    }else if(e.version)state.set('v:'+e.version.id,e)
    else state.set(e.id,e)
  }
  return state
}
export function compareMoments(events:ProjectEvent[],from:ProjectEvent,to:ProjectEvent){
  const a=stateAt(events,from),b=stateAt(events,to)
  return [...new Set([...a.keys(),...b.keys()])].filter(k=>a.get(k)!==b.get(k)).map(k=>({
    before:a.get(k),after:b.get(k),change:!a.has(k)?'新增':!b.has(k)?'移除':'修订'
  }))
}
export type Line={op:'old'|'new'|'same'|'limit';text:string}
export function lineChanges(before:string,after:string):Line[]{
  const a=before.split(/\r?\n/),b=after.split(/\r?\n/),out:Line[]=[]
  let start=0,x=a.length,y=b.length
  while(start<x && start<y && a[start]===b[start])start++
  if(start===x && x===y)return []
  while(x>start && y>start && a[x-1]===b[y-1]){x--;y--}
  for(let i=Math.max(0,start-2);i<start;i++)out.push({op:'same',text:a[i]})
  const endA=Math.min(start+350,x),endB=Math.min(start+350,y)
  const dp=Array.from({length:endA-start+1},()=>new Uint16Array(endB-start+1))
  for(let i=endA-1;i>=start;i--)for(let j=endB-1;j>=start;j--){
    const m=i-start,n=j-start
    dp[m][n]=a[i]===b[j]?1+dp[m+1][n+1]:Math.max(dp[m+1][n],dp[m][n+1])
  }
  let i=start,j=start
  while(i<endA||j<endB) {
    if(i<endA && j<endB && a[i]===b[j]){out.push({op:'same',text:a[i++]});j++}
    else if(j===endB || i<endA && dp[i-start+1][j-start]>=dp[i-start][j-start+1])out.push({op:'old',text:a[i++]})
    else out.push({op:'new',text:b[j++]})
  }
  if(endA<x || endB<y)out.push({op:'limit',text:'仅展开两版变化区各前 350 行'})
  else for(let i=x;i<Math.min(x+2,a.length);i++)out.push({op:'same',text:a[i]})
  return out
}

export type Affected={kind:'finding'|'decision'|'version';id:string;title:string;direct:boolean;via:string;revision?:number;source?:DocumentSource;parent?:string}
export const targetKey=(t:Affected)=>JSON.stringify([t.kind,t.id,t.revision])
export type Impact={path:string;key:string;before:DocumentSource;after?:DocumentSource;reason:string;targets:Affected[];review?:Review}
export function monitoredVersions(b:Book){
  const latest=new Set(latestVersions(b).map(v=>v.id))
  return b.versions.filter(v=>latest.has(v.id)||v.status==='official')
}
function monitoredFindings(b:Book,versions:Version[]){
  const linked=new Set(versions.flatMap(v=>v.links.map(l=>JSON.stringify([l.id,l.revision]))))
  return [...b.findings,...b.past.filter(f=>linked.has(JSON.stringify([f.id,f.revision])))]
}
export function projectReferences(b:Book):Source[]{
  const versions=monitoredVersions(b)
  const pinned=new Set(b.reports.flatMap(r=>r.sections.flatMap(s=>s.links.map(l=>JSON.stringify([l.id,l.revision])))))
  const old=b.past.filter(f=>pinned.has(JSON.stringify([f.id,f.revision])))
  return [...old.flatMap(f=>f.sources),...b.experiments.flatMap(runSources),...b.steps.flatMap(s=>s.sources),...monitoredFindings(b,versions).flatMap(f=>f.sources),...b.decisions.flatMap(decisionSources),
    ...versions.flatMap(v=>[v.file,...v.sources])]
}
export function impacts(b:Book,check:(s:Source)=>string,current:(path:string)=>DocumentSource|undefined):Impact[]{
  const data=new Map<string,Impact>()
  const watch=monitoredVersions(b)
  const findings=monitoredFindings(b,watch)
  function track(sources:Source[],entry:Omit<Affected,'direct'|'via'>){
    for(const s of sources){
      if(s.kind!=='file')continue
      const reason=check(s)
      if(reason==='ok'||reason==='unknown')continue
      if(!data.has(s.path))data.set(s.path,{path:s.path,key:'',before:s,after:current(s.path),reason,targets:[]})
      const hit=data.get(s.path)
      if(!hit.targets.some(t=>t.kind===entry.kind && t.id===entry.id && t.revision===entry.revision))
        hit.targets.push({...entry,direct:true,source:s,via:s.counter?'反证':s.page?'引用第 '+s.page+' 页':entry.kind==='version' && !s.excerpt?'文件关联':'直接引用'})
    }
  }
  for(const f of findings)track(f.sources,{kind:'finding',id:f.id,title:f.text,revision:f.revision})
  for(const d of b.decisions)track(decisionSources(d),{kind:'decision',id:d.id,title:d.title})
  for(const v of watch)track([v.file,...v.sources],{kind:'version',id:v.id,title:versionLabel(v)})
  for(const hit of data.values()){
    // Follow only declared links. The visited keys also terminate cycles between outputs.
    const visited=new Set(hit.targets.map(targetKey))
    for(const t of hit.targets){
      const link=(child:Affected)=>{
        const k=targetKey(child)
        if(!visited.has(k)){visited.add(k);hit.targets.push({...child,parent:targetKey(t),source:t.source})}
      }
      const via=t.title
      if(t.kind==='finding'){
        const f=findings.find(f=>f.id===t.id && f.revision===t.revision)
        const d=f?.decision && b.decisions.find(d=>d.id===f.decision)
        if(d)link({kind:'decision',id:d.id,title:d.title,via,direct:false})
        for(const v of watch)if(v.links.some(l=>l.id===t.id && l.revision===t.revision))
          link({kind:'version',id:v.id,title:versionLabel(v),via,direct:false})
      }
      if(t.kind==='version'){
        const v=watch.find(v=>v.id===t.id)
        const cites=(s:Source)=>s.kind==='file' && s.path===v.file.path &&
          (s.digest?s.digest===v.file.digest:s.mtime===v.file.mtime && s.size===v.file.size)
        for(const f of findings)if(f.sources.some(cites))
          link({kind:'finding',id:f.id,title:f.text,revision:f.revision,via,direct:false})
        for(const d of b.decisions)if(decisionSources(d).some(cites))link({kind:'decision',id:d.id,title:d.title,via,direct:false})
        for(const other of watch)if(other.sources.some(cites))link({kind:'version',id:other.id,title:versionLabel(other),via,direct:false})
      }
    }
    const after=hit.after
    hit.key=JSON.stringify([hit.reason,after?.digest??[after?.mtime,after?.size],
      hit.targets.map(t=>[t.kind,t.id,t.revision]).sort((a,b)=>String(a).localeCompare(String(b)))])
    hit.review=b.reviews.find(r=>r.path===hit.path && r.key===hit.key)
  }
  return [...data.values()].sort((a,b)=>Number(!!a.review)-Number(!!b.review))
}
export function affectsTurn(b:Book,t:Affected,turn:Turn){
  const sources=t.kind==='finding'?[...b.findings,...b.past].find(f=>f.id===t.id && f.revision===t.revision)?.sources:
    t.kind==='version'?b.versions.find(v=>v.id===t.id)?.sources:b.decisions.filter(d=>d.id===t.id).flatMap(decisionSources)
  return !!sources?.some(s=>s.kind==='turn' && s.session===turn.session && s.branch===turn.branch &&
    s.node===turn.node && s.seq===turn.seq && s.answerSeq===turn.answerSeq)
}
export function recordReview(b:Book,h:Impact,note:string):Book {
  if(!note.trim())throw Error('请写下复核意见')
  const item={...stamp(),path:h.path,key:h.key,note:note.trim()}
  return {...b,reviews:[item,...b.reviews]}
}
