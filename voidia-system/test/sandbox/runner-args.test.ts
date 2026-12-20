import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildCommandLine } from '../../src/platform/win32/restricted.mjs'
import { parseRunnerArgv } from '../../src/sandbox/runner-args.ts'

test('parseRunnerArgv consumes --profile and --workspace values so flag-like values do not collide', () => {
  const parsed = parseRunnerArgv([
    '--profile', '--inherit',
    '--workspace', '--mode',
    '--mode', 'read-only',
    '--read-path', 'C:/spill',
    '--', 'cmd.exe', '/c', 'echo ok',
  ])
  assert.equal(parsed.profile, '--inherit')
  assert.equal(parsed.workspace, '--mode')
  assert.equal(parsed.inherit, false, '--inherit consumed as --profile value must not set inherit=true')
  assert.equal(parsed.mode, 'read-only')
  assert.deepEqual(parsed.readPaths, ['C:/spill'])
  assert.deepEqual(parsed.command, ['cmd.exe', '/c', 'echo ok'])
})

test('parseRunnerArgv rejects unknown --mode values', () => {
  assert.throws(
    () => parseRunnerArgv(['--profile', 'p', '--workspace', 'C:/ws', '--mode', 'full', '--', 'cmd.exe']),
    /read-only \| workspace-write/,
  )
})

test('buildCommandLine properly quotes spaces, embedded quotes, and trailing backslashes', () => {
  const line = buildCommandLine('C:\\Program Files\\pwsh\\pwsh.exe', [
    '-Command',
    'echo "hello world"',
    'C:\\dir with space\\',
    '',
  ])
  assert.equal(
    line,
    '"C:\\Program Files\\pwsh\\pwsh.exe" -Command "echo \\"hello world\\"" "C:\\dir with space\\\\" ""',
  )
})
