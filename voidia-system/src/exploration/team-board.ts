/**
 * 专才编队共享黑板（`voidia_fanout` 的协作层）。
 *
 * 复用探索黑板的强类型条目、长度上限与单调污点规则；区别是作用域为一次 fanout
 * 批次：成员只能读写自己所属 team，主会话只读/只写自己父会话发起的 team。
 * 盲验（verifier）成员不参与黑板，保持 Clean-Room 独立复算。
 */
import type { Authority } from '../authority/index.ts'
import type { TaskId } from '../ledger/index.ts'
import type { BoardEntry, BoardEntryKind } from './types.ts'
import type { ExplorationStore } from './store.ts'
import {
  buildBoardEntry,
  type PostBoardEntryInput,
  type ReadBoardEntriesInput,
} from './blackboard.ts'
import type {
  TeamMember,
  TeamMemberPatch,
  TeamMemberStatus,
  TeamMode,
  TeamRun,
  TeamRunStatus,
} from './team-types.ts'

export interface TeamMemberRegistration {
  teamId: string
  memberId: string
  sessionId: string
  profile: TeamMember['profile']
  objective: string
  dependsOn?: readonly string[]
  workDir: string
  status?: TeamMemberStatus
}

export interface TeamBoard {
  beginRun(input: {
    teamId: string
    taskId?: TaskId
    parentSessionId: string
    mode: TeamMode
    goal?: string
  }): TeamRun
  finishRun(teamId: string, status: TeamRunStatus): void
  registerMember(input: TeamMemberRegistration): TeamMember
  updateMember(teamId: string, memberId: string, patch: TeamMemberPatch): TeamMember | undefined
  memberForSession(sessionId: string): TeamMember | undefined
  getRun(teamId: string): TeamRun | undefined
  listRuns(limit?: number): TeamRun[]
  listMembers(teamId: string): TeamMember[]
  hasTeamForSession(parentSessionId: string): boolean
  listBoardEntries(
    teamId: string,
    opts?: { afterSeq?: number; kind?: BoardEntryKind; limit?: number; tail?: boolean },
  ): BoardEntry[]
  post(input: PostBoardEntryInput): BoardEntry
  read(input: ReadBoardEntriesInput): { entries: BoardEntry[]; tainted: boolean }
  count(teamId: string): number
}

export function createTeamBoard(deps: {
  store: ExplorationStore
  authority: Pick<Authority, 'isSessionTainted' | 'markSessionTainted'>
  now?: () => number
}): TeamBoard {
  const { store, authority } = deps
  const now = deps.now ?? Date.now

  const requireRun = (teamId: string): TeamRun => {
    const run = store.teams.getRun(teamId)
    if (run === undefined) throw new Error(`team-board: team ${teamId} does not exist`)
    return run
  }

  return {
    beginRun(input) {
      const teamId = input.teamId.trim()
      const parentSessionId = input.parentSessionId.trim()
      if (teamId === '') throw new Error('team-board: teamId must be non-empty')
      if (parentSessionId === '') throw new Error('team-board: parentSessionId must be non-empty')
      const ts = now()
      const run: TeamRun = {
        teamId,
        ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
        parentSessionId,
        mode: input.mode,
        goal: (input.goal ?? '').trim(),
        status: 'running',
        createdAtMs: ts,
        updatedAtMs: ts,
      }
      store.teams.upsertRun(run)
      return run
    },

    finishRun(teamId, status) {
      const run = requireRun(teamId)
      const ts = now()
      store.teams.upsertRun({
        ...run,
        status,
        updatedAtMs: ts,
        finishedAtMs: ts,
      })
    },

    registerMember(input) {
      requireRun(input.teamId)
      const ts = now()
      const member: TeamMember = {
        teamId: input.teamId,
        memberId: input.memberId,
        sessionId: input.sessionId,
        profile: input.profile,
        objective: input.objective,
        dependsOn: [...(input.dependsOn ?? [])],
        status: input.status ?? 'queued',
        workDir: input.workDir,
        createdAtMs: ts,
        updatedAtMs: ts,
      }
      store.teams.upsertMember(member)
      return member
    },

    updateMember(teamId, memberId, patch) {
      const existing = store.teams.listMembers(teamId).find((m) => m.memberId === memberId)
      if (existing === undefined) return undefined
      const ts = now()
      const next: TeamMember = {
        ...existing,
        ...(patch.status === undefined ? {} : { status: patch.status }),
        ...(patch.routeTarget === undefined ? {} : { routeTarget: patch.routeTarget }),
        ...(patch.model === undefined ? {} : { model: patch.model }),
        ...(patch.summary === undefined ? {} : { summary: patch.summary }),
        ...(patch.error === undefined ? {} : { error: patch.error }),
        ...(patch.artifacts === undefined ? {} : { artifacts: [...patch.artifacts] }),
        ...(patch.durationMs === undefined ? {} : { durationMs: patch.durationMs }),
        ...(patch.startedAtMs === undefined ? {} : { startedAtMs: patch.startedAtMs }),
        ...(patch.finishedAtMs === undefined ? {} : { finishedAtMs: patch.finishedAtMs }),
        updatedAtMs: ts,
      }
      store.teams.upsertMember(next)
      return next
    },

    memberForSession(sessionId) {
      return store.teams.getMemberBySession(sessionId)
    },

    getRun(teamId) {
      return store.teams.getRun(teamId)
    },

    listRuns(limit) {
      return store.teams.listRuns(limit)
    },

    listMembers(teamId) {
      return store.teams.listMembers(teamId)
    },

    hasTeamForSession(parentSessionId) {
      return store.teams.hasRunForSession(parentSessionId)
    },

    listBoardEntries(teamId, opts) {
      return store.teams.listBoardEntries(teamId, opts)
    },

    post(input) {
      requireRun(input.runId)
      const requestId = typeof input.requestId === 'string' ? input.requestId.trim() : ''
      if (requestId !== '') {
        const existing = store.teams.getBoardEntryByRequestId(input.runId, requestId)
        if (existing !== undefined) return existing
      }
      try {
        return store.teams.appendBoardEntry(buildBoardEntry(input, authority))
      } catch (error) {
        if (requestId !== '') {
          const existing = store.teams.getBoardEntryByRequestId(input.runId, requestId)
          if (existing !== undefined) return existing
        }
        throw error
      }
    },

    read(input) {
      requireRun(input.runId)
      const entries = store.teams.listBoardEntries(input.runId, {
        ...(input.afterSeq === undefined ? {} : { afterSeq: input.afterSeq }),
        ...(input.kind === undefined ? {} : { kind: input.kind }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        ...(input.tail === undefined ? {} : { tail: input.tail }),
      })
      const tainted = entries.some((e) => e.sourceTrust === 'external')
      if (tainted && input.readerSessionId !== '') {
        try {
          authority.markSessionTainted(input.readerSessionId, {
            source: `team-board:${input.runId}`,
            note: 'read external-tainted team board entry',
          })
        } catch { /* 污点标注幂等失败不阻断读返回 */ }
      }
      return { entries, tainted }
    },

    count(teamId) {
      return store.teams.countBoardEntries(teamId)
    },
  }
}
