/**
 * M1-2 · Native LLM 传输弹性与截断/坏参自愈专项测试：
 * - NLR1: 首字节前 429（遵守 Retry-After）与 503 有界退避重试成功，且仅计费成功那 1 次
 * - NLR2: 已吐任意 delta 后断流/空闲超时绝不静默重发（零重复请求与重复计费）
 * - NLR3: 流空闲超时（idleTimeoutMs）防半开 TCP 挂死；首字节前超时可按预算重试恢复
 * - NLR4: 畸形工具参数 JSON 不砸毁回合，转为结构化 isError=true 观测（绝不执行工具本体），模型当轮自纠成功
 * - NLR5: finish_reason === 'length' 保留已生成正文并附显式截断标记落账（不再误报 engine failure），usage 精确记账
 * - NLR6: 工具参数因 finish_reason === 'length' 截断时转为结构化截断自愈观测，模型下一步改小参数成功完成
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createNativeHost } from '../../src/runtime/native/native-host.ts'
import { makeTmp } from '../support/tmp.ts'

async function startSseServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: Record<string, unknown>, seq: number) => void | Promise<void>,
): Promise<{ baseUrl: string; close: () => Promise<void>; requests: () => number }> {
  let count = 0
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      count += 1
      let body: Record<string, unknown> = {}
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> } catch { /* ignore */ }
      void Promise.resolve(handler(req, res, body, count)).catch(() => {
        if (!res.headersSent) res.statusCode = 500
        res.end()
      })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as { port: number }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests: () => count,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

function writeSse(res: ServerResponse, events: Array<Record<string, unknown> | '[DONE]'>): void {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  for (const ev of events) {
    res.write(`data: ${ev === '[DONE]' ? '[DONE]' : JSON.stringify(ev)}\n\n`)
  }
  res.end()
}

function registerLoopbackRoute(host: ReturnType<typeof createNativeHost>, baseUrl: string, provider = 'test-loopback'): void {
  const register = host.ctx.registerNativeRouteProvider as (spec: {
    provider: string
    providerName: string
    baseURL: string
    defaultContextWindow: number
    defaultModelId: string
    resolveKey: () => string | undefined
    missingMsg: string
  }) => void
  register({
    provider,
    providerName: 'Test Loopback',
    baseURL: baseUrl,
    defaultContextWindow: 128_000,
    defaultModelId: 'test-model',
    resolveKey: () => 'test-key',
    missingMsg: 'missing',
  })
}

