/**
 * Tier 0 动态工具面裁剪（Native / DSH 共用 `tools.register(def, { when })` 步级条件准入）。
 *
 * 三档粗粒度可见性（仅随会话绑定任务 / 探索单状态跃迁，避免单步抖动破坏 Prompt Cache）：
 * - Chat 档（无绑定非终态任务，且非探索分支）：隐藏 11 个任务执行工具 + 9 个探索/黑板工具（45 → 17 空库 / 25 满库）
 * - Task 档（有绑定非终态任务，且无探索单）：激活 11 个任务执行工具 + `voidia_explore_start`，继续隐藏 8 个探索中后段工具（45 → 34 active 档）
 * - Exploration 档（绑定任务存在探索单，或当前会话为探索分支）：全部可见（探索分支自身仍受 `createWorkerAgent` `tools.restrict` 收窄）
 *
 * `VOIDIA_TOOL_PROFILE=full` 回退全量 45 工具；`startRuntime().toolNames` 始终返回全部已注册工具名。
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import type { HarnessTier } from './harness-tier.ts'
import { readVoidiaEnv } from '../../core/env-compat.ts'

export type ToolProfileMode = 'adaptive' | 'full' | 'ondemand'

export const ON_DEMAND_TOOL_NAME = 'tool_search'

export type DeferredToolGroupId =
  | 'kb'
  | 'skills'
  | 'explore'
  | 'research'
  | 'delegation'
  | 'inspection'
  | 'continuity'

export interface DeferredToolGroupSpec {
  readonly id: DeferredToolGroupId
  readonly summary: string
  readonly keywords: readonly string[]
  readonly tools: readonly string[]
}

export interface SessionToolProfileState {
  /** 运行时能力分层档位（`guided` 默认完整引导；`thin` 收窄非核心工具面）。 */
  harnessTier?: HarnessTier
  /** 当前会话是否已绑定未终结任务。 */
  hasBoundTask: boolean
  /** 当前绑定任务的相位（缺省视作 active，向后兼容）。 */
  taskPhase?: 'draft' | 'active' | 'verifying' | 'blocked' | 'paused'
  /** 当前绑定任务是否存在可重试步骤（failed / unknown；缺省 false）。 */
  hasRetryableSteps?: boolean
  /** 当前会话绑定任务是否已创建过探索单（任一阶段）。 */
  hasExplorationRun: boolean
  /** 当前会话自身是否为探索分支会话。 */
  isExplorationSession: boolean
  /** 自身是 fanout 协作成员、主会话有 team run、或探索分支/修复轮次；仅放宽黑板工具。 */
  isBoardMemberSession?: boolean
  /** 当前会话是否为受深度=1 约束的子会话。 */
  isSubagent: boolean
  /** 当前会话是否为离屏自主时钟会话（豁免按需延迟）。 */
  isClockSession?: boolean
  /** 知识库是否存在 ≥1 篇文档（缺省 true，向后兼容）。 */
  hasKbDocuments?: boolean
  /** 技能库是否存在 candidate 候选技能（缺省 true，向后兼容）。 */
  hasCandidateSkills?: boolean
  /** 技能库是否存在 active 活跃技能（缺省 true，向后兼容）。 */
  hasActiveSkills?: boolean
  /** 技能库是否存在 retired 已退役技能（缺省 true，向后兼容）。 */
  hasRetiredSkills?: boolean
}

/** 仅在会话已绑定未终结任务时才可调用的 11 个任务执行工具（无绑定任务时调用必报错）。 */
export const TASK_EXECUTION_TOOLS: readonly string[] = [
  'voidia_task_note',
  'voidia_task_set_resume',
  'voidia_task_step_begin',
  'voidia_task_step_end',
  'voidia_task_step_retry',
  'voidia_task_add_evidence',
  'voidia_task_claim_done',
  'voidia_task_block',
  'voidia_task_unblock',
  'voidia_task_pause',
  'voidia_task_resume',
]

/** 探索入口工具：仅在主会话已绑定未终结任务时可见。 */
export const EXPLORATION_START_TOOLS: readonly string[] = [
  'voidia_explore_start',
]

