/**
 * Host-process execution helper for Voidia's trusted Zemax host bridges
 * (`zemax_readonly` and `zemax_design`).
 *
 * Kept outside runtime/native so the native layer's no-child_process boundary
 * stays intact. The bridges are the only callers and invoke fixed CLI
 * subcommands with the owner-configured interpreter.
 */
import { spawn, spawnSync } from 'node:child_process'

const MAX_STREAM_BYTES = 8 * 1024 * 1024
const KEEP_EDGE_BYTES = 512 * 1024

export interface ZemaxCliResult {
  status: number | null
  stdout: string
  stderr: string
}

class BoundedBuffer {
  private readonly head: Buffer[] = []
  private headBytes = 0
  private tail: Buffer = Buffer.alloc(0)
  private totalBytes = 0
  private truncated = false

  push(chunk: Buffer): void {
    this.totalBytes += chunk.length
    if (!this.truncated) {
      if (this.headBytes + chunk.length <= MAX_STREAM_BYTES) {
        this.head.push(chunk)
        this.headBytes += chunk.length
        return
      }
      this.truncated = true
      const combined = Buffer.concat([...this.head, chunk])
      this.head.length = 0
      this.head.push(combined.subarray(0, KEEP_EDGE_BYTES))
      this.headBytes = this.head[0]!.length
      this.tail = combined.subarray(Math.max(KEEP_EDGE_BYTES, combined.length - KEEP_EDGE_BYTES))
      return
    }
    const merged = Buffer.concat([this.tail, chunk])
    this.tail = merged.length > KEEP_EDGE_BYTES
      ? merged.subarray(merged.length - KEEP_EDGE_BYTES)
      : merged
  }

  toUtf8(): string {
    if (!this.truncated) return Buffer.concat(this.head).toString('utf8')
    const headStr = Buffer.concat(this.head).toString('utf8')
    const tailStr = this.tail.toString('utf8')
    return `${headStr}\n...[output truncated: ${this.totalBytes} bytes total]...\n${tailStr}`
  }
}

export function spawnZemaxCli(
  file: string,
  args: readonly string[],
  opts: { signal?: AbortSignal; timeoutMs: number; env: NodeJS.ProcessEnv; stdin?: string },
): Promise<ZemaxCliResult> {
  return new Promise((resolvePromise, reject) => {
    if (opts.signal?.aborted) { reject(Error('cancelled')); return }
    const child = spawn(file, [...args], {
      env: opts.env,
      windowsHide: true,
      stdio: [opts.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    })
    if (opts.stdin !== undefined && child.stdin !== null) {
      child.stdin.on('error', () => { /* child may exit early on bad args */ })
      child.stdin.end(opts.stdin, 'utf8')
    }
    const stdoutBuf = new BoundedBuffer()
    const stderrBuf = new BoundedBuffer()
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = () => { try { child.kill() } catch { /* ignore */ } finish(() => reject(Error('cancelled'))) }
    const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } finish(() => reject(Error('timeout'))) }, opts.timeoutMs)
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout?.on('data', (d: Buffer | string) => { stdoutBuf.push(Buffer.isBuffer(d) ? d : Buffer.from(d)) })
    child.stderr?.on('data', (d: Buffer | string) => { stderrBuf.push(Buffer.isBuffer(d) ? d : Buffer.from(d)) })
    child.once('error', (err) => finish(() => reject(err)))
    child.once('close', (status) => finish(() => resolvePromise({
      status,
      stdout: stdoutBuf.toUtf8(),
      stderr: stderrBuf.toUtf8(),
    })))
  })
}

/**
 * PIDs of OpticStudio.exe currently present. Used only for ownership-aware
 * cleanup: capture before/after our own daemon start and wait for exactly the
 * new PIDs to exit; never kill or stop a pre-existing user GUI.
 */
export function listOpticStudioPids(): number[] {
  const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq OpticStudio.exe', '/FO', 'CSV', '/NH'], {
    encoding: 'utf8', timeout: 5000, windowsHide: true,
  })
  if (r.status !== 0 || !r.stdout) return []
  const out: number[] = []
  for (const line of r.stdout.split(/\r?\n/)) {
    const m = /^"OpticStudio\.exe","(\d+)"/i.exec(line.trim())
    if (m) out.push(Number(m[1]))
  }
  return out
}

/**
 * Narrower ownership helper: when the daemon PID is known, return only
 * OpticStudio.exe processes whose parent PID descends from `daemonPid`.
 * Returns `undefined` when the platform query is unavailable so callers can
 * fall back to before/after PID diffing without disturbing any user GUI.
 */
export function listDescendantOpticStudioPids(daemonPid: number): number[] | undefined {
  if (!Number.isInteger(daemonPid) || daemonPid <= 0 || process.platform !== 'win32') return undefined
  const ps = [
    '$procs = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name -ErrorAction Stop);',
    `$seen = @{ ${daemonPid} = $true };`,
    '$queue = New-Object System.Collections.Generic.Queue[int];',
    `$queue.Enqueue(${daemonPid});`,
    '$hits = @();',
    'while ($queue.Count -gt 0) {',
    '  $cur = $queue.Dequeue();',
    '  foreach ($p in $procs) {',
    '    if ($p.ParentProcessId -eq $cur -and -not $seen.ContainsKey([int]$p.ProcessId)) {',
    '      $seen[[int]$p.ProcessId] = $true;',
    '      $queue.Enqueue([int]$p.ProcessId);',
    '      if ($p.Name -match "^OpticStudio\\.exe$") { $hits += [int]$p.ProcessId }',
    '    }',
    '  }',
    '}',
    '$hits | ConvertTo-Json -Compress',
  ].join(' ')
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    encoding: 'utf8', timeout: 8000, windowsHide: true,
  })
  if (r.status !== 0) return undefined
  const raw = (r.stdout || '').trim()
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (typeof parsed === 'number' && Number.isInteger(parsed)) return [parsed]
    if (Array.isArray(parsed)) return parsed.filter((x): x is number => typeof x === 'number' && Number.isInteger(x))
  } catch { /* fall through */ }
  return undefined
}
