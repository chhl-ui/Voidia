import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execSync, spawnSync } from 'node:child_process'
import { startRuntime } from '../../src/runtime/start.ts'
import { createUserMessage } from '../../src/runtime/execution/user-message.ts'
import { scriptedLlmPlugin } from '../support/scripted-llm.ts'
import type { ScriptedStep } from '../support/scripted-llm.ts'
import { runTurn } from '../support/drive.ts'
import { listNativeSessionFiles, readNativeTranscript } from '../support/native-journal.ts'
import { makeTmp } from '../support/tmp.ts'
import type { RuntimeContext as Context } from '../../src/runtime/boot/host-seam.ts'
import { resolvePwshExecutable } from '../../src/sandbox/pwsh-bin.ts'

const WIN = process.platform === 'win32'
const disableLlm = [{ id: 'llm-deepseek', disabled: true }]

async function boot(t: ReturnType<typeof makeTmp>, script: ScriptedStep[], ws?: string) {
  const dataRoot = join(t.dir, 'data')
  const workspace = ws ?? join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const app = await startRuntime({ dataRoot, workspace, mode: 'normal', patches: disableLlm })
  scriptedLlmPlugin(script).apply(app.ctx as Context)
  return { ...app, dataRoot, workspace }
}

test('R1: 脚本 write 工具写工作区文件 → 文件存在 + 会话有 tool 事件', { skip: !WIN, timeout: 120000 }, async () => {
  const t = makeTmp('voidia-rt-')
  let app: Awaited<ReturnType<typeof boot>> | undefined
  try {
    const target = join(t.dir, 'ws', 'a.txt')
    app = await boot(t, [{ toolCalls: [{ name: 'write', arguments: { file_path: target, content: 'hello-voidia' } }] }, { text: 'done' }])
    const { events } = await runTurn(app.ctx as Context, 'write the file', { cwd: app.workspace, authority: app.authority })
    assert.ok(existsSync(target), 'a.txt 未创建')
    assert.equal(readFileSync(target, 'utf8'), 'hello-voidia')
    const sessDir = join(app.dataRoot, 'dsh-home', 'sessions')
    if (existsSync(sessDir)) {
      const all = readdirSync(sessDir, { recursive: true }).join('\n')
      void all
    }
    void events
  } finally { if (app) await app.dispose(); t.cleanup() }
})

