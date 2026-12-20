import type { Message, Model, Plan } from './contracts.ts'

export interface Candidate { id: string; text: string }
export interface Snapshot {
  scope: string
  persona: string
  profile: 'guided' | 'thin'
  policy: string
  toolSchemas: readonly string[]
  facts: readonly string[]
  authority: string
  erasure: number
  history: readonly Message[]
  tail: readonly Candidate[]
  reserve: number
  margin: number
  tailLimit: number
}

export function route(models: readonly Model[], policy: { private: boolean; selected?: string; allowCloud?: boolean }): Model {
  const eligible = models.filter(m => m.available && m.tools && Number.isSafeInteger(m.window) && m.window > 0
    && Number.isFinite(m.price) && m.price >= 0 && (!policy.selected || m.id === policy.selected)
    && (m.local || (!policy.private && policy.allowCloud)))
  // Configured order breaks ties. No fallback around explicit selection.
  const best = eligible.sort((a, b) => a.price - b.price)[0]
  if (!best) throw Error('route unavailable')
  return best
}

export const DEFAULT_DROP_ORDER: readonly string[] = [
  'proactive', 'task-reminder', 'intent', 'emotion', 'session-recall', 'skill', 'meta-asset',
  'explore-board', 'meter', 'task-workbench', 'loop-hint', 'memory', 'canvas-wires',
]
const dropOrder = DEFAULT_DROP_ORDER

/**
 * Tools whose mid-turn activation is reactive noise (e.g. a single failed step
 * enabling retry, or block/pause enabling unblock/resume right before the final reply).
 * When already active at Turn Step 1 they remain pinned; mid-turn they are deferred
 * until the next Turn so Zone 0 tool schemas stay prefix-stable.
 */
export const TURN_NOISE_EXPANSION_TOOLS: ReadonlySet<string> = new Set([
  'voidia_task_step_retry',
  'voidia_task_unblock',
  'voidia_task_resume',
])

/**
 * Pure Zone-0 tool-surface stabilizer for a single Turn:
 * - Step 1 (`pinned === undefined`): pins the initial tool set.
 * - Step 2..N: never shrinks pinned tools that remain permitted, blocks noisy
 *   mid-turn expansions, and allows genuine capability jumps (exploration unlock,
 *   `tool_search` unlock, task binding).
 */
export function stabilizeTurnToolNames(
  pinned: ReadonlySet<string> | undefined,
  fresh: ReadonlySet<string>,
  isPermitted: (name: string) => boolean = () => true,
): Set<string> {
  if (pinned === undefined) return new Set(fresh)
  const next = new Set<string>()
  for (const name of pinned) {
    if (isPermitted(name)) next.add(name)
  }
  for (const name of fresh) {
    if (next.has(name) || TURN_NOISE_EXPANSION_TOOLS.has(name)) continue
    if (isPermitted(name)) next.add(name)
  }
  return next
}

export interface BudgetedCandidate<T = unknown> {
  chain: string
  tokens: number
  item: T
}

export interface BudgetTrimOptions {
  maxTokens?: number
  advisoryMaxTokens?: number
  dropOrder?: readonly string[]
}

export interface BudgetTrimResult<T = unknown> {
  kept: BudgetedCandidate<T>[]
  droppedChains: string[]
  retainedChains: string[]
  keptTokens: number
}

/**
 * Pure chain-level budget trimmer for Zone-3 candidates:
 * 1. If both `skill` and `meta-asset` appear and their combined tokens exceed
 *    `advisoryMaxTokens`, drop `skill` first while preserving `meta-asset`.
 * 2. If total tokens exceed `maxTokens`, drop whole chains in `dropOrder`
 *    (lowest priority first; `memory` last).
 */
export function trimCandidatesByBudget<T>(
  candidates: readonly BudgetedCandidate<T>[],
  options: BudgetTrimOptions = {},
): BudgetTrimResult<T> {
  const order = options.dropOrder ?? DEFAULT_DROP_ORDER
  const allChains = [...new Set(candidates.map((c) => c.chain))]
  let kept = [...candidates]
  const droppedChains: string[] = []

  if (
    options.advisoryMaxTokens !== undefined
    && Number.isFinite(options.advisoryMaxTokens)
    && options.advisoryMaxTokens > 0
  ) {
    const hasSkill = kept.some((c) => c.chain === 'skill')
    const hasMeta = kept.some((c) => c.chain === 'meta-asset')
    if (hasSkill && hasMeta) {
      const combined = kept
        .filter((c) => c.chain === 'skill' || c.chain === 'meta-asset')
        .reduce((n, c) => n + c.tokens, 0)
      if (combined > options.advisoryMaxTokens) {
        kept = kept.filter((c) => c.chain !== 'skill')
        droppedChains.push('skill')
      }
    }
  }

  const totalTokens = (list: readonly BudgetedCandidate<T>[]) => list.reduce((n, c) => n + c.tokens, 0)
  if (options.maxTokens !== undefined && Number.isFinite(options.maxTokens) && options.maxTokens >= 0) {
    let used = totalTokens(kept)
    for (const chain of order) {
      if (used <= options.maxTokens) break
      if (!kept.some((c) => c.chain === chain)) continue
      kept = kept.filter((c) => c.chain !== chain)
      droppedChains.push(chain)
      used = totalTokens(kept)
    }
  }

  const droppedSet = new Set(droppedChains)
  return {
    kept,
    droppedChains,
    retainedChains: allChains.filter((c) => !droppedSet.has(c)),
    keptTokens: totalTokens(kept),
  }
}

