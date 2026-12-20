import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createNativeHost } from '../../src/runtime/native/native-host.ts'
import type { NativeLlmRequest, NativeStreamChunk } from '../../src/runtime/native/actor-session.ts'
import { createOwnerQuery } from '../../src/runtime/owner/owner-query.ts'
import { createOwnerMutate } from '../../src/runtime/owner/owner-mutate.ts'
import type { ModelProviders } from '../../src/runtime/providers/model-providers.ts'
import { resolveRouteEndpoints } from '../../src/runtime/providers/route-providers.ts'
import { attachRouteController } from '../../src/runtime/providers/route-controller.ts'
import { createHybridRouter } from '../../src/runtime/providers/hybrid-router.ts'
import { DEFAULT_VOIDIA_CONFIG, type VoidiaConfig } from '../../src/runtime/config/voidia-config.ts'
import { makeTmp } from '../support/tmp.ts'

function rig(dataRoot: string, voidiaConfig?: VoidiaConfig) {
  const host = createNativeHost({ dataRoot, workspace: dataRoot, sandboxBackend: 'local', credentials: { DEEPSEEK_API_KEY: 'original-key' }, ...(voidiaConfig === undefined ? {} : { voidiaConfig }) })
  const get = host.ctx.get as (name: string) => unknown
  const modelProviders = (get('credentials') as { modelProviders: ModelProviders }).modelProviders
  const endpoints = resolveRouteEndpoints({ primaryIsLocal: false, env: {} })
  const hasCloudKey = () => true
  const hybridRouter = createHybridRouter({
    config: { enabled: false, escalateAfterErrors: 3, monthlyCapUsd: 5, localModel: endpoints.localModel, cloudModel: endpoints.cloudModel },
    hasCloudKey,
  })
  const routeController = attachRouteController({ endpoints, hybridRouter, hasCloudKey })
  let selection = { provider: endpoints.cloudProvider, model: endpoints.cloudModel, reasoningEffort: 'low' }
  const agent = { status: 'idle', model: { current: () => selection, select: (next: typeof selection) => { selection = next } } }
  const deps = { currentSessionId: () => 'a', agents: { get: () => agent }, routeController, modelProviders, dataRoot }
  const patches: unknown[] = []
  const mutate = createOwnerMutate({ ...deps, onPatch: p => patches.push(p), onReceipt: (_, r) => patches.push(r) })
  const llm = get('llm') as {
    resolveModelInfo(provider: string, model: string): Promise<{ context?: { contextWindow?: number } } | undefined>
    stream(req: NativeLlmRequest): AsyncIterable<NativeStreamChunk>
  }
  const query = createOwnerQuery({
    ...deps,
    sessionsRoot: '',
    resolveModelWindow: async (provider, model) => (await llm.resolveModelInfo(provider, model))?.context?.contextWindow,
  })
  return {
    connect: (args: Record<string, unknown>) => mutate({ type: 'owner/mutate', id: 'x', op: 'model.connect', args: { sessionId: 'a', ...args } }),
    route: (mode: string) => mutate({ type: 'owner/mutate', id: 'r', op: 'model.route', args: { mode, sessionId: 'a' } }),
    selectProfile: (profile: string) => mutate({ type: 'owner/mutate', id: 's', op: 'model.select', args: { profile } }),
    query: () => query({ type: 'query', id: 'q', what: 'model' }),
    stream: () => llm.stream({ provider: selection.provider, model: selection.model, sessionId: 'a', messages: [{ role: 'user', content: 'test' }] }),
    host, agent, modelProviders, patches, routeController,
    async close() { routeController.dispose(); await host.dispose() },
  }
}

const local = { name: '实验机', baseUrl: 'http://127.0.0.1:8999/v1/', model: 'example/test', contextWindow: 32768 }

