import {useEffect,useLayoutEffect,useMemo,useRef,useState,type CSSProperties,type PointerEvent} from 'react'
import {pointKey,refOf,relationNames,samePoint,type Ref} from '../lib/atlas'
import {atlasLayout,networkAt,route,zoomAround,type Camera,type Box,type Filter} from '../lib/atlasMap'
import {detailSeed,fullDate,type AtlasModel} from '../lib/atlasContext'
import {statusText} from '../lib/research'
import {AtlasEmpty,Badge,evidenceTitle} from './AtlasRecords'
import {Icon} from './Icon'

const shades=['#267460','#6060a0','#a26034','#336e94','#a34c69']
const color=(column:number)=>shades[column%shades.length]
const accent=(b:Box)=>({'--at-color':color(b.column)} as CSSProperties)
const pin=(b:Box)=>({x:b.x+b.w/2,y:b.y+b.h/2})
const same=(b:Box,p?:Ref)=>p && samePoint(b.point,p)
type Shape=ReturnType<typeof atlasLayout>
function wirePath(a:Box,b:Box,i:number){
  const d=Math.sign(b.x-a.x)
  const left=a.x+(d===1?a.w:0),right=b.x+(d===1?0:b.w)
  const y1=pin(a).y,y2=pin(b).y
  if(Math.abs(a.column-b.column)===1){
    const bend=(right-left)*.55
    return 'M'+left+' '+y1+' C'+(left+bend)+' '+y1+' '+(right-bend)+' '+y2+' '+right+' '+y2
  }
  const top=-24-i%4*9,first=left+32*d,last=right-38*d
  return 'M'+left+' '+y1+' Q'+first+' '+y1+' '+first+' '+(y1-22)+' V'+(top+14)+' Q'+first+' '+top+' '+(first+d*14)+' '+top+
    ' H'+(last-d*14)+' Q'+last+' '+top+' '+last+' '+(top+14)+' V'+(y2-20)+' Q'+last+' '+y2+' '+right+' '+y2
}
function Lines({layout,visible,focus,show}:{layout:Shape;visible:Set<string>;focus:Ref;show:(id:string)=>void}){
  const stems=new Map<number,string>()
  const labels=new Map<number,number[]>()
  for(const b of layout.boxes){
    if(!visible.has(b.key)||b.kind==='project')continue
    const x=b.column*296-13,y=pin(b).y
    stems.set(b.column,(stems.get(b.column)??'')+'M'+x+' '+(y-(b.kind==='finding'?112:76))+' V'+(y-8)+' q0 8 8 8 H'+b.x)
  }
  return <svg className="at-lines" width={layout.width} height={layout.height}>
    <defs>{Object.keys(relationNames).map(k=><marker key={k} id={'at-'+k} viewBox="0 0 10 10" markerWidth="6" markerHeight="6" refX="8.6" refY="5" orient="auto">
      <path d="M0 0 10 5 0 10 2 5Z" fill="context-stroke"/></marker>)}</defs>
    {[...stems].map(([col,d])=><path key={col} d={'M'+(col*296)+' 30 h-5 q-8 0 -8 8 v36 '+d}
      fill="none" stroke={color(col)} strokeOpacity=".32" strokeWidth="1.45"/>)}
    {layout.wires.map(({a,b,link,rev,pending,members},i)=>{
      if(!visible.has(a.key) && !visible.has(b.key))return null
      const d=wirePath(a,b,i)
      const mid=(a.x+b.x+a.w)/2,y=(pin(a).y+pin(b).y)/2
      const adjacent=Math.abs(a.column-b.column)===1
      const taken=labels.get(mid)??[]
      const label=adjacent && !taken.some(h=>Math.abs(h-y)<26)
      if(label){taken.push(y);labels.set(mid,taken)}
      return <g key={link.id} data-at-wire={link.kind} className="at-wire" data-lit={!!(same(a,focus)||same(b,focus))}
        onClick={()=>show(link.id)}>
        <title>{link.from.project} v{rev} → {link.to.project} · {relationNames[link.kind]}{pending?' · 待复核':''}</title>
        <path d={d} stroke="transparent" strokeWidth="16" fill="none"/>
        <path className="at-line" d={d} fill="none" markerEnd={'url(#at-'+link.kind+')'}/>
        {label && <g transform={'translate('+mid+' '+y+')'}>
          <rect x="-21" y="-11" rx="8" width="42" height="22"/>
          <text textAnchor="middle" y="4">{members.length>1?members.length+' 条':pending?'复核':relationNames[link.kind]}</text>
        </g>}
      </g>
    })}
  </svg>
}

