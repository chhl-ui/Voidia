/** Shared low-level helpers for the Voidia-owned Zemax host bridges. */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { isWithin, realpathBestEffort } from '../../authority/index.ts'
import { sha256File } from '../../chain/index.ts'
import { formatUnknownError } from '../../core/error-text.ts'
export { sha256File }

export function fail(message: string): never {
  throw new Error(`[ZEMAX_READONLY] ${message}`)
}

export function redactSecrets(text: string): string {
  return text
    .replace(/("?token"?\s*[:=]\s*"?)([^",\s}]+)/gi, '$1[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/g, 'Bearer [REDACTED]')
}

export function sanitizeError(err: unknown, maxChars = 500): string {
  return redactSecrets(formatUnknownError(err)).slice(0, maxChars)
}

/**
 * Format a failed CLI invocation while preserving the Python traceback tail
 * from structured JSON output (which otherwise gets dropped when stdout/stderr
 * precede the `"error"` field in compact JSON).
 */
export function formatZemaxCliFailure(
  status: number | null,
  stderr: string,
  stdout: string,
): string {
  const trimmed = stdout.trim()
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: unknown; log?: unknown; stdout?: unknown; stderr?: unknown }
      if (typeof parsed.error === 'string' && parsed.error.trim() !== '') {
        const errText = redactSecrets(parsed.error.trim())
        const errTail = errText.length > 1500 ? `...[truncated]\n${errText.slice(-1500)}` : errText
        const logText = typeof parsed.log === 'string' && parsed.log.trim() !== ''
          ? `\nlog: ${redactSecrets(parsed.log.trim()).slice(-1000)}`
          : ''
        const extraOut = typeof parsed.stdout === 'string' && parsed.stdout.trim() !== ''
          ? `\nstdout: ${redactSecrets(parsed.stdout.trim()).slice(-300)}`
          : ''
        return `CLI exit ${status ?? 'signal'}: ${errTail}${logText}${extraOut}`
      }
    } catch { /* fall through to raw text */ }
  }
  const raw = redactSecrets((stderr || stdout).trim())
  const detail = raw.length > 1500 ? `...[truncated]\n${raw.slice(-1500)}` : raw
  return `CLI exit ${status ?? 'signal'}: ${detail}`
}

/**
 * Explicit allow-list child env for trusted Zemax host CLI calls: never
 * inherit model-provider credentials, while keeping non-secret ANSYS license
 * lookup variables needed by OpticStudio's ZOS-API initializer.
 */
export function buildZemaxChildEnv(pythonExe: string): NodeJS.ProcessEnv {
  const win = process.env.SystemRoot || 'C:\\Windows'
  // ANSYS' license client keeps a log file open under TEMP after the ZOS
  // application exits. Do not point TEMP at an evidence directory.
  const tmp = process.env.TEMP || process.env.TMP || join(win, 'Temp')
  const allow = [
    'SystemRoot', 'WINDIR', 'SystemDrive', 'COMSPEC', 'USERPROFILE', 'USERNAME', 'USERDOMAIN',
    'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'APPDATA', 'PROGRAMDATA', 'PROGRAMFILES',
    'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432',
    'PROGRAMW6432', 'ALLUSERSPROFILE', 'COMPUTERNAME', 'NUMBER_OF_PROCESSORS',
    'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'OS', 'PATHEXT', 'PSModulePath',
    'ANSYS261_DIR', 'ANSYSLIC_DIR', 'ANSYSLMD_LICENSE_FILE', 'AWP_ROOT261',
  ]
  const out: NodeJS.ProcessEnv = {}
  for (const k of allow) if (process.env[k] !== undefined) out[k] = process.env[k]
  return {
    ...out,
    SystemRoot: win, WINDIR: win, SystemDrive: process.env.SystemDrive || 'C:',
    COMSPEC: process.env.COMSPEC || join(win, 'System32', 'cmd.exe'),
    USERPROFILE: process.env.USERPROFILE || 'C:\\Users\\Administrator',
    PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
    NUMBER_OF_PROCESSORS: process.env.NUMBER_OF_PROCESSORS || '1',
    PROCESSOR_ARCHITECTURE: process.env.PROCESSOR_ARCHITECTURE || 'AMD64',
    PATH: `${dirname(pythonExe)};${join(win, 'System32')}`,
    TEMP: tmp, TMP: tmp,
    PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8',
  }
}

export function endpointForSession(sessionsDir: string, sessionId: string): string {
  const id = createHash('sha256').update(sessionId).digest('hex').slice(0, 24)
  return join(sessionsDir, id, 'endpoint.json')
}

/** Serialize concurrent operations targeting the same session endpoint. */
export function createSessionSerialQueue(): <T>(sessionId: string, fn: () => Promise<T>) => Promise<T> {
  const tails = new Map<string, Promise<unknown>>()
  return async <T>(sessionId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = tails.get(sessionId) ?? Promise.resolve()
    const next = prev.catch(() => undefined).then(fn)
    const marker = next.catch(() => undefined)
    tails.set(sessionId, marker)
    try {
      return await next
    } finally {
      if (tails.get(sessionId) === marker) tails.delete(sessionId)
    }
  }
}

/**
 * Verify sibling files under the trusted adapter directory whenever a
 * `MANIFEST.sha256` is installed alongside `cli.py`, and ensure `daemon.py`
 * (if present) is a regular non-symlink file outside the model workspace.
 */
export function verifyTrustedAdapterDir(
  cliPath: string,
  expectedCliSha256: string,
  realWorkspace: string,
  onFail: (message: string) => never,
): void {
  const adapterDir = dirname(realpathBestEffort(cliPath))
  const daemonPath = join(adapterDir, 'daemon.py')
  if (existsSync(daemonPath)) {
    const st = lstatSync(daemonPath)
    if (st.isSymbolicLink() || !st.isFile()) onFail('trusted daemon.py must be a regular non-symlink file')
    if (isWithin(realpathBestEffort(daemonPath), realWorkspace)) onFail('trusted daemon.py is inside the model-writable workspace')
  }
  const manifestPath = join(adapterDir, 'MANIFEST.sha256')
  if (!existsSync(manifestPath)) return
  const st = lstatSync(manifestPath)
  if (st.isSymbolicLink() || !st.isFile()) onFail('trusted MANIFEST.sha256 must be a regular non-symlink file')
  const lines = readFileSync(manifestPath, 'utf8').trim().split(/\r?\n/).filter(Boolean)
  if (lines.length === 0) onFail('trusted MANIFEST.sha256 is empty')
  let sawCli = false
  for (const line of lines) {
    const m = /^([0-9a-f]{64})  (.+)$/.exec(line)
    if (!m) onFail(`invalid MANIFEST.sha256 line: ${line}`)
    const want = m[1]!
    const rel = m[2]!
    const full = resolve(adapterDir, rel)
    if (!isWithin(full, adapterDir)) onFail(`MANIFEST.sha256 path escapes adapter dir: ${rel}`)
    if (!existsSync(full)) onFail(`trusted adapter file missing: ${rel}`)
    const fst = lstatSync(full)
    if (fst.isSymbolicLink() || !fst.isFile()) onFail(`trusted adapter file must be regular non-symlink: ${rel}`)
    const got = sha256File(full)
    if (got !== want) onFail(`trusted adapter hash mismatch: ${rel}`)
    if (rel === 'cli.py') {
      sawCli = true
      if (want !== expectedCliSha256) onFail('MANIFEST.sha256 cli.py hash differs from config.cliSha256')
    }
  }
  if (!sawCli) onFail('MANIFEST.sha256 does not cover cli.py')
}
