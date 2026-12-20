/**
 * M1-1 · 复用 `src/execution/files.ts` 硬化 `native-tools.ts` 专项测试：
 * - NTH1: 大目录（>2,500 文件）沙箱 `glob`（`rg --files`）与 `grep`（`files.searchFiles`），突破 2,000 同步遍历截断并过滤受保护路径
 * - NTH2: 会话级观测版本锁（新建放行 + 覆盖/edit 未读拒签 `FS_NOT_OBSERVED` + 并发改盘拒签 `FS_STALE_VERSION` + 原子替换）
 * - NTH3: 受保护路径（`protectedRoots`）全工具硬拒
 * - NTH4: `working_directory` 内置工具查/切目录与相对路径联动
 * - NTH5: `pwsh` 可配置超时（上限 300s）与 S2 `jobs.kill` 整树秒杀
 * - NTH6: `grep` 超大输出接入 `tools/post-execute` `spill` 卸载
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { realpathBestEffort } from '../../src/authority/index.ts'
import { createNativeHost } from '../../src/runtime/native/native-host.ts'
import { createBuiltinNativeTools, type NativeJobsRegistry, type NativeWebService } from '../../src/runtime/native/native-tools.ts'
import { attachSpill } from '../../src/spill/wiring.ts'
import { parseVoidiaConfig } from '../../src/runtime/config/voidia-config.ts'
import { makeTmp } from '../support/tmp.ts'

const WIN = process.platform === 'win32'

function toolText(out: string | { content: string; isError: boolean }): string {
  return typeof out === 'string' ? out : out.content
}

function makeTestDeps(workspace: string, protectedRoots: string[]) {
  const active = new Map<string, () => Promise<void> | void>()
  const jobs: NativeJobsRegistry = {
    register(id, stop) {
      active.set(id, stop)
      return () => { active.delete(id) }
    },
    list() {
      return [...active.keys()].map((id) => ({ id }))
    },
    kill(id) {
      const stop = active.get(id)
      if (!stop) return 'already-finished'
      active.delete(id)
      void Promise.resolve(stop()).catch(() => {})
      return 'requested'
    },
  }
  const web: NativeWebService = {
    registerSearchProvider: () => () => {},
    fetchReady: async () => true,
    searchReady: async () => false,
    search: async () => ({ sources: [], truncated: false }),
  }
  let currentCwd = workspace
  const workingDirectory = {
    get: () => currentCwd,
    set: (_session: unknown, cwd: string) => { currentCwd = cwd },
  }
  const builtins = createBuiltinNativeTools({
    workspace,
    protectedRoots: () => protectedRoots,
    sandboxBackend: 'local',
    resolveSandboxMode: () => 'workspace-write',
    jobs,
    web,
    workingDirectory,
  })
  const byName = new Map(builtins.tools.map((tool) => [tool.name, tool]))
  return { builtins, byName, jobs, getCwd: () => currentCwd }
}

test('NTH1 大目录（2,500+ 文件）沙箱 glob 与 grep 突破 2,000 硬截断且排除受保护路径', { skip: !WIN, timeout: 60000 }, async () => {
  const t = makeTmp('voidia-nth1-')
  const ws = join(t.dir, 'ws')
  const secretDir = join(ws, 'protected-sub')
  mkdirSync(ws, { recursive: true })
  mkdirSync(secretDir, { recursive: true })
  writeFileSync(join(secretDir, 'leak.txt'), 'NEEDLE_TOKEN_9999\n', 'utf8')

  // 创建 2,520 个文件，最后一批放目标文件，确保旧 2,000 上限一定会漏掉。
  for (let d = 0; d < 25; d += 1) {
    const sub = join(ws, `dir-${String(d).padStart(2, '0')}`)
    mkdirSync(sub, { recursive: true })
    for (let f = 0; f < 101; f += 1) {
      const idx = d * 101 + f
      const name = idx === 2520 ? 'zzz-needle-target.ts' : `item-${String(idx).padStart(4, '0')}.txt`
      const body = idx === 2520 ? 'export const token = "NEEDLE_TOKEN_9999"\n' : `row ${idx}\n`
      writeFileSync(join(sub, name), body, 'utf8')
    }
  }

  const { builtins, byName } = makeTestDeps(ws, [secretDir])
  try {
    const ctx = { sessionId: 's-nth1', cwd: ws }
    const globOut = toolText(await byName.get('glob')!.execute({ pattern: '**/zzz-needle-target.ts' }, ctx))
    assert.match(globOut, /dir-24\/zzz-needle-target\.ts/, `glob 应命中第 2521 个文件：${globOut}`)

    const grepOut = toolText(await byName.get('grep')!.execute({ pattern: 'NEEDLE_TOKEN_\\d+' }, ctx))
    assert.match(grepOut, /zzz-needle-target\.ts:1:/, `grep 正则应命中目标文件：${grepOut}`)
    assert.doesNotMatch(grepOut, /protected-sub|leak\.txt/, `grep 不得泄露受保护子目录内容：${grepOut}`)

    const grepFixed = toolText(await byName.get('grep')!.execute({
      pattern: 'NEEDLE_TOKEN_9999',
      fixed_strings: true,
      glob: '*.ts',
    }, ctx))
    assert.match(grepFixed, /zzz-needle-target\.ts:1:/)
  } finally {
    await builtins.dispose()
    t.cleanup()
  }
})

