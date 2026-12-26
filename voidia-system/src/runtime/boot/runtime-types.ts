/**
 * Wave 4 · `startRuntime` 入参与返回契约（自 `src/runtime/start.ts` 抽出，零 Cordis/DSH）：
 *
 * 通过泛型 `StartedRuntime<TCtx = unknown>` 隔离 Cordis `Context`，
 * 让类型定义层不依赖 `@deepseek-ai/cordis`，同时保持 `startRuntime()` 外部返回形状 100% 兼容。
 */
import type { Authority } from '../../authority/index.ts'
import type { CanvasLayoutStore } from '../../canvas/index.ts'
import type { CostArbiter, CostStore } from '../../cost/index.ts'
import type { CostCapConfig } from '../../cost/gate.ts'
import type { DeviceTwinRegistry } from '../../devices/index.ts'
import type { EmotionStore } from '../../emotion/index.ts'
import type {
  ExplorationBlackboard,
  ExplorationRunner,
  ExplorationStore,
  TeamBoard,
} from '../../exploration/index.ts'
import type { KbStore } from '../../kb/index.ts'
import type { Ledger, TaskId } from '../../ledger/index.ts'
import type { MemoryStore, SessionDistillRow } from '../../memory/index.ts'
import type { PersonaStore } from '../../persona/index.ts'
import type { PriestessNoteStore, SilenceBudget } from '../../proactive/index.ts'
import type { MetaAssetGraph, PolicyBundle, SkillStore } from '../../skills/index.ts'
import type { ApprovalBridge } from '../guards/authority-wiring.ts'
import type { BackgroundActorPool } from '../workers/background-actors.ts'
import type { WorkerRouteResolver } from '../workers/worker-routing.ts'
import type { ClosureSentinel } from '../execution/closure-sentinel.ts'
import type { WorkspaceUndoService } from '../execution/workspace-undo.ts'
import type { EgressFirewall } from '../guards/egress-firewall.ts'
import type { EpisodeRecorder, EpisodeStore } from '../evolution/episode-recorder.ts'
import type { EvolutionScheduler } from '../evolution/evolution-scheduler.ts'
import type { LocalGpuMutex } from '../execution/gpu-mutex.ts'
import type { HybridRouter } from '../providers/hybrid-router.ts'
import type { MemoryScheduler } from '../cognition/memory-scheduler.ts'
import type { MetaAssetInjection } from '../context/meta-asset-inject.ts'
import type { ModelBackendHeartbeatHandle, ModelBackendStatus } from '../providers/model-probe.ts'
import type { OwnerUiReceiptQueue } from '../owner/owner-ui-sync.ts'
import type { RouteController } from '../providers/route-controller.ts'
import type { VoiceBridge } from '../owner/voice-bridge.ts'
import type { WakeClock } from '../cognition/wake-clock.ts'
import type { EvolutionRuntimeResult } from './evolution-wiring.ts'
import type { McpRuntimeHandle } from './mcp-wiring.ts'
import type { BootAclOps } from './sandbox-preflight.ts'
import type { RuntimeEngine } from './engine-select.ts'
import type { ResolvedVoidiaConfig } from '../config/voidia-config.ts'
import type { EffectiveScaffoldFlags } from '../scaffolds/index.ts'
import type { NativeProviderRegistry } from '../context/declarative-providers.ts'
import type { SessionPolicyStore } from '../guards/session-policy-store.ts'

export interface StartRuntimeOptions {
  /** 运行时引擎选择：缺省与唯一受支持引擎为 `'native'`（DSH 已在第二决定/M2-4b 永久移除）。 */
  engine?: RuntimeEngine
  /** 已废弃的可选旧参数（保留编译兼容，Native 引擎忽略之）。 */
  configPath?: string
  dataRoot: string
  workspace: string
  mode: 'normal' | 'read-only'
  /** 已废弃的可选旧参数（保留编译兼容，Native 引擎忽略之）。 */
  patches?: unknown[]
  /** 内存中的密钥（不落 env）；resolve(ref) 按需返回。 */
  credentials?: { DEEPSEEK_API_KEY?: string }
  /** 账本/审计/授权共用的 SQLite 路径；缺省取 VOIDIA_DB 或 <dataRoot>/core.sqlite。 */
  dbPath?: string
  /**
   * 记忆库路径。显式参数优先于 `VOIDIA_MEMORY_DB` 环境变量——测试里改环境变量
   * 会污染同进程并行跑的其它用例。
   */
  memoryDbPath?: string
  /** 测试注入点：替换 workspace-acl 的实现。 */
  aclOps?: BootAclOps
  /** 可选：显式指定强类型 `prts.config.json` 路径（缺省读 `<dataRoot>/prts.config.json`）。 */
  prtsConfigPath?: string
}