test('自定义端点仅切换指定会话，走原生传输，密钥仅驻内存，重启后需重新输入', async () => {
  const tmp = makeTmp('voidia-model-')
  let app = rig(tmp.dir)
  const original = globalThis.fetch
  try {
    const result = await app.connect({ ...local, apiKey: 'test-secret' })
    assert.equal(result.ok, true)
    const { provider, model, reasoningEffort } = app.agent.model.current()
    assert.equal(model, local.model)
    assert.equal(reasoningEffort, 'low')
    assert.equal(app.routeController.snapshot('a').provider, provider)
    assert.equal(app.routeController.isLocalForSession('a'), true)
    assert.equal(app.routeController.isLocalForSession('b'), false)
    const query = await app.query()
    assert.ok(query.ok)
    assert.equal((query.data as { contextWindow: number }).contextWindow, local.contextWindow)
    assert.match(JSON.stringify(query.data), /实验机/)
    assert.doesNotMatch(JSON.stringify([result, query, app.patches, readFileSync(tmp.db('model-providers.json'), 'utf8')]), /test-secret/)
    let called = false
    globalThis.fetch = async (url, init) => {
      called = true
      assert.equal(String(url), 'http://127.0.0.1:8999/v1/chat/completions')
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer test-secret')
      assert.equal(init?.redirect, 'error')
      assert.equal(JSON.parse(String(init?.body)).model, local.model)
      return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
    }
    for await (const _ of app.stream()) { /* drain */ }
    assert.ok(called)
    assert.ok((await app.route('cloud')).ok)
    assert.equal(app.agent.model.current().model, 'deepseek-flash')
    assert.ok((await app.connect({ id: provider })).ok)
    await app.close()
    app = rig(tmp.dir)
    assert.ok(app.modelProviders.list()[0]?.needsKey)
    assert.equal((await app.connect({ id: provider })).ok, false)
    assert.ok((await app.connect({ id: provider, apiKey: 'replacement' })).ok)
    assert.equal(app.modelProviders.list().length, 1)
    assert.ok((await app.connect({ ...local, name: '无认证', baseUrl: 'https://example.test/api/v3' })).ok)
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), 'https://example.test/api/v3/chat/completions')
      assert.equal(new Headers(init?.headers).has('authorization'), false)
      return new Response('original-key', { status: 401 })
    }
    await assert.rejects(async () => {
      for await (const _ of app.stream()) { /* drain */ }
    }, (err: Error) => err.message.includes('401') && !err.message.includes('original-key'))
    assert.ok((await app.route('local')).ok)
    assert.ok(app.routeController.isLocalForSession('a'))
  } finally { globalThis.fetch = original; await app.close(); tmp.cleanup() }
})

test('拒绝危险地址、错会话和回合中切换，云端仍受 local-only 硬闸约束', async () => {
  const tmp = makeTmp('voidia-model-')
  const app = rig(tmp.dir)
  try {
    for (const args of [
      { sessionId: 'b' }, { baseUrl: 'http://remote.test' }, { baseUrl: 'https://key@a.test' },
      { baseUrl: 'https://a.test/?key=a' }, { baseUrl: 'file:///tmp' }, { contextWindow: -1 }, { model: '' },
    ]) assert.equal((await app.connect({ ...local, ...args })).ok, false)
    assert.equal((await app.connect({ ...local, baseUrl: 'https://example.test/test-secret', apiKey: 'test-secret' })).ok, false)
    app.agent.status = 'running'
    assert.equal((await app.connect(local)).ok, false)
    assert.equal((await app.route('local')).ok, false)
    assert.equal(app.patches.length, 0)
    assert.equal(app.modelProviders.list().length, 0)
    app.agent.status = 'idle'
    assert.ok((await app.connect({ ...local, baseUrl: 'https://example.test/v1', apiKey: 'dummy' })).ok)
    app.host.setPrivacyGate(() => true)
    assert.throws(app.stream, /local-only/)
  } finally { await app.close(); tmp.cleanup() }
})

test('显式切回 deepseek 预设会离开自定义服务商', async () => {
  const tmp = makeTmp('voidia-model-')
  const app = rig(tmp.dir)
  try {
    assert.ok((await app.connect({ ...local, apiKey: 'test-secret' })).ok)
    assert.ok(app.agent.model.current().provider.startsWith('custom-'))
    assert.ok((await app.selectProfile('deepseek')).ok)
    assert.equal(app.agent.model.current().provider, 'deepseek-official')
    assert.equal(app.agent.model.current().model, 'deepseek-flash')
    assert.equal(app.routeController.snapshot('a').provider, 'deepseek-official')
    assert.equal(app.routeController.isLocalForSession('a'), false)
  } finally { await app.close(); tmp.cleanup() }
})

test('model 查询报告引擎实际约束后的上下文窗口', async () => {
  const tmp = makeTmp('voidia-model-')
  const app = rig(tmp.dir, structuredClone(DEFAULT_VOIDIA_CONFIG) as VoidiaConfig)
  try {
    assert.ok((await app.connect({
      ...local, name: '大窗口', baseUrl: 'https://example.test/v1', model: 'big-model',
      contextWindow: 2_000_000, apiKey: 'dummy',
    })).ok)
    const result = await app.query()
    assert.ok(result.ok)
    const data = result.data as { contextWindow: number; providers?: Array<{ contextWindow: number }> }
    assert.equal(data.providers?.[0]?.contextWindow, 2_000_000)
    assert.equal(data.contextWindow, 1_000_000)
  } finally { await app.close(); tmp.cleanup() }
})
