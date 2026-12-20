/** Generic in-memory tool registry for tool-adapter tests. */
export function fakeRegistry<T extends { name: string }>(): {
  registry: { register(d: unknown): () => void }
  get(name: string): T
} {
  const defs = new Map<string, T>()
  return {
    registry: {
      register(d: unknown): () => void {
        const def = d as T
        defs.set(def.name, def)
        return () => { defs.delete(def.name) }
      },
    },
    get(name: string): T {
      const d = defs.get(name)
      if (d === undefined) throw new Error(`未注册的工具: ${name}（已注册 ${[...defs.keys()].join(',')}）`)
      return d
    },
  }
}
