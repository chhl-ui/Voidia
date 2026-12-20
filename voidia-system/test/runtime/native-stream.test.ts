import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ReadableStream } from 'node:stream/web'
import { streamOpenAiCompatible } from '../../src/runtime/native/llm-transport.ts'
import type { NativeStreamChunk } from '../../src/runtime/native/actor-session.ts'

const endpoint = { baseUrl: 'https://example.test/v1', apiKey: '', model: 'script' }
const event = (data: unknown) => 'data: ' + JSON.stringify(data) + '\r\n\r\n'
const choice = (delta: object, finish_reason: string | null = null) => event({ choices: [{ delta, finish_reason }] })
const done = 'data: [DONE]\r\n\r\n'
const text = choice({ content: '你好' }, 'stop')
const usage = event({ choices: [], usage: { prompt_tokens: 30, completion_tokens: 2, prompt_cache_hit_tokens: 10 } })
const write = { index: 0, id: 'a', function: { name: 'write', arguments: '{}' } }

function stream(fetchImpl: typeof fetch, maxRetries = 0) {
  return streamOpenAiCompatible({ messages: [] }, endpoint, {
    fetchImpl, maxRetries, idleTimeoutMs: 100, retryBaseMs: 1, retryMaxMs: 2,
  })
}

async function read(chunks: AsyncIterable<NativeStreamChunk>) {
  const out: NativeStreamChunk[] = []
  for await (const chunk of chunks) out.push(chunk)
  return out
}

test('NS1 [DONE] ends a live body, ignores trailing data and releases the reader', async t => {
  let cancelled = false
  // Keep the old reader bounded even if it tries to read beyond the terminator.
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from(text + usage + done + choice({ tool_calls: [write] }, 'tool_calls')))
      const fallback = setTimeout(() => controller.close(), 500)
      t.after(() => clearTimeout(fallback))
    },
    cancel() { cancelled = true },
  })
  assert.deepEqual(await read(stream(async () => new Response(body))), [
    { type: 'text-delta', text: '你好' },
    { type: 'finish', reason: 'stop', usage: { inputTokens: 20, outputTokens: 2, cacheReadTokens: 10 } },
  ])
  assert.ok(cancelled)
  assert.ok(!body.locked)
})

test('NS2 a complete final line survives UTF-8 splits, CRLF and EOF without a newline', async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of Buffer.from(': heartbeat\r\n' + text + usage.trimEnd())) {
        controller.enqueue(Uint8Array.of(byte))
      }
      controller.close()
    },
  })
  const chunks = await read(stream(async () => new Response(body)))
  assert.equal(chunks[0]?.text, '你好')
  assert.deepEqual(chunks.at(-1)?.usage, { inputTokens: 20, outputTokens: 2, cacheReadTokens: 10 })
})

test('NS3 broken frames, conflicting tool slots and missing or duplicate finishes cannot publish calls', async () => {
  const start = choice({ tool_calls: [write] })
  const finish = choice({}, 'tool_calls')
  for (const wire of [
    start + 'data: {bad json}\n\n' + finish,
    start + event({ error: { message: 'sensitive provider detail' } }) + finish,
    start + finish + text,
    start + done + finish,
    start + choice({ tool_calls: [{ index: 0, id: 'different', function: {} }] }) + finish,
    start + choice({ tool_calls: [{ index: 1, function: { name: 'counter', arguments: [] } }] }) + finish,
  ]) {
    const emitted: NativeStreamChunk[] = []
    await assert.rejects(async () => {
      for await (const chunk of stream(async () => new Response(wire + done))) emitted.push(chunk)
    }, (err: Error) => !err.message.includes('sensitive provider detail'))
    assert.deepEqual(emitted, [])
  }
})

test('NS4 consumer exit cancels a still open response', async () => {
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(Buffer.from(choice({ content: 'part' }))) },
    cancel() { cancelled = true },
  })
  for await (const chunk of stream(async () => new Response(body))) {
    assert.equal(chunk.text, 'part')
    break
  }
  assert.ok(cancelled)
  assert.ok(!body.locked)
})

