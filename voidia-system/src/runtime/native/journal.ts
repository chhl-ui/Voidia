import { DatabaseSync } from 'node:sqlite'
import { appendChained, canonicalJson, openSqliteDb, sha256hex, verifyChainRows } from '../../chain/index.ts'
import type { Entry, Event, Journal, Removal } from '../../engine/contracts.ts'
import { StoppedTurns } from './checkpoint.ts'

export interface Row {
  seq: number
  prev_hash: string
  hash: string
  kind: string
  digest: string
  payload: string | null
}

// The OS drops this SQLite lease even on abrupt termination. No transaction spans a model call.
// Indexes are disposable. Populate only from verified rows or committed events, never replaying effects.
export class SessionJournal implements Journal {
  #db: DatabaseSync
  #stream: Event[] = []
  #turns = new Map<string, Event[]>()
  #requests = new Map<string, Event>()
  #branches = new Set<string>()
  #open = new Map<string, number>()
  #uncompleted = new Map<string, number>()
  #stopped = new StoppedTurns()
  #summaries: Extract<Event, { kind: 'summary' }>[] = []
  #tier1Snapshots = new Map<string, Extract<Event, { kind: 'tier1Snapshot' }>>()
  #forks = new Map<string, Extract<Event, { kind: 'fork' }>>()
  #listeners = new Set<(events: readonly Event[]) => void>()
  #redactions = new Set<() => void>()
  constructor(file: string, create = false) {
    this.#db = openSqliteDb(file, {
      wal: false,
      secureDelete: true,
      exclusiveLocking: true,
    })
    const db = this.#db
    try {
      if (create) db.exec(`
        CREATE TABLE session_events(seq INTEGER PRIMARY KEY, prev_hash TEXT NOT NULL, hash TEXT NOT NULL,
          kind TEXT NOT NULL, digest TEXT NOT NULL);
        CREATE TABLE payloads(seq INTEGER PRIMARY KEY REFERENCES session_events(seq), payload TEXT NOT NULL);
      `)
      const rows = db.prepare('SELECT * FROM session_events LEFT JOIN payloads USING(seq) ORDER BY seq').all() as unknown as Row[]
      if (!verifyChainRows(rows, r => ({ seq: r.seq, kind: r.kind, digest: r.digest })).ok) throw Error('journal chain')
      const erased = rows.at(-1)?.kind === 'erased'
      const removed = new Map<number, Removal>()
      // Scan backwards so an absent payload must have a later, verified deletion record.
      for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i]
        if (row.seq !== i + 1) throw Error('journal gap')
        if (erased && row.payload === null) {
          this.#stream[i] = { seq: row.seq, turnId: '', kind: 'erased' }
          continue
        }
        const ref = removed.get(row.seq)
        if (ref) {
          if (row.payload !== null) throw Error('resurrected payload')
          this.#stream[i] = { kind: 'tombstone', ...ref }
          continue
        }
        if (!row.payload || sha256hex(row.payload) !== row.digest) throw Error('journal digest')
        const entry = JSON.parse(row.payload) as Entry
        if (entry.kind !== row.kind) throw Error('journal type')
        if (entry.kind === 'forgotten') for (const ref of entry.refs) removed.set(ref.seq, ref)
        this.#stream[i] = { ...entry, seq: row.seq }
      }
      this.#rebuild()
    } catch (e) { db.close(); throw e }
  }
  #index(e: Event) {
    if (e.turnId) {
      const turn = this.#turns.get(e.turnId) ?? []
      turn.push(e)
      this.#turns.set(e.turnId, turn)
    }
    if ('requestId' in e && e.requestId !== undefined && !this.#requests.has(e.requestId)) {
      this.#requests.set(e.requestId, e)
    }
    if (e.kind === 'fork') {
      this.#branches.add(e.branch)
      if (!this.#forks.has(e.branch)) this.#forks.set(e.branch, e)
    }
    if (e.kind === 'summary') this.#summaries.push(e)
    if (e.kind === 'tier1Snapshot') this.#tier1Snapshots.set(e.branch, e)
    if (e.kind === 'accepted') {
      this.#open.set(e.turnId, e.seq)
      this.#uncompleted.set(e.turnId, e.seq)
    }
    // The isolated effect protocol can resume a blocked turn. It retains its place in the queue.
    if (e.kind === 'completed' || e.kind === 'blocked' || e.kind === 'interrupted') this.#open.delete(e.turnId)
    if (e.kind === 'completed') this.#uncompleted.delete(e.turnId)
    if (e.kind === 'completed' || e.kind === 'blocked' || e.kind === 'interrupted') {
      const turn = this.#turns.get(e.turnId)
      if (turn) this.#stopped.record(turn, e.kind === 'completed')
    }
  }
  #rebuild() {
    this.#turns.clear()
    this.#requests.clear()
    this.#branches.clear()
    this.#open.clear()
    this.#uncompleted.clear()
    this.#stopped.clear()
    this.#summaries = []
    this.#tier1Snapshots.clear()
    this.#forks.clear()
    for (const e of this.#stream) this.#index(e)
  }
  kindAt(seq: number) { return this.#stream[seq - 1]?.kind }
  stoppedTurn(branch: string, taskId?: string): Event[] {
    return this.#stopped.events(this.#turns, branch, taskId)
  }
  turnEvents(turnId: string) {
    return structuredClone(turnId ? this.#turns.get(turnId) ?? [] : this.#stream.filter(e => e.turnId === turnId))
  }
  requestEvent(requestId: string) { return structuredClone(this.#requests.get(requestId)) }
  hasBranch(branch: string) { return branch === 'main' || this.#branches.has(branch) }
  hasEarlierOpen(seq: number, mode: 'runtime' | 'effect') {
    const queue = mode === 'runtime' ? this.#open : this.#uncompleted
    const first = queue.values().next().value
    return first !== undefined && first < seq
  }
  summaries() { return structuredClone(this.#summaries) }
  tier1Snapshot(branch: string): Extract<Event, { kind: 'tier1Snapshot' }> | undefined {
    const ev = this.#tier1Snapshots.get(branch)
    return ev === undefined ? undefined : structuredClone(ev)
  }
  forkEvent(branch: string): Extract<Event, { kind: 'fork' }> | undefined {
    const ev = this.#forks.get(branch)
    return ev === undefined ? undefined : structuredClone(ev)
  }
  snapshotRows(): Row[] {
    return this.#db.prepare('SELECT * FROM session_events LEFT JOIN payloads USING(seq) ORDER BY seq').all() as unknown as Row[]
  }
  /** Build a separate read-only review copy. The caller has already removed superseded payloads. */
  static restore(file: string, rows: Row[]) {
    const fresh = new SessionJournal(file, true)
    try {
      const db = fresh.#db
      db.exec('BEGIN IMMEDIATE')
      const entry = db.prepare('INSERT INTO session_events(seq,prev_hash,hash,kind,digest) VALUES (?,?,?,?,?)')
      const body = db.prepare('INSERT INTO payloads VALUES (?,?)')
      for (const row of rows) {
        entry.run(row.seq, row.prev_hash, row.hash, row.kind, row.digest)
        if (row.payload !== null) body.run(row.seq, row.payload)
      }
      db.exec('COMMIT')
    } finally { fresh.close() }
    const verified = new SessionJournal(file)
    try { return verified.events() } finally { verified.close() }
  }
  onCommit(listener: (events: readonly Event[]) => void): () => void {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }
  /** Invalidate derived data before any commit observer can start another request. */
  onRedaction(listener: () => void): () => void {
    this.#redactions.add(listener)
    return () => { this.#redactions.delete(listener) }
  }
  head() { return this.#stream.length }
  events() { return this.readAfter(0, this.head()) }
  readAfter(after: number, through: number) {
    if (![after, through].every(Number.isSafeInteger) || after < 0 || through < after || through > this.head()) {
      throw Error('invalid cursor')
    }
    return structuredClone(this.#stream.slice(after, through))
  }
  commit(expected: number, entries: readonly Entry[]) {
    if (expected !== this.head()) throw Error('stale head')
    if (this.#stream.at(-1)?.kind === 'erased') throw Error('erased')
    const erase = entries.some(e => e.kind === 'erased')
    const forget = entries.find(e => e.kind === 'forgotten')
    if (forget && (entries.length !== 1 || !forget.refs.length)) throw Error('invalid erasure')
    if (erase && entries.length !== 1) throw Error('invalid erasure')
    const db = this.#db
    const committed: Event[] = []
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const entry of entries) {
        const payload = canonicalJson(entry)
        const fields = { kind: entry.kind, digest: sha256hex(payload) }
        const { seq } = appendChained(db, 'session_events', fields,
          f => ({ ...fields, seq: f.seq as number, prev_hash: f.prev_hash as string, hash: f.hash as string }))
        db.prepare('INSERT INTO payloads VALUES (?,?)').run(seq, payload)
        committed.push({ ...JSON.parse(payload), seq })
      }
      if (erase) db.exec('DELETE FROM payloads')
      if (forget) {
        const drop = db.prepare('DELETE FROM payloads WHERE seq=?')
        for (const ref of forget.refs) {
          if (ref.seq > expected || drop.run(ref.seq).changes !== 1) throw Error('stale deletion')
        }
      }
      db.exec('COMMIT')
    } catch (e) { db.exec('ROLLBACK'); throw e }
    this.#stream.push(...committed)
    if (forget) for (const ref of forget.refs) this.#stream[ref.seq - 1] = { kind: 'tombstone', ...ref }
    if (erase) this.#stream = this.#stream.map(e => ({ kind: 'erased', seq: e.seq, turnId: '' }))
    if (forget || erase) {
      this.#rebuild()
      for (const listener of [...this.#redactions]) {
        try { listener() } catch { /* cannot roll back a durable deletion */ }
      }
    } else for (const e of committed) this.#index(e)
    if (this.#listeners.size > 0) {
      const batch = structuredClone(committed)
      for (const listener of [...this.#listeners]) {
        try { listener(batch) } catch { /* observer error never breaks committed write */ }
      }
    }
    return this.head()
  }
  close() {
    this.#redactions.clear()
    this.#listeners.clear()
    this.#stream = []
    this.#rebuild()
    this.#db.close()
  }
}