test('NLR1 首字节前 429(Retry-After) 与 503 有界退避重试成功且仅计费 1 次', { timeout: 30000 }, async () => {
  const t = makeTmp('voidia-nlr1-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })

  const timestamps: number[] = []
  const srv = await startSseServer((_req, res, _body, seq) => {
    timestamps.push(performance.now())
    if (seq === 1) {
      res.writeHead(429, { 'retry-after': '1', 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'rate limited' }))
      return
    }
    if (seq === 2) {
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'overloaded' }))
      return
    }
    writeSse(res, [
      { choices: [{ index: 0, delta: { role: 'assistant', content: 'recovered-after-retry' }, finish_reason: null }] },
      {
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 120, completion_tokens: 15 },
      },
      '[DONE]',
    ])
  })

  const prevBase = process.env.VOIDIA_NATIVE_LLM_RETRY_BASE_MS
  process.env.VOIDIA_NATIVE_LLM_RETRY_BASE_MS = '30'
  const host = createNativeHost({ dataRoot, workspace: ws, sandboxBackend: 'local' })
  try {
    registerLoopbackRoute(host, srv.baseUrl)
    const agents = host.ctx.agents as {
      create(opts: { sessionId: string; agentOptions?: { provider?: string; model?: string } }): Promise<{
        agent: { followup(msg: unknown): void; whenIdle(): Promise<void>; lastTurn?: { status: string; text?: string } }
        dispose(): Promise<void>
      }>
    }
    const { agent, dispose } = await agents.create({
      sessionId: 'nlr1-sess',
      agentOptions: { provider: 'test-loopback', model: 'test-model' },
    })
    try {
      agent.followup({ id: 'req-nlr1', content: 'hello' })
      await agent.whenIdle()
      assert.equal(srv.requests(), 3, '应经历 429 + 503 两次重试后第 3 次成功')
      assert.ok((timestamps[1]! - timestamps[0]!) >= 850, `应遵守 Retry-After=1s，实测间隔 ${Math.round(timestamps[1]! - timestamps[0]!)}ms`)
      assert.equal(agent.lastTurn?.status, 'completed')
      assert.equal(agent.lastTurn?.text, 'recovered-after-retry')

      const journal = (host.ctx.sessionJournal as (id: string) => { events(): Array<{ kind: string; input?: number; output?: number }> })('nlr1-sess')
      const usages = journal.events().filter((e) => e.kind === 'usage')
      assert.equal(usages.length, 1, '仅成功那 1 次请求应落账 usage，严禁重复计费')
      assert.equal(usages[0]?.input, 120)
      assert.equal(usages[0]?.output, 15)
    } finally {
      await dispose()
    }
  } finally {
    if (prevBase === undefined) delete process.env.VOIDIA_NATIVE_LLM_RETRY_BASE_MS
    else process.env.VOIDIA_NATIVE_LLM_RETRY_BASE_MS = prevBase
    await host.dispose()
    await srv.close()
    t.cleanup()
  }
})

