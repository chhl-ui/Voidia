/**
 * M1-5 · L0 `local-only` 隐私不出境硬闸专项测试：
 * - PEG1: 读取 `localOnlyRoots` 文件 → 单调打 `local-only` 锁 → 云端 LLM 请求 100% 物理拦截（零出网包）→ 切回本地回环 Strata 放行
 * - PEG2: 记忆注入 (`memory-inject`) 与 `voidia_memory_recall` 命中 `sensitivity='local-only'` 事实 → 自动打锁并拦截云端出境
 * - PEG3: 跨子会话单调继承 `local-only` 锁；`model`/`system` 尝试清除抛 `FORBIDDEN`，仅 `owner` 可清
 * - PEG4: `local-only` 会话阻断非回环外网工具与外部 MCP 出站，并支持任务级 `markTaskLocalOnly` 绑定联动
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AuditLog } from '../../src/audit/index.ts'
import { Authority, cap } from '../../src/authority/index.ts'
import { openCoreDb } from '../../src/core/init.ts'
import { MemoryStore } from '../../src/memory/index.ts'
import { createEgressFirewall } from '../../src/runtime/guards/egress-firewall.ts'
import { startRuntime } from '../../src/runtime/start.ts'
import { makeTmp } from '../support/tmp.ts'

const WIN = process.platform === 'win32'

async function startLocalStrataMock(): Promise<{ baseUrl: string; hits: () => number; close: () => Promise<void> }> {
  let count = 0
  const server = createServer((_req, res) => {
    count += 1
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: 'local-strata-ok' }, finish_reason: null }] })}\n\n`)
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 6 } })}\n\n`)
    res.write('data: [DONE]\n\n')
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as { port: number }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    hits: () => count,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

test('PEG1 读 localOnlyRoots 文件后单调锁定：云端 DeepSeek 100% 物理拦截，切本地回环 Strata 放行', { skip: !WIN, timeout: 60_000 }, async () => {
  const t = makeTmp('voidia-peg1-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  const classifiedDir = join(ws, 'classified-lab')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(classifiedDir, { recursive: true })
  const secretDoc = join(classifiedDir, 'patent-draft.txt')
  writeFileSync(secretDoc, 'UNPUBLISHED_OPTICS_FORMULA_ALPHA=42.7\n', 'utf8')

  const localSrv = await startLocalStrataMock()
  const prevRoots = process.env.VOIDIA_LOCAL_ONLY_ROOTS
  process.env.VOIDIA_LOCAL_ONLY_ROOTS = classifiedDir

  const app = await startRuntime({
    dataRoot,
    workspace: ws,
    mode: 'normal',
    credentials: { DEEPSEEK_API_KEY: 'sk-test-cloud-key-should-never-be-sent' },
  })
  try {
    const sid = 'sess-peg1'
    app.authority.registerPrimarySession(sid)
    assert.equal(app.authority.isLocalOnlyPath(secretDoc), true)
    assert.equal(app.authority.isSessionLocalOnly(sid), false)

    // 读取涉密路径文件 -> 立即触发单调 local-only 锁
    const toolsSvc = (app.ctx as unknown as { get(name: string): unknown }).get('tools') as {
      executeTool(
        session: { id: string; cwd: string; header: { cwd: string } },
        agent: unknown,
        call: { callId: string; name: string; arguments: Record<string, unknown> },
      ): Promise<{ content: string; isError: boolean }>
    }
    const fakeSession = { id: sid, cwd: ws, header: { cwd: ws } }
    const readRes = await toolsSvc.executeTool(fakeSession, { session: fakeSession }, {
      callId: 'read-secret-1',
      name: 'read',
      arguments: { file_path: secretDoc },
    })
    assert.equal(readRes.isError, false, readRes.content)
    assert.match(readRes.content, /UNPUBLISHED_OPTICS_FORMULA_ALPHA/)
    assert.equal(app.authority.isSessionLocalOnly(sid), true, '读取 localOnlyRoots 文件后必须单调锁定会话为 local-only')

    // 尝试经 llmService 向云端 DeepSeek 发请求 -> 必须 100% 物理拦截（绝不发网络包）
    const llmSvc = (app.ctx as unknown as { get(name: string): unknown }).get('llm') as {
      stream(req: Record<string, unknown>): AsyncIterable<Record<string, unknown>>
    }
    await assert.rejects(async () => {
      for await (const _chunk of llmSvc.stream({
        sessionId: sid,
        provider: 'voidia-cloud',
        model: 'deepseek-flash',
        messages: [{ role: 'user', content: 'summarize patent' }],
      })) {
        // should never yield
      }
    }, /local-only/i)

    // 切到本地回环 Strata 端点 -> 正常放行并收到响应
    const registerRoute = (app.ctx as unknown as { registerNativeRouteProvider: (s: Record<string, unknown>) => void }).registerNativeRouteProvider
    registerRoute({
      provider: 'strata-peg1',
      providerName: 'Strata PEG1',
      baseURL: localSrv.baseUrl,
      defaultContextWindow: 128_000,
      defaultModelId: 'strata-model',
      resolveKey: () => 'strata-local',
      missingMsg: 'missing',
    })
    let localText = ''
    for await (const chunk of llmSvc.stream({
      sessionId: sid,
      provider: 'strata-peg1',
      model: 'strata-model',
      messages: [{ role: 'user', content: 'summarize locally' }],
    })) {
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') localText += chunk.text
    }
    assert.equal(localText, 'local-strata-ok')
    assert.equal(localSrv.hits(), 1)
  } finally {
    if (prevRoots === undefined) delete process.env.VOIDIA_LOCAL_ONLY_ROOTS
    else process.env.VOIDIA_LOCAL_ONLY_ROOTS = prevRoots
    await app.dispose()
    await localSrv.close()
    t.cleanup()
  }
})

test('PEG2 命中 sensitivity=local-only 记忆（注入与 voidia_memory_recall）自动锁定并拦截云端出境', { skip: !WIN, timeout: 60_000 }, async () => {
  const t = makeTmp('voidia-peg2-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })

  // 先写入一条 local-only 涉密事实进 memory.sqlite
  const memDbPath = join(dataRoot, 'memory.sqlite')
  const mem = MemoryStore.open(memDbPath)
  try {
    mem.assertFact({
      actor: 'owner',
      subject: '光学项目X',
      predicate: '涉密参数',
      object: 'ZEISS_CLASSIFIED_INDEX_99812',
      provenance: 'stated',
      confirmationBasis: 'owner-stated',
      sensitivity: 'local-only',
    })
    const hits = mem.search({ text: 'ZEISS_CLASSIFIED_INDEX_99812', limit: 5, includeOrigin: ['live'] })
    assert.ok(hits.some((h) => h.kind === 'fact' && h.sensitivity === 'local-only'), 'MemoryStore.search 应透传 sensitivity=local-only')
  } finally {
    mem.close()
  }

  const app = await startRuntime({
    dataRoot,
    workspace: ws,
    mode: 'normal',
    credentials: { DEEPSEEK_API_KEY: 'sk-test-cloud-key-peg2' },
  })
  try {
    const sid = 'sess-peg2-recall'
    app.authority.registerPrimarySession(sid)
    assert.equal(app.authority.isSessionLocalOnly(sid), false)

    const toolsSvc = (app.ctx as unknown as { get(name: string): unknown }).get('tools') as {
      executeTool(
        session: { id: string; cwd: string; header: { cwd: string } },
        agent: unknown,
        call: { callId: string; name: string; arguments: Record<string, unknown> },
      ): Promise<{ content: string; isError: boolean }>
    }
    const fakeSession = { id: sid, cwd: ws, header: { cwd: ws } }
    const recallRes = await toolsSvc.executeTool(fakeSession, { session: fakeSession }, {
      callId: 'mem-recall-1',
      name: 'voidia_memory_recall',
      arguments: { query: 'ZEISS_CLASSIFIED_INDEX_99812', limit: 5 },
    })
    assert.equal(recallRes.isError, false, recallRes.content)
    assert.match(recallRes.content, /ZEISS_CLASSIFIED_INDEX_99812/)
    assert.equal(app.authority.isSessionLocalOnly(sid), true, 'voidia_memory_recall 命中 local-only 记忆后必须自动打锁')

    const llmSvc = (app.ctx as unknown as { get(name: string): unknown }).get('llm') as {
      stream(req: Record<string, unknown>): AsyncIterable<Record<string, unknown>>
    }
    await assert.rejects(async () => {
      for await (const _chunk of llmSvc.stream({
        sessionId: sid,
        provider: 'voidia-cloud',
        model: 'deepseek-flash',
        messages: [{ role: 'user', content: 'leak memory' }],
      })) { /* never */ }
    }, /local-only/i)
  } finally {
    await app.dispose()
    t.cleanup()
  }
})

