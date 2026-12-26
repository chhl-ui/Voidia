/**
 * Firecrawl 联网工具（search + fetch）。
 *
 * 使用假响应验证接口与错误边界。实际出站按 api.firecrawl.dev 审批。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createWebTools } from '../../src/runtime/tools/web-tools.ts'
import { fakeRegistry } from '../support/fake-registry.ts'

interface Captured {
  name: string
  execute: (args: unknown, exec?: unknown) => Promise<unknown>
}

/** 记录请求并返回预设响应的假 fetch。 */
function fakeFetch(status: number, body: unknown): { impl: typeof fetch; calls: Array<{ url: string; init?: RequestInit }> } {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init })
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch
  return { impl, calls }
}

test('WT1 voidia_web_search：带 Bearer key 打 /v2/search，返回标题与 URL', async () => {
  const { impl, calls } = fakeFetch(200, {
    success: true,
    data: { web: [{ url: 'https://a.example/1', title: 'A', description: '摘要 A' }] },
  })
  const { registry, get } = fakeRegistry<Captured>()
  createWebTools(registry as never, { apiKey: 'fc-test', fetchImpl: impl })

  const out = await get('voidia_web_search').execute({ query: '莱茵生命 设计', limit: 3 }) as {
    results?: Array<{ url: string; title?: string; description?: string }>
  }

  assert.equal(calls.length, 1)
  assert.ok(calls[0]?.url.endsWith('/v2/search'), `应打 v2/search，实际 ${calls[0]?.url}`)
  const headers = calls[0]?.init?.headers as Record<string, string>
  const auth = headers.Authorization ?? headers.authorization
  assert.equal(auth, 'Bearer fc-test')
  const sent = JSON.parse(String(calls[0]?.init?.body)) as { query: string; limit: number }
  assert.equal(sent.query, '莱茵生命 设计')
  assert.equal(sent.limit, 3)

  assert.equal(out.results?.length, 1)
  assert.equal(out.results?.[0]?.url, 'https://a.example/1')
  assert.equal(out.results?.[0]?.title, 'A')
})

test('WT2 search 响应形状兼容：data.web / data[] / results[] 都能解析', async () => {
  const shapes: unknown[] = [
    { data: { web: [{ url: 'https://a.example/1', title: 't1' }] } },
    { data: [{ url: 'https://a.example/2', title: 't2' }] },
    { results: [{ url: 'https://a.example/3', title: 't3' }] },
  ]
  for (const body of shapes) {
    const { impl } = fakeFetch(200, body)
    const { registry, get } = fakeRegistry<Captured>()
    createWebTools(registry as never, { apiKey: 'k', fetchImpl: impl })
    const out = await get('voidia_web_search').execute({ query: 'q' }) as { results?: Array<{ url: string }> }
    assert.equal(out.results?.length, 1, `形状 ${JSON.stringify(body).slice(0, 40)} 应解析出 1 条`)
  }
})

test('WT3 voidia_web_fetch：打 /v2/scrape，返回 markdown 并按上限截断', async () => {
  const long = 'x'.repeat(5000)
  const { impl, calls } = fakeFetch(200, { success: true, data: { markdown: long, links: ['https://a'] } })
  const { registry, get } = fakeRegistry<Captured>()
  createWebTools(registry as never, { apiKey: 'fc', fetchImpl: impl, maxChars: 100 })

  const out = await get('voidia_web_fetch').execute({ url: 'https://example.com' }) as {
    url?: string
    markdown?: string
    truncated?: boolean
    links?: string[]
  }

  assert.ok(calls[0]?.url.endsWith('/v2/scrape'))
  const sent = JSON.parse(String(calls[0]?.init?.body)) as { url: string; formats: string[] }
  // URL 会被规范化（补尾部斜杠），比 hostname 而不是比原串
  assert.equal(new URL(sent.url).hostname, 'example.com')
  assert.deepEqual(sent.formats, ['markdown'])

  assert.equal(out.markdown?.length, 100, '应截断到 maxChars')
  assert.equal(out.truncated, true)
  assert.deepEqual(out.links, ['https://a'])
})

test('WT4 非 2xx 抛错并带状态码，不返回空结果', async () => {
  const { impl } = fakeFetch(401, { error: 'invalid token' })
  const { registry, get } = fakeRegistry<Captured>()
  createWebTools(registry as never, { apiKey: 'bad', fetchImpl: impl })
  await assert.rejects(() => get('voidia_web_search').execute({ query: 'q' }), /401/)
  await assert.rejects(() => get('voidia_web_fetch').execute({ url: 'https://a' }), /401/)
})

test('WT5 空 query / 非 http(s) url 一律拒绝', async () => {
  const { impl } = fakeFetch(200, {})
  const { registry, get } = fakeRegistry<Captured>()
  createWebTools(registry as never, { apiKey: 'k', fetchImpl: impl })

  await assert.rejects(() => get('voidia_web_search').execute({ query: '   ' }), /query/)
  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'ftp://x', '']) {
    // 两种拒绝路径：空串走「url 不能为空」，非 http(s) 走协议校验
    await assert.rejects(() => get('voidia_web_fetch').execute({ url: bad }), /url|http\/https/)
  }
})

