/**
 * M3 复检回归：local-only 锁必须覆盖 shell 与嵌套 grep；新增路径工具收敛到工作区。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Authority, classify, realpathBestEffort } from '../../src/authority/index.ts'
import { attachAuthorityGuard } from '../../src/runtime/guards/authority-wiring.ts'
import { createNativeHost } from '../../src/runtime/native/native-host.ts'

test('LO-SG1: shell 命令引用 localOnly 根时先打锁并硬拒；普通命令不误伤', () => {
  const root = mkdtempSync(join(tmpdir(), 'voidia-lo-shell-'))
  const ws = join(root, 'ws')
  const data = join(root, 'data')
  const secret = join(ws, 'classified')
  mkdirSync(secret, { recursive: true })
  mkdirSync(data, { recursive: true })
  writeFileSync(join(secret, 'patent.txt'), 'SECRET\n', 'utf8')
  const authority = Authority.open(join(data, 'audit.sqlite'), {
    workspaceRoots: [ws],
    protectedRoots: [data],
    localOnlyRoots: [secret],
  })
  let guardFn: ((exec: unknown) => string | undefined) | undefined
  const tools = { guard(fn: (exec: unknown) => string | undefined) { guardFn = fn; return () => {} } }
  const ctx = { workingDirectory: { get: () => ws }, on: () => () => {} }
  const wiring = attachAuthorityGuard(ctx, tools, authority, {})
  try {
    authority.registerPrimarySession('s-shell')
    const exec = {
      callId: 'c1',
      name: 'pwsh',
      arguments: { command: `Get-Content '${join(secret, 'patent.txt')}'` },
      agent: { session: { id: 's-shell', cwd: ws } },
    }
    const denial = guardFn!(exec)
    assert.match(String(denial), /local-only/i)
    assert.equal(authority.isSessionLocalOnly('s-shell'), true)

    authority.registerPrimarySession('s-safe')
    const safe = guardFn!({ ...exec, callId: 'c2', arguments: { command: 'Get-ChildItem .' }, agent: { session: { id: 's-safe', cwd: ws } } })
    assert.equal(safe, undefined)
    assert.equal(authority.isSessionLocalOnly('s-safe'), false)
  } finally {
    wiring.dispose()
    authority.close()
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('LO-SG3: K2a classify 接受 Native 工具 path 别名（read 不再报 file_path 缺失）', () => {
  const root = mkdtempSync(join(tmpdir(), 'voidia-lo-alias-'))
  const ws = join(root, 'ws')
  try {
    const caps = classify('read', { path: join(ws, 'a.txt') }, { cwd: ws })
    assert.equal(caps.length, 1)
    assert.match(caps[0]!, /^fs\.read:/)
    assert.ok(caps[0]!.endsWith('a.txt'))
  } finally {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('LO-SG2: grep/glob/read_image 收敛工作区；嵌套 localOnly 目录 grep 自动打锁', async () => {
  const root = mkdtempSync(join(tmpdir(), 'voidia-lo-tools-'))
  const ws = join(root, 'ws')
  const data = join(root, 'data')
  const classified = join(ws, 'classified')
  const outside = join(root, 'outside')
  mkdirSync(classified, { recursive: true })
  mkdirSync(data, { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(classified, 'patent.txt'), 'SECRET_NEEDLE_42\n', 'utf8')
  writeFileSync(join(outside, 'private.txt'), 'OUTSIDE_SECRET\n', 'utf8')
  writeFileSync(join(outside, 'x.png'), 'not an image', 'utf8')
  const host = createNativeHost({ dataRoot: data, workspace: ws, sandboxBackend: 'local' })
  const marks: string[] = []
  const classifiedReal = realpathBestEffort(classified).toLowerCase()
  host.setLocalOnlyAccess({
    isLocalOnlyPath: (p) => realpathBestEffort(p).toLowerCase().startsWith(classifiedReal),
    markSessionLocalOnly: (sid, source) => marks.push(`${sid}:${source}`),
  })
  try {
    const tools = host.ctx.tools as {
      executeTool(
        s: { id: string; cwd: string; header: { cwd: string } },
        agent: unknown,
        call: { callId: string; name: string; arguments: Record<string, unknown> },
      ): Promise<{ content: string; isError: boolean }>
    }
    const session = { id: 's-tools', cwd: ws, header: { cwd: ws } }
    const grep = await tools.executeTool(session, {}, {
      callId: 'c-grep',
      name: 'grep',
      arguments: { pattern: 'SECRET_NEEDLE_42' },
    })
    assert.equal(grep.isError, false, grep.content)
    assert.match(grep.content, /SECRET_NEEDLE_42/)
    assert.equal(marks.length, 1, '嵌套 localOnly 目录的 grep 命中必须打锁')

    const grepOutside = await tools.executeTool(session, {}, {
      callId: 'c-grep-out',
      name: 'grep',
      arguments: { pattern: 'OUTSIDE_SECRET', path: outside },
    })
    assert.equal(grepOutside.isError, true)
    assert.match(grepOutside.content, /工作区|workspace/i)

    const globOutside = await tools.executeTool(session, {}, {
      callId: 'c-glob-out',
      name: 'glob',
      arguments: { pattern: '*.txt', path: outside },
    })
    assert.equal(globOutside.isError, true)
    assert.match(globOutside.content, /工作区|workspace/i)

    const imgOutside = await tools.executeTool(session, {}, {
      callId: 'c-img-out',
      name: 'read_image',
      arguments: { file_path: join(outside, 'x.png') },
    })
    assert.equal(imgOutside.isError, true)
    assert.match(imgOutside.content, /工作区|workspace/i)
  } finally {
    await host.dispose()
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})
