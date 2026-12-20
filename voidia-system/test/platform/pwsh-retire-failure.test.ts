/** R2 · a failed retire must not poison every following run on the same shell handle. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { shell } from '../../src/execution/shell/pwsh7/index.ts'
import type { Launch, ManagedProcess, Policy } from '../../src/platform/contracts.ts'

test('R2-T1 retire 清理失败只影响该次；下一次 run 必须新建 lease，不得重复 await 已拒绝 promise', async () => {
  let launches = 0
  const launch: Launch = () => {
    const id = ++launches
    let written = false
    const proc: ManagedProcess = {
      pid: 10_000 + id,
      members: () => [],
      write: () => { written = true },
      read: () => Buffer.alloc(0),
      exitCode: () => written ? 0 : undefined,
      stop: async () => { if (id === 1) throw Error('cleanup unknown: delete profile VOIDIA.Trial.test') },
    }
    return proc
  }
  const host = shell(launch)
  const policy = { workspace: 'C:/tmp/ws', backend: 'local', mode: 'workspace-write', sessionId: 's', identity: 'owner' } as Policy
  await assert.rejects(() => host.run(policy, 'first'), /cleanup unknown/)
  const second = await host.run(policy, 'second')
  assert.ok(['complete', 'incomplete'].includes(second.state), '不能因上一次的 rejected retiring 而抛错')
  assert.equal(launches, 2, '第一次清理失败后必须允许新 lease')
  assert.equal(second.pid, 10_002)
  await host.stop()
})

test('R2-T2 进程树回收不明时阻止复用同一 shell handle，不得新建 lease', async () => {
  let launches = 0
  const launch: Launch = () => {
    const id = ++launches
    let written = false
    const proc: ManagedProcess = {
      pid: 20_000 + id,
      members: () => [],
      write: () => { written = true },
      read: () => Buffer.alloc(0),
      exitCode: () => written ? 0 : undefined,
      stop: async () => { throw Error('tree exit unknown') },
    }
    return proc
  }
  const host = shell(launch)
  const policy = { workspace: 'C:/tmp/ws', backend: 'local', mode: 'workspace-write', sessionId: 's', identity: 'owner' } as Policy
  await assert.rejects(() => host.run(policy, 'first'), /tree exit unknown/)
  await assert.rejects(() => host.run(policy, 'second'), /refusing reuse/)
  assert.equal(launches, 1, '进程树未确认回收前不得重建 lease')
  await host.stop()
})

test('R2-T3 首次错误必须保留，同时保留 retire 的失败信息', async () => {
  let launches = 0
  const launch: Launch = () => {
    const id = ++launches
    let written = false
    const proc: ManagedProcess = {
      pid: 30_000 + id,
      members: () => [],
      write: () => { if (id === 1) throw Error('write boom'); written = true },
      read: () => Buffer.alloc(0),
      exitCode: () => written ? 0 : undefined,
      stop: async () => { if (id === 1) throw Error('cleanup unknown: revoke ACE test') },
    }
    return proc
  }
  const host = shell(launch)
  const policy = { workspace: 'C:/tmp/ws', backend: 'local', mode: 'workspace-write', sessionId: 's', identity: 'owner' } as Policy
  await assert.rejects(() => host.run(policy, 'first'), (err: unknown) => {
    const message = err instanceof Error ? err.message : String(err)
    assert.match(message, /^write boom; retire failed: cleanup unknown/)
    return true
  })
  // The cleanup-only failure still allows a fresh lease once the tree was confirmed empty.
  const second = await host.run(policy, 'second')
  assert.ok(second.state === 'complete' || second.state === 'incomplete')
  await host.stop()
})
