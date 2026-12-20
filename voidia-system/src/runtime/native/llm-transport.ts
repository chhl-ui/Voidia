/**
 * Zero-DSH OpenAI-compatible SSE streaming transport for VOIDIA Native Engine v2.
 *
 * Resilience & self-healing invariants (M1-2):
 * - Bounded exponential backoff with Retry-After only before model output.
 *   Buffered tool fragments and reported usage also preclude a silent retry.
 * - Configurable per-chunk stream idle timeout (`idleTimeoutMs`) to break half-open TCP stalls.
 * - Malformed tool-call JSON arguments are surfaced as structured `malformedArgsError` metadata
 *   on the `tool-call` chunk instead of crashing the turn, allowing same-turn model self-correction
 *   without ever executing the underlying tool.
 * - `finish_reason === 'length'` preserves emitted text and usage, and tags truncated tool-call
 *   arguments explicitly so the caller can record or self-heal without opaque `engine failure`.
 */
import { formatUnknownError } from '../../core/error-text.ts'
import type { NativeLlmRequest, NativeMessage, NativeStreamChunk } from './actor-session.ts'
import { isLocalLoopbackBaseUrl } from '../providers/anthropic-sse-compat.ts'
import {
  parseImageAttachmentRefs,
  stripOrReplaceImageRefs,
  type LoadedImageAttachment,
  type SavedImageAttachment,
} from '../context/prompt-attachments.ts'

/** True only for the official DeepSeek HTTPS endpoint (base or path variants). */
export function isDeepSeekOfficialBaseUrl(baseUrl: string): boolean {
  try {
    const u = new URL(baseUrl)
    return u.protocol === 'https:' && u.hostname === 'api.deepseek.com'
  } catch {
    return false
  }
}

/** DeepSeek-V4.1-Flash (1214) and its legacy flash aliases accept image input; v4-pro does not. */
export function isDeepSeekVisionModel(model: string): boolean {
  const normalized = model.trim().toLowerCase()
  return normalized === 'deepseek-flash'
    || normalized.startsWith('deepseek-v4-flash')
    || normalized.startsWith('deepseek-v4.1-flash')
}

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529])
const DEFAULT_MAX_RETRIES = 3
const DEFAULT_RETRY_BASE_MS = 500
const DEFAULT_RETRY_MAX_MS = 30_000
const DEFAULT_IDLE_TIMEOUT_MS = 90_000

export interface OpenAiEndpointConfig {
  baseUrl: string
  apiKey: string
  model: string
  supportsVision?: boolean
}

export interface StreamTransportOptions {
  maxRetries?: number
  retryBaseMs?: number
  retryMaxMs?: number
  idleTimeoutMs?: number
  fetchImpl?: typeof fetch
  resolveImage?: (attachmentId: string) => LoadedImageAttachment | undefined
  resolveVisionSupport?: (endpoint: OpenAiEndpointConfig) => Promise<boolean>
}

class StreamIdleTimeoutError extends Error {
  constructor(ms: number) {
    super(`native llm stream idle timeout after ${ms}ms`)
    this.name = 'StreamIdleTimeoutError'
  }
}

class RetryableHttpError extends Error {
  readonly status: number
  readonly retryAfterMs?: number
  constructor(status: number, retryAfterMs?: number) {
    super(`native llm HTTP ${status}`)
    this.name = 'RetryableHttpError'
    this.status = status
    this.retryAfterMs = retryAfterMs
  }
}

function readEnvInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim()
  if (!raw) return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.floor(n)))
}

