/**
 * Wave 5A · 真瞬态单行资源仪表盘 + 静默进度搭便车注入器（零 Cordis/DSH 依赖）。
 *
 * 借鉴 `microsoft/FreeHand`（commit 8606c8c9，MIT）的每轮 Meter（`runtime/agent.py`）与
 * 静默进度提醒（`runtime/progress.py`），并结合 Voidia 架构优势改进为**真瞬态尾块**：
 * - 消息 id 前缀为 `meter-`，经 `ephemeral-tail` 仅在请求发出瞬间拼接并合包进 `[系统态势]`，
 *   不写入 `session.v4.jsonl`，不破坏 Prompt / KV Cache 前缀；
 * - 首步且尚无前置模型调用（`step <= 0 && calls === 0`）时不注入，普通单轮问答零开销；
 * - 静默进度提醒仅搭下一轮 `agent/pre-step` 便车（连续 5 步或 60s 无可见自然语言文本时触发，
 *   每回合最多 3 次，有可见输出即清零），绝不单独发起额外模型请求。
 */
import { formatUnknownError } from '../../core/error-text.ts'
import { randomUUID } from 'node:crypto'
import { readVoidiaEnv } from '../../core/env-compat.ts'

type Decision = { kind: 'reject' } | { kind: 'enter'; messages: unknown[] }

const SILENT_STEPS_THRESHOLD = 5
const SILENT_MS_THRESHOLD = 60_000
const MAX_PROGRESS_REMINDERS_PER_TURN = 3

const PROGRESS_REMINDER_TEXT =
  '进度提示: 本回合已连续多步未向用户输出进展；如有新发现/卡点请附一句简短说明，若证据已齐请直接收敛给出结论。'

export interface SessionUsageSample {
  sessionId: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  usd?: number
}

export interface SessionMeterSnapshot {
  calls: number
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  costUsd: number
  lastContextTokens: number
}

export interface TaskBudgetSummary {
  rounds?: number
  usedRounds: number
  costUsd?: number
  usedCostUsd: number
}

interface InternalSessionState {
  calls: number
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  costUsd: number
  lastContextTokens: number
  /** 本回合静默进度状态（对齐 FreeHand progress.py Reminder 语义）。 */
  silentSteps: number
  remindersSent: number
  lastVisibleAtMs: number
  roundOpen: boolean
  roundHadVisibleText: boolean
}

export interface SessionMeterTracker {
  recordUsage(sample: SessionUsageSample): void
  onTurnStart(sessionId: string): void
  onAssistantRoundStart(sessionId: string): void
  recordVisibleText(sessionId: string): void
  finishAssistantRound(sessionId: string): void
  recordAssistantRoundEnd(sessionId: string, hadVisibleText: boolean): void
  consumeProgressReminder(sessionId: string, nowMs?: number): string | undefined
  snapshot(sessionId: string): SessionMeterSnapshot | undefined
  clearSession(sessionId: string): void
  dispose(): void
}

export function resolveRuntimeMeterEnabled(
  raw: string | undefined = readVoidiaEnv(process.env, 'VOIDIA_RUNTIME_METER'),
): boolean {
  const norm = (raw ?? '').trim().toLowerCase()
  return norm !== 'off' && norm !== '0' && norm !== 'false'
}

export function resolveProgressReminderEnabled(
  raw: string | undefined = readVoidiaEnv(process.env, 'VOIDIA_PROGRESS_REMINDER'),
): boolean {
  const norm = (raw ?? '').trim().toLowerCase()
  return norm !== 'off' && norm !== '0' && norm !== 'false'
}

