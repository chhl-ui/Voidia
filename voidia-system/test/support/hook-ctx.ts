/** Shared pre-step hook fixture for injection tests. */
export type Handler = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>

export function fakeHookCtx(): { ctx: { on(name: string, fn: Handler): () => void }; fire: Handler } {
  let handler: Handler | undefined
  return {
    ctx: {
      on(name: string, fn: Handler): () => void {
        if (name === 'agent/pre-step') handler = fn
        return () => { handler = undefined }
      },
    },
    fire: (payload, next) => {
      if (handler === undefined) throw new Error('未注册 agent/pre-step')
      return handler(payload, next)
    },
  }
}

export type HookDecision = { kind: 'reject' } | { kind: 'enter'; messages: unknown[] }

/**
 * 多 handler 的 waterfall 测试外壳：先注册者在外层，`next()` 逐层推进；
 * 无 handler 时返回 enter + 本轮已认领的 messages（与生产内置 next 语义一致）。
 */
export function makeHookCtx(): {
  ctx: { on(name: string, fn: Handler): () => void }
  dispatch(payload: unknown): Promise<HookDecision>
} {
  const handlers: Handler[] = []
  return {
    ctx: {
      on(_name: string, fn: Handler): () => void {
        handlers.push(fn)
        return () => { const i = handlers.indexOf(fn); if (i >= 0) handlers.splice(i, 1) }
      },
    },
    async dispatch(payload: unknown): Promise<HookDecision> {
      let i = 0
      const next = (): Promise<unknown> => {
        const h = handlers[i++]
        if (h === undefined) {
          const claimed = (payload as { messages?: unknown[] }).messages ?? []
          return Promise.resolve({ kind: 'enter', messages: [...claimed] })
        }
        return h(payload, next)
      }
      return await next() as HookDecision
    },
  }
}
