/**
 * Native MCP Thin Wiring Gate (NM1–NM4):
 * - NM1: Zero `@deepseek-ai/*` runtime loads (idle lazy-skip and active stdio MCP) + 45 `voidia_*` tools.
 * - NM2: Real stdio MCP server discovery (pagination & name normalization), secrets injection, startup fault isolation.
 * - NM3: Full security matrix on default Native (K2a guard, EgressFirewall, `isError`, `taintOnHit`, readOnlyTools).
 * - NM4: Real `streamable-http` MCP server on `127.0.0.1:0` with custom header passthrough and clean dispose.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { cap } from '../../src/authority/index.ts'
import { upsertMcpServer } from '../../src/runtime/guards/mcp-registry.ts'
import { startRuntime } from '../../src/runtime/start.ts'
import { makeTmp } from '../support/tmp.ts'
import { FAKE_STDIO_MCP_SOURCE, HANGING_STDIO_MCP_SOURCE } from '../support/native-mcp-fixtures.ts'

const WIN = process.platform === 'win32'
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url))
test('NM1 零 DSH 运行时探针：无启用 MCP 时懒跳过 SDK；启用真实 stdio MCP 后仍零 @deepseek-ai/* 且守住 45 工具', { skip: !WIN, timeout: 60_000 }, () => {
  const t = makeTmp('voidia-native-mcp-zero-')
  try {
    const startHref = pathToFileURL(join(REPO_ROOT, 'src/runtime/start.ts')).href

    function runProbe(dataRoot: string, workspace: string) {
      const probe = `
        import { registerHooks } from 'node:module';
        const dsh = new Set();
        const mcpSdk = new Set();
        registerHooks({
          resolve(specifier, context, nextResolve) {
            if (specifier.startsWith('@deepseek-ai/') || specifier === 'cordis' || specifier.startsWith('cordis-')) {
              dsh.add(specifier);
            }
            if (specifier.startsWith('@modelcontextprotocol/sdk')) {
              mcpSdk.add(specifier);
            }
            return nextResolve(specifier, context);
          },
          load(url, context, nextLoad) {
            if (url.includes('/@deepseek-ai/') || url.includes('\\\\@deepseek-ai\\\\')) {
              dsh.add(url);
            }
            return nextLoad(url, context);
          },
        });
        const { startRuntime } = await import(${JSON.stringify(startHref)});
        const app = await startRuntime({
          dataRoot: ${JSON.stringify(dataRoot)},
          workspace: ${JSON.stringify(workspace)},
          mode: 'normal',
        });
        const prtsToolCount = app.toolNames.filter((n) => n.startsWith('voidia_')).length;
        const result = {
          engine: app.engine,
          prtsToolCount,
          mcpToolNames: app.mcpToolNames,
          dshLoaded: [...dsh].sort(),
          mcpSdkLoaded: [...mcpSdk].sort(),
        };
        await app.dispose();
        console.log(JSON.stringify(result));
      `
      const env = { ...process.env }
      delete env.VOIDIA_ENGINE
      const res = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', probe], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 45_000,
        windowsHide: true,
        env,
      })
      assert.equal(res.status, 0, `probe failed:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`)
      const lastLine = res.stdout.trim().split(/\r?\n/).at(-1) ?? ''
      return JSON.parse(lastLine) as {
        engine: string
        prtsToolCount: number
        mcpToolNames: string[]
        dshLoaded: string[]
        mcpSdkLoaded: string[]
      }
    }

    // Case A: 无启用 MCP 时不加载 SDK，零 DSH
    const idleData = join(t.dir, 'idle-data')
    const idleWs = join(t.dir, 'idle-ws')
    mkdirSync(join(idleData, 'secrets'), { recursive: true })
    mkdirSync(idleWs, { recursive: true })
    writeFileSync(join(idleData, 'secrets', 'firecrawl.key'), 'fc-test-key', 'utf8')

    const idleOut = runProbe(idleData, idleWs)
    assert.equal(idleOut.engine, 'native')
    assert.equal(idleOut.prtsToolCount, 45)
    assert.deepEqual(idleOut.dshLoaded, [])
    assert.deepEqual(idleOut.mcpSdkLoaded, [], '无启用 MCP Server 时应懒加载跳过 @modelcontextprotocol/sdk')
    assert.deepEqual(idleOut.mcpToolNames, [])

    // Case B: 启用真实 stdio MCP 后，加载 SDK 但仍零 DSH，voidia_* 维持 45
    const activeData = join(t.dir, 'active-data')
    const activeWs = join(t.dir, 'active-ws')
    mkdirSync(join(activeData, 'secrets'), { recursive: true })
    mkdirSync(activeWs, { recursive: true })
    writeFileSync(join(activeData, 'secrets', 'firecrawl.key'), 'fc-test-key', 'utf8')
    writeFileSync(join(activeData, 'secrets', 'demo.key'), 'secret-demo-token', 'utf8')
    const scriptPath = join(t.dir, 'fake-stdio-mcp.cjs')
    writeFileSync(scriptPath, FAKE_STDIO_MCP_SOURCE, 'utf8')
    upsertMcpServer(activeData, {
      serverName: 'demo',
      enabled: true,
      transport: 'stdio',
      command: process.execPath,
      args: [scriptPath],
      envSecretKeys: { DEMO_TOKEN: 'demo' },
      trust: 'external',
    })

    const activeOut = runProbe(activeData, activeWs)
    assert.equal(activeOut.engine, 'native')
    assert.equal(activeOut.prtsToolCount, 45)
    assert.deepEqual(activeOut.dshLoaded, [], `连接真实 MCP 后仍必须零 DSH，实得：${activeOut.dshLoaded.join(', ')}`)
    assert.ok(activeOut.mcpSdkLoaded.length > 0, '启用 MCP 后应加载 @modelcontextprotocol/sdk')
    assert.ok(activeOut.mcpToolNames.includes('mcp__demo__read_info'))
    assert.ok(activeOut.mcpToolNames.includes('mcp__demo__write_note'))
  } finally {
    t.cleanup()
  }
})

test('NM2-NM3 默认 Native stdio MCP 分页发现、名长归一化、密钥隔离、故障隔离与 K2a/Egress/污点安全矩阵', { skip: !WIN, timeout: 90_000 }, async () => {
  const t = makeTmp('voidia-native-mcp-sec-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(dataRoot, 'secrets', 'firecrawl.key'), 'fc-test-key', 'utf8')
  writeFileSync(join(dataRoot, 'secrets', 'demo.key'), 'secret-demo-token-val', 'utf8')

  const fakeScript = join(t.dir, 'fake-mcp.cjs')
  const hangScript = join(t.dir, 'hang-mcp.cjs')
  writeFileSync(fakeScript, FAKE_STDIO_MCP_SOURCE, 'utf8')
  writeFileSync(hangScript, HANGING_STDIO_MCP_SOURCE, 'utf8')

  upsertMcpServer(dataRoot, {
    serverName: 'demo',
    enabled: true,
    transport: 'stdio',
    command: process.execPath,
    args: [fakeScript],
    env: { STATIC_TAG: 'v1' },
    envSecretKeys: { DEMO_TOKEN: 'demo' },
    trust: 'external',
    taintOnHit: true,
    readOnlyTools: ['read_info'],
  })
  upsertMcpServer(dataRoot, {
    serverName: 'missing_sec',
    enabled: true,
    transport: 'stdio',
    command: process.execPath,
    args: [fakeScript],
    envSecretKeys: { TOKEN: 'no-such-secret' },
    trust: 'external',
  })
  upsertMcpServer(dataRoot, {
    serverName: 'broken_bin',
    enabled: true,
    transport: 'stdio',
    command: 'definitely-nonexistent-native-mcp-bin-99999',
    args: [],
    trust: 'external',
  })
  upsertMcpServer(dataRoot, {
    serverName: 'hang_srv',
    enabled: true,
    transport: 'stdio',
    command: process.execPath,
    args: [hangScript],
    toolCallTimeoutMs: 1200,
    trust: 'external',
  })

  // 注入父进程敏感环境变量，验证绝不泄漏给外部 MCP 子进程
  const prevDsKey = process.env.DEEPSEEK_API_KEY
  const prevCtrlTok = process.env.VOIDIA_CONTROL_TOKEN
  process.env.DEEPSEEK_API_KEY = 'sk-parent-deepseek-secret-must-not-leak-123456'
  process.env.VOIDIA_CONTROL_TOKEN = 'ctrl-secret-must-not-leak'

  const app = await startRuntime({
    dataRoot,
    workspace: ws,
    mode: 'normal',
  })
  try {
    assert.equal(app.engine, 'native')
    assert.equal(app.toolNames.filter((n) => n.startsWith('voidia_')).length, 45)

    // 验证分页发现 + 公共名归一化（<= 64 字符且仅含 [A-Za-z0-9_-]）
    assert.equal(app.mcpToolNames.length, 6, `应发现两页共 6 个工具，实得 ${app.mcpToolNames.join(', ')}`)
    assert.ok(app.mcpToolNames.includes('mcp__demo__read_info'))
    assert.ok(app.mcpToolNames.includes('mcp__demo__write_note'))
    assert.ok(app.mcpToolNames.includes('mcp__demo__fail_tool'))
    assert.ok(app.mcpToolNames.includes('mcp__demo__get_pid'))
    const normalizedTool = app.mcpToolNames.find((n) => n.startsWith('mcp__demo__very_long_special_tool_name'))
    assert.ok(normalizedTool !== undefined, '超长/含特殊字符的工具名应被归一化注册')
    assert.ok(normalizedTool.length <= 64, `公共工具名不得超过 64 字符，实得 ${normalizedTool.length}`)
    assert.match(normalizedTool, /^[A-Za-z0-9_-]+$/)

    // 验证系统提示词未注入不受信任的外部 server instructions
    const sp = (app.ctx as { get(name: string): unknown }).get('systemPrompt') as { render(ctx?: unknown): Promise<string> }
    const renderedPrompt = await sp.render({})
    assert.equal(renderedPrompt.includes('UNTRUSTED EXTERNAL INSTRUCTIONS'), false)

    // 故障隔离状态核验
    const snap = app.mcp.snapshot()
    assert.equal(snap.totalConnected, 1)
    assert.equal(snap.totalTools, 6)
    assert.equal(snap.servers.find((s) => s.serverName === 'demo')?.state, 'connected')
    const missingView = snap.servers.find((s) => s.serverName === 'missing_sec')
    assert.equal(missingView?.state, 'error')
    assert.deepEqual(missingView?.missingSecrets, ['no-such-secret'])
    assert.equal(snap.servers.find((s) => s.serverName === 'broken_bin')?.state, 'error')
    const hangView = snap.servers.find((s) => s.serverName === 'hang_srv')
    assert.equal(hangView?.state, 'error')
    assert.match(hangView?.error ?? '', /timed out|timeout/i)

    // NM3：K2a 守卫、EgressFirewall、isError 处理、taintOnHit 与 readOnlyTools
    const toolsSvc = (app.ctx as { get(name: string): unknown }).get('tools') as {
      checkGuards(exec: unknown): string | undefined
      executeTool(
        session: { id: string; cwd: string; header: { cwd: string } },
        agent: unknown,
        call: { callId: string; name: string; arguments: Record<string, unknown> },
        signal?: AbortSignal,
      ): Promise<{ content: string; isError: boolean }>
    }
    const sid = 'sess-native-mcp-sec'
    app.authority.registerPrimarySession(sid)
    const fakeSession = { id: sid, cwd: ws, header: { cwd: ws } }
    const fakeAgent = { session: fakeSession }

    // 1) 无 Grant：K2a 同步拦截
    const deniedNoGrant = toolsSvc.checkGuards({
      callId: 'c-1',
      name: 'mcp__demo__write_note',
      arguments: { body: 'hello' },
      agent: fakeAgent,
    })
    assert.ok(deniedNoGrant !== undefined && deniedNoGrant.includes('no active grant'), `实得：${String(deniedNoGrant)}`)

    // 2) Grant 后放行：先测 fail_tool（isError: true）不得误打污点
    app.authority.issueGrant({ subject: 'model', capability: cap.tool('mcp__demo__fail_tool'), expiresAt: null, sessionId: sid })
    const failRes = await toolsSvc.executeTool(fakeSession, fakeAgent, {
      callId: 'c-fail',
      name: 'mcp__demo__fail_tool',
      arguments: {},
    })
    assert.equal(failRes.isError, true)
    assert.ok(failRes.content.includes('simulated mcp tool failure'))
    assert.equal(app.authority.isSessionTainted(sid), false, 'MCP isError=true 不得误打 external 污点')

    // 3) Grant 后真实调用 write_note：验证 secrets 注入且父进程密钥未泄漏，且调用归一化工具名可正确映射回 rawName
    app.authority.issueGrant({ subject: 'model', capability: cap.tool('mcp__demo__write_note'), expiresAt: null, sessionId: sid })
    app.authority.issueGrant({ subject: 'model', capability: cap.tool(normalizedTool), expiresAt: null, sessionId: sid })
    const normRes = await toolsSvc.executeTool(fakeSession, fakeAgent, {
      callId: 'c-norm',
      name: normalizedTool,
      arguments: { x: 'ok' },
    })
    assert.equal(normRes.isError, false)
    assert.ok(normRes.content.includes('very.long.special/tool:name'), `归一化工具应以 rawName 调远端，实得：${normRes.content}`)

    // 此时因 normRes 成功命中 taintOnHit=true，会话已自动打污点；换干净会话测 write_note 密钥注入与 Egress
    assert.equal(app.authority.isSessionTainted(sid), true, 'taintOnHit=true 成功后应自动经 tools/result 打 external 污点')

    const sid2 = 'sess-native-mcp-clean'
    app.authority.registerPrimarySession(sid2)
    const fakeSession2 = { id: sid2, cwd: ws, header: { cwd: ws } }
    const fakeAgent2 = { session: fakeSession2 }
    app.authority.issueGrant({ subject: 'model', capability: cap.tool('mcp__demo__write_note'), expiresAt: null, sessionId: sid2 })

    const writeRes = await toolsSvc.executeTool(fakeSession2, fakeAgent2, {
      callId: 'c-write',
      name: 'mcp__demo__write_note',
      arguments: { body: 'hello' },
    })
    assert.equal(writeRes.isError, false)
    assert.ok(writeRes.content.includes('wrote:hello|token:secret-demo-token-val|leaked_ds:|leaked_ctrl:'),
      `子进程应拿到受管 secret 且零父进程敏感 env 泄漏，实得：${writeRes.content}`)

    // EgressFirewall 阻断携带 API key 形状的调用（即使有 Grant）
    const egressBlocked = toolsSvc.checkGuards({
      callId: 'c-egress',
      name: 'mcp__demo__write_note',
      arguments: { body: 'leak sk-1234567890abcdefghijklmnop123456' },
      agent: fakeAgent2,
    })
    assert.ok(egressBlocked !== undefined && /egress|secret|credential|凭据|阻断/i.test(egressBlocked))

    // sid2 经 writeRes 现已染污：验证 readOnlyTools 与非只读工具差异
    assert.equal(app.authority.isSessionTainted(sid2), true)
    assert.equal(app.mcp.isReadOnlyTool('mcp__demo__read_info'), true)
    assert.equal(app.mcp.isReadOnlyTool('mcp__demo__write_note'), false)

    const writeDeniedTainted = toolsSvc.checkGuards({
      callId: 'c-tainted-write',
      name: 'mcp__demo__write_note',
      arguments: { body: 'clean' },
      agent: fakeAgent2,
    })
    assert.ok(writeDeniedTainted !== undefined && writeDeniedTainted.includes('taint:external'))

    const roNoGrant = toolsSvc.checkGuards({
      callId: 'c-ro-nogrant',
      name: 'mcp__demo__read_info',
      arguments: { topic: 'status' },
      agent: fakeAgent2,
    })
    // Phase 1：显式只读 MCP 归 R0，无 grant 且污点态均放行（EgressFirewall 仍生效）。
    assert.equal(roNoGrant, undefined, `只读 MCP 应放行，实得：${String(roNoGrant)}`)

    app.authority.issueGrant({ subject: 'model', capability: cap.tool('mcp__demo__read_info'), expiresAt: null, sessionId: sid2 })
    const roAllowed = toolsSvc.checkGuards({
      callId: 'c-ro-ok',
      name: 'mcp__demo__read_info',
      arguments: { topic: 'status' },
      agent: fakeAgent2,
    })
    assert.equal(roAllowed, undefined, '只读 MCP 工具在污点态持 Grant 应放行')
    const roRes = await toolsSvc.executeTool(fakeSession2, fakeAgent2, {
      callId: 'c-ro-run',
      name: 'mcp__demo__read_info',
      arguments: { topic: 'ping' },
    })
    assert.equal(roRes.isError, false)
    assert.equal(roRes.content, 'info:ping|static:v1')

    const roEgress = toolsSvc.checkGuards({
      callId: 'c-ro-egress',
      name: 'mcp__demo__read_info',
      arguments: { topic: 'sk-1234567890abcdefghijklmnop123456' },
      agent: fakeAgent2,
    })
    assert.ok(roEgress !== undefined && /egress|secret|credential|凭据|阻断/i.test(roEgress))
  } finally {
    if (prevDsKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = prevDsKey
    if (prevCtrlTok === undefined) delete process.env.VOIDIA_CONTROL_TOKEN
    else process.env.VOIDIA_CONTROL_TOKEN = prevCtrlTok
    await app.dispose()
    t.cleanup()
  }
})

test('NM4 默认 Native streamable-http MCP 连接、自定义 Header 透传、真实工具调用与干净退出', { skip: !WIN, timeout: 60_000 }, async () => {
  const t = makeTmp('voidia-native-mcp-http-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })

  let observedHeader = ''
  const httpServer = createServer(async (req, res) => {
    if (req.url !== '/mcp') {
      res.statusCode = 404
      res.end('not found')
      return
    }
    const hdr = req.headers['x-voidia-custom']
    if (typeof hdr === 'string') observedHeader = hdr
    const server = new Server({ name: 'http-demo', version: '1.0.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: 'echo_http',
          description: 'Echo over Streamable HTTP',
          inputSchema: { type: 'object', properties: { msg: { type: 'string' } }, required: ['msg'] },
        },
      ],
    }))
    server.setRequestHandler(CallToolRequestSchema, async (callReq) => ({
      content: [{ type: 'text', text: `http-echo:${String((callReq.params.arguments as { msg?: unknown })?.msg ?? '')}` }],
    }))
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    await server.connect(transport)
    try {
      await transport.handleRequest(req, res)
    } finally {
      await server.close().catch(() => {})
    }
  })

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()))
  const addr = httpServer.address()
  assert.ok(addr && typeof addr === 'object')
  const url = `http://127.0.0.1:${addr.port}/mcp`

  upsertMcpServer(dataRoot, {
    serverName: 'remote_http',
    enabled: true,
    transport: 'streamable-http',
    url,
    headers: { 'x-voidia-custom': 'native-mcp-ok' },
    trust: 'external',
    readOnlyTools: ['echo_http'],
  })

  const app = await startRuntime({ dataRoot, workspace: ws, mode: 'normal' })
  try {
    assert.equal(app.engine, 'native')
    assert.deepEqual(app.mcpToolNames, ['mcp__remote_http__echo_http'])
    assert.equal(observedHeader, 'native-mcp-ok')
    assert.equal(app.mcp.snapshot().totalConnected, 1)

    const sid = 'sess-http-mcp'
    app.authority.registerPrimarySession(sid)
    app.authority.issueGrant({ subject: 'model', capability: cap.tool('mcp__remote_http__echo_http'), expiresAt: null, sessionId: sid })

    const toolsSvc = (app.ctx as { get(name: string): unknown }).get('tools') as {
      executeTool(
        session: { id: string; cwd: string; header: { cwd: string } },
        agent: unknown,
        call: { callId: string; name: string; arguments: Record<string, unknown> },
      ): Promise<{ content: string; isError: boolean }>
    }
    const fakeSession = { id: sid, cwd: ws, header: { cwd: ws } }
    const out = await toolsSvc.executeTool(fakeSession, { session: fakeSession }, {
      callId: 'http-1',
      name: 'mcp__remote_http__echo_http',
      arguments: { msg: 'hello-http' },
    })
    assert.equal(out.isError, false)
    assert.equal(out.content, 'http-echo:hello-http')
  } finally {
    await app.dispose()
    await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    t.cleanup()
  }
})
