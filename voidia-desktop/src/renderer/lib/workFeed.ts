// The two owner summaries are bounded samples. Keep work states and reminders distinct.
export interface Handoff {
  isCrossDay?: boolean
  absenceLabel?: string
  openTasks?: {id:string; title:string; phase:string; updatedAt:number}[]
  dueIntents?: {intentId:string; action:string; fireAtMs:number}[]
  recentBgOrRuns?: {kind:'background'|'exploration'; id:string; status:string; label:string; updatedAtMs:number}[]
  kbAlertCounts?: {retracted:number; conflicted:number; superseded:number}
  pendingPriestessHint?: {noteId:string; hint:string}
}

export interface WorkRow {
  id:string
  title:string
  status:string
  target:'task'|'intents'|'explore'|'kb'|'proactive'
  icon:'list'|'proactive'|'explore'|'relay'|'memory'|'sticky'
  attention:boolean
  at?:number
  finished?:boolean
}

const labels: Record<string,string> = {
  draft:'草稿', active:'进行中', paused:'已暂停', blocked:'受阻', verifying:'核验中',
  queued:'排队中', running:'运行中', interrupted:'已中断', failed:'失败',
  scout:'初步探索', deep:'深入探索', converge:'收敛中', done:'已完成', completed:'已完成', cancelled:'已取消',
}
const needsOwner = new Set(['blocked','interrupted','failed','verifying'])
const finished = new Set(['done','completed','cancelled'])

export type FeedView = 'preview' | 'attention' | 'all'

// workFeed sorts attention first. A short preview should never hide a decision.
export function workSummary(rows:WorkRow[], view:FeedView) {
  const important = rows.filter(row=>row.attention)
  const preview = Math.max(3,important.length)
  const visible = view==='attention' && important.length ? important :
    view==='all' ? rows : rows.slice(0,preview)
  return {visible,attention:important.length,hidden:Math.max(0,rows.length-preview)}
}

export function nextReminder(handoff:Handoff | undefined, now:number) {
  let earliest = Infinity
  for (const {fireAtMs} of handoff?.dueIntents ?? []) {
    if (fireAtMs>now && fireAtMs<earliest) earliest = fireAtMs
  }
  return Number.isFinite(earliest) ? earliest : undefined
}

export function workFeed(handoff:Handoff | undefined, now:number): WorkRow[] {
  if (!handoff) return []
  const rows:WorkRow[] = []
  for (const task of handoff.openTasks ?? []) {
    rows.push({id:task.id, target:'task', icon:'list', title:task.title || '待办事项',
      at:task.updatedAt, status:labels[task.phase] || '待办', attention:needsOwner.has(task.phase)})
  }
  for (const reminder of handoff.dueIntents ?? []) {
    // The owner returns the next pending reminders, including those in the future.
    const due = Number.isFinite(reminder.fireAtMs) && reminder.fireAtMs <= now
    rows.push({id:reminder.intentId, target:'intents', icon:'proactive', title:reminder.action,
      status:due ? '已到期' : '待提醒', at:reminder.fireAtMs, attention:due})
  }
  for (const run of handoff.recentBgOrRuns ?? []) {
    rows.push({id:run.id, target:'explore', icon:run.kind==='exploration' ? 'explore' : 'relay',
      title:run.label, at:run.updatedAtMs, status:labels[run.status] || run.status,
      attention:needsOwner.has(run.status), finished:finished.has(run.status)})
  }
  const kb = handoff.kbAlertCounts
  if (kb && (kb.retracted || kb.conflicted || kb.superseded)) {
    const changes = [kb.retracted && '撤回 '+kb.retracted, kb.conflicted && '冲突 '+kb.conflicted,
      kb.superseded && '替代 '+kb.superseded].filter(Boolean)
    rows.push({id:'kb', target:'kb', icon:'memory', title:'知识库变更 · '+changes.join(' / '),
      status:'待复核', attention:true})
  }
  const note = handoff.pendingPriestessHint
  if (note) rows.push({id:note.noteId, target:'proactive', icon:'sticky', title:note.hint,
    status:'有边注', attention:true})
  const priority = (r:WorkRow) => r.attention ? 0 : r.finished ? 2 : 1
  return rows.sort((a,b)=>priority(a)-priority(b))
}