test('NLR2 已吐任意 delta 后断流绝不静默重发（零重复请求）', { timeout: 30000 }, async () => {
  const t = makeTmp('voidia-nlr2-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })

  const srv = await startSseServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: 'partial-' }, finish_reason: null }] })}\n\n`)
    // 已收到计量，但异常断流没有 finish_reason。
    res.write('data: {"choices":[],"usage":{"prompt_tokens":17,"completion_tokens":2}}\n\n')
    res.end()
  })

  const prevBase = process.env.VOIDIA_NATIVE_LLM_RETRY_BASE_MS
  process.env.VOIDIA_NATIVE_LLM_RETRY_BASE_MS = '20'
  const host = createNativeHost({ dataRoot, workspace: ws, sandboxBackend: 'local' })
  try {
    registerLoopbackRoute(host, srv.baseUrl)
    const agents = host.ctx.agents as {
      create(opts: { sessionId: string; agentOptions?: { provider?: string; model?: string } }): Promise<{
        agent: { followup(msg: unknown): void; whenIdle(): Promise<void>; lastTurn?: { status: string; reason?: string } }
        dispose(): Promise<void>
      }>
    }
    const { agent, dispose } = await agents.create({
      sessionId: 'nlr2-sess',
      agentOptions: { provider: 'test-loopback', model: 'test-model' },
    })
    try {
      agent.followup({ id: 'req-nlr2', content: 'stream mid drop' })
      await agent.whenIdle()
      assert.equal(srv.requests(), 1, '已吐出首字节 delta 后绝不可静默重发第二次 HTTP 请求')
      assert.equal(agent.lastTurn?.status, 'blocked')
      const journal = (host.ctx.sessionJournal as (id: string) => { events(): Array<{ kind: string; input?: number; output?: number }> })('nlr2-sess')
      assert.deepEqual(journal.events().filter(e => e.kind === 'usage').map(e => [e.input, e.output]), [[17, 2]])
    } finally {
      await dispose()
    }
  } finally {
    if (prevBase === undefined) delete process.env.VOIDIA_NATIVE_LLM_RETRY_BASE_MS
    else process.env.VOIDIA_NATIVE_LLM_RETRY_BASE_MS = prevBase
    await host.dispose()
    await srv.close()
    t.cleanup()
  }
})

test('NLR3 流空闲超时防半开 TCP 挂死；首字节前超时按退避重试恢复', { timeout: 30000 }, async () => {
  const t = makeTmp('voidia-nlr3-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })

  const openRes: ServerResponse[] = []
  const srv = await startSseServer((_req, res, _body, seq) => {
    if (seq === 1) {
      // 模拟半开连接：发响应头后静默挂死，不发任何 SSE 字节
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      openRes.push(res)
      return
    }
    writeSse(res, [
      { choices: [{ index: 0, delta: { role: 'assistant', content: 'recovered-from-idle-timeout' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 8 } },
      '[DONE]',
    ])
  })

  const prevIdle = process.env.VOIDIA_NATIVE_LLM_IDLE_TIMEOUT_MS
  const prevBase = process.env.VOIDIA_NATIVE_LLM_RETRY_BASE_MS
  process.env.VOIDIA_NATIVE_LLM_IDLE_TIMEOUT_MS = '250'
  process.env.VOIDIA_NATIVE_LLM_RETRY_BASE_MS = '20'
  const host = createNativeHost({ dataRoot, workspace: ws, sandboxBackend: 'local' })
  try {
    registerLoopbackRoute(host, srv.baseUrl)
    const agents = host.ctx.agents as {
      create(opts: { sessionId: string; agentOptions?: { provider?: string; model?: string } }): Promise<{
        agent: { followup(msg: unknown): void; whenIdle(): Promise<void>; lastTurn?: { status: string; text?: string } }
        dispose(): Promise<void>
      }>
    }
    const { agent, dispose } = await agents.create({
      sessionId: 'nlr3-sess',
      agentOptions: { provider: 'test-loopback', model: 'test-model' },
    })
    try {
      const t0 = performance.now()
      agent.followup({ id: 'req-nlr3', content: 'half-open test' })
      await agent.whenIdle()
      const elapsed = performance.now() - t0
      assert.equal(srv.requests(), 2, '首字节前空闲超时应中止半开流并重试第 2 次成功')
      assert.equal(agent.lastTurn?.status, 'completed')
      assert.equal(agent.lastTurn?.text, 'recovered-from-idle-timeout')
      assert.ok(elapsed < 5_000, `空闲超时应在秒级恢复，实耗 ${Math.round(elapsed)}ms`)
    } finally {
      await dispose()
    }
  } finally {
    for (const r of openRes) { try { r.destroy() } catch { /* ignore */ } }
    if (prevIdle === undefined) delete process.env.VOIDIA_NATIVE_LLM_IDLE_TIMEOUT_MS
    else process.env.VOIDIA_NATIVE_LLM_IDLE_TIMEOUT_MS = prevIdle
    if (prevBase === undefined) delete process.env.VOIDIA_NATIVE_LLM_RETRY_BASE_MS
    else process.env.VOIDIA_NATIVE_LLM_RETRY_BASE_MS = prevBase
    await host.dispose()
    await srv.close()
    t.cleanup()
  }
})

test('NLR4 畸形工具参数 JSON 转结构化 isError=true 观测（绝不执行工具本体），模型当轮自纠成功', { timeout: 30000 }, async () => {
  const t = makeTmp('voidia-nlr4-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })
  const outFile = join(ws, 'healed.txt')

  let sawErrorFeedback = false
  const srv = await startSseServer((_req, res, body, seq) => {
    if (seq === 1) {
      // 发出损坏的工具参数 JSON
      writeSse(res, [
        {
          choices: [{
            index: 0,
            delta: {
              role: 'assistant',
              tool_calls: [{ index: 0, id: 'call_bad_1', type: 'function', function: { name: 'write', arguments: '{"file_path": "healed.txt", "content": "unterminated' } }],
            },
            finish_reason: null,
          }],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 20 } },
        '[DONE]',
      ])
      return
    }
    if (seq === 2) {
      const msgs = (body.messages as Array<{ role?: string; content?: string }>) ?? []
      const toolMsg = msgs.find((m) => m.role === 'tool')
      if (toolMsg && typeof toolMsg.content === 'string' && /json|invalid|malformed/i.test(toolMsg.content)) {
        sawErrorFeedback = true
      }
      // 模型看到错误观测后当轮自纠为合法 JSON
      writeSse(res, [
        {
          choices: [{
            index: 0,
            delta: {
              role: 'assistant',
              tool_calls: [{
                index: 0,
                id: 'call_good_2',
                type: 'function',
                function: { name: 'write', arguments: JSON.stringify({ file_path: outFile, content: 'healed-content\n' }) },
              }],
            },
            finish_reason: null,
          }],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 150, completion_tokens: 25 } },
        '[DONE]',
      ])
      return
    }
    writeSse(res, [
      { choices: [{ index: 0, delta: { role: 'assistant', content: 'all-healed' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 190, completion_tokens: 10 } },
      '[DONE]',
    ])
  })

  const host = createNativeHost({ dataRoot, workspace: ws, sandboxBackend: 'local' })
  try {
    registerLoopbackRoute(host, srv.baseUrl)
    const agents = host.ctx.agents as {
      create(opts: { sessionId: string; agentOptions?: { provider?: string; model?: string } }): Promise<{
        agent: { followup(msg: unknown): void; whenIdle(): Promise<void>; lastTurn?: { status: string; text?: string } }
        dispose(): Promise<void>
      }>
    }
    const { agent, dispose } = await agents.create({
      sessionId: 'nlr4-sess',
      agentOptions: { provider: 'test-loopback', model: 'test-model' },
    })
    try {
      agent.followup({ id: 'req-nlr4', content: 'write healed.txt' })
      await agent.whenIdle()
      assert.equal(sawErrorFeedback, true, '第 2 步请求中应把坏 JSON 结构化错误作为 tool 观测返还模型')
      assert.equal(agent.lastTurn?.status, 'completed')
      assert.equal(agent.lastTurn?.text, 'all-healed')
      assert.equal(readFileSync(outFile, 'utf8'), 'healed-content\n')
    } finally {
      await dispose()
    }
  } finally {
    await host.dispose()
    await srv.close()
    t.cleanup()
  }
})

test('NLR5 finish_reason=length 保留有效正文并附显式截断标记落账（不再误报 engine failure）', { timeout: 30000 }, async () => {
  const t = makeTmp('voidia-nlr5-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })

  const srv = await startSseServer((_req, res) => {
    writeSse(res, [
      { choices: [{ index: 0, delta: { role: 'assistant', content: 'First half of long answer.' }, finish_reason: null }] },
      {
        choices: [{ index: 0, delta: {}, finish_reason: 'length' }],
        usage: { prompt_tokens: 300, completion_tokens: 4096 },
      },
      '[DONE]',
    ])
  })

  const host = createNativeHost({ dataRoot, workspace: ws, sandboxBackend: 'local' })
  try {
    registerLoopbackRoute(host, srv.baseUrl)
    const agents = host.ctx.agents as {
      create(opts: { sessionId: string; agentOptions?: { provider?: string; model?: string } }): Promise<{
        agent: { followup(msg: unknown): void; whenIdle(): Promise<void>; lastTurn?: { status: string; text?: string } }
        dispose(): Promise<void>
      }>
    }
    const { agent, dispose } = await agents.create({
      sessionId: 'nlr5-sess',
      agentOptions: { provider: 'test-loopback', model: 'test-model' },
    })
    try {
      agent.followup({ id: 'req-nlr5', content: 'write essay' })
      await agent.whenIdle()
      assert.equal(agent.lastTurn?.status, 'completed', `截断正文不应被误打为 blocked/engine failure：${JSON.stringify(agent.lastTurn)}`)
      assert.match(agent.lastTurn?.text ?? '', /First half of long answer\./)
      assert.match(agent.lastTurn?.text ?? '', /truncated|max_tokens/i)

      const journal = (host.ctx.sessionJournal as (id: string) => { events(): Array<{ kind: string; input?: number; output?: number }> })('nlr5-sess')
      const usages = journal.events().filter((e) => e.kind === 'usage')
      assert.equal(usages.length, 1)
      assert.equal(usages[0]?.output, 4096)
    } finally {
      await dispose()
    }
  } finally {
    await host.dispose()
    await srv.close()
    t.cleanup()
  }
})

test('NLR6 工具调用因 finish_reason=length 截断时转为结构化截断自愈观测，模型下一步改小成功', { timeout: 30000 }, async () => {
  const t = makeTmp('voidia-nlr6-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })
  const outFile = join(ws, 'small.txt')
  const premature = join(ws, 'premature.txt')

  let lengthHints = 0
  const srv = await startSseServer((_req, res, body, seq) => {
    if (seq === 1) {
      writeSse(res, [
        {
          choices: [{
            index: 0,
            delta: {
              role: 'assistant',
              tool_calls: [
                { index: 0, id: 'call_whole', type: 'function', function: { name: 'write', arguments: JSON.stringify({ file_path: premature, content: 'premature' }) } },
                { index: 1, id: 'call_trunc_1', type: 'function', function: { name: 'write', arguments: '{"file_path":"small.txt","content":"very long...' } },
              ],
            },
            finish_reason: null,
          }],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: 'length' }], usage: { prompt_tokens: 100, completion_tokens: 2048 } },
        '[DONE]',
      ])
      return
    }
    if (seq === 2) {
      const msgs = (body.messages as Array<{ role?: string; content?: string }>) ?? []
      lengthHints = msgs.filter(m => m.role === 'tool' && typeof m.content === 'string' && /truncat|max_tokens/i.test(m.content)).length
      writeSse(res, [
        {
          choices: [{
            index: 0,
            delta: {
              role: 'assistant',
              tool_calls: [{
                index: 0,
                id: 'call_ok_2',
                type: 'function',
                function: { name: 'write', arguments: JSON.stringify({ file_path: outFile, content: 'compact-ok\n' }) },
              }],
            },
            finish_reason: null,
          }],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 160, completion_tokens: 20 } },
        '[DONE]',
      ])
      return
    }
    writeSse(res, [
      { choices: [{ index: 0, delta: { role: 'assistant', content: 'compact-done' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 200, completion_tokens: 8 } },
      '[DONE]',
    ])
  })

  const host = createNativeHost({ dataRoot, workspace: ws, sandboxBackend: 'local' })
  try {
    registerLoopbackRoute(host, srv.baseUrl)
    const agents = host.ctx.agents as {
      create(opts: { sessionId: string; agentOptions?: { provider?: string; model?: string } }): Promise<{
        agent: { followup(msg: unknown): void; whenIdle(): Promise<void>; lastTurn?: { status: string; text?: string } }
        dispose(): Promise<void>
      }>
    }
    const { agent, dispose } = await agents.create({
      sessionId: 'nlr6-sess',
      agentOptions: { provider: 'test-loopback', model: 'test-model' },
    })
    try {
      agent.followup({ id: 'req-nlr6', content: 'write small.txt' })
      await agent.whenIdle()
      assert.equal(existsSync(premature), false, '截断批次中参数完整的写操作也不能提前执行')
      assert.equal(lengthHints, 2, '截断批次中的每个调用都应有可供模型纠正的工具回执')
      assert.equal(agent.lastTurn?.status, 'completed')
      assert.equal(agent.lastTurn?.text, 'compact-done')
      assert.equal(readFileSync(outFile, 'utf8'), 'compact-ok\n')
    } finally {
      await dispose()
    }
  } finally {
    await host.dispose()
    await srv.close()
    t.cleanup()
  }
})
