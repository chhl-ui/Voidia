import {useLayoutEffect,useMemo,useRef,useState} from 'react'
import {recordStep,sourceId,when,type Source} from '../lib/research'
import {indexStudies,stepNames,type StepDraft,type StepKind,type StudyStep,type StudyBranch} from '../lib/studies'
import {SourceList,SourcePicker} from './ProjectSources'
import type {HistoryProps} from './ProjectHistoryParts'
import {Icon} from './Icon'

type Props=HistoryProps & {health:()=>void}
type Editor=StepDraft & {expected?:string;reuse?:boolean}
const prompts:Record<StepKind,string>={
  question:'想要解释什么现象？写清范围和观测条件。',
  hypothesis:'写下可被实验推翻的预测。',
  plan:'记录变量、对照组、操作步骤与判定标准。',
  support:'哪些实际结果符合预测？',
  counter:'哪些结果与预测不符？',
  holds:'说明支持依据、例外与尚未排除的解释。',
  refuted:'哪条预测被推翻？记录判定条件和理由。',
  conclusion:'综合证据，写明适用条件与局限。'
}
const letter=(i:number)=>i<26?String.fromCharCode(65+i):String(i+1)
function distinct(sources:Source[]){
  const seen=new Set<string>()
  return sources.filter(s=>{
    const id=JSON.stringify([sourceId(s),!!s.counter,s.kind==='file' && (s.digest||s.mtime)])
    if(seen.has(id))return false
    seen.add(id)
    return true
  })
}

