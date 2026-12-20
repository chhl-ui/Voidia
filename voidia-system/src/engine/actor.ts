import { BudgetExceeded, type Call, type Correction, type Driver, type Entry, type Event, type Input, type Plan, type Ports, type Receipt, type SteerResult, type Usage } from './contracts.ts'
import { dispatchBatch } from './dispatch-batch.ts'

export function pendingEffect(events: Event[], turnId: string) {
  const last = events.findLast(e => e.turnId === turnId && (e.kind === 'proposed' || e.kind === 'result'))
  return last?.kind === 'proposed' ? last.effect : undefined
}
function hasPendingInvocation(events: readonly Event[], turnId: string): boolean {
  const open = new Set<string>()
  for (const e of events) {
    if (e.turnId !== turnId) continue
    if (e.kind === 'invocation') open.add(e.id)
    else if (e.kind === 'observation') open.delete(e.id)
  }
  return open.size > 0
}
function receipt(events: Event[], turnId: string): Receipt {
  const last = events.findLast(e => e.turnId === turnId)
  if (!last) throw Error('unknown turn')
  if (last.kind === 'completed') {
    const final = events.findLast(e => e.turnId === turnId && e.kind === 'settling')
    return { turnId, status: 'completed', text: final?.kind === 'settling' ? final.text : undefined }
  }
  if (last.kind === 'blocked' || last.kind === 'interrupted') return { turnId, status: last.kind, reason: last.reason }
  return { turnId, status: last.kind === 'accepted' ? 'queued' : 'active' }
}

export class UsageConflict extends Error {}

export async function sample(
  driver: Driver,
  plan: Plan,
  signal: AbortSignal,
  charge: (u: Usage) => void,
  onDelta?: (text: string) => void,
  policy: { multipleCalls?: boolean; optionalUsage?: boolean } = {},
) {
  const calls: Call[] = []
  const callIds = new Set<string>()
  let usage: Usage | undefined, text = '', reasoning = ''
  let end: 'tool' | 'claim' | 'stop' | 'retry' | undefined
  for await (const frame of driver.stream(plan, signal)) {
    if (end) throw Error('trailing frame')
    switch (frame.kind) {
      case 'usage':
        if (![frame.input, frame.output].every(n => Number.isSafeInteger(n) && n >= 0)) throw new UsageConflict('usage')
        if (usage && (frame.input !== usage.input || frame.output !== usage.output)) throw new UsageConflict('usage conflict')
        if (!usage) charge({ input: frame.input, output: frame.output })
        usage = { input: frame.input, output: frame.output }
        break
      case 'text':
        if (typeof frame.text !== 'string') throw Error('text')
        text += frame.text
        // A cancelled driver can still flush its usage. Keep metering, but
        // never publish stale text after a steer or interrupt.
        if (onDelta && !signal.aborted) {
          try { onDelta(frame.text) } catch { /* observer error never aborts sampling */ }
        }
        break
      case 'reasoning':
        if (typeof frame.text !== 'string') throw Error('reasoning')
        reasoning += frame.text
        break
      case 'call':
        if ((!policy.multipleCalls && calls.length) || typeof frame.callId !== 'string' || !frame.callId.trim() ||
            typeof frame.name !== 'string' || !frame.name.trim() || callIds.has(frame.callId)) throw Error('invalid call')
        callIds.add(frame.callId)
        calls.push(structuredClone(frame))
        break
      case 'retry': end = 'retry'; break
      case 'finish': end = frame.reason; break
      default: throw Error('invalid frame')
    }
  }
  const call = calls[0]
  if (!end || (!usage && !policy.optionalUsage) || !['stop', 'claim', 'tool', 'retry'].includes(end) || (end === 'tool') !== !!call ||
      (end !== 'retry' && !call && !text.trim())) throw Error('incomplete response')
  return { call, calls, text, reasoning, end }
}

