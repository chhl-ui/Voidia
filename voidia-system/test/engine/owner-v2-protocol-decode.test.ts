import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeOwnerV2Request } from '../../src/runtime/native/owner-v2-protocol.ts'
import { MAX_CANVAS_BODY_BYTES, MAX_CANVAS_LABEL_CHARS, MAX_CANVAS_PATCH_OPS, MAX_CANVAS_TITLE_CHARS } from '../../src/canvas/index.ts'

test('decodeOwnerV2Request rejects non-objects, missing headers, and unknown types', () => {
  for (const bad of [null, undefined, 'x', 123, []]) {
    const r = decodeOwnerV2Request(bad)
    assert.equal(r.ok, false)
    assert.equal(r.code, 'bad-request')
  }
  assert.equal(decodeOwnerV2Request({ type: 'snapshot' }).ok, false)
  assert.equal(decodeOwnerV2Request({ rpcId: '   ', type: 'snapshot' }).ok, false)
  assert.equal(decodeOwnerV2Request({ rpcId: 'r1' }).ok, false)
  const unk = decodeOwnerV2Request({ rpcId: 'r1', type: 'nope.rpc' })
  assert.equal(unk.ok, false)
  assert.equal(unk.code, 'bad-request')
  assert.match(unk.message, /unknown request type/)
})

test('decodeOwnerV2Request recursively rejects forbidden identity keys', () => {
  for (const key of ['actor', 'actorKind', 'actor_kind', 'impersonate']) {
    const top = decodeOwnerV2Request({ rpcId: 'r1', type: 'snapshot', [key]: 'owner' })
    assert.equal(top.ok, false)
    assert.equal(top.code, 'forbidden-field')

    const deep = decodeOwnerV2Request({
      rpcId: 'r1',
      type: 'domain.mutate',
      op: 'test',
      args: { a: [{ b: { c: { [key]: 'system' } } }] },
    })
    assert.equal(deep.ok, false)
    assert.equal(deep.code, 'forbidden-field')
  }
})

