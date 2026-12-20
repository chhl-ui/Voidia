import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cap } from '../../src/authority/index.ts'
import { createExplorationBlackboard } from '../../src/exploration/blackboard.ts'
import { ExplorationStore } from '../../src/exploration/store.ts'
import { KbStore } from '../../src/kb/index.ts'
import { setup, start, input, script, usage, finish } from './fixture.ts'

test('G07 background cannot inherit global or parent grants, nest, bypass revocation or read after release', t => {
  const tmp = setup()
  const h = start(tmp.dir)
  t.after(() => tmp.cleanup(h))
  const facade = h.jobs
  const id = facade.create(h.sessionId, 'private')
  assert.throws(() => facade.create(id, 'private'), /primary/)
  assert.deepEqual(facade.tools(id), ['kb_read', 'board_read', 'mcp_read'])
  assert.ok(!facade.tools(id).includes('append_marker'))
  let reads = 0
  const mcp = { kind: 'mcp' as const, read: () => { reads++; return 'MCP evidence' } }
  for (const sessionId of [undefined, h.sessionId]) {
    h.authority.issueGrant({ subject: 'model', capability: cap.tool('mcp_read'), sessionId, expiresAt: null })
  }
  assert.throws(() => facade.read(id, mcp), /permission/)
  assert.equal(reads, 0)
  assert.ok(h.authority.isSubagentSession(id))
  const grant = h.authority.issueGrant({ subject: 'model', capability: cap.tool('mcp_read'), sessionId: id, expiresAt: null })
  assert.equal(facade.read(id, mcp), 'MCP evidence')
  h.authority.revokeGrant(grant, 'owner')
  assert.throws(() => facade.read(id, mcp), /permission/)
  assert.equal(reads, 1)
  assert.ok(h.authority.isSessionTainted(id))
  facade.release(id)
  assert.throws(() => facade.read(id, mcp), /inactive/)
  assert.ok(!h.authority.isSubagentSession(id))
  assert.deepEqual(facade.diagnostics(), [])
})

test('G07 external KB to blackboard to parent is monotone across restart, content stays transient', t => {
  const tmp = setup()
  const store = ExplorationStore.open(':memory:')
  const kb = KbStore.open(':memory:')
  let h = start(tmp.dir)
  t.after(() => tmp.cleanup(h, kb, store))
  const id = h.jobs.create(h.sessionId, 'private')
  const reader = h.jobs.create(h.sessionId, 'benchmark')
  const taskId = h.ledger.taskForSession(h.sessionId)!.id
  store.upsertRun({ taskId, runId: 'run', parentSessionId: h.sessionId, goal: 'g', phase: 'scout', spentUsd: 0,
    budget: { maxBranches: 2, maxConcurrent: 2, maxRoundsPerBranch: 1, maxTotalCostUsd: 1, maxWallMs: 5000 },
    createdAtMs: 1, updatedAtMs: 1 })
  const board = createExplorationBlackboard({ store, authority: h.authority })
  const { doc } = kb.ingest({ uri: 'urn:trial', sourceTrust: 'external', content: 'external private evidence' })
  const chunkId = kb.chunksForDoc(doc.docId)[0].chunkId
  h.authority.issueGrant({ subject: 'model', capability: cap.tool('kb_read'), sessionId: id, expiresAt: null })
  h.authority.issueGrant({ subject: 'model', capability: cap.tool('board_read'), sessionId: reader, expiresAt: null })
  const content = h.jobs.read(id, { kind: 'kb', kb, chunkId })
  assert.match(content, /private evidence/)
  const entry = board.post({ runId: 'run', branchId: 's', sessionId: id, kind: 'dead_end', title: 'negative', content })
  assert.equal(entry.sourceTrust, 'external')
  assert.match(h.jobs.read(reader, { kind: 'board', board, runId: 'run', store }), /private evidence/)
  assert.ok(h.authority.isSessionTainted(reader))
  assert.ok(h.authority.isSessionTainted(h.sessionId))
  assert.deepEqual(h.jobs.diagnostics(), [])
  h.close()
  h = start(tmp.dir)
  assert.ok(h.authority.isSessionTainted(h.sessionId))
  assert.ok(h.authority.isSessionTainted(reader))
  assert.doesNotMatch(JSON.stringify(h.journal.events()), /private evidence/)
  assert.equal(board.count('run'), 1)
})

test('G07 repeated identical reads stop before invocation and restricted work never routes to cloud', t => {
  const tmp = setup()
  const h = start(tmp.dir)
  t.after(() => tmp.cleanup(h))
  const id = h.jobs.create(h.sessionId, 'private')
  h.authority.issueGrant({ subject: 'model', capability: cap.tool('mcp_read'), sessionId: id, expiresAt: null })
  let n = 0
  const mock = { kind: 'mcp' as const, read: () => { n++; return 'negative' } }
  assert.throws(() => h.jobs.read(id, { ...mock, remote: true }), /egress/)
  assert.throws(() => { for (let i = 0; i < 10; i++) h.jobs.read(id, mock) }, /loop/)
  assert.ok(n > 0 && n <= 5)
})

test('G07 session erasure releases parked child identities and revokes their live scope', async t => {
  const tmp = setup()
  const h = start(tmp.dir, script([{ kind: 'text', text: 'ok' }, usage, finish]))
  t.after(() => tmp.cleanup(h))
  const child = h.jobs.create(h.sessionId, 'private')
  await h.actor.submit(input)
  h.erase(h.previewErasure())
  assert.ok(!h.authority.hasSessionScope(child))
  assert.throws(() => h.jobs.create(h.sessionId, 'private'), /inactive/)
})