function parseRetryAfterMs(headerValue: string | null, maxDelayMs = DEFAULT_RETRY_MAX_MS): number | undefined {
  if (!headerValue) return undefined
  const trimmed = headerValue.trim()
  if (trimmed === '') return undefined
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed)
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(maxDelayMs, Math.ceil(secs * 1000))
    }
  }
  const dateMs = Date.parse(trimmed)
  if (Number.isFinite(dateMs)) {
    return Math.min(maxDelayMs, Math.max(0, dateMs - Date.now()))
  }
  return undefined
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function withIdleTimeout<T>(
  work: Promise<T>,
  idleTimeoutMs: number,
  onTimeout: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new StreamIdleTimeoutError(idleTimeoutMs))
          try { onTimeout() } catch { /* ignore */ }
        }, idleTimeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** One JSON payload per data line. [DONE] closes the logical stream even
 * when the HTTP peer keeps the socket open. EOF may end the last line. */
async function* readSseData(body: NonNullable<Response['body']>, attempt: AbortController, idleMs: number) {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const cancel = () => { void reader.cancel().catch(() => {}) }
  attempt.signal.addEventListener('abort', cancel, { once: true })
  let buffer = ''
  try {
    for (;;) {
      attempt.signal.throwIfAborted()
      const { value, done } = await withIdleTimeout(reader.read(), idleMs, () => attempt.abort(new StreamIdleTimeoutError(idleMs)))
      attempt.signal.throwIfAborted()
      try {
        buffer += done ? decoder.decode() + '\n' : decoder.decode(value, { stream: true })
      } catch {
        throw new Error('invalid native stream encoding')
      }
      let end: number
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end).trim()
        buffer = buffer.slice(end + 1)
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (data === '[DONE]') return
        if (data) {
          yield data
          attempt.signal.throwIfAborted()
        }
      }
      if (done) return
    }
  } finally {
    attempt.signal.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}

const ERROR_BODY_LIMIT = 2048

/** Only a structured provider message is surfaced. Opaque bodies stay unread
 * past the first chunk: they can be unbounded or echo private request data. */
function errorDetail(raw: string): string {
  let message = ''
  try {
    const parsed = JSON.parse(raw) as { error?: unknown; message?: unknown }
    const error = parsed?.error
    message = typeof error === 'string' ? error
      : error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : typeof parsed?.message === 'string' ? parsed.message : ''
  } catch { return '' }
  const clean = message.replace(/[\s\u0000-\u001f]+/g, ' ').trim()
  return clean.length > 200 ? clean.slice(0, 200) + '…' : clean
}

async function readErrorDetail(body: NonNullable<Response['body']>, idleMs: number): Promise<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8')
  let text = ''
  try {
    await withIdleTimeout((async () => {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        text += decoder.decode(value, { stream: true })
        // A non-JSON body is opaque to us; stop before buffering it.
        const trimmed = text.trimStart()
        if ((trimmed !== '' && !trimmed.startsWith('{')) || text.length >= ERROR_BODY_LIMIT) break
        try { JSON.parse(text); break } catch { /* the message may still be arriving */ }
      }
    })(), Math.min(idleMs, 1000), () => { void reader.cancel().catch(() => {}) })
  } catch { /* best effort */ } finally {
    void reader.cancel().catch(() => {})
    try { reader.releaseLock() } catch { /* already released */ }
  }
  return errorDetail(text)
}

export function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part === 'object' && 'text' in part && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  if (content && typeof content === 'object' && 'text' in content && typeof (content as { text?: unknown }).text === 'string') {
    return (content as { text: string }).text
  }
  return ''
}

function formatOmittedImagePlaceholder(att: SavedImageAttachment, reason: string): string {
  const label = att.name || att.id || 'image'
  const dims = att.width && att.height ? `${att.width}x${att.height}` : 'unknown-size'
  const sizeLabel = typeof att.bytes === 'number' ? `${att.bytes} bytes` : 'unknown bytes'
  const mime = att.mediaType || 'image/png'
  return `[image omitted: ${label} (${mime}, ${dims}, ${sizeLabel}) — ${reason}]`
}

