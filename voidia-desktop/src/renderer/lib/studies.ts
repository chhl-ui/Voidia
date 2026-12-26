import type {Source} from './research.ts'

export const stepNames={
  question:'研究问题',hypothesis:'假设',plan:'实验方案',support:'支持证据',counter:'反证',
  holds:'暂时成立',refuted:'已证伪',conclusion:'最终结论'
}
export type StepKind=keyof typeof stepNames
export type StepDraft={kind:StepKind;parent?:string;text:string;sources:Source[]}
export type StudyStep=StepDraft & {id:string;time:number;finding?:string}
export type Trial={plan:StudyStep;results:StudyStep[]}
export type StudyBranch={
  hypothesis:StudyStep;trials:Trial[];verdict?:StudyStep;conclusion?:StudyStep
  support:number;counter:number
}
const named=(s:string)=>typeof s==='string' && s.length<=4000 && !!s.trim()
const invalid=():never=>{throw Error('推演记录的来源或顺序无效，请核对原记录')}

// Replay in insertion order. A branch closes at its verdict, and revisions
// start a new branch pointing back to it. Clock order is never a parent key.
export function indexStudies(steps:StudyStep[],valid:(s:Source)=>boolean=()=>true){
  const byId=new Map<string,StudyStep>(),root=new Map<string,StudyStep>(),tail=new Map<string,string>()
  const questions:StudyStep[]=[],branches:StudyBranch[]=[]
  const branchOf=new Map<string,StudyBranch>(),trialOf=new Map<string,Trial>()
  const findings=new Set<string>()
  if(!Array.isArray(steps))invalid()
  for(const s of steps){
    if(!s || !named(s.id) || byId.has(s.id) || !named(s.text) || !Number.isFinite(s.time) || s.time<0 ||
      !Object.hasOwn(stepNames,s.kind) || !Array.isArray(s.sources) || !s.sources.length || !s.sources.every(valid) ||
      (s.kind==='conclusion'?!named(s.finding)||findings.has(s.finding):s.finding!==undefined))invalid()
    const p=byId.get(s.parent)
    let branch=branchOf.get(s.parent)
    if(s.kind==='question'){
      if(s.parent!==undefined)invalid()
      questions.push(s)
    }else if(s.kind==='hypothesis'){
      if(!p || !['question','holds','refuted'].includes(p.kind))invalid()
      branch={hypothesis:s,trials:[],support:0,counter:0}
      branches.push(branch)
    }else if(s.kind==='conclusion'){
      if(!branch?.verdict || p!==branch.verdict || branch.conclusion)invalid()
      branch.conclusion=s
      findings.add(s.finding)
    }else{
      if(!branch || branch.verdict)invalid()
      if(s.kind==='support'||s.kind==='counter'){
        const trial=trialOf.get(s.parent)
        if(!trial || trial.plan!==p || s.sources.some(src=>!!src.counter!==(s.kind==='counter')))invalid()
        trial.results.push(s)
        trialOf.set(s.id,trial)
        branch[s.kind]++
      }else{
        if(p!==branch.hypothesis)invalid()
        if(s.kind==='plan'){
          const trial={plan:s,results:[]}
          branch.trials.push(trial)
          trialOf.set(s.id,trial)
        }else{
          if(s.kind==='holds'?!branch.support:!branch.counter)invalid()
          branch.verdict=s
        }
      }
    }
    const q=p?root.get(p.id):s
    root.set(s.id,q)
    tail.set(q.id,s.id)
    byId.set(s.id,s)
    if(branch)branchOf.set(s.id,branch)
  }
  return {byId,root,tail,questions,branches,branchOf,trialOf}
}
export type StudyIndex=ReturnType<typeof indexStudies>

// A hidden input also hides its downstream judgements, including revisions.
export function visibleStudies(steps:StudyStep[],accept:(s:Source)=>boolean){
  const {root}=indexStudies(steps)
  const hidden=new Set(steps.filter(s=>!s.sources.every(accept)).map(s=>root.get(s.id)))
  return steps.filter(s=>!hidden.has(root.get(s.id)))
}
