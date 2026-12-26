/**
 * `owner-query` 的会话与归来续接只读视图（从 `owner-query.ts` 拆出，供 AB10 压线拆瘦）。
 *
 * 只读取库层快照与磁盘会话表，不写账本、不写会话事件、不落记忆 turn、不进审计。
 */
import {
  isSyntheticSessionId,
  listResumableNativeSessions,
  listSessions,
  readSessionTitle,
} from '../cognition/session-table.ts'
import { buildReturnHandoff } from '../native/owner-v2-stage4.ts'
import type { Ledger } from '../../ledger/index.ts'
import type { MemoryStore } from '../../memory/index.ts'
import type { PriestessNoteStore } from '../../proactive/index.ts'
import type { EmotionStore } from '../../emotion/index.ts'
import type { KbStore } from '../../kb/index.ts'
import type { ExplorationRunner } from '../../exploration/index.ts'
import type { BackgroundActorPool } from '../workers/background-actors.ts'

interface AgentRegistryView {
  list?(): Array<{ session?: { id?: string } }>
  get?(id: string): {
    session?: unknown
    model?: { current?(): { provider: string; model: string; reasoningEffort?: string } | undefined }
  } | undefined
}

export interface SessionsViewDeps {
  /** `<dataRoot>/dsh-home/sessions`（`listSessions` 的磁盘来源）。 */
  sessionsRoot: string
  agents?: AgentRegistryView
  currentSessionId(): string
  memory?: MemoryStore
  dataRoot?: string
  workspace?: string
}

export interface ContinuityViewDeps {
  sessionsRoot: string
  agents?: AgentRegistryView
  currentSessionId(): string
  memory?: MemoryStore
  ledger?: Ledger
  emotion?: Pick<EmotionStore, 'lastEventAtMs'>
  backgroundActors?: Pick<BackgroundActorPool, 'list' | 'hasActiveWork'> & Partial<Pick<BackgroundActorPool, 'getRelayState'>>
  explorationRunner?: Pick<ExplorationRunner, 'listRuns' | 'getRunStatus' | 'hasActiveRun'>
  kb?: Pick<KbStore, 'listDocuments' | 'search' | 'getChunk'> & Partial<Pick<KbStore, 'listRelations'>>
  priestessNotes?: PriestessNoteStore
}

const CONTINUITY_OPEN_PHASES: ReadonlySet<string> = new Set([
  'draft',
  'active',
  'paused',
  'blocked',
  'verifying',
])

export function clipPreview(text: string, maxChars = 160): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= maxChars ? flat : `${flat.slice(0, maxChars - 1)}…`
}

export function isUserSpeaker(speaker: string): boolean {
  const s = speaker.trim().toLowerCase()
  return s === 'user' || s === 'owner' || s === 'doctor' || s === '博士'
}

