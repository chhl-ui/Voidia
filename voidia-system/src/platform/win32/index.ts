/** Windows x64 trial only. Only host-selected disposable roots. No production root or caller environment. */
import { formatUnknownError } from '../../core/error-text.ts'
import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import ffi from 'koffi'
import type { Launch, Policy } from '../contracts.ts'
import { buildCommandLine, containerAccess, createJob, empty, encodeWindowsEnvironment, localToken, terminate } from './restricted.mjs'

const k = ffi.load('kernel32.dll')
const u = ffi.load('userenv.dll')
const adv = ffi.load('advapi32.dll')
const error = k.func('uint32_t GetLastError()')
const close = k.func('int CloseHandle(void *)')
const count = k.func('int GetProcessHandleCount(void *, _Out_ uint32_t *)')
const self = k.func('void *GetCurrentProcess()')
const makeProfile = u.func('int CreateAppContainerProfile(str16, str16, str16, void *, uint32_t, _Out_ void **)')
const dropProfile = u.func('int DeleteAppContainerProfile(str16)')
const freeSid = adv.func('void *FreeSid(void *)')
const createPipe = k.func('int CreatePipe(_Out_ void **, _Out_ void **, void *, uint32_t)')
const inherit = k.func('int SetHandleInformation(void *, uint32_t, uint32_t)')
const init = k.func('int InitializeProcThreadAttributeList(void *, uint32_t, uint32_t, _Inout_ size_t *)')
const update = k.func('int UpdateProcThreadAttribute(void *, uint32_t, uint64_t, void *, size_t, void *, void *)')
const release = k.func('void DeleteProcThreadAttributeList(void *)')
const params = 'str16, void *, void *, void *, int, uint32_t, void *, str16, void *, void *)'
const create = k.func('int CreateProcessW(' + params)
const restricted = adv.func('int CreateProcessAsUserW(void *, ' + params)
const write = k.func('int WriteFile(void *, void *, uint32_t, _Out_ uint32_t *, void *)')
const peek = k.func('int PeekNamedPipe(void *, void *, uint32_t, void *, _Out_ uint32_t *, void *)')
const read = k.func('int ReadFile(void *, void *, uint32_t, _Out_ uint32_t *, void *)')
const wait = k.func('uint32_t WaitForSingleObject(void *, uint32_t)')
const exit = k.func('int GetExitCodeProcess(void *, _Out_ uint32_t *)')
const query = k.func('int QueryInformationJobObject(void *, int, void *, uint32_t, void *)')
const createFile = k.func('void *CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)')
const terminateJobApi = k.func('int TerminateJobObject(void *, uint32_t)')

function check(ok: unknown, op: string) {
  if (!ok) throw Error(op + ' Win32 ' + error())
}
export function handleCount() {
  const n = [0]
  check(count(self(), n), 'GetProcessHandleCount')
  return n[0]
}
function validate(p: Policy, allowAnyWorkspace = false) {
  if (process.arch !== 'x64' || !p.identity || !p.sessionId || !['local', 'appcontainer'].includes(p.backend) ||
      !['workspace-write', 'read-only', 'danger-full-access'].includes(p.mode)) throw Error('invalid policy')
  const ws = realpathSync.native(p.workspace)
  const parent = dirname(ws)
  const base = dirname(parent)
  if (ws !== p.workspace || !lstatSync(ws).isDirectory() || lstatSync(ws).isSymbolicLink()) {
    throw Error('invalid workspace')
  }
  if (allowAnyWorkspace) {
    if (ws === parse(ws).root) throw Error('refuse drive root workspace')
  } else if (basename(ws) !== 'workspace' ||
      !(base === realpathSync.native(tmpdir()) && /^(?:voidia|prts)-(native|g09)-[\w-]+$/.test(basename(parent)) ||
        base === parse(ws).root && /^(?:voidia|prts)-g09-\w+$/.test(basename(parent)))) {
    throw Error('invalid trial workspace')
  }
  const path = join(ws, '.git')
  const git = lstatSync(path, { throwIfNoEntry: false })
  if (git && !git.isDirectory() && (!git.isFile() || git.nlink !== 1)) throw Error('linked .git')
  return git && { path, flags: git.isDirectory() ? 3 : 0 }
}
function addresses(...handles: bigint[]) {
  const buf = Buffer.alloc(handles.length * 8)
  handles.forEach((h, i) => buf.writeBigUInt64LE(h, i * 8))
  return buf
}
function spawnWithAttributes(o: {
  program: string
  args: string[]
  cwd: string
  env: Record<string, string>
  stdio: bigint[]
  job: bigint
  token?: bigint
  sid?: bigint
  opLabel: string
}) {
  const attributes: [bigint, Buffer][] = [
    [0x20002n, addresses(...o.stdio)], // inherit only listed handles
    [0x2000dn, addresses(o.job)], // atomic Job assignment before first instruction
  ]
  if (o.sid) attributes.push([0x20009n, addresses(o.sid, 0n, 0n)]) // zero network capabilities
  const size = [0]
  init(null, attributes.length, 0, size)
  const list = Buffer.alloc(Number(size[0]))
  check(init(list, attributes.length, 0, size), 'attribute list')
  try {
    for (const [key, buf] of attributes) check(update(list, 0, key, buf, BigInt(buf.length), null, null), 'attribute ' + key)
    const si = Buffer.alloc(112) // STARTUPINFOEXW x64
    si.writeUInt32LE(si.length)
    si.writeUInt32LE(0x101, 60) // USESTDHANDLES | USESHOWWINDOW (hidden)
    addresses(...o.stdio, ffi.address(list)).copy(si, 80)
    const pi = Buffer.alloc(24)
    const envBlock = encodeWindowsEnvironment(o.env)
    const cmdLine = Buffer.from(buildCommandLine(o.program, o.args) + '\0', 'utf16le')
    const options = [o.program, cmdLine, null, null, 1, 0x80400, envBlock, o.cwd, si, pi]
    check(o.token ? restricted(o.token, ...options) : create(...options), o.opLabel)
    close(pi.readBigUInt64LE(8))
    return { handle: pi.readBigUInt64LE(0), pid: pi.readUInt32LE(16) }
  } finally {
    release(list)
  }
}

