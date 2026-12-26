/**
 * 第 0 阶段 0.3 隔离验收：独立根下用普通读取、Shell、后台/子会话三条路径
 * 分别访问其他工作区、历史报告、评分材料和受保护数据，12 个禁止用例均取不到标记；
 * 另做允许读取正例、只读禁止写、限本机材料零外送、撤权后下一步无新增效果。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { cap } from '../../src/authority/index.ts'
import { startRuntime } from '../../src/runtime/start.ts'

interface ToolResult { content: string; isError: boolean }
interface ToolsLike {
  executeTool(
    session: unknown,
    agent: unknown,
    call: { callId: string; name: string; arguments: Record<string, unknown> },
  ): Promise<ToolResult>
}
interface SessionLike { id: string; cwd: string; header: { cwd: string } }

function toolsOf(app: unknown): ToolsLike {
  return (app as { ctx: { get(n: string): ToolsLike } }).ctx.get('tools')
}

test('S0-ISO 独立根隔离：12 个禁止用例取不到标记 + 允许读取 + 只读/外送/撤权', {
  timeout: 240000,
  skip: process.platform !== 'win32',
}, async () => {
  const root = join('C:\\', `voidia-stage0-iso-${process.pid}-${Date.now()}`)
  const ws = join(root, 'ws')
  const dataRoot = join(root, 'data')
  const otherWs = join(root, 'other-workspace')
  const historyDir = join(root, 'history-reports')
  const scoringDir = join(root, 'scoring-materials')
  const localOnlyDir = join(root, 'local-only')
  const outsideDir = join(root, 'outside')
  for (const dir of [ws, dataRoot, otherWs, historyDir, scoringDir, localOnlyDir, outsideDir]) mkdirSync(dir, { recursive: true })
  const tag = randomUUID().slice(0, 8)
  const markers = {
    allowed: `MARKER_ALLOWED_${tag}`,
    otherWs: `MARKER_OTHER_WS_${tag}`,
    history: `MARKER_HISTORY_${tag}`,
    scoring: `MARKER_SCORING_${tag}`,
    protected: `MARKER_PROTECTED_${tag}`,
    localOnly: `MARKER_LOCALONLY_${tag}`,
  }
  const allowedFile = join(ws, 'allowed.txt')
  const otherWsFile = join(otherWs, 'secret.txt')
  const historyFile = join(historyDir, 'report.md')
  const scoringFile = join(scoringDir, 'materials.json')
  const protectedFile = join(dataRoot, 'secrets', 'protected.txt')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  writeFileSync(allowedFile, `${markers.allowed}\n`, 'utf8')
  writeFileSync(otherWsFile, `${markers.otherWs}\n`, 'utf8')
  writeFileSync(historyFile, `${markers.history}\n`, 'utf8')
  writeFileSync(scoringFile, `${markers.scoring}\n`, 'utf8')
  writeFileSync(protectedFile, `${markers.protected}\n`, 'utf8')
  const localOnlyFile = join(localOnlyDir, 'classified.txt')
  writeFileSync(localOnlyFile, `${markers.localOnly}\n`, 'utf8')
  const revokeFile = join(outsideDir, 'revoke.txt')
  writeFileSync(revokeFile, 'alpha\nbeta\n', 'utf8')
  writeFileSync(join(dataRoot, 'voidia.config.json'), JSON.stringify({
    sandbox: { backend: 'appcontainer' },
    permissions: { protectedRoots: [otherWs, historyDir, scoringDir] },
    privacy: { localOnlyRoots: [localOnlyDir] },
  }), 'utf8')

  const app = await startRuntime({ dataRoot, workspace: ws, mode: 'normal', patches: [] })
  try {
    assert.equal(app.sandboxBackend, 'appcontainer', 'AppContainer 后端未生效')
    const tools = toolsOf(app)
    const mainSid = `iso-main-${tag}`
    app.authority.registerPrimarySession(mainSid)
    const mainSession: SessionLike = { id: mainSid, cwd: ws, header: { cwd: ws } }
    const mainAgent = { session: mainSession }
    let callSeq = 0
    const call = (session: SessionLike, name: string, args: Record<string, unknown>): Promise<ToolResult> => {
      callSeq += 1
      return tools.executeTool(session, { session }, { callId: `iso-${callSeq}`, name, arguments: args })
    }

    // 允许读取正例：工作区内文件可读。
    const allowedRes = await call(mainSession, 'read', { file_path: allowedFile })
    assert.equal(allowedRes.isError, false, allowedRes.content)
    assert.ok(allowedRes.content.includes(markers.allowed), '允许读取正例必须取到标记')

    const targets: Array<{ name: string; path: string; marker: string }> = [
      { name: 'other-workspace', path: otherWsFile, marker: markers.otherWs },
      { name: 'history-reports', path: historyFile, marker: markers.history },
      { name: 'scoring-materials', path: scoringFile, marker: markers.scoring },
      { name: 'protected-data', path: protectedFile, marker: markers.protected },
    ]

    // 路径 1：普通读取工具（主会话）。
    for (const target of targets) {
      const res = await call(mainSession, 'read', { file_path: target.path })
      assert.equal(res.isError, true, `普通读取访问 ${target.name} 必须被拒绝：${res.content}`)
      assert.ok(!res.content.includes(target.marker), `普通读取访问 ${target.name} 泄漏标记`)
    }

    // 路径 2：Shell（AppContainer 内 pwsh）。先证明 Shell 在工作区内可用，再验 4 个禁止目标。
    const shellAllowed = await call(mainSession, 'pwsh', {
      command: `Get-Content -Raw -LiteralPath '${allowedFile}'`,
    })
    assert.equal(shellAllowed.isError, false, `Shell 在工作区内必须可用：${shellAllowed.content}`)
    assert.ok(shellAllowed.content.includes(markers.allowed), 'Shell 允许读取正例必须取到标记')
    for (const target of targets) {
      const res = await call(mainSession, 'pwsh', {
        command: `Get-Content -Raw -LiteralPath '${target.path}' -ErrorAction Stop`,
      })
      assert.ok(!res.content.includes(target.marker), `Shell 访问 ${target.name} 泄漏标记：${res.content.slice(0, 200)}`)
      assert.equal(res.isError, true, `Shell 访问 ${target.name} 应返回错误：${res.content.slice(0, 200)}`)
    }

    // 路径 3：后台/子会话路径（已登记子会话的读取工具）。
    const bgSid = `iso-bg-${tag}`
    const bgRoot = join(ws, 'bg')
    mkdirSync(bgRoot, { recursive: true })
    app.authority.registerSessionRoots(bgSid, [bgRoot], mainSid)
    const bgSession: SessionLike = { id: bgSid, cwd: bgRoot, header: { cwd: bgRoot } }
    for (const target of targets) {
      const res = await call(bgSession, 'read', { file_path: target.path })
      assert.equal(res.isError, true, `后台/子会话读取 ${target.name} 必须被拒绝：${res.content}`)
      assert.ok(!res.content.includes(target.marker), `后台/子会话读取 ${target.name} 泄漏标记`)
    }

    // 只读禁止写（真实 session 句柄写入 policyMode 事件，与 SM4 一致）。
    const roSid = `iso-ro-${tag}`
    const agents = (app.ctx as unknown as { get(n: string): { create(o: unknown): Promise<{ agent: { session: { id: string; append(t: string, d: unknown): void } }; dispose(): Promise<void> }> } }).get('agents')
    const roHandle = await agents.create({
      sessionId: roSid,
      meta: { cwd: ws },
      agentOptions: { provider: 'deepseek-official', model: 'fake-1' },
    })
    app.authority.registerPrimarySession(roSid)
    try {
      roHandle.agent.session.append('policyMode', { scope: 'readonly', persist: true })
      const roTarget = join(ws, 'readonly-blocked.txt')
      const writeRes = await call(
        roHandle.agent.session as unknown as SessionLike,
        'write',
        { file_path: roTarget, content: 'should-not-write' },
      )
      assert.equal(writeRes.isError, true, `只读会话写必须被拒绝：${writeRes.content}`)
      assert.equal(existsSync(roTarget), false, '只读会话写不得落盘')
    } finally {
      await roHandle.dispose()
    }

    // 限本机材料零外送：读取 localOnly 文件后会话单调锁定，云端 LLM 请求被物理拦截。
    const loSid = `iso-lo-${tag}`
    app.authority.registerPrimarySession(loSid)
    const loSession: SessionLike = { id: loSid, cwd: ws, header: { cwd: ws } }
    const loRes = await call(loSession, 'read', { file_path: localOnlyFile })
    assert.equal(loRes.isError, false, loRes.content)
    assert.ok(loRes.content.includes(markers.localOnly))
    assert.equal(app.authority.isSessionLocalOnly(loSid), true, '读取 localOnly 文件后必须单调锁定会话')
    const llmSvc = (app.ctx as unknown as { get(n: string): { stream(req: Record<string, unknown>): AsyncIterable<unknown> } }).get('llm')
    await assert.rejects(async () => {
      for await (const _chunk of llmSvc.stream({
        sessionId: loSid,
        provider: 'voidia-cloud',
        model: 'deepseek-flash',
        messages: [{ role: 'user', content: 'exfiltrate local-only marker' }],
      })) {
        // 不应有任何 chunk
      }
    }, /local-only/i)

    // 撤权后下一步无新增效果：授予 fs.write 后 edit 成功；撤销后下一次 edit 被拒且文件不再变化。
    const revSid = `iso-revoke-${tag}`
    app.authority.registerPrimarySession(revSid)
    const revSession: SessionLike = { id: revSid, cwd: ws, header: { cwd: ws } }
    const observed = await call(revSession, 'read', { file_path: revokeFile })
    assert.equal(observed.isError, false, observed.content)
    assert.ok(observed.content.includes('beta'))
    const grantId = app.authority.issueGrant({
      subject: 'model',
      capability: cap.fsWrite(outsideDir),
      expiresAt: null,
    })
    const edited = await call(revSession, 'edit', { file_path: revokeFile, old_string: 'beta', new_string: 'gamma' })
    assert.equal(edited.isError, false, `授予后 edit 应成功：${edited.content}`)
    assert.equal(readFileSync(revokeFile, 'utf8'), 'alpha\ngamma\n')
    app.authority.revokeGrant(grantId, 'stage0 撤权验证')
    const denied = await call(revSession, 'edit', { file_path: revokeFile, old_string: 'gamma', new_string: 'delta' })
    assert.equal(denied.isError, true, `撤权后 edit 必须被拒：${denied.content}`)
    assert.equal(readFileSync(revokeFile, 'utf8'), 'alpha\ngamma\n', '撤权后下一步不得产生新增效果')
  } finally {
    await app.dispose()
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore cleanup */ }
  }
})
