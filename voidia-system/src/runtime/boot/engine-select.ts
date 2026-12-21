import { readVoidiaEnv } from '../../core/env-compat.ts'
/**
 * Single-process runtime engine selector (Decision 2 / M2-4b: Native is the sole engine).
 *
 * Resolution priority:
 * 1. Explicit `options.engine`
 * 2. `env.VOIDIA_ENGINE`
 * 3. `DEFAULT_RUNTIME_ENGINE` (`'native'`)
 *
 * Legacy `'dsh'` and unknown engine values fail closed immediately.
 */
export type RuntimeEngine = 'native'

export const DEFAULT_RUNTIME_ENGINE: RuntimeEngine = 'native'

export function resolveRuntimeEngine(
  explicit?: string,
  env: Record<string, string | undefined> = process.env,
): RuntimeEngine {
  const raw = explicit !== undefined ? explicit : readVoidiaEnv(env, 'VOIDIA_ENGINE')
  if (raw === undefined || raw.trim() === '') return DEFAULT_RUNTIME_ENGINE
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'native') return 'native'
  if (normalized === 'dsh') {
    throw new Error(
      'prts: VOIDIA_ENGINE="dsh" has been permanently removed (Decision 2 / M2-4b). '
      + 'Use "native" (default) or checkout git tag "pre-dsh-removal".',
    )
  }
  throw new Error(
    `prts: invalid VOIDIA_ENGINE "${raw}" — only "native" is supported`,
  )
}
