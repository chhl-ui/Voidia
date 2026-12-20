import { test } from 'node:test'
import assert from 'node:assert/strict'
import { linkSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { cap } from '../../src/authority/index.ts'
import { setup, start } from '../engine/fixture.ts'
import { offlineResource } from '../../src/execution/mcp.ts'

test('G09 bounded single-file read, ripgrep, version fence and path checks', async t => {
  const tmp = setup(), h = start(tmp.dir)
  t.after(async () => { await h.dispose(); tmp.cleanup() })
  const file = join(tmp.dir, 'workspace', 'notes.txt')
  writeFileSync(file, '书目\n博士\n')
  const api = h.execution
  assert.throws(() => api.replace('notes.txt', 'x'), /read/)
  assert.match(api.read('notes.txt'), /博士/)
  assert.equal((await api.search('notes.txt', '博士')).trim(), '2:博士')
  writeFileSync(file, 'revision')
  assert.throws(() => api.replace('notes.txt', 'x'), /conflict/)
  api.read('notes.txt')
  api.replace('notes.txt', 'updated')
  assert.equal(readFileSync(file, 'utf8'), 'updated')
  assert.throws(() => api.replace('notes.txt', 'x'), /read/)
  symlinkSync(join(tmp.dir, 'data'), file + '.link', 'junction')
  linkSync(file, file + '.hard')
  for (const leaf of ['notes.txt.link', 'notes.txt.hard', 'notes.txt', '../data/core.sqlite', 'notes.txt:blob', '.git', 'CON']) {
    assert.throws(() => api.read(leaf))
    await assert.rejects(api.search(leaf, 'x'))
  }
  assert.equal(h.ledger.steps(h.ledger.taskForSession(h.sessionId)!.id).filter(s => s.name === 'replace').length, 1)
})
test('G09 no shell without K2a and K1 run, revoked permission, stopped step remains unresolved', async t => {
  const tmp = setup(), h = start(tmp.dir)
  t.after(async () => { await h.dispose(); tmp.cleanup() })
  const api = h.execution
  const task = h.ledger.taskForSession(h.sessionId)!
  await assert.rejects(api.command("'no'"), /permission/)
  const grant = h.authority.issueGrant({ subject: 'model', capability: cap.execShell(), sessionId: h.sessionId, expiresAt: null })
  const gate = t.mock.method(h.ledger, 'beginStep', () => ({ kind: 'unknown' }))
  await assert.rejects(api.command("'no'"), /unknown/)
  assert.deepEqual(api.members(), [])
  gate.mock.restore()
  assert.equal((await api.command("'ok'")).stdout.trim(), 'ok')
  h.authority.revokeGrant(grant, 'owner')
  await assert.rejects(api.command("'no'"), /permission/)
  h.authority.issueGrant({ subject: 'model', capability: cap.execShell(), sessionId: h.sessionId, expiresAt: null })
  const work = api.command('Start-Sleep 20')
  await delay(200)
  assert.ok(api.members().length)
  await api.stop()
  assert.equal((await work).state, 'stopped')
  assert.equal(h.ledger.get(task.id).phase, 'stopped-by-owner')
  assert.deepEqual(api.members(), [])
  await h.dispose()
  const again = start(tmp.dir)
  try {
    assert.equal(again.ledger.steps(task.id).at(-1)?.status, 'unknown')
    assert.notEqual(again.ledger.taskForSession(h.sessionId)?.id, task.id)
    await assert.rejects(again.execution.command("'no'"), /unknown/)
  } finally { await again.dispose() }
})
test('G09 official MCP in-memory resource, catalog pin, cancellation and external taint', async t => {
  const tmp = setup(), h = start(tmp.dir)
  t.after(async () => { await h.dispose(); tmp.cleanup() })
  const api = h.execution
  const client = await offlineResource('evidence', 'external result')
  t.after(() => client.close())
  await assert.rejects(api.resource(client, client.digest), /permission/)
  h.authority.issueGrant({ subject: 'model', capability: cap.tool('mcp_read'), sessionId: h.sessionId, expiresAt: null })
  await assert.rejects(api.resource(client, 'other'), /catalog/)
  await assert.rejects(api.resource(client, client.digest, AbortSignal.abort()))
  assert.equal(await api.resource(client, client.digest), 'external result')
  assert.equal(h.authority.isSessionTainted(h.sessionId), true)
  await assert.rejects(offlineResource('voidia_task_bind', 'bad'), /name/)
})