/** 探索中后段与共享黑板工具：仅在绑定任务已有探索单或自身为探索分支时可见。 */
export const EXPLORATION_ACTIVE_TOOLS: readonly string[] = [
  'voidia_explore_status',
  'voidia_explore_board',
  'voidia_explore_prune',
  'voidia_explore_promote',
  'voidia_explore_adjudicate',
  'voidia_explore_steer',
  'voidia_board_post',
  'voidia_board_read',
]

/** 共享黑板工具：探索分支/探索单、fanout 协作成员与带 team run 的主会话可见。 */
export const BOARD_TOOLS: readonly string[] = ['voidia_board_post', 'voidia_board_read']

/** 仅主会话可见（Chat/Task/Exploration 全档可用，子会话隐藏以守住深度=1）。 */
export const PRIMARY_ONLY_TOOLS: readonly string[] = [
  'voidia_fanout',
]
/** Optional owner-installed tools are absent from the default catalog. */
export const OPTIONAL_PRIMARY_TOOLS = ['voidia_computer_use'] as const

/** 知识库工具：仅在知识库存在 ≥1 篇已导入文档时可见（空库时隐藏）。 */
export const KB_TOOLS: readonly string[] = [
  'voidia_kb_search',
  'voidia_kb_read_chunk',
]

/** 技能候选评估/采纳/否决工具：仅在技能库存在 candidate 技能时可见。 */
export const SKILL_CANDIDATE_TOOLS: readonly string[] = [
  'voidia_skill_evaluate',
  'voidia_skill_adopt',
  'voidia_skill_reject',
]

/** 技能退役工具：仅在技能库存在 active 技能时可见。 */
export const SKILL_ACTIVE_TOOLS: readonly string[] = [
  'voidia_skill_retire',
]

/** 技能恢复工具：仅在技能库存在 retired 技能时可见。 */
export const SKILL_RETIRED_TOOLS: readonly string[] = [
  'voidia_skill_restore',
]

/** 技能列表工具：仅在技能库非空（存在任意状态技能）时可见。 */
export const SKILL_LIST_TOOLS: readonly string[] = [
  'voidia_skill_list',
]

/**
 * `VOIDIA_HARNESS_TIER=thin` 模式下额外隐藏的低频 / 自动记账 / 探针类工具：
 * - 自动记账已由 `ledgerHooks` 透明接管，前沿模型无需手动 `step_begin/step_end/step_retry`（避免状态机半开）或 `note/set_resume/pause`；
 * - 主会话的产物与文档结构核验可由前沿模型直接用 `pwsh` / 脚本完成（只读子会话/探索分支仍按需放行）；
 * - 技能提议、历史会话归档/回读与前瞻意图工具在薄任务模式下默认让位，降低 Tier 0 Schema 税。
 */
export const THIN_HIDDEN_TOOLS: readonly string[] = [
  'voidia_task_note',
  'voidia_task_set_resume',
  'voidia_task_step_begin',
  'voidia_task_step_end',
  'voidia_task_step_retry',
  'voidia_task_pause',
  'voidia_artifact_check',
  'voidia_doc_inspect',
  'voidia_skill_propose',
  'voidia_session_archive',
  'voidia_session_recall',
  'voidia_intent_create',
  'voidia_intent_list',
]

const THIN_SUBAGENT_EXEMPT_SET: ReadonlySet<string> = new Set([
  'voidia_artifact_check',
  'voidia_doc_inspect',
])

