/**
 * Owner-enabled writable Zemax design host bridge (`zemax_design`).
 *
 * Separate from the R1–R4 read-only bridge (`zemax_readonly`): this tool is
 * only registered when `<dataRoot>/zemax-design.config.json` exists with
 * `enabled: true`. It reuses the verified `cli.py` and venv Python in the
 * trusted native host process (never inside the model's pwsh AppContainer).
 *
 * Path-domain discipline (Core Red Line #2):
 * - Every file path argument (`open.path`, `save.path`, `run.scriptPath`) is
 *   resolved relative to `workspace`, checked via `isWithin(realpathBestEffort(...))`
 *   to stay strictly inside `workspace`, and explicitly excluded from
 *   `protectedRoots` and `dataRoot`.
 * - Symlinks are rejected for existing targets; `open`/`save` require `.zmx`
 *   and `run.scriptPath` requires `.py`.
 * - On daemon start, `--allow-write-root <workspace>` is passed explicitly so
 *   the daemon's own `PathPolicy` also enforces workspace write confinement
 *   and blocks `\Zemax\Samples`, `\ANSYS Inc`, and `\Program Files`.
 * - Hot-session Python execution (`op: 'run'`) requires explicit owner opt-in
 *   `allowRun: true` in `zemax-design.config.json`.
 */
import { existsSync, lstatSync, mkdirSync } from 'node:fs'
import { extname, isAbsolute, join, resolve } from 'node:path'
import { isWithin, realpathBestEffort } from '../../authority/index.ts'
import {
  listDescendantOpticStudioPids,
  listOpticStudioPids,
  spawnZemaxCli,
  type ZemaxCliResult,
} from '../tools/zemax-host-exec.ts'
import {
  buildZemaxChildEnv,
  createSessionSerialQueue,
  endpointForSession,
  formatZemaxCliFailure,
  sanitizeError,
  sha256File,
  verifyTrustedAdapterDir,
} from './zemax-readonly-shared.ts'
import type { ZemaxDesignConfig } from './zemax-design-config.ts'
export {
  ZEMAX_DESIGN_CONFIG_FILE,
  loadZemaxDesignConfig,
  parseZemaxDesignConfig,
  readZemaxDesignConfig,
} from './zemax-design-config.ts'
export type { ZemaxDesignConfig, ZemaxDesignConfigLoad } from './zemax-design-config.ts'

const ZEMAX_DESIGN_TOOL_NAME = 'zemax_design'
const OPS = ['status', 'new', 'open', 'inspect', 'set_surface', 'save', 'close', 'run', 'release'] as const
type ZemaxDesignOp = typeof OPS[number]
const INSPECT_WHATS = ['summary', 'lde', 'mfe', 'all'] as const
const SYSTEM_MODES = ['Sequential', 'NonSequential'] as const
const VAR_KEYS = new Set(['radius', 'thickness', 'conic', 'semi_diameter', 'glass'])
const MAX_GLASS_LEN = 64
const MAX_COMMENT_LEN = 256
const DEFAULT_RUN_TIMEOUT_SEC = 300

function fail(message: string): never {
  throw new Error(`[ZEMAX_DESIGN] ${message}`)
}

export type ZemaxDesignCliRunner = (
  file: string,
  args: readonly string[],
  options: { signal?: AbortSignal; timeoutMs: number; env: NodeJS.ProcessEnv; stdin?: string },
) => Promise<ZemaxCliResult>

export interface ZemaxDesignDeps {
  dataRoot: string
  workspace: string
  protectedRoots: () => readonly string[]
  config: ZemaxDesignConfig
  runCli?: ZemaxDesignCliRunner
  listOpticStudioPids?: () => number[]
}

export interface ZemaxDesignTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  execute(args: Record<string, unknown>, ctx: { sessionId: string; signal?: AbortSignal }): Promise<{ content: string; isError: boolean }>
}

