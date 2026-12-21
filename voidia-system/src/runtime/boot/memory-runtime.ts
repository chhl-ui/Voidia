/**
 * 记忆运行面接线（自 `src/runtime/start.ts` 抽出）：
 * - 对话 turn 采集（`agent/inbox/claimed` / `agent/assistant-stream` / `agent/turn-stopping`），跳过合成会话；
 * - 零向量纯字面检索、交叉编码器精排与 `voidia_memory_*` 工具；
 * - 后台巩固调度器（`attachMemoryScheduler`）与巩固后端启动自检。
 */
import { formatUnknownError } from '../../core/error-text.ts'
import { fileURLToPath } from 'node:url'
import type { CostArbiter } from '../../cost/index.ts'
import type { EmotionStore } from '../../emotion/index.ts'
import {
  MemoryStore,
  OpenAIGenerator,
  type PersonaScope,
  type TextGenerator,
} from '../../memory/index.ts'
import { PythonReranker } from '../../memory/rerank.ts'
import type { SilenceBudget } from '../../proactive/index.ts'
import type { LocalGpuMutex } from '../execution/gpu-mutex.ts'
import {
  attachMemoryScheduler,
  createEndpointProbe,
  parseFactsLimit,
  parseRulesMaxTurns,
  probeConsolidateBackend,
  DEFAULT_LOCAL_OPENAI_MODEL,
  resolveConsolidateOpenAiTarget,
  resolveSummaryOpenAiTarget,
  type MemoryScheduler,
} from '../cognition/memory-scheduler.ts'
import { createMemoryTools } from '../tools/memory-tools.ts'
import { isLocalLoopbackBaseUrl } from '../providers/anthropic-sse-compat.ts'
import type { DisposeRegistry } from './disposables.ts'
import { readVoidiaEnv } from '../../core/env-compat.ts'

function envNum(name: string, fallback: number): number {
  const raw = Number(process.env[name] ?? '')
  return Number.isFinite(raw) && raw > 0 ? raw : fallback
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (
      block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'text'
        ? String((block as { text?: unknown }).text ?? '')
        : ''
    ))
    .join('')
    .trim()
}

/**
 * Phase 2C：清洗多步助手回复入库文本。
 * - 单步：原样去首尾空白返回；
 * - 多步：若最后一步含实质正文（≥ 20 字），只保存干净的最后一步（丢弃前序工具前导碎念）；
 *   若最后一步不足 20 字，则将各非空步以双换行 `\n\n` 连接，避免无分隔粘连。
 */
export function finalizeAssistantTurnText(steps: readonly string[], finalStepMinChars = 20): string {
  const nonEmpty = steps.map((s) => s.trim()).filter((s) => s !== '')
  if (nonEmpty.length === 0) return ''
  if (nonEmpty.length === 1) return nonEmpty[0]!
  const last = nonEmpty[nonEmpty.length - 1]!
  if (last.length >= finalStepMinChars) return last
  return nonEmpty.join('\n\n')
}

