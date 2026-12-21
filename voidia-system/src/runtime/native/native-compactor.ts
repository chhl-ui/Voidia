/**
 * Native 生产级上下文压缩执行器（M2-2）：
 *
 * 构建在声明式编译管线 + `SessionJournal` `{ kind: 'summary' }` 之上，零外部依赖：
 * 1. 复用既有有效 `{ kind: 'summary' }` 节点；若因遗忘（`forgotten`）导致前缀指纹不匹配则自动失效回退原文；
 * 2. 复用 `compaction-budget.ts`、`compaction-policy.ts`（`decideCompaction` 三态）与 `compaction-guard.ts`（`validateCompactionSummary`）；
 * 3. 切分点严格对齐已完结回合边界（`completed`），按 `keepRecentTokens` 保留近期完整回合，绝不切开 `toolCall`/`toolResult` 对；
 * 4. 压缩前先通知宿主抽取滑出约束落记忆并开启 `includeOwnSession` 回填；
 * 5. 本地端点自动剥离 `tools`、`reasoningEffort: 'off'` 并附加禁工具摘要提示；
 * 6. 严格通过 `validateCompactionSummary` + 体积缩减校验 + `journal.head()` 并发守卫后才写入 `{ kind: 'summary' }`，
 *    同步发出 `compaction/summary` 会话事件（由 `compactionSummaryBridge` 落库 `MemoryStore.putSummary`）；退化则 fail-closed 保留原文。
 */
import { formatUnknownError } from '../../core/error-text.ts'
import { randomUUID } from 'node:crypto'
import { canonicalJson, sha256hex } from '../../chain/index.ts'
import type { Entry, Event, Journal, Persona } from '../../engine/contracts.ts'
import { headroomForWindow, resolveCompactionBudget, type CompactionBudget } from '../context/compaction-budget.ts'
import { validateCompactionSummary } from '../context/compaction-guard.ts'
import { decideCompaction, resolveThresholdRatio } from '../context/compaction-policy.ts'
import type { SequencedHistoryEntry } from '../context/native-compiler-pipeline.ts'
import type { NativeLlmRequest, NativeStreamChunk } from './actor-session.ts'
import { extractText } from './llm-transport.ts'
import { estimateNativeTokens, messageChars, stablePrefix, tokensForChars } from './native-history.ts'
import { readVoidiaEnv } from '../../core/env-compat.ts'

export type SummaryEntry = Extract<Entry, { kind: 'summary' }>

export function resolveNativeCompactEnabled(
  raw: string | undefined = readVoidiaEnv(process.env, 'VOIDIA_NATIVE_COMPACT'),
): boolean {
  const norm = (raw ?? '').trim().toLowerCase()
  return norm !== 'off' && norm !== '0' && norm !== 'false'
}

function resolveKeepRecentTokens(
  contextWindow: number,
  raw: string | undefined = readVoidiaEnv(process.env, 'VOIDIA_COMPACT_KEEP_RECENT_TOKENS'),
): number {
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed)
  }
  return Math.min(4_096, Math.max(512, Math.floor(contextWindow * 0.15)))
}

const COMPACTION_SYSTEM_PROMPT = [
  '你是 Voidia 的上下文压缩器。请将已滑出的历史对话压缩为一份高密度、忠实原意的纯文本结构化摘要（控制在 600 字以内）。',
  '必须保留：',
  '1. 用户在开头或过程中提出的所有硬性约束、编号、规则、口令、格式要求与边界条件（原样保留关键数值/代号）；',
  '2. 关键事实、文件路径、已确认结论与已完成步骤；',
  '3. 尚未完成或跨天挂起的待办事项与阻塞原因；',
  '4. 用户的明确偏好与近期纠偏。',
  '对大段重复或例行的背景日志只需一句话概括起止批次与主题，严禁逐条抄录。',
  '严禁调用任何工具，严禁输出“让我检查/运行/查看”等前导短句，严禁编造未发生事实。直接输出清晰分节的纯文本摘要。',
].join('\n')

const COMPACTION_LOCAL_NO_TOOLS_SUFFIX =
  '\n\n[强制要求] 本次摘要请求无可用工具。严禁调用任何工具或输出 XML 工具标签，严禁输出过渡前导短句。请直接输出完整、结构化的纯文本会话摘要。'

