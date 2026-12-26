/**
 * 运行时组合入口（第二决定 / M2-4b：纯 Voidia Native Engine，零 `@deepseek-ai/*` 依赖）。
 *
 * 统一装配受保护存储、K2a 守卫、45 工具面、声明式编译管线、原生生产压缩器与 7 阶段 `DisposeRegistry`。
 */
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolvePersonaScope, type PersonaScope } from '../memory/index.ts'
import type { PersonaStore } from '../persona/index.ts'
import { createSilenceBudget, resolveSilenceBudgetConfig } from '../proactive/index.ts'
import { resolveSpillRoot } from '../spill/wiring.ts'
import { AppContainerSandboxProvider } from '../sandbox/provider.ts'
import { resolveSandboxMode } from './guards/authority-wiring.ts'
export type { ApprovalBridge, PendingApproval } from './guards/authority-wiring.ts'
import type { EpisodeRecorder } from './evolution/episode-recorder.ts'
import type { FanoutTools } from './tools/fanout-tools.ts'
import type { attachIntentTrigger } from './cognition/intent-trigger.ts'
import type { OwnerUiReceiptQueue } from './owner/owner-ui-sync.ts'
import { attachEpistemicContractSection, attachPersonaSection } from './context/persona-section.ts'
import type { ModelBackendStatus } from './providers/model-probe.ts'
import type { RouteController } from './providers/route-controller.ts'
import { wireCompactionAndInjectors } from './boot/compaction-and-injectors.ts'
import { wireContextAssembly } from './boot/context-assembly.ts'
import { DisposeRegistry } from './boot/disposables.ts'
import { resolveRuntimeEngine, type RuntimeEngine } from './boot/engine-select.ts'
import { setupEvolutionRuntime } from './boot/evolution-wiring.ts'
import { createBranchPolicyResolver, wireGuardsAndLedger } from './boot/guards-and-ledger.ts'
import type { RuntimeContext, RuntimeHostSeam } from './boot/host-seam.ts'
import { createSessionDistiller, wireBackendHealthMonitors, wireSpillAndSignals } from './boot/lifecycle-services.ts'
import type { McpRuntimeHandle } from './boot/mcp-wiring.ts'
import { attachMemoryTurnCapture, setupMemoryRetrieval, setupMemoryScheduler } from './boot/memory-runtime.ts'
import type { StartedRuntime, StartRuntimeOptions } from './boot/runtime-types.ts'
export type { StartedRuntime, StartRuntimeOptions } from './boot/runtime-types.ts'
import { runBootPreflight } from './boot/sandbox-preflight.ts'
import { openRuntimeStores } from './boot/stores.ts'
import {
  collectToolSurfaceManifest,
  wireBaseToolSurface,
  wireExplorationToolSet,
  wireExtendedToolSurface,
  wireIntentToolSet,
} from './boot/tool-surface.ts'
import { createToolPlugins } from './boot/tool-plugins.ts'
import { wireWakeClock } from './boot/wake-clock-wiring.ts'
import { wireHybridRouteController, wireWorkersAndRouting } from './boot/workers-and-routing.ts'
import { createNativeHost, type NativeCompactionCallbacks } from './native/native-host.ts'
import type { HarnessTier } from './execution/harness-tier.ts'
import { NativeProviderRegistry } from './context/declarative-providers.ts'
import type { NativeCompilerPipeline } from './context/native-compiler-pipeline.ts'
import { loadVoidiaConfig, type ResolvedVoidiaConfig } from './config/voidia-config.ts'
import { SessionPolicyStore } from './guards/session-policy-store.ts'
import { resolveEffectiveScaffolds, type EffectiveScaffoldFlags } from './scaffolds/index.ts'
import type { Authority } from '../authority/index.ts'
import { readVoidiaEnv } from '../core/env-compat.ts'
export async function startRuntime(o: StartRuntimeOptions): Promise<StartedRuntime<RuntimeContext>> {
  if (o.mode === 'read-only') throw Error('prts: read-only 模式禁止启动运行时和加载插件')
  const engine = resolveRuntimeEngine(o.engine)
  const resolvedConfig = loadVoidiaConfig({
    dataRoot: o.dataRoot,
    ...(o.prtsConfigPath === undefined ? {} : { configFile: o.prtsConfigPath }),
  })
  // 配置源里的 modelId 作为运行时默认模型；已显式设置 env 时 env 优先（loadVoidiaConfig 已做覆层）。
  const configuredModel = resolvedConfig.config.model.modelId.trim()
  if ((readVoidiaEnv(process.env, 'VOIDIA_LLM_MODEL')?.trim() ?? '') === '' && configuredModel !== '') process.env.VOIDIA_LLM_MODEL = configuredModel
  const scaffolds = resolveEffectiveScaffolds(resolvedConfig.config.scaffolds)
  const disposables = new DisposeRegistry()

  const preflight = await runBootPreflight({
    dataRoot: o.dataRoot,
    workspace: o.workspace,
    sandboxBackend: resolvedConfig.config.sandbox.backend,
    contextWindow: resolvedConfig.config.model.contextWindow,
    ...(o.aclOps === undefined ? {} : { aclOps: o.aclOps }),
  })
  if (preflight.persona !== undefined) {
    disposables.add('aux-stores', () => preflight.persona!.close(), 'persona')
  }
  try { mkdirSync(resolveSpillRoot(o.dataRoot), { recursive: true }) } catch { /* handled on spill write */ }
  const policyStore = new SessionPolicyStore(resolvedConfig.config.permissions.defaultMode)
  const nativeHost = createNativeHost({
    dataRoot: o.dataRoot,
    workspace: o.workspace,
    credentials: o.credentials,
    sandboxBackend: preflight.backend,
    prtsConfig: resolvedConfig.config,
    sessionPolicyStore: policyStore,
  })
  if (preflight.backend === 'appcontainer') {
    nativeHost.setSandbox(new AppContainerSandboxProvider(nativeHost.ctx, {
      profile: preflight.appContainerProfile,
      runnerPath: fileURLToPath(new URL('../sandbox/runner.ts', import.meta.url)),
      readPaths: [resolveSpillRoot(o.dataRoot)],
    }))
  }
  disposables.add('ctx', () => nativeHost.dispose(), 'nativeHost')

  try {
    return await wireCommonRuntime({
      engine, resolvedConfig, scaffolds, o,
      ctx: nativeHost.ctx as unknown as RuntimeContext,
      host: nativeHost.host,
      disposables,
      backend: preflight.backend,
      aclContainerSids: preflight.aclContainerSids,
      persona: preflight.persona,
      backendLine: preflight.backendLine,
      modelProbe: preflight.modelProbe,
      startupProbe: preflight.startupProbe,
      attachMcp: nativeHost.attachMcp, policyStore,
      onAuthorityReady: (authority, ledger) => {
        authority.setSessionPolicyResolver((sid) => policyStore.snapshot(sid))
        nativeHost.setProtectedRoots(() => authority.protectedRootPaths())
        nativeHost.setSessionContext(sid => ledger.taskForSession(sid), sid => authority.isSubagentSession(sid))
        nativeHost.setLocalOnlyAccess({
          isLocalOnlyPath: (p) => authority.isLocalOnlyPath(p),
          markSessionLocalOnly: (sid, source) => { authority.markSessionLocalOnly(sid, { source }) },
        })
        nativeHost.setPrivacyGate((sid) => {
          if (authority.isSessionLocalOnly(sid)) return true
          const bound = ledger.taskForSession(sid)
          return bound !== undefined && authority.isTaskLocalOnly(bound.id)
        })
      },
      onCompilerPipelineReady: (pipeline) => nativeHost.setCompilerPipeline(pipeline),
      onTaskProgressReady: nativeHost.setTaskProgress,
      onCompactionReady: (cbs) => nativeHost.setCompactionCallbacks(cbs),
      onBranchPolicyReady: (fn) => nativeHost.setBranchPolicyResolver(fn), onDraftReadonlyProviderReady: (fn) => nativeHost.setDraftReadonlyProvider(fn),
    })
  } catch (error) {
    await disposables.dispose().catch(() => {})
    throw error
  }
}

