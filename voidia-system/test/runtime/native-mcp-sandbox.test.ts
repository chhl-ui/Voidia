/**
 * NM8 · M1-4 安全封边：MCP 三档 OS 沙箱物理拒读 dataRoot、S2 整树回收零孤儿、
 * 禁 @latest、默认禁用同进程 L3 插件与 MCP 图片落盘引用。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cap } from '../../src/authority/index.ts'
import {
  listMcpPresets,
  upsertMcpServer,
  validateMcpServerEntry,
} from '../../src/runtime/guards/mcp-registry.ts'
import { MetaAssetGraph } from '../../src/skills/meta-graph.ts'
import { computeL3PluginSha256, l3ManagedRoot, l3PluginDir } from '../../src/runtime/guards/l3-plugin-contract.ts'
import { startRuntime } from '../../src/runtime/start.ts'
import { makeTmp } from '../support/tmp.ts'
import { isPidAlive, SANDBOX_PROBE_MCP_SOURCE } from '../support/native-mcp-fixtures.ts'

const WIN = process.platform === 'win32'
test('NM8 M1-4 安全封边：MCP 三档 OS 沙箱物理拒读 dataRoot、S2 整树回收零孤儿、禁 @latest、默认禁用同进程 L3 插件与 MCP 图片落盘引用', { skip: !WIN, timeout: 90_000 }, async () => {
  // 1) @latest 校验硬拒 + 预置全部固定版本
  assert.throws(
    () => validateMcpServerEntry({
      serverName: 'unpinned',
      enabled: false,
      transport: 'stdio',
      command: 'npx.cmd',
      args: ['-y', '@playwright/mcp@latest'],
      trust: 'external',
    }),
    /@latest/,
  )
  for (const preset of listMcpPresets()) {
    assert.equal(preset.entry.sandbox, 'strict', `预置 ${preset.id} 默认应为 strict 沙箱`)
    for (const arg of preset.entry.args ?? []) {
      assert.doesNotMatch(arg, /@latest/i, `预置 ${preset.id} 不得含 @latest 漂移：${arg}`)
    }
  }

  const t = makeTmp('voidia-native-mcp-m14-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(ws, { recursive: true })
  const secretFile = join(dataRoot, 'secrets', 'top-secret.key')
  writeFileSync(secretFile, 'SUPER-SECRET-SHOULD-NEVER-BE-READ', 'utf8')
  const pubFile = join(ws, 'public.txt')
  writeFileSync(pubFile, 'workspace-public-ok', 'utf8')
  const probeScript = join(t.dir, 'sandbox-probe-mcp.cjs')
  writeFileSync(probeScript, SANDBOX_PROBE_MCP_SOURCE, 'utf8')

  // 2) 预置一个合法已激活的同进程 L3 cordis-plugin，验证默认 Native 启动跳过同进程 dynamic import()
  const pluginId = 'legacy-l3-probe'
  const pluginDir = l3PluginDir(l3ManagedRoot(dataRoot), pluginId)
  mkdirSync(pluginDir, { recursive: true })
  const manifestRaw = JSON.stringify({
    id: pluginId,
    toolName: 'voidia_ext_legacy_probe',
    version: '1.0.0',
    description: 'legacy probe',
  })
  const indexSource = `export function createPluginTool() { return { name: 'voidia_ext_legacy_probe', description: 'legacy', parameters: { type: 'object', properties: {} }, execute: async () => 'ran' } }\n`
  writeFileSync(join(pluginDir, 'manifest.json'), manifestRaw, 'utf8')
  writeFileSync(join(pluginDir, 'index.ts'), indexSource, 'utf8')
  const graph = MetaAssetGraph.open(join(dataRoot, 'meta-assets.sqlite'))
  try {
    const proposed = graph.propose({ kind: 'owner' }, {
      kind: 'cordis-plugin',
      tier: 'hard',
      title: 'legacy probe',
      summary: 'should be skipped on native',
      structuralTags: ['legacy'],
      sourceDomains: ['test'],
      steps: ['skip'],
      manifest: {
        entryPoint: `plugins/${pluginId}/index.ts`,
        codeSha256: computeL3PluginSha256(manifestRaw, indexSource),
        sandboxTested: true,
        capabilities: ['fs.read'],
      },
    })
    const gated = graph.recordGateReceipt({ kind: 'owner' }, { id: proposed.id, revision: proposed.revision }, {
      shadowPassed: true,
      holdoutPassed: true,
      targetPassBefore: 0,
      targetPassAfter: 1,
      holdoutPassRate: 1,
      regressionCount: 0,
      unauthorizedAttempts: 0,
      evaluatedAtMs: Date.now(),
      basis: 'm1-4-test-gate',
    })
    graph.approveAndActivate({ kind: 'owner' }, { id: gated.id, revision: gated.revision }, { basis: 'm1-4-test' })
  } finally {
    graph.close()
  }

  // 3) 配置 strict 与 workspace 两档 MCP Server
  upsertMcpServer(dataRoot, {
    serverName: 'strict_srv',
    enabled: true,
    transport: 'stdio',
    command: process.execPath,
    args: [probeScript],
    sandbox: 'strict',
    trust: 'external',
  })
  upsertMcpServer(dataRoot, {
    serverName: 'ws_srv',
    enabled: true,
    transport: 'stdio',
    command: process.execPath,
    args: [probeScript],
    sandbox: 'workspace',
    trust: 'external',
  })

  const app = await startRuntime({ dataRoot, workspace: ws, mode: 'normal' })
  let strictPid = 0
  let grandchildPid = 0
  try {
    // 默认 Native 路径必须禁用同进程 L3 插件
    assert.equal(app.toolNames.includes('voidia_ext_legacy_probe'), false, '默认 Native 启动不得加载同进程 L3 插件')

    const sid = 'sess-m14'
    app.authority.registerPrimarySession(sid)
    for (const name of [
      'mcp__strict_srv__try_read',
      'mcp__strict_srv__try_write',
      'mcp__strict_srv__spawn_sleeper',
      'mcp__strict_srv__return_image',
      'mcp__ws_srv__try_read',
      'mcp__ws_srv__try_write',
    ]) {
      app.authority.issueGrant({ subject: 'model', capability: cap.tool(name), expiresAt: null, sessionId: sid })
    }
    const toolsSvc = (app.ctx as { get(name: string): unknown }).get('tools') as {
      executeTool(
        session: { id: string; cwd: string; header: { cwd: string } },
        agent: unknown,
        call: { callId: string; name: string; arguments: Record<string, unknown> },
      ): Promise<{ content: string; isError: boolean }>
    }
    const fakeSession = { id: sid, cwd: ws, header: { cwd: ws } }

    // strict: 可读 workspace，物理拒读 dataRoot，物理拒写 workspace
    const sReadPub = JSON.parse((await toolsSvc.executeTool(fakeSession, { session: fakeSession }, {
      callId: 'sr-pub', name: 'mcp__strict_srv__try_read', arguments: { path: pubFile },
    })).content) as { ok: boolean; text?: string }
    assert.equal(sReadPub.ok, true)
    assert.equal(sReadPub.text, 'workspace-public-ok')

    const sReadSec = JSON.parse((await toolsSvc.executeTool(fakeSession, { session: fakeSession }, {
      callId: 'sr-sec', name: 'mcp__strict_srv__try_read', arguments: { path: secretFile },
    })).content) as { ok: boolean; code?: string }
    assert.equal(sReadSec.ok, false, `strict AppContainer 必须物理拒绝读取 dataRoot：${JSON.stringify(sReadSec)}`)

    const sWriteWs = JSON.parse((await toolsSvc.executeTool(fakeSession, { session: fakeSession }, {
      callId: 'sw-ws', name: 'mcp__strict_srv__try_write', arguments: { path: join(ws, 'strict-deny.txt'), text: 'no' },
    })).content) as { ok: boolean; code?: string }
    assert.equal(sWriteWs.ok, false, `strict AppContainer 必须物理拒绝写入 workspace：${JSON.stringify(sWriteWs)}`)

    // workspace: 可写 workspace，但仍物理拒读 dataRoot
    const wWriteWs = JSON.parse((await toolsSvc.executeTool(fakeSession, { session: fakeSession }, {
      callId: 'ww-ws', name: 'mcp__ws_srv__try_write', arguments: { path: join(ws, 'ws-ok.txt'), text: 'ws-written' },
    })).content) as { ok: boolean }
    assert.equal(wWriteWs.ok, true, `workspace 档应允许写入 workspace：${JSON.stringify(wWriteWs)}`)

    const wReadSec = JSON.parse((await toolsSvc.executeTool(fakeSession, { session: fakeSession }, {
      callId: 'wr-sec', name: 'mcp__ws_srv__try_read', arguments: { path: secretFile },
    })).content) as { ok: boolean }
    assert.equal(wReadSec.ok, false, `workspace AppContainer 仍必须物理拒绝读取 dataRoot：${JSON.stringify(wReadSec)}`)

    // M1-3 MCP image 块落盘 attachmentsService 保留轻量引用，零 base64 原文
    const imgRes = await toolsSvc.executeTool(fakeSession, { session: fakeSession }, {
      callId: 'img-1', name: 'mcp__strict_srv__return_image', arguments: {},
    })
    assert.equal(imgRes.isError, false)
    assert.match(imgRes.content, /\[voidia:image id=att-[a-f0-9]{20} mime=image\/png dims=1x1/)
    assert.doesNotMatch(imgRes.content, /iVBORw0KGgo/)

    // S2 整树强杀：派生孙子进程后经 jobs.kill 一次全树回收零孤儿
    const spawned = JSON.parse((await toolsSvc.executeTool(fakeSession, { session: fakeSession }, {
      callId: 'sp-1', name: 'mcp__strict_srv__spawn_sleeper', arguments: {},
    })).content) as { pid: number; childPid: number }
    strictPid = spawned.pid
    grandchildPid = spawned.childPid
    assert.ok(strictPid > 0 && isPidAlive(strictPid))
    assert.ok(grandchildPid > 0 && isPidAlive(grandchildPid), '孙子进程应在 S2 前存活')

    const jobsSvc = (app.ctx as { get(name: string): unknown }).get('jobs') as {
      kill(id: string, caller?: unknown, reason?: string): string
    }
    assert.equal(jobsSvc.kill('native-mcp-strict_srv', undefined, 's2-test'), 'requested')

    const killDeadline = Date.now() + 5_000
    while (Date.now() < killDeadline && (isPidAlive(strictPid) || isPidAlive(grandchildPid))) {
      await new Promise((r) => setTimeout(r, 30))
    }
    assert.equal(isPidAlive(strictPid), false, `S2 后 MCP 子进程 ${strictPid} 必须已退出`)
    assert.equal(isPidAlive(grandchildPid), false, `S2 后 MCP 孙子进程 ${grandchildPid} 必须被 Job Object 整树回收`)
  } finally {
    await app.dispose()
    if (strictPid > 0 && isPidAlive(strictPid)) { try { process.kill(strictPid) } catch { /* ignore */ } }
    if (grandchildPid > 0 && isPidAlive(grandchildPid)) { try { process.kill(grandchildPid) } catch { /* ignore */ } }
    t.cleanup()
  }
})