export interface StartedRuntime<TCtx = unknown> {
  readonly engine: RuntimeEngine
  readonly resolvedConfig: ResolvedVoidiaConfig
  readonly scaffolds: EffectiveScaffoldFlags
  /** 声明式上下文 provider 注册表（运行后可注册，如跨频道工作态势桥）。 */
  nativeProviders: NativeProviderRegistry
  memory?: MemoryStore
  distillSessionCards(sessionId: string): Promise<SessionDistillRow | undefined>
  kb?: KbStore
  persona?: PersonaStore
  bindSessionPersona(sessionId: string, preset: string): void
  personaForSession(sessionId: string): string | undefined
  skills?: SkillStore
  emotion?: EmotionStore
  dbPath: string
  ctx: TCtx
  ledger: Ledger
  authority: Authority
  approvalBridge: ApprovalBridge
  egressFirewall: EgressFirewall
  /** 权限治理 Phase 1：会话级策略运行态（policyMode / 只读叠压 / 继承）。 */
  policyStore: SessionPolicyStore
  toolNames: readonly string[]
  hostBridges?: () => readonly import('../native/native-tools.ts').HostBridgeStatus[]
  plugins: import('./tool-plugins.ts').PluginManager
  pluginToolNames: readonly string[]
  mcp: McpRuntimeHandle
  mcpToolNames: readonly string[]
  draftTaskForSession(sessionId: string): TaskId | undefined
  memoryScheduler?: MemoryScheduler
  hybridRouter: HybridRouter
  routeController: RouteController
  evolutionScheduler?: EvolutionScheduler
  runEvolutionReflect?: EvolutionRuntimeResult['runEvolutionReflect']
  runL3Draft?: EvolutionRuntimeResult['runL3Draft']
  clock?: WakeClock
  cost?: CostStore
  costCap: CostCapConfig
  arbiter: CostArbiter
  gpuMutex: LocalGpuMutex
  /** 异构 worker 路由解析（与 `voidia_subtask` / 后台 Actor 池同源）：`/dispatch` 依赖组装取它。 */
  workerRouteResolver: WorkerRouteResolver
  /** worker 实际路由登记到 `RouteController` 的回调：`/dispatch` 依赖组装取它。 */
  onWorkerSessionRoute: (sessionId: string, provider: string, model: string) => void
  /** 父会话当前回合起点（无活跃回合返回 undefined）：按父回合剩余预算裁剪子任务超时。 */
  turnStartedAtMs(sessionId: string): number | undefined
  silenceBudget: SilenceBudget
  priestessNotes?: PriestessNoteStore
  metaAssets?: MetaAssetGraph
  policyBundle: PolicyBundle
  episodes?: EpisodeStore
  canvasLayout?: CanvasLayoutStore
  canvasLayoutError?: string
  metaAssetInjection?: MetaAssetInjection
  episodeRecorder?: EpisodeRecorder
  devices: DeviceTwinRegistry
  voiceBridge: VoiceBridge
  closureSentinel: ClosureSentinel
  workspaceUndo: WorkspaceUndoService
  backgroundActors: BackgroundActorPool
  explorationStore?: ExplorationStore
  explorationBlackboard?: ExplorationBlackboard
  explorationRunner?: ExplorationRunner
  teamBoard?: TeamBoard
  ownerUiReceipts: OwnerUiReceiptQueue
  /** Wave 2A：取出并清除该会话最近一次防死循环自动熔断回执。 */
  consumeLoopAbortNotice(sessionId: string): string | undefined
  probeModelBackend(): Promise<ModelBackendStatus>
  modelBackendHealth: ModelBackendHeartbeatHandle
  sandboxBackend: 'local' | 'appcontainer'
  sandboxModeFor(session: unknown): string | undefined
  setSharedBranchDriftChecker?: (fn: ((sessionId: string, branchId: string) => string | null) | undefined) => void
  /** 草案只读锁提供方：Owner v2 生产接线注入后，PolicyEngine 快照可产出 draft-readonly 叠压层。 */
  setDraftReadonlyProvider?: (fn: ((sessionId: string, branchId: string) => boolean) | undefined) => void
  dispose(): Promise<void>
}