interface CommonWireInput {
  engine: RuntimeEngine
  resolvedConfig: ResolvedVoidiaConfig
  scaffolds: EffectiveScaffoldFlags
  o: StartRuntimeOptions
  ctx: RuntimeContext
  host: RuntimeHostSeam
  disposables: DisposeRegistry
  backend: 'local' | 'appcontainer'
  aclContainerSids: readonly string[]
  persona: PersonaStore | undefined
  backendLine: string
  modelProbe: () => Promise<ModelBackendStatus>
  startupProbe: ModelBackendStatus
  attachMcp: (opts: {
    packageServers?: import('./boot/mcp-wiring.ts').PackageServer[]
    ctx: unknown
    dataRoot: string
    workspace: string
    authority: Authority
    onWarning?: (msg: string) => void
  }) => Promise<McpRuntimeHandle>
  policyStore: SessionPolicyStore
  onAuthorityReady?: (authority: Authority, ledger: ReturnType<typeof openRuntimeStores>['ledger']) => void
  onCompilerPipelineReady?: (pipeline: NativeCompilerPipeline) => void
  onCompactionReady?: (cbs: NativeCompactionCallbacks) => void
  onTaskProgressReady?: ReturnType<typeof createNativeHost>['setTaskProgress']
  onBranchPolicyReady?: ReturnType<typeof createNativeHost>['setBranchPolicyResolver']
  onDraftReadonlyProviderReady?: ReturnType<typeof createNativeHost>['setDraftReadonlyProvider']
}