export function querySessionsView(deps: SessionsViewDeps) {
  const currentSessionId = deps.currentSessionId()
  const base = listSessions({
    sessionsRoot: deps.sessionsRoot,
    ...(deps.agents === undefined ? {} : { agents: deps.agents }),
  })
  const turnMap = new Map<string, { turnCount: number; firstText: string; lastAtMs: number | null }>()
  try {
    for (const row of deps.memory?.sessionsWithTurns?.(500) ?? []) {
      turnMap.set(row.sessionId, {
        turnCount: row.turnCount,
        firstText: row.firstText,
        lastAtMs: row.lastAtMs,
      })
    }
  } catch { /* 记忆库异常不拖垮会话表 */ }
  // Native journals live under `<dataRoot>/native-sessions/*.sqlite`. Mark
  // primary sessions matching the current workspace as resumable after restart
  // without reviving agents; legacy memory-only sessions stay read-only history.
  const byId = new Map(base.map((s) => [s.sessionId, s]))
  if (deps.dataRoot !== undefined && deps.workspace !== undefined) {
    for (const ns of listResumableNativeSessions(deps.dataRoot, deps.workspace)) {
      const existing = byId.get(ns.sessionId)
      if (existing !== undefined) {
        existing.onDisk = true
        existing.resumable = true
        if (existing.lastModifiedMs === null || (ns.lastModifiedMs !== null && ns.lastModifiedMs > existing.lastModifiedMs)) {
          existing.lastModifiedMs = ns.lastModifiedMs
        }
        if (ns.bytes > existing.bytes) existing.bytes = ns.bytes
      } else {
        const entry = {
          sessionId: ns.sessionId,
          live: false,
          onDisk: true,
          resumable: true,
          bytes: ns.bytes,
          lastModifiedMs: ns.lastModifiedMs,
        }
        base.push(entry)
        byId.set(ns.sessionId, entry)
      }
    }
  }
  for (const [sessionId, row] of turnMap) {
    if (byId.has(sessionId) || isSyntheticSessionId(sessionId)) continue
    const entry = { sessionId, live: false, onDisk: false, bytes: 0, lastModifiedMs: row.lastAtMs }
    base.push(entry)
    byId.set(sessionId, entry)
  }
  base.sort((a, b) => (turnMap.get(b.sessionId)?.lastAtMs ?? b.lastModifiedMs ?? 0)
    - (turnMap.get(a.sessionId)?.lastAtMs ?? a.lastModifiedMs ?? 0))
  let titleReads = 0
  const sessions = base.map((s) => {
    const synthetic = isSyntheticSessionId(s.sessionId)
    const mem = turnMap.get(s.sessionId)
    let title: string | null = null
    if (!synthetic && s.onDisk && titleReads < 24) {
      titleReads += 1
      title = readSessionTitle(deps.sessionsRoot, s.sessionId)
    }
    const preview = mem?.firstText ? clipPreview(mem.firstText, 120) : null
    return {
      ...s,
      synthetic,
      ...(title !== null ? { title } : {}),
      ...(mem !== undefined ? { turnCount: mem.turnCount } : {}),
      ...(preview !== null ? { preview } : {}),
    }
  })
  return {
    currentSessionId,
    sessions,
  }
}