const TASK_EXEC_SET: ReadonlySet<string> = new Set(TASK_EXECUTION_TOOLS)
const EXP_START_SET: ReadonlySet<string> = new Set(EXPLORATION_START_TOOLS)
const EXP_ACTIVE_SET: ReadonlySet<string> = new Set(EXPLORATION_ACTIVE_TOOLS)
const BOARD_SET: ReadonlySet<string> = new Set(BOARD_TOOLS)
const PRIMARY_ONLY_SET: ReadonlySet<string> = new Set([...PRIMARY_ONLY_TOOLS, ...OPTIONAL_PRIMARY_TOOLS])
const KB_SET: ReadonlySet<string> = new Set(KB_TOOLS)
const SKILL_CANDIDATE_SET: ReadonlySet<string> = new Set(SKILL_CANDIDATE_TOOLS)
const SKILL_ACTIVE_SET: ReadonlySet<string> = new Set(SKILL_ACTIVE_TOOLS)
const SKILL_RETIRED_SET: ReadonlySet<string> = new Set(SKILL_RETIRED_TOOLS)
const SKILL_LIST_SET: ReadonlySet<string> = new Set(SKILL_LIST_TOOLS)
const THIN_HIDDEN_SET: ReadonlySet<string> = new Set(THIN_HIDDEN_TOOLS)

export const DEFERRED_TOOL_GROUPS: readonly DeferredToolGroupSpec[] = [
  {
    id: 'kb',
    summary: '本地知识库检索与按块读取原文（voidia_kb_search / voidia_kb_read_chunk）',
    keywords: ['kb', 'knowledge', 'doc', 'chunk', '知识库', '文档库', '检索', '文献库', '原文'],
    tools: ['voidia_kb_search', 'voidia_kb_read_chunk'],
  },
  {
    id: 'skills',
    summary: '技能库提议、列表、评估、采纳、否决、退役与恢复',
    keywords: ['skill', 'propose', 'evaluate', 'adopt', 'reject', 'retire', 'restore', '技能', '经验', '候选', '采纳', '评估', '退役', '恢复'],
    tools: [
      'voidia_skill_propose',
      'voidia_skill_list',
      'voidia_skill_evaluate',
      'voidia_skill_adopt',
      'voidia_skill_reject',
      'voidia_skill_retire',
      'voidia_skill_restore',
    ],
  },
  {
    id: 'explore',
    summary: '多分支扩散探索、共享黑板与候选交叉盲验晋升',
    keywords: ['explore', 'branch', 'board', 'adjudicate', 'promote', 'prune', 'steer', '探索', '分支', '黑板', '盲验', '晋升'],
    tools: [
      'voidia_explore_start',
      'voidia_explore_status',
      'voidia_explore_board',
      'voidia_explore_prune',
      'voidia_explore_promote',
      'voidia_explore_adjudicate',
      'voidia_explore_steer',
      'voidia_board_post',
      'voidia_board_read',
    ],
  },
  {
    id: 'research',
    summary: '免 Key 学术论文检索与 Firecrawl 联网搜索/抓取',
    keywords: ['academic', 'paper', 'arxiv', 'doi', 'web', 'firecrawl', 'search', 'fetch', '论文', '学术', '文献', '联网', '网页'],
    tools: ['voidia_academic_search', 'voidia_web_search', 'voidia_web_fetch'],
  },
  {
    id: 'delegation',
    summary: '委托独立子任务与轻量多专才并行扇出',
    keywords: ['subtask', 'fanout', 'delegate', 'parallel', 'worker', '子任务', '扇出', '并行', '委托'],
    tools: ['voidia_subtask', 'voidia_fanout'],
  },
  {
    id: 'inspection',
    summary: '交付物结构自检（xlsx/docx/pdf/png）与只读文档结构探针',
    keywords: ['artifact', 'check', 'inspect', 'xlsx', 'excel', 'docx', 'pdf', 'png', '产物', '自检', '核验', '文档结构', '探针'],
    tools: ['voidia_artifact_check', 'voidia_doc_inspect'],
  },
  {
    id: 'continuity',
    summary: '历史会话归档/回读、记忆摘要、前瞻意图与任务笔记/暂停/续跑点',
    keywords: ['session', 'archive', 'recall', 'summarize', 'intent', 'note', 'pause', 'resume', '会话', '归档', '回读', '摘要', '意图', '提醒', '笔记', '暂停', '备忘'],
    tools: [
      'voidia_session_archive',
      'voidia_session_recall',
      'voidia_memory_summarize',
      'voidia_intent_create',
      'voidia_intent_list',
      'voidia_task_note',
      'voidia_task_set_resume',
      'voidia_task_pause',
    ],
  },
]