async function wireCommonRuntime(params: CommonWireInput): Promise<StartedRuntime<RuntimeContext>> {
  const { engine, resolvedConfig, scaffolds, o, ctx, host, disposables, backend, aclContainerSids, persona,
    backendLine, modelProbe, startupProbe, attachMcp } = params
  // 1. 打开全量 SQLite 存储、校验哈希链并加载活动策略。
  const stores = openRuntimeStores({
    dataRoot: o.dataRoot,
    workspace: o.workspace,
    dbPath: o.dbPath,
    memoryDbPath: o.memoryDbPath,
    localOnlyRoots: resolvedConfig.config.privacy.localOnlyRoots,
    permissions: resolvedConfig.config.permissions,
    disposables,
  })
  const { dbPath, ledger, authority, memory, kb, skills, emotion, proactiveMentions, priestessNotes, reminders,
    cost, costGateConfig, meterGeneration, spillRoot, metaAssets, loadedPolicy, policyBundle,
    explorationPolicy, devices, explorationStore, episodes, canvasLayout, canvasLayoutError } = stores
  params.onAuthorityReady?.(authority, ledger)
  // 2. 资源仲裁、GPU 互斥、路由端点与后台/探索 Worker 池。
  let routeControllerRef: RouteController | undefined
  let ownerUiReceiptsRef: OwnerUiReceiptQueue | undefined
  let episodeRecorderRef: EpisodeRecorder | undefined
  let fanoutToolsRef: FanoutTools | undefined
  let registeredToolCount = () => 0
  let intentTriggerRef: ReturnType<typeof attachIntentTrigger> | undefined
  const workers = wireWorkersAndRouting({
    host, dataRoot: o.dataRoot, workspace: o.workspace, credentials: o.credentials,
    sandboxBackend: backend, appContainerSid: aclContainerSids[0],
    ledger, authority, cost, costGateConfig, policyBundle, explorationPolicy, explorationStore,
    disposables,
    getRouteController: () => routeControllerRef,
    getFanoutTools: () => fanoutToolsRef,
    getEpisodeRecorder: () => episodeRecorderRef,
  })
  const {
    arbiter, gpuMutex, costPrice, isLocalModel, routeEndpoints, getCloudApiKey,
    workerRouteResolver, onWorkerSessionRoute, explorationBlackboard, explorationRunner, teamBoard, backgroundActors,
  } = workers
  // 3. K2a 守卫、出口防火墙、账本/预算/防死循环钩子与对话 turn 采集。
  params.onBranchPolicyReady?.(createBranchPolicyResolver(canvasLayout, ctx))
  let sharedBranchDriftChecker: ((sessionId: string, branchId: string) => string | null) | undefined
  const guards = wireGuardsAndLedger({
    computerUseEnabled: resolvedConfig.config.computerUse.enabled,
    host, dataRoot: o.dataRoot, workspace: o.workspace, canvasLayout,
    ledger, authority, cost, costPrice, policyBundle, explorationRunner, backgroundActors, disposables,
    getRouteController: () => routeControllerRef, getFanoutTools: () => fanoutToolsRef, getOwnerUiReceipts: () => ownerUiReceiptsRef,
    checkSharedBranchDrift: (sid, branchId) => sharedBranchDriftChecker?.(sid, branchId) ?? null,
  })
  const { egressFirewall, approvalBridge, stepAllocator, workspaceUndo, ledgerHooks, lastCacheReadBySession, sessionMeter, consumeLoopAbortNotice } = guards
  params.onTaskProgressReady?.(ledgerHooks.taskProgress)
  const isSessionLocalOnly = (sid: string): boolean => authority.isSessionLocalOnly(sid)
    || (() => { const b = ledger.taskForSession(sid); return b !== undefined && authority.isTaskLocalOnly(b.id) })()
  const silenceBudget = createSilenceBudget({
    ...resolveSilenceBudgetConfig(),
    ...(memory === undefined ? {} : { lastOwnerTurnAtMs: () => memory.lastOwnerTurnAtMs() }),
  })
  attachMemoryTurnCapture({
    memory,
    events: host.events,
    silenceBudget,
    isSyntheticMemorySession: (sid) =>
      sid.startsWith('voidia-clock-') || sid.startsWith('subtask-')
      || backgroundActors.isBackgroundSession(sid)
      || (explorationRunner?.isExplorationSession(sid) ?? false)
      || authority.isSubagentSession(sid),
    isSessionLocalOnly,
    disposables,
  })
  // 4. 基础工具面、记忆检索与最外层上下文装配器（assembly 必须先于一切下游 agent/pre-step）。
  const surfaceProfile = resolvedConfig.config.tools.surface
  const harnessTier: HarnessTier = !scaffolds.masterEnabled ? 'thin' : surfaceProfile === 'lean' ? 'thin' : surfaceProfile === 'guided' ? 'guided' : scaffolds.harnessTier
  const plugins = createToolPlugins(resolvedConfig, o.dataRoot, disposables, o.workspace, authority)
  const baseTools = wireBaseToolSurface({
    plugins, computerUse: guards.computerUse,
    host, dataRoot: o.dataRoot, workspace: o.workspace,
    ledger, authority, memory, kb, skills, explorationStore, explorationRunner,
    teamBoard, getFanoutTools: () => fanoutToolsRef, stepAllocator, harnessTier, surface: surfaceProfile,
    taintOnWebHit: resolvedConfig.config.permissions.net.taintOnWebHit, disposables,
  })
  const sessionPersonaBindings = new Map<string, string>()
  const bindSessionPersona = (sessionId: string, preset: string): void => {
    if (sessionId !== '' && preset !== '') sessionPersonaBindings.set(sessionId, preset)
  }
  const personaForSession = (sessionId: string): string | undefined => sessionPersonaBindings.get(sessionId)
  const personaScopeForSession = (sessionId: string): PersonaScope =>
    resolvePersonaScope((sessionId !== '' ? personaForSession(sessionId) : undefined) ?? persona?.activePreset())
  const retrieval = setupMemoryRetrieval({
    tools: baseTools.profiledTools, memory, meterGeneration, disposables, personaScopeForSession,
    isSessionLocalOnly,
    ...(o.credentials?.DEEPSEEK_API_KEY === undefined ? {} : { apiKey: o.credentials.DEEPSEEK_API_KEY }),
    onLocalOnlyHits: (sid, hitIds) => {
      authority.markSessionLocalOnly(sid, { source: `memory-recall:${hitIds.join(',')}` })
    },
  })
  const declarativeRegistry = new NativeProviderRegistry()
  const assemblyCtx = wireContextAssembly({
    host, backendLine, persona, memory, proactiveMentions, metaAssets,
    authority, silenceBudget,
    toolProfileMode: baseTools.toolProfileMode,
    toolProfileStateFor: baseTools.toolProfileStateFor,
    ...(baseTools.onDemand === undefined ? {} : { onDemand: baseTools.onDemand }),
    personaForSession, personaScopeForSession, lastCacheReadBySession,
    getRegisteredToolCount: () => registeredToolCount(),
    getIntentTrigger: () => intentTriggerRef,
    declarativeRegistry,
    prtsConfig: resolvedConfig.config,
    disposables,
  })
  const { stepCoord, tier1IncludedBySession, injectBudgetTokens, ownerUiReceipts, voiceBridge, closureSentinel } = assemblyCtx
  if (assemblyCtx.compilerPipeline !== undefined) params.onCompilerPipelineReady?.(assemblyCtx.compilerPipeline)
  ownerUiReceiptsRef = ownerUiReceipts

  const extendedTools = await wireExtendedToolSurface({
    plugins, host, profiledTools: baseTools.profiledTools, dataRoot: o.dataRoot, workspace: o.workspace,
    ledger, authority, skills, kb, metaAssets, policyBundle, arbiter, gpuMutex, isLocalModel,
    workerRouteResolver, onWorkerSessionRoute, teamBoard, ledgerHooks, disposables, attachMcp,
  })
  fanoutToolsRef = extendedTools.fanoutTools

  // 5. 下游上下文注入器、压缩策略、混合路由控制与后台调度器/时钟/心跳/卸载。
  const injectors = wireCompactionAndInjectors({
    host, workspace: o.workspace,
    ledger, authority, memory, skills, emotion, persona, proactiveMentions, reminders,
    metaAssets, loadedPolicy, policyBundle, explorationPolicy,
    explorationStore, explorationBlackboard, explorationRunner, teamBoard, episodes, canvasLayout,
    silenceBudget, closureSentinel, stepCoord, tier1IncludedBySession, injectBudgetTokens,
    retrieval, costPrice, ledgerHooks, sessionMeter, harnessTier, scaffolds, personaForSession, personaScopeForSession,
    prtsConfig: resolvedConfig.config,
    getRouteController: () => routeControllerRef,
    onMetaAssetReady: (metaAssetInjection) => wireExplorationToolSet({
      plugins, host, profiledTools: baseTools.profiledTools, dataRoot: o.dataRoot, workspace: o.workspace,
      ledger, authority, kb, explorationStore, explorationBlackboard, explorationRunner,
      teamBoard, workerRouteResolver, onWorkerSessionRoute, metaAssetInjection,
      onBeforePromoteWrite: (info) => { workspaceUndo.capturePromoteSnapshot(info) },
    }),
    onIntentReady: () => wireIntentToolSet({ plugins, host, profiledTools: baseTools.profiledTools, memory }),
    declarativeRegistry,
    disposables,
  })
  const mcp = await extendedTools.attachServices(declarativeRegistry)
  episodeRecorderRef = injectors.episodeRecorder
  intentTriggerRef = injectors.intentTrigger
  params.onCompactionReady?.({
    onBeforeCompact: injectors.prepareSessionCompaction,
    resolvePersona: (sid) => personaForSession(sid) ?? persona?.activePreset() ?? 'prts',
    onCompactionUsage: (info) => ledgerHooks.recordCompactionUsage(info),
  })

  const { toolNames: manifestToolNames, clockRegisteredTools } = collectToolSurfaceManifest({
    base: baseTools,
    memoryToolNames: retrieval.memoryTools?.names ?? [],
    intentToolNames: injectors.intentToolNames,
    extended: extendedTools,
    explorationToolNames: injectors.explorationToolNames,
  })
  const optionalNativeToolNames = ((ctx.get('tools') as { list?: () => string[] } | undefined)?.list?.() ?? []).filter((n) => n === 'zemax_readonly' || n === 'zemax_design')
  const toolNames = () => [...manifestToolNames, ...optionalNativeToolNames, ...extendedTools.pluginToolNames]
  registeredToolCount = () => manifestToolNames.length + optionalNativeToolNames.length + extendedTools.pluginToolNames.length

  const { hybridRouter, routeController } = wireHybridRouteController({
    host, policyBundle, isLocalModel, routeEndpoints, cost, arbiter,
    getCloudApiKey, ledger, ownerUiReceipts, disposables,
  })
  routeControllerRef = routeController

  const { evolutionScheduler, runEvolutionReflect, runL3Draft } = setupEvolutionRuntime({
    dataRoot: o.dataRoot, metaAssets, episodes, explorationStore,
    events: host.events, gpuMutex, arbiter, cost, endpoints: routeEndpoints, getCloudApiKey,
    hasActiveBackgroundWork: () =>
      backgroundActors.hasActiveWork() || (explorationRunner?.hasActiveRun() ?? false),
    disposables,
  })
  const deferLocalColdStartProbe = isLocalModel && !startupProbe.skipped && !startupProbe.ok
  const memorySchedulerSetup = setupMemoryScheduler({
    memory, emotion, gpuMutex, arbiter, events: host.events, retrieval, meterGeneration,
    disposables, deferStartupProbe: deferLocalColdStartProbe,
    resolveSessionPersonaScope: personaScopeForSession,
    ...(o.credentials?.DEEPSEEK_API_KEY === undefined ? {} : { apiKey: o.credentials.DEEPSEEK_API_KEY }),
  })
  const modelBackendHeartbeat = wireBackendHealthMonitors({
    deferLocalColdStartProbe, startupProbe, modelProbe, memorySchedulerSetup, disposables,
  })
  const clock = wireWakeClock({
    ctx, workspace: o.workspace, memory, ledger, authority, emotion, proactiveMentions,
    cost, costGateConfig, arbiter, gpuMutex, silenceBudget, clockRegisteredTools, disposables, proactiveEnabled: resolvedConfig.config.proactive.enabled,
  })
  wireSpillAndSignals({ host, dataRoot: o.dataRoot, spillRoot, authority, emotion, priestessNotes, silenceBudget, persona, disposables, proactiveEnabled: resolvedConfig.config.proactive.enabled })

  // 6. 挂载静态认知契约与人格热切换段。
  if (scaffolds.epistemicContract) attachEpistemicContractSection(ctx)
  baseTools.attachOnDemandDirectory?.(ctx as never)
  if (persona !== undefined) {
    const attached = attachPersonaSection(
      ctx as never,
      (preset) => persona.renderPrefix(preset),
      backendLine,
      { resolvePresetForSession: personaForSession },
    )
    if (!attached) {
      console.error('[voidia] systemPrompt service 不可用——人格 section 未注册，/persona 切换不会影响系统提示')
    }
  }

  return {
    engine, resolvedConfig, scaffolds, nativeProviders: declarativeRegistry,
    ctx, ledger, authority, approvalBridge, egressFirewall, policyStore: params.policyStore,
    memory, distillSessionCards: createSessionDistiller({
      memory, gpuMutex, isSessionLocalOnly,
      ...(o.credentials?.DEEPSEEK_API_KEY === undefined ? {} : { apiKey: o.credentials.DEEPSEEK_API_KEY }),
    }),
    persona, bindSessionPersona, personaForSession,
    skills, emotion, kb, dbPath,
    plugins: plugins.manager,
    hostBridges: () => (ctx.get('tools') as { hostBridges?: () => readonly import('./native/native-tools.ts').HostBridgeStatus[] } | undefined)?.hostBridges?.() ?? [],
    get toolNames() { return toolNames() },
    get pluginToolNames() { return [...extendedTools.pluginToolNames] },
    mcp, get mcpToolNames() { return mcp.toolNames() },
    draftTaskForSession: baseTools.draftTaskForSession,
    memoryScheduler: memorySchedulerSetup.scheduler,
    hybridRouter, routeController,
    evolutionScheduler, runEvolutionReflect, runL3Draft,
    clock, cost, costCap: costGateConfig, arbiter, gpuMutex, workerRouteResolver, onWorkerSessionRoute,
    turnStartedAtMs: (sid: string) => ledgerHooks.turnStartedAtMs(sid), silenceBudget, priestessNotes, metaAssets, policyBundle,
    episodes, canvasLayout, canvasLayoutError, metaAssetInjection: injectors.metaAssetInjection, episodeRecorder: injectors.episodeRecorder,
    devices, voiceBridge, closureSentinel, workspaceUndo,
    backgroundActors, explorationStore, explorationBlackboard, explorationRunner, teamBoard,
    ownerUiReceipts, consumeLoopAbortNotice,
    probeModelBackend: modelProbe, modelBackendHealth: modelBackendHeartbeat,
    sandboxBackend: backend,
    sandboxModeFor: (session: unknown) => resolveSandboxMode(ctx, session),
    setSharedBranchDriftChecker: (fn) => { sharedBranchDriftChecker = fn }, setDraftReadonlyProvider: (fn) => { params.onDraftReadonlyProviderReady?.(fn) },
    dispose: () => disposables.dispose(),
  }
}
