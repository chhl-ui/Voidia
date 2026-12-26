/**
 * 空想（Voidia）单一强类型配置源（M2-4a，零外部依赖、大声失败）。
 *
 * 加载优先级（低 → 高）：
 * 1. `DEFAULT_VOIDIA_CONFIG`（代码内强类型默认值）；
 * 2. `<dataRoot>/voidia.config.json`（或 `VOIDIA_CONFIG_PATH` 指定的 JSON 文件）；
 * 3. 显式保留的应急环境变量覆层（`VOIDIA_ENGINE`、`VOIDIA_LLM_MODEL`、`DSH_CONTEXT_WINDOW`、
 *    `VOIDIA_COMPACT_*`、`VOIDIA_NATIVE_COMPACT`、`VOIDIA_NATIVE_PREFIX_STABILIZE`、`VOIDIA_SCAFFOLDS` 等）。
 *
 * 纪律（借鉴 opencode / pi-mono 严格 decode 原则）：
 * - 任何未知顶层键、未知节内键、类型错误或越界数值一律抛出带精确路径的 `VoidiaConfigError`（大声失败，绝不静默兜底）；
 * - 配置文件不存在时安全沿用默认值 + 应急环境变量。
 */
import { formatUnknownError } from '../../core/error-text.ts'
import { isBuiltinPlugin, type BuiltinPluginId } from './plugin-catalog.ts'
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { readVoidiaEnv, resolveVoidiaConfigPath } from '../../core/env-compat.ts'

export class VoidiaConfigError extends Error {
  readonly path: string
  constructor(path: string, detail: string) {
    super(`voidia.config invalid at ${path}: ${detail}`)
    this.name = 'VoidiaConfigError'
    this.path = path
  }
}

export interface VoidiaScaffoldsConfig {
  /** 总开关：设为 false 时一键关闭全部可卸载代际拐杖（供模型升级对照组实验）。 */
  enabled: boolean
  taskWorkbench: boolean
  epistemicContract: boolean
  loopHint: boolean
  runtimeMeter: boolean
  harnessTier: 'guided' | 'thin'
}

export interface VoidiaPermissionsConfig {
  defaultMode: 'plan' | 'standard' | 'auto' | 'host-full'
  net: {
    allowHosts: readonly string[]
    allowPublicReadInAuto: boolean
    taintOnWebHit: boolean
  }
  rules: readonly unknown[]
  /** 额外受保护根（绝对路径）；dataRoot 始终受保护。用于隔离试验与受保护材料。 */
  protectedRoots: readonly string[]
}

export interface VoidiaToolsConfig {
  surface: 'auto' | 'guided' | 'lean' | 'full' | 'ondemand'
  disabledGroups: readonly BuiltinPluginId[]
  computerUse: { enabled: boolean }
  hostBridges: {
    zemaxReadonly: { legacyConfigFallback: boolean; enabled?: boolean }
    zemaxDesign: { legacyConfigFallback: boolean; enabled?: boolean; allowRun?: boolean }
  }
}

export interface VoidiaConfig {
  permissions: VoidiaPermissionsConfig
  tools: VoidiaToolsConfig
  plugins: { disabled: readonly BuiltinPluginId[] }
  computerUse: { enabled: boolean }
  engine: {
    mode: 'native'
    /** Per-turn model-attempt hard cap. It is a safety backstop, not a quality budget. */
    maxAttempts: number
  }
  model: {
    modelId: string
    contextWindow: number
  }
  compaction: {
    enabled: boolean
    thresholdRatio: number
    maxOutputTokens: number
    headroomRatio: number
    headroomTokens?: number
    keepRecentTokens?: number
  }
  context: {
    prefixStabilize: boolean
    ephemeralTail: boolean
    ephemeralCoalesce: boolean
    advisoryMaxTokens: number
    memoryInjectLimit: number
    factQuota: number
  }
  sandbox: {
    backend: 'local' | 'appcontainer'
    /** Extra absolute toolchain directories appended to the pwsh sandbox PATH. */
    toolchainPaths: string[]
  }
  privacy: {
    defaultEpisodeTier: 'private' | 'benchmark'
    /** L0 `local-only` 根目录；命中读取/扫描后会话单调锁定，禁止非回环云端出境。 */
    localOnlyRoots: string[]
  }
  proactive: {
    enabled: boolean
    usePersonaPace: boolean
    taskReminderHours: number
  }
  scaffolds: VoidiaScaffoldsConfig
}

