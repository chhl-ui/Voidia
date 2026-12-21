/**
 * §G2 ① 离屏自主时钟装配（自 `src/runtime/start.ts` 抽出）。
 * 负责工具白名单交集收窄、三路到期源收集、费用/仲裁/GPU 互斥闸门与离屏投递。
 */
import { formatUnknownError } from '../../core/error-text.ts'
import { randomUUID } from 'node:crypto'
import type { RuntimeContext } from './host-seam.ts'
import { createUserMessage } from '../execution/user-message.ts'
import type { Authority } from '../../authority/index.ts'
import type { CostArbiter, CostStore } from '../../cost/index.ts'
import { checkCostGate, type CostCapConfig } from '../../cost/gate.ts'
import type { EmotionStore } from '../../emotion/index.ts'
import type { Ledger } from '../../ledger/index.ts'
import { resolveFactMinImportance, type MemoryStore } from '../../memory/index.ts'
import type { ProactiveStore, SilenceBudget } from '../../proactive/index.ts'
import {
  applyClockToolPolicy,
  clockPromptGuidance,
  clockToolPolicy,
  createClockToolState,
} from '../tools/clock-tools.ts'
import { createAbsenceSignal } from '../cognition/emotion-absence.ts'
import type { LocalGpuMutex } from '../execution/gpu-mutex.ts'
import {
  attachWakeClock,
  createDueCollector,
  parseDailyCap,
  parseMinGapMs,
  parseSilentLimit,
  resolveClockStaleMs,
  type WakeClock,
  type WakeReason,
} from '../cognition/wake-clock.ts'
import type { DisposeRegistry } from './disposables.ts'
import { readVoidiaEnv } from '../../core/env-compat.ts'

function envNum(name: string, fallback: number): number {
  const raw = Number(process.env[name] ?? '')
  return Number.isFinite(raw) && raw > 0 ? raw : fallback
}