export function attachMemoryTurnCapture(input: {
  memory?: MemoryStore
  events?: { on(name: string, fn: (...args: unknown[]) => void): () => void }
  silenceBudget: SilenceBudget
  isSyntheticMemorySession: (sid: string) => boolean
  /** M3 复检：local-only 会话/任务产生的 turn 必须带 sensitivity 落库。 */
  isSessionLocalOnly?: (sid: string) => boolean
  disposables: DisposeRegistry
}): void {
  const { memory, events, silenceBudget, isSyntheticMemorySession, isSessionLocalOnly, disposables } = input
  if (memory === undefined || events === undefined) return

  const offMemoryTurn = events.on('agent/inbox/claimed', ((payload: unknown) => {
    try {
      const p = payload as {
        agent?: { session?: { id?: string } }
        message?: { content?: unknown }
        turn?: number
      }
      const sessionId = p.agent?.session?.id
      if (typeof sessionId !== 'string' || sessionId === '') return
      if (isSyntheticMemorySession(sessionId)) return
      const text = extractText(p.message?.content)
      if (text === '') return
      const nowMs = Date.now()
      silenceBudget.recordOwnerActivity(nowMs)
      memory.recordTurn({
        actor: 'system',
        sessionId,
        turnIndex: typeof p.turn === 'number' ? p.turn : 0,
        speaker: 'user',
        text,
        occurredAtMs: nowMs,
        ...(isSessionLocalOnly?.(sessionId) === true ? { sensitivity: 'local-only' as const } : {}),
      })
    } catch (error) {
      console.error(`[voidia] memory recordTurn failed: ${formatUnknownError(error)}`)
    }
  }) as never)

  const assistantSteps = new Map<string, string[]>()

  const offMemoryAssistantStream = events.on('agent/assistant-stream', ((payload: unknown) => {
    try {
      const p = payload as {
        agent?: { session?: { id?: string } }
        frame?: { type?: string; chunk?: { type?: string; text?: string } }
      }
      const sid = p.agent?.session?.id
      if (typeof sid !== 'string' || sid === '') return
      if (isSyntheticMemorySession(sid)) return
      const frame = p.frame
      if (frame?.type === 'start') {
        const steps = assistantSteps.get(sid)
        if (steps === undefined) {
          assistantSteps.set(sid, [''])
        } else if (steps.length === 0 || steps[steps.length - 1] !== '') {
          steps.push('')
        }
        return
      }
      if (frame?.type !== 'chunk') return
      if (frame.chunk?.type === 'tool-call-delta') {
        const steps = assistantSteps.get(sid)
        if (steps !== undefined && steps.length > 0 && steps[steps.length - 1] !== '') {
          steps.push('')
        }
        return
      }
      if (frame.chunk?.type !== 'text-delta') return
      const text = frame.chunk.text
      if (typeof text !== 'string' || text === '') return
      let steps = assistantSteps.get(sid)
      if (steps === undefined || steps.length === 0) {
        steps = ['']
        assistantSteps.set(sid, steps)
      }
      steps[steps.length - 1] = `${steps[steps.length - 1]!}${text}`
    } catch (error) {
      console.error(`[voidia] memory stream buffer failed: ${formatUnknownError(error)}`)
    }
  }) as never)

  const offMemoryTurnStop = events.on('agent/turn-stopping', ((payload: unknown) => {
    try {
      const p = payload as { agent?: { session?: { id?: string } }; turn?: number }
      const sid = p.agent?.session?.id
      if (typeof sid !== 'string' || sid === '') return
      const steps = assistantSteps.get(sid) ?? []
      assistantSteps.delete(sid)
      const text = finalizeAssistantTurnText(steps)
      if (isSyntheticMemorySession(sid)) return
      if (text === '') return
      memory.recordTurn({
        actor: 'system',
        sessionId: sid,
        turnIndex: typeof p.turn === 'number' ? p.turn : 0,
        speaker: 'assistant',
        text,
        occurredAtMs: Date.now(),
        ...(isSessionLocalOnly?.(sid) === true ? { sensitivity: 'local-only' as const } : {}),
      })
    } catch (error) {
      console.error(`[voidia] memory recordTurn(assistant) failed: ${formatUnknownError(error)}`)
    }
  }) as never)

  disposables.add('hooks', offMemoryTurnStop, 'offMemoryTurnStop')
  disposables.add('hooks', offMemoryAssistantStream, 'offMemoryAssistantStream')
  disposables.add('hooks', offMemoryTurn, 'offMemoryTurn')
}

export interface MemoryRetrievalSetup {
  reranker?: PythonReranker
  cognitiveCompile: boolean
  cognitiveRecall: boolean
  cognitiveRecallOpts: Record<string, unknown>
  memoryTools?: ReturnType<typeof createMemoryTools>
}

