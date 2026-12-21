/**
 * Wave 4 · 后端健康心跳、大输出卸载、错误/情感信号与退出蒸馏装配（自 `src/runtime/start.ts` 抽出，零 Cordis/DSH）：
 * - 冷启动延迟重探活（`attachDelayedModelReprobe`）与运行期独立心跳（`attachModelBackendHeartbeat`）；
 * - 大输出卸载（`attachSpill`）；
 * - 错误报告与情感信号接线（`createEmotionSignals` / `attachErrorReporter` / `agent/turn-stopping`）；
 * - 会话退出卡片蒸馏器（`createSessionDistiller`）。
 */
import type { Authority } from '../../authority/index.ts'
import type { EmotionStore } from '../../emotion/index.ts'
import type { PersonaStore } from '../../persona/index.ts'
import {
  tryCreateBudgetedChannelNote,
  type PriestessNoteStore,
  type SilenceBudget,
} from '../../proactive/index.ts'
import {
  distillSessionOnEnd,
  OpenAIGenerator,
  type MemoryStore,
  type SessionDistillRow,
} from '../../memory/index.ts'
import { attachSpill } from '../../spill/wiring.ts'
import { createEmotionSignals } from '../cognition/emotion-signals.ts'
import { attachErrorReporter } from '../providers/error-report.ts'
import type { LocalGpuMutex } from '../execution/gpu-mutex.ts'
import { resolveConsolidateOpenAiTarget, type MemoryScheduler } from '../cognition/memory-scheduler.ts'
import { isLocalLoopbackBaseUrl } from '../providers/anthropic-sse-compat.ts'
import {
  attachDelayedModelReprobe,
  attachModelBackendHeartbeat,
  clampContextWindow,
  type ModelBackendHeartbeatHandle,
  type ModelBackendStatus,
} from '../providers/model-probe.ts'
import type { DisposeRegistry } from './disposables.ts'
import type { RuntimeHostSeam } from './host-seam.ts'
import { readVoidiaEnv } from '../../core/env-compat.ts'

export function wireBackendHealthMonitors(input: {
  deferLocalColdStartProbe: boolean
  startupProbe: ModelBackendStatus
  modelProbe: () => Promise<ModelBackendStatus>
  memorySchedulerSetup: {
    scheduler?: MemoryScheduler
    invalidateProbe(): void
    runStartupProbe(): void
  }
  disposables: DisposeRegistry
}): ModelBackendHeartbeatHandle {
  const {
    deferLocalColdStartProbe,
    startupProbe,
    modelProbe,
    memorySchedulerSetup,
    disposables,
  } = input

  if (deferLocalColdStartProbe) {
    const delayedReprobe = attachDelayedModelReprobe({
      initialStatus: startupProbe,
      probe: modelProbe,
      maxDurationMs: readVoidiaEnv(process.env, 'VOIDIA_LOCAL_BACKEND_STARTING') === '1' ? 180_000 : 60_000,
      onReady: (st) => {
        const ctxNote = st.maxContext !== undefined ? `, n_ctx=${st.maxContext}` : ''
        console.error(`[voidia] 本地模型后端延迟重探活已就绪（${st.baseUrl ?? 'local'}${ctxNote}）`)
        const windowClamp = clampContextWindow(Number(process.env.DSH_CONTEXT_WINDOW ?? '1000000'), st)
        if (windowClamp.note !== null) {
          console.error(windowClamp.note)
          process.env.DSH_CONTEXT_WINDOW = String(windowClamp.window)
        }
        memorySchedulerSetup.invalidateProbe()
        memorySchedulerSetup.runStartupProbe()
        void memorySchedulerSetup.scheduler?.runOnce()
      },
    })
    disposables.add('schedulers', () => delayedReprobe.dispose(), 'delayedModelReprobe')
  }

  // 运行期模型后端独立心跳：仅监控本地/自定义 DEEPSEEK_BASE_URL（官方端点纯 no-op）；
  // 连续失败达到阈值时发 up→down 跃迁事件，绝不在空闲期自动 spawn 抢显存。
  const modelBackendHeartbeat = attachModelBackendHeartbeat({
    initialStatus: startupProbe,
    probe: modelProbe,
  })
  const offHeartbeatSync = modelBackendHeartbeat.onTransition((ev) => {
    if (ev.from === 'down' && ev.to === 'up') {
      const windowClamp = clampContextWindow(Number(process.env.DSH_CONTEXT_WINDOW ?? '1000000'), ev.status)
      if (windowClamp.note !== null) {
        console.error(windowClamp.note)
        process.env.DSH_CONTEXT_WINDOW = String(windowClamp.window)
      }
      memorySchedulerSetup.invalidateProbe()
    }
  })
  disposables.add('schedulers', () => {
    offHeartbeatSync()
    modelBackendHeartbeat.dispose()
  }, 'modelBackendHeartbeat')

  return modelBackendHeartbeat
}

/** 留言生成的双闸门：显式 `proactive.enabled=false` 或历史开关 `VOIDIA_PRIESTESS_NOTES=off` 均关闭。 */
export function priestessNoteEnabled(
  proactiveEnabled: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return proactiveEnabled !== false && readVoidiaEnv(env, 'VOIDIA_PRIESTESS_NOTES') !== 'off'
}

