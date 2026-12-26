import { useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { QuickState,QuickMode,QuickResult } from '../shared/quick'
import { identity,laterToday } from './lib/companion'
import { Icon } from './components/Icon'
import { Seal,Sky } from './components/Presence'
import './quick.css'

const modes=[['clip','pen','速记'],['ask','chat','提问'],['remind','proactive','提醒']] as const
const presets=[['10','10 分钟后'],['60','1 小时后'],['tomorrow','明早 9 点']] as const
const bridge=window.quick
// Only in this isolated renderer. Switching context replaces the capability
// token, but a return to the same channel can recover an unfinished note.
type Scratch={mode:QuickMode;project:string;text:string;files:File[];when:string}
const drafts=new Map<string,Scratch>()
function Palette({state:s}:{state:QuickState}){
  const [saved]=useState(()=>drafts.get(s.draftKey))
  const [mode,pick]=useState<QuickMode>(saved?.mode??'clip')
  const [project,choose]=useState(saved?.project??s.project)
  const [text,write]=useState(saved?.text??'')
  const [files,add]=useState<File[]>(saved?.files??[])
  const [when,at]=useState(()=>saved?.when??laterToday('10'))
  useLayoutEffect(()=>{
    drafts.delete(s.draftKey)
    if(!s.draftKey || (!text && !files.length))return
    drafts.set(s.draftKey,{mode,project,text,files,when})
    if(drafts.size>12)drafts.delete(drafts.keys().next().value)
  },[s.draftKey,mode,project,text,files,when])
  const [result,status]=useState<QuickResult>()
  const [waiting,setWaiting]=useState(false)
  const [over,hover]=useState(false)
  const [sent,sentQuestion]=useState('')
  const busy=useRef(false)
  const input=useRef<HTMLTextAreaElement>(null)
  const browse=useRef<HTMLInputElement>(null)
  const ask=mode==='ask',remind=mode==='remind'
  const target=ask?s.project:project
  const label=target || (s.session?'当前会话':'本机工作区')
  const name=identity(s.view)
  const error=(message:string)=>status({ok:false,message})
  const reason=ask?s.reason:!s.canSave?'正在确认工作区…':project && !s.projects.includes(project)?'请重新选择项目':
    remind && files.length?'设置提醒前请移除附件':remind && text.length>500?'提醒限 500 字':''
  const disabled=!!reason || waiting || (!text.trim() && (ask || remind || !files.length))
  const attach=(more:File[])=>{
    if(busy.current || !s.draftKey)return
    if(remind){error('提醒只支持文字');return}
    if(files.length+more.length>16){error('每次最多添加 16 个文件');return}
    add([...files,...more]);status(null)
  }
  useLayoutEffect(()=>{
    const focus=()=>input.current?.focus()
    focus()
    return bridge.onFocus(focus)
  },[])
  const save=async()=>{
    if(disabled || busy.current)return
    busy.current=true;setWaiting(true);status(null)
    try{
      const before=drafts.get(s.draftKey)
      const res=await bridge.submit({token:s.token,project:target,text,mode,at:remind?new Date(when).getTime():undefined},files)
      status(res)
      if(res.ok){
        if(drafts.get(s.draftKey)===before)drafts.delete(s.draftKey)
        if(ask)sentQuestion(text)
        write('');add([])
        if(remind)at(laterToday('10'))
      }
    }catch(e){error(e.message||'提交失败，请回工作台核对')}
    finally{busy.current=false;setWaiting(false);requestAnimationFrame(()=>input.current?.focus())}
  }
  const focus=()=>requestAnimationFrame(()=>input.current?.focus())
  return <div className="quick" data-view={s.view} data-mode={mode} data-over={over}
    onKeyDown={e=>{
      if(e.nativeEvent.isComposing || e.repeat)return
      if(e.ctrlKey && e.key==='Enter'){e.preventDefault();void save()}
    }}
    onDragOver={e=>{e.preventDefault();hover(true)}}
    onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget as Node))hover(false)}}
    onDrop={e=>{
      e.preventDefault();hover(false)
      if(waiting || !s.draftKey)return
      if(e.dataTransfer.files.length)attach(Array.from(e.dataTransfer.files))
      else {
        const value=e.dataTransfer.getData('text/plain')
        if(value){write(t=>t?t+'\n'+value:value);status(null)}
      }
      focus()
    }}>
    <header>
      <Sky view={s.view}/><Seal view={s.view} size={39} active={s.status==='执行中'}/>
      <div><strong>{name}</strong><small>{s.status}</small></div>
      <div className="spacer"/>
      <button aria-label="查看提醒" title="陪伴与提醒" onClick={()=>bridge.control('agenda')}><Icon name="proactive" size={17}/>
        {!!s.count && !s.quiet && <b>{s.count}</b>}</button>
      <button aria-label="打开工作台" title="打开工作台" onClick={()=>bridge.control('home')}><Icon name="external" size={16}/></button>
      <button aria-label="收起随手记" title="收起 · Esc" onClick={()=>bridge.control('hide')}><Icon name="close" size={19}/></button>
    </header>
    <div className="modes">{modes.map(([id,icon,title])=><button key={id} data-mode={id} aria-pressed={mode===id}
      disabled={waiting} onClick={()=>{
        if(id==='remind' && new Date(when).getTime()<=Date.now())at(laterToday('10'))
        pick(id);status(null);focus()
      }}><Icon name={icon} size={16}/>{title}</button>)}
      <div className="spacer"/>
      {ask?<span className="target" title={s.session+' · '+s.branch}><Icon name="branch" size={14}/><span>{s.session||'当前会话'} · {s.branch==='main'?'主干':s.branch}</span></span>:
        <label className="target"><Icon name="projects" size={15}/>
          <select aria-label="目标项目" disabled={waiting} value={project} onChange={e=>{choose(e.target.value);status(null)}}>
            {!s.project && <option value="">{s.session?'当前会话':'本机工作区'}</option>}
            {project && !s.projects.includes(project) && <option disabled value={project}>原项目不可用</option>}
            {s.projects.map(p=><option key={p} value={p}>{p}</option>)}
          </select>
        </label>}
    </div>
    <section>
      {ask && sent && <div className="answer"><b>{sent}</b><p>{s.answer || (s.status==='等待审批'?'请在工作台处理审批':s.status==='执行中'?'正在处理…':'已提交，请在工作台查看进展。')}</p></div>}
      <textarea ref={input} spellCheck={false} aria-label="随手记内容" value={text} disabled={waiting || !s.draftKey} maxLength={remind?500:100000}
        placeholder={ask?(s.view==='prts'?'想请我做什么？':'有什么值得一起推敲？'):remind?'想在什么时候，提醒自己做什么？':
          s.view==='prts'?'记下一个想法，或把资料拖到这里…':'留下一段想法，或一个尚未解开的疑问…'}
        onChange={e=>{write(e.target.value);status(null)}} onPaste={e=>{
          if(e.clipboardData.files.length){e.preventDefault();attach(Array.from(e.clipboardData.files))}
        }}/>
      {!!files.length && <div className="files">{files.map((f,i)=><button key={i} title={'移除 '+f.name} disabled={waiting}
        onClick={()=>add(files.filter((_,index)=>i!==index))}><Icon name="files" size={14}/><span>{f.name}</span><Icon name="close" size={13}/></button>)}</div>}
      {remind?<div className="times">
        <input type="datetime-local" aria-label="提醒时间" value={when} onChange={e=>{at(e.target.value);status(null)}} disabled={waiting}/>
        {presets.map(([id,title])=><button key={id} disabled={waiting} onClick={()=>{at(laterToday(id));status(null)}}>{title}</button>)}
      </div>:<div className="materials">
        <input type="file" ref={browse} hidden multiple onChange={e=>{attach(Array.from(e.target.files));e.target.value=''}}/>
        <button aria-label="添加文件" disabled={waiting || !s.draftKey} onClick={()=>browse.current?.click()}><Icon name="attach" size={16}/>添加文件</button>
        <small>{files.length?(ask?'附件随问题发送':target?'文件将导入所选项目':'外部文件将导入工作区'):'支持拖入文件和粘贴图片'}</small>
        <div className="spacer"/>
        {text && <small>{text.length} 字</small>}
      </div>}
    </section>
    <footer>
      <div className="hint" role="status" data-error={result?!result.ok:!!reason} title={result?.message||reason||label}>
        {result?.ok && <Icon name="check" size={15}/>}
        <span>{(result?.ok && ask && s.answer?'已收到回复 · 可在工作台查看全文':result?.message) || reason || (ask?'直接发送到当前分支 · '+label:remind?
          (s.quiet?'静默中，到期后可在提醒面板查看':'仅在桌面运行且当前人格启用时提醒'):'仅存到思考暂存区，不发送给模型')}</span>
      </div>
      <button data-quick-submit disabled={disabled} onClick={save}>
        {waiting?'处理中…':ask?'发送问题':remind?'设置提醒':'放入暂存区'}<kbd>Ctrl ↵</kbd>
      </button>
    </footer>
    {over && <div className="drop">松开放入随手记</div>}
  </div>
}

const root=createRoot(document.getElementById('root'))
bridge.onState(s=>root.render(s?<Palette key={s.token} state={s}/>:null))
window.addEventListener('keydown',e=>{
  if(e.key==='Escape' && !e.isComposing && !e.defaultPrevented){e.preventDefault();bridge.control('hide')}
})
