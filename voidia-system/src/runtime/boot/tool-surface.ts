/**
 * Wave 4 · 模型工具面、工具档案与外部插件/MCP 装配（自 `src/runtime/start.ts` 抽出，零 Cordis/DSH）：
 * - `toolProfileStateFor` / `profiledTools`（adaptive / full 档位门控）；
 * - 内置 `voidia_*` 工具集（守住 `toolNames` 权威回执与 45 工具契约）；
 * - 可独立配置的原生工具插件与外部 MCP 服务；
 * - 离屏时钟工具白名单 `clockRegisteredTools`。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Authority } from '../../authority/index.ts'
import type { CostArbiter } from '../../cost/index.ts'
import {
  createExplorationTools,
  type ExplorationBlackboard,
  type ExplorationRunner,
  type ExplorationStore,
  type TeamBoard,
} from '../../exploration/index.ts'
import type { KbStore } from '../../kb/index.ts'
import type { Ledger, TaskId } from '../../ledger/index.ts'
import type { MemoryStore } from '../../memory/index.ts'
import type { MetaAssetGraph, PolicyBundle, SkillStore } from '../../skills/index.ts'
import { createAcademicTools } from '../tools/academic-tools.ts'
import { computerTool, type ComputerUse } from '../tools/computer-use.ts'
import { createArtifactTools } from '../tools/artifact-tools.ts'
import { createDocInspectTool } from '../tools/doc-inspect-tool.ts'
import { createFanoutTools, type FanoutTools } from '../tools/fanout-tools.ts'
import type { LocalGpuMutex } from '../execution/gpu-mutex.ts'
import type { HarnessTier } from '../execution/harness-tier.ts'
import { createIntentTools } from '../tools/intent-tools.ts'
import { createKbTools } from '../tools/kb-tools.ts'
import type { LedgerHooks } from '../guards/ledger-wiring.ts'
import type { MetaAssetInjection } from '../context/meta-asset-inject.ts'
import { createSessionTools } from '../tools/session-tools.ts'
import { createSkillTools } from '../tools/skill-tools.ts'
import { createSubtaskTool } from '../workers/subtask.ts'
import { createStepAllocator, createTaskTools } from '../tools/task-tools.ts'
import {
  DEFERRED_TOOL_GROUPS,
  ON_DEMAND_TOOL_NAME,
  createOnDemandController,
  createProfiledToolRegistry,
  type OnDemandController,
  type SessionToolProfileState,
  type ToolProfileMode,
} from '../execution/tool-profile.ts'
import { attachFreeWebSearch } from '../tools/web-search-free.ts'
import { registerWebSearch } from '../tools/web-search.ts'
import { createWebTools } from '../tools/web-tools.ts'
import type { WorkerRouteResolver } from '../workers/worker-routing.ts'
import { installManagedTools } from './managed-tools.ts'
import type { ToolPlugins } from './tool-plugins.ts'
import type { DisposeRegistry } from './disposables.ts'
import type { RuntimeHostSeam, RuntimeToolRegistry } from './host-seam.ts'
import type { McpRuntimeHandle } from './mcp-wiring.ts'
import type { NativeProviderRegistry } from '../context/declarative-providers.ts'
import { skillQueryText } from '../context/skill-inject.ts'
import { readVoidiaEnv } from '../../core/env-compat.ts'

export interface BaseToolSurfaceResult {
  computerToolNames: readonly string[]
  toolProfileMode: ToolProfileMode
  toolProfileStateFor: (sid: string) => SessionToolProfileState
  onDemand?: OnDemandController
  attachOnDemandDirectory?: (ctx: { get(name: string): unknown }) => boolean
  profiledTools: RuntimeToolRegistry
  draftTaskForSession: (sessionId: string) => TaskId | undefined
  taskToolNames: readonly string[]
  webToolNames: readonly string[]
  academicToolNames: readonly string[]
  sessionToolNames: readonly string[]
}

export function wireBaseToolSurface(input: {
  computerUse?: ComputerUse
  host: RuntimeHostSeam
  dataRoot: string
  workspace: string
  ledger: Ledger
  authority: Authority
  memory?: MemoryStore
  kb?: KbStore
  skills?: SkillStore
  explorationStore?: ExplorationStore
  explorationRunner?: ExplorationRunner
  teamBoard?: TeamBoard
  getFanoutTools?: () => FanoutTools | undefined
  stepAllocator: ReturnType<typeof createStepAllocator>
  harnessTier?: HarnessTier
  /** 统一工具面档位（`tools.surface`，环境变量 VOIDIA_TOOL_PROFILE 已由配置层覆写合并）。 */
  surface?: 'auto' | 'guided' | 'lean' | 'full' | 'ondemand'
  /** 联网命中后是否给会话打 external 污点（`permissions.net.taintOnWebHit`）。 */
  taintOnWebHit?: boolean
  plugins: ToolPlugins
  disposables: DisposeRegistry
}): BaseToolSurfaceResult {
  const {
    host,
    dataRoot,
    workspace,
    ledger,
    authority,
    memory,
    kb,
    skills,
    explorationStore,
    explorationRunner,
    teamBoard,
    getFanoutTools,
    stepAllocator,
    harnessTier = 'guided',
    disposables,
  } = input

  const surface = input.surface ?? 'auto'
  const toolProfileMode: ToolProfileMode = surface === 'full' ? 'full' : surface === 'ondemand' ? 'ondemand' : 'adaptive'
  const toolProfileStateFor = (sid: string): SessionToolProfileState => {
    const bound = ledger.taskForSession(sid)
    const hasBoundTask = bound !== undefined && bound.phase !== 'done' && bound.phase !== 'cancelled'
    const taskPhase = hasBoundTask ? bound.phase as SessionToolProfileState['taskPhase'] : undefined
    const hasRetryableSteps = hasBoundTask && ledger.hasRetryableSteps(bound.id)
    const isExplorationSession = explorationRunner?.isExplorationSession(sid) ?? false
    const hasExplorationRun = hasBoundTask && explorationStore?.hasRunForTask(bound.id) === true
    const isSubagent = authority.isSubagentSession(sid)
    const isFanoutBoardSession = getFanoutTools?.()?.isFanoutBoardSession(sid) === true
    const isBoardMemberSession = isExplorationSession
      || hasExplorationRun
      || (isSubagent && explorationRunner?.branchForSession(sid) !== undefined)
      || isFanoutBoardSession
      || (teamBoard?.hasTeamForSession(sid) === true)
    const hasKbDocuments = kb?.hasDocuments() ?? false
    const phases = skills?.presentPhases()
    const isClockSession = sid.startsWith('voidia-clock-')
    // 离屏自主时钟会话（`voidia-clock-*`）由独立白名单与提示词契约守卫，不受 `thin` 档裁剪以免破坏 `clockPromptGuidance`。
    const effectiveTier: HarnessTier = isClockSession ? 'guided' : harnessTier
    return {
      harnessTier: effectiveTier,
      hasBoundTask,
      ...(taskPhase === undefined ? {} : { taskPhase }),
      hasRetryableSteps,
      hasExplorationRun,
      isExplorationSession,
      isBoardMemberSession,
      isSubagent,
      isClockSession,
      hasKbDocuments,
      hasCandidateSkills: phases?.has('candidate') ?? false,
      hasActiveSkills: phases?.has('active') ?? false,
      hasRetiredSkills: phases?.has('retired') ?? false,
    }
  }
  const onDemand = toolProfileMode === 'ondemand'
    ? createOnDemandController({ stateForSession: toolProfileStateFor })
    : undefined
  const profiledTools = createProfiledToolRegistry(host.tools, {
    mode: toolProfileMode,
    stateForSession: toolProfileStateFor,
    ...(onDemand === undefined ? {} : { onDemand }),
    onDispose: off => disposables.add('hooks', off, 'toolProfileSnapshots'),
  })

  let attachOnDemandDirectory: ((ctx: { get(name: string): unknown }) => boolean) | undefined
  if (onDemand !== undefined) {
    const offDispose = host.hooks.on('session/disposed', (session: unknown) => {
      const sid = (session as { id?: unknown } | undefined)?.id
      if (typeof sid === 'string' && sid !== '') onDemand.clearSession(sid)
    })
    disposables.add('hooks', offDispose, 'onDemandSessionCleanup')

    const groupIds = DEFERRED_TOOL_GROUPS.map((g) => g.id)
    const offSearchTool = host.tools.register(
      {
        name: ON_DEMAND_TOOL_NAME,
        description:
          '按需加载延迟工具的完整参数定义（单调激活，会话内后续步骤持续可用）。推荐优先通过 groups 一次批量传入所需分组名；也可使用 query 按中英文关键词搜索。',
        parameters: {
          type: 'object',
          properties: {
            groups: {
              type: 'array',
              items: { type: 'string', enum: groupIds },
              description: `要批量加载的延迟工具分组名（可选值：${groupIds.join(', ')}）。`,
            },
            query: {
              type: 'string',
              description: '按关键词搜索未加载的工具（如 "知识库"、"技能"、"xlsx"、"论文"、"归档"、"意图"）。',
            },
            limit: {
              type: 'integer',
              description: '关键词搜索最多加载数量（默认 6，上限 12）。',
            },
          },
        },
        output: {
          schema: { type: 'string' },
          render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value ?? '') }],
        },
        execute(rawArgs: unknown, execCtx: unknown) {
          const ctxObj = execCtx as { sessionId?: unknown; session?: { id?: unknown }; agent?: { session?: { id?: unknown } } } | undefined
          const sid = typeof ctxObj?.sessionId === 'string' && ctxObj.sessionId !== ''
            ? ctxObj.sessionId
            : typeof ctxObj?.session?.id === 'string' && ctxObj.session.id !== ''
              ? ctxObj.session.id
              : typeof ctxObj?.agent?.session?.id === 'string'
                ? ctxObj.agent.session.id
                : ''
          if (sid === '') throw new Error('missing sessionId')
          if (authority.isSubagentSession(sid) || (explorationRunner?.isExplorationSession(sid) ?? false) || sid.startsWith('voidia-clock-')) {
            throw new Error('tool_search is forbidden for scoped worker/clock sessions')
          }
          const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as {
            groups?: unknown
            query?: unknown
            limit?: unknown
          }
          const groups = Array.isArray(args.groups) ? args.groups.map((g) => String(g)) : undefined
          const query = typeof args.query === 'string' ? args.query : undefined
          const limit = typeof args.limit === 'number' ? args.limit : undefined
          if ((groups === undefined || groups.length === 0) && (query === undefined || query.trim() === '')) {
            return '请提供 groups 或 query 参数，以批量加载所需工具。'
          }
          const res = onDemand.activate(sid, {
            ...(groups === undefined ? {} : { groups }),
            ...(query === undefined ? {} : { query }),
            ...(limit === undefined ? {} : { limit }),
          })
          if (res.summaries.length === 0) {
            return '当前状态下没有匹配的可用延迟工具（可能对应库为空、未绑定任务或分组名无效）。'
          }
          const lines: string[] = []
          if (res.newlyUnlocked.length > 0) {
            lines.push(`已新加载 ${res.newlyUnlocked.length} 个工具（下一步起可直接调用）：`)
          } else {
            lines.push('所选工具已处于可用状态，可直接调用：')
          }
          for (const item of res.summaries) {
            const tag = res.newlyUnlocked.includes(item.name) ? 'new' : 'ready'
            lines.push(`- ${item.name} [${item.group}/${tag}]: ${item.description}`)
          }
          return lines.join('\n')
        },
      },
      {
        when: (activationCtx: unknown) => {
          const sid = (activationCtx as { agent?: { session?: { id?: unknown } } } | undefined)?.agent?.session?.id
          if (typeof sid !== 'string' || sid === '') return false
          if (sid.startsWith('voidia-clock-')) return false
          if (authority.isSubagentSession(sid)) return false
          if (explorationRunner?.isExplorationSession(sid) === true) return false
          return true
        },
      },
    )
    disposables.add('hooks', offSearchTool, 'onDemandSearchTool')

    attachOnDemandDirectory = (ctx) => {
      const sp = ctx.get('systemPrompt') as {
        section?: (sec: { name: string; order: number; text: string | ((context: unknown) => string) }) => unknown
      } | undefined
      if (sp === undefined || typeof sp.section !== 'function') return false
      const offSec = sp.section({
        name: 'voidia-ondemand-tool-directory',
        order: 2,
        text: (renderCtx) => {
          const r = renderCtx as { agent?: { session?: { id?: unknown } }; session?: { id?: unknown } } | undefined
          const sid = typeof r?.agent?.session?.id === 'string' && r.agent.session.id !== ''
            ? r.agent.session.id
            : typeof r?.session?.id === 'string'
              ? r.session.id
              : ''
          return onDemand.renderDirectory(sid)
        },
      })
      if (typeof offSec === 'function') {
        disposables.add('hooks', offSec as () => void, 'onDemandDirectorySection')
      }
      return true
    }
  }

  const taskTools = createTaskTools(profiledTools, {
    ledger,
    allocator: stepAllocator,
    workspace,
    authority,
  })
  disposables.add('hooks', () => taskTools.dispose(), 'taskTools')

  const webTools = input.plugins.install('firecrawl', () => {
    let apiKey = ''
    try { apiKey = readFileSync(join(dataRoot, 'secrets', 'firecrawl.key'), 'utf8').trim() } catch { return }
    return apiKey ? createWebTools(profiledTools, {
      apiKey,
      authority,
      taintOnHit: input.taintOnWebHit === true,
    }) : undefined
  })
  const academicTools = input.plugins.install('academic', () => createAcademicTools(profiledTools, {
    authority,
    taintOnHit: input.taintOnWebHit === true,
  }))

  const computer = input.computerUse
  if (computer) {
    const off = profiledTools.register({
      ...computerTool,
      execute: (args: unknown, ctx: { sessionId: string; signal?: AbortSignal }) =>
        computer.execute(ctx.sessionId, args, ctx.signal),
    }, { when(ctx: unknown) {
      const sid = (ctx as { agent?: { session?: { id?: string } } })?.agent?.session?.id
      return !!sid && !sid.startsWith('voidia-clock-') && authority.hasSessionScope(sid)
        && !authority.isSubagentSession(sid) && !authority.isSessionLocalOnly(sid)
    } })
    disposables.add('hooks', off, 'computerTool')
  }

  const webSearchRegistry = host.services.get('deepseekLlmApiExtensions') as { register(field: string, provider: unknown): unknown } | undefined
  const webSearchOff = registerWebSearch(webSearchRegistry)
  if (webSearchOff !== undefined) disposables.add('hooks', () => webSearchOff(), 'webSearchOff')

  const freeWebSearchOff = attachFreeWebSearch(host.services.get('web') as { registerSearchProvider?(p: never): () => void } | undefined)
  if (freeWebSearchOff !== undefined) disposables.add('hooks', () => freeWebSearchOff(), 'freeWebSearchOff')

  const sessionTools = input.plugins.install('sessions', () => createSessionTools(profiledTools, memory === undefined ? {} : { store: memory }))

  return {
    toolProfileMode,
    toolProfileStateFor,
    ...(onDemand === undefined ? {} : { onDemand }),
    ...(attachOnDemandDirectory === undefined ? {} : { attachOnDemandDirectory }),
    profiledTools,
    draftTaskForSession: (sessionId: string) => taskTools.draftTaskForSession(sessionId),
    taskToolNames: taskTools.names,
    computerToolNames: computer ? [computerTool.name] : [],
    webToolNames: webTools?.names ?? [],
    academicToolNames: academicTools?.names ?? [],
    sessionToolNames: sessionTools?.names ?? [],
  }
}

