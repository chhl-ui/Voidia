/**
 * Windows CUA protocol 1, rc.4. Only the pinned, owner-installed payload under dataRoot
 * may start. No executable, pipe, environment or working directory comes from tool input.
 * One --serve lease and one named-pipe channel per live session. Never retry dispatch.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { join, resolve } from 'node:path'
import type { Readable } from 'node:stream'
import { sha256hex } from '../../chain/canonical.ts'

const exe = 'dsh-cua-windows.exe'
const runtimeKey = 'fc1740af4f1d96b1c04faba891275af3de2b11e5c3ecefc4d269c2de36508b1e'
// Sorted [relative path, SHA-256] pairs, including the .NET config and satellite DLLs.
const payloadHash = '4bbf31e2862e41d97d2a43e0170ad96a4b04ce999c2150d71f71c8028861f8f1'
const invalidBundle = 'CUA rc.4 integrity check failed. Run npm run install:computer-use with the complete win-x64 directory.'

export function verifiedBundle(dir: string): string[] {
  const files: string[] = []
  function visit(subdir: string) {
    for (const entry of readdirSync(join(dir, subdir), { withFileTypes: true })) {
      const file = subdir + entry.name
      if (entry.isSymbolicLink()) throw Error(invalidBundle)
      if (entry.isDirectory()) visit(file + '/')
      else if (/\.(exe|dll|config)$/i.test(file)) files.push(file)
    }
  }
  try {
    if (!lstatSync(dir).isDirectory()) throw Error(invalidBundle)
    visit('')
    if (files.length !== 38 || sha256hex(JSON.stringify(files.sort().map(file =>
      [file, sha256hex(readFileSync(join(dir, file)))]))) !== payloadHash) throw Error(invalidBundle)
    return files
  } catch { throw Error(invalidBundle) }
}

const config = {
  maxRequestBytes: 65_536, maxResponseBytes: 16 * 1024 * 1024,
  axTimeoutMs: 10_000, textEventIntervalMs: 0, screenshotTimeoutMs: 10_000,
  timeoutMs: 20_000, graceMs: 1500, pollIntervalMs: 25, maxClickHoldMs: 1500,
  recentActivityWindowMs: 'off',
  inputGap: {
    show: 'off', activate: { quietForMs: 1000, maxWaitMs: 4000, events: 'keyboard' },
    useSystemInput: { quietForMs: 500, maxWaitMs: 1000, events: 'all' },
  },
}
const protocolError = 'CUA protocol error. Select the application again.'

type Frame = Record<string, unknown>
export interface CuaClient {
  request(method: string, params: Frame, signal?: AbortSignal): Promise<unknown>
  dispose(): Promise<void>
}

// Bound before decoding, even for a peer that never sends a newline.
export async function* readCuaFrames(stream: Readable, limit: number): AsyncGenerator<Frame> {
  let parts: Buffer[] = []
  let size = 0
  for await (const chunk of stream) {
    const bytes = chunk as Buffer
    let start = 0
    while (start < bytes.length) {
      const lf = bytes.indexOf(10, start)
      const part = bytes.subarray(start, lf < 0 ? bytes.length : lf)
      size += part.length
      if (size > limit) throw Error(protocolError)
      parts.push(part)
      if (lf < 0) break
      const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)))
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(protocolError)
      yield value
      parts = []
      size = 0
      start = lf + 1
    }
  }
  if (size) throw Error(protocolError)
}

async function nextFrame(frames: AsyncGenerator<Frame>): Promise<Frame> {
  const next = await frames.next()
  if (next.done) throw Error('CUA disconnected. Select the application again.')
  return next.value
}

export function openWindowsCua(dataRoot: string): CuaClient {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('CUA requires Windows x64')
  const base = resolve(dataRoot, 'computer-use')
  const dir = join(base, 'win-x64')
  if (lstatSync(base, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error(invalidBundle)
  verifiedBundle(dir)
  const launcher = randomUUID().replaceAll('-', '')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(systemroot|windir|temp|tmp|userprofile|localappdata|appdata|programfiles|programdata|comspec)$/i.test(key)))
  // The connector owns the helper lifetime job, independent of any external DSH host.
  const child = spawn(join(dir, exe), [
    '--serve', '--instance-id', launcher, '--runtime-key', runtimeKey,
    '--connect-timeout-ms', '12000', '--grace-ms', String(config.graceMs),
  ], { env, cwd: dir, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  let socket: Socket | undefined
  let frames: AsyncGenerator<Frame> | undefined
  let closed = false
  let activeId: string | undefined
  let cleanup: Promise<void> | undefined
  const exited = new Promise<void>(resolve => child.once('close', () => {
    closed = true
    socket?.destroy()
    resolve()
  }))
  child.on('error', () => child.stdout.destroy())
  child.stdin.on('error', () => {})
  child.stdout.on('error', () => {})
  async function handshake() {
    const control = readCuaFrames(child.stdout, 8192)
    const ready = await nextFrame(control)
    if (closed || ready.type !== 'ready' || ready.protocol !== 1 || ready.runtimeKey !== runtimeKey
      || ready.launcherId !== launcher || typeof ready.instanceId !== 'string' || !ready.instanceId
      || typeof ready.endpoint !== 'string' || !/^\\\\\.\\pipe\\dsh-cua-[a-f0-9]{64}-[a-f0-9]{64}$/.test(ready.endpoint)
      || !ready.endpoint.endsWith('-' + runtimeKey)) throw Error(protocolError)
    socket = connect(ready.endpoint)
    socket.on('error', () => {})
    frames = readCuaFrames(socket, config.maxResponseBytes)
    socket.write(JSON.stringify({ type: 'hello', protocol: 1, runtimeKey, config }) + '\n')
    const accepted = await nextFrame(frames)
    if (accepted.type !== 'ready' || accepted.protocol !== 1 || accepted.runtimeKey !== runtimeKey
      || accepted.instanceId !== ready.instanceId || accepted.pid !== ready.pid) throw Error(protocolError)
  }
  function dispose(): Promise<void> {
    if (cleanup) return cleanup
    closed = true
    cleanup = (async () => {
      const timer = setTimeout(() => { socket?.destroy(); child.kill() }, config.graceMs)
      try {
        if (socket?.writable && frames && !activeId) {
          socket.write('{"type":"close"}\n')
          try { await nextFrame(frames) } catch { /* EOF is also terminal */ }
        }
        socket?.destroy()
        child.stdin.end()
        await exited
      } finally { clearTimeout(timer) }
    })()
    return cleanup
  }

  return {
    dispose,
    async request(method, params, signal) {
      if (closed || activeId) throw Error('CUA unavailable or busy')
      const id = randomUUID()
      const frame = JSON.stringify({ id, method, params }) + '\n'
      if (Buffer.byteLength(frame) > config.maxRequestBytes) throw Error('CUA request too large')
      const stop = AbortSignal.any([AbortSignal.timeout(35_000), ...(signal ? [signal] : [])])
      stop.throwIfAborted()
      activeId = id
      const cancel = () => {
        if (socket?.writable) socket.write(JSON.stringify({ type: 'cancel', id }) + '\n')
        void dispose()
      }
      stop.addEventListener('abort', cancel, { once: true })
      try {
        if (!frames) await handshake()
        stop.throwIfAborted()
        if (!frames || !socket?.writable || closed) throw Error(protocolError)
        socket.write(frame)
        for (;;) {
          const reply = await nextFrame(frames)
          stop.throwIfAborted()
          if (method === 'screenshot' && reply.type === 'diagnostic' && reply.requestId === id) continue
          if (reply.id !== id) throw Error(protocolError)
          if (reply.error) {
            const code = (reply.error as Frame).code
            throw Error('CUA ' + (typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'operation failed'))
          }
          if (!Object.hasOwn(reply, 'result')) throw Error(protocolError)
          return reply.result
        }
      } catch (error) {
        await dispose()
        stop.throwIfAborted()
        throw error
      } finally {
        stop.removeEventListener('abort', cancel)
        activeId = undefined
      }
    },
  }
}
