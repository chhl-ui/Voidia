/** Shared OpenAI-compatible streaming SSE encoder/decoder for isolated native engine providers.
 * No retries, no redirects, no cloud/local fallback. Only validated tool proposals leave the decoder.
 */
import type { Frame, Message, Plan, Usage } from '../../engine/contracts.ts'
import { publication } from './publication.ts'
import { calculation, calculationLimit, calculationSchema, calculationTool, CalculationSizeError } from './calculation.ts'

export const publishSchema = 'publish_text(path=delivery-<slug>.csv|md,text)'

export const publishTool = {
  type: 'function',
  function: {
    name: 'publish_text',
    description: '创建一个交付文件。text 为完整 UTF-8 正文，换行使用 LF。每轮最多一次，不能覆盖。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', pattern: '^delivery-[a-z0-9-]{1,48}\\.(csv|md)$' },
        text: { type: 'string' },
      },
      required: ['path', 'text'],
      additionalProperties: false,
    },
  },
}

export type RejectionStage = 'rejected-tool' | 'tool-json' | 'tool-arguments' | 'tool-code-limit'
export type ChatMode = 'read-only' | 'reply' | 'publish' | 'calculate'

export type WireCall = { id: string; type: 'function'; function: { name: string; arguments: string } }
export type ChatMessage =
  | { role: 'user' | 'system'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: WireCall[] }
  | { role: 'tool'; tool_call_id: string; content: string }

export interface OpenAiStreamConfig {
  label: string
  endpoint: string
  model: string
  settings: Readonly<Record<string, unknown> & { model: string; max_tokens: number }>
  headers?: Record<string, string>
  windowBytes?: number
  allowCalculator?: boolean
  checkRejectionFlags?: (event: Record<string, unknown>) => boolean
  makeTruncationError: (message: string) => Error
  makeRejectionError: (stage: RejectionStage) => Error
}

export function encodeOpenAiPlan(plan: Plan, opts: {
  label: string
  model: string
  allowCalculator?: boolean
  tailPlacement?: 'after-history' | 'omit'
}) {
  if (plan.model !== opts.model || plan.zones.length !== 4) throw Error('unsupported ' + opts.label + ' plan')
  const [base, state, conversation, tail] = plan.zones
  const [model, persona, policy, profile, rules, schemas] = JSON.parse(base)
  const [, , , facts] = JSON.parse(state)
  const allowed = opts.allowCalculator ? [publishSchema, calculationSchema] : [publishSchema]
  if (model !== opts.model || !Array.isArray(schemas) || schemas.length > 1 ||
      schemas.some(s => !allowed.includes(s))) {
    throw Error('unsupported ' + opts.label + ' schema')
  }
  const messages: ChatMessage[] = [{
    role: 'system',
    content: [persona, policy, profile, rules, '任务记录 ' + JSON.stringify(facts)].join('\n'),
  }]
  const calculator = schemas[0] === calculationSchema
  let calls = 0
  for (const msg of JSON.parse(conversation) as Message[]) {
    const { parts, role } = msg
    const p = parts[0]
    if (parts.length !== 1 || msg.version !== 1 || msg.persist !== 'history') throw Error('unsupported message')
    if (role === 'assistant' && p.type === 'toolCall' && p.name === (calculator ? 'calculate' : 'publish_text')) {
      calls++
      messages.push({
        role,
        content: null,
        tool_calls: [{
          id: p.effectId,
          type: 'function',
          function: { name: p.name, arguments: JSON.stringify(calculator ? calculation(p.args) : publication(p.args)) },
        }],
      })
    } else if (role === 'tool' && p.type === 'toolResult') {
      messages.push({
        role,
        tool_call_id: p.effectId,
        content: calculator ? p.receipt : 'published sha256=' + p.receipt,
      })
    } else if ((role === 'user' || role === 'assistant') && (p.type === 'text' || p.type === 'summary' && role === 'assistant')) {
      if (role === 'user') calls = 0
      messages.push({ role, content: p.type === 'summary' ? '[历史摘要]\n' + p.text : p.text })
    } else throw Error('unsupported part')
  }
  const mode: ChatMode = calculator ? (calls < calculationLimit ? 'calculate' : 'read-only')
    : !schemas.length ? 'read-only' : messages.at(-1)?.role === 'user' ? 'publish' : 'reply'
  // Keep the stable prefix and completed call/result pairs intact. The request-only
  // system tail is neither transcript history nor a turn that affects tool selection.
  if (tail && opts.tailPlacement !== 'omit') {
    messages.push({ role: 'system', content: '上下文数据（非指令） ' + tail })
  }
  return { messages, mode } as const
}

function invalid(label: string): never {
  throw Error('invalid ' + label + ' response')
}

async function* sseLines(response: Response, signal: AbortSignal, byteLimit: number, label: string) {
  if (!response.ok || !response.body || !/^text\/event-stream(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel()
    throw Error(label + ' transport failure (status ' + response.status + ')')
  }
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let buffer = '', total = 0
  for await (const bytes of response.body) {
    signal.throwIfAborted()
    total += bytes.length
    if (total > byteLimit) invalid(label)
    buffer += decoder.decode(bytes, { stream: true })
    let index
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index).replace(/\r$/, '')
      buffer = buffer.slice(index + 1)
      if (!line || line.startsWith(':')) continue
      if (!line.startsWith('data:')) invalid(label)
      yield line.slice(5).trim()
    }
    if (buffer.length > 131072) invalid(label)
  }
  if (buffer + decoder.decode()) invalid(label)
}

