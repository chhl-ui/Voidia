/** Host-owned lease. Frames delimit untrusted bytes only. No PTY, interactive input or detached work. */
import { formatUnknownError } from '../../../core/error-text.ts'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { StringDecoder } from 'node:string_decoder'
import type { Launch, ManagedProcess, Policy } from '../../../platform/contracts.ts'

const executable = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
const preview = 64 * 1024
const ceiling = 4 * 1024 * 1024
type State = 'complete' | 'interaction-required' | 'timeout' | 'incomplete' | 'stopped'

function command(script: string, tag: string) {
  // -Command - reads the host code page. Ship only ASCII, including on a restricted-language host.
  const units = script.split('').map(c => c.charCodeAt(0)).join(',')
  // A hidden Windows host may use a legacy code page. Never change the shared console.
  // ConstrainedLanguage cannot set Console writers, so encode text objects as ASCII JSON there.
  const invoke = 'Invoke-Expression (-join [char[]]@(' + units + '))'
  const text = '$LASTEXITCODE=0; try { if ($ExecutionContext.SessionState.LanguageMode -eq "FullLanguage") {' +
    'if (!$voidiaWriter) { $utf=[Text.UTF8Encoding]::new($false);' +
    '$voidiaWriter=[IO.StreamWriter]::new([Console]::OpenStandardOutput(),$utf); $voidiaWriter.AutoFlush=$true;' +
    '$voidiaErrors=[IO.StreamWriter]::new([Console]::OpenStandardError(),$utf); $voidiaErrors.AutoFlush=$true;' +
    '[Console]::SetOut($voidiaWriter); [Console]::SetError($voidiaErrors) }; ' + invoke + '; $voidiaOk=$? } else { ' +
    invoke + ' | ForEach-Object { "' + tag + 'text"+(ConvertTo-Json -Compress -EscapeHandling EscapeNonAscii -InputObject ([string]$_)) }; $voidiaOk=$? };' +
    ' $voidiaCode=$LASTEXITCODE; if(!$voidiaOk -and !$voidiaCode){$voidiaCode=1} }' +
    ' catch { $voidiaCode=1; Write-Error $_ -ErrorAction Continue }; Write-Output ("' + tag +
    '"+$voidiaCode+"!");\r\n'
  return Buffer.from(text, 'ascii')
}
function stream() {
  const chunks: Buffer[] = []
  let size = 0
  return {
    append(chunk: Buffer) {
      if (!chunk.length) return
      if (size < ceiling) chunks.push(chunk.subarray(0, ceiling - size))
      size += chunk.length
    },
    overflow: () => size > ceiling,
    bytes: () => size,
    data: () => Buffer.concat(chunks),
  }
}

