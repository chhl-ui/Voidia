/**
 * Wave 4 · 执行资源、异构路由与后台 Worker 装配（自 `src/runtime/start.ts` 抽出，零 Cordis/DSH）：
 * - `CostArbiter`、`LocalGpuMutex`、活跃模型单价与互补云/本机路由端点注册；
 * - `ExplorationBlackboard`、`ExplorationRunner`、`BackgroundActorPool`；
 * - `foregroundGpuLock` 与 `compactionGuard`；
 * - `wireHybridRouteController`（在注入器之后挂载，严格保持原钩子与销毁顺序）。
 */
import type { Authority } from '../../authority/index.ts'
import {
  createCostArbiter,
  resolveActiveModelPrice,
  resolveArbiterConfigFromEnv,
  type CostArbiter,
  type CostStore,
  type PriceTable,
} from '../../cost/index.ts'
import type { CostCapConfig } from '../../cost/gate.ts'
import {
  createExplorationBlackboard,
  createExplorationRunner,
  createTeamBoard,
  type ExplorationBlackboard,
  type ExplorationRunner,
  type ExplorationStore,
  type TeamBoard,
} from '../../exploration/index.ts'
import type { Ledger } from '../../ledger/index.ts'
import type { PolicyBundle, resolveExplorationPolicy } from '../../skills/index.ts'
import { isLocalLoopbackBaseUrl } from '../providers/anthropic-sse-compat.ts'
import { createBackgroundActorPool, type BackgroundActorPool } from '../workers/background-actors.ts'
import { attachCompactionGuard } from '../context/compaction-guard.ts'
import type { EpisodeRecorder } from '../evolution/episode-recorder.ts'
import type { FanoutTools } from '../tools/fanout-tools.ts'
import {
  attachForegroundGpuLock,
  createLocalGpuMutex,
  resolveLocalGpuBackgroundSlots,
  shouldEnableLocalGpuMutex,
  type LocalGpuMutex,
} from '../execution/gpu-mutex.ts'
import { createHybridRouter, resolveHybridRouteConfig, type HybridRouter } from '../providers/hybrid-router.ts'
import { readProfileIfPresent } from '../providers/model-profile.ts'
import type { OwnerUiReceiptQueue } from '../owner/owner-ui-sync.ts'
import { attachRouteController, type RouteController } from '../providers/route-controller.ts'
import {
  isLocalProviderRoute,
  registerComplementaryRouteProviders,
  resolveCloudApiKey,
  resolveRouteEndpoints,
  type RouteEndpoints,
} from '../providers/route-providers.ts'
import { createWorkerRouteResolver, type WorkerRouteResolver } from '../workers/worker-routing.ts'
import type { DisposeRegistry } from './disposables.ts'
import type { RuntimeHostSeam } from './host-seam.ts'
import { readVoidiaEnv } from '../../core/env-compat.ts'

export interface WireWorkersAndRoutingInput {
  host: RuntimeHostSeam
  dataRoot: string
  workspace: string
  credentials?: { DEEPSEEK_API_KEY?: string }
  sandboxBackend: 'local' | 'appcontainer'
  appContainerSid?: string
  ledger: Ledger
  authority: Authority
  cost?: CostStore
  costGateConfig: CostCapConfig
  policyBundle: PolicyBundle
  explorationPolicy: ReturnType<typeof resolveExplorationPolicy>
  explorationStore?: ExplorationStore
  disposables: DisposeRegistry
  getRouteController: () => RouteController | undefined
  getFanoutTools: () => FanoutTools | undefined
  getEpisodeRecorder: () => EpisodeRecorder | undefined
}

export interface WorkersAndRoutingResult {
  arbiter: CostArbiter
  gpuMutex: LocalGpuMutex
  costPrice: PriceTable
  isLocalModel: boolean
  routeEndpoints: RouteEndpoints
  getCloudApiKey: () => string | undefined
  workerRouteResolver: WorkerRouteResolver
  onWorkerSessionRoute: (sid: string, provider: string, model: string) => void
  explorationBlackboard?: ExplorationBlackboard
  explorationRunner?: ExplorationRunner
  teamBoard?: TeamBoard
  backgroundActors: BackgroundActorPool
}