test('decodeOwnerV2Request covers all 26 RPC types (minimal, maximal, trimming, bounds)', () => {
  const ok = (payload: Record<string, unknown>) => {
    const res = decodeOwnerV2Request(payload)
    assert.equal(res.ok, true, res.ok ? '' : `${payload.type}: ${res.message}`)
    return res.request
  }
  const fail = (payload: Record<string, unknown>, code = 'bad-request') => {
    const res = decodeOwnerV2Request(payload)
    assert.equal(res.ok, false, `expected failure for ${String(payload.type)}`)
    assert.equal(res.code, code)
  }

  // 1. hello
  assert.deepEqual(ok({ rpcId: 'r1', type: 'hello', major: 2, minor: 0 }), {
    type: 'hello', rpcId: 'r1', major: 2, minor: 0,
  })
  assert.deepEqual(ok({ rpcId: 'r1', type: 'hello', major: 2, minor: 2, capabilities: ['replay'] }), {
    type: 'hello', rpcId: 'r1', major: 2, minor: 2, capabilities: ['replay'],
  })
  fail({ rpcId: 'r1', type: 'hello', major: 0, minor: 0 })
  fail({ rpcId: 'r1', type: 'hello', major: 2, minor: -1 })
  fail({ rpcId: 'r1', type: 'hello', major: 2, minor: 0, capabilities: [''] })

  // 2. subscribe
  assert.deepEqual(ok({ rpcId: 'r1', type: 'subscribe', afterSeq: 0, expectedEpoch: 1 }), {
    type: 'subscribe', rpcId: 'r1', afterSeq: 0, expectedEpoch: 1,
  })
  assert.deepEqual(ok({ rpcId: 'r1', type: 'subscribe', afterSeq: 5, expectedEpoch: 2, pageSize: 1000 }), {
    type: 'subscribe', rpcId: 'r1', afterSeq: 5, expectedEpoch: 2, pageSize: 1000,
  })
  fail({ rpcId: 'r1', type: 'subscribe', afterSeq: -1, expectedEpoch: 1 })
  fail({ rpcId: 'r1', type: 'subscribe', afterSeq: 0, expectedEpoch: 0 })
  fail({ rpcId: 'r1', type: 'subscribe', afterSeq: 0, expectedEpoch: 1, pageSize: 1001 })

  // 3. snapshot
  assert.deepEqual(ok({ rpcId: 'r1', type: 'snapshot' }), { type: 'snapshot', rpcId: 'r1' })

  // 4. turn.submit
  assert.deepEqual(ok({ rpcId: 'r1', type: 'turn.submit', sessionId: 's1', requestId: 'q1', expectedEpoch: 1, text: 'hi' }), {
    type: 'turn.submit', rpcId: 'r1', sessionId: 's1', requestId: 'q1', expectedEpoch: 1, text: 'hi',
  })
  const submitMax = ok({
    rpcId: 'r1', type: 'turn.submit', sessionId: 's1', requestId: 'q1', expectedEpoch: 1, text: 'hi',
    branch: 'br1', attachments: [{ kind: 'file', path: 'a.txt' }],
  })
  assert.equal(submitMax.type, 'turn.submit')
  assert.equal(submitMax.attachments?.length, 1)
  fail({ rpcId: 'r1', type: 'turn.submit', sessionId: 's1', requestId: 'q1', expectedEpoch: 1, text: 'hi', branch: '' })
  fail({ rpcId: 'r1', type: 'turn.submit', sessionId: 's1', requestId: 'q1', expectedEpoch: 1, text: 'hi', attachments: 'bad' })
  fail({ rpcId: 'r1', type: 'turn.submit', sessionId: 's1', requestId: 'q1', expectedEpoch: 1, text: 'hi', attachments: Array(17).fill({ kind: 'file', path: 'a' }) })
  fail({ rpcId: 'r1', type: 'turn.submit', sessionId: 's1', requestId: 'q1', expectedEpoch: 1, text: 'hi', attachments: [{ kind: 'file', path: '' }] })

  // 5. turn.steer
  assert.deepEqual(ok({
    rpcId: 'r1', type: 'turn.steer', sessionId: 's1', requestId: 'q1', expectedEpoch: 1, expectedTurnId: 't1', text: 'fix',
  }), {
    type: 'turn.steer', rpcId: 'r1', sessionId: 's1', requestId: 'q1', expectedEpoch: 1, expectedTurnId: 't1', text: 'fix',
  })
  fail({ rpcId: 'r1', type: 'turn.steer', sessionId: 's1', requestId: 'q1', expectedEpoch: 1, expectedTurnId: '', text: 'fix' })

  // 6. approval.answer
  assert.deepEqual(ok({
    rpcId: 'r1', type: 'approval.answer', sessionId: 's1', requestId: 'q1', expectedEpoch: 1,
    approvalId: 'a1', turnId: 't1', effectId: 'e1', argsDigest: 'd1', allow: true,
  }), {
    type: 'approval.answer', rpcId: 'r1', sessionId: 's1', requestId: 'q1', expectedEpoch: 1,
    approvalId: 'a1', turnId: 't1', effectId: 'e1', argsDigest: 'd1', allow: true,
  })
  fail({
    rpcId: 'r1', type: 'approval.answer', sessionId: 's1', requestId: 'q1', expectedEpoch: 1,
    approvalId: 'a1', turnId: 't1', effectId: 'e1', argsDigest: 'd1', allow: 'yes',
  })

  // 7. task.verify
  assert.deepEqual(ok({
    rpcId: 'r1', type: 'task.verify', sessionId: 's1', requestId: 'q1', expectedEpoch: 1, taskId: 'tk1', note: 'ok',
  }), {
    type: 'task.verify', rpcId: 'r1', sessionId: 's1', requestId: 'q1', expectedEpoch: 1, taskId: 'tk1', note: 'ok',
  })
  fail({
    rpcId: 'r1', type: 'task.verify', sessionId: 's1', requestId: 'q1', expectedEpoch: 1, taskId: 'tk1', note: 123,
  })

  // 8. domain.query & 9. domain.mutate
  assert.deepEqual(ok({ rpcId: 'r1', type: 'domain.query', what: 'tasks', args: { a: 1 } }), {
    type: 'domain.query', rpcId: 'r1', what: 'tasks', args: { a: 1 },
  })
  fail({ rpcId: 'r1', type: 'domain.query', what: 'tasks', args: [] })
  assert.deepEqual(ok({ rpcId: 'r1', type: 'domain.mutate', op: 'note', args: { a: 1 } }), {
    type: 'domain.mutate', rpcId: 'r1', op: 'note', args: { a: 1 },
  })
  fail({ rpcId: 'r1', type: 'domain.mutate', op: 'note', args: null })

  // 10. session.switch & 11. session.new
  assert.deepEqual(ok({ rpcId: 'r1', type: 'session.switch', expectedEpoch: 1, sessionId: 's2' }), {
    type: 'session.switch', rpcId: 'r1', expectedEpoch: 1, sessionId: 's2',
  })
  assert.deepEqual(ok({ rpcId: 'r1', type: 'session.new', expectedEpoch: 1 }), {
    type: 'session.new', rpcId: 'r1', expectedEpoch: 1,
  })
  fail({ rpcId: 'r1', type: 'session.new', expectedEpoch: 0 })

  // 12. session.fork
  assert.deepEqual(ok({
    rpcId: 'r1', type: 'session.fork', sessionId: 's1', requestId: 'f1', expectedEpoch: 1,
    sourceBranch: ' main ', atSeq: 3, newBranchId: 'br-1', mode: 'workspace-write',
    anchorNodeId: ' n1 ', quoteText: 'q', initialPrompt: 'go',
  }), {
    type: 'session.fork', rpcId: 'r1', sessionId: 's1', requestId: 'f1', expectedEpoch: 1,
    sourceBranch: 'main', atSeq: 3, newBranchId: 'br-1', mode: 'workspace-write',
    anchorNodeId: 'n1', quoteText: 'q', initialPrompt: 'go',
  })
  fail({ rpcId: 'r1', type: 'session.fork', sessionId: 's1', requestId: 'f1', expectedEpoch: 1, sourceBranch: 'main', atSeq: 3, newBranchId: 'main' })
  fail({ rpcId: 'r1', type: 'session.fork', sessionId: 's1', requestId: 'f1', expectedEpoch: 1, sourceBranch: 'main', atSeq: 3, newBranchId: 'bad branch!' })
  fail({ rpcId: 'r1', type: 'session.fork', sessionId: 's1', requestId: 'f1', expectedEpoch: 1, sourceBranch: 'main', atSeq: 3, mode: 'other' })

  // 13. session.graph
  assert.deepEqual(ok({ rpcId: 'r1', type: 'session.graph', sessionId: 's1', branchFilter: ' br ' }), {
    type: 'session.graph', rpcId: 'r1', sessionId: 's1', branchFilter: 'br',
  })
  fail({ rpcId: 'r1', type: 'session.graph', sessionId: 's1', branchFilter: '' })

  // 14. session.bodies
  assert.deepEqual(ok({
    rpcId: 'r1', type: 'session.bodies', sessionId: 's1', selectors: [{ branchId: ' main ', seq: 1 }], cursor: 0, limit: 20,
  }), {
    type: 'session.bodies', rpcId: 'r1', sessionId: 's1', selectors: [{ branchId: 'main', seq: 1 }], cursor: 0, limit: 20,
  })
  fail({ rpcId: 'r1', type: 'session.bodies', sessionId: 's1', selectors: [] })
  fail({ rpcId: 'r1', type: 'session.bodies', sessionId: 's1', selectors: Array(41).fill({ branchId: 'main', seq: 1 }) })
  fail({ rpcId: 'r1', type: 'session.bodies', sessionId: 's1', selectors: [{ branchId: 'main', seq: 1 }], limit: 21 })

  // 15. branch.synthesize
  assert.deepEqual(ok({
    rpcId: 'r1', type: 'branch.synthesize', sessionId: 's1', requestId: 'sy1', expectedEpoch: 1,
    sourceBranch: ' br ', targetBranch: ' main ', sourceSeqs: [1, 2], summary: ' ok ', evidenceRefs: [' e1 '],
  }), {
    type: 'branch.synthesize', rpcId: 'r1', sessionId: 's1', requestId: 'sy1', expectedEpoch: 1,
    sourceBranch: 'br', targetBranch: 'main', sourceSeqs: [1, 2], summary: 'ok', evidenceRefs: ['e1'],
  })
  fail({
    rpcId: 'r1', type: 'branch.synthesize', sessionId: 's1', requestId: 'sy1', expectedEpoch: 1,
    sourceBranch: 'main', targetBranch: 'main', sourceSeqs: [1], summary: 'ok',
  })
  fail({
    rpcId: 'r1', type: 'branch.synthesize', sessionId: 's1', requestId: 'sy1', expectedEpoch: 1,
    sourceBranch: 'br', targetBranch: 'main', sourceSeqs: [1], summary: 'x'.repeat(501),
  })
  fail({
    rpcId: 'r1', type: 'branch.synthesize', sessionId: 's1', requestId: 'sy1', expectedEpoch: 1,
    sourceBranch: 'br', targetBranch: 'main', sourceSeqs: [1], summary: 'ok', evidenceRefs: ['x'.repeat(513)],
  })

  // 16. canvas.layout.get
  assert.deepEqual(ok({ rpcId: 'r1', type: 'canvas.layout.get', workspaceKey: ' ws ', sessionId: ' s1 ' }), {
    type: 'canvas.layout.get', rpcId: 'r1', workspaceKey: 'ws', sessionId: 's1',
  })
  fail({ rpcId: 'r1', type: 'canvas.layout.get', workspaceKey: 'w'.repeat(257) })

  // 17. canvas.layout.patch (all 6 ops)
  const patchReq = ok({
    rpcId: 'r1',
    type: 'canvas.layout.patch',
    workspaceKey: ' ws ',
    expectedUpdatedAtMs: 0,
    ops: [
      {
        op: 'node.upsert',
        node: {
          nodeId: ' n1 ', nodeKind: 'note', sessionId: 's1', branchId: null,
          x: 1, y: 2, w: 3, h: 4, locked: true, collapsed: false, color: 2,
          title: 't', bodyJson: '{}', sensitivity: 'local-only',
        },
      },
      { op: 'node.delete', nodeId: ' n2 ' },
      {
        op: 'wire.upsert',
        wire: {
          wireId: ' w1 ', fromNodeId: ' n1 ', toNodeId: ' n2 ',
          wireKind: 'context-ref', enabled: true, label: 'lbl', sensitivity: 'normal',
        },
      },
      { op: 'wire.delete', wireId: ' w2 ' },
      { op: 'view.set', view: { cameraX: 0, cameraY: -1, zoom: 1.5, focusedBranchKey: null } },
      {
        op: 'branchMeta.upsert',
        meta: {
          sessionId: ' s1 ', branchId: ' br ', anchorNodeId: ' a1 ', forkMode: 'workspace-write',
          baseSnapshotId: ' ', baseWorkspaceFingerprint: 'fp', worktreePath: null,
        },
      },
    ],
  })
  assert.equal(patchReq.type, 'canvas.layout.patch')
  assert.equal(patchReq.ops.length, 6)
  assert.deepEqual(patchReq.ops[5], {
    op: 'branchMeta.upsert',
    meta: {
      sessionId: 's1', branchId: 'br', anchorNodeId: 'a1', forkMode: 'workspace-write',
      baseSnapshotId: null, baseWorkspaceFingerprint: 'fp', worktreePath: null,
    },
  })
  fail({ rpcId: 'r1', type: 'canvas.layout.patch', workspaceKey: 'ws', ops: [] })
  fail({ rpcId: 'r1', type: 'canvas.layout.patch', workspaceKey: 'ws', ops: Array(MAX_CANVAS_PATCH_OPS + 1).fill({ op: 'node.delete', nodeId: 'n' }) })
  fail({ rpcId: 'r1', type: 'canvas.layout.patch', workspaceKey: 'ws', ops: [{ op: 'node.upsert', node: { nodeId: 'n', nodeKind: 'turn', bodyJson: '{}' } }] })
  fail({ rpcId: 'r1', type: 'canvas.layout.patch', workspaceKey: 'ws', ops: [{ op: 'node.upsert', node: { nodeId: 'n', nodeKind: 'note', bodyJson: 'x'.repeat(MAX_CANVAS_BODY_BYTES + 1) } }] })
  fail({ rpcId: 'r1', type: 'canvas.layout.patch', workspaceKey: 'ws', ops: [{ op: 'node.upsert', node: { nodeId: 'n', nodeKind: 'note', title: 'x'.repeat(MAX_CANVAS_TITLE_CHARS + 1) } }] })
  fail({ rpcId: 'r1', type: 'canvas.layout.patch', workspaceKey: 'ws', ops: [{ op: 'wire.upsert', wire: { wireId: 'w', fromNodeId: 'a', toNodeId: ' a ', wireKind: 'context-ref' } }] })
  fail({ rpcId: 'r1', type: 'canvas.layout.patch', workspaceKey: 'ws', ops: [{ op: 'wire.upsert', wire: { wireId: 'w', fromNodeId: 'a', toNodeId: 'b', wireKind: 'context-ref', label: 'x'.repeat(MAX_CANVAS_LABEL_CHARS + 1) } }] })
  fail({ rpcId: 'r1', type: 'canvas.layout.patch', workspaceKey: 'ws', ops: [{ op: 'view.set', view: { cameraX: 0, cameraY: 0, zoom: 0 } }] })
  fail({ rpcId: 'r1', type: 'canvas.layout.patch', workspaceKey: 'ws', ops: [{ op: 'unknown.op' }] })

  // 18. canvas.layout.reset
  assert.deepEqual(ok({ rpcId: 'r1', type: 'canvas.layout.reset', workspaceKey: ' ws ', scope: 'positions' }), {
    type: 'canvas.layout.reset', rpcId: 'r1', workspaceKey: 'ws', scope: 'positions',
  })
  fail({ rpcId: 'r1', type: 'canvas.layout.reset', workspaceKey: 'ws', scope: 'bad' })

  // 19. branch.drift.resolve
  assert.deepEqual(ok({
    rpcId: 'r1', type: 'branch.drift.resolve', branchId: ' br ', action: 'spawn-worktree',
    sessionId: ' s1 ', createWorktree: true, reason: 'r',
  }), {
    type: 'branch.drift.resolve', rpcId: 'r1', branchId: 'br', action: 'spawn-worktree',
    sessionId: 's1', createWorktree: true, reason: 'r',
  })
  fail({ rpcId: 'r1', type: 'branch.drift.resolve', branchId: 'br', action: 'invalid' })
  fail({ rpcId: 'r1', type: 'branch.drift.resolve', branchId: 'br', action: 'adopt-current', reason: 'x'.repeat(513) })

  // 20. branch.worktree.cleanup
  assert.deepEqual(ok({ rpcId: 'r1', type: 'branch.worktree.cleanup', branchId: ' br ', sessionId: ' s1 ' }), {
    type: 'branch.worktree.cleanup', rpcId: 'r1', branchId: 'br', sessionId: 's1',
  })
  fail({ rpcId: 'r1', type: 'branch.worktree.cleanup', branchId: 'b'.repeat(129) })

  // 21. lineage.impact
  assert.deepEqual(ok({ rpcId: 'r1', type: 'lineage.impact', taskId: ' t1 ', workspaceKey: ' ws ', currentParams: {} }), {
    type: 'lineage.impact', rpcId: 'r1', taskId: 't1', workspaceKey: 'ws', currentParams: {},
  })
  fail({ rpcId: 'r1', type: 'lineage.impact', currentParams: [] })

  // 22. lineage.recompute
  assert.deepEqual(ok({
    rpcId: 'r1', type: 'lineage.recompute', target: ' a.txt ', command: ' echo ok ',
    taskId: ' t1 ', keepIsolated: false, timeoutMs: 600_000,
  }), {
    type: 'lineage.recompute', rpcId: 'r1', target: 'a.txt', command: 'echo ok',
    taskId: 't1', keepIsolated: false, timeoutMs: 600_000,
  })
  fail({ rpcId: 'r1', type: 'lineage.recompute', target: 'a', command: 'c', timeoutMs: 600_001 })

  // 23. draft.propose (expectedEpoch accepts 0 per nonNegInt contract!)
  assert.deepEqual(ok({
    rpcId: 'r1', type: 'draft.propose', sessionId: ' s1 ', requestId: ' d1 ', expectedEpoch: 0,
    goal: ' plan ', contextHint: 'hint', workspaceKey: ' ws ', sourceBranch: ' main ', atSeq: 2,
  }), {
    type: 'draft.propose', rpcId: 'r1', sessionId: 's1', requestId: 'd1', expectedEpoch: 0,
    goal: 'plan', contextHint: 'hint', workspaceKey: 'ws', sourceBranch: 'main', atSeq: 2,
  })
  fail({ rpcId: 'r1', type: 'draft.propose', sessionId: 's1', requestId: 'd1', expectedEpoch: -1, goal: 'plan' })
  fail({ rpcId: 'r1', type: 'draft.propose', sessionId: 's1', requestId: 'd1', expectedEpoch: 1, goal: 'x'.repeat(4001) })

  // 24. draft.confirm (expectedEpoch accepts 0 per nonNegInt contract!)
  assert.deepEqual(ok({
    rpcId: 'r1', type: 'draft.confirm', sessionId: ' s1 ', requestId: ' c1 ', expectedEpoch: 0,
    nodeId: ' n1 ', workspaceKey: ' ws ', forkMode: 'readonly-think', promptOverride: ' go ',
  }), {
    type: 'draft.confirm', rpcId: 'r1', sessionId: 's1', requestId: 'c1', expectedEpoch: 0,
    nodeId: 'n1', workspaceKey: 'ws', forkMode: 'readonly-think', promptOverride: 'go',
  })
  fail({ rpcId: 'r1', type: 'draft.confirm', sessionId: 's1', requestId: 'c1', expectedEpoch: -1, nodeId: 'n1' })
  fail({ rpcId: 'r1', type: 'draft.confirm', sessionId: 's1', requestId: 'c1', expectedEpoch: 1, nodeId: 'n1', promptOverride: '   ' })

  // 25. draft.dismiss
  assert.deepEqual(ok({ rpcId: 'r1', type: 'draft.dismiss', nodeId: ' n1 ', workspaceKey: ' ws ', reason: 'no' }), {
    type: 'draft.dismiss', rpcId: 'r1', nodeId: 'n1', workspaceKey: 'ws', reason: 'no',
  })
  fail({ rpcId: 'r1', type: 'draft.dismiss', nodeId: 'n1', reason: 'x'.repeat(513) })

  // 26. stop
  assert.deepEqual(ok({ rpcId: 'r1', type: 'stop', level: 'S2', sessionId: 's1', turnId: 't1' }), {
    type: 'stop', rpcId: 'r1', level: 'S2', sessionId: 's1', turnId: 't1',
  })
  fail({ rpcId: 'r1', type: 'stop', level: 'S9' })
})