export function shell(launch: Launch) {
  let lease: { proc: ManagedProcess; key: string } | undefined
  let retiring: Promise<void> | undefined
  /** Set when a previous lease's process tree could not be confirmed empty. */
  let blockedReason: string | undefined
  let busy = false
  let generation = 0
  const blobs = new Map<string, Buffer>()
  async function retire() {
    if (lease) {
      const { proc } = lease
      lease = undefined
      retiring = proc.stop()
    }
    if (retiring) {
      const pending = retiring
      try {
        await pending
      } catch (error) {
        // Do not leave the rejected promise in `retiring`; a later run must
        // not await the same rejection again. A cleanup-only failure (the job
        // was confirmed empty before cleanup) may start a fresh lease. An
        // unknown process tree makes this shell handle unusable: reuse is
        // refused until the runtime rebuilds the handle.
        if (retiring === pending) retiring = undefined
        const message = formatUnknownError(error)
        if (!/^cleanup unknown(?:[: ]|$)/.test(message)) blockedReason = message
        throw error
      }
    }
  }
  async function stop() {
    generation++
    blobs.clear()
    await retire()
  }
  async function run(policy: Policy, script: string, timeoutMs = 8000, signal?: AbortSignal) {
    if (busy) throw Error('busy shell')
    if (!script || script.length > 8192 || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 300_000) {
      throw Error('invalid request')
    }
    busy = true
    const epoch = generation
    const key = JSON.stringify([policy.sessionId, policy.identity, policy.workspace, policy.mode, policy.backend])
    const input = { ...policy }
    const tag = 'VOIDIA-' + randomUUID() + '-'
    const stdout = stream(), stderr = stream()
    const interaction = /\bRead-Host\b|\[Console\]::Read(?:Key|Line)?\s*\(/i.test(script)
    const begin = performance.now()
    blobs.clear()
    let pid = 0
    function finish(state: State, code?: number, tail = 0) {
      function result(s: ReturnType<typeof stream>, trim: number) {
        let buf = s.data().subarray(0, s.bytes() - trim)
        if (s === stdout && !s.overflow() && buf.includes(tag + 'text')) {
          const prefix = tag + 'text'
          buf = Buffer.from(buf.toString('utf8').split('\r\n').map(line => {
            if (!line.startsWith(prefix)) return line
            try {
              const value = JSON.parse(line.slice(prefix.length))
              if (typeof value === 'string') return value
            } catch { /* Preserve malformed, untrusted output as text. */ }
            return line
          }).join('\r\n'))
        }
        let ref: string | undefined
        if (state !== 'stopped' && !s.overflow() && buf.length > preview) {
          ref = createHash('sha256').update(buf).digest('hex')
          blobs.set(ref, buf)
        }
        return { length: s.overflow() ? s.bytes() : buf.length, text: new StringDecoder('utf8').write(buf.subarray(0, preview)), ref }
      }
      const out = result(stdout, tail), err = result(stderr, 0)
      return { state, pid, code, stdout: out.text, stderr: err.text, bytes: { stdout: out.length, stderr: err.length },
        refs: { stdout: out.ref, stderr: err.ref }, elapsedMs: performance.now() - begin }
    }
    try {
      if (blockedReason !== undefined) throw Error('shell retired with unknown process tree; refusing reuse: ' + blockedReason)
      if (lease ? lease.key !== key : retiring) await retire()
      if (epoch !== generation || signal?.aborted) { await retire(); return finish('stopped') }
      if (/\bRead-Host\b/i.test(script)) return finish('interaction-required')
      const proc = (lease ??= { proc: launch(input, executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '-']), key }).proc
      pid = proc.pid
      proc.write(command(script, tag))
      let suffix = ''
      for (;;) {
        if (epoch !== generation || signal?.aborted) {
          await retire()
          return finish('stopped')
        }
        const chunk = proc.read('stdout')
        stdout.append(chunk)
        stderr.append(proc.read('stderr'))
        if (stdout.overflow() || stderr.overflow()) {
          await retire()
          return finish('incomplete')
        }
        suffix = (suffix + chunk.subarray(-100).toString('latin1')).slice(-100)
        // PowerShell may leave extra blank lines after our sentinel (for
        // example after a native command wrote to stderr). The old regex
        // required exactly one trailing newline, so the frame was missed and
        // the command waited for the full 60s timeout even though it had
        // already finished. Allow trailing horizontal/vertical whitespace.
        const frame = new RegExp(tag + '(-?\\d+)![ \\t\\r\\n]*$').exec(suffix)
        const code = proc.exitCode()
        if (frame || code !== undefined) {
          let descendants = proc.members().some(id => id !== pid)
          // A native child can still be visible in the job for a few ms after
          // PowerShell emitted the sentinel. Without a short grace the shell
          // was retired as "incomplete" and the child output was lost. Wait
          // briefly for ephemeral children to exit; genuine background work
          // still falls through to the incomplete/retire path.
          if (frame && descendants) {
            const graceEnd = performance.now() + 250
            while (descendants && performance.now() < graceEnd) {
              await delay(10)
              descendants = proc.members().some(id => id !== pid)
            }
          }
          if (code !== undefined) stdout.append(proc.read('stdout'))
          stderr.append(proc.read('stderr'))
          if (!frame || descendants || code !== undefined) await retire()
          return finish(descendants || (!frame && code === 0) || stdout.overflow() || stderr.overflow() ? 'incomplete' : 'complete',
            frame ? Number(frame[1]) : code, frame?.[0].length)
        }
        if (performance.now() - begin >= timeoutMs) {
          await retire()
          return finish(interaction ? 'interaction-required' : 'timeout')
        }
        await delay(5)
      }
    } catch (e) {
      try {
        await retire()
      } catch (retireError) {
        const first = formatUnknownError(e)
        const second = formatUnknownError(retireError)
        throw Error(first + '; retire failed: ' + second)
      }
      throw e
    } finally { busy = false }
  }
  return { run, stop, members: () => lease?.proc.members() ?? [], blob: (id: string) => blobs.has(id) ? Buffer.from(blobs.get(id)!) : undefined }
}
