/**
 * DeepSeek / OpenAI prompt_tokens includes cached tokens. VOIDIA's inputTokens
 * must be the cache-miss remainder (same as DSH), otherwise comparing
 * harnesses and priceOf() double counts the cache-hit part.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { streamOpenAiCompatible, type OpenAiEndpointConfig } from '../../src/runtime/native/llm-transport.ts'
import { OpenAIGenerator } from '../../src/memory/generate.ts'

function sse(usage: Record<string, unknown>): string {
  return [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] })}`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })}`,
    'data: [DONE]',
    '',
  ].join('\n\n')
}

const endpoint: OpenAiEndpointConfig = {
  baseUrl: 'https://example.test/v1',
  apiKey: 'test-key',
  model: 'deepseek-flash',
  supportsVision: false,
}

async function finishUsage(usage: Record<string, unknown>) {
  const fetchImpl = (async () => new Response(sse(usage), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })) as typeof fetch
  let finish: { usage?: unknown } | undefined
  for await (const chunk of streamOpenAiCompatible(
    { messages: [{ role: 'user', content: 'hi' }] },
    endpoint,
    { fetchImpl, maxRetries: 0, idleTimeoutMs: 5_000 },
  )) {
    if (chunk.type === 'finish') finish = chunk
  }
  return finish?.usage
}

test('TA1 DeepSeek/OpenAI prompt_tokens 含缓存时 inputTokens 只保留未命中部分', async () => {
  const usage = await finishUsage({
    prompt_tokens: 100,
    completion_tokens: 5,
    prompt_cache_hit_tokens: 20,
    prompt_cache_miss_tokens: 80,
  })
  assert.deepEqual(usage, { inputTokens: 80, outputTokens: 5, cacheReadTokens: 20 })
  const arith = await finishUsage({ prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 20 } })
  assert.deepEqual(arith, { inputTokens: 80, outputTokens: 5, cacheReadTokens: 20 })
})

test('TA2 memory OpenAIGenerator usage 同样扣除缓存命中，避免 consolidation 重复计价', async () => {
  const fetchImpl = (async () => new Response(JSON.stringify({
    choices: [{ message: { content: 'ok' } }],
    usage: { prompt_tokens: 500, completion_tokens: 100, prompt_cache_hit_tokens: 320 },
  }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch
  const g = new OpenAIGenerator({ fetchImpl })
  assert.deepEqual(await g.generateWithUsage('p'), {
    text: 'ok',
    usage: { inputTokens: 180, outputTokens: 100, cacheReadTokens: 320 },
  })
})
