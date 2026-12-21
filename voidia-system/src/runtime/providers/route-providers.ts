/**
 * 双端点模型路由 Provider 注册与纯内存密钥/定价解析（S1）。
 *
 * 在不改动 `deepseek-official` 启动主路由、不修改全局 `DEEPSEEK_BASE_URL` 的前提下，
 * 通过 DSH 原生 `registerDeepSeekProvider(ctx, provider, deps)` 注册互补端点：
 * - `voidia-cloud`：DeepSeek 官方 API（1M 上下文，官方单价计费）
 * - `voidia-local`：本机 Strata · Qwen4（512K 上下文，`$0` 计费，占位 key）
 *
 * 凭证纪律：云端 API Key 仅驻留进程内存，绝不写入子进程环境或日志。
 */
import { formatUnknownError } from '../../core/error-text.ts'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveActiveModelPrice, type PriceTable } from '../../cost/index.ts'
import { isLocalLoopbackBaseUrl } from './anthropic-sse-compat.ts'
import { resolveProfile } from './model-profile.ts'
import { isPlaceholderApiKey } from './placeholder-key.ts'
import { readVoidiaEnv } from '../../core/env-compat.ts'

export { isPlaceholderApiKey }

const PUBLIC_BASE_URL = 'https://api.deepseek.com/anthropic'

export interface RouteProviderSpec {
  provider: string
  providerName: string
  baseURL: string
  defaultContextWindow: number
  defaultModelId: string
  supportsVision?: boolean
  resolveKey: () => string | undefined
  missingMsg: string
}

export const VOIDIA_CLOUD_PROVIDER = 'voidia-cloud'
export const VOIDIA_LOCAL_PROVIDER = 'voidia-local'
const PRIMARY_DEEPSEEK_PROVIDER = 'deepseek-official'

export interface ResolveCloudApiKeyOptions {
  dataRoot?: string
  credentials?: Record<string, string | undefined>
  env?: Record<string, string | undefined>
}

/**
 * 纯内存解析真实云端 DeepSeek API Key（拒收本地占位 key）。
 * 优先级：
 * 1. `credentials.VOIDIA_CLOUD_API_KEY` / `env.VOIDIA_CLOUD_API_KEY`
 * 2. `<dataRoot>/secrets/deepseek.key`
 * 3. 非占位符的 `credentials.DEEPSEEK_API_KEY` / `env.DEEPSEEK_API_KEY`
 */
export function resolveCloudApiKey(opts: ResolveCloudApiKeyOptions = {}): string | undefined {
  const env = opts.env ?? process.env
  const explicit = opts.credentials?.VOIDIA_CLOUD_API_KEY ?? readVoidiaEnv(env, 'VOIDIA_CLOUD_API_KEY')
  if (!isPlaceholderApiKey(explicit)) return explicit!.trim()

  if (typeof opts.dataRoot === 'string' && opts.dataRoot.trim() !== '') {
    try {
      const fromFile = readFileSync(join(opts.dataRoot, 'secrets', 'deepseek.key'), 'utf8').trim()
      if (!isPlaceholderApiKey(fromFile)) return fromFile
    } catch { /* 无密钥文件时继续向下回落 */ }
  }

  const credKey = opts.credentials?.DEEPSEEK_API_KEY
  if (!isPlaceholderApiKey(credKey)) return credKey!.trim()

  const envKey = env.DEEPSEEK_API_KEY
  if (!isPlaceholderApiKey(envKey)) return envKey!.trim()

  return undefined
}

export interface RouteEndpoints {
  /** 启动主路由是否指向本地 loopback。 */
  primaryIsLocal: boolean
  localProvider: string
  localModel: string
  localBaseUrl: string
  localContextWindow: number
  cloudProvider: string
  cloudModel: string
  cloudBaseUrl: string
  cloudContextWindow: number
}