test('NTH2 会话级观测版本锁：未读拒签 FS_NOT_OBSERVED、并发改盘拒签 FS_STALE_VERSION、原子写盘', { skip: !WIN, timeout: 30000 }, async () => {
  const t = makeTmp('voidia-nth2-')
  const ws = join(t.dir, 'ws')
  mkdirSync(ws, { recursive: true })
  const existing = join(ws, 'existing.txt')
  const fresh = join(ws, 'fresh.txt')
  writeFileSync(existing, 'line-1\nline-2\n', 'utf8')

  const { builtins, byName } = makeTestDeps(ws, [join(t.dir, 'protected')])
  try {
    const ctx = { sessionId: 's-nth2', cwd: ws }

    // 1) 未读直接 edit -> FS_NOT_OBSERVED
    await assert.rejects(
      async () => await byName.get('edit')!.execute({ file_path: existing, old_string: 'line-1', new_string: 'v2' }, ctx),
      /FS_NOT_OBSERVED/,
    )

    // 2) 未读覆盖已存在文件 write -> FS_NOT_OBSERVED
    await assert.rejects(
      async () => await byName.get('write')!.execute({ file_path: existing, content: 'blind-overwrite' }, ctx),
      /FS_NOT_OBSERVED/,
    )
    assert.equal(readFileSync(existing, 'utf8'), 'line-1\nline-2\n')

    // 3) 新建文件 write 放行，并自动记入观测表允许紧接着 edit
    const created = toolText(await byName.get('write')!.execute({ file_path: fresh, content: 'alpha\nbeta\n' }, ctx))
    assert.match(created, /wrote/i)
    await byName.get('edit')!.execute({ file_path: fresh, old_string: 'beta', new_string: 'gamma' }, ctx)
    assert.equal(readFileSync(fresh, 'utf8'), 'alpha\ngamma\n')

    // 4) 读 existing 后，外部并发改盘 -> edit 与覆盖 write 均抛 FS_STALE_VERSION
    const readOut = toolText(await byName.get('read')!.execute({ file_path: existing }, ctx))
    assert.match(readOut, /1: line-1/)
    writeFileSync(existing, 'concurrent-external-change\nline-2\n', 'utf8')

    await assert.rejects(
      async () => await byName.get('edit')!.execute({ file_path: existing, old_string: 'line-2', new_string: 'v3' }, ctx),
      /FS_STALE_VERSION/,
    )
    await assert.rejects(
      async () => await byName.get('write')!.execute({ file_path: existing, content: 'stale-write' }, ctx),
      /FS_STALE_VERSION/,
    )
    assert.equal(readFileSync(existing, 'utf8'), 'concurrent-external-change\nline-2\n')

    // 5) 重新 read 刷新观测后，edit 和覆盖 write 均可成功
    await byName.get('read')!.execute({ file_path: existing }, ctx)
    await byName.get('edit')!.execute({ file_path: existing, old_string: 'line-2', new_string: 'line-2-ok' }, ctx)
    assert.equal(readFileSync(existing, 'utf8'), 'concurrent-external-change\nline-2-ok\n')
    await byName.get('write')!.execute({ file_path: existing, content: 'final-atomic\n' }, ctx)
    assert.equal(readFileSync(existing, 'utf8'), 'final-atomic\n')

    // 6) 另一会话未读同一文件依然被 FS_NOT_OBSERVED 拦截（会话隔离）
    await assert.rejects(
      async () => await byName.get('write')!.execute({ file_path: existing, content: 'other-session' }, { sessionId: 's-other', cwd: ws }),
      /FS_NOT_OBSERVED/,
    )
  } finally {
    await builtins.dispose()
    t.cleanup()
  }
})

