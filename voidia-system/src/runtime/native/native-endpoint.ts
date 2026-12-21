/**
 * native-host.ts 的 LLM 端点解析：路由提供方 / 默认 DeepSeek 与视觉得以提示探测。
 */
import { isLocalLoopbackBaseUrl } from '../providers/anthropic-sse-compat.ts'
import type { RouteProviderSpec } from '../providers/route-providers.ts'
import {
  isDeepSeekOfficialBaseUrl,
  isDeepSeekVisionModel,
  type OpenAiEndpointConfig,
} from './llm-transport.ts'
import { readVoidiaEnv } from '../../core/env-compat.ts'

export function createNativeEndpointResolver(
  routeProviders: Map<string, RouteProviderSpec>,
  credentials?: { DEEPSEEK_API_KEY?: string },
) {
  const visionProbeCache = new Map<string, boolean>()
  function parseVisionEnvOverride(): boolean | undefined {
    const raw = readVoidiaEnv(process.env, 'VOIDIA_LLM_SUPPORTS_VISION')?.trim().toLowerCase()
    if (raw === '1' || raw === 'true' || raw === 'on') return true
    if (raw === '0' || raw === 'false' || raw === 'off') return false
    return undefined
  }

  function resolveLlmEndpoint(providerName?: string, modelName?: string): OpenAiEndpointConfig {
    const envVision = parseVisionEnvOverride()
    if (providerName && routeProviders.has(providerName)) {
      const spec = routeProviders.get(providerName)!
      const defaultVision = spec.supportsVision ?? isLocalLoopbackBaseUrl(spec.baseURL)
      return {
        baseUrl: spec.baseURL,
        apiKey: spec.resolveKey() ?? '',
        model: modelName || spec.defaultModelId,
        supportsVision: envVision ?? defaultVision,
      }
    }
    if (providerName?.startsWith('custom-')) throw new Error('自定义服务商尚未连接，请重新选择模型')
    const baseUrl = process.env.DEEPSEEK_BASE_URL?.trim() || 'https://api.deepseek.com'
    const apiKey = credentials?.DEEPSEEK_API_KEY ?? process.env.DEEPSEEK_API_KEY ?? ''
    const model = modelName || readVoidiaEnv(process.env, 'VOIDIA_LLM_MODEL')?.trim() || 'deepseek-flash'
    const cloudVision = isDeepSeekOfficialBaseUrl(baseUrl) && isDeepSeekVisionModel(model)
    return {
      baseUrl,
      apiKey,
      model,
      supportsVision: envVision ?? (isLocalLoopbackBaseUrl(baseUrl) || cloudVision),
    }
  }

  async function resolveEndpointVisionSupport(endpoint: OpenAiEndpointConfig): Promise<boolean> {
    const envVision = parseVisionEnvOverride()
    if (envVision !== undefined) return envVision
    if (!endpoint.supportsVision) return false
    if (!isLocalLoopbackBaseUrl(endpoint.baseUrl)) return endpoint.supportsVision
    const cacheKey = `${endpoint.baseUrl.replace(/\/+$/, '')}|${endpoint.model}`
    if (visionProbeCache.has(cacheKey)) return visionProbeCache.get(cacheKey)!
    try {
      const base = endpoint.baseUrl.replace(/\/+$/, '').replace(/\/chat\/completions$/, '').replace(/\/v1$/, '')
      const res = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(2_500) })
      if (res.ok) {
        const json = (await res.json()) as {
          data?: Array<{ id?: string; architecture?: { input_modalities?: unknown } }>
        }
        const entry = json.data?.find((d) => d.id === endpoint.model) ?? json.data?.[0]
        const mods = entry?.architecture?.input_modalities
        if (Array.isArray(mods) && mods.length > 0) {
          const supported = mods.some((m) => typeof m === 'string' && m.toLowerCase() === 'image')
          visionProbeCache.set(cacheKey, supported)
          return supported
        }
      }
    } catch { /* fallback to configured default */ }
    return endpoint.supportsVision
  }
  return { resolveLlmEndpoint, resolveEndpointVisionSupport }
}
