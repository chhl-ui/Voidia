/**
 * Owner-only configuration for the Voidia Zemax read-only bridge.
 * Config lives under dataRoot; the model never supplies or edits it.
 */
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { isWithin, realpathBestEffort } from '../../authority/index.ts'
import { fail, sanitizeError } from './zemax-readonly-shared.ts'

export const ZEMAX_READONLY_CONFIG_FILE = 'zemax-readonly.config.json'

export interface ZemaxReadonlyConfig {
  version: 1
  enabled: boolean
  /** Trusted venv Python; must not live in the model-writable workspace. */
  pythonExe: string
  /** Trusted CLI script; must not live in the model-writable workspace. */
  cliPath: string
  /** Trusted fixed probe; must not live in the model-writable workspace. */
  probeScript: string
  /** Frozen SHA256 of the trusted CLI source (rejects silent replacement). */
  cliSha256: string
  /** Frozen SHA256 of the trusted probe source. */
  probeSha256: string
  /** Owner-approved lens copy; content is fixed by lensSha256. */
  sourceLens: string
  lensSha256: string
  idleTimeoutSec: number
}

function nonEmpty(v: unknown, field: string): string {
  if (typeof v !== 'string' || v.trim() === '') fail(`invalid config.${field}`)
  return v.trim()
}

/** Strict owner-file parser. Config is under dataRoot, never supplied by the model. */
export function parseZemaxReadonlyConfig(raw: unknown): ZemaxReadonlyConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail('config must be an object')
  const o = raw as Record<string, unknown>
  if (o.version !== 1) fail('invalid config.version (must be 1)')
  if (typeof o.enabled !== 'boolean') fail('invalid config.enabled')
  const config: ZemaxReadonlyConfig = {
    version: 1,
    enabled: o.enabled,
    pythonExe: nonEmpty(o.pythonExe, 'pythonExe'),
    cliPath: nonEmpty(o.cliPath, 'cliPath'),
    probeScript: nonEmpty(o.probeScript, 'probeScript'),
    cliSha256: nonEmpty(o.cliSha256, 'cliSha256').toLowerCase(),
    probeSha256: nonEmpty(o.probeSha256, 'probeSha256').toLowerCase(),
    sourceLens: nonEmpty(o.sourceLens, 'sourceLens'),
    lensSha256: nonEmpty(o.lensSha256, 'lensSha256').toLowerCase(),
    idleTimeoutSec: typeof o.idleTimeoutSec === 'number' ? o.idleTimeoutSec : 1800,
  }
  if (!/^[0-9a-f]{64}$/.test(config.lensSha256)) fail('invalid config.lensSha256')
  if (!/^[0-9a-f]{64}$/.test(config.cliSha256)) fail('invalid config.cliSha256')
  if (!/^[0-9a-f]{64}$/.test(config.probeSha256)) fail('invalid config.probeSha256')
  if (!Number.isInteger(config.idleTimeoutSec) || config.idleTimeoutSec < 1 || config.idleTimeoutSec > 3600) fail('invalid config.idleTimeoutSec')
  for (const f of ['pythonExe', 'cliPath', 'probeScript', 'sourceLens'] as const) {
    if (!isAbsolute(config[f])) fail(`config.${f} must be absolute`)
  }
  return config
}

export interface ZemaxReadonlyConfigLoad {
  config?: ZemaxReadonlyConfig
  error?: string
}

/** Same loader, but keeps a diagnostic for the host log instead of hiding it. */
export function readZemaxReadonlyConfig(dataRoot: string): ZemaxReadonlyConfigLoad {
  const p = join(dataRoot, ZEMAX_READONLY_CONFIG_FILE)
  if (!existsSync(p)) return {}
  try {
    const cfg = parseZemaxReadonlyConfig(JSON.parse(readFileSync(p, 'utf8')))
    return cfg.enabled ? { config: cfg } : {}
  } catch (err) {
    // Still fail closed (no tool), but let the trustworthy host log say why.
    return { error: sanitizeError(err) }
  }
}

export function loadZemaxReadonlyConfig(dataRoot: string): ZemaxReadonlyConfig | undefined {
  return readZemaxReadonlyConfig(dataRoot).config
}

/** True when this path is under a protected root (for tests of path-domain discipline). */
export function isProtectedZemaxPath(path: string, protectedRoots: readonly string[]): boolean {
  const real = realpathBestEffort(path)
  return protectedRoots.some((r) => isWithin(real, realpathBestEffort(r)))
}

/** Exposed for tests: realpath root normalization with no filesystem writes. */
export function resolveZemaxConfigPath(dataRoot: string): string {
  return resolve(dataRoot, ZEMAX_READONLY_CONFIG_FILE)
}
