import {useRef,useState} from 'react'
import {readable} from '../lib/life'
import {checkMedia,entryTitle,findEntries,isPhoto,personal,splitTerms,type Filters,type Moment} from '../lib/lifeJournal'
import {useMoments} from '../lib/useLife'
import type {LifeModel} from './LifePage'
import {Icon} from './Icon'
import {LifeDialog,Remove} from './LifeParts'
import {LocalMedia,Recorder} from './LifeRecorder'

type EditorProps={v:LifeModel;entry?:Moment;close:()=>void;done:(s:string)=>void}
export function MomentEditor({v,entry,close,done}:EditorProps){
  const [d,set]=useState<Moment>(()=>entry??{day:v.today,id:crypto.randomUUID(),created:Date.now(),rev:0,text:'',title:'',place:'',people:[],tags:[],pinned:false,media:[]})
  const [people,who]=useState(d.people.join('、')),[tags,events]=useState(d.tags.join('、'))
  const [error,warn]=useState(''),[busy,wait]=useState(false),[dirty,mark]=useState(false),[recording,mic]=useState(false)
  const photos=useRef<HTMLInputElement>(null),audio=useRef<HTMLInputElement>(null)
  const change=(patch:Partial<Moment>)=>{mark(true);set(prev=>({...prev,...patch}));warn('')}
  const add=(blobs:Blob[])=>{
    try{const media=[...d.media,...blobs];checkMedia(media);change({media})}catch(e){warn(e.message)}
  }
  const importFiles=async(input:HTMLInputElement)=>{
    const files=Array.from(input.files??[])
    input.value=''
    if(!files.length)return
    wait(true)
    try{
      checkMedia([...d.media,...files])
      // Detach selected files from external paths before persisting.
      add(await Promise.all(files.map(async f=>new Blob([await f.arrayBuffer()],{type:f.type}))))
    }catch(e){warn(e.message||'附件读取失败')}finally{wait(false)}
  }
  const commit=async(remove=false)=>{
    if(busy||recording)return
    wait(true)
    try{
      await v.moments.save({...d,title:d.title.trim(),text:d.text.trim(),place:d.place.trim(),people:splitTerms(people),tags:splitTerms(tags)},remove)
      done(remove?'已移除生活片段':d.pinned?'已保存至时光轴和本机生活记忆':'已保存至时光轴')
    }catch(e){warn(e.message);wait(false)}
  }
  return <LifeDialog title={entry?'编辑生活片段':'记录这一刻'} close={close} dirty={dirty||recording} busy={busy}>
    <form className="lf-form" onSubmit={e=>{e.preventDefault();void commit()}}>
      <div className="lf-fields">
        <label>日期<input type="date" required data-moment-date value={d.day} onChange={e=>change({day:e.target.value})}/></label>
        <label>地点<input placeholder="在哪里？" data-moment-place maxLength={160} value={d.place} onChange={e=>change({place:e.target.value})}/></label>
      </div>
      <label>事件<input data-initial data-moment-title maxLength={160} placeholder="给这段回忆起个名字" value={d.title} onChange={e=>change({title:e.target.value})}/></label>
      <label>生活片段<textarea data-moment-text maxLength={12000} rows={4} placeholder="今天有什么值得记住？" value={d.text} onChange={e=>change({text:e.target.value})}/></label>
      <div className="lf-fields">
        <label>人物<input data-moment-people placeholder="多人用逗号分隔" value={people} maxLength={1200} onChange={e=>{who(e.target.value);mark(true)}}/></label>
        <label>事件标签<input data-moment-tags placeholder="旅行、聚餐、散步" value={tags} maxLength={1200} onChange={e=>{events(e.target.value);mark(true)}}/></label>
      </div>
      <div className="lf-row lf-wrap">
        <input type="file" ref={photos} data-upload="photo" accept="image/png,image/jpeg,image/webp,image/gif" hidden multiple onChange={e=>void importFiles(e.target)}/>
        <input type="file" ref={audio} data-upload="voice" accept="audio/mpeg,audio/mp4,audio/webm,audio/wav,audio/ogg,.m4a" hidden multiple onChange={e=>void importFiles(e.target)}/>
        {!recording&&<>
          <button className="btn" type="button" onClick={()=>photos.current.click()}><Icon name="photo" size={15}/>添加照片</button>
          <button className="btn" type="button" onClick={()=>audio.current.click()}><Icon name="attach" size={15}/>添加语音</button>
        </>}
        <Recorder locked={busy||d.media.length>=6} add={b=>add([b])} recording={mic} warn={warn}/>
        <small>录音最长 5 分钟</small>
      </div>
      {!!d.media.length&&<div className="lf-media">{d.media.map((blob,i)=><div key={i} className="lf-row">
        <LocalMedia blob={blob}/><button className="icon-btn" disabled={recording} type="button" aria-label="移除附件" onClick={()=>change({media:d.media.filter((_,j)=>i!==j)})}><Icon name="close" size={14}/></button></div>)}</div>}
      <label className="lf-check"><input type="checkbox" data-moment-pin checked={d.pinned} onChange={e=>change({pinned:e.target.checked})}/>加入个人长期记忆</label>
      <small>只存于当前人格的本机空间。勾选后也能从「记忆与提醒」找回，不会自动发送给模型。</small>
      {error&&<p role="alert" className="lf-alert">{error}</p>}
      <div className="lf-row lf-actions">{entry&&!recording&&<Remove text="移除片段与附件？" action={()=>void commit(true)}/>}
        <div className="spacer"/><button className="btn primary" data-life-save disabled={busy||recording}>保存片段</button></div>
    </form>
  </LifeDialog>
}
const distinct=(items:string[])=>[...new Set(items.filter(Boolean))]
const labels={person:'人物',place:'地点',tag:'事件标签'}
function Info({entry:r}:{entry:Moment}){
  const num=r.media.filter(isPhoto).length
  return <small>{[r.place,...r.people,num?num+' 张照片':'',num<r.media.length?r.media.length-num+' 段语音':''].filter(Boolean).join(' · ')}</small>
}
export function MiniTimeline({v}:{v:LifeModel}){
  const recent=findEntries(v.moments.list,'',v.today).slice(0,2)
  return <section className="lf-card">
    <div className="lf-row lf-heading"><h3><Icon name="book"/>生活记录</h3><div className="spacer"/><button className="link" onClick={()=>v.go('journal')}>时光轴 <Icon name="right" size={14}/></button></div>
    {recent.map(r=><button className="lf-wish-mini" key={r.id} onClick={()=>v.show({kind:'journal',entry:r})}>
      <small>{r.day===v.today?'今天':r.day.slice(0,4)===v.today.slice(0,4)?r.day.slice(5):r.day}</small><span className="truncate">{entryTitle(r)}</span>{r.pinned&&<Icon name="star" size={14}/>}</button>)}
    <button className="lf-log" data-lf-write onClick={()=>v.show({kind:'journal'})}>
      <Icon name="pen"/><span>今天有什么值得记住？</span><div className="spacer"/><Icon name="photo"/><Icon name="voice"/></button>
  </section>
}
export function Timeline({v,target}:{v:LifeModel;target?:string}){
  const [term,search]=useState(''),[filters,filter]=useState<Filters>({}),[limit,more]=useState(16)
  const [only,choose]=useState(target)
  const {list,loading}=v.moments
  const labelsFor={person:distinct(list.flatMap(r=>r.people)),place:distinct(list.map(r=>r.place)),tag:distinct(list.flatMap(r=>r.tags))}
  const rows=only?list.filter(v=>v.id===only):findEntries(list,term,v.today,filters)
  const pinned=rows.filter(r=>r.pinned).length
  const reset=(q='')=>{filter({});choose(undefined);search(q);more(16)}
  const change=(f:Filters)=>{choose(undefined);filter({...filters,...f});more(16)}
  const show=(k:keyof typeof labels,value:string)=>{reset();filter({[k]:value})}
  return <div className="lf-col">
    <div className="lf-row lf-wrap"><div className="segments">
      <button aria-pressed={!term&&!filters.pinned&&!only} onClick={()=>reset()}>全部</button>
      <button data-moment-month aria-pressed={term==='这个月发生了什么'} onClick={()=>reset('这个月发生了什么')}>本月回顾</button>
      <button data-moment-last aria-pressed={term==='去年的今天'} onClick={()=>reset('去年的今天')}>去年的今天</button>
      <button aria-pressed={!!filters.pinned} onClick={()=>{reset();filter({pinned:true})}}>长期记忆</button></div>
      <div className="spacer"/><button className="btn primary" data-lf-write onClick={()=>v.show({kind:'journal'})}><Icon name="pen" size={15}/>记录这一刻</button></div>
    <div className="lf-row lf-wrap lf-filters">
      <input type="search" aria-label="搜索时光轴" value={term} onChange={e=>{choose(undefined);search(e.target.value);more(16)}} placeholder="按内容、人物、地点或事件查找"/>
      {(Object.keys(labels) as (keyof typeof labels)[]).map(k=><select key={k} aria-label={labels[k]} value={filters[k]??''} onChange={e=>change({[k]:e.target.value})}>
        <option value="">{labels[k]}</option>{labelsFor[k].map(s=><option key={s} value={s}>{s}</option>)}</select>)}
      <input type="date" aria-label="回忆日期" value={filters.day??''} onChange={e=>{search('');change({day:e.target.value})}}/>
    </div>
    {only?<button className="link" onClick={()=>reset()}>← 返回完整时光轴</button>:
      !loading&&rows.length>0&&<div className="lf-summary">{rows.length} 段记录　·　{distinct(rows.map(r=>r.day)).length} 天　·　{pinned} 条长期记忆
        {!!term&&<span>{distinct(rows.map(r=>r.place)).slice(0,5).join(' / ')}</span>}</div>}
    {!rows.length&&<div className="lf-card lf-empty"><Icon name="book" size={30}/><h3>{loading?'正在读取…':list.length?'这次没有找到相关片段':'留住一个普通的好日子'}</h3>
      <p>{list.length?'可以换个关键词，或点「全部」清除筛选。':'从一段文字、一张照片或一段声音开始。'}</p></div>}
    <div className="lf-history">{rows.slice(0,limit).map((r,i)=><div key={r.id}>
      {(!i||r.day!==rows[i-1].day)&&<h3 className="lf-dateline">{r.day.slice(0,4)} 年 {readable(r.day)}</h3>}
      <article data-lf-moment={r.id} className="lf-card lf-moment">
        <div className="lf-row">{r.title&&<h3>{r.title}</h3>}<div className="spacer"/>
          {r.pinned&&<span className="lf-pill"><Icon name="star" size={13}/>长期记忆</span>}
          <button className="icon-btn" aria-label="编辑片段" onClick={()=>v.show({kind:'journal',entry:r})}><Icon name="edit" size={16}/></button></div>
        {r.text&&<p>{r.text}</p>}
        {!!r.media.length&&<div className="lf-media">{r.media.map((b,i)=><LocalMedia key={r.rev+':'+i} blob={b}/>)}</div>}
        <div className="lf-row lf-wrap lf-labels">
          {r.place&&<button onClick={()=>show('place',r.place)}>{r.place}</button>}
          {r.people.map(s=><button key={s} onClick={()=>show('person',s)}>@{s}</button>)}
          {r.tags.map(s=><button key={s} onClick={()=>show('tag',s)}>#{s}</button>)}
        </div>
      </article>
    </div>)}</div>
    {rows.length>limit&&<button className="link" onClick={()=>more(limit+16)}>继续回看</button>}
  </div>
}
export function PersonalShelf({scope,open}:{scope:string;open:(r:Moment)=>void}){
  const [expanded,expand]=useState(false),[query,search]=useState('')
  const {list,error,loading}=useMoments(expanded?scope:null)
  const rows=personal(list,query)
  return <details className="lf-card lf-shelf" onToggle={e=>expand(e.currentTarget.open)}>
    <summary>个人生活记忆 · 本机</summary>
    {expanded&&<><small>仅展示在时光轴主动标记的片段。这里的检索只在本机完成。</small>
    <input aria-label="查找个人生活记忆" type="search" value={query} placeholder="查找生活记忆" onChange={e=>search(e.target.value)}/>
    {error&&<p>{error}</p>}{!loading&&!error&&!rows.length&&<p>暂无匹配的生活记忆。</p>}
    {rows.map(r=><button key={r.id} className="lf-wish-mini" data-lf-memory onClick={()=>open(r)}>
      <small>{r.day}</small><span className="truncate">{entryTitle(r)}</span><Info entry={r}/><Icon name="arrow" size={15}/></button>)}</>}
  </details>
}