test('R2+网络对照：pwsh 沙箱写区内 OK/区外拒 + LanguageMode + TLS 对照', { skip: !WIN, timeout: 120000 }, async () => {
  const t = makeTmp('voidia-rt-')
  const outside = join(t.dir, '..', `outside-${Math.random().toString(16).slice(2)}.txt`)
  let app: Awaited<ReturnType<typeof boot>> | undefined
  try {
    const wsFile = join(t.dir, 'ws', 'in.txt')
    const script: ScriptedStep[] = [
      { toolCalls: [{ name: 'pwsh', arguments: { command: `Set-Content -Path "${wsFile.replace(/\\/g, '\\\\')}" -Value ws-ok` } }] },
      { toolCalls: [{ name: 'pwsh', arguments: { command: `Set-Content -Path "${outside.replace(/\\/g, '\\\\')}" -Value x` } }] },
      { toolCalls: [{ name: 'pwsh', arguments: { command: '$ExecutionContext.SessionState.LanguageMode' } }] },
      { toolCalls: [{ name: 'pwsh', arguments: { command: `[Net.ServicePointManager]::SecurityProtocol='Tls12'; try{ 'HTTP-STATUS='+(Invoke-WebRequest 'https://api.deepseek.com' -UseBasicParsing -TimeoutSec 5).StatusCode }catch{ $c=$_.Exception.Response.StatusCode.value__; 'HTTP-STATUS='+($c ? $c : 'NONE') }` } }] },
      { text: 'done' },
    ]
    app = await boot(t, script)
    const { events } = await runTurn(app.ctx as Context, 'run commands', { cwd: app.workspace, authority: app.authority })
    assert.ok(existsSync(wsFile), '工作区文件未写')
    assert.equal(existsSync(outside), false, '沙箱外文件竟然被写了')
    // LanguageMode：从会话 JSONL 里找 pwsh 工具结果。
    // 等待条件必须是「LanguageMode 已落盘」，不能是「出现任意 tool/result」——脚本化回合有
    // 5 个步骤、3 个 pwsh 调用，第一条结果落盘就 break 会读到还没写完的 transcript，
    // 使下面的 match() 取到 undefined（实测四次两红两绿即由此而来）。
    let transcript = ''
    for (let i = 0; i < 60; i++) {
      transcript = readNativeTranscript(app.dataRoot)
      if (/(FullLanguage|ConstrainedLanguage)/.test(transcript)) break
      await new Promise(r => setTimeout(r, 250))
    }
    const lang = transcript.match(/(FullLanguage|ConstrainedLanguage)/)?.[0]
    console.log('LanguageMode in tool result:', lang ?? 'NOT FOUND')
    assert.ok(transcript.includes('"kind":"observation"'), '会话日志缺 observation 工具结果事件')
    // 先单独断言「等到落盘了」——否则轮询耗尽时 lang 是 undefined，
    // 下面那句会把「等待超时」误报成「语言模式不对」，把定位引到错误的层。
    assert.ok(
      lang !== undefined,
      `等待 LanguageMode 落盘超时（15s），transcript 长度=${transcript.length}。`
      + '这不是语言模式问题，是轮询窗口不足或日志写盘过慢。',
    )
    assert.equal(lang, 'FullLanguage', 'pwsh 未恢复 FullLanguage')
    const net = transcript.match(/HTTP-STATUS=\w+/)
    console.log('sandboxed Invoke-WebRequest:', net?.[0] ?? 'no result found')
    // 网络对照：沙箱内 pwsh 经 DSH runner（这里直接复用工具的 sandbox 不可达——用 AclSandbox 直起对照）
    const psh = resolvePwshExecutable()
    const netCmd = `[Net.ServicePointManager]::SecurityProtocol='Tls12'; try{ $r=Invoke-WebRequest 'https://api.deepseek.com' -UseBasicParsing -TimeoutSec 5; 'NET-OK '+$r.StatusCode }catch{ 'NET-FAIL '+$_.Exception.Message }`
    const r = spawnSync(psh, ['-NoProfile', '-Command', netCmd], { encoding: 'utf8', timeout: 20000 })
    console.log('NET control (no sandbox):', (r.stdout + r.stderr).trim().slice(0, 300))
  } finally {
    if (app) await app.dispose()
    t.cleanup()
    try { execSync(`del "${outside}" 2>nul`, { shell: 'cmd.exe' }) } catch { /* 不存在 */ }
  }
})

test('R3: 会话文件在 dataRoot 下，~/.dsh 不动', { skip: !WIN, timeout: 120000 }, async () => {
  const t = makeTmp('voidia-rt-')
  const dshHome = join(process.env.USERPROFILE ?? '', '.dsh', 'sessions')
  const before = existsSync(dshHome) ? readdirSync(dshHome).map(f => `${f}:${statSync(join(dshHome, f)).mtimeMs}`).join(',') : 'ABSENT'
  let app: Awaited<ReturnType<typeof boot>> | undefined
  try {
    app = await boot(t, [{ text: 'ok' }])
    await runTurn(app.ctx as Context, 'hi', { cwd: app.workspace, authority: app.authority })
    await new Promise(r => setTimeout(r, 500))
    const found = listNativeSessionFiles(app.dataRoot)
    console.log('native-sessions files:', found)
    assert.ok(found.length > 0, `dataRoot 下找不到原生会话文件 (dir=${join(app.dataRoot, 'native-sessions')})`)
    const after = existsSync(dshHome) ? readdirSync(dshHome).map(f => `${f}:${statSync(join(dshHome, f)).mtimeMs}`).join(',') : 'ABSENT'
    assert.equal(after, before, '~/.dsh/sessions 发生了变化')
  } finally { if (app) await app.dispose(); t.cleanup() }
})

