import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { NativeCompilerPipeline } from '../../src/runtime/context/native-compiler-pipeline.ts'
import { NativeProviderRegistry } from '../../src/runtime/context/declarative-providers.ts'
import type { Tier1Snapshot } from '../../src/runtime/context/tier1-snapshot.ts'
import { startRuntime } from '../../src/runtime/start.ts'
import { scriptedLlmPlugin } from '../support/scripted-llm.ts'
import { PATCHES } from '../support/composition.ts'
import { makeTmp } from '../support/tmp.ts'
import type { NativeLlmRequest } from '../../src/runtime/native/actor-session.ts'
import { SessionJournal } from '../../src/runtime/native/journal.ts'
import type { RuntimeContext as Context } from '../../src/runtime/boot/host-seam.ts'

test('NativeCompilerPipeline.seedTier1 reuses snapshot, fires onTier1Activated, anchors at saved seq, and falls back when compacted', async () => {
  const registry = new NativeProviderRegistry()
  let buildCalls = 0
  const activated: Array<{ sid: string; version: string }> = []
  const snap: Tier1Snapshot = {
    version: 'deadbeef01020304',
    text: '[长期稳定上下文·Tier1]\n- 初始规则',
    entries: [{ id: 'fact-1', version: 'deadbeef01020304', tokens: 12 }],
    includedIds: { factIds: ['fact-1'], worldStateIds: [], policyRuleIds: [], obsIds: [] },
    localOnlyIds: ['fact-1'],
  }

  const pipeline = new NativeCompilerPipeline({
    registry,
    prefixStabilize: () => true,
    buildTier1: () => {
      buildCalls += 1
      return { version: 'ffffffffffffffff', text: 'SHOULD-NOT-BE-USED', entries: [] }
    },
    onTier1Activated: (sid, s) => {
      activated.push({ sid, version: s.version })
    },
  })

  const ac = new AbortController()
  const base = {
    session: { id: 's-restore', cwd: 'C:\\ws' },
    agent: {},
    system: 'sys',
    freshToolNames: new Set<string>(),
    isToolPermitted: () => true,
    resolveSchemas: () => [],
    signal: ac.signal,
  }

  // Case 1: anchorSeq 2 is still in history → placed immediately after seq 2, not duplicated at tail.
  pipeline.seedTier1('s-restore', snap, 'main', 2)
  assert.deepEqual(activated, [{ sid: 's-restore', version: 'deadbeef01020304' }])
  const r1 = await pipeline.compileStep({
    ...base,
    branch: 'main',
    turn: 2,
    step: 0,
    user: { id: 'u2', role: 'user', content: 'second turn' },
    entries: [
      { seq: 2, message: { id: 'u1', role: 'user', content: 'first turn' } },
      { seq: 5, message: { id: 'a1', role: 'assistant', content: 'first reply' } },
      { seq: 8, message: { id: 'u2', role: 'user', content: 'second turn' } },
    ],
  })
  assert.equal(buildCalls, 0, 'seedTier1 must skip buildTier1')
  assert.deepEqual(
    r1.messages.map((m) => m.id),
    ['u1', 'tier1-deadbeef01020304', 'a1', 'u2'],
    'tier1 message must be restored at original anchorSeq position',
  )

  // Calling compileStep again must not duplicate tier1 message.
  const r2 = await pipeline.compileStep({
    ...base,
    branch: 'main',
    turn: 2,
    step: 1,
    user: { id: 'u2', role: 'user', content: 'second turn' },
    entries: [
      { seq: 2, message: { id: 'u1', role: 'user', content: 'first turn' } },
      { seq: 5, message: { id: 'a1', role: 'assistant', content: 'first reply' } },
      { seq: 8, message: { id: 'u2', role: 'user', content: 'second turn' } },
    ],
  })
  assert.equal(r2.messages.filter((m) => m.id === 'tier1-deadbeef01020304').length, 1)

  // Case 2: anchorSeq missing from entries (compacted) → falls back to current lastSeq.
  pipeline.clearSession('s-restore')
  pipeline.seedTier1('s-restore', snap, 'main', 2)
  const rCompacted = await pipeline.compileStep({
    ...base,
    branch: 'main',
    turn: 3,
    step: 0,
    user: { id: 'u3', role: 'user', content: 'after compaction' },
    entries: [
      { seq: 20, message: { id: 'sum', role: 'user', content: 'summary' } },
      { seq: 25, message: { id: 'u3', role: 'user', content: 'after compaction' } },
    ],
  })
  assert.deepEqual(
    rCompacted.messages.map((m) => m.id),
    ['sum', 'u3', 'tier1-deadbeef01020304'],
    'when original anchorSeq was compacted away, tier1 must fall back to lastSeq',
  )
  assert.equal(buildCalls, 0)

  // Case 3: stabilize disabled → still emits tier1 message without relying on persistentAnchors.
  const unstabilized = new NativeCompilerPipeline({
    registry,
    prefixStabilize: () => false,
    buildTier1: () => {
      buildCalls += 1
      return null
    },
  })
  unstabilized.seedTier1('s-off', snap, 'main', 2)
  const rOff = await unstabilized.compileStep({
    ...base,
    session: { id: 's-off', cwd: 'C:\\ws' },
    branch: 'main',
    turn: 2,
    step: 0,
    user: { id: 'u2', role: 'user', content: 'second turn' },
    entries: [
      { seq: 2, message: { id: 'u1', role: 'user', content: 'first turn' } },
      { seq: 8, message: { id: 'u2', role: 'user', content: 'second turn' } },
    ],
  })
  assert.equal(rOff.messages.filter((m) => m.id === 'tier1-deadbeef01020304').length, 1)
  assert.equal(buildCalls, 0)
})

