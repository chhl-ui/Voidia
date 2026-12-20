/** 测试用脚本化模型替身：按脚本依次应答（零 Cordis/DSH，直连 Native `llm.setTestResponder`）。 */
import type { RuntimeContext } from '../../src/runtime/boot/host-seam.ts'
import type { NativeLlmRequest, NativeStreamChunk } from '../../src/runtime/native/actor-session.ts'

export type ScriptedStep =
  | { text: string }
  /** 碎片化文本：每片各发一条 text-delta，用于验证增量输出被调用多次。 */
  | { textChunks: string[] }
  /** 静默文本：仅由测试用于校验日志回读或整段输出。 */
  | { blockOnlyText: string }
  | { toolCalls: { name: string; arguments: Record<string, unknown> }[]; text?: string }

export function scriptedLlmPlugin(
  script: ScriptedStep[],
  callPrefix = 'call',
  onRequest?: (req: NativeLlmRequest) => void,
) {
  let cursor = 0
  const responder = (req: NativeLlmRequest): AsyncIterable<NativeStreamChunk> => {
    onRequest?.(req)
    return (async function* () {
      const step = script[cursor]
      if (!step) throw new Error(`scripted-llm: script exhausted (call #${cursor + 1})`)
      cursor += 1
      const pieces = 'textChunks' in step
        ? step.textChunks
        : 'blockOnlyText' in step
          ? [step.blockOnlyText]
          : ('text' in step && typeof step.text === 'string' && step.text !== '' ? [step.text] : [])
      for (const piece of pieces) {
        yield { type: 'text-delta', text: piece }
      }
      const calls = 'toolCalls' in step ? step.toolCalls : []
      for (let idx = 0; idx < calls.length; idx += 1) {
        const tc = calls[idx]!
        yield {
          type: 'tool-call',
          callId: `${callPrefix}-${cursor}-${idx}`,
          name: tc.name,
          arguments: tc.arguments,
        }
      }
      yield {
        type: 'finish',
        reason: calls.length > 0 ? 'tool-calls' : 'stop',
        usage: { inputTokens: 10, outputTokens: 5 },
      }
    })()
  }
  return {
    name: 'voidia-scripted-llm',
    apply(ctx: RuntimeContext) {
      const llm = ctx.get('llm') as { setTestResponder(fn: typeof responder): void }
      llm.setTestResponder(responder)
    },
  }
}