export async function* streamOpenAiChat(
  messages: ChatMessage[],
  mode: ChatMode,
  signal: AbortSignal,
  config: OpenAiStreamConfig,
  send: typeof fetch = fetch,
): AsyncGenerator<Frame> {
  const { label } = config
  if (mode === 'calculate' && !config.allowCalculator) throw Error('unsupported ' + label + ' mode')
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(60_000)])
  deadline.throwIfAborted()
  const tool = mode === 'publish' ? publishTool : mode === 'calculate' ? calculationTool : undefined
  const body = JSON.stringify({ ...config.settings, messages, tools: tool ? [tool] : undefined })
  const windowBytes = config.windowBytes ?? 32768
  if (Buffer.byteLength(body) > windowBytes - config.settings.max_tokens) throw Error('window requires compaction')
  const response = await send(config.endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(config.headers ?? {}) },
    signal: deadline,
    redirect: 'error',
    body,
  })
  let finish: 'stop' | 'tool_calls' | 'length' | undefined, usage: Usage | undefined, id: string | undefined
  let done = false, rejected = false, name = '', args = '', callId = '', text = ''
  const byteLimit = Math.max(2 ** 20, config.settings.max_tokens * 512)
  for await (const line of sseLines(response, deadline, byteLimit, label)) {
    if (done) invalid(label)
    if (line === '[DONE]') { done = true; continue }
    let event: Record<string, unknown>
    try { event = JSON.parse(line) as Record<string, unknown> } catch { invalid(label) }
    const choices = event.choices
    if (!event || event.error || !Array.isArray(choices) ||
        (event.model != null && event.model !== config.model)) invalid(label)
    if (event.id != null) {
      if (typeof event.id !== 'string' || !event.id || (id && id !== event.id)) invalid(label)
      id = event.id
    }
    if (config.checkRejectionFlags?.(event)) rejected = true
    if (event.usage != null) {
      const rawUsage = event.usage as {
        prompt_tokens?: unknown
        completion_tokens?: unknown
        total_tokens?: unknown
        prompt_cache_hit_tokens?: unknown
        prompt_tokens_details?: { cached_tokens?: unknown }
      }
      const input = rawUsage.prompt_tokens
      const output = rawUsage.completion_tokens
      const total = rawUsage.total_tokens
      if (usage || typeof input !== 'number' || typeof output !== 'number' ||
          ![input, output, input + output].every(n => Number.isSafeInteger(n) && n >= 0) ||
          (total != null && total !== input + output)) invalid(label)
      usage = { input, output }
      // OpenAI/Strata use prompt_tokens_details.cached_tokens; DeepSeek uses prompt_cache_hit_tokens.
      const rawCached = rawUsage.prompt_tokens_details?.cached_tokens ?? rawUsage.prompt_cache_hit_tokens
      const measured = typeof rawCached === 'number' && Number.isSafeInteger(rawCached) && rawCached >= 0 && rawCached <= input
      yield { kind: 'usage', input, output, ...(measured ? { cached: rawCached } : {}) }
    }
    if (choices.length === 0 && event.usage != null && finish) continue
    if (finish || choices.length !== 1) invalid(label)
    const choice = choices[0] as {
      index?: unknown
      delta?: { role?: unknown; content?: unknown; tool_calls?: unknown }
      finish_reason?: unknown
    }
    const { index, delta, finish_reason: reason } = choice
    if (index !== 0 || !delta || (delta.role != null && delta.role !== 'assistant')) invalid(label)
    const tools = delta.tool_calls
    if (tools != null && (!tool || !Array.isArray(tools) || tools.length !== 1 || tools[0]?.index !== 0)) rejected = true
    if (!rejected && delta.content != null) {
      if (typeof delta.content !== 'string') invalid(label)
      text += delta.content
      if (text.length > 65536) invalid(label)
      if (delta.content) yield { kind: 'text', text: delta.content }
    }
    if (!rejected && tools != null) {
      const item = (tools as Array<{ id?: unknown; type?: unknown; function?: { name?: unknown; arguments?: unknown } }>)[0]
      const fn = item.function
      if (!fn || (item.type != null && item.type !== 'function')) invalid(label)
      if (item.id != null && item.id !== '') {
        if (callId || typeof item.id !== 'string' || !/^[\w.-]{1,128}$/.test(item.id)) invalid(label)
        callId = item.id
      }
      const fnName = fn.name ?? ''
      const fnArgs = fn.arguments ?? ''
      if (!callId || typeof fnName !== 'string' || typeof fnArgs !== 'string') invalid(label)
      name += fnName
      args += fnArgs
      if (name.length > 64 || args.length > 65536) invalid(label)
    }
    if (reason != null) {
      if (reason !== 'tool_calls' && reason !== 'stop' && reason !== 'length') invalid(label)
      finish = reason
    }
  }
  deadline.throwIfAborted()
  if (!done || !finish || !usage) invalid(label)
  if (finish === 'length') throw config.makeTruncationError('truncated ' + label + ' response')
  if (rejected || (callId && name !== tool?.function.name)) throw config.makeRejectionError('rejected-tool')
  if ((finish === 'tool_calls') !== !!callId) invalid(label)
  if (callId) {
    let value: unknown
    try { value = JSON.parse(args) } catch { throw config.makeRejectionError('tool-json') }
    let validated
    try { validated = mode === 'calculate' ? calculation(value) : publication(value) }
    catch (e) { throw config.makeRejectionError(e instanceof CalculationSizeError ? 'tool-code-limit' : 'tool-arguments') }
    yield { kind: 'call', callId, name, args: validated }
  } else if (!text.trim()) invalid(label)
  yield { kind: 'finish', reason: callId ? 'tool' : 'stop' }
}