const DEFERRED_TOOL_TO_GROUP: ReadonlyMap<string, DeferredToolGroupId> = new Map(
  DEFERRED_TOOL_GROUPS.flatMap((g) => g.tools.map((t) => [t, g.id] as const)),
)

export function resolveToolProfileMode(raw: string | undefined = readVoidiaEnv(process.env, 'VOIDIA_TOOL_PROFILE')): ToolProfileMode {
  const norm = (raw ?? '').trim().toLowerCase()
  if (norm === 'full') return 'full'
  if (norm === 'ondemand') return 'ondemand'
  return 'adaptive'
}

export function isDeferredToolInOnDemand(toolName: string): boolean {
  return DEFERRED_TOOL_TO_GROUP.has(toolName)
}

export function deferredGroupForTool(toolName: string): DeferredToolGroupId | undefined {
  return DEFERRED_TOOL_TO_GROUP.get(toolName)
}

function isToolGatedByProfile(toolName: string): boolean {
  return TASK_EXEC_SET.has(toolName)
    || EXP_START_SET.has(toolName)
    || EXP_ACTIVE_SET.has(toolName)
    || PRIMARY_ONLY_SET.has(toolName)
    || KB_SET.has(toolName)
    || SKILL_CANDIDATE_SET.has(toolName)
    || SKILL_ACTIVE_SET.has(toolName)
    || SKILL_RETIRED_SET.has(toolName)
    || SKILL_LIST_SET.has(toolName)
    || THIN_HIDDEN_SET.has(toolName)
}

export interface ToolVisibilityOptions {
  mode?: ToolProfileMode
  unlockedTools?: ReadonlySet<string>
}

function isToolVisibleInAdaptive(toolName: string, state: SessionToolProfileState): boolean {
  if (state.harnessTier === 'thin') {
    const exemptForWorker = (state.isSubagent || state.isExplorationSession) && THIN_SUBAGENT_EXEMPT_SET.has(toolName)
    if (!exemptForWorker && THIN_HIDDEN_SET.has(toolName)) return false
    if (
      SKILL_CANDIDATE_SET.has(toolName)
      || SKILL_ACTIVE_SET.has(toolName)
      || SKILL_RETIRED_SET.has(toolName)
      || SKILL_LIST_SET.has(toolName)
    ) {
      return false
    }
    if (EXP_START_SET.has(toolName)) return false
  }
  if (PRIMARY_ONLY_SET.has(toolName)) {
    return !state.isSubagent
  }
  if (KB_SET.has(toolName)) {
    return state.hasKbDocuments !== false
  }
  if (SKILL_CANDIDATE_SET.has(toolName)) {
    return state.hasCandidateSkills !== false
  }
  if (SKILL_ACTIVE_SET.has(toolName)) {
    return state.hasActiveSkills !== false
  }
  if (SKILL_RETIRED_SET.has(toolName)) {
    return state.hasRetiredSkills !== false
  }
  if (SKILL_LIST_SET.has(toolName)) {
    return state.hasCandidateSkills !== false
      || state.hasActiveSkills !== false
      || state.hasRetiredSkills !== false
  }
  if (TASK_EXEC_SET.has(toolName)) {
    if (!state.hasBoundTask) return false
    const phase = state.taskPhase ?? 'active'
    if (toolName === 'voidia_task_unblock') return phase === 'blocked'
    if (toolName === 'voidia_task_resume') return phase === 'paused'
    if (toolName === 'voidia_task_step_retry') return state.hasRetryableSteps === true
    if (toolName === 'voidia_task_claim_done') return phase !== 'verifying'
    return true
  }
  if (EXP_START_SET.has(toolName)) {
    return state.hasBoundTask && !state.isSubagent
  }
  if (BOARD_SET.has(toolName)) {
    return state.isBoardMemberSession === true || state.isExplorationSession || state.hasExplorationRun
  }
  if (EXP_ACTIVE_SET.has(toolName)) {
    return state.isExplorationSession || state.hasExplorationRun
  }
  return true
}

