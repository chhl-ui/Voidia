/**
 * Owner Protocol v2 durable event bus backed by SQLite (`node:sqlite`).
 *
 * Guarantees:
 * - Data-root monotonic `event_seq` with `source_key` idempotent deduplication.
 * - Persistent `epoch` (advances on backup restore/reset) and `retention_floor`.
 * - Commit-before-wakeup: listeners are notified strictly AFTER SQLite COMMIT.
 * - Pure projection: replaying or attaching existing journals never triggers side effects.
 */
import { DatabaseSync } from 'node:sqlite'
import { canonicalJson, openSqliteDb, sha256hex } from '../../chain/index.ts'
import type { Event } from '../../engine/contracts.ts'
import type { SessionJournal } from './journal.ts'
import { clipPreview } from './session-dag.ts'
import {
  buildApprovalDecisionSummary,
  type OwnerV2EventEnvelope,
  type OwnerV2EventKind,
} from './owner-v2-protocol.ts'

/** Only these turn events carry owner-visible state; the rest are audit detail. */
const PROJECTED_TURN_KINDS = new Set<Event['kind']>([
  'accepted', 'claimedInput', 'correction', 'attempt', 'observation', 'result', 'blocked', 'completed', 'interrupted', 'fork',
])

export interface PendingApprovalDescriptor {
  approvalId: string
  callId: string
  turnId: string
  effectId: string
  taskId: string
  stepNo: number
  taskRevision: number
  tool: string
  argsDigest: string
  capabilities: readonly string[]
  reason: string
  /** 审批卡提示（Phase 2）：最高风险级、是否可签授权、自动收窄范围。 */
  riskTier?: string
  grantable?: boolean
  narrowedScope?: string
}

interface RawEventRow {
  event_seq: number
  epoch: number
  session_id: string
  branch_id: string
  turn_id: string
  kind: string
  payload_json: string
  evidence_refs_json: string
  created_at_ms: number
}

export interface AppendOwnerEventInput {
  sourceKey: string
  sessionId: string
  branchId: string
  turnId: string
  kind: OwnerV2EventKind
  payload: Record<string, unknown>
  evidenceRefs?: readonly string[]
  createdAtMs?: number
}

export interface ReadPageResult {
  events: OwnerV2EventEnvelope[]
  scannedSeq: number
  skippedInvisible: boolean
}

function rowToEnvelope(row: RawEventRow): OwnerV2EventEnvelope {
  return {
    eventSeq: Number(row.event_seq),
    epoch: Number(row.epoch),
    sessionId: String(row.session_id),
    branchId: String(row.branch_id),
    turnId: String(row.turn_id),
    kind: row.kind as OwnerV2EventKind,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    evidenceRefs: JSON.parse(row.evidence_refs_json) as string[],
    createdAtMs: Number(row.created_at_ms),
  }
}

export function computeApprovalId(parts: {
  epoch: number
  sessionId: string
  turnId: string
  effectId: string
  argsDigest: string
  taskRevision: number
}): string {
  return 'appr-' + sha256hex(canonicalJson([
    parts.epoch,
    parts.sessionId,
    parts.turnId,
    parts.effectId,
    parts.argsDigest,
    parts.taskRevision,
  ])).slice(0, 24)
}

export class OwnerV2EventBus {
  #db: DatabaseSync
  #epoch: number
  #retentionFloor: number
  #headSeq: number
  #commitListeners = new Set<(seq: number, epoch: number) => void>()
  #epochListeners = new Set<(epoch: number, reason: string) => void>()
  #closed = false
  #statePatchSeq = 0
  #stmtSelectBySourceKey: ReturnType<DatabaseSync['prepare']>
  #stmtInsertEvent: ReturnType<DatabaseSync['prepare']>
  #stmtReadPage: ReturnType<DatabaseSync['prepare']>
  #stmtSetMeta: ReturnType<DatabaseSync['prepare']>

