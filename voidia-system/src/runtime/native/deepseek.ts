/** Isolated DeepSeek official API transport for Step 3 G11 second-provider verification.
 * Fixed HTTPS endpoint, memory-only Bearer credential, fail-closed egress check, no redirects/retries/fallback.
 */
import type { Driver, Frame } from '../../engine/contracts.ts'
import { createEgressFirewall } from '../guards/egress-firewall.ts'
import { loadApiKey, type SecretDeps } from '../guards/secret-store.ts'
import { isPlaceholderApiKey } from '../providers/placeholder-key.ts'
import {
  encodeOpenAiPlan,
  streamOpenAiChat,
  type ChatMessage,
  type RejectionStage,
} from './openai-sse.ts'

const deepseekEndpoint = 'https://api.deepseek.com/chat/completions'
export const deepseekModelsEndpoint = 'https://api.deepseek.com/models'
/** Official catalog ID from GET https://api.deepseek.com/models (DeepSeek-V4.1-Flash). */
export const deepseekModel = 'deepseek-flash'
const deepseekSettings = {
  model: deepseekModel,
  stream: true,
  stream_options: { include_usage: true },
  temperature: 0,
  max_tokens: 1024,
  thinking: { type: 'disabled' },
} as const

class DeepSeekTruncation extends Error {}
class DeepSeekToolRejection extends Error {
  readonly stage: RejectionStage
  constructor(stage: RejectionStage = 'rejected-tool') {
    super('rejected tool response')
    this.stage = stage
  }
}

/** Load DeepSeek API key strictly from Windows Credential Manager or process env (cleared immediately).
 * Never reads plaintext disk files. Throws without echoing any credential content.
 */
export function loadDeepSeekTrialKey(deps?: SecretDeps): { key: string; source: 'credential' | 'env' } {
  const safeDeps: SecretDeps | undefined = deps
    ? { ...deps, readFile: () => undefined }
    : undefined
  const loaded = loadApiKey({
    target: 'Voidia/DeepSeek',
    envName: 'DEEPSEEK_API_KEY',
    keyFile: '',
    deps: safeDeps,
  })
  if (!loaded.key || loaded.source === 'file' || loaded.source === 'none' || isPlaceholderApiKey(loaded.key)) {
    throw Error('missing usable DeepSeek API key in credential manager or environment')
  }
  return { key: loaded.key, source: loaded.source }
}

function assertValidApiKey(apiKey: string): string {
  if (typeof apiKey !== 'string' || isPlaceholderApiKey(apiKey)) {
    throw Error('missing usable DeepSeek API key')
  }
  return apiKey.trim()
}

export async function* deepseekChat(
  messages: ChatMessage[],
  mode: 'read-only' | 'reply' | 'publish',
  signal: AbortSignal,
  apiKey: string,
  send: typeof fetch = fetch,
): AsyncGenerator<Frame> {
  const key = assertValidApiKey(apiKey)
  const firewall = createEgressFirewall({
    extraSecrets: [{ label: 'DeepSeek Trial Key', value: key }],
  })
  const decision = firewall.inspect({ target: 'llm-egress', payload: messages })
  if (decision.action !== 'allow') {
    throw Error('DeepSeek egress firewall blocked request: ' + decision.findings.map(f => f.ruleId).join(','))
  }
  yield* streamOpenAiChat(
    messages,
    mode,
    signal,
    {
      label: 'DeepSeek',
      endpoint: deepseekEndpoint,
      model: deepseekModel,
      settings: deepseekSettings,
      headers: { Authorization: 'Bearer ' + key },
      windowBytes: 32768,
      allowCalculator: false,
      makeTruncationError: msg => new DeepSeekTruncation(msg),
      makeRejectionError: stage => new DeepSeekToolRejection(stage),
    },
    send,
  )
}

export function deepseekDriver(apiKey: string, send?: typeof fetch): Driver {
  const key = assertValidApiKey(apiKey)
  return {
    stream(plan, signal) {
      const { messages, mode } = encodeOpenAiPlan(plan, {
        label: 'DeepSeek',
        model: deepseekModel,
        allowCalculator: false,
      })
      if (mode === 'calculate') throw Error('unsupported DeepSeek mode')
      return deepseekChat(messages, mode, signal, key, send)
    },
  }
}