export interface ExtendedToolSurfaceResult {
  fanoutTools?: FanoutTools
  pluginToolNames: readonly string[]
  attachServices(providers: NativeProviderRegistry): Promise<McpRuntimeHandle>
  skillToolNames: readonly string[]
  kbToolNames: readonly string[]
  artifactToolNames: readonly string[]
  docInspectToolNames: readonly string[]
  subtaskToolNames: readonly string[]
  fanoutToolNames: readonly string[]
}

export async function wireExtendedToolSurface(input: {
  host: RuntimeHostSeam
  profiledTools: RuntimeToolRegistry
  dataRoot: string
  workspace: string
  ledger: Ledger
  authority: Authority
  skills?: SkillStore
  kb?: KbStore
  metaAssets?: MetaAssetGraph
  policyBundle: PolicyBundle
  arbiter: CostArbiter
  gpuMutex: LocalGpuMutex
  isLocalModel: boolean
  workerRouteResolver: WorkerRouteResolver
  onWorkerSessionRoute: (sid: string, provider: string, model: string) => void
  teamBoard?: TeamBoard
  ledgerHooks: LedgerHooks
  plugins: ToolPlugins
  disposables: DisposeRegistry
  attachMcp?: (opts: {
    packageServers?: import('./mcp-wiring.ts').PackageServer[]
    ctx: unknown
    dataRoot: string
    workspace: string
    authority: Authority
    onWarning?: (msg: string) => void
  }) => Promise<McpRuntimeHandle>
}): Promise<ExtendedToolSurfaceResult> {
  const {
    host,
    profiledTools,
    dataRoot,
    workspace,
    ledger,
    authority,
    skills,
    kb,
    metaAssets,
    policyBundle,
    arbiter,
    gpuMutex,
    isLocalModel,
    workerRouteResolver,
    onWorkerSessionRoute,
    ledgerHooks,
    disposables,
    attachMcp,
  } = input

  const skillTools = input.plugins.install('skills', () => skills && createSkillTools(profiledTools, { store: skills }))
  const kbTools = input.plugins.install('kb', () => kb && createKbTools(profiledTools, { store: kb, authority }))
  const artifactTools = input.plugins.install('artifacts', () => createArtifactTools(profiledTools, { workspace, authority }))
  const docInspectTool = input.plugins.install('doc-inspect', () => createDocInspectTool(profiledTools, { workspace, authority }))

  const subtaskTool = input.plugins.install('subtask', () => createSubtaskTool(profiledTools, {
    ctx: host.services,
    authority,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: readVoidiaEnv(process.env, 'VOIDIA_LLM_MODEL') ?? 'deepseek-flash',
    resolveWorkerRoute: workerRouteResolver,
    onSessionRoute: onWorkerSessionRoute,
    gpuMutex,
    parentTurnStartedAtMs: (sid) => ledgerHooks.turnStartedAtMs(sid),
    allowedTools: policyBundle.subtaskAllowedTools,
  }))

  const fanoutTools = input.plugins.install('fanout', () => createFanoutTools(profiledTools, {
    ctx: host.services,
    authority,
    ledger,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: readVoidiaEnv(process.env, 'VOIDIA_LLM_MODEL') ?? 'deepseek-flash',
    resolveWorkerRoute: workerRouteResolver,
    onSessionRoute: onWorkerSessionRoute,
    ...(input.teamBoard === undefined ? {} : { teamBoard: input.teamBoard }),
    arbiter,
    gpuMutex,
    allowedTools: policyBundle.subtaskAllowedTools,
    parentTurnStartedAtMs: (sid) => ledgerHooks.turnStartedAtMs(sid),
    isLocalBackend: isLocalModel,
  }))

  const pluginToolNames = installManagedTools({
    dataRoot, metaAssets, authority, profiledTools, disposables, statuses: input.plugins.statuses,
  })

  if (attachMcp === undefined) {
    throw new Error('prts: attachMcp 缺失（Native MCP 宿主未注入）')
  }
  return {
    fanoutTools,
    pluginToolNames,
    async attachServices(providers) {
      // Intent and exploration tools register during context wiring. Resolve dependencies afterwards.
      const packages = input.plugins.manager.packages
      const mcp = await attachMcp({
        packageServers: packages.prepare(profiledTools),
        ctx: host.rawCtx,
        dataRoot, workspace, authority,
        onWarning: (msg) => console.error(`[voidia] ${msg}`),
      }).catch(async error => { await packages.dispose(); throw error })
      disposables.add('hooks', () => mcp.dispose(), 'mcpServers')
      disposables.add('hooks', () => packages.dispose(), 'packages')
      await packages.attach(mcp,profiledTools,pluginToolNames)
      if (packages.hasSkills()) {
        const remove = providers.register({
          id: 'package-skills', channel: 'ephemeral',
          read({session,user,turn,step}) {
            const text = packages.skillText(session.id,skillQueryText(user))
            return text ? [{id:'package-skills-'+turn+'-'+step,role:'user',content:[{type:'text',text}],source:{kind:'user'}}] : []
          },
        })
        disposables.add('hooks',remove,'packageSkills')
      }
      return mcp
    },
    skillToolNames: skillTools?.names ?? [],
    kbToolNames: kbTools?.names ?? [],
    artifactToolNames: artifactTools?.names ?? [],
    docInspectToolNames: docInspectTool?.names ?? [],
    subtaskToolNames: subtaskTool?.names ?? [],
    fanoutToolNames: fanoutTools?.names ?? [],
  }
}