export function queryContinuityView(deps: ContinuityViewDeps) {
  const currentSessionId = deps.currentSessionId()
  let boundTaskId: string | null = null
  let openTasks: unknown[] = []
  let recentDoneTasks: unknown[] = []
  try {
    if (deps.ledger !== undefined) {
      boundTaskId = deps.ledger.taskForSession(currentSessionId)?.id ?? null
      const allTasks = deps.ledger.list()
      openTasks = allTasks
        .filter((t) => CONTINUITY_OPEN_PHASES.has(t.phase))
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 8)
      recentDoneTasks = allTasks
        .filter((t) => t.phase === 'done')
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 6)
    }
  } catch { /* 账本段容错 */ }

  let summaries: Array<{
    summaryId: string
    subjectId: string
    text: string
    generatedAtMs: number
  }> = []
  try {
    if (typeof deps.memory?.recentSummaries === 'function') {
      // 严格仅取 subject_kind = 'session'，绝不返回含原始 XML 噪声的 compaction 摘要。
      summaries = deps.memory.recentSummaries({
        limit: 6,
        subjectKinds: ['session'],
        excludeSyntheticSessions: true,
      }).map((s) => ({
        summaryId: s.summaryId,
        subjectId: s.subjectId,
        text: s.text,
        generatedAtMs: s.generatedAtMs,
      }))
    }
  } catch { /* 摘要段容错 */ }

  let pendingIntents: unknown[] = []
  try {
    if (deps.memory !== undefined) {
      pendingIntents = deps.memory.listIntents({ status: 'pending' })
        .sort((a, b) => a.fireAtMs - b.fireAtMs)
        .slice(0, 6)
    }
  } catch { /* 意图段容错 */ }

  let pendingBgJobs: unknown[] = []
  try {
    if (deps.backgroundActors !== undefined) {
      pendingBgJobs = deps.backgroundActors.list()
        .filter((j) => j.status === 'blocked' || j.status === 'interrupted' || j.status === 'running' || j.status === 'queued')
        .slice(0, 6)
    }
  } catch { /* 后台作业段容错 */ }

  const summarySessionSet = new Set(summaries.map((s) => s.subjectId))
  const diskMap = new Map<string, { live: boolean; onDisk: boolean; lastModifiedMs: number | null }>()
  try {
    for (const s of listSessions({
      sessionsRoot: deps.sessionsRoot,
      ...(deps.agents === undefined ? {} : { agents: deps.agents }),
    })) {
      diskMap.set(s.sessionId, { live: s.live, onDisk: s.onDisk, lastModifiedMs: s.lastModifiedMs })
    }
  } catch { /* 磁盘扫描容错 */ }

  const recentSessions: Array<{
    sessionId: string
    title: string | null
    live: boolean
    onDisk: boolean
    turnCount: number
    lastModifiedMs: number | null
    firstText: string | null
    lastUserText: string | null
    lastAssistantText: string | null
    hasSummary: boolean
  }> = []
  const seenSess = new Set<string>()
  try {
    const memSessions = deps.memory?.sessionsWithTurns?.(16) ?? []
    for (const ms of memSessions) {
      if (isSyntheticSessionId(ms.sessionId)) continue
      if (seenSess.has(ms.sessionId)) continue
      seenSess.add(ms.sessionId)
      const disk = diskMap.get(ms.sessionId)
      let lastUserText: string | null = null
      let lastAssistantText: string | null = null
      try {
        const turns = deps.memory?.turnsForSession?.(ms.sessionId, { limit: 60 }) ?? []
        for (let i = turns.length - 1; i >= 0; i -= 1) {
          const t = turns[i]
          if (lastUserText === null && isUserSpeaker(t.speaker)) lastUserText = clipPreview(t.text, 140)
          else if (lastAssistantText === null && !isUserSpeaker(t.speaker)) lastAssistantText = clipPreview(t.text, 180)
          if (lastUserText !== null && lastAssistantText !== null) break
        }
      } catch { /* 单会话末轮容错 */ }
      const title = disk?.onDisk ? readSessionTitle(deps.sessionsRoot, ms.sessionId) : null
      recentSessions.push({
        sessionId: ms.sessionId,
        title,
        live: disk?.live ?? false,
        onDisk: disk?.onDisk ?? false,
        turnCount: ms.turnCount,
        lastModifiedMs: ms.lastAtMs ?? disk?.lastModifiedMs ?? null,
        firstText: ms.firstText ? clipPreview(ms.firstText, 120) : null,
        lastUserText,
        lastAssistantText,
        hasSummary: summarySessionSet.has(ms.sessionId),
      })
      if (recentSessions.length >= 8) break
    }
  } catch { /* 近期会话段容错 */ }

  // 若记忆库暂无会话记录，补充最近磁盘主力会话（排除当前空会话与合成子会话）。
  if (recentSessions.length < 4) {
    for (const [sid, disk] of diskMap) {
      if (recentSessions.length >= 8) break
      if (sid === currentSessionId || seenSess.has(sid) || isSyntheticSessionId(sid)) continue
      seenSess.add(sid)
      const title = disk.onDisk ? readSessionTitle(deps.sessionsRoot, sid) : null
      recentSessions.push({
        sessionId: sid,
        title,
        live: disk.live,
        onDisk: disk.onDisk,
        turnCount: 0,
        lastModifiedMs: disk.lastModifiedMs,
        firstText: null,
        lastUserText: null,
        lastAssistantText: null,
        hasSummary: summarySessionSet.has(sid),
      })
    }
  }

  const returnHandoff = buildReturnHandoff({
    ...(deps.memory === undefined ? {} : { memory: deps.memory }),
    ...(deps.emotion === undefined ? {} : { emotion: deps.emotion }),
    ...(deps.ledger === undefined ? {} : { ledger: deps.ledger }),
    ...(deps.backgroundActors === undefined ? {} : { backgroundActors: deps.backgroundActors }),
    ...(deps.explorationRunner === undefined ? {} : { explorationRunner: deps.explorationRunner }),
    ...(deps.kb === undefined ? {} : { kb: deps.kb }),
    ...(deps.priestessNotes === undefined ? {} : { priestessNotes: deps.priestessNotes }),
  })

  return {
    currentSessionId,
    boundTaskId,
    generatedAtMs: Date.now(),
    openTasks,
    recentDoneTasks,
    summaries,
    recentSessions,
    pendingIntents,
    pendingBgJobs,
    returnHandoff,
  }
}
