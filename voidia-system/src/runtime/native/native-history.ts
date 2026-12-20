import { historyState, project } from '../../engine/history.ts'
import type { Call, Event, Journal } from '../../engine/contracts.ts'
import type { TailWireMessage } from '../../engine/compiler.ts'
import type { SequencedHistoryEntry } from '../context/native-compiler-pipeline.ts'

// Only register immutable journal messages. A mutable request, schema or injected
// message can change even with the same id and must be measured on every step.
const sizes = new WeakMap<object, number>()
const snapshots = new WeakMap<readonly SequencedHistoryEntry[], { identity: object; stable: number }>()

/** A prefix is reusable only on the original frozen projection, before the live user overlay. */
export function stablePrefix(entries: readonly SequencedHistoryEntry[], count: number): object | undefined {
  const snapshot = snapshots.get(entries)
  return snapshot && count <= snapshot.stable ? snapshot.identity : undefined
}

export function messageChars(m: unknown): number {
  return sizes.get(m as object) ?? JSON.stringify(m).length
}

export function tokensForChars(chars: number): number { return Math.ceil(chars / 3.2) }

export function estimateNativeTokens(messages: readonly unknown[]): number {
  let chars = 0
  for (const m of messages) chars += messageChars(m)
  return tokensForChars(chars)
}

/** Give middleware and transports their own writable copy of the stable prefix. */
export function requestMessage(m: TailWireMessage): TailWireMessage {
  if (m.toolCalls) return { ...m, toolCalls: structuredClone(m.toolCalls) }
  return sizes.has(m) ? { ...m } : m
}

/** Entries here contain only JSON read from the journal. Freeze nested tool arguments too. */
function seal(entry: SequencedHistoryEntry) {
  const message = entry.message
  if (message.toolCalls) {
    const stack: object[] = [message.toolCalls]
    while (stack.length) {
      const item = stack.pop()!
      for (const value of Object.values(item)) {
        if (value !== null && typeof value === 'object') stack.push(value)
      }
      Object.freeze(item)
    }
  }
  Object.freeze(message)
  sizes.set(message, JSON.stringify(message).length)
  return Object.freeze(entry)
}

/** One cursor and one branch per live actor. Forks are rare and rebuild from
 * the original ancestor prefix. A queued accepted input stays hidden until claimed. */
export class NativeHistory {
  #identity = {}
  #journal?: Journal
  #branch?: string
  #cursor = 0
  #state = historyState()
  #entries: SequencedHistoryEntry[] = []
  #calls = new Map<string, Call>()
  #claim?: { turnId: string; index: number }

  clear() {
    this.#identity = {}
    this.#journal = undefined
    this.#branch = undefined
    this.#cursor = 0
    this.#state = historyState()
    this.#entries = []
    this.#calls.clear()
    this.#claim = undefined
  }

  read(journal: Journal, branch: string, active: string, user: TailWireMessage): readonly SequencedHistoryEntry[] {
    if (this.#journal !== journal || this.#branch !== branch) this.clear()
    const head = journal.head()
    let events = journal.readAfter(this.#cursor, head)
    if (this.#cursor && events.some(e => e.kind === 'forgotten' || (e.kind === 'fork' && e.branch === branch))) {
      this.clear()
      events = journal.readAfter(0, head)
    }
    if (events.at(-1)?.kind === 'erased') { this.clear(); throw Error('erased') }
    try {
      for (const node of project(events, branch, this.#state)) {
        const e = events[node.seq - this.#cursor - 1]
        if (e.kind === 'claimedInput') this.#claim = { turnId: e.turnId, index: this.#entries.length }
        this.#entries.push(seal(this.#entry(e, node)))
      }
    } catch (error) {
      this.clear()
      throw error
    }
    this.#journal = journal
    this.#branch = branch
    this.#cursor = head
    const entries = this.#entries.slice()
    // A live user message can include attachments. Never persist it in the reusable prefix.
    const stable = this.#claim?.turnId === active ? this.#claim.index : entries.length
    if (stable < entries.length) entries[stable] = { seq: entries[stable].seq, message: user }
    snapshots.set(entries, { identity: this.#identity, stable })
    return Object.freeze(entries)
  }

  // Provider ids are only unique within one response. Match receipts by durable id.
  #entry(e: Event, node: { seq: number; role: TailWireMessage['role']; text: string }): SequencedHistoryEntry {
    const seq = node.seq
    const id = 'native-' + seq
    if (e.kind === 'invocation') {
      const { callId, name, args } = e.call
      this.#calls.set(e.id, e.call)
      return {
        seq, effectId: e.id,
        ...(e.batchId === undefined ? {} : { batchId: e.batchId }),
        message: { id, role: 'assistant', content: e.text, toolCalls: [{ callId, name, arguments: args as Record<string, unknown> }] },
      }
    }
    if (e.kind === 'observation') {
      const call = this.#calls.get(e.id)
      if (!call) throw Error('orphan observation')
      this.#calls.delete(e.id)
      return {
        seq, observationEffectId: e.id,
        message: { id, role: 'tool', toolCallId: call.callId, toolName: call.name, content: e.receipt },
      }
    }
    return { seq, message: { id, role: node.role, content: node.text } }
  }
}
