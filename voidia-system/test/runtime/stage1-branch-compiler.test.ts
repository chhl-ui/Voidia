import { test } from 'node:test'
import assert from 'node:assert/strict'
import { NativeCompilerPipeline } from '../../src/runtime/context/native-compiler-pipeline.ts'
import { NativeProviderRegistry } from '../../src/runtime/context/declarative-providers.ts'

test('S1-B1 NativeCompilerPipeline isolates persistentAnchors, persistentSeenIds, reasoning, and tier1 across branches', async () => {
  const registry = new NativeProviderRegistry()
  let emitMainAnchor = 'before'
  registry.register({
    id: 'mem-probe',
    channel: 'persistent',
    read: async (ctx) => {
      if (emitMainAnchor === 'before' && ctx.turn === 1 && ctx.step === 1) {
        return [{ id: 'mem-before-fork', role: 'user', content: 'anchor-before' }]
      }
      if (emitMainAnchor === 'after-main' && ctx.turn === 2 && ctx.step === 1) {
        return [{ id: 'mem-after-main', role: 'user', content: 'anchor-main-only' }]
      }
      if (emitMainAnchor === 'branch-only' && ctx.turn === 1 && ctx.step === 1) {
        return [{ id: 'mem-branch-only', role: 'user', content: 'anchor-branch-only' }]
      }
      return []
    },
  })

  const pipeline = new NativeCompilerPipeline({
    registry,
    prefixStabilize: () => true,
    buildTier1: () => ({ version: 'v1', text: 'TIER1-FROZEN', entries: [] }),
  })

  const session = { id: 's1', cwd: 'C:\\ws' }
  const ac = new AbortController()
  const baseInput = {
    session,
    agent: {},
    system: 'sys',
    freshToolNames: new Set<string>(),
    isToolPermitted: () => true,
    resolveSchemas: () => [],
    signal: ac.signal,
  }

  // Turn 1 on main (seq 1..2), anchored at seq 2
  pipeline.beginTurn('s1', 'main')
  pipeline.recordReasoning('s1', 'reason-before-fork', 'b-pre', 'main')
  const rMain1 = await pipeline.compileStep({
    ...baseInput,
    branch: 'main',
    turn: 1,
    step: 1,
    user: { id: 'u1', role: 'user', content: 'hello' },
    entries: [
      { seq: 1, message: { id: 'u1', role: 'user', content: 'hello' } },
      { seq: 2, batchId: 'b-pre', effectId: 'e1', message: { id: 'a1', role: 'assistant', content: 'ok', toolCalls: [{ callId: 'c1', name: 'read', arguments: {} }] } },
    ],
  })
  pipeline.recordReasoning('s1', 'final-reason-before', undefined, 'main')
  pipeline.endTurn('s1', 3, 'main')
  assert.ok(rMain1.messages.some(m => m.id === 'tier1-v1'))
  assert.ok(rMain1.messages.some(m => m.id === 'mem-before-fork'))

  // Turn 2 on main (seq 4..5) after fork point seq=3
  emitMainAnchor = 'after-main'
  pipeline.beginTurn('s1', 'main')
  pipeline.recordReasoning('s1', 'reason-after-main', 'b-main-2', 'main')
  await pipeline.compileStep({
    ...baseInput,
    branch: 'main',
    turn: 2,
    step: 1,
    user: { id: 'u2', role: 'user', content: 'main continues' },
    entries: [
      { seq: 1, message: { id: 'u1', role: 'user', content: 'hello' } },
      { seq: 2, batchId: 'b-pre', effectId: 'e1', message: { id: 'a1', role: 'assistant', content: 'ok', toolCalls: [{ callId: 'c1', name: 'read', arguments: {} }] } },
      { seq: 3, message: { id: 'a2', role: 'assistant', content: 'ans1' } },
      { seq: 4, message: { id: 'u2', role: 'user', content: 'main continues' } },
    ],
  })
  pipeline.recordReasoning('s1', 'final-reason-main-2', undefined, 'main')
  pipeline.endTurn('s1', 5, 'main')

  // Seed branch-a from main at parentSeq=3 (only ancestor batch b-pre)
  pipeline.seedBranch('s1', 'branch-a', 'main', 3, new Set(['b-pre']))
  emitMainAnchor = 'branch-only'
  pipeline.beginTurn('s1', 'branch-a')
  const rBranch = await pipeline.compileStep({
    ...baseInput,
    branch: 'branch-a',
    turn: 1,
    step: 1,
    user: { id: 'u-b', role: 'user', content: 'forked question' },
    entries: [
      { seq: 1, message: { id: 'u1', role: 'user', content: 'hello' } },
      { seq: 2, batchId: 'b-pre', effectId: 'e1', message: { id: 'a1', role: 'assistant', content: 'ok', toolCalls: [{ callId: 'c1', name: 'read', arguments: {} }] } },
      { seq: 3, message: { id: 'a2', role: 'assistant', content: 'ans1' } },
      { seq: 10, message: { id: 'u-b', role: 'user', content: 'forked question' } },
    ],
  })
  pipeline.endTurn('s1', 11, 'branch-a')

  const branchIds = rBranch.messages.map(m => m.id)
  assert.ok(branchIds.includes('tier1-v1'), 'inherited tier1 anchor at seq<=parentSeq must be preserved')
  assert.ok(branchIds.includes('mem-before-fork'), 'inherited persistent anchor at seq<=parentSeq must be preserved')
  assert.ok(!branchIds.includes('mem-after-main'), 'main anchor after parentSeq must NOT leak into branch-a')
  assert.ok(branchIds.includes('mem-branch-only'), 'branch-a own anchor must appear')

  const bPreMsg = rBranch.messages.find(m => m.id === 'a1')
  assert.equal(bPreMsg?.reasoningContent, 'reason-before-fork')
  const a2Msg = rBranch.messages.find(m => m.id === 'a2')
  assert.equal(a2Msg?.reasoningContent, 'final-reason-before')

  // Subsequent main compile must NOT see branch-only anchor
  emitMainAnchor = 'none'
  pipeline.beginTurn('s1', 'main')
  const rMain3 = await pipeline.compileStep({
    ...baseInput,
    branch: 'main',
    turn: 3,
    step: 1,
    user: { id: 'u3', role: 'user', content: 'main again' },
    entries: [
      { seq: 1, message: { id: 'u1', role: 'user', content: 'hello' } },
      { seq: 2, batchId: 'b-pre', effectId: 'e1', message: { id: 'a1', role: 'assistant', content: 'ok', toolCalls: [{ callId: 'c1', name: 'read', arguments: {} }] } },
      { seq: 3, message: { id: 'a2', role: 'assistant', content: 'ans1' } },
      { seq: 4, message: { id: 'u2', role: 'user', content: 'main continues' } },
      { seq: 5, message: { id: 'a3', role: 'assistant', content: 'ans2' } },
      { seq: 6, message: { id: 'u3', role: 'user', content: 'main again' } },
    ],
  })
  const mainIds = rMain3.messages.map(m => m.id)
  assert.ok(mainIds.includes('mem-after-main'), 'main must retain its own anchor')
  assert.ok(!mainIds.includes('mem-branch-only'), 'branch-a anchor must NOT leak into main')
  assert.equal(rMain3.messages.find(m => m.id === 'a3')?.reasoningContent, 'final-reason-main-2')
  assert.equal(pipeline.tier1VersionFor('s1', 'main'), 'v1')
  assert.equal(pipeline.tier1VersionFor('s1', 'branch-a'), 'v1')

  // clearSession wipes ALL branches for that session
  pipeline.clearSession('s1')
  assert.equal(pipeline.tier1VersionFor('s1', 'main'), undefined)
  assert.equal(pipeline.tier1VersionFor('s1', 'branch-a'), undefined)
})
