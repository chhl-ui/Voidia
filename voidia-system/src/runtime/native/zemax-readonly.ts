/**
 * R1 · Voidia-owned Zemax read-only host bridge.
 *
 * The model sees one typed tool (`zemax_readonly`) and can only pass
 * `{ op: 'status' | 'first_order' | 'release' }`. Paths, executable, snapshot,
 * endpoint and token are all owner-configured / host-private. The bridge runs
 * in the trusted native host, never in the model's pwsh sandbox, so the model
 * never loads Python or receives a daemon credential.
 *
 * This module deliberately does not accept a lens path, script, arbitrary
 * command, endpoint, timeout or actor from the model. Adding an operation is a
 * product-code change with its own tests.
 */
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { isWithin, realpathBestEffort } from '../../authority/index.ts'
import { listOpticStudioPids, spawnZemaxCli, type ZemaxCliResult } from '../tools/zemax-host-exec.ts'
import { buildFirstOrderReport } from './zemax-first-order-report.ts'
import { fail, sanitizeError, sha256File } from './zemax-readonly-shared.ts'
import type { ZemaxReadonlyConfig } from './zemax-readonly-config.ts'
export { ZEMAX_READONLY_CONFIG_FILE, loadZemaxReadonlyConfig, parseZemaxReadonlyConfig, readZemaxReadonlyConfig, isProtectedZemaxPath, resolveZemaxConfigPath } from './zemax-readonly-config.ts'
export type { ZemaxReadonlyConfig, ZemaxReadonlyConfigLoad } from './zemax-readonly-config.ts'
export { ZEMAX_FIRST_ORDER_TOLERANCE } from './zemax-first-order-report.ts'

const ZEMAX_READONLY_TOOL_NAME = 'zemax_readonly'
const OPS = ['status', 'first_order', 'release'] as const
type ZemaxOp = typeof OPS[number]

export type ZemaxCliRunner = (
  file: string,
  args: readonly string[],
  options: { signal?: AbortSignal; timeoutMs: number; env: NodeJS.ProcessEnv },
) => Promise<ZemaxCliResult>

export interface ZemaxReadonlyDeps {
  dataRoot: string
  workspace: string
  protectedRoots: () => readonly string[]
  config: ZemaxReadonlyConfig
  /** Tests inject a fake runner; production uses the trusted spawn below. */
  runCli?: ZemaxCliRunner
  /** Tests inject a fake process list; production queries OpticStudio.exe PIDs. */
  listOpticStudioPids?: () => number[]
}

function parseJson(stdout: string): unknown {
  const text = stdout.trim()
  try { return JSON.parse(text) } catch { fail('CLI did not return JSON') }
}

export interface ZemaxReadonlyTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  execute(args: Record<string, unknown>, ctx: { sessionId: string; signal?: AbortSignal }): Promise<{ content: string; isError: boolean }>
}

export interface ZemaxReadonlyHandle {
  tool: ZemaxReadonlyTool
  clearSession(sessionId: string): Promise<void>
  dispose(): Promise<void>
}

/**
 * Build the one model-visible tool. It is only constructed when the owner
 * config file exists and enabled=true (see loadZemaxReadonlyConfig).
 */