function messagesContainImageRef(messages: readonly unknown[]): boolean {
  for (const raw of messages) {
    if (!raw || typeof raw !== 'object') continue
    const content = (raw as { content?: unknown }).content
    if (typeof content === 'string') {
      if (content.includes('[voidia:image ')) return true
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (part && typeof part === 'object') {
          const p = part as { type?: unknown; text?: unknown }
          if (p.type === 'image') return true
          if (typeof p.text === 'string' && p.text.includes('[voidia:image ')) return true
        }
      }
    }
  }
  return false
}

export function toOpenAiMessages(
  systemPrompt: string,
  messages: readonly unknown[],
  opts?: {
    supportsVision?: boolean
    resolveImage?: StreamTransportOptions['resolveImage']
  },
): Array<Record<string, unknown>> {
  const supportsVision = opts?.supportsVision === true
  const resolveImage = opts?.resolveImage

  const encodeImageRefBlock = (att: SavedImageAttachment): Record<string, unknown> => {
    if (!supportsVision) {
      return {
        type: 'text',
        text: formatOmittedImagePlaceholder(att, 'current endpoint does not support vision'),
      }
    }
    const attId = typeof att.id === 'string' ? att.id : ''
    const loaded = attId !== '' ? resolveImage?.(attId) : undefined
    if (!loaded) {
      return {
        type: 'text',
        text: formatOmittedImagePlaceholder(att, 'attachment data could not be loaded'),
      }
    }
    const b64 = Buffer.from(loaded.data.buffer, loaded.data.byteOffset, loaded.data.byteLength).toString('base64')
    return {
      type: 'image_url',
      image_url: { url: `data:${loaded.mediaType};base64,${b64}` },
    }
  }

  const encodeContentParts = (content: unknown): string | Array<Record<string, unknown>> => {
    if (typeof content === 'string') {
      const refs = parseImageAttachmentRefs(content)
      if (refs.length === 0) return content
      if (!supportsVision) {
        return stripOrReplaceImageRefs(content, (ref) =>
          formatOmittedImagePlaceholder(ref, 'current endpoint does not support vision'),
        )
      }
      const blocks: Array<Record<string, unknown>> = []
      const cleaned = stripOrReplaceImageRefs(content, () => '').trim()
      if (cleaned !== '') blocks.push({ type: 'text', text: cleaned })
      for (const ref of refs) blocks.push(encodeImageRefBlock(ref))
      return blocks.every((b) => b.type === 'text')
        ? blocks.map((b) => String(b.text ?? '')).join('\n')
        : blocks
    }
    if (!Array.isArray(content)) return extractText(content)
    const hasImageBlock = content.some((part) =>
      part !== null && typeof part === 'object' && (
        (part as { type?: unknown }).type === 'image'
        || (typeof (part as { text?: unknown }).text === 'string' && ((part as { text: string }).text.includes('[voidia:image ')))
      ),
    )
    if (!hasImageBlock) return extractText(content)

    const blocks: Array<Record<string, unknown>> = []
    for (const part of content) {
      if (typeof part === 'string') {
        if (part !== '') blocks.push({ type: 'text', text: part })
        continue
      }
      if (!part || typeof part !== 'object') continue
      const p = part as {
        type?: unknown
        text?: unknown
        attachment?: SavedImageAttachment
      }
      if (p.type === 'text' && typeof p.text === 'string' && p.text !== '') {
        const inlineRefs = parseImageAttachmentRefs(p.text)
        if (inlineRefs.length > 0) {
          const cleaned = supportsVision
            ? stripOrReplaceImageRefs(p.text, () => '').trim()
            : stripOrReplaceImageRefs(p.text, (ref) => formatOmittedImagePlaceholder(ref, 'current endpoint does not support vision'))
          if (cleaned !== '') blocks.push({ type: 'text', text: cleaned })
          if (supportsVision) {
            for (const ref of inlineRefs) blocks.push(encodeImageRefBlock(ref))
          }
        } else {
          blocks.push({ type: 'text', text: p.text })
        }
        continue
      }
      if (p.type === 'image' && p.attachment && typeof p.attachment.id === 'string') {
        blocks.push(encodeImageRefBlock(p.attachment))
      }
    }
    if (blocks.length === 0) return ''
    if (blocks.every((b) => b.type === 'text')) {
      return blocks.map((b) => String(b.text ?? '')).join('\n')
    }
    return blocks
  }

  const out: Array<Record<string, unknown>> = []
  if (systemPrompt.trim() !== '') {
    out.push({ role: 'system', content: systemPrompt })
  }
  let pendingToolImages: SavedImageAttachment[] = []
  const flushPendingToolImages = (): void => {
    if (pendingToolImages.length === 0) return
    const batch = pendingToolImages
    pendingToolImages = []
    if (!supportsVision) return
    const parts: Array<Record<string, unknown>> = [
      {
        type: 'text',
        text: `[Tool image attachment(s): ${batch.map((b) => b.name || b.id).join(', ')}]`,
      },
    ]
    for (const ref of batch) parts.push(encodeImageRefBlock(ref))
    out.push({ role: 'user', content: parts })
  }

  for (const raw of messages) {
    if (!raw || typeof raw !== 'object') continue
    const m = raw as NativeMessage
    if (m.role === 'tool') {
      const rawText = extractText(m.content)
      const refs = parseImageAttachmentRefs(rawText)
      let toolContent = rawText
      if (refs.length > 0) {
        if (supportsVision) {
          pendingToolImages.push(...refs)
          toolContent = stripOrReplaceImageRefs(rawText, (ref) =>
            `[image attached below: ${ref.name || ref.id} (${ref.mediaType}, ${ref.width ?? 0}x${ref.height ?? 0})]`,
          )
        } else {
          toolContent = stripOrReplaceImageRefs(rawText, (ref) =>
            formatOmittedImagePlaceholder(ref, 'current endpoint does not support vision'),
          )
        }
      }
      out.push({
        role: 'tool',
        tool_call_id: m.toolCallId ?? 'call',
        content: toolContent,
      })
      continue
    }
    flushPendingToolImages()
    if (m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
      out.push({
        role: 'assistant',
        content: extractText(m.content) || null,
        ...(typeof m.reasoningContent === 'string'
          ? { reasoning_content: m.reasoningContent }
          : {}),
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.callId,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments ?? {}) },
        })),
      })
      continue
    }
    const role = m.role === 'developer' ? 'system' : (m.role === 'assistant' || m.role === 'system' ? m.role : 'user')
    const encoded = role === 'user' ? encodeContentParts(m.content) : extractText(m.content)
    const isEmpty = typeof encoded === 'string' ? encoded === '' : encoded.length === 0
    if (!isEmpty) {
      out.push({
        role,
        content: encoded,
        ...(role === 'assistant' && typeof m.reasoningContent === 'string' && m.reasoningContent !== ''
          ? { reasoning_content: m.reasoningContent }
          : {}),
      })
    }
  }
  flushPendingToolImages()
  return out
}

function resolveChatCompletionsUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, '')
  if (base.endsWith('/chat/completions')) return base
  if (base.endsWith('/v1')) return `${base}/chat/completions`
  if (base.endsWith('/anthropic')) return `${base.slice(0, -'/anthropic'.length)}/v1/chat/completions`
  return `${base}/v1/chat/completions`
}

function isRetryableBeforeYield(error: unknown, callerSignal?: AbortSignal): { retryable: boolean; retryAfterMs?: number } {
  if (callerSignal?.aborted) return { retryable: false }
  if (error instanceof RetryableHttpError) {
    return { retryable: true, retryAfterMs: error.retryAfterMs }
  }
  if (error instanceof StreamIdleTimeoutError) {
    return { retryable: true }
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError') return { retryable: false }
    if (error instanceof TypeError || /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket|network/i.test(error.message)) {
      return { retryable: true }
    }
  }
  return { retryable: false }
}

interface ToolFragment {
  index?: number
  id?: string
  type?: string
  function?: { name?: string; arguments?: string }
}

interface PartialCall { id?: string; name: string; args: string }

function appendToolFragment(calls: Map<number, PartialCall>, part: ToolFragment) {
  const index = part?.index ?? 0
  const fn = part?.function
  const current = calls.get(index) ?? { name: '', args: '' }
  if (!part || typeof part !== 'object' || Array.isArray(part) || !Number.isSafeInteger(index) || index < 0 ||
      (part.type != null && part.type !== 'function') ||
      (part.id != null && typeof part.id !== 'string') ||
      (current.id && part.id && current.id !== part.id) ||
      (fn != null && (typeof fn !== 'object' || Array.isArray(fn))) ||
      (fn?.name != null && typeof fn.name !== 'string') ||
      (fn?.arguments != null && typeof fn.arguments !== 'string')) {
    throw new Error('invalid native tool fragment')
  }
  if (part.id) current.id = part.id
  current.name += fn?.name ?? ''
  current.args += fn?.arguments ?? ''
  calls.set(index, current)
}

