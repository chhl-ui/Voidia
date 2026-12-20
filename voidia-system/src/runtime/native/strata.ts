/** Isolated Strata chat transport. Fixed loopback, no credentials, redirects, retries or cloud fallback.
 * Only complete proposals leave the decoder. Admission and execution remain in the dispatcher.
 */
import type { Driver, Frame } from '../../engine/contracts.ts'
import { resolveProfile } from '../providers/model-profile.ts'
import {
  encodeOpenAiPlan,
  publishSchema,
  publishTool,
  streamOpenAiChat,
  type ChatMessage,
  type ChatMode,
  type RejectionStage,
} from './openai-sse.ts'

export { publishSchema, publishTool, type ChatMessage }

export const strataModel = resolveProfile('strata').model
const strataSettings = {
  model: strataModel,
  stream: true,
  stream_options: { include_usage: true },
  temperature: 0,
  max_tokens: 1024,
  chat_template_kwargs: { enable_thinking: false },
} as const
export const strataReadOnly = { ...strataSettings, max_tokens: 4096 } as const

class StrataTruncation extends Error {}
class StrataToolRejection extends Error {
  readonly stage: RejectionStage
  constructor(stage: RejectionStage = 'rejected-tool') {
    super('rejected tool response')
    this.stage = stage
  }
}

export async function* strataChat(
  messages: ChatMessage[],
  mode: ChatMode,
  signal: AbortSignal,
  send: typeof fetch = fetch,
): AsyncGenerator<Frame> {
  const settings = mode === 'read-only' || mode === 'calculate' ? strataReadOnly : strataSettings
  yield* streamOpenAiChat(
    messages,
    mode,
    signal,
    {
      label: 'Strata',
      endpoint: 'http://127.0.0.1:8080/v1/chat/completions',
      model: strataModel,
      settings,
      windowBytes: 32768,
      allowCalculator: true,
      checkRejectionFlags: event => Boolean(event.strata_rejected_tool_calls || event.strata_unread_tool_markup),
      makeTruncationError: msg => new StrataTruncation(msg),
      makeRejectionError: stage => new StrataToolRejection(stage),
    },
    send,
  )
}

export function strataDriver(send?: typeof fetch): Driver {
  return {
    stream(plan, signal) {
      const { messages, mode } = encodeOpenAiPlan(plan, {
        label: 'Strata',
        model: strataModel,
        allowCalculator: true,
      })
      return strataChat(messages, mode, signal, send)
    },
  }
}
