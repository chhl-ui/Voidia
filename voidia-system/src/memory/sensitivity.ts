/**
 * 记忆隐私分级（M1-5 / M3 加固）。
 *
 * `local-only` 是单调污点：一旦来源里出现 local-only，任何派生投影都必须是
 * local-only，不能因为后来合并了 standard 来源而降级。
 */
import type { MemorySensitivity } from './types.ts'

export function coerceMemorySensitivity(value: unknown): MemorySensitivity {
  return value === 'local-only' ? 'local-only' : 'standard'
}

/** 多个来源/投影合并时取更严格的分级；空集合按 standard。 */
export function maxMemorySensitivity(values: readonly unknown[]): MemorySensitivity {
  return values.some((v) => v === 'local-only') ? 'local-only' : 'standard'
}