// The scripted driver budgets one unit per UTF-8 byte, including framing.
const utf8 = new TextEncoder()
const size = (s: string) => utf8.encode(s).length

/** Per-session only. Never retain zone 3 or count these hits as provider token discounts. */
export class PrefixCache {
  #entries: { bytes: string; key: string; size: number }[] = []
  clear() { this.#entries = [] }
  resolve(zones: readonly string[], hash: (text: string) => string) {
    let reused = 0
    while (reused < zones.length && this.#entries[reused]?.bytes === zones[reused]) reused++
    const entries = this.#entries.slice(0, reused)
    for (const bytes of zones.slice(reused)) {
      entries.push({ bytes, size: size(bytes), key: hash(JSON.stringify([entries.at(-1)?.key, bytes])) })
    }
    this.#entries = entries
    return { reused, keys: entries.map(e => e.key), used: entries.reduce((n, e) => n + e.size, 3) }
  }
}
function prefix(s: Snapshot, model: Model) {
  if (![model.window, s.reserve, s.margin, s.tailLimit].every(n => Number.isSafeInteger(n) && n >= 0)) throw Error('window')
  const calls = new Set<string>()
  const seen = new Set<string>()
  for (const msg of s.history) {
    if (msg.persist !== 'history' || msg.origin === 'runtime') throw Error('ephemeral history')
    for (const part of msg.parts) {
      if (part.type === 'continuation' && part.provider !== model.id) throw Error('provider mismatch')
      if (part.type === 'toolCall') {
        if (seen.has(part.effectId)) throw Error('duplicate call')
        seen.add(part.effectId)
        calls.add(part.effectId)
      }
      if (part.type === 'toolResult' && !calls.delete(part.effectId)) throw Error('orphan result')
    }
  }
  if (calls.size) throw Error('unresolved history')
  return [
    JSON.stringify([model.id, s.persona, s.policy, s.profile, 'approval, budget and stop are mandatory', [...s.toolSchemas].sort()]),
    JSON.stringify([s.scope, s.authority, s.erasure, [...new Set(s.facts)]]),
    JSON.stringify(s.history),
  ]
}

export function pressure(s: Snapshot, model: Model) {
  const bytes = prefix(s, model).reduce((n, z) => n + size(z), 3)
  return bytes >= Math.min(Math.floor(model.window * 0.8), model.window - s.reserve - s.margin)
}

export function compile(s: Snapshot, model: Model, hash: (text: string) => string, cache = new PrefixCache()): Omit<Plan, 'attemptId'> {
  const ceiling = model.window - s.reserve - s.margin
  const zones = prefix(s, model)
  const { used, keys, reused } = cache.resolve(zones, hash)
  if (used > ceiling) throw Error('window requires compaction')
  const limit = Math.min(ceiling - used, s.tailLimit)
  const tail = [...s.tail].sort((a, b) => dropOrder.indexOf(a.id) - dropOrder.indexOf(b.id) ||
    (a.id < b.id ? -1 : a.id === b.id ? 0 : 1))
  const dropped: string[] = []
  const encode = () => tail.length ? JSON.stringify(tail) : ''
  while (tail.length && size(encode()) > limit) dropped.push(tail.shift()!.id)
  zones.push(encode())
  keys.push(hash(JSON.stringify([keys.at(-1), zones[3]])))
  return { zones: Object.freeze(zones), keys: Object.freeze(keys), dropped: Object.freeze(dropped),
    model: model.id, reused, estimatedTokens: used + size(zones[3]) }
}

export interface Provider {
  id: string
  after?: readonly string[]
  required?: boolean
  timeoutMs: number
  read(signal: AbortSignal): string | Promise<string>
  dispose?(): void
}

// Candidate providers have no next(), execution handle or mutable access to the plan.
export async function collect(providers: readonly Provider[], signal?: AbortSignal) {
  const left = new Map(providers.map(p => [p.id, p]))
  if (left.size !== providers.length) throw Error('duplicate provider')
  const ordered: Provider[] = []
  while (left.size) {
    const id = [...left.keys()].sort().find(k => left.get(k)!.after?.every(dep => ordered.some(x => x.id === dep)) ?? true)
    if (!id) throw Error('dependency missing or cyclic')
    ordered.push(left.get(id)!)
    left.delete(id)
  }
  const tail: Candidate[] = [], missing: string[] = [], active: Provider[] = []
  try {
    for (const p of ordered) {
      signal?.throwIfAborted()
      const ctrl = new AbortController()
      const combined = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
      const timer = setTimeout(() => ctrl.abort(Error('provider timeout')), p.timeoutMs)
      active.push(p)
      try {
        const abort = new Promise<never>((_, reject) => {
          combined.addEventListener('abort', () => reject(combined.reason), { once: true })
        })
        const text = await Promise.race([p.read(combined), abort])
        if (text) tail.push({ id: p.id, text })
      } catch (e) {
        if (p.required || signal?.aborted) throw e
        missing.push(p.id)
      } finally { clearTimeout(timer); ctrl.abort() }
    }
    return { tail, missing }
  } finally {
    const errors: unknown[] = []
    for (const p of active.reverse()) {
      try { p.dispose?.() } catch (e) { errors.push(e) }
    }
    if (errors.length) throw new AggregateError(errors, 'provider cleanup')
  }
}

export { TurnTailDeltaTracker, type TailWireMessage } from './tail-delta.ts'
