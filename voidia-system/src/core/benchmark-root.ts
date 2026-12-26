/**
 * 基准根解析单一来源：CLI、Owner 与测试共用，避免各自硬编码旧根 `C:/prts-benchmark`。
 * 历史文件保持原样；证据路径可重定位到当前基准根。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readVoidiaEnv } from './env-compat.ts'

export const PRIMARY_BENCHMARK_ROOT = 'C:/voidia-benchmark'
export const LEGACY_BENCHMARK_ROOT = 'C:/prts-benchmark'
export const CHARTER_SCORECARD_FILE = 'charter-scorecard-2026-11-24.json'

export interface BenchmarkRootOptions {
  env?: Readonly<Record<string, string | undefined>>
  exists?: (path: string) => boolean
  benchmarkRoot?: string
}

/** 优先级：VOIDIA_BENCHMARK_ROOT（含旧名） > 新根存在则用新根 > 旧根。 */
export function resolveBenchmarkRoot(opts: BenchmarkRootOptions = {}): string {
  const env = opts.env ?? process.env
  const configured = readVoidiaEnv(env, 'VOIDIA_BENCHMARK_ROOT')?.trim()
  if (configured !== undefined && configured !== '') return configured
  const exists = opts.exists ?? existsSync
  if (exists(PRIMARY_BENCHMARK_ROOT)) return PRIMARY_BENCHMARK_ROOT
  return LEGACY_BENCHMARK_ROOT
}

export function resolveCharterScorecardPath(opts: BenchmarkRootOptions = {}): string {
  const env = opts.env ?? process.env
  const explicit = readVoidiaEnv(env, 'VOIDIA_CHARTER_SCORECARD')?.trim()
  if (explicit !== undefined && explicit !== '') return explicit
  return join(opts.benchmarkRoot ?? resolveBenchmarkRoot(opts), CHARTER_SCORECARD_FILE)
}

export function defaultLegacyBenchmarkRoots(): string[] {
  return [LEGACY_BENCHMARK_ROOT, PRIMARY_BENCHMARK_ROOT]
}
