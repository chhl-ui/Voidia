/**
 * Native 声明式上下文编译管线（M2-1）：
 *
 * 彻底取代 `agent/pre-step` 16 层 waterfall、`ephemeral-tail` `llm/stream` 劫持与 656 行 `prefix-stabilizer.ts`：
 * 1. Zone 0：使用 `src/engine/compiler.ts` 的 `stabilizeTurnToolNames` 保持同 Turn 工具面稳定（禁收缩/禁噪音扩张/放行能力跃迁）；
 * 2. Zone 1：每会话首次冻结 `tier1-*` 记忆快照并原位锚定；
 * 3. Zone 2：基于 `SessionJournal` 投影与一等 `batchId` 合并并行 `tool_calls`、附着内存态 `reasoningContent`（零落盘）、
 *    原位重放会话持久化注入（`tier1-*` / `owner-ui-*` / `mem-*` / `recall-*`）与前序步瞬态增量锚点；
 * 4. Zone 3：经 `src/engine/compiler.ts` 的 `collect()` 拓扑收集各只读 `NativeContextProvider` 候选，
 *    经 `trimCandidatesByBudget()` 执行 `advisoryMaxTokens` + 链级预算裁剪，落账完整 Context Manifest（Tier 0–3），
 *    触发 `onDelivered` 回执，对瞬态通道合包（`coalesceEphemeralTail`）并过 `TurnTailDeltaTracker` 做 Append-Only 语义增量去重。
 */
import {
  collect,
  DEFAULT_DROP_ORDER,
  stabilizeTurnToolNames,
  trimCandidatesByBudget,
  TurnTailDeltaTracker,
  type BudgetedCandidate,
  type Provider as EngineProvider,
  type TailWireMessage,
} from '../../engine/compiler.ts'
import type { ContextManifestEntry, RecordInjectionInput } from '../../memory/types.ts'
import type { NativeContextProvider, NativeProviderRegistry, NativeProviderStepContext } from './declarative-providers.ts'
import { coalesceEphemeralTail } from './ephemeral-coalesce.ts'
import type { Tier1Snapshot } from './tier1-snapshot.ts'
import { defaultEstimateTokens } from './token-budget.ts'
import { readVoidiaEnv } from '../../core/env-compat.ts'

export { stabilizeTurnToolNames, TURN_NOISE_EXPANSION_TOOLS, TurnTailDeltaTracker } from '../../engine/compiler.ts'

/** 逃生开关：默认开启；设为 `off` / `0` / `false` 时关闭前缀稳定（用于对照评估与排障）。 */
export function resolveNativePrefixStabilizeEnabled(
  raw: string | undefined = readVoidiaEnv(process.env, 'VOIDIA_NATIVE_PREFIX_STABILIZE'),
): boolean {
  const norm = (raw ?? '').trim().toLowerCase()
  return norm !== 'off' && norm !== '0' && norm !== 'false'
}

export interface SequencedHistoryEntry {
  seq: number
  effectId?: string
  batchId?: string
  observationEffectId?: string
  message: TailWireMessage
}

export interface NativeCompilerBudget {
  maxTokens: number
  estimateTokens?: (text: string) => number
}

export interface NativeCompilerStepMetrics {
  sessionId: string
  branch?: string
  turn: number
  step: number
  tier0Tokens: number
  tier1Tokens: number
  tier2Tokens: number
  usedTokens: number
}

