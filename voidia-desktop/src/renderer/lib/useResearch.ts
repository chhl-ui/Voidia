import {createContext,useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react'
import {deskKey,readDesk,type Scene} from './workbench'
import {branchFreezeKey,readFrozenBranches} from './neuralView'
import {graphTurns,readBook,researchKey,sourceState,writeBook,projectTasks,type Book,type FileInfo,type HubSeed,type Source,type Turn} from './research'
import type {SessionRow} from './projects'
import type {SessionGraphLike} from './canvasLayout'
import type {TaskSnapshot} from './tasks'
import {sessionName} from './workspace'
import {projectReferences,impacts,projectEvents} from './projectHistory'
import {eligibleSession,visibleBook} from './atlas'

export const ProjectContext=createContext<{project:string;open:(seed:Omit<HubSeed,'project'>)=>void;answer:(branch:string,seq:number)=>void}>(null)
export type ProjectProps={
  directory?:import('./atlas').Directory
  seed:HubSeed; scope:string; root:string; persona:string; current:string; sessions:SessionRow[]; locked:boolean
  ask?:(text:string)=>Promise<void>; close:()=>void; resume:(scene:Scene)=>Promise<void>; openFiles:()=>void; openTask:(id:string)=>void
  history:(id:string)=>void; go:(session:string,turn?:Turn)=>Promise<void>
  frozen:ReadonlySet<string>; setFrozen:(id:string,value:boolean)=>void
  fork:(t:Turn,name:string)=>Promise<void>
}
type Track={turns:Turn[];graph?:SessionGraphLike;error?:string}
type Listing={files:FileInfo[];partial?:boolean;error?:string}
export async function searchProjectFiles(project:string,query=''):Promise<Listing> {
  const r=await window.voidia.listWorkspace(project,{recent:true,query})
  if(!r?.ok || !Array.isArray(r.entries))throw Error(r?.error || '项目文件暂不可用')
  return {files:r.entries.filter(f=>!f.isDir && f.relPath.startsWith(project+'/')),partial:!!r.truncated}
}
// The recent list is capped. Check older references once per parent directory
// without reading file contents or treating a failed lookup as a deletion.
export async function lookupFiles(paths:string[],active:()=>boolean){
  const result=new Map<string,FileInfo|null>()
  const folders=new Map<string,Set<string>>()
  for(const path of paths){
    const dir=path.slice(0,path.lastIndexOf('/'))
    if(!folders.has(dir))folders.set(dir,new Set())
    folders.get(dir).add(path)
  }
  for(const [dir,needed] of folders){
    if(!active())break
    const r=await window.voidia.listWorkspace(dir).catch(()=>null)
    if(!r?.ok || r.truncated || !Array.isArray(r.entries))continue
    for(const path of needed)result.set(path,null)
    for(const f of r.entries)if(!f.isDir && needed.has(f.relPath))result.set(f.relPath,f)
  }
  return result
}
function useReferencedFiles(listing:Listing,book:Book,seed:HubSeed){
  const [picked,request]=useState<string[]>([])
  const [extra,store]=useState<Map<string,FileInfo|null>>(new Map())
  const paths=useMemo(()=>{
    if(!listing?.partial)return ''
    const found=new Set(listing.files.map(f=>f.relPath))
    const refs=[seed.source,...projectReferences(book)]
    const names=new Set(picked)
    for(const s of refs)if(s?.kind==='file')names.add(s.path)
    return JSON.stringify([...names].filter(p=>p.startsWith(seed.project+'/') && !found.has(p)))
  },[listing,book,seed,picked])
  useEffect(()=>{
    store(new Map())
    if(!paths)return
    let active=true
    void lookupFiles(JSON.parse(paths),()=>active).then(result=>{if(active)store(result)})
    return ()=>{active=false}
  },[listing,paths])
  return {extra,include:(path:string)=>request(prev=>prev.includes(path)?prev:[...prev,path])}
}
export function useResearch(props:ProjectProps) {
  const {scope,persona,current,root,sessions,seed}=props
  const project=seed.project
  const key=researchKey(scope,persona,project)
  const [revision,refresh]=useState(0)
  const [local,read]=useState(0)
  const [error,report]=useState('')
  const [listing,list]=useState<Listing>()
  const [snapshot,showTasks]=useState<TaskSnapshot>()
  const [tracks,load]=useState<Map<string,Track>>(new Map())
  const [batch,more]=useState(12)
  const [busy,wait]=useState(false)
  const reload=()=>{refresh(n=>n+1);report('')}
  const {book,scenes,next,problem}=useMemo(()=>{
    let book=readBook(null,project),scenes:Scene[]=[],next='',problem=''
    try {
      book=readBook(localStorage.getItem(key),project)
      const desk=readDesk(localStorage.getItem(deskKey(scope,persona,project,null)))
      scenes=desk.scenes
      next=desk.next
    } catch(e){problem=e.message || '无法读取本机记录'}
    return {book,scenes,next,problem}
  },[key,local,revision])
  const ids=sessions.map(s=>s.sessionId)
  const live=sessions.filter(s=>s.live || s.sessionId===current)
  const members=JSON.stringify(live.map(s=>s.sessionId).sort((a,b)=>Number(b===current)-Number(a===current)))
  const name=(id:string)=>{
    const s=sessions.find(row=>row.sessionId===id)
    return s?sessionName(s):'已移出项目'
  }
  useEffect(()=>{
    let active=true
    const update=(e:StorageEvent)=>{if(e.key===key || !e.key || e.key.startsWith('["voidia.frozenBranches.'))read(n=>n+1)}
    window.addEventListener('storage',update)
    window.addEventListener('focus',reload)
    list(undefined)
    searchProjectFiles(project).then(r=>{if(active)list(r)})
      .catch(e=>{if(active)list({files:null,error:e.message})})
    const request='project-tasks-'+crypto.randomUUID()
    showTasks(undefined)
    const off=window.voidia.onPush(p=>{
      if(!active || p.type!=='query.result' || p.id!==request || p.what!=='tasks')return
      clearTimeout(timer)
      showTasks(p.ok && p.data?.currentSessionId===current && Array.isArray(p.data.tasks)?p.data:null)
    })
    const timer=setTimeout(()=>{if(active)showTasks(null)},10000)
    window.voidia.query(request,'tasks')
    return ()=>{active=false;off();clearTimeout(timer);window.removeEventListener('storage',update);window.removeEventListener('focus',reload)}
  },[key,revision,current])
  useEffect(()=>{
    let active=true
    const queue:string[]=JSON.parse(members).slice(0,batch)
    load(new Map())
    // Only fetch graph previews for live members. Never activate a session to read it.
    const worker=async()=>{
      while(active && queue.length){
        const sessionId=queue.shift()
        let track:Track
        try {
          const r=await window.voidia.sessionGraph({sessionId})
          if(!r.ok)throw Error('分支图不可用')
          track={turns:graphTurns(sessionId,r.data),graph:r.data}
        } catch(e){track={turns:[],error:e.message||'读取失败'}}
        if(active)load(prev=>new Map(prev).set(sessionId,track))
      }
    }
    void worker();void worker();void worker()
    return ()=>{active=false}
  },[members,batch,revision])
  const rows=sessions.map(row=>({...row,track:tracks.get(row.sessionId)}))
  const turns=rows.flatMap(s=>s.track?.turns??[])
  const {extra,include}=useReferencedFiles(listing,book,seed)
  const fileRequest=(req:Record<string,unknown>)=>window.voidia.projectFile({...req,project,persona})
  const [verified,verify]=useState<Map<string,FileInfo|null>>(new Map())
  const [scanning,scan]=useState(false)
  const paths=useMemo(()=>JSON.stringify([...new Set(projectReferences(book)
    .filter(s=>s.kind==='file').filter(s=>!!s.digest).map(s=>s.path))].sort()),[book])
  useEffect(()=>{
    let active=true
    const queue:string[]=JSON.parse(paths)
    scan(!!queue.length)
    const results=new Map<string,FileInfo|null>()
    const worker=async()=>{
      while(active && queue.length){
        const path=queue.shift()
        const r=await fileRequest({op:'probe',path}).catch(()=>null)
        if(r?.ok)results.set(path,{relPath:path,name:path.split('/').pop(),mtimeMs:r.mtime,size:r.size,digest:r.digest})
        else if(r?.missing)results.set(path,null)
      }
    }
    void Promise.all([worker(),worker()]).then(()=>{if(active){verify(results);scan(false)}})
    return ()=>{active=false}
  },[paths,revision,key])
  const currentFile=(path:string)=>{
    if(verified.has(path))return verified.get(path)
    return listing?.files?.find(f=>f.relPath===path)??extra.get(path)
  }
  const check=(s:Source)=>{
    if(s.kind==='file'){
      const f=currentFile(s.path)
      if(s.digest && !verified.has(s.path))return 'unknown'
      if(f!==undefined)return sourceState(s,{files:f?[f]:[],sessions:ids,turns:null})
    }
    return sourceState(s,{files:listing?.files,partial:listing?.partial,sessions:ids,
      turns:s.kind==='turn' && tracks.get(s.session)?.graph?tracks.get(s.session).turns:null})
  }
  const findChanges=(doc:Book)=>impacts(doc,check,path=>{
    const f=currentFile(path)
    return f?{kind:'file',path,mtime:f.mtimeMs,size:f.size,excerpt:'',digest:f.digest}:undefined
  })
  const changes=findChanges(book)
  const lab=()=>{
    const members=rows.filter(eligibleSession)
    const allowed=new Set(members.map(r=>r.sessionId))
    const doc=visibleBook(book,s=>s.kind==='file'||allowed.has(s.session))
    return {book:doc,changes:findChanges(doc),rows:members,turns:turns.filter(t=>allowed.has(t.session))}
  }
  const events=useMemo(()=>projectEvents(book,scenes,rows),[book,scenes,tracks,sessions])
  const edit=(change:(b:Book)=>Book)=>{
    try {
      if(!key || problem)throw Error(problem||'项目尚未就绪')
      writeBook(localStorage,key,project,change)
      read(n=>n+1);report('')
      return true
    } catch(e){report(e.name==='QuotaExceededError'?'本机空间不足，没有保存更改':e.message||'写入失败');return false}
  }
  const run=async(work:()=>Promise<void>)=>{
    if(busy)return
    wait(true);report('')
    try{await work()}catch(e){report(e.message||'操作失败')}finally{wait(false)}
  }
  const latest=useRef<typeof check>(null)
  useLayoutEffect(()=>{latest.current=check;return ()=>{latest.current=null}})
  const save=(sources:Source[],apply:(signed:(s:Source)=>Source)=>void|Promise<void>)=>run(async()=>{
    const files=sources.filter(s=>s.kind==='file')
    const found=await lookupFiles(files.map(s=>s.path),()=>!!latest.current)
    for(const [path,f] of found){
      if(!f || !latest.current || f.size>100*1024*1024)continue
      const r=await fileRequest({op:'probe',path})
      if(r.ok)found.set(path,{...f,mtimeMs:r.mtime,size:r.size,digest:r.digest})
      else found.set(path,null)
    }
    if(!latest.current)return
    if(files.some(s=>{
      const f=found.get(s.path)
      return !f || sourceState(s,{files:[f],sessions:ids,turns:null})!=='ok'
    })){
      reload()
      throw Error('引用文件已变化或无法核对，未保存。请确认版本并重新添加依据。')
    }
    if(sources.some(s=>latest.current(s)!=='ok'))throw Error('来源尚未核实，请刷新后重试')
    await apply(s=>s.kind==='file'?{...s,digest:found.get(s.path)?.digest}:s)
  })
  const frozen=(t:Turn)=>{
    if(t.session===current)return props.frozen.has(t.branch)
    try{return readFrozenBranches(localStorage.getItem(branchFreezeKey(root,t.session))).has(t.branch)}
    catch{return false}
  }
  const freeze=(t:Turn)=>{
    if(props.locked || check(t)!=='ok')return
    try {
      const value=!frozen(t)
      if(t.session===current)props.setFrozen(t.branch,value)
      else {
        const k=branchFreezeKey(root,t.session)
        const set=readFrozenBranches(localStorage.getItem(k))
        if(value)set.add(t.branch)
        else set.delete(t.branch)
        localStorage.setItem(k,JSON.stringify([...set]))
        read(n=>n+1)
      }
    }catch(e){report(e.message||'未能更新冻结状态')}
  }
  return {props,book,scenes,next,project,ids,name,turns,rows,listing,check,snapshot,include,
    fileRequest,events,changes,currentFile,scanning,lab,
    tasks:projectTasks(snapshot,current,ids,book.tasks),reload,busy,run,edit,save,freeze,frozen,
    error:problem||error,report,moreTracks:live.length>batch?()=>more(n=>n+12):null}
}
export type ProjectModel=ReturnType<typeof useResearch>
