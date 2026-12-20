/**
 * `probeConsolidateBackend` 的边界用例——补 `consolidate-probe.test.ts` 主路径
 * 没钉住的约定：尾斜杠归一、非 2xx 也算不可达、超时走 AbortController 且不 reject、
 * 统一走 OpenAI 兼容端点（忽略历史 VOIDIA_CONSOLIDATE_BACKEND 残留）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { probeConsolidateBackend } from '../../src/runtime/cognition/memory-scheduler.ts'

const failingFetch = (async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof fetch
const okFetch = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch
const statusFetch = (code: number) => (async () => new Response('{}', { status: code })) as unknown as typeof fetch

test('CPB1 尾斜杠归一：拼出的 URL 不出现双斜杠', async () => {
  const explicit = await probeConsolidateBackend({
    env: { VOIDIA_CONSOLIDATE_BASE: 'http://127.0.0.1:8080/v1//' },
    fetchImpl: failingFetch,
  })
  assert.equal(explicit.url, 'http://127.0.0.1:8080/v1/models')

  const fromLocal = await probeConsolidateBackend({
    env: { DEEPSEEK_BASE_URL: 'http://127.0.0.1:8080/' },
    fetchImpl: failingFetch,
  })
  assert.equal(fromLocal.url, 'http://127.0.0.1:8080/v1/models')
})

test('CPB2 非 2xx 算不可达：给警告而不是当成可用', async () => {
  const r = await probeConsolidateBackend({ env: {}, fetchImpl: statusFetch(503) })
  assert.equal(r.ok, false)
  assert.match(r.warning ?? '', /api\.deepseek\.com\/v1\/models/, `警告没点名实际探的地址：${r.warning}`)
})

test('CPB3 超时算不可达且不 reject（AbortController 生效）', async () => {
  const hangFetch = ((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
  })) as unknown as typeof fetch
  const r = await probeConsolidateBackend({ env: {}, fetchImpl: hangFetch, timeoutMs: 20 })
  assert.equal(r.ok, false)
  assert.ok(r.warning !== null, '超时后仍无警告——又回到静默跳过')
})

test('CPB4 统一走 OpenAI 兼容端点：无论旧环境变量如何设置均探 /v1/models', async () => {
  for (const raw of ['OpenAI', 'openai ', '', 'ollama']) {
    const r = await probeConsolidateBackend({
      env: { VOIDIA_CONSOLIDATE_BACKEND: raw },
      fetchImpl: okFetch,
    })
    assert.equal(r.backend, 'openai')
    assert.match(r.url, /api\.deepseek\.com\/v1\/models$/, `URL 应指向默认云 DeepSeek 端点：${r.url}`)
  }
})

test('CPB5 可达时 warning 严格为 null', async () => {
  const r = await probeConsolidateBackend({
    env: { VOIDIA_CONSOLIDATE_BASE: 'http://127.0.0.1:8080/v1' },
    fetchImpl: okFetch,
  })
  assert.equal(r.ok, true)
  assert.equal(r.warning, null)
})
