/**
 * Zero-DSH user message builder & agent-loop request marker.
 * Produces byte-compatible immutable user messages for both Native and DSH runtimes
 * without statically importing `@deepseek-ai/dsh-llm`.
 */
import { randomUUID } from 'node:crypto'

export interface UserMessageInput {
  content: unknown
  source?: unknown
  [key: string]: unknown
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  Object.freeze(value)
  for (const prop of Object.values(value as Record<string, unknown>)) {
    if (prop !== null && typeof prop === 'object' && !Object.isFrozen(prop)) {
      deepFreeze(prop)
    }
  }
  return value
}

/** Create an identified, immutable user message compatible with both Native and DSH sessions. */
export function createUserMessage<T extends UserMessageInput>(input: T): T & { role: 'user'; id: string } {
  return deepFreeze(structuredClone({
    ...input,
    role: 'user' as const,
    id: randomUUID(),
  }))
}

const NATIVE_AGENT_LOOP_REQUESTS = new WeakSet<object>()
const externalCheckers = new Set<(req: unknown) => boolean>()

export function markAgentLoopRequest<T extends object>(request: T): T {
  NATIVE_AGENT_LOOP_REQUESTS.add(request)
  return request
}

export function registerExternalAgentLoopChecker(fn: (req: unknown) => boolean): () => void {
  externalCheckers.add(fn)
  return () => { externalCheckers.delete(fn) }
}

export function isAgentLoopRequest(request: unknown): boolean {
  if (request === null || typeof request !== 'object') return false
  if (NATIVE_AGENT_LOOP_REQUESTS.has(request)) return true
  for (const check of externalCheckers) {
    try {
      if (check(request)) return true
    } catch { /* ignore */ }
  }
  return false
}
