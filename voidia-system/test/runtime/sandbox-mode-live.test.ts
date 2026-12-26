/**
 * `/sandbox` 端到端：`policyMode` 会话事件 → `sandboxPolicy.resolve` 回读与跨重启恢复。
 *
 * ## 为什么要这条测试
 *
 * `docs/TODO.md` 的「C. 可自动化，尚未做」第一条：「`/sandbox view` → 会话档位事件
 * → `sandboxPolicy.resolve` 回读这条端到端」未验。命令本身有 fake ctx 单元覆盖，
 * 但那证明的是「命令写了什么」，不是「写下去之后守卫真的按它执行」。
 *
 * Phase 0 将沙箱档位统一为 `SessionJournal` 的 `policyMode` 事件（scope + persist），
 * 恢复会话时扫描末条事件还原；`full-host` 或 `persist: false` 回落默认安全档。
 *
 * ## 为什么必须有「再切一档」
 *
 * 只测一次切换的话，一个「取第一条 mode 事件」的实现也能通过。第三次切回
 * `workspace-write` 才证明读的是**最近一次**投影。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { startRuntime } from '../../src/runtime/start.ts'
import { makeTmp } from '../support/tmp.ts'

type App = Awaited<ReturnType<typeof startRuntime>>
interface Handle {
  agent: { session: { id: string; append(t: string, d: unknown): void }; status?: string }
  dispose(): Promise<void>
}
interface AgentsLike {
  create(o: unknown): Promise<Handle>
  resume(o: unknown): Promise<Handle>
}
interface ToolsLike {
  executeTool(
    session: unknown,
    agent: unknown,
    call: { callId: string; name: string; arguments: Record<string, unknown> },
    signal?: AbortSignal,
  ): Promise<{ content: string; isError: boolean }>
}

function agentsOf(app: App): AgentsLike {
  return (app.ctx as unknown as { get(n: string): AgentsLike }).get('agents')
}

function toolsOf(app: App): ToolsLike {
  return (app.ctx as unknown as { get(n: string): ToolsLike }).get('tools')
}

async function boot(t: { dir: string }): Promise<{
  app: App
  create(): Promise<Handle>
}> {
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })
  const app = await startRuntime({ dataRoot,
    workspace: ws,
    mode: 'normal',
    patches: [{ id: 'llm-deepseek', disabled: true }],
  })
  const agents = agentsOf(app)
  return {
    app,
    create: async () => {
      const h = await agents.create({
        sessionId: `sb-${randomUUID().slice(0, 6)}`,
        meta: { cwd: ws },
        agentOptions: { provider: 'deepseek-official', model: 'fake-1' },
      })
      return { agent: h.agent as Handle['agent'], dispose: async () => { await h.dispose() } }
    },
  }
}

test('SM1 部署默认档位可读出（不是 undefined）', async () => {
  const t = makeTmp('voidia-sandbox-mode-')
  try {
    const b = await boot(t)
    const s = await b.create()
    try {
      const mode = b.app.sandboxModeFor(s.agent.session)
      assert.equal(typeof mode, 'string', '档位解析不应返回 undefined——那意味着守卫拿不到约束')
      assert.ok(['read-only', 'workspace-write', 'danger-full-access'].includes(String(mode)), `未知档位：${mode}`)
    } finally { await s.dispose(); await b.app.dispose() }
  } finally { t.cleanup() }
})

test('SM2 写 policyMode 事件 → resolve 立即跟上；再切一档也跟上', async () => {
  const t = makeTmp('voidia-sandbox-mode-')
  try {
    const b = await boot(t)
    const s = await b.create()
    try {
      s.agent.session.append('policyMode', { scope: 'readonly', persist: true })
      assert.equal(b.app.sandboxModeFor(s.agent.session), 'read-only', '写事件后必须立刻按新档执行')

      // 第三次切回：证明读的是最近一次投影，不是「第一条 mode 事件」。
      s.agent.session.append('policyMode', { scope: 'workspace', persist: true })
      assert.equal(b.app.sandboxModeFor(s.agent.session), 'workspace-write', '第二次切换必须覆盖第一次')
    } finally { await s.dispose(); await b.app.dispose() }
  } finally { t.cleanup() }
})

test('SM3 档位是 per-session：另一个会话不受影响', async () => {
  const t = makeTmp('voidia-sandbox-mode-')
  try {
    const b = await boot(t)
    const a = await b.create()
    const c = await b.create()
    try {
      const baseline = b.app.sandboxModeFor(c.agent.session)
      a.agent.session.append('policyMode', { scope: 'readonly', persist: true })
      assert.equal(b.app.sandboxModeFor(a.agent.session), 'read-only')
      assert.equal(b.app.sandboxModeFor(c.agent.session), baseline, '一个会话的切换不得泄漏到另一个会话')
    } finally { await a.dispose(); await c.dispose(); await b.app.dispose() }
  } finally { t.cleanup() }
})

test('SM4 policyMode 持久化：readonly 重启恢复后仍拒写；full-host 重启回落默认', { timeout: 180000 }, async () => {
  const t = makeTmp('voidia-sandbox-mode-persist-')
  try {
    const dataRoot = join(t.dir, 'data')
    const ws = join(t.dir, 'ws')
    mkdirSync(dataRoot, { recursive: true })
    mkdirSync(ws, { recursive: true })
    const open = () => startRuntime({
      dataRoot, workspace: ws, mode: 'normal',
      patches: [{ id: 'llm-deepseek', disabled: true }],
    })
    const sid = `sb-persist-${randomUUID().slice(0, 6)}`
    const resumeOpts = {
      resumeSessionId: sid,
      meta: { cwd: ws },
      agentOptions: { provider: 'deepseek-official', model: 'fake-1' },
    }

    let app = await open()
    const first = await agentsOf(app).create({
      sessionId: sid,
      meta: { cwd: ws },
      agentOptions: { provider: 'deepseek-official', model: 'fake-1' },
    })
    app.authority.registerPrimarySession(sid)
    first.agent.session.append('policyMode', { scope: 'readonly', persist: true })
    assert.equal(app.sandboxModeFor(first.agent.session), 'read-only')
    await first.dispose()
    await app.dispose()

    // 重启恢复：readonly 仍生效，且同步守卫拒绝工作区内写。
    app = await open()
    if (!app.authority.hasSessionScope(sid)) app.authority.registerPrimarySession(sid)
    const resumed = await agentsOf(app).resume(resumeOpts)
    assert.equal(app.sandboxModeFor(resumed.agent.session), 'read-only', 'readonly 必须跨重启恢复')
    assert.ok(existsSync(join(ws)), '工作区目录存在')
    const denied = await toolsOf(app).executeTool(
      resumed.agent.session,
      resumed.agent,
      { callId: 'w-readonly', name: 'write', arguments: { file_path: join(ws, 'blocked.txt'), content: 'x' } },
    )
    assert.equal(denied.isError, true, JSON.stringify(denied))
    assert.match(denied.content, /read-only/)
    assert.equal(existsSync(join(ws, 'blocked.txt')), false, 'readonly 下写操作不得落盘')

    // full-host 即时生效但不跨重启持久化：重启后回落默认安全档。
    resumed.agent.session.append('policyMode', { scope: 'full-host', persist: false })
    assert.equal(app.sandboxModeFor(resumed.agent.session), 'danger-full-access')
    await resumed.dispose()
    await app.dispose()

    app = await open()
    const back = await agentsOf(app).resume(resumeOpts)
    assert.equal(app.sandboxModeFor(back.agent.session), 'workspace-write', 'full-host 重启必须回落默认安全档')
    await back.dispose()
    await app.dispose()
  } finally { t.cleanup() }
})

test('SM5 切档前终止在途 pwsh 子进程', { timeout: 90000, skip: process.platform !== 'win32' }, async () => {
  const t = makeTmp('voidia-sandbox-mode-pwsh-')
  try {
    const b = await boot(t)
    const s = await b.create()
    try {
      const started = Date.now()
      const pending = toolsOf(b.app).executeTool(
        s.agent.session,
        s.agent,
        { callId: 'pwsh-long', name: 'pwsh', arguments: { command: 'Start-Sleep -Seconds 20', timeoutMs: 30000 } },
      )
      await new Promise((resolve) => setTimeout(resolve, 400))
      s.agent.session.append('policyMode', { scope: 'readonly', persist: true })
      const res = await pending
      assert.equal(res.isError, true, JSON.stringify(res))
      assert.match(res.content, /stopped/)
      assert.ok(Date.now() - started < 15000, `切档后必须尽快终止在途 pwsh（耗时 ${Date.now() - started}ms）`)
    } finally { await s.dispose(); await b.app.dispose() }
  } finally { t.cleanup() }
})
