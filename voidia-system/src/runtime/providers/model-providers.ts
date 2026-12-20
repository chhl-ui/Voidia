/** Owner-only OpenAI-compatible chat providers. The credentials service owns this
 * catalog. Only validated, non-secret fields are persisted or sent to clients. */
import { createHash } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isLocalLoopbackBaseUrl } from './anthropic-sse-compat.ts'
import type { RouteProviderSpec } from './route-providers.ts'

export interface SavedProvider {
  id: string
  name: string
  baseUrl: string
  model: string
  contextWindow: number
  requiresKey: boolean
}

function invalid(message: string): never {
  throw Object.assign(new Error(message), { code: 'bad-request' })
}

function parseProvider(args: Record<string, unknown>, requiresKey: boolean): SavedProvider {
  const name = typeof args.name === 'string' ? args.name.trim() : ''
  const model = typeof args.model === 'string' ? args.model.trim() : ''
  const raw = typeof args.baseUrl === 'string' ? args.baseUrl.trim() : ''
  const contextWindow = args.contextWindow
  if (!name || name.length > 60 || /[\x00-\x1f\x7f]/.test(name)) invalid('请填写服务商名称，最多 60 个字符')
  if (!/^[a-zA-Z0-9._:/@+-]{1,160}$/.test(model)) invalid('请填写有效的模型 ID')
  if (typeof contextWindow !== 'number' || !Number.isInteger(contextWindow) || contextWindow < 4096 || contextWindow > 10_000_000) {
    invalid('上下文窗口须为 4096 到 10000000 之间的整数')
  }
  const url = URL.parse(raw)
  if (!url || url.href.length > 512 || /[?#\\\s]/.test(raw) || url.username || url.password ||
      (url.protocol !== 'https:' && !isLocalLoopbackBaseUrl(raw))) {
    invalid('填写 HTTPS 接口地址，本机回环地址可用 HTTP。地址中不能带凭据、查询参数或片段')
  }
  const baseUrl = url.href.replace(/\/+$/, '')
  const local = isLocalLoopbackBaseUrl(baseUrl)
  const hash = createHash('sha256').update(JSON.stringify([name, baseUrl, model, contextWindow])).digest('hex')
  const id = (local ? 'custom-local-' : 'custom-cloud-') + hash
  return { id, name, baseUrl, model, contextWindow, requiresKey }
}

export function createModelProviders(dataRoot: string, routes: Map<string, RouteProviderSpec>) {
  const path = join(dataRoot, 'model-providers.json')
  const keys = new Map<string, string>()
  const saved = new Map<string, SavedProvider>()
  let unreadable = false
  try {
    const rows: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!Array.isArray(rows)) invalid('服务商列表格式错误')
    for (const row of rows) {
      const item = parseProvider(row, row.requiresKey === true)
      if (item.id !== row.id) invalid('服务商配置已变化')
      saved.set(item.id, item)
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') { saved.clear(); unreadable = true }
  }

  // The resolver closes over the credential store and ID only, never the request.
  function register({ id, name, baseUrl, contextWindow, model }: SavedProvider) {
    const endpoint = new URL(baseUrl).pathname === '/' || baseUrl.endsWith('/chat/completions')
      ? baseUrl : baseUrl + '/chat/completions'
    routes.set(id, {
      provider: id, providerName: name, baseURL: endpoint, defaultContextWindow: contextWindow,
      defaultModelId: model, supportsVision: false, resolveKey: () => keys.get(id),
      missingMsg: '请重新输入该服务商的 API Key',
    })
  }

  return {
    list() {
      return [...saved.values()].map(row => ({ ...row, needsKey: row.requiresKey && !keys.has(row.id) }))
    },
    connect(args: Record<string, unknown>): SavedProvider {
      if (unreadable) invalid('无法读取 model-providers.json，请检查配置后重启服务')
      const key = typeof args.apiKey === 'string' ? args.apiKey.trim() : ''
      if (args.apiKey !== undefined && (typeof args.apiKey !== 'string' || !/^[!-~]{0,4096}$/.test(key))) invalid('API Key 格式无效')
      const entry = args.id === undefined ? parseProvider(args, !!key)
        : typeof args.id === 'string' ? saved.get(args.id) : undefined
      if (!entry) invalid('服务商不存在，请刷新后重试')
      if (key && [entry.name, entry.baseUrl, entry.model].some(value => value.includes(key))) {
        invalid('密钥只能填在 API Key 栏，请检查地址、名称和模型 ID')
      }
      const prev = saved.get(entry.id)
      const requiresKey = !!key || !!prev?.requiresKey
      if (requiresKey && !key && !keys.has(entry.id)) invalid('请重新输入该服务商的 API Key')
      const item = { ...entry, requiresKey }
      if (!prev || prev.requiresKey !== requiresKey) {
        const next = new Map(saved).set(item.id, item)
        writeFileSync(path + '.tmp', JSON.stringify([...next.values()], null, 2), 'utf8')
        renameSync(path + '.tmp', path)
        saved.set(item.id, item)
      }
      if (key) keys.set(item.id, key)
      register(item)
      return item
    },
    dispose() {
      keys.clear()
      for (const id of saved.keys()) routes.delete(id)
    },
  }
}

export type ModelProviders = ReturnType<typeof createModelProviders>