function entryText(entry: SequencedHistoryEntry): string {
  const body = extractText(entry.message.content)
  if (entry.message.role === 'assistant' && Array.isArray(entry.message.toolCalls) && entry.message.toolCalls.length > 0) {
    const calls = entry.message.toolCalls.map((c) => `${c.name}(${JSON.stringify(c.arguments)})`).join('; ')
    return body ? `${body}\n[tool_calls: ${calls}]` : `[tool_calls: ${calls}]`
  }
  if (entry.message.role === 'tool') {
    return `[tool:${entry.message.toolName ?? 'tool'}] ${body}`
  }
  return body
}

// Only retain the most recent digest for a live, append-only projection. Neither
// a new branch nor a rebuilt projection after redaction shares its identity.
const digests = new WeakMap<object, { branch: string; preset: Persona; count: number; digest: string }>()

function digestPrefix(branch: string, preset: Persona, entries: readonly SequencedHistoryEntry[], count: number): string {
  const identity = stablePrefix(entries, count)
  const cached = identity && digests.get(identity)
  if (cached && cached.branch === branch && cached.preset === preset && cached.count === count) return cached.digest
  const fingerprint = entries.slice(0, count).map((e) => [
    e.seq,
    e.message.role,
    e.effectId ?? null,
    e.observationEffectId ?? null,
    entryText(e),
  ])
  const digest = sha256hex(canonicalJson([branch, preset, fingerprint]))
  if (identity) digests.set(identity, { branch, preset, count, digest })
  return digest
}

function estimateEntriesTokens(entries: readonly SequencedHistoryEntry[], estimate: (msgs: readonly unknown[]) => number): number {
  if (entries.length === 0) return 0
  return estimate(entries.map((e) => e.message))
}

function makeSummaryEntry(summary: SummaryEntry & { seq: number }): SequencedHistoryEntry {
  return {
    seq: summary.seq,
    message: {
      id: `compaction-summary-${summary.seq}`,
      role: 'user',
      content: [{
        type: 'text',
        text: `[会话前情摘要（已压缩至 seq ${summary.through}，非用户新发言）]\n\n${summary.text}`,
      }],
      source: { kind: 'user' },
    },
  }
}

/**
 * 校验并解析当前分支与人格下最新有效的持久化 `{ kind: 'summary' }` 节点。
 * 若因遗忘（`forgotten`）导致前缀指纹不匹配或节点缺失，自动返回 undefined（fail-safe 回退原文）。
 */
export function resolveActiveSummary(
  source: readonly Event[] | Journal,
  entries: readonly SequencedHistoryEntry[],
  branch: string,
  preset: Persona,
): { summary: SummaryEntry & { seq: number }; cutIndex: number } | undefined {
  const events = 'summaries' in source ? source.summaries() : source
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!
    if (ev.kind !== 'summary' || ev.branch !== branch || ev.preset !== preset) continue
    const idx = entries.findIndex((e) => e.seq === ev.through)
    if (idx < 0) continue
    if (('kindAt' in source ? source.kindAt(ev.through) : source[ev.through - 1]?.kind) !== 'completed') continue
    if (digestPrefix(branch, preset, entries, idx + 1) !== ev.source) continue
    return { summary: ev, cutIndex: idx + 1 }
  }
  return undefined
}

/**
 * 在已完结的 `completed` 回合边界上选择压缩切分点：
 * - 当前未完结活跃 turn 绝不被切入摘要；
 * - 从最后一个已完成回合向前累积 `keepRecentTokens`，保留近期完整回合；
 * - 若所有已完成回合都小于 `keepRecentTokens`，但整体已超压且至少有 1 个已完成回合，
 *   则退而压缩至最早可释放的已完成回合边界（至少压缩 1 个完整回合，保留当前未完结 turn）；
 * - 严格保证不把任何 `toolCall`/`toolResult` 对切开（切分点必为 `completed` 事件）。
 */
