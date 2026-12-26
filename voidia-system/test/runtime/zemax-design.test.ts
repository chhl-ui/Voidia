/**
 * Owner-enabled writable Zemax design bridge (`zemax_design`).
 *
 * Verifies config gating, workspace path confinement, allowRun gating, CLI arg
 * construction (including `--allow-write-root` and `run --stdin`), token
 * redaction, ownership-aware release, and `startRuntime.toolNames` registration
 * without altering the `voidia_*` contract.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeTmp } from '../support/tmp.ts'
import { classify } from '../../src/authority/classify.ts'
import { Authority } from '../../src/authority/index.ts'
import { initCoreDb } from '../../src/core/init.ts'
import { attachAuthorityGuard } from '../../src/runtime/guards/authority-wiring.ts'
import { detectIrreversibleToolCall } from '../../src/runtime/execution/workspace-undo-targets.ts'
import { parseToolPackage } from '../../src/runtime/packages/manifest.ts'
import {
  createZemaxDesignTool,
  loadZemaxDesignConfig,
  readZemaxDesignConfig,
  type ZemaxDesignCliRunner,
} from '../../src/runtime/native/zemax-design.ts'
import { startRuntime } from '../../src/runtime/start.ts'
import { createOwnerQuery } from '../../src/runtime/owner/owner-query.ts'

function sha(s: string): string { return createHash('sha256').update(s).digest('hex') }

function makeFixture(allowRun = true) {
  const t = makeTmp('voidia-zemax-design-')
  const dataRoot = join(t.dir, 'data')
  const workspace = join(t.dir, 'ws')
  const prot = join(t.dir, 'ws', 'protected')
  const trusted = join(t.dir, 'trusted')
  for (const d of [dataRoot, workspace, prot, trusted]) mkdirSync(d, { recursive: true })
  const pythonExe = join(trusted, 'python.exe')
  const cliPath = join(trusted, 'cli.py')
  writeFileSync(pythonExe, 'py', 'utf8')
  writeFileSync(cliPath, 'cli', 'utf8')
  return {
    t, dataRoot, workspace, prot, pythonExe, cliPath,
    config: {
      version: 1 as const,
      enabled: true,
      pythonExe,
      cliPath,
      cliSha256: sha('cli'),
      allowRun,
      idleTimeoutSec: 600,
    },
  }
}

test('ZD-1 owner config loader fails closed on missing, disabled, or invalid config', () => {
  const f = makeFixture()
  try {
    assert.equal(loadZemaxDesignConfig(f.dataRoot), undefined)
    writeFileSync(join(f.dataRoot, 'zemax-design.config.json'), JSON.stringify({ ...f.config, enabled: false }))
    assert.equal(loadZemaxDesignConfig(f.dataRoot), undefined)
    writeFileSync(join(f.dataRoot, 'zemax-design.config.json'), JSON.stringify({ ...f.config, cliSha256: 'bad' }))
    assert.equal(loadZemaxDesignConfig(f.dataRoot), undefined)
    assert.match(readZemaxDesignConfig(f.dataRoot).error ?? '', /cliSha256/)
    writeFileSync(join(f.dataRoot, 'zemax-design.config.json'), JSON.stringify(f.config))
    assert.equal(loadZemaxDesignConfig(f.dataRoot)?.allowRun, true)
    assert.equal(loadZemaxDesignConfig(f.dataRoot)?.runTimeoutSec, 300)
    writeFileSync(join(f.dataRoot, 'zemax-design.config.json'), JSON.stringify({ ...f.config, runTimeoutSec: 240 }))
    assert.equal(loadZemaxDesignConfig(f.dataRoot)?.runTimeoutSec, 240)
    for (const bad of [5, 301, 120.5, '240']) {
      writeFileSync(join(f.dataRoot, 'zemax-design.config.json'), JSON.stringify({ ...f.config, runTimeoutSec: bad }))
      assert.equal(loadZemaxDesignConfig(f.dataRoot), undefined)
      assert.match(readZemaxDesignConfig(f.dataRoot).error ?? '', /runTimeoutSec/)
    }
    assert.throws(
      () => createZemaxDesignTool({
        dataRoot: f.dataRoot, workspace: f.workspace, protectedRoots: () => [f.prot],
        config: { ...f.config, cliSha256: '0'.repeat(64) },
      }),
      /hash mismatch/,
    )
    assert.throws(
      () => createZemaxDesignTool({
        dataRoot: f.dataRoot, workspace: f.workspace, protectedRoots: () => [f.prot],
        config: { ...f.config, cliPath: join(f.workspace, 'cli.py') },
      }),
      /workspace/,
    )
  } finally { f.t.cleanup() }
})

test('ZD-2 path confinement blocks escape, dataRoot, protectedRoots, and wrong extensions', async () => {
  const f = makeFixture(true)
  try {
    const calls: string[][] = []
    const runCli: ZemaxDesignCliRunner = async (_file, args) => {
      calls.push([...args])
      if (args.includes('start')) {
        const ep = args[args.indexOf('--endpoint') + 1]!
        writeFileSync(ep, JSON.stringify({ port: 12345 }), 'utf8')
        return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
      }
      if (args.includes('stop')) {
        const ep = args[args.indexOf('--endpoint') + 1]!
        if (existsSync(ep)) rmSync(ep)
        return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
      }
      return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
    const handle = createZemaxDesignTool({
      dataRoot: f.dataRoot, workspace: f.workspace, protectedRoots: () => [f.prot],
      config: f.config, runCli, listOpticStudioPids: () => [],
    })
    try {
      const escapeSave = await handle.tool.execute({ op: 'save', path: '../outside.zmx' }, { sessionId: 's1' })
      assert.equal(escapeSave.isError, true)
      assert.match(escapeSave.content, /escapes workspace/)

      const protSave = await handle.tool.execute({ op: 'save', path: 'protected/lens.zmx' }, { sessionId: 's1' })
      assert.equal(protSave.isError, true)
      assert.match(protSave.content, /protected root/)

      const dataSave = await handle.tool.execute({ op: 'save', path: join(f.dataRoot, 'x.zmx') }, { sessionId: 's1' })
      assert.equal(dataSave.isError, true)
      assert.match(dataSave.content, /escapes workspace|protected root/)

      const badExt = await handle.tool.execute({ op: 'save', path: 'lens.txt' }, { sessionId: 's1' })
      assert.equal(badExt.isError, true)
      assert.match(badExt.content, /\.zmx/)

      const badPy = await handle.tool.execute({ op: 'run', scriptPath: 'bad.zmx' }, { sessionId: 's1' })
      assert.equal(badPy.isError, true)
      assert.match(badPy.content, /\.py/)

      const missingOpen = await handle.tool.execute({ op: 'open', path: 'missing.zmx' }, { sessionId: 's1' })
      assert.equal(missingOpen.isError, true)
      assert.match(missingOpen.content, /does not exist/)
    } finally {
      await handle.dispose()
    }
  } finally { f.t.cleanup() }
})

test('ZD-3 full workflow, allowRun=false gate, --allow-write-root, stdin run, and token redaction', async () => {
  const f = makeFixture(false)
  try {
    const calls: Array<{ args: string[]; stdin?: string; timeoutMs?: number }> = []
    const runCli: ZemaxDesignCliRunner = async (_file, args, opts) => {
      calls.push({ args: [...args], timeoutMs: opts.timeoutMs, ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }) })
      if (args.includes('start')) {
        assert.ok(!args.includes('--readonly'), 'design daemon must not start in readonly mode')
        assert.ok(args.includes('--allow-write-root'), 'must pass explicit write root')
        const ep = args[args.indexOf('--endpoint') + 1]!
        writeFileSync(ep, JSON.stringify({ token: 'secret-tok-123' }), 'utf8')
        return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
      }
      if (args.includes('stop')) {
        const ep = args[args.indexOf('--endpoint') + 1]!
        if (existsSync(ep)) rmSync(ep)
        return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
      }
      if (args.includes('status')) return { status: 0, stdout: JSON.stringify({ ok: true, mode: 'standalone' }), stderr: '' }
      if (args.includes('inspect')) return { status: 0, stdout: JSON.stringify({ ok: true, lde: { total_rows: 4 } }), stderr: '' }
      if (args.includes('save')) return { status: 1, stdout: '', stderr: 'Bearer secret-tok-123 failed' }
      return { status: 0, stdout: JSON.stringify({ ok: true, result: { efl: 50 } }), stderr: '' }
    }

    const noRun = createZemaxDesignTool({
      dataRoot: f.dataRoot, workspace: f.workspace, protectedRoots: () => [f.prot],
      config: f.config, runCli, listOpticStudioPids: () => [],
    })
    try {
      const denied = await noRun.tool.execute({ op: 'run', code: 'result["x"] = 1' }, { sessionId: 's1' })
      assert.equal(denied.isError, true)
      assert.match(denied.content, /allowRun=false/)
      assert.equal(calls.length, 0)
    } finally {
      await noRun.dispose()
    }

    const h = createZemaxDesignTool({
      dataRoot: f.dataRoot, workspace: f.workspace, protectedRoots: () => [f.prot],
      config: { ...f.config, allowRun: true }, runCli, listOpticStudioPids: () => [],
    })
    try {
      assert.equal((await h.tool.execute({ op: 'new', mode: 'Sequential' }, { sessionId: 's2' })).isError, false)
      assert.equal((await h.tool.execute({ op: 'set_surface', row: 1, radius: 30, thickness: 4, glass: 'N-BK7', vars: { radius: true } }, { sessionId: 's2' })).isError, false)
      assert.equal((await h.tool.execute({ op: 'inspect', what: 'lde', maxRows: 20 }, { sessionId: 's2' })).isError, false)
      const ran = await h.tool.execute({ op: 'run', code: 'result["efl"] = 50', args: { fno: 2.8, neg: -5, code: '0012', word: 'on' } }, { sessionId: 's2' })
      assert.equal(ran.isError, false)
      const runCall = calls.find((c) => c.args.includes('run'))
      assert.ok(runCall?.args.includes('--stdin'))
      assert.ok(runCall?.args.includes('--timeout'))
      assert.equal(runCall?.args[runCall.args.indexOf('--timeout') + 1], '300')
      assert.equal(runCall?.timeoutMs, 315_000, 'outer spawn timeout must have +15s headroom over runTimeoutSec')
      assert.equal(runCall?.stdin, 'result["efl"] = 50')
      assert.ok(runCall?.args.includes('--args-json'), 'must pass typed args via --args-json')
      assert.deepEqual(JSON.parse(runCall!.args[runCall!.args.indexOf('--args-json') + 1]!), {
        fno: 2.8, neg: -5, code: '0012', word: 'on',
      })

      const saveErr = await h.tool.execute({ op: 'save', path: 'out/lens.zmx' }, { sessionId: 's2' })
      assert.equal(saveErr.isError, true)
      assert.equal(saveErr.content.includes('secret-tok-123'), false, 'token must be redacted')
      assert.match(saveErr.content, /\[REDACTED\]/)

      assert.equal((await h.tool.execute({ op: 'release' }, { sessionId: 's2' })).isError, false)
    } finally {
      await h.dispose()
    }
  } finally { f.t.cleanup() }
})

test('ZD-4 startRuntime.toolNames adds zemax_design only when owner config enabled without altering voidia_*', { timeout: 180000 }, async () => {
  const f = makeFixture(true)
  try {
    let app = await startRuntime({ dataRoot: f.dataRoot, workspace: f.workspace, mode: 'normal', patches: [{ id: 'llm-deepseek', disabled: true }] })
    let voidiaBefore = 0
    try {
      assert.equal(app.toolNames.includes('zemax_design'), false)
      voidiaBefore = app.toolNames.filter((n) => n.startsWith('voidia_')).length
    } finally { await app.dispose() }
    writeFileSync(join(f.dataRoot, 'zemax-design.config.json'), JSON.stringify(f.config), 'utf8')
    app = await startRuntime({ dataRoot: f.dataRoot, workspace: f.workspace, mode: 'normal', patches: [{ id: 'llm-deepseek', disabled: true }] })
    try {
      assert.equal(app.toolNames.includes('zemax_design'), true)
      assert.equal(app.toolNames.filter((n) => n.startsWith('voidia_')).length, voidiaBefore)
    } finally { await app.dispose() }
  } finally { f.t.cleanup() }
})

test('ZD-5 classify/irreversible isolate op=run, manifest allows zemax_design, and sibling manifest is verified', () => {
  assert.deepEqual(classify('zemax_design', { op: 'run', code: 'x=1' }), ['system:zemax-design:run'])
  assert.deepEqual(classify('zemax_design', { op: 'inspect', what: 'lde' }), ['tool:zemax_design'])
  assert.equal(detectIrreversibleToolCall('zemax_design', { op: 'run', code: 'x=1' })?.irreversible, true)
  assert.equal(detectIrreversibleToolCall('zemax_design', { op: 'inspect', what: 'lde' }), undefined)

  const parsed = parseToolPackage({
    format: 'voidia-package/1',
    id: 'zemax-design-test',
    name: 'Zemax Design Test',
    version: '1.0.0',
    requiresTools: ['zemax_design'],
    skills: [{ name: 'zd', markdown: 'use zemax_design', triggers: ['zemax_design'] }],
  })
  assert.deepEqual(parsed.requiresTools, ['zemax_design'])

  const f = makeFixture(true)
  try {
    const trustedDir = join(f.t.dir, 'trusted')
    writeFileSync(join(trustedDir, 'daemon.py'), 'daemon-ok', 'utf8')
    writeFileSync(
      join(trustedDir, 'MANIFEST.sha256'),
      `${sha('cli')}  cli.py\n${sha('daemon-ok')}  daemon.py\n`,
      'utf8',
    )
    const okHandle = createZemaxDesignTool({
      dataRoot: f.dataRoot, workspace: f.workspace, protectedRoots: () => [f.prot],
      config: f.config, runCli: async () => ({ status: 0, stdout: '{"ok":true}', stderr: '' }), listOpticStudioPids: () => [],
    })
    void okHandle.dispose()
    writeFileSync(join(trustedDir, 'daemon.py'), 'tampered', 'utf8')
    assert.throws(
      () => createZemaxDesignTool({
        dataRoot: f.dataRoot, workspace: f.workspace, protectedRoots: () => [f.prot],
        config: f.config,
      }),
      /hash mismatch: daemon\.py/,
    )
  } finally { f.t.cleanup() }
})

test('ZD-6 startup failure cleans up, post-start op error preserves session, ADS/dangling symlink rejected, and run traceback tail preserved', async () => {
  const f = makeFixture(true)
  try {
    // 1) ensureStarted failure must call release (stop) to prevent orphan daemon
    let stopCount = 0
    const failStart: ZemaxDesignCliRunner = async (_file, args) => {
      const ep = args.includes('--endpoint') ? args[args.indexOf('--endpoint') + 1]! : ''
      if (args.includes('start')) {
        writeFileSync(ep, JSON.stringify({ port: 1 }), 'utf8')
        return { status: 1, stdout: '', stderr: 'license busy' }
      }
      if (args.includes('stop')) {
        stopCount++
        if (existsSync(ep)) rmSync(ep)
        return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
      }
      return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
    const hFail = createZemaxDesignTool({
      dataRoot: f.dataRoot, workspace: f.workspace, protectedRoots: () => [f.prot],
      config: f.config, runCli: failStart, listOpticStudioPids: () => [],
    })
    try {
      const res = await hFail.tool.execute({ op: 'new' }, { sessionId: 's-fail' })
      assert.equal(res.isError, true)
      assert.equal(stopCount, 1, 'failed ensureStarted must stop orphan endpoint')
    } finally { await hFail.dispose() }

    // 2) post-start run failure must NOT release session and MUST preserve error tail after large stdout
    let postStartStops = 0
    const bigStdout = 'x'.repeat(2000)
    const runFail: ZemaxDesignCliRunner = async (_file, args) => {
      const ep = args.includes('--endpoint') ? args[args.indexOf('--endpoint') + 1]! : ''
      if (args.includes('start')) {
        writeFileSync(ep, JSON.stringify({ port: 2 }), 'utf8')
        return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
      }
      if (args.includes('stop')) {
        postStartStops++
        if (existsSync(ep)) rmSync(ep)
        return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
      }
      if (args.includes('run')) {
        return {
          status: 1,
          stdout: JSON.stringify({
            ok: false,
            elapsed_ms: 12.3,
            stdout: bigStdout,
            stderr: '',
            result: {},
            error: 'Traceback...\nBearer secret-xyz-999\nZeroDivisionError: unique-tail-marker',
          }),
          stderr: '',
        }
      }
      return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
    const hRun = createZemaxDesignTool({
      dataRoot: f.dataRoot, workspace: f.workspace, protectedRoots: () => [f.prot],
      config: f.config, runCli: runFail, listOpticStudioPids: () => [],
    })
    try {
      // ADS rejection & no-op set_surface rejection
      const ads = await hRun.tool.execute({ op: 'save', path: 'evil.py:lens.zmx' }, { sessionId: 's-ok' })
      assert.equal(ads.isError, true)
      assert.match(ads.content, /forbidden path syntax/)

      const noop = await hRun.tool.execute({ op: 'set_surface', row: 1 }, { sessionId: 's-ok' })
      assert.equal(noop.isError, true)
      assert.match(noop.content, /at least one parameter/)

      const badGlass = await hRun.tool.execute({ op: 'set_surface', row: 1, glass: 'BAD\nGLASS' }, { sessionId: 's-ok' })
      assert.equal(badGlass.isError, true)
      assert.match(badGlass.content, /control characters/)

      // Empty glass (clearing to air) + conic + comment + vars.glass must be accepted
      const validSurf = await hRun.tool.execute({
        op: 'set_surface', row: 1, glass: '', conic: -1.5, comment: 'asphere front', vars: { glass: true },
      }, { sessionId: 's-ok' })
      assert.equal(validSurf.isError, false)

      // Dangling symlink rejection (when OS permits creating symlinks)
      const linkPath = join(f.workspace, 'dangling.zmx')
      let createdLink = false
      try { symlinkSync(join(f.t.dir, 'nonexistent-outside.zmx'), linkPath); createdLink = true } catch { /* unprivileged Windows */ }
      if (createdLink) {
        const symRes = await hRun.tool.execute({ op: 'save', path: 'dangling.zmx' }, { sessionId: 's-ok' })
        assert.equal(symRes.isError, true)
        assert.match(symRes.content, /non-symlink|escapes workspace/)
      }

      const runRes = await hRun.tool.execute({ op: 'run', code: '1/0' }, { sessionId: 's-ok' })
      assert.equal(runRes.isError, true)
      assert.match(runRes.content, /unique-tail-marker/)
      assert.equal(runRes.content.includes('secret-xyz-999'), false, 'token must be redacted')
      assert.equal(postStartStops, 0, 'post-start script error must keep unsaved session alive')
    } finally { await hRun.dispose() }
  } finally { f.t.cleanup() }
})

