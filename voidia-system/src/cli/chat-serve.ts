/**
 * 所有者通道服务端入口（P2 的 D4）：起运行时 + 起命名管道 + 跑会话循环。
 *
 * ## 启动顺序是有意义的，不是风格
 *
 * 1. 生成随机管道名并 `listenPipe`（内部同步 listen）；
 * 2. **listen 成功之后**才把名字**原子**发布到 `<dataRoot>/terminal.endpoint`
 *    （写 `.tmp` 再 rename）。反过来先发布再监听，客户端会读到「存在但还没人听」
 *    的名字——轻则 ECONNREFUSED，重则在固定名的实现里连到抢注者。
 * 3. 退出顺序相反：先删 endpoint 再关管道。
 *
 * 随机名只解决「发布瞬间被抢注」，不是安全边界：endpoint 文件在数据根下，而
 * 沙箱可读数据根（H3 实测），所以读到名字就能连。P2 的安全只有 T1 验的
 * 完整性隔离这一道。
 *
 * ## deps.out 必须接到管道
 *
 * chat.ts 里宿主输出（/tasks 回显、批准结果、用法提示）走 `deps.out`，
 * 模型文本走 `onAssistantDelta`（A1 已分流，二者互斥）。不接 out 的话，
 * 所有宿主回显都会打进服务端进程的 stdout，分离客户端看不到——
 * 而这不会让任何断言变红。
 */
import { formatUnknownError } from '../core/error-text.ts'
import { resolveDataStorePath } from '../core/data-stores.ts'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { connectControl, StopController, type RuntimeStopLevel } from '../stop/index.ts'
import { createStopHooks } from '../runtime/guards/stop-hooks.ts'
import { Ledger } from '../ledger/index.ts'
import { AuditLog } from '../audit/index.ts'
import { loadApiKey } from './secret.ts'
import { startRuntime } from '../runtime/start.ts'
import { runChat, describeOpenTasks } from './chat.ts'
import { buildOwnerChatDeps, buildOwnerDispatchConfig } from './owner-chat-deps.ts'
import {
  OWNER_ENDPOINT_FILE, ownerMutateErrorPush, ownerTermPipeName, queryErrorPush,
  type OwnerMutateRequest, type OwnerMutateResultPush, type QueryRequest, type QueryResultPush,
  type QueryArgs, type QueryWhat,
  type VoiceBargeInRequest,
} from '../runtime/owner-protocol.ts'
import { createTerminalServer, attachToolFeed, serveBanner } from '../runtime/owner/terminal-server.ts'
import { createOwnerQuery } from '../runtime/owner/owner-query.ts'
import { createOwnerMutate, type OwnerMutateAgentRegistry } from '../runtime/owner/owner-mutate.ts'
import { mutateError } from '../runtime/owner/owner-mutate-args.ts'
import { recordTaskOutcomeFeedback } from '../runtime/cognition/task-outcome-feedback.ts'
import { executeOwnerCleanVerify, parseCleanVerifyArg } from '../runtime/workers/owner-clean-verify.ts'
import { checkCostGate } from '../cost/gate.ts'
import { dispatchTasks } from '../runtime/execution/dispatcher.ts'
import { buildDispatchDeps } from '../runtime/execution/dispatch-deps.ts'
import {
  createPersonaChannelManager,
  registerPersonaWorkBridgeProvider,
  type ChannelAgentLike,
  type ChannelAgentRegistryLike,
} from '../runtime/owner/persona-channels.ts'
import type { QueryAgentRegistry } from '../runtime/owner/owner-query.ts'
import { applyProfileEnv } from '../runtime/providers/model-profile.ts'
import { ensureLocalBackend, ensureAndWaitForLocalBackend } from '../runtime/providers/local-backend.ts'
import { heartbeatTransitionMessage } from '../runtime/providers/model-probe.ts'
import { installServeFileLogger } from '../runtime/owner/serve-log.ts'
import {
  resolveOwnerV2Enabled,
  startOwnerV2Production,
  type OwnerV2ProductionHandle,
} from '../runtime/native/owner-v2-production.ts'
import { readVoidiaEnv } from '../core/env-compat.ts'
import { isResumableNativeSession } from '../runtime/cognition/session-table.ts'

const dataRoot = readVoidiaEnv(process.env, 'VOIDIA_DATA_ROOT')
const workspace = readVoidiaEnv(process.env, 'VOIDIA_WORKSPACE')
if (!dataRoot || !workspace) {
  console.error('prts chat:serve: 需要 VOIDIA_DATA_ROOT / VOIDIA_WORKSPACE 两个环境变量')
  process.exit(2)
}

