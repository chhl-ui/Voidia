/**
 * 只读查询处理器：`query` 请求 → 库层快照。
 *
 * ## 为什么单独一层
 *
 * `chat-serve.ts` 与 `test/runtime/terminal-pipe.test.ts` 的 rig 要装同一个处理器，而那条
 * 测试自己的纪律是「组装与入口同构」——两边各写一份取数逻辑，同构就只能靠人眼比对。
 * 协议词表在 `owner-protocol.ts`，本文件只负责「取数 + 形状」，不碰传输。
 *
 * ## 只读是硬边界
 *
 * 这里只调 `list()` / `taskForSession()` / `listIntents()` / `search()`：不写账本、
 * 不写会话事件、不落记忆 turn、不进审计。所有写操作（验收、驳回、取消、批准、切档、
 * 遗忘、更正、切会话）继续走 `/` 命令，owner 通道的写路径与审计链原样不动。
 *
 * ## 当前会话为什么是函数
 *
 * `currentSessionId` 用取值函数而不是字符串：`/switch` / `/new` 会替换当前会话，而处理器
 * 在管道监听时就已经构造（早于 runChat）。传值会让切走之后的 `boundTaskId` 一直指向旧会话。
 *
 * ## 未知 what 为什么回 `query.result` 而不是 `error`
 *
 * 客户端按 `id` 配对结果；收到没有 id 的 `error{bad-request}` 会判成「服务端不支持
 * query」并在本次连接内永久停用查询。把「字段写错」放大成「整条链路不可用」不值得。
 */
import { formatUnknownError } from '../../core/error-text.ts'
import {
  isSyntheticSessionId,
  listSessions,
  readSessionTitle,
  readSessionTranscriptFromDisk,
} from '../cognition/session-table.ts'
import { findForOwner } from '../../memory/forget-flow.ts'
import { queryErrorPush, queryResultPush } from '../owner-protocol.ts'
import type { QueryRequest, QueryResultPush } from '../owner-protocol.ts'
import type { WorkspaceUndoService } from '../execution/workspace-undo.ts'
import type { Ledger, TaskId } from '../../ledger/index.ts'
import type { InjectionRecord, MemoryStore } from '../../memory/index.ts'
import type { PersonaStore } from '../../persona/index.ts'
import type { PriestessNoteStore, SilenceBudget } from '../../proactive/index.ts'
import type { MetaAssetGraph, SkillStore } from '../../skills/index.ts'
import type { DeviceTwinRegistry } from '../../devices/index.ts'
import { listSelectableProfiles, readProfile, resolveProfile } from '../providers/model-profile.ts'
import type { ClosureSentinel } from '../execution/closure-sentinel.ts'
import { checkCostGate, startOfLocalDay, type CostCapConfig } from '../../cost/gate.ts'
import type { CostStore } from '../../cost/types.ts'
import type { EmotionStore } from '../../emotion/index.ts'
import type { KbStore } from '../../kb/index.ts'
import { buildReturnHandoff } from '../native/owner-v2-stage4.ts'
import type { EpisodeStore } from '../evolution/episode-recorder.ts'
import { listPrivateCaptureCandidates } from '../evolution/episode-sanitize.ts'
import { DEFAULT_EVOLUTION_MONTHLY_CAP_USD, type EvolutionScheduler } from '../evolution/evolution-scheduler.ts'
import { startOfLocalMonth } from '../providers/hybrid-router.ts'
import { auditMetaAssetImpact } from '../evolution/rsi-diagnosis.ts'
import { findPromotableSkills } from '../cognition/skill-meta-bridge.ts'
import { listL3PluginViews } from '../guards/l3-plugin-factory.ts'
import { buildTrialReport } from './trial-report.ts'
import { buildM4TrialReport } from './m4-trial-report.ts'
import type { ExplorationRunner, ExplorationStore, TeamBoard } from '../../exploration/index.ts'
import type { RouteController } from '../providers/route-controller.ts'
import type { ModelProviders } from '../providers/model-providers.ts'
import type { BackgroundActorPool } from '../workers/background-actors.ts'
import type { ModelBackendHealthSnapshot } from '../providers/model-probe.ts'
import type { McpRuntimeHandle } from '../boot/mcp-wiring.ts'
import { listMcpPresets, readMcpConfig } from '../guards/mcp-registry.ts'
import { readVoidiaEnv } from '../../core/env-compat.ts'

/** `ctx.get('agents')` 的公开面（`list()` 给 live 会话，`get()` 拿会话对象）。 */
export interface QueryAgentRegistry {
  list?(): Array<{ session?: { id?: string } }>
  get?(id: string): {
    session?: unknown
    model?: { current?(): { provider: string; model: string; reasoningEffort?: string } | undefined }
  } | undefined
}