export function setupMemoryRetrieval(input: {
  tools: { register(definition: unknown): () => void }
  memory?: MemoryStore
  meterGeneration: (g: TextGenerator) => TextGenerator
  disposables: DisposeRegistry
  personaScopeForSession?: (sessionId: string) => PersonaScope | undefined
  onLocalOnlyHits?: (sessionId: string, hitIds: readonly string[]) => void
  isSessionLocalOnly?: (sessionId: string) => boolean
  /** 云端 summary/consolidation 生成器使用的 DeepSeek key（仅非回环端点传）。 */
  apiKey?: string
}): MemoryRetrievalSetup {
  const {
    tools, memory, meterGeneration, disposables, personaScopeForSession, onLocalOnlyHits,
    isSessionLocalOnly,
  } = input

  const reranker = readVoidiaEnv(process.env, 'VOIDIA_RERANK') === '1'
    ? new PythonReranker({
      script: readVoidiaEnv(process.env, 'VOIDIA_RERANK_SCRIPT')
        ?? fileURLToPath(new URL('../../../scripts/rerank-server.py', import.meta.url)),
      ...(readVoidiaEnv(process.env, 'VOIDIA_RERANK_PYTHON') === undefined ? {} : { python: readVoidiaEnv(process.env, 'VOIDIA_RERANK_PYTHON') }),
      ...(readVoidiaEnv(process.env, 'VOIDIA_RERANK_MODEL') === undefined ? {} : { model: readVoidiaEnv(process.env, 'VOIDIA_RERANK_MODEL') }),
      timeoutMs: envNum('VOIDIA_RERANK_TIMEOUT_MS', 10_000),
    })
    : undefined
  if (reranker !== undefined) disposables.add('aux-stores', () => reranker.close(), 'reranker')

  // M3 加固：三投影已继承 sensitivity，并在 Tier1/自动注入/工具召回时锁会话，
  // 不再因配置了 localOnlyRoots 而整体关闭认知编译。
  const cognitiveCompile = readVoidiaEnv(process.env, 'VOIDIA_COGNITIVE_COMPILE') !== 'off'
  const cognitiveRecall = readVoidiaEnv(process.env, 'VOIDIA_COGNITIVE_RECALL') !== 'off'
  const cognitiveRecallOpts = cognitiveRecall
    ? {
        policyQuota: 4,
        timelineQuota: 4,
        worldStateQuota: 4,
      }
    : {}

  const memoryTools = memory === undefined ? undefined : createMemoryTools(tools, {
    store: memory,
    ...(reranker === undefined ? {} : { reranker }),
    ...(personaScopeForSession === undefined ? {} : { personaScopeForSession }),
    ...(onLocalOnlyHits === undefined ? {} : { onLocalOnlyHits }),
    ...(isSessionLocalOnly === undefined ? {} : { isSessionLocalOnly }),
    summaryTargetIsLocal: () => isLocalLoopbackBaseUrl(resolveSummaryOpenAiTarget(process.env).baseUrl),
    ...cognitiveRecallOpts,
    generator: async () => {
      const summaryTarget = resolveSummaryOpenAiTarget(process.env)
      const local = isLocalLoopbackBaseUrl(summaryTarget.baseUrl)
      return meterGeneration(new OpenAIGenerator({
        baseUrl: summaryTarget.baseUrl,
        model: summaryTarget.model,
        disableThinking: local,
        ...(local || input.apiKey === undefined ? {} : { apiKey: input.apiKey }),
      }))
    },
  })
  if (memoryTools !== undefined) disposables.add('hooks', () => memoryTools.dispose(), 'memoryTools')

  return {
    reranker,
    cognitiveCompile,
    cognitiveRecall,
    cognitiveRecallOpts,
    memoryTools,
  }
}

export interface MemorySchedulerSetupResult {
  scheduler: MemoryScheduler | undefined
  invalidateProbe(): void
  runStartupProbe(): void
}