export function wireExplorationToolSet(input: {
  host: RuntimeHostSeam
  profiledTools: RuntimeToolRegistry
  dataRoot: string
  workspace: string
  ledger: Ledger
  authority: Authority
  kb?: KbStore
  explorationStore?: ExplorationStore
  explorationBlackboard?: ExplorationBlackboard
  explorationRunner?: ExplorationRunner
  teamBoard?: TeamBoard
  workerRouteResolver: WorkerRouteResolver
  onWorkerSessionRoute: (sid: string, provider: string, model: string) => void
  metaAssetInjection?: MetaAssetInjection
  onBeforePromoteWrite?: (info: {
    taskId: TaskId
    runId: string
    branchId: string
    destAbs: string
    sourcePath: string
  }) => void
  plugins: ToolPlugins
}): readonly string[] {
  const {
    host,
    profiledTools,
    dataRoot,
    workspace,
    ledger,
    authority,
    kb,
    explorationStore,
    explorationBlackboard,
    explorationRunner,
    workerRouteResolver,
    onWorkerSessionRoute,
    metaAssetInjection,
    onBeforePromoteWrite,
  } = input
  return input.plugins.install('exploration', () => {
    if (!explorationStore || !explorationBlackboard || !explorationRunner) return
    return createExplorationTools(profiledTools, {
      runner: explorationRunner,
      blackboard: explorationBlackboard,
      store: explorationStore,
      ledger,
      authority,
      workspace,
      ...(kb === undefined ? {} : { kb }),
      ctx: host.services,
      dataRoot,
      provider: 'deepseek-official',
      model: readVoidiaEnv(process.env, 'VOIDIA_LLM_MODEL') ?? 'deepseek-flash',
      resolveWorkerRoute: workerRouteResolver,
      onSessionRoute: onWorkerSessionRoute,
      ...(metaAssetInjection === undefined ? {} : { metaAssetInjection }),
      ...(onBeforePromoteWrite === undefined ? {} : { onBeforePromoteWrite }),
      ...(input.teamBoard === undefined ? {} : { teamBoard: input.teamBoard }),
    })
  })?.names ?? []
}