export interface NativeCompilerPipelineOptions {
  registry: NativeProviderRegistry
  /** 是否开启 Turn 内前缀缓存稳定（工具面防抖 + 持久化锚定 + 瞬态尾块 Append-Only 增量）。 */
  prefixStabilize?: () => boolean
  /** 是否把易失通道消息合包为单条 `[系统态势]` 块（默认跟随 `VOIDIA_EPHEMERAL_COALESCE !== 'off'`）。 */
  coalesceEphemeral?: () => boolean
  /** 是否启用易失通道分流（默认跟随 `VOIDIA_EPHEMERAL_TAIL !== 'off'`）。 */
  ephemeralTailEnabled?: () => boolean
  /** 预算解析器（动态依据 Tier 0–2 实测占用返回 Tier 3 预算）。 */
  budget?: NativeCompilerBudget | ((ctx: NativeCompilerStepMetrics) => NativeCompilerBudget | undefined)
  /** `skill` + `meta-asset` 并发命中时的合并上限（默认 800）。 */
  advisoryMaxTokens?: number
  dropOrder?: readonly string[]
  /** 估算 Tier 0（system prompt + 工具 schema）token 占用。 */
  estimateTier0Tokens?: (ctx: NativeProviderStepContext, system: string, schemas: readonly unknown[]) => number
  /** 每会话首次冻结 Tier 1 快照。 */
  buildTier1?: (sessionId: string) => Tier1Snapshot | null | undefined
  /** 恢复持久化 Tier 1 快照时触发（用于重放 local-only 锁定与去重集合，避免恢复后漏锁或重复注入）。 */
  onTier1Activated?: (sessionId: string, snapshot: Tier1Snapshot) => void
  /** 最近一次缓存命中 token 观测。 */
  lastCacheReadTokens?: (sessionId: string) => number | undefined
  /** 写入 Context Manifest 总账。 */
  record?: (entry: RecordInjectionInput) => void
  /** 裁剪后最终保留的链投递回执（如 `intentTrigger.markDelivered`）。 */
  onDelivered?: (chains: readonly string[], sessionId: string) => void
  /** 单条 Provider 默认超时（毫秒）。 */
  defaultProviderTimeoutMs?: number
}

export interface CompileStepInput {
  session: { id: string; cwd: string; header?: { cwd: string } }
  branch?: string
  agent: unknown
  turn: number
  step: number
  user: TailWireMessage
  entries: readonly SequencedHistoryEntry[]
  system: string
  freshToolNames: ReadonlySet<string>
  isToolPermitted: (name: string) => boolean
  resolveSchemas: (effectiveToolNames: ReadonlySet<string>) => unknown[]
  /** 可选：兼容测试显式挂载的自定义 `agent/pre-step` 附加消息。 */
  externalExtra?: readonly unknown[]
  signal: AbortSignal
}

export interface CompiledStepResult {
  system: string
  messages: TailWireMessage[]
  schemas: unknown[]
  dropped: string[]
  retained: string[]
  missingProviders: string[]
}

interface FrozenTier1State {
  snapshot: Tier1Snapshot | null
  injected: boolean
  anchorSeq?: number
}

interface SessionCompileState {
  frozenTier1?: FrozenTier1State
  persistentAnchors: Map<number, TailWireMessage[]>
  persistentSeenIds: Set<string>
  turnTailAnchors: Map<number, TailWireMessage[]>
  tailTracker: TurnTailDeltaTracker
  pinnedToolNames: Set<string> | undefined
  reasoningByBatchId: Map<string, string>
  reasoningByCompletedSeq: Map<number, string>
  seenReasoning: boolean
  pendingTurnReasoning: string
}

function createSessionState(): SessionCompileState {
  return {
    persistentAnchors: new Map(),
    persistentSeenIds: new Set(),
    turnTailAnchors: new Map(),
    tailTracker: new TurnTailDeltaTracker(),
    pinnedToolNames: undefined,
    reasoningByBatchId: new Map(),
    reasoningByCompletedSeq: new Map(),
    seenReasoning: false,
    pendingTurnReasoning: '',
  }
}

function textOfMessage(message: unknown): string {
  const content = (message as { content?: unknown } | undefined)?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (
      block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'text'
        ? String((block as { text?: unknown }).text ?? '')
        : ''
    ))
    .join(' ')
}

