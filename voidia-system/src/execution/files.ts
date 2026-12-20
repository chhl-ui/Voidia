/** Only accepts pre-resolved regular workspace leaves from the runtime path gate. */
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, openSync, readFile, readFileSync, renameSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { rgPath } from '@vscode/ripgrep'
import type { Launch, Policy } from '../platform/contracts.ts'

const limit = 512 * 1024
const DEFAULT_OBSERVE_MAX_BYTES = 8 * 1024 * 1024
const DEFAULT_SEARCH_MAX_BYTES = 512 * 1024

export interface ObserveFileOptions {
  maxBytes?: number
}

export interface ObservedFile {
  text: string
  version: string
  bytes: number
}

function regularFile(path: string, opts: ObserveFileOptions) {
  const maxBytes = opts.maxBytes ?? DEFAULT_OBSERVE_MAX_BYTES
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(maxBytes)) {
    throw Error('invalid file')
  }
  return stat
}

function observed(stat: BigIntStats, bytes: Buffer): ObservedFile {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  const hash = createHash('sha256').update(bytes).digest('hex')
  return { text, version: [stat.ino, stat.mtimeNs, hash].join('/'), bytes: bytes.byteLength }
}

export function observeFile(path: string, opts: ObserveFileOptions = {}): ObservedFile {
  return observed(regularFile(path, opts), readFileSync(path))
}

/** Bind the descriptor before yielding. Keep compare-and-replace on the synchronous path. */
export async function observeFileAsync(path: string, signal?: AbortSignal): Promise<ObservedFile> {
  signal?.throwIfAborted()
  const stat = regularFile(path, {})
  const fd = openSync(path, 'r')
  try {
    const opened = fstatSync(fd, { bigint: true })
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1n || opened.size !== stat.size) {
      throw Error('FS_STALE_VERSION: file changed before read')
    }
    const bytes = await new Promise<Buffer>((resolve, reject) => {
      readFile(fd, { signal }, (error, data) => error ? reject(error) : resolve(data))
    })
    const current = regularFile(path, {})
    if (current.dev !== stat.dev || current.ino !== stat.ino || current.mtimeNs !== stat.mtimeNs ||
        BigInt(bytes.length) !== stat.size || current.size !== stat.size) {
      throw Error('FS_STALE_VERSION: file changed during read')
    }
    return observed(stat, bytes)
  } finally { closeSync(fd) }
}

export function observe(path: string) {
  const { text, version } = observeFile(path, { maxBytes: limit })
  return { text, version }
}

export function atomicWriteFile(path: string, text: string, opts: ObserveFileOptions = {}): { version: string; bytes: number } {
  const maxBytes = opts.maxBytes ?? DEFAULT_OBSERVE_MAX_BYTES
  const byteLength = Buffer.byteLength(text, 'utf8')
  if (byteLength > maxBytes) throw Error('too large')
  const stage = join(dirname(path), '.voidia-tmp-' + randomUUID())
  writeFileSync(stage, text, { flush: true, flag: 'wx' })
  try {
    renameSync(stage, path)
  } catch (e) {
    try { unlinkSync(stage) } catch { /* ignore */ }
    throw e
  }
  const stat = lstatSync(path, { bigint: true })
  const hash = createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
  return { version: [stat.ino, stat.mtimeNs, hash].join('/'), bytes: byteLength }
}

export function replaceFile(path: string, expected: string, text: string, opts: ObserveFileOptions = {}): { version: string; bytes: number } {
  const maxBytes = opts.maxBytes ?? DEFAULT_OBSERVE_MAX_BYTES
  const byteLength = Buffer.byteLength(text, 'utf8')
  if (byteLength > maxBytes) throw Error('too large')
  const stage = join(dirname(path), '.voidia-tmp-' + randomUUID())
  writeFileSync(stage, text, { flush: true, flag: 'wx' })
  try {
    if (observeFile(path, { maxBytes }).version !== expected) {
      throw Error(`FS_STALE_VERSION: version conflict on ${path}`)
    }
    renameSync(stage, path)
  } catch (e) {
    try { unlinkSync(stage) } catch { /* ignore */ }
    throw e
  }
  const stat = lstatSync(path, { bigint: true })
  const hash = createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
  return { version: [stat.ino, stat.mtimeNs, hash].join('/'), bytes: byteLength }
}

export function replace(path: string, expected: string, text: string) {
  if (Buffer.byteLength(text) > limit) throw Error('too large')
  const stage = join(dirname(path), '.trial-' + randomUUID())
  writeFileSync(stage, text, { flush: true, flag: 'wx' })
  try {
    if (observe(path).version !== expected) throw Error('version conflict')
    renameSync(stage, path)
  } catch (e) { unlinkSync(stage); throw e }
}

export interface SearchFilesOptions {
  pattern: string
  fixedStrings?: boolean
  caseInsensitive?: boolean
  glob?: string
  maxBytes?: number
  signal?: AbortSignal
}