export function isToolVisibleInProfile(
  toolName: string,
  state: SessionToolProfileState,
  options?: ToolVisibilityOptions,
): boolean {
  if (!isToolVisibleInAdaptive(toolName, state)) return false
  if (
    options?.mode === 'ondemand'
    && !state.isSubagent
    && !state.isExplorationSession
    && !state.isClockSession
    && isDeferredToolInOnDemand(toolName)
  ) {
    return options.unlockedTools?.has(toolName) === true
  }
  return true
}

export interface OnDemandActivationInput {
  groups?: readonly string[]
  query?: string
  limit?: number
}

export interface OnDemandActivationResult {
  newlyUnlocked: string[]
  alreadyUnlocked: string[]
  summaries: Array<{ name: string; group: DeferredToolGroupId; description: string }>
}

export interface OnDemandController {
  recordToolMetadata(name: string, description: string, paramKeys: readonly string[]): void
  removeToolMetadata(name: string): void
  unlockedFor(sessionId: string): ReadonlySet<string> | undefined
  clearSession(sessionId: string): void
  activate(sessionId: string, input: OnDemandActivationInput): OnDemandActivationResult
  renderDirectory(sessionId: string): string
}

function tokenizeQuery(raw: string): string[] {
  const lower = raw.trim().toLowerCase()
  if (lower === '') return []
  const ascii = lower.match(/[a-z0-9_]+/g) ?? []
  const cjkChunks = lower.match(/[\u4e00-\u9fff]+/g) ?? []
  const tokens = new Set<string>(ascii)
  for (const chunk of cjkChunks) {
    tokens.add(chunk)
    if (chunk.length >= 2) {
      for (let i = 0; i < chunk.length - 1; i++) {
        tokens.add(chunk.slice(i, i + 2))
      }
    }
  }
  return [...tokens].filter((t) => t.length > 0)
}

