import {activeLink,linkState,type Library} from './atlas.ts'
import {monitoredVersions,versionLabel,type Impact} from './projectHistory.ts'
import {indexStudies,stepNames} from './studies.ts'
import {reportWarnings} from './labReports.ts'
import {healthText,type Book,type Source} from './research.ts'

export const healthGroups={pending:'等待验证',conflicts:'证据分歧',stale:'旧版与变化',unchecked:'来源待查',verified:'已核实',reuse:'可复用实验'}
export type HealthGroup=keyof typeof healthGroups
export type HealthItem={
  tab:'findings'|'studies'|'assets'|'links'|'decisions'|'experiments';id:string;title:string;reason:string;action:string
  path?:string;sources?:Source[];pinned?:string
}
type Status=keyof typeof healthText
export function researchHealth(b:Book,check:(s:Source)=>Status,changes:Impact[],lib?:Library,home?:string){
  const groups:Record<HealthGroup,HealthItem[]>={verified:[],pending:[],stale:[],unchecked:[],conflicts:[],reuse:[]}
  const inspect=(base:Pick<HealthItem,'id'|'title'|'tab'|'sources'>)=>{
    const bad=base.sources.filter(s=>check(s)!=='ok')
    if(!bad.length)return true
    const reasons=[...new Set(bad.map(s=>healthText[check(s)]))]
    if(bad.some(s=>check(s)!=='changed') || base.tab==='studies')
      groups.unchecked.push({...base,sources:bad,reason:reasons.join(' · '),action:'核对来源位置，必要时重新选取原始依据。'})
    return false
  }
  const current=new Map(b.findings.map(f=>[f.id,f]))
  for(const f of b.findings){
    const row={id:f.id,title:f.text,tab:'findings' as const,sources:f.sources}
    const valid=inspect(row)
    if(f.status==='verified' && valid)groups.verified.push({...row,reason:'第 '+f.revision+' 版 · 已标记核实，来源可定位',action:'复用前确认实验条件仍然适用。'})
    if(f.status==='open')groups.pending.push({...row,reason:'结论待验证',action:f.next||'补充独立证据，再修订验证状态。'})
    if(f.status!=='rejected' && f.sources.some(s=>s.counter) && f.sources.some(s=>!s.counter))
      groups.conflicts.push({...row,reason:'同一结论同时有依据与反证',action:'比较取样条件和测量方法，记录分歧原因。'})
  }
  for(const d of b.decisions)inspect({tab:'decisions',id:d.id,title:d.title,sources:d.options.flatMap(o=>[o.turn,...o.evidence])})
  for(const v of monitoredVersions(b)){
    const row={tab:'assets' as const,id:v.id,title:versionLabel(v)}
    inspect({...row,sources:[v.file,...v.sources]})
    for(const l of v.links){
      const now=current.get(l.id)
      if(now?.revision===l.revision)continue
      groups.stale.push({...row,pinned:'finding:'+l.id+':'+l.revision,
        reason:'引用了结论第 '+l.revision+' 版，'+(now?'当前为第 '+now.revision+' 版':'当前结论已移除'),
        action:'对照引用时的判断，决定是否修订报告并留存新版本。'})
    }
  }
  for(const h of changes){
    for(const t of h.targets){
      if(t.kind==='finding' && current.get(t.id)?.revision!==t.revision)continue
      const tab=t.kind==='finding'?'findings':t.kind==='decision'?'decisions':'assets'
      const reason=(h.reason==='missing'?'已找不到':'已更新')+' · '+h.path+(t.direct?'':' · 经由 '+t.via)
      groups.stale.push({id:t.id,title:t.title,tab,path:h.path,reason,sources:t.source?[t.source]:[],
        action:h.review?'已有复核意见 · '+h.review.note:'查看原始版本与当前文件，记录复核意见。'})
    }
  }
  const idx=indexStudies(b.steps)
  const ok=new Set<string>()
  for(const s of b.steps){
    if(inspect({id:s.id,title:s.text,tab:'studies',sources:s.sources}))ok.add(s.id)
  }
  for(const branch of idx.branches){
    const {hypothesis:h,trials,verdict,support,counter}=branch
    const row={id:h.id,title:h.text,tab:'studies' as const,sources:h.sources}
    if(!verdict){
      const action=!trials.length?'设计控制变量和判定标准。':!support&&!counter?'按方案记录测量结果和依据。':'核对正反证据，再作出阶段判断。'
      groups.pending.push({...row,reason:'假设 · '+trials.length+' 个方案 · '+support+' 条支持 · '+counter+' 条反证',action})
      if(support && counter)groups.conflicts.push({...row,reason:'同一假设下有 '+support+' 条支持和 '+counter+' 条反证',
        sources:trials.flatMap(t=>t.results.flatMap(s=>s.sources)),action:'逐项比较实验条件，复测差异最大的结果。'})
    }
    for(const {plan,results} of trials){
      if(!results.length || ![plan,h,...results].every(s=>ok.has(s.id)))continue
      groups.reuse.push({id:plan.id,tab:'studies',title:plan.text,reason:results.length+' 条结果 · '+(verdict?stepNames[verdict.kind]:'尚未判断'),
        action:'核对实验条件与原始记录，可沿用此方案设计对照。',sources:results.flatMap(r=>r.sources)})
    }
  }
  if(lib)for(const l of lib.links){
    if(!activeLink(l) || l.to.project!==home)continue
    const {pin,target,pending}=linkState(lib,l)
    const row={tab:'links' as const,id:l.id,title:target?.text??pin?.text??'项目引用'}
    if(pending)groups.stale.push({...row,reason:l.from.project+' 的引用有变化',action:'查看固定版与最新版，决定保留、更新或解除引用。'})
    if(l.kind==='counter' && pin)groups.conflicts.push({...row,reason:'来自 '+l.from.project+' 的反证 · '+pin.text,
      action:'对照两边的证据，核对适用条件和版本。'})
  }
  for(const r of b.reports){
    const warnings=reportWarnings(b,r,check)
    if(!warnings.length)continue
    const pending=warnings.every(w=>w.unchecked)
    groups[pending?'unchecked':'stale'].push({tab:'experiments',id:r.id,title:r.title,
      reason:warnings.length+' 个章节需要核对',action:'查看标注的章节和原始实验，核对后使用最新记录生成报告。'})
  }
  return groups
}
