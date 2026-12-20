import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createBuiltinNativeTools } from '../../src/runtime/native/native-tools.ts'
import { classifyToolKind, extractCallPresentation } from '../../src/runtime/owner/terminal-server.ts'
import { makeTmp } from '../support/tmp.ts'

function setup(t: TestContext, fetchImpl: typeof fetch) {
  const tmp = makeTmp('voidia-native-web-')
  const builtins = createBuiltinNativeTools({
    workspace: tmp.dir, protectedRoots: () => [], sandboxBackend: 'local',
    resolveSandboxMode: () => 'read-only',
    jobs: { register: () => () => {}, list: () => [], kill: () => 'already-finished' },
    web: {
      registerSearchProvider: () => () => {}, fetchReady: async () => true, searchReady: async () => true,
      search: async () => ({ sources: [], truncated: false }),
    },
  })
  t.mock.method(globalThis, 'fetch', fetchImpl)
  t.after(async () => {
    await builtins.dispose()
    tmp.cleanup()
  })
  const tool = builtins.tools.find(tool => tool.name === 'web_fetch')!
  return async (args: Record<string, unknown>, signal?: AbortSignal) => {
    const result = await tool.execute(args, { sessionId: 's-web', cwd: tmp.dir, signal })
    assert.equal(typeof result, 'string')
    return result as string
  }
}

const url = 'https://docs.example/guide/chapter'
const html = (body: string) => new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } })

test('WN1 HTML 优先保留标题、正文和可复核链接，支持显式取源码', async t => {
  const body = `<html><head><title>试验 &amp; 结果</title><style>.noise{}</style></head>
    <body><nav>菜单</nav><script>${'noise'.repeat(8000)}</script>
    <main><h1>主要<b>结论</b></h1><p>温度 &lt; 20 ℃</p>
    <p hidden>不可见</p><a href="../data?q=a&amp;n=2">原始数据</a><a href="javascript:void(0)">更多</a>
    <pre>  print(1)\n  print(2)</pre></main><footer>页脚</footer></body></html>`
  const run = setup(t, async () => html(body))
  const text = await run({ url })
  assert.match(text, /试验 & 结果/)
  assert.match(text, /主要结论/)
  assert.match(text, /温度 < 20 ℃/)
  assert.ok(text.includes('https://docs.example/data?q=a&n=2'))
  assert.ok(text.includes('print(1)\n  print(2)'))
  assert.doesNotMatch(text, /noise|菜单|页脚|<script|javascript:|不可见/)
  assert.match(text, /外部数据/)
  assert.match(await run({ url, format: 'raw' }), /<title>/)
})

test('WN2 同源跳转有界，跨源、含凭据、私网和降级跳转均不发第二次请求', async t => {
  const calls: Array<[string, RequestInit['redirect']]> = []
  let location = '/final'
  const run = setup(t, async (input, init) => {
    calls.push([String(input), init?.redirect])
    return String(input).endsWith('/final') ? html('<p>final text</p>') : Response.redirect(new URL(location, url))
  })
  assert.match(await run({ url }), /https:\/\/docs.example\/final[\s\S]*final text/)
  assert.deepEqual(calls, [[url, 'manual'], ['https://docs.example/final', 'manual']])
  for (location of ['https://other.example/x', 'https://user:pass@docs.example/', 'http://127.0.0.1/', 'http://docs.example/']) {
    calls.length = 0
    await assert.rejects(run({ url }), /redirect|credential|private|跳转|凭据/i)
    assert.equal(calls.length, 1)
  }
  location = '/loop'
  calls.length = 0
  await assert.rejects(run({ url }), /redirect|跳转/i)
  assert.ok(calls.length <= 6)
})

test('WN3 请求前校验 URL，HTTP 错误不回显正文，二进制不作为文字', async t => {
  let count = 0
  const run = setup(t, async () => ++count === 1
    ? new Response('sensitive-upstream-body', { status: 502 })
    : new Response('%PDF-', { headers: { 'content-type': 'application/pdf' } }))
  for (const invalid of ['http://localhost/x', 'https://foo:bar@example.org/', 'file:///C:/test']) {
    await assert.rejects(run({ url: invalid }))
  }
  assert.equal(count, 0)
  await assert.rejects(run({ url }), (err: Error) => /502/.test(err.message) && !/sensitive/.test(err.message))
  await assert.rejects(run({ url }), /application\/pdf/)
})

test('WN4 文本分段有续读位置，分块 UTF-8 不丢字，JSON 默认保持原样', async t => {
  const body = '{"中文":"甲乙丙丁"}'
  const run = setup(t, async () => new Response(new ReadableStream({
    start(c) {
      for (const byte of Buffer.from(body)) c.enqueue(Uint8Array.of(byte))
      c.close()
    },
  }), { headers: { 'content-type': 'application/json' } }))
  assert.equal(await run({ url }), body)
  assert.match(await run({ url, maxChars: 7 }), /^\{"中文":"[\s\S]*start=7/)
  assert.equal(await run({ url, start: 7 }), '甲乙丙丁"}')
})

test('WN5 超出下载上限时取消响应流并如实标记，提前停止零出站', async t => {
  let reads = 0
  let cancelled = false
  const run = setup(t, async () => new Response(new ReadableStream({
    pull(c) {
      if (++reads > 12) c.close()
      else c.enqueue(Buffer.alloc(512 * 1024, 65))
    },
    cancel() { cancelled = true },
  })))
  await assert.rejects(run({ url }, AbortSignal.abort()))
  assert.equal(reads, 0)
  const text = await run({ url })
  assert.equal(cancelled, true)
  assert.ok(reads < 12)
  assert.ok(text.length < 33_000)
  assert.match(text, /下载上限/)
})

test('WN6 所有者工具活动按实际来源展示，标题不复制查询参数或 URL 路径', () => {
  for (const [name, label] of [['web_search', 'DuckDuckGo'], ['web_fetch', 'docs.example'],
    ['voidia_web_search', 'Firecrawl'], ['voidia_web_fetch', 'Firecrawl'], ['voidia_academic_search', 'Crossref']]) {
    const kind = classifyToolKind(name)
    assert.equal(kind, 'web')
    const { title } = extractCallPresentation(name, kind, {
      query: 'private-term', url: url + '?key=sensitive', source: 'crossref',
    })
    assert.ok(title.includes(label))
    assert.doesNotMatch(title, /private-term|sensitive|chapter/)
    if (name === 'voidia_academic_search') assert.doesNotMatch(title, /arXiv/)
  }
})

test('WN7 取消已进入读取阶段的响应时释放流', async t => {
  let cancelled = false
  let started!: () => void
  const ready = new Promise<void>(resolve => { started = resolve })
  const run = setup(t, async () => new Response(new ReadableStream({
    pull() { started() },
    cancel() { cancelled = true },
  }, { highWaterMark: 0 })))
  const ctrl = new AbortController()
  const pending = run({ url }, ctrl.signal)
  await ready
  ctrl.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(cancelled, true)
})