export const DEFAULT_VOIDIA_CONFIG: Readonly<VoidiaConfig> = Object.freeze({
  permissions: Object.freeze({
    defaultMode: 'standard' as const,
    net: Object.freeze({
      allowHosts: Object.freeze([
        'api.firecrawl.dev',
        'export.arxiv.org',
        'api.crossref.org',
      ]) as unknown as string[],
      allowPublicReadInAuto: false,
      taintOnWebHit: false,
    }),
    rules: Object.freeze([]) as unknown as unknown[],
    protectedRoots: Object.freeze([]) as unknown as string[],
  }),
  tools: Object.freeze({
    surface: 'auto' as const,
    disabledGroups: Object.freeze([]) as unknown as BuiltinPluginId[],
    computerUse: Object.freeze({ enabled: false }),
    hostBridges: Object.freeze({
      zemaxReadonly: Object.freeze({ legacyConfigFallback: true }),
      zemaxDesign: Object.freeze({ legacyConfigFallback: true }),
    }),
  }),
  plugins: Object.freeze({ disabled: Object.freeze([]) }),
  computerUse: Object.freeze({ enabled: false }),
  engine: Object.freeze({
    mode: 'native',
    maxAttempts: 32,
  }),
  model: Object.freeze({
    modelId: 'deepseek-flash',
    contextWindow: 1_000_000,
  }),
  compaction: Object.freeze({
    enabled: true,
    thresholdRatio: 0.8,
    maxOutputTokens: 16_384,
    headroomRatio: 1 / 16,
  }),
  context: Object.freeze({
    prefixStabilize: true,
    ephemeralTail: true,
    ephemeralCoalesce: true,
    advisoryMaxTokens: 800,
    memoryInjectLimit: 5,
    factQuota: 2,
  }),
  sandbox: Object.freeze({
    backend: 'local',
    toolchainPaths: Object.freeze([]) as unknown as string[],
  }),
  privacy: Object.freeze({
    defaultEpisodeTier: 'private',
    localOnlyRoots: Object.freeze([]) as unknown as string[],
  }),
  proactive: Object.freeze({
    enabled: true,
    usePersonaPace: true,
    taskReminderHours: 2,
  }),
  scaffolds: Object.freeze({
    enabled: true,
    taskWorkbench: true,
    epistemicContract: true,
    loopHint: true,
    runtimeMeter: true,
    harnessTier: 'guided',
  }),
})

export interface ResolvedVoidiaConfig {
  readonly config: VoidiaConfig
  readonly sourcePath?: string
  readonly envOverrides: readonly string[]
}

const TOP_KEYS = new Set(['$schema', 'plugins', 'engine', 'model', 'compaction', 'context', 'sandbox', 'privacy', 'proactive', 'scaffolds', 'computerUse', 'permissions', 'tools'])
const SECTION_KEYS: Record<string, ReadonlySet<string>> = {
  permissions: new Set(['defaultMode', 'net', 'rules', 'protectedRoots']),
  tools: new Set(['surface', 'disabledGroups', 'computerUse', 'hostBridges']),
  plugins: new Set(['disabled']),
  computerUse: new Set(['enabled']),
  engine: new Set(['mode', 'maxAttempts']),
  // 旧配置兼容：以下 4 个字段已从运行时 schema / 示例移除，但读入时仍接受并忽略，
  // 避免既有 `<dataRoot>/voidia.config.json` 在升级后因 unknown key 直接拒绝启动。
  model: new Set(['modelId', 'contextWindow', 'profile', 'localAutostart']),
  compaction: new Set(['enabled', 'thresholdRatio', 'maxOutputTokens', 'headroomRatio', 'headroomTokens', 'keepRecentTokens']),
  context: new Set(['prefixStabilize', 'ephemeralTail', 'ephemeralCoalesce', 'advisoryMaxTokens', 'memoryInjectLimit', 'factQuota']),
  sandbox: new Set(['backend', 'pwshMode', 'toolchainPaths']),
  privacy: new Set(['defaultEpisodeTier', 'localOnlyRoots', 'enforceLocalOnlyEgress']),
  proactive: new Set(['enabled', 'usePersonaPace', 'taskReminderHours']),
  scaffolds: new Set(['enabled', 'taskWorkbench', 'epistemicContract', 'loopHint', 'runtimeMeter', 'harnessTier']),
}

function assertPlainObject(val: unknown, path: string): Record<string, unknown> {
  if (typeof val !== 'object' || val === null || Array.isArray(val)) {
    throw new VoidiaConfigError(path, 'must be a JSON object')
  }
  return val as Record<string, unknown>
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, path: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new VoidiaConfigError(path === '$' ? key : `${path}.${key}`, `unknown configuration key "${key}"`)
    }
  }
}

function readBool(obj: Record<string, unknown>, key: string, fallback: boolean, path: string): boolean {
  if (obj[key] === undefined) return fallback
  if (typeof obj[key] !== 'boolean') throw new VoidiaConfigError(`${path}.${key}`, 'must be a boolean')
  return obj[key] as boolean
}