// K3 控制管道：被 Supervisor 拉起时必须先于任何子进程派生（含 loadApiKey 的凭据查询与 startRuntime）
// 调用 connectControl，读即删 VOIDIA_CONTROL_PIPE / VOIDIA_CONTROL_TOKEN 防子进程继承；裸跑时跳过。
let stopImpl: ((level: RuntimeStopLevel) => Promise<unknown>) | null = null
let stopRequestedBeforeReady = false
const control = readVoidiaEnv(process.env, 'VOIDIA_CONTROL_PIPE')
  ? await connectControl({
    onStop: async (level) => {
      if (stopImpl !== null) return stopImpl(level)
      if (level === 'S2') stopRequestedBeforeReady = true
      const dbPath = resolveDataStorePath(dataRoot, 'core.sqlite')
      if (!existsSync(dbPath)) {
        return { level, durationMs: 0, stoppedTasks: [], failures: [] }
      }
      const ledger = Ledger.open(dbPath)
      const audit = AuditLog.open(dbPath)
      try {
        const hooks = { stopSpeech: async () => {}, cancelAllTurns: async () => {}, killAllJobs: async () => {} }
        return await new StopController({ hooks, ledger, audit }).stop(level)
      } finally {
        ledger.close()
        audit.close()
      }
    },
  })
  : undefined

const serveLogger = installServeFileLogger({ dataRoot, attachConsoleError: true })

// 模型后端 profile（桌面端可切）：**只在 profile 文件存在时**接管环境变量。
// 手动调试（`DEEPSEEK_BASE_URL=... node src/cli/chat-serve.ts`）不会被默认预设默默覆盖。
const activeProfile = applyProfileEnv(dataRoot)
/** 首轮等就绪的入口：只在刚拉起（或另一活实例正在拉起）时提供，否则首轮不额外探测。 */
let awaitBackendReady: (() => Promise<{ ready: boolean; detail: string }>) | undefined
if (activeProfile !== undefined) {
  console.error(`voidia chat:serve — 模型：${activeProfile.label}（窗口 ${activeProfile.contextWindow}）`)
  // 本地预设的自动拉起：端点不可达且 profile 配了 startCommand 时派生启动进程。
  // 必须先于这里完成 connectControl（上方），且忘掉「已就绪」的情况（不重复拉起）。
  // 后端在 Voidia 的 kill-on-close Job 内：Voidia 退出即随之停止（见 local-backend.ts 文件头）。
  const lockPath = join(dataRoot, 'local-backend.start.lock')
  const ensured = await ensureLocalBackend(activeProfile, {
    lockPath,
    log: (line) => console.error(line),
  })
  if (ensured.action === 'started' || ensured.action === 'starting') {
    // 启动自检那句「模型后端不可达…发消息会一直等到回合超时」在这里是误导（我们自己刚拉起，
    // 正在加载），让 preflight 改打「加载中」。
    process.env.VOIDIA_LOCAL_BACKEND_STARTING = '1'
    console.error(`voidia chat:serve — ${ensured.action === 'started' ? '已拉起本地模型后端' : '本地模型后端正由另一实例拉起'}（加载约 20–120s；首条消息会等它就绪；Voidia 退出时模型随之停止）`)
  }
  if (activeProfile.startCommand !== undefined && activeProfile.startCommand.length > 0 && activeProfile.baseUrl !== '') {
    const profile = activeProfile
    awaitBackendReady = () => ensureAndWaitForLocalBackend(profile, {
      lockPath,
      log: (line) => {
        console.error(line)
        term.pushHostOutput(line + '\n')
      },
    })
  }
}

const loaded = loadApiKey({
  target: 'Voidia/DeepSeek',
  keyFile: join(dataRoot, 'secrets', 'deepseek.key'),
  envName: 'DEEPSEEK_API_KEY',
})
for (const warning of loaded.warnings) console.error(`voidia chat:serve: ${warning}`)
const credentials: { DEEPSEEK_API_KEY?: string } | undefined =
  loaded.key === undefined ? undefined : { DEEPSEEK_API_KEY: loaded.key }

const endpointPath = join(dataRoot, OWNER_ENDPOINT_FILE)
const tmpPath = `${endpointPath}.tmp`
const pipeName = ownerTermPipeName()

