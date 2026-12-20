/** K3 JobHost：把运行时进程放进 kill-on-close Job（仅 Windows，基于原生 platform/win32）。 */
import { spawnCurrentTokenJob } from '../platform/win32/index.ts'

export interface JobProcess {
  pid: number
  /** 已退出返回退出码，否则 undefined。 */
  exitCode(): number | undefined
  /** Job 内无活动进程。 */
  isEmpty(): boolean
  /** 终止 Job 内所有进程。 */
  terminate(exitCode: number): void
  /** 关闭进程与 Job 句柄；可重复调用。 */
  close(): void
}

export function spawnInJob(o: {
  command: string
  args: string[]
  cwd: string
  env: Record<string, string>
  stdoutPath: string
  stderrPath: string
}): JobProcess {
  return spawnCurrentTokenJob(o)
}
