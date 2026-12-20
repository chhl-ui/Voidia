// World coordinates are independent of window size. The camera is the point at viewport centre.
export type Point = {x:number;y:number}
export type View = Point & {zoom:number}
export type Size = {width:number;height:number}
export type Note = Point & {id:string;h:number;text:string;color:number}
export type Stroke = {id:string;points:Point[];color:number}
export type Link = {id:string;from:string;to:string}
export type Scene = {notes:Note[];strokes:Stroke[];links:Link[]}
export type Board = {version:1;id:string;name:string;view:View;scene:Scene}
export type History = {past:Scene[];now:Scene;future:Scene[]}
export const WIDTH = 208, HEIGHT = 116
export const colors = ['麦黄','薄荷','晴蓝','紫藤','蜜桃','白纸']
const home = {x:0,y:0,zoom:1}
const MIN_ZOOM = 0.000001
const id = () => crypto.randomUUID()

export function newBoard(name='灵感随记'):Board {
  return {version:1,id:id(),name,view:home,scene:{notes:[],strokes:[],links:[]}}
}
export const center = (n:Note):Point => ({x:n.x+WIDTH/2,y:n.y+n.h/2})
export function noteAt(p:Point,text='',color=0):Note {
  return {id:id(),x:p.x-WIDTH/2,y:p.y-HEIGHT/2,h:HEIGHT,text,color}
}
export const world = (v:View,p:Point) => ({x:v.x+p.x/v.zoom,y:v.y+p.y/v.zoom})
export function zoomAt(v:View,p:Point,factor:number):View {
  const zoom = Math.max(MIN_ZOOM,Math.min(4,v.zoom*factor))
  const anchor = world(v,p)
  return {x:anchor.x-p.x/zoom,y:anchor.y-p.y/zoom,zoom}
}

export function fit(scene:Scene,{width,height}:Size):View {
  let minX=Infinity, minY=Infinity, maxX=-Infinity, maxY=-Infinity
  function include({x,y}:Point) {
    minX=Math.min(x,minX)
    minY=Math.min(y,minY)
    maxX=Math.max(x,maxX)
    maxY=Math.max(y,maxY)
  }
  for (const n of scene.notes) {
    include(n)
    include({x:n.x+WIDTH,y:n.y+n.h})
  }
  for (const s of scene.strokes) s.points.forEach(include)
  if (minX===Infinity) return home
  return {x:(minX+maxX)/2,y:(minY+maxY)/2,
    zoom:Math.max(MIN_ZOOM,Math.min(1,(width-144)/Math.max(1,maxX-minX),(height-152)/Math.max(1,maxY-minY)))}
}

export function connect(scene:Scene,from:string,to:string):Scene {
  if (from===to || scene.links.some(l=>l.from===from && l.to===to) ||
      !scene.notes.some(n=>n.id===from) || !scene.notes.some(n=>n.id===to)) return scene
  return {...scene,links:[...scene.links,{id:id(),from,to}]}
}

// Attach the endpoints to the facing edges so the arrowhead stays outside the text.
export function curve(a:Note,b:Note) {
  const start = center(a), end = center(b)
  const dx=end.x-start.x, dy=end.y-start.y
  if (Math.abs(dx)>WIDTH+12 || Math.abs(dy)<(a.h+b.h)/2+12) {
    const d = Math.sign(dx) || 1
    const x = start.x+d*(WIDTH/2+3), u=end.x-d*(WIDTH/2+7)
    const r = d*Math.max(24,Math.abs(x-u)/2)
    return `M${x} ${start.y} C${x+r} ${start.y},${u-r} ${end.y},${u} ${end.y}`
  }
  const d = Math.sign(dy)
  const y=start.y+d*(a.h/2+3), v=end.y-d*(b.h/2+7), mid=(y+v)/2
  return `M${start.x} ${y} C${start.x} ${mid},${end.x} ${mid},${end.x} ${v}`
}

