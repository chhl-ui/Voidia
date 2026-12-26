import {healthText,statusText,type Book,type Source} from './research.ts'
import {chartBy,chartRuns,expName,parameterText,runBy,runSources,seriesSummary,type LabReport,type Section} from './experiments.ts'
import {label,modes,type Series} from './measurements.ts'

const unique=(ids:string[])=>[...new Set(ids)]
const stamp=(id:string,rev:number)=>JSON.stringify([id,rev])
export function buildReport(b:Book,runs:string[],charts:string[],findings:string[]):LabReport{
  const plots=unique(charts).map(id=>chartBy(b,id))
  if(plots.some(p=>!p))throw Error('分析记录已变化')
  const selected=unique([...runs,...plots.flatMap(chartRuns)])
  const experiments=selected.map(id=>runBy(b,id))
  const facts=unique(findings).map(id=>b.findings.find(f=>f.id===id))
  if(!experiments.length||experiments.some(r=>!r)||facts.some(f=>!f))throw Error('请选择可用的实验和结论')
  if(experiments.length>16 || plots.length>6 || facts.length>16)throw Error('每份报告可选 16 个实验、6 张图和 16 条结论')
  const sections:Section[]=[]
  const add=(title:string,body:string,ids:string[],charts:string[]=[],links:Section['links']=[])=>{
    if(body.length>30000)throw Error('内容过长，请减少引用数量')
    sections.push({title,body,runs:ids,charts,links})
  }
  const failed=experiments.filter(r=>r.status==='failed'),done=experiments.filter(r=>r.status==='done')
  const positive=facts.filter(f=>f.status!=='rejected' && !f.sources.some(s=>s.counter))
  const negative=facts.filter(f=>!positive.includes(f))
  const fact=(f:typeof facts[number])=>'['+statusText[f.status]+'] '+f.text
  const link=(f:typeof facts[number])=>({id:f.id,revision:f.revision})
  add('研究背景与目标',unique(experiments.map(r=>r.purpose)).join('\n'),selected)
  add('实验条件与方法',experiments.map(r=>[expName(r)+'　'+r.title,r.environment,parameterText(r.params)].filter(Boolean).join('\n')).join('\n\n'),selected)
  add('实验结果',done.map(r=>expName(r)+'　'+r.result).join('\n')||'尚无成功实验记录。',done.map(r=>r.id))
  for(const a of plots){
    const base=a.difference?expName(runBy(b,a.baseline)):''
    const lines=a.series.map(s=>[expName(runBy(b,s.run)),seriesSummary(s),s.missing+' 缺失，'+s.invalid+' 无效，'+s.unmatched+' 未配对'].join(' · '))
    add(a.title,[modes[a.mode]+'图'+(base?' · 各组减去 '+base:''),...lines,a.note].filter(Boolean).join('\n'),chartRuns(a),[a.id])
  }
  add('失败方案与反证',[...failed.map(r=>expName(r)+'　'+r.issue+(r.next?'\n改进建议　'+r.next:'')),...negative.map(fact)].join('\n\n')||
    '所选材料中没有记录失败或反证。',failed.map(r=>r.id),[],negative.map(link))
  add('结论与局限',positive.map(fact).join('\n\n')||'尚未选择正向结论。请结合原始证据填写判断和适用条件。',selected,[],positive.map(link))
  add('下一步计划',unique([...experiments.map(r=>r.next),...facts.map(f=>f.next)].filter(Boolean)).join('\n')||'请补充复测计划和验收标准。',selected,[],facts.map(link))
  return {title:experiments[0].title.slice(0,140)+' · 实验报告',sections}
}
export function sectionFacts(b:Book,s:Section){
  const all=[...b.findings,...b.past]
  return s.links.map(l=>all.find(f=>f.id===l.id&&f.revision===l.revision))
}
function sectionSources(b:Book,s:Section){
  return [...s.runs.flatMap(id=>runSources(runBy(b,id))),...sectionFacts(b,s).flatMap(f=>f.sources)]
}
export const reportSources=(b:Book,r:LabReport)=>r.sections.flatMap(s=>sectionSources(b,s))
export function reportWarnings(b:Book,r:LabReport,check:(s:Source)=>keyof typeof healthText){
  const current=new Set(b.findings.map(f=>stamp(f.id,f.revision)))
  return r.sections.flatMap((s,index)=>{
    const reasons=new Set<string>()
    for(const l of s.links)if(!current.has(stamp(l.id,l.revision)))reasons.add('引用的第 '+l.revision+' 版结论已修订或移除')
    let unchecked=!reasons.size
    for(const src of sectionSources(b,s)){
      const status=check(src)
      if(status!=='ok'&&status!=='unknown')unchecked=false
      if(status!=='ok')reasons.add((src.kind==='file'?src.path:src.branch+' #'+src.seq)+' · '+healthText[status])
    }
    return reasons.size?[{index,title:s.title,unchecked,reason:[...reasons].join('、')}]:[]
  })
}
export function storeReport(b:Book,doc:LabReport):Book{
  if(!doc.title.trim()||!doc.sections.length)throw Error('请填写报告标题和正文')
  if(reportWarnings(b,doc,()=> 'ok').length)throw Error('结论已修订，请重新选择')
  const r={...structuredClone(doc),id:crypto.randomUUID(),time:Date.now()}
  return {...b,reports:[r,...b.reports]}
}
const ref=(s:Source)=>s.kind==='turn'?['会话 '+s.session+' / '+s.branch+' #'+s.seq+' → #'+s.answerSeq]:
  [s.path+(s.digest?' · SHA-256 '+s.digest:' · '+s.mtime+' / '+s.size+' B'),...(s.page?[s.path+' · 页或工作表 '+s.page]:[])]
