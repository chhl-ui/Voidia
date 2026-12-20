import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync, readFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { platformTmp } from './fixture.ts'
import { shell } from '../../src/execution/shell/pwsh7/index.ts'
import { openProcess, handleCount } from '../../src/platform/win32/index.ts'
import type { Policy } from '../../src/platform/contracts.ts'

function fixture(t: TestContext, backend: Policy['backend'] = 'local') {
  const tmp = platformTmp(backend)
  const workspace = join(tmp.dir, 'workspace')
  const outside = join(tmp.dir, 'protected')
  mkdirSync(workspace)
  writeFileSync(outside, 'sentinel')
  const host = shell(openProcess)
  t.after(async () => { try { await host.stop() } finally { tmp.cleanup() } })
  const policy: Policy = { workspace, backend, mode: 'workspace-write', sessionId: 'one', identity: 'trial' }
  return { workspace, outside, policy, host }
}

test('G09 confinement failure cannot execute or retry unconfined', async t => {
  const { workspace, policy, host } = fixture(t)
  const file = join(workspace, 'never')
  let called = 0
  const broken = shell(() => { called++; throw Error('no sandbox') })
  await assert.rejects(broken.run(policy, "Set-Content never bad"), /no sandbox/)
  assert.equal(called, 1)
  for (const p of [{ ...policy, backend: 'none' }, { ...policy, mode: 'full' }]) {
    await assert.rejects(host.run(p as Policy, 'Set-Content never bad'), /policy/)
  }
  assert.ok(!existsSync(file))
  symlinkSync(tmpdir(), join(workspace, '.git'), 'junction')
  await assert.rejects(host.run(policy, 'Set-Content never bad'), /link|reparse/)
  assert.ok(!existsSync(file))
})

test('G09 cold read-only lease preserves Unicode without requiring unrestricted language', async t => {
  const { policy, host } = fixture(t)
  const result = await host.run({ ...policy, mode: 'read-only' }, "'博士😀'")
  assert.equal(result.stdout.trim(), '博士😀')
  assert.equal(result.stderr, '')
})

for (const backend of ['local', 'appcontainer'] as const) {
  test('G09 ' + backend + ' S2 interrupts a blocked tree, no descendants remain', async t => {
    const { policy, host } = fixture(t, backend)
    const baseline = handleCount()
    const wait = host.run(policy, "$p=[Diagnostics.Process]::Start([Environment]::ProcessPath,'-NoProfile -NonInteractive -Command Start-Sleep 40'); $p.WaitForExit()", 15000)
    for (let i = 0; i < 300 && host.members().length < 2; i++) await delay(20)
    const members = host.members()
    assert.ok(members.length >= 2, String(members))
    const begin = performance.now()
    await host.stop()
    const result = await wait
    assert.equal(result.state, 'stopped')
    for (const pid of members) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    const ms = performance.now() - begin
    console.log({ backend, members, ms, baseline, after: handleCount() })
    assert.ok(ms <= 2000)
  })
  test('G09 ' + backend + ' view/edit/full, external and .git protections, lease fence', async t => {
    const { policy, workspace, outside, host } = fixture(t, backend)
    mkdirSync(join(workspace, '.git'))
    writeFileSync(join(workspace, '.git', 'config'), 'original')
    const probe = (path: string) => "try {[IO.File]::WriteAllText('" + path.replaceAll("'", "''") + "','modified');'yes'} catch {'no'}"
    const first = await host.run(policy, probe(join(workspace, 'ok')))
    assert.equal(first.stdout.trim(), 'yes', JSON.stringify(first))
    assert.equal(readFileSync(join(workspace, 'ok'), 'utf8'), 'modified')
    for (const path of [outside, join(workspace, '.git', 'config')]) {
      const r = await host.run(policy, probe(path))
      assert.equal(r.pid, first.pid)
      assert.equal(r.stdout.trim(), 'no', JSON.stringify(r))
    }
    if (backend === 'appcontainer') assert.equal((await host.run(policy,
      "try {[IO.File]::ReadAllText('" + outside + "')} catch {'denied'}")).stdout.trim(), 'denied')
    const view = await host.run({ ...policy, mode: 'read-only' }, "try {Set-Content -ErrorAction Stop blocked 'bad'; 'yes'} catch {'no'}")
    assert.equal(view.stdout.trim(), 'no', JSON.stringify(view))
    assert.throws(() => process.kill(first.pid, 0))
    const unicode = await host.run({ ...policy, mode: 'read-only' }, "'只读中文'")
    assert.equal(unicode.stdout.trim(), '只读中文')
    const full = await host.run({ ...policy, mode: 'danger-full-access' }, "'full'")
    assert.equal(full.stdout.trim(), 'full')
    assert.throws(() => process.kill(view.pid, 0))
    assert.equal(readFileSync(outside, 'utf8'), 'sentinel')
    assert.equal(readFileSync(join(workspace, '.git', 'config'), 'utf8'), 'original')
    assert.ok(!existsSync(join(workspace, 'blocked')))
  })
}
