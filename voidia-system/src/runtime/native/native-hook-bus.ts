/**
 * native-host.ts 的轻量 hook / event 总线：注册、注销、顺序触发与 middleware 组合。
 */
type HookHandler = (...args: unknown[]) => unknown

export interface NativeHookBus {
  onHook(name: string, fn: HookHandler, opts?: { global?: boolean; prepend?: boolean }): () => void
  onEvent(name: string, fn: HookHandler): () => void
  emitHook(name: string, ...args: unknown[]): void
  emitEvent(name: string, ...args: unknown[]): void
  runMiddlewareArgs<T>(name: string, args: unknown[], terminal: () => Promise<T> | T): Promise<T>
  runMiddleware<T>(name: string, payload: unknown, terminal: () => Promise<T> | T): Promise<T>
  runSyncMiddleware<T>(name: string, payload: unknown, terminal: () => T): T
  hookCount(name: string): number
  clear(): void
}

export function createNativeHookBus(): NativeHookBus {
  const hookMap = new Map<string, HookHandler[]>()
  const eventMap = new Map<string, HookHandler[]>()

  function onHook(name: string, fn: HookHandler, opts?: { global?: boolean; prepend?: boolean }): () => void {
    let list = hookMap.get(name)
    if (!list) {
      list = []
      hookMap.set(name, list)
    }
    if (opts?.prepend) list.unshift(fn)
    else list.push(fn)
    return () => {
      const cur = hookMap.get(name)
      if (!cur) return
      const idx = cur.indexOf(fn)
      if (idx >= 0) cur.splice(idx, 1)
    }
  }

  function onEvent(name: string, fn: HookHandler): () => void {
    let list = eventMap.get(name)
    if (!list) {
      list = []
      eventMap.set(name, list)
    }
    list.push(fn)
    return () => {
      const cur = eventMap.get(name)
      if (!cur) return
      const idx = cur.indexOf(fn)
      if (idx >= 0) cur.splice(idx, 1)
    }
  }

  function emitHook(name: string, ...args: unknown[]): void {
    const list = hookMap.get(name)
    if (!list) return
    for (const fn of [...list]) {
      try { fn(...args) } catch { /* isolate observer */ }
    }
  }

  function emitEvent(name: string, ...args: unknown[]): void {
    const list = eventMap.get(name)
    if (!list) return
    for (const fn of [...list]) {
      try { fn(...args) } catch { /* isolate observer */ }
    }
  }

  async function runMiddlewareArgs<T>(name: string, args: unknown[], terminal: () => Promise<T> | T): Promise<T> {
    const handlers = [...(hookMap.get(name) ?? [])]
    let i = 0
    const next = async (): Promise<unknown> => {
      const h = handlers[i++]
      if (!h) return await terminal()
      return await h(...args, next)
    }
    return (await next()) as T
  }

  async function runMiddleware<T>(name: string, payload: unknown, terminal: () => Promise<T> | T): Promise<T> {
    return runMiddlewareArgs(name, [payload], terminal)
  }

  function runSyncMiddleware<T>(name: string, payload: unknown, terminal: () => T): T {
    const handlers = [...(hookMap.get(name) ?? [])]
    let i = 0
    const next = (): unknown => {
      const h = handlers[i++]
      if (!h) return terminal()
      return h(payload, next)
    }
    return next() as T
  }

  return {
    onHook, onEvent, emitHook, emitEvent,
    runMiddlewareArgs, runMiddleware, runSyncMiddleware,
    hookCount: (name) => hookMap.get(name)?.length ?? 0,
    clear: () => { hookMap.clear(); eventMap.clear() },
  }
}
