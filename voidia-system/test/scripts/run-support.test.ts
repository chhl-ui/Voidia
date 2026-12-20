/** Shared standalone-runner plumbing: argument parsing and trimmed command results. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { argValue, commandResult, sleep } from '../../scripts/lib/run-support.mjs'

test('run-support argValue reads only user arguments and keeps the fallback', () => {
  assert.equal(argValue('lens', 'none', ['--other=1']), 'none')
  assert.equal(argValue('lens', 'none', ['--lens=foo', '--other=1']), 'foo')
  assert.equal(argValue('lens', 'none', ['--lens=']), '')
})

test('run-support commandResult trims stdout/stderr and preserves the exit code', async () => {
  const ok = commandResult(process.execPath, ['-e', "process.stdout.write(' hi '); process.stderr.write(' err ')"], 15_000)
  assert.equal(ok.status, 0)
  assert.equal(ok.stdout, 'hi')
  assert.equal(ok.stderr, 'err')
  const bad = commandResult(process.execPath, ['-e', 'process.exit(7)'], 15_000)
  assert.equal(bad.status, 7)
  await sleep(1)
})
