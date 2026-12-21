/**
 * Wave 4 · 下游上下文注入器、回合记录器与压缩策略装配（自 `src/runtime/start.ts` 抽出，零 Cordis/DSH）：
 *
 * 严格保持 `agent/pre-step` 下游注入器挂载顺序：
 * `skillInjection` → `metaAssetInjection` →（回调挂载 `explorationTools`）→ `exploreBoardInjection`
 * → `episodeRecorder` / `sentinelGuard` → `emotionInjection` → `intentTrigger` →（回调挂载 `intentTools`）
 * → `failureMention` → `memoryInjection` → `sessionRecall` → `compactionPolicy` / `compactionSummaryBridge`
 * → `proactiveRecall` → `taskReminder` → `taskWorkbench` → `loopHint`。
 */
import { formatUnknownError } from '../../core/error-text.ts'
import type { Authority } from '../../authority/index.ts'
import type { CanvasLayoutStore } from '../../canvas/index.ts'
import { priceOf, type PriceTable } from '../../cost/index.ts'
import type { EmotionStore } from '../../emotion/index.ts'
import {
  attachExploreBoardInjection,
  type ExplorationBlackboard,
  type ExplorationRunner,
  type ExplorationStore,
  type TeamBoard,
} from '../../exploration/index.ts'
import type { Ledger } from '../../ledger/index.ts'
import {
  extractSlideOutConstraints,
  type MemoryStore,
  type PersonaScope,
} from '../../memory/index.ts'
import type { PersonaStore } from '../../persona/index.ts'
import type { ProactiveStore, SilenceBudget } from '../../proactive/index.ts'
import type { ReminderStore } from '../../reminders/index.ts'
import type {
  loadActivePolicyBundle,
  MetaAssetGraph,
  PolicyBundle,
  resolveExplorationPolicy,
  SkillStore,
} from '../../skills/index.ts'
import type { ClosureSentinel } from '../execution/closure-sentinel.ts'
import { resolveTurnTimeoutMs } from '../execution/agent-turn.ts'
import {
  compactionBudgetWarning,
  headroomForWindow,
  resolveCompactionBudget,
} from '../context/compaction-budget.ts'
import { attachCompactionPolicy } from '../context/compaction-policy-attach.ts'
import { resolveThresholdRatio } from '../context/compaction-policy.ts'
import { attachCompactionSummaryBridge } from '../context/compaction-summary-bridge.ts'
import { attachEmotionInjection } from '../context/emotion-inject.ts'
import { attachFailureMention, createMemoryRecallSignal } from '../cognition/emotion-memory.ts'
import {
  attachEpisodeRecorder,
  resolveEpisodePrivacyTier,
  type EpisodeRecorder,
  type EpisodeStore,
} from '../evolution/episode-recorder.ts'
import type { HarnessTier } from '../execution/harness-tier.ts'
import { attachIntentTrigger } from '../cognition/intent-trigger.ts'
import type { LedgerHooks } from '../guards/ledger-wiring.ts'
import { attachLoopHintInjection } from '../context/loop-hint-inject.ts'
import { attachMemoryInjection } from '../context/memory-inject.ts'
import { attachMetaAssetInjection, type MetaAssetInjection } from '../context/meta-asset-inject.ts'
import { attachProactiveRecall } from '../context/proactive-recall.ts'
import type { RouteController } from '../providers/route-controller.ts'
import {
  attachRuntimeMeterInjection,
  resolveRuntimeMeterEnabled,
  type SessionMeterTracker,
} from '../context/runtime-meter-inject.ts'
import { attachSessionRecall } from '../context/session-recall.ts'
import { attachSkillInjection } from '../context/skill-inject.ts'
import { supersededSkillIdsFromMetaAssets } from '../cognition/skill-meta-bridge.ts'
import type { StepCoordinator } from '../execution/step-coordination.ts'
import { attachTaskReminder } from '../context/task-reminder.ts'
import { attachTaskWorkbenchInjection } from '../context/task-workbench-inject.ts'
import { createCanvasWiresProvider, resolveCanvasWiresBudget } from '../context/canvas-wires-inject.ts'
import type { ContextChannel, NativeProviderRegistry } from '../context/declarative-providers.ts'
import type { EffectiveScaffoldFlags } from '../scaffolds/index.ts'
import type { VoidiaConfig } from '../config/voidia-config.ts'
import type { DisposeRegistry } from './disposables.ts'
import type { RuntimeHostSeam } from './host-seam.ts'
import type { MemoryRetrievalSetup } from './memory-runtime.ts'
import { readVoidiaEnv } from '../../core/env-compat.ts'

