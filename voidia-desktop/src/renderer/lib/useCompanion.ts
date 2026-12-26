import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { validateQuick, type QuickState, type QuickRequest, type QuickResult } from '../../shared/quick'
import { agendaKey, collect, changeCue, dueAlerts, liveFlash, needsConfirmation, plan, readAgenda, saveAgenda, stampDue, type Agenda, type Cue } from './companion'
import {lifeKey,lifeCues} from './life'
import {usePlanner} from './useLife'
import { sessionName, type useWorkspace } from './workspace'
import type { useComms } from './useComms'
import { navigationDialog, type DeskState } from './useDesk'
import { addClips, deskKey, type ClipInput } from './workbench'
import { readBook, researchKey } from './research'
import { activeWorkspace, type SessionRow } from './projects'
import {reviewSignals,type Directory} from './atlas'
import { branchFreezeKey, readFrozenBranches } from './neuralView'

type Work=ReturnType<typeof useWorkspace>
type Channel=ReturnType<typeof useComms>
type Props={ws:Work;comms:Channel;desk:DeskState;project?:string;root?:string;projects:string[];directory?:Directory
  current?:SessionRow;refresh:()=>void;focus:boolean;hubOpen:boolean;go:(row:Cue)=>void}

function useAgenda(key:string){
  const [revision,refresh]=useState(0)
  const {agenda,issue}=useMemo(()=>{
    try{return {agenda:readAgenda(key?localStorage.getItem(key):null),issue:''}}
    catch(e){return {agenda:readAgenda(null),issue:e.message}}
  },[revision,key])
  const latest=useRef(key)
  useLayoutEffect(()=>{latest.current=key},[key])
  const edit=useCallback((change:(a:Agenda)=>Agenda)=>{
    if(latest.current!==key)throw Error('人格已切换，请重新打开提醒')
    try{saveAgenda(localStorage,key,change);refresh(n=>n+1)}
    catch(e){throw Error(e.name==='QuotaExceededError'?'本机空间不足，没有保存提醒':e.message)}
  },[key])
  return {agenda,issue,edit}
}

function useClock(){
  const [now,tick]=useState(Date.now)
  useEffect(()=>{
    const update=()=>tick(Date.now())
    // Re-evaluate after sleep and wall-clock changes even for distant reminders.
    window.addEventListener('focus',update)
    return ()=>window.removeEventListener('focus',update)
  },[])
  return {now,tick}
}

