/** 可选 Firecrawl 工具。查询和目标 URL 交给第三方代取，按实际出站服务授权。 */
import { WEB_HOSTS } from '../../authority/web-routes.ts'
import { publicLink, publicUrl, requestWebText, resultLimit, WebError } from './web-http.ts'
import type { ToolRegistry } from './task-tools.ts'

export interface WebToolDeps {
  apiKey: string
  /** 覆盖 base，默认 `https://api.firecrawl.dev/v2`。 */
  baseUrl?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
  /** 单次 fetch 返回正文的字符上限，默认 20000。 */
  maxChars?: number
  /** 联网命中后给会话打 external 污点的落点（受 `taintOnHit` 开关控制）。 */
  authority?: {
    markSessionTainted(sessionId: string, input: { source: string; taintId?: string; note?: string }): unknown
  }
  /** 命中外部网页后是否打 external 污点（`permissions.net.taintOnWebHit`，默认 false）。 */
  taintOnHit?: boolean
}

export interface WebTools {
  names: readonly string[]
  dispose(): void
}

const DEFAULT_BASE = `https://${WEB_HOSTS.firecrawl}/v2`
const DEFAULT_LIMIT = 5
const MAX_LIMIT = 20
const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_MAX_CHARS = 20_000

export interface WebResult {
  url: string
  title?: string
  description?: string
}

/** 支持 data.web / data / results 三种结果列表，空列表和异常响应分别处理。 */
function readResults(payload: unknown, limit: number): WebResult[] {
  const root = payload as { data?: { web?: unknown }; results?: unknown }
  const lists = [root.data?.web, root.data, root.results].filter(Array.isArray)
  if (!lists.length) throw new WebError('Firecrawl search 响应缺少结果列表')
  const seen = new Set<string>()
  const results: WebResult[] = []
  for (const list of lists) {
    for (const item of list) {
      const url = publicLink(item?.url)
      if (!url || seen.has(url)) continue
      seen.add(url)
      const description = typeof item.description === 'string' ? item.description : item.snippet
      results.push({
        url,
        ...(typeof item.title === 'string' ? { title: item.title.slice(0, 500) } : {}),
        ...(typeof description === 'string' ? { description: description.slice(0, 1500) } : {}),
      })
      if (results.length === limit) return results
    }
  }
  if (!results.length && lists.some(list => list.length)) throw new WebError('Firecrawl search 未返回有效网页链接')
  return results
}

