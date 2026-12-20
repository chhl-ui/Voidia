/**
 * P0-1 · `lineage.recompute` 的沙箱命令执行器。
 *
 * 把 owner 在桌面上显式给出的重算命令放进与 `pwsh` 工具相同的 OS 沙箱
 * （`shell()` + `openRuntimeProcess`）里执行，cwd 为隔离副本，workspace-write
 * 只写隔离副本，不再用整机权限的 `spawnSync(shell: true)` 在主事件循环上直接跑。
 * 每次执行结束都 `stop()` 释放沙箱进程：不让常驻 pwsh 的 cwd 占住隔离分支目录，
 * 否则分支清理与临时目录删除都会在 Windows 上 EPERM。
 */
import { dirname } from 'node:path'
import { shell } from '../../execution/shell/pwsh7/index.ts'
import type { IsolatedCommandOptions, IsolatedCommandResult, IsolatedCommandRunner } from '../../ledger/index.ts'
import { openRuntimeProcess } from '../../platform/win32/index.ts'

const PWSH_MAX_TIMEOUT_MS = 300_000
const PWSH_MAX_SCRIPT_CHARS = 8_192

function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

export interface SandboxedLineageRunnerOptions {
  backend: 'local' | 'appcontainer'
  /** 额外注入沙箱 PATH 的目录（来自 `sandbox.toolchainPaths`，例如 node 所在目录）。 */
  pathAppend?: readonly string[]
}

export function createSandboxedLineageRunner(options: SandboxedLineageRunnerOptions): IsolatedCommandRunner {
  const runner = shell(openRuntimeProcess)
  // 沙箱只带最小系统 PATH；补上工具链目录与当前运行时 node 所在目录，保证 `node script.js` 可跑。
  const pathAppend = [...new Set([...(options.pathAppend ?? []), dirname(process.execPath)])]
  // 单句柄串行化：shell 遇到并发 run 会抛 busy，且 stop 会打断进行中的 run。
  let tail: Promise<void> = Promise.resolve()
  return (input: IsolatedCommandOptions): Promise<IsolatedCommandResult> => {
    const task = tail.then(async (): Promise<IsolatedCommandResult> => {
      const timeoutMs = Math.min(PWSH_MAX_TIMEOUT_MS, Math.max(1000, Math.floor(input.timeoutMs)))
      const script = `Set-Location -LiteralPath ${psSingleQuote(input.cwd)}\n${input.command}`
      if (script.length > PWSH_MAX_SCRIPT_CHARS) {
        return {
          exitCode: null,
          timedOut: false,
          stdout: '',
          stderr: '',
          error: `command too long for sandbox (${script.length} > ${PWSH_MAX_SCRIPT_CHARS} chars)`,
        }
      }
      try {
        const res = await runner.run({
          backend: options.backend,
          mode: 'workspace-write',
          workspace: input.cwd,
          sessionId: 'owner-lineage-recompute',
          identity: 'voidia-lineage-recompute',
          pathAppend,
        }, script, timeoutMs)
        const stdout = (res.refs.stdout ? runner.blob(res.refs.stdout)?.toString('utf8') : undefined) ?? res.stdout
        const stderr = (res.refs.stderr ? runner.blob(res.refs.stderr)?.toString('utf8') : undefined) ?? res.stderr
        const timedOut = res.state === 'timeout'
        const exitCode = res.state === 'complete' ? (res.code ?? 0) : null
        const error = res.state === 'complete' || timedOut ? null : `sandboxed shell state: ${res.state}`
        return { exitCode, timedOut, stdout, stderr, error }
      } catch (err) {
        return {
          exitCode: null,
          timedOut: false,
          stdout: '',
          stderr: '',
          error: err instanceof Error ? err.message : String(err),
        }
      } finally {
        try { await runner.stop() } catch { /* 停不干净时下次 run 会按 blockedReason 拒绝复用 */ }
      }
    })
    tail = task.then(() => undefined, () => undefined)
    return task
  }
}