// 1) 先监听。listen 失败（如偶然撞名）直接抛错退出——不重试到悄悄改名。
// 只读查询的处理器要等 runtime 起来才有数据源，所以先留槽：就绪前一律回
// unavailable（不是 error——客户端会把无 id 的 error 判成「不支持 query」并永久停用）。
let handleQuery: ((req: QueryRequest) => Promise<QueryResultPush>) | undefined
let handleMutate: ((req: OwnerMutateRequest) => Promise<OwnerMutateResultPush>) | undefined
let handleVoiceBargeIn: ((req: VoiceBargeInRequest) => void | Promise<void>) | undefined
const term = createTerminalServer(pipeName, {
  onQuery: (req) => handleQuery === undefined
    ? Promise.resolve(queryErrorPush(req.id, req.what, 'unavailable', '运行时尚未就绪'))
    : handleQuery(req),
  onMutate: (req) => handleMutate === undefined
    ? Promise.resolve(ownerMutateErrorPush(req.id, req.op, 'unavailable', '运行时尚未就绪'))
    : handleMutate(req),
  onVoiceBargeIn: (req) => handleVoiceBargeIn?.(req),
})

// 2) 再原子发布。写 .tmp 再 rename，读方要么看不到文件、要么看到完整内容。
mkdirSync(dataRoot, { recursive: true })
writeFileSync(tmpPath, JSON.stringify({ pipe: pipeName, pid: process.pid, startedAt: Date.now() }), 'utf8')
renameSync(tmpPath, endpointPath)
console.error(`voidia chat:serve — 端点已发布：${endpointPath}`)
console.error(serveBanner(pipeName))

const app = await startRuntime({
  dataRoot,
  workspace,
  mode: 'normal',
  credentials,
})
console.error(`voidia chat:serve — 引擎：${app.engine}（Voidia Native Engine）`)

// K3 完整停机钩子：复用已打开的 app.ledger / app.authority.auditLog（不重开第二句柄）；
// 收到 S2 时同步关闭命名管道，让主循环退出并走完 finally（删端点 + 关 Owner v2 + app.dispose）。
const runtimeStopController = new StopController({
  hooks: createStopHooks(app.ctx),
  ledger: app.ledger,
  audit: app.authority.auditLog,
})
stopImpl = async (level) => {
  const report = await runtimeStopController.stop(level)
  if (level === 'S2') term.close()
  return report
}
if (stopRequestedBeforeReady) term.close()

// 服务端会话 id：同一进程内多次 accept 共用它（重连沿用同一个会话与 agent），
// 但**跨进程不能复用**。Windows 会快速回收 pid，「上次 serve 被杀、下次拿到同一个
// pid」时固定 id 会直接撞上 dsh 持久化的 SessionAlreadyExistsError——实测 serve
// 启动即崩、客户端连上就被断开，且 stdio 是 ignore，日志里什么都看不到。
// 加启动时间戳保证跨进程唯一；同进程内它仍是常量。
const serveSessionId = readVoidiaEnv(process.env, 'VOIDIA_SESSION_ID') ?? `voidia-serve-${process.pid}-${Date.now().toString(36)}`
// 当前会话可变（`/switch` `/new` 或双人格独立频道切换），所以传取值函数而不是值。
let currentSessionId = serveSessionId
let v1ClientActive = false
let activeExternalSwitch: ((agent: { status: string; followup(m: unknown): void; cancel?(c: unknown): void }, sessionId: string) => void) | undefined
let pendingExternalSwitch: { agent: { status: string; followup(m: unknown): void; cancel?(c: unknown): void }; sessionId: string } | undefined
let sessionNewSeq = 0

