/**
 * P1-3：`/dispatch` 依赖组装（`buildDispatchDeps`）与斜杠命令接线。
 *
 * 评审缺口：`/dispatch` 只传了 ctx/authority/workspace/dataRoot/parentSessionId/provider/model，
 * 漏掉 `resolveWorkerRoute` / `onSessionRoute` / `gpuMutex` / `parentTurnStartedAtMs`，
 * 导致 worker 无视路由策略、路由未登记、本地路由不占 GPU 后台槽、超时不按父回合剩余预算裁剪。
 * 本文件钉两件事：
 * - DD1：组装函数把全部字段从配置搬进 `SpawnSubtaskDeps`（含 `parentTurnStartedAtMs` 改名映射）；
 * - DD2：`/dispatch` 斜杠命令端到端走通路由解析、路由登记、GPU 锁获取/释放、父回合起点读取与工具白名单。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Authority } from '../../src/authority/authority.ts'
import { runChat } from '../../src/cli/chat.ts'
import { buildDispatchDeps } from '../../src/runtime/execution/dispatch-deps.ts'
import type { LocalGpuMutex } from '../../src/runtime/execution/gpu-mutex.ts'
import type { WorkerRouteResolver } from '../../src/runtime/workers/worker-routing.ts'
import type { RuntimeContext as Context } from '../../src/runtime/boot/host-seam.ts'
import { makeTmp } from '../support/tmp.ts'
import { lines } from '../support/async-lines.ts'

function fakeGpuMutex(events: string[]): LocalGpuMutex {
  const stats = () => ({
    enabled: true,
    foregroundActive: 0,
    foregroundTurnActive: 0,
    backgroundActive: false,
    backgroundActiveCount: 0,
    backgroundSlots: 1,
    backgroundQueued: 0,
    backgroundDeferred: 0,
    backgroundCompleted: 0,
  })
  return {
    enabled: true,
    backgroundSlots: 1,
    isForegroundBusy: () => false,
    isForegroundTurnBusy: () => false,
    acquireForeground: () => () => {},
    acquireForegroundTurn: () => () => {},
    tryAcquireBackground: () => null,
    acquireBackground: async (label?: string) => {
      events.push(`acquire:${label ?? ''}`)
      return () => { events.push('release') }
    },
    stats,
  }
}

test('DD1 buildDispatchDeps 把配置全量搬进 SpawnSubtaskDeps 并映射 parentTurnStartedAtMs', () => {
  const ctx = { get: () => undefined }
  const authority = { tag: 'authority' }
  const gpuMutex = fakeGpuMutex([])
  const route: WorkerRouteResolver = () => ({
    target: 'local', provider: 'local-probe', model: 'local-model', isLocal: true, reason: 'test',
  })
  const onSessionRoute = () => {}
  const turnStartedAtMs = (sid: string): number | undefined => (sid === 's-main' ? 12345 : undefined)
  const allowedTools = ['read_file', 'write_file'] as const

  const deps = buildDispatchDeps({
    workspace: 'C:/ws',
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    resolveWorkerRoute: route,
    onSessionRoute,
    gpuMutex,
    turnStartedAtMs,
    allowedTools,
  }, { ctx, authority: authority as never, dataRoot: 'C:/data' }, 's-main')

  assert.equal(deps.ctx, ctx)
  assert.equal(deps.authority, authority)
  assert.equal(deps.workspace, 'C:/ws')
  assert.equal(deps.dataRoot, 'C:/data')
  assert.equal(deps.parentSessionId, 's-main')
  assert.equal(deps.provider, 'deepseek-official')
  assert.equal(deps.model, 'deepseek-flash')
  assert.equal(deps.resolveWorkerRoute, route)
  assert.equal(deps.onSessionRoute, onSessionRoute)
  assert.equal(deps.gpuMutex, gpuMutex)
  assert.equal(deps.parentTurnStartedAtMs?.('s-main'), 12345)
  assert.equal(deps.parentTurnStartedAtMs?.('other'), undefined)
  assert.deepEqual(deps.allowedTools, ['read_file', 'write_file'])

  // 未配置的可选钩子不落 undefined 键，最小调用方保持旧形状。
  const minimal = buildDispatchDeps(
    { workspace: 'C:/ws', provider: 'p', model: 'm' },
    { ctx, authority: authority as never, dataRoot: 'C:/data' },
    's1',
  )
  assert.deepEqual(Object.keys(minimal).sort(), ['authority', 'ctx', 'dataRoot', 'model', 'parentSessionId', 'provider', 'workspace'])
})

test('DD2 /dispatch 斜杠命令端到端：路由解析、路由登记、GPU 锁、父回合起点与工具白名单都生效', async () => {
  const t = makeTmp('voidia-dispatch-deps-')
  const ws = join(t.dir, 'ws')
  const data = join(t.dir, 'data')
  mkdirSync(ws, { recursive: true })
  mkdirSync(data, { recursive: true })
  const auth = Authority.open(t.db('core.sqlite'), { workspaceRoots: [ws], protectedRoots: [] })
  try {
    const created: Array<{ sessionId?: string; setup?: (agentCtx: { get(name: string): unknown }) => void; agentOptions?: { provider?: string; model?: string } }> = []
    const ctx = {
      get(name: string): unknown {
        if (name !== 'agents') return undefined
        return {
          async create(o: { sessionId?: string }): Promise<unknown> {
            const sid = String(o.sessionId ?? '')
            // runChat 起主会话也走 agents.create；这里只记录 worker（subtask-*）。
            if (sid.startsWith('subtask-')) created.push(o as (typeof created)[number])
            const dir = join(data, 'dsh-home', 'sessions', '--ws--', sid)
            mkdirSync(dir, { recursive: true })
            writeFileSync(join(dir, 'session.v4.jsonl'), JSON.stringify({
              type: 'assistant/message',
              seq: 1,
              data: { message: { content: [{ type: 'text', text: `摘要 ${sid}` }] } },
            }) + '\n')
            return {
              agent: { status: 'idle', followup(): void { /* noop */ } },
              dispose: async (): Promise<void> => { /* noop */ },
            }
          },
        }
      },
    } as unknown as Context

    const routeRequests: unknown[] = []
    const resolveWorkerRoute: WorkerRouteResolver = (req) => {
      routeRequests.push(req)
      return { target: 'local', provider: 'local-probe', model: 'local-model', isLocal: true, reason: 'DD2' }
    }
    const sessionRoutes: Array<[string, string, string]> = []
    const gpuEvents: string[] = []
    const turnReads: string[] = []
    const printed: string[] = []

    const r = await runChat({
      ctx,
      lines: lines('/dispatch 核对报告并汇总', '/exit'),
      out: (s) => printed.push(s),
      cwd: ws,
      dataRoot: data,
      sessionId: 'main-dd2',
      authority: auth,
      dispatch: {
        workspace: ws,
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        resolveWorkerRoute,
        onSessionRoute: (sid, provider, model) => sessionRoutes.push([sid, provider, model]),
        gpuMutex: fakeGpuMutex(gpuEvents),
        turnStartedAtMs: (sid) => { turnReads.push(sid); return undefined },
        allowedTools: ['read_file', 'write_file'],
      },
    })

    const text = printed.join('')
    assert.match(text, /分派完成（subtask-[A-Za-z0-9]+）/, `应报出 worker 会话，实际：${text}`)
    assert.equal(r.turns, 0, '分派不产生主会话回合')

    // 路由解析：与 voidia_subtask 同样的 analyst/general profile。
    assert.deepEqual(routeRequests, [{ profile: 'analyst', role: 'general' }])
    assert.equal(created.length, 1)
    assert.equal(created[0]?.agentOptions?.provider, 'local-probe', 'worker 应使用路由解析出的 provider')
    assert.equal(created[0]?.agentOptions?.model, 'local-model', 'worker 应使用路由解析出的 model')

    // 路由登记：worker 会话 id 与实际 provider/model 进入 RouteController。
    assert.equal(sessionRoutes.length, 1)
    assert.match(sessionRoutes[0]?.[0] ?? '', /^subtask-/)
    assert.equal(sessionRoutes[0]?.[1], 'local-probe')
    assert.equal(sessionRoutes[0]?.[2], 'local-model')

    // GPU 锁：本地路由 worker 占后台槽位一次并在收尾释放。
    assert.equal(gpuEvents.length, 2, `GPU 锁应获取再释放，实际：${gpuEvents.join(',')}`)
    assert.match(gpuEvents[0] ?? '', /^acquire:subtask:/)
    assert.equal(gpuEvents[1], 'release')

    // 父回合起点：以父会话 id 查询一次。
    assert.deepEqual(turnReads, ['main-dd2'])

    // 工具白名单：worker setup 把 restrict 收窄到配置的 allowedTools。
    const restricted: Array<{ allow: string[] }> = []
    created[0]?.setup?.({
      get: (name: string) => (name === 'tools'
        ? { restrict: (x: { allow: string[] }) => { restricted.push(x) } }
        : undefined),
    })
    assert.deepEqual(restricted, [{ allow: ['read_file', 'write_file'] }])
  } finally {
    auth.close()
    t.cleanup()
  }
})