export function createSessionMeterTracker(opts: { now?: () => number } = {}): SessionMeterTracker {
  const now = opts.now ?? (() => Date.now())
  const bySession = new Map<string, InternalSessionState>()

  const ensure = (sessionId: string): InternalSessionState => {
    let st = bySession.get(sessionId)
    if (st === undefined) {
      st = {
        calls: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        lastContextTokens: 0,
        silentSteps: 0,
        remindersSent: 0,
        lastVisibleAtMs: now(),
        roundOpen: false,
        roundHadVisibleText: false,
      }
      bySession.set(sessionId, st)
    }
    return st
  }

  const recordAssistantRoundEnd = (sessionId: string, hadVisibleText: boolean): void => {
    if (sessionId === '') return
    const st = ensure(sessionId)
    st.roundOpen = false
    st.roundHadVisibleText = false
    if (hadVisibleText) {
      st.silentSteps = 0
      st.remindersSent = 0
      st.lastVisibleAtMs = now()
    } else {
      st.silentSteps += 1
    }
  }

  return {
    recordUsage(sample: SessionUsageSample): void {
      if (sample.sessionId === '') return
      const st = ensure(sample.sessionId)
      const inp = Number.isFinite(sample.inputTokens) && sample.inputTokens > 0 ? sample.inputTokens : 0
      const out = Number.isFinite(sample.outputTokens) && sample.outputTokens > 0 ? sample.outputTokens : 0
      const cached = typeof sample.cacheReadTokens === 'number' && Number.isFinite(sample.cacheReadTokens) && sample.cacheReadTokens > 0
        ? sample.cacheReadTokens
        : 0
      const usd = typeof sample.usd === 'number' && Number.isFinite(sample.usd) && sample.usd > 0 ? sample.usd : 0
      st.calls += 1
      st.inputTokens += inp
      st.cacheReadTokens += cached
      st.outputTokens += out
      st.costUsd += usd
      if (inp > 0) st.lastContextTokens = inp
    },
    onTurnStart(sessionId: string): void {
      if (sessionId === '') return
      const st = ensure(sessionId)
      st.silentSteps = 0
      st.remindersSent = 0
      st.lastVisibleAtMs = now()
      st.roundOpen = false
      st.roundHadVisibleText = false
    },
    onAssistantRoundStart(sessionId: string): void {
      if (sessionId === '') return
      const st = ensure(sessionId)
      st.roundOpen = true
      st.roundHadVisibleText = false
    },
    recordVisibleText(sessionId: string): void {
      if (sessionId === '') return
      const st = ensure(sessionId)
      st.roundHadVisibleText = true
      st.silentSteps = 0
      st.remindersSent = 0
      st.lastVisibleAtMs = now()
    },
    finishAssistantRound(sessionId: string): void {
      if (sessionId === '') return
      const st = bySession.get(sessionId)
      if (st === undefined || !st.roundOpen) return
      recordAssistantRoundEnd(sessionId, st.roundHadVisibleText)
    },
    recordAssistantRoundEnd,
    consumeProgressReminder(sessionId: string, nowMs = now()): string | undefined {
      const st = bySession.get(sessionId)
      if (st === undefined) return undefined
      if (st.silentSteps <= 0 || st.remindersSent >= MAX_PROGRESS_REMINDERS_PER_TURN) return undefined
      const elapsedSilentMs = Math.max(0, nowMs - st.lastVisibleAtMs)
      if (st.silentSteps < SILENT_STEPS_THRESHOLD && elapsedSilentMs < SILENT_MS_THRESHOLD) return undefined
      st.remindersSent += 1
      st.silentSteps = 0
      st.lastVisibleAtMs = nowMs
      return PROGRESS_REMINDER_TEXT
    },
    snapshot(sessionId: string): SessionMeterSnapshot | undefined {
      const st = bySession.get(sessionId)
      if (st === undefined) return undefined
      return {
        calls: st.calls,
        inputTokens: st.inputTokens,
        cacheReadTokens: st.cacheReadTokens,
        outputTokens: st.outputTokens,
        costUsd: st.costUsd,
        lastContextTokens: st.lastContextTokens,
      }
    },
    clearSession(sessionId: string): void {
      bySession.delete(sessionId)
    },
    dispose(): void {
      bySession.clear()
    },
  }
}

export interface RuntimeMeterDeps {
  tracker: SessionMeterTracker
  now?: () => number
  measureContextTokens?: (agent: unknown) => number | undefined
  resolveContextWindow?: (agent: unknown) => number | undefined | Promise<number | undefined>
  turnStartedAtMs?: (sessionId: string) => number | undefined
  turnTimeoutMs?: () => number | undefined
  taskBudgetForSession?: (sessionId: string) => TaskBudgetSummary | undefined
  progressReminderEnabled?: boolean
}

export interface RuntimeMeterInjection {
  dispose(): void
}

function fmtInt(n: number): string {
  return Math.max(0, Math.round(n)).toLocaleString('en-US')
}

function fmtUsd(usd: number): string {
  if (usd < 1) return usd.toFixed(3)
  return usd.toFixed(2)
}

function safeCall<T>(fn: (() => T) | undefined): T | undefined {
  if (fn === undefined) return undefined
  try {
    return fn()
  } catch {
    return undefined
  }
}

