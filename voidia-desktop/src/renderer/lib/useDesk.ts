import {createContext,useCallback,useLayoutEffect,useMemo,useRef,useState} from 'react'
import {addClips,deskKey,readDesk,saveDesk,type CanvasView,type ClipInput,type Location,type ProjectDesk,type Scene} from './workbench'

export const CaptureContext=createContext<(clip:ClipInput)=>void>(null)
// An inline reader in a split is a sibling of the canvas, not a modal.
export function navigationDialog() {
  return document.querySelector('dialog:modal') ?? document.querySelector('dialog[open]:not(.desk-pane .file-look)')
}
export function useDesk(scope:string,persona:string,project:string|undefined,session:string,notify:(text:string)=>void) {
  const local=!!scope && !session
  const key=local?JSON.stringify(['voidia.desk.local.v1',scope,persona]):deskKey(scope,persona,project,session)
  const [version,refresh]=useState(0)
  const [showTray,setTray]=useState(false)
  const [showTools,setTools]=useState(false)
  const [enabled,setEnabled]=useState(false)
  const [restore,setRestore]=useState<Scene>(null)
  const file=useRef<Location>(null)
  const files=useRef<Location[]>([])
  const canvas=useRef<CanvasView>(null)
  const [issue,setIssue]=useState('')
  // Read the new scope synchronously so a render during a switch cannot
  // expose the previous project's notes or selections.
  const {doc,error}=useMemo(()=>{
    try {return {doc:readDesk(key?localStorage.getItem(key):null),error:''}}
    catch {return {doc:readDesk(null),error:'本机工作台读取失败，已保留原记录'}}
  },[version,key])
  const latest=useRef(key)
  latest.current=key
  useLayoutEffect(()=>{
    setIssue('')
    setTray(false)
    setTools(false)
    setEnabled(false)
    setRestore(null)
    const update=(e:StorageEvent)=>{if(e.key===key || e.key===null) refresh(n=>n+1)}
    window.addEventListener('storage',update)
    return ()=>window.removeEventListener('storage',update)
  },[key])
  const edit=useCallback((change:(s:ProjectDesk)=>ProjectDesk,otherKey?:string)=>{
    if(!key || latest.current!==key) {notify('工作区或项目已变化，请重新选择');return false}
    try {
      saveDesk(localStorage,otherKey??key,change)
      setIssue('')
      refresh(n=>n+1)
      return true
    } catch(err) {
      const message=err?.name==='QuotaExceededError'?'本机空间不足，操作未保存':err.message || '无法保存工作台'
      setIssue(message)
      notify(message)
      return false
    }
  },[key,notify])
  const add=useCallback((inputs:ClipInput[])=>{
    if(!inputs.length) return false
    const ok=edit(s=>({...s,clips:addClips(s.clips,inputs)}))
    if(ok) notify(inputs.length===1?'已放入思考暂存区':'已暂存 '+inputs.length+' 项')
    return ok
  },[edit,notify])
  const capture=useCallback((item:ClipInput)=>{add([item])},[add])
  return {doc,key,project:local?'本机工作区':project,session,scope,persona,notify,edit,add,capture:key?capture:null,
    issue:error||issue,showTools,setTools,showTray,setTray,enabled,setEnabled,
    file,files,canvas,restore,setRestore}
}
export type DeskState=ReturnType<typeof useDesk>
