/**
 * A0 · DeepSeek-V4.1-Flash-1214 模型适配对齐：
 * - MA1: 官方云预设与背景模型默认 ID 统一为 deepseek-flash（supportsVision=true）
 * - MA2: 云请求体按 /effort 真发 thinking / reasoning_effort（off 真关闭思考）
 * - MA3: 非 DeepSeek 官方端点不携带 DeepSeek 专有字段；官方检测不做前缀/明文伪装
 * - MA4: agentOptions.reasoningEffort 与 model.select 的档位真的进入下一轮 NativeLlmRequest
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createNativeHost } from '../../src/runtime/native/native-host.ts'
import {
  isDeepSeekOfficialBaseUrl,
  isDeepSeekVisionModel,
  streamOpenAiCompatible,
  type OpenAiEndpointConfig,
} from '../../src/runtime/native/llm-transport.ts'
import type { NativeLlmRequest, NativeStreamChunk } from '../../src/runtime/native/actor-session.ts'
import { MODEL_PROFILES, profileEnv, resolveProfile } from '../../src/runtime/providers/model-profile.ts'
import { makeTmp } from '../support/tmp.ts'

function sseBody(): string {
  return [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] })}`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 2 } })}`,
    'data: [DONE]',
    '',
  ].join('\n\n')
}

async function captureBody(
  req: Partial<NativeLlmRequest>,
  endpoint: OpenAiEndpointConfig,
): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> = {}
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    return new Response(sseBody(), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as typeof fetch
  for await (const _chunk of streamOpenAiCompatible(
    { messages: [{ role: 'user', content: 'hi' }], ...req },
    endpoint,
    { fetchImpl, maxRetries: 0, idleTimeoutMs: 5_000 },
  )) {
    // drain the stream
  }
  return body
}

test('MA1 官方云预设默认 deepseek-flash 且声明视觉；背景模型同源', () => {
  const cloud = resolveProfile('deepseek')
  assert.equal(cloud.model, '')
  assert.equal(cloud.supportsVision, true)
  assert.equal(MODEL_PROFILES.find((p) => p.id === 'deepseek')?.supportsVision, true)
  const env = profileEnv(cloud)
  assert.equal(env.VOIDIA_LLM_MODEL, undefined)
  assert.equal(env.VOIDIA_CONSOLIDATE_MODEL, 'deepseek-flash')
  assert.equal(env.VOIDIA_SUMMARY_MODEL, 'deepseek-flash')
  assert.equal(env.VOIDIA_CONSOLIDATE_BASE, 'https://api.deepseek.com/v1')
  assert.equal(isDeepSeekVisionModel('deepseek-flash'), true)
  assert.equal(isDeepSeekVisionModel('deepseek-v4-pro'), false)
  assert.equal(isDeepSeekVisionModel('qwen4-35b-a3b-ud-q4_k_xl'), false)
})

test('MA2 云请求体按 effort 发 thinking / reasoning_effort，off 真关闭思考', async () => {
  const endpoint: OpenAiEndpointConfig = {
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'test-key',
    model: 'deepseek-flash',
    supportsVision: true,
  }
  for (const [effort, expected] of [['low', 'low'], ['medium', 'high'], ['high', 'high'], ['max', 'max']] as const) {
    const body = await captureBody({ reasoningEffort: effort }, endpoint)
    assert.equal(body.model, 'deepseek-flash')
    assert.deepEqual(body.thinking, { type: 'enabled' }, `effort=${effort} 应显式启用思考`)
    assert.equal(body.reasoning_effort, expected, `effort=${effort} 应送到云请求体`)
  }
  const off = await captureBody({ reasoningEffort: 'off' }, endpoint)
  assert.deepEqual(off.thinking, { type: 'disabled' })
  assert.equal('reasoning_effort' in off, false)
})

test('MA3 只有官方 HTTPS DeepSeek 端点才带专有字段', async () => {
  assert.equal(isDeepSeekOfficialBaseUrl('https://api.deepseek.com'), true)
  assert.equal(isDeepSeekOfficialBaseUrl('https://api.deepseek.com/v1'), true)
  assert.equal(isDeepSeekOfficialBaseUrl('http://api.deepseek.com'), false)
  assert.equal(isDeepSeekOfficialBaseUrl('https://api.deepseek.com.evil.test'), false)
  assert.equal(isDeepSeekOfficialBaseUrl('https://example.test/v1'), false)
  const body = await captureBody(
    { reasoningEffort: 'high' },
    { baseUrl: 'https://example.test/v1', apiKey: 'k', model: 'deepseek-flash', supportsVision: true },
  )
  assert.equal('thinking' in body, false)
  assert.equal('reasoning_effort' in body, false)
})

test('MA4 agentOptions.reasoningEffort 与 model.select 的档位进入下一轮请求', { timeout: 30_000 }, async () => {
  const t = makeTmp('voidia-ma4-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })
  const host = createNativeHost({ dataRoot, workspace: ws, sandboxBackend: 'local' })
  try {
    const llm = (host.ctx.get as (name: string) => unknown)('llm') as {
      setTestResponder(fn: (req: NativeLlmRequest) => AsyncIterable<NativeStreamChunk>): void
    }
    const seen: Array<{ model?: string; reasoningEffort?: string }> = []
    llm.setTestResponder((req) => {
      seen.push({ ...(req.model === undefined ? {} : { model: req.model }), ...(req.reasoningEffort === undefined ? {} : { reasoningEffort: req.reasoningEffort }) })
      return (async function* () {
        yield { type: 'text-delta', text: '收到。' }
        yield { type: 'finish', reason: 'stop', usage: { inputTokens: 20, outputTokens: 2 } }
      })()
    })
    const agents = (host.ctx.get as (name: string) => unknown)('agents') as {
      create(opts: {
        sessionId: string
        agentOptions?: { provider?: string; model?: string; reasoningEffort?: string }
      }): Promise<{
        agent: {
          followup(msg: unknown): void
          whenIdle(): Promise<void>
          model?: { select(sel: { provider: string; model: string; reasoningEffort?: string }): void }
        }
        dispose(): Promise<void>
      }>
    }
    const handle = await agents.create({
      sessionId: 'ma4-sess',
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' },
    })
    try {
      handle.agent.followup({ id: 'ma4-r1', content: '测试第一轮' })
      await handle.agent.whenIdle()
      assert.equal(seen[0]?.model, 'deepseek-flash')
      assert.equal(seen[0]?.reasoningEffort, 'low')
      handle.agent.model?.select({ provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' })
      handle.agent.followup({ id: 'ma4-r2', content: '测试第二轮' })
      await handle.agent.whenIdle()
      assert.equal(seen[1]?.reasoningEffort, 'max')
    } finally {
      await handle.dispose()
    }
  } finally {
    t.cleanup()
  }
})