export function attachRuntimeMeterInjection(
  hookCtx: { on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void },
  deps: RuntimeMeterDeps,
): RuntimeMeterInjection {
  const now = deps.now ?? (() => Date.now())
  const reminderEnabled = deps.progressReminderEnabled ?? resolveProgressReminderEnabled()
  const cachedWindowBySession = new Map<string, number>()

  const off = hookCtx.on('agent/pre-step', async (payload, next) => {
    const decision = await next() as Decision | null | undefined
    try {
      if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
      const p = payload as { agent?: { session?: { id?: string } }; step?: number } | undefined
      const sessionId = p?.agent?.session?.id ?? ''
      if (sessionId === '') return decision

      const step = typeof p?.step === 'number' && Number.isFinite(p.step) && p.step >= 0 ? Math.floor(p.step) : 0
      const stats = deps.tracker.snapshot(sessionId)
      const calls = stats?.calls ?? 0
      // 首步且尚无前置调用：跳过注入，保证普通单轮一问一答零额外开销。
      if (step === 0 && calls === 0) return decision

      const measuredCtx = safeCall(() => deps.measureContextTokens?.(p?.agent))
      const ctxTokens = typeof measuredCtx === 'number' && Number.isFinite(measuredCtx) && measuredCtx > 0
        ? measuredCtx
        : (stats?.lastContextTokens ?? 0)

      let windowTokens = cachedWindowBySession.get(sessionId)
      if (windowTokens === undefined && deps.resolveContextWindow !== undefined) {
        try {
          const resolved = await deps.resolveContextWindow(p?.agent)
          if (typeof resolved === 'number' && Number.isFinite(resolved) && resolved > 0) {
            windowTokens = resolved
            cachedWindowBySession.set(sessionId, resolved)
          }
        } catch { /* 窗口解析失败不影响仪表盘输出 */ }
      }

      const parts: string[] = [`[运行仪表盘] step ${step + 1}`]
      if (ctxTokens > 0 && windowTokens !== undefined) {
        const pct = ((ctxTokens / windowTokens) * 100).toFixed(1)
        parts.push(`ctx ${fmtInt(ctxTokens)} / ${fmtInt(windowTokens)} (${pct}%)`)
      } else if (ctxTokens > 0) {
        parts.push(`ctx ${fmtInt(ctxTokens)} tokens`)
      }

      if (stats !== undefined && (stats.inputTokens > 0 || stats.outputTokens > 0)) {
        const cachedPart = stats.cacheReadTokens > 0 ? ` (cached ${fmtInt(stats.cacheReadTokens)})` : ''
        parts.push(`累计 in ${fmtInt(stats.inputTokens)}${cachedPart} out ${fmtInt(stats.outputTokens)}`)
      }

      if (stats !== undefined && stats.costUsd > 0) {
        parts.push(`$${fmtUsd(stats.costUsd)}`)
      }

      const startedAtMs = safeCall(() => deps.turnStartedAtMs?.(sessionId))
      const nowMs = now()
      if (typeof startedAtMs === 'number' && Number.isFinite(startedAtMs) && startedAtMs > 0) {
        const elapsedSec = Math.max(0, Math.round((nowMs - startedAtMs) / 1000))
        const timeoutMs = safeCall(() => deps.turnTimeoutMs?.())
        if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
          parts.push(`本回合 ${elapsedSec}s / ${Math.round(timeoutMs / 1000)}s`)
        } else {
          parts.push(`本回合 ${elapsedSec}s`)
        }
      }

      const budget = safeCall(() => deps.taskBudgetForSession?.(sessionId))
      if (budget !== undefined) {
        const bParts: string[] = []
        if (typeof budget.rounds === 'number' && Number.isFinite(budget.rounds) && budget.rounds > 0) {
          bParts.push(`${budget.usedRounds}/${budget.rounds} 轮`)
        }
        if (typeof budget.costUsd === 'number' && Number.isFinite(budget.costUsd) && budget.costUsd > 0) {
          bParts.push(`$${fmtUsd(budget.usedCostUsd)}/$${fmtUsd(budget.costUsd)}`)
        }
        if (bParts.length > 0) {
          parts.push(`任务预算 ${bParts.join(' · ')}`)
        }
      }

      const reminder = reminderEnabled ? deps.tracker.consumeProgressReminder(sessionId, nowMs) : undefined
      const text = reminder === undefined ? parts.join(' | ') : `${parts.join(' | ')}\n${reminder}`

      return {
        ...decision,
        messages: [
          ...decision.messages,
          {
            id: `meter-${randomUUID()}`,
            role: 'user',
            content: [{ type: 'text', text }],
            source: { kind: 'user' },
          },
        ],
      }
    } catch (error) {
      console.error(`[voidia] runtime meter inject failed: ${formatUnknownError(error)}`)
      return decision
    }
  })

  return {
    dispose(): void {
      cachedWindowBySession.clear()
      off()
    },
  }
}
