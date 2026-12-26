import {useEffect,useRef,useState} from 'react'
import {isPhoto} from '../lib/lifeJournal'
import {Icon} from './Icon'

export function LocalMedia({blob}:{blob:Blob}){
  const [url,set]=useState('')
  const [error,fail]=useState(false)
  const [big,expand]=useState(false)
  useEffect(()=>{
    const address=URL.createObjectURL(blob)
    set(address);fail(false)
    return ()=>URL.revokeObjectURL(address)
  },[blob])
  if(!url)return null
  if(error)return <small>无法预览此格式，请检查原文件。</small>
  if(!isPhoto(blob))return <audio aria-label="生活语音" controls preload="metadata" src={url} onError={()=>fail(true)}/>
  return <button type="button" className="lf-photo" aria-expanded={big} title={big?'收起照片':'查看照片'} onClick={()=>expand(!big)}>
    <img loading="lazy" alt="生活照片" src={url} onError={()=>fail(true)}/></button>
}

// The only microphone request follows a direct press. Release a late
// permission result, a stopped recorder, and any live track on unmount.
export function Recorder({add,locked,recording,warn}:{add:(blob:Blob)=>void;locked:boolean;recording:(v:boolean)=>void;warn:(s:string)=>void}){
  const [state,set]=useState<'idle'|'asking'|'recording'|'stopping'>('idle')
  const [time,tick]=useState(0)
  const generation=useRef(0),rec=useRef<MediaRecorder>(null),timer=useRef<number>(null)
  const release=()=>{
    clearInterval(timer.current)
    if(rec.current?.state==='recording')rec.current.stop()
    rec.current?.stream.getTracks().forEach(track=>track.stop())
    rec.current=null
  }
  useEffect(()=>()=>{generation.current++;release()},[])
  const finish=()=>{release();set('idle');recording(false)}
  const cancel=()=>{generation.current++;finish()}
  const stop=()=>{set('stopping');release()}
  const begin=async()=>{
    const id=++generation.current
    recording(true);set('asking');warn('')
    let stream:MediaStream
    try{
      stream=await navigator.mediaDevices.getUserMedia({audio:true,video:false})
      if(id!==generation.current){stream.getTracks().forEach(t=>t.stop());return}
      const recorder=new MediaRecorder(stream)
      rec.current=recorder
      const chunks:Blob[]=[]
      recorder.ondataavailable=e=>{if(e.data.size)chunks.push(e.data)}
      recorder.onerror=()=>{
        if(id!==generation.current)return
        cancel();warn('录音中断，请重试或添加语音文件')
      }
      recorder.onstop=()=>{
        if(id!==generation.current)return
        finish()
        if(chunks.length)add(new Blob(chunks,{type:recorder.mimeType||'audio/webm'}))
        else warn('没有录到声音，请重试')
      }
      recorder.start(1000);set('recording');tick(0)
      const start=Date.now()
      timer.current=window.setInterval(()=>{
        const elapsed=Math.floor((Date.now()-start)/1000);tick(elapsed)
        if(elapsed>=300)stop()
      },500)
    }catch{
      stream?.getTracks().forEach(t=>t.stop())
      if(id!==generation.current)return
      finish();warn('未获得麦克风或录音不可用。可改用「添加语音」。')
    }
  }
  return state==='idle'?<button type="button" className="btn" data-lf-record disabled={locked} onClick={begin}><Icon name="voice" size={15}/>录音</button>:
    <div className="lf-row lf-recording"><span role="status">{state==='asking'?'等待麦克风授权':state==='stopping'?'正在保存录音':'录音中 · '+time+' 秒'}</span>
      {state==='recording'&&<button type="button" className="btn" data-lf-stop onClick={stop}>停止</button>}
      <button className="link" type="button" onClick={cancel}>放弃录音</button></div>
}