test('NTH3 受保护目录全工具硬拒', { skip: !WIN, timeout: 30000 }, async () => {
  const t = makeTmp('voidia-nth3-')
  const ws = join(t.dir, 'ws')
  const prot = join(t.dir, 'data')
  mkdirSync(ws, { recursive: true })
  mkdirSync(prot, { recursive: true })
  const secretFile = join(prot, 'core.sqlite')
  writeFileSync(secretFile, 'top-secret', 'utf8')

  const { builtins, byName } = makeTestDeps(ws, [prot])
  try {
    const ctx = { sessionId: 's-nth3', cwd: ws }
    await assert.rejects(async () => await byName.get('read')!.execute({ file_path: secretFile }, ctx), /protected/i)
    await assert.rejects(async () => await byName.get('write')!.execute({ file_path: secretFile, content: 'x' }, ctx), /protected/i)
    await assert.rejects(async () => await byName.get('edit')!.execute({ file_path: secretFile, old_string: 'a', new_string: 'b' }, ctx), /protected/i)
    await assert.rejects(async () => await byName.get('glob')!.execute({ pattern: '*', path: prot }, ctx), /protected/i)
    await assert.rejects(async () => await byName.get('grep')!.execute({ pattern: 'secret', path: prot }, ctx), /protected/i)
    await assert.rejects(async () => await byName.get('working_directory')!.execute({ cd: prot }, ctx), /protected/i)
  } finally {
    await builtins.dispose()
    t.cleanup()
  }
})