function readString(obj: Record<string, unknown>, key: string, fallback: string, path: string): string {
  if (obj[key] === undefined) return fallback
  if (typeof obj[key] !== 'string' || (obj[key] as string).trim() === '') {
    throw new VoidiaConfigError(`${path}.${key}`, 'must be a non-empty string')
  }
  return (obj[key] as string).trim()
}

function readStringArray(
  obj: Record<string, unknown>,
  key: string,
  fallback: readonly string[],
  path: string,
): string[] {
  if (obj[key] === undefined) return [...fallback]
  if (!Array.isArray(obj[key])) throw new VoidiaConfigError(`${path}.${key}`, 'must be a string array')
  const out: string[] = []
  for (const item of obj[key] as unknown[]) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new VoidiaConfigError(`${path}.${key}`, 'must contain non-empty strings only')
    }
    const trimmed = item.trim()
    if (!out.includes(trimmed)) out.push(trimmed)
  }
  return out
}

function readAbsolutePathArray(
  obj: Record<string, unknown>,
  key: string,
  fallback: readonly string[],
  path: string,
): string[] {
  const out = readStringArray(obj, key, fallback, path)
  for (const item of out) {
    if (!isAbsolute(item)) {
      throw new VoidiaConfigError(`${path}.${key}`, `must contain absolute paths only: ${item}`)
    }
  }
  return out
}

function readEnum<T extends string>(obj: Record<string, unknown>, key: string, allowed: readonly T[], fallback: T, path: string): T {
  if (obj[key] === undefined) return fallback
  if (typeof obj[key] !== 'string' || !allowed.includes(obj[key] as T)) {
    throw new VoidiaConfigError(`${path}.${key}`, `must be one of ${allowed.join(' | ')}`)
  }
  return obj[key] as T
}

function readNumber(
  obj: Record<string, unknown>,
  key: string,
  fallback: number,
  bounds: { min: number; max?: number; integer?: boolean },
  path: string,
): number {
  if (obj[key] === undefined) return fallback
  const v = obj[key]
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new VoidiaConfigError(`${path}.${key}`, 'must be a finite number')
  }
  if (bounds.integer && !Number.isInteger(v)) {
    throw new VoidiaConfigError(`${path}.${key}`, 'must be an integer')
  }
  if (v < bounds.min || (bounds.max !== undefined && v > bounds.max)) {
    throw new VoidiaConfigError(
      `${path}.${key}`,
      `out of range [${bounds.min}, ${bounds.max === undefined ? '+Inf' : bounds.max}]`,
    )
  }
  return v
}

function readOptionalNumber(
  obj: Record<string, unknown>,
  key: string,
  bounds: { min: number; max?: number; integer?: boolean },
  path: string,
): number | undefined {
  if (obj[key] === undefined) return undefined
  return readNumber(obj, key, 0, bounds, path)
}

