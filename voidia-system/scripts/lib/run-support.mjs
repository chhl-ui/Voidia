/**
 * Shared process/CLI plumbing for the standalone trial runners.
 * Behaviour helpers only: no Voidia authority or evidence policy lives here.
 */
import { spawnSync } from 'node:child_process'

export const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

/** Read `--name=value` from the user arguments (never from the node executable path). */
export function argValue(name, fallback, argv = process.argv.slice(2)) {
  const hit = argv.find((a) => a.startsWith(`--${name}=`))
  return hit === undefined ? fallback : hit.slice(name.length + 3)
}

export function commandResult(cmd, args, timeout = 30_000) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
  return { status: r.status, stdout: (r.stdout ?? '').trim(), stderr: (r.stderr ?? '').trim() }
}

/** Kill one owned process tree; callers must only pass PIDs they started. */
export function killTree(pid) {
  if (!pid) return
  try {
    spawnSync('taskkill.exe', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true, timeout: 5000 })
  } catch { /* ignore */ }
}

export async function waitUntil(fn, timeoutMs, label, stepMs = 100) {
  const end = Date.now() + timeoutMs
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error(`timeout waiting for ${label}`)
    await sleep(stepMs)
  }
}