test('ZD-7 hostBridges exposes Zemax bridge status (disabled / unavailable / active) via plugins query', { timeout: 180000 }, async () => {
  const f = makeFixture(true)
  const opts = { dataRoot: f.dataRoot, workspace: f.workspace, mode: 'normal' as const, patches: [{ id: 'llm-deepseek', disabled: true }] }
  const makeQuery = (hostBridges: () => readonly unknown[]) => createOwnerQuery({
    sessionsRoot: join(f.dataRoot, 'sessions'),
    currentSessionId: () => 's1',
    plugins: {
      snapshot: () => [],
      managedStatus: () => undefined,
      packages: { list: () => [] } as never,
    },
    hostBridges: hostBridges as never,
  })
  try {
    // 1) Missing configs -> disabled
    const appDisabled = await startRuntime(opts)
    try {
      const bridges = appDisabled.hostBridges?.() ?? []
      assert.equal(bridges.find((b) => b.id === 'zemax-design')?.state, 'disabled')
      assert.equal(bridges.find((b) => b.id === 'zemax-readonly')?.state, 'disabled')
      const res = await makeQuery(() => bridges)({ id: 'q1', what: 'plugins' } as never)
      const data = (res as { data?: { hostBridges?: Array<{ id: string; state: string }> } }).data
      assert.equal(data?.hostBridges?.find((b) => b.id === 'zemax-design')?.state, 'disabled')
    } finally { await appDisabled.dispose() }

    // 2) Invalid JSON -> unavailable
    writeFileSync(join(f.dataRoot, 'zemax-design.config.json'), '{broken', 'utf8')
    const appBad = await startRuntime(opts)
    try {
      const zd = (appBad.hostBridges?.() ?? []).find((b) => b.id === 'zemax-design')
      assert.equal(zd?.state, 'unavailable')
      assert.ok(zd?.reason)
    } finally { await appBad.dispose() }

    // 3) Valid enabled config -> active with allowRun
    writeFileSync(join(f.dataRoot, 'zemax-design.config.json'), JSON.stringify(f.config), 'utf8')
    const appOk = await startRuntime(opts)
    try {
      const zd = (appOk.hostBridges?.() ?? []).find((b) => b.id === 'zemax-design')
      assert.equal(zd?.state, 'active')
      assert.equal(zd?.allowRun, true)
      assert.equal(zd?.toolName, 'zemax_design')
    } finally { await appOk.dispose() }
  } finally { f.t.cleanup() }
})

