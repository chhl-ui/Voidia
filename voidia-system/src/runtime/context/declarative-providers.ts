/**
 * 声明式上下文 Provider 注册表（M2-1）：
 *
 * 为 Native 生产引擎彻底取代 16 层 `agent/pre-step` waterfall 嵌套：
 * - 每个上下文提供方以独立、只读的 `NativeContextProvider` 声明注册（带 `id`、`channel`、`after` 拓扑依赖与单条超时）；
 * - 没有任何提供方持有下游 `next()` 或共享可变 `messages[]` 数组；
 * - 由 `src/engine/compiler.ts` 的 `collect()` 统一按拓扑序执行收集、超时隔离与清理；
 * - 对既有 `attach*` 模块提供零重复隔离适配器 `registerPreStepAdapter`，使其在单步独立快照上产出候选消息，
 *   不向 `host.hooks` 注册任何 `agent/pre-step` 钩子，同时透传 `session/event` / `session/disposed` 生命周期事件。
 */
import type { ContextManifestEntry } from '../../memory/types.ts'
import type { RuntimeHostSeam } from '../boot/host-seam.ts'

export type ContextChannel = 'persistent' | 'ephemeral' | 'signal'

export interface NativeProviderStepContext {
  agent: unknown
  session: { id: string; cwd: string; header?: { cwd: string } }
  user: unknown
  history: readonly unknown[]
  turn: number
  step: number
  branch?: string
  anchorSeq?: number
  tipUserSeq?: number
}

export interface NativeContextProvider {
  readonly id: string
  readonly channel: ContextChannel
  readonly after?: readonly string[]
  readonly timeoutMs?: number
  read(ctx: NativeProviderStepContext, signal: AbortSignal): Promise<readonly unknown[]> | readonly unknown[]
  lastDroppedEntries?(ctx: NativeProviderStepContext): readonly ContextManifestEntry[]
  dispose?(): void
}

type PreStepHandler = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>

export interface PreStepAdapterOptions<T> {
  id: string
  channel: ContextChannel
  after?: readonly string[]
  timeoutMs?: number
  /** 非 `agent/pre-step` 的生命周期钩子（如 `session/event`、`session/disposed`）转发目标。 */
  lifecycleHooks?: RuntimeHostSeam['hooks']
  attach: (hookCtx: {
    on(name: string, fn: (...args: unknown[]) => unknown, opts?: { global?: boolean; prepend?: boolean }): () => void
  }) => T
}

export class NativeProviderRegistry {
  readonly #providers = new Map<string, NativeContextProvider>()

  register(provider: NativeContextProvider): () => void {
    if (this.#providers.has(provider.id)) {
      throw new Error(`duplicate declarative context provider: ${provider.id}`)
    }
    this.#providers.set(provider.id, provider)
    return () => {
      if (this.#providers.get(provider.id) === provider) {
        this.#providers.delete(provider.id)
      }
    }
  }

  /**
   * 零重复适配器：把既有只向 `decision.messages` 追加消息的 `attach*` 模块
   * 包装为独立的声明式 `NativeContextProvider`，不向 `host.hooks` 注册任何 `agent/pre-step` 钩子。
   */
  registerPreStepAdapter<T>(options: PreStepAdapterOptions<T>): { handle: T; unregister: () => void } {
    const handlers: PreStepHandler[] = []
    const lifecycleOffs: Array<() => void> = []

    const sandboxHookCtx = {
      on(name: string, fn: (...args: unknown[]) => unknown, opts?: { global?: boolean; prepend?: boolean }): () => void {
        if (name === 'agent/pre-step') {
          const h = fn as PreStepHandler
          if (opts?.prepend) handlers.unshift(h)
          else handlers.push(h)
          return () => {
            const idx = handlers.indexOf(h)
            if (idx >= 0) handlers.splice(idx, 1)
          }
        }
        if (options.lifecycleHooks !== undefined) {
          const off = options.lifecycleHooks.on(name, fn, opts)
          lifecycleOffs.push(off)
          return off
        }
        return () => {}
      },
    }

    const handle = options.attach(sandboxHookCtx)
    const provider: NativeContextProvider = {
      id: options.id,
      channel: options.channel,
      ...(options.after === undefined ? {} : { after: options.after }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      async read(stepCtx) {
        if (handlers.length === 0) return []
        const payload = {
          agent: stepCtx.agent,
          session: stepCtx.session,
          messages: [stepCtx.user],
          history: stepCtx.history,
          turn: stepCtx.turn,
          step: stepCtx.step,
        }
        let idx = 0
        const run = async (): Promise<unknown> => {
          const fn = handlers[idx++]
          if (!fn) return { kind: 'enter', messages: [stepCtx.user] }
          return await fn(payload, run)
        }
        const decision = (await run()) as { kind?: string; messages?: unknown[] } | undefined
        if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return []
        return decision.messages.filter((m) => m !== stepCtx.user)
      },
    }

    const unregisterProvider = this.register(provider)
    const unregister = () => {
      unregisterProvider()
      for (const off of lifecycleOffs.splice(0)) {
        try { off() } catch { /* ignore */ }
      }
    }
    return { handle, unregister }
  }

  list(): readonly NativeContextProvider[] {
    return [...this.#providers.values()]
  }

  has(id: string): boolean {
    return this.#providers.has(id)
  }

  clear(): void {
    this.#providers.clear()
  }
}
