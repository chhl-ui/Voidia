/** R2 · AppContainer end-of-life must remove only the package SID this run added. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { shell } from '../../src/execution/shell/pwsh7/index.ts'
import { openProcess } from '../../src/platform/win32/index.ts'
import type { Policy } from '../../src/platform/contracts.ts'
import { readAcl } from '../../src/sandbox/workspace-acl.ts'
import { platformTmp } from './fixture.ts'

test('R2-ACE AppContainer 退出后，本次新增的 package SID 的 ACE 被撤销', { timeout: 180000 }, async (t) => {
  const tmp = platformTmp('appcontainer')
  const workspace = join(tmp.dir, 'workspace')
  mkdirSync(workspace)
  const host = shell(openProcess)
  t.after(async () => { try { await host.stop() } catch { /* tested below */ } finally { tmp.cleanup() } })
  const policy: Policy = { workspace, backend: 'appcontainer', mode: 'workspace-write', sessionId: 'ace-rollback', identity: 'trial' }
  const result = await host.run(policy, "'ace-ok'", 30_000)
  assert.equal(result.state, 'complete', JSON.stringify(result).slice(0, 300))
  await host.stop()
  const snap = await readAcl(workspace)
  const leftover = snap.rules.filter((r) => r.sid.startsWith('S-1-15-2-') && !r.inherited)
  assert.deepEqual(leftover.map((r) => r.sid), [], '停止后不能留下本次 AppContainer profile 的显式 ACE')
})

test('R2-CROSS AppContainer stop 后同一个 workspace 可切 local 使用', { timeout: 180000 }, async (t) => {
  // Use the normal (user temp) fixture here: the root-level temp root deliberately
  // used by AppContainer has no explicit WRITE_DAC for a filtered local token,
  // which would test a different system limitation rather than cross-backend ACL.
  const tmp = platformTmp('local')
  const workspace = join(tmp.dir, 'workspace')
  mkdirSync(workspace)
  const a = shell(openProcess)
  t.after(async () => { try { await a.stop() } catch { /* ignore */ } tmp.cleanup() })
  const pa: Policy = { workspace, backend: 'appcontainer', mode: 'workspace-write', sessionId: 'cross-a', identity: 'trial' }
  assert.equal((await a.run(pa, "'appc'", 30_000)).state, 'complete')
  await a.stop()
  const afterAppc = await readAcl(workspace)
  assert.deepEqual(afterAppc.rules.filter((r) => r.sid.startsWith('S-1-15-2-') && !r.inherited), [], '切换前 AppContainer ACE 必须已清零')
  const b = shell(openProcess)
  try {
    const pl: Policy = { workspace, backend: 'local', mode: 'workspace-write', sessionId: 'cross-b', identity: 'trial' }
    const r = await b.run(pl, "'local'", 30_000)
    assert.equal(r.state, 'complete', JSON.stringify(r).slice(0, 300))
    assert.equal(r.stdout.trim(), 'local')
  } finally { await b.stop() }
})

test('R2-CONCURRENT 两个 AppContainer 并存时，停一个不得撤走另一个的授权', { timeout: 180000 }, async (t) => {
  const tmp = platformTmp('appcontainer')
  const workspace = join(tmp.dir, 'workspace')
  mkdirSync(workspace)
  const a = shell(openProcess), b = shell(openProcess)
  t.after(async () => { try { await a.stop() } catch { /* ignore */ } try { await b.stop() } catch { /* ignore */ } tmp.cleanup() })
  const pa: Policy = { workspace, backend: 'appcontainer', mode: 'workspace-write', sessionId: 'conc-a', identity: 'trial' }
  const pb: Policy = { workspace, backend: 'appcontainer', mode: 'workspace-write', sessionId: 'conc-b', identity: 'trial' }
  assert.equal((await a.run(pa, "'a'", 30_000)).state, 'complete')
  assert.equal((await b.run(pb, "'b'", 30_000)).state, 'complete')
  const both = (await readAcl(workspace)).rules.filter((r) => r.sid.startsWith('S-1-15-2-') && !r.inherited).map((r) => r.sid)
  assert.equal(both.length, 2, `两个并发 profile 应各有一条显式 ACE，实得 ${both.join(', ')}`)
  await a.stop()
  const afterA = (await readAcl(workspace)).rules.filter((r) => r.sid.startsWith('S-1-15-2-') && !r.inherited).map((r) => r.sid)
  assert.equal(afterA.length, 1, `A 停止后只能剩 B 的授权，实得 ${afterA.join(', ')}`)
  await b.stop()
  const afterB = (await readAcl(workspace)).rules.filter((r) => r.sid.startsWith('S-1-15-2-') && !r.inherited)
  assert.deepEqual(afterB, [], 'B 停止后不得留下显式 package ACE')
})
