/**
 * Host-process execution helper for the R1 Zemax read-only bridge.
 *
 * Kept outside runtime/native so the native layer's no-child_process boundary
 * stays intact. The bridge is the only caller and it only invokes fixed CLI
 * subcommands with the owner-configured interpreter.
 */
import { spawn, spawnSync } from 'node:child_process'

export interface ZemaxCliResult {
  status: number | null
  stdout: string
  stderr: string
}

export function spawnZemaxCli(
  file: string,
  args: readonly string[],
  opts: { signal?: AbortSignal; timeoutMs: number; env: NodeJS.ProcessEnv },
): Promise<ZemaxCliResult> {
  return new Promise((resolvePromise, reject) => {
    if (opts.signal?.aborted) { reject(Error('cancelled')); return }
    const child = spawn(file, [...args], { env: opts.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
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
    child.stdout.on('data', (d) => { stdout += String(d) })
    child.stderr.on('data', (d) => { stderr += String(d) })
    child.once('error', (err) => finish(() => reject(err)))
    child.once('close', (status) => finish(() => resolvePromise({ status, stdout, stderr })))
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
