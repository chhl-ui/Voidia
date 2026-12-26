import {useEffect,useRef,useState} from 'react'
import {library,type Directory} from '../lib/atlas'
import type {HubSeed} from '../lib/research'
import {basketKey,checkedPicks,composeResearch,confirmPicks,estimateTokens,quotePicks,recommend,
  type Basket,type Destination,type PickItem,type Suggestion} from '../lib/contextPicks'
import {Icon} from './Icon'
import './researchPicks.css'

export type ContextProps={directory?:Directory;project?:string;covered?:boolean;inspect?:(seed:HubSeed)=>void}
type Props=ContextProps & {
  target:Destination;query:string;manual?:string;basket?:Basket;enabled:boolean;disabled:boolean
  update:(next?:Basket)=>void;report:(message:string)=>void
}
type Result={query:string;key:string;rows:Suggestion[];checked?:Basket;valid?:Basket;error?:string}

export function ResearchPicks({directory:c,target,query,manual,basket,enabled,disabled,covered,inspect,update,report}:Props){
  const [result,show]=useState<Result>()
  const [open,toggle]=useState(false)
  const [preview,review]=useState(false)
  useEffect(()=>{review(false)},[basket,open])
  const [ignored,ignore]=useState<string[]>([])
  const [quiet,mute]=useState(false)
  const [revision,refresh]=useState(0)
  const host=useRef<HTMLDivElement>(null)
  const trigger=useRef<HTMLButtonElement>(null)
  const key=basketKey(c,target)
  const term=enabled && !quiet && !query.trimStart().startsWith('/')?query.trim():''
  useEffect(()=>{if(!query.trim()){ignore([]);mute(false);toggle(false)}},[query])
  useEffect(()=>{
    const reload=()=>{show(undefined);refresh(n=>n+1)}
    window.addEventListener('storage',reload)
    window.addEventListener('focus',reload)
    return ()=>{window.removeEventListener('storage',reload);window.removeEventListener('focus',reload)}
  },[])
  useEffect(()=>{
    if(!open)return
    const outside=(e:PointerEvent)=>{if(!host.current?.contains(e.target as Node))toggle(false)}
    document.addEventListener('pointerdown',outside)
    return ()=>document.removeEventListener('pointerdown',outside)
  },[open])
  useEffect(()=>{
    if(!key || covered || !basket && term.length<2){show(undefined);return}
    const timer=setTimeout(()=>{
      try{
        const lib=library(localStorage,c,undefined,false)
        const allowed=lib.members.get(target.session)===target.project
        const valid=basket?.key===key && checkedPicks(lib,target,basket.items)?basket:undefined
        show({key,query:term,checked:basket,valid,rows:allowed && term?recommend(lib,target.project,term):[]})
      }catch{show({key,query:term,rows:[],checked:basket,error:'无法核对已选资料'})}
    },term.length<2?0:240)
    return ()=>clearTimeout(timer)
  },[key,c,basket,term,covered,revision])
  const current=result?.key===key && !covered?result:undefined
  const selected=basket?.items??[]
  const invalid=basket && (basket.key!==key || current?.checked===basket && current.valid!==basket)
  const rows=current?.query===term?current.rows.filter(r=>!ignored.includes(r.key) && !selected.some(i=>i.key===r.key)):[]
  if(!basket && !rows.length)return null
  const remove=(item:PickItem)=>{
    const items=selected.filter(i=>i.key!==item.key)
    const next=items.length?{key,items}:undefined
    show({...current,checked:next,valid:next})
    update(next)
  }
  const handle=(item:PickItem,view=false)=>{
    try{
      const next={key,items:view?[item]:[...selected,item]}
      confirmPicks(localStorage,c,target,next)
      if(view){toggle(false);inspect(item.seed)}
      else {show({...current,checked:next,valid:next});update(next)}
    }catch(e){report(e.message);refresh(n=>n+1)}
  }
  if(invalid)return <div className="rp-line rp-warning" role="alert">
    <span>{current?.error || '来源或会话已变化，请重新选择'}</span>
    <button type="button" className="link" onClick={()=>update()} disabled={disabled}>移除资料</button>
  </div>
  const display=!!current && (!basket || current.valid===basket)
  const excerpt=quotePicks(selected)
  const count=estimateTokens(composeResearch('',undefined,excerpt))
  const message=preview && basket?composeResearch(query,manual,excerpt):''
  const card=(item:PickItem,match?:Suggestion)=><article key={item.key} data-rp-item={item.seed.tab} data-added={!match}>
    <div className="rp-line"><span className="truncate" title={item.project}>{item.project}</span>
      <em data-counter={item.label.includes('反证')||item.label.includes('旧版')}>{item.label}</em></div>
    <p>{item.text.slice(item.text.indexOf('\n')+1)}</p>
    <div className="rp-line rp-foot">
      <small title={match?match.reason+' '+match.terms.join('、'):'已加入本轮'} className="truncate">
        约 {estimateTokens(composeResearch('',undefined,item.text))} tokens{match?' · '+match.reason+' '+match.terms.join('、'):''}</small>
      <button type="button" className="link" data-rp-origin onClick={()=>handle(item,true)}>来源</button>
      {match?<><button type="button" className="link" onClick={()=>ignore([...ignored,item.key])}>忽略</button>
        <button type="button" className="btn" data-rp-add disabled={disabled||selected.length>=4} onClick={()=>handle(item)}>加入本轮</button></>:
        <button type="button" className="link" data-rp-remove disabled={disabled} onClick={()=>remove(item)}>移除</button>}
    </div>
  </article>
  return <div className="rp-bar" ref={host} onKeyDown={e=>{
    if(e.key==='Escape' && open){e.stopPropagation();toggle(false);trigger.current?.focus()}
  }}>
    <div className="rp-line">
      <button ref={trigger} type="button" data-rp-trigger className="rp-trigger" aria-expanded={open} onClick={()=>toggle(!open)}>
        <Icon name="book" size={15}/><b>{basket?'已加入 '+selected.length+' 条 · 约 '+count+' tokens':'相关研究 · '+rows.length+' 条'}</b>
        <Icon name={open?'down':'up'} size={14}/></button>
      {basket?<button type="button" className="link" data-rp-clear onClick={()=>update()} disabled={disabled}>全部移除</button>:
        <button type="button" className="icon-btn" title="本次草稿不再提示" aria-label="忽略本次推荐" onClick={()=>{mute(true);toggle(false)}}><Icon name="close" size={14}/></button>}
    </div>
    {open && display && <section className="rp-panel" aria-label="研究资料推荐">
      <header className="rp-line"><b>{message?'消息全文':'研究资料'}</b>
        {basket?<button type="button" className="link" data-rp-preview aria-pressed={preview} onClick={()=>review(!preview)}>
          {preview?'返回资料':'发送预览'}</button>:<small>仅引用所选摘录 · 最多 4 条</small>}
        <button type="button" className="icon-btn" aria-label="收起推荐" onClick={()=>toggle(false)}><Icon name="close" size={15}/></button></header>
      {message?<article><small>约 {estimateTokens(message)} tokens · 仅计本条消息文字</small>
        <p data-rp-message>{message}</p></article>:<>
        {selected.map(i=>card(i))}
        {rows.map(r=>card(r,r))}
      </>}
    </section>}
  </div>
}
