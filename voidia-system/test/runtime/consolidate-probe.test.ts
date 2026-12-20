/**
 * 巩固后端的启动自检（`probeConsolidateBackend`）。
 *
 * ## 为什么需要（2026-11-14 联调实测）
 *
 * `VOIDIA_CONSOLIDATE_BACKEND` 留空时走默认 Ollama 后端，探活打
 * `127.0.0.1:11434/api/version`。Ollama 没起时**没有任何输出**：`mem_turns` 照常增长、
 * `consolidateRules` 照常跑（`cursor_turn_rowid` 跟上），只有 `fact_cursor_turn_rowid`
 * 停在旧位置——事实抽取被 `modelSkips++` 静默跳过。现象是「对话一切正常，但记忆永远
 * 不会变成事实」，只能靠手查水位线才发现（本轮就是这么漏的）。
 *
 * 判据：启动时探一次后端可达性，不可达就打一行**可操作**的警告——点名 backend、URL、
 * 后果（事实抽取静默跳过）、修复方式（改 `VOIDIA_CONSOLIDATE_BACKEND=openai` 指向本地端点）。
 * 探活本身绝不能抛错拖慢/拖垮启动。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  probeConsolidateBackend,
  resolveConsolidateOpenAiTarget,
  resolveSummaryOpenAiTarget,
} from '../../src/runtime/cognition/memory-scheduler.ts'

const failingFetch = (async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof fetch
const okFetch = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch

test('CP1 默认（openai @ 云 DeepSeek）+ 不可达：给出一行可操作警告', async () => {
  const r = await probeConsolidateBackend({ env: {}, fetchImpl: failingFetch })
  assert.equal(r.backend, 'openai')
  assert.equal(r.ok, false)
  assert.match(r.url, /api\.deepseek\.com\/v1\/models$/, `默认应探云 DeepSeek /v1/models：${r.url}`)
  assert.ok(r.warning !== null, '不可达却没给警告——又回到静默跳过')
  assert.match(r.warning, /事实抽取/, `警告没说清后果：${r.warning}`)
  assert.match(r.warning, /静默|跳过/, `警告没说清是静默跳过：${r.warning}`)
  assert.match(r.warning, /VOIDIA_CONSOLIDATE_BASE/, `警告没给修复方式：${r.warning}`)
})

test('CP2 openai + 可达：ok 且无警告，探到 /models', async () => {
  const r = await probeConsolidateBackend({
    env: { VOIDIA_CONSOLIDATE_BASE: 'http://127.0.0.1:8080/v1' },
    fetchImpl: okFetch,
  })
  assert.equal(r.backend, 'openai')
  assert.equal(r.ok, true)
  assert.match(r.url, /8080\/v1\/models$/, `openai 后端应探 ${r.url}`)
  assert.equal(r.warning, null)
})

test('CP3 openai + 不可达：警告点名该 URL', async () => {
  const r = await probeConsolidateBackend({
    env: { VOIDIA_CONSOLIDATE_BASE: 'http://127.0.0.1:9/v1' },
    fetchImpl: failingFetch,
  })
  assert.equal(r.ok, false)
  assert.match(r.warning ?? '', /127\.0\.0\.1:9/, `警告没点名实际探的地址：${r.warning}`)
})

test('CP4 探活不抛：fetch 抛错时函数本身不 reject（自检不能拖垮启动）', async () => {
  await assert.doesNotReject(async () => probeConsolidateBackend({ env: {}, fetchImpl: failingFetch }))
})

test('CP5 超大 timeoutMs 不被压成 1ms（溢出会把自检变成必然失败）', async () => {
  // setTimeout 超过 2^31-1 会被 Node 压成 1 ms。若 timeoutMs=3e9 未 clamp，
  // 下面这个 80 ms 的 fetch 会被当成超时——启动时每天都误报「后端不可达」。
  const slowOk = (async () => {
    await new Promise((r) => setTimeout(r, 80))
    return new Response('{}', { status: 200 })
  }) as unknown as typeof fetch
  const r = await probeConsolidateBackend({ env: {}, fetchImpl: slowOk, timeoutMs: 3_000_000_000 })
  assert.equal(r.ok, true, '80ms 的 fetch 被当成超时了——timeoutMs 溢出成了 1ms')
})

test('CP6 巩固后端跟随主对话本地/云端选择，且自动迁移残留的退役 strata 模型名', async () => {
  // 1) 未设 VOIDIA_CONSOLIDATE_BASE、主对话走云端（默认）时，旧本地模型名迁移到云默认 deepseek-flash。
  const def = await probeConsolidateBackend({
    env: { VOIDIA_CONSOLIDATE_BACKEND: 'openai', VOIDIA_CONSOLIDATE_MODEL: 'qwen3.8-flash-next-iq3_xxs' },
    fetchImpl: okFetch,
  })
  assert.equal(def.url, 'https://api.deepseek.com/v1/models')

  const target1 = resolveConsolidateOpenAiTarget({
    VOIDIA_CONSOLIDATE_BACKEND: 'openai',
    VOIDIA_CONSOLIDATE_MODEL: 'qwen3.8-flash-next-iq3_xxs',
  })
  assert.equal(target1.baseUrl, 'https://api.deepseek.com/v1')
  assert.equal(target1.model, 'deepseek-flash')
  assert.equal(target1.migratedFromStrata, true)

  // 2) 主对话切到本地自定义模型，巩固自动跟随 VOIDIA_LLM_MODEL
  const target2 = resolveConsolidateOpenAiTarget({
    DEEPSEEK_BASE_URL: 'http://127.0.0.1:8080',
    VOIDIA_LLM_MODEL: 'qwen4-35b-a3b-custom',
    VOIDIA_CONSOLIDATE_BACKEND: 'openai',
    VOIDIA_CONSOLIDATE_MODEL: 'qwen3.8-flash-next-iq3_xxs',
  })
  assert.equal(target2.baseUrl, 'http://127.0.0.1:8080/v1')
  assert.equal(target2.model, 'qwen4-35b-a3b-custom')
  assert.equal(target2.migratedFromStrata, true)

  // 3) 若显式配了 VOIDIA_CONSOLIDATE_BASE，则尊重显式模型名不强行迁移
  const legacyExplicit = resolveConsolidateOpenAiTarget({
    VOIDIA_CONSOLIDATE_BACKEND: 'openai',
    VOIDIA_CONSOLIDATE_BASE: 'http://127.0.0.1:8080/v1',
    VOIDIA_CONSOLIDATE_MODEL: 'qwen3.8-flash-next-iq3_xxs',
  })
  assert.equal(legacyExplicit.baseUrl, 'http://127.0.0.1:8080/v1')
  assert.equal(legacyExplicit.model, 'qwen3.8-flash-next-iq3_xxs')
  assert.equal(legacyExplicit.migratedFromStrata, false)

  // 4) 未设 VOIDIA_CONSOLIDATE_* 时也跟随主对话 profile（云/本地）给出确定模型，不再依赖 opt-in env。
  const cloudDefault = resolveConsolidateOpenAiTarget({ DEEPSEEK_BASE_URL: '', VOIDIA_LLM_MODEL: '' })
  assert.equal(cloudDefault.baseUrl, 'https://api.deepseek.com/v1')
  assert.equal(cloudDefault.model, 'deepseek-flash')
  const localDefault = resolveConsolidateOpenAiTarget({
    DEEPSEEK_BASE_URL: 'http://127.0.0.1:8080', VOIDIA_LLM_MODEL: 'qwen4-35b-a3b-ud-q4_k_xl',
  })
  assert.equal(localDefault.baseUrl, 'http://127.0.0.1:8080/v1')
  assert.equal(localDefault.model, 'qwen4-35b-a3b-ud-q4_k_xl')
  // 显式 VOIDIA_CONSOLIDATE_BASE 优先级仍保留（云端主对话也可显式指定本地巩固）。
  const explicitLocal = resolveConsolidateOpenAiTarget({
    VOIDIA_CONSOLIDATE_BASE: 'http://127.0.0.1:8080/v1',
    VOIDIA_CONSOLIDATE_MODEL: 'qwen4-custom',
    VOIDIA_LLM_MODEL: 'deepseek-flash',
  })
  assert.equal(explicitLocal.baseUrl, 'http://127.0.0.1:8080/v1')
  assert.equal(explicitLocal.model, 'qwen4-custom')
})

test('CP7 摘要生成器 resolveSummaryOpenAiTarget 默认云 DeepSeek，跟随本地 profile', () => {
  assert.deepEqual(resolveSummaryOpenAiTarget({}), {
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-flash',
  })
  assert.deepEqual(
    resolveSummaryOpenAiTarget({
      DEEPSEEK_BASE_URL: 'http://127.0.0.1:8080/',
      VOIDIA_LLM_MODEL: 'qwen4-35b-a3b-custom',
    }),
    {
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'qwen4-35b-a3b-custom',
    },
  )
  assert.deepEqual(
    resolveSummaryOpenAiTarget({
      VOIDIA_SUMMARY_BASE: 'http://127.0.0.1:9090/v1/',
      VOIDIA_SUMMARY_MODEL: 'custom-summary',
    }),
    {
      baseUrl: 'http://127.0.0.1:9090/v1',
      model: 'custom-summary',
    },
  )
})

test('CP8 云端巩固探活携带 Bearer；本地端点不带 Authorization', async () => {
  let headers: Record<string, string> | undefined
  const capture = (async (_url: unknown, init?: { headers?: Record<string, string> }) => {
    headers = init && init.headers
    return new Response('{}', { status: 200 })
  }) as unknown as typeof fetch
  const cloud = await probeConsolidateBackend({ env: {}, apiKey: 'sk-test-cloud', fetchImpl: capture })
  assert.equal(cloud.ok, true)
  assert.equal(cloud.url, 'https://api.deepseek.com/v1/models')
  assert.equal(headers && headers.Authorization, 'Bearer sk-test-cloud')
  headers = undefined
  const local = await probeConsolidateBackend({
    env: { VOIDIA_CONSOLIDATE_BASE: 'http://127.0.0.1:8080/v1' },
    apiKey: 'sk-test-cloud',
    fetchImpl: capture,
  })
  assert.equal(local.ok, true)
  assert.equal(headers, undefined, '本地端点不应带云端 Bearer 头')
})
