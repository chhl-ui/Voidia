import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { shell } from '../../src/execution/shell/pwsh7/index.ts'
import { openProcess } from '../../src/platform/win32/index.ts'
import { platformTmp } from './fixture.ts'

for (const backend of ['local', 'appcontainer'] as const) {
  function setup(t: TestContext) {
    const tmp = platformTmp(backend)
    const workspace = join(tmp.dir, 'workspace')
    mkdirSync(workspace)
    const host = shell(openProcess)
    t.after(async () => { try { await host.stop() } finally { tmp.cleanup() } })
    const policy = { workspace, backend, mode: 'workspace-write', sessionId: 'test', identity: 'owner' } as const
    return { policy, host }
  }
  test('G09 ' + backend + ' interaction is explicit, silent stdin and sleep are bounded', async t => {
    const { host, policy } = setup(t)
    assert.equal((await host.run(policy, 'Read-Host "输入"')).state, 'interaction-required')
    await host.run(policy, "'ready'")
    assert.equal((await host.run(policy, '[Console]::ReadLine()', 400)).state, 'interaction-required')
    assert.equal((await host.run(policy, 'Start-Sleep 10', 500)).state, 'timeout')
    assert.deepEqual(host.members(), [])
  })
  test('G09 ' + backend + ' drains both streams, bounded preview plus referenced bytes, inherited handles retire lease', async t => {
    const { host, policy } = setup(t)
    const r = await host.run(policy, "[Console]::Write(('汉'*120000));[Console]::Error.Write(('e'*350000))")
    assert.equal(r.state, 'complete', JSON.stringify(r).slice(0, 220))
    assert.equal(r.stdout.includes('�'), false)
    assert.equal(r.bytes.stdout, 360000)
    assert.equal(r.bytes.stderr, 350000)
    assert.ok(r.stdout.length < 120000)
    assert.equal(host.blob(r.refs.stdout!)?.toString(), '汉'.repeat(120000))
    assert.equal(host.blob(r.refs.stderr!)?.length, 350000)
    console.log(backend, r.bytes, r.refs)
    const child = await host.run(policy, "$p=[Diagnostics.Process]::Start([Environment]::ProcessPath,'-NoProfile -Command Start-Sleep 20'); $p.Id")
    assert.equal(child.state, 'incomplete')
    assert.throws(() => process.kill(Number(child.stdout.trim()), 0))
    assert.deepEqual(host.members(), [])
  })
  test('G09 ' + backend + ' UTF-8 without BOM, split character, quoting, lease boundaries and exit status', async t => {
    const { host, policy } = setup(t)
    const r = await host.run(policy, "[Console]::Write('中文$&;''😀'); $o=[Console]::OpenStandardOutput(); foreach($b in (228,184,173)){$o.WriteByte($b);$o.Flush();Start-Sleep -Milliseconds 20}")
    assert.equal(r.stdout, "中文$&;'😀中")
    const two = await host.run({ ...policy, sessionId: 'two' }, "'博士'")
    assert.notEqual(two.pid, r.pid)
    const other = setup(t)
    const changed = await host.run(other.policy, "'new'")
    assert.throws(() => process.kill(two.pid, 0))
    assert.equal((await host.run(other.policy, 'exit 23')).code, 23)
    assert.ok(changed.pid)
  })
}
