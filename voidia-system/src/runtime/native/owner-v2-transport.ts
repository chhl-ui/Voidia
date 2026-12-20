/**
 * Owner Protocol v2 transport layer: NDJSON framing, backpressure coalescing/drop,
 * ephemeral fan-out, and two-phase durable subscription pump.
 */
import type { OwnerV2EventBus } from './owner-v2-bus.ts'
import { encode, type OwnerV2ErrorCode, type OwnerV2Frame } from './owner-v2-protocol.ts'
import { MAX_COALESCED_TEXT_CHARS } from './owner-v2-server-helpers.ts'
import type {
  ClientConn,
  OwnerV2ServerStats,
  OwnerV2Transport,
  SubscriptionState,
} from './owner-v2-server-types.ts'

export function createOwnerV2Transport(deps: {
  bus: OwnerV2EventBus
  conns: Set<ClientConn>
  highWaterBytes: number
  statsData: OwnerV2ServerStats
  isClosed: () => boolean
  onReplayPage?: (info: { cursor: number; highWaterSeq: number }) => void
}): OwnerV2Transport {
  const { bus, conns, highWaterBytes, statsData, isClosed, onReplayPage } = deps

  function markBackpressure(conn: ClientConn): void {
    if (conn.backpressured || conn.closed) return
    conn.backpressured = true
    conn.socket.once('drain', () => {
      if (conn.closed) return
      conn.backpressured = false
      // Flush at most one coalesced ephemeral summary before resuming durable pumps.
      if (conn.pendingEphemeral !== undefined) {
        const slot = conn.pendingEphemeral
        conn.pendingEphemeral = undefined
        writeFrame(conn, {
          type: 'ephemeral',
          epoch: slot.epoch,
          sessionId: slot.sessionId,
          turnId: slot.turnId,
          kind: slot.kind,
          text: slot.text,
          ...(slot.payload === undefined ? {} : { payload: slot.payload }),
          coalesced: slot.coalesced,
          dropped: slot.dropped,
        })
      }
      const waiters = conn.drainWaiters.splice(0)
      for (const wake of waiters) wake()
    })
  }

  function writeFrame(conn: ClientConn, frame: OwnerV2Frame): boolean {
    if (conn.closed || conn.socket.destroyed) return false
    try {
      const ok = conn.socket.write(encode(frame))
      if (!ok || conn.socket.writableLength >= highWaterBytes) {
        markBackpressure(conn)
        return false
      }
      return true
    } catch {
      return false
    }
  }

  function waitForDrain(conn: ClientConn): Promise<void> {
    if (conn.closed || (!conn.backpressured && conn.socket.writableLength < highWaterBytes)) {
      return Promise.resolve()
    }
    markBackpressure(conn)
    return new Promise<void>((resolve) => {
      conn.drainWaiters.push(resolve)
    })
  }

  function sendOk(conn: ClientConn, rpcId: string, data: unknown): void {
    writeFrame(conn, { type: 'rpc.ok', rpcId, data })
  }

  function sendError(
    conn: ClientConn,
    rpcId: string,
    code: OwnerV2ErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ): void {
    writeFrame(conn, { type: 'rpc.error', rpcId, code, message, ...(details ? { details } : {}) })
  }

  function emitEphemeral(
    sessionId: string,
    turnId: string,
    kind: 'delta' | 'progress' | 'ui',
    text: string,
    payload?: Record<string, unknown>,
  ): void {
    if (isClosed()) return
    const epoch = bus.epoch()
    for (const conn of conns) {
      if (conn.closed || !conn.handshaken) continue
      // An empty sessionId is the owner-wide UI broadcast (background/exploration progress);
      // session-scoped frames still require the connection to see that session.
      if (sessionId !== '' && !conn.visibleSessions.has(sessionId)) continue
      const congested = conn.backpressured || conn.socket.writableLength >= highWaterBytes
      if (congested) {
        const prev = conn.pendingEphemeral
        if (prev && prev.sessionId === sessionId && prev.turnId === turnId && prev.kind === kind) {
          if (kind === 'delta') {
            if (prev.text.length + text.length <= MAX_COALESCED_TEXT_CHARS) {
              prev.text += text
              prev.coalesced += 1
              statsData.ephemeralCoalesced += 1
            } else {
              prev.dropped += 1
              statsData.ephemeralDropped += 1
            }
          } else {
            prev.text = text
            if (payload !== undefined) prev.payload = payload
            prev.coalesced += 1
            statsData.ephemeralCoalesced += 1
          }
        } else {
          if (prev) statsData.ephemeralDropped += 1
          conn.pendingEphemeral = {
            epoch,
            sessionId,
            turnId,
            kind,
            text: text.length > MAX_COALESCED_TEXT_CHARS ? text.slice(0, MAX_COALESCED_TEXT_CHARS) : text,
            ...(payload === undefined ? {} : { payload }),
            coalesced: 1,
            dropped: prev ? 1 : 0,
          }
          statsData.ephemeralCoalesced += 1
        }
        continue
      }
      statsData.ephemeralSent += 1
      writeFrame(conn, {
        type: 'ephemeral',
        epoch,
        sessionId,
        turnId,
        kind,
        text,
        ...(payload === undefined ? {} : { payload }),
      })
    }
  }

  function emitUi(payload: Record<string, unknown>): void {
    emitEphemeral('', '', 'ui', '', payload)
  }

  function stopSubscription(conn: ClientConn): void {
    const sub = conn.sub
    if (!sub) return
    sub.stopped = true
    sub.unsubscribeCommit()
    sub.unsubscribeEpoch()
    conn.sub = undefined
  }

  function pumpSubscription(conn: ClientConn, sub: SubscriptionState): void {
    if (sub.pumping || sub.stopped || conn.closed) return
    sub.pumping = true
    void (async () => {
      try {
        while (!sub.stopped && !conn.closed) {
          if (bus.epoch() !== sub.epoch) {
            sub.stopped = true
            break
          }
          // Phase 1: paginate (cursor, H], then emit synced(H).
          if (!sub.syncedSent) {
            while (!sub.stopped && !conn.closed && sub.cursor < sub.highWaterSeq) {
              if (conn.backpressured || conn.socket.writableLength >= highWaterBytes) {
                await waitForDrain(conn)
                if (sub.stopped || conn.closed) return
              }
              const page = bus.readPage({
                afterSeq: sub.cursor,
                throughSeq: sub.highWaterSeq,
                visibleSessions: conn.visibleSessions,
                limit: sub.pageSize,
              })
              for (const ev of page.events) {
                if (ev.eventSeq > sub.deliveredSeq) {
                  sub.deliveredSeq = ev.eventSeq
                  writeFrame(conn, { type: 'event', event: ev, scannedSeq: ev.eventSeq })
                }
              }
              sub.cursor = page.scannedSeq
              if (sub.cursor < sub.highWaterSeq) {
                onReplayPage?.({ cursor: sub.cursor, highWaterSeq: sub.highWaterSeq })
                await new Promise<void>((r) => setImmediate(r))
              }
            }
            if (!sub.stopped && !conn.closed && !sub.syncedSent) {
              if (conn.backpressured || conn.socket.writableLength >= highWaterBytes) {
                await waitForDrain(conn)
                if (sub.stopped || conn.closed) return
              }
              sub.syncedSent = true
              writeFrame(conn, {
                type: 'synced',
                epoch: sub.epoch,
                highWaterSeq: sub.highWaterSeq,
                scannedSeq: sub.cursor,
              })
            }
          }

          // Phase 2: live catch-up from lastScannedSeq; permission holes advance cursor silently.
          sub.dirty = false
          const liveHead = bus.headSeq()
          if (liveHead <= sub.cursor) break
          while (!sub.stopped && !conn.closed && sub.cursor < bus.headSeq()) {
            if (conn.backpressured || conn.socket.writableLength >= highWaterBytes) {
              await waitForDrain(conn)
              if (sub.stopped || conn.closed) return
            }
            const target = bus.headSeq()
            const page = bus.readPage({
              afterSeq: sub.cursor,
              throughSeq: target,
              visibleSessions: conn.visibleSessions,
              limit: sub.pageSize,
            })
            let emitted = 0
            for (const ev of page.events) {
              if (ev.eventSeq > sub.deliveredSeq) {
                sub.deliveredSeq = ev.eventSeq
                emitted += 1
                writeFrame(conn, { type: 'event', event: ev, scannedSeq: ev.eventSeq })
              }
            }
            if (emitted === 0 && page.scannedSeq > sub.cursor) {
              // Silent cursor advance over permission holes: never reveal hidden session IDs or counts.
              writeFrame(conn, { type: 'cursor.advance', epoch: sub.epoch, scannedSeq: page.scannedSeq })
            }
            sub.cursor = page.scannedSeq
          }
          if (!sub.dirty && bus.headSeq() <= sub.cursor) break
        }
      } finally {
        sub.pumping = false
        if (sub.dirty && !sub.stopped && !conn.closed) {
          pumpSubscription(conn, sub)
        }
      }
    })()
  }

  return {
    writeFrame,
    sendOk,
    sendError,
    emitEphemeral,
    emitUi,
    stopSubscription,
    pumpSubscription,
  }
}
