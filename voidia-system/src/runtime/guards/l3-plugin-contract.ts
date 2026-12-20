/**
 * L3 硬能力插件契约与静态红线扫描器。
 *
 * - 受限插件只能落在 `<dataRoot>/plugins-staging/<id>/<sha256>/`（待审）或 `<dataRoot>/plugins/<id>/`（已批准）；
 * - 扩展工具名强制以 `voidia_ext_` 开头，与内置 45 个 `voidia_*` 工具彻底隔离；
 * - 静态扫描拦截越界 import（`child_process` / `sqlite` / `net` / `http` / `../` 等）与动态执行；
 * - 旧版文件访问 API 仅保留存档兼容，Native 1.0.0 只接收纯计算工具。
 */
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'

export const L3_PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{2,40}$/
export const L3_TOOL_NAME_PREFIX = 'voidia_ext_'
const L3_TOOL_NAME_RE = /^voidia_ext_[a-z0-9_]{2,48}$/
const CAPABILITY_RE = /^[a-z0-9.:_-]{2,64}$/

const ALLOWED_L3_NODE_BUILTINS: ReadonlySet<string> = new Set([
  'node:fs',
  'node:fs/promises',
  'node:path',
  'node:crypto',
  'node:url',
  'node:util',
  'node:buffer',
  'node:stream',
  'node:zlib',
  'node:assert',
  'node:assert/strict',
  'node:test',
])

const FORBIDDEN_MODULES: ReadonlySet<string> = new Set([
  'child_process',
  'node:child_process',
  'worker_threads',
  'node:worker_threads',
  'vm',
  'node:vm',
  'sqlite',
  'node:sqlite',
  'inspector',
  'node:inspector',
  'cluster',
  'node:cluster',
  'dgram',
  'node:dgram',
  'net',
  'node:net',
  'tls',
  'node:tls',
  'http',
  'node:http',
  'https',
  'node:https',
  'http2',
  'node:http2',
])

export const PLUGIN_API_VERSION = '1.0.0'
export interface L3PluginManifest {
  apiVersion?: typeof PLUGIN_API_VERSION
  testSha256?: string
  parameters?: Record<string, unknown>
  id: string
  name: string
  version: string
  description: string
  entryPoint: string
  toolName: string
  capabilities: string[]
}

export interface L3PluginApi {
  readonly workspace: string
  resolveWorkspacePath(relOrAbsPath: string): string
}

export interface L3ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  execute(args: Record<string, unknown>): Promise<unknown> | unknown
}

export function l3StagingRoot(dataRoot: string): string {
  return join(resolve(dataRoot), 'plugins-staging')
}

export function l3ManagedRoot(dataRoot: string): string {
  return join(resolve(dataRoot), 'plugins')
}

export function l3PluginDir(root: string, pluginId: string): string {
  if (!L3_PLUGIN_ID_RE.test(pluginId)) {
    throw new Error(`l3-plugin: invalid pluginId '${pluginId}' (expected ${L3_PLUGIN_ID_RE.source})`)
  }
  return join(resolve(root), pluginId)
}

export function validateL3PluginManifest(
  raw: unknown,
): { ok: true; manifest: L3PluginManifest } | { ok: false; error: string } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'manifest must be a JSON object' }
  }
  const obj = raw as Record<string, unknown>
  const id = typeof obj.id === 'string' ? obj.id.trim() : ''
  if (!L3_PLUGIN_ID_RE.test(id)) {
    return { ok: false, error: `manifest.id invalid: '${id}'` }
  }
  const name = typeof obj.name === 'string' ? obj.name.trim() : ''
  if (name === '') return { ok: false, error: 'manifest.name must be non-empty' }
  const version = typeof obj.version === 'string' ? obj.version.trim() : ''
  if (version === '') return { ok: false, error: 'manifest.version must be non-empty' }
  const description = typeof obj.description === 'string' ? obj.description.trim() : ''
  if (description === '') return { ok: false, error: 'manifest.description must be non-empty' }
  const entryPoint = typeof obj.entryPoint === 'string' ? obj.entryPoint.trim() : ''
  if (entryPoint !== 'index.ts') {
    return { ok: false, error: `manifest.entryPoint must be 'index.ts', got '${entryPoint}'` }
  }
  const toolName = typeof obj.toolName === 'string' ? obj.toolName.trim() : ''
  if (!L3_TOOL_NAME_RE.test(toolName)) {
    return { ok: false, error: `manifest.toolName must match ${L3_TOOL_NAME_RE.source}, got '${toolName}'` }
  }
  if (!Array.isArray(obj.capabilities) || obj.capabilities.length === 0) {
    return { ok: false, error: 'manifest.capabilities must be a non-empty string array' }
  }
  const capabilities: string[] = []
  for (const cap of obj.capabilities) {
    if (typeof cap !== 'string' || !CAPABILITY_RE.test(cap.trim())) {
      return { ok: false, error: `manifest.capabilities contains invalid entry: '${String(cap)}'` }
    }
    capabilities.push(cap.trim())
  }
  const manifest: L3PluginManifest = { id, name, version, description, entryPoint, toolName, capabilities }
  if (obj.apiVersion !== undefined) {
    if (name.length > 100 || description.length > 1024) return { ok: false, error: 'plugin name or description too long' }
    if (obj.apiVersion !== PLUGIN_API_VERSION) return { ok: false, error: 'unsupported plugin apiVersion' }
    if (!/^\d+\.\d+\.\d+$/.test(version)) return { ok: false, error: 'version must be MAJOR.MINOR.PATCH' }
    if (capabilities.length !== 1 || capabilities[0] !== 'compute') return { ok: false, error: 'only compute is supported' }
    manifest.apiVersion = PLUGIN_API_VERSION
    if (obj.testSha256 !== undefined) {
      if (typeof obj.testSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(obj.testSha256)) return { ok: false, error: 'invalid testSha256' }
      manifest.testSha256 = obj.testSha256
    }
    if (obj.parameters !== undefined) {
      if (!isPluginSchema(obj.parameters)) return { ok: false, error: 'invalid plugin parameters' }
      manifest.parameters = obj.parameters
    }
  }
  return {
    ok: true,
    manifest,
  }
}

