/** Core shared error-message formatter. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatUnknownError } from '../../src/core/error-text.ts'

test('formatUnknownError keeps Error.message and stringifies thrown non-errors', () => {
  assert.equal(formatUnknownError(new Error('boom')), 'boom')
  assert.equal(formatUnknownError('plain'), 'plain')
  assert.equal(formatUnknownError(42), '42')
  assert.equal(formatUnknownError(null), 'null')
  assert.equal(formatUnknownError(undefined), 'undefined')
})