export interface ZemaxDesignHandle {
  tool: ZemaxDesignTool
  clearSession(sessionId: string): Promise<void>
  dispose(): Promise<void>
}

function parseJson(stdout: string): unknown {
  const text = stdout.trim()
  try { return JSON.parse(text) } catch { fail('CLI did not return JSON') }
}

function hasWindowsAds(raw: string): boolean {
  // Reject NTFS Alternate Data Streams (`:` anywhere after the optional drive prefix).
  const body = /^[a-zA-Z]:/.test(raw) ? raw.slice(2) : raw
  return body.includes(':')
}

function resolveConfinedPath(
  raw: unknown,
  workspace: string,
  protectedRoots: readonly string[],
  dataRoot: string,
  opts: { field: string; ext: '.zmx' | '.py'; mustExist: boolean },
): string {
  if (typeof raw !== 'string' || raw.trim() === '') fail(`${opts.field} is required`)
  const trimmed = raw.trim()
  if (trimmed.includes('\0') || hasWindowsAds(trimmed)) {
    fail(`${opts.field} contains forbidden path syntax`)
  }
  const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(workspace, trimmed)
  if (hasWindowsAds(candidate)) fail(`${opts.field} contains forbidden path syntax`)
  const realWs = realpathBestEffort(workspace)
  const realCandidate = realpathBestEffort(candidate)
  if (!isWithin(realCandidate, realWs)) fail(`${opts.field} escapes workspace`)
  const blockedRoots = [dataRoot, ...protectedRoots]
  for (const root of blockedRoots) {
    if (isWithin(realCandidate, realpathBestEffort(root))) fail(`${opts.field} targets protected root`)
  }
  if (extname(realCandidate).toLowerCase() !== opts.ext) {
    fail(`${opts.field} must have extension ${opts.ext}`)
  }
  // Use lstatSync instead of existsSync so dangling symlinks are caught and rejected.
  let st: ReturnType<typeof lstatSync> | undefined
  try {
    st = lstatSync(candidate)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      fail(`${opts.field} cannot be inspected: ${sanitizeError(err)}`)
    }
  }
  if (st !== undefined) {
    if (st.isSymbolicLink() || !st.isFile()) fail(`${opts.field} must be a regular non-symlink file`)
  } else if (opts.mustExist) {
    fail(`${opts.field} does not exist`)
  }
  return realCandidate
}

function parseFiniteNumber(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(`${field} must be a finite number`)
  return v
}

function validateSafeText(raw: unknown, field: string, maxLen: number): string {
  if (typeof raw !== 'string') fail(`${field} must be string`)
  if (raw.length > maxLen) fail(`${field} exceeds max length ${maxLen}`)
  if (/[\r\n\0]/.test(raw)) fail(`${field} must not contain control characters`)
  return raw
}

function parseVarArgs(raw: unknown): string[] {
  if (raw === undefined) return []
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail('vars must be an object')
  const pairs: string[] = []
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim()
    if (!VAR_KEYS.has(key)) fail(`unsupported var key: ${key}`)
    if (typeof v !== 'boolean') fail(`vars.${key} must be boolean`)
    pairs.push(`${key}=${v ? 'on' : 'off'}`)
  }
  return pairs
}

function parseRunArgsJson(raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail('args must be an object')
  const clean: Record<string, string | number | boolean> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim()
    if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(key)) fail(`invalid key: ${key}`)
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) fail(`args.${key} must be a finite number`)
      clean[key] = v
    } else if (typeof v === 'string' || typeof v === 'boolean') {
      clean[key] = v
    } else {
      fail(`args.${key} must be string, number or boolean`)
    }
  }
  return JSON.stringify(clean)
}