export function wireWakeClock(input: {
  ctx: RuntimeContext
  workspace: string
  memory?: MemoryStore
  ledger: Ledger
  authority: Authority
  emotion?: EmotionStore
  proactiveMentions?: ProactiveStore
  cost?: CostStore
  costGateConfig: CostCapConfig
  arbiter: CostArbiter
  gpuMutex: LocalGpuMutex
  silenceBudget: SilenceBudget
  clockRegisteredTools: ReadonlySet<string>
  /** `proactive.enabled`（缺省 true）：显式 false 时不启动离屏自主时钟。 */
  proactiveEnabled?: boolean
  disposables: DisposeRegistry
}): WakeClock | undefined {
  const {
    ctx,
    workspace,
    memory,
    ledger,
    authority,
    emotion,
    proactiveMentions,
    cost,
    costGateConfig,
    arbiter,
    gpuMutex,
    silenceBudget,
    clockRegisteredTools,
    disposables,
  } = input

  const clockStaleMs = resolveClockStaleMs(readVoidiaEnv(process.env, 'VOIDIA_CLOCK_STALE_HOURS'))
  const clockModel = readVoidiaEnv(process.env, 'VOIDIA_CLOCK_MODEL') ?? readVoidiaEnv(process.env, 'VOIDIA_LLM_MODEL') ?? 'deepseek-flash'
  const clockTools = clockToolPolicy(process.env, clockRegisteredTools)
  const clockToolState = createClockToolState()
  const clockSetup = clockTools === undefined
    ? undefined
    : (agentCtx: { get(name: string): unknown }): void => {
      applyClockToolPolicy(agentCtx.get('tools'), clockTools, clockToolState)
    }
  const clockPrompt = (reason: WakeReason): string =>
    `[自主动机] 这不是博士在说话，是时钟到点了。\n${reason.text}\n`
    + clockPromptGuidance(clockTools, clockToolState)
    + '然后用一到两句话把这件事告诉博士，不要展开分析。'

  const clockDisabled = input.proactiveEnabled === false
    || readVoidiaEnv(process.env, 'VOIDIA_CLOCK') === 'off'
    || (readVoidiaEnv(process.env, 'VOIDIA_CLOCK') !== 'on' && process.env.NODE_TEST_CONTEXT !== undefined)
  const clockSilentLimit = parseSilentLimit(readVoidiaEnv(process.env, 'VOIDIA_CLOCK_SILENT_LIMIT'))

  const clock: WakeClock | undefined =
    (memory === undefined || clockDisabled) ? undefined : attachWakeClock({
      collectDue: createDueCollector({
        dueIntents: (nowMs: number) => memory.dueIntents(nowMs),
        tasks: () => ledger.list(),
        clockStaleMs,
        lonelyFacts: (opts) => memory.lonelyFacts(opts),
        isCoolingDown: (factId, nowMs) => proactiveMentions?.isCoolingDown(factId, nowMs) === true,
        factIdleDays: envNum('VOIDIA_CLOCK_FACT_IDLE_DAYS', 14),
        factMinImportance: resolveFactMinImportance(),
      }),
      canSpend: () => checkCostGate(cost, costGateConfig).ok
        && arbiter.check('proactive-wake').ok
        && !gpuMutex.isForegroundTurnBusy(),
      silenceBudget,
      deliver: async (reason) => {
        const lease = arbiter.acquire('proactive-wake')
        if (!lease.ok) throw new Error(lease.message)
        let gpuRelease: (() => void) | undefined
        try {
          gpuRelease = await gpuMutex.acquireBackground('wake-clock')
          const agents = ctx.get('agents') as {
            create(o: unknown): Promise<{
              agent: { followup(m: unknown): void | Promise<void>; whenIdle?(): Promise<void> }
              dispose(): Promise<void>
            }>
          } | undefined
          if (agents === undefined) throw new Error('wake-clock: agents service unavailable')
          const sessionId = `voidia-clock-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
          const handle = await agents.create({
            sessionId,
            meta: { cwd: workspace },
            agentOptions: { provider: 'deepseek-official', model: clockModel },
            ...(clockSetup === undefined ? {} : { setup: clockSetup }),
          } as never)
          try {
            await handle.agent.followup(createUserMessage({
              content: [{ type: 'text', text: clockPrompt(reason) }],
              source: { kind: 'user' },
            }))
            if (handle.agent.whenIdle !== undefined) await handle.agent.whenIdle()
          } finally {
            await handle.dispose()
          }
          return sessionId
        } finally {
          gpuRelease?.()
          lease.release()
        }
      },
      onFired: (reason, nowMs, sessionId) => {
        if (reason.kind === 'intent') {
          try {
            memory.markFired({ actor: 'system', intentId: reason.refId, firedAtMs: nowMs, sessionId: sessionId ?? '' })
          } catch (error) {
            console.error(`[voidia] clock: markFired 失败（${reason.refId}）：${formatUnknownError(error)}`)
          }
        }
        if (reason.kind === 'fact') {
          try {
            proactiveMentions?.record({
              sessionId: sessionId ?? '',
              turn: 0,
              memoryId: reason.refId,
              kind: 'fact',
              score: 1,
              mentionedAtMs: nowMs,
            })
          } catch (error) {
            console.error(`[voidia] clock: 记忆提起留痕失败（${reason.refId}）：${formatUnknownError(error)}`)
          }
        }
        try {
          authority.auditLog.append({ kind: 'system', component: 'clock' }, {
            kind: 'clock.fired',
            sessionId,
            reasonKind: reason.kind,
            refId: reason.refId,
            text: reason.text.slice(0, 200),
          })
        } catch (error) {
          console.error(`[voidia] clock: 审计写入失败：${formatUnknownError(error)}`)
        }
      },
      onStopped: (why, consecutive) => {
        try {
          authority.auditLog.append({ kind: 'system', component: 'clock' }, { kind: 'clock.stopped', consecutive, why })
        } catch (error) {
          console.error(`[voidia] clock: 停止留痕失败：${formatUnknownError(error)}`)
        }
      },
      ...(emotion === undefined ? {} : {
        onTick: createAbsenceSignal({
          emotion,
          lastOwnerTurnAtMs: () => memory.lastOwnerTurnAtMs(),
          afterMs: envNum('VOIDIA_MISS_AFTER_HOURS', 24) * 3_600_000,
        }),
      }),
      intervalMs: envNum('VOIDIA_CLOCK_INTERVAL_MS', 60_000),
      minGapMs: parseMinGapMs(readVoidiaEnv(process.env, 'VOIDIA_CLOCK_MIN_GAP_MS')),
      dailyCap: parseDailyCap(readVoidiaEnv(process.env, 'VOIDIA_CLOCK_DAILY_CAP')),
      lastOwnerTurnAtMs: () => memory.lastOwnerTurnAtMs(),
      silentLimit: clockSilentLimit,
    })

  if (clock !== undefined) {
    clock.start()
    disposables.add('schedulers', () => clock.stop(), 'clock')
  }
  return clock
}