function cameraFor(w:number,h:number,shape:Shape){
  const z=Math.min(1.18,Math.max(.56,Math.min((w-90)/Math.max(1,shape.width),(h-100)/Math.max(1,shape.height))))
  return {x:Math.max(36,(w-shape.width*z)/2),y:Math.max(42,(h-shape.height*z)/2+6),z}
}
function useCamera(shape:Shape,reset:string,focus?:Ref){
  const pane=useRef<HTMLDivElement>(null)
  const pan=useRef<{x:number;y:number;v:Camera}>(null)
  const [size,measure]=useState({w:0,h:0})
  const [v,place]=useState<Camera>({x:0,y:0,z:1})
  const fit=()=>place(cameraFor(size.w,size.h,shape))
  const zoom=(factor:number)=>place(c=>zoomAround(c,factor,size.w/2,size.h/2))
  const center=(b:Box)=>{if(b)place(c=>({x:size.w/2-pin(b).x*c.z,y:size.h/2-pin(b).y*c.z,z:c.z}))}
  useLayoutEffect(()=>{
    const node=pane.current
    const observer=new ResizeObserver(()=>measure({w:node.clientWidth,h:node.clientHeight}))
    observer.observe(node)
    const wheel=(e:WheelEvent)=>{
      e.preventDefault()
      const rect=node.getBoundingClientRect()
      const unit=e.deltaMode===1?16:e.deltaMode===2?rect.height:1
      const k=Math.exp(-Math.min(400,Math.max(-400,e.deltaY*unit))*.002)
      place(c=>zoomAround(c,k,e.clientX-rect.left,e.clientY-rect.top))
    }
    node.addEventListener('wheel',wheel,{passive:false})
    return ()=>{observer.disconnect();node.removeEventListener('wheel',wheel)}
  },[])
  useLayoutEffect(()=>{
    if(!size.w||!size.h)return
    const c=cameraFor(size.w,size.h,shape)
    const b=focus && shape.byKey.get(pointKey(focus))
    if(b && ((b.x+b.w)*c.z+c.x>size.w || (b.y+b.h)*c.z+c.y>size.h)){
      c.x=size.w/2-pin(b).x*c.z;c.y=size.h/2-pin(b).y*c.z
    }
    place(c)
  },[size.w,size.h,reset])
  const down=(e:PointerEvent<HTMLDivElement>)=>{
    if(e.button!==0 || (e.target as Element).closest('button,.at-wire,input,select'))return
    e.currentTarget.setPointerCapture(e.pointerId)
    pan.current={x:e.clientX,y:e.clientY,v}
  }
  const drag=(e:PointerEvent<HTMLDivElement>)=>{
    const start=pan.current
    if(!start || !e.currentTarget.hasPointerCapture(e.pointerId))return
    place({...start.v,x:start.v.x+e.clientX-start.x,y:start.v.y+e.clientY-start.y})
  }
  const visible=shape.boxes.filter(b=>(b.x+b.w)*v.z+v.x>=-90 && b.x*v.z+v.x<=size.w+90 &&
    (b.y+b.h)*v.z+v.y>=-90 && b.y*v.z+v.y<=size.h+90)
  return {pane,v,zoom,fit,center,down,drag,stop:()=>{pan.current=null},visible}
}