test('NTH4 working_directory 内置工具查询与切换并联动原生宿主会话 cwd', { skip: !WIN, timeout: 30000 }, async () => {
  const t = makeTmp('voidia-nth4-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  const sub = join(ws, 'sub-dir')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(sub, { recursive: true })
  writeFileSync(join(sub, 'hello.txt'), 'from-sub-dir\n', 'utf8')

  const host = createNativeHost({ dataRoot, workspace: ws, sandboxBackend: 'local' })
  try {
    const session = { id: 's-nth4', cwd: ws, header: { cwd: ws } }
    const tools = host.ctx.tools as {
      executeTool(s: typeof session, agent: unknown, call: { callId: string; name: string; arguments: Record<string, unknown> }): Promise<{ content: string; isError: boolean }>
    }

    const r0 = await tools.executeTool(session, {}, { callId: 'c1', name: 'working_directory', arguments: {} })
    assert.equal(r0.isError, false, r0.content)
    assert.ok(r0.content.includes(ws), `初始工作目录应为 workspace：${r0.content}`)

    const r1 = await tools.executeTool(session, {}, { callId: 'c2', name: 'working_directory', arguments: { cd: 'sub-dir' } })
    assert.equal(r1.isError, false, r1.content)
    assert.equal(realpathBestEffort(r1.content.trim()), realpathBestEffort(sub), `切换后目录应为 sub-dir：${r1.content}`)

    const r2 = await tools.executeTool(session, {}, { callId: 'c3', name: 'read', arguments: { file_path: 'hello.txt' } })
    assert.equal(r2.isError, false, r2.content)
    assert.match(r2.content, /from-sub-dir/)

    const rBad = await tools.executeTool(session, {}, { callId: 'c4', name: 'working_directory', arguments: { cd: 'does-not-exist' } })
    assert.equal(rBad.isError, true)
  } finally {
    await host.dispose()
    t.cleanup()
  }
})

test('NTH5 pwsh 可配置超时（>60s 允许至 300s）与 S2 jobs.kill 整树秒杀', { skip: !WIN, timeout: 60000 }, async () => {
  const t = makeTmp('voidia-nth5-')
  const ws = join(t.dir, 'ws')
  mkdirSync(ws, { recursive: true })

  const { builtins, byName, jobs } = makeTestDeps(ws, [join(t.dir, 'data')])
  try {
    const ctx = { sessionId: 's-nth5', cwd: ws }

    // 传入 120_000ms（大于旧硬顶 60s）应正常执行不拒参
    const fast = toolText(await byName.get('pwsh')!.execute({ command: 'Write-Output "ok-120s"', timeoutMs: 120_000 }, ctx))
    assert.match(fast, /ok-120s/)

    // 启动一个长睡眠脚本，随后由 S2 jobs.kill 秒杀，验证迅速返回且无残留 job
    const start = performance.now()
    const runPromise = byName.get('pwsh')!.execute({ command: 'Start-Sleep -Seconds 30; Write-Output "should-not-finish"', timeoutMs: 180_000 }, ctx)
    await new Promise((r) => setTimeout(r, 800))
    const listed = jobs.list()
    assert.ok(listed.length >= 1, '运行中的 pwsh 应登记到 jobs 注册表')
    for (const j of listed) jobs.kill(j.id, undefined, 's2-test')
    const killedOut = toolText(await runPromise)
    const elapsedMs = performance.now() - start
    assert.doesNotMatch(killedOut, /should-not-finish/)
    assert.ok(elapsedMs < 15_000, `S2 应迅速中止长任务，实耗 ${Math.round(elapsedMs)}ms`)
    assert.equal(jobs.list().length, 0)
  } finally {
    await builtins.dispose()
    t.cleanup()
  }
})

test('NTH6 grep 超大输出经 tools/post-execute 触发 spill 卸载', { skip: !WIN, timeout: 60000 }, async () => {
  const t = makeTmp('voidia-nth6-')
  const dataRoot = join(t.dir, 'data')
  const spillRoot = join(t.dir, 'spill')
  const ws = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(spillRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })

  // 写入大量可命中文本，使其超过默认 8,000 token 内联阈值
  const lines: string[] = []
  for (let i = 0; i < 600; i += 1) {
    lines.push(`SPILL_HIT_${String(i).padStart(4, '0')} ` + 'X'.repeat(120))
  }
  writeFileSync(join(ws, 'big.log'), lines.join('\n') + '\n', 'utf8')

  const host = createNativeHost({ dataRoot, workspace: ws, sandboxBackend: 'local' })
  const spill = attachSpill(host.host.hooks as never, {
    dataRoot,
    root: spillRoot,
    protectedRoots: [dataRoot],
    workspaceRoots: [ws],
    warn: () => {},
  })
  try {
    assert.equal(spill.enabled, true)
    const session = { id: 's-nth6', cwd: ws, header: { cwd: ws } }
    const tools = host.ctx.tools as {
      executeTool(s: typeof session, agent: unknown, call: { callId: string; name: string; arguments: Record<string, unknown> }): Promise<{ content: string; isError: boolean }>
    }
    const res = await tools.executeTool(session, {}, {
      callId: 'c-spill',
      name: 'grep',
      arguments: { pattern: 'SPILL_HIT_' },
    })
    assert.equal(res.isError, false, res.content)
    assert.match(res.content, /voidia-spill|spill/i, `超大 grep 输出应触发 spill 卸载回执：${res.content.slice(0, 300)}`)
  } finally {
    spill.dispose()
    await host.dispose()
    t.cleanup()
  }
})