export function wireSpillAndSignals(input: {
  host: RuntimeHostSeam
  dataRoot: string
  spillRoot: string
  authority: Authority
  emotion?: EmotionStore
  priestessNotes?: PriestessNoteStore
  silenceBudget?: SilenceBudget
  persona?: Pick<PersonaStore, 'activePreset'>
  /** `proactive.enabled`（缺省 true）：显式 false 时不再生成普瑞赛斯留言。 */
  proactiveEnabled?: boolean
  disposables: DisposeRegistry
}): void {
  const { host, dataRoot, spillRoot, authority, emotion, priestessNotes, silenceBudget, persona, disposables } = input

  const spillWiring = attachSpill(
    host.hooks,
    {
      dataRoot,
      root: spillRoot,
      protectedRoots: authority.protectedRootPaths(),
      workspaceRoots: authority.workspaceRootPaths(),
      warn: (message: string) => console.warn(message),
    },
  )
  disposables.add('hooks', () => spillWiring.dispose(), 'spillWiring')

  const emotionSignals = emotion === undefined ? undefined : createEmotionSignals({ store: emotion })
  const detachErrorReporter = attachErrorReporter(host.rawCtx as never, emotionSignals === undefined
    ? {}
    : { onReport: (entry) => emotionSignals.onError(entry) })
  disposables.add('hooks', detachErrorReporter, 'detachErrorReporter')

  const detachTurnStop = emotionSignals === undefined || host.events === undefined
    ? undefined
    : host.events.on('agent/turn-stopping', (payload) => {
      const p = payload as { turn?: unknown }
      emotionSignals.onTurnStopping({ turn: typeof p.turn === 'number' ? p.turn : -1 })
      if (
        priestessNotes !== undefined
        && silenceBudget !== undefined
        && priestessNoteEnabled(input.proactiveEnabled)
      ) {
        try {
          const nowMs = Date.now()
          const cur = emotion!.decay(nowMs)
          const activePersona = persona?.activePreset() ?? 'prts'
          if (cur.revision > 0 && Math.abs(cur.valence) >= 0.75 && cur.arousal >= 0.75) {
            const label = cur.label.trim() !== '' ? cur.label.trim() : '强烈波动'
            const tone = cur.valence >= 0 ? '这一刻的光线很亮，记得留一点余裕给自己。' : '刚才那一下起伏不小，慢一点也没关系，我在。'
            tryCreateBudgetedChannelNote({
              store: priestessNotes,
              activePersona,
              valence: cur.valence,
              arousal: cur.arousal,
              silenceBudget,
              nowMs,
              content: `（${label}）${tone}`,
            })
          }
        } catch {
          // 留言触发是表达层增强，绝不阻断或抛错到回合收尾
        }
      }
    })
  disposables.add('hooks', detachTurnStop, 'detachTurnStop')
}

export function createSessionDistiller(input: {
  memory?: MemoryStore
  gpuMutex: LocalGpuMutex
  isSessionLocalOnly?: (sessionId: string) => boolean
  /** 云端 consolidation 生成器使用的 DeepSeek key（仅非回环端点传）。 */
  apiKey?: string
}): (sessionId: string) => Promise<SessionDistillRow | undefined> {
  const { memory, gpuMutex, isSessionLocalOnly } = input
  return async function distillSessionCards(sessionId: string): Promise<SessionDistillRow | undefined> {
    if (readVoidiaEnv(process.env, 'VOIDIA_DISTILL_ON_EXIT') === '0' || memory === undefined) return undefined
    // M3 复检：local-only 会话的退出蒸馏不得发往非回环巩固端点。
    if (isSessionLocalOnly?.(sessionId) === true
      && !isLocalLoopbackBaseUrl(resolveConsolidateOpenAiTarget(process.env).baseUrl)) {
      return undefined
    }
    const timeoutMs = Number(readVoidiaEnv(process.env, 'VOIDIA_DISTILL_TIMEOUT_MS') ?? '30000')
    const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30_000
    let gpuRelease: (() => void) | undefined
    if (gpuMutex.enabled) {
      const waitCtrl = new AbortController()
      const waitTimer = setTimeout(() => waitCtrl.abort(new Error('distillSessionCards: gpu wait timeout')), effectiveTimeoutMs)
      try {
        gpuRelease = await gpuMutex.acquireBackground('session-distill', waitCtrl.signal)
      } finally {
        clearTimeout(waitTimer)
      }
    }
    try {
      const target = resolveConsolidateOpenAiTarget(process.env)
      const local = isLocalLoopbackBaseUrl(target.baseUrl)
      const generator = new OpenAIGenerator({
        baseUrl: target.baseUrl,
        model: target.model ?? 'qwen4-35b-a3b-ud-q4_k_xl',
        timeoutMs: effectiveTimeoutMs,
        maxTokens: 640,
        disableThinking: local,
        ...(local || input.apiKey === undefined ? {} : { apiKey: input.apiKey }),
      })
      return await distillSessionOnEnd(memory, sessionId, { generator })
    } finally {
      gpuRelease?.()
    }
  }
}
