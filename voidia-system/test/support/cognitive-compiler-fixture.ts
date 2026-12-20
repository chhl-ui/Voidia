/**
 * 共享夹具：认知编译器回归测试的临时 MemoryStore 登记与统一清理。
 */
import { join } from 'node:path'
import { MemoryStore } from '../../src/memory/index.ts'
import { makeTmp } from './tmp.ts'

export const tmps: ReturnType<typeof makeTmp>[] = []
const stores: MemoryStore[] = []

export function cleanupTempStores(): void {
  for (const s of stores) {
    try { s.close() } catch { /* ignore closed */ }
  }
  for (const t of tmps) t.cleanup()
}

export function openTempStore(prefix: string): { store: MemoryStore; dbPath: string; dir: string } {
  const t = makeTmp(prefix)
  tmps.push(t)
  const dbPath = join(t.dir, 'memory.sqlite')
  const store = MemoryStore.open(dbPath)
  stores.push(store)
  return { store, dbPath, dir: t.dir }
}

export const OWNER = { kind: 'owner' } as const