export function wireIntentToolSet(input: {
  host: RuntimeHostSeam
  profiledTools?: RuntimeToolRegistry
  memory?: MemoryStore
  plugins: ToolPlugins
}): readonly string[] {
  return input.plugins.install('intents', () => input.memory && createIntentTools(
    input.profiledTools ?? input.host.tools, { store: input.memory },
  ))?.names ?? []
}

export function collectToolSurfaceManifest(parts: {
  base: BaseToolSurfaceResult
  memoryToolNames: readonly string[]
  intentToolNames: readonly string[]
  extended: ExtendedToolSurfaceResult
  explorationToolNames: readonly string[]
}): { toolNames: readonly string[]; clockRegisteredTools: ReadonlySet<string> } {
  const toolNames = [
    ...parts.base.taskToolNames,
    ...parts.memoryToolNames,
    ...parts.intentToolNames,
    ...parts.base.sessionToolNames,
    ...parts.base.webToolNames,
    ...parts.base.academicToolNames,
    ...parts.base.computerToolNames,
    ...parts.extended.skillToolNames,
    ...parts.extended.kbToolNames,
    ...parts.extended.artifactToolNames,
    ...parts.extended.docInspectToolNames,
    ...parts.extended.subtaskToolNames,
    ...parts.extended.fanoutToolNames,
    ...parts.explorationToolNames,
  ]
  const clockRegisteredTools = new Set<string>([
    ...parts.base.taskToolNames,
    ...parts.memoryToolNames,
    ...parts.base.sessionToolNames,
    ...parts.intentToolNames,
    ...parts.extended.skillToolNames,
    ...parts.base.webToolNames,
    ...parts.base.academicToolNames,
  ])
  return { toolNames, clockRegisteredTools }
}