export function wireWorkersAndRouting(input: WireWorkersAndRoutingInput): WorkersAndRoutingResult {
  const {
    host,
    dataRoot,
    workspace,
    credentials,
    sandboxBackend,
    appContainerSid,
    ledger,
    authority,
    cost,
    costGateConfig,
    policyBundle,
    explorationPolicy,
    explorationStore,
    disposables,
    getRouteController,
    getFanoutTools,
    getEpisodeRecorder,
  } = input

  const arbiter = createCostArbiter({
    ...(cost === undefined ? {} : { cost }),
    globalCap: costGateConfig,
    ...resolveArbiterConfigFromEnv(),
  })
  const gpuMutex = createLocalGpuMutex({
    enabled: shouldEnableLocalGpuMutex(dataRoot),
    backgroundSlots: resolveLocalGpuBackgroundSlots(),
  })
  const activeProfile = readProfileIfPresent(dataRoot)
  const costPrice = resolveActiveModelPrice(Boolean(activeProfile && activeProfile.placeholderKey !== ''))
  const isLocalModel = isLocalLoopbackBaseUrl(process.env.DEEPSEEK_BASE_URL)
  const routeEndpoints = resolveRouteEndpoints({ primaryIsLocal: isLocalModel })
  const getCloudApiKey = (): string | undefined => resolveCloudApiKey({
    dataRoot,
    ...(credentials === undefined ? {} : { credentials }),
  })
  registerComplementaryRouteProviders(host.rawCtx as never, {
    endpoints: routeEndpoints,
    getCloudApiKey,
  })
  const workerRouteResolver = createWorkerRouteResolver({
    endpoints: routeEndpoints,
    hasCloudKey: () => getCloudApiKey() !== undefined,
    ...(cost === undefined ? {} : { cost }),
    ...(explorationPolicy.workerRouting === undefined ? {} : { policy: explorationPolicy.workerRouting }),
  })
  const onWorkerSessionRoute = (sid: string, provider: string, model: string): void => {
    getRouteController()?.registerSessionRoute(sid, provider, model)
  }

  const explorationBlackboard = explorationStore === undefined
    ? undefined
    : createExplorationBlackboard({ store: explorationStore, authority })
  const teamBoard = explorationStore === undefined
    ? undefined
    : createTeamBoard({ store: explorationStore, authority })
  let backgroundActorsRef: BackgroundActorPool | undefined
  const explorationRunner = explorationStore === undefined || explorationBlackboard === undefined
    ? undefined
    : createExplorationRunner({
        ctx: host.services,
        store: explorationStore,
        blackboard: explorationBlackboard,
        authority,
        ledger,
        workspace,
        dataRoot,
        provider: 'deepseek-official',
        model: readVoidiaEnv(process.env, 'VOIDIA_LLM_MODEL') ?? 'deepseek-flash',
        resolveWorkerRoute: workerRouteResolver,
        onSessionRoute: onWorkerSessionRoute,
        arbiter,
        gpuMutex,
        allowedTools: policyBundle.subtaskAllowedTools,
        isLocalBackend: isLocalModel,
        policy: explorationPolicy,
        sandboxBackend,
        ...(appContainerSid === undefined ? {} : { appContainerSid }),
        lastEpisodeIdForSession: (sid) => getEpisodeRecorder()?.lastEpisodeId(sid),
        onBranchFalsified: (info) => { backgroundActorsRef?.handleBranchFalsified(info) },
      })
  if (explorationRunner !== undefined) {
    disposables.add('schedulers', () => explorationRunner.dispose(), 'explorationRunner')
  }

  const backgroundActors = createBackgroundActorPool({
    ctx: host.services,
    authority,
    ledger,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: readVoidiaEnv(process.env, 'VOIDIA_LLM_MODEL') ?? 'deepseek-flash',
    resolveWorkerRoute: workerRouteResolver,
    onSessionRoute: onWorkerSessionRoute,
    arbiter,
    gpuMutex,
    ...(explorationStore === undefined ? {} : { store: explorationStore }),
    allowedTools: policyBundle.subtaskAllowedTools,
  })
  backgroundActorsRef = backgroundActors
  disposables.add('schedulers', () => backgroundActors.dispose(), 'backgroundActors')

  const rawCtxObj = host.rawCtx as {
    onCompactionPressure?: (fn: (info: {
      sessionId: string
      usedTokens: number
      contextWindow?: number
      compacted: boolean
      reason: string
    }) => void) => () => void
  } | undefined
  if (typeof rawCtxObj?.onCompactionPressure === 'function') {
    const offPressure = rawCtxObj.onCompactionPressure((info) => {
      backgroundActors.handleCompactionPressure(info)
    })
    disposables.add('hooks', offPressure, 'relayCompactionPressure')
  }

  const foregroundGpuLock = attachForegroundGpuLock(
    host.hooks,
    gpuMutex,
    {
      ...(host.events === undefined ? {} : { events: host.events as { on(name: string, fn: (payload: unknown) => void): () => void } }),
      isBackgroundSession: (sid) =>
        backgroundActors.isBackgroundSession(sid)
        || (explorationRunner?.isExplorationSession(sid) ?? false)
        || (getFanoutTools()?.isFanoutSession(sid) ?? false),
    },
  )
  disposables.add('hooks', () => foregroundGpuLock.dispose(), 'foregroundGpuLock')

  const compactionGuard = attachCompactionGuard(
    host.hooks,
    {
      isLocalRequest: (req) => {
        const provider = typeof req.provider === 'string' ? req.provider : undefined
        if (provider !== undefined) return isLocalProviderRoute(provider, routeEndpoints.primaryIsLocal)
        const sid = typeof req.sessionId === 'string' ? req.sessionId : ''
        return getRouteController()?.isLocalForSession(sid) ?? routeEndpoints.primaryIsLocal
      },
      onRejected: (info) => {
        console.error(
          `[voidia] compaction guard rejected degenerate summary (session=${info.sessionId ?? '?'}, len=${info.textLength}, toolCall=${info.hasToolCall}): ${info.reason}`,
        )
      },
    },
  )
  disposables.add('hooks', () => compactionGuard.dispose(), 'compactionGuard')

  return {
    arbiter,
    gpuMutex,
    costPrice,
    isLocalModel,
    routeEndpoints,
    getCloudApiKey,
    workerRouteResolver,
    onWorkerSessionRoute,
    ...(explorationBlackboard === undefined ? {} : { explorationBlackboard }),
    ...(explorationRunner === undefined ? {} : { explorationRunner }),
    ...(teamBoard === undefined ? {} : { teamBoard }),
    backgroundActors,
  }
}

