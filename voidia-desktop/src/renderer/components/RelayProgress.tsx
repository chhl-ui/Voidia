import { relayStatus, running, parked, type RelayJob } from '../lib/relay'
import { Icon } from './Icon'

const triggerNames = {
  'subgoal-verified':'阶段完成', 'branch-falsified':'分支已证伪',
  'loop-poisoned':'检测到重复操作', 'compaction-pressure':'上下文接近上限',
}
function reason(job: RelayJob) {
  if (job.error?.includes('relay-max-epochs')) return '已达到本次棒数上限。继续后最多再执行 4 棒。'
  if (job.error?.includes('relay-stagnant')) return '连续多棒没有进展，请补充新的方向再继续。'
  if (job.error?.includes('budget exceeded')) return '任务已超出预算，调整预算后才能继续。'
  if (job.status==='interrupted') return '执行中断。请核对已完成的操作，再决定是否继续。'
  return job.error
}

export function RelayProgress({job}:{job:RelayJob}) {
  const {relay:r, actionCard:card} = job
  const summary = job.summary?.replace(/(?:^|\n)\s*(?:VOIDIA|PRTS)_RELAY_JSON:\s*\{.*\}\s*$/,'').trim()
  const message = reason(job)
  return <div className="relay-progress">
    <div className="relay-goal">{job.prompt}</div>
    <div className="relay-track">
      <div className="section-head"><strong>{card?'待授权':relayStatus[job.status]}</strong>
        <span>第 <b>{r.currentEpoch}</b> 棒 / 上限 {r.maxEpochs} 棒</span></div>
      {r.maxEpochs<=32 && <div className="relay-bars" aria-hidden="true">
        {Array.from({length:r.maxEpochs},(_,i)=><i key={i} className={i<r.currentEpoch-1 || (job.status==='completed' && i<r.currentEpoch) ? 'past' : i===r.currentEpoch-1 ? 'current' : ''}/>)}
      </div>}
      <div className="line">
        <span>{r.lastTrigger ? triggerNames[r.lastTrigger] || r.lastTrigger : '等待首个检查点'}</span>
        <span>{r.artifactCount} 项产物</span>
        {!!r.tombstoneCount && <span>排除 {r.tombstoneCount} 条路径</span>}
        {!!r.stagnantEpochs && <span>无进展 {r.stagnantEpochs}/{r.maxStagnantEpochs} 棒</span>}
      </div>
    </div>
    {!!r.completedMilestones.length && <section><h3>已完成</h3>
      {r.completedMilestones.map((m,i)=><p className="relay-step" key={i}><Icon name="check" size={15}/>{m}</p>)}
    </section>}
    {(running(job) || parked(job)) && r.nextAction && r.nextAction!==job.prompt &&
      <section><h3>下一步</h3><p>{r.nextAction}</p></section>}
    {summary && <section><h3>接力结果</h3><p>{summary}</p></section>}
    {message && <p className="danger-box">{message}</p>}
    {card && <section className="relay-permissions"><h3>等待授权 · {card.tool}</h3><p>{card.reason}</p>
      {card.capabilities.map(c=><code key={c}>{c}</code>)}
      <p>授权仅限当前子会话，有效期最多 30 分钟。下一棒需重新授权。</p></section>}
    {(r.hardConstraints?.length || r.lastCheckpointId) ? <details>
      <summary>固定约束与检查点</summary>
      {r.hardConstraints?.map(c=><p key={c}>{c}</p>)}
      {r.lastCheckpointId && <small>检查点 {r.lastCheckpointId}</small>}
    </details> : null}
  </div>
}