test('NativeCompilerPipeline.seedBranch inherits anchorSeq from a seeded parent branch before parent compiles', async () => {
  const registry = new NativeProviderRegistry()
  const snap: Tier1Snapshot = {
    version: '1122334455667788',
    text: 'TIER1-PARENT-SEEDED',
    entries: [],
  }
  const pipeline = new NativeCompilerPipeline({
    registry,
    prefixStabilize: () => true,
  })
  pipeline.seedTier1('s-branch', snap, 'main', 2)
  pipeline.seedBranch('s-branch', 'fork-a', 'main', 5)
  const ac = new AbortController()
  const r = await pipeline.compileStep({
    session: { id: 's-branch', cwd: 'C:\\ws' },
    branch: 'fork-a',
    agent: {},
    turn: 1,
    step: 0,
    user: { id: 'u-f', role: 'user', content: 'branch msg' },
    entries: [
      { seq: 2, message: { id: 'u1', role: 'user', content: 'root msg' } },
      { seq: 5, message: { id: 'a1', role: 'assistant', content: 'root ans' } },
      { seq: 9, message: { id: 'u-f', role: 'user', content: 'branch msg' } },
    ],
    system: 'sys',
    freshToolNames: new Set<string>(),
    isToolPermitted: () => true,
    resolveSchemas: () => [],
    signal: ac.signal,
  })
  assert.deepEqual(r.messages.map((m) => m.id), ['u1', 'tier1-1122334455667788', 'a1', 'u-f'])
  assert.equal(pipeline.tier1VersionFor('s-branch', 'fork-a'), '1122334455667788')
})