test('NS5 HTTP failures do not wait for an unbounded error body', async t => {
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from('sensitive provider detail'))
      const fallback = setTimeout(() => controller.close(), 300)
      t.after(() => clearTimeout(fallback))
    },
    cancel() { cancelled = true },
  })
  await assert.rejects(read(stream(async () => new Response(body, { status: 401 }))), /HTTP 401/)
  assert.ok(cancelled)
})

test('NS6 buffered tool fragments or usage prevent a silent second request after transport failure', async t => {
  const keepAlive = setTimeout(() => {}, 2000)
  t.after(() => clearTimeout(keepAlive))
  for (const first of [choice({ tool_calls: [write] }), usage]) {
    let requests = 0
    const result = read(stream(async () => {
      requests++
      let sent = false
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) controller.error(new TypeError('socket closed'))
          else controller.enqueue(Buffer.from(first))
          sent = true
        },
      }))
    }, 1))
    if (first === usage) {
      assert.deepEqual(await result, [{ type: 'finish', reason: 'error', usage: { inputTokens: 20, outputTokens: 2, cacheReadTokens: 10 } }])
    } else await assert.rejects(result)
    assert.equal(requests, 1)
  }
})

test('NS7 interleaved tool fragments assemble in slot order with late ids and split JSON', async () => {
  const wire = choice({ tool_calls: [
    { index: 1, function: { name: 're', arguments: '{"path":' } },
    { index: 0, id: 'a', function: { name: 'counter', arguments: '{}' } },
  ] }) + choice({ tool_calls: [{ index: 1, id: 'b', function: { name: 'ad', arguments: '"a.txt"}' } }] }, 'tool_calls') + done
  assert.deepEqual(await read(stream(async () => new Response(wire))), [
    { type: 'tool-call', callId: 'a', name: 'counter', arguments: {} },
    { type: 'tool-call', callId: 'b', name: 'read', arguments: { path: 'a.txt' } },
    { type: 'finish', reason: 'tool_calls' },
  ])
})

test('NS8 abort between two events in one network chunk suppresses the buffered tail', async () => {
  const stop = new AbortController()
  const seen: NativeStreamChunk[] = []
  const wire = choice({ content: 'first' }) + choice({ content: 'late' }) + text + done
  const chunks = streamOpenAiCompatible({ messages: [], signal: stop.signal }, endpoint, {
    fetchImpl: async () => new Response(wire),
  })
  await assert.rejects(async () => {
    for await (const chunk of chunks) {
      seen.push(chunk)
      stop.abort()
    }
  }, { name: 'AbortError' })
  assert.deepEqual(seen, [{ type: 'text-delta', text: 'first' }])
})

test('NS9 non-JSON keepalives are skipped while payload-shaped lines stay fatal', async () => {
  const wire = 'data: ping\r\n\r\n' + choice({ content: 'ok' }, 'stop') + 'data: keep-alive\r\n\r\n' + done
  assert.deepEqual(await read(stream(async () => new Response(wire))), [
    { type: 'text-delta', text: 'ok' },
    { type: 'finish', reason: 'stop' },
  ])
  const broken = stream(async () => new Response('data: ping\r\n\r\ndata: {bad\r\n\r\n' + done))
  await assert.rejects(read(broken), /invalid native stream data/)
})

test('NS10 HTTP errors surface only a bounded structured provider message', async () => {
  const structured = new Response(JSON.stringify({ error: { message: 'model  not\nfound' } }), { status: 400 })
  await assert.rejects(read(stream(async () => structured)), /HTTP 400: model not found/)

  let cancelled = false
  const opaque = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(Buffer.from('opaque provider detail')) },
    cancel() { cancelled = true },
  })
  await assert.rejects(
    read(stream(async () => new Response(opaque, { status: 400 }))),
    (err: Error) => err.message === 'native llm HTTP 400',
  )
  assert.ok(cancelled)
})
