/** ledger.importDoc 的事件链校验（全链校验先于任何写入）。 */
import { verifyChainRows } from '../chain/index.ts'
import { raise } from './errors.ts'
import type { LedgerExportDoc } from './types.ts'

export function validateImportEvents(events: LedgerExportDoc['events']): void {
  let lastSeq = 0
  for (let i = 0; i < events.length; i += 1) {
    const e = events[i]
    if (
      e === null || typeof e !== 'object'
      || !Number.isInteger(e.seq) || e.seq <= lastSeq
      || typeof e.task_id !== 'string'
      || !Number.isInteger(e.revision)
      || typeof e.kind !== 'string'
      || e.actor === null || typeof e.actor !== 'object'
      || typeof e.ts !== 'number'
      || typeof e.prev_hash !== 'string'
      || typeof e.hash !== 'string'
    ) {
      raise('INVALID_INPUT', `malformed event at index ${i}`)
    }
    lastSeq = e.seq
  }
  const verified = verifyChainRows(events, (e) => ({
    seq: e.seq,
    task_id: e.task_id,
    revision: e.revision,
    kind: e.kind,
    actor: e.actor,
    payload: e.payload,
    ts: e.ts,
  }))
  if (!verified.ok) {
    raise('CHAIN_BROKEN', `hash chain broken at seq ${verified.brokenAtSeq}`)
  }
}