// Owner Protocol v2 生产接线（默认 Native 开启，VOIDIA_OWNER_V2=0 可关，VOIDIA_ENGINE=dsh 自动跳过）：
// 预建初始主会话以便纯 Owner v2 客户端在无 v1 连接时即可握手、订阅和提交回合；v1 连入后无缝复用同会话。
let ownerV2: OwnerV2ProductionHandle | undefined
if (resolveOwnerV2Enabled(app.engine)) {
  app.authority.registerPrimarySession(serveSessionId)
  const agentsSvc = app.ctx.get('agents') as {
    get?(id: string): unknown
    create?(opts: {
      sessionId: string
      meta: { cwd: string }
      agentOptions: { provider: string; model: string }
    }): Promise<unknown>
  } | undefined
  if (agentsSvc?.get?.(serveSessionId) === undefined && typeof agentsSvc?.create === 'function') {
    await agentsSvc.create({
      sessionId: serveSessionId,
      meta: { cwd: workspace },
      agentOptions: {
        provider: 'deepseek-official',
        model: readVoidiaEnv(process.env, 'VOIDIA_LLM_MODEL') ?? 'deepseek-flash',
      },
    })
  }
  ownerV2 = startOwnerV2Production({
    app,
    dataRoot,
    stopController: runtimeStopController,
    onStopS2: () => term.close(),
    hasExternalApprovalOwner: () => v1ClientActive,
    // v2.1 turn.submit 附件：用与 v1 同一工作区/路径域收敛，经 native agent facade 送入多模态内容。
    workspace,
    // v2.1 薄封套：与 v1 共用同一个 owner-query / owner-mutate 处理器实例。
    // 处理器在运行时就绪后才赋值，因此闭包按调用时取值；就绪前统一回 unavailable。
    domain: {
      query: async (what, args) => {
        const handler = handleQuery
        if (handler === undefined) return { ok: false, code: 'unavailable', message: '运行时尚未就绪' }
        const result = await handler({
          type: 'query',
          id: 'owner-v2-domain-query',
          what: what as QueryWhat,
          ...(args === undefined ? {} : { args: args as QueryArgs }),
        })
        return result.ok
          ? { ok: true, data: result.data }
          : { ok: false, code: result.error.code, message: result.error.message }
      },
      mutate: async (op, args) => {
        const handler = handleMutate
        if (handler === undefined) return { ok: false, code: 'unavailable', message: '运行时尚未就绪' }
        const result = await handler({
          type: 'owner/mutate',
          id: 'owner-v2-domain-mutate',
          op,
          ...(args === undefined ? {} : { args }),
        })
        return result.ok
          ? { ok: true, data: result.data, receipt: result.receipt }
          : { ok: false, code: result.error.code, message: result.error.message }
      },
    },
    // v2.1 会话控制：v1 正在使用同一会话槽位时拒绝切换，避免两个入口的 currentSessionId 漂移。
    // 纯 v2 时与 v1 `/switch` `/new` 同义：只切默认会话/新建主人格会话，不新增或放宽任何授权。
    sessionControl: {
      canResume: (sessionId) => isResumableNativeSession(dataRoot, sessionId, workspace),
      switch: async (sessionId) => {
        if (v1ClientActive) return { ok: false, code: 'conflict', message: 'v1 客户端正在使用会话，暂不能切换' }
        if (sessionId === currentSessionId) return { ok: true, switched: false }
        const agentsSvc = app.ctx.get('agents') as {
          get?(id: string): unknown
          resume?(opts: {
            resumeSessionId: string
            meta: { cwd: string }
            agentOptions: { provider: string; model: string }
          }): Promise<unknown>
        } | undefined
        if (agentsSvc?.get?.(sessionId) === undefined) {
          if (!isResumableNativeSession(dataRoot, sessionId, workspace) || typeof agentsSvc?.resume !== 'function') {
            return { ok: false, code: 'session-not-visible', message: `没有可恢复会话 ${sessionId}` }
          }
          let registeredScope = false
          if (!app.authority.hasSessionScope(sessionId)) {
            try {
              app.authority.registerPrimarySession(sessionId)
              registeredScope = true
            } catch (error) {
              return { ok: false, code: 'internal', message: formatUnknownError(error) }
            }
          }
          try {
            await agentsSvc.resume({
              resumeSessionId: sessionId,
              meta: { cwd: workspace },
              agentOptions: {
                provider: 'deepseek-official',
                model: readVoidiaEnv(process.env, 'VOIDIA_LLM_MODEL') ?? 'deepseek-flash',
              },
            })
          } catch (error) {
            if (registeredScope) {
              try { app.authority.releaseSession(sessionId) } catch { /* 释放失败不掩盖主错误 */ }
            }
            return { ok: false, code: 'session-not-visible', message: `恢复会话失败：${formatUnknownError(error)}` }
          }
        }
        if (!app.authority.hasSessionScope(sessionId)) {
          try {
            app.authority.registerPrimarySession(sessionId)
          } catch (error) {
            return { ok: false, code: 'internal', message: formatUnknownError(error) }
          }
        }
        currentSessionId = sessionId
        personaChannels?.recordSessionChange(sessionId)
        return { ok: true, switched: true }
      },
      create: async () => {
        if (v1ClientActive) return { ok: false, code: 'conflict', message: 'v1 客户端正在使用会话，暂不能新建' }
        const agentsSvc = app.ctx.get('agents') as {
          get?(id: string): unknown
          create?(opts: {
            sessionId: string
            meta: { cwd: string }
            agentOptions: { provider: string; model: string }
          }): Promise<unknown>
        } | undefined
        if (typeof agentsSvc?.create !== 'function') {
          return { ok: false, code: 'unavailable', message: '当前运行时未提供会话创建服务' }
        }
        let newId = ''
        do {
          sessionNewSeq += 1
          newId = `voidia-chat-${Date.now().toString(36)}-${sessionNewSeq}`
        } while (agentsSvc.get?.(newId) !== undefined)
        try {
          app.authority.registerPrimarySession(newId)
        } catch (error) {
          return { ok: false, code: 'internal', message: formatUnknownError(error) }
        }
        try {
          await agentsSvc.create({
            sessionId: newId,
            meta: { cwd: workspace },
            agentOptions: {
              provider: 'deepseek-official',
              model: readVoidiaEnv(process.env, 'VOIDIA_LLM_MODEL') ?? 'deepseek-flash',
            },
          })
        } catch (error) {
          try { app.authority.releaseSession(newId) } catch { /* 释放失败不掩盖主错误 */ }
          return { ok: false, code: 'internal', message: formatUnknownError(error) }
        }
        currentSessionId = newId
        personaChannels?.recordSessionChange(newId)
        return { ok: true, sessionId: newId }
      },
    },
  })
  console.error(`voidia chat:serve — Owner v2 端点已发布：${ownerV2.endpointPath ?? ownerV2.pipeName}`)
}

