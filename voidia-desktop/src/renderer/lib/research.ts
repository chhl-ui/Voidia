import { validPath } from './workbench.ts'
import {indexStudies,type StudyStep,type StepDraft} from './studies.ts'
import {validateLab,type Lab} from './experiments.ts'
import type { SessionGraphLike } from './canvasLayout'
import type { TaskSnapshot } from './tasks'

export type Turn = {
  kind:'turn'; session:string; branch:string; node:string; seq:number; answerSeq:number
  question:string; excerpt:string; counter?:boolean
}
export type DocumentSource = {
  kind:'file'; path:string; mtime:number; size:number; page?:number; excerpt:string; counter?:boolean; digest?:string
}
export type Source=Turn|DocumentSource
export type FileInfo={relPath:string;name:string;mtimeMs:number;size:number;kind?:string;digest?:string}
export type FindingDraft={text:string;next:string;status:'open'|'verified'|'rejected';sources:Source[];id?:string;revision?:number}
export type Finding=FindingDraft & {id:string;revision:number;time:number;decision?:string}
export type Alternative={turn:Turn;approach:string;performance:string;risk:string;evidence:Source[]}
export type Choice={title:string;options:Alternative[];winner:number;why:string;common:string;difference:string;next:string}
export type Decision=Choice & {id:string;time:number}
export type VersionStatus='active'|'official'|'archived'
export type VersionDraft={file:DocumentSource;title:string;note:string;sources:Source[];links:{id:string;revision:number}[]}
export type Version=VersionDraft & {id:string;time:number;version:number;status:VersionStatus}
export type Milestone={id:string;time:number;title:string;note:string;turn?:Turn;sceneId?:string}
export type Review={id:string;time:number;path:string;key:string;note:string}
export type Book=Lab & {
  steps:StudyStep[]
  findings:Finding[];decisions:Decision[];tasks:string[]
  past:Finding[];removed:{id:string;time:number;revision:number}[];milestones:Milestone[]
  versions:Version[];labels:{id:string;time:number;versionId:string;status:VersionStatus}[];reviews:Review[]
}
export type SourceCheck={files:FileInfo[]|null;sessions:string[];turns:Turn[]|null;partial?:boolean}
export type HubSeed={tab:'home'|'findings'|'decisions'|'timeline'|'assets'|'impact'|'studies'|'health'|'experiments';project:string;source?:Source;focus?:Turn;id?:string}
export const versionStatus={active:'使用中',official:'正式版',archived:'已归档'}
export const statusText={open:'待验证',verified:'已核实',rejected:'已否定'}
export const healthText={ok:'已定位',changed:'文件已更新',missing:'来源缺失',outside:'已移出项目',unknown:'未能核对'}
export const when=(t:number)=>new Date(t).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})
const text=(x:unknown,limit=4000):x is string=>typeof x==='string' && x.length<=limit
const named=(x:unknown)=>text(x) && !!x.trim()
const positive=(n:number)=>Number.isSafeInteger(n) && n>0
const time=(n:number)=>Number.isFinite(n) && n>=0
export function researchKey(scope:string,persona:string,project:string) {
  if(!scope || !persona || !validPath(project) || project.includes('/')) return null
  return JSON.stringify(['voidia.research.v1',scope,persona,project])
}

export function graphTurns(session:string,g:SessionGraphLike):Turn[] {
  if(!session || g?.sessionId!==session || !Array.isArray(g.nodes) || !Array.isArray(g.branches))
    throw Error('无法核对来源会话')
  const branches=new Set(g.branches.map(b=>b.branchId))
  return g.nodes.filter(n=>branches.has(n.branchId) && n.kind!=='synthesis' && n.status==='completed' &&
    positive(n.userSeq) && positive(n.answerSeq) && named(n.nodeId) && named(n.branchId))
    .map(n=>({kind:'turn' as const,session,branch:n.branchId,node:n.nodeId,seq:n.userSeq,answerSeq:n.answerSeq,
      question:String(n.userPreview??'').slice(0,2000),excerpt:String(n.answerPreview??'').slice(0,4000)}))
    .sort((a,b)=>b.seq-a.seq)
}
export const turnMatches=(a:Turn,b:Turn)=>!!a && !!b && a.session===b.session && a.branch===b.branch &&
  a.node===b.node && a.answerSeq===b.answerSeq && a.seq===b.seq
