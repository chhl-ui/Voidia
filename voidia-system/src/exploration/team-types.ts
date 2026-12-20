/**
 * 专才编队（`voidia_fanout`）的持久编排记录与共享黑板契约。
 *
 * 与 `exploration_runs` 分表：fanout 批次不产生探索分支，也不应让主会话误触发
 * `voidia_explore_*` 工具面；但运行/成员/黑板同样落 `exploration.sqlite`，共享
 * 备份、WAL 与异常恢复口径。
 */
import type { TaskId } from '../ledger/index.ts'
import type { WorkerProfileId } from '../runtime/workers/worker-profiles.ts'
import type { BoardEntry } from './types.ts'

export type TeamMode = 'parallel' | 'race'
export type TeamRunStatus =
  | 'running'
  | 'completed'
  | 'partial'
  | 'failed'
  | 'cancelled'
  | 'timeout'
  | 'interrupted'
export type TeamMemberStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'timeout'
  | 'skipped'
  | 'interrupted'

export interface TeamRun {
  teamId: string
  taskId?: TaskId
  parentSessionId: string
  mode: TeamMode
  goal: string
  status: TeamRunStatus
  createdAtMs: number
  updatedAtMs: number
  finishedAtMs?: number
}

export interface TeamMember {
  teamId: string
  memberId: string
  sessionId: string
  profile: WorkerProfileId
  objective: string
  dependsOn: readonly string[]
  status: TeamMemberStatus
  workDir: string
  routeTarget?: 'local' | 'cloud'
  model?: string
  summary?: string
  error?: string
  artifacts?: readonly string[]
  durationMs?: number
  createdAtMs: number
  startedAtMs?: number
  finishedAtMs?: number
  updatedAtMs: number
}

export interface TeamMemberPatch {
  status?: TeamMemberStatus
  routeTarget?: 'local' | 'cloud'
  model?: string
  summary?: string
  error?: string
  artifacts?: readonly string[]
  durationMs?: number
  startedAtMs?: number
  finishedAtMs?: number
}

export interface TeamRunDetail extends TeamRun {
  members: TeamMember[]
  boardEntries: BoardEntry[]
  boardCount: number
}