test('NTH7 pwsh 完成帧后尾空行不再等超时；非零退出通过 isError 上报', { skip: !WIN, timeout: 30000 }, async () => {
  const t = makeTmp('voidia-nth7-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })

  const host = createNativeHost({ dataRoot, workspace: ws, sandboxBackend: 'local' })
  try {
    const session = { id: 's-nth7', cwd: ws, header: { cwd: ws } }
    const tools = host.ctx.tools as {
      executeTool(s: typeof session, agent: unknown, call: { callId: string; name: string; arguments: Record<string, unknown> }): Promise<{ content: string; isError: boolean }>
    }
    const started = performance.now()
    // `Get-Location + Write-Error/command-not-found` used to leave an extra
    // blank line after the VOIDIA sentinel, missing the frame and waiting the
    // whole timeout. It must now return promptly AND be marked as an error.
    const res = await tools.executeTool(session, {}, {
      callId: 'c-nth7',
      name: 'pwsh',
      arguments: {
        command: 'Get-Location; Get-ChildItem -Force | Select-Object Name,Length; voidia-command-that-does-not-exist-nth7',
        timeoutMs: 5000,
      },
    })
    const elapsed = performance.now() - started
    assert.equal(res.isError, true, res.content)
    assert.match(res.content, /\[exit code: 1\]/)
    assert.ok(elapsed < 4000, `完成帧后不应等满 5s 超时，实耗 ${Math.round(elapsed)}ms`)

    const ok = await tools.executeTool(session, {}, {
      callId: 'c-nth7-ok',
      name: 'pwsh',
      arguments: { command: 'Write-Output "NTH7-OK"' },
    })
    assert.equal(ok.isError, false, ok.content)
    assert.match(ok.content, /NTH7-OK/)
  } finally {
    await host.dispose()
    t.cleanup()
  }
})

test('NTH8 sandbox.toolchainPaths 只把 owner 授权的目录追加到 pwsh PATH', { skip: !WIN, timeout: 30000 }, async () => {
  const t = makeTmp('voidia-nth8-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  const shimDir = join(t.dir, 'toolchain')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })
  mkdirSync(shimDir, { recursive: true })
  writeFileSync(join(shimDir, 'voidia-tool-ok.cmd'), '@echo off\r\necho VOIDIA_TOOLCHAIN_PATH_OK\r\n', 'utf8')

  const config = parseVoidiaConfig({ sandbox: { toolchainPaths: [shimDir] } })
  const host = createNativeHost({ dataRoot, workspace: ws, sandboxBackend: 'local', voidiaConfig: config })
  try {
    const session = { id: 's-nth8', cwd: ws, header: { cwd: ws } }
    const tools = host.ctx.tools as {
      executeTool(s: typeof session, agent: unknown, call: { callId: string; name: string; arguments: Record<string, unknown> }): Promise<{ content: string; isError: boolean }>
    }
    const res = await tools.executeTool(session, {}, {
      callId: 'c-nth8',
      name: 'pwsh',
      arguments: { command: 'voidia-tool-ok.cmd', timeoutMs: 5000 },
    })
    assert.equal(res.isError, false, res.content)
    assert.match(res.content, /VOIDIA_TOOLCHAIN_PATH_OK/)
  } finally {
    await host.dispose()
    t.cleanup()
  }
})

test('NTH9 apply_patch 一次调用可多 hunk 更新并新建文件，仍遵守先读后改', { skip: !WIN, timeout: 30000 }, async () => {
  const t = makeTmp('voidia-nth9-')
  const ws = join(t.dir, 'ws')
  mkdirSync(ws, { recursive: true })
  const notes = join(ws, 'notes.txt')
  writeFileSync(notes, 'line1\nline2\nline3\nline4\n', 'utf8')
  writeFileSync(join(ws, 'unread.txt'), 'do-not-patch\n', 'utf8')
  const { builtins, byName } = makeTestDeps(ws, [])
  try {
    const ctx = { sessionId: 's-nth9', cwd: ws }
    toolText(await byName.get('read')!.execute({ file_path: 'notes.txt' }, ctx))
    const patch = [
      '*** Begin Patch',
      '*** Update File: notes.txt',
      '@@',
      ' line1',
      '-line2',
      '+LINE2',
      '@@',
      '-line4',
      '+LINE4',
      '*** Add File: sub/new.txt',
      '+alpha',
      '+beta',
      '*** End Patch',
    ].join('\n')
    const out = toolText(await byName.get('apply_patch')!.execute({ input: patch }, ctx))
    assert.match(out, /applied 2 patch operations/)
    assert.equal(readFileSync(notes, 'utf8'), 'line1\nLINE2\nline3\nLINE4\n')
    assert.equal(readFileSync(join(ws, 'sub', 'new.txt'), 'utf8'), 'alpha\nbeta\n')

    const unreadPatch = [
      '*** Begin Patch',
      '*** Update File: unread.txt',
      '@@',
      '-do-not-patch',
      '+changed',
      '*** End Patch',
    ].join('\n')
    await assert.rejects(
      async () => await byName.get('apply_patch')!.execute({ input: unreadPatch }, ctx),
      /FS_NOT_OBSERVED/,
    )
    assert.equal(readFileSync(join(ws, 'unread.txt'), 'utf8'), 'do-not-patch\n')
  } finally {
    await builtins.dispose()
    t.cleanup()
  }
})
