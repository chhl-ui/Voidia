/** 工具已通过 K2a。固定服务不转发查询或密钥，直接读取仅在原站内跟进跳转。 */
import { TextDecoder } from 'node:util'
import { isBlockedPrivateHost } from '../../authority/net-guard.ts'

export class WebError extends Error {
  readonly code: string
  constructor(message: string, code = 'WEB_PROVIDER_ERROR', options?: ErrorOptions) {
    super(message, options)
    this.name = 'WebError'
    this.code = code
  }
}

export function publicUrl(raw: string, base?: string): URL {
  const url = URL.parse(raw, base)
  if (!url || !['http:', 'https:'].includes(url.protocol)) {
    throw new WebError('url 必须是合法的 http/https 地址', 'WEB_INVALID_REQUEST')
  }
  if (url.username || url.password) throw new WebError('url 不得包含凭据', 'WEB_INVALID_REQUEST')
  if (isBlockedPrivateHost(url.hostname)) throw new WebError('private host 禁止访问', 'WEB_INVALID_REQUEST')
  return url
}

export function publicLink(raw: unknown, base?: string): string | undefined {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 8192) return undefined
  try { return publicUrl(raw, base).href } catch { return undefined }
}

export function resultLimit(value: unknown, fallback: number, max = 20): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(1, Math.min(max, Math.floor(value))) : fallback
}

interface WebRequest {
  label: string
  timeoutMs: number
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  init?: Pick<RequestInit, 'method' | 'headers' | 'body'>
  /** 仅直接抓取允许同源跳转并接受不完整的正文预览。结构化数据必须完整。 */
  document?: boolean
}

const MAX_BYTES = 2 * 1024 * 1024
const REDIRECTS = new Set([301, 302, 303, 307, 308])

async function readText(res: Response, signal: AbortSignal, label: string, document: boolean) {
  const contentType = res.headers.get('content-type') ?? ''
  const mime = contentType.split(';')[0]!.trim().toLowerCase()
  if (document && mime && !mime.startsWith('text/') && !/(?:[+/](?:json|xml|javascript|x-ndjson))$/.test(mime)) {
    throw new WebError(`${label} 不支持读取此类型的正文 (${mime.slice(0, 80)})`)
  }
  const charset = /charset\s*=\s*["']?([\w.-]+)/i.exec(contentType)?.[1]
  let decoder: TextDecoder
  try { decoder = new TextDecoder(charset) } catch { decoder = new TextDecoder() }
  const reader = res.body?.getReader()
  if (!reader) return { text: '', clipped: false, mime }
  let remaining = MAX_BYTES
  let text = ''
  const stop = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', stop, { once: true })
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) return { text: text + decoder.decode(), clipped: false, mime }
      text += decoder.decode(value.subarray(0, remaining), { stream: true })
      remaining -= value.byteLength
      if (remaining < 0) {
        stop()
        if (!document) throw new WebError(`${label} 响应超过 2 MiB，无法完整解析`, 'WEB_RESPONSE_TOO_LARGE')
        return { text, clipped: true, mime }
      }
    }
  } finally {
    signal.removeEventListener('abort', stop)
    reader.releaseLock()
  }
}

/** 超时覆盖全部跳转和流式读取。错误不回显 URL 参数或服务端正文。 */
export async function requestWebText(raw: string, opts: WebRequest) {
  const { label, timeoutMs, fetchImpl = fetch, document = false } = opts
  let url = publicUrl(raw)
  const deadline = AbortSignal.timeout(timeoutMs)
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline
  try {
    for (let hops = 0; ; hops++) {
      signal.throwIfAborted()
      const res = await fetchImpl(url.href, { ...opts.init, redirect: 'manual', signal })
      try {
        signal.throwIfAborted()
        if (REDIRECTS.has(res.status)) {
          const location = res.headers.get('location')
          if (!document || !location || hops >= 5) throw new WebError(`${label} 跳转受限 (HTTP ${res.status})`)
          const next = publicUrl(location, url.href)
          if (next.origin !== url.origin) {
            throw new WebError(`${label} 跨站跳转到 ${next.origin}，需单独请求并授权`, 'WEB_REDIRECT_BLOCKED')
          }
          url = next
          continue
        }
        if (!res.ok) {
          const limited = res.status === 429 || res.status === 403
          throw new WebError(`${label} HTTP ${res.status}${limited ? '，服务拒绝访问或限流' : ''}`,
            limited ? 'WEB_RATE_LIMITED' : 'WEB_PROVIDER_ERROR')
        }
        const body = await readText(res, signal, label, document)
        return { ...body, url: url.href }
      } finally {
        if (!res.bodyUsed) void res.body?.cancel().catch(() => {})
      }
    }
  } catch (cause) {
    opts.signal?.throwIfAborted()
    if (deadline.aborted) throw new WebError(`${label} 请求超时 (${timeoutMs}ms)`, 'WEB_SEARCH_TIMEOUT', { cause })
    if (cause instanceof WebError) throw cause
    const code = (cause as { cause?: { code?: unknown } } | null)?.cause?.code
    const detail = typeof code === 'string' && /^[A-Z_0-9]+$/.test(code) ? ` (${code})` : ''
    throw new WebError(`${label} 网络请求失败${detail}`, 'WEB_PROVIDER_ERROR', { cause })
  }
}