export function move(scene:Scene,ids:string[],delta:Point):Scene {
  const shift = <T extends Point>(p:T) => ({...p,x:p.x+delta.x,y:p.y+delta.y})
  return {...scene,notes:scene.notes.map(n=>ids.includes(n.id)?shift(n):n),
    strokes:scene.strokes.map(s=>ids.includes(s.id)?{...s,points:s.points.map(shift)}:s)}
}
export function remove(scene:Scene,ids:string[]):Scene {
  const keep = ({id}:{id:string})=>!ids.includes(id)
  return {notes:scene.notes.filter(keep),strokes:scene.strokes.filter(keep),
    links:scene.links.filter(l=>keep(l) && !ids.includes(l.from) && !ids.includes(l.to))}
}

// Prefer the requested position. If it's occupied, walk down this column past tall notes.
export function placeBelow(notes:Note[],note:Note):Note {
  const slot = {...note}
  for (const n of [...notes].sort((a,b)=>a.y-b.y)) {
    if (Math.abs(n.x-slot.x)<WIDTH+20 && n.y+n.h+24>slot.y && n.y<slot.y+slot.h+24) slot.y=n.y+n.h+24
  }
  return slot
}

export function branch(scene:Scene,parent:string):Scene {
  const source = scene.notes.find(n=>n.id===parent)
  if (!source) return scene
  const child = placeBelow(scene.notes,noteAt({x:center(source).x+WIDTH+84,y:center(source).y},'',(source.color+1)%colors.length))
  return connect({...scene,notes:[...scene.notes,child]},parent,child.id)
}
export function mindMap():Scene {
  const notes = [noteAt({x:-154,y:0},'核心问题',0),noteAt({x:154,y:-156},'已知条件',1),
    noteAt({x:154,y:0},'待验证的假设',2),noteAt({x:154,y:156},'下一步行动',3)]
  return {notes,strokes:[],links:notes.slice(1).map(n=>({id:id(),from:notes[0].id,to:n.id}))}
}

export const historyFor = (now:Scene):History => ({past:[],now,future:[]})
export function commit(h:History,now:Scene):History {
  return now===h.now?h:{past:[...h.past.slice(-79),h.now],now,future:[]}
}
export function undo(h:History):History {
  return h.past.length?{past:h.past.slice(0,-1),now:h.past.at(-1)!,future:[h.now,...h.future]}:h
}
export function redo(h:History):History {
  return h.future.length?{past:[...h.past,h.now],now:h.future[0],future:h.future.slice(1)}:h
}

// Imported boards and persisted records pass through the same schema. Rebuild plain objects
// so unrecognised fields (including markup and prototype keys) never reach the view or storage.
export function readBoard(value:unknown):Board {
  const fail = ():never => { throw Error('白板数据损坏或版本不支持') }
  const ids = new Set<string>()
  function unique(s:string) {
    if (typeof s!=='string' || !s || s.length>100 || ids.has(s)) fail()
    ids.add(s)
    return s
  }
  const num = (n:number) => Number.isFinite(n) && Math.abs(n)<=1e12 ? n : fail()
  const pt = (p:Point) => ({x:num(p.x),y:num(p.y)})
  const paint = (n:number) => Number.isInteger(n) && n>=0 && n<colors.length?n:fail()
  const b = value as Board
  if (b?.version!==1 || typeof b.name!=='string' || !b.name.trim() || b.name.length>80 ||
    !(b.view?.zoom>=MIN_ZOOM && b.view.zoom<=4) || !Array.isArray(b.scene?.notes) ||
    !Array.isArray(b.scene?.strokes) || !Array.isArray(b.scene?.links)) fail()
  const boardId = unique(b.id)
  const notes = b.scene.notes.map(n=>({
    id:unique(n.id),...pt(n),h:n.h>=HEIGHT?num(n.h):fail(),color:paint(n.color),
    text:typeof n.text==='string'?n.text:fail(),
  }))
  const endpoints = new Set(notes.map(n=>n.id))
  const links = b.scene.links.map(l=>{
    if (!endpoints.has(l.from) || !endpoints.has(l.to) || l.from===l.to) fail()
    return {id:unique(l.id),from:l.from,to:l.to}
  })
  const strokes = b.scene.strokes.map(s=>({
    id:unique(s.id),color:paint(s.color),points:Array.isArray(s.points) && s.points.length?s.points.map(pt):fail()
  }))
  return {version:1,id:boardId,name:b.name,view:{...pt(b.view),zoom:num(b.view.zoom)},scene:{notes,links,strokes}}
}