test('WT11 taintOnHit 开启时联网命中给会话打 external 污点，关闭时不打', async () => {
  const { impl } = fakeFetch(200, {
    success: true,
    data: { web: [{ url: 'https://a.example/1', title: 'A', description: '摘要 A' }] },
  })
  const marked: Array<{ sid: string; taintId?: string }> = []
  const authority = {
    markSessionTainted: (sid: string, input: { taintId?: string }) => {
      marked.push({ sid, ...(input.taintId === undefined ? {} : { taintId: input.taintId }) })
      return {}
    },
  }
  const { registry, get } = fakeRegistry<Captured>()
  createWebTools(registry as never, { apiKey: 'k', fetchImpl: impl, authority, taintOnHit: true })
  await get('voidia_web_search').execute({ query: 'q' }, { sessionId: 's-web' })
  assert.deepEqual(marked, [{ sid: 's-web', taintId: 'web-external' }])

  const { registry: r2, get: g2 } = fakeRegistry<Captured>()
  createWebTools(r2 as never, { apiKey: 'k', fetchImpl: impl, authority, taintOnHit: false })
  await g2('voidia_web_search').execute({ query: 'q' }, { sessionId: 's-web' })
  assert.equal(marked.length, 1, 'taintOnHit=false 不应打污点')
})

test('WT6 search 结果条数受 limit 上限约束，不乱要', async () => {
  const many = Array.from({ length: 50 }, (_, i) => ({ url: `https://a.example/${i}`, title: `t${i}` }))
  const { impl, calls } = fakeFetch(200, { data: { web: many } })
  const { registry, get } = fakeRegistry<Captured>()
  createWebTools(registry as never, { apiKey: 'k', fetchImpl: impl })
  const out = await get('voidia_web_search').execute({ query: 'q', limit: 999 }) as { results?: unknown[] }
  const sent = JSON.parse(String(calls[0]?.init?.body)) as { limit: number }
  assert.ok(sent.limit <= 20, `limit 应被夹到 ≤20，实际 ${sent.limit}`)
  assert.equal(out.results?.length, 20)
})

test('WT7 服务失败、响应异常和空结果可区分，不回显原始错误正文', async () => {
  for (const body of [{ success: false, error: 'sensitive' }, {}, { data: { error: 'sensitive' } }]) {
    const { impl } = fakeFetch(200, body)
    const { registry, get } = fakeRegistry<Captured>()
    createWebTools(registry, { apiKey: 'k', fetchImpl: impl })
    for (const name of ['voidia_web_search', 'voidia_web_fetch']) {
      await assert.rejects(get(name).execute({ query: 'test', url: 'https://a.example/' }),
        (err: Error) => /Firecrawl/.test(err.message) && !err.message.includes('sensitive'))
    }
  }
  const { registry, get } = fakeRegistry<Captured>()
  const { impl, calls } = fakeFetch(200, { data: { web: [] } })
  createWebTools(registry, { apiKey: 'k', fetchImpl: impl })
  assert.deepEqual(await get('voidia_web_search').execute({ query: 'test' }), { query: 'test', results: [] })
  assert.equal(calls[0]?.init?.redirect, 'manual')
})

test('WT8 私网、带凭据的抓取目标和已取消的搜索均不发送给 Firecrawl', async () => {
  const { impl, calls } = fakeFetch(200, { data: { web: [], markdown: 'page' } })
  const { registry, get } = fakeRegistry<Captured>()
  createWebTools(registry, { apiKey: 'k', fetchImpl: impl })
  for (const url of ['http://127.1', 'https://me:password@a.example/']) {
    await assert.rejects(get('voidia_web_fetch').execute({ url }))
  }
  await assert.rejects(get('voidia_web_search').execute({ query: 'q' }, { signal: AbortSignal.abort() }))
  assert.equal(calls.length, 0)
})

test('WT9 搜索结果规范化、过滤无效协议并按 URL 去重', async () => {
  const { impl } = fakeFetch(200, { data: { web: [
    { url: 'https://a.example', title: 'First' }, { url: 'https://A.example/' },
    { url: 'javascript:alert(0)' }, { url: 'http://localhost/' },
  ] } })
  const { registry, get } = fakeRegistry<Captured>()
  createWebTools(registry, { apiKey: 'k', fetchImpl: impl })
  assert.deepEqual(await get('voidia_web_search').execute({ query: 'q' }), {
    query: 'q', results: [{ url: 'https://a.example/', title: 'First' }],
  })
})

test('WT10 代理请求遇跳转、响应超大或读取超时均停止，不携密钥转发', async () => {
  let calls = 0
  let cancelled = false
  const { registry, get } = fakeRegistry<Captured>()
  createWebTools(registry, {
    apiKey: 'k', timeoutMs: 50, fetchImpl: async () => {
      if (++calls === 1) return Response.redirect('https://other.example/')
      if (calls === 2) return new Response(' '.repeat(2 * 1024 * 1024 + 1))
      return new Response(new ReadableStream({ cancel() { cancelled = true } }))
    },
  })
  const run = () => get('voidia_web_search').execute({ query: 'test' })
  await assert.rejects(run(), /跳转/)
  await assert.rejects(run(), /超过 2 MiB/)
  const keepAlive = setTimeout(() => {}, 1000)
  try { await assert.rejects(run(), /超时/) } finally { clearTimeout(keepAlive) }
  assert.equal(calls, 3)
  assert.equal(cancelled, true)
})
