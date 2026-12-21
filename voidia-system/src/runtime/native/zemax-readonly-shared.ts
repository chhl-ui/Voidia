/** Shared low-level helpers for the Voidia-owned Zemax read-only bridge. */
import { formatUnknownError } from '../../core/error-text.ts'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

export function fail(message: string): never {
  throw new Error(`[ZEMAX_READONLY] ${message}`)
}

export function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

export function sanitizeError(err: unknown): string {
  return (formatUnknownError(err))
    .replace(/("?token"?\s*[:=]\s*"?)([^",\s}]+)/gi, '$1[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/g, 'Bearer [REDACTED]')
    .slice(0, 500)
}