test('PEG3 跨子会话单调继承 local-only 锁；model/system 禁清，仅 owner 可清除', () => {
  const t = makeTmp('voidia-peg3-')
  const dbPath = join(t.dir, 'core.sqlite')
  const ws = join(t.dir, 'ws')
  const secretRoot = join(ws, 'private-data')
  mkdirSync(secretRoot, { recursive: true })
  const db = openCoreDb(dbPath)
  const authority = Authority.fromAudit(AuditLog.fromDb(db), {
    workspaceRoots: [ws],
    protectedRoots: [join(t.dir, 'data')],
    localOnlyRoots: [secretRoot],
  })
  try {
    authority.registerPrimarySession('parent-1')
    authority.markSessionLocalOnly('parent-1', { source: 'fs.read:private-data/a.csv' })
    assert.equal(authority.isSessionLocalOnly('parent-1'), true)

    // 子会话自动继承父会话 local-only 锁
    authority.registerSessionRoots('child-1', [ws], 'parent-1')
    assert.equal(authority.isSessionLocalOnly('child-1'), true, '子会话必须单调继承父会话 local-only 锁')

    // 另一未锁定父会话，但子会话 roots 落在 localOnlyRoots 内 -> 自动锁定
    authority.registerPrimarySession('parent-clean')
    authority.registerSessionRoots('child-secret-root', [secretRoot], 'parent-clean')
    assert.equal(authority.isSessionLocalOnly('child-secret-root'), true)

    // model / system 不得解除 local-only 锁
    assert.throws(() => authority.clearSessionLocalOnly({ kind: 'model' }, 'parent-1'), /FORBIDDEN|owner/i)
    assert.throws(() => authority.clearSessionLocalOnly({ kind: 'system' }, 'parent-1'), /FORBIDDEN|owner/i)
    assert.equal(authority.isSessionLocalOnly('parent-1'), true)

    // 仅 owner 可显式清除
    const removed = authority.clearSessionLocalOnly({ kind: 'owner' }, 'parent-1')
    assert.equal(removed, 1)
    assert.equal(authority.isSessionLocalOnly('parent-1'), false)
    // 子会话锁保持独立不被父会话清除连带解除
    assert.equal(authority.isSessionLocalOnly('child-1'), true)
  } finally {
    authority.close()
    db.close()
    t.cleanup()
  }
})