/**
 * 双通道状态补丁：v1 保持原样；Owner v2 追加为可回放的 `state.patch` 事件。
 * 补丁本身仍是 owner-mutate 的旁路产物——v2 只做传输，不重造状态机。
 */
function broadcastStatePatch(patch: Parameters<typeof term.pushStatePatch>[0]): void {
  term.pushStatePatch(patch)
  try {
    ownerV2?.recordStatePatch(currentSessionId, {
      domain: patch.domain,
      op: patch.op,
      patch: patch.patch,
      receipt: patch.receipt,
      ts: patch.ts,
    })
  } catch (error) {
    console.error(`voidia chat:serve — Owner v2 state.patch 失败：${formatUnknownError(error)}`)
  }
}

const personaChannels = app.persona === undefined
  ? undefined
  : createPersonaChannelManager({
      persona: app.persona,
      agents: app.ctx.get('agents') as ChannelAgentRegistryLike,
      authority: app.authority,
      ledger: app.ledger,
      workspace,
      provider: 'deepseek-official',
      model: () => readVoidiaEnv(process.env, 'VOIDIA_LLM_MODEL') ?? 'deepseek-flash',
      initialSessionId: serveSessionId,
      currentSessionId: () => currentSessionId,
      bindSessionPersona: app.bindSessionPersona,
      applyExternalSwitch: (nextAgent: ChannelAgentLike, nextSid: string) => {
        const cast = nextAgent as { status: string; followup(m: unknown): void; cancel?(c: unknown): void }
        if (activeExternalSwitch !== undefined) {
          pendingExternalSwitch = undefined
          activeExternalSwitch(cast, nextSid)
        } else {
          pendingExternalSwitch = { agent: cast, sessionId: nextSid }
          currentSessionId = nextSid
        }
      },
      onSessionIdChanged: (nextSid: string) => {
        currentSessionId = nextSid
      },
    })

// M4-1：切频道后下一条消息把只读工作态势（≤300 字）经 ephemeral provider 注入一次；
// 只读共享任务账本，不读人格私域记忆、不写库、不改 grant。
const unregisterPersonaBridge = personaChannels === undefined
  ? undefined
  : registerPersonaWorkBridgeProvider(app.nativeProviders, (sid) => personaChannels.takeWorkBridge(sid))

// M3：工具活动上通道——UI 侧的活动流水（桌面客户端与 chat:remote 都能看到
// 模型调用的是哪个工具）。纯观测，不进入守卫/审批路径；按当前主会话过滤避免后台/时钟串台。
const detachToolFeed = attachToolFeed(app.ctx, term, { sessionIdFilter: () => currentSessionId })
const offActionCards = app.backgroundActors.onActionCard((card) => {
  term.pushActionCard(card)
  ownerV2?.emitUi({ type: 'action.card', ...card })
})
const offExploreActionCards = app.explorationRunner?.onActionCard((card) => {
  term.pushActionCard(card)
  ownerV2?.emitUi({ type: 'action.card', ...card })
})
const offExploreProgress = app.explorationRunner?.onProgress((ev) => {
  term.pushRunProgress(ev)
  ownerV2?.emitUi({ type: 'run.progress', ...ev })
})