  constructor(dbPath: string, opts: { initialEpoch?: number } = {}) {
    this.#db = openSqliteDb(dbPath)
    try {
      this.#db.exec(`
        CREATE TABLE IF NOT EXISTS owner_meta(
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS owner_events(
          event_seq INTEGER PRIMARY KEY AUTOINCREMENT,
          epoch INTEGER NOT NULL,
          session_id TEXT NOT NULL,
          branch_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          source_key TEXT NOT NULL UNIQUE,
          payload_json TEXT NOT NULL,
          evidence_refs_json TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_owner_events_session_seq
          ON owner_events(session_id, event_seq);
      `)
      const getMeta = this.#db.prepare('SELECT value FROM owner_meta WHERE key = ?')
      this.#stmtSetMeta = this.#db.prepare('INSERT OR REPLACE INTO owner_meta(key, value) VALUES (?, ?)')
      this.#stmtSelectBySourceKey = this.#db.prepare(
        'SELECT event_seq, epoch, session_id, branch_id, turn_id, kind, payload_json, evidence_refs_json, created_at_ms FROM owner_events WHERE source_key = ?',
      )
      this.#stmtInsertEvent = this.#db.prepare(`
        INSERT INTO owner_events(epoch, session_id, branch_id, turn_id, kind, source_key, payload_json, evidence_refs_json, created_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      this.#stmtReadPage = this.#db.prepare(`
        SELECT event_seq, epoch, session_id, branch_id, turn_id, kind, payload_json, evidence_refs_json, created_at_ms
        FROM owner_events
        WHERE event_seq > ? AND event_seq <= ?
        ORDER BY event_seq ASC
        LIMIT ?
      `)
      const rawEpoch = getMeta.get('epoch') as { value?: string } | undefined
      if (rawEpoch?.value === undefined) {
        const init = opts.initialEpoch ?? 1
        if (!Number.isSafeInteger(init) || init < 1) throw Error('invalid initial epoch')
        this.#stmtSetMeta.run('epoch', String(init))
        this.#epoch = init
      } else {
        this.#epoch = Number(rawEpoch.value)
      }
      const rawFloor = getMeta.get('retention_floor') as { value?: string } | undefined
      if (rawFloor?.value === undefined) {
        this.#stmtSetMeta.run('retention_floor', '0')
        this.#retentionFloor = 0
      } else {
        this.#retentionFloor = Number(rawFloor.value)
      }
      const headRow = this.#db.prepare('SELECT COALESCE(MAX(event_seq), 0) AS seq FROM owner_events').get() as { seq: number }
      this.#headSeq = Number(headRow.seq)
      // 重启后从现有水位继续：state.patch 的 source_key 不能从 1 重新计数，
      // 否则同一会话的新补丁会撞上旧 source_key 被当成已存在而静默丢弃。
      this.#statePatchSeq = this.#headSeq
    } catch (e) {
      this.#db.close()
      throw e
    }
  }

  epoch(): number { return this.#epoch }
  retentionFloor(): number { return this.#retentionFloor }
  headSeq(): number { return this.#headSeq }

  onCommit(listener: (seq: number, epoch: number) => void): () => void {
    this.#commitListeners.add(listener)
    return () => { this.#commitListeners.delete(listener) }
  }

  onEpochChange(listener: (epoch: number, reason: string) => void): () => void {
    this.#epochListeners.add(listener)
    return () => { this.#epochListeners.delete(listener) }
  }

  advanceEpoch(reason = 'epoch-advanced'): number {
    if (this.#closed) throw Error('bus closed')
    const next = this.#epoch + 1
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      this.#stmtSetMeta.run('epoch', String(next))
      this.#db.exec('COMMIT')
    } catch (e) {
      this.#db.exec('ROLLBACK')
      throw e
    }
    this.#epoch = next
    for (const listener of [...this.#epochListeners]) {
      try { listener(next, reason) } catch { /* isolate observer */ }
    }
    return next
  }

  advanceRetentionFloor(seq: number): number {
    if (this.#closed) throw Error('bus closed')
    if (!Number.isSafeInteger(seq) || seq < this.#retentionFloor || seq > this.#headSeq) {
      throw Error('invalid retention floor')
    }
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      this.#stmtSetMeta.run('retention_floor', String(seq))
      this.#db.exec('COMMIT')
    } catch (e) {
      this.#db.exec('ROLLBACK')
      throw e
    }
    this.#retentionFloor = seq
    return seq
  }

  #buildApprovalPayload(info: PendingApprovalDescriptor): Record<string, unknown> {
    return {
      approvalId: info.approvalId,
      callId: info.callId,
      turnId: info.turnId,
      effectId: info.effectId,
      taskId: info.taskId,
      stepNo: info.stepNo,
      taskRevision: info.taskRevision,
      tool: info.tool,
      argsDigest: info.argsDigest,
      capabilities: [...info.capabilities],
      reason: info.reason,
      decisionSummary: buildApprovalDecisionSummary(info),
    }
  }

  #appendInTx(input: AppendOwnerEventInput, epoch: number): { event: OwnerV2EventEnvelope; inserted: boolean } {
    const existing = this.#stmtSelectBySourceKey.get(input.sourceKey) as RawEventRow | undefined
    if (existing) {
      return { event: rowToEnvelope(existing), inserted: false }
    }
    const createdAtMs = input.createdAtMs ?? Date.now()
    const payloadJson = canonicalJson(input.payload)
    const refsJson = canonicalJson(input.evidenceRefs ?? [])
    const res = this.#stmtInsertEvent.run(
      epoch,
      input.sessionId,
      input.branchId,
      input.turnId,
      input.kind,
      input.sourceKey,
      payloadJson,
      refsJson,
      createdAtMs,
    )
    const seq = Number(res.lastInsertRowid)
    return {
      event: rowToEnvelope({
        event_seq: seq,
        epoch,
        session_id: input.sessionId,
        branch_id: input.branchId,
        turn_id: input.turnId,
        kind: input.kind,
        payload_json: payloadJson,
        evidence_refs_json: refsJson,
        created_at_ms: createdAtMs,
      }),
      inserted: true,
    }
  }

  #appendBatch(inputs: readonly AppendOwnerEventInput[]): OwnerV2EventEnvelope[] {
    if (this.#closed) throw Error('bus closed')
    if (inputs.length === 0) return []
    const epoch = this.#epoch
    const insertedEvents: OwnerV2EventEnvelope[] = []
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      for (const input of inputs) {
        const res = this.#appendInTx(input, epoch)
        if (res.inserted) insertedEvents.push(res.event)
      }
      this.#db.exec('COMMIT')
    } catch (e) {
      this.#db.exec('ROLLBACK')
      throw e
    }
    if (insertedEvents.length > 0) {
      for (const envelope of insertedEvents) {
        if (envelope.eventSeq > this.#headSeq) this.#headSeq = envelope.eventSeq
      }
      // Wakeup happens strictly AFTER SQLite COMMIT.
      for (const envelope of insertedEvents) {
        for (const listener of [...this.#commitListeners]) {
          try { listener(envelope.eventSeq, envelope.epoch) } catch { /* isolate observer */ }
        }
      }
    }
    return insertedEvents
  }

  append(input: AppendOwnerEventInput): { event: OwnerV2EventEnvelope; inserted: boolean } {
    if (this.#closed) throw Error('bus closed')
    const epoch = this.#epoch
    let result: { event: OwnerV2EventEnvelope; inserted: boolean }
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      result = this.#appendInTx(input, epoch)
      this.#db.exec('COMMIT')
    } catch (e) {
      this.#db.exec('ROLLBACK')
      throw e
    }
    const { event: envelope, inserted } = result
    if (inserted) {
      if (envelope.eventSeq > this.#headSeq) this.#headSeq = envelope.eventSeq
      // Wakeup happens strictly AFTER SQLite COMMIT.
      for (const listener of [...this.#commitListeners]) {
        try { listener(envelope.eventSeq, envelope.epoch) } catch { /* isolate observer */ }
      }
    }
    return { event: envelope, inserted }
  }

  /**
   * Idempotently project a native SessionJournal into the durable Owner v2 stream.
   * Existing history is projected without side effects; subsequent commits trigger wakeups.
   */
  attachJournal(
    sessionId: string,
    journal: SessionJournal,
    resolvePendingApproval?: (turnId: string) => PendingApprovalDescriptor | undefined,
  ): () => void {
    const projectBatch = (batch: readonly Event[]) => {
      // Resolve references within one turn, even when attaching a long existing session.
      const turns = new Map<string, Event[]>()
      const pending: AppendOwnerEventInput[] = []
      for (const e of batch) {
        if (!PROJECTED_TURN_KINDS.has(e.kind)) continue
        if (e.kind === 'fork') {
          pending.push({
            sourceKey: `fork:${sessionId}:${e.requestId ?? `seq:${e.seq}`}:branch.forked`,
            sessionId,
            branchId: e.branch,
            turnId: '',
            kind: 'branch.forked',
            payload: {
              branchId: e.branch,
              sourceBranchId: e.source,
              parentSeq: e.parent,
              forkMode: e.mode ?? 'readonly-think',
              ...(e.anchorNodeId !== undefined ? { anchorNodeId: e.anchorNodeId } : {}),
              ...(e.quoteText !== undefined ? { quoteText: e.quoteText } : {}),
              ...(e.baseSnapshotId !== undefined ? { baseSnapshotId: e.baseSnapshotId } : {}),
            },
          })
          continue
        }
        const turn = turns.get(e.turnId) ?? journal.turnEvents(e.turnId)
        turns.set(e.turnId, turn)
        const accepted = turn.find(ev => ev.kind === 'accepted')
        const branchId = accepted?.branch ?? 'main'
        const taskId = accepted?.taskId
        switch (e.kind) {
          case 'correction':
            pending.push({
              sourceKey: `steer:${sessionId}:${e.requestId}:turn.steered`,
              sessionId,
              branchId,
              turnId: e.turnId,
              kind: 'turn.steered',
              payload: {
                turnId: e.turnId,
                requestId: e.requestId,
                mode: 'aborted-resample',
                textPreview: clipPreview(e.text, 280).text,
              },
            })
            break
          case 'accepted':
            pending.push({
              sourceKey: `journal:${sessionId}:${e.seq}:input.accepted`,
              sessionId,
              branchId: e.branch,
              turnId: e.turnId,
              kind: 'input.accepted',
              payload: {
                requestId: e.requestId,
                text: e.text,
                branch: e.branch,
                ...(e.taskId !== undefined ? { taskId: e.taskId } : {}),
              },
            })
            break
          case 'claimedInput':
            pending.push({
              sourceKey: `journal:${sessionId}:${e.seq}:turn.started`,
              sessionId,
              branchId,
              turnId: e.turnId,
              kind: 'turn.started',
              payload: {
                branch: branchId,
                ...(taskId !== undefined ? { taskId } : {}),
              },
            })
            break
          case 'attempt':
            pending.push({
              sourceKey: `journal:${sessionId}:${e.seq}:step.planned`,
              sessionId,
              branchId,
              turnId: e.turnId,
              kind: 'step.planned',
              payload: {
                attemptId: e.attemptId,
                model: e.model,
                estimate: e.estimate,
                reused: e.reused,
                keys: [...e.keys],
              },
            })
            break
          case 'observation': {
            const inv = turn.findLast(
              (ev) => ev.turnId === e.turnId && ev.kind === 'invocation' && ev.id === e.id,
            )
            const call = inv?.kind === 'invocation' ? inv.call : undefined
            const refs = [`effect:${e.id}`]
            if (call !== undefined) {
              refs.push(`call:${call.callId}`, `tool:${call.name}`)
            }
            if (taskId !== undefined) refs.push(`task:${taskId}`)
            const outcome = e.outcome === 'ok' ? 'succeeded' : (e.outcome === 'unknown' ? 'unknown' : 'failed')
            pending.push({
              sourceKey: `journal:${sessionId}:${e.seq}:effect.settled`,
              sessionId,
              branchId,
              turnId: e.turnId,
              kind: 'effect.settled',
              payload: {
                effectId: e.id,
                ...(call !== undefined ? { callId: call.callId, tool: call.name } : {}),
                receipt: e.receipt,
                isError: e.outcome !== 'ok',
                outcome,
                ...(taskId !== undefined ? { taskId } : {}),
              },
              evidenceRefs: refs,
            })
            break
          }
          case 'result': {
            const proposed = turn.findLast(
              (ev) => ev.turnId === e.turnId && ev.kind === 'proposed' && ev.effect.id === e.id,
            )
            const effect = proposed?.kind === 'proposed' ? proposed.effect : undefined
            pending.push({
              sourceKey: `journal:${sessionId}:${e.seq}:effect.settled`,
              sessionId,
              branchId,
              turnId: e.turnId,
              kind: 'effect.settled',
              payload: {
                effectId: e.id,
                receipt: e.receipt,
                outcome: 'succeeded',
                ...(effect !== undefined ? { taskId: effect.taskId, stepNo: effect.stepNo } : {}),
              },
              evidenceRefs: [
                `effect:${e.id}`,
                `receipt:${e.receipt}`,
                ...(effect !== undefined ? [`task:${effect.taskId}:step:${effect.stepNo}`] : []),
              ],
            })
            break
          }
          case 'blocked': {
            if (e.reason === 'approval') {
              const info = resolvePendingApproval?.(e.turnId)
              if (info) {
                pending.push({
                  sourceKey: `journal:${sessionId}:${e.seq}:approval.pending`,
                  sessionId,
                  branchId,
                  turnId: e.turnId,
                  kind: 'approval.pending',
                  payload: this.#buildApprovalPayload(info),
                  evidenceRefs: [`effect:${info.effectId}`, `task:${info.taskId}:step:${info.stepNo}`],
                })
              }
            }
            pending.push({
              sourceKey: `journal:${sessionId}:${e.seq}:task.blocked`,
              sessionId,
              branchId,
              turnId: e.turnId,
              kind: 'task.blocked',
              payload: {
                reason: e.reason,
                ...(taskId !== undefined ? { taskId } : {}),
              },
            })
            break
          }
          case 'completed': {
            const settling = turn.findLast(ev => ev.kind === 'settling')
            const results = turn.filter(ev => ev.kind === 'result')
            const observations = turn.filter(ev => ev.kind === 'observation')
            const refs = [
              ...results.map((r) => `receipt:${r.kind === 'result' ? r.receipt : ''}`),
              ...observations.map((o) => `effect:${o.kind === 'observation' ? o.id : ''}`),
            ]
            if (taskId !== undefined) refs.unshift(`task:${taskId}`)
            // `turn.completed` NEVER substitutes for K1 `task.verified`.
            pending.push({
              sourceKey: `journal:${sessionId}:${e.seq}:turn.completed`,
              sessionId,
              branchId,
              turnId: e.turnId,
              kind: 'turn.completed',
              payload: {
                text: settling?.kind === 'settling' ? settling.text : '',
                claim: settling?.kind === 'settling' ? settling.claim : false,
                revision: settling?.kind === 'settling' ? settling.revision : 0,
                ...(taskId !== undefined ? { taskId } : {}),
                authoritativeCompletion: false,
              },
              evidenceRefs: refs,
            })
            break
          }
          case 'interrupted':
            pending.push({
              sourceKey: `journal:${sessionId}:${e.seq}:turn.interrupted`,
              sessionId,
              branchId,
              turnId: e.turnId,
              kind: 'turn.interrupted',
              payload: {
                reason: e.reason,
                ...(taskId !== undefined ? { taskId } : {}),
              },
              evidenceRefs: taskId !== undefined ? [`task:${taskId}`] : [],
            })
            break
          default:
            break
        }
      }
      if (pending.length > 0) this.#appendBatch(pending)
    }

    const existing = journal.events()
    if (existing.length > 0) projectBatch(existing)
    return journal.onCommit((committed) => {
      if (this.#closed) return
      projectBatch(committed)
    })
  }

  /**
   * Idempotently record a live production `approval.pending` event emitted by `approval/request`.
   */
  recordPendingApproval(
    sessionId: string,
    branchId: string,
    info: PendingApprovalDescriptor,
  ): OwnerV2EventEnvelope {
    const refs = [`effect:${info.effectId}`]
    if (info.taskId !== '') refs.push(`task:${info.taskId}:step:${info.stepNo}`)
    return this.append({
      sourceKey: `live-approval:${sessionId}:${info.turnId}:${info.approvalId}:approval.pending`,
      sessionId,
      branchId,
      turnId: info.turnId,
      kind: 'approval.pending',
      payload: this.#buildApprovalPayload(info),
      evidenceRefs: refs,
    }).event
  }

  /**
   * Idempotently emit a `turn.steered` event (shares `sourceKey` with journal `correction`
   * projection so queued steers appear immediately without duplicating on commit).
   */
  recordTurnSteered(
    sessionId: string,
    branchId: string,
    info: { turnId: string; requestId: string; mode: 'aborted-resample' | 'queued-after-tools'; text: string },
  ): OwnerV2EventEnvelope {
    return this.append({
      sourceKey: `steer:${sessionId}:${info.requestId}:turn.steered`,
      sessionId,
      branchId,
      turnId: info.turnId,
      kind: 'turn.steered',
      payload: {
        turnId: info.turnId,
        requestId: info.requestId,
        mode: info.mode,
        textPreview: clipPreview(info.text, 280).text,
      },
    }).event
  }

  /**
   * Record an owner-mutate state patch as a durable `state.patch` event.
   * Event `eventSeq` is the monotonic cursor for clients; the payload mirrors the
   * v1 `state/patch` fields so desktop can apply the same incremental projection.
   */
  recordStatePatch(
    sessionId: string,
    patch: { domain: string; op: string; patch: unknown; receipt: string; ts: number },
  ): OwnerV2EventEnvelope {
    if (this.#closed) throw Error('bus closed')
    this.#statePatchSeq += 1
    return this.append({
      sourceKey: `state-patch:${sessionId}:${this.#statePatchSeq}`,
      sessionId,
      branchId: 'main',
      turnId: '',
      kind: 'state.patch',
      payload: {
        domain: patch.domain,
        op: patch.op,
        patch: patch.patch,
        receipt: patch.receipt,
        ts: patch.ts,
      },
    }).event
  }

  /**
   * Bridge an authoritative K1 verification / owner acceptance fact into `task.verified`.
   * Must only be called after K1 Ledger has committed `done`.
   */
  recordTaskVerified(
    sessionId: string,
    info: {
      taskId: string
      revision: number
      verifiedBy: 'owner' | 'verifier'
      note?: string
      evidenceRefs?: readonly string[]
    },
  ): OwnerV2EventEnvelope {
    const { event } = this.append({
      sourceKey: `ledger:${info.taskId}:task.verified:${info.revision}`,
      sessionId,
      branchId: 'main',
      turnId: '',
      kind: 'task.verified',
      payload: {
        taskId: info.taskId,
        phase: 'done',
        revision: info.revision,
        verifiedBy: info.verifiedBy,
        ...(info.note !== undefined ? { note: info.note } : {}),
      },
      evidenceRefs: info.evidenceRefs ?? [`task:${info.taskId}:rev:${info.revision}`],
    })
    return event
  }

  readPage(opts: {
    afterSeq: number
    throughSeq: number
    visibleSessions: ReadonlySet<string>
    limit: number
  }): ReadPageResult {
    if (this.#closed) throw Error('bus closed')
    const { afterSeq, throughSeq, visibleSessions, limit } = opts
    if (afterSeq >= throughSeq) {
      return { events: [], scannedSeq: afterSeq, skippedInvisible: false }
    }
    const rows = this.#stmtReadPage.all(afterSeq, throughSeq, limit) as unknown as RawEventRow[]
    if (rows.length === 0) {
      return { events: [], scannedSeq: throughSeq, skippedInvisible: false }
    }
    const events: OwnerV2EventEnvelope[] = []
    let skippedInvisible = false
    let scannedSeq = afterSeq
    for (const row of rows) {
      scannedSeq = Number(row.event_seq)
      if (visibleSessions.has(String(row.session_id))) {
        events.push(rowToEnvelope(row))
      } else {
        skippedInvisible = true
      }
    }
    return { events, scannedSeq, skippedInvisible }
  }

  allVisibleEvents(visibleSessions: ReadonlySet<string>): OwnerV2EventEnvelope[] {
    if (this.#closed) throw Error('bus closed')
    const rows = this.#db.prepare(`
      SELECT event_seq, epoch, session_id, branch_id, turn_id, kind, payload_json, evidence_refs_json, created_at_ms
      FROM owner_events
      ORDER BY event_seq ASC
    `).all() as unknown as RawEventRow[]
    const out: OwnerV2EventEnvelope[] = []
    for (const row of rows) {
      if (visibleSessions.has(String(row.session_id))) out.push(rowToEnvelope(row))
    }
    return out
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#commitListeners.clear()
    this.#epochListeners.clear()
    this.#db.close()
  }
}