export function resolveRouteEndpoints(opts: {
  env?: Record<string, string | undefined>
  primaryIsLocal?: boolean
  localModel?: string
  cloudModel?: string
} = {}): RouteEndpoints {
  const env = opts.env ?? process.env
  const primaryIsLocal = opts.primaryIsLocal ?? isLocalLoopbackBaseUrl(env.DEEPSEEK_BASE_URL)
  const localProfile = resolveProfile('strata')
  const cloudProfile = resolveProfile('deepseek')
  const localBaseUrl = (
    readVoidiaEnv(env, 'VOIDIA_LOCAL_BASE_URL')?.trim()
    || (primaryIsLocal ? env.DEEPSEEK_BASE_URL?.trim() : undefined)
    || localProfile.baseUrl
  )
  const llmModelEnv = readVoidiaEnv(env, 'VOIDIA_LLM_MODEL')?.trim()
  const localModel = opts.localModel?.trim() || readVoidiaEnv(env, 'VOIDIA_LOCAL_MODEL')?.trim() || (primaryIsLocal && llmModelEnv ? llmModelEnv : localProfile.model)
  const cloudModel = opts.cloudModel?.trim() || readVoidiaEnv(env, 'VOIDIA_CLOUD_MODEL')?.trim() || (!primaryIsLocal && llmModelEnv ? llmModelEnv : 'deepseek-flash')

  return {
    primaryIsLocal,
    localProvider: primaryIsLocal ? PRIMARY_DEEPSEEK_PROVIDER : VOIDIA_LOCAL_PROVIDER,
    localModel,
    localBaseUrl,
    localContextWindow: localProfile.contextWindow,
    cloudProvider: primaryIsLocal ? VOIDIA_CLOUD_PROVIDER : PRIMARY_DEEPSEEK_PROVIDER,
    cloudModel,
    cloudBaseUrl: PUBLIC_BASE_URL,
    cloudContextWindow: cloudProfile.contextWindow,
  }
}

/** 按 provider 精确返回单价：本地路由 `$0`，云端路由走官方单价。 */
export function resolvePriceForProvider(
  provider: string | undefined,
  primaryIsLocal: boolean,
  env: NodeJS.ProcessEnv = process.env,
): PriceTable {
  return resolveActiveModelPrice(isLocalProviderRoute(provider, primaryIsLocal), env)
}

export function isLocalProviderRoute(provider: string | undefined, primaryIsLocal: boolean): boolean {
  if (provider === VOIDIA_LOCAL_PROVIDER || provider?.startsWith('custom-local-')) return true
  if (provider === VOIDIA_CLOUD_PROVIDER || provider?.startsWith('custom-cloud-')) return false
  return primaryIsLocal
}

export interface RegisterRouteProvidersResult {
  registered: string[]
}

/**
 * 在已启动的 Cordis `ctx` 上注册互补端点（`voidia-cloud` 与 `voidia-local`）。
 * 始终通过 `ctx.inject(['llm'], ...)` 绑定生命周期，随 `ctx.fiber.dispose()` 自动卸载。
 */
export function registerComplementaryRouteProviders(
  ctx: unknown,
  deps: {
    endpoints: RouteEndpoints
    getCloudApiKey: () => string | undefined
  },
): RegisterRouteProvidersResult {
  const registered: string[] = []
  const c = ctx as {
    get?(n: string): unknown
    registerNativeRouteProvider?(spec: RouteProviderSpec): void
  } | undefined
  if (c?.get?.('llm') === undefined) {
    return { registered }
  }

  const registerOne = (spec: RouteProviderSpec): void => {
    try {
      if (typeof c.registerNativeRouteProvider === 'function') {
        c.registerNativeRouteProvider(spec)
        registered.push(spec.provider)
      }
    } catch (error) {
      console.error(
        `[voidia] route provider ${spec.provider} register failed: ${formatUnknownError(error)}`,
      )
    }
  }

  registerOne({
    provider: VOIDIA_CLOUD_PROVIDER,
    providerName: 'DeepSeek Cloud (Voidia)',
    baseURL: deps.endpoints.cloudBaseUrl,
    defaultContextWindow: deps.endpoints.cloudContextWindow,
    defaultModelId: deps.endpoints.cloudModel,
    supportsVision: true,
    resolveKey: deps.getCloudApiKey,
    missingMsg: 'voidia-cloud: 缺少云端 DeepSeek API Key（请在 secrets/deepseek.key 或 VOIDIA_CLOUD_API_KEY 配置）',
  })

  registerOne({
    provider: VOIDIA_LOCAL_PROVIDER,
    providerName: 'Local Strata · Qwen4 (Voidia)',
    baseURL: deps.endpoints.localBaseUrl,
    defaultContextWindow: deps.endpoints.localContextWindow,
    defaultModelId: deps.endpoints.localModel,
    supportsVision: true,
    resolveKey: () => 'strata-local',
    missingMsg: 'voidia-local: 本地端点凭证不可用',
  })

  return { registered }
}
