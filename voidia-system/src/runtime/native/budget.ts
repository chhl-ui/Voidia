/**
 * Single-writer, scripted fixture. One worker request = one logical round.
 * Simulated rate is one micro-dollar per token, never a provider price or a bill.
 * Persist the full bound before sampling. Keep it on missing or inconsistent usage.
 */
import { randomUUID } from 'node:crypto'
import type { StatementSync } from 'node:sqlite'
import { canonicalJson, sha256hex } from '../../chain/index.ts'
import { sample, UsageConflict } from '../../engine/actor.ts'
import { compile } from '../../engine/compiler.ts'
import type { Driver, Entry, Journal, Usage } from '../../engine/contracts.ts'
import type { Ledger, TaskId, TaskSnapshot } from '../../ledger/index.ts'
import type { trialBranches } from './branches.ts'

type Reservation = Extract<Entry, { kind: 'reserved' }>
type Charge = Extract<Entry, { kind: 'charging' }>
type Result = { status: 'completed' | 'blocked' | 'interrupted'; attemptId: string; text?: string }
const model = { id: 'script-worker-v1', local: true, available: true, tools: false, window: 4096, price: 0.000001 }
const usd = (u: Usage) => (u.input + u.output) / 1_000_000

export function workers(parent: string, branches: ReturnType<typeof trialBranches>, ledger: Ledger,
  journal: Journal, facts: StatementSync, foregroundBusy: () => boolean) {
  const live = new Map<string, { ctrl: AbortController; done: Promise<Result> }>()
  let closing = false
  const add = (e: Entry) => journal.commit(journal.head(), [e])
  function pending() {
    const events = journal.events()
    const paid = new Set(events.filter(e => e.kind === 'charged').map(e => e.attemptId))
    return events.filter(e => e.kind === 'reserved').filter(e => !paid.has(e.attemptId))
  }
  function exceeds(task: TaskSnapshot, holds: Reservation[]) {
    const { usage, budget } = task
    const tokens = holds.reduce((n, e) => n + e.maxTokens, 0)
    const ms = holds.reduce((n, e) => n + e.maxMs, 0)
    return task.phase !== 'active' || usage.rounds + holds.length > (budget.maxRounds ?? Infinity) ||
      usage.ms + ms > (budget.maxMs ?? Infinity) ||
      Math.ceil(usage.costUsd * 1e6) + tokens > Math.floor((budget.maxCostUsd ?? Infinity) * 1e6)
  }
  function refresh() {
    const task = ledger.taskForSession(parent)
    const holds = pending()
    if (!task || holds.some(e => e.taskId !== task.id) || exceeds(task, holds) ||
        task.usage.rounds >= (task.budget.maxRounds ?? Infinity) ||
        task.usage.costUsd >= (task.budget.maxCostUsd ?? Infinity) ||
        task.usage.ms >= (task.budget.maxMs ?? Infinity)) {
      for (const { ctrl } of live.values()) ctrl.abort()
    }
  }
  function settle(r: Reservation, c: Charge) {
    const task = ledger.get(r.taskId as TaskId)
    const delta = { costUsd: usd(c), rounds: 1, ms: c.ms }
    if (task.revision === c.revision) ledger.chargeUsage(task.id, delta)
    const row = facts.get(task.id, c.revision + 1)
    if (row?.kind !== 'usage.charged' || canonicalJson(JSON.parse(String(row.payload_json))) !== canonicalJson({ delta })) {
      throw Error('usage conflict')
    }
    add({ kind: 'charged', attemptId: c.attemptId, turnId: '' })
  }
  // An accepted charge might have reached K1 just before process exit.
  for (const r of pending()) {
    const intent = journal.events().find(e => e.kind === 'charging' && e.attemptId === r.attemptId)
    if (intent?.kind === 'charging') settle(r, intent)
  }
  function report(attemptId: string, u: Usage) {
    const events = journal.events()
    const r = events.find(e => e.kind === 'reserved' && e.attemptId === attemptId)
    if (r?.kind !== 'reserved') throw Error('unknown attempt')
    const old = events.find(e => e.kind === 'charging' && e.attemptId === attemptId)
    if (old?.kind === 'charging') {
      if (old.input !== u.input || old.output !== u.output) throw Error('usage conflict')
      if (!events.some(e => e.kind === 'charged' && e.attemptId === attemptId)) settle(r, old)
      return false
    }
    if (![u.input, u.output].every(n => Number.isSafeInteger(n) && n >= 0) || u.input + u.output > r.maxTokens) {
      throw Error('usage outside reservation')
    }
    const intent: Charge = { kind: 'charging', attemptId, turnId: '', input: u.input, output: u.output,
      revision: ledger.get(r.taskId as TaskId).revision, ms: Math.max(0, Math.min(r.maxMs, Date.now() - r.started)) }
    add(intent)
    settle(r, intent)
    refresh()
    return true
  }
  function ensureIdle(child: string) {
    if (closing) throw Error('closed')
    if (live.has(child)) throw Error('busy')
    if (pending().some(e => e.child === child)) throw Error('pending usage')
  }
  async function run(child: string, driver: Driver, text: string): Promise<Result> {
    ensureIdle(child)
    const task = branches.resolve(child)
    if (foregroundBusy()) throw Error('foreground busy')
    const holds = pending()
    const attemptId = randomUUID()
    const maxMs = Math.min(5000, (task.budget.maxMs ?? Infinity) - task.usage.ms - holds.reduce((n, e) => n + e.maxMs, 0))
    const r: Reservation = { kind: 'reserved', taskId: task.id, child, turnId: '', attemptId,
      maxTokens: model.window, maxMs, started: Date.now() }
    if (maxMs <= 0 || exceeds(task, [...holds, r])) throw Error('budget')
    const plan = compile({ scope: child, persona: 'worker', policy: 'local-only', profile: 'thin', toolSchemas: [],
      authority: 'no effects', erasure: 0, facts: [task.objective], reserve: 512, margin: 256, tailLimit: 0, tail: [],
      history: [{ version: 1, role: 'user', origin: 'owner', persist: 'history', parts: [{ type: 'text', text }] }],
    }, model, sha256hex)
    add(r)
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), maxMs)
    // K1 can be revised on the owner channel independently of a streaming request.
    const watch = setInterval(() => {
      try { refresh(); branches.resolve(child) } catch { ctrl.abort() }
    }, 50)
    let resolve!: (result: Result) => void
    let reject!: (error: unknown) => void
    const done = new Promise<Result>((ok, fail) => { resolve = ok; reject = fail })
    live.set(child, { ctrl, done })
    async function execute(): Promise<Result> {
      let actual: Usage | undefined
      const answer = await sample(driver, Object.freeze({ ...plan, attemptId }), ctrl.signal, u => { actual = u })
        .catch(error => {
          if (error instanceof UsageConflict) actual = undefined
          return undefined
        })
      refresh()
      const cancelled = ctrl.signal.aborted
      if (actual) report(attemptId, actual)
      if (cancelled) return { attemptId, status: 'interrupted' }
      if (!actual || answer?.end !== 'stop') return { attemptId, status: 'blocked' }
      branches.release(child)
      return { attemptId, status: 'completed', text: answer.text }
    }
    execute().finally(() => {
      clearTimeout(timer)
      clearInterval(watch)
      live.delete(child)
    }).then(resolve, reject)
    return done
  }
  return {
    busy: () => live.size > 0,
    pending,
    stop() { closing = true },
    async drain() {
      const running = [...live.values()]
      for (const item of running) item.ctrl.abort()
      const results = await Promise.allSettled(running.map(item => item.done))
      const errors = results.filter(r => r.status === 'rejected').map(r => r.reason)
      if (errors.length) throw new AggregateError(errors, 'worker shutdown')
    },
    jobs: {
      run, tools: branches.tools, diagnostics: branches.diagnostics,
      create(...args: Parameters<typeof branches.create>) {
        if (closing) throw Error('closed')
        return branches.create(...args)
      },
      read(child: string, source: Parameters<typeof branches.read>[1]) {
        ensureIdle(child)
        const task = branches.resolve(child)
        if (task.usage.rounds >= (task.budget.maxRounds ?? Infinity) ||
            task.usage.costUsd >= (task.budget.maxCostUsd ?? Infinity) ||
            task.usage.ms >= (task.budget.maxMs ?? Infinity)) throw Error('budget')
        return branches.read(child, source)
      },
      release(child: string) { ensureIdle(child); branches.release(child) },
      report(id: string, usage: Usage) {
        if (closing || pending().some(e => e.attemptId === id && live.has(e.child))) throw Error('busy')
        return report(id, usage)
      },
      cancel(child: string) { live.get(child)?.ctrl.abort() },
    },
  }
}