/** 严格校验任意已解析 JSON 对象并合并默认配置，任何非法键或类型越界大声抛出 `VoidiaConfigError`。 */
export function parseVoidiaConfig(raw: unknown): VoidiaConfig {
  const root = assertPlainObject(raw, '$')
  assertAllowedKeys(root, TOP_KEYS, '$')

  const sec = (name: string): Record<string, unknown> => {
    const val = root[name]
    if (val === undefined) return {}
    const obj = assertPlainObject(val, name)
    assertAllowedKeys(obj, SECTION_KEYS[name]!, name)
    return obj
  }

  const nested = (
    parent: Record<string, unknown>,
    key: string,
    allowed: ReadonlySet<string>,
    path: string,
  ): Record<string, unknown> => {
    const val = parent[key]
    if (val === undefined) return {}
    const obj = assertPlainObject(val, `${path}.${key}`)
    assertAllowedKeys(obj, allowed, `${path}.${key}`)
    return obj
  }

  const plugins = sec('plugins')
  const perms = sec('permissions')
  const toolsSec = sec('tools')
  const disabled: BuiltinPluginId[] = []
  const collectDisabled = (raw: unknown, pathPrefix: string): void => {
    if (raw === undefined) return
    if (!Array.isArray(raw)) throw new VoidiaConfigError(pathPrefix, 'expected an array')
    for (const [index, id] of raw.entries()) {
      const path = `${pathPrefix}[${index}]`
      if (!isBuiltinPlugin(id)) throw new VoidiaConfigError(path, `unknown optional plugin ${JSON.stringify(id)}`)
      if (disabled.includes(id)) {
        if (pathPrefix === 'plugins.disabled') throw new VoidiaConfigError(path, `duplicate plugin ${id}`)
        continue
      }
      disabled.push(id)
    }
  }
  collectDisabled(plugins.disabled, 'plugins.disabled')
  collectDisabled(toolsSec.disabledGroups, 'tools.disabledGroups')

  const netSec = nested(perms, 'net', new Set(['allowHosts', 'allowPublicReadInAuto', 'taintOnWebHit']), 'permissions')
  const toolsCuSec = nested(toolsSec, 'computerUse', new Set(['enabled']), 'tools')
  const hostBridgesSec = nested(toolsSec, 'hostBridges', new Set(['zemaxReadonly', 'zemaxDesign']), 'tools')
  const zemaxReadonlySec = nested(hostBridgesSec, 'zemaxReadonly', new Set(['legacyConfigFallback', 'enabled']), 'tools.hostBridges')
  const zemaxDesignSec = nested(hostBridgesSec, 'zemaxDesign', new Set(['legacyConfigFallback', 'enabled', 'allowRun']), 'tools.hostBridges')

  let rules: unknown[] = []
  if (perms.rules !== undefined) {
    if (!Array.isArray(perms.rules)) throw new VoidiaConfigError('permissions.rules', 'expected an array')
    rules = [...perms.rules]
  }

  const eng = sec('engine')
  const cua = sec('computerUse')
  const mod = sec('model')
  const cmp = sec('compaction')
  const ctx = sec('context')
  const sbx = sec('sandbox')
  const prv = sec('privacy')
  const pro = sec('proactive')
  const scf = sec('scaffolds')

  const legacyComputerUse = readBool(cua, 'enabled', DEFAULT_VOIDIA_CONFIG.computerUse.enabled, 'computerUse')
  const computerUseEnabled = readBool(toolsCuSec, 'enabled', legacyComputerUse, 'tools.computerUse')
  const hostBridges = {
    zemaxReadonly: {
      legacyConfigFallback: readBool(zemaxReadonlySec, 'legacyConfigFallback', true, 'tools.hostBridges.zemaxReadonly'),
      ...(zemaxReadonlySec.enabled === undefined
        ? {}
        : { enabled: readBool(zemaxReadonlySec, 'enabled', true, 'tools.hostBridges.zemaxReadonly') }),
    },
    zemaxDesign: {
      legacyConfigFallback: readBool(zemaxDesignSec, 'legacyConfigFallback', true, 'tools.hostBridges.zemaxDesign'),
      ...(zemaxDesignSec.enabled === undefined
        ? {}
        : { enabled: readBool(zemaxDesignSec, 'enabled', true, 'tools.hostBridges.zemaxDesign') }),
      ...(zemaxDesignSec.allowRun === undefined
        ? {}
        : { allowRun: readBool(zemaxDesignSec, 'allowRun', false, 'tools.hostBridges.zemaxDesign') }),
    },
  }
  const headroomTokens = readOptionalNumber(cmp, 'headroomTokens', { min: 0, integer: true }, 'compaction')
  const keepRecentTokens = readOptionalNumber(cmp, 'keepRecentTokens', { min: 0, integer: true }, 'compaction')

  return {
    permissions: {
      defaultMode: readEnum(perms, 'defaultMode', ['plan', 'standard', 'auto', 'host-full'] as const, DEFAULT_VOIDIA_CONFIG.permissions.defaultMode, 'permissions'),
      net: {
        allowHosts: readStringArray(netSec, 'allowHosts', DEFAULT_VOIDIA_CONFIG.permissions.net.allowHosts, 'permissions.net'),
        allowPublicReadInAuto: readBool(netSec, 'allowPublicReadInAuto', DEFAULT_VOIDIA_CONFIG.permissions.net.allowPublicReadInAuto, 'permissions.net'),
        taintOnWebHit: readBool(netSec, 'taintOnWebHit', DEFAULT_VOIDIA_CONFIG.permissions.net.taintOnWebHit, 'permissions.net'),
      },
      rules,
      protectedRoots: readAbsolutePathArray(perms, 'protectedRoots', DEFAULT_VOIDIA_CONFIG.permissions.protectedRoots, 'permissions'),
    },
    tools: {
      surface: readEnum(toolsSec, 'surface', ['auto', 'guided', 'lean', 'full', 'ondemand'] as const, DEFAULT_VOIDIA_CONFIG.tools.surface, 'tools'),
      disabledGroups: [...disabled],
      computerUse: { enabled: computerUseEnabled },
      hostBridges,
    },
    plugins: { disabled },
    computerUse: { enabled: computerUseEnabled },
    engine: {
      mode: readEnum(eng, 'mode', ['native'] as const, DEFAULT_VOIDIA_CONFIG.engine.mode, 'engine'),
      maxAttempts: readNumber(eng, 'maxAttempts', DEFAULT_VOIDIA_CONFIG.engine.maxAttempts, { min: 1, max: 200, integer: true }, 'engine'),
    },
    model: {
      modelId: readString(mod, 'modelId', DEFAULT_VOIDIA_CONFIG.model.modelId, 'model'),
      contextWindow: readNumber(mod, 'contextWindow', DEFAULT_VOIDIA_CONFIG.model.contextWindow, { min: 1_024, integer: true }, 'model'),
    },
    compaction: {
      enabled: readBool(cmp, 'enabled', DEFAULT_VOIDIA_CONFIG.compaction.enabled, 'compaction'),
      thresholdRatio: readNumber(cmp, 'thresholdRatio', DEFAULT_VOIDIA_CONFIG.compaction.thresholdRatio, { min: 0, max: 1 }, 'compaction'),
      maxOutputTokens: readNumber(cmp, 'maxOutputTokens', DEFAULT_VOIDIA_CONFIG.compaction.maxOutputTokens, { min: 64, integer: true }, 'compaction'),
      headroomRatio: readNumber(cmp, 'headroomRatio', DEFAULT_VOIDIA_CONFIG.compaction.headroomRatio, { min: 0, max: 0.5 }, 'compaction'),
      ...(headroomTokens === undefined ? {} : { headroomTokens }),
      ...(keepRecentTokens === undefined ? {} : { keepRecentTokens }),
    },
    context: {
      prefixStabilize: readBool(ctx, 'prefixStabilize', DEFAULT_VOIDIA_CONFIG.context.prefixStabilize, 'context'),
      ephemeralTail: readBool(ctx, 'ephemeralTail', DEFAULT_VOIDIA_CONFIG.context.ephemeralTail, 'context'),
      ephemeralCoalesce: readBool(ctx, 'ephemeralCoalesce', DEFAULT_VOIDIA_CONFIG.context.ephemeralCoalesce, 'context'),
      advisoryMaxTokens: readNumber(ctx, 'advisoryMaxTokens', DEFAULT_VOIDIA_CONFIG.context.advisoryMaxTokens, { min: 0, integer: true }, 'context'),
      memoryInjectLimit: readNumber(ctx, 'memoryInjectLimit', DEFAULT_VOIDIA_CONFIG.context.memoryInjectLimit, { min: 0, max: 50, integer: true }, 'context'),
      factQuota: readNumber(ctx, 'factQuota', DEFAULT_VOIDIA_CONFIG.context.factQuota, { min: 0, max: 50, integer: true }, 'context'),
    },
    sandbox: {
      backend: readEnum(sbx, 'backend', ['local', 'appcontainer'] as const, DEFAULT_VOIDIA_CONFIG.sandbox.backend, 'sandbox'),
      toolchainPaths: readStringArray(sbx, 'toolchainPaths', DEFAULT_VOIDIA_CONFIG.sandbox.toolchainPaths, 'sandbox'),
    },
    privacy: {
      defaultEpisodeTier: readEnum(prv, 'defaultEpisodeTier', ['private', 'benchmark'] as const, DEFAULT_VOIDIA_CONFIG.privacy.defaultEpisodeTier, 'privacy'),
      localOnlyRoots: readStringArray(prv, 'localOnlyRoots', DEFAULT_VOIDIA_CONFIG.privacy.localOnlyRoots, 'privacy'),
    },
    proactive: {
      enabled: readBool(pro, 'enabled', DEFAULT_VOIDIA_CONFIG.proactive.enabled, 'proactive'),
      usePersonaPace: readBool(pro, 'usePersonaPace', DEFAULT_VOIDIA_CONFIG.proactive.usePersonaPace, 'proactive'),
      taskReminderHours: readNumber(pro, 'taskReminderHours', DEFAULT_VOIDIA_CONFIG.proactive.taskReminderHours, { min: 0 }, 'proactive'),
    },
    scaffolds: {
      enabled: readBool(scf, 'enabled', DEFAULT_VOIDIA_CONFIG.scaffolds.enabled, 'scaffolds'),
      taskWorkbench: readBool(scf, 'taskWorkbench', DEFAULT_VOIDIA_CONFIG.scaffolds.taskWorkbench, 'scaffolds'),
      epistemicContract: readBool(scf, 'epistemicContract', DEFAULT_VOIDIA_CONFIG.scaffolds.epistemicContract, 'scaffolds'),
      loopHint: readBool(scf, 'loopHint', DEFAULT_VOIDIA_CONFIG.scaffolds.loopHint, 'scaffolds'),
      runtimeMeter: readBool(scf, 'runtimeMeter', DEFAULT_VOIDIA_CONFIG.scaffolds.runtimeMeter, 'scaffolds'),
      harnessTier: readEnum(scf, 'harnessTier', ['guided', 'thin'] as const, DEFAULT_VOIDIA_CONFIG.scaffolds.harnessTier, 'scaffolds'),
    },
  }
}

function parseBoolEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined
  const norm = raw.trim().toLowerCase()
  if (norm === '') return undefined
  if (norm === 'on' || norm === '1' || norm === 'true') return true
  if (norm === 'off' || norm === '0' || norm === 'false') return false
  return undefined
}

export interface LoadVoidiaConfigOptions {
  dataRoot?: string
  configFile?: string
  env?: NodeJS.ProcessEnv
}

/**
 * 加载完整 `VoidiaConfig`：
 * `DEFAULT_VOIDIA_CONFIG` < `<dataRoot>/voidia.config.json`（或 `configFile` / `VOIDIA_CONFIG_PATH`）< 应急环境变量覆层。
 */
export function loadVoidiaConfig(options: LoadVoidiaConfigOptions = {}): ResolvedVoidiaConfig {
  const env = options.env ?? process.env
  const explicitPath = options.configFile?.trim() || readVoidiaEnv(env, 'VOIDIA_CONFIG_PATH')?.trim()
  const candidatePath = explicitPath || (options.dataRoot ? resolveVoidiaConfigPath(options.dataRoot) : undefined)

  let base: VoidiaConfig = parseVoidiaConfig({})
  let sourcePath: string | undefined

  if (candidatePath && existsSync(candidatePath)) {
    sourcePath = candidatePath
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(candidatePath, 'utf8'))
    } catch (error) {
      throw new VoidiaConfigError('$', `failed to parse JSON (${candidatePath}): ${formatUnknownError(error)}`)
    }
    base = parseVoidiaConfig(parsed)
  } else if (explicitPath) {
    throw new VoidiaConfigError('$', `configured file does not exist: ${explicitPath}`)
  }

  // 显式应急环境变量覆层（记录覆盖列表供诊断与审计）
  const envOverrides: string[] = []
  const cfg: VoidiaConfig = structuredClone(base)

  const engineEnv = readVoidiaEnv(env, 'VOIDIA_ENGINE')?.trim().toLowerCase()
  if (engineEnv !== undefined && engineEnv !== '') {
    if (engineEnv !== 'native') {
      throw new VoidiaConfigError('engine.mode', `unsupported VOIDIA_ENGINE "${readVoidiaEnv(env, 'VOIDIA_ENGINE')}" — only "native" is supported (DSH removed in Decision 2 / M2-4b)`)
    }
    cfg.engine.mode = 'native'
    envOverrides.push('VOIDIA_ENGINE')
  }

  const llmModelEnv = readVoidiaEnv(env, 'VOIDIA_LLM_MODEL')?.trim()
  if (llmModelEnv) {
    cfg.model.modelId = llmModelEnv
    envOverrides.push('VOIDIA_LLM_MODEL')
  }
  const winEnv = env.DSH_CONTEXT_WINDOW?.trim()
  if (winEnv) {
    const n = Number(winEnv)
    if (Number.isFinite(n) && n >= 1_024) {
      cfg.model.contextWindow = Math.floor(n)
      envOverrides.push('DSH_CONTEXT_WINDOW')
    }
  }
  const compactEnv = parseBoolEnv(readVoidiaEnv(env, 'VOIDIA_NATIVE_COMPACT'))
  if (compactEnv !== undefined) {
    cfg.compaction.enabled = compactEnv
    envOverrides.push('VOIDIA_NATIVE_COMPACT')
  }
  if (readVoidiaEnv(env, 'VOIDIA_COMPACT_POLICY')?.trim().toLowerCase() === 'off') {
    cfg.compaction.enabled = false
    envOverrides.push('VOIDIA_COMPACT_POLICY')
  }
  if (readVoidiaEnv(env, 'VOIDIA_COMPACT_RATIO')?.trim()) {
    const r = Number(readVoidiaEnv(env, 'VOIDIA_COMPACT_RATIO'))
    if (Number.isFinite(r) && r >= 0 && r <= 1) {
      cfg.compaction.thresholdRatio = r
      envOverrides.push('VOIDIA_COMPACT_RATIO')
    }
  }
  if (readVoidiaEnv(env, 'VOIDIA_COMPACT_MAX_TOKENS')?.trim()) {
    const m = Number(readVoidiaEnv(env, 'VOIDIA_COMPACT_MAX_TOKENS'))
    if (Number.isFinite(m) && m >= 64) {
      cfg.compaction.maxOutputTokens = Math.floor(m)
      envOverrides.push('VOIDIA_COMPACT_MAX_TOKENS')
    }
  }
  // 兼容历史名 `VOIDIA_COMPACT_HEADROOM`，正式名与 compaction-budget 同源。
  const headroomRaw = readVoidiaEnv(env, 'VOIDIA_COMPACT_HEADROOM_TOKENS')?.trim() || readVoidiaEnv(env, 'VOIDIA_COMPACT_HEADROOM')?.trim()
  if (headroomRaw !== undefined && headroomRaw !== '') {
    const h = Number(headroomRaw)
    if (Number.isFinite(h) && h >= 0) {
      cfg.compaction.headroomTokens = Math.floor(h)
      envOverrides.push(readVoidiaEnv(env, 'VOIDIA_COMPACT_HEADROOM_TOKENS')?.trim() ? 'VOIDIA_COMPACT_HEADROOM_TOKENS' : 'VOIDIA_COMPACT_HEADROOM')
    }
  }
  if (readVoidiaEnv(env, 'VOIDIA_COMPACT_HEADROOM_RATIO')?.trim()) {
    const r = Number(readVoidiaEnv(env, 'VOIDIA_COMPACT_HEADROOM_RATIO'))
    if (Number.isFinite(r) && r > 0 && r < 1 && cfg.compaction.headroomTokens === undefined) {
      cfg.compaction.headroomRatio = r
      envOverrides.push('VOIDIA_COMPACT_HEADROOM_RATIO')
    } else if (Number.isFinite(r) && r > 0 && r < 1) {
      // 显式固定值优先于比例，与 resolveCompactionBudget 同口径。
      envOverrides.push('VOIDIA_COMPACT_HEADROOM_RATIO')
    }
  }
  if (readVoidiaEnv(env, 'VOIDIA_COMPACT_KEEP_RECENT_TOKENS')?.trim()) {
    const k = Number(readVoidiaEnv(env, 'VOIDIA_COMPACT_KEEP_RECENT_TOKENS'))
    if (Number.isFinite(k) && k >= 0) {
      cfg.compaction.keepRecentTokens = Math.floor(k)
      envOverrides.push('VOIDIA_COMPACT_KEEP_RECENT_TOKENS')
    }
  }

  const prefixStab = parseBoolEnv(readVoidiaEnv(env, 'VOIDIA_NATIVE_PREFIX_STABILIZE'))
  if (prefixStab !== undefined) {
    cfg.context.prefixStabilize = prefixStab
    envOverrides.push('VOIDIA_NATIVE_PREFIX_STABILIZE')
  }
  const ephTail = parseBoolEnv(readVoidiaEnv(env, 'VOIDIA_EPHEMERAL_TAIL'))
  if (ephTail !== undefined) {
    cfg.context.ephemeralTail = ephTail
    envOverrides.push('VOIDIA_EPHEMERAL_TAIL')
  }
  const ephCoalesce = parseBoolEnv(readVoidiaEnv(env, 'VOIDIA_EPHEMERAL_COALESCE'))
  if (ephCoalesce !== undefined) {
    cfg.context.ephemeralCoalesce = ephCoalesce
    envOverrides.push('VOIDIA_EPHEMERAL_COALESCE')
  }

  const sbxBackend = readVoidiaEnv(env, 'VOIDIA_SANDBOX_BACKEND')?.trim().toLowerCase()
  if (sbxBackend === 'local' || sbxBackend === 'appcontainer') {
    cfg.sandbox.backend = sbxBackend
    envOverrides.push('VOIDIA_SANDBOX_BACKEND')
  }
  const netAllowEnv = readVoidiaEnv(env, 'VOIDIA_NET_ALLOW')?.trim()
  if (netAllowEnv !== undefined && netAllowEnv !== '') {
    cfg.permissions.net.allowHosts = [...new Set(
      netAllowEnv.split(/[;,]/).map((h) => h.trim()).filter((h) => h !== ''),
    )]
    envOverrides.push('VOIDIA_NET_ALLOW')
  }
  const toolProfileEnv = readVoidiaEnv(env, 'VOIDIA_TOOL_PROFILE')?.trim().toLowerCase()
  if (toolProfileEnv !== undefined && toolProfileEnv !== '') {
    const mapped = toolProfileEnv === 'adaptive' ? 'guided' : toolProfileEnv
    if (mapped === 'guided' || mapped === 'lean' || mapped === 'full' || mapped === 'ondemand') {
      cfg.tools.surface = mapped
      envOverrides.push('VOIDIA_TOOL_PROFILE')
    }
  }
  const proEnabled = parseBoolEnv(readVoidiaEnv(env, 'VOIDIA_PROACTIVE'))
  if (proEnabled !== undefined) {
    cfg.proactive.enabled = proEnabled
    envOverrides.push('VOIDIA_PROACTIVE')
  }
  const proPace = parseBoolEnv(readVoidiaEnv(env, 'VOIDIA_PROACTIVE_PERSONA_PACE'))
  if (proPace !== undefined) {
    cfg.proactive.usePersonaPace = proPace
    envOverrides.push('VOIDIA_PROACTIVE_PERSONA_PACE')
  }
  const manualLimit = readVoidiaEnv(env, 'VOIDIA_MEMORY_INJECT_LIMIT')?.trim()
  if (manualLimit !== undefined && manualLimit !== '') {
    const n = Number(manualLimit)
    if (Number.isFinite(n) && n >= 0) {
      cfg.context.memoryInjectLimit = Math.floor(n)
      envOverrides.push('VOIDIA_MEMORY_INJECT_LIMIT')
    }
  }
  const manualFactQuota = readVoidiaEnv(env, 'VOIDIA_FACT_QUOTA')?.trim()
  if (manualFactQuota !== undefined && manualFactQuota !== '') {
    const n = Number(manualFactQuota)
    if (Number.isFinite(n) && n >= 0) {
      cfg.context.factQuota = Math.floor(n)
      envOverrides.push('VOIDIA_FACT_QUOTA')
    }
  }
  const manualReminderHours = readVoidiaEnv(env, 'VOIDIA_TASK_REMINDER_HOURS')?.trim()
  if (manualReminderHours !== undefined && manualReminderHours !== '') {
    const n = Number(manualReminderHours)
    if (Number.isFinite(n) && n >= 0) {
      cfg.proactive.taskReminderHours = n
      envOverrides.push('VOIDIA_TASK_REMINDER_HOURS')
    }
  }
  const episodeTier = readVoidiaEnv(env, 'VOIDIA_EPISODE_PRIVACY_TIER')?.trim().toLowerCase()
  if (episodeTier === 'private' || episodeTier === 'benchmark') {
    cfg.privacy.defaultEpisodeTier = episodeTier
    envOverrides.push('VOIDIA_EPISODE_PRIVACY_TIER')
  }
  const localOnlyEnv = readVoidiaEnv(env, 'VOIDIA_LOCAL_ONLY_ROOTS')?.trim()
  if (localOnlyEnv !== undefined && localOnlyEnv !== '') {
    cfg.privacy.localOnlyRoots = [...new Set(
      localOnlyEnv.split(/[;,]/).map((p) => p.trim()).filter((p) => p !== ''),
    )]
    envOverrides.push('VOIDIA_LOCAL_ONLY_ROOTS')
  }

  const scaffoldsMaster = parseBoolEnv(readVoidiaEnv(env, 'VOIDIA_SCAFFOLDS'))
  if (scaffoldsMaster !== undefined) {
    cfg.scaffolds.enabled = scaffoldsMaster
    envOverrides.push('VOIDIA_SCAFFOLDS')
  }
  const wbEnv = parseBoolEnv(readVoidiaEnv(env, 'VOIDIA_TASK_WORKBENCH'))
  if (wbEnv !== undefined) {
    cfg.scaffolds.taskWorkbench = wbEnv
    envOverrides.push('VOIDIA_TASK_WORKBENCH')
  }
  const loopEnv = parseBoolEnv(readVoidiaEnv(env, 'VOIDIA_LOOP_HINT'))
  if (loopEnv !== undefined) {
    cfg.scaffolds.loopHint = loopEnv
    envOverrides.push('VOIDIA_LOOP_HINT')
  }
  const meterEnv = parseBoolEnv(readVoidiaEnv(env, 'VOIDIA_RUNTIME_METER'))
  if (meterEnv !== undefined) {
    cfg.scaffolds.runtimeMeter = meterEnv
    envOverrides.push('VOIDIA_RUNTIME_METER')
  }
  const epEnv = parseBoolEnv(readVoidiaEnv(env, 'VOIDIA_EPISTEMIC_CONTRACT'))
  if (epEnv !== undefined) {
    cfg.scaffolds.epistemicContract = epEnv
    envOverrides.push('VOIDIA_EPISTEMIC_CONTRACT')
  }
  const tierEnv = readVoidiaEnv(env, 'VOIDIA_HARNESS_TIER')?.trim().toLowerCase()
  if (tierEnv === 'guided' || tierEnv === 'thin') {
    cfg.scaffolds.harnessTier = tierEnv
    envOverrides.push('VOIDIA_HARNESS_TIER')
  }

  return {
    config: cfg,
    ...(sourcePath === undefined ? {} : { sourcePath }),
    envOverrides,
  }
}
