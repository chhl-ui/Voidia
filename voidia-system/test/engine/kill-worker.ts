// Test-only cut points wrap real operations. No fault callbacks in the execution path.
import { writeSync } from 'node:fs'
import { start, input } from './fixture.ts'
const [, , dir, cut] = process.argv
function barrier(position: string) {
  if (cut !== position) return
  writeSync(1, 'BARRIER ' + position + '\n')
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000)
  throw Error('parent did not kill child')
}
const h = start(dir)
const commit = h.journal.commit.bind(h.journal)
h.journal.commit = (...args) => {
  const result = commit(...args)
  for (const e of args[1]) barrier(e.kind)
  return result
}
const guard = h.authority.guard.bind(h.authority)
h.authority.guard = call => {
  const reason = guard(call)
  if (!reason) barrier('consumed')
  return reason
}
const begin = h.ledger.beginStep.bind(h.ledger)
h.ledger.beginStep = (...args) => {
  const r = begin(...args)
  barrier('begun')
  return r
}
const end = h.ledger.endStep.bind(h.ledger)
h.ledger.endStep = (...args) => {
  barrier('written')
  end(...args)
  barrier('ended')
}
const charge = h.ledger.chargeUsage.bind(h.ledger)
h.ledger.chargeUsage = (...args) => {
  const r = charge(...args)
  barrier('charged')
  return r
}
const claim = h.ledger.claimDone.bind(h.ledger)
h.ledger.claimDone = (...args) => {
  const r = claim(...args)
  barrier('claimed')
  return r
}
const p = await h.actor.submit(input)
h.approve(p.turnId)
await h.actor.resume(p.turnId)
throw Error('missing barrier ' + cut)
