/**
 * 共享夹具：epoch-relay 测试的 Core 初始化与可编排 agents 桩。
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Authority } from '../../src/authority/index.ts'
import { ExplorationStore } from '../../src/exploration/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { makeTmp } from './tmp.ts'
export const OWNER = { kind: 'owner' } as const

export function setupCore(t: ReturnType<typeof makeTmp>) {
  const workspace = join(t.dir, 'ws')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(dataRoot, { recursive: true })
  const ledger = Ledger.open(join(dataRoot, 'core.sqlite'))
  const authority = Authority.open(join(dataRoot, 'audit.sqlite'), {
    workspaceRoots: [workspace],
    protectedRoots: [dataRoot],
  })
  const store = ExplorationStore.open(join(dataRoot, 'exploration.sqlite'))
  return { workspace, dataRoot, ledger, authority, store }
}

export interface RecordedEpochCall {
  sessionId: string
  prompt: string
  disposed: boolean
  resumed: boolean
}

export function createScriptedAgents(
  onFollowup: (call: RecordedEpochCall, controls: {
    setStatus: (s: 'running' | 'idle') => void
    setLastTurn: (t: { status: 'completed' | 'aborted' | 'failed'; text?: string; reason?: string }) => void
    cancelSignal: AbortSignal
  }) => Promise<void> | void,
) {
  const calls: RecordedEpochCall[] = []
  const agents = {
    create: async (opts: { sessionId: string }) => {
      const rec: RecordedEpochCall = {
        sessionId: opts.sessionId,
        prompt: '',
        disposed: false,
        resumed: false,
      }
      calls.push(rec)
      const ac = new AbortController()
      const agent: {
        status: 'running' | 'idle'
        lastTurn?: { status: 'completed' | 'aborted' | 'failed'; text?: string; reason?: string }
        followup: (msg: { content: Array<{ type: string; text?: string }> }) => void
        cancel: () => void
      } = {
        status: 'idle',
        followup(msg) {
          rec.prompt = msg.content.map((p) => p.text ?? '').join('\n')
          agent.status = 'running'
          void Promise.resolve(onFollowup(rec, {
            setStatus: (s) => { agent.status = s },
            setLastTurn: (lt) => { agent.lastTurn = lt },
            cancelSignal: ac.signal,
          })).catch((err) => {
            agent.lastTurn = { status: 'failed', reason: err instanceof Error ? err.message : String(err) }
            agent.status = 'idle'
          })
        },
        cancel() {
          ac.abort()
          agent.lastTurn = { status: 'aborted', reason: 'cancelled' }
          agent.status = 'idle'
        },
      }
      return {
        agent,
        dispose: async () => { rec.disposed = true },
      }
    },
    resume: async (opts: { resumeSessionId: string }) => {
      const rec: RecordedEpochCall = {
        sessionId: opts.resumeSessionId,
        prompt: '',
        disposed: false,
        resumed: true,
      }
      calls.push(rec)
      const ac = new AbortController()
      const agent: {
        status: 'running' | 'idle'
        lastTurn?: { status: 'completed' | 'aborted' | 'failed'; text?: string; reason?: string }
        followup: (msg: { content: Array<{ type: string; text?: string }> }) => void
        cancel: () => void
      } = {
        status: 'idle',
        followup(msg) {
          rec.prompt = msg.content.map((p) => p.text ?? '').join('\n')
          agent.status = 'running'
          void Promise.resolve(onFollowup(rec, {
            setStatus: (s) => { agent.status = s },
            setLastTurn: (lt) => { agent.lastTurn = lt },
            cancelSignal: ac.signal,
          })).catch((err) => {
            agent.lastTurn = { status: 'failed', reason: err instanceof Error ? err.message : String(err) }
            agent.status = 'idle'
          })
        },
        cancel() {
          ac.abort()
          agent.lastTurn = { status: 'aborted', reason: 'cancelled' }
          agent.status = 'idle'
        },
      }
      return {
        agent,
        dispose: async () => { rec.disposed = true },
      }
    },
  }
  return {
    calls,
    ctx: { get: (name: string) => (name === 'agents' ? agents : undefined) },
  }
}