export function useCompanion(props:Props){
  const {ws,comms,desk,project,root,projects,current,refresh,focus,hubOpen,go}=props
  const {link,view,sessionId,phase,changing,notify,data,confirmedAt,refreshSignals}=ws
  const branch=comms.branchId
  const online=link==='up', awaiting=phase==='awaiting-approval'
  const ready=!!desk.scope && (!online || (data.persona?.active===view || (data.persona?.active===null && view==='prts')) &&
    (!data.persona.currentSessionId || sessionId===data.persona.currentSessionId))
  const key=agendaKey(ready?desk.scope:null,view)
  const {agenda,issue,edit}=useAgenda(key)
  const [open,setOpen]=useState(false)
  const [hotkey,setHotkey]=useState('')
  const [flash,alert]=useState<{key:string;rows:Cue[]}>(null)
  const [answer,track]=useState<{token:string;turnId:string}>(null)
  const bookKey=ready && online && researchKey(desk.scope,view,project)
  const {findings,problem}=useMemo(()=>{
    try{return {findings:bookKey?readBook(localStorage.getItem(bookKey),project).findings:[],problem:''}}
    catch(e){return {findings:[],problem:e.message}}
  },[bookKey,hubOpen,open])
  const proactive=online && (!data.proactive?.activePersona || data.proactive.activePersona===view)?data.proactive:null
  const budget=proactive?.silenceBudget
  const handoff=proactive?.returnHandoff
  const next=ready?desk.doc.next || desk.doc.scenes[0]?.next || '':''
  const reviews=useMemo(()=>{
    if(!ready || !project || !props.directory || hubOpen)return []
    try{return reviewSignals(localStorage,props.directory,project)}catch{return []}
  },[ready,project,props.directory,open,hubOpen])
  const {now,tick}=useClock()
  const planner=usePlanner(ready?lifeKey(desk.scope,view):null)
  const facts=useMemo(()=>({handoff,project,next,findings,reviews,life:lifeCues(planner.book,now)}),
    [handoff,project,next,findings,reviews,planner.book,now])
  const {current:rows,upcoming}=useMemo(()=>collect(view,facts,agenda,now),[view,facts,agenda,now])
  // Remember a confirmed focus period across a dropped connection.
  const lastSilent=useRef(false)
  useLayoutEffect(()=>{if(budget)lastSilent.current=budget.focusSilent===true},[budget])
  const silent=budget?.focusSilent??lastSilent.current
  const quiet=!!(agenda.muted || silent || focus)
  const first=rows[0]
  const headline=first?.at?'提醒已到期':first?.target==='atlas'?'引用待复核':first?.target==='task'?'任务'+first.label:first?.target==='proactive'?'有新边注':
    first?.target==='findings'?'结论'+first.label:first?.target==='next'?'有下一步':first?.target==='kb'?'知识待复核':first?.target==='explore'?'后台需关注':''
  const status=awaiting?'等待审批':!online?'离线速记':phase==='running'?'执行中':changing?'同步中':
    quiet?'专注静默':view==='prts'?'陪你推进':'陪你审阅'
  const railStatus=online && !changing && phase==='idle' && !quiet && headline?headline:status
  const blocked=!!(awaiting || changing || hubOpen || !ready || issue || (online && !proactive))
  useEffect(()=>{
    const allowed=budget?.nextAllowedAtMs
    const next=Math.min(upcoming[0]?.at||Infinity,allowed>now?allowed:Infinity,now+60000)
    const timer=setTimeout(()=>tick(Date.now()),Math.min(60000,Math.max(1,next-Date.now())))
    return ()=>clearTimeout(timer)
  },[now,upcoming,budget,tick])
  useEffect(()=>{
    if(!key || !ready || awaiting)setOpen(false)
  },[key,ready,awaiting])
  useEffect(()=>{
    if(!flash)return
    const timer=setTimeout(()=>alert(null),9000)
    return ()=>clearTimeout(timer)
  },[flash])
  useEffect(()=>{
    if(quiet || blocked || !rows.some(row=>row.at)){
      window.voidia?.alertDue?.(0)
      alert(null)
      return
    }
    if(navigationDialog() && !open)return
    // Recheck timed Owner rows only when their deadline arrives. This avoids
    // signalling cancelled intents from a stale snapshot without a poll loop.
    if(rows.some(r=>needsConfirmation(r,confirmedAt)))refreshSignals()
    const due=dueAlerts(rows,agenda,{focus,blocked,budget,confirmedAt},now)
    if(!due.length)return
    try{
      let unsent:Cue[]=[]
      edit(a=>{
        unsent=dueAlerts(due,a,{focus,blocked,budget,confirmedAt},now)
        return stampDue(a,unsent)
      })
      if(!unsent.length || open)return
      alert({key,rows:unsent})
      window.voidia?.alertDue?.(unsent.length)
    }catch(e){notify(e.message)}
  },[key,rows,agenda,quiet,blocked,focus,budget,now,open,edit,notify,confirmedAt,refreshSignals])
  const reveal=useCallback(()=>{
    if(navigationDialog() || awaiting){notify('请先完成当前操作，再查看提醒');return}
    alert(null);window.voidia?.alertDue?.(0);setOpen(true)
  },[awaiting,notify])
  useEffect(()=>{
    return window.voidia?.onPush(p=>{if(p.type==='desktop-action' && p.action==='open-companion')reveal()})
  },[reveal])
  useEffect(()=>{window.voidia?.quickHotkey?.().then(setHotkey).catch(()=>{})},[])
  const canSave=!!key && !!desk.key
  const frozen=comms.frozenBranches.has(branch)
  const reason=!online?'连接后可提问':!canSave || !sessionId?'请先在工作台打开会话':
    frozen?'当前分支已冻结':awaiting?'请在工作台处理审批':phase!=='idle' || comms.phase!=='idle' || changing?'请等待当前操作结束':
    comms.driftBlock?'请先在工作台确认磁盘变化':''
  const token=useMemo(()=>crypto.randomUUID(),[view,key,desk.key,root,project,sessionId,branch])
  const result=answer?.token===token && comms.items.findLast(r=>r.role==='assistant' && r.done && r.branchId===branch && r.turnId===answer.turnId)
  const snapshot:QuickState={token,view,session:!ready?'':current?sessionName(current).slice(0,90):sessionId?'当前会话':'',branch,
    draftKey:canSave?JSON.stringify([view,sessionId,branch,project]):'',
    project:ready?project||'':'',projects:online && ready?projects:[],status,canSave,canAsk:!reason,reason,count:rows.length,quiet,
    ...(result?{answer:result.text.slice(0,6000)+(result.text.length>6000?'…':'')}:{})}
  const encoded=JSON.stringify(snapshot)
  useLayoutEffect(()=>{window.voidia?.quickState?.(snapshot)},[encoded])
  const latest=useRef(snapshot)
  useLayoutEffect(()=>{latest.current=snapshot})
  useLayoutEffect(()=>window.voidia?.onQuick?.(async(raw):Promise<QuickResult>=>{
    let imported=0
    try{
      const check=()=>{
        if(latest.current.token!==token)throw Error('工作区已变化，请重新核对')
        if(raw.mode==='ask' && navigationDialog())throw Error('请先处理工作台中的对话框')
        return validateQuick(latest.current,raw)
      }
      const req=check()
      const {mode,text,project:name}=req
      if(name || mode==='ask'){
        const catalog=await window.voidia.projects()
        check()
        const live=activeWorkspace(localStorage,catalog.root,catalog.names,current?[current]:[])
        if(catalog.root!==root || (name && !live.projectNames.includes(name)) ||
          (mode==='ask' && (live.projectById.get(sessionId)!==project || readFrozenBranches(localStorage.getItem(branchFreezeKey(root,sessionId))).has(branch))))
          throw Error('项目、会话或分支状态已变化，请刷新工作台')
      }
      const label=name || (sessionId?'当前会话':'本机工作区')
      if(mode==='remind'){
        edit(a=>plan(a,text,req.at,name))
        return {ok:true,message:'已设本机提醒 · '+new Date(req.at).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})}
      }
      const target=mode==='clip' && name?{targetRelDir:name}:undefined
      const files=await importFiles(req,target,n=>{imported+=n},check)
      check()
      if(imported)refresh()
      if(mode==='ask'){
        const reply=await ws.submit(text,files.map(f=>({name:f.name,path:f.absPath,kind:f.kind==='image'?'image':'file',mimeType:f.mime})),
          {expectedSession:sessionId,...(branch!=='main'?{branch}:{})}) as {sessionId?:string;turnId?:string}
        if(reply?.sessionId===sessionId && reply.turnId)track({token,turnId:reply.turnId})
        return {ok:true,message:'已发到当前对话，可在工作台查看进展'}
      }
      const clips:ClipInput[]=files.map(f=>({kind:'file',title:f.name.slice(0,240),path:f.relPath,text:''}))
      if(text.trim())clips.unshift({kind:'text',title:text.trim().split('\n')[0].slice(0,60),text})
      const destination=name?deskKey(desk.scope,view,name,sessionId):desk.key
      if(!desk.edit(d=>({...d,clips:addClips(d.clips,clips)}),destination))throw Error('暂存失败，请在工作台核对存储状态')
      return {ok:true,message:'已放入「'+label+'」的思考暂存区'}
    }catch(e){return {ok:false,message:(imported?'已导入 '+imported+' 个文件，请先核对。':'')+(e.message||'操作失败')}}
  }),[token,ws.submit,edit,desk.edit,current,refresh])
  const change=(r:Cue,action:'later'|'dismiss'|'now')=>{
    try{edit(a=>changeCue(a,r,action));alert(null)}
    catch(e){notify(e.message)}
  }
  return {view,open,reveal,close:()=>setOpen(false),key,ready,status,railStatus,quiet,focus,silent,projects:online?projects:[],
    flash:flash?.key===key && !quiet && !blocked&&flash?liveFlash(flash.rows,rows):null,hideFlash:()=>alert(null),
    toggleQuiet:()=>{try{edit(a=>({...a,muted:!a.muted}))}catch(e){notify(e.message)}},
    planner,now,agenda,rows,upcoming,change,issue:issue||problem||planner.issue,hotkey,project,findings,
    switchView:()=>ws.mutate('persona.switch',{preset:view==='prts'?'priestess':'prts'},err=>{
      if(err)notify(err)
    }),
    locked:!online || !sessionId || changing || phase!=='idle',
    go:(row:Cue)=>{setOpen(false);go(row)},quick:()=>window.voidia?.showQuick?.()}
}
export type Companion=ReturnType<typeof useCompanion>

async function importFiles(req:QuickRequest,target:{targetRelDir:string},count:(n:number)=>void,check:()=>void){
  const files=[]
  if(req.paths.length){
    const result=await window.voidia.stageFiles(req.paths,target)
    count(result.files?.length||0)
    if(!result.ok || result.errors?.length || result.files?.length!==req.paths.length)
      throw Error(result.errors?.join(' · ')||result.error||'文件无法导入')
    files.push(...result.files)
  }
  if(req.image){
    check()
    const result=await window.voidia.saveClipboardImage({...req.image,...target})
    if(!result.ok || !result.file)throw Error(result.error||'粘贴的图片无法导入')
    files.push(result.file)
    count(1)
  }
  return files
}