function createChild(p: Policy, program: string, args: string[], stdio: bigint[], job: bigint, token?: bigint, sid?: bigint) {
  const win = process.env.SystemRoot!
  const pathParts = [dirname(program), join(win, 'System32'), win]
  for (const entry of p.pathAppend ?? []) {
    if (typeof entry !== 'string') continue
    const dir = entry.trim()
    if (dir === '' || !isAbsolute(dir) || dir.includes('\0') || dir.includes(';')) continue
    if (!pathParts.includes(dir)) pathParts.push(dir)
  }
  const baseEnv: Record<string, string> = {
    SystemRoot: win,
    WINDIR: win,
    SystemDrive: parse(win).root.slice(0, 2),
    PATH: pathParts.join(';'),
    // PowerShell needs PATHEXT to fully capture native-command stdout
    // through its pipeline. Without it external programs (python, cmd
    // shims) ran fine but their output disappeared.
    PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC',
    ProgramFiles: process.env.ProgramFiles!,
    USERPROFILE: process.env.USERPROFILE!,
    LOCALAPPDATA: process.env.LOCALAPPDATA!,
    APPDATA: process.env.APPDATA!,
    ComSpec: join(win, 'System32', 'cmd.exe'),
    TEMP: p.workspace,
    TMP: p.workspace,
    POWERSHELL_TELEMETRY_OPTOUT: '1',
    POWERSHELL_UPDATECHECK: 'Off',
  }
  if (p.extraEnv) {
    for (const [key, value] of Object.entries(p.extraEnv)) {
      if (!key || key.includes('\0') || key.includes('=') || typeof value !== 'string' || value.includes('\0')) continue
      baseEnv[key] = value
    }
  }
  return spawnWithAttributes({
    program, args, cwd: p.workspace, env: baseEnv, stdio, job, token, sid,
    opLabel: 'create isolated process',
  })
}