/** One writer per session. Acceptance is durable even while an earlier turn is sampling. */
export class AgentActor {
  #ports: Ports
  #running?: { id: string; controller: AbortController; stop: boolean; inToolBatch: boolean; pendingCorrections: Correction[] }
  #queue = Promise.resolve()
  #closed = false
  #closing = false
  #generation = 0
  #deltaListeners = new Set<(turnId: string, text: string) => void>()
  constructor(ports: Ports) { this.#ports = ports }
  get busy() { return !!this.#running }
  get activeTurnId(): string | undefined { return this.#running?.id }
  onDelta(listener: (turnId: string, text: string) => void): () => void {
    this.#deltaListeners.add(listener)
    return () => { this.#deltaListeners.delete(listener) }
  }
  #emitDelta(turnId: string, text: string) {
    if (this.#ports.onDelta) {
      try { this.#ports.onDelta(turnId, text) } catch { /* ignore */ }
    }
    for (const listener of [...this.#deltaListeners]) {
      try { listener(turnId, text) } catch { /* ignore */ }
    }
  }
  async drain() {
    this.#closing = true
    this.cancelPending()
    await this.#queue
    this.close()
  }
  cancelPending() {
    this.#generation++
    if (this.#running) {
      this.#running.stop = true
      this.#running.controller.abort()
    }
  }
  close() {
    if (this.busy) throw Error('interrupt and await the active turn before close')
    this.#closed = true
    this.#deltaListeners.clear()
  }
  #journal() {
    if (this.#closed) throw Error('closed')
    const j = this.#ports.journal
    if (j.kindAt(j.head()) === 'erased') throw Error('erased')
    return j
  }
  #add(...entries: Entry[]) {
    const j = this.#ports.journal
    j.commit(j.head(), entries)
  }
  /** Called only on exclusive reopen. Unknown effects must be reconciled,
   * never re-dispatched. A subsequent followup is a new, explicit input. */
  recoverRuntime() {
    if (this.#ports.execution.kind !== 'runtime' || this.busy) throw Error('invalid recovery')
    const open = new Set<string>()
    const pending = new Map<string, string>()
    for (const e of this.#journal().events()) {
      if (e.kind === 'accepted') open.add(e.turnId)
      if (e.kind === 'invocation') pending.set(e.id, e.turnId)
      if (e.kind === 'observation') pending.delete(e.id)
      if (e.kind === 'completed' || e.kind === 'blocked' || e.kind === 'interrupted') open.delete(e.turnId)
    }
    const recovery: Entry[] = []
    for (const [id, turnId] of pending) {
      recovery.push({ kind: 'observation', id, turnId, outcome: 'unknown',
        receipt: 'Interrupted with unknown outcome. Verify the effect before any retry.' })
      open.add(turnId)
    }
    for (const turnId of open) recovery.push({ kind: 'interrupted', turnId, reason: 'host restart' })
    const journal = this.#ports.journal
    if (recovery.length) journal.commit(journal.head(), recovery)
  }
  lookup(requestId: string) {
    const journal = this.#journal()
    const match = journal.requestEvent(requestId)
    return match?.kind === 'accepted' ? receipt(journal.turnEvents(match.turnId), match.turnId) : undefined
  }
  enqueue(input: Input): { turnId: string; status: Receipt['status']; receipt: Receipt; duplicate: boolean; run: Promise<Receipt> } {
    if (this.#closing) throw Error('closed')
    const journal = this.#journal()
    const { requestId, text, branch = 'main' } = input
    if (!requestId?.trim() || !text?.trim()) throw Error('empty input')
    const old = journal.requestEvent(requestId)
    if (old) {
      if (old.kind === 'tombstone') throw Error('erased request')
      if (old.kind !== 'accepted' || old.text !== text || old.branch !== branch) throw Error('request conflict')
      const current = receipt(journal.turnEvents(old.turnId), old.turnId)
      return { turnId: old.turnId, status: current.status, receipt: current, duplicate: true, run: Promise.resolve(current) }
    }
    if (!journal.hasBranch(branch)) throw Error('unknown branch')
    const turnId = this.#ports.uid()
    this.#add({ kind: 'accepted', turnId, requestId, text, branch, taskId: this.#ports.boundTask() })
    const accepted: Receipt = { turnId, status: 'queued' }
    const run = this.resume(turnId)
    if (this.#ports.execution.kind === 'runtime') this.#ports.execution.queued?.(requestId, turnId, run)
    return { turnId, status: 'queued', receipt: accepted, duplicate: false, run }
  }
  async submit(input: Input): Promise<Receipt> {
    return this.enqueue(input).run
  }
  async steer(input: Correction): Promise<SteerResult> {
    const journal = this.#journal()
    const { expectedTurnId: turnId, requestId, text } = input
    if (!requestId?.trim() || !text?.trim()) throw Error('empty correction')
    const old = journal.requestEvent(requestId)
    if (old) {
      if (old.kind !== 'correction' || old.turnId !== turnId || old.text !== text) throw Error('request conflict')
      return { mode: 'aborted-resample', duplicate: true }
    }
    const current = this.#running
    const queued = current?.pendingCorrections.find(c => c.requestId === requestId)
    if (queued) {
      if (queued.expectedTurnId !== turnId || queued.text !== text) throw Error('request conflict')
      return { mode: 'queued-after-tools', duplicate: true }
    }
    if (!current || current.id !== turnId || current.stop) throw Error('stale correction')
    const events = journal.turnEvents(turnId)
    if (this.#ports.execution.kind === 'effect') {
      if (pendingEffect(events, turnId)) throw Error('stale correction')
    } else if (current.inToolBatch || hasPendingInvocation(events, turnId)) {
      current.pendingCorrections.push({ expectedTurnId: turnId, requestId, text })
      return { mode: 'queued-after-tools', duplicate: false }
    }
    this.#add({ kind: 'correction', requestId, text, turnId })
    if (this.#ports.execution.kind === 'runtime') this.#ports.execution.corrected?.(text)
    current.controller.abort()
    return { mode: 'aborted-resample', duplicate: false }
  }
  async interrupt(turnId: string) {
    const current = this.#running
    if (!current || current.id !== turnId) throw Error('stale interrupt')
    current.stop = true
    current.controller.abort()
  }
  resume(turnId: string): Promise<Receipt> {
    if (this.#closing) return Promise.reject(Error('closed'))
    const generation = this.#generation
    const result = this.#queue.then(() => {
      if (generation !== this.#generation && this.#ports.execution.kind === 'runtime') {
        const state = receipt(this.#journal().turnEvents(turnId), turnId)
        if (state.status !== 'queued') return state
        this.#add({ kind: 'interrupted', turnId, reason: 'cancelled before start' })
        return receipt(this.#journal().turnEvents(turnId), turnId)
      }
      return this.#drive(turnId)
    })
    this.#queue = result.then(() => {}, () => {})
    return result
  }
  async #drive(turnId: string): Promise<Receipt> {
    if (this.#closing) throw Error('closed')
    const events = this.#journal().turnEvents(turnId)
    const accepted = events.find(e => e.kind === 'accepted' && e.turnId === turnId)
    if (accepted?.kind !== 'accepted') throw Error('unknown turn')
    const state = receipt(events, turnId)
    const p = this.#ports
    const exec = p.execution
    const runtime = exec.kind === 'runtime'
    if (state.status === 'completed' || (runtime && state.status !== 'queued')) return state
    if (p.journal.hasEarlierOpen(accepted.seq, exec.kind)) return state
    const { branch } = accepted
    const binding = events.find(e => e.turnId === turnId && e.kind === 'bindingRequested')
    const taskId = accepted.taskId ?? (binding?.kind === 'bindingRequested' ? binding.draftId : undefined)
    const run = { id: turnId, controller: new AbortController(), stop: false, inToolBatch: false, pendingCorrections: [] as Correction[] }
    this.#running = run
    const block = (reason: string): Receipt => {
      const status = run.stop ? 'interrupted' : 'blocked'
      this.#add({ kind: status, reason, turnId })
      return { turnId, status, reason }
    }
    try {
      if (state.status === 'queued') this.#add({ kind: 'claimedInput', turnId })
      if (exec.kind === 'runtime') exec.started?.(accepted)
      let retry = false
      let attempts = events.filter(e => e.kind === 'attempt').length
      for (;;) {
        if (run.stop) return block('interrupted')
        if (p.boundTask() !== taskId) return block(binding ? 'owner binding required' : 'task binding changed')
        if (exec.kind === 'effect') {
          const stream = this.#journal().turnEvents(turnId)
          const settling = stream.find(e => e.kind === 'settling')
          if (settling) {
            exec.settle(settling, taskId)
            this.#add({ kind: 'completed', turnId })
            return receipt(this.#journal().turnEvents(turnId), turnId)
          }
          const effect = pendingEffect(stream, turnId)
          if (effect) {
            const outcome = exec.dispatcher.execute(effect)
            if (typeof outcome === 'string') return block(outcome)
            const value = effect.calculation ? outcome?.result : effect.receipt
            if (!value || (!!outcome !== !!effect.calculation)) return block('invalid tool result')
            this.#add({ kind: 'result', turnId, id: effect.id, receipt: value })
            continue
          }
        }
        const remaining = (p.attemptLimit ?? (runtime ? 32 : 12)) - attempts
        if (remaining <= 0) return block('attempt limit')
        const signal = run.controller.signal
        const revision = p.revision(taskId)
        const plan = await p.compile(branch, signal, remaining).catch(e => {
          if (!signal.aborted) throw e
        })
        if (signal.aborted || !plan) {
          run.controller = new AbortController()
          continue
        }
        if (revision !== p.revision(taskId)) return block('stale task')
        const attemptId = p.uid()
        this.#add({ kind: 'attempt', turnId, attemptId, model: plan.model, keys: plan.keys,
          estimate: plan.estimatedTokens, reused: plan.reused, dropped: plan.dropped })
        attempts++
        const response = await sample(p.driver, Object.freeze({ ...plan, attemptId }), signal, u => {
          this.#add({ kind: 'usage', turnId, attemptId, ...u })
        }, delta => this.#emitDelta(turnId, delta), { multipleCalls: runtime, optionalUsage: runtime }).catch(e => {
          if (e instanceof UsageConflict) throw e
          if (!signal.aborted) throw Error('invalid or incomplete driver response')
        })
        if (signal.aborted || !response) {
          run.controller = new AbortController()
          retry = false
          continue
        }
        if (revision !== p.revision(taskId) || p.boundTask() !== taskId) return block('stale task')
        if (response.end === 'retry') {
          if (retry) return block('retry limit')
          retry = true
          continue
        }
        retry = false
        if (response.call && exec.kind === 'runtime') {
          if (plan.finalOnly) return block(plan.finalOnly)
          const batchId = p.uid()
          if (response.reasoning !== '') {
            try { exec.onReasoning?.(turnId, response.reasoning, batchId) } catch { /* ignore observer */ }
          }
          run.inToolBatch = true
          let failure: string | undefined
          try {
            failure = await dispatchBatch(p, exec, {
              turnId, taskId, batchId, signal, calls: response.calls, text: response.text,
            })
          } finally {
            run.inToolBatch = false
          }
          if (failure) return block(failure)
          exec.stepEnded?.()
          if (!run.stop && run.pendingCorrections.length > 0) {
            const queued = run.pendingCorrections.splice(0)
            this.#add(...queued.map(c => ({ kind: 'correction' as const, requestId: c.requestId, text: c.text, turnId })))
            exec.corrected?.(queued.at(-1)!.text)
          }
        } else if (response.call && exec.kind === 'effect') {
          if (!taskId) {
            if (!binding) {
              this.#add({ kind: 'bindingRequested', turnId, draftId: exec.dispatcher.requestBinding(response.call) })
            }
            return block('owner binding required')
          }
          const effect = exec.dispatcher.prepare(turnId, taskId, response.call)
          this.#add({ kind: 'proposed', turnId, effect })
        } else {
          if (exec.kind === 'runtime' && exec.deliveryFailed?.()) return block('deliverable verification failed')
          if (exec.kind === 'runtime' && response.reasoning !== '') {
            try { exec.onReasoning?.(turnId, response.reasoning) } catch { /* ignore observer */ }
          }
          if (!taskId && response.end === 'claim') return block('owner binding required')
          const final: Entry = { kind: 'settling', turnId, revision, text: response.text, claim: response.end === 'claim' }
          // Only the effect protocol has an external K1 settlement between these records.
          if (exec.kind === 'runtime') {
            if (run.stop) return block('interrupted')
            if (p.boundTask() !== taskId) return block('task binding changed')
            this.#add(final, { kind: 'completed', turnId })
            return { turnId, status: 'completed', text: final.text }
          }
          this.#add(final)
        }
      }
    } catch (e) {
      // SQLite, drivers and host errors can carry paths, input or credentials.
      const publicReasons = ['budget', 'inactive task', 'stale task', 'invalid tool', 'unknown', 'single effect limit',
        'invalid or incomplete driver response', 'window requires compaction', 'usage conflict', 'claim conflict']
      if (e instanceof BudgetExceeded) return block('budget')
      return block(e instanceof Error && publicReasons.includes(e.message) ? e.message : 'engine failure')
    } finally { this.#running = undefined }
  }
}