export function createOnDemandController(deps: {
  stateForSession: (sessionId: string) => SessionToolProfileState
}): OnDemandController {
  const unlockedBySession = new Map<string, Set<string>>()
  const metaByTool = new Map<string, { description: string; paramKeys: string[] }>()

  function isExemptSession(state: SessionToolProfileState): boolean {
    return state.isSubagent || state.isExplorationSession || state.isClockSession === true
  }

  function eligibleByGroup(state: SessionToolProfileState): Map<DeferredToolGroupId, string[]> {
    const hasMeta = metaByTool.size > 0
    const out = new Map<DeferredToolGroupId, string[]>()
    for (const group of DEFERRED_TOOL_GROUPS) {
      const eligible = group.tools.filter((name) => {
        if (hasMeta && !metaByTool.has(name)) return false
        return isToolVisibleInAdaptive(name, state)
      })
      if (eligible.length > 0) out.set(group.id, eligible)
    }
    return out
  }

  return {
    recordToolMetadata(name, description, paramKeys) {
      if (!isDeferredToolInOnDemand(name)) return
      metaByTool.set(name, { description, paramKeys: [...paramKeys] })
    },
    removeToolMetadata(name) {
      metaByTool.delete(name)
    },
    unlockedFor(sessionId) {
      return unlockedBySession.get(sessionId)
    },
    clearSession(sessionId) {
      unlockedBySession.delete(sessionId)
    },
    activate(sessionId, input) {
      if (sessionId.trim() === '') return { newlyUnlocked: [], alreadyUnlocked: [], summaries: [] }
      let state: SessionToolProfileState
      try {
        state = deps.stateForSession(sessionId)
      } catch {
        return { newlyUnlocked: [], alreadyUnlocked: [], summaries: [] }
      }
      if (isExemptSession(state)) return { newlyUnlocked: [], alreadyUnlocked: [], summaries: [] }

      const byGroup = eligibleByGroup(state)
      const matched: string[] = []
      const matchedSet = new Set<string>()
      const addMatch = (name: string) => {
        if (matchedSet.has(name)) return
        matchedSet.add(name)
        matched.push(name)
      }

      if (Array.isArray(input.groups)) {
        for (const raw of input.groups) {
          const gid = String(raw ?? '').trim().toLowerCase() as DeferredToolGroupId
          const tools = byGroup.get(gid)
          if (tools !== undefined) {
            for (const name of tools) addMatch(name)
          }
        }
      }

      const rawQuery = typeof input.query === 'string' ? input.query.trim() : ''
      if (rawQuery !== '') {
        const limit = typeof input.limit === 'number' && Number.isInteger(input.limit) && input.limit > 0
          ? Math.min(12, input.limit)
          : 6
        const tokens = tokenizeQuery(rawQuery)
        const scored: Array<{ name: string; score: number }> = []
        for (const group of DEFERRED_TOOL_GROUPS) {
          const tools = byGroup.get(group.id)
          if (tools === undefined) continue
          const groupHaystack = `${group.id} ${group.summary} ${group.keywords.join(' ')}`.toLowerCase()
          for (const name of tools) {
            const meta = metaByTool.get(name)
            const nameLow = name.toLowerCase()
            const descLow = (meta?.description ?? '').toLowerCase()
            const paramLow = (meta?.paramKeys.join(' ') ?? '').toLowerCase()
            let score = 0
            for (const tok of tokens) {
              if (nameLow.includes(tok)) score += 6
              if (descLow.includes(tok)) score += 4
              if (paramLow.includes(tok)) score += 2
              if (groupHaystack.includes(tok)) score += 2
            }
            if (score > 0) scored.push({ name, score })
          }
        }
        scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
        for (const item of scored.slice(0, limit)) addMatch(item.name)
      }

      let unlocked = unlockedBySession.get(sessionId)
      if (unlocked === undefined && matched.length > 0) {
        unlocked = new Set<string>()
        unlockedBySession.set(sessionId, unlocked)
      }

      const newlyUnlocked: string[] = []
      const alreadyUnlocked: string[] = []
      for (const name of matched) {
        if (unlocked!.has(name)) {
          alreadyUnlocked.push(name)
        } else {
          unlocked!.add(name)
          newlyUnlocked.push(name)
        }
      }
      const summaries = matched.map((name) => {
        const group = deferredGroupForTool(name)!
        const desc = (metaByTool.get(name)?.description ?? '').trim().split(/\r?\n/)[0] ?? ''
        return { name, group, description: desc }
      })
      return { newlyUnlocked, alreadyUnlocked, summaries }
    },
    renderDirectory(sessionId) {
      if (sessionId.trim() === '') return ''
      let state: SessionToolProfileState
      try {
        state = deps.stateForSession(sessionId)
      } catch {
        return ''
      }
      if (isExemptSession(state)) return ''
      const byGroup = eligibleByGroup(state)
      if (byGroup.size === 0) return ''
      const lines = [
        '【按需工具目录】以下扩展工具默认延迟加载；需要对应能力时，先调一次 tool_search（优先传 groups 一次批量加载），下一步即可直接调用：',
      ]
      for (const group of DEFERRED_TOOL_GROUPS) {
        if (!byGroup.has(group.id)) continue
        lines.push(`- ${group.id}：${group.summary}`)
      }
      return lines.join('\n')
    },
  }
}

export interface RegisterWithOptions {
  register(definition: unknown, options?: { when?: (context: unknown) => boolean | Promise<boolean> }): () => void
  resolve?(context: unknown): Promise<unknown>
}

export interface ProfiledToolRegistryDeps {
  mode: ToolProfileMode
  stateForSession: (sessionId: string) => SessionToolProfileState
  onDemand?: OnDemandController
  onDispose?: (dispose: () => void) => void
}

function sessionIdFromActivation(context: unknown): string {
  const id = (context as { agent?: { session?: { id?: string } } } | undefined)?.agent?.session?.id
  return typeof id === 'string' ? id : ''
}

/**
 * 两种宿主均直接调用原服务的 resolve，且会逐个 await when。只在这次异步调用内
 * 惰性取一次展示状态，允许同一个 activation 对象重入。执行期的 guard 不经过此处。
 */
