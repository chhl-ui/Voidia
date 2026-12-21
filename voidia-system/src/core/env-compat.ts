/**
 * 空想（Voidia）品牌常量与过渡期双读兼容层（D1 / D2）。
 *
 * - 环境变量：优先读取 `VOIDIA_*`，未显式定义时回退 `PRTS_*`（显式设为空串时不回退）。
 * - 配置文件：优先 `voidia.config.json`，不存在时回退 `prts.config.json`。
 * - 凭据目标：优先 `Voidia/DeepSeek`，读取失败时回退 `PRTS/DeepSeek`。
 * - 默认物理目录：优先 `C:\voidia-<kind>`，不存在时回退 `C:\prts-<kind>`（避免中断现有数据与工作区）。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export const VOIDIA_BRAND = Object.freeze({
  zh: '空想',
  en: 'Voidia',
})

export const PRIMARY_CREDENTIAL_TARGET = 'Voidia/DeepSeek'
export const LEGACY_CREDENTIAL_TARGET = 'PRTS/DeepSeek'

export function legacyEnvName(name: string): string | undefined {
  return name.startsWith('VOIDIA_') ? `PRTS_${name.slice(7)}` : undefined
}

export function readVoidiaEnv(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  if (Object.hasOwn(env, name) && env[name] !== undefined) return env[name]
  const legacy = legacyEnvName(name)
  if (legacy && Object.hasOwn(env, legacy) && env[legacy] !== undefined) return env[legacy]
  return undefined
}

export function deleteVoidiaEnv(
  env: Record<string, string | undefined>,
  name: string,
): void {
  delete env[name]
  const legacy = legacyEnvName(name)
  if (legacy) delete env[legacy]
}

export function resolveVoidiaConfigPath(
  dataRoot: string,
  explicitPath?: string,
): string | undefined {
  const explicit = explicitPath?.trim()
  if (explicit) return explicit
  const primary = join(dataRoot, 'voidia.config.json')
  if (existsSync(primary)) return primary
  const legacy = join(dataRoot, 'prts.config.json')
  if (existsSync(legacy)) return legacy
  return undefined
}

export function resolveVoidiaDir(
  kind: 'system' | 'data' | 'workspace' | 'desktop',
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const envMap: Record<typeof kind, string> = {
    system: 'VOIDIA_SYSTEM_DIR',
    data: 'VOIDIA_DATA_ROOT',
    workspace: 'VOIDIA_WORKSPACE',
    desktop: 'VOIDIA_DESKTOP_DIR',
  }
  const configured = readVoidiaEnv(env, envMap[kind])?.trim()
  if (configured) return configured
  const primary = `C:\\voidia-${kind}`
  if (existsSync(primary)) return primary
  return `C:\\prts-${kind}`
}

export function credentialTargetCandidates(target: string): readonly string[] {
  if (target.startsWith('Voidia/')) {
    return [target, `PRTS/${target.slice(7)}`]
  }
  return [target]
}

export function isVoidiaProtectedFormat(
  format: unknown,
): format is 'voidia-protected/1' | 'prts-protected/1' {
  return format === 'voidia-protected/1' || format === 'prts-protected/1'
}

export function matchRelayJsonLine(text: string): string | undefined {
  return text.match(/(?:^|\n)\s*(?:VOIDIA|PRTS)_RELAY_JSON:\s*(\{.*\})\s*$/)?.[1]
}