export function selectCompactionCutIndex(
  events: readonly Event[] | Journal,
  entries: readonly SequencedHistoryEntry[],
  alreadyCoveredCount: number,
  keepRecentTokens: number,
  estimate: (msgs: readonly unknown[]) => number,
): number {
  const completedCutIndices: number[] = []
  for (let i = 0; i < entries.length; i++) {
    const seq = entries[i]!.seq
    if (('kindAt' in events ? events.kindAt(seq) : events[seq - 1]?.kind) === 'completed') {
      completedCutIndices.push(i + 1)
    }
  }
  if (completedCutIndices.length === 0) return 0
  const maxCut = completedCutIndices[completedCutIndices.length - 1]!
  if (maxCut <= alreadyCoveredCount) return 0

  // 按 keepRecentTokens 尝试保留近期完整回合
  if (keepRecentTokens > 0 && completedCutIndices.length > 1) {
    let cursor = maxCut
    let chars = 0
    for (let k = completedCutIndices.length - 1; k >= 0; k--) {
      const candidateCut = completedCutIndices[k]!
      if (candidateCut <= alreadyCoveredCount) break
      // Native rounds once per range. Custom estimators may be non-additive.
      let recentTok: number
      if (estimate === estimateNativeTokens) {
        while (cursor > candidateCut) chars += messageChars(entries[--cursor]!.message)
        recentTok = tokensForChars(chars)
      } else {
        recentTok = estimateEntriesTokens(entries.slice(candidateCut, maxCut), estimate)
      }
      if (recentTok >= keepRecentTokens) {
        return candidateCut
      }
    }
  }

  // 若最近已完成回合加起来还不到 keepRecentTokens，仍可压掉之前已完成的全部回合（保留当前活跃 turn）
  return maxCut > alreadyCoveredCount ? maxCut : 0
}

export interface NativeCompactorDeps {
  estimate: (messages: readonly unknown[]) => number
  resolveWindow: (provider: string, model: string) => Promise<number | undefined>
  isLocalEndpoint: (provider: string, model: string) => boolean
  stream: (req: NativeLlmRequest) => AsyncIterable<NativeStreamChunk>
  /** 压缩执行前回调：先抽滑出约束落记忆并开启 `includeOwnSession`。 */
  onBeforeCompact?: (info: {
    sessionId: string
    slideOutEntries: readonly SequencedHistoryEntry[]
    throughSeq: number
  }) => void
  /** 压缩落盘后回调：向 `session/event` 发出 `compaction/summary`。 */
  onCompacted?: (info: {
    sessionId: string
    compactionId: string
    summary: string
    throughSeq: number
    model: string
  }) => void
  /** 退化摘要或异常拒写回调。 */
  onRejected?: (info: { sessionId: string; reason: string }) => void
  /** M3 复检：摘要请求自身消耗的 token 必须进入成本/预算账本。 */
  onUsage?: (info: {
    sessionId: string
    provider: string
    model: string
    inputTokens: number
    outputTokens: number
    cacheReadTokens?: number
  }) => void
  /** M3 复检：拒写后的退避窗口，避免每一步重复打模型（默认 30s；0 = 关闭）。 */
  retryCooldownMs?: number
  /** 显式覆盖配置（默认从环境变量读取）。 */
  enabled?: () => boolean
  thresholdRatio?: () => number | undefined
  budget?: () => CompactionBudget
  keepRecentTokens?: (contextWindow: number) => number
}

export interface CompactEntriesInput {
  sessionId: string
  branch: string
  preset: Persona
  provider: string
  model: string
  journal: Journal
  entries: readonly SequencedHistoryEntry[]
  /** Tier 0（system + tools）估算 token。 */
  overheadTokens: number
  /** 最近一次 provider 实报 inputTokens（若存在且反映当前前序上下文）。 */
  observedInputTokens?: number
  signal: AbortSignal
}

export interface CompactEntriesOutcome {
  entries: SequencedHistoryEntry[]
  compacted: boolean
  activeSummary?: SummaryEntry & { seq: number }
  decision: ReturnType<typeof decideCompaction>
  contextWindow?: number
  usedTokens: number
  rejectedReason?: string
}

export class NativeCompactor {
  readonly #deps: NativeCompactorDeps
  readonly #rejectCooldown = new Map<string, { until: number; reason: string }>()

  constructor(deps: NativeCompactorDeps) {
    this.#deps = deps
  }

  clearSession(sessionId: string): void {
    this.#rejectCooldown.delete(sessionId)
  }

