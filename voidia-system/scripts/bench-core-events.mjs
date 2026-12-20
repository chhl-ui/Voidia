// node scripts/bench-core-events.mjs
// 在临时库生成固定分布的事件。每次测量另起进程，避免造数和上一轮的内存峰值干扰。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { statSync } from 'node:fs'
import { AuditLog } from '../src/audit/index.ts'
import { startupCheck } from '../src/core/startup-check.ts'
import { makeTmp } from '../test/support/tmp.ts'

const batches = 30
const batchSize = 1000
const limit = 10
const owner = { kind: 'owner' }

// 另测全部事件都需要回放的情况，单独报告核对授权状态的启动成本。
function authorityBatch(start) {
  const entries = []
  for (let i = start; i < start + 100; i++) {
    const id = String(i)
    const system = { kind: 'system', component: 'authority' }
    const events = [
      { kind: 'session.registered', sessionId: id, sessionKind: 'primary', roots: ['root'] },
      { kind: 'grant.issued', sessionId: id, grantId: id, subject: 'model', capability: 'tool:sample', expiresAt: null },
      { kind: 'approval.decided', sessionId: id, callId: id, tool: 'sample', capabilities: ['tool:sample'], outcome: 'allowed-once' },
      { kind: 'approval.consumed', callId: id },
      { kind: 'grant.revoked', grantId: id, reason: 'done' },
      { kind: 'session.released', sessionId: id },
    ]
    for (const event of events) {
      const actor = event.kind.startsWith('session.') || event.kind === 'approval.consumed' ? system : owner
      entries.push({ actor, event })
    }
  }
  return entries
}

async function seed(path, workload) {
  const { Ledger } = await import('../src/ledger/index.ts')
  const now = () => 10
  const ledger = Ledger.open(path, { now })
  try {
    ledger.create(owner, { title: 'bench', objective: 'measure', acceptance: { kind: 'owner-confirm' } })
  } finally { ledger.close() }
  const audit = AuditLog.open(path, { now })
  try {
    if (workload === 'authority') {
      for (let i = 0; i < 5000; i += 100) audit.appendBatch(authorityBatch(i))
      return
    }
    const batch = Array.from({ length: batchSize }, (_, i) => ({
      actor: owner,
      event: i === 0 ? { kind: 'stop.requested', level: 'S1' }
        : { kind: 'integrity.checked', ok: true, detail: 'a'.repeat(1024) },
    }))
    for (let i = 0; i < batches; i++) audit.appendBatch(batch)
  } finally { audit.close() }
}

function measure(mode, path) {
  const audit = mode === 'query' ? AuditLog.open(path, { readOnly: true }) : undefined
  try {
    const start = performance.now()
    const result = audit ? audit.query({ kinds: ['stop.requested'], limit }) : startupCheck(path)
    const ms = performance.now() - start
    const peakMiB = process.resourceUsage().maxRSS / 1024
    if (audit) {
      const expected = Array.from({ length: limit }, (_, i) => (batches - limit + i) * batchSize + 1)
      assert.deepEqual(result.map(r => r.seq), expected)
    } else {
      assert.equal(result.mode, 'normal')
      assert.equal(result.ledger.events, 1)
      assert.equal(result.audit.events, batches * batchSize)
    }
    return { ms, peakMiB }
  } finally { audit?.close() }
}

const [, self, mode, path] = process.argv
if (mode === 'query' || mode === 'startup') {
  console.log(JSON.stringify(measure(mode, path)))
} else {
  const tmp = makeTmp('voidia-core-bench-')
  try {
    for (const workload of ['general', 'authority']) {
      const db = tmp.db(workload + '.sqlite')
      await seed(db, workload)
      const bytes = statSync(db).size
      for (const operation of workload === 'general' ? ['query', 'startup'] : ['startup']) {
        const samples = Array.from({ length: 5 }, () => JSON.parse(execFileSync(process.execPath,
          ['--disable-warning=ExperimentalWarning', self, operation, db], { encoding: 'utf8', windowsHide: true })))
        const median = key => Number(samples.map(s => s[key]).sort((a, b) => a - b)[Math.floor(samples.length / 2)].toFixed(2))
        console.log(JSON.stringify({ node: process.version, workload, operation, auditEvents: batches * batchSize, bytes,
          samples: samples.length, medianMs: median('ms'), medianPeakMiB: median('peakMiB') }))
      }
    }
  } finally { tmp.cleanup() }
}
