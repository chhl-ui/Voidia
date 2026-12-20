/** background-actors.ts 的纯 helper 与默认常量（不持有池状态）。 */
import type { BackgroundActionCard } from '../../exploration/background-types.ts'
import type {
  BackgroundJob,
  BackgroundJobStatus,
  InternalJob,
} from './background-actors-types.ts'

export const DEFAULT_MAX_CONCURRENT = 2
export const DEFAULT_SUMMARY_WAIT_MS = 2_000
export const DISPOSE_WAIT_MS = 5_000
export const DEFAULT_GRANT_TTL_MS = 30 * 60_000
export const GRANTABLE_PREFIXES = ['fs.write:', 'net:', 'exec:', 'tool:'] as const
export const DEFAULT_RESUME_PROMPT = '先前挂起或中断的后台步骤已获所有者恢复，请基于已有上下文继续完成任务并输出精炼结论。'

export function isTerminalStatus(st: BackgroundJobStatus): boolean {
  return st === 'completed' || st === 'failed' || st === 'cancelled'
}

export function isGrantableCapability(capStr: string): boolean {
  return GRANTABLE_PREFIXES.some((p) => capStr.startsWith(p))
}

export function cloneJob(j: InternalJob): BackgroundJob {
  return {
    jobId: j.jobId,
    taskId: j.taskId,
    sessionId: j.sessionId,
    parentSessionId: j.parentSessionId,
    workDir: j.workDir,
    prompt: j.prompt,
    status: j.status,
    ...(j.summary === undefined ? {} : { summary: j.summary }),
    ...(j.error === undefined ? {} : { error: j.error }),
    ...(j.actionCard === undefined ? {} : { actionCard: j.actionCard }),
    createdAtMs: j.createdAtMs,
    ...(j.startedAtMs === undefined ? {} : { startedAtMs: j.startedAtMs }),
    ...(j.finishedAtMs === undefined ? {} : { finishedAtMs: j.finishedAtMs }),
  }
}

export function parseActionCard(raw: string | null | undefined): BackgroundActionCard | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try {
    return JSON.parse(raw) as BackgroundActionCard
  } catch {
    return undefined
  }
}