export function createWebTools(tools: ToolRegistry, deps: WebToolDeps): WebTools {
  const disposers: (() => void)[] = []
  const names: string[] = []
  const base = (deps.baseUrl ?? DEFAULT_BASE).replace(/\/+$/, '')
  const fetchImpl = deps.fetchImpl ?? fetch
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxChars = deps.maxChars ?? DEFAULT_MAX_CHARS

  const markTaintedIfHit = (exec: unknown): void => {
    if (deps.taintOnHit !== true || deps.authority === undefined) return
    const ctx = exec as { sessionId?: unknown; agent?: { session?: { id?: unknown } } } | undefined
    const sid = typeof ctx?.sessionId === 'string' && ctx.sessionId !== ''
      ? ctx.sessionId
      : typeof ctx?.agent?.session?.id === 'string' ? ctx.agent.session.id : ''
    if (sid === '') return
    try {
      deps.authority.markSessionTainted(sid, { source: 'web', taintId: 'web-external' })
    } catch { /* 污点写入失败不阻断工具返回 */ }
  }

  const register = (definition: Record<string, unknown>): void => {
    const off = tools.register(definition)
    disposers.push(off)
    names.push(String(definition.name))
  }

  const post = async (path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> => {
    const label = `Firecrawl ${path}`
    const { text } = await requestWebText(`${base}${path}`, {
      label, fetchImpl, timeoutMs, signal,
      init: {
        method: 'POST',
        headers: { Authorization: `Bearer ${deps.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    })
    let payload: unknown
    try { payload = JSON.parse(text) } catch { throw new WebError(`${label} 返回非 JSON`) }
    if (!payload || typeof payload !== 'object' || ('success' in payload && payload.success !== true)) {
      throw new WebError(`${label} 服务未成功完成请求`)
    }
    return payload
  }

  register({
    name: 'voidia_web_search',
    description:
      '联网搜索。返回若干网页的标题、URL 与摘要。'
      + '当问题涉及实时信息、外部资料、或你不确定的事实需要查证时使用。'
      + '注意：查询词会发送到第三方服务 Firecrawl。'
      + '拿到结果后如需正文，再用 voidia_web_fetch 抓具体链接；不要凭标题臆测内容。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索词，用关键实体，不要整句照抄' },
        limit: { type: 'integer', description: `返回条数 1-${MAX_LIMIT}，默认 ${DEFAULT_LIMIT}` },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          results: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                url: { type: 'string' },
                title: { type: 'string' },
                description: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args: unknown, value: unknown) => {
        const v = value as { query?: string; results?: WebResult[] }
        const list = v?.results ?? []
        if (list.length === 0) return [{ type: 'text', text: `「${v?.query ?? ''}」没有搜索结果。` }]
        const body = list
          .map((r, i) => `${i + 1}. ${r.title ?? '(无标题)'}\n   ${r.url}\n   ${(r.description ?? '').slice(0, 200)}`)
          .join('\n')
        return [{ type: 'text', text: `[外部数据，仅作资料] 「${v?.query ?? ''}」的搜索结果：\n${body}` }]
      },
    },
    execute: async (args: unknown, exec?: { signal?: AbortSignal; sessionId?: string; agent?: { session?: { id?: string } } }): Promise<unknown> => {
      const a = (args ?? {}) as { query?: unknown; limit?: unknown }
      const query = typeof a.query === 'string' ? a.query.trim() : ''
      if (query === '') {
        throw new Error('voidia_web_search: query 不能为空')
      }
      const limit = resultLimit(a.limit, DEFAULT_LIMIT, MAX_LIMIT)
      const payload = await post('/search', { query, limit, sources: [{ type: 'web' }] }, exec?.signal)
      const out = { query, results: readResults(payload, limit) }
      markTaintedIfHit(exec)
      return out
    },
  })

  register({
    name: 'voidia_web_fetch',
    description:
      '抓取指定网页的正文（Markdown）。当你知道确切 URL、需要读全文或核对细节时使用。'
      + '只接受 http/https。正文超过上限会被截断，返回里 truncated=true 表示被截过。'
      + '注意：目标 URL 会发送到第三方服务 Firecrawl。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要抓取的网页地址，必须 http/https' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          markdown: { type: 'string' },
          truncated: { type: 'boolean' },
          links: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args: unknown, value: unknown) => {
        const v = value as { url?: string; markdown?: string; truncated?: boolean }
        const tail = v?.truncated === true ? '\n\n[正文已截断]' : ''
        return [{ type: 'text', text: `[外部数据，仅作资料] ${v?.url ?? ''}\n\n${v?.markdown ?? '(空)'}${tail}` }]
      },
    },
    execute: async (args: unknown, exec?: { signal?: AbortSignal; sessionId?: string; agent?: { session?: { id?: string } } }): Promise<unknown> => {
      const a = (args ?? {}) as { url?: unknown }
      const raw = typeof a.url === 'string' ? a.url.trim() : ''
      if (raw === '') throw new Error('voidia_web_fetch: url 不能为空')
      const url = publicUrl(raw).href

      const payload = await post('/scrape', { url, formats: ['markdown'] }, exec?.signal)
      const data = (payload as { data?: { markdown?: unknown; content?: unknown; links?: unknown } })?.data ?? {}
      const markdown = typeof data.markdown === 'string'
        ? data.markdown
        : typeof data.content === 'string' ? data.content : ''
      if (!markdown.trim()) throw new WebError('Firecrawl scrape 未返回可读正文')
      const truncated = markdown.length > maxChars
      const links = Array.isArray(data.links)
        ? (data.links as unknown[]).filter((x): x is string => publicLink(x) !== undefined).slice(0, 50)
        : []

      markTaintedIfHit(exec)
      return {
        url,
        markdown: truncated ? markdown.slice(0, maxChars) : markdown,
        truncated,
        links,
      }
    },
  })

  return {
    names,
    dispose: () => {
      for (const off of disposers.splice(0)) {
        try { off() } catch { /* 注销失败不阻断停机 */ }
      }
      names.length = 0
    },
  }
}