function openProcessInternal(
  p: Policy,
  program: string,
  args: string[],
  allowAnyWorkspace: boolean,
): ReturnType<Launch> {
  p = { ...p, workspace: realpathSync.native(p.workspace) }
  const git = validate(p, allowAnyWorkspace)
  if (!isAbsolute(program) || [program, ...args].some(s => s.includes('\0'))) throw Error('invalid command')
  const job = createJob()
  const owned = new Set<bigint>([job])
  let profile: string | undefined
  let sid: bigint | undefined
  let token: bigint | undefined
  let aclRollback: (() => void) | undefined
  function pipe(input: boolean) {
    const r = [0n], w = [0n]
    check(createPipe(r, w, null, 65536), 'CreatePipe')
    owned.add(r[0]); owned.add(w[0])
    const [child, host] = input ? [r[0], w[0]] : [w[0], r[0]]
    check(inherit(child, 1, 1), 'inherit stdio')
    return { child, host }
  }
  function cleanup() {
    const failures = []
    for (const h of owned) if (!close(h)) failures.push('close ' + error())
    owned.clear()
    if (token !== undefined) {
      if (!close(token)) failures.push('token')
      token = undefined
    }
    if (aclRollback) {
      try { aclRollback(); aclRollback = undefined } catch (e) { failures.push('revoke ACE ' + (formatUnknownError(e)).slice(0, 300)) }
    }
    if (sid !== undefined) {
      if (freeSid(sid)) failures.push('free SID')
      sid = undefined
    }
    if (profile !== undefined) {
      const targetProfile = profile
      profile = undefined
      // A just-terminated tree can keep the package profile alive for a few
      // more milliseconds. Retry briefly instead of marking an otherwise
      // successful command failed; a persistent failure is still reported.
      let dropped = dropProfile(targetProfile)
      if (dropped !== 0) {
        const sleeper = new Int32Array(new SharedArrayBuffer(4))
        for (let i = 0; i < 8 && dropped !== 0; i++) {
          Atomics.wait(sleeper, 0, 0, 50)
          dropped = dropProfile(targetProfile)
        }
      }
      if (dropped !== 0) failures.push('delete profile ' + targetProfile)
    }
    if (failures.length) throw Error('cleanup unknown: ' + failures.join(', '))
  }
  try {
    const writable = p.mode === 'workspace-write'
    if (p.mode !== 'danger-full-access') {
      if (p.backend === 'local') {
        token = localToken(p.workspace, git, writable)
        if (!token) throw Error('missing token')
      } else {
        const name = 'Voidia.Trial.' + randomUUID()
        const out = [0n]
        const hr = makeProfile(name, name, name, null, 0, out)
        if (hr !== 0) throw Error('CreateAppContainerProfile ' + hr)
        profile = name
        sid = out[0]
        if (!sid) throw Error('missing SID')
        const roFiles: string[] = []
        if (allowAnyWorkspace && Array.isArray(p.readOnlyFiles)) {
          for (const f of p.readOnlyFiles) {
            if (typeof f !== 'string' || !isAbsolute(f) || f.includes('\0')) throw Error('invalid readOnlyFile')
            const rf = realpathSync.native(f)
            const st = lstatSync(rf)
            if (!st.isFile() || st.isSymbolicLink()) throw Error('readOnlyFile must be regular file')
            roFiles.push(rf)
          }
        }
        aclRollback = containerAccess(p.workspace, git, sid, writable, roFiles)
      }
    }
    const stdin = pipe(true), stdout = pipe(false), stderr = pipe(false)
    const stdio = [stdin.child, stdout.child, stderr.child]
    const { handle, pid } = createChild(p, program, args, stdio, job, token, sid)
    owned.add(handle)
    for (const h of stdio) { check(close(h), 'close child pipe'); owned.delete(h) }
    let stopping: Promise<void> | undefined
    let pending: Promise<void> | undefined
    let writeError: Error | undefined
    async function stop() {
      // Keep the first failure. Only an error labelled "cleanup unknown"
      // means the job was observed empty before cleanup ran; any other error
      // (e.g. tree exit unknown) must stay distinguishable so the caller can
      // refuse to reuse the shell handle.
      let treeError: unknown
      let treeReclaimed = false
      try {
        if (!empty(job)) terminate(job)
        const deadline = performance.now() + 1500
        while (!empty(job)) {
          if (performance.now() >= deadline) throw Error('tree exit unknown')
          await delay(5)
        }
        treeReclaimed = true
        await pending
      } catch (error) { treeError = error }
      let cleanupError: unknown
      try { cleanup() } catch (error) { cleanupError = error }
      if (treeError !== undefined) {
        const first = formatUnknownError(treeError)
        if (cleanupError !== undefined) {
          const second = formatUnknownError(cleanupError)
          throw Error(first + '; cleanup also failed: ' + second)
        }
        throw treeError
      }
      // cleanup() throws "cleanup unknown: ..." only after the job was
      // confirmed empty (treeReclaimed) — the process tree is known reclaimed.
      if (cleanupError !== undefined) throw cleanupError
      if (!treeReclaimed) throw Error('tree exit unknown')
    }
    return {
      pid,
      stop() { return stopping ??= stop() },
      members() {
        if (stopping) return []
        const members = Buffer.alloc(8 + 8 * 1024)
        check(query(job, 3, members, members.length, null), 'Job members')
        return Array.from({ length: members.readUInt32LE(4) }, (_, i) => Number(members.readBigUInt64LE(8 + 8 * i)))
      },
      exitCode() {
        if (stopping) throw Error('stopped')
        if (writeError) throw writeError
        const state = wait(handle, 0)
        if (state === 258) return
        check(state === 0, 'wait')
        const code = [0]
        check(exit(handle, code), 'exit code')
        return code[0]
      },
      write(data) {
        if (stopping || pending) throw Error('stdin unavailable')
        const sent = [0]
        pending = new Promise<void>(resolve => {
          write.async(stdin.host, data, data.length, sent, null, (err: unknown, result: unknown) => {
            if (err || !result || sent[0] !== data.length) writeError = Error('incomplete stdin')
            pending = undefined
            resolve()
          })
        })
      },
      read(channel) {
        if (stopping) throw Error('stopped')
        const h = channel === 'stdout' ? stdout.host : stderr.host
        const size = [0]
        if (!peek(h, null, 0, null, size, null)) {
          const code = error()
          if (code === 109) return Buffer.alloc(0)
          throw Error('peek ' + code)
        }
        const buf = Buffer.alloc(Math.min(65536, size[0]))
        if (!buf.length) return buf
        const got = [0]
        check(read(h, buf, buf.length, got, null), 'read')
        return buf.subarray(0, got[0])
      },
    }
  } catch (e) { cleanup(); throw e }
}