export async function* streamOpenAiCompatible(
  req: NativeLlmRequest,
  endpoint: OpenAiEndpointConfig,
  opts: StreamTransportOptions = {},
): AsyncIterable<NativeStreamChunk> {
  const url = resolveChatCompletionsUrl(endpoint.baseUrl)
  const fetchImpl = opts.fetchImpl ?? fetch
  const maxRetries = opts.maxRetries ?? readEnvInt('VOIDIA_NATIVE_LLM_MAX_RETRIES', DEFAULT_MAX_RETRIES, 0, 8)
  const retryBaseMs = opts.retryBaseMs ?? readEnvInt('VOIDIA_NATIVE_LLM_RETRY_BASE_MS', DEFAULT_RETRY_BASE_MS, 10, 10_000)
  const retryMaxMs = opts.retryMaxMs ?? readEnvInt('VOIDIA_NATIVE_LLM_RETRY_MAX_MS', DEFAULT_RETRY_MAX_MS, 100, 60_000)
  const idleTimeoutMs = opts.idleTimeoutMs ?? readEnvInt('VOIDIA_NATIVE_LLM_IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS, 100, 600_000)

  const openAiTools = Array.isArray(req.tools) && req.tools.length > 0
    ? req.tools
      .map((t) => {
        const rec = t as { name?: string; description?: string; parameters?: unknown }
        if (!rec?.name) return undefined
        return {
          type: 'function',
          function: {
            name: rec.name,
            description: rec.description ?? '',
            parameters: rec.parameters ?? { type: 'object', properties: {} },
          },
        }
      })
      .filter(Boolean)
    : undefined

  const effectiveSupportsVision = messagesContainImageRef(req.messages) && opts.resolveVisionSupport !== undefined
    ? await opts.resolveVisionSupport(endpoint)
    : endpoint.supportsVision === true

  const body: Record<string, unknown> = {
    model: req.model || endpoint.model,
    messages: toOpenAiMessages(req.system ?? '', req.messages, {
      supportsVision: effectiveSupportsVision,
      resolveImage: opts.resolveImage,
    }),
    stream: true,
    stream_options: { include_usage: true },
  }
  if (openAiTools && openAiTools.length > 0) body.tools = openAiTools
  if (typeof req.maxTokens === 'number' && Number.isFinite(req.maxTokens) && req.maxTokens > 0) {
    body.max_tokens = Math.floor(req.maxTokens)
  }
  if (req.reasoningEffort === 'off' && isLocalLoopbackBaseUrl(endpoint.baseUrl)) {
    body.enable_thinking = false
    body.chat_template_kwargs = { enable_thinking: false }
  }
  // DeepSeek-V4.1-Flash-1214: OpenAI-format direct HTTP fields. `off` disables
  // thinking; otherwise send the chosen effort explicitly because the API
  // defaults to thinking=high and would otherwise ignore /effort.
  if (typeof req.reasoningEffort === 'string' && isDeepSeekOfficialBaseUrl(endpoint.baseUrl)) {
    const effort = req.reasoningEffort.trim().toLowerCase()
    if (effort === 'off') {
      body.thinking = { type: 'disabled' }
    } else if (effort === 'low' || effort === 'medium' || effort === 'high' || effort === 'max') {
      body.thinking = { type: 'enabled' }
      body.reasoning_effort = effort === 'medium' ? 'high' : effort
    }
  }
  const serializedBody = JSON.stringify(body)

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'accept': 'text/event-stream',
  }
  if (endpoint.apiKey) headers.authorization = `Bearer ${endpoint.apiKey}`

  let attempt = 0
  for (;;) {
    req.signal?.throwIfAborted()
    let receivedOutput = false
    let usage: NativeStreamChunk['usage']
    const attemptController = new AbortController()
    const onCallerAbort = () => attemptController.abort(req.signal?.reason)
    req.signal?.addEventListener('abort', onCallerAbort, { once: true })

    try {
      const res = await withIdleTimeout(
        fetchImpl(url, {
          method: 'POST',
          ...(req.provider?.startsWith('custom-') ? { redirect: 'error' as const } : {}),
          headers,
          body: serializedBody,
          signal: attemptController.signal,
        }),
        idleTimeoutMs,
        () => attemptController.abort(new StreamIdleTimeoutError(idleTimeoutMs)),
      )

      if (!res.ok || !res.body) {
        if (RETRYABLE_HTTP_STATUSES.has(res.status)) {
          void res.body?.cancel().catch(() => {})
          throw new RetryableHttpError(res.status, parseRetryAfterMs(res.headers.get('retry-after'), retryMaxMs))
        }
        const detail = res.body ? await readErrorDetail(res.body, idleTimeoutMs) : ''
        const hint = req.provider?.startsWith('custom-') ? ' 请检查服务商地址、模型 ID 和 API Key' : ''
        throw new Error(`native llm HTTP ${res.status}${detail ? `: ${detail}` : ''}${hint}`)
      }

      const partialCalls = new Map<number, PartialCall>()
      let finishReason: string | undefined
      for await (const data of readSseData(res.body, attemptController, idleTimeoutMs)) {
        let parsed: Record<string, unknown>
        try { parsed = JSON.parse(data) } catch {
          // Non-JSON keepalives are ignored; payload-shaped lines remain fatal.
          if (/^[{\[]/.test(data)) throw new Error('invalid native stream data: ' + data.slice(0, 120))
          continue
        }
        if (!parsed || typeof parsed !== 'object' || parsed.error != null) throw new Error('invalid native stream event')
        const u = parsed.usage as {
          prompt_tokens?: number
          completion_tokens?: number
          prompt_tokens_details?: { cached_tokens?: number }
          prompt_cache_hit_tokens?: number
          prompt_cache_miss_tokens?: number
        } | undefined
        if (u) {
          receivedOutput = true
          const promptTokens = Math.max(0, Number(u.prompt_tokens ?? 0))
          const cachedTokens = Math.min(promptTokens,
            Math.max(0, Number(u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0)))
          const explicitMiss = Number(u.prompt_cache_miss_tokens)
          const inputTokens = Number.isFinite(explicitMiss)
            ? Math.max(0, explicitMiss)
            : Math.max(0, promptTokens - cachedTokens)
          usage = {
            // OpenAI/DeepSeek usage.prompt_tokens is the WHOLE prompt
            // (cache hit + miss). VOIDIA's Usage.inputTokens is the
            // cache-miss remainder everywhere else (priceOf, meter, DSH).
            inputTokens,
            outputTokens: Number(u.completion_tokens ?? 0),
            cacheReadTokens: cachedTokens,
          }
        }
        const choices = parsed.choices
        // A usage-only frame can follow finish_reason, but no more deltas.
        if (u && (choices == null || (Array.isArray(choices) && !choices.length))) continue
        if (finishReason || !Array.isArray(choices) || choices.length !== 1) throw new Error('invalid native stream choices')
        const choice = choices[0]
        if (!choice || typeof choice !== 'object' || (choice.index != null && choice.index !== 0)) {
          throw new Error('invalid native stream choice')
        }
        if (choice.finish_reason != null) {
          if (typeof choice.finish_reason !== 'string' || !choice.finish_reason) throw new Error('invalid native stream finish')
          finishReason = choice.finish_reason
          receivedOutput = true
        }
        const delta = choice.delta
        if (delta == null && finishReason) continue
        if (!delta || typeof delta !== 'object' || Array.isArray(delta) ||
            (delta.content != null && typeof delta.content !== 'string') ||
            (delta.tool_calls != null && !Array.isArray(delta.tool_calls))) throw new Error('invalid native stream delta')
        const reasoning = typeof delta.reasoning_content === 'string' && delta.reasoning_content
          ? delta.reasoning_content : delta.reasoning
        if (typeof reasoning === 'string' && reasoning) {
          receivedOutput = true
          yield { type: 'reasoning-delta', text: reasoning }
          req.signal?.throwIfAborted()
        }
        if (delta.content) {
          receivedOutput = true
          yield { type: 'text-delta', text: delta.content }
        }
        for (const part of delta.tool_calls ?? []) {
          receivedOutput = true
          appendToolFragment(partialCalls, part)
        }
      }

      if (!finishReason) throw new Error('incomplete native stream')

      for (const [index, tc] of [...partialCalls.entries()].sort((a, b) => a[0] - b[0])) {
        req.signal?.throwIfAborted()
        const callId = tc.id ?? `call-${index}`
        let parsedArgs: Record<string, unknown> | undefined
        let parseErrMsg: string | undefined
        try {
          const obj = tc.args.trim() === '' ? {} : JSON.parse(tc.args)
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            parsedArgs = obj as Record<string, unknown>
          } else {
            parseErrMsg = 'Tool arguments must be a JSON object.'
          }
        } catch (err) {
          parseErrMsg = formatUnknownError(err)
        }

        if (parsedArgs !== undefined) {
          yield { type: 'tool-call', callId, name: tc.name, arguments: parsedArgs }
        } else {
          const snippet = tc.args.slice(0, 300)
          const malformedArgsError = finishReason === 'length'
            ? `Tool call "${tc.name}" arguments were truncated because output reached max_tokens limit (${parseErrMsg}). Split the payload into smaller calls and retry. Raw prefix: ${snippet}`
            : `Invalid JSON arguments for tool "${tc.name}": ${parseErrMsg}. Fix the JSON syntax and retry. Raw snippet: ${snippet}`
          yield {
            type: 'tool-call',
            callId,
            name: tc.name,
            arguments: { _malformed_json: snippet },
            malformedArgsError,
          }
        }
      }

      req.signal?.throwIfAborted()
      yield { type: 'finish', reason: finishReason, ...(usage ? { usage } : {}) }
      return
    } catch (error) {
      // A broken stream is never success. Preserve the provider's reported
      // usage on the failed attempt without publishing pending calls or retrying.
      if (usage !== undefined) {
        yield { type: 'finish', reason: req.signal?.aborted ? 'aborted' : 'error', usage }
        return
      }
      if (receivedOutput || attempt >= maxRetries) throw error
      const { retryable, retryAfterMs } = isRetryableBeforeYield(error, req.signal)
      if (!retryable) throw error
      const expDelay = Math.min(retryMaxMs, retryBaseMs * (2 ** attempt))
      const jitter = Math.floor(Math.random() * Math.min(250, Math.max(10, Math.floor(expDelay * 0.25))))
      const delayMs = retryAfterMs !== undefined ? Math.max(retryAfterMs, expDelay) : (expDelay + jitter)
      attempt += 1
      await sleepAbortable(Math.min(retryMaxMs, delayMs), req.signal)
    } finally {
      req.signal?.removeEventListener('abort', onCallerAbort)
    }
  }
}
