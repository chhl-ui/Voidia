import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setup, start, input, script, done, propose, lines, owner } from './fixture.ts'

async function crash(dir: string, cut: string) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./kill-worker.ts', import.meta.url)), dir, cut],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let out = '', err = '', killed = false
  const timeout = setTimeout(() => child.kill('SIGKILL'), 30_000)
  try {
    await new Promise<void>((resolve, reject) => {
      child.on('error', reject)
      child.stderr.on('data', data => { err += data })
      child.stdout.on('data', data => {
        out += data
        if (out.includes('BARRIER ' + cut + '\n')) killed = child.kill('SIGKILL')
      })
      child.once('close', () => killed ? resolve() : reject(Error(cut + '\n' + err + out)))
    })
  } finally { clearTimeout(timeout) }
}

for (const cut of ['accepted', 'claimedInput', 'proposed', 'consumed', 'begun', 'written', 'ended', 'charged', 'claimed', 'completed']) {
  test('G03 process death and two restarts / ' + cut, { timeout: 45_000 }, async (t) => {
    const tmp = setup()
    t.after(() => tmp.cleanup())
    await crash(tmp.dir, cut)
    const early = ['accepted', 'claimedInput'].includes(cut)
    const uncertain = ['begun', 'written'].includes(cut)
    const driver = early ? script(propose, done) : script(done)
    const h = start(tmp.dir, driver)
    try {
      const task = h.ledger.taskForSession(h.sessionId)!
      const r = h.lookup(input.requestId)!
      const count = ['written', 'ended', 'charged', 'claimed', 'completed'].includes(cut) ? 1 : 0
      assert.equal(lines(tmp.dir).length, count)
      const watermark = h.journal.head()
      const spent = () => h.authority.auditLog.query({ kinds: ['approval.consumed'] }).length
      assert.equal(spent(), early || cut === 'proposed' ? 0 : 1)
      assert.deepEqual(h.journal.readAfter(0, watermark), h.journal.readAfter(0, watermark))
      assert.equal(h.journal.head(), watermark)
      assert.equal(driver.plans.length, 0)
      if (uncertain) {
        assert.equal(h.ledger.steps(task.id)[0].status, 'unknown')
        assert.equal((await h.actor.resume(r.turnId)).reason, 'unknown')
        assert.equal(lines(tmp.dir).length, count)
        assert.equal(driver.plans.length, 0)
        assert.throws(() => h.ledger.retryUnknownStep({ kind: 'model', sessionId: h.sessionId }, task.id, 1))
        if (cut === 'begun') return // no evidence, leave unresolved
        assert.deepEqual(lines(tmp.dir), ['marker'])
        h.ledger.retryUnknownStep(owner, task.id, 1)
        h.ledger.endStep(owner, task.id, 1, { status: 'succeeded', outputRef: h.pending(r.turnId)!.receipt })
      }
      let next = await h.actor.resume(r.turnId)
      if (early || cut === 'proposed' || cut === 'consumed') {
        assert.equal(next.reason, 'approval')
        assert.deepEqual(lines(tmp.dir), [])
        h.approve(r.turnId)
        next = await h.actor.resume(r.turnId)
      }
      assert.equal(next.status, 'completed')
      assert.equal(h.ledger.get(task.id).phase, 'verifying')
      assert.equal(h.ledger.get(task.id).usage.rounds, 1)
      assert.deepEqual(h.ledger.steps(task.id).map(x => x.status), ['succeeded'])
      assert.deepEqual(lines(tmp.dir), ['marker'])
      assert.equal(h.journal.events().filter(e => e.kind === 'completed').length, 1)
      assert.equal(h.journal.events().filter(e => e.kind === 'result').length, 1)
      assert.equal(h.journal.events().filter(e => e.kind === 'accepted').length, 1)
      assert.equal(h.usage().input, 20)
      assert.equal(h.usage().output, 10)
      assert.equal(h.usage().usd, 0)
      assert.equal(spent(), cut === 'consumed' ? 2 : 1)
      assert.ok(h.ledger.verifyChain().ok)
      assert.ok(h.authority.auditLog.verifyChain().ok)
    } finally { h.close() }
    const again = start(tmp.dir, script())
    try {
      assert.equal((await again.actor.submit(input)).status, 'completed')
      assert.deepEqual(lines(tmp.dir), ['marker'])
      assert.equal(again.usage().input, 20)
      assert.equal(again.ledger.taskForSession(again.sessionId)?.usage.rounds, 1)
    } finally { again.close() }
  })
}