export async function searchFiles(
  launch: Launch,
  policy: Policy,
  path: string,
  opts: SearchFilesOptions,
): Promise<{ output: string; truncated: boolean; exitCode: number }> {
  const pattern = opts.pattern
  if (!pattern || pattern.length > 512 || /[\r\n\0]/.test(pattern)) throw Error('invalid pattern')
  const maxBytes = opts.maxBytes ?? DEFAULT_SEARCH_MAX_BYTES
  opts.signal?.throwIfAborted()
  const rgArgs = ['--no-config', '-n', '--no-heading', '--color=never']
  if (opts.fixedStrings) rgArgs.push('-F')
  if (opts.caseInsensitive) rgArgs.push('-i')
  if (typeof opts.glob === 'string' && opts.glob.trim() !== '') {
    if (/[\r\n\0]/.test(opts.glob)) throw Error('invalid glob')
    rgArgs.push('--iglob', opts.glob.trim())
  }
  rgArgs.push('--', pattern, path)

  const proc = launch({ ...policy, mode: 'read-only' }, rgPath, rgArgs)
  const chunks: Buffer[] = []
  const errChunks: Buffer[] = []
  let total = 0
  let truncated = false
  try {
    for (;;) {
      opts.signal?.throwIfAborted()
      const code = proc.exitCode()
      const chunk = proc.read('stdout')
      const errChunk = proc.read('stderr')
      if (errChunk.length > 0 && errChunks.length < 32) errChunks.push(errChunk)
      if (chunk.length > 0) {
        if (total + chunk.length > maxBytes) {
          const remaining = Math.max(0, maxBytes - total)
          if (remaining > 0) chunks.push(chunk.subarray(0, remaining))
          total = maxBytes
          truncated = true
          return {
            output: Buffer.concat(chunks).toString('utf8'),
            truncated: true,
            exitCode: 0,
          }
        }
        chunks.push(chunk)
        total += chunk.length
      }
      if (code !== undefined && chunk.length === 0) {
        const output = Buffer.concat(chunks).toString('utf8')
        if (code !== 0 && code !== 1) {
          if (output.length > 0) {
            return { output, truncated, exitCode: code }
          }
          const stderrText = Buffer.concat(errChunks).toString('utf8').trim()
          throw Error(stderrText ? `search failed (exit ${code}): ${stderrText}` : `search exit ${code}`)
        }
        return { output, truncated, exitCode: code }
      }
      await delay(5)
    }
  } finally {
    await proc.stop()
  }
}

export interface ListFilesOptions {
  glob?: string
  maxBytes?: number
  signal?: AbortSignal
}

export async function listFiles(
  launch: Launch,
  policy: Policy,
  path: string,
  opts: ListFilesOptions = {},
): Promise<{ files: string[]; truncated: boolean }> {
  const maxBytes = opts.maxBytes ?? DEFAULT_SEARCH_MAX_BYTES * 2
  opts.signal?.throwIfAborted()
  const rgArgs = ['--no-config', '--files', '--color=never']
  if (typeof opts.glob === 'string' && opts.glob.trim() !== '') {
    if (/[\r\n\0]/.test(opts.glob)) throw Error('invalid glob')
    rgArgs.push('--iglob', opts.glob.trim())
  }
  rgArgs.push('--', path)

  const proc = launch({ ...policy, mode: 'read-only' }, rgPath, rgArgs)
  const chunks: Buffer[] = []
  const errChunks: Buffer[] = []
  let total = 0
  let truncated = false
  try {
    for (;;) {
      opts.signal?.throwIfAborted()
      const code = proc.exitCode()
      const chunk = proc.read('stdout')
      const errChunk = proc.read('stderr')
      if (errChunk.length > 0 && errChunks.length < 32) errChunks.push(errChunk)
      if (chunk.length > 0) {
        if (total + chunk.length > maxBytes) {
          const remaining = Math.max(0, maxBytes - total)
          if (remaining > 0) chunks.push(chunk.subarray(0, remaining))
          truncated = true
          break
        }
        chunks.push(chunk)
        total += chunk.length
      }
      if (code !== undefined && chunk.length === 0) {
        if (code !== 0 && code !== 1 && chunks.length === 0) {
          const stderrText = Buffer.concat(errChunks).toString('utf8').trim()
          throw Error(stderrText ? `listFiles failed (exit ${code}): ${stderrText}` : `listFiles exit ${code}`)
        }
        break
      }
      await delay(5)
    }
  } finally {
    await proc.stop()
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  const files = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  if (truncated && files.length > 0) files.pop()
  return { files, truncated }
}

export async function search(launch: Launch, policy: Policy, path: string, pattern: string, signal: AbortSignal) {
  if (!pattern || pattern.length > 256 || /[\r\n\0]/.test(pattern)) throw Error('invalid pattern')
  signal.throwIfAborted()
  const proc = launch({ ...policy, mode: 'read-only' }, rgPath, ['--no-config', '-n', '-F', '--', pattern, path])
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const code = proc.exitCode()
      const chunk = proc.read('stdout')
      if (proc.read('stderr').length || (total += chunk.length) > 65536) throw Error('search failed or truncated')
      if (chunk.length) chunks.push(chunk)
      if (code !== undefined && !chunk.length) {
        if (code !== 0 && code !== 1) throw Error('search exit ' + code)
        return Buffer.concat(chunks).toString('utf8')
      }
      await delay(5)
    }
  } finally { await proc.stop() }
}