test('resuming a native session across runtime restart preserves frozen Tier 1 snapshot, prefix position, local-only lock, and avoids tier1-drift', async () => {
  const tmp = makeTmp('voidia-tier1-persist-')
  const dataRoot = join(tmp.dir, 'data')
  const ws = join(tmp.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })

  const sid = 'voidia-serve-tier1-persist-test'
  const run1Requests: NativeLlmRequest[] = []
  const run2Requests: NativeLlmRequest[] = []
  let firstVersion: string | undefined
  let firstTier1Text: string | undefined

  const msgIdsOf = (req: NativeLlmRequest): string[] =>
    req.messages.map((m) => String((m as { id?: unknown }).id ?? ''))
  const textOf = (m: unknown): string => {
    const content = (m as { content?: unknown } | undefined)?.content
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    return content.map((b) => String((b as { text?: unknown }).text ?? '')).join(' ')
  }

  const registerLocalRoute = (ctx: unknown): void => {
    const fn = (ctx as { registerNativeRouteProvider: (s: Record<string, unknown>) => void }).registerNativeRouteProvider
    fn({
      provider: 'strata-local-test',
      providerName: 'Strata Local Test',
      baseURL: 'http://127.0.0.1:8080/v1',
      defaultContextWindow: 128_000,
      defaultModelId: 'strata-model',
      resolveKey: () => 'strata-local',
      missingMsg: 'missing',
    })
  }

  // Run 1: seed initial pinned local-only fact, run turn 1, persist tier1Snapshot to session journal.
  const app1 = await startRuntime({
    dataRoot,
    workspace: ws,
    mode: 'normal',
    patches: PATCHES,
  })
  try {
    registerLocalRoute(app1.ctx)
    scriptedLlmPlugin([{ text: '第一轮答复' }], 'r1', (req) => run1Requests.push(req)).apply(app1.ctx as Context)
    assert.ok(app1.memory !== undefined)
    const fid1 = app1.memory.assertFact({
      actor: 'owner',
      subject: '博士',
      predicate: '约束',
      object: 'INITIAL_TIER1_MARKER',
      sensitivity: 'local-only',
      provenance: 'stated',
      confirmationBasis: 'owner-stated',
    })
    app1.memory.pinFact({ actor: 'owner', factId: fid1 })

    app1.authority.registerPrimarySession(sid)
    const agents1 = app1.ctx.get('agents') as {
      create(opts: { sessionId: string; meta: { cwd: string }; agentOptions: { provider: string; model: string } }): Promise<{
        agent: { followup(msg: unknown): void; whenIdle(): Promise<void> }
        dispose(): Promise<void>
      }>
    }
    const { agent: agent1 } = await agents1.create({
      sessionId: sid,
      meta: { cwd: ws },
      agentOptions: { provider: 'strata-local-test', model: 'strata-model' },
    })
    agent1.followup({ id: 'req-1', role: 'user', content: '你好' })
    await agent1.whenIdle()

    assert.equal(run1Requests.length, 1)
    assert.equal(app1.authority.isSessionLocalOnly(sid), true, 'run 1 must lock session for local-only Tier 1 fact')
    const tier1Msg1 = run1Requests[0]!.messages.find((m) => String((m as { id?: unknown }).id ?? '').startsWith('tier1-'))
    assert.ok(tier1Msg1 !== undefined, 'run 1 must inject tier1-* message')
    firstVersion = String((tier1Msg1 as { id: string }).id).slice('tier1-'.length)
    firstTier1Text = textOf(tier1Msg1)
    assert.ok(firstTier1Text.includes('INITIAL_TIER1_MARKER'))

    // Mutate memory after turn 1 (simulating post-turn extraction between restart and resume).
    const fid2 = app1.memory.assertFact({
      actor: 'owner',
      subject: '博士',
      predicate: '新增约束',
      object: 'MUTATED_AFTER_TURN1_MARKER',
      provenance: 'stated',
      confirmationBasis: 'owner-stated',
    })
    app1.memory.pinFact({ actor: 'owner', factId: fid2 })
  } finally {
    await app1.dispose()
  }

  // Verify snapshot was durably written into session journal.
  const journalFile = join(dataRoot, 'native-sessions', `${sid}.sqlite`)
  const j = new SessionJournal(journalFile, false)
  try {
    const saved = j.events().findLast((e) => e.kind === 'tier1Snapshot' && e.branch === 'main')
    assert.ok(saved !== undefined && saved.kind === 'tier1Snapshot', 'tier1Snapshot event must be persisted in journal')
    assert.equal(saved.version, firstVersion)
    assert.ok(saved.localOnlyIds && saved.localOnlyIds.length > 0)
  } finally {
    j.close()
  }

  // Run 2: fresh runtime process resumes the same session id after memory changed.
  const app2 = await startRuntime({
    dataRoot,
    workspace: ws,
    mode: 'normal',
    patches: PATCHES,
  })
  try {
    registerLocalRoute(app2.ctx)
    scriptedLlmPlugin([{ text: '第二轮答复' }], 'r2', (req) => run2Requests.push(req)).apply(app2.ctx as Context)
    assert.equal(app2.authority.hasSessionScope(sid), true, 'persisted primary session scope survives restart')
    assert.equal(app2.authority.isSessionLocalOnly(sid), false, 'in-memory local-only lock starts empty after restart')
    const agents2 = app2.ctx.get('agents') as {
      resume(opts: { resumeSessionId: string; meta: { cwd: string }; agentOptions: { provider: string; model: string } }): Promise<{
        agent: { followup(msg: unknown): void; whenIdle(): Promise<void> }
        dispose(): Promise<void>
      }>
    }
    const { agent: agent2 } = await agents2.resume({
      resumeSessionId: sid,
      meta: { cwd: ws },
      agentOptions: { provider: 'strata-local-test', model: 'strata-model' },
    })
    agent2.followup({ id: 'req-2', role: 'user', content: '继续' })
    await agent2.whenIdle()

    assert.equal(run2Requests.length, 1)
    assert.equal(
      app2.authority.isSessionLocalOnly(sid),
      true,
      'run 2 must re-lock session local-only from persisted Tier 1 snapshot',
    )
    const llm2 = app2.ctx.get('llm') as {
      stream(req: Record<string, unknown>): AsyncIterable<unknown>
    }
    await assert.rejects(async () => {
      for await (const _chunk of llm2.stream({
        sessionId: sid,
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        messages: [{ role: 'user', content: 'should be blocked' }],
      })) {
        // must never yield
      }
    }, /local-only/i, 'resumed local-only session must still block cloud LLM egress')
    const req2 = run2Requests[0]!
    const tier1Ids2 = msgIdsOf(req2).filter((id) => id.startsWith('tier1-'))
    assert.deepEqual(tier1Ids2, [`tier1-${firstVersion}`], 'run 2 must reuse exact frozen Tier 1 version')
    const tier1Idx = msgIdsOf(req2).indexOf(`tier1-${firstVersion}`)
    const firstAssistantIdx = req2.messages.findIndex((m) => (m as { role?: string }).role === 'assistant')
    assert.ok(tier1Idx >= 0 && firstAssistantIdx > tier1Idx, 'tier1 must remain anchored before turn 1 assistant reply')
    const tier1Msg2 = req2.messages[tier1Idx]
    assert.equal(textOf(tier1Msg2), firstTier1Text)
    assert.ok(!textOf(tier1Msg2).includes('MUTATED_AFTER_TURN1_MARKER'), 'new fact must not leak into frozen Tier 1')

    const report = app2.closureSentinel.evaluate()
    assert.equal(report.metrics.tier1Drifts, 0, 'closureSentinel must report zero tier1-drift after resume')
    assert.equal(report.alerts.find((a) => a.metric === 'tier1-drift'), undefined)
  } finally {
    await app2.dispose()
    tmp.cleanup()
  }
})