test('Phase 1 approval.answer：4 选 1 决策、旧 allow 兼容与冲突 fail-closed', () => {
  const base = {
    rpcId: 'r1', type: 'approval.answer', sessionId: 's1', requestId: 'q1', expectedEpoch: 1,
    approvalId: 'a1', turnId: 't1', effectId: 'e1', argsDigest: 'd1',
  }
  // decision 带 allow 省略：派生 allow
  const session = decodeOwnerV2Request({ ...base, decision: 'allow-session' })
  assert.equal(session.ok, true)
  if (session.ok) {
    const req = session.request as unknown as Record<string, unknown>
    assert.equal(req.decision, 'allow-session')
    assert.equal(req.allow, true)
  }
  // decision + 一致 allow + 可选字段
  const grant = decodeOwnerV2Request({
    ...base, decision: 'allow-grant', allow: true, ttlMs: 60000, feedback: 'ok', narrowedScope: 'net:example.com',
  })
  assert.equal(grant.ok, true)
  if (grant.ok) {
    const req = grant.request as unknown as Record<string, unknown>
    assert.equal(req.decision, 'allow-grant')
    assert.equal(req.ttlMs, 60000)
    assert.equal(req.feedback, 'ok')
    assert.equal(req.narrowedScope, 'net:example.com')
  }
  // 仅旧 allow:boolean 兼容
  const legacyAllow = decodeOwnerV2Request({ ...base, allow: false })
  assert.equal(legacyAllow.ok, true)
  if (legacyAllow.ok) {
    const req = legacyAllow.request as unknown as Record<string, unknown>
    assert.equal(req.allow, false)
    assert.equal(req.decision, undefined)
  }
  // 冲突一律 bad-request
  for (const payload of [
    { ...base, decision: 'deny', allow: true },
    { ...base, decision: 'allow-once', allow: false },
    { ...base, decision: 'allow-session', allow: false },
    { ...base, decision: 'bogus' },
    { ...base, decision: 'allow-once', ttlMs: -1 },
    { ...base, decision: 'allow-once', ttlMs: 0 },
    { ...base, decision: 'allow-once', feedback: 123 },
    { ...base, decision: 'allow-once', narrowedScope: '   ' },
    { ...base },
  ]) {
    const res = decodeOwnerV2Request(payload)
    assert.equal(res.ok, false, `应拒绝：${JSON.stringify(payload)}`)
    assert.equal(res.code, 'bad-request')
  }
})