export function createZemaxDesignTool(deps: ZemaxDesignDeps): ZemaxDesignHandle {
  const { config, dataRoot, workspace } = deps
  if (!config.enabled) fail('disabled')
  const realWorkspace = realpathBestEffort(workspace)
  for (const [field, value] of [['pythonExe', config.pythonExe], ['cliPath', config.cliPath]] as const) {
    const real = realpathBestEffort(value)
    if (isWithin(real, realWorkspace)) fail(`config.${field} is inside the model-writable workspace`)
    if (!existsSync(real)) fail(`trusted ${field} missing`)
  }
  if (sha256File(realpathBestEffort(config.cliPath)) !== config.cliSha256) fail('trusted CLI hash mismatch')
  verifyTrustedAdapterDir(config.cliPath, config.cliSha256, realWorkspace, fail)

  const sessionsDir = join(dataRoot, 'zemax-design', 'sessions')
  const active = new Map<string, { endpoint: string; started: boolean; daemonPid?: number; opticPids: number[]; ownedByDiff: boolean }>()
  const listPids = deps.listOpticStudioPids ?? listOpticStudioPids
  const useDescendantLookup = deps.listOpticStudioPids === undefined
  const run = deps.runCli ?? spawnZemaxCli
  const withSessionLock = createSessionSerialQueue()
  let closedReason: string | undefined

  const env = (): NodeJS.ProcessEnv => buildZemaxChildEnv(config.pythonExe)

  async function cli(args: readonly string[], timeoutMs: number, signal?: AbortSignal, stdin?: string): Promise<unknown> {
    const r = await run(config.pythonExe, [config.cliPath, ...args], { signal, timeoutMs, env: env(), stdin })
    if (r.status !== 0) fail(formatZemaxCliFailure(r.status, r.stderr, r.stdout))
    return parseJson(r.stdout)
  }

  function endpointFor(sessionId: string): string {
    return endpointForSession(sessionsDir, sessionId)
  }

  async function ensureStarted(sessionId: string, signal?: AbortSignal): Promise<string> {
    const endpoint = endpointFor(sessionId)
    let a = active.get(sessionId)
    if (a === undefined) { a = { endpoint, started: false, opticPids: [], ownedByDiff: false }; active.set(sessionId, a) }
    if (a.started && existsSync(endpoint)) return endpoint
    mkdirSync(dirnameSafe(endpoint), { recursive: true })
    if (existsSync(endpoint)) {
      await cli(['--endpoint', endpoint, '--json', 'stop', '--timeout', '15'], 30_000)
    }
    const pidsBefore = new Set(listPids())
    try {
      const out = await cli([
        '--endpoint', endpoint, '--json', 'start', '--mode', 'standalone',
        '--idle-timeout', String(config.idleTimeoutSec), '--timeout', '90',
        '--allow-write-root', realWorkspace,
      ], 120_000, signal) as { ok?: unknown; health?: { pid?: unknown } }
      if (out.ok !== true) fail('daemon start not ok')
      a.started = true
      const dpid = typeof out.health?.pid === 'number' && Number.isInteger(out.health.pid) ? out.health.pid : undefined
      a.daemonPid = dpid
      const descendants = useDescendantLookup && dpid !== undefined ? listDescendantOpticStudioPids(dpid) : undefined
      if (descendants !== undefined) {
        a.opticPids = [...new Set(descendants)]
        a.ownedByDiff = false
      } else {
        a.opticPids = [...new Set([...a.opticPids, ...listPids().filter((pid) => !pidsBefore.has(pid))])]
        a.ownedByDiff = true
      }
      return endpoint
    } catch (error) {
      a.opticPids = [...new Set([...a.opticPids, ...listPids().filter((pid) => !pidsBefore.has(pid))])]
      a.ownedByDiff = true
      throw error
    }
  }

  async function release(sessionId: string): Promise<boolean> {
    const a = active.get(sessionId)
    const endpoint = a?.endpoint ?? endpointFor(sessionId)
    if (a === undefined && !existsSync(endpoint)) return false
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

  async function executeUnlocked(
    args: Record<string, unknown>,
    ctx: { sessionId: string; signal?: AbortSignal },
  ): Promise<{ content: string; isError: boolean }> {
    const op = args?.op
    if (typeof op !== 'string' || !OPS.includes(op as ZemaxDesignOp)) {
      return { content: `zemax_design: op must be one of ${OPS.join(' | ')}`, isError: true }
    }
    try {
      if (op === 'status') {
        const a = active.get(ctx.sessionId)
        const endpoint = endpointFor(ctx.sessionId)
        const activeNow = a?.started === true && existsSync(endpoint)
        let daemon: unknown
        if (activeNow) {
          try { daemon = await cli(['--endpoint', endpoint, '--json', 'status'], 15_000, ctx.signal) } catch { daemon = undefined }
        }
        return {
          content: JSON.stringify({
            ok: true,
            enabled: closedReason === undefined,
            closed: closedReason !== undefined,
            allowRun: config.allowRun,
            sessionServiceActive: activeNow,
            workspace: realWorkspace,
            ops: config.allowRun ? OPS : OPS.filter((x) => x !== 'run'),
            ...(daemon === undefined ? {} : { daemon }),
          }),
          isError: false,
        }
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
      if (closedReason !== undefined) {
        return { content: `zemax_design: entry closed after cleanup failure: ${closedReason}`, isError: true }
      }
      if (ctx.signal?.aborted) return { content: 'zemax_design: cancelled', isError: true }
      if (op === 'run' && !config.allowRun) {
        return { content: 'zemax_design: op=run is disabled by owner config (allowRun=false)', isError: true }
      }

      // Validate op inputs before starting the daemon so bad requests never boot OpticStudio.
      const runTimeoutSec = config.runTimeoutSec ?? DEFAULT_RUN_TIMEOUT_SEC
      const prepared = prepareOp(op as Exclude<ZemaxDesignOp, 'status' | 'release'>, args, workspace, deps.protectedRoots(), dataRoot, runTimeoutSec)

      // Only ensureStarted() failure/abort triggers release(): post-start op errors
      // (e.g., a Python script exception or bad surface row) must keep the session's
      // open unsaved lens intact.
      let endpoint: string
      try {
        endpoint = await ensureStarted(ctx.sessionId, ctx.signal)
      } catch (startError) {
        try {
          await release(ctx.sessionId)
        } catch (cleanupError) {
          if (closedReason === undefined) closedReason = sanitizeError(cleanupError)
          throw new Error(`${sanitizeError(startError)}; cleanup failed: ${sanitizeError(cleanupError)}`)
        }
        throw startError
      }

      const out = await cli(['--endpoint', endpoint, '--json', ...prepared.args], prepared.timeoutMs, ctx.signal, prepared.stdin)
      return { content: JSON.stringify(out), isError: false }
    } catch (err) {
      return { content: `zemax_design: ${sanitizeError(err, 2200)}`, isError: true }
    }
  }

  async function execute(
    args: Record<string, unknown>,
    ctx: { sessionId: string; signal?: AbortSignal },
  ): Promise<{ content: string; isError: boolean }> {
    return withSessionLock(ctx.sessionId, () => executeUnlocked(args, ctx))
  }

  const tool: ZemaxDesignTool = {
    name: ZEMAX_DESIGN_TOOL_NAME,
    description:
      'Owner-enabled writable Zemax OpticStudio design bridge (separate from read-only zemax_readonly). '
      + 'Use this tool for creating, opening, inspecting, modifying, optimizing, analyzing, and saving .zmx lenses inside the workspace. '
      + 'Supports op=status | new | open | inspect | set_surface | save | close | run (if allowRun=true) | release. '
      + 'In op=run, `system` is ZemaxSystem (snake_case; raw IOpticalSystem is `system.system`) and ZOSAPI/System are NOT pre-injected. '
      + 'ZOS-API allows only one active CurrentTool: newly opened tools are auto-cancelled/closed at run end unless `keep_tool=True` is set explicitly; '
      + 'for async tools, call `Cancel()` before `Close()`. '
      + 'All file paths are confined to the workspace and must end with .zmx (or .py for run.scriptPath); call op=release when finished.',
    parameters: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: [...OPS], description: 'Operation to perform' },
        mode: { type: 'string', enum: [...SYSTEM_MODES], description: 'For op=new: Sequential or NonSequential' },
        path: { type: 'string', description: 'For op=open/save: .zmx path inside the workspace' },
        what: { type: 'string', enum: [...INSPECT_WHATS], description: 'For op=inspect: summary | lde | mfe | all' },
        maxRows: { type: 'integer', description: 'For op=inspect: max rows (1..500)' },
        row: { type: 'integer', description: 'For op=set_surface: 0-based LDE row index' },
        radius: { type: 'number', description: 'For op=set_surface: surface radius' },
        thickness: { type: 'number', description: 'For op=set_surface: surface thickness' },
        conic: { type: 'number', description: 'For op=set_surface: surface conic constant' },
        comment: { type: 'string', description: 'For op=set_surface: surface comment (<=256 chars)' },
        glass: { type: 'string', description: 'For op=set_surface: glass material name (empty string clears glass to air)' },
        semiDiameter: { type: 'number', description: 'For op=set_surface: surface semi-diameter' },
        vars: { type: 'object', description: 'For op=set_surface: map of radius/thickness/conic/semi_diameter/glass to boolean' },
        save: { type: 'boolean', description: 'For op=close: save current system before closing' },
        scriptPath: { type: 'string', description: 'For op=run: .py script path inside the workspace' },
        code: { type: 'string', description: 'For op=run: inline Python code executed in the hot ZOS-API STA session (conn, system=ZemaxSystem, zemax_control, args, result, keep_tool). Always import ZOSAPI/System explicitly if needed; StandardSpot uses SpotData/RayData/GetTextFile (no DataSeries(0)); GlobalOptimization.CurrentMeritFunction(N) is a method (use CurrentMeritFunction01); LocalOptimization.CurrentMeritFunction is a double property; IComputeRMSSpotSize setters are SetMethodGaussianQuadrature/SetMethodRectangularArray; MaxCores is read-only; ITolerancing uses GetCriterionAt(idx); pythonnet 3.0 requires explicit Enum(int).' },
        args: { type: 'object', description: 'For op=run: scalar args dict passed to script as args (JSON, types preserved)' },
      },
      required: ['op'],
      additionalProperties: false,
    },
    execute,
  }

  return {
    tool,
    async clearSession(sessionId) {
      await withSessionLock(sessionId, async () => {
        try { await release(sessionId) } catch (err) { if (closedReason === undefined) closedReason = sanitizeError(err) }
      })
    },
    async dispose() {
      for (const id of [...active.keys()]) {
        await withSessionLock(id, async () => {
          try { await release(id) } catch (err) { if (closedReason === undefined) closedReason = sanitizeError(err) }
        })
      }
    },
  }
}