export interface WireCompactionAndInjectorsInput {
  host: RuntimeHostSeam
  workspace: string
  ledger: Ledger
  authority: Authority
  memory?: MemoryStore
  skills?: SkillStore
  emotion?: EmotionStore
  persona?: PersonaStore
  proactiveMentions?: ProactiveStore
  reminders?: ReminderStore
  metaAssets?: MetaAssetGraph
  loadedPolicy: ReturnType<typeof loadActivePolicyBundle>
  policyBundle: PolicyBundle
  explorationPolicy: ReturnType<typeof resolveExplorationPolicy>
  explorationBlackboard?: ExplorationBlackboard
  explorationRunner?: ExplorationRunner
  explorationStore?: ExplorationStore
  teamBoard?: TeamBoard
  episodes?: EpisodeStore
  canvasLayout?: CanvasLayoutStore
  silenceBudget: SilenceBudget
  closureSentinel: ClosureSentinel
  stepCoord: StepCoordinator
  tier1IncludedBySession: ReadonlyMap<string, Set<string>>
  injectBudgetTokens: number
  retrieval: MemoryRetrievalSetup
  costPrice: PriceTable
  ledgerHooks: LedgerHooks
  sessionMeter: SessionMeterTracker
  harnessTier?: HarnessTier
  scaffolds?: EffectiveScaffoldFlags
  prtsConfig?: VoidiaConfig
  personaForSession: (sid: string) => string | undefined
  personaScopeForSession: (sid: string) => PersonaScope
  getRouteController: () => RouteController | undefined
  onMetaAssetReady: (metaAssetInjection: MetaAssetInjection | undefined) => readonly string[]
  onIntentReady: () => readonly string[]
  declarativeRegistry?: NativeProviderRegistry
  disposables: DisposeRegistry
}

export interface CompactionAndInjectorsResult {
  metaAssetInjection?: MetaAssetInjection
  episodeRecorder?: EpisodeRecorder
  intentTrigger?: ReturnType<typeof attachIntentTrigger>
  explorationToolNames: readonly string[]
  intentToolNames: readonly string[]
  prepareSessionCompaction: (sessionId: string) => void
}

