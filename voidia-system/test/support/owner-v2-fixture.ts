/** Shared Owner v2 engine-test helpers. */
import type { OwnerV2SessionBinding } from '../../src/runtime/native/owner-v2-server.ts'
import type { openTrial } from '../engine/host.ts'

export function bindHost(host: ReturnType<typeof openTrial>, sessionId = host.sessionId): OwnerV2SessionBinding {
  return {
    sessionId,
    actor: host.actor,
    journal: host.journal,
    ledger: host.ledger,
    authority: host.authority,
    approve: host.approve,
    pending: host.pending,
    history: host.history,
  }
}

export function waitUntil(pred: () => boolean, ms = 5000, label = 'condition'): Promise<void> {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (pred()) return resolve()
      if (Date.now() - start > ms) return reject(new Error(`timeout waiting for ${label}`))
      setTimeout(tick, 10)
    }
    tick()
  })
}