test('NativeCompilerPipeline.seedTier1 fails closed when onTier1Activated throws without poisoning branch state', async () => {
  const registry = new NativeProviderRegistry()
  let shouldThrow = true
  const activated: string[] = []
  const snapMain: Tier1Snapshot = {
    version: 'aaaa1111bbbb2222',
    text: 'MAIN-TIER1',
    entries: [],
    localOnlyIds: ['fact-sec'],
  }
  const snapParent: Tier1Snapshot = {
    version: 'cccc3333dddd4444',
    text: 'PARENT-TIER1',
    entries: [],
  }
  const pipeline = new NativeCompilerPipeline({
    registry,
    prefixStabilize: () => true,
    onTier1Activated: (_sid, snap) => {
      if (shouldThrow) throw new Error('lock-failed')
      activated.push(snap.version)
    },
  })

  // 1) Throwing onTier1Activated must propagate and leave frozenTier1 unset.
  assert.throws(
    () => pipeline.seedTier1('s-fail', snapMain, 'fork-x', 2),
    /lock-failed/,
  )
  assert.equal(pipeline.tier1VersionFor('s-fail', 'fork-x'), undefined)
  assert.equal(pipeline.tier1SnapshotFor('s-fail', 'fork-x'), undefined)

  // 2) Because #sessions must not have been poisoned, seedBranch('s-fail', 'fork-x', 'main', ...) still works.
  shouldThrow = false
  pipeline.seedTier1('s-fail', snapParent, 'main', 2)
  pipeline.seedBranch('s-fail', 'fork-x', 'main', 5)
  assert.equal(pipeline.tier1VersionFor('s-fail', 'fork-x'), 'cccc3333dddd4444')
  assert.deepEqual(activated, ['cccc3333dddd4444'])
})

