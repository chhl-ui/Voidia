import type { Call, Entry, ExecutionMode, Ports } from './contracts.ts'

type Runtime = Extract<ExecutionMode, { kind: 'runtime' }>
type Batch = {
  turnId: string
  taskId?: string
  batchId: string
  calls: Call[]
  text: string
  signal: AbortSignal
}

/** Only adjacent host-approved reads may overlap. Each wave is durable before
 * dispatch and completely drained before committing observations in wire order.
 * A crash between commits leaves every outstanding id for recoverRuntime. */
export async function dispatchBatch(p: Ports, exec: Runtime, batch: Batch) {
  const { turnId, taskId, batchId, calls, signal } = batch
  const journal = p.journal
  let readGroup: object | undefined
  for (let start = 0; start < calls.length && !signal.aborted;) {
    if (p.boundTask() !== taskId) return 'task binding changed'
    let end = start + 1
    if (exec.parallelRead?.(calls[start])) {
      readGroup ??= {}
      while (end < calls.length && end - start < 4 && exec.parallelRead(calls[end])) end++
    } else readGroup = undefined
    const wave = calls.slice(start, end).map((call, i) => ({
      kind: 'invocation' as const, turnId, batchId, id: p.uid(), call, text: start + i === 0 ? batch.text : '',
    }))
    journal.commit(journal.head(), wave)
    const observations = await Promise.all(wave.map(async ({ id, call }): Promise<Extract<Entry, { kind: 'observation' }>> => {
      const base = { kind: 'observation' as const, turnId, id }
      try {
        if (signal.aborted || p.boundTask() !== taskId) {
          return { ...base, outcome: 'error', receipt: 'Cancelled before execution.' }
        }
        // K1 and approvals use the durable id. Provider ids only identify calls within this batch.
        const result = await exec.invoke({ ...call, callId: id }, signal, call.callId, readGroup)
        return { ...base, outcome: result.isError ? 'error' : 'ok', receipt: result.content,
          ...(result.pendingDelivery ? { pendingDelivery: result.pendingDelivery } : {}) }
      } catch {
        return { ...base, outcome: 'unknown', receipt: 'Tool outcome unknown. Verify before any retry.' }
      }
    }))
    journal.commit(journal.head(), observations)
    if (observations.some(e => e.outcome === 'unknown')) return 'unknown'
    start = end
  }
}
