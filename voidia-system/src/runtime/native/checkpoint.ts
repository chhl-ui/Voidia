import type { Event } from '../../engine/contracts.ts'

export function isContinuation(text: string) {
  return /^(?:继续|接着|恢复|resume\b|continue\b)/i.test(text.trim())
}

/** Only journal references. A restart or redaction rebuilds this index from scratch.
 * An unknown outcome is worth reporting, but cannot supersede a known delivery state. */
export class StoppedTurns {
  #byScope = new Map<string, { known?: string; unknown?: string }>()

  clear() { this.#byScope.clear() }

  record(turn: Event[], completed: boolean) {
    const input = turn[0]
    if (input?.kind !== 'accepted' || !turn.some(e => e.kind === 'claimedInput')) return
    const key = JSON.stringify([input.branch, input.taskId])
    if (completed) {
      this.#byScope.delete(key)
      return
    }

    const correction = turn.findLastIndex(e => e.kind === 'correction')
    if (correction >= 0 || !isContinuation(input.text)) this.#byScope.delete(key)
    const observed = turn.slice(correction + 1).filter(e => e.kind === 'observation')
    if (!observed.length) return
    if (observed.some(e => e.outcome !== 'unknown')) {
      this.#byScope.set(key, { known: input.turnId })
    } else {
      const known = this.#byScope.get(key)?.known
      this.#byScope.set(key, { known, unknown: input.turnId })
    }
  }

  events(turns: ReadonlyMap<string, Event[]>, branch: string, taskId?: string): Event[] {
    const entry = this.#byScope.get(JSON.stringify([branch, taskId]))
    if (!entry) return []
    const sinceCorrection = (id?: string) => {
      if (!id) return []
      const events = turns.get(id)!
      const correction = events.findLastIndex(e => e.kind === 'correction')
      return correction < 0 ? events : events.slice(correction)
    }
    return structuredClone(sinceCorrection(entry.known).concat(sinceCorrection(entry.unknown)))
  }
}
