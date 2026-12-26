/**
 * owner-mutate.ts 的公开类型契约：面板直操依赖注入面、状态补丁与模型登记口。
 */
import type { AuditLog } from '../../audit/index.ts'
import type { Authority } from '../../authority/index.ts'
import type { DeviceTwinRegistry } from '../../devices/index.ts'
import type { EmotionStore } from '../../emotion/index.ts'
import type { KbStore } from '../../kb/index.ts'
import type { Ledger } from '../../ledger/index.ts'
import type { MemoryStore } from '../../memory/index.ts'
import type { PersonaStore } from '../../persona/index.ts'
import type { PriestessNoteStore, SilenceBudget } from '../../proactive/index.ts'
import type { MetaAssetGraph, SkillStore } from '../../skills/index.ts'
import type { ExplorationRunner, ExplorationStore } from '../../exploration/index.ts'
import type { L3DraftRequest, L3FactoryResult } from '../guards/l3-plugin-factory.ts'
import type { MetaAssetInjection } from '../context/meta-asset-inject.ts'
import type { EpisodeRecorder, EpisodeStore } from '../evolution/episode-recorder.ts'
import type { EvolutionRuntimeResult } from '../boot/evolution-wiring.ts'
import type { BackgroundActorPool } from '../workers/background-actors.ts'
import type { WorkspaceUndoService } from '../execution/workspace-undo.ts'
import type { DispatchOutcome } from '../execution/dispatcher.ts'
import type { RouteController } from '../providers/route-controller.ts'
import type { ModelProviders } from '../providers/model-providers.ts'
import type { McpRuntimeHandle } from '../boot/mcp-wiring.ts'
import type { PersonaChannelSwitchResult } from './persona-channels.ts'
import type { WakeClock } from '../cognition/wake-clock.ts'
import type { CleanVerifyOwnerOutcome } from '../workers/owner-clean-verify.ts'
import type { OwnerMutateRequest, OwnerMutateResultPush, StatePatchDomain } from '../owner-protocol.ts'

export type OwnerMutateCommit = (
  req: OwnerMutateRequest,
  domain: StatePatchDomain,
  patch: unknown,
  data: unknown,
  receipt: string,
) => OwnerMutateResultPush

export interface OwnerMutateAgentRegistry {
  list?(): Array<{ session?: { id?: string } }>
  get?(id: string): {
    status?: string
    session?: { id?: string; append?(evOrType: unknown, data?: unknown): void }
    model?: {
      current?(): { provider: string; model: string; reasoningEffort?: string } | undefined
      select?(sel: { provider: string; model: string; reasoningEffort?: string }): void
    }
  } | undefined
}

export interface OwnerMutatePatch {
  domain: StatePatchDomain
  op: string
  patch: unknown
  receipt: string
  ts: number
}

export interface OwnerMutateDeps {
  ledger?: Ledger
  memory?: MemoryStore
  kb?: KbStore
  extractPdf?: (filePath: string) => { text: string; pageStarts: number[] } | Promise<{ text: string; pageStarts: number[] }>
  persona?: PersonaStore
  skills?: SkillStore
  /** 验收/驳回后写情绪与经验事实（与 v1 斜杠共用 task-outcome-feedback）。 */
  emotion?: EmotionStore
  silenceBudget?: SilenceBudget
  authority?: Authority
  auditLog?: AuditLog
  priestessNotes?: PriestessNoteStore
  metaAssets?: MetaAssetGraph
  devices?: DeviceTwinRegistry
  agents?: OwnerMutateAgentRegistry
  backgroundActors?: Pick<BackgroundActorPool, 'get' | 'cancel' | 'resume' | 'submit' | 'submitRelay'>
  explorationRunner?: Pick<ExplorationRunner, 'steerBranch' | 'pruneBranch' | 'getRunStatus'>
  explorationStore?: ExplorationStore
  metaAssetInjection?: Pick<MetaAssetInjection, 'recordBranchOutcome' | 'recordTaskOutcome'>
  episodeRecorder?: Pick<EpisodeRecorder, 'finalizeTaskOutcome'>
  episodes?: EpisodeStore
  runEvolutionReflect?: EvolutionRuntimeResult['runEvolutionReflect']
  runL3Draft?: (req: L3DraftRequest) => Promise<L3FactoryResult>
  routeController?: Pick<RouteController, 'setMode' | 'snapshot' | 'maybeFallback' | 'selectProvider'>
  modelProviders?: Pick<ModelProviders, 'connect'>
  plugins?: Pick<import('../boot/tool-plugins.ts').PluginManager, 'toggle' | 'revoke' | 'packages'>
  mcp?: Pick<McpRuntimeHandle, 'snapshot'>
  workspaceUndo?: WorkspaceUndoService
  /**
   * `/dispatch` 直操的注入实现：与 v1 斜杠共用 `dispatchTasks`，但费用闸门、
   * 当前会话与 workspace 由入口装配，owner-mutate 只做参数校验与回执。
   */
  dispatchTask?: (task: string, taskId?: string) => Promise<readonly DispatchOutcome[]>
  workspace?: string
  dataRoot?: string
  /** 模型建 draft 任务的会话指针（`/task-approve` 无参时用），与 v1 同源。 */
  draftTaskForSession?: (sessionId: string) => string | undefined
  /** 费用闸门；返回非空字符串表示超限，`/dispatch --bg` 与 `/verify-clean` 走同一道。 */
  costBlocked?: () => string | undefined
  /** 自主时钟句柄（`/clock` 的 v2 薄封套）。 */
  clock?: Pick<WakeClock, 'stats' | 'tick'>
  /** `/verify-clean` 注入实现：与 v1 斜杠共用 `executeOwnerCleanVerify`，由入口装配依赖。 */
  verifyClean?: (input: { raw: string; sessionId: string }) => Promise<CleanVerifyOwnerOutcome>
  currentSessionId(): string
  /** 双人格独立频道切换钩子；提供时 `persona.switch` 同步切换至目标频道专属会话。 */
  switchPersonaChannel?: (preset: string) => Promise<PersonaChannelSwitchResult>
  onPatch?: (patch: OwnerMutatePatch) => void
  onReceipt?: (sessionId: string, receipt: string) => void
}
