import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Ledger } from '../../src/ledger/index.ts'
import { makeTmp } from '../support/tmp.ts'

test('owner confirmation is bound to one recovered call and revision, never emits step.retried', t => {
  const tmp = makeTmp()
  const ledger = Ledger.open(tmp.db())
  t.after(() => tmp.cleanup(ledger))
  const owner = { kind: 'owner' } as const
  const task = ledger.activate(owner, ledger.create(owner, {
    title: 'delivery', objective: 'verify', acceptance: { kind: 'owner-confirm' },
  }))
  const call = { stepNo: 1, toolCallRef: 'call-1', outputRef: 'a'.repeat(64) }
  ledger.beginStep(owner, task.id, { stepNo: 1, name: 'publish_text', toolCallRef: call.toolCallRef, idempotent: false })
  assert.throws(() => ledger.ownerConfirmStep(ledger.get(task.id), call))
  ledger.recoverOnStartup()
  const now = ledger.get(task.id)
  assert.throws(() => ledger.ownerConfirmStep(task, call))
  assert.throws(() => ledger.ownerConfirmStep(now, { ...call, toolCallRef: 'wrong' }))
  assert.throws(() => ledger.ownerConfirmStep(now, { ...call, outputRef: '' }))
  assert.equal(ledger.steps(task.id)[0].status, 'unknown')
  ledger.ownerConfirmStep(now, call)
  assert.throws(() => ledger.ownerConfirmStep(ledger.get(task.id), call))
  assert.equal(ledger.steps(task.id)[0].status, 'succeeded')
  assert.equal(ledger.steps(task.id)[0].outputRef, call.outputRef)
  const events = ledger.exportDoc().events
  assert.equal(events.at(-1)?.kind, 'step.ended')
  assert.deepEqual(events.at(-1)?.actor, owner)
  assert.ok(!events.some(e => e.kind === 'step.retried'))
  assert.ok(ledger.verifyChain().ok)
})