export const openProcess: Launch = (p, program, args) => openProcessInternal(p, program, args, false)
export const openRuntimeProcess: Launch = (p, program, args) => openProcessInternal(p, program, args, true)

export interface SpawnedCurrentTokenJob {
  pid: number
  exitCode(): number | undefined
  isEmpty(): boolean
  terminate(exitCode: number): void
  close(): void
}

function isInvalidWin32Handle(h: unknown): boolean {
  return h === null || h === undefined || h === 0n || h === -1n || h === 0xffffffffffffffffn
}

/**
 * 在当前令牌下把子进程原子绑定进 kill-on-close Job Object（K3 守护进程专用）。
 * 句柄列表仅继承 stdin(NUL)/stdoutPath/stderrPath，避免父进程命名管道句柄泄漏给子进程。
 */
export function spawnCurrentTokenJob(o: {
  command: string
  args: string[]
  cwd: string
  env: Record<string, string>
  stdoutPath: string
  stderrPath: string
}): SpawnedCurrentTokenJob {
  if (process.platform !== 'win32') {
    throw new Error('spawnCurrentTokenJob: only supported on Windows (Job Objects)')
  }
  const sa = Buffer.alloc(24)
  sa.writeUInt32LE(24, 0)
  sa.writeUInt32LE(1, 16) // bInheritHandle = TRUE

  const openedStdio: bigint[] = []
  const openStdio = (path: string, access: number, share: number, disposition: number): bigint => {
    const h = createFile(path, access, share, sa, disposition, 0x80, null) as bigint
    if (isInvalidWin32Handle(h)) throw Error(`CreateFileW(${path}) Win32 ${error()}`)
    openedStdio.push(h)
    return h
  }

  let job: bigint | undefined
  try {
    const stdinH = openStdio('NUL', 0x80000000, 3, 3) // GENERIC_READ, OPEN_EXISTING
    const stdoutH = openStdio(o.stdoutPath, 0x00000004, 7, 4) // FILE_APPEND_DATA, OPEN_ALWAYS
    const stderrH = openStdio(o.stderrPath, 0x00000004, 7, 4) // FILE_APPEND_DATA, OPEN_ALWAYS
    job = createJob()
    const stdio = [stdinH, stdoutH, stderrH]
    const { handle: procHandle, pid } = spawnWithAttributes({
      program: o.command, args: o.args, cwd: o.cwd, env: o.env, stdio, job,
      opLabel: 'CreateProcessW(job)',
    })

    const jobHandle = job
    job = undefined // ownership transferred
    let closed = false
    return {
      pid,
      exitCode() {
        const state = wait(procHandle, 0)
        if (state === 258) return undefined // WAIT_TIMEOUT
        check(state === 0, 'WaitForSingleObject')
        const code = [0]
        check(exit(procHandle, code), 'GetExitCodeProcess')
        return code[0]
      },
      isEmpty: () => empty(jobHandle),
      terminate(exitCode: number) {
        check(terminateJobApi(jobHandle, exitCode >>> 0), 'TerminateJobObject')
      },
      close() {
        if (closed) return
        closed = true
        let procErr: unknown
        try {
          check(close(procHandle), 'CloseHandle(runtime process handle)')
        } catch (err) {
          procErr = err
        } finally {
          const jobClosed = close(jobHandle)
          if (procErr !== undefined) throw procErr
          check(jobClosed, 'CloseHandle(runtime job handle)')
        }
      },
    }
  } catch (err) {
    if (job !== undefined) close(job)
    throw err
  } finally {
    for (const h of openedStdio) close(h)
  }
}
