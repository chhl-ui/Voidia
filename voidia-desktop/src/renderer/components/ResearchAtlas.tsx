import {useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react'
import {activeLink,commitAtlas,library,linkState,operationNames,refOf,relationNames,resolve,
  type AtlasAction,type Directory,type Ref} from '../lib/atlas'
import {atlasTabs,type AtlasModel,type AtlasSeed,type AtlasTab} from '../lib/atlasContext'
import type {HubSeed} from '../lib/research'
import {canOpen} from '../lib/atlasMap'
import {AtlasDiscover,AtlasEmpty,AtlasLinks,AtlasTrail} from './AtlasRecords'
import {AtlasGraph} from './AtlasGraph'
import {Icon} from './Icon'
import './atlas.css'

type Props={directory:Directory;seed:AtlasSeed;close:()=>void;inspect:(seed:HubSeed)=>void;refresh:()=>void;covered:boolean;locked:boolean}
export function ResearchAtlas({directory,seed,inspect,close,refresh,covered,locked}:Props){
  const dialog=useRef<HTMLDialogElement>(null)
  const [tab,pick]=useState<AtlasTab>(seed.tab)
  const [homeName,choose]=useState(seed.home)
  const [selected,select]=useState<Ref>(seed.focus)
  const [link,pickLink]=useState(seed.link)
  const [settings,configure]=useState(false)
  const [proposal,propose]=useState<AtlasAction>()
  const [saving,save]=useState(false)
  const [revision,read]=useState(0)
  const [error,report]=useState('')
  const [message,say]=useState('')
  const current=useRef<Directory>(null)
  useLayoutEffect(()=>{current.current=locked || covered?null:directory;return ()=>{current.current=null}},[directory,locked,covered])
  useLayoutEffect(()=>{
    const d=dialog.current
    d.showModal()
    d.focus()
    const reload=()=>read(n=>n+1)
    window.addEventListener('storage',reload)
    window.addEventListener('focus',reload)
    return ()=>{d.close();window.removeEventListener('storage',reload);window.removeEventListener('focus',reload)}
  },[])
  useEffect(()=>{
    if(!message)return
    const timer=setTimeout(()=>say(''),3500)
    return ()=>clearTimeout(timer)
  },[message])
  const {lib,failure}=useMemo(()=>{
    try{return {lib:library(localStorage,directory),failure:''}}
    catch(e){return {lib:null,failure:e.message}}
  },[directory,revision,covered])
  const names=[...lib?.books.keys()??[]]
  const home=homeName?names.find(p=>p===homeName):names[0]
  const focus=lib && selected && lib.books.has(selected.project) && (!selected.id || resolve(lib,selected,selected.rev))?selected:home?refOf(home):null
  const pending=lib?.links.filter(l=>l.to.project===home && linkState(lib,l).pending).length??0
  const move=(next:AtlasTab,p?:Ref,id?:string)=>{
    if(id){
      const l=lib.links.find(v=>v.id===id)
      if(l && l.from.project!==home && l.to.project!==home)choose(l.to.project)
    }
    if(p)select(p)
    if(id || tab!==next)pickLink(id)
    report('');say('');pick(next);configure(false)
  }
  const changeHome=(project:string)=>{choose(project);select(refOf(project));pickLink(null);report('')}
  const reload=()=>{read(n=>n+1);refresh();report('');propose(null)}
  const apply=async(a:AtlasAction)=>{
    if(saving || !current.current)return
    save(true);report('');say('')
    try{
      const catalog=await window.voidia.projects()
      const ctx=current.current
      if(!ctx || !catalog || catalog.error || ctx.root!==catalog.root || ctx.scope!==directory.scope || ctx.persona!==directory.persona)
        throw Error('工作区或人格已切换，请重新核对')
      commitAtlas(localStorage,{...ctx,names:catalog.names},a)
      read(n=>n+1)
      if(a.type==='link'){
        select(a.to);pickLink(null);pick('links');say('引用已保存 · 版本已固定')
      }else if(a.type==='review'){
        if(a.op==='unlink')pickLink(null)
        say('已记录 · '+operationNames[a.op])
      }
    }catch(e){report(e.name==='QuotaExceededError'?'本机空间不足，未保存更改':e.message||'操作失败，请重新核对')}
    finally{propose(null);save(false)}
  }
  const origin=async(item:HubSeed)=>{
    if(!current.current || saving)return
    save(true);report('')
    try{
      const catalog=await window.voidia.projects()
      const ctx=current.current
      if(!ctx || !catalog || catalog.error || catalog.root!==ctx.root ||
        !canOpen(library(localStorage,{...ctx,names:catalog.names},new Set([item.project]),true),item))
        throw Error('此记录已不在可见范围，请刷新后重新选择')
      inspect(item)
    }catch(e){report(e.message||'原记录不可用')}
    finally{save(false)}
  }
  const model:AtlasModel={lib,home,focus,select,tab,move,link,pickLink,inspect:origin,propose}
  const dismiss=()=>{
    if(saving)return
    if(proposal)propose(null)
    else if(settings)configure(false)
    else close()
  }
  return <dialog className="atlas" ref={dialog} tabIndex={-1} aria-label="个人知识网络" onCancel={e=>{e.preventDefault();dismiss()}}>
    <header className="at-head" inert={!!proposal || saving}>
      <div className="at-emblem"><Icon name="nodes" size={21}/></div>
      <div className="at-heading"><h2>知识网络</h2><small>{directory.persona==='priestess'?'普瑞赛斯':'Voidia'} · 本机</small></div>
      <nav className="at-tabs">{(Object.keys(atlasTabs) as AtlasTab[]).map(t=><button key={t} data-at-tab={t}
        onClick={()=>move(t)} aria-pressed={!settings && t===tab}>{atlasTabs[t]}{t==='links' && pending>0 && <b>{pending}</b>}</button>)}</nav>
      <div className="spacer"/>
      {!!names.length && <select className="at-home" aria-label="当前引用项目" title="选择接收引用的项目，不切换会话" value={home??''}
        onChange={e=>changeHome(e.target.value)}>
        {!home && <option value="" disabled>选择项目</option>}{names.map(p=><option key={p}>{p}</option>)}</select>}
      <button className="icon-btn" data-at-scope title="项目可见范围" aria-label="设置项目可见范围" aria-pressed={settings} onClick={()=>configure(!settings)}><Icon name="projects"/></button>
      <button className="icon-btn" data-at-refresh title="刷新" aria-label="刷新知识网络" onClick={reload}><Icon name="refresh" size={16}/></button>
      <button className="icon-btn" data-at-close aria-label="关闭知识网络" onClick={close}><Icon name="close"/></button>
    </header>
    {(failure || error || !!lib?.issues.length) && <div className="at-error" role="alert">{failure || error || lib.issues.join(' · ')}</div>}
    {message && <div className="at-toast" role="status"><Icon name="check" size={16}/>{message}</div>}
    {lib && <div className="at-body" inert={!!proposal || saving || locked} aria-busy={saving}>
      {settings || !names.length?<div className="at-settings at-scroll">
        <h2>项目可见范围</h2><p>仅展示当前人格的活动项目。取消勾选会隐藏该项目的记录、关联和复核提醒，保留原始资料。重新勾选即可恢复。</p>
        {lib.projects.map(project=><label key={project}><Icon name="projects"/>{project}<div className="spacer"/>
          <input type="checkbox" data-at-project={project} checked={!lib.excluded.includes(project)}
            onChange={e=>void apply({type:'exclude',project,hide:!e.target.checked})}/></label>)}
        {!lib.projects.length && <p>请先创建或恢复一个项目。</p>}
        {!!names.length && <button className="btn primary" onClick={()=>configure(false)}>返回知识网络</button>}
      </div>:!home?<AtlasEmpty title="原项目暂不可用"><p>从右上角选择一个可见项目，或检查项目可见范围。</p></AtlasEmpty>:
        tab==='discover'?<AtlasDiscover key={home} m={model}/>:tab==='links'?<AtlasLinks key={home} m={model}/>:
        tab==='map'?<AtlasGraph key={home} m={model}/>:<AtlasTrail key={home} m={model}/>}
    </div>}
    {proposal && lib && <Confirm action={proposal} m={model} busy={saving || locked} submit={()=>void apply(proposal)} cancel={()=>propose(null)}/>}
  </dialog>
}

function Confirm({action:a,m,busy,submit,cancel}:{action:AtlasAction;m:AtlasModel;busy:boolean;submit:()=>void;cancel:()=>void}){
  const button=useRef<HTMLButtonElement>(null)
  useLayoutEffect(()=>button.current?.focus(),[])
  const link=a.type==='link'?a:a.type==='review'?m.lib.links.find(l=>l.id===a.id && activeLink(l)):null
  const rev=a.type==='link'?a.from.rev:a.type==='review' && a.op==='update'?a.latest:
    link && 'steps' in link?link.steps.at(-1).rev:null
  const source=link && resolve(m.lib,link.from,rev)
  const target=link?.to.id && resolve(m.lib,link.to,link.to.rev)
  const title=a.type==='review'?operationNames[a.op]:'确认跨项目引用'
  const reason=a.type==='link'?'仅在本机保存版本引用。上游更新后，你可以决定是否跟随。':
    a.type==='review' && a.op==='unlink'?'从当前图谱解除连线。引用历史和两边的原始结论都会保留。':
    a.type==='review' && a.op==='keep'?'本次复核后继续使用原版。下一次修订会再次提示。':'改为引用下方版本，原来的引用仍可在研究脉络中回看。'
  return <div className="at-shade"><section className="at-confirm" role="alertdialog" aria-label={title}>
    <h2>{title}</h2>
    {link?<><small>{link.from.project} · v{rev}　→　{link.to.project} · {relationNames[link.kind]}</small>
      <p>{source?.text??'原版本已不可用'}</p>{target && <div className="at-note">关联到 v{target.revision} · {target.text}</div>}</>:<p>引用已变化，请重新核对。</p>}
    <p className="at-muted">{reason}</p>
    <div className="at-row"><div className="spacer"/><button className="btn" ref={button} disabled={busy} onClick={cancel}>取消</button>
      <button className="btn primary" data-at-confirm disabled={busy||!link} onClick={submit}>{busy?'正在核对…':'确认'}</button></div>
  </section></div>
}
