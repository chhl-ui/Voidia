import {Fragment,useContext,useEffect,useLayoutEffect,useRef,useState} from 'react'
import {AtlasContext} from '../lib/atlasContext'
import {type HubSeed,type Source,type Turn} from '../lib/research'
import {PROJECT_HUB_TABS} from '../lib/shortcuts'
import {useResearch,type ProjectProps} from '../lib/useResearch'
import {ProjectDecisions} from './ProjectDecisions'
import {ProjectFindings} from './ProjectFindings'
import {ProjectHome} from './ProjectHome'
import {SourceDialog} from './ProjectSources'
import {ProjectTimeline} from './ProjectTimeline'
import {ProjectAssets} from './ProjectAssets'
import {ProjectImpact} from './ProjectImpact'
import {ProjectLab} from './ProjectLab'
import {ProjectStudies} from './ProjectStudies'
import {ProjectHealth} from './ProjectHealth'
import {Icon} from './Icon'
import './projectHub.css'
import './projectHistory.css'
import './researchLab.css'
import './experiments.css'

type View=Omit<HubSeed,'project'> & {id?:string}

export function ProjectHub(props:ProjectProps) {
  const m=useResearch(props)
  const atlas=useContext(AtlasContext)
  const ref=useRef<HTMLDialogElement>(null)
  const body=useRef<HTMLDivElement>(null)
  const navRef=useRef<HTMLDivElement>(null)
  const [view,move]=useState<View>(props.seed)
  const [preview,setPreview]=useState<{source:Source;usePage?:(page:number)=>void;archived?:boolean}>()
  const inspect=(source:Source,usePage?:(page:number)=>void,archived=false)=>setPreview({source,usePage,archived})
  const [editing,draft]=useState(!!props.seed.source)
  const [leave,discard]=useState<View|'close'>()
  useLayoutEffect(()=>{
    const modal=ref.current
    modal.showModal()
    return ()=>modal.close()
  },[])
  useLayoutEffect(()=>{
    body.current?.scrollTo(0,0)
    body.current?.focus({preventScroll:true})
    navRef.current?.querySelector<HTMLElement>('[data-ph-tab="'+view.tab+'"]')?.scrollIntoView({inline:'nearest',block:'nearest'})
  },[view,editing])
  const change=(v:View|'close',force=false)=>{
    if(m.busy)return
    if(editing && !force){discard(v);return}
    if(v==='close'){props.close();return}
    discard(null);draft(!!v.source);m.report('');move(v)
  }
  useEffect(()=>{
    const onKey=(e:KeyboardEvent)=>{
      if(e.isComposing || e.repeat || preview || leave || m.busy) return
      const openDialogs=document.querySelectorAll('dialog[open]')
      if(openDialogs.length && openDialogs[openDialogs.length-1]!==ref.current) return
      if(!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
      if(e.target instanceof HTMLElement && (e.target.isContentEditable || ['INPUT','TEXTAREA','SELECT'].includes(e.target.tagName))) return
      if(e.key>='1' && e.key<='9'){
        const item=PROJECT_HUB_TABS[Number(e.key)-1]
        if(item && item.id!==view.tab){ e.preventDefault(); change({tab:item.id}) }
        return
      }
      if(e.key==='[' || e.key===']'){
        const idx=PROJECT_HUB_TABS.findIndex(t=>t.id===view.tab)
        if(idx>=0){
          e.preventDefault()
          const next=PROJECT_HUB_TABS[(idx+(e.key===']'?1:-1)+PROJECT_HUB_TABS.length)%PROJECT_HUB_TABS.length]
          change({tab:next.id})
        }
      }
    }
    window.addEventListener('keydown',onKey)
    return ()=>window.removeEventListener('keydown',onKey)
  },[view.tab,preview,leave,m.busy,editing])
  const finding=(id?:string)=>change({tab:'findings',id})
  const study=(id?:string)=>change({tab:'studies',id})
  const decision=(id?:string,t?:Turn)=>change({tab:'decisions',id,source:t})
  const lab=(id?:string)=>change({tab:'experiments',id})
  const model=view.tab==='studies'||view.tab==='health'||view.tab==='experiments'?{...m,...m.lab()}:m
  const historyProps={m:model,lab,inspect,finding,decision,initial:view.id,editing:draft,
    asset:(id?:string)=>change({tab:'assets',id}),timeline:(id?:string)=>change({tab:'timeline',id}),
    impact:(id?:string)=>change({tab:'impact',id}),archive:(source:Source)=>setPreview({source,archived:true})}
  const pending=m.changes.filter(h=>!h.review).length
  return <dialog className="project-hub" ref={ref} aria-label="项目全景与决策" onCancel={e=>{
    e.preventDefault()
    if(leave)discard(null)
    else change('close')
  }}>
    <header className="ph-top">
      <div className="ph-line ph-head-row">
        <span className="ph-symbol"><Icon name="projects" size={19}/></span>
        <h2 className="truncate" title={m.project}>{m.project}</h2>
        <div className="spacer"/>
        {atlas && <button className="link at-hub" disabled={editing||m.busy} title="个人知识网络" onClick={()=>atlas({home:m.project,tab:'map'})}>
          <Icon name="nodes" size={16}/>知识网络</button>}
        <button className="icon-btn" aria-label="刷新项目" title="重新核对文件与会话" disabled={m.busy} onClick={m.reload}><Icon name="refresh" size={16}/></button>
        <button className="icon-btn" aria-label="关闭项目全景" title="关闭 · Esc" disabled={m.busy} onClick={()=>change('close')}><Icon name="close"/></button>
      </div>
      <div className="ph-nav" ref={navRef} role="group" aria-label="项目视图">
        {PROJECT_HUB_TABS.map((item,idx)=>(
          <Fragment key={item.id}>
            {idx>0 && PROJECT_HUB_TABS[idx-1].section!==item.section && <span className="ph-nav-sep" aria-hidden="true"/>}
            <button data-ph-tab={item.id} aria-pressed={view.tab===item.id} title={item.label+' · '+item.shortcut}
              onClick={()=>{if(view.tab!==item.id)change({tab:item.id})}}>
              {item.label}
              {item.id==='impact' && pending>0 && <span className="ph-count">{pending}</span>}
            </button>
          </Fragment>
        ))}
      </div>
    </header>
    {leave && <div className="ph-line ph-warning" role="alert">放弃未保存的内容？<div className="spacer"/>
      <button className="btn" onClick={()=>discard(null)}>继续编辑</button>
      <button className="btn danger" onClick={()=>change(leave,true)}>放弃编辑</button></div>}
    {m.error && <p className="ph-warning" role="alert">{m.error}</p>}
    <div className="ph-body" ref={body} key={view.tab} tabIndex={-1} inert={m.busy} aria-busy={m.busy}>
      {view.tab==='home'?<ProjectHome {...historyProps}/>:
        view.tab==='studies'?<ProjectStudies {...historyProps} health={()=>change({tab:'health'})}/>:
        view.tab==='experiments'?<ProjectLab {...historyProps} study={study}/>:
        view.tab==='health'?<ProjectHealth {...historyProps} study={study}/>:
        view.tab==='timeline'?<ProjectTimeline {...historyProps}/>:
        view.tab==='assets'?<ProjectAssets {...historyProps} seed={view.source?.kind==='file'?view.source:undefined}/>:
        view.tab==='impact'?<ProjectImpact {...historyProps} focus={view.focus}/>:
        view.tab==='findings'?<ProjectFindings lab={lab} m={m} inspect={inspect} decision={decision} source={view.source} initial={view.id} editing={draft} study={study}/>:
        <ProjectDecisions m={m} inspect={inspect} finding={finding} seed={view.source?.kind==='turn'?view.source:null} initial={view.id} editing={draft}/>}
    </div>
    {preview && <SourceDialog s={preview.source} m={m} editing={editing} archived={preview.archived} usePage={preview.usePage} close={()=>setPreview(null)}/>}
  </dialog>
}
