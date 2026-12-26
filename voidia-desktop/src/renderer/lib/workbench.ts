// Project-scoped desktop preferences. Never persist a draft, file body or live
// graph in a scene. Only an explicit clip captures text from another surface.
export type Panel='files'|'canvas'|'notes'|'overview'
export type Preset='research'|'reading'|'create'|'focus'|'daily'
export type Layout={name:Preset;panels:Panel[];active:Panel;axis:'rows'|'cols'|'tabs';ratio:number;cross:number}
export type ClipInput={kind:'text'|'message'|'file'|'node';title:string;text:string;path?:string;group?:string}
export type Clip=ClipInput & {id:string;time:number}
export type Location={dir:string;path?:string;top?:number;page?:number;mtime?:number}
export type Camera={x:number;y:number;zoom:number}
export type CanvasView={camera:Camera;tier:'meso'|'macro';focus:string|null;folds:string[];compact:boolean;board?:{id:string;view:Camera}}
export type Scene={
  id:string;title:string;time:number;next:string;session:string;branch:string
  page:string;layout:Layout|null;mode:'closed'|'wide'|'split';width:number;chatTop?:number
  file?:Location;files?:Location[];notes?:string;canvas?:CanvasView;node?:string;boardMode:'synapse'|'freeboard'
}
export type ProjectDesk={layout:Layout|null;notes:string;next:string;scenes:Scene[];clips:Clip[]}
export const presetNames:Record<Preset,string>={research:'科研',reading:'阅读',create:'创造',focus:'专注',daily:'日常'}
const panels:Record<Preset,Panel[]>={
  research:['files','canvas','notes'],reading:['files','notes'],create:['canvas','notes'],focus:['files'],daily:['overview','notes'],
}
export function preset(name:Preset):Layout {
  return {name,panels:[...panels[name]],active:panels[name][0],axis:name==='research'?'rows':'cols',
    ratio:name==='research'?.43:.64,cross:.66}
}
export function arrange(layout:Layout,from:Panel,to:Panel) {
  const panels=[...layout.panels],a=panels.indexOf(from),b=panels.indexOf(to)
  if(a<0 || b<0 || a===b) return layout
  panels[a]=to
  panels[b]=from
  return {...layout,panels,active:from}
}
export function togglePanel(layout:Layout,panel:Panel):Layout {
  if(!layout.panels.includes(panel)) return {...layout,panels:[...layout.panels,panel],active:panel}
  if(layout.panels.length===1) return layout
  const panels=layout.panels.filter(p=>p!==panel)
  return {...layout,panels,active:layout.active===panel?panels[0]:layout.active}
}
export function deskKey(scope:string,persona:string,project:string|undefined,session:string) {
  if(!scope || !persona || project===undefined || (!project && !session)) return null
  return JSON.stringify(['voidia.desk.v1',scope,persona,project,project?null:session])
}
export function validPath(path:unknown):path is string {
  return typeof path==='string' && !!path && path.length<=4096 && !/[\\:\x00-\x1f]/.test(path) &&
    path.split('/').every(part=>!!part && !/[. ]$/.test(part))
}
const str=(value:unknown,max=4096)=>typeof value==='string' && value.length<=max
const pos=(v:number)=>Number.isFinite(v) && v>=0
function layoutOK(v:Layout) {
  return v===null || (!!v && Object.hasOwn(panels,v.name) && ['rows','cols','tabs'].includes(v.axis)
    && [v.ratio,v.cross].every(n=>Number.isFinite(n) && n>=.15 && n<=.85)
    && Array.isArray(v.panels) && new Set(v.panels).size===v.panels.length && v.panels.includes(v.active)
    && v.panels.every(p=>['files','canvas','notes','overview'].includes(p)))
}
function clipOK(v:Clip) {
  return !!v && str(v.id) && !!v.id && pos(v.time) && str(v.title,240) && str(v.text,100000)
    && (v.group===undefined || str(v.group,60)) && ['text','message','node','file'].includes(v.kind)
    && (v.kind==='file'?validPath(v.path):v.path===undefined && !!v.text.trim())
}
const cameraOK=(c:Camera)=>c && Number.isFinite(c.x) && Number.isFinite(c.y) && pos(c.zoom) && c.zoom>=.000001 && c.zoom<=4
function locationOK(f:Location){
  return f && (f.dir==='' || validPath(f.dir)) && (!f.path || validPath(f.path)) && (f.top==null || pos(f.top))
    && (f.page==null || Number.isSafeInteger(f.page) && f.page>=1)
}
function sceneOK(v:Scene) {
  const c=v?.canvas, f=v?.file
  return v && str(v.id) && str(v.title,80) && pos(v.time) && str(v.next,2000) && str(v.session) && str(v.branch)
    && str(v.page) && ['closed','wide','split'].includes(v.mode) && ['synapse','freeboard'].includes(v.boardMode)
    && layoutOK(v.layout) && pos(v.width) && (v.chatTop==null || pos(v.chatTop)) && (v.node==null || str(v.node))
    && (!f || locationOK(f)) && (v.notes===undefined || str(v.notes,50000))
    && (v.files===undefined || Array.isArray(v.files) && v.files.every(file=>locationOK(file) && !!file.path))
    && (!c || (cameraOK(c.camera) && ['meso','macro'].includes(c.tier) && (c.focus===null || str(c.focus))
      && typeof c.compact==='boolean' && Array.isArray(c.folds) && c.folds.every(s=>str(s))
      && (!c.board || (str(c.board.id) && cameraOK(c.board.view)))))
}
export function readDesk(raw:string|null):ProjectDesk {
  if(raw===null) return {layout:null,notes:'',next:'',clips:[],scenes:[]}
  let doc:ProjectDesk
  try {doc=JSON.parse(raw)} catch { /* keep the original bytes */ }
  if(!doc || !layoutOK(doc.layout) || !str(doc.notes,50000) || !str(doc.next,2000)
    || !Array.isArray(doc.clips) || !doc.clips.every(clipOK) || !Array.isArray(doc.scenes) || !doc.scenes.every(sceneOK))
    throw Error('工作台数据不可用，已保留原记录')
  return doc
}
export function saveDesk(storage:Pick<Storage,'getItem'|'setItem'>,key:string,edit:(before:ProjectDesk)=>ProjectDesk) {
  if(!key) throw Error('工作区或项目尚未就绪')
  const next=edit(readDesk(storage.getItem(key)))
  const raw=JSON.stringify(next)
  const checked=readDesk(raw)
  storage.setItem(key,raw)
  return checked
}
export function addClips(items:Clip[],inputs:ClipInput[]) {
  const additions=inputs.map(v=>({...v,id:crypto.randomUUID(),time:Date.now()}))
  if(!additions.every(clipOK)) throw Error('请检查文件路径或文字长度，每条文字限 10 万字')
  return [...items,...additions]
}
export function moveClip(clips:Clip[],from:string,to:string) {
  const a=clips.findIndex(c=>c.id===from), b=clips.findIndex(c=>c.id===to)
  if(a<0 || b<0 || a===b) return clips
  const next=[...clips]
  next.splice(b,0,...next.splice(a,1))
  return next
}
export function clipText(item:ClipInput) {
  return ['【'+(item.path || item.title || '暂存')+'】',item.text].filter(Boolean).join('\n')
}
type FileRef={path:string;name:string;kind:string;mimeType:string}
export function draftWithClips<T extends {text:string;files:FileRef[];forkTarget?:unknown}>(draft:T,items:Clip[],attachments:FileRef[]) {
  if(draft?.forkTarget) throw Error('先处理当前的分叉草稿，再加入暂存项')
  if(draft?.text.trimStart().startsWith('/')) throw Error('先处理当前的命令草稿，再加入暂存项')
  if(!items.length) throw Error('请先选择材料')
  const files=new Map([...(draft?.files??[]),...attachments].map(f=>[f.path,f]))
  if(files.size>16) throw Error('每条消息最多添加 16 个附件')
  return {...draft,text:[draft?.text,...items.map(clipText)].filter(Boolean).join('\n\n'),files:[...files.values()]}
}
export function restoreTarget(scene:Pick<Scene,'session'|'branch'>,session:string,graph?:{sessionId?:string;branches?:{branchId:string}[]}) {
  if(scene.session!==session) return 'switch'
  if(scene.branch==='main' || !scene.session) return 'ready'
  if(graph?.sessionId!==session || !Array.isArray(graph.branches)) return 'wait'
  return graph.branches.some(b=>b.branchId===scene.branch)?'ready':'missing'
}