export interface OwnerQueryDeps {
  /** 任务账本；缺省时 `tasks` 回 unavailable。 */
  ledger?: Ledger
  /** 记忆库；打不开时为 undefined（`intents` / `memory` 回 unavailable）。 */
  memory?: MemoryStore
  /** `<dataRoot>/dsh-home/sessions`（`listSessions` 的磁盘来源）。 */
  sessionsRoot: string
  agents?: QueryAgentRegistry
  /** 当前会话 id；`/switch` `/new` 之后必须返回新值。 */
  currentSessionId(): string
  /** 会话对象的沙箱档位（`start.ts` 的 `sandboxModeFor`）；resolve 失败返回 undefined。 */
  sandboxModeFor?(session: unknown): string | undefined
  /** P3-a 统一沉默预算与普瑞赛斯留言状态。 */
  silenceBudget?: SilenceBudget
  priestessNotes?: PriestessNoteStore
  /** P3-b 跨领域演进资产图谱。 */
  metaAssets?: MetaAssetGraph
  /** P3-d 物理设备 Digital Twin 注册表。 */
  devices?: DeviceTwinRegistry
  /** P3-d 可露希尔自观测哨兵。 */
  closureSentinel?: ClosureSentinel
  /** 人格库（桌面工作台的人格胶囊：当前预设 + 可切换列表）；只读 `activePreset()` / `listPresets()`。 */
  persona?: Pick<PersonaStore, 'activePreset' | 'listPresets'>
  /** 双人格独立频道槽位映射（preset -> activeSessionId）。 */
  personaChannels?: () => Record<string, string>
  /** 数据根路径（读 `model-profile.json` 与 `trial` 只读核销报表用；缺省时回落默认预设）。 */
  dataRoot?: string
  /** 外部静态文献库（T2-a / A02）：只读列表、检索与单块原文读取。 */
  kb?: Pick<KbStore, 'listDocuments' | 'search' | 'getChunk'> & Partial<Pick<KbStore, 'listRelations'>>
  /** 情感状态只读访问（仅用于归来交接 `long-absence` 时刻）。 */
  emotion?: Pick<EmotionStore, 'lastEventAtMs'>
  /** V1-16 费用留痕库与冻结额度配置。 */
  cost?: CostStore
  costCap?: CostCapConfig
  /** P1-f / E0 后台 Actor 池（只读列表与活跃状态）。 */
  backgroundActors?: Pick<BackgroundActorPool, 'list' | 'hasActiveWork'> & Partial<Pick<BackgroundActorPool, 'getRelayState'>>
  /** Stage E1/E3 多分支探索编排器与状态库（只读列表与黑板详情）。 */
  explorationRunner?: Pick<ExplorationRunner, 'listRuns' | 'getRunStatus' | 'hasActiveRun'>
  explorationStore?: Pick<ExplorationStore, 'listBoardEntries'> & Partial<Pick<ExplorationStore, 'listTombstones'>>
  /** 专才编队（voidia_fanout）只读视图；不触发黑板污点写入。 */
  teamBoard?: Pick<TeamBoard, 'listRuns' | 'listMembers' | 'listBoardEntries' | 'count'>
  /** S2 云端 / 本地混合路由控制器（只读快照）。 */
  routeController?: Pick<RouteController, 'snapshot' | 'builtinModels'>
  modelProviders?: Pick<ModelProviders, 'list'>
  /** 与真实请求相同的窗口解析（已含配置上限/本地端点 clamp）；缺省时回落声明值。 */
  resolveModelWindow?: (provider: string, model: string) => Promise<number | undefined>
  /** 运行期本地模型后端独立心跳快照（可选）。 */
  modelBackendHealth?: () => ModelBackendHealthSnapshot
  /** RSI 黑匣子、旧技能库与空闲调度器（只读汇总 `evolution`）。 */
  episodes?: EpisodeStore
  skills?: SkillStore
  evolutionScheduler?: Pick<EvolutionScheduler, 'stats'>
  /** 受管外部 MCP Server 运行态快照（只读 `mcp`）。 */
  plugins?: Pick<import('../boot/tool-plugins.ts').PluginManager, 'snapshot' | 'managedStatus' | 'packages'>
  mcp?: Pick<McpRuntimeHandle, 'snapshot'>
  /** M3-3 全局工作区快照与撤销只读视图（`what='snapshots'`）。 */
  workspaceUndo?: Pick<WorkspaceUndoService, 'listSnapshots' | 'listIrreversibleActions' | 'listUndos'>
}

const CONTINUITY_OPEN_PHASES: ReadonlySet<string> = new Set([
  'draft',
  'active',
  'paused',
  'blocked',
  'verifying',
])

function clipPreview(text: string, maxChars = 160): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= maxChars ? flat : `${flat.slice(0, maxChars - 1)}…`
}

function isUserSpeaker(speaker: string): boolean {
  const s = speaker.trim().toLowerCase()
  return s === 'user' || s === 'owner' || s === 'doctor' || s === '博士'
}

const XRAY_TIER_KEYS = ['tier0', 'tier1', 'tier2', 'tier3'] as const

function xrayUsedTokens(rec: InjectionRecord): number | null {
  const tiers = rec.tierTokens
  if (tiers === undefined) return null
  return XRAY_TIER_KEYS.reduce((sum, key) => sum + (Number.isFinite(tiers[key]) ? tiers[key] : 0), 0)
}

function xrayRecordSummary(rec: InjectionRecord): Record<string, unknown> {
  const usedTokens = xrayUsedTokens(rec)
  return {
    turn: rec.turn,
    step: rec.step,
    chain: rec.chain ?? null,
    outcome: rec.outcome,
    recordedAtMs: rec.recordedAtMs,
    usedTokens,
    budgetTokens: rec.budgetTokens ?? null,
    cacheReadTokens: rec.cacheReadTokens ?? null,
    entryCount: rec.entries?.length ?? 0,
  }
}

