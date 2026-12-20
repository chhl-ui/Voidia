import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { startRuntime } from '../../src/runtime/start.ts'
import {
  DuckDuckGoFreeSearchProvider,
  parseDuckDuckGoHtml,
  resolveDuckDuckGoHref,
} from '../../src/runtime/tools/web-search-free.ts'
import { makeTmp } from '../support/tmp.ts'

const WIN = process.platform === 'win32'

test('WF1 DuckDuckGo HTML 解析与跳转链接解码（含去重与条数裁剪）', () => {
  const sampleHtml = `
    <div class="result">
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs%3Fa%3D1%26b%3D2&amp;rut=abc">Example &amp; Docs</a>
      <a class="result__snippet">First <b>highlighted</b> snippet.</a>
    </div>
    <div class="result">
      <a class="result__a" href="https://example.com/docs?a=1&amp;b=2">Duplicate URL</a>
      <div class="result__snippet">Should be deduped.</div>
    </div>
    <div class="result">
      <a class="result__a" href="https://arxiv.org/abs/1706.03762">Attention Is All You Need</a>
      <div class="result__snippet">Transformer paper abstract.</div>
    </div>
    <div class="result">
      <a class="result__a" href="javascript:alert(1)">Bad Scheme</a>
    </div>
  `
  assert.equal(
    resolveDuckDuckGoHref('//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs'),
    'https://example.com/docs',
  )
  assert.equal(resolveDuckDuckGoHref('javascript:alert(1)'), undefined)

  const parsed = parseDuckDuckGoHtml(sampleHtml, 5)
  assert.equal(parsed.length, 2)
  assert.deepEqual(parsed[0], {
    url: 'https://example.com/docs?a=1&b=2',
    title: 'Example & Docs',
    snippet: 'First highlighted snippet.',
  })
  assert.equal(parsed[1]?.url, 'https://arxiv.org/abs/1706.03762')
})

test('WF2 DuckDuckGoFreeSearchProvider 正常结果、反爬拦截与 HTTP 失败均如实返回', async () => {
  const okProvider = new DuckDuckGoFreeSearchProvider({
    fetchImpl: async () => new Response(
      `<a class="result__a" href="https://a.example/1">A</a><div class="result__snippet">S1</div>`
      + `<a class="result__a" href="https://b.example/2">B</a><div class="result__snippet">S2</div>`,
      { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
    ),
  })
  const res = await okProvider.search({ query: 'voidia', maxResults: 1 })
  assert.equal(res.sources.length, 1)
  assert.equal(res.truncated, true)
  assert.equal(res.sources[0]?.url, 'https://a.example/1')

  const challengeProvider = new DuckDuckGoFreeSearchProvider({
    fetchImpl: async () => new Response(
      '<html><body><div class="anomaly-modal">Unfortunately, bots use DuckDuckGo too.</div></body></html>',
      { status: 200 },
    ),
  })
  await assert.rejects(
    () => challengeProvider.search({ query: 'voidia' }),
    (err: unknown) => err instanceof Error && /anti-bot/i.test(err.message),
  )

  const httpErrProvider = new DuckDuckGoFreeSearchProvider({
    fetchImpl: async () => new Response('too many requests', { status: 429 }),
  })
  await assert.rejects(
    () => httpErrProvider.search({ query: 'voidia' }),
    (err: unknown) => err instanceof Error && /429/.test(err.message),
  )
})

test('WF3 运行时无 Firecrawl Key 时自动挂载免 Key web_fetch/web_search，且不污染 voidia_* 45 工具计数，SSRF 直接阻断', { skip: !WIN, timeout: 180000 }, async () => {
  const t = makeTmp('voidia-wf3-')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(join(t.dir, 'ws'), { recursive: true })
  const app = await startRuntime({
    dataRoot,
    workspace: join(t.dir, 'ws'),
    mode: 'normal',
    patches: [{ id: 'llm-deepseek', disabled: true }],
  })
  try {
    const toolsSvc = app.ctx.get('tools') as { definitions?(): readonly Array<{ name: string }>[number][] } | undefined
    const registered = (toolsSvc?.definitions?.() ?? []).map((x) => x.name)
    assert.ok(registered.includes('web_fetch'), '应注册 Native 内置 web_fetch')
    assert.ok(registered.includes('web_search'), '应注册 Native 内置 web_search')
    // 不增加任何 voidia_* 工具名（无 Firecrawl key 时 voidia_* 为 43 个）
    const voidiaNames = app.toolNames.filter((n) => n.startsWith('voidia_'))
    assert.equal(voidiaNames.length, 43)

    // 验证 web 服务已同时挂载 fetch(http) 与 search(duckduckgo-free)
    const webSvc = app.ctx.get('web') as {
      fetchReady?(p?: string): Promise<boolean>
      searchReady?(p?: string): Promise<boolean>
    } | undefined
    assert.ok(webSvc !== undefined)
    assert.equal(await webSvc.fetchReady?.(), true)
    assert.equal(await webSvc.searchReady?.(), true)

    // 验证 Authority 同步拒绝本地回环抓取
    const denied = app.authority.guard({
      sessionId: 's-wf3',
      callId: 'c-ssrf',
      tool: 'web_fetch',
      capabilities: ['net:127.0.0.1'],
    })
    assert.ok(denied !== undefined && denied.includes('ssrf'))
  } finally {
    await app.dispose()
    t.cleanup()
  }
})

test('WF4 解析不依赖属性顺序、引号和嵌套格式，剔除不可抓取地址', () => {
  const html = `
    <a href='https://a.example/docs' class='extra result__a'>中文<b>标题</b> &#x110000;</a>
    <div id="s" class='result__snippet'><span>段落</span> &amp; 摘要</div>
    <a class="result__a" href="https://test:pass@example.com">secret</a>
    <a class="result__a" href="http://localhost/">local</a>
    <a class="result__a" href="/l/?uddg=bad">bad</a>`
  const results = parseDuckDuckGoHtml(html)
  assert.equal(results.length, 1)
  assert.match(results[0]!.title!, /^中文标题/)
  assert.equal(results[0]!.snippet, '段落 & 摘要')
})

test('WF5 未识别页面不能当作零命中，明确的无结果页面仍返回空列表', async () => {
  const run = (html: string) => new DuckDuckGoFreeSearchProvider({
    fetchImpl: async () => new Response(html),
  }).search({ query: 'test' })
  await assert.rejects(run('<html>temporarily unavailable</html>'), { code: 'WEB_PROVIDER_ERROR' })
  assert.deepEqual(await run('<div class="no-results">No results found</div>'), { sources: [], truncated: false })
})

test('WF6 maxResults 在 1 到 20 内截断，满 20 条时仍能判断有后续结果', async () => {
  const provider = new DuckDuckGoFreeSearchProvider({
    fetchImpl: async () => new Response(Array.from({ length: 21 }, (_, i) =>
      `<a class="result__a" href="https://a.example/${i}">${i}</a>`).join('')),
  })
  for (const [maxResults, n] of [[0, 1], [-2, 1], [NaN, 8], [999, 20]]) {
    const out = await provider.search({ query: 'test', maxResults })
    assert.equal(out.sources.length, n)
    assert.equal(out.truncated, true)
  }
})