export function setupMemoryScheduler(input: {
  memory?: MemoryStore
  emotion?: EmotionStore
  gpuMutex: LocalGpuMutex
  arbiter: CostArbiter
  events?: { on(name: string, fn: (...args: unknown[]) => void): () => void }
  retrieval: MemoryRetrievalSetup
  meterGeneration: (g: TextGenerator) => TextGenerator
  disposables: DisposeRegistry
  /** 本地主模型正处于冷启动延迟重探活期时推迟事实抽取首探，避免启动瞬间误报不可达。 */
  deferStartupProbe?: boolean
  resolveSessionPersonaScope?: (sessionId: string) => PersonaScope
  /** 云端 consolidation 生成器/探活使用的 DeepSeek key（仅非回环端点传）。 */
  apiKey?: string
}): MemorySchedulerSetupResult {
  const { memory, emotion, gpuMutex, arbiter, events, retrieval, meterGeneration, disposables, resolveSessionPersonaScope } = input
  const consolidateOpenAi = resolveConsolidateOpenAiTarget(process.env)
  if (consolidateOpenAi.migratedFromStrata) {
    console.error(
      `[voidia] 巩固模型已从已退役的 qwen3.8-flash-next-iq3_xxs 自动迁移至 ${consolidateOpenAi.model}（${consolidateOpenAi.baseUrl}）`,
    )
  }
  const consolidateIsLocal = isLocalLoopbackBaseUrl(consolidateOpenAi.baseUrl)
  const consolidateProbe = createEndpointProbe({
    baseUrl: consolidateOpenAi.baseUrl,
    path: '/models',
    ...(!consolidateIsLocal && input.apiKey !== undefined
      ? { headers: { Authorization: `Bearer ${input.apiKey}` } }
      : {}),
  })

  const memoryScheduler = (memory === undefined || readVoidiaEnv(process.env, 'VOIDIA_CONSOLIDATE') === 'off') ? undefined : attachMemoryScheduler({
    store: memory,
    gpuMutex,
    arbiter,
    events: events as { on(name: string, fn: (payload: unknown) => void): () => void } | undefined,
    generator: async () => (await consolidateProbe())
      ? meterGeneration(new OpenAIGenerator({
        baseUrl: consolidateOpenAi.baseUrl,
        model: consolidateOpenAi.model ?? DEFAULT_LOCAL_OPENAI_MODEL,
        timeoutMs: envNum('VOIDIA_CONSOLIDATE_TIMEOUT_MS', 60_000),
        disableThinking: consolidateIsLocal,
        ...(!consolidateIsLocal && input.apiKey !== undefined ? { apiKey: input.apiKey } : {}),
      }))
      : undefined,
    idleMs: envNum('VOIDIA_CONSOLIDATE_IDLE_MS', 3000),
    rulesMaxTurns: parseRulesMaxTurns(readVoidiaEnv(process.env, 'VOIDIA_CONSOLIDATE_RULES_MAX')),
    factsLimit: parseFactsLimit(readVoidiaEnv(process.env, 'VOIDIA_CONSOLIDATE_FACTS_MAX')),
    compileCognitive: retrieval.cognitiveCompile,
    skipLocalOnly: !isLocalLoopbackBaseUrl(consolidateOpenAi.baseUrl),
    ...(resolveSessionPersonaScope === undefined ? {} : { resolveSessionPersonaScope }),
    ...(emotion === undefined ? {} : {
      currentValence: (atMs?: number) => {
        const windowMs = envNum('VOIDIA_EMOTION_PEAK_WINDOW_MS', 6 * 3_600_000)
        const hasTurnTime = typeof atMs === 'number' && Number.isFinite(atMs)
        const anchorMs = hasTurnTime ? atMs : Date.now()
        const untilMs = hasTurnTime ? atMs + 60_000 : undefined
        const peak = emotion.peakValenceSince(anchorMs - windowMs, untilMs)
        return peak ?? (hasTurnTime ? undefined : emotion.get()?.valence)
      },
    }),
  })
  if (memoryScheduler !== undefined) {
    disposables.add('schedulers', () => memoryScheduler.dispose(), 'memoryScheduler')
  }

  const runStartupProbe = (): void => {
    void probeConsolidateBackend({
      ...(input.apiKey === undefined ? {} : { apiKey: input.apiKey }),
    })
      .then((probe) => { if (probe.warning !== null) console.error(probe.warning) })
      .catch(() => { /* 自检失败不改变启动结论 */ })
  }

  if (!input.deferStartupProbe) {
    runStartupProbe()
  }

  return {
    scheduler: memoryScheduler,
    invalidateProbe() {
      consolidateProbe.invalidate()
    },
    runStartupProbe,
  }
}
