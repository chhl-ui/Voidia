/** Owner-only isolated worker controls. Stores and offline fixtures never cross the driver boundary. */
import { randomUUID } from 'node:crypto'
import { cap, type Authority } from '../../authority/index.ts'
import { canonicalJson, sha256hex } from '../../chain/index.ts'
import type { Entry, Journal } from '../../engine/contracts.ts'
import type { ExplorationBlackboard } from '../../exploration/blackboard.ts'
import type { ExplorationStore } from '../../exploration/store.ts'
import type { KbStore } from '../../kb/index.ts'
import type { Ledger } from '../../ledger/index.ts'
import { ToolLoopGuard } from '../execution/tool-loop-guard.ts'

type Source =
  | { kind: 'kb'; kb: KbStore; chunkId: string }
  | { kind: 'board'; store: ExplorationStore; board: ExplorationBlackboard; runId: string }
  | { kind: 'mcp'; remote?: boolean; read(): string }

export function trialBranches(parent: string, journal: Journal, ledger: Ledger, authority: Authority) {
  const tools = Object.freeze(['kb_read', 'board_read', 'mcp_read'])
  const loop = new ToolLoopGuard()
  const add = (entry: Entry) => journal.commit(journal.head(), [entry])
  const mark = (child: string) => {
    const taint = { source: 'trial-external', taintId: 'native-' + child }
    authority.markSessionTainted(parent, taint)
    if (authority.isSubagentSession(child)) authority.markSessionTainted(child, taint)
  }
  for (const e of journal.events()) {
    if (e.kind === 'external') mark(e.child)
    if (e.kind === 'childRead') loop.observe({ sessionId: e.child, toolName: e.tool, args: e.fingerprint })
  }
  function primary() {
    const task = ledger.taskForSession(parent)
    if (!authority.hasSessionScope(parent) || authority.isSubagentSession(parent) || task?.phase !== 'active' ||
        journal.events().some(e => e.kind === 'erased')) throw Error('inactive primary')
    return task
  }
  function resolve(child: string) {
    const task = primary()
    const job = journal.events().find(e => e.kind === 'child' && e.child === child)
    const reg = authority.auditLog.listSessions().find(s => s.sessionId === child)
    if (job?.kind !== 'child' || job.taskId !== task.id || reg?.parentSession !== parent ||
        !authority.isSubagentSession(child) || ledger.taskForSession(child)) throw Error('inactive child')
    return task
  }
  function external(child: string) {
    if (!journal.events().some(e => e.kind === 'external' && e.child === child)) {
      add({ kind: 'external', child, turnId: '' })
    }
    mark(child)
  }
  function read(child: string, source: Source) {
    const task = resolve(child)
    if (source.kind === 'mcp' && source.remote) throw Error('egress prohibited')
    const tool = source.kind + '_read'
    if (!tools.includes(tool)) throw Error('invalid tool')
    const fingerprint = sha256hex(canonicalJson([tool, source.kind === 'kb' ? source.chunkId :
      source.kind === 'board' ? source.runId : 'offline']))
    if (loop.shouldBlock(child, tool, fingerprint).blocked) throw Error('tool loop')
    const call = { sessionId: child, tool, callId: randomUUID(), capabilities: [cap.tool(tool)] }
    if (authority.guard(call) !== undefined) throw Error('permission required')
    add({ kind: 'childRead', turnId: '', child, tool, fingerprint })
    loop.observe({ sessionId: child, toolName: tool, args: fingerprint })
    if (source.kind === 'kb') {
      const ref = source.kb.getChunk(source.chunkId)
      if (!ref) throw Error('missing KB chunk')
      if (ref.document.sourceTrust === 'external') external(child)
      return ref.chunk.text
    }
    if (source.kind === 'board') {
      const run = source.store.getRun(source.runId)
      if (!run || run.parentSessionId !== parent || run.taskId !== task.id) throw Error('board scope')
      const result = source.board.read({ runId: source.runId, readerSessionId: child })
      if (result.tainted || result.entries.some(e => e.sourceTrust === 'external')) external(child)
      return result.entries.map(e => e.content).join('\n')
    }
    if (source.kind !== 'mcp') throw Error('unknown source')
    external(child)
    return source.read()
  }
  return {
    resolve,
    create(caller: string, privacy: 'private' | 'benchmark') {
      if (caller !== parent || !['private', 'benchmark'].includes(privacy)) throw Error('primary required')
      const task = primary()
      const child = 'native-job-' + randomUUID()
      authority.registerSessionRoots(child, [], parent)
      try {
        add({ kind: 'child', turnId: '', child, taskId: task.id, privacy })
        if (authority.isSessionTainted(parent)) external(child)
      } catch (e) { authority.releaseSession(child); throw e }
      return child
    },
    tools(child: string) { resolve(child); return tools },
    read,
    diagnostics() {
      const events = journal.events()
      const excluded = new Set(events.filter(e => e.kind === 'external').map(e => e.child))
      return events.flatMap(e => e.kind === 'child' && e.privacy === 'benchmark' && !excluded.has(e.child)
        ? [{ child: e.child, taskId: e.taskId }] : [])
    },
    release(child: string) {
      resolve(child)
      authority.releaseSession(child)
      loop.reset(child)
    },
  }
}