export function wireCompactionAndInjectors(
  input: WireCompactionAndInjectorsInput,
): CompactionAndInjectorsResult {
  const {
    host,
    workspace,
    ledger,
    authority,
    memory,
    skills,
    emotion,
    persona,
    proactiveMentions,
    reminders,
    metaAssets,
    loadedPolicy,
    policyBundle,
    explorationPolicy,
    explorationBlackboard,
    explorationRunner,
    teamBoard,
    episodes,
    silenceBudget,
    closureSentinel,
    stepCoord,
    tier1IncludedBySession,
    injectBudgetTokens,
    retrieval,
    costPrice,
    ledgerHooks,
    sessionMeter,
    harnessTier = 'guided',
    scaffolds,
    prtsConfig,
    personaForSession,
    personaScopeForSession,
    getRouteController,
    onMetaAssetReady,
    onIntentReady,
    declarativeRegistry,
    disposables,
  } = input

  const attachContextSource = <T extends { dispose(): void }>(
    id: string,
    channel: ContextChannel,
    attachFn: (hookCtx: RuntimeHostSeam['hooks']) => T,
    after?: readonly string[],
  ): T => {
    if (declarativeRegistry === undefined) {
      const handle = attachFn(host.hooks)
      disposables.add('hooks', () => handle.dispose(), id)
      return handle
    }
    const reg = declarativeRegistry.registerPreStepAdapter({
      id,
      channel,
      ...(after === undefined ? {} : { after }),
      lifecycleHooks: host.hooks,
      attach: (h) => attachFn(h as unknown as RuntimeHostSeam['hooks']),
    })
    disposables.add('hooks', () => {
      reg.unregister()
      reg.handle.dispose()
    }, id)
    return reg.handle
  }

  const isThinTier = harnessTier === 'thin'

  // Active skills are adopted know-how, not teaching scaffolding. Keeping
  // them injected in thin lets the stronger cloud model discover the skill
  // library without re-exposing the low-frequency skill-management tools.
  const skillInjection = skills === undefined ? undefined : attachContextSource(
    'skill',
    'ephemeral',
    (hookCtx) => attachSkillInjection(
      hookCtx,
      {
        store: skills,
        taskForSession: (sid) => ledger.taskForSession(sid),
        ...(isThinTier ? { candidateReminder: false } : {}),
        ...(metaAssets === undefined ? {} : { excludeSkillIds: () => supersededSkillIdsFromMetaAssets(metaAssets) }),
      },
    ),
  )

  const metaAssetInjection = isThinTier || metaAssets === undefined || readVoidiaEnv(process.env, 'VOIDIA_META_ASSET_INJECT') === 'off'
    ? undefined
    : attachContextSource(
      'meta-asset',
      'ephemeral',
      (hookCtx) => attachMetaAssetInjection(
        hookCtx,
        {
          graph: metaAssets,
          ...(loadedPolicy.sourceAssetId === undefined ? {} : { activePolicyAssetId: loadedPolicy.sourceAssetId }),
          recentErrorTags: (sid) => stepCoord.recentErrorTagsFor(sid),
          taskForSession: (sid) => {
            const direct = ledger.taskForSession(sid)
            if (direct !== undefined) return direct
            const tid = explorationRunner?.taskIdForSession(sid)
            if (tid === undefined) return undefined
            try { return ledger.get(tid) } catch { return undefined }
          },
          ...(explorationRunner === undefined
            ? {}
            : {
                resolveBranchContext: (sid) => {
                  const b = explorationRunner.branchForSession(sid)
                  const tid = explorationRunner.taskIdForSession(sid)
                  return b === undefined || tid === undefined ? undefined : { taskId: tid, branchId: b.branchId }
                },
              }),
        },
      ),
    )

  const explorationToolNames = onMetaAssetReady(metaAssetInjection)

  const exploreBoardInjection = (
    teamBoard === undefined
    && (explorationBlackboard === undefined || explorationRunner === undefined)
  )
    ? undefined
    : attachContextSource(
      'explore-board',
      'ephemeral',
      (hookCtx) => attachExploreBoardInjection(
        hookCtx,
        {
          maxTokens: explorationPolicy.boardInjectMaxTokens,
          resolveScopeForSession: (sid) => {
            if (explorationBlackboard !== undefined && explorationRunner !== undefined) {
              const runId = explorationRunner.runIdForSession(sid)
              if (runId !== undefined) {
                const branch = explorationRunner.branchForSession(sid)
                return {
                  board: explorationBlackboard,
                  runId,
                  label: '探索共享黑板',
                  ...(branch === undefined ? {} : { branchId: branch.branchId }),
                }
              }
              const bound = ledger.taskForSession(sid)
              if (bound !== undefined) {
                const runs = explorationRunner.listRuns({ taskId: bound.id })
                const active = [...runs].reverse().find(
                  (r) => r.phase === 'scout' || r.phase === 'deep' || r.phase === 'converge',
                )
                if (active !== undefined) {
                  return { board: explorationBlackboard, runId: active.runId, label: '探索共享黑板' }
                }
              }
            }
            if (teamBoard !== undefined) {
              const member = teamBoard.memberForSession(sid)
              if (member !== undefined && member.profile !== 'verifier') {
                return {
                  board: teamBoard,
                  runId: member.teamId,
                  branchId: member.memberId,
                  label: '专才协作黑板',
                }
              }
            }
            return undefined
          },
        },
      ),
    )
  void skillInjection
  void exploreBoardInjection

  const episodeRecorder = episodes === undefined || readVoidiaEnv(process.env, 'VOIDIA_EPISODES') === 'off'
    ? undefined
    : attachEpisodeRecorder({
      ctx: host.hooks,
      ...(host.events === undefined ? {} : { events: host.events }),
      store: episodes,
      modelProfileId: readVoidiaEnv(process.env, 'VOIDIA_LLM_MODEL') ?? 'deepseek-flash',
      privacyTier: prtsConfig?.privacy.defaultEpisodeTier
        ?? resolveEpisodePrivacyTier(readVoidiaEnv(process.env, 'VOIDIA_EPISODE_PRIVACY_TIER')),
      taskForSession: (sid) => {
        const direct = ledger.taskForSession(sid)
        if (direct !== undefined) return direct
        const tid = explorationRunner?.taskIdForSession(sid)
        if (tid === undefined) return undefined
        try { return ledger.get(tid) } catch { return undefined }
      },
      recordUnboundSignificantTurns: true,
      significantMinToolCalls: 3,
      priceForSession: (sid, u) => priceOf(u, getRouteController()?.priceForSession(sid) ?? costPrice),
      getInjectedAssetIds: (sid) => metaAssetInjection?.injectedAssetIdsForSession(sid) ?? [],
    })
  if (episodeRecorder !== undefined) {
    disposables.add('hooks', () => episodeRecorder.dispose(), 'episodeRecorder')
  }

  const detachSentinelGuard = metaAssets === undefined ? undefined : host.events?.on('agent/turn-stopping', () => {
    try {
      if (metaAssets.list({ phase: 'canary' }).length > 0) closureSentinel.evaluate()
    } catch { /* 守护失败不影响对话 */ }
  })
  disposables.add('hooks', detachSentinelGuard, 'detachSentinelGuard')

  const emotionInjection = isThinTier || emotion === undefined ? undefined : attachContextSource(
    'emotion',
    'ephemeral',
    (hookCtx) => attachEmotionInjection(hookCtx, { store: emotion }),
    ['failure-mention', 'memory'],
  )
  void emotionInjection

  const intentTrigger = isThinTier || memory === undefined ? undefined : attachContextSource(
    'intent',
    'ephemeral',
    (hookCtx) => attachIntentTrigger(hookCtx, { store: memory }),
  )

  const injectLimit = prtsConfig !== undefined
    ? prtsConfig.context.memoryInjectLimit
    : (() => {
        const raw = Number(readVoidiaEnv(process.env, 'VOIDIA_MEMORY_INJECT_LIMIT') ?? '5')
        return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 5
      })()
  const factQuota = prtsConfig !== undefined
    ? prtsConfig.context.factQuota
    : (() => {
        const raw = Number(readVoidiaEnv(process.env, 'VOIDIA_FACT_QUOTA') ?? (readVoidiaEnv(process.env, 'VOIDIA_DISTILL_ON_EXIT') === '0' ? '0' : '2'))
        return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0
      })()
  const intentToolNames = onIntentReady()

  const failureMention = isThinTier || emotion === undefined ? undefined : attachContextSource(
    'failure-mention',
    'signal',
    (hookCtx) => attachFailureMention(hookCtx, { emotion, ledger }),
  )
  void failureMention

  const compactedSessions = new Set<string>()
  const { reranker, cognitiveRecall, cognitiveRecallOpts } = retrieval
  const memoryInjection = memory === undefined ? undefined : attachContextSource(
    'memory',
    'persistent',
    (hookCtx) => attachMemoryInjection(
      hookCtx,
      {
        store: memory,
        limit: injectLimit,
        factQuota,
        budget: { maxTokens: injectBudgetTokens },
        includeOwnSession: (sessionId: string) => compactedSessions.has(sessionId),
        ...cognitiveRecallOpts,
        obsQuota: 3,
        personaScopeForSession,
        ...(cognitiveRecall ? { includeCognitiveContext: true } : {}),
        ...(reranker === undefined ? {} : { reranker }),
        onCognitiveLocalOnly: (sid, keys) => {
          authority.markSessionLocalOnly(sid, { source: `memory-inject-cognitive:${keys.join(',')}` })
        },
        onHits: (hits, hitCtx) => {
          const localOnlyIds = hits.filter((h) => h.sensitivity === 'local-only').map((h) => h.id)
          if (localOnlyIds.length > 0 && hitCtx.sessionId !== '') {
            authority.markSessionLocalOnly(hitCtx.sessionId, {
              source: `memory-inject:${localOnlyIds.join(',')}`,
            })
          }
          if (emotion !== undefined) {
            createMemoryRecallSignal({ emotion })(hits, hitCtx)
          }
        },
        excludeHitIds: (sid) => {
          const pro = stepCoord.proactiveIdsFor(sid)
          const t1 = tier1IncludedBySession.get(sid)
          if (pro === undefined || pro.size === 0) return t1
          if (t1 === undefined || t1.size === 0) return pro
          return new Set([...pro, ...t1])
        },
        onInjectedIds: (sid, ids) => { stepCoord.markMemoryIds(sid, ids) },
      },
    ),
    ['failure-mention', 'proactive'],
  )
  void memoryInjection

  const sessionRecall = memory === undefined ? undefined : attachContextSource(
    'session-recall',
    'persistent',
    (hookCtx) => attachSessionRecall(
      hookCtx,
      {
        store: memory,
        ledger,
        excludeTaskId: (sid) => {
          const bound = ledger.taskForSession(sid)
          return bound !== undefined && bound.phase !== 'done' && bound.phase !== 'cancelled' ? bound.id : undefined
        },
        onLocalOnlyHits: (sid) => {
          authority.markSessionLocalOnly(sid, { source: 'session-recall' })
        },
      },
    ),
  )
  void sessionRecall

  const compactionRatio = prtsConfig !== undefined
    ? { ratio: prtsConfig.compaction.thresholdRatio, source: 'config' as const }
    : resolveThresholdRatio(readVoidiaEnv(process.env, 'VOIDIA_COMPACT_RATIO'))
  console.error(
    `[voidia] 压缩阈值 ${compactionRatio.ratio === undefined ? '（配置不成立）' : String(compactionRatio.ratio)}`
    + ` 来源 ${
      compactionRatio.source === 'config' ? 'prts.config / VOIDIA_COMPACT_RATIO'
        : compactionRatio.source === 'dsh-default' ? 'DSH 默认（未做 Voidia 决定）' : '非法配置'
    }`,
  )
  const compactionBudget = prtsConfig !== undefined
    ? {
        maxTokens: prtsConfig.compaction.maxOutputTokens,
        headroomRatio: prtsConfig.compaction.headroomRatio,
        ...(prtsConfig.compaction.headroomTokens === undefined
          ? {}
          : { headroomTokens: prtsConfig.compaction.headroomTokens }),
        problems: [] as string[],
      }
    : resolveCompactionBudget()
  for (const problem of compactionBudget.problems) console.error(`[voidia] ${problem}`)
  console.error(`[voidia] 压缩预算 maxTokens=${compactionBudget.maxTokens}`
    + ` headroom=窗口×${compactionBudget.headroomRatio.toFixed(4)}`
    + `${compactionBudget.headroomTokens === undefined ? '' : `（显式固定 ${compactionBudget.headroomTokens}）`}`
    + '（与 dsh-compaction-basic 同源：压力预算 = 窗口 − 输出预留 − 余量）')

  const measureSessionTokens = (agent: unknown): number | undefined => {
    try {
      const meter = host.services.get('tokenMeter') as
        { measure?: (s: unknown) => { totalTokens?: number } } | undefined
      const m = meter?.measure?.((agent as { session?: unknown } | undefined)?.session)
      return typeof m?.totalTokens === 'number' ? m.totalTokens : undefined
    } catch { return undefined }
  }
  const resolveSessionWindow = async (agent: unknown): Promise<number | undefined> => {
    try {
      const header = (agent as { session?: { requestHeader?: () => unknown } } | undefined)
        ?.session?.requestHeader?.() as { config?: { provider?: unknown; model?: unknown } } | undefined
      const provider = header?.config?.provider
      const model = header?.config?.model
      if (typeof provider !== 'string' || typeof model !== 'string') return undefined
      const llm = host.services.get('llm') as
        { resolveModelInfo?: (p: string, m: string) => Promise<{ context?: { contextWindow?: number } }> } | undefined
      const info = await llm?.resolveModelInfo?.(provider, model)
      const w = info?.context?.contextWindow
      return typeof w === 'number' && w > 0 ? w : undefined
    } catch { return undefined }
  }

  const lastCompactionDecision = new Map<string, string>()
  const extractedConstraintTurnCounts = new Map<string, number>()
  const prepareSessionCompaction = (sessionId: string): void => {
    if (sessionId === '') return
    compactedSessions.add(sessionId)
    if (memory === undefined) return
    try {
      const turns = memory.turnsForSession(sessionId, { limit: 200 })
      const prevCount = extractedConstraintTurnCounts.get(sessionId) ?? 0
      if (turns.length > prevCount) {
        extractSlideOutConstraints(memory, turns, { sessionId })
        extractedConstraintTurnCounts.set(sessionId, turns.length)
      }
    } catch (error) {
      console.error(
        `[voidia] pre-compaction constraint extraction failed: ${
          formatUnknownError(error)
        }`,
      )
    }
  }
  let budgetWarned = false
  const compactionPolicy = attachContextSource(
    'compaction-policy',
    'signal',
    (hookCtx) => attachCompactionPolicy(
      hookCtx,
      {
        config: {
          thresholdRatio: compactionRatio.ratio ?? Number.NaN,
          outputReserve: compactionBudget.maxTokens,
          headroomForWindow: (window: number) => headroomForWindow(window, compactionBudget),
          ...(compactionBudget.headroomTokens === undefined ? {} : { safetyMargin: compactionBudget.headroomTokens }),
          enabled: prtsConfig !== undefined
            ? prtsConfig.compaction.enabled
            : readVoidiaEnv(process.env, 'VOIDIA_COMPACT_POLICY') !== 'off',
        },
        measure: measureSessionTokens,
        resolveWindow: resolveSessionWindow,
        record: (row) => {
          if (row.action === 'compact') {
            prepareSessionCompaction(row.sessionId)
          }
          if (!budgetWarned && row.contextWindow !== undefined) {
            budgetWarned = true
            const warning = compactionBudgetWarning(row.contextWindow, compactionBudget)
            if (warning !== null) console.error(warning)
          }
          const key = `${row.action}${row.reason === undefined ? '' : `/${row.reason}`}`
          const previous = lastCompactionDecision.get(row.sessionId)
          if (previous === key) return
          lastCompactionDecision.set(row.sessionId, key)
          console.error(
            `[voidia] 压缩决策 ${row.action}${row.reason === undefined ? '' : `/${row.reason}`}`
            + `${row.usedTokens === undefined ? '' : ` 已用 ${row.usedTokens}`}`
            + `${row.contextWindow === undefined ? '' : ` 窗口 ${row.contextWindow}`}`
            + `${row.sessionId === '' ? '' : ` 会话 ${row.sessionId}`}`,
          )
        },
      },
    ),
  )
  void compactionPolicy

  const compactionSummaryBridge = memory === undefined ? undefined : attachCompactionSummaryBridge(
    host.hooks,
    {
      store: memory,
      onCompacted: (sid) => { if (sid !== '') compactedSessions.add(sid) },
    },
  )
  if (compactionSummaryBridge !== undefined) {
    disposables.add('hooks', () => compactionSummaryBridge.dispose(), 'compactionSummaryBridge')
  }

  const proactiveRecall = isThinTier || memory === undefined || proactiveMentions === undefined ? undefined : attachContextSource(
    'proactive',
    'ephemeral',
    (hookCtx) => attachProactiveRecall(
      hookCtx,
      {
        store: memory,
        mentions: proactiveMentions,
        enabled: prtsConfig !== undefined ? prtsConfig.proactive.enabled : readVoidiaEnv(process.env, 'VOIDIA_PROACTIVE') !== 'off',
        silenceBudget,
        ...(persona === undefined
          ? {}
          : {
              activePersona: (sid?: string) => (sid !== undefined ? personaForSession(sid) : undefined) ?? persona.activePreset(),
              proactiveProfileForPersona: (preset: string) => persona.get(preset)?.profile?.proactiveProfile,
            }),
        usePersonaPace: prtsConfig !== undefined
          ? prtsConfig.proactive.usePersonaPace
          : (readVoidiaEnv(process.env, 'VOIDIA_PROACTIVE_PERSONA_PACE') ?? '').toLowerCase() !== 'off',
        shouldYield: ({ sessionId, step }) => step > 0 && ledger.taskForSession(sessionId)?.phase === 'active',
        excludeMemoryIds: (sid) => stepCoord.memoryIdsFor(sid),
        onPickedMemoryId: (sid, id) => { stepCoord.markProactiveId(sid, id) },
      },
    ),
  )
  void proactiveRecall

  const reminderHoursRaw = prtsConfig !== undefined
    ? prtsConfig.proactive.taskReminderHours
    : Number(readVoidiaEnv(process.env, 'VOIDIA_TASK_REMINDER_HOURS') ?? '2')
  const taskReminder = isThinTier || reminders === undefined || readVoidiaEnv(process.env, 'VOIDIA_TASK_REMINDER') === 'off'
    ? undefined
    : attachContextSource(
      'task-reminder',
      'ephemeral',
      (hookCtx) => attachTaskReminder(
        hookCtx,
        {
          ledger: { list: () => ledger.list() },
          store: reminders,
          excludeTaskId: (sid) => {
            const bound = ledger.taskForSession(sid)
            return bound !== undefined && bound.phase !== 'done' && bound.phase !== 'cancelled' ? bound.id : undefined
          },
          ...(Number.isFinite(reminderHoursRaw) && reminderHoursRaw >= 0
            ? { staleAfterMs: reminderHoursRaw * 3_600_000 }
            : {}),
        },
      ),
    )
  void taskReminder

  const taskWorkbench = scaffolds?.taskWorkbench === false || readVoidiaEnv(process.env, 'VOIDIA_TASK_WORKBENCH') === 'off'
    ? undefined
    : attachContextSource(
      'task-workbench',
      'ephemeral',
      (hookCtx) => attachTaskWorkbenchInjection(
        hookCtx,
        {
          ledger,
          workspace,
          maxEntries: policyBundle.workbenchMaxEntries,
          ...(isThinTier ? { concise: true } : {}),
          ...(policyBundle.verifyOutputKeysBeforeEvidence === true ? { verifyOutputKeysBeforeEvidence: true } : {}),
          explorationTriggerMode: explorationPolicy.triggerMode,
          hasExplorationTools: explorationToolNames.length > 0,
          isSubagentSession: (sid) => authority.isSubagentSession(sid),
          ...(explorationRunner === undefined
            ? {}
            : {
                hasActiveExplorationRun: (tid) => explorationRunner
                  .listRuns({ taskId: tid })
                  .some((r) => r.phase === 'scout' || r.phase === 'deep' || r.phase === 'converge'),
              }),
          isStuckSession: (sid) => authority.auditLog
            .query({ kinds: ['tool.loop.suspected'], limit: 50 })
            .some((e) => e.event.kind === 'tool.loop.suspected' && e.event.sessionId === sid),
        },
      ),
    )
  void taskWorkbench

  const fallbackWindowRaw = Number(process.env.DSH_CONTEXT_WINDOW ?? '')
  const fallbackWindow = Number.isFinite(fallbackWindowRaw) && fallbackWindowRaw > 0 ? fallbackWindowRaw : undefined
  const runtimeMeter = scaffolds?.runtimeMeter === false || !resolveRuntimeMeterEnabled()
    ? undefined
    : attachContextSource(
      'meter',
      'ephemeral',
      (hookCtx) => attachRuntimeMeterInjection(
        hookCtx,
        {
          tracker: sessionMeter,
          measureContextTokens: measureSessionTokens,
          resolveContextWindow: async (agent) => (await resolveSessionWindow(agent)) ?? fallbackWindow,
          turnStartedAtMs: (sid) => ledgerHooks.turnStartedAtMs(sid),
          turnTimeoutMs: () => resolveTurnTimeoutMs(),
          taskBudgetForSession: (sid) => {
            const task = ledger.taskForSession(sid)
            if (task === undefined || task.phase === 'done' || task.phase === 'cancelled') return undefined
            const rounds = task.budget.maxRounds
            const costUsd = task.budget.maxCostUsd
            if (rounds === undefined && costUsd === undefined) return undefined
            return {
              ...(rounds === undefined ? {} : { rounds }),
              usedRounds: task.usage.rounds,
              ...(costUsd === undefined ? {} : { costUsd }),
              usedCostUsd: task.usage.costUsd,
            }
          },
        },
      ),
    )
  void runtimeMeter

  const loopHint = scaffolds?.loopHint === false || readVoidiaEnv(process.env, 'VOIDIA_LOOP_HINT') === 'off'
    ? undefined
    : attachContextSource(
      'loop-hint',
      'ephemeral',
      (hookCtx) => attachLoopHintInjection(
        hookCtx,
        { consumeHint: (sid) => ledgerHooks.consumeLoopHint(sid) },
      ),
    )
  void loopHint

  if (input.canvasLayout !== undefined && declarativeRegistry !== undefined) {
    const offCanvasWires = declarativeRegistry.register(createCanvasWiresProvider({
      store: input.canvasLayout,
      authority,
      workspace,
      protectedRoots: [...authority.protectedRootPaths()],
      maxTokens: resolveCanvasWiresBudget(),
      ...(input.explorationStore === undefined ? {} : { explorationStore: input.explorationStore }),
    }))
    disposables.add('hooks', () => offCanvasWires(), 'canvasWires')
  }

  return {
    ...(metaAssetInjection === undefined ? {} : { metaAssetInjection }),
    ...(episodeRecorder === undefined ? {} : { episodeRecorder }),
    ...(intentTrigger === undefined ? {} : { intentTrigger }),
    explorationToolNames,
    intentToolNames,
    prepareSessionCompaction,
  }
}