// Preserve brush holes and ordering. Consecutive ascending rows alone can
// collapse into a range. Keep delta pairs aligned even if the base was sorted differently.
function rowInfo(name:string,s:Omit<Series,'points'>,rows:number[]){
  const column=(n:number)=>n?'〔列 '+n+'〕':''
  const axes=label(s.xName,s.xUnit)+column(s.xColumn)+' × '+label(s.yName,s.yUnit)+column(s.yColumn)
  const parts:string[]=[]
  for(let start=0;start<rows.length;start+=500){
    const slice=rows.slice(start,start+500),spans:string[]=[]
    for(let i=0;i<slice.length;i++){
      const a=slice[i]
      while(slice[i+1]===slice[i]+1)i++
      spans.push(a===slice[i]?String(a):a+'–'+slice[i])
    }
    parts.push([name,s.tab,axes,'数据行 '+spans.join('、')].filter(Boolean).join(' · '))
  }
  return parts
}
export function references(b:Book,s:Section){
  return unique([
    ...s.runs.flatMap(id=>{
      const r=runBy(b,id)
      const plan=b.steps.find(t=>t.id===r.step)
      return [expName(r)+' · '+r.title+(plan?' · 推演 '+plan.text.slice(0,160):''),...runSources(r).flatMap(ref)]
    }),
    ...s.charts.flatMap(id=>{
      const a=chartBy(b,id)
      return a.series.flatMap(v=>{
        const name=expName(runBy(b,v.run))
        return [...rowInfo(name,v,v.points.map(p=>p.row)),...(a.difference?
          rowInfo(name+' 对应基准 '+expName(runBy(b,a.baseline)),a.basis,v.points.map(p=>p.baseRow)):[])]
      })
    }),
    ...sectionFacts(b,s).flatMap(f=>['结论 '+f.id+' · 第 '+f.revision+' 版',...f.sources.flatMap(ref)])
  ])
}

// Long digests go in one shared index. Section citations retain the order of
// experiment, source, row selection and revision in the original report.
export function exportReport(b:Book,doc:LabReport,image:(id:string)=>string){
  const index=new Map<string,number>()
  const sections=doc.sections.map(s=>{
    const refs=references(b,s).map(r=>{
      if(!index.has(r))index.set(r,index.size+1)
      return '['+index.get(r)+']'
    })
    return {title:s.title,body:s.body,refs:refs.length?['依据　'+refs.join(' ')]:[],
      image:s.charts.length?image(s.charts[0]):undefined}
  })
  const refs=Array.from(index,([text,i])=>'['+i+']　'+text)
  return {title:doc.title,sections:[...sections,{title:'依据索引',body:'按各节编号核对实验、原始数据与结论版本。',refs}]}
}