function attachProfileSnapshots(base: RegisterWithOptions, deps: ProfiledToolRegistryDeps) {
  const resolve = base.resolve
  type Resolution = { states?: Map<string, SessionToolProfileState | undefined> }
  const snapshots = new AsyncLocalStorage<Resolution>()
  if (resolve !== undefined) {
    const original = Object.getOwnPropertyDescriptor(base, 'resolve')
    const scopedResolve = async function (this: RegisterWithOptions, context: unknown) {
      const scope: Resolution = { states: new Map() }
      try {
        return await snapshots.run(scope, () => resolve.call(this, context))
      } finally {
        // when 派生的异步回调可能比 resolve 活得久。
        scope.states = undefined
      }
    }
    base.resolve = scopedResolve
    deps.onDispose?.(() => {
      snapshots.disable()
      if (Object.getOwnPropertyDescriptor(base, 'resolve')?.value !== scopedResolve) return
      if (original) Object.defineProperty(base, 'resolve', original)
      else delete base.resolve
    })
  }

  return (sid: string): SessionToolProfileState | undefined => {
    const states = snapshots.getStore()?.states
    if (states?.has(sid)) return states.get(sid)
    let state: SessionToolProfileState | undefined
    try {
      state = deps.stateForSession(sid)
    } catch { /* 保留原有展示降级，本次解析不逐工具重试。 */ }
    states?.set(sid, state)
    return state
  }
}

/**
 * 包装底层 `tools` 服务：在 `adaptive` 模式下为受控 `voidia_*` 工具自动附加步级 `when` 准入，
 * 无需修改任何 `create*Tools` 工厂签名，也不影响全局 `toolNames` 清单与隔离单测。
 */
export function createProfiledToolRegistry<T extends RegisterWithOptions>(
  base: T,
  deps: ProfiledToolRegistryDeps,
): T {
  if (deps.mode === 'full') return base
  const snapshotFor = attachProfileSnapshots(base, deps)
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop !== 'register') {
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      }
      return (definition: unknown, options?: { when?: (context: unknown) => boolean | Promise<boolean> }): (() => void) => {
        const def = definition as {
          name?: unknown
          description?: unknown
          parameters?: { properties?: Record<string, unknown> }
          inputSchema?: { properties?: Record<string, unknown> }
        } | undefined
        const name = String(def?.name ?? '')
        const isOnDemand = deps.mode === 'ondemand'
        if (isOnDemand && deps.onDemand !== undefined && isDeferredToolInOnDemand(name)) {
          const desc = typeof def?.description === 'string' ? def.description : ''
          const props = def?.parameters?.properties ?? def?.inputSchema?.properties
          const paramKeys = props && typeof props === 'object' ? Object.keys(props) : []
          deps.onDemand.recordToolMetadata(name, desc, paramKeys)
        }
        const gated = isToolGatedByProfile(name) || (isOnDemand && isDeferredToolInOnDemand(name))
        if (!gated) {
          return options === undefined ? target.register(definition) : target.register(definition, options)
        }
        const existingWhen = options?.when
        const when = (context: unknown): boolean | Promise<boolean> => {
          const sid = sessionIdFromActivation(context)
          // 缺失 sessionId 时 fail-open，避免非标准桩上下文误隐工具。
          const state = sid === '' ? undefined : snapshotFor(sid)
          const visOpts: ToolVisibilityOptions | undefined = isOnDemand
            ? { mode: 'ondemand', unlockedTools: sid === '' ? undefined : deps.onDemand?.unlockedFor(sid) }
            : undefined
          if (state !== undefined && !isToolVisibleInProfile(name, state, visOpts)) return false
          return existingWhen === undefined ? true : existingWhen(context)
        }
        const off = target.register(definition, { ...options, when })
        if (!isOnDemand || deps.onDemand === undefined || !isDeferredToolInOnDemand(name)) return off
        return () => {
          deps.onDemand!.removeToolMetadata(name)
          off()
        }
      }
    },
  })
}
