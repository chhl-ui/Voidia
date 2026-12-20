// Run on an idle machine. One warmup then seven followups, with the real
// SQLite journal but an in-process provider. No production data or network.
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { createNativeHost } from '../src/runtime/native/native-host.ts'
import { makeTmp } from '../test/support/tmp.ts'

process.env.VOIDIA_NATIVE_COMPACT = 'off'

function seed(turns) {
  const entries = []
  for (let i = 0; i < turns; i++) {
    const turnId = 'h' + i, attemptId = 'a' + i
    entries.push(
      { kind: 'accepted', turnId, requestId: 'q' + i, branch: 'main', text: 'question ' + i + ' 行文'.repeat(20) },
      { kind: 'claimedInput', turnId },
      { kind: 'attempt', turnId, attemptId, keys: ['a', 'b'], model: 'script', dropped: [], estimate: 100, reused: 0 },
      { kind: 'usage', turnId, attemptId, input: 100, output: 15 },
      { kind: 'settling', turnId, claim: false, revision: 0, text: 'answer ' + i + ' 内容'.repeat(40) },
      { kind: 'completed', turnId },
    )
  }
  return entries
}

async function measure(turns, tools) {
  const tmp = makeTmp('voidia-native-turn-')
  let host
  try {
    const workspace = tmp.db('ws')
    mkdirSync(workspace)
    host = createNativeHost({ workspace, dataRoot: tmp.db('data'), sandboxBackend: 'local' })
    const { ctx } = host
    let step, hits, first
    ctx.tools.register({ name: 'tiny_tool', execute() { hits++; return 'ok' } })
    ctx.llm.setTestResponder(async function* () {
      if (step === 0) first = performance.now()
      const tool = step++ < tools
      if (tool) yield { type: 'tool-call', callId: 'c' + step, name: 'tiny_tool', arguments: {} }
      else yield { type: 'text-delta', text: 'ok' }
      yield { type: 'finish', reason: tool ? 'tool_calls' : 'stop', usage: { inputTokens: 10, outputTokens: 2 } }
    })
    const { agent } = await ctx.agents.create({ sessionId: 'probe' })
    const journal = ctx.sessionJournal('probe')
    journal.commit(journal.head(), seed(turns))
    let stats
    // events() delegates to readAfter(). Time only the inner call to avoid double counting.
    for (const method of ['commit', 'readAfter', 'turnEvents', 'requestEvent', 'summaries']) {
      if (!journal[method]) continue
      const run = journal[method].bind(journal)
      journal[method] = (...args) => {
        const start = performance.now()
        const result = run(...args)
        const elapsed = performance.now() - start
        if (method === 'commit') {
          stats.commits++
          stats.commitMs += elapsed
        } else {
          if (method === 'readAfter' && args[0] === 0 && args[1] === journal.head()) stats.fullReads++
          stats.rowsRead += Array.isArray(result) ? result.length : Number(result !== undefined)
          stats.readMs += elapsed
        }
        return result
      }
    }
    const samples = []
    for (let i = 0; i <= 7; i++) {
      step = hits = 0
      stats = { fullReads: 0, rowsRead: 0, readMs: 0, commits: 0, commitMs: 0 }
      const start = performance.now()
      agent.followup({ id: 'bench' + i, content: 'hello' })
      await agent.whenIdle()
      const totalMs = performance.now() - start
      assert.equal(agent.lastTurn.status, 'completed', agent.lastTurn.reason)
      assert.equal(hits, tools)
      assert.equal(step, tools + 1)
      if (i) samples.push({ totalMs, firstRequestMs: first - start, ...stats })
    }
    const median = {}
    for (const key of Object.keys(samples[0])) {
      const values = samples.map(s => s[key]).sort((a, b) => a - b)
      median[key] = Number(values[Math.floor(values.length / 2)].toFixed(3))
    }
    console.log(JSON.stringify({ turns, tools, samples: samples.length, median }))
  } finally {
    try { await host?.dispose() } finally { tmp.cleanup() }
  }
}

for (const turns of [20, 1000]) for (const tools of [0, 5]) await measure(turns, tools)