export function ProjectStudies({m,lab,initial,inspect,editing,finding,timeline,health}:Props){
  const idx=useMemo(()=>indexStudies(m.book.steps),[m.book.steps])
  const [selected,pick]=useState(initial)
  const [draft,edit]=useState<Editor>()
  const focus=useRef<HTMLButtonElement>(null)
  const current=idx.byId.get(selected)??idx.questions.at(-1)
  const q=current && idx.root.get(current.id)
  const branches=idx.branches.filter(b=>idx.root.get(b.hypothesis.id)===q)
  const branch=idx.branchOf.get(current?.id)
  const trial=idx.trialOf.get(current?.id)
  const open=idx.branches.filter(b=>!b.verdict)
  const unavailable=selected && !idx.byId.has(selected) && !draft
  const parent=idx.byId.get(draft?.parent)
  const position=(b:StudyBranch)=>letter(branches.indexOf(b))
  const revision=(s:StudyStep)=>s?.kind==='hypothesis' && s.parent!==q?.id
  const begin=(kind:StepKind,from?:StudyStep,reuse?:StudyStep)=>{
    const sources=kind==='holds'||kind==='refuted'?distinct(branch.trials.flatMap(t=>t.results.flatMap(r=>r.sources))):
      kind==='conclusion'?from.sources:reuse?.sources??[]
    m.report('')
    edit({kind,parent:from?.id,text:reuse?.text??'',sources,reuse:!!reuse,expected:from?idx.tail.get(idx.root.get(from.id).id):undefined})
  }
  useLayoutEffect(()=>{editing(!!draft)},[!!draft])
  useLayoutEffect(()=>{if(!draft)focus.current?.scrollIntoView({block:'nearest',inline:'nearest'})},[selected,!!draft])
  if(draft){
    const {kind,sources,text,expected}=draft
    const fixed=kind==='counter'||kind==='support'
    const setSources=(list:Source[])=>edit({...draft,sources:fixed?list.map(s=>({...s,counter:kind==='counter'})):list})
    const eligible=!!text.trim() && sources.length>0 && sources.every(s=>m.check(s)==='ok') &&
      (kind==='question'||parent && expected===idx.tail.get(idx.root.get(parent.id).id))
    const save=()=>m.save(sources,signed=>{
      let id:string
      if(m.edit(b=>{
        const next=recordStep(b,{kind,parent:draft.parent,text,sources:sources.map(signed)},expected)
        id=next.steps.at(-1).id
        return next
      })){pick(id);edit(undefined)}
    })
    return <div className="ph-compose">
      <div className="ph-line"><h2>{draft.reuse?'复用实验方案':kind==='hypothesis' && parent?.kind!=='question'?'修正假设':stepNames[kind]}</h2>
        <div className="spacer"/><button className="btn" onClick={()=>{m.report('');edit(undefined)}}>取消</button>
        <button className="btn primary" data-study-save disabled={!eligible||m.busy} onClick={save}>
          {kind==='conclusion'?'保存并加入结论库':'保存节点'}</button></div>
      <div className="ph-columns">
        <section className="ph-card ph-fields">
          {draft.reuse?<label>用于哪条假设<select aria-label="复用目标" value={draft.parent} onChange={e=>{
            const id=e.target.value
            edit({...draft,parent:id,expected:idx.tail.get(idx.root.get(id).id)})
          }}>{open.map(b=><option key={b.hypothesis.id} value={b.hypothesis.id}>{idx.root.get(b.hypothesis.id).text} / {b.hypothesis.text}</option>)}</select></label>:
          parent && <div className="ph-summary"><b>{stepNames[parent.kind]}</b>　{parent.text}</div>}
          <label>{stepNames[kind]}<textarea aria-label="推演内容" rows={4} maxLength={4000} placeholder={prompts[kind]} value={text} onChange={e=>edit({...draft,text:e.target.value})}/></label>
          {kind==='conclusion' && <small>同步保存为待验证结论，可在「结论与证据」中核实或修订。</small>}
          {(kind==='holds'||kind==='refuted') && <small>已列出本假设的实验依据。保存后这条假设结束，可继续提出修正版。</small>}
          <div className="ph-line"><h3>来源 · {sources.length}</h3><div className="spacer"/>
            {parent && !sources.length && <button className="link" data-study-inherit onClick={()=>setSources(parent.sources)}>沿用上一步来源</button>}</div>
          <SourceList m={m} inspect={inspect} sources={sources} update={setSources} fixed={fixed}/>
          {!sources.length?<small>请添加至少一条会话回答或项目文件。</small>:!eligible && text.trim() &&
            <p className="ph-warning">请核对来源和推演版本。若其他窗口已更新推演，请重新打开节点。</p>}
        </section>
        <section className="ph-card"><h3>添加依据</h3><SourcePicker m={m} inspect={inspect} sources={sources} update={setSources} fixed={fixed}/></section>
      </div>
    </div>
  }
  const node=(s:StudyStep,label=stepNames[s.kind])=><button key={s.id} data-study-node={s.kind} ref={current===s?focus:null}
    className="lab-node" aria-pressed={current===s} onClick={()=>pick(s.id)} title={s.text}>
    <span className="ph-line"><b>{label}</b><small>{s.sources.length} 条来源</small></span><strong>{s.text}</strong>
  </button>
  const action=(kind:StepKind,from:StudyStep,title:string,primary=false)=><button className={primary?'btn primary':'btn'}
    data-study-action={kind} onClick={()=>begin(kind,from)}>{title}</button>
  const jump=(s:StudyStep,title:string)=><button className="link" onClick={()=>pick(s.id)}>{title}<Icon name="arrow" size={14}/></button>
  if(unavailable)return <div className="ph-empty"><Icon name="alert" size={30}/><h2>推演来源已变化或不在当前项目</h2>
    <button className="btn" onClick={()=>pick(undefined)}>返回研究推演</button></div>
  if(!q)return <div className="ph-empty"><Icon name="branch" size={32}/><h2>从一个可验证的问题开始</h2>
    <p>并排比较多种假设，为实验记录支持或反驳它的结果。即便假设被推翻，也能追溯原始依据。</p>
    <button className="btn primary" data-study-new onClick={()=>begin('question')}><Icon name="plus" size={16}/>新建问题</button></div>
  return <>
    <div className="ph-line lab-toolbar"><h2>研究推演</h2>
      <select aria-label="研究问题" value={q.id} onChange={e=>pick(e.target.value)}>{idx.questions.slice().reverse().map(v=><option key={v.id} value={v.id}>{v.text}</option>)}</select>
      <div className="spacer"/><button className="link" onClick={health}><Icon name="sentinel" size={16}/>研究体检</button>
      <button className="btn" data-study-new onClick={()=>begin('question')}>新建问题</button>
      <button className="btn primary" data-study-add onClick={()=>begin('hypothesis',q)}><Icon name="plus" size={15}/>添加假设</button>
    </div>
    <div className="lab-grid">
      <div className="lab-map">
        {node(q)}
        <div className="lab-branches">
          {branches.map((b,i)=>{
            const {hypothesis:h,trials,verdict,conclusion}=b
            const prior=revision(h) && idx.branchOf.get(h.parent)
            return <section className="lab-track" data-current={branch===b} key={h.id}>
              {node(h,'假设 '+letter(i)+(prior?' · 修正自 '+position(prior):''))}
              {trials.map(({plan,results},n)=><div className="lab-trial" key={plan.id}>
                {node(plan,'实验 '+(n+1))}
                {results.map(s=>node(s))}
              </div>)}
              {verdict?node(verdict):<small className="lab-next">{!trials.length?'待设计实验':b.support+b.counter?'等待判断':'等待实验结果'}</small>}
              {conclusion && node(conclusion)}
            </section>
          })}
        </div>
        {!branches.length && <div className="ph-empty"><Icon name="branch"/><p>添加第一条假设，再建立实验方案。</p></div>}
      </div>
      <section className="ph-card ph-detail lab-inspector">
        <div className="ph-line"><span className="ph-tag" data-counter={['counter','refuted'].includes(current.kind)}>{branch?'假设 '+position(branch)+(current.kind==='hypothesis'?'':' · '+stepNames[current.kind]):stepNames[current.kind]}</span>
          <div className="spacer"/><small>{when(current.time)}</small></div>
        <h2>{current.text}</h2>
        {branch && <div className="lab-summary"><span>实验 {branch.trials.length}</span><span>支持 {branch.support}</span><span>反证 {branch.counter}</span></div>}
        <div className="lab-actions">
          {!branch && action('hypothesis',q,'提出假设',true)}
          {branch && !branch.verdict && <>
            {trial && action('support',trial.plan,'记录支持',true)}
            {trial && action('counter',trial.plan,'记录反证')}
            {action('plan',branch.hypothesis,'添加实验方案',!trial)}
            {!!branch.support && action('holds',branch.hypothesis,'暂时成立')}
            {!!branch.counter && action('refuted',branch.hypothesis,'已证伪')}
          </>}
          {branch?.verdict && <>
            {action('hypothesis',branch.verdict,'修正假设',true)}
            {!branch.conclusion && action('conclusion',branch.verdict,'记录最终结论')}
            {branch.conclusion && <button className="link" data-study-finding onClick={()=>{
              const id=branch.conclusion.finding
              if(m.book.findings.some(f=>f.id===id))finding(id)
              else timeline('finding:'+id+':1')
            }}>查看结论记录 <Icon name="arrow" size={14}/></button>}
          </>}
          {branch && <button className="link" data-study-lab onClick={()=>lab(m.book.analyses.find(a=>a.step===current.id)?.id??trial?.plan.id??branch.hypothesis.id)}>打开实验室 <Icon name="arrow" size={14}/></button>}
          {trial && open.length>0 && <button className="link" data-study-reuse onClick={()=>begin('plan',(open.find(b=>b!==branch)??open[0]).hypothesis,trial.plan)}>复用方案</button>}
          {revision(current) && jump(idx.byId.get(current.parent),'查看修正前的判断')}
          {current.kind==='question' && <p className="ph-note">选择左侧节点，继续添加实验、记录反证或修正假设。</p>}
        </div>
        <h3>原始依据</h3><SourceList m={m} inspect={inspect} sources={current.sources}/>
      </section>
    </div>
  </>
}
