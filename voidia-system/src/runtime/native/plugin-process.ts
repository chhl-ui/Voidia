/**
 * Untrusted plugin code only runs in a fresh Windows AppContainer and Job Object.
 * Only the disposable scratch directory is granted. No workspace, credentials or host APIs.
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openRuntimeProcess } from '../../platform/win32/index.ts'

const MAX_BYTES = 256 * 1024
const runner = `
import { createPluginTool } from './index.ts'
import { readFileSync } from 'node:fs'
const input = JSON.parse(readFileSync('./request.json', 'utf8'))
const tool = createPluginTool(Object.freeze({}))
if (tool?.name !== input.name || typeof tool.execute !== 'function') throw Error('plugin tool mismatch')
const result = input.describe ? tool.parameters : await tool.execute(input.args)
process.stdout.write(JSON.stringify(result))
`

async function runInContainer(dir: string, test: boolean, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  const workspace = realpathSync.native(dir)
  const argv = ['--no-warnings', '--max-old-space-size=96', '--preserve-symlinks-main', '--preserve-symlinks',
    '--permission', '--allow-fs-read=' + workspace]
  if (test) {
    // AppContainer assigns TEMP to its private package profile. Only that package SID can access it.
    const scratch = join(process.env.LOCALAPPDATA!, 'Packages', 'voidia.trial.*')
    argv.push('--allow-fs-write=' + scratch, '--allow-fs-read=' + scratch,
      '--test', '--test-isolation=none', '--test-reporter=tap', 'index.test.ts')
  } else argv.push('runner.mjs')
  const proc = openRuntimeProcess({
    workspace, identity: 'voidia-plugin', sessionId: 'voidia-plugin',
    backend: 'appcontainer', mode: 'read-only',
  }, process.execPath, argv)
  const deadline = performance.now() + (test ? 15_000 : 5_000)
  const output: Buffer[] = []
  const errors: Buffer[] = []
  let bytes = 0
  try {
    for (;;) {
      signal?.throwIfAborted()
      if (performance.now() > deadline) throw Error('plugin timeout')
      const code = proc.exitCode()
      const out = proc.read('stdout')
      const err = proc.read('stderr')
      bytes += out.length + err.length
      if (bytes > MAX_BYTES) throw Error('plugin output too large')
      if (out.length) output.push(out)
      if (err.length) errors.push(err)
      if (out.length || err.length) continue
      if (code !== undefined) {
        const stdout = Buffer.concat(output).toString()
        if (code !== 0) throw Error(test
          ? `plugin test exit ${code}: ${(stdout + Buffer.concat(errors).toString()).slice(0, 3000)}`
          : `plugin process exit ${code}`)
        return stdout
      }
      await delay(5, undefined, { signal })
    }
  } finally {
    await proc.stop()
  }
}

export async function testPluginBundle(dir: string): Promise<string> {
  const output = await runInContainer(dir, true)
  if (!/^# pass [1-9]\d*\s*$/m.test(output)) throw Error('plugin must pass at least one test')
  return output.slice(0, 4000)
}

export async function invokePlugin(source: string, name: string, call?: { args: unknown; signal?: AbortSignal }): Promise<unknown> {
  const input = JSON.stringify(call ? { name, args: call.args } : { name, describe: true })
  if (Buffer.byteLength(input) > MAX_BYTES) throw Error('plugin input too large')
  const dir = mkdtempSync(join(tmpdir(), 'voidia-plugin-call-'))
  try {
    writeFileSync(join(dir, 'index.ts'), source)
    writeFileSync(join(dir, 'runner.mjs'), runner)
    writeFileSync(join(dir, 'request.json'), input)
    const result = await runInContainer(dir, false, call?.signal)
    try { return JSON.parse(result) } catch { throw Error('plugin must return a single JSON value') }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}
