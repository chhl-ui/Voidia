/** Assertion helper for store validation errors that carry a `.code`. */
import assert from 'node:assert/strict'

export function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (e) {
    return (e as { code?: string }).code ?? 'NO_CODE'
  }
  return assert.fail('expected throw, got none') as never
}