// 只读查询（桌面端任务 / 会话 / 记忆 / 意图页）：处理器与 terminal-pipe 的 rig 共用
// 同一实现（owner-query.ts）——「测试与入口同构」靠共用代码保证，不靠两边对齐。
const { modelProviders } = app.ctx.get('credentials') as { modelProviders: import('../runtime/providers/model-providers.ts').ModelProviders }
const queryLlm = app.ctx.get('llm') as {
  resolveModelInfo?: (provider: string, model: string) => Promise<{ context?: { contextWindow?: number } } | undefined>
} | undefined
handleQuery = createOwnerQuery({
  authority: app.authority,
  policyStore: app.policyStore,
  permissions: app.resolvedConfig.config.permissions,
  tools: app.resolvedConfig.config.tools,
  envOverrides: app.resolvedConfig.envOverrides,
  surfaceProfile: app.resolvedConfig.config.tools.surface,
  toolNames: () => [...app.toolNames, ...app.mcpToolNames],
  modelProviders,
  resolveModelWindow: async (provider, model) => (await queryLlm?.resolveModelInfo?.(provider, model))?.context?.contextWindow,
  ledger: app.ledger,
  draftTaskForSession: (sid) => app.draftTaskForSession(sid),
  memory: app.memory,
  sessionsRoot: join(dataRoot, 'dsh-home', 'sessions'),
  agents: app.ctx.get('agents') as QueryAgentRegistry | undefined,
  currentSessionId: () => currentSessionId,
  sandboxModeFor: app.sandboxModeFor,
  silenceBudget: app.silenceBudget,
  priestessNotes: app.priestessNotes,
  metaAssets: app.metaAssets,
  devices: app.devices,
  closureSentinel: app.closureSentinel,
  persona: app.persona,
  ...(personaChannels === undefined ? {} : { personaChannels: () => personaChannels.channelsSnapshot() }),
  dataRoot,
  workspace,
  kb: app.kb,
  emotion: app.emotion,
  cost: app.cost,
  costCap: app.costCap,
  backgroundActors: app.backgroundActors,
  ...(app.explorationRunner === undefined ? {} : { explorationRunner: app.explorationRunner }),
  ...(app.explorationStore === undefined ? {} : { explorationStore: app.explorationStore }),
  ...(app.teamBoard === undefined ? {} : { teamBoard: app.teamBoard }),
  ...(app.episodes === undefined ? {} : { episodes: app.episodes }),
  ...(app.skills === undefined ? {} : { skills: app.skills }),
  ...(app.evolutionScheduler === undefined ? {} : { evolutionScheduler: app.evolutionScheduler }),
  routeController: app.routeController,
  plugins: app.plugins,
  ...(app.hostBridges === undefined ? {} : { hostBridges: app.hostBridges }),
  mcp: app.mcp,
  workspaceUndo: app.workspaceUndo,
  modelBackendHealth: () => app.modelBackendHealth.snapshot(),
})
// `/dispatch` 的 worker 配置与 v1 斜杠同源：路由解析、路由登记、GPU 容量锁、
// 父回合起点与子任务工具白名单都从运行时句柄带入（与 voidia_subtask 工具一致）。
const ownerDispatchConfig = buildOwnerDispatchConfig(app, {
  workspace,
  provider: 'deepseek-official',
  model: readVoidiaEnv(process.env, 'VOIDIA_LLM_MODEL') ?? 'deepseek-flash',
})
handleMutate = createOwnerMutate({
  modelProviders,
  ledger: app.ledger,
  memory: app.memory,
  kb: app.kb,
  persona: app.persona,
  skills: app.skills,
  emotion: app.emotion,
  silenceBudget: app.silenceBudget,
  authority: app.authority,
  auditLog: app.authority.auditLog,
  priestessNotes: app.priestessNotes,
  metaAssets: app.metaAssets,
  devices: app.devices,
  agents: app.ctx.get('agents') as OwnerMutateAgentRegistry | undefined,
  // `/dispatch` 的 v2 薄封套：与 v1 斜杠共用 dispatchTasks、依赖组装与费用闸门。
  dispatchTask: async (task, taskId) => {
    const gate = checkCostGate(app.cost, app.costCap)
    if (!gate.ok) throw mutateError('conflict', gate.message ?? '费用闸门未通过，分派已取消')
    return dispatchTasks(
      buildDispatchDeps(
        ownerDispatchConfig,
        { ctx: app.ctx, authority: app.authority, dataRoot },
        currentSessionId,
      ),
      [{ task, ...(taskId === undefined ? {} : { taskId }) }],
    )
  },
  backgroundActors: app.backgroundActors,
  workspaceUndo: app.workspaceUndo,
  draftTaskForSession: (sid) => app.draftTaskForSession(sid),
  costBlocked: () => {
    const gate = checkCostGate(app.cost, app.costCap)
    return gate.ok ? undefined : (gate.message ?? '费用闸门未通过')
  },
  ...(app.clock === undefined ? {} : { clock: app.clock }),
  // `/verify-clean` 的 v2 薄封套：与 v1 斜杠共用解析与执行核心（同源，不另写一套）。
  verifyClean: async ({ raw, sessionId }) => {
    const parsed = parseCleanVerifyArg(raw, workspace)
    if (!parsed.ok) return { ok: false, code: 'bad-request', message: parsed.message }
    return executeOwnerCleanVerify(
      {
        ctx: app.ctx,
        authority: app.authority,
        ledger: app.ledger,
        workspace,
        dataRoot,
        parentSessionId: sessionId,
        provider: ownerDispatchConfig.provider,
        model: ownerDispatchConfig.model,
        costBlocked: () => !checkCostGate(app.cost, app.costCap).ok,
        onRuling: (taskId, kind, reason) => {
          try { app.metaAssetInjection?.recordTaskOutcome(taskId, kind === 'accept', sessionId) } catch { /* 归因失败不影响裁决 */ }
          try { app.episodeRecorder?.finalizeTaskOutcome(taskId, kind === 'accept' ? 'pass' : 'fail') } catch { /* 黑匣子收敛失败不影响裁决 */ }
          recordTaskOutcomeFeedback({
            ledger: app.ledger,
            ...(app.memory === undefined ? {} : { memory: app.memory }),
            ...(app.skills === undefined ? {} : { skills: app.skills }),
            ...(app.emotion === undefined ? {} : { emotion: app.emotion }),
          }, taskId, kind, reason)
        },
      },
      parsed.value,
    )
  },
  ...(app.explorationRunner === undefined ? {} : { explorationRunner: app.explorationRunner }),
  ...(app.explorationStore === undefined ? {} : { explorationStore: app.explorationStore }),
  ...(app.metaAssetInjection === undefined ? {} : { metaAssetInjection: app.metaAssetInjection }),
  ...(app.episodeRecorder === undefined ? {} : { episodeRecorder: app.episodeRecorder }),
  ...(app.episodes === undefined ? {} : { episodes: app.episodes }),
  ...(app.runEvolutionReflect === undefined ? {} : { runEvolutionReflect: app.runEvolutionReflect }),
  ...(app.runL3Draft === undefined ? {} : { runL3Draft: app.runL3Draft }),
  routeController: app.routeController,
  plugins: app.plugins,
  mcp: app.mcp,
  workspace,
  dataRoot,
  currentSessionId: () => currentSessionId,
  ...(personaChannels === undefined ? {} : { switchPersonaChannel: (preset: string) => personaChannels.switchChannel(preset) }),
  onPatch: (p) => {
    broadcastStatePatch(p)
    if (p.op === 'task.accept' && ownerV2 !== undefined) {
      const task = (p.patch as { task?: { id?: string; revision?: number; phase?: string; sessionId?: string | null } } | undefined)?.task
      if (task?.id && task.phase === 'done' && typeof task.revision === 'number') {
        ownerV2.recordTaskVerified(task.sessionId ?? currentSessionId, {
          taskId: task.id,
          revision: task.revision,
          verifiedBy: 'owner',
        })
      }
    }
  },
  onReceipt: (sid, r) => app.ownerUiReceipts.enqueue(sid, r),
})
// 自动升云/回落或 CLI `/route` 变更当前会话路由时，实时向桌面端广播 model state/patch
// （`owner-mutate` 来源已由上方 `onPatch` 广播，这里跳过防重复）。
const offRouteChange = app.routeController.onChange((ev) => {
  if (ev.source === 'owner-mutate') return
  if (ev.sessionId !== currentSessionId) return
  broadcastStatePatch({
    domain: 'model',
    op: 'model.route',
    patch: { model: ev.snapshot.model, routing: ev.snapshot },
    receipt: ev.notice,
    ts: Date.now(),
  })
})
const offBackendHealth = app.modelBackendHealth.onTransition((ev) => {
  const msg = heartbeatTransitionMessage(ev)
  if (msg !== null) {
    console.error(msg)
    term.pushHostOutput(msg + '\n')
  }
  if (ev.to === 'down' || ev.to === 'up') {
    broadcastStatePatch({
      domain: 'model',
      op: 'model.health',
      patch: { backendHealth: ev.snapshot },
      receipt: msg ?? `本地模型后端状态：${ev.to}`,
      ts: ev.at,
    })
  }
})
handleVoiceBargeIn = (req) => {
  const sid = req.sessionId ?? currentSessionId
  if (sid === '') return
  const res = app.voiceBridge.bargeIn({
    sessionId: sid,
    spokenOffset: req.spokenOffset,
    turnId: req.turnId,
    userUtterance: req.userUtterance,
  })
  term.pushVoiceState(res.sessionId, 'interrupted', res.spokenOffset, res.turnId)
}
// 进程信号才整体退出；客户端断开不是退出理由（客户端寿命与运行时寿命解耦）。
process.on('SIGINT', () => term.close())
process.on('SIGTERM', () => term.close())