test('NativeCompilerPipeline.seedBranch with skipTier1 preserves non-Tier1 anchors and allows restoring branch own saved Tier 1', async () => {
  const registry = new NativeProviderRegistry()
  registry.register({
    id: 'mem-probe',
    channel: 'persistent',
    read: async (ctx) => (ctx.turn === 1 && ctx.step === 0
      ? [{ id: 'mem-root', role: 'user', content: 'root-mem' }]
      : []),
  })
  const activated: string[] = []
  const pipeline = new NativeCompilerPipeline({
    registry,
    prefixStabilize: () => true,
    buildTier1: () => ({ version: '1111000011110000', text: 'PARENT-TIER1', entries: [] }),
    onTier1Activated: (_sid, snap) => { activated.push(snap.version) },
  })
  const ac = new AbortController()
  const base = {
    session: { id: 's-skip', cwd: 'C:\\ws' },
    agent: {},
    system: 'sys',
    freshToolNames: new Set<string>(),
    isToolPermitted: () => true,
    resolveSchemas: () => [],
    signal: ac.signal,
  }

  // Parent compiles turn 1 with PARENT-TIER1 and mem-root anchored at seq 2.
  pipeline.recordReasoning('s-skip', 'parent-reason', undefined, 'main')
  await pipeline.compileStep({
    ...base,
    branch: 'main',
    turn: 1,
    step: 0,
    user: { id: 'u1', role: 'user', content: 'root' },
    entries: [{ seq: 2, message: { id: 'u1', role: 'user', content: 'root' } }],
  })
  pipeline.endTurn('s-skip', 5, 'main')

  // Fork branch restores its own saved snapshot (V2, anchorSeq 9) while inheriting mem-root & reasoning.
  const branchSnap: Tier1Snapshot = {
    version: '2222000022220000',
    text: 'BRANCH-OWN-TIER1',
    entries: [],
  }
  pipeline.seedBranch('s-skip', 'fork-own', 'main', 5, undefined, { skipTier1: true })
  pipeline.seedTier1('s-skip', branchSnap, 'fork-own', 9)
  assert.deepEqual(activated, ['2222000022220000'])
  assert.equal(pipeline.tier1VersionFor('s-skip', 'fork-own'), '2222000022220000')

  const r = await pipeline.compileStep({
    ...base,
    branch: 'fork-own',
    turn: 2,
    step: 0,
    user: { id: 'u-f', role: 'user', content: 'forked' },
    entries: [
      { seq: 2, message: { id: 'u1', role: 'user', content: 'root' } },
      { seq: 5, message: { id: 'a1', role: 'assistant', content: 'root reply' } },
      { seq: 9, message: { id: 'u-f', role: 'user', content: 'forked' } },
    ],
  })
  const ids = r.messages.map((m) => m.id)
  assert.ok(ids.includes('mem-root'), 'non-Tier1 ancestor anchor must be inherited')
  assert.ok(!ids.includes('tier1-1111000011110000'), 'parent Tier 1 must NOT leak when skipTier1=true')
  assert.ok(ids.includes('tier1-2222000022220000'), 'branch own saved Tier 1 must be restored')
  assert.equal(r.messages.find((m) => m.id === 'a1')?.reasoningContent, 'parent-reason')
})

