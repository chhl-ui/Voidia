/**
 * 共享夹具：Owner v2 生产接线测试的脚本化 LLM、主会话开启与轮询等待辅助。
 */
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import type { startRuntime } from '../../src/runtime/start.ts'
export const WIN = process.platform === 'win32'
export const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url))

export interface ScriptedTurnStep {
  text?: string
  toolCalls?: Array<{ id?: string; name: string; arguments: Record<string, unknown> }>
  holdUntilAbort?: boolean
  onStarted?: () => void
}

export function installNativeScriptedLlm(app: Awaited<ReturnType<typeof startRuntime>>, steps: ScriptedTurnStep[]) {
  const llm = (app.ctx as { get(name: string): unknown }).get('llm') as {
    setTestResponder?(fn: (req: unknown) => AsyncIterable<unknown>): void
  }
  assert.equal(typeof llm?.setTestResponder, 'function')
  let idx = 0
  llm.setTestResponder!(function (req: unknown) {
    const step = steps[idx++] ?? { text: 'done' }
    const signal = (req as { signal?: AbortSignal })?.signal
    return (async function* () {
      step.onStarted?.()
      if (step.holdUntilAbort) {
        await new Promise<void>((resolve) => {
          if (signal?.aborted) return resolve()
          signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        yield { type: 'finish', reason: 'aborted', usage: { inputTokens: 1, outputTokens: 0 } }
        return
      }
      if (step.text) {
        yield { type: 'text-delta', text: step.text }
      }
      if (step.toolCalls && step.toolCalls.length > 0) {
        for (let i = 0; i < step.toolCalls.length; i++) {
          const tc = step.toolCalls[i]!
          yield {
            type: 'tool-call',
            callId: tc.id ?? `call-${idx}-${i}`,
            name: tc.name,
            arguments: tc.arguments,
          }
        }
        yield { type: 'finish', reason: 'tool_calls', usage: { inputTokens: 20, outputTokens: 10 } }
        return
      }
      yield { type: 'finish', reason: 'stop', usage: { inputTokens: 15, outputTokens: 8 } }
    })()
  })
}

export async function openNativePrimarySession(
  app: Awaited<ReturnType<typeof startRuntime>>,
  sessionId: string,
  workspace: string,
) {
  app.authority.registerPrimarySession(sessionId)
  const agents = (app.ctx as { get(name: string): unknown }).get('agents') as {
    create(opts: {
      sessionId: string
      meta: { cwd: string }
      agentOptions: { provider: string; model: string }
    }): Promise<{ agent: unknown; dispose(): Promise<void> }>
  }
  return agents.create({
    sessionId,
    meta: { cwd: workspace },
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
  })
}

export async function waitFor<T>(fn: () => T | undefined, timeoutMs = 10_000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = fn()
    if (val !== undefined) return val
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`timeout waiting for ${label}`)
}