export function originalTurn(t:Turn,r:{sessionId:string;messages:Record<string,Record<string,unknown>>}) {
  const b=r?.messages?.[t.branch+':'+t.seq]
  if(r?.sessionId!==t.session || b?.nodeId!==t.node || b.branchId!==t.branch || b.userSeq!==t.seq ||
    b.answerSeq!==t.answerSeq || typeof b.answerText!=='string' || typeof b.userText!=='string') return null
  return {question:b.userText,answer:b.answerText,partial:!!(b.userTruncated || b.answerTruncated)}
}

function validSource(s:Source,project:string) {
  if(!s || !text(s.excerpt) || (s.counter!==undefined && typeof s.counter!=='boolean')) return false
  if(s.kind==='turn') return named(s.session) && named(s.node) && named(s.branch) && positive(s.seq) && positive(s.answerSeq) && text(s.question)
  return s.kind==='file' && validPath(s.path) && s.path.startsWith(project+'/') && time(s.mtime) && time(s.size) &&
    (s.page===undefined || positive(s.page)) && (s.digest===undefined || digest(s.digest))
}
const digest=(v:unknown)=>typeof v==='string' && /^[a-f0-9]{64}$/.test(v)
export function fileSource(project:string,file:FileInfo,page?:number,excerpt=''):DocumentSource {
  const s:DocumentSource={kind:'file',path:file.relPath,mtime:file.mtimeMs,size:file.size,page,excerpt}
  if(!validSource(s,project)) throw Error('请核对项目内的文件、页码和摘录')
  return s
}
export function sourceState(s:Source,f:SourceCheck) {
  if(s.kind==='turn') {
    if(!f.sessions.includes(s.session)) return 'outside'
    if(!f.turns) return 'unknown'
    return f.turns.some(t=>turnMatches(t,s))?'ok':'missing'
  }
  if(!f.files) return 'unknown'
  const file=f.files.find(t=>t.relPath===s.path)
  if(!file) return f.partial?'unknown':'missing'
  if(file.digest && s.digest)return file.digest===s.digest?'ok':'changed'
  return file.mtimeMs===s.mtime && file.size===s.size?'ok':'changed'
}
export const sourceId=(s:Source)=>JSON.stringify(s.kind==='turn'?[s.session,s.branch,s.node,s.seq,s.answerSeq]:[s.path,s.page,s.excerpt])
export const branchId=(t:Turn)=>JSON.stringify([t.session,t.branch])
function validChoice(d:Choice,valid:(s:Source)=>boolean) {
  return d && named(d.title) && named(d.why) && named(d.common) && text(d.difference) && text(d.next) &&
    Array.isArray(d.options) && d.options.length>=2 && d.options.length<=4 &&
    Number.isInteger(d.winner) && d.winner>=0 && d.winner<d.options.length &&
    d.options.every(o=>o?.turn?.kind==='turn' && valid(o.turn) && text(o.approach) && text(o.risk) && text(o.performance)
      && Array.isArray(o.evidence) && o.evidence.every(valid)) &&
    new Set(d.options.map(o=>branchId(o.turn))).size===d.options.length
}
export function readBook(raw:string|null,project:string):Book {
  const extra={past:[],removed:[],milestones:[],versions:[],labels:[],reviews:[],steps:[],experiments:[],analyses:[],reports:[]}
  if(raw===null) return {findings:[],decisions:[],tasks:[],...extra}
  const valid=(s:Source)=>validSource(s,project)
  let b:Book
  try {b={...extra,...JSON.parse(raw)}} catch { /* Report a single actionable error below. */ }
  const stamp=(v:{id:string;time:number})=>v && named(v.id) && time(v.time)
  const finding=(v:Finding)=>stamp(v) && positive(v.revision)
      && named(v.text) && text(v.next) && Object.hasOwn(statusText,v.status) && (!v.decision || named(v.decision))
      && Array.isArray(v.sources) && v.sources.length && v.sources.every(valid)
  if(!b || !Array.isArray(b.tasks) || !b.tasks.every(named) ||
    !Array.isArray(b.findings) || !b.findings.every(finding) || !Array.isArray(b.past) || !b.past.every(finding) ||
    !Array.isArray(b.removed) || !b.removed.every(v=>stamp(v) && positive(v.revision)) ||
    !Array.isArray(b.milestones) || !b.milestones.every(v=>stamp(v) && named(v.title) && text(v.note)
      && (v.sceneId===undefined || named(v.sceneId)) && (v.turn===undefined || v.turn?.kind==='turn' && valid(v.turn))) ||
    !Array.isArray(b.versions) || !b.versions.every(v=>stamp(v) && named(v.title) && text(v.note) && positive(v.version)
      && Object.hasOwn(versionStatus,v.status) && v.file?.kind==='file' && valid(v.file) && digest(v.file.digest)
      && Array.isArray(v.sources) && v.sources.every(valid) && Array.isArray(v.links) && v.links.every(l=>l && named(l.id) && positive(l.revision))) ||
    !Array.isArray(b.labels) || !b.labels.every(v=>stamp(v) && named(v.versionId) && Object.hasOwn(versionStatus,v.status)) ||
    !Array.isArray(b.reviews) || !b.reviews.every(v=>stamp(v) && validPath(v.path) && v.path.startsWith(project+'/')
      && text(v.key,100000) && named(v.note)) ||
    !Array.isArray(b.decisions) || !b.decisions.every(v=>v && named(v.id) && time(v.time) && validChoice(v,valid)))
    throw Error('本机项目记录不可用，已保留原记录')
  indexStudies(b.steps,valid)
  const saved=new Set([...b.findings,...b.past].map(f=>f.id))
  if(b.steps.some(s=>s.finding && !saved.has(s.finding)))throw Error('推演结论记录不完整，原记录已保留')
  validateLab(b,valid)
  return b
}
export function writeBook(store:Pick<Storage,'getItem'|'setItem'>,key:string,project:string,edit:(b:Book)=>Book) {
  if(!key)throw Error('项目尚未就绪')
  const raw=JSON.stringify(edit(readBook(store.getItem(key),project)))
  const doc=readBook(raw,project)
  store.setItem(key,raw)
  return doc
}
export function saveFinding(b:Book,d:FindingDraft,decision?:string):Book {
  if(!d.text.trim() || !d.sources.length) throw Error('请填写结论，并保留至少一条来源')
  const old=b.findings.find(f=>f.id===d.id)
  if(d.id && (!old || old.revision!==d.revision)) throw Error('结论已变更，请重新打开')
  const next:Finding={...d,text:d.text.trim(),id:old?.id??crypto.randomUUID(),decision:old?.decision??decision,
    time:Date.now(),revision:(old?.revision??0)+1}
  return {...b,past:old?[old,...b.past]:b.past,findings:[structuredClone(next),...b.findings.filter(f=>f!==old)]}
}
export function recordStep(b:Book,d:StepDraft,expected?:string):Book {
  if(!d.text.trim() || !d.sources.length)throw Error('请填写内容并选择至少一条来源')
  if(d.kind!=='question'){
    const idx=indexStudies(b.steps)
    const q=idx.root.get(d.parent)
    if(!q || idx.tail.get(q.id)!==expected)throw Error('推演已变化，请刷新后重新核对')
  }
  const step:StudyStep={kind:d.kind,id:crypto.randomUUID(),time:Date.now(),text:d.text.trim(),
    ...(d.parent?{parent:d.parent}:{}),sources:structuredClone(d.sources)}
  if(d.kind==='support'||d.kind==='counter')for(const s of step.sources)s.counter=d.kind==='counter'
  if(d.kind==='conclusion'){
    b=saveFinding(b,{text:step.text,sources:step.sources,next:'',status:'open'})
    step.finding=b.findings[0].id
  }
  const steps=[...b.steps,step]
  indexStudies(steps)
  return {...b,steps}
}
export function decide(b:Book,d:Choice):Book {
  if(!validChoice(d,s=>!!s)) throw Error('请选择 2 至 4 条不同分支，填写决策名称、理由与共同结论')
  const record:Decision={...structuredClone(d),id:crypto.randomUUID(),time:Date.now()}
  const refs=new Map<string,Source>()
  for(const o of record.options) for(const s of [o.turn,...o.evidence]) refs.set(JSON.stringify([sourceId(s),!!s.counter]),s)
  return saveFinding({...b,decisions:[record,...b.decisions]},
    {text:d.common,status:'open',next:d.next,sources:[...refs.values()]},record.id)
}
export function projectTasks(snapshot:TaskSnapshot,current:string,sessions:string[],pins:string[]) {
  if(!Array.isArray(snapshot?.tasks) || snapshot.currentSessionId!==current)return []
  return snapshot.tasks.filter(t=>pins.includes(t.id) || (t.id===snapshot.boundTaskId && sessions.includes(current)))
}