export function AtlasGraph({m}:{m:AtlasModel}){
  const {lib,home,focus}=m
  const times=useMemo(()=>{
    const list:number[]=[]
    for(const b of lib.books.values())for(const e of [...b.findings,...b.past,...b.removed,...b.versions,...b.decisions,...b.milestones])list.push(e.time)
    for(const link of lib.links)for(const s of link.steps)list.push(s.at)
    for(const scenes of lib.scenes.values())for(const s of scenes)list.push(s.time)
    return [...new Set(list)].sort((a,b)=>a-b)
  },[lib])
  const [cursor,seek]=useState<number>(Infinity)
  const [playing,play]=useState(false)
  const [expanded,expand]=useState(false)
  const [collapsed,fold]=useState<Set<string>>(new Set())
  const [filter,apply]=useState<Filter>('all')
  const [start,trace]=useState<Ref>()
  const [end,finish]=useState<Ref>()
  const [query,search]=useState('')
  const index=cursor===Infinity?times.length:times.findIndex(t=>t>=cursor)
  const live=index<0||index===times.length
  const at=live?Infinity:times[index]
  const net=useMemo(()=>{
    const net=networkAt(lib,at)
    // Put the receiving project between its inbound and outbound neighbours.
    const weight=(p:string)=>p===home?0:net.arcs.some(a=>a.link.from.project===p && a.link.to.project===home)?-1:1
    net.groups.sort((a,b)=>weight(a.project)-weight(b.project))
    return net
  },[lib,at,home])
  const path=useMemo(()=>start&&end?route(net,start,end):[],[net,start,end])
  const shape=useMemo(()=>atlasLayout(net,{focus,expanded,collapsed,filter,path}),[net,focus,expanded,collapsed,filter,path])
  const selected=focus && shape.byKey.get(pointKey(focus))
  const reset=JSON.stringify([filter,[...collapsed],expanded,path.map(pointKey),live,shape.width,shape.height])
  const cam=useCamera(shape,reset,focus)
  const {v}=cam
  const clear=()=>{trace(null);finish(null);expand(false)}
  const grouped=!!net.groups.length && net.groups.every(g=>collapsed.has(g.project))
  const collapse=()=>{
    clear()
    if(!grouped && focus?.id)m.select(refOf(focus.project))
    fold(new Set(grouped?[]:net.groups.map(g=>g.project)))
  }
  const jump=(n:number)=>{clear();seek(times[n]??Infinity);play(false)}
  useEffect(()=>{
    if(!playing)return
    if(live){play(false);return}
    const timer=setTimeout(()=>seek(times[index+1]??Infinity),1050)
    return ()=>clearTimeout(timer)
  },[index,playing,live,times])
  const playPause=()=>{
    if(playing){play(false);return}
    if(live){clear();seek(times[0])}
    play(true)
  }
  const toggle=(name:string)=>{
    const next=new Set(collapsed)
    if(next.has(name))next.delete(name)
    else next.add(name)
    fold(next)
  }
  const select=(b:Box)=>{
    play(false)
    if(b.kind==='source'){m.inspect(detailSeed(b.point));return}
    if(start && !end && !same(b,start)){finish(b.point);return}
    if(!same(b,focus))expand(false)
    m.select(b.point)
  }
  const follow=(id:string)=>{
    const arc=net.arcs.find(a=>a.link.id===id)
    if(live)m.move('links',arc.link.to,id)
    else m.inspect(detailSeed({...arc.link.from,rev:arc.rev}))
  }
  const results=query.trim()?shape.boxes.filter(b=>b.kind!=='source' &&
    (b.point.project+' '+(b.finding?.text??'')).toLowerCase().includes(query.toLowerCase().trim())).slice(0,15):[]
  const related=selected?net.arcs.filter(({link:l})=>[l.from,l.to].some(p=>same(selected,p) ||
    selected.kind==='project' && selected.point.project===p.project)):[]
  return <>
    <div className="at-tools">
      <div className="at-segments">{Object.entries({all:'全部',linked:'已关联',isolated:'孤立节点'}).map(([key,value])=><button key={key}
        data-at-filter={key} aria-pressed={filter===key} onClick={()=>{clear();apply(key as Filter);fold(new Set())}}>{value}</button>)}</div>
      <div className="at-finder"><label className="at-search"><Icon name="search" size={15}/><input type="search" value={query} onChange={e=>search(e.target.value)}
        onKeyDown={e=>{if(e.key==='Enter' && results[0]){select(results[0]);cam.center(results[0]);search('')}}}
        placeholder="定位项目或结论" aria-label="定位项目或结论"/></label>
        {query.trim() && <div className="at-results">{results.map(b=><button key={b.key} onClick={()=>{select(b);cam.center(b);search('')}}>
          <small>{b.point.project}</small><span className="truncate">{b.finding?.text||'项目'}</span></button>)}{!results.length && <small>可见节点中没有匹配项</small>}</div>}
      </div>
      <button className="link" data-at-fold onClick={collapse}><Icon name={grouped?'expand':'restore'} size={15}/>{grouped?'展开结论':'项目总览'}</button>
      <div className="spacer"/>
      <small className="at-stats">{net.groups.length} 个项目　{net.groups.reduce((n,g)=>n+g.findings.length,0)} 条结论　{net.arcs.length} 条引用</small>
      <button className="btn primary" onClick={()=>m.move('discover',focus)}><Icon name="plus" size={15}/>建立引用</button>
    </div>
    <div className="at-graph">
      <section className="at-chart">
        {start && <div className="at-route at-row" data-at-route>{!end?'选择另一个节点，追踪两者之间的引用路径':path.length?
          <span className="truncate">{path.map(p=>p.project).join('　→　')}　·　{path.length-1} 次关联</span>:'两者之间暂无已确认的引用路径'}
          <div className="spacer"/><button data-at-clear className="link" onClick={clear}>结束追踪</button></div>}
        <div className="at-world" ref={cam.pane} onPointerDown={cam.down} onPointerMove={cam.drag} onPointerCancel={cam.stop} onPointerUp={cam.stop}
          onLostPointerCapture={cam.stop} style={{backgroundPosition:v.x+'px '+v.y+'px',backgroundSize:24*v.z+'px '+24*v.z+'px'}}>
          {shape.boxes.length?<div className="at-space" style={{transform:'translate('+v.x+'px,'+v.y+'px) scale('+v.z+')'}}>
            <Lines layout={shape} focus={focus} visible={new Set(cam.visible.map(b=>b.key))} show={follow}/>
            {cam.visible.map(b=><button key={b.key} className={'at-box at-'+b.kind} style={{...accent(b),top:b.y,left:b.x,width:b.w,height:b.h}}
              data-at-box={b.kind==='source'?undefined:b.point.id||b.point.project} data-at-source={b.source?true:undefined}
              aria-pressed={selected===b} title={b.source?evidenceTitle(b.source):b.finding?.text||b.point.project}
              onFocus={e=>{if(e.target.matches(':focus-visible') && e.target.matches(':not(:active)') && b.x*v.z+v.x<0)cam.center(b)}}
              onClick={()=>select(b)} onDoubleClick={()=>{if(b.kind==='project')toggle(b.point.project);else if(b.finding)expand(!expanded)}}>
              {b.kind==='project'?<><Icon name="projects" size={19}/><strong className="truncate">{b.point.project}</strong><span>{b.count}</span>
                <Icon name={collapsed.has(b.point.project)?'right':'down'} size={14}/></>:b.source?<><Icon name={b.source.kind==='turn'?'branch':'files'} size={16}/>
                <div><small>{b.source.counter?'反证':'依据'}</small><strong className="truncate">{evidenceTitle(b.source)}</strong></div></>:
                <><div className="at-row"><i data-state={b.removed?'rejected':b.finding.status}/>{b.removed?'已移除':statusText[b.finding.status]}
                  <div className="spacer"/><span>v{b.finding.revision}</span></div><strong>{b.finding.text}</strong></>}
            </button>)}
          </div>:<AtlasEmpty title={filter==='isolated'?'当前没有孤立节点':'暂无可见关联'}><p>切换筛选条件或建立跨项目引用。</p></AtlasEmpty>}
          <div className="at-zoom">
            <button aria-label="缩小图谱" onClick={()=>cam.zoom(1/1.2)}><Icon name="minus" size={16}/></button>
            <button data-at-zoom onClick={()=>cam.zoom(1/v.z)} title="原始大小">{Math.round(v.z*100)}%</button>
            <button aria-label="放大图谱" onClick={()=>cam.zoom(1.2)}><Icon name="plus" size={16}/></button>
            <button aria-label="适应图谱" onClick={cam.fit}><Icon name="fit" size={16}/></button>
          </div>
        </div>
        <div className="at-player at-row">
          <button className="at-play" data-at-play disabled={!times.length} title={playing?'暂停':'回放图谱'} aria-label={playing?'暂停':'回放图谱'} onClick={playPause}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d={playing?'M3 2H7V14H3Z M9 2H13V14H9Z':'M3 1L15 8 3 15Z'}/></svg>
          </button>
          <small>{live?'当前':fullDate(at)}</small>
          <input aria-label="图谱时间" type="range" min={0} max={times.length} step={1} value={live?times.length:index} disabled={!times.length} onChange={e=>jump(Number(e.target.value))}/>
          <button className="link" data-at-live onClick={()=>jump(times.length)}>回到现在</button>
        </div>
      </section>
      <aside className="at-inspector at-scroll">
        {selected?<div className="at-article" key={selected.key}>
          <div className="at-row"><span className="at-eyebrow">{selected.point.project}</span><div className="spacer"/>
            {selected.finding && <small>v{selected.finding.revision}</small>}</div>
          {selected.finding?<><h2>{selected.finding.text}</h2>
            <div className="at-row">{selected.removed?<small>已移除</small>:<Badge f={selected.finding}/>}<small>{fullDate(selected.finding.time)}</small></div>
            {selected.finding.next && <p className="at-note">{selected.finding.next}</p>}
            <button className="link" data-at-expand onClick={()=>expand(!expanded)}><Icon name="branch" size={15}/>{expanded?'收起':'展开'} {selected.finding.sources.length} 条依据</button>
          </>:<><h2>{selected.count} 条结论</h2>
            <button className="link" onClick={()=>toggle(selected.point.project)}>{collapsed.has(selected.point.project)?'展开项目':'收起项目'}</button></>}
          <div className="at-row"><button className="btn" data-at-follow onClick={()=>m.move('trail',selected.point)}><Icon name="clock" size={14}/>研究脉络</button>
            <button className="link" onClick={()=>m.inspect(detailSeed(selected.point))}>查看原文</button></div>
          <div className="at-separator"/>
          <div className="at-row"><b>跨项目引用</b><small>{related.length}</small></div>
          {related.map(({link,rev,pending})=><button className="at-ref" key={link.id} onClick={()=>follow(link.id)}>
            <strong>{link.from.project} → {link.to.project}</strong>
            <small>{relationNames[link.kind]} · 引用 v{rev}{pending?' · 待复核':''}</small>
          </button>)}
          {!related.length && <small>这个节点还没有跨项目引用。</small>}
          <button className="link" data-at-path disabled={!related.length} onClick={()=>{expand(false);trace(selected.point);finish(null)}}>
            <Icon name="relay" size={16}/>追踪引用路径</button>
        </div>:<AtlasEmpty title="选择一个节点"><p>点击项目或结论查看详情。双击可展开，拖动画布平移，滚轮缩放。</p></AtlasEmpty>}
      </aside>
    </div>
  </>
}
