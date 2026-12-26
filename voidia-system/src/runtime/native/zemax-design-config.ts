/**
 * Owner-only configuration for the Voidia writable Zemax design bridge.
 * Config lives under dataRoot (`zemax-design.config.json`); the model never
 * supplies or edits it. Missing, disabled, or invalid config fails closed.
 */
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { sanitizeError } from './zemax-readonly-shared.ts'

export const ZEMAX_DESIGN_CONFIG_FILE = 'zemax-design.config.json'

export interface ZemaxDesignConfig {
  version: 1
  enabled: boolean
  /** Trusted venv Python; must not live in the model-writable workspace. */
  pythonExe: string
  /** Trusted CLI script; must not live in the model-writable workspace. */
  cliPath: string
  /** Frozen SHA256 of the trusted CLI source (rejects silent replacement). */
  cliSha256: string
  /** Explicit owner opt-in allowing hot-session Python ZOS-API execution (`op: 'run'`). */
  allowRun: boolean
  /** Daemon idle auto-shutdown timeout in seconds. */
  idleTimeoutSec: number
  /** Timeout in seconds for `op: 'run'` scripts (10..300, default 300 to match CLI/daemon RPC limit). */
  runTimeoutSec?: number
}

function failConfig(message: string): never {
  throw new Error(`[ZEMAX_DESIGN] ${message}`)
}

function nonEmpty(v: unknown, field: string): string {
  if (typeof v !== 'string' || v.trim() === '') failConfig(`invalid config.${field}`)
  return v.trim()
}

export function parseZemaxDesignConfig(raw: unknown): ZemaxDesignConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) failConfig('config must be an object')
  const o = raw as Record<string, unknown>
  if (o.version !== 1) failConfig('invalid config.version (must be 1)')
  if (typeof o.enabled !== 'boolean') failConfig('invalid config.enabled')
  if (o.allowRun !== undefined && typeof o.allowRun !== 'boolean') failConfig('invalid config.allowRun')
  if (o.runTimeoutSec !== undefined && typeof o.runTimeoutSec !== 'number') {
    failConfig('invalid config.runTimeoutSec')
  }
  const config: ZemaxDesignConfig = {
    version: 1,
    enabled: o.enabled,
    pythonExe: nonEmpty(o.pythonExe, 'pythonExe'),
    cliPath: nonEmpty(o.cliPath, 'cliPath'),
    cliSha256: nonEmpty(o.cliSha256, 'cliSha256').toLowerCase(),
    allowRun: o.allowRun === true,
    idleTimeoutSec: typeof o.idleTimeoutSec === 'number' ? o.idleTimeoutSec : 1800,
    runTimeoutSec: o.runTimeoutSec === undefined ? 300 : o.runTimeoutSec,
  }
  if (!/^[0-9a-f]{64}$/.test(config.cliSha256)) failConfig('invalid config.cliSha256')
  if (!Number.isInteger(config.idleTimeoutSec) || config.idleTimeoutSec < 1 || config.idleTimeoutSec > 3600) {
    failConfig('invalid config.idleTimeoutSec')
  }
  if (!Number.isInteger(config.runTimeoutSec) || config.runTimeoutSec! < 10 || config.runTimeoutSec! > 300) {
    failConfig('invalid config.runTimeoutSec (must be integer 10..300)')
  }
  for (const f of ['pythonExe', 'cliPath'] as const) {
    if (!isAbsolute(config[f])) failConfig(`config.${f} must be absolute`)
  }
  return config
}

export interface ZemaxDesignConfigLoad {
  config?: ZemaxDesignConfig
  error?: string
}

export function readZemaxDesignConfig(dataRoot: string): ZemaxDesignConfigLoad {
  const p = join(dataRoot, ZEMAX_DESIGN_CONFIG_FILE)
  if (!existsSync(p)) return {}
  try {
    const cfg = parseZemaxDesignConfig(JSON.parse(readFileSync(p, 'utf8')))
    return cfg.enabled ? { config: cfg } : {}
  } catch (err) {
    return { error: sanitizeError(err) }
  }
}

export function loadZemaxDesignConfig(dataRoot: string): ZemaxDesignConfig | undefined {
  return readZemaxDesignConfig(dataRoot).config
}
