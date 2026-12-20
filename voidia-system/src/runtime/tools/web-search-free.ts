/** Native 免 Key 搜索。仅向已分类的 DuckDuckGo HTML 端点提交查询。 */
import { Parser } from 'htmlparser2'
import { WEB_HOSTS } from '../../authority/web-routes.ts'
import { publicLink, requestWebText, resultLimit, WebError } from './web-http.ts'

export interface WebSearchSource {
  url: string
  title?: string
  snippet?: string
}

export interface WebSearchRequest {
  query: string
  maxResults?: number
}

export interface WebSearchResult {
  sources: WebSearchSource[]
  truncated: boolean
}

export interface WebSearchProvider {
  readonly id: string
  available(): boolean
  search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult>
}

const FREE_SEARCH_PROVIDER_ID = 'duckduckgo-free'
const DEFAULT_DDG_HTML_ENDPOINT = `https://${WEB_HOSTS.duckduckgo}/html/`

const DEFAULT_TIMEOUT_MS = 20_000
const DEFAULT_MAX_RESULTS = 8
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) VOIDIA-Research-Assistant/1.0'

export interface FreeSearchOptions {
  endpoint?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

/** 属性经 HTML 解析器解码。只解包 DuckDuckGo 自己的跳转，不请求跳转服务。 */
export function resolveDuckDuckGoHref(rawHref: string): string | undefined {
  const href = rawHref.trim()
  if (!href || href.length > 8192) return undefined
  const url = URL.parse(href, href.startsWith('/') ? 'https://duckduckgo.com' : undefined)
  if (!url || url.username || url.password || !['http:', 'https:'].includes(url.protocol)) return undefined
  if ((url.hostname === 'duckduckgo.com' || url.hostname.endsWith('.duckduckgo.com')) && url.pathname.startsWith('/l/')) {
    return publicLink(url.searchParams.get('uddg'))
  }
  return publicLink(url.href)
}

/** 识别常见反爬/人机验证页特征。 */
function looksLikeBotChallenge(html: string): boolean {
  const lower = html.toLowerCase()
  return lower.includes('anomaly-modal')
    || lower.includes('bots use duckduckgo')
    || lower.includes('please complete the following challenge')
    || lower.includes('g-recaptcha')
}

/** 标题与摘要按元素边界配对，跳过坏链接时不会把摘要挂到上一条。 */
function parseResults(html: string, cap: number): WebSearchSource[] {
  const sources: WebSearchSource[] = []
  const seen = new Set<string>()
  let current: WebSearchSource | undefined
  let capture: 'title' | 'snippet' | undefined
  let depth = 0
  let text = ''
  const parser = new Parser({
    onopentag(tag, attrs) {
      if (depth) { depth++; return }
      const classes = attrs.class?.split(/\s+/)
      if (tag === 'a' && classes?.includes('result__a')) {
        current = undefined
        if (sources.length >= cap) { parser.pause(); return }
        const url = resolveDuckDuckGoHref(attrs.href ?? '')
        if (!url || seen.has(url)) return
        seen.add(url)
        current = { url }
        sources.push(current)
        capture = 'title'
      } else if (current && classes?.includes('result__snippet')) {
        capture = 'snippet'
      } else return
      depth = 1
      text = ''
    },
    ontext(value) { if (capture) text += value },
    onclosetag() {
      if (!depth || --depth) return
      const value = text.replace(/\s+/g, ' ').trim()
      if (current && capture && value) current[capture] = value.slice(0, capture === 'title' ? 500 : 1500)
      capture = undefined
    },
  })
  parser.end(html)
  return sources
}

export function parseDuckDuckGoHtml(html: string, maxResults = DEFAULT_MAX_RESULTS): WebSearchSource[] {
  return parseResults(html, resultLimit(maxResults, DEFAULT_MAX_RESULTS))
}

export class DuckDuckGoFreeSearchProvider implements WebSearchProvider {
  readonly id = FREE_SEARCH_PROVIDER_ID
  private readonly endpoint: string
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch

  constructor(opts: FreeSearchOptions = {}) {
    this.endpoint = opts.endpoint ?? DEFAULT_DDG_HTML_ENDPOINT
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.fetchImpl = opts.fetchImpl ?? fetch
  }

  available(): boolean {
    return true
  }

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    if (signal?.aborted) {
      throw new WebError('web search aborted', 'WEB_ABORTED')
    }
    const query = request.query.trim()
    if (query === '') {
      throw new WebError('web search query must be non-empty', 'WEB_INVALID_REQUEST')
    }
    const limit = resultLimit(request.maxResults, DEFAULT_MAX_RESULTS)
    let html: string
    try {
      const page = await requestWebText(this.endpoint, {
        label: 'DuckDuckGo', fetchImpl: this.fetchImpl, timeoutMs: this.timeoutMs, signal,
        init: {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            'user-agent': USER_AGENT,
            'accept': 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
            'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
          },
          body: new URLSearchParams({ q: query }).toString(),
        },
      })
      html = page.text
    } catch (cause) {
      if (signal?.aborted) throw new WebError('web search aborted', 'WEB_ABORTED', { cause })
      if (cause instanceof WebError && cause.code === 'WEB_RATE_LIMITED') {
        throw new WebError(`${cause.message}。稍后再试，或在已启用时使用 voidia_web_search。`, cause.code)
      }
      throw cause
    }
    if (looksLikeBotChallenge(html)) {
      throw new WebError('DuckDuckGo 人机验证 (anti-bot)，稍后再试，或在已启用时使用 voidia_web_search。', 'WEB_RATE_LIMITED')
    }
    const results = parseResults(html, limit + 1)
    if (!results.length && !/\bno-results\b|no results found/i.test(html)) {
      throw new WebError('DuckDuckGo 返回了无法识别的页面，未取得有效搜索结果')
    }
    return { sources: results.slice(0, limit), truncated: results.length > limit }
  }
}

export interface WebServiceLike {
  registerSearchProvider?(provider: WebSearchProvider): () => void
}

/** 将免 Key 搜索 provider 挂入 Native `web` 服务，返回 disposer。 */
export function attachFreeWebSearch(
  web: WebServiceLike | undefined,
  opts: FreeSearchOptions = {},
): (() => void) | undefined {
  if (web?.registerSearchProvider === undefined) return undefined
  return web.registerSearchProvider(new DuckDuckGoFreeSearchProvider(opts))
}