test('DD3 入口接线守卫：两条 /dispatch 入口都经 buildDispatchDeps，不再内联缺字段的 dispatchTasks({...})', () => {
  const cliDir = join(import.meta.dirname, '..', '..', 'src', 'cli')
  const read = (name: string): string => readFileSync(join(cliDir, name), 'utf8')

  const chat = read('chat.ts')
  assert.match(chat, /dispatchTasks\(\s*buildDispatchDeps\(/, 'chat.ts 的 /dispatch 应经 buildDispatchDeps 组装依赖')
  assert.equal(
    (chat.match(/dispatchTasks\(/g) ?? []).length,
    1,
    'chat.ts 只应有一处分派调用（/dispatch 与 /dispatch --bg 分别走 dispatchTasks 与后台池）',
  )

  const serve = read('chat-serve.ts')
  assert.match(serve, /dispatchTasks\(\s*buildDispatchDeps\(/, 'chat-serve.ts 的 task.dispatch 应经 buildDispatchDeps 组装依赖')
  assert.match(serve, /buildOwnerDispatchConfig\(app,/, 'chat-serve.ts 的 worker 配置应取自运行时句柄（buildOwnerDispatchConfig）')
  assert.doesNotMatch(
    serve,
    /provider:\s*'deepseek-official',\s*\n\s*model:\s*process\.env\.VOIDIA_LLM_MODEL[^\n]*\n\s*\}\s*,\s*\[\{ task/,
    'chat-serve.ts 不应再把 task/workspace/provider/model 内联进 dispatchTasks',
  )

  const deps = read('owner-chat-deps.ts')
  assert.match(deps, /dispatch:\s*buildOwnerDispatchConfig\(app,/, 'buildOwnerChatDeps 的 dispatch 配置应走同一工厂')
})