function dirnameSafe(filePath: string): string {
  return resolve(filePath, '..')
}

function prepareOp(
  op: Exclude<ZemaxDesignOp, 'status' | 'release'>,
  args: Record<string, unknown>,
  workspace: string,
  protectedRoots: readonly string[],
  dataRoot: string,
  runTimeoutSec: number,
): { args: string[]; timeoutMs: number; stdin?: string } {
  switch (op) {
    case 'new': {
      const mode = args.mode === undefined ? 'Sequential' : String(args.mode)
      if (!SYSTEM_MODES.includes(mode as typeof SYSTEM_MODES[number])) fail('mode must be Sequential or NonSequential')
      return { args: ['new', '--mode', mode], timeoutMs: 60_000 }
    }
    case 'open': {
      const file = resolveConfinedPath(args.path, workspace, protectedRoots, dataRoot, {
        field: 'path', ext: '.zmx', mustExist: true,
      })
      return { args: ['open', file], timeoutMs: 60_000 }
    }
    case 'inspect': {
      const what = args.what === undefined ? 'summary' : String(args.what)
      if (!INSPECT_WHATS.includes(what as typeof INSPECT_WHATS[number])) fail('what must be summary | lde | mfe | all')
      const cmdArgs = ['inspect', what]
      if (args.maxRows !== undefined) {
        const n = parseFiniteNumber(args.maxRows, 'maxRows')
        if (!Number.isInteger(n) || n < 1 || n > 500) fail('maxRows must be integer 1..500')
        cmdArgs.push('--max-rows', String(n))
      }
      return { args: cmdArgs, timeoutMs: 60_000 }
    }
    case 'set_surface': {
      const row = parseFiniteNumber(args.row, 'row')
      if (!Number.isInteger(row) || row < 0 || row > 500) fail('row must be integer 0..500')
      const cmdArgs = ['set-surface', String(row)]
      let mutations = 0
      if (args.radius !== undefined) { cmdArgs.push('--radius', String(parseFiniteNumber(args.radius, 'radius'))); mutations++ }
      if (args.thickness !== undefined) { cmdArgs.push('--thickness', String(parseFiniteNumber(args.thickness, 'thickness'))); mutations++ }
      if (args.conic !== undefined) { cmdArgs.push('--conic', String(parseFiniteNumber(args.conic, 'conic'))); mutations++ }
      if (args.semiDiameter !== undefined) { cmdArgs.push('--semi-diameter', String(parseFiniteNumber(args.semiDiameter, 'semiDiameter'))); mutations++ }
      if (args.glass !== undefined) {
        const glass = validateSafeText(args.glass, 'glass', MAX_GLASS_LEN)
        cmdArgs.push('--glass', glass)
        mutations++
      }
      if (args.comment !== undefined) {
        const comment = validateSafeText(args.comment, 'comment', MAX_COMMENT_LEN)
        cmdArgs.push('--comment', comment)
        mutations++
      }
      const varPairs = parseVarArgs(args.vars)
      for (const kv of varPairs) { cmdArgs.push('--var', kv); mutations++ }
      if (mutations === 0) fail('set_surface requires at least one parameter or var change')
      return { args: cmdArgs, timeoutMs: 60_000 }
    }
    case 'save': {
      const file = resolveConfinedPath(args.path, workspace, protectedRoots, dataRoot, {
        field: 'path', ext: '.zmx', mustExist: false,
      })
      return { args: ['save', file], timeoutMs: 60_000 }
    }
    case 'close': {
      if (args.save !== undefined && typeof args.save !== 'boolean') fail('save must be boolean')
      const cmdArgs = ['close']
      if (args.save === true) cmdArgs.push('--save')
      return { args: cmdArgs, timeoutMs: 60_000 }
    }
    case 'run': {
      const hasPath = args.scriptPath !== undefined
      const hasCode = args.code !== undefined
      if (hasPath === hasCode) fail('op=run requires exactly one of scriptPath or code')
      const argsJson = parseRunArgsJson(args.args)
      const extraArgs = argsJson === undefined ? [] : ['--args-json', argsJson]
      const outerTimeoutMs = runTimeoutSec * 1000 + 15_000
      if (hasPath) {
        const script = resolveConfinedPath(args.scriptPath, workspace, protectedRoots, dataRoot, {
          field: 'scriptPath', ext: '.py', mustExist: true,
        })
        return { args: ['run', script, '--timeout', String(runTimeoutSec), ...extraArgs], timeoutMs: outerTimeoutMs }
      }
      if (typeof args.code !== 'string' || args.code.trim() === '') fail('code must be a non-empty string')
      return { args: ['run', '--stdin', '--timeout', String(runTimeoutSec), ...extraArgs], timeoutMs: outerTimeoutMs, stdin: args.code }
    }
  }
}
