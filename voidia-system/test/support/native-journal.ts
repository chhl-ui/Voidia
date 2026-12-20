/** 测试辅具：安全读取原生 `SessionJournal`（活跃会话走内存句柄防 SQLITE_BUSY，已关闭会话直读 `native-sessions/*.sqlite`）。 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { listLiveJournalsForRoot } from '../../src/runtime/execution/agent-turn.ts'
import { SessionJournal } from '../../src/runtime/native/journal.ts'
import type { Event } from '../../src/engine/contracts.ts'

export function listNativeSessionFiles(dataRoot: string): string[] {
  const dir = join(dataRoot, 'native-sessions')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sqlite'))
    .map((f) => join(dir, f))
    .sort()
}

export function readNativeJournalEvents(file: string): Event[] {
  const journal = new SessionJournal(file, false)
  try {
    return journal.events()
  } finally {
    journal.close()
  }
}

export function readAllNativeSessionEvents(
  dataRoot: string,
  sessionIdFilter?: string,
): Array<{ file: string; sessionId?: string; events: Event[] }> {
  const out: Array<{ file: string; sessionId?: string; events: Event[] }> = []
  const seenSessions = new Set<string>()

  // 1) 优先从活跃 liveJournals 读（绕开 PRAGMA locking_mode=EXCLUSIVE 的 SQLITE_BUSY）
  for (const { sessionId, journal } of listLiveJournalsForRoot(dataRoot)) {
    if (sessionIdFilter !== undefined && sessionId !== sessionIdFilter) continue
    seenSessions.add(sessionId)
    out.push({ file: `live:${sessionId}`, sessionId, events: journal.events() })
  }

  // 2) 再补齐已关闭落盘的 *.sqlite 会话
  for (const file of listNativeSessionFiles(dataRoot)) {
    try {
      const events = readNativeJournalEvents(file)
      const scope = events.find((e) => e.kind === 'sessionScope')
      const sid = scope?.kind === 'sessionScope' ? scope.sessionId : undefined
      if (sid !== undefined && seenSessions.has(sid)) continue
      if (sessionIdFilter !== undefined) {
        const matches = sid === sessionIdFilter || file.includes(sessionIdFilter)
        if (!matches) continue
      }
      if (sid !== undefined) seenSessions.add(sid)
      out.push({ file, ...(sid === undefined ? {} : { sessionId: sid }), events })
    } catch { /* 仍被独占锁持有（已在 liveJournals 中覆盖）或并发写入中 */ }
  }
  return out
}

export function readNativeTranscript(dataRoot: string, sessionIdFilter?: string): string {
  const chunks: string[] = []
  for (const { events } of readAllNativeSessionEvents(dataRoot, sessionIdFilter)) {
    for (const ev of events) chunks.push(JSON.stringify(ev))
  }
  return chunks.join('\n')
}