export function createZemaxReadonlyTool(deps: ZemaxReadonlyDeps): ZemaxReadonlyHandle {
  const { config, dataRoot } = deps
  if (!config.enabled) fail('disabled')
  const realWorkspace = realpathBestEffort(deps.workspace)
  for (const [field, value] of [['pythonExe', config.pythonExe], ['cliPath', config.cliPath], ['probeScript', config.probeScript]] as const) {
    const real = realpathBestEffort(value)
    if (isWithin(real, realWorkspace)) fail(`config.${field} is inside the model-writable workspace`)
    if (!existsSync(real)) fail(`trusted ${field} missing`)
  }
  if (!existsSync(config.pythonExe)) fail('trusted Python missing')
  if (sha256File(realpathBestEffort(config.cliPath)) !== config.cliSha256) fail('trusted CLI hash mismatch')
  if (sha256File(realpathBestEffort(config.probeScript)) !== config.probeSha256) fail('trusted probe hash mismatch')
  if (!existsSync(config.sourceLens)) fail('source lens missing')
  if (!lstatSync(config.sourceLens).isFile() || lstatSync(config.sourceLens).isSymbolicLink()) fail('source lens must be a regular non-symlink file')
  if (sha256File(config.sourceLens) !== config.lensSha256) fail('source lens hash mismatch at startup')

  const baseDir = join(dataRoot, 'zemax-readonly')
  const snapshotDir = join(baseDir, 'snapshots')
  const sessionsDir = join(baseDir, 'sessions')
  const snapshotPath = join(snapshotDir, `${config.lensSha256}.zmx`)
  const active = new Map<string, { endpoint: string; started: boolean; opticPids: number[] }>()
  const listPids = deps.listOpticStudioPids ?? listOpticStudioPids
  let frozenSnapshot: { size: number; mtimeMs: number } | undefined
  let closedReason: string | undefined

  const env = (): NodeJS.ProcessEnv => {
    const win = process.env.SystemRoot || 'C:\\Windows'
    // ANSYS' license client keeps a log file open under TEMP after the ZOS
    // application exits. Do not point TEMP at this run's evidence directory
    // (it would block cleanup even after the daemon/OpticStudio PIDs exit).
    const tmp = process.env.TEMP || process.env.TMP || join(win, 'Temp')
    // Explicit allow-list: never inherit model-provider credentials. The
    // ANSYS license variables are non-secret licence lookup settings needed
    // by OpticStudio's ZOS-API initializer in a clean child environment.
    const allow = [
      'SystemRoot', 'WINDIR', 'SystemDrive', 'COMSPEC', 'USERPROFILE', 'USERNAME', 'USERDOMAIN',
      'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'APPDATA', 'PROGRAMDATA', 'PROGRAMFILES',
      'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432',
      'PROGRAMW6432', 'ALLUSERSPROFILE', 'COMPUTERNAME', 'NUMBER_OF_PROCESSORS',
      'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'OS', 'PATHEXT', 'PSModulePath',
      'ANSYS261_DIR', 'ANSYSLIC_DIR', 'ANSYSLMD_LICENSE_FILE',
    ]
    const out: NodeJS.ProcessEnv = {}
    for (const k of allow) if (process.env[k] !== undefined) out[k] = process.env[k]
    return {
      ...out,
      SystemRoot: win, WINDIR: win, SystemDrive: process.env.SystemDrive || 'C:',
      COMSPEC: process.env.COMSPEC || join(win, 'System32', 'cmd.exe'),
      USERPROFILE: process.env.USERPROFILE || homedir(),
      PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
      NUMBER_OF_PROCESSORS: process.env.NUMBER_OF_PROCESSORS || '1',
      PROCESSOR_ARCHITECTURE: process.env.PROCESSOR_ARCHITECTURE || 'AMD64',
      PATH: `${dirname(config.pythonExe)};${join(win, 'System32')}`,
      TEMP: tmp, TMP: tmp,
      PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8',
    }
  }

  const run = deps.runCli ?? spawnZemaxCli

  async function cli(args: readonly string[], timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    const r = await run(config.pythonExe, [config.cliPath, ...args], { signal, timeoutMs, env: env() })
    if (r.status !== 0) fail(`CLI exit ${r.status ?? 'signal'}: ${sanitizeError(r.stderr || r.stdout)}`)
    return parseJson(r.stdout)
  }

  function endpointFor(sessionId: string): string {
    const id = createHash('sha256').update(sessionId).digest('hex').slice(0, 24)
    return join(sessionsDir, id, 'endpoint.json')
  }

  function snapshot(): string {
    mkdirSync(snapshotDir, { recursive: true })
    if (frozenSnapshot === undefined) {
      // Freeze once: verify the owner source, copy, verify the snapshot.
      if (!lstatSync(config.sourceLens).isFile() || sha256File(config.sourceLens) !== config.lensSha256) fail('source lens hash mismatch')
      copyFileSync(config.sourceLens, snapshotPath)
      const st = lstatSync(snapshotPath)
      if (st.isSymbolicLink() || st.size !== lstatSync(config.sourceLens).size || sha256File(snapshotPath) !== config.lensSha256) fail('snapshot hash mismatch')
      frozenSnapshot = { size: st.size, mtimeMs: st.mtimeMs }
      return snapshotPath
    }
    // The private snapshot is now the only opened input. Its SHA256 was
    // checked above; only metadata changes (cheap) trigger another hash.
    const st = existsSync(snapshotPath) ? lstatSync(snapshotPath) : undefined
    if (st === undefined || !st.isFile() || st.isSymbolicLink()) fail('snapshot missing or replaced')
    if (st.size !== frozenSnapshot.size || st.mtimeMs !== frozenSnapshot.mtimeMs) {
      if (sha256File(snapshotPath) !== config.lensSha256) fail('snapshot hash mismatch')
      frozenSnapshot = { size: st.size, mtimeMs: st.mtimeMs }
    }
    return snapshotPath
  }

  async function ensureStarted(sessionId: string, snapshotPathForStart: string, signal?: AbortSignal): Promise<string> {
    const endpoint = endpointFor(sessionId)
    let a = active.get(sessionId)
    if (a === undefined) { a = { endpoint, started: false, opticPids: [] }; active.set(sessionId, a) }
    if (a.started && existsSync(endpoint)) return endpoint
    mkdirSync(dirname(endpoint), { recursive: true })
    // A stale daemon on our private per-session endpoint is never trusted as
    // readonly by assumption: clear it, then start the restricted mode.
    if (existsSync(endpoint)) {
      // Cleanup is not cancellable by the caller's signal: a cancelled or
      // timed-out start must not leave its own instance behind. No signal is
      // passed to the stop command.
      await cli(['--endpoint', endpoint, '--json', 'stop', '--timeout', '15'], 30_000)
    }
    const pidsBefore = new Set(listPids())
    try {
      const out = await cli([
        '--endpoint', endpoint, '--json', 'start', '--mode', 'standalone',
        '--idle-timeout', String(config.idleTimeoutSec), '--timeout', '90',
        '--readonly', '--readonly-snapshot', snapshotPathForStart, '--readonly-probe', config.probeScript,
      ], 120_000, signal)
      const o = out as { ok?: unknown }
      if (o.ok !== true) fail('daemon start not ok')
      a.started = true
      a.opticPids = [...new Set([...a.opticPids, ...listPids().filter((pid) => !pidsBefore.has(pid))])]
      return endpoint
    } catch (error) {
      // A failed/aborted start can still have launched OpticStudio or published
      // an endpoint. Remember only the PIDs that appeared during this start so
      // the caller's cleanup can wait for exactly this session's instance.
      a.opticPids = [...new Set([...a.opticPids, ...listPids().filter((pid) => !pidsBefore.has(pid))])]
      throw error
    }
  }

  async function release(sessionId: string): Promise<boolean> {
    const a = active.get(sessionId)
    const endpoint = a?.endpoint ?? endpointFor(sessionId)
    if (a === undefined && !existsSync(endpoint)) return false
    // Stop only this session's private endpoint. The stop call deliberately
    // carries no caller signal and the ownership entry is kept until the
    // endpoint, process exit and tracked OpticStudio children are confirmed.
    if (existsSync(endpoint)) {
      await cli(['--endpoint', endpoint, '--json', 'stop', '--timeout', '15'], 30_000)
      if (existsSync(endpoint)) fail('daemon stop left endpoint behind')
    }
    if (a && a.opticPids.length > 0) {
      const deadline = Date.now() + 30_000
      for (;;) {
        const now = new Set(listPids())
        const alive = a.opticPids.filter((pid) => now.has(pid))
        if (alive.length === 0) break
        if (Date.now() >= deadline) fail('OpticStudio child exit timeout')
        await new Promise((r) => setTimeout(r, 100))
      }
    }
    active.delete(sessionId)
    return true
  }

  async function firstOrder(sessionId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    try {
      const snap = snapshot()
      const endpoint = await ensureStarted(sessionId, snap, signal)
      // The only data route on the restricted daemon; no model path/script or
      // raw `/open` / `/run` command is sent by this bridge.
      const ran = await cli(['--endpoint', endpoint, '--json', 'first-order'], 60_000, signal) as { ok?: unknown; result?: unknown; error?: unknown }
      if (ran.ok !== true || typeof ran.result !== 'object' || ran.result === null) fail('fixed probe did not return a result')
      return buildFirstOrderReport(ran.result, config.lensSha256)
    } catch (error) {
      // A failed, cancelled or timed-out call tears down only this session's
      // service. If that cleanup cannot be confirmed the entry is closed; it
      // never falls back to a local shell/CLI or starts another instance.
      try {
        await release(sessionId)
      } catch (cleanupError) {
        if (closedReason === undefined) closedReason = sanitizeError(cleanupError)
        throw new Error(`${sanitizeError(error)}; cleanup failed: ${sanitizeError(cleanupError)}`)
      }
      throw error
    }
  }

  async function execute(args: Record<string, unknown>, ctx: { sessionId: string; signal?: AbortSignal }): Promise<{ content: string; isError: boolean }> {
    const keys = Object.keys(args ?? {})
    if (keys.length !== 1 || keys[0] !== 'op' || typeof args.op !== 'string' || !OPS.includes(args.op as ZemaxOp)) {
      return { content: 'zemax_readonly: only {"op":"status"|"first_order"|"release"} is accepted; paths, scripts, commands and endpoints are not accepted', isError: true }
    }
    const op = args.op as ZemaxOp
    try {
      if (op === 'status') {
        const a = active.get(ctx.sessionId)
        return { content: JSON.stringify({ ok: true, enabled: closedReason === undefined, closed: closedReason !== undefined, sessionServiceActive: a?.started === true && existsSync(endpointFor(ctx.sessionId)), ops: OPS }), isError: false }
      }
      if (op === 'release') {
        try {
          const released = await release(ctx.sessionId)
          return { content: JSON.stringify({ ok: true, op, released }), isError: false }
        } catch (cleanupError) {
          if (closedReason === undefined) closedReason = sanitizeError(cleanupError)
          throw cleanupError
        }
      }
      if (closedReason !== undefined) return { content: `zemax_readonly: entry closed after cleanup failure: ${closedReason}`, isError: true }
      if (ctx.signal?.aborted) return { content: 'zemax_readonly: cancelled', isError: true }
      const result = await firstOrder(ctx.sessionId, ctx.signal)
      return { content: JSON.stringify({ ok: true, op, ...result }), isError: false }
    } catch (err) {
      return { content: `zemax_readonly: ${sanitizeError(err)}`, isError: true }
    }
  }

  const tool: ZemaxReadonlyTool = {
    name: ZEMAX_READONLY_TOOL_NAME,
    description:
      'Owner-enabled, read-only Zemax interface. op=status reports whether this session has a Voidia-owned Zemax service; '
      + 'op=first_order opens the owner-approved lens snapshot and returns LDE wavelength/glass/thickness/radius plus first-order EFL and F/#; '
      + 'op=release stops only this session\'s Voidia-owned Zemax service. No path, script, Python, command, endpoint or write argument is accepted.',
    parameters: {
      type: 'object',
      properties: { op: { type: 'string', enum: [...OPS], description: 'status | first_order | release' } },
      required: ['op'],
      additionalProperties: false,
    },
    execute,
  }

  return {
    tool,
    async clearSession(sessionId) {
      try { await release(sessionId) } catch (err) { if (closedReason === undefined) closedReason = sanitizeError(err) }
    },
    async dispose() {
      for (const id of [...active.keys()]) {
        try { await release(id) } catch (err) { if (closedReason === undefined) closedReason = sanitizeError(err) }
      }
    },
  }
}