test('ZD-8 zemax_design(op=run) 未批准时被 K2a 同步守卫拦截（system:* 全部进入 Authority.guard）', async () => {
  const f = makeFixture(true)
  const dbPath = join(f.dataRoot, 'core.sqlite')
  initCoreDb(dbPath)
  const authority = Authority.open(dbPath, { workspaceRoots: [f.workspace], protectedRoots: [f.dataRoot] })
  let guardFn: ((exec: unknown) => string | undefined) | undefined
  let preExec: ((exec: unknown, next: () => unknown) => Promise<unknown>) | undefined
  const ctx = {
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
    workingDirectory: { get: () => f.workspace },
    on: (_name: string, fn: (exec: unknown, next: () => unknown) => Promise<unknown>) => {
      preExec = fn
      return () => {}
    },
  }
  const wiring = attachAuthorityGuard(
    ctx,
    { guard: (fn) => { guardFn = fn; return () => {} } },
    authority,
    { defaultCwd: f.workspace },
  )
  try {
    const runExec = {
      callId: 'zd-run-1',
      name: 'zemax_design',
      arguments: { op: 'run', code: 'result["x"] = 1' },
      agent: { session: { id: 's-zd' } },
    }
    const ask = await preExec!(runExec, async () => ({ kind: 'allow' })) as { kind?: string; reason?: string }
    assert.equal(ask.kind, 'ask', 'op=run 必须先进入审批')
    assert.match(String(ask.reason), /system:zemax-design:run/)
    const denied = guardFn!(runExec)
    assert.equal(typeof denied, 'string', '未获批准时同步守卫必须拒绝')
    assert.match(String(denied), /system:zemax-design:run/)
  } finally {
    wiring.dispose()
    authority.close()
    f.t.cleanup()
  }
})