export function wireHybridRouteController(input: {
  host: RuntimeHostSeam
  policyBundle: PolicyBundle
  isLocalModel: boolean
  routeEndpoints: RouteEndpoints
  cost?: CostStore
  arbiter: CostArbiter
  getCloudApiKey: () => string | undefined
  ledger: Ledger
  ownerUiReceipts: OwnerUiReceiptQueue
  disposables: DisposeRegistry
}): { hybridRouter: HybridRouter; routeController: RouteController } {
  const {
    host,
    policyBundle,
    isLocalModel,
    routeEndpoints,
    cost,
    arbiter,
    getCloudApiKey,
    ledger,
    ownerUiReceipts,
    disposables,
  } = input

  const hybridRouter = createHybridRouter({
    config: {
      ...resolveHybridRouteConfig({
        ...(policyBundle.hybridEscalation === undefined ? {} : { policy: policyBundle.hybridEscalation }),
        defaultEnabled: isLocalModel,
      }),
      localModel: routeEndpoints.localModel,
      cloudModel: routeEndpoints.cloudModel,
    },
    ...(cost === undefined ? {} : { cost }),
    arbiter,
    hasCloudKey: () => getCloudApiKey() !== undefined,
  })
  const routeController = attachRouteController({
    endpoints: routeEndpoints,
    hybridRouter,
    hasCloudKey: () => getCloudApiKey() !== undefined,
    taskForSession: (sid) => ledger.taskForSession(sid),
    getAgent: (sid) => {
      try {
        const agents = host.services.get('agents') as { get?(id: string): unknown } | undefined
        return agents?.get?.(sid) as Parameters<RouteController['setMode']>[2]
      } catch {
        return undefined
      }
    },
    onRouteNotice: (sid, notice) => {
      console.error(`[voidia] ${notice}`)
      ownerUiReceipts.enqueue(sid, notice)
    },
    ...(host.events === undefined ? {} : { events: host.events }),
    ctx: host.hooks,
  })
  disposables.add('hooks', () => routeController.dispose(), 'routeController')
  return { hybridRouter, routeController }
}
