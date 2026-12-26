// Read-only owner projections. Mutations always carry the revision the owner saw.
export const phaseLabels = {
  draft:'待批准', active:'进行中', paused:'已暂停', blocked:'受阻', verifying:'待验收',
  done:'已完成', cancelled:'已取消', 'stopped-by-owner':'已停止',
}
export interface LedgerTask {
  id:string
  title:string
  objective:string
  revision:number
  phase:keyof typeof phaseLabels
  updatedAt:number
  blockedReason?:{message:string; missingEvidence?:string[]; verifiedFacts?:string[]}
  resume?:{next?:string; open:string[]; lastCompletedStep?:number}
  review?:{assumptions:string[]; blindSpots:string[]; riskBoundary?:string; tradeoffs?:string; verification?:string}
  lastRejection?:string
  acceptance?:{kind:'owner-confirm'} | {kind:'checks'; checks:{kind:string; path:string; sha256?:string}[]}
  budget?:{maxCostUsd?:number; maxRounds?:number; maxMs?:number}
  usage?:{costUsd:number; rounds:number; ms:number}
}
export interface TaskSnapshot {
  currentSessionId:string
  boundTaskId:string|null
  tasks:LedgerTask[]
  __error?:{message:string}
}
export type TaskFilter = 'open'|'attention'|'closed'|'all'
export const needsReview = (t:LedgerTask)=>['draft','verifying','blocked'].includes(t.phase)
export const closedTask = (t:LedgerTask)=>t.phase==='done' || t.phase==='cancelled'

export function taskList(tasks:LedgerTask[],bound:string|null,filter:TaskFilter,query:string) {
  const q = query.trim().toLowerCase()
  const rank = (t:LedgerTask)=>t.id===bound ? 0 : needsReview(t) ? 1 : closedTask(t) ? 3 : 2
  return tasks.filter(t=>{
    if (filter==='closed' && !closedTask(t)) return false
    if (filter==='open' && closedTask(t)) return false
    if (filter==='attention' && !needsReview(t)) return false
    return !q || [t.title,t.objective,t.id].some(value=>value?.toLowerCase().includes(q))
  }).sort((a,b)=>rank(a)-rank(b) || b.updatedAt-a.updatedAt)
}

export const actions = {
  create:['新建任务','在当前会话创建并绑定任务。创建后可以继续对话或启动长程接力。'],
  approve:['批准并绑定','将这份草稿转为进行中，并绑定到当前会话。'],
  pause:['暂停任务','任务将暂停。已有的工具调用可能仍会完成。'],
  resume:['恢复任务','将任务改为进行中，保留已有进度。'],
  unblock:['解除阻塞','请确认受阻原因已经解决。解除后任务回到进行中，不会授予额外权限。'],
  bind:['绑定本会话','后续对话将使用此任务的目标和预算。'],
  accept:['验收通过','确认已检查交付内容。验收后任务将结束，此操作无法撤销。'],
  reject:['驳回返工','任务将回到进行中，驳回原因会写入账本。'],
  cancel:['取消任务','任务将结束，保留已有记录。此操作无法撤销。'],
} as const
export type TaskAction = keyof typeof actions
export function taskActions(t:LedgerTask,bound:string|null):TaskAction[] {
  const result:TaskAction[] = []
  switch(t.phase) {
    case 'draft': return !bound || bound===t.id ? ['approve','cancel'] : ['cancel']
    case 'active': result.push('pause'); break
    case 'paused': result.push('resume'); break
    case 'blocked': result.push('unblock'); break
    case 'verifying': return ['accept','reject','cancel']
    default: return []
  }
  if (!bound) result.push('bind')
  return [...result,'cancel']
}

export function taskAvailable(action:TaskAction,task:LedgerTask|null,snapshot:TaskSnapshot,sessionId:string) {
  if (!sessionId || snapshot?.currentSessionId!==sessionId || !Array.isArray(snapshot.tasks) ||
      (snapshot.boundTaskId!==null && !snapshot.boundTaskId)) return false
  if (action==='create') return snapshot.boundTaskId===null
  const latest = snapshot.tasks.find(t=>t.id===task?.id)
  return !!latest && Number.isInteger(task.revision) && latest.revision===task.revision && latest.phase===task.phase &&
    taskActions(latest,snapshot.boundTaskId).includes(action)
}

export function taskRequest(action:TaskAction,task:LedgerTask|null,text:string,snapshot:TaskSnapshot,sessionId:string) {
  if (!taskAvailable(action,task,snapshot,sessionId)) return null
  const input = text.trim()
  if ((action==='create' || action==='reject') && !input) return null
  if (action==='create') return {op:'task.create' as const,args:{sessionId,objective:input}}
  return {op:`task.${action}` as const,args:{
    taskId:task.id, expectedRevision:task.revision,
    ...(action==='reject' ? {reason:input} : {}),
    ...(action==='bind' || action==='approve' ? {sessionId} : {}),
  }}
}

export interface LedgerEvidence {
  id:string
  path:string
  sha256:string
  producedBy:string
  recordedAt:number
  preview?:'match'|'changed'|'unknown'
}
export interface EvidenceResult {items?:LedgerEvidence[]; error?:string}
export function taskEvidence(push:{ok:boolean;data?:{taskId?:string;items?:LedgerEvidence[]};error?:{message?:string}},taskId:string):EvidenceResult {
  if (!push.ok) return {error:push.error?.message || '读取证据失败'}
  if (push.data?.taskId!==taskId || !Array.isArray(push.data.items) || push.data.items.some(item=>
    typeof item?.id!=='string' || typeof item.path!=='string' || typeof item.sha256!=='string' ||
    typeof item.producedBy!=='string' || !Number.isFinite(item.recordedAt))) return {error:'证据记录与任务不匹配，请重试'}
  return {items:push.data.items}
}