function idOfMessage(message: unknown): string | undefined {
  const id = (message as { id?: unknown } | undefined)?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

function nonNegativeFinite(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0
}

export class NativeCompilerPipeline {
  readonly #opts: NativeCompilerPipelineOptions
  readonly #sessions = new Map<string, SessionCompileState>()

  constructor(options: NativeCompilerPipelineOptions) {
    this.#opts = options
  }

  #key(sessionId: string, branch = 'main'): string {
    const b = branch.trim() || 'main'
    return `${sessionId}::${b}`
  }

  #stateFor(sessionId: string, branch = 'main'): SessionCompileState {
    const key = this.#key(sessionId, branch)
    let st = this.#sessions.get(key)
    if (st === undefined) {
      st = createSessionState()
      this.#sessions.set(key, st)
    }
    return st
  }

  /** Seed a forked branch's compile state strictly from ancestor events at seq <= parentSeq. */
  seedBranch(
    sessionId: string,
    branch: string,
    sourceBranch: string,
    parentSeq: number,
    ancestorBatchIds?: ReadonlySet<string>,
    options?: { skipTier1?: boolean },
  ): void {
    const targetBranch = branch.trim()
    const fromBranch = sourceBranch.trim() || 'main'
    if (targetBranch === '' || targetBranch === fromBranch) return
    const targetKey = this.#key(sessionId, targetBranch)
    if (this.#sessions.has(targetKey)) return
    const skipTier1 = options?.skipTier1 === true
    const src = this.#sessions.get(this.#key(sessionId, fromBranch))
    const next = createSessionState()
    if (src !== undefined) {
      for (const [seq, msgs] of src.persistentAnchors.entries()) {
        if (seq <= parentSeq) {
          const keptMsgs = skipTier1
            ? msgs.filter((m) => !(idOfMessage(m)?.startsWith('tier1-') ?? false))
            : [...msgs]
          if (keptMsgs.length > 0) {
            next.persistentAnchors.set(seq, keptMsgs)
            for (const m of keptMsgs) {
              const id = idOfMessage(m)
              if (id !== undefined) next.persistentSeenIds.add(id)
            }
          }
        }
      }
      if (!skipTier1 && src.frozenTier1 !== undefined) {
        const snap = src.frozenTier1.snapshot
        const injected = snap !== null && next.persistentSeenIds.has(`tier1-${snap.version}`)
        const anchorSeq = src.frozenTier1.anchorSeq !== undefined && src.frozenTier1.anchorSeq <= parentSeq
          ? src.frozenTier1.anchorSeq
          : undefined
        next.frozenTier1 = {
          snapshot: snap,
          injected,
          ...(anchorSeq === undefined ? {} : { anchorSeq }),
        }
      }
      for (const [seq, text] of src.reasoningByCompletedSeq.entries()) {
        if (seq <= parentSeq) next.reasoningByCompletedSeq.set(seq, text)
      }
      for (const [bid, text] of src.reasoningByBatchId.entries()) {
        if (ancestorBatchIds === undefined || ancestorBatchIds.has(bid)) {
          next.reasoningByBatchId.set(bid, text)
        }
      }
      next.seenReasoning = src.seenReasoning
    }
    this.#sessions.set(targetKey, next)
  }

  beginTurn(sessionId: string, branch = 'main'): void {
    const st = this.#stateFor(sessionId, branch)
    st.turnTailAnchors.clear()
    st.tailTracker.reset()
    st.pinnedToolNames = undefined
    st.pendingTurnReasoning = ''
  }

  recordReasoning(sessionId: string, text: string, batchId?: string, branch = 'main'): void {
    const trimmed = text.trim()
    if (trimmed === '') return
    const st = this.#stateFor(sessionId, branch)
    st.seenReasoning = true
    if (batchId !== undefined && batchId !== '') {
      st.reasoningByBatchId.set(batchId, trimmed)
    } else {
      st.pendingTurnReasoning = trimmed
    }
  }

  endTurn(sessionId: string, completedSeq?: number, branch = 'main'): void {
    const st = this.#sessions.get(this.#key(sessionId, branch))
    if (st === undefined) return
    if (completedSeq !== undefined && st.pendingTurnReasoning !== '') {
      st.reasoningByCompletedSeq.set(completedSeq, st.pendingTurnReasoning)
    }
    st.turnTailAnchors.clear()
    st.tailTracker.reset()
    st.pinnedToolNames = undefined
    st.pendingTurnReasoning = ''
  }

  clearSession(sessionId: string): void {
    const prefix = `${sessionId}::`
    for (const key of [...this.#sessions.keys()]) {
      if (key.startsWith(prefix)) this.#sessions.delete(key)
    }
  }

  /** Restore a persisted Tier 1 snapshot without recomputing from mutable memory. */
  seedTier1(sessionId: string, snapshot: Tier1Snapshot, branch = 'main', anchorSeq?: number): void {
    const existing = this.#sessions.get(this.#key(sessionId, branch))
    if (existing?.frozenTier1 !== undefined) return
    // Fail-closed: activate local-only lock and dedup set before inserting state or committing the snapshot.
    this.#opts.onTier1Activated?.(sessionId, snapshot)
    const st = existing ?? this.#stateFor(sessionId, branch)
    st.frozenTier1 = {
      snapshot,
      injected: st.persistentSeenIds.has(`tier1-${snapshot.version}`),
      ...(anchorSeq === undefined ? {} : { anchorSeq }),
    }
  }

  tier1SnapshotFor(
    sessionId: string,
    branch = 'main',
  ): { snapshot: Tier1Snapshot | null; anchorSeq?: number } | undefined {
    const frozen = this.#sessions.get(this.#key(sessionId, branch))?.frozenTier1
    if (frozen === undefined) return undefined
    return {
      snapshot: frozen.snapshot,
      ...(frozen.anchorSeq === undefined ? {} : { anchorSeq: frozen.anchorSeq }),
    }
  }

  tier1VersionFor(sessionId: string, branch = 'main'): string | undefined {
    return this.#sessions.get(this.#key(sessionId, branch))?.frozenTier1?.snapshot?.version
  }

  dispose(): void {
    this.#sessions.clear()
  }

  async compileStep(input: CompileStepInput): Promise<CompiledStepResult> {
    const {
      session,
      agent,
      turn,
      step,
      user,
      entries,
      system,
      freshToolNames,
      isToolPermitted,
      resolveSchemas,
      externalExtra = [],
      signal,
    } = input
    const sid = session.id
    const branch = input.branch?.trim() || 'main'
    const st = this.#stateFor(sid, branch)
    const stabilize = this.#opts.prefixStabilize?.() ?? resolveNativePrefixStabilizeEnabled()
    const coalesce = this.#opts.coalesceEphemeral?.() ?? ((readVoidiaEnv(process.env, 'VOIDIA_EPHEMERAL_COALESCE') ?? '').toLowerCase() !== 'off')
    const ephemeralEnabled = this.#opts.ephemeralTailEnabled?.() ?? ((readVoidiaEnv(process.env, 'VOIDIA_EPHEMERAL_TAIL') ?? '').toLowerCase() !== 'off')

    // 1) Zone 0：Turn 内工具面稳定
    let effectiveToolNames: ReadonlySet<string>
    if (stabilize) {
      st.pinnedToolNames = stabilizeTurnToolNames(st.pinnedToolNames, freshToolNames, isToolPermitted)
      effectiveToolNames = st.pinnedToolNames
    } else {
      effectiveToolNames = freshToolNames
    }
    const schemas = resolveSchemas(effectiveToolNames)

    // 2) Zone 1：每会话首次冻结 Tier 1 快照（必须在 memory 检索前执行，保证 tier1IncludedBySession 就绪）
    const validSeqs = new Set(entries.map((e) => e.seq))
    const lastEntrySeq = entries.at(-1)?.seq
    let tier1Msg: TailWireMessage | undefined
    if (sid !== '' && (this.#opts.buildTier1 !== undefined || st.frozenTier1 !== undefined)) {
      if (st.frozenTier1 === undefined) {
        let snap: Tier1Snapshot | null = null
        try {
          snap = this.#opts.buildTier1?.(sid) ?? null
        } catch {
          snap = null
        }
        st.frozenTier1 = { snapshot: snap, injected: false }
      }
      if (st.frozenTier1.snapshot !== null && st.frozenTier1.snapshot.text.trim() !== '' && !st.frozenTier1.injected) {
        const msg: TailWireMessage = {
          id: `tier1-${st.frozenTier1.snapshot.version}`,
          role: 'user',
          content: [{ type: 'text', text: st.frozenTier1.snapshot.text }],
          source: { kind: 'user' },
        }
        const savedAnchor = st.frozenTier1.anchorSeq
        if (stabilize && savedAnchor !== undefined && validSeqs.has(savedAnchor)) {
          // 跨进程恢复时若原锚点仍在历史内，直接回填原位置以保住 Prompt Cache 前缀。
          if (!st.persistentSeenIds.has(msg.id)) {
            const bucket = st.persistentAnchors.get(savedAnchor) ?? []
            bucket.push(msg)
            st.persistentAnchors.set(savedAnchor, bucket)
            st.persistentSeenIds.add(msg.id)
          }
        } else {
          tier1Msg = msg
          if (st.frozenTier1.anchorSeq === undefined && lastEntrySeq !== undefined) {
            st.frozenTier1.anchorSeq = lastEntrySeq
          }
        }
        st.frozenTier1.injected = true
      }
    }
    const tier1Snapshot = st.frozenTier1?.snapshot ?? null

    // 3) 拓扑调度所有只读 NativeContextProvider（使用 src/engine/compiler.ts 的 collect()）
    const history = entries.map((e) => e.message)
    const anchorSeq = entries.at(-1)?.seq
    const tipUserSeq = entries.findLast((e) => e.message.role === 'user')?.seq
    const stepCtx: NativeProviderStepContext = {
      agent,
      session,
      user,
      history,
      turn,
      step,
      branch,
      ...(anchorSeq === undefined ? {} : { anchorSeq }),
      ...(tipUserSeq === undefined ? {} : { tipUserSeq }),
    }
    const providers = this.#opts.registry.list()
    const registeredIds = new Set(providers.map((p) => p.id))
    const collectedByProvider = new Map<string, { provider: NativeContextProvider; messages: unknown[] }>()
    const defaultTimeout = this.#opts.defaultProviderTimeoutMs ?? 5_000

    const engineProviders: EngineProvider[] = providers.map((p) => ({
      id: p.id,
      // 仅保留当前实际已注册的依赖边，防止薄配置/跳过可选模块时拓扑报错
      ...(p.after === undefined ? {} : { after: p.after.filter((dep) => registeredIds.has(dep)) }),
      timeoutMs: p.timeoutMs ?? defaultTimeout,
      async read(providerSignal) {
        const msgs = await p.read(stepCtx, providerSignal)
        if (msgs.length > 0) {
          collectedByProvider.set(p.id, { provider: p, messages: [...msgs] })
          return 'ok'
        }
        return ''
      },
    }))

    const { missing: missingProviders } = engineProviders.length > 0
      ? await collect(engineProviders, signal)
      : { missing: [] as string[] }

    // 4) Tier 0–2 实测估算 + Tier 3 链级预算裁剪（src/engine/compiler.ts::trimCandidatesByBudget）
    const preEstimate = (typeof this.#opts.budget === 'object' ? this.#opts.budget.estimateTokens : undefined)
      ?? defaultEstimateTokens
    let tier0Tokens = 0
    if (this.#opts.estimateTier0Tokens !== undefined) {
      try {
        tier0Tokens = nonNegativeFinite(this.#opts.estimateTier0Tokens(stepCtx, system, schemas))
      } catch {
        tier0Tokens = 0
      }
    } else {
      tier0Tokens = preEstimate(system) + preEstimate(JSON.stringify(schemas))
    }
    const tier1Tokens = tier1Snapshot === null ? 0 : preEstimate(tier1Snapshot.text)
    let tier2Tokens = 0
    for (const m of history) tier2Tokens += preEstimate(textOfMessage(m))
    const usedTokens = tier0Tokens + tier1Tokens + tier2Tokens

    const budget = typeof this.#opts.budget === 'function'
      ? this.#opts.budget({ sessionId: sid, branch, turn, step, tier0Tokens, tier1Tokens, tier2Tokens, usedTokens })
      : this.#opts.budget
    const estimate = budget?.estimateTokens ?? defaultEstimateTokens

    interface CandidatePayload {
      providerId: string
      channel: 'persistent' | 'ephemeral'
      message: TailWireMessage
    }
    const tier3Candidates: BudgetedCandidate<CandidatePayload>[] = []
    const untrimmedPersistent: TailWireMessage[] = []
    if (tier1Msg !== undefined) untrimmedPersistent.push(tier1Msg)

    for (const p of providers) {
      const hit = collectedByProvider.get(p.id)
      if (hit === undefined || p.channel === 'signal') continue
      if (p.id === 'owner-ui') {
        // owner-ui 是所有者确定性同步回执，属于持久化状态同步，绝不参与 Tier 3 预算裁剪
        for (const m of hit.messages) untrimmedPersistent.push(m as TailWireMessage)
        continue
      }
      for (const m of hit.messages) {
        tier3Candidates.push({
          chain: p.id,
          tokens: estimate(textOfMessage(m)),
          item: { providerId: p.id, channel: p.channel, message: m as TailWireMessage },
        })
      }
    }

    const trimResult = trimCandidatesByBudget(tier3Candidates, {
      ...(budget === undefined ? {} : { maxTokens: budget.maxTokens }),
      ...(this.#opts.advisoryMaxTokens === undefined ? {} : { advisoryMaxTokens: this.#opts.advisoryMaxTokens }),
      dropOrder: this.#opts.dropOrder ?? DEFAULT_DROP_ORDER,
    })

    const persistentThisStep: TailWireMessage[] = [...untrimmedPersistent]
    const ephemeralRawThisStep: TailWireMessage[] = []
    for (const kept of trimResult.kept) {
      if (kept.item.channel === 'ephemeral' && ephemeralEnabled) {
        ephemeralRawThisStep.push(kept.item.message)
      } else {
        persistentThisStep.push(kept.item.message)
      }
    }
    for (const m of externalExtra) {
      if (m && typeof m === 'object') persistentThisStep.push(m as TailWireMessage)
    }

    // 5) 写入完整 Context Manifest（Tier 0/1/2/3 + cacheReadTokens）
    const allChains = [...new Set(tier3Candidates.map((c) => c.chain))]
    const usedChars = tier3Candidates.reduce((n, c) => n + textOfMessage(c.item.message).length, 0)
    const droppedSet = new Set(trimResult.droppedChains)
    const deliveredEphemeralChains = ephemeralEnabled
      ? trimResult.retainedChains.filter((c) =>
          tier3Candidates.some((cand) => cand.chain === c && cand.item.channel === 'ephemeral'))
      : []

    const manifestEntries: ContextManifestEntry[] = []
    if (tier0Tokens > 0) manifestEntries.push({ id: 'tier0-system', chain: 'tier0', tier: 0, tokens: tier0Tokens, kept: true })
    if (tier1Snapshot !== null) {
      if (tier1Snapshot.entries.length > 0) {
        for (const item of tier1Snapshot.entries) {
          manifestEntries.push({
            id: item.id,
            chain: 'tier1',
            tier: 1,
            version: item.version ?? tier1Snapshot.version,
            tokens: item.tokens,
            kept: true,
          })
        }
      } else {
        manifestEntries.push({
          id: `tier1-${tier1Snapshot.version}`,
          chain: 'tier1',
          tier: 1,
          version: tier1Snapshot.version,
          tokens: tier1Tokens,
          kept: true,
        })
      }
    }
    if (tier2Tokens > 0) manifestEntries.push({ id: 'tier2-history', chain: 'tier2', tier: 2, tokens: tier2Tokens, kept: true })
    for (const c of tier3Candidates) {
      const isKept = !droppedSet.has(c.chain)
      manifestEntries.push({
        id: idOfMessage(c.item.message) ?? `${c.chain}-unknown`,
        chain: c.chain,
        tier: 3,
        tokens: c.tokens,
        kept: isKept,
        ...(isKept ? {} : { dropReason: 'budget' }),
        delivery: c.item.channel === 'ephemeral' && ephemeralEnabled ? 'ephemeral-tail' : 'persistent',
      })
    }
    for (const p of providers) {
      if (p.lastDroppedEntries === undefined) continue
      try {
        for (const entry of p.lastDroppedEntries(stepCtx)) {
          manifestEntries.push(entry)
        }
      } catch { /* manifest reporting never breaks compilation */ }
    }

    let cacheReadTokens: number | undefined
    if (this.#opts.lastCacheReadTokens !== undefined && sid !== '') {
      try {
        const v = this.#opts.lastCacheReadTokens(sid)
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) cacheReadTokens = v
      } catch {
        cacheReadTokens = undefined
      }
    }

    try {
      this.#opts.record?.({
        sessionId: sid,
        turn,
        step,
        injected: allChains.length,
        hitIds: [],
        kinds: {},
        usedChars,
        limit: 0,
        outcome: 'injected',
        chain: 'assembly',
        chains: allChains,
        droppedChains: trimResult.droppedChains,
        ephemeralChains: deliveredEphemeralChains,
        ...(budget === undefined ? {} : { budgetTokens: budget.maxTokens }),
        tierTokens: {
          tier0: tier0Tokens,
          tier1: tier1Tokens,
          tier2: tier2Tokens,
          tier3: trimResult.keptTokens,
        },
        ...(tier1Snapshot === null ? {} : { tier1Version: tier1Snapshot.version }),
        entries: manifestEntries,
        ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
      })
    } catch { /* 观测失败不阻断编译 */ }

    try {
      this.#opts.onDelivered?.(trimResult.retainedChains, sid)
    } catch { /* 投递确认失败不阻断编译 */ }

    // 6) 合包瞬态尾块 + 确定性组装线缆消息（Zone 1/2/3）
    const coalescedTail = (coalesce ? coalesceEphemeralTail(ephemeralRawThisStep) : ephemeralRawThisStep) as TailWireMessage[]
    const messages = this.#assembleWireMessages(st, entries, persistentThisStep, coalescedTail, stabilize)

    return {
      system,
      messages,
      schemas,
      dropped: trimResult.droppedChains,
      retained: trimResult.retainedChains,
      missingProviders,
    }
  }

  #assembleWireMessages(
    st: SessionCompileState,
    entries: readonly SequencedHistoryEntry[],
    persistentThisStep: readonly TailWireMessage[],
    coalescedTail: readonly TailWireMessage[],
    stabilize: boolean,
  ): TailWireMessage[] {
    if (!stabilize) {
      // 逃生开关关闭：直接顺序回放历史 + 本步持久注入 + 本步瞬态尾块（保留并行 tool_calls 合并与 reasoning 回传）
      const base = this.#projectEntries(st, entries, false, undefined)
      return [...base, ...persistentThisStep, ...coalescedTail]
    }

    // 剪枝已被遗忘/分叉移除的旧 seq 锚点
    const validSeqs = new Set(entries.map((e) => e.seq))
    for (const seq of [...st.persistentAnchors.keys()]) {
      if (!validSeqs.has(seq)) st.persistentAnchors.delete(seq)
    }
    for (const seq of [...st.turnTailAnchors.keys()]) {
      if (!validSeqs.has(seq)) st.turnTailAnchors.delete(seq)
    }

    const lastSeq = entries.at(-1)?.seq
    if (lastSeq !== undefined && persistentThisStep.length > 0) {
      const bucket = st.persistentAnchors.get(lastSeq) ?? []
      for (const msg of persistentThisStep) {
        const id = idOfMessage(msg)
        if (id !== undefined) {
          if (st.persistentSeenIds.has(id)) continue
          st.persistentSeenIds.add(id)
        }
        bucket.push(msg)
      }
      if (bucket.length > 0) st.persistentAnchors.set(lastSeq, bucket)
    }

    // 处理当前步瞬态尾块：首次到达该 anchorSeq 时过 TurnTailDeltaTracker 并锚定；重试时 100% 幂等复用
    let currentTail: TailWireMessage[] = []
    if (lastSeq !== undefined) {
      if (st.turnTailAnchors.has(lastSeq)) {
        currentTail = st.turnTailAnchors.get(lastSeq)!
      } else if (coalescedTail.length > 0) {
        const stabilized = st.tailTracker.extract(coalescedTail)
        st.turnTailAnchors.set(lastSeq, stabilized)
        currentTail = stabilized
      }
    } else {
      currentTail = [...coalescedTail]
    }

    const base = this.#projectEntries(st, entries, true, lastSeq)
    return currentTail.length > 0 ? [...base, ...currentTail] : base
  }

  #projectEntries(
    st: SessionCompileState,
    entries: readonly SequencedHistoryEntry[],
    replayAnchors: boolean,
    lastSeq: number | undefined,
  ): TailWireMessage[] {
    const out: TailWireMessage[] = []
    const emitAnchors = (seq: number) => {
      if (!replayAnchors) return
      const pBucket = st.persistentAnchors.get(seq)
      if (pBucket !== undefined && pBucket.length > 0) out.push(...pBucket)
      if (seq !== lastSeq) {
        const tBucket = st.turnTailAnchors.get(seq)
        if (tBucket !== undefined && tBucket.length > 0) out.push(...tBucket)
      }
    }

    for (let i = 0; i < entries.length;) {
      const entry = entries[i]!
      const batchId = entry.batchId

      // 同一步并行 tool_calls 合并为标准 [assistant(tool_calls: [...]), tool_0, tool_1, ...]
      if (
        batchId !== undefined
        && entry.message.role === 'assistant'
        && Array.isArray(entry.message.toolCalls)
        && entry.message.toolCalls.length > 0
      ) {
        // Both old serial I,O,I,O and read waves I,I,O,O belong to one assistant message.
        const mergedCalls = [...entry.message.toolCalls]
        const pending = new Set([entry.effectId])
        const toolResults: TailWireMessage[] = []
        const anchorSeqs: number[] = [entry.seq]
        let cursor = i + 1
        while (cursor < entries.length) {
          const next = entries[cursor]!
          if (next.batchId === batchId && next.message.role === 'assistant' && next.message.toolCalls?.length) {
            mergedCalls.push(...next.message.toolCalls)
            pending.add(next.effectId)
          } else if (next.message.role === 'tool' && pending.delete(next.observationEffectId)) {
            toolResults.push(next.message)
          } else break
          anchorSeqs.push(next.seq)
          cursor++
        }

        const rawReasoning = st.reasoningByBatchId.get(batchId)
        const finalReasoning = rawReasoning !== undefined
          ? rawReasoning
          : st.seenReasoning
            ? ''
            : undefined

        out.push({
          ...entry.message,
          toolCalls: mergedCalls,
          ...(finalReasoning === undefined ? {} : { reasoningContent: finalReasoning }),
        })
        out.push(...toolResults)
        for (const seq of anchorSeqs) emitAnchors(seq)
        i = cursor
        continue
      }

      // 单条历史消息（普通 user / assistant 最终回答 / 旧无 batchId 的 invocation / tool）
      const rawReasoning = entry.batchId !== undefined
        ? st.reasoningByBatchId.get(entry.batchId)
        : entry.message.role === 'assistant'
          ? st.reasoningByCompletedSeq.get(entry.seq)
          : undefined
      const reasoning = rawReasoning !== undefined
        ? rawReasoning
        : (
            st.seenReasoning
            && entry.message.role === 'assistant'
            && Array.isArray(entry.message.toolCalls)
            && entry.message.toolCalls.length > 0
          )
            ? ''
            : undefined
      if (reasoning !== undefined) {
        out.push({ ...entry.message, reasoningContent: reasoning })
      } else {
        out.push(entry.message)
      }
      emitAnchors(entry.seq)
      i += 1
    }

    return out
  }
}