  #markRejected(sessionId: string, reason: string): void {
    const cooldownMs = this.#deps.retryCooldownMs ?? 30_000
    if (cooldownMs <= 0) return
    this.#rejectCooldown.set(sessionId, { until: Date.now() + cooldownMs, reason })
  }

  async prepareEntries(input: CompactEntriesInput): Promise<CompactEntriesOutcome> {
    const {
      sessionId,
      branch,
      preset,
      provider,
      model,
      journal,
      entries,
      overheadTokens,
      observedInputTokens,
      signal,
    } = input

    const existing = resolveActiveSummary(journal, entries, branch, preset)
    let activeEntries: SequencedHistoryEntry[] = existing === undefined
      ? [...entries]
      : [makeSummaryEntry(existing.summary), ...entries.slice(existing.cutIndex)]

    const estimatedActive = overheadTokens + estimateEntriesTokens(activeEntries, this.#deps.estimate)
    const usedTokens = observedInputTokens !== undefined && Number.isFinite(observedInputTokens) && observedInputTokens > 0
      ? Math.max(estimatedActive, observedInputTokens)
      : estimatedActive

    const contextWindow = await this.#deps.resolveWindow(provider, model)
    signal.throwIfAborted()
    const enabled = this.#deps.enabled?.() ?? resolveNativeCompactEnabled()
    const ratio = this.#deps.thresholdRatio !== undefined
      ? this.#deps.thresholdRatio()
      : resolveThresholdRatio(readVoidiaEnv(process.env, 'VOIDIA_COMPACT_RATIO')).ratio
    const budget = this.#deps.budget?.() ?? resolveCompactionBudget()
    const safetyMargin = contextWindow !== undefined
      ? headroomForWindow(contextWindow, budget)
      : (budget.headroomTokens ?? Number.NaN)

    const decision = decideCompaction({
      usedTokens,
      contextWindow,
      thresholdRatio: ratio ?? Number.NaN,
      outputReserve: budget.maxTokens,
      safetyMargin,
      enabled,
    })

    if (decision.action !== 'compact' || contextWindow === undefined) {
      this.#rejectCooldown.delete(sessionId)
      return {
        entries: activeEntries,
        compacted: false,
        ...(existing === undefined ? {} : { activeSummary: existing.summary }),
        decision,
        ...(contextWindow === undefined ? {} : { contextWindow }),
        usedTokens,
      }
    }

    const cooldown = this.#rejectCooldown.get(sessionId)
    if (cooldown !== undefined && Date.now() < cooldown.until) {
      return {
        entries: activeEntries,
        compacted: false,
        ...(existing === undefined ? {} : { activeSummary: existing.summary }),
        decision,
        contextWindow,
        usedTokens,
        rejectedReason: `cooldown: ${cooldown.reason}`,
      }
    }

    const keepRecent = this.#deps.keepRecentTokens?.(contextWindow) ?? resolveKeepRecentTokens(contextWindow)
    const alreadyCovered = existing?.cutIndex ?? 0
    const cutIndex = selectCompactionCutIndex(journal, entries, alreadyCovered, keepRecent, this.#deps.estimate)
    if (cutIndex <= alreadyCovered) {
      return {
        entries: activeEntries,
        compacted: false,
        ...(existing === undefined ? {} : { activeSummary: existing.summary }),
        decision,
        contextWindow,
        usedTokens,
      }
    }

    const fullPrefix = entries.slice(0, cutIndex)
    const newlySlidOut = entries.slice(alreadyCovered, cutIndex)
    const throughSeq = fullPrefix[fullPrefix.length - 1]!.seq
    const sourceDigest = digestPrefix(branch, preset, entries, cutIndex)
    const headBefore = journal.head()

    // 1) 先抽滑出约束落记忆并开启 includeOwnSession 回填
    try {
      this.#deps.onBeforeCompact?.({
        sessionId,
        slideOutEntries: newlySlidOut,
        throughSeq,
      })
    } catch { /* 约束预抽失败不阻断压缩 */ }
    signal.throwIfAborted()

    // 2) 构造摘要输入消息（若已有历史摘要，做增量合并压缩）
    const transcriptLines: string[] = []
    if (existing !== undefined) {
      transcriptLines.push(`【既有前情摘要】\n${existing.summary.text}`)
    }
    transcriptLines.push('【新增需压缩的历史对话】')
    for (const item of newlySlidOut) {
      const roleLabel = item.message.role === 'user' ? '用户' : item.message.role === 'assistant' ? '助手' : '工具'
      const text = entryText(item).trim()
      if (text !== '') transcriptLines.push(`${roleLabel}: ${text}`)
    }
    const isLocal = this.#deps.isLocalEndpoint(provider, model)
    const promptBody = transcriptLines.join('\n\n')
      + '\n\n请基于以上内容生成一份合并后的完整结构化摘要。'
      + (isLocal ? COMPACTION_LOCAL_NO_TOOLS_SUFFIX : '')

    // 3) 发起 purpose: 'compaction' 摘要流（本地端点自动剥离 tools + 禁思考）
    let summaryText = ''
    let hasToolCall = false
    let truncated = false
    let finished = false
    let usage: NativeStreamChunk['usage']
    try {
      const req: NativeLlmRequest = {
        sessionId,
        provider,
        model,
        purpose: 'compaction',
        system: COMPACTION_SYSTEM_PROMPT,
        messages: [{
          id: `compaction-req-${randomUUID()}`,
          role: 'user',
          content: [{ type: 'text', text: promptBody }],
          source: { kind: 'user' },
        }],
        ...(isLocal ? { reasoningEffort: 'off' as const } : {}),
        maxTokens: Math.min(4_096, Math.max(1_024, budget.maxTokens)),
        signal,
      }
      for await (const chunk of this.#deps.stream(req)) {
        if (signal.aborted && chunk.type !== 'finish') break
        if (finished) {
          truncated = true
          break
        }
        if (chunk.type === 'tool-call') hasToolCall = true
        else if (chunk.type === 'text-delta' && typeof chunk.text === 'string') summaryText += chunk.text
        else if (chunk.type === 'finish') {
          if (chunk.usage !== undefined) usage = chunk.usage
          finished = true
          if (chunk.reason !== 'stop') truncated = true
        } else if (chunk.type === 'error') {
          truncated = true
        }
      }
    } catch (error) {
      const reason = formatUnknownError(error)
      this.#markRejected(sessionId, `compaction stream failed: ${reason}`)
      this.#deps.onRejected?.({ sessionId, reason: `compaction stream failed: ${reason}` })
      return {
        entries: activeEntries,
        compacted: false,
        ...(existing === undefined ? {} : { activeSummary: existing.summary }),
        decision,
        contextWindow,
        usedTokens,
        rejectedReason: reason,
      }
    }
    if (usage !== undefined) {
      try {
        this.#deps.onUsage?.({
          sessionId,
          provider,
          model,
          inputTokens: Math.max(0, usage.inputTokens ?? 0),
          outputTokens: Math.max(0, usage.outputTokens ?? 0),
          ...(usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: usage.cacheReadTokens }),
        })
      } catch { /* 计量失败不得把成功的压缩变成失败 */ }
    }

    signal.throwIfAborted()

    // 4) 质量门禁 + 体积严格缩减校验 + 并发 head 守卫（fail-closed）
    const reject = (reason: string): CompactEntriesOutcome => {
      this.#markRejected(sessionId, reason)
      this.#deps.onRejected?.({ sessionId, reason })
      return {
        entries: activeEntries,
        compacted: false,
        ...(existing === undefined ? {} : { activeSummary: existing.summary }),
        decision,
        contextWindow,
        usedTokens,
        rejectedReason: reason,
      }
    }

    if (!finished || truncated) return reject('compaction stream truncated or errored')
    const trimmed = summaryText.trim()
    const check = validateCompactionSummary(trimmed, {
      hasToolCall,
      messageCount: newlySlidOut.length + (existing === undefined ? 0 : 1),
    })
    if (!check.ok) return reject(check.reason ?? 'degenerate compaction summary')

    const prevCoveredTokens = existing === undefined
      ? estimateEntriesTokens(fullPrefix, this.#deps.estimate)
      : estimateEntriesTokens([makeSummaryEntry(existing.summary), ...newlySlidOut], this.#deps.estimate)
    const nextSummaryTokens = this.#deps.estimate([{ role: 'user', content: trimmed }])
    if (nextSummaryTokens >= prevCoveredTokens) {
      return reject(`compaction summary did not shrink context (${nextSummaryTokens} >= ${prevCoveredTokens})`)
    }
    if (journal.head() !== headBefore) {
      return reject('journal head changed concurrently during compaction')
    }
    this.#rejectCooldown.delete(sessionId)

    // 5) 原子提交 { kind: 'summary' } 至 SessionJournal 并发出 compaction/summary 会话事件
    const summaryEntry: SummaryEntry = {
      kind: 'summary',
      turnId: '',
      branch,
      preset,
      source: sourceDigest,
      through: throughSeq,
      model,
      text: trimmed,
    }
    const newHead = journal.commit(headBefore, [summaryEntry])
    const committed: SummaryEntry & { seq: number } = { ...summaryEntry, seq: newHead }
    const compactionId = `native-${newHead}-${throughSeq}`

    try {
      this.#deps.onCompacted?.({
        sessionId,
        compactionId,
        summary: trimmed,
        throughSeq,
        model,
      })
    } catch { /* 事件回调失败不影响已提交摘要 */ }

    activeEntries = [makeSummaryEntry(committed), ...entries.slice(cutIndex)]
    return {
      entries: activeEntries,
      compacted: true,
      activeSummary: committed,
      decision,
      contextWindow,
      usedTokens: overheadTokens + estimateEntriesTokens(activeEntries, this.#deps.estimate),
    }
  }
}
