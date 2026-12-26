import {useLayoutEffect,useRef,useState} from 'react'
import {preset,presetNames,togglePanel,type Preset,type Panel,type Layout,type Scene} from '../lib/workbench'
import type {DeskState} from '../lib/useDesk'
import {Icon} from './Icon'
import {labels} from './DeskPanels'

const descriptions={research:'文件、画布、笔记',reading:'文件与批注',create:'白板与灵感',focus:'单项工作',daily:'总览与安排'}
export function DeskManager({desk,current,layout,apply,save,resume,blocked,canRestore,basic}:{
  desk:DeskState;current:string;layout:Layout;apply:(l:Layout,reset:boolean,keepOpen?:boolean)=>void;save:(title:string,next:string)=>boolean
  resume:(s:Scene)=>Promise<void>;blocked:boolean;canRestore:(s:Scene)=>boolean;basic:()=>void
}) {
  const modal=useRef<HTMLDialogElement>(null)
  const [title,name]=useState('')
  const [next,write]=useState(desk.doc.next)
  const [saving,form]=useState(false)
  const [remove,confirm]=useState('')
  const [pending,setPending]=useState(false)
  const [error,setError]=useState('')
  const {scenes}=desk.doc
  const close=()=>desk.setTools(false)
  useLayoutEffect(()=>{
    const d=modal.current
    d.showModal()
    return ()=>d.close()
  },[])
  return <dialog ref={modal} className="desk-manager" aria-label="工作台布局与现场管理"
    onCancel={e=>{e.preventDefault();if(!pending)close()}} onClick={e=>{
      if(e.target!==modal.current || pending) return
      const r=modal.current.getBoundingClientRect()
      if(e.clientX<r.left || e.clientX>r.right || e.clientY<r.top || e.clientY>r.bottom) close()
    }}>
    <header><Icon name="desk" size={20}/><h2>工作台</h2>
      <span className="truncate">{desk.project||'未分组'}　/　{current}</span>
      <button className="icon-btn" aria-label="关闭" disabled={pending} onClick={close}><Icon name="close"/></button>
    </header>
    <div className="manager-body">
      {!saving && <fieldset disabled={pending}>
        <div className="manager-title"><b>选择布局</b>
          {layout?<button className="link" onClick={()=>{basic();close()}}>回到默认布局</button>:
            desk.doc.layout && <button className="link" onClick={()=>apply(desk.doc.layout,false)}>上次布局 · {presetNames[desk.doc.layout.name]}</button>}
        </div>
        <div className="preset-list">
          {(Object.keys(presetNames) as Preset[]).map(id=><button key={id} data-preset={id}
            aria-pressed={layout?.name===id} onClick={()=>apply(preset(id),true)}>
            <span className="panel-mock" aria-hidden="true">{preset(id).panels.map(p=><i key={p}/>)}</span>
            <strong>{presetNames[id]}</strong><small>{descriptions[id]}</small>
          </button>)}
        </div>
        {layout && <>
          <div className="manager-custom">
            <div>{(Object.keys(labels) as Panel[]).map(p=><button key={p} aria-pressed={layout.panels.includes(p)}
              disabled={layout.panels.length===1 && layout.panels.includes(p)}
              onClick={()=>apply(togglePanel(layout,p),false,true)}>{labels[p]}</button>)}</div>
            <div>{(['rows','cols','tabs'] as const).map((a,i)=><button key={a} aria-pressed={layout.axis===a}
              onClick={()=>apply({...layout,axis:a},false,true)}>{['上下拆分','左右拆分','合为标签'][i]}</button>)}</div>
          </div>
          <small className="manager-hint">面板与拆分调整实时生效，可连续组合后关闭。</small>
        </>}
      </fieldset>}
      <div className="manager-title"><b>{saving?'保存工作现场':'工作现场'}</b>
        {!saving && <button className="btn primary" disabled={pending || blocked} aria-label="保存工作现场" onClick={()=>{
          name(current.slice(0,60));form(true);confirm('')
        }}><Icon name="snapshot" size={15}/>保存当前现场</button>}
      </div>
      {saving?<form onSubmit={e=>{e.preventDefault()
        if(title.trim() && save(title.trim(),next.trim())) form(false)}}>
        <label>现场名称<input aria-label="现场名称" maxLength={80} autoFocus onFocus={e=>e.target.select()} value={title}
          placeholder="例如　第一轮样片复测" onChange={e=>name(e.target.value)}/></label>
        <label>继续时提醒我<textarea rows={3} maxLength={2000} placeholder="留下下一步要做的事…" value={next} onChange={e=>write(e.target.value)}/></label>
        <p>保存布局、阅读位置、会话分支、画布视角和笔记副本。文件与白板沿用最新版本，草稿不会写入现场。</p>
        <footer><button type="button" className="btn" onClick={()=>form(false)}>取消</button>
          <button className="btn primary" data-scene-save disabled={blocked || !title.trim()}>保存</button></footer>
      </form>:!scenes.length?<div className="scene-empty"><Icon name="clock"/>还没有现场。保存一次，下次可回到同一份文件和画布位置。</div>:
        <div className="scene-list">{scenes.map(s=><div key={s.id} className="scene-row">
          <Icon name="clock" size={17}/>
          <div><b>{s.title}</b>
            <small>{new Date(s.time).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})}
              {'　·　'}{s.layout?presetNames[s.layout.name]:'默认'}　·　{s.branch==='main'?'主干':s.branch}
              {s.session!==desk.session?'　·　将切换会话':''}</small>
            {s.file?.path && <small>{s.file.path}{s.file.page?' · 第 '+s.file.page+' 页':''}</small>}
            {!!s.files?.length && s.files.length>1 && <small>共 {s.files.length} 个文件标签</small>}
            {s.next && <p>{s.next}</p>}
            {!!s.notes && <details><summary>保存时的笔记</summary><p>{s.notes}</p>
              <button className="link" onClick={()=>desk.capture({kind:'text',title:s.title+' · 历史笔记',text:s.notes})}>放入暂存区</button>
            </details>}
          </div>
          {remove===s.id?<><button className="link" onClick={()=>confirm('')}>取消</button>
            <button className="btn danger" onClick={()=>desk.edit(d=>({...d,scenes:d.scenes.filter(x=>x.id!==s.id)}))}>确认删除</button></>:
            <><button data-scene-restore className="btn" disabled={pending || blocked || !canRestore(s)}
              title={!canRestore(s)?'原会话不可用或已移出当前项目':'恢复现场'} onClick={async()=>{
                setPending(true);setError('')
                try{await resume(s)} catch(e){setError(e.message)} finally{setPending(false)}
              }}>{canRestore(s)?'恢复':'不可用'}</button>
            <button className="icon-btn" title="删除现场记录" aria-label="删除现场记录" disabled={pending} onClick={()=>confirm(s.id)}><Icon name="trash" size={15}/></button></>}
        </div>)}</div>}
      {(error || desk.issue) && <p role="alert" className="danger">{error || desk.issue}</p>}
    </div>
  </dialog>
}
