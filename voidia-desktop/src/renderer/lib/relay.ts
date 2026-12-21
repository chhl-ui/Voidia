import { useCallback, useEffect, useRef, useState } from 'react'

export const relayStatus = {
  queued:'排队中', running:'运行中', blocked:'待处理', interrupted:'已中断',
  completed:'已完成', failed:'失败', cancelled:'已停止',
}
export interface RelayJob {
  jobId: string
  taskId: string
  parentSessionId: string
  createdAtMs: number
  prompt: string
  status: keyof typeof relayStatus
  summary?: string
  error?: string
  actionCard?: {cardId:string; tool:string; reason:string; capabilities:string[]}
  relay: {
    currentEpoch:number
    maxEpochs:number
    lastCheckpointId?:string
    lastTrigger?:string
    hardConstraints?:string[]
    completedMilestones:string[]
    artifactCount:number
    tombstoneCount:number
    stagnantEpochs:number
    maxStagnantEpochs:number
    nextAction:string
  }
}
export interface BoundTask {id:string; objective:string; phase:string; reason?:string}
interface Snapshot {sessionId:string; boundTask:BoundTask|null; jobs:RelayJob[]}

export const running = (job?:RelayJob) => job?.status==='queued' || job?.status==='running'
export const parked = (job?:RelayJob) => job?.status==='blocked' || job?.status==='interrupted'

// Independent correlation IDs keep session-filtered results separate from the all-jobs Explore page.
// Only poll while work is in flight. Key the owning component by session to discard old responses.
export function useRelay(sessionId:string) {
  const [snapshot,setSnapshot] = useState<Snapshot>()
  const [error,setError] = useState('')
  const pending = useRef('')
  const refresh = useCallback(()=>{
    if (!sessionId || !window.voidia) return
    pending.current = crypto.randomUUID()
    window.voidia.query(pending.current,'background',{sessionId})
  },[sessionId])
  useEffect(()=>{
    if (!sessionId || !window.voidia) return
    const off = window.voidia.onPush(p=>{
      if (p.type==='event' && p.kind==='action.card') refresh()
      if (p.type!=='query.result' || p.what!=='background' || p.id!==pending.current) return
      pending.current = ''
      const data = p.data as Snapshot
      if (!p.ok) { setError(p.error?.message || '读取接力失败'); return }
      if (data?.sessionId!==sessionId || !Array.isArray(data.jobs) || data.boundTask===undefined) {
        setError('当前服务不支持按会话查看接力，请更新并重启 Voidia 服务。')
        return
      }
      setError('')
      setSnapshot({...data,jobs:data.jobs.filter(j=>j.parentSessionId===sessionId && j.relay)
        .sort((a,b)=>b.createdAtMs-a.createdAtMs)})
    })
    refresh()
    return ()=>{ pending.current=''; off() }
  },[refresh,sessionId])
  const jobs = snapshot?.jobs ?? []
  const latest = jobs.find(j=>running(j)||parked(j)) ?? jobs[0]
  const busy = jobs.some(running)
  useEffect(()=>{
    if (!busy) return
    const timer = window.setInterval(()=>{ if (!pending.current) refresh() },2000)
    return ()=>window.clearInterval(timer)
  },[busy,refresh])
  return {snapshot,latest,error,refresh}
}