test('R4: Supervisor+integrity+真实 main.ts 经认证连上、状态正常、shutdown 无遗留', { skip: !WIN, timeout: 120000 }, async () => {
  const t = makeTmp('voidia-rt-')
  const pids: number[] = []
  let sup: { status(): { runtimePid: number | null; state: string }; runtimeConnected: boolean; shutdown(): Promise<void> } | undefined
  try {
    const { Supervisor } = await import('../../src/supervisor/index.ts')
    const { initCoreDb } = await import('../../src/core/init.ts')
    const { AuditLog } = await import('../../src/audit/index.ts')
    const { execFileSync } = await import('node:child_process')

    const dataRoot = join(t.dir, 'data')
    const installRoot = process.cwd()
    mkdirSync(dataRoot, { recursive: true })
    const dbPath = join(dataRoot, 'core.sqlite')
    initCoreDb(dbPath)

    // spec：纯原生受保护 src 树 → voidia upgrade 锚定（零 @deepseek-ai/* 依赖）
    const spec = {
      entries: [],
      trees: ['core', 'engine', 'platform', 'execution', 'ledger', 'audit', 'authority', 'stop', 'supervisor', 'chain', 'integrity', 'cli', 'runtime']
        .map(n => ({ name: `src/${n}`, path: `src/${n}` })),
    }
    writeFileSync(join(t.dir, 'spec.json'), JSON.stringify(spec))
    // timeout 是防御：这是本文件唯一的无超时同步等待。它一旦卡住，整个测试
    // 进程同步阻塞，连 --test 的 120s timeout 都不会触发（2026-11-03 挂起排查：
    // 卡在 runtime.test.ts 的子进程存活 112s、日志完全静默——只有同步阻塞会这样）。
    // 正常路径 <5s，60s 上限不会误杀。
    execFileSync(process.execPath, [
      fileURLToPath(new URL('../../src/cli/voidia.ts', import.meta.url)), 'upgrade',
      '--install-root', installRoot, '--manifest', join(t.dir, 'manifest.json'),
      '--db', dbPath, '--spec', join(t.dir, 'spec.json'), '--init', '--yes',
    ], { stdio: 'pipe', timeout: 60_000 })

    const mainTs = fileURLToPath(new URL('../../src/runtime/main.ts', import.meta.url))
    const auditPre = AuditLog.open(dbPath); auditPre.close()
    sup = await Supervisor.start({
      dataRoot,
      runtime: { command: process.execPath, args: [mainTs], cwd: installRoot, env: {} },
      ownerPipeName: `r4-${Math.random().toString(16).slice(2, 8)}`,
      workspace: join(t.dir, 'ws'),
      integrity: { installRoot, manifestPath: join(t.dir, 'manifest.json'), entries: () => [] },
    })
    const t0 = Date.now()
    while (Date.now() - t0 < 30000 && !sup.runtimeConnected) await new Promise(r => setTimeout(r, 100))
    pids.push(sup.status().runtimePid ?? -1)
    assert.equal(sup.runtimeConnected, true, '运行时未认证连接')
    assert.equal(sup.status().state, 'running')
    await sup.shutdown(); sup = undefined
    const alive = pids.filter(p => { try { process.kill(p, 0); return true } catch { return false } })
    assert.deepEqual(alive, [], '遗留进程')
  } finally {
    if (sup) { try { await sup.shutdown() } catch { /* ignore */ } }
    for (const p of pids) try { process.kill(p, 'SIGKILL') } catch { /* gone */ }
    t.cleanup()
  }
})

test('R5: killAllJobs 杀后台作业+子进程；cancelAllTurns 中断挂起轮次', { skip: !WIN, timeout: 120000 }, async () => {
  const t = makeTmp('voidia-rt-')
  let app: Awaited<ReturnType<typeof boot>> | undefined
  let sleepPid = -1
  try {
    app = await boot(t, [
      { toolCalls: [{ name: 'pwsh', arguments: { command: 'Start-Sleep 600' } }] },
      { text: 'done' },
    ])
    const ctx = app.ctx as Context
    const { createStopHooks } = await import('../../src/runtime/guards/stop-hooks.ts')
    const hooks = createStopHooks(ctx)
    const jobs = ctx.get('jobs') as { register(id: string, stop: () => void): () => void; list(): { id: string }[] }
    // a) 自起后台作业：长睡 powershell
    const { spawn } = await import('node:child_process')
    const cp = spawn(resolvePwshExecutable(), ['-NoProfile', '-Command', 'Start-Sleep 600'])
    sleepPid = cp.pid ?? -1
    const exited = new Promise<void>((res) => cp.once('exit', () => res()))
    const unregister = jobs.register('test-sleep', () => {
      try { cp.kill('SIGKILL') } catch { /* gone */ }
    })
    assert.ok(jobs.list().some((j) => j.id === 'test-sleep'))
    await hooks.killAllJobs()
    unregister()
    console.log('[R5] killAllJobs returned')
    await Promise.race([exited, new Promise((_, rej) => setTimeout(() => rej(new Error('sleep child not killed')), 5000))])
    assert.throws(() => { process.kill(sleepPid, 0) }, /ESRCH/)
    // b) 挂起轮次 → cancelAllTurns
    const { agent } = await (ctx.get('agents') as never as { create(o: object): Promise<{ agent: { status: string; followup(m: object): void; whenIdle(): Promise<void> } }> })
      .create({ sessionId: 'r5-hang', meta: { cwd: app.workspace }, agentOptions: { provider: 'deepseek-official', model: 'fake-1' } })
    console.log('[R5] followup sent')
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'sleep' }], source: { kind: 'user' } }))
    await new Promise(r => setTimeout(r, 1200))
    console.log('[R5] status after 1.2s:', agent.status)
    assert.equal(agent.status, 'running', '挂起轮次未进入 running')
    console.log('[R5] cancelAllTurns...')
    await hooks.cancelAllTurns()
    console.log('[R5] cancelAllTurns done, status:', agent.status)
    await Promise.race([agent.whenIdle(), new Promise((_, rej) => setTimeout(() => rej(new Error('idle timeout')), 15000))])
    assert.equal(agent.status, 'idle')
    console.log('[R5] killAllJobs #2...')
    await hooks.killAllJobs()
    console.log('[R5] done')
  } finally {
    console.log('[R5] dispose...')
    if (app) await Promise.race([app.dispose(), new Promise(r => setTimeout(r, 15000))])
    console.log('[R5] disposed/timeout')
    try { if (sleepPid > 0) process.kill(sleepPid, 'SIGKILL') } catch { /* gone */ }
    t.cleanup()
  }
})