test('resuming a forked branch across restart preserves branch own tier1Snapshot over parent and locks local-only', async () => {
  const tmp = makeTmp('voidia-tier1-fork-persist-')
  const dataRoot = join(tmp.dir, 'data')
  const ws = join(tmp.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })

  const sid = 'voidia-serve-tier1-fork-test'
  const parentVersion = 'aaaa000011112222'
  const forkVersion = 'bbbb000033334444'
  const run2Requests: NativeLlmRequest[] = []

  // Seed a session journal directly with:
  // - main branch turn 1 completed at seq 3, tier1Snapshot V1
  // - fork-a forked from main at parent=3 with its OWN tier1Snapshot V2 (local-only)
  const journalDir = join(dataRoot, 'native-sessions')
  mkdirSync(journalDir, { recursive: true })
  const j = new SessionJournal(join(journalDir, `${sid}.sqlite`), true)
  try {
    let head = j.head()
    head = j.commit(head, [
      { kind: 'accepted', turnId: 't1', requestId: 'r1', text: 'hello main', branch: 'main' },
      { kind: 'claimedInput', turnId: 't1' },
      { kind: 'settling', turnId: 't1', text: 'reply main', claim: false, revision: 0 },
      { kind: 'completed', turnId: 't1' },
      {
        kind: 'tier1Snapshot',
        turnId: '',
        branch: 'main',
        version: parentVersion,
        text: '[长期稳定上下文·Tier1]\n- PARENT_MARKER',
        entries: [{ id: 'fact-parent', version: parentVersion, tokens: 8 }],
        anchorSeq: 2,
      },
      { kind: 'fork', turnId: '', branch: 'fork-a', source: 'main', parent: 4 },
      { kind: 'accepted', turnId: 't2', requestId: 'r2', text: 'hello fork', branch: 'fork-a' },
      { kind: 'claimedInput', turnId: 't2' },
      { kind: 'settling', turnId: 't2', text: 'reply fork', claim: false, revision: 0 },
      { kind: 'completed', turnId: 't2' },
      {
        kind: 'tier1Snapshot',
        turnId: '',
        branch: 'fork-a',
        version: forkVersion,
        text: '[长期稳定上下文·Tier1]\n- FORK_OWN_MARKER',
        entries: [{ id: 'fact-fork', version: forkVersion, tokens: 8 }],
        anchorSeq: 8,
        includedIds: { factIds: ['fact-fork'], worldStateIds: [], policyRuleIds: [], obsIds: [] },
        localOnlyIds: ['fact-fork'],
      },
    ])
    assert.ok(head > 0)
  } finally {
    j.close()
  }

  const app = await startRuntime({
    dataRoot,
    workspace: ws,
    mode: 'normal',
    patches: PATCHES,
  })
  try {
    const fn = (app.ctx as unknown as { registerNativeRouteProvider: (s: Record<string, unknown>) => void }).registerNativeRouteProvider
    fn({
      provider: 'strata-local-test',
      providerName: 'Strata Local Test',
      baseURL: 'http://127.0.0.1:8080/v1',
      defaultContextWindow: 128_000,
      defaultModelId: 'strata-model',
      resolveKey: () => 'strata-local',
      missingMsg: 'missing',
    })
    scriptedLlmPlugin([{ text: 'branch resumed' }], 'r-fork', (req) => run2Requests.push(req)).apply(app.ctx as Context)
    app.authority.registerPrimarySession(sid)

    const agents = app.ctx.get('agents') as {
      resume(opts: { resumeSessionId: string; meta: { cwd: string }; agentOptions: { provider: string; model: string } }): Promise<{
        agent: {
          followup(msg: unknown): void
          whenIdle(): Promise<void>
        }
        dispose(): Promise<void>
      }>
    }
    const { agent } = await agents.resume({
      resumeSessionId: sid,
      meta: { cwd: ws },
      agentOptions: { provider: 'strata-local-test', model: 'strata-model' },
    })
    agent.followup({ id: 'r3', role: 'user', branch: 'fork-a', content: 'continue fork' })
    await agent.whenIdle()

    assert.equal(run2Requests.length, 1)
    const msgIds = run2Requests[0]!.messages.map((m) => String((m as { id?: unknown }).id ?? ''))
    const tier1Ids = msgIds.filter((id) => id.startsWith('tier1-'))
    assert.deepEqual(tier1Ids, [`tier1-${forkVersion}`], 'resumed fork branch must preserve its own tier1Snapshot, not parent V1')
    const tier1Idx = msgIds.indexOf(`tier1-${forkVersion}`)
    const forkReplyIdx = run2Requests[0]!.messages.findIndex((m) => {
      const c = (m as { content?: unknown }).content
      const txt = typeof c === 'string' ? c : (Array.isArray(c) ? c.map((b) => String((b as { text?: unknown }).text ?? '')).join('') : '')
      return txt.includes('reply fork')
    })
    assert.ok(tier1Idx >= 0 && forkReplyIdx > tier1Idx, 'fork tier1 must stay anchored at seq 8 before fork reply')
    assert.equal(app.authority.isSessionLocalOnly(sid), true, 'fork branch local-only lock must be restored')
  } finally {
    await app.dispose()
    tmp.cleanup()
  }
})