let exitCode = 0
try {
  const hint = describeOpenTasks(app.ledger)
  if (hint !== '') term.pushHostOutput(hint + '\n')

  for (;;) {
    const lines = await term.accept()
    if (lines === undefined) break
    v1ClientActive = true
    term.pushHostOutput('prts — 已连接。输入消息开始对话；/exit 断开连接（服务端继续运行）。\n')
    let result: { turns: number }
    try {
      result = await runChat(buildOwnerChatDeps({
        app,
        term,
        // 宿主回显接到管道（显式传，不在 builder 里由 term 反推）。
        out: (text) => term.pushHostOutput(text),
        lines,
        sessionId: currentSessionId,
        workspace,
        dataRoot,
        // Wave 3 分派器与 start.ts 的 createSubtaskTool 同一取法：跟随
        // VOIDIA_LLM_MODEL，不硬编码官方模型名。
        provider: 'deepseek-official',
        model: readVoidiaEnv(process.env, 'VOIDIA_LLM_MODEL') ?? 'deepseek-flash',
        ...(awaitBackendReady === undefined ? {} : { awaitBackendReady }),
        // 只读查询的 boundTaskId 与频道槽位要跟着当前会话走。
        onSessionChange: (id) => {
          currentSessionId = id
          personaChannels?.recordSessionChange(id)
        },
        onExternalSwitchRegister: (fn) => {
          activeExternalSwitch = fn
          if (fn !== undefined && pendingExternalSwitch !== undefined) {
            const pending = pendingExternalSwitch
            pendingExternalSwitch = undefined
            fn(pending.agent, pending.sessionId)
          }
        },
        ...(personaChannels === undefined ? {} : {
          switchPersonaChannel: async (preset: string) => {
            const switched = await personaChannels.switchChannel(preset)
            const receipt = switched.created
              ? `已切入「${switched.active}」独立频道（新建会话 ${switched.sessionId}）`
              : `已切入「${switched.active}」独立频道（会话 ${switched.sessionId}）`
            broadcastStatePatch({
              domain: 'persona',
              op: 'persona.switch',
              patch: switched,
              receipt,
              ts: Date.now(),
            })
            return switched
          },
        }),
      }))
    } finally {
      v1ClientActive = false
    }
    console.error(`voidia chat:serve — 本代会话结束，共 ${result.turns} 轮；等待下一个客户端`)
    // `/exit` 或客户端断开都只结束本代：断开当前连接（幂等），回到 accept。
    term.endSession()
  }
} catch (error) {
  exitCode = 1
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error))
} finally {
  // 3) 退出顺序与启动相反：先撤端点（Owner v2 + v1），再摘钩子关管道，最后释放运行时。
  ownerV2?.close()
  unregisterPersonaBridge?.()
  try { rmSync(endpointPath, { force: true }) } catch { /* 已被删 */ }
  detachToolFeed()
  offRouteChange()
  offBackendHealth()
  offActionCards()
  offExploreActionCards?.()
  offExploreProgress?.()
  term.close()
  if (readVoidiaEnv(process.env, 'VOIDIA_DISTILL_ON_EXIT') !== '0') {
    const toDistill = personaChannels?.activeSessionIds() ?? [currentSessionId]
    for (const sid of toDistill) {
      try {
        const row = await app.distillSessionCards(sid)
        if (row !== undefined && row.error === undefined && row.preferencesAdded + row.statesAdded > 0) {
          console.error(
            `voidia chat:serve — 退出前蒸馏会话卡（${sid}）：偏好 +${row.preferencesAdded}、状态 +${row.statesAdded}、跳过 ${row.skipped}`,
          )
        }
      } catch (error) {
        console.error(`voidia chat:serve — 退出蒸馏跳过（${sid}）：${formatUnknownError(error)}`)
      }
    }
  }
  await app.dispose()
  control?.close()
  serveLogger.dispose()
}
// Windows 下 dsh-subprocess-local(useConptyDll:true) 的 node-pty 在 pwsh 退出后会滞留
// ConoutConnection Worker 句柄导致事件循环不自然退出；释放完所有资源后显式退出。
process.exit(exitCode)
