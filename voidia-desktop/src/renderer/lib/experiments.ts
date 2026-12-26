import {saveFinding,recordStep,sourceId,type Book,type Source,type DocumentSource} from './research.ts'
import {describe,format,modes,type Series,type Mode} from './measurements.ts'

export type Param={name:string;value:string}
export type ExperimentDraft={
  title:string;purpose:string;environment:string;params:Param[];status:'done'|'failed'
  result:string;issue?:string;next:string;sources:Source[];data?:DocumentSource
  step?:string;scene?:string;copyOf?:string
}
export type Experiment=ExperimentDraft & {id:string;time:number;no:number}
export type AnalysisDraft={
  title:string;mode:Mode;difference:boolean;baseline?:string;basis?:Omit<Series,'points'>;series:Series[]
  note:string;plan?:string;counter?:boolean;expected?:string
}
export type Analysis=AnalysisDraft & {id:string;time:number;finding:string;step?:string}
export type Section={title:string;body:string;runs:string[];charts:string[];links:{id:string;revision:number}[]}
export type LabReport={title:string;sections:Section[]}
export type SavedReport=LabReport & {id:string;time:number}
export type Lab={experiments:Experiment[];analyses:Analysis[];reports:SavedReport[]}
export const expName=(r:Experiment)=>'EXP-'+String(r.no).padStart(3,'0')
export const runSources=(r:Experiment):Source[]=>r.data?[r.data,...r.sources]:r.sources
export const chartRuns=(a:AnalysisDraft)=>[...(a.difference?[a.baseline]:[]),...a.series.map(s=>s.run)]
export const runBy=(b:Book,id:string)=>b.experiments.find(v=>v.id===id)
export const chartBy=(b:Book,id:string)=>b.analyses.find(v=>v.id===id)
export const parameterText=(params:Param[])=>params.map(p=>p.name+' = '+p.value).join('\n')
export function parameters(raw:string):Param[]{
  const result:Param[]=[]
  for(const line of raw.split(/\r?\n/)){
    if(!line.trim())continue
    const index=line.search(/[=：:]/)
    const name=line.slice(0,index).trim(),value=line.slice(index+1).trim()
    if(index<1||!name||!value||name.length>80||value.length>240||result.length>=60)
      throw Error('参数每行填写「名称 = 数值及单位」，最多 60 行')
    if(result.some(p=>p.name===name))throw Error('参数重复 · '+name)
    result.push({name,value})
  }
  return result
}
export function parameterDiff(a:Param[],b:Param[]){
  const left=new Map(a.map(v=>[v.name,v.value])),right=new Map(b.map(v=>[v.name,v.value]))
  return [...new Set([...left.keys(),...right.keys()])].flatMap(name=>{
    const before=left.get(name),after=right.get(name)
    return before===after?[]:[{name,before,after}]
  })
}
export function copySetup(r:Experiment):ExperimentDraft{
  return {title:r.title.slice(0,152)+' · 复测',purpose:r.purpose,environment:r.environment,params:structuredClone(r.params),
    status:'done',result:'',issue:'',next:'',sources:[],copyOf:r.id,step:r.step}
}
const text=(v:unknown,n=4000):v is string=>typeof v==='string' && v.length<=n
const named=(v:unknown,n=4000)=>text(v,n)&&!!v.trim()
const positive=(v:number)=>Number.isSafeInteger(v)&&v>0
const stamp=()=>({id:crypto.randomUUID(),time:Date.now()})
const ids=(v:string[])=>Array.isArray(v)&&v.every(id=>named(id))&&new Set(v).size===v.length
function validateRun(r:ExperimentDraft){
  if(!named(r.title,160)||!named(r.purpose)||!text(r.environment)||!text(r.result)||!text(r.next)||!text(r.issue??'')||
    !['done','failed'].includes(r.status))throw Error('请填写实验名称、目的和运行条件')
  if(r.status==='failed'?!r.issue?.trim():!r.result.trim())throw Error(r.status==='failed'?'请记录失败原因':'请记录实验结果')
  if(!Array.isArray(r.params)||r.params.length>60||r.params.some(v=>!named(v?.name,80)||!named(v?.value,240))||
    new Set(r.params.map(v=>v.name)).size!==r.params.length)throw Error('请核对实验参数')
  if(!Array.isArray(r.sources)||!r.sources.length&&!r.data)throw Error('请添加原始数据、代码文件或会话依据')
  if(r.data!==undefined && (r.data?.kind!=='file'||!r.data.digest||!/\.(csv|tsv|txt|dat|json|xlsx?)$/i.test(r.data.path)))throw Error('实验数据格式或版本信息不完整')
}
export function addExperiment(b:Book,d:ExperimentDraft):Book{
  validateRun(d)
  if(d.step && !b.steps.some(s=>s.id===d.step && ['hypothesis','plan'].includes(s.kind)) || d.copyOf && !runBy(b,d.copyOf))
    throw Error('原实验或推演已变化，请重新选择')
  const r={...structuredClone(d),...stamp(),no:(b.experiments[0]?.no??0)+1,title:d.title.trim()}
  return {...b,experiments:[r,...b.experiments]}
}
function validateChart(a:AnalysisDraft,runs:Map<string,Experiment>){
  if(!named(a.title,160)||!text(a.note)||typeof a.difference!=='boolean'||!Object.hasOwn(modes,a.mode)||
    !Array.isArray(a.series)||!a.series.length||a.series.length+Number(a.difference)>4||
    (a.difference?!a.baseline||a.basis?.run!==a.baseline:a.baseline!==undefined||a.basis!==undefined)||!ids(chartRuns(a))||chartRuns(a).some(id=>!runs.get(id)?.data)||
    a.counter!==undefined && typeof a.counter!=='boolean')throw Error('图表或实验来源无效')
  let count=0
  for(const s of a.series){
    if(!named(s.xName,200)||!named(s.yName,200)||!text(s.xUnit,60)||!text(s.yUnit,60)||
      !Array.isArray(s.points)||!s.points.length||s.points.some(p=>!positive(p?.row)||!Number.isFinite(p.x)||!Number.isFinite(p.y)||
        (a.difference?!positive(p.baseRow):p.baseRow!==undefined)))throw Error('图表数据不完整')
    count+=s.points.length
  }
  const first=a.series[0]
  for(const s of [...a.series,...(a.basis?[a.basis]:[])]){
    if(s.xName!==first.xName||s.yName!==first.yName||s.xUnit!==first.xUnit||s.yUnit!==first.yUnit||
      !text(s.tab,255)||![s.sheet,s.invalid,s.missing,s.unmatched].every(n=>Number.isSafeInteger(n)&&n>=0)||
      s.xColumn!==undefined && (!Number.isInteger(s.xColumn)||s.xColumn<0||s.xColumn>128)||
      s.yColumn!==undefined && (!positive(s.yColumn)||s.yColumn>128||s.yColumn===s.xColumn))throw Error('图表坐标或差值基准不完整')
  }
  if(count>5000)throw Error('一次最多留存 5,000 点，请框选研究区间后保存')
}
export function seriesSummary(s:Series){
  const {count,min,max,mean}=describe(s.points)
  if(count===1)return '1 点，'+s.xName+' '+s.points[0].x+(s.xUnit?' '+s.xUnit:'')+'，数值 '+s.points[0].y+(s.yUnit?' '+s.yUnit:'')
  return count+' 点，范围 '+format(min)+' 至 '+format(max)+'，均值 '+format(mean)+(s.yUnit?' '+s.yUnit:'')
}
export function addAnalysis(b:Book,a:AnalysisDraft):Book{
  const runs=new Map(b.experiments.map(r=>[r.id,r]))
  validateChart(a,runs)
  const refs=new Map<string,Source>()
  const stats:string[]=[]
  for(const id of chartRuns(a)){
    const run=runs.get(id),s=a.series.find(v=>v.run===id)
    const summary=expName(run)+' · '+(s?(a.difference?'差值 · ':'')+s.yName+' · '+seriesSummary(s):'差值基准')
    stats.push(summary)
    const data={...run.data,page:(s??a.basis).sheet||undefined,excerpt:summary,counter:!!a.counter}
    refs.set(sourceId(data),data)
    for(const source of run.sources)refs.set(sourceId(source),{...source,counter:!!a.counter})
  }
  const sources=[...refs.values()]
  const body=[a.title,a.note.trim(),...stats].filter(Boolean).join('\n')
  if(body.length>4000)throw Error('请缩短分析记录')
  let step:string
  if(a.plan){
    b=recordStep(b,{parent:a.plan,kind:a.counter?'counter':'support',text:body,sources},a.expected)
    step=b.steps.at(-1).id
  }
  b=saveFinding(b,{text:body,status:'open',next:'',sources})
  return {...b,analyses:[{...structuredClone(a),...stamp(),step,finding:b.findings[0].id},...b.analyses]}
}
export function validateLab(b:Book,valid:(s:Source)=>boolean){
  const unique=new Set<string>()
  function checkStamp(r:{id:string;time:number}){
    if(!named(r?.id)||unique.has(r.id)||!positive(r.time))throw Error('实验记录编号无效')
    unique.add(r.id)
  }
  if(!Array.isArray(b.experiments)||!Array.isArray(b.analyses)||!Array.isArray(b.reports))throw Error('实验记录不可读取')
  const steps=new Map(b.steps.map(s=>[s.id,s]))
  const runs=new Map<string,Experiment>()
  let lastNo=0
  for(const r of [...b.experiments].reverse()){
    checkStamp(r);validateRun(r)
    if(!positive(r.no)||r.no<=lastNo||!runSources(r).every(valid)||
      r.scene!==undefined&&!named(r.scene)||r.step!==undefined&&!['plan','hypothesis'].includes(steps.get(r.step)?.kind)||
      r.copyOf!==undefined&&!runs.has(r.copyOf))throw Error('实验来源或顺序有误')
    lastNo=r.no
    runs.set(r.id,r)
  }
  const revisions=new Set([...b.findings,...b.past].map(f=>JSON.stringify([f.id,f.revision])))
  const charts=new Map<string,Analysis>()
  for(const a of b.analyses){
    checkStamp(a);validateChart(a,runs)
    if(!revisions.has(JSON.stringify([a.finding,1])) || a.step && (!a.plan||steps.get(a.step)?.parent!==a.plan) ||
      a.plan && (steps.get(a.plan)?.kind!=='plan'||steps.get(a.step)?.kind!==(a.counter?'counter':'support')))throw Error('缺少分析依据')
    charts.set(a.id,a)
  }
  for(const r of b.reports){
    checkStamp(r)
    if(!named(r.title,160)||!Array.isArray(r.sections)||!r.sections.length||r.sections.length>24||
        r.sections.some(s=>!named(s?.title,160)||!text(s.body,30000)||!ids(s.runs)||!ids(s.charts)||
          s.runs.some(id=>!runs.has(id))||s.charts.length>1||s.charts.some(id=>!charts.has(id)||chartRuns(charts.get(id)).some(run=>!s.runs.includes(run)))||
          !Array.isArray(s.links)||s.links.some(l=>!revisions.has(JSON.stringify([l?.id,l?.revision])))))
      throw Error('报告引用或内容不完整')
  }
}
