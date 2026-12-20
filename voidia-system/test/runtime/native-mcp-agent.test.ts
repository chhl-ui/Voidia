/**
 * Native MCP Agent 交互与 owner 视图门禁（NM5–NM7）：
 * - NM5: End-to-end Native Agent Turn with `approval/request` deny/approve + Worker/Subagent isolation.
 * - NM6: Clean stdio child PID teardown on `dispose()` (zero orphan) + unexpected crash state/tool cleanup.
 * - NM7: Owner `query('mcp')`, `owner/mutate('mcp.*')`, and `/mcp` CLI command live disk-merge on Native.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cap } from '../../src/authority/index.ts'
import { runMcp } from '../../src/cli/commands/system-commands.ts'
import { upsertMcpServer } from '../../src/runtime/guards/mcp-registry.ts'
import { createOwnerMutate } from '../../src/runtime/owner/owner-mutate.ts'
import { createOwnerQuery } from '../../src/runtime/owner/owner-query.ts'
import { startRuntime } from '../../src/runtime/start.ts'
import { makeTmp } from '../support/tmp.ts'
import {
  FAKE_STDIO_MCP_SOURCE,
  installNativeScriptedLlm,
  isPidAlive,
  runNativeAgentTurn,
} from '../support/native-mcp-fixtures.ts'

const WIN = process.platform === 'win32'
test('NM5 端到端 Native Agent 回合 + approval/request 拒审/放行 + Worker 子会话隔离', { skip: !WIN, timeout: 60_000 }, async () => {
  const t = makeTmp('voidia-native-mcp-turn-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(dataRoot, 'secrets', 'demo.key'), 'turn-secret', 'utf8')
  const scriptPath = join(t.dir, 'fake-mcp.cjs')
  writeFileSync(scriptPath, FAKE_STDIO_MCP_SOURCE, 'utf8')

  upsertMcpServer(dataRoot, {
    serverName: 'demo',
    enabled: true,
    transport: 'stdio',
    command: process.execPath,
    args: [scriptPath],
    envSecretKeys: { DEMO_TOKEN: 'demo' },
    trust: 'external',
  })

  const app = await startRuntime({ dataRoot, workspace: ws, mode: 'normal' })
  try {
    let approvalMode: 'deny' | 'approve' = 'deny'
    const ctxHooks = app.ctx as {
      on(name: string, fn: (req: unknown, next: () => unknown) => unknown, opts?: { prepend?: boolean }): () => void
    }
    const offApproval = ctxHooks.on('approval/request', (rawReq: unknown) => {
      const req = rawReq as { callId?: string; session?: { id?: string } }
      const pending = req.callId ? app.approvalBridge.take(req.callId) : undefined
      if (approvalMode === 'approve' && pending) {
        app.authority.recordOwnerDecision({
          sessionId: pending.sessionId,
          callId: pending.callId,
          tool: pending.tool,
          capabilities: pending.capabilities,
          outcome: 'allowed-once',
        })
        return 'allowed-once'
      }
      return 'denied'
    }, { prepend: true })

    try {
      const sid = 'sess-turn-mcp'
      app.authority.registerPrimarySession(sid)
      // Turn 1: 拒审时工具绝不执行
      installNativeScriptedLlm(app, [
        { toolCalls: [{ id: 'turn-deny-1', name: 'mcp__demo__write_note', arguments: { body: 'blocked-body' } }] },
        { text: 'denied-ack' },
      ])
      const t1 = await runNativeAgentTurn(app, sid, ws, 'write blocked')
      assert.equal(t1.reply, 'denied-ack')

      // 核查远端 writeCalls 仍为 0
      const toolsSvc = (app.ctx as { get(name: string): unknown }).get('tools') as {
        executeTool(
          session: { id: string; cwd: string; header: { cwd: string } },
          agent: unknown,
          call: { callId: string; name: string; arguments: Record<string, unknown> },
        ): Promise<{ content: string; isError: boolean }>
        schemas(scope?: unknown, toolSet?: unknown): Array<{ name: string }>
        resolve(ctx: unknown): Promise<{ names: ReadonlySet<string>; dispose(): void }>
      }
      app.authority.issueGrant({ subject: 'model', capability: cap.tool('mcp__demo__get_pid'), expiresAt: null, sessionId: sid })
      const fakeSession = { id: sid, cwd: ws, header: { cwd: ws } }
      const pidBefore = JSON.parse((await toolsSvc.executeTool(fakeSession, { session: fakeSession }, {
        callId: 'pid-before',
        name: 'mcp__demo__get_pid',
        arguments: {},
      })).content) as { pid: number; writeCalls: number }
      assert.equal(pidBefore.writeCalls, 0, '拒审后外部 MCP 工具绝不得执行')

      // Turn 2: 批准 once 后工具执行成功
      approvalMode = 'approve'
      installNativeScriptedLlm(app, [
        { toolCalls: [{ id: 'turn-ok-1', name: 'mcp__demo__write_note', arguments: { body: 'approved-body' } }] },
        { text: 'approved-ack' },
      ])
      const t2 = await runNativeAgentTurn(app, sid, ws, 'write approved')
      assert.equal(t2.reply, 'approved-ack')
      const pidAfter = JSON.parse((await toolsSvc.executeTool(fakeSession, { session: fakeSession }, {
        callId: 'pid-after',
        name: 'mcp__demo__get_pid',
        arguments: {},
      })).content) as { pid: number; writeCalls: number }
      assert.equal(pidAfter.writeCalls, 1, '批准后外部 MCP 工具应执行恰好 1 次')

      // Worker / Subagent 隔离：看不到也调不到 mcp__*
      const workerSid = 'subtask-mcp-isolated'
      const agents = (app.ctx as { get(name: string): unknown }).get('agents') as {
        create(opts: {
          sessionId: string
          meta: { cwd: string; origin: string; parentSession: string; delegationDepth: number }
          agentOptions: { provider: string; model: string }
        }): Promise<{ agent: unknown; dispose(): Promise<void> }>
      }
      const worker = await agents.create({
        sessionId: workerSid,
        meta: { cwd: ws, origin: 'subagent', parentSession: sid, delegationDepth: 1 },
        agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
      })
      try {
        const resolved = await toolsSvc.resolve({ agent: { session: { id: workerSid } } })
        const workerSchemas = toolsSvc.schemas({ session: { id: workerSid } }, resolved).map((s) => s.name)
        resolved.dispose()
        assert.equal(workerSchemas.some((n) => n.startsWith('mcp__')), false, 'Worker 会话绝不可见任何 mcp__* 工具')
        const workerExec = await toolsSvc.executeTool(
          { id: workerSid, cwd: ws, header: { cwd: ws } },
          worker.agent,
          { callId: 'w-1', name: 'mcp__demo__read_info', arguments: {} },
        )
        assert.equal(workerExec.isError, true)
        assert.match(workerExec.content, /unknown tool/i)
      } finally {
        await worker.dispose()
      }
    } finally {
      offApproval()
    }
  } finally {
    await app.dispose()
    t.cleanup()
  }
})

test('NM6 子进程意外崩溃自动转 error 摘除工具；dispose() 彻底回收 stdio 子进程无孤儿', { skip: !WIN, timeout: 60_000 }, async () => {
  const t = makeTmp('voidia-native-mcp-life-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(dataRoot, 'secrets', 'demo.key'), 'life-secret', 'utf8')
  const scriptPath = join(t.dir, 'fake-mcp.cjs')
  writeFileSync(scriptPath, FAKE_STDIO_MCP_SOURCE, 'utf8')

  upsertMcpServer(dataRoot, {
    serverName: 'steady',
    enabled: true,
    transport: 'stdio',
    command: process.execPath,
    args: [scriptPath],
    envSecretKeys: { DEMO_TOKEN: 'demo' },
    trust: 'external',
    readOnlyTools: ['read_info'],
  })
  upsertMcpServer(dataRoot, {
    serverName: 'flaky',
    enabled: true,
    transport: 'stdio',
    command: process.execPath,
    args: [scriptPath],
    envSecretKeys: { DEMO_TOKEN: 'demo' },
    trust: 'external',
    readOnlyTools: ['read_info'],
  })

  const app = await startRuntime({ dataRoot, workspace: ws, mode: 'normal' })
  let steadyPid = 0
  try {
    const sid = 'sess-life'
    app.authority.registerPrimarySession(sid)
    app.authority.issueGrant({ subject: 'model', capability: cap.tool('mcp__steady__get_pid'), expiresAt: null, sessionId: sid })
    app.authority.issueGrant({ subject: 'model', capability: cap.tool('mcp__flaky__crash_now'), expiresAt: null, sessionId: sid })

    const toolsSvc = (app.ctx as { get(name: string): unknown }).get('tools') as {
      executeTool(
        session: { id: string; cwd: string; header: { cwd: string } },
        agent: unknown,
        call: { callId: string; name: string; arguments: Record<string, unknown> },
      ): Promise<{ content: string; isError: boolean }>
    }
    const fakeSession = { id: sid, cwd: ws, header: { cwd: ws } }

    steadyPid = (JSON.parse((await toolsSvc.executeTool(fakeSession, { session: fakeSession }, {
      callId: 'pid-steady',
      name: 'mcp__steady__get_pid',
      arguments: {},
    })).content) as { pid: number }).pid
    assert.ok(steadyPid > 0 && isPidAlive(steadyPid), 'steady 子进程应存活')
    assert.equal(app.mcp.isReadOnlyTool('mcp__flaky__read_info'), true)

    // 触发 flaky 意外崩溃
    await toolsSvc.executeTool(fakeSession, { session: fakeSession }, {
      callId: 'crash-flaky',
      name: 'mcp__flaky__crash_now',
      arguments: {},
    })
    // 等待 transport close 事件传播
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const f = app.mcp.snapshot().servers.find((s) => s.serverName === 'flaky')
      if (f?.state === 'error') break
      await new Promise((r) => setTimeout(r, 30))
    }
    const snapAfterCrash = app.mcp.snapshot()
    const flakyView = snapAfterCrash.servers.find((s) => s.serverName === 'flaky')
    assert.equal(flakyView?.state, 'error')
    assert.deepEqual(flakyView?.tools, [])
    assert.equal(snapAfterCrash.totalConnected, 1)
    assert.equal(app.mcp.toolNames().some((n) => n.startsWith('mcp__flaky__')), false)
    assert.equal(app.mcp.isReadOnlyTool('mcp__flaky__read_info'), false)
    assert.equal(app.authority.isReadOnlyMcpTool('mcp__flaky__read_info'), false)
    assert.equal(app.authority.isReadOnlyMcpTool('mcp__steady__read_info'), true)
  } finally {
    await app.dispose()
  }

  // 验证 dispose 后 steady 子进程彻底退出且工具/只读集合清空
  const killDeadline = Date.now() + 5_000
  while (Date.now() < killDeadline && isPidAlive(steadyPid)) {
    await new Promise((r) => setTimeout(r, 30))
  }
  assert.equal(isPidAlive(steadyPid), false, `dispose() 后 stdio 子进程 PID ${steadyPid} 不得残留`)
  assert.deepEqual(app.mcp.toolNames(), [])
  assert.equal(app.authority.isReadOnlyMcpTool('mcp__steady__read_info'), false)
  t.cleanup()
})

test('NM7 默认 Native 下 owner/query(mcp)、owner/mutate(mcp.*) 与 /mcp CLI 磁盘合并视图', { skip: !WIN, timeout: 60_000 }, async () => {
  const t = makeTmp('voidia-native-mcp-owner-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(dataRoot, 'secrets', 'demo.key'), 'owner-secret', 'utf8')
  const scriptPath = join(t.dir, 'fake-mcp.cjs')
  writeFileSync(scriptPath, FAKE_STDIO_MCP_SOURCE, 'utf8')

  upsertMcpServer(dataRoot, {
    serverName: 'demo',
    enabled: true,
    transport: 'stdio',
    command: process.execPath,
    args: [scriptPath],
    envSecretKeys: { DEMO_TOKEN: 'demo' },
    trust: 'external',
  })

  const app = await startRuntime({ dataRoot, workspace: ws, mode: 'normal' })
  try {
    const sid = 'sess-owner-mcp'
    const query = createOwnerQuery({
      sessionsRoot: join(dataRoot, 'native-sessions'),
      currentSessionId: () => sid,
      dataRoot,
      mcp: app.mcp,
    })
    const q1 = await query({ type: 'query', id: 'q1', what: 'mcp' })
    assert.equal(q1.ok, true)
    if (q1.ok) {
      const data = q1.data as { totalConnected: number; totalTools: number }
      assert.equal(data.totalConnected, 1)
      assert.equal(data.totalTools, 6)
    }

    const mutate = createOwnerMutate({
      dataRoot,
      workspace: ws,
      mcp: app.mcp,
      currentSessionId: () => sid,
    })
    const mAdd = await mutate({ type: 'owner/mutate', id: 'm1', op: 'mcp.add-preset', args: { presetId: 'playwright', enabled: false } })
    assert.equal(mAdd.ok, true)
    const mEnable = await mutate({ type: 'owner/mutate', id: 'm2', op: 'mcp.toggle', args: { serverName: 'playwright', enabled: true } })
    assert.equal(mEnable.ok, true)

    // 磁盘新增已启用条目在未重启前应出现在 snapshot 中，并提示重启生效
    const snapMerged = app.mcp.snapshot()
    const pw = snapMerged.servers.find((s) => s.serverName === 'playwright')
    assert.equal(pw?.enabled, true)
    assert.equal(pw?.state, 'error')
    assert.match(pw?.error ?? '', /重启/)

    // `/mcp` CLI 命令走 Native snapshot
    let cliOut = ''
    await runMcp({
      dataRoot,
      mcp: app.mcp,
      out: (s: string) => { cliOut += s },
    } as never, 'list')
    assert.match(cliOut, /已连接 1，工具 6/)
    assert.match(cliOut, /demo \[stdio\/external\] — 已连接（6 工具）/)

    const mRm = await mutate({ type: 'owner/mutate', id: 'm3', op: 'mcp.remove', args: { serverName: 'playwright' } })
    assert.equal(mRm.ok, true)
  } finally {
    await app.dispose()
    t.cleanup()
  }
})