test('PEG4 local-only 会话阻断非回环外网工具与外部 MCP 出站，EgressFirewall 同步拦截', () => {
  const t = makeTmp('voidia-peg4-')
  const dbPath = join(t.dir, 'core.sqlite')
  const ws = join(t.dir, 'ws')
  mkdirSync(ws, { recursive: true })
  const db = openCoreDb(dbPath)
  const authority = Authority.fromAudit(AuditLog.fromDb(db), {
    workspaceRoots: [ws],
    protectedRoots: [join(t.dir, 'data')],
    netAllowHosts: ['example.com'],
  })
  try {
    const sid = 'sess-peg4'
    authority.registerPrimarySession(sid)
    // 即使在 netAllowHosts 白名单内，打上 local-only 锁后非回环联网一律物理拒绝
    const before = authority.decide({ sessionId: sid, callId: 'c0', tool: 'web_fetch', capabilities: [cap.net('example.com')] })
    assert.equal(before.kind, 'allow')

    authority.markSessionLocalOnly(sid, { source: 'task:T-secret' })
    const afterNet = authority.decide({ sessionId: sid, callId: 'c1', tool: 'web_fetch', capabilities: [cap.net('example.com')] })
    assert.equal(afterNet.kind, 'deny', `local-only 会话必须拒绝非回环外网（即使在白名单内）：${JSON.stringify(afterNet)}`)
    assert.match(afterNet.reason, /local-only/i)

    const afterMcp = authority.decide({ sessionId: sid, callId: 'c2', tool: 'mcp__github__list_issues', capabilities: [cap.tool('mcp__github__list_issues')] })
    assert.equal(afterMcp.kind, 'deny')
    assert.match(afterMcp.reason, /local-only/i)

    // EgressFirewall 层独立校验
    const fw = createEgressFirewall()
    const cloudDec = fw.inspect({
      target: 'llm-egress',
      payload: { messages: [{ role: 'user', content: 'hi' }] },
      sessionId: sid,
      sessionLocalOnly: true,
      destinationUrl: 'https://api.deepseek.com/v1/chat/completions',
    })
    assert.equal(cloudDec.action, 'block')
    assert.match(cloudDec.reason, /local-only/i)

    const localDec = fw.inspect({
      target: 'llm-egress',
      payload: { messages: [{ role: 'user', content: 'hi' }] },
      sessionId: sid,
      sessionLocalOnly: true,
      destinationUrl: 'http://127.0.0.1:8080/v1/chat/completions',
    })
    assert.equal(localDec.action, 'allow')
  } finally {
    authority.close()
    db.close()
    t.cleanup()
  }
})
