import {useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react'
import {readLife,writeLife,type Life} from './life'
import {readMoments,writeMoment,type Moment} from './lifeJournal'

export function usePlanner(key:string){
  const [version,reload]=useState(0)
  const latest=useRef(key)
  useLayoutEffect(()=>{latest.current=key;return ()=>{latest.current=null}},[key])
  const {book,issue}=useMemo(()=>{
    try{return {book:readLife(key?localStorage.getItem(key):null),issue:''}}
    catch(e){return {book:readLife(null),issue:e.message}}
  },[key,version])
  useEffect(()=>{
    const changed=(e:StorageEvent)=>{if(!e.key||e.key===key)reload(v=>v+1)}
    window.addEventListener('storage',changed)
    return ()=>window.removeEventListener('storage',changed)
  },[key])
  const edit=useCallback((change:(b:Life)=>Life)=>{
    if(!key||latest.current!==key)throw Error('生活空间已切换，请重新打开')
    try{writeLife(localStorage,key,change);reload(v=>v+1)}
    catch(e){throw Error(e.name==='QuotaExceededError'?'本机空间不足，未保存更改':e.message)}
  },[key])
  return {key,book,issue,edit}
}
export type Planner=ReturnType<typeof usePlanner>

// Media are requested only by the timeline, the daily page, or the explicit
// personal-memory view. Old results never paint under a different identity.
export function useMoments(key:string){
  const [state,show]=useState<{key:string;list:Moment[];error?:string}>()
  const [version,read]=useState(0)
  const refresh=()=>read(n=>n+1)
  useEffect(()=>{
    if(!key)return
    let live=true
    readMoments(key).then(list=>{if(live)show({key,list})}).catch(e=>{if(live)show({key,list:[],error:e.message})})
    return ()=>{live=false}
  },[key,version])
  const save=async(v:Moment,remove=false)=>{
    try{await writeMoment(key,v,remove);refresh()}
    catch(e){throw Error(e.name==='QuotaExceededError'?'本机空间不足，未保存生活片段':e.message)}
  }
  return {save,refresh,list:state?.key===key?state?.list??[]:[],error:state?.key===key?state?.error:'',loading:!!key&&state?.key!==key}
}
