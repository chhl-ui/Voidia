import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import { branch, center, colors, commit, connect, fit, mindMap, move, noteAt, placeBelow, redo, remove, undo,
  WIDTH, world, zoomAt, type History, type Note, type Point, type Scene, type Stroke, type View } from '../lib/whiteboard'
import type { LibraryControls } from '../lib/boardStore'
import { BoardButton, BoardHeader } from './BoardHeader'
import { BoardEmpty, Drawing, Sticky } from './BoardItems'
import { Icon } from './Icon'
import { DRAG_THRESHOLD_PX } from '../lib/canvasGestures'

type Tool = 'pointer'|'hand'|'pen'|'connect'
type Gesture = {id:number;start:Point} & (
  {kind:'pan';origin:View} | {kind:'move';ids:string[];scene:Scene} | {kind:'ink';stroke:Stroke}
)
const zero = {x:0,y:0}
const itemId = (element:EventTarget)=> (element as Element).closest<HTMLElement>('[data-id]')?.dataset.id
const difference = (a:Point,b:Point)=>({x:a.x-b.x,y:a.y-b.y})

export function BoardCanvas({library,history,modeToggle}:{library:LibraryControls;history:{current:History};modeToggle?:ReactNode}) {
  const {boards,update} = library
  const board = boards[0]
  const stage = useRef<HTMLDivElement>(null)
  const gesture = useRef<Gesture>(null)
  const [preview,setPreview] = useState<Scene>()
  const [drawing,draw] = useState<Stroke>()
  const [camera,pan] = useState<View>()
  const [tool,setTool] = useState<Tool>('pointer')
  const [space,hold] = useState(false)
  const [selected,select] = useState<string[]>([])
  const [editing,edit] = useState('')
  const [pen,setPen] = useState(1)
  const [query,search] = useState<string>()
  const [match,setMatch] = useState(0)
  const grouped = useRef('')
  const scene = preview ?? board.scene
  const view = camera ?? board.view
  const single = selected.length===1 && scene.notes.find(n=>n.id===selected[0])
  const color = tool==='pen'?pen:single?single.color:scene.strokes.find(s=>s.id===selected[0])?.color
  const empty = !scene.notes.length && !scene.strokes.length
  const results = query?.trim() ? scene.notes.filter(n=>n.text.toLowerCase().includes(query.trim().toLowerCase())) : []

  const focus = ()=>stage.current?.focus({preventScroll:true})
  const size = ()=>({width:stage.current.clientWidth,height:stage.current.clientHeight})
  function offset(p:{clientX:number;clientY:number}) {
    const r = stage.current.getBoundingClientRect()
    return {x:p.clientX-r.left-r.width/2,y:p.clientY-r.top-r.height/2}
  }
  function cancelGesture() {
    gesture.current = null
    draw(undefined)
    setPreview(undefined)
    pan(undefined)
  }
  function choose(next:Tool) {
    cancelGesture()
    setTool(next)
    search(undefined)
    select([])
    focus()
  }
  useLayoutEffect(focus,[])
  useEffect(()=>{
    const reset = ()=>{hold(false);cancelGesture()}
    window.addEventListener('blur',reset)
    return ()=>window.removeEventListener('blur',reset)
  },[])
  useEffect(()=>{
    const el = stage.current
    if (!el) return
    const wheel = (e:WheelEvent)=>{
      const text = (e.target as Element).closest<HTMLElement>('.wb-note>div,textarea')
      if (text && text.scrollHeight>text.clientHeight && !e.ctrlKey) return
      e.preventDefault()
      if (gesture.current) return
      const distance = Math.max(-200,Math.min(200,e.deltaY*(e.deltaMode?20:1)))
      update({view:zoomAt(board.view,offset(e),Math.exp(-distance*0.002))})
    }
    el.addEventListener('wheel',wheel,{passive:false})
    return ()=>el.removeEventListener('wheel',wheel)
  },[board.view,update])

  // One gesture or editing session is one undo step. The camera never enters content history.
  function apply(next:Scene,group='') {
    const h = history.current
    history.current = group && grouped.current===group ? {...h,now:next} : commit(h,next)
    grouped.current = group
    update({scene:next})
  }
  function travel(back:boolean) {
    cancelGesture()
    history.current = (back?undo:redo)(history.current)
    grouped.current=''
    edit('')
    select([])
    update({scene:history.current.now})
    focus()
  }
  function startEditing(n:Note,created=false) {
    setTool('pointer')
    select([n.id])
    search(undefined)
    edit(n.id)
    grouped.current=created?n.id:''
    const {width,height} = size()
    const p = center(n), delta = difference(p,view)
    if (view.zoom<.65 || view.zoom>1.4 || (Math.abs(delta.x)+WIDTH/2)*view.zoom>width/2-72 ||
        (Math.abs(delta.y)+n.h/2)*view.zoom>height/2-82) {
      update({view:{...p,zoom:1}})
    }
  }
  function create(p?:Point,text='') {
    const note = p?noteAt(p,text):placeBelow(scene.notes,noteAt(view,text))
    const next = {...scene,notes:[...scene.notes,note]}
    apply(next)
    startEditing(note,true)
  }
  function addChild(n:Note) {
    const next = branch(scene,n.id)
    apply(next)
    startEditing(next.notes.at(-1),true)
  }
  function duplicate(n:Note) {
    const copy = {...n,id:crypto.randomUUID(),x:n.x+30,y:n.y+30}
    apply({...scene,notes:[...scene.notes,copy]})
    select([copy.id])
    focus()
  }
  function discard() {
    if (!selected.length) return
    apply(remove(scene,selected))
    choose('pointer')
  }
  function paint(color:number) {
    if (tool==='pen') setPen(color)
    else {
      const tint = <T extends {id:string}>(v:T)=>selected.includes(v.id)?{...v,color}:v
      apply({...scene,notes:scene.notes.map(tint),strokes:scene.strokes.map(tint)})
    }
    focus()
  }
  function fitAll() {
    update({view:fit(scene,size())})
    focus()
  }
  function find(text:string,index:number) {
    search(text)
    setTool('pointer')
    const hits = text.trim()?scene.notes.filter(n=>n.text.toLowerCase().includes(text.trim().toLowerCase())):[]
    const i = hits.length ? (index+hits.length)%hits.length : 0
    setMatch(i)
    if (hits.length) update({view:{...center(hits[i]),zoom:1}})
    select(hits.length?[hits[i].id]:[])
  }

  function down(e:PointerEvent<HTMLDivElement>) {
    if (gesture.current || !e.isPrimary || e.button>1 || (e.target as Element).closest('textarea')) return
    e.preventDefault()
    focus()
    search(undefined)
    const target = itemId(e.target)
    const data = {id:e.pointerId,start:offset(e)}
    const hand = space || tool==='hand' || e.button===1
    if (hand) {
      gesture.current={...data,kind:'pan',origin:view}
    } else if (tool==='pen') {
      const stroke = {id:crypto.randomUUID(),color:pen,points:[world(view,data.start)]}
      gesture.current={...data,kind:'ink',stroke}
      draw(stroke)
    } else if (tool==='connect' && target) {
      if (!scene.notes.some(n=>n.id===target)) return
      if (!single) select([target])
      else {
        apply(connect(scene,single.id,target))
        choose('pointer')
      }
      return
    } else if (target) {
      if (e.shiftKey) {
        select(selected.includes(target)?selected.filter(id=>id!==target):[...selected,target])
        return
      }
      const ids = selected.includes(target)?selected:[target]
      select(ids)
      if (!scene.links.some(l=>l.id===target)) gesture.current={...data,kind:'move',ids,scene}
    } else {
      select([])
      gesture.current={...data,kind:'pan',origin:view}
    }
    if (gesture.current) (e.target as Element).setPointerCapture(e.pointerId)
  }
  function progress(e:PointerEvent<HTMLDivElement>,done=false) {
    const g = gesture.current
    if (!g || g.id!==e.pointerId) return
    const p = offset(e)
    const delta = difference(world(view,p),world(view,g.start))
    if (g.kind==='ink') {
      const next = world(view,p)
      const last = g.stroke.points.at(-1)
      if (Math.hypot(last.x-next.x,last.y-next.y)*view.zoom>1.5) g.stroke.points.push(next)
      if (done) apply({...scene,strokes:[...scene.strokes,g.stroke]})
      else draw({...g.stroke})
    } else if (g.kind==='pan') {
      const position = {...difference(g.origin,delta),zoom:g.origin.zoom}
      if (done && (delta.x || delta.y)) update({view:position})
      else pan(position)
    } else if (Math.hypot(delta.x,delta.y)*view.zoom>=DRAG_THRESHOLD_PX) {
      const next = move(g.scene,g.ids,delta)
      if (done) apply(next)
      else setPreview(next)
    }
    if (done) cancelGesture()
  }
  function key(e:KeyboardEvent<HTMLDivElement>) {
    if (e.nativeEvent.isComposing || e.altKey || (e.target as Element).closest('textarea,input,dialog')) return
    const k = e.key.toLowerCase()
    if (k==='escape') { choose('pointer'); return }
    if (gesture.current) return
    if (e.ctrlKey || e.metaKey) {
      if (k==='z' || k==='y') travel(k==='z' && !e.shiftKey)
      else if (k==='f') find('',0)
      else if (k==='d' && single) duplicate(single)
      else if (k==='a') select([...scene.notes,...scene.strokes].map(n=>n.id))
      else return
    } else if (k===' ' && e.target===stage.current) hold(true)
    else if (e.repeat) return
    else if (k==='delete' || k==='backspace') discard()
    else if (k==='tab' && !e.shiftKey && single && e.target===stage.current) addChild(single)
    else if (k==='enter' && single && e.target===stage.current) startEditing(single)
    else if (k==='t') create()
    else if (k==='f') fitAll()
    else if (k==='v') choose('pointer')
    else if (k==='p') choose('pen')
    else if (k==='l') choose('connect')
    else return
    e.preventDefault()
    e.stopPropagation()
  }

  let step = 22*view.zoom
  while (step<14) step*=2
  while (step>32) step/=2
  const bg = (v:number)=>'calc(50% + '+(-v*view.zoom%step)+'px)'
  const hint = tool==='connect' ? (single?'点击目标便签':'依次点击两张便签') :
    tool==='pen'?'拖动画线，按 V 返回选择':editing?'Tab 添加分支 · Ctrl+Enter 完成':
    selected.length?'Shift 多选 · Delete 删除':'拖动平移 · 滚轮缩放 · 双击写便签'
  return <div className="wb-inner" onKeyDown={key} onKeyUp={e=>{if (e.key===' ') hold(false)}}
    onPaste={e=>{
      if ((e.target as Element).closest('textarea,input,dialog')) return
      const text = e.clipboardData.getData('text/plain')
      if (text && !gesture.current) {e.preventDefault();create(undefined,text)}
    }}>
    <BoardHeader library={library} canUndo={!!history.current.past.length} canRedo={!!history.current.future.length}
      onUndo={()=>travel(true)} onRedo={()=>travel(false)} search={()=>find('',0)} modeToggle={modeToggle}/>
    <div className="wb-body">
      <div className="wb-stage" ref={stage} tabIndex={0} aria-label="白板画布" data-tool={space?'hand':tool}
        style={{backgroundSize:step+'px '+step+'px',backgroundPosition:bg(view.x)+' '+bg(view.y)}}
        onPointerDown={down} onPointerMove={e=>progress(e)} onPointerUp={e=>progress(e,true)}
        onDragOver={e=>{
          if (!e.dataTransfer.types.includes('Files') && e.dataTransfer.types.includes('text/plain')) {
            e.preventDefault()
            e.dataTransfer.dropEffect='copy'
          }
        }}
        onDrop={e=>{
          e.preventDefault()
          const text = e.dataTransfer.getData('text/plain')
          if (text && !gesture.current && !e.dataTransfer.files.length) create(world(view,offset(e)),text)
        }}
        onPointerCancel={cancelGesture} onLostPointerCapture={e=>{if (e.pointerId===gesture.current?.id) cancelGesture()}}
        onDoubleClick={e=>{
          if (tool!=='pointer' || space || (e.target as Element).closest('textarea')) return
          const id = itemId(e.target), note=scene.notes.find(n=>n.id===id)
          if (note) startEditing(note)
          else if (!id) create(world(view,offset(e)))
        }}>
        <div className="wb-world" style={{transform:`scale(${view.zoom}) translate(${-view.x}px,${-view.y}px)`}}>
          <Drawing scene={scene} selected={selected} draft={drawing}/>
          {scene.notes.map(n=><Sticky key={n.id} note={n} editing={editing===n.id} selected={selected.includes(n.id)}
            change={(text,h)=>apply({...scene,notes:scene.notes.map(v=>v.id===n.id?{...n,text,h}:v)},n.id)}
            finish={()=>{edit('');grouped.current='';if(document.activeElement?.tagName==='TEXTAREA') focus()}}
            branch={()=>addChild(n)}/>)}
        </div>
      </div>
      {empty && tool==='pointer' && !drawing && <BoardEmpty create={()=>create()} template={()=>{
        const next = mindMap()
        apply(next)
        update({view:fit(next,size())})
        focus()
      }}/>}
      <div className="wb-tools wb-float" aria-label="画布工具">
        <BoardButton label="选择" tip="选择 · V" icon="pointer" pressed={tool==='pointer'} onClick={()=>choose('pointer')}/>
        <BoardButton label="平移" tip="平移 · 按住空格" icon="hand" pressed={tool==='hand'} onClick={()=>choose('hand')}/>
        <i/>
        <BoardButton label="添加便签" tip="添加便签 · T" icon="sticky" onClick={()=>create()}/>
        <BoardButton label="连线" tip="连线 · L" icon="connect" pressed={tool==='connect'} onClick={()=>choose('connect')}/>
        <BoardButton label="画笔" tip="画笔 · P" icon="pen" pressed={tool==='pen'} onClick={()=>choose('pen')}/>
      </div>
      {query!==undefined ? <div className="wb-search wb-float">
        <Icon name="search" size={16}/>
        <input type="search" autoFocus aria-label="搜索便签" placeholder="搜索便签" value={query}
          onChange={e=>find(e.target.value,0)} onKeyDown={e=>{
            if (e.nativeEvent.isComposing) return
            if (e.key==='Enter') find(query,match+(e.shiftKey?-1:1))
            if (e.key==='Escape') {search(undefined);focus()}
          }}/>
        <small>{results.length?match+1:0}/{results.length}</small>
        <BoardButton label="上一张" icon="up" onClick={()=>find(query,match-1)} disabled={!results.length}/>
        <BoardButton label="下一张" icon="down" onClick={()=>find(query,match+1)} disabled={!results.length}/>
        <BoardButton label="关闭查找" icon="close" onClick={()=>{search(undefined);focus()}}/>
      </div> : tool==='connect' ? <div className="wb-tip wb-float">{hint}<BoardButton label="取消连线" icon="close" onClick={()=>choose('pointer')}/></div> :
        (tool==='pen'||!!selected.length) && <div className="wb-actions wb-float">
          {(tool==='pen'||scene.strokes.some(s=>selected.includes(s.id))||scene.notes.some(n=>selected.includes(n.id))) &&
            colors.map((name,i)=><button key={i} title={name} aria-label={name} aria-pressed={color===i} data-color={i}
              className={'wb-color'+(tool==='pen'?' ink':'')} onClick={()=>paint(i)}/>)}
          {single && <>
            <i/>
            <BoardButton label="添加分支" tip="添加分支 · Tab" icon="branch" onClick={()=>addChild(single)}/>
            <BoardButton label="复制便签" tip="复制便签 · Ctrl+D" icon="copy" onClick={()=>duplicate(single)}/>
          </>}
          {!!selected.length && <BoardButton label="删除选中项" tip="删除选中项 · Delete" icon="trash" onClick={discard}/>}
        </div>}
      <div className="wb-zoom wb-float">
        <BoardButton label="缩小" icon="minus" onClick={()=>{update({view:zoomAt(view,zero,.8)});focus()}}/>
        <button title="恢复 100%" onClick={()=>{update({view:{...view,zoom:1}});focus()}}>{view.zoom<.01?'<1':Math.round(view.zoom*100)}%</button>
        <BoardButton label="放大" icon="plus" onClick={()=>{update({view:zoomAt(view,zero,1.25)});focus()}}/>
        <i/><BoardButton label="适应全部" tip="适应全部 · F" icon="fit" onClick={fitAll}/>
      </div>
      <small className="wb-hint">{hint}</small>
    </div>
  </div>
}