test('resuming a local-only session locks egress BEFORE compaction fires on the first turn after restart', async () => {
  const tmp = makeTmp('voidia-tier1-compact-lock-')
  const dataRoot = join(tmp.dir, 'data')
  const ws = join(tmp.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })

  const sid = 'voidia-serve-tier1-compact-lock'
  const frozenVer = 'dead0000beef1111'
  const journalDir = join(dataRoot, 'native-sessions')
  mkdirSync(journalDir, { recursive: true })
  const j = new SessionJournal(join(journalDir, `${sid}.sqlite`), true)
  try {
    const bigText = 'A'.repeat(20_000)
    let head = j.head()
    head = j.commit(head, [
      { kind: 'accepted', turnId: 't1', requestId: 'r1', text: bigText, branch: 'main' },
      { kind: 'claimedInput', turnId: 't1' },
      { kind: 'settling', turnId: 't1', text: 'first reply', claim: false, revision: 0 },
      { kind: 'completed', turnId: 't1' },
      {
        kind: 'tier1Snapshot',
        turnId: '',
        branch: 'main',
        version: frozenVer,
        text: '[长期稳定上下文·Tier1]\n- SECRET_LOCAL_ONLY_FACT',
        entries: [{ id: 'fact-secret', version: frozenVer, tokens: 8 }],
        anchorSeq: 2,
        includedIds: { factIds: ['fact-secret'], worldStateIds: [], policyRuleIds: [], obsIds: [] },
        localOnlyIds: ['fact-secret'],
      },
    ])
    assert.ok(head > 0)
  } finally {
    j.close()
  }

  const configPath = join(tmp.dir, 'prts.config.json')
  writeFileSync(configPath, JSON.stringify({
    model: { contextWindow: 4_000 },
    compaction: {
      enabled: true,
      thresholdRatio: 0.5,
      maxOutputTokens: 256,
      headroomTokens: 128,
      keepRecentTokens: 0,
    },
  }), 'utf8')

  const app = await startRuntime({
    dataRoot,
    workspace: ws,
    mode: 'normal',
    prtsConfigPath: configPath,
    patches: PATCHES,
  })
  try {
    const seenPurposes: string[] = []
    const blockedErrors: string[] = []
    const detachStream = (app.ctx as unknown as {
      on(name: string, fn: (req: NativeLlmRequest, next: () => unknown) => unknown): () => void
    }).on('llm/stream', (req, next) => {
      const purpose = req.purpose ?? 'chat'
      try {
        return next()
      } catch (err) {
        blockedErrors.push(`${purpose}:${err instanceof Error ? err.message : String(err)}`)
        throw err
      }
    })
    const llm = app.ctx.get('llm') as {
      setTestResponder?: (fn: (req: NativeLlmRequest) => AsyncIterable<unknown>) => void
    }
    const fn = (app.ctx as unknown as { registerNativeRouteProvider: (s: Record<string, unknown>) => void }).registerNativeRouteProvider
    fn({
      provider: 'cloud-compact-test',
      providerName: 'Cloud Compact Test',
      baseURL: 'https://example-cloud.invalid/v1',
      defaultContextWindow: 4_000,
      defaultModelId: 'cloud-model',
      resolveKey: () => 'fake-key',
      missingMsg: 'missing',
    })
    llm.setTestResponder?.(async function* (req) {
      seenPurposes.push(req.purpose ?? 'chat')
      yield { type: 'text-delta', text: 'should never reach cloud responder' }
      yield { type: 'finish', reason: 'stop' }
    })
    app.authority.registerPrimarySession(sid)

    const agents = app.ctx.get('agents') as {
      resume(opts: { resumeSessionId: string; meta: { cwd: string }; agentOptions: { provider: string; model: string } }): Promise<{
        agent: { followup(msg: unknown): void; whenIdle(): Promise<void> }
        dispose(): Promise<void>
      }>
    }
    const { agent } = await agents.resume({
      resumeSessionId: sid,
      meta: { cwd: ws },
      agentOptions: { provider: 'cloud-compact-test', model: 'cloud-model' },
    })
    // Confirm in-memory lock starts false right after restart before turn runs.
    assert.equal(app.authority.isSessionLocalOnly(sid), false)
    agent.followup({ id: 'r2', role: 'user', content: 'trigger compaction on first turn' })
    await agent.whenIdle()
    detachStream()

    assert.equal(app.authority.isSessionLocalOnly(sid), true, 'session must be re-locked before compaction')
    assert.ok(
      blockedErrors.some((e) => e.startsWith('compaction:') && /local-only/i.test(e)),
      `expected compaction call to actually fire and be blocked by local-only gate, got: ${JSON.stringify(blockedErrors)}`,
    )
    assert.deepEqual(seenPurposes, [], 'neither compaction nor chat may reach cloud endpoint')
  } finally {
    await app.dispose()
    tmp.cleanup()
  }
})