export function isPluginSchema(value: unknown): value is Record<string, unknown> {
  // Only bounded, self-contained input schemas are sent to providers. Never resolve external references.
  function valid(node: unknown, depth: number): boolean {
    if (!node || Array.isArray(node) || typeof node !== 'object' || depth > 8) return false
    const s = node as Record<string, unknown>
    if (Object.keys(s).some(k => k.startsWith('$'))) return false
    if (s.description !== undefined && typeof s.description !== 'string') return false
    if (s.enum !== undefined && (!Array.isArray(s.enum) || s.enum.length === 0)) return false
    if (s.type === 'array') return depth > 0 && valid(s.items, depth + 1)
    if (s.type !== 'object') return depth > 0 && typeof s.type === 'string' && ['number', 'integer', 'boolean', 'string', 'null'].includes(s.type)
    const props = s.properties
    if (!props || typeof props !== 'object' || Array.isArray(props)) return false
    if (s.required !== undefined && (!Array.isArray(s.required)
      || !s.required.every(k => typeof k === 'string' && Object.hasOwn(props, k)))) return false
    return Object.values(props).every(child => valid(child, depth + 1))
  }
  return valid(value, 0) && JSON.stringify(value).length <= 12_000
}

export function scanL3PluginSource(
  code: string,
  opts?: { isTest?: boolean },
): { ok: boolean; violations: string[] } {
  const violations: string[] = []
  const normalized = code.replace(/\r\n/g, '\n')

  const staticImportRe = /(?:^|\n)\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g
  const dynamicImportRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  const requireRe = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g

  const checkSpecifier = (spec: string): void => {
    const trimmed = spec.trim()
    if (FORBIDDEN_MODULES.has(trimmed)) {
      violations.push(`forbidden module import: '${trimmed}'`)
      return
    }
    if (trimmed.startsWith('..')) {
      violations.push(`parent directory import forbidden: '${trimmed}'`)
      return
    }
    if (trimmed.startsWith('./')) {
      return
    }
    if (!ALLOWED_L3_NODE_BUILTINS.has(trimmed)) {
      if (opts?.isTest === true && trimmed === 'node:os') {
        return
      }
      violations.push(`non-allowlisted module import: '${trimmed}'`)
      return
    }
    if (opts?.isTest !== true && (trimmed === 'node:test' || trimmed === 'node:assert' || trimmed === 'node:assert/strict')) {
      violations.push(`test-only module '${trimmed}' forbidden in plugin entryPoint`)
    }
  }

  for (const re of [staticImportRe, dynamicImportRe, requireRe]) {
    let m: RegExpExecArray | null
    while ((m = re.exec(normalized)) !== null) {
      checkSpecifier(m[1]!)
    }
  }

  // Reject dynamic import(variable) or createRequire
  if (/\bimport\s*\(\s*(?!['"])/.test(normalized)) {
    violations.push('dynamic import() with non-literal specifier is forbidden')
  }
  if (/\bcreateRequire\b/.test(normalized)) {
    violations.push('createRequire is forbidden')
  }
  if (/\beval\s*\(/.test(normalized)) {
    violations.push('eval() is forbidden')
  }
  if (/\bnew\s+Function\b/.test(normalized)) {
    violations.push('new Function() is forbidden')
  }
  if (/\bprocess\.exit\b/.test(normalized)) {
    violations.push('process.exit is forbidden')
  }
  if (/\bprocess\.kill\b/.test(normalized)) {
    violations.push('process.kill is forbidden')
  }
  if (/\bprocess\.dlopen\b/.test(normalized)) {
    violations.push('process.dlopen is forbidden')
  }
  if (/\bprocess\.env\s*[.=[\]]/.test(normalized)) {
    violations.push('process.env access/mutation is forbidden')
  }

  return { ok: violations.length === 0, violations }
}

export function pluginTestHash(source: string): string {
  return createHash('sha256').update(source).digest('hex')
}

export function computeL3PluginSha256(manifestRaw: string, indexSource: string): string {
  const m = manifestRaw.replace(/\r\n/g, '\n')
  const s = indexSource.replace(/\r\n/g, '\n')
  return createHash('sha256')
    .update('manifest.json\0')
    .update(m)
    .update('\0index.ts\0')
    .update(s)
    .digest('hex')
}