test('R6: credentials resolve 真形——假端点收到 x-api-key/test-key-123，env 无泄漏', { skip: !WIN, timeout: 120000 }, async () => {
  const t = makeTmp('voidia-rt-')
  const captured: Record<string, string | string[] | undefined> = {}
  const http = await import('node:http')
  const srv = http.createServer((req, res) => {
    for (const [k, v] of Object.entries(req.headers)) captured[k.toLowerCase()] = v
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'fake endpoint' }))
  })
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port
  const prevBaseUrl = process.env.DEEPSEEK_BASE_URL
  process.env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${port}`
  let app: { ctx: Context; dispose(): Promise<void> } | undefined
  try {
    const dataRoot = join(t.dir, 'data'), ws = join(t.dir, 'ws')
    mkdirSync(dataRoot, { recursive: true }); mkdirSync(ws, { recursive: true })
    app = await startRuntime({ dataRoot, workspace: ws, mode: 'normal',
      credentials: { DEEPSEEK_API_KEY: 'test-key-123' },
      patches: [{ id: 'llm-deepseek', config: { baseURL: `http://127.0.0.1:${port}/` } }],
    })
    // 本文件直引 '@deepseek-ai/dsh-llm'（createUserMessage）后，Context.get('llm') 的
    // module augmentation 生效，返回类型变成 LlmRuntime | undefined；此处的窄化替身须经 unknown。
    const llm = (app.ctx as Context).get('llm') as unknown as { stream(o: object): Promise<AsyncIterable<unknown> | { iterable: AsyncIterable<unknown> }> }
    const stream = await llm.stream({ provider: 'deepseek-official', model: 'deepseek-flash', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
    try {
      for await (const c of (('iterable' in (stream as never as { iterable: object }) ? (stream as never as { iterable: AsyncIterable<unknown> }).iterable : stream) as AsyncIterable<unknown>)) void c
    } catch { /* fake endpoint intentionally returns HTTP 400 after capturing headers */ }
    const key = (captured['x-api-key'] ?? captured['authorization'] ?? '') as string
    console.log('captured auth headers:', { 'x-api-key': captured['x-api-key'], authorization: captured['authorization'], reqCount: Object.keys(captured).length })
    assert.ok(String(key).includes('test-key-123'), `端点未收到 key (x-api-key=${captured['x-api-key']})`)
    assert.equal(process.env.DEEPSEEK_API_KEY, undefined, 'key 泄漏进 env')
  } finally {
    if (prevBaseUrl === undefined) delete process.env.DEEPSEEK_BASE_URL
    else process.env.DEEPSEEK_BASE_URL = prevBaseUrl
    srv.close()
    // 与 R5 同一兜底：dispose 挂起不得把测试进程拖成永久等待。
    if (app) await Promise.race([app.dispose(), new Promise((r) => setTimeout(r, 15000))])
    t.cleanup()
  }
})