export function createOwnerQuery(deps: OwnerQueryDeps): (req: QueryRequest) => Promise<QueryResultPush> {
  return (req) => {
    const id = req.id
    switch (req.what) {
      case 'tasks': {
        const ledger = deps.ledger
        if (ledger === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '未配置任务账本'))
        }
        const currentSessionId = deps.currentSessionId()
        return Promise.resolve(queryResultPush(id, req.what, {
          currentSessionId,
          boundTaskId: ledger.taskForSession(currentSessionId)?.id ?? null,
          tasks: ledger.list(),
        }))
      }
      case 'sessions': {
        const currentSessionId = deps.currentSessionId()
        const base = listSessions({
          sessionsRoot: deps.sessionsRoot,
          ...(deps.agents === undefined ? {} : { agents: deps.agents }),
        })
        const turnMap = new Map<string, { turnCount: number; firstText: string; lastAtMs: number | null }>()
        try {
          for (const row of deps.memory?.sessionsWithTurns?.(500) ?? []) {
            turnMap.set(row.sessionId, {
              turnCount: row.turnCount,
              firstText: row.firstText,
              lastAtMs: row.lastAtMs,
            })
          }
        } catch { /* 记忆库异常不拖垮会话表 */ }
        // Native journals are outside the legacy session tree. Include readable
        // history after a restart without opening journals or reviving agents.
        const known = new Set(base.map(s => s.sessionId))
        for (const [sessionId, row] of turnMap) {
          if (known.has(sessionId) || isSyntheticSessionId(sessionId)) continue
          base.push({ sessionId, live: false, onDisk: false, bytes: 0, lastModifiedMs: row.lastAtMs })
        }
        base.sort((a, b) => (turnMap.get(b.sessionId)?.lastAtMs ?? b.lastModifiedMs ?? 0)
          - (turnMap.get(a.sessionId)?.lastAtMs ?? a.lastModifiedMs ?? 0))
        let titleReads = 0
        const sessions = base.map((s) => {
          const synthetic = isSyntheticSessionId(s.sessionId)
          const mem = turnMap.get(s.sessionId)
          let title: string | null = null
          if (!synthetic && s.onDisk && titleReads < 24) {
            titleReads += 1
            title = readSessionTitle(deps.sessionsRoot, s.sessionId)
          }
          const preview = mem?.firstText ? clipPreview(mem.firstText, 120) : null
          return {
            ...s,
            synthetic,
            ...(title !== null ? { title } : {}),
            ...(mem !== undefined ? { turnCount: mem.turnCount } : {}),
            ...(preview !== null ? { preview } : {}),
          }
        })
        return Promise.resolve(queryResultPush(id, req.what, {
          currentSessionId,
          sessions,
        }))
      }
      case 'continuity': {
        const currentSessionId = deps.currentSessionId()
        let boundTaskId: string | null = null
        let openTasks: unknown[] = []
        let recentDoneTasks: unknown[] = []
        try {
          if (deps.ledger !== undefined) {
            boundTaskId = deps.ledger.taskForSession(currentSessionId)?.id ?? null
            const allTasks = deps.ledger.list()
            openTasks = allTasks
              .filter((t) => CONTINUITY_OPEN_PHASES.has(t.phase))
              .sort((a, b) => b.updatedAt - a.updatedAt)
              .slice(0, 8)
            recentDoneTasks = allTasks
              .filter((t) => t.phase === 'done')
              .sort((a, b) => b.updatedAt - a.updatedAt)
              .slice(0, 6)
          }
        } catch { /* 账本段容错 */ }

        let summaries: Array<{
          summaryId: string
          subjectId: string
          text: string
          generatedAtMs: number
        }> = []
        try {
          if (typeof deps.memory?.recentSummaries === 'function') {
            // 严格仅取 subject_kind = 'session'，绝不返回含原始 XML 噪声的 compaction 摘要。
            summaries = deps.memory.recentSummaries({
              limit: 6,
              subjectKinds: ['session'],
              excludeSyntheticSessions: true,
            }).map((s) => ({
              summaryId: s.summaryId,
              subjectId: s.subjectId,
              text: s.text,
              generatedAtMs: s.generatedAtMs,
            }))
          }
        } catch { /* 摘要段容错 */ }

        let pendingIntents: unknown[] = []
        try {
          if (deps.memory !== undefined) {
            pendingIntents = deps.memory.listIntents({ status: 'pending' })
              .sort((a, b) => a.fireAtMs - b.fireAtMs)
              .slice(0, 6)
          }
        } catch { /* 意图段容错 */ }

        let pendingBgJobs: unknown[] = []
        try {
          if (deps.backgroundActors !== undefined) {
            pendingBgJobs = deps.backgroundActors.list()
              .filter((j) => j.status === 'blocked' || j.status === 'interrupted' || j.status === 'running' || j.status === 'queued')
              .slice(0, 6)
          }
        } catch { /* 后台作业段容错 */ }

        const summarySessionSet = new Set(summaries.map((s) => s.subjectId))
        const diskMap = new Map<string, { live: boolean; onDisk: boolean; lastModifiedMs: number | null }>()
        try {
          for (const s of listSessions({
            sessionsRoot: deps.sessionsRoot,
            ...(deps.agents === undefined ? {} : { agents: deps.agents }),
          })) {
            diskMap.set(s.sessionId, { live: s.live, onDisk: s.onDisk, lastModifiedMs: s.lastModifiedMs })
          }
        } catch { /* 磁盘扫描容错 */ }

        const recentSessions: Array<{
          sessionId: string
          title: string | null
          live: boolean
          onDisk: boolean
          turnCount: number
          lastModifiedMs: number | null
          firstText: string | null
          lastUserText: string | null
          lastAssistantText: string | null
          hasSummary: boolean
        }> = []
        const seenSess = new Set<string>()
        try {
          const memSessions = deps.memory?.sessionsWithTurns?.(16) ?? []
          for (const ms of memSessions) {
            if (isSyntheticSessionId(ms.sessionId)) continue
            if (seenSess.has(ms.sessionId)) continue
            seenSess.add(ms.sessionId)
            const disk = diskMap.get(ms.sessionId)
            let lastUserText: string | null = null
            let lastAssistantText: string | null = null
            try {
              const turns = deps.memory?.turnsForSession?.(ms.sessionId, { limit: 60 }) ?? []
              for (let i = turns.length - 1; i >= 0; i -= 1) {
                const t = turns[i]
                if (lastUserText === null && isUserSpeaker(t.speaker)) lastUserText = clipPreview(t.text, 140)
                else if (lastAssistantText === null && !isUserSpeaker(t.speaker)) lastAssistantText = clipPreview(t.text, 180)
                if (lastUserText !== null && lastAssistantText !== null) break
              }
            } catch { /* 单会话末轮容错 */ }
            const title = disk?.onDisk ? readSessionTitle(deps.sessionsRoot, ms.sessionId) : null
            recentSessions.push({
              sessionId: ms.sessionId,
              title,
              live: disk?.live ?? false,
              onDisk: disk?.onDisk ?? false,
              turnCount: ms.turnCount,
              lastModifiedMs: ms.lastAtMs ?? disk?.lastModifiedMs ?? null,
              firstText: ms.firstText ? clipPreview(ms.firstText, 120) : null,
              lastUserText,
              lastAssistantText,
              hasSummary: summarySessionSet.has(ms.sessionId),
            })
            if (recentSessions.length >= 8) break
          }
        } catch { /* 近期会话段容错 */ }

        // 若记忆库暂无会话记录，补充最近磁盘主力会话（排除当前空会话与合成子会话）。
        if (recentSessions.length < 4) {
          for (const [sid, disk] of diskMap) {
            if (recentSessions.length >= 8) break
            if (sid === currentSessionId || seenSess.has(sid) || isSyntheticSessionId(sid)) continue
            seenSess.add(sid)
            const title = disk.onDisk ? readSessionTitle(deps.sessionsRoot, sid) : null
            recentSessions.push({
              sessionId: sid,
              title,
              live: disk.live,
              onDisk: disk.onDisk,
              turnCount: 0,
              lastModifiedMs: disk.lastModifiedMs,
              firstText: null,
              lastUserText: null,
              lastAssistantText: null,
              hasSummary: summarySessionSet.has(sid),
            })
          }
        }

        const returnHandoff = buildReturnHandoff({
          ...(deps.memory === undefined ? {} : { memory: deps.memory }),
          ...(deps.emotion === undefined ? {} : { emotion: deps.emotion }),
          ...(deps.ledger === undefined ? {} : { ledger: deps.ledger }),
          ...(deps.backgroundActors === undefined ? {} : { backgroundActors: deps.backgroundActors }),
          ...(deps.explorationRunner === undefined ? {} : { explorationRunner: deps.explorationRunner }),
          ...(deps.kb === undefined ? {} : { kb: deps.kb }),
          ...(deps.priestessNotes === undefined ? {} : { priestessNotes: deps.priestessNotes }),
        })

        return Promise.resolve(queryResultPush(id, req.what, {
          currentSessionId,
          boundTaskId,
          generatedAtMs: Date.now(),
          openTasks,
          recentDoneTasks,
          summaries,
          recentSessions,
          pendingIntents,
          pendingBgJobs,
          returnHandoff,
        }))
      }
      case 'transcript': {
        const targetSid = typeof req.args?.sessionId === 'string' ? req.args.sessionId.trim() : ''
        if (targetSid === '') {
          return Promise.resolve(queryErrorPush(id, req.what, 'bad-request', 'what=transcript 需要非空 args.sessionId'))
        }
        const rawLimit = req.args?.limit
        const limit = typeof rawLimit === 'number' && Number.isFinite(rawLimit)
          ? Math.min(200, Math.max(1, Math.floor(rawLimit)))
          : 80
        const diskTitle = readSessionTitle(deps.sessionsRoot, targetSid)
        let memTurns: Array<{ role: 'user' | 'assistant'; text: string; occurredAtMs: number | null }> = []
        try {
          const rows = deps.memory?.turnsForSession?.(targetSid, { limit }) ?? []
          memTurns = rows
            .filter((r) => r.text.trim() !== '')
            .map((r) => ({
              role: isUserSpeaker(r.speaker) ? 'user' as const : 'assistant' as const,
              text: r.text,
              occurredAtMs: r.occurredAtMs,
            }))
        } catch { /* 回落磁盘日志 */ }

        if (memTurns.length > 0) {
          return Promise.resolve(queryResultPush(id, req.what, {
            sessionId: targetSid,
            title: diskTitle,
            source: 'memory',
            turns: memTurns,
          }))
        }
        const disk = readSessionTranscriptFromDisk(deps.sessionsRoot, targetSid, limit)
        return Promise.resolve(queryResultPush(id, req.what, {
          sessionId: targetSid,
          title: disk.title ?? diskTitle,
          source: 'session-log',
          turns: disk.turns,
        }))
      }
      case 'intents': {
        const memory = deps.memory
        if (memory === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '记忆库未配置'))
        }
        // `all !== true` 只看 pending：桌面端默认关心「还没触发的」，要看历史得显式要。
        return Promise.resolve(queryResultPush(id, req.what, {
          intents: memory.listIntents(req.args?.all === true ? {} : { status: 'pending' }),
        }))
      }
      case 'memory': {
        const text = req.args?.query
        if (typeof text !== 'string' || text.trim() === '') {
          return Promise.resolve(queryErrorPush(id, req.what, 'bad-request', 'what=memory 需要非空 args.query'))
        }
        const memory = deps.memory
        if (memory === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '记忆库未配置'))
        }
        return Promise.resolve(queryResultPush(id, req.what, { hits: findForOwner(memory, text) }))
      }
      case 'sandbox': {
        const session = deps.agents?.get?.(deps.currentSessionId())?.session
        const mode = deps.sandboxModeFor?.(session)
        // `null` 而不是省略字段：客户端要能区分「没有档位」与「响应残缺」。
        return Promise.resolve(queryResultPush(id, req.what, { mode: mode ?? null }))
      }
      case 'proactive': {
        if (deps.silenceBudget === undefined && deps.priestessNotes === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '主动性引擎未配置'))
        }
        const activePersona = deps.persona?.activePreset() ?? null
        // 严格方案 A：仅当 activePersona === 'priestess' 时才返回已读留言正文。
        const unlockedNotes = activePersona === 'priestess'
          ? (deps.priestessNotes?.list('read') ?? [])
          : []
        const returnHandoff = buildReturnHandoff({
          ...(deps.memory === undefined ? {} : { memory: deps.memory }),
          ...(deps.emotion === undefined ? {} : { emotion: deps.emotion }),
          ...(deps.ledger === undefined ? {} : { ledger: deps.ledger }),
          ...(deps.backgroundActors === undefined ? {} : { backgroundActors: deps.backgroundActors }),
          ...(deps.explorationRunner === undefined ? {} : { explorationRunner: deps.explorationRunner }),
          ...(deps.kb === undefined ? {} : { kb: deps.kb }),
          ...(deps.priestessNotes === undefined ? {} : { priestessNotes: deps.priestessNotes }),
        })
        return Promise.resolve(queryResultPush(id, req.what, {
          silenceBudget: deps.silenceBudget?.snapshot() ?? null,
          pendingHint: deps.priestessNotes?.pendingHint() ?? null,
          // 仅返回元数据，绝不在非 priestess 人格下泄露留言正文。
          notes: deps.priestessNotes?.listMeta() ?? [],
          activePersona,
          unlockedNotes,
          returnHandoff,
        }))
      }
      case 'assets': {
        if (deps.metaAssets === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '演进资产图谱未配置'))
        }
        return Promise.resolve(queryResultPush(id, req.what, {
          assets: deps.metaAssets.list(),
        }))
      }
      case 'evolution': {
        const nowMs = Date.now()
        let monthlySpentUsd = 0
        if (deps.cost !== undefined) {
          try {
            monthlySpentUsd = deps.cost.summary({
              sinceMs: startOfLocalMonth(nowMs),
              capUsd: DEFAULT_EVOLUTION_MONTHLY_CAP_USD,
            }).totalUsd
          } catch { monthlySpentUsd = 0 }
        }
        const pendingCaptures = deps.episodes === undefined
          ? []
          : listPrivateCaptureCandidates({ source: deps.episodes, target: deps.episodes, limit: 30 })
        const impactAudit = deps.metaAssets !== undefined && deps.episodes !== undefined
          ? auditMetaAssetImpact(deps.metaAssets.list(), deps.episodes.list({ excludePrivate: true, limit: 500 }))
          : { totalAssets: 0, totalAnalyzedEpisodes: 0, entries: [] }
        const promotableSkills = deps.skills !== undefined && deps.metaAssets !== undefined
          ? findPromotableSkills(deps.skills, deps.metaAssets)
          : []
        const counts = deps.episodes === undefined
          ? { privateEpisodes: 0, syntheticEpisodes: 0, benchmarkEpisodes: 0 }
          : {
              privateEpisodes: deps.episodes.count({ privacyTiers: ['private'] }),
              syntheticEpisodes: deps.episodes.count({ privacyTiers: ['synthetic'] }),
              benchmarkEpisodes: deps.episodes.count({ privacyTiers: ['benchmark'] }),
            }
        const l3Plugins = deps.metaAssets !== undefined && deps.dataRoot !== undefined
          ? listL3PluginViews(deps.dataRoot, deps.metaAssets)
          : { pending: [], active: [], retired: [] }
        return Promise.resolve(queryResultPush(id, req.what, {
          scheduler: deps.evolutionScheduler?.stats() ?? null,
          monthlySpentUsd,
          monthlyCapUsd: DEFAULT_EVOLUTION_MONTHLY_CAP_USD,
          pendingCaptures,
          impactAudit,
          promotableSkills,
          counts,
          l3Plugins,
        }))
      }
      case 'skills': {
        if (deps.skills === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '技能库未配置'))
        }
        return Promise.resolve(queryResultPush(id, req.what, { skills: deps.skills.list() }))
      }
      case 'devices': {
        if (deps.devices === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '设备 Digital Twin 未配置'))
        }
        return Promise.resolve(queryResultPush(id, req.what, {
          devices: deps.devices.list(),
        }))
      }
      case 'health': {
        if (deps.closureSentinel === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '可露希尔自观测哨兵未配置'))
        }
        return Promise.resolve(queryResultPush(id, req.what, deps.closureSentinel.evaluate()))
      }
      case 'persona': {
        if (deps.persona === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '人格库未配置'))
        }
        // `active: null` = 库里还没设当前人格（与「响应残缺」区分，同 sandbox 的 mode）。
        const channels = deps.personaChannels?.()
        return Promise.resolve(queryResultPush(id, req.what, {
          active: deps.persona.activePreset() ?? null,
          presets: deps.persona.listPresets(),
          ...(channels === undefined ? {} : { channels, currentSessionId: deps.currentSessionId() }),
        }))
      }
      case 'model': {
        const activeProfile = deps.dataRoot !== undefined && deps.dataRoot !== ''
          ? readProfile(deps.dataRoot)
          : resolveProfile('deepseek')
        const sid = deps.currentSessionId()
        const agent = deps.agents?.get?.(sid)
        const currentSel = agent?.model?.current?.()
        const model = currentSel?.model
          ?? (activeProfile.model !== '' ? activeProfile.model : (readVoidiaEnv(process.env, 'VOIDIA_LLM_MODEL') ?? 'deepseek-flash'))
        const routing = deps.routeController?.snapshot(sid)
        const backendHealth = deps.modelBackendHealth?.()
        const providers = deps.modelProviders?.list()
        const selected = providers?.find(p => p.id === currentSel?.provider)
        const result = {
          profile: activeProfile.id,
          profileLabel: activeProfile.label,
          contextWindow: selected?.contextWindow ?? activeProfile.contextWindow,
          profiles: listSelectableProfiles(),
          builtinModels: deps.routeController?.builtinModels,
          providers,
          sessionId: sid,
          model,
          reasoningEffort: currentSel?.reasoningEffort ?? 'high',
          efforts: ['off', 'low', 'high', 'max'],
          ...(routing === undefined ? {} : { routing }),
          ...(backendHealth === undefined ? {} : { backendHealth }),
        }
        const resolveWindow = deps.resolveModelWindow
        if (currentSel === undefined || resolveWindow === undefined) {
          return Promise.resolve(queryResultPush(id, req.what, result))
        }
        return Promise.resolve()
          .then(() => resolveWindow(currentSel.provider, currentSel.model))
          .catch(() => undefined)
          .then((window) => queryResultPush(id, req.what, {
            ...result,
            ...(window === undefined ? {} : { contextWindow: window }),
          }))
      }
      case 'kb': {
        if (deps.kb === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '知识库未配置'))
        }
        const chunkId = typeof req.args?.chunkId === 'string' ? req.args.chunkId.trim() : ''
        if (chunkId !== '') {
          const ref = deps.kb.getChunk(chunkId)
          if (ref === null) {
            return Promise.resolve(queryErrorPush(id, req.what, 'bad-request', '分块不存在或已过期'))
          }
          const citation = `[kb:${ref.document.uri}#chunk-${ref.chunk.chunkIndex}]`
          return Promise.resolve(queryResultPush(id, req.what, {
            chunk: ref.chunk,
            document: ref.document,
            citation,
          }))
        }
        const docs = deps.kb.listDocuments()
        const totalChunks = docs.reduce((sum, d) => sum + d.chunkCount, 0)
        const rawQuery = req.args?.query
        const q = typeof rawQuery === 'string' ? rawQuery.trim() : ''
        const rawLimit = req.args?.limit
        const limit = typeof rawLimit === 'number' && Number.isFinite(rawLimit)
          ? Math.min(20, Math.max(1, Math.floor(rawLimit)))
          : 10
        const hits = q === '' ? [] : deps.kb.search({ query: q, limit })
        const relations = deps.kb.listRelations?.() ?? []
        return Promise.resolve(queryResultPush(id, req.what, { docs, totalChunks, query: q, hits, relations }))
      }
      case 'cost': {
        if (deps.cost === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '费用库未配置'))
        }
        const cfg = deps.costCap ?? {}
        const nowMs = Date.now()
        const win = deps.cost.summary({
          ...(cfg.capUsd === undefined ? {} : { capUsd: cfg.capUsd }),
          ...(cfg.sinceMs === undefined ? {} : { sinceMs: cfg.sinceMs }),
        })
        const today = deps.cost.summary({ sinceMs: startOfLocalDay(nowMs) })
        const gate = checkCostGate(deps.cost, cfg)

        let activity: {
          windowDays: number
          todayKey: string
          todayTokens: number
          yearTokens: number
          peakTokens: number
          peakDay: string | null
          activeDays: number
          days: ReturnType<NonNullable<CostStore['dailySeries']>>
        } | undefined
        if (typeof deps.cost.dailySeries === 'function') {
          const d = new Date(nowMs)
          const todayKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
          const sinceYearMs = startOfLocalDay(nowMs - 365 * 86_400_000)
          const days = deps.cost.dailySeries({ sinceMs: sinceYearMs })
          let yearTokens = 0
          let peakTokens = 0
          let peakDay: string | null = null
          let activeDays = 0
          let todayTokens = 0
          for (const row of days) {
            if (row.totalTokens > 0) activeDays += 1
            yearTokens += row.totalTokens
            if (row.totalTokens > peakTokens) {
              peakTokens = row.totalTokens
              peakDay = row.day
            }
            if (row.day === todayKey) todayTokens = row.totalTokens
          }
          activity = {
            windowDays: 365,
            todayKey,
            todayTokens,
            yearTokens,
            peakTokens,
            peakDay,
            activeDays,
            days,
          }
        }

        return Promise.resolve(queryResultPush(id, req.what, {
          model: win.model,
          consolidation: win.consolidation,
          totalUsd: win.totalUsd,
          todayUsd: today.totalUsd,
          capUsd: cfg.capUsd ?? null,
          sinceMs: cfg.sinceMs ?? null,
          gate,
          ...(activity === undefined ? {} : { activity }),
        }))
      }
      case 'trial': {
        if (deps.dataRoot === undefined || deps.dataRoot === '') {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '未配置数据根目录'))
        }
        const report = buildTrialReport(
          deps.dataRoot,
          deps.costCap?.sinceMs === undefined ? {} : { sinceMs: deps.costCap.sinceMs },
        )
        return Promise.resolve(queryResultPush(id, req.what, report))
      }
      case 'm4-trial': {
        if (deps.dataRoot === undefined || deps.dataRoot === '') {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '未配置数据根目录'))
        }
        return Promise.resolve(queryResultPush(id, req.what, buildM4TrialReport(deps.dataRoot)))
      }
      case 'background': {
        if (deps.backgroundActors === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '后台 Actor 池未配置'))
        }
        const sid = req.args?.sessionId
        if (sid !== undefined && (!sid || sid !== deps.currentSessionId() || !deps.ledger)) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '当前会话或任务账本不可用，请刷新后重试'))
        }
        const task = sid ? deps.ledger?.taskForSession(sid) : undefined
        const visible = deps.backgroundActors.list().filter(job => sid === undefined || job.parentSessionId === sid)
        const jobs = visible.map((job) => {
          const relay = deps.backgroundActors?.getRelayState?.(job.jobId)
          if (relay === undefined) return job
          return {
            ...job,
            relay: {
              ...(sid ? { hardConstraints: relay.hardConstraints, lastCheckpointId: relay.lastCheckpointId } : {}),
              currentEpoch: relay.currentEpoch,
              maxEpochs: relay.maxEpochs,
              stagnantEpochs: relay.stagnantEpochs,
              maxStagnantEpochs: relay.maxStagnantEpochs,
              ...(relay.lastTrigger === undefined ? {} : { lastTrigger: relay.lastTrigger }),
              completedMilestones: [...relay.completedMilestones],
              artifactCount: relay.artifacts.length,
              tombstoneCount: relay.tombstones.length,
              nextAction: relay.nextAction,
            },
          }
        })
        return Promise.resolve(queryResultPush(id, req.what, {
          jobs,
          ...(sid ? {
            sessionId: sid,
            boundTask: task ? { id: task.id, phase: task.phase, objective: task.objective, reason: task.blockedReason?.message } : null,
          } : {}),
          hasActiveWork: sid ? jobs.some(j => j.status === 'running' || j.status === 'queued') : deps.backgroundActors.hasActiveWork(),
        }))
      }
      case 'runs': {
        if (deps.explorationRunner === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '探索编排器未配置'))
        }
        const filterRunId = typeof req.args?.runId === 'string' && req.args.runId.trim() !== ''
          ? req.args.runId.trim()
          : undefined
        const targetRuns = filterRunId !== undefined
          ? deps.explorationRunner.listRuns().filter((r) => r.runId === filterRunId)
          : deps.explorationRunner.listRuns()
        const runs = targetRuns
          .map((r) => {
            const snap = deps.explorationRunner!.getRunStatus(r.runId)
            if (snap === undefined) return undefined
            const boardEntries = deps.explorationStore?.listBoardEntries(r.runId, { limit: 50, tail: true }) ?? []
            const tombstones = deps.explorationStore?.listTombstones?.(r.runId) ?? []
            return { ...snap, boardEntries, tombstones }
          })
          .filter(Boolean)
        return Promise.resolve(queryResultPush(id, req.what, {
          runs,
          hasActiveRun: deps.explorationRunner.hasActiveRun(),
        }))
      }
      case 'teams': {
        if (deps.teamBoard === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '专才编队未配置'))
        }
        const requestedTeamId = typeof req.args?.teamId === 'string' && req.args.teamId.trim() !== ''
          ? req.args.teamId.trim()
          : (typeof req.args?.runId === 'string' && req.args.runId.trim() !== '' ? req.args.runId.trim() : undefined)
        const targetRuns = deps.teamBoard.listRuns(50)
          .filter((run) => requestedTeamId === undefined || run.teamId === requestedTeamId)
        const teams = targetRuns.map((run) => ({
          ...run,
          members: deps.teamBoard!.listMembers(run.teamId),
          boardEntries: deps.teamBoard!.listBoardEntries(run.teamId, { limit: 50, tail: true }),
          boardCount: deps.teamBoard!.count(run.teamId),
        }))
        return Promise.resolve(queryResultPush(id, req.what, {
          teams,
          hasActiveTeam: teams.some((team) => team.status === 'running'),
        }))
      }
      case 'plugins': {
        if (!deps.plugins) return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '插件管理器未配置'))
        try {
          const managed = deps.metaAssets && deps.dataRoot
            ? listL3PluginViews(deps.dataRoot, deps.metaAssets, deps.plugins.managedStatus)
            : undefined
          return Promise.resolve(queryResultPush(id, req.what, { builtins: deps.plugins.snapshot(), managed, packages: deps.plugins.packages.list() }))
        } catch (error) {
          return Promise.resolve(queryErrorPush(id, req.what, 'internal', formatUnknownError(error)))
        }
      }
      case 'mcp': {
        if (deps.mcp !== undefined) {
          return Promise.resolve(queryResultPush(id, req.what, deps.mcp.snapshot()))
        }
        if (deps.dataRoot === undefined || deps.dataRoot === '') {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', 'MCP 未配置且未提供数据根目录'))
        }
        const entries = readMcpConfig(deps.dataRoot)
        return Promise.resolve(queryResultPush(id, req.what, {
          servers: entries.map((e) => ({
            serverName: e.serverName,
            enabled: e.enabled,
            transport: e.transport,
            trust: e.trust,
            state: e.enabled ? 'error' : 'disabled',
            tools: [],
            ...(e.description === undefined ? {} : { description: e.description }),
            ...(e.command === undefined ? {} : { command: e.command }),
            ...(e.url === undefined ? {} : { url: e.url }),
            ...(e.enabled ? { error: '尚未连接到运行态' } : {}),
          })),
          presets: listMcpPresets(),
          totalConnected: 0,
          totalTools: 0,
        }))
      }
      case 'context.xray': {
        const memory = deps.memory
        if (memory === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '未配置记忆库（无法读取上下文注入清单）'))
        }
        const explicitSid = typeof req.args?.sessionId === 'string' ? req.args.sessionId.trim() : ''
        const sessionId = explicitSid !== '' ? explicitSid : deps.currentSessionId()
        const rawLimit = req.args?.limit
        const limit = typeof rawLimit === 'number' && Number.isFinite(rawLimit)
          ? Math.max(1, Math.min(50, Math.floor(rawLimit)))
          : 10
        let records: InjectionRecord[]
        try {
          // 按 seq DESC 返回；只读、不含正文，与 Context Manifest 同源。
          records = memory.injectionRecords({ sessionId, limit })
        } catch (error) {
          return Promise.resolve(queryErrorPush(id, req.what, 'internal',
            formatUnknownError(error)))
        }
        const latest = records.find((r) => r.chain === 'assembly') ?? records[0] ?? null
        const task = deps.ledger?.taskForSession(sessionId) ?? null
        const usedTokens = latest === null ? null : xrayUsedTokens(latest)
        const budgetTokens = latest?.budgetTokens ?? null
        const layerOrder = ['tier0', 'tier1', 'tier2', 'tier3'] as const
        const layers = latest?.tierTokens === undefined
          ? []
          : layerOrder.map((tier) => ({ tier, tokens: latest.tierTokens![tier] }))
        const output = {
          sessionId,
          generatedAtMs: Date.now(),
          task: task === null
            ? null
            : {
                id: task.id,
                title: task.title,
                objective: task.objective,
                phase: task.phase,
                revision: task.revision,
                lastCompletedStep: task.resume.lastCompletedStep,
                next: task.resume.next,
                open: [...task.resume.open],
              },
          /** 最近一次装配总账（chain='assembly'）；无总账时退回最新一条注入记录。 */
          latest,
          /** 注意力构成：只报元数据，不含被注入正文。 */
          attention: latest === null
            ? null
            : {
                budgetTokens,
                usedTokens,
                remainingTokens: budgetTokens !== null && usedTokens !== null ? budgetTokens - usedTokens : null,
                tierTokens: latest.tierTokens ?? null,
                layers,
                keptChains: latest.chains ?? [],
                droppedChains: latest.droppedChains ?? [],
                ephemeralChains: latest.ephemeralChains ?? [],
                entries: latest.entries ?? [],
                cacheReadTokens: latest.cacheReadTokens ?? null,
                tier1Version: latest.tier1Version ?? null,
                usedChars: latest.usedChars,
              },
          recent: records.map(xrayRecordSummary),
        }
        return Promise.resolve(queryResultPush(id, req.what, output))
      }
      case 'provenance': {
        const ledger = deps.ledger
        if (ledger === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '未配置任务账本'))
        }
        const explicitTaskId = typeof req.args?.taskId === 'string' && req.args.taskId.trim() !== ''
          ? req.args.taskId.trim() as TaskId
          : undefined
        const curSid = deps.currentSessionId()
        const bound = explicitTaskId === undefined && curSid !== '' ? ledger.taskForSession(curSid) : undefined
        const taskId = explicitTaskId ?? bound?.id
        if (taskId === undefined) {
          return Promise.resolve(queryResultPush(id, req.what, {
            taskId: null,
            items: [],
            review: null,
            lastRejection: null,
          }))
        }
        let task: ReturnType<Ledger['get']>
        try {
          task = ledger.get(taskId)
        } catch (error) {
          return Promise.resolve(queryErrorPush(id, req.what, 'bad-request',
            error instanceof Error ? error.message : `任务不存在：${taskId}`))
        }
        // 硬标签直接来自 K1 账本 evidence 行：路径 / 完整 sha256 / 产生者 / 记录时刻。
        // 不经过模型摘要或推断，界面应按这三个字段原样展示来源。
        const items = ledger.evidence(taskId).map((e, index) => ({
          id: `${taskId}:evidence:${index}`,
          kind: 'evidence' as const,
          source: 'ledger.evidence' as const,
          path: e.artifactPath,
          sha256: e.sha256,
          tag: `file-sha256:${e.sha256}`,
          producedBy: e.producedBy,
          recordedAt: e.recordedAt,
          ...(e.repro === undefined ? {} : { repro: e.repro }),
        }))
        return Promise.resolve(queryResultPush(id, req.what, {
          taskId,
          items,
          review: task.review ?? null,
          lastRejection: task.lastRejection ?? null,
        }))
      }
      case 'snapshots': {
        const undo = deps.workspaceUndo
        const ledger = deps.ledger
        if (undo === undefined || ledger === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '工作区快照服务未配置'))
        }
        const explicitTaskId = typeof req.args?.taskId === 'string' && req.args.taskId.trim() !== ''
          ? req.args.taskId.trim() as TaskId
          : undefined
        const curSid = deps.currentSessionId?.()
        const bound = explicitTaskId === undefined && curSid !== undefined && curSid !== ''
          ? ledger.taskForSession(curSid)
          : undefined
        const targetTaskId = explicitTaskId ?? bound?.id
        if (targetTaskId === undefined) {
          return Promise.resolve(queryResultPush(id, req.what, {
            taskId: null,
            snapshots: [],
            irreversibleActions: [],
            undos: [],
          }))
        }
        return Promise.resolve(queryResultPush(id, req.what, {
          taskId: targetTaskId,
          snapshots: undo.listSnapshots(targetTaskId),
          irreversibleActions: undo.listIrreversibleActions(targetTaskId),
          undos: undo.listUndos(targetTaskId),
        }))
      }
      default:
        return Promise.resolve(queryErrorPush(id, req.what, 'bad-request', `未知的查询类别：${String(req.what)}`))
    }
  }
}
