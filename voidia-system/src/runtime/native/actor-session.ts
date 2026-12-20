/** Production adapters only. AgentActor owns input acceptance, sampling,
 * effect ordering, cancellation, retry and terminal journal transitions. */
import { randomUUID } from 'node:crypto'
import { sha256hex } from '../../chain/index.ts'
import { AgentActor } from '../../engine/actor.ts'
import { PrefixCache } from '../../engine/compiler.ts'
import { NativeHistory } from './native-history.ts'
import { TurnProgress, type Guidance, type TaskProgress } from './turn-progress.ts'
import type { Call, Frame, Receipt } from '../../engine/contracts.ts'
import { markAgentLoopRequest } from '../execution/user-message.ts'
import type { SessionJournal } from './journal.ts'
import type { NativeCompilerPipeline, SequencedHistoryEntry } from '../context/native-compiler-pipeline.ts'

export interface NativeMessage {
  id: string
  role: 'system' | 'user' | 'assistant' | 'tool' | 'developer'
  content: unknown
  source?: unknown
  branch?: string
  reasoningContent?: string
  toolCalls?: Array<{ callId: string; name: string; arguments: Record<string, unknown> }>
  toolCallId?: string
  toolName?: string
}
export interface NativeStreamChunk {
  type: 'text-delta' | 'reasoning-delta' | 'tool-call' | 'finish' | 'error'
  text?: string
  callId?: string
  name?: string
  arguments?: Record<string, unknown>
  malformedArgsError?: string
  reason?: string
  usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number }
  error?: string
}
export interface NativeLlmRequest {
  sessionId?: string
  provider?: string
  model?: string
  purpose?: string
  system?: string
  messages: unknown[]
  tools?: unknown[]
  reasoningEffort?: 'off' | 'low' | 'medium' | 'high' | 'max'
  maxTokens?: number
  signal?: AbortSignal
}

interface Session {
  id: string
  cwd: string
  activeBranch?: string
  header: { cwd: string }
  requestHeader?: () => { config: { provider: string; model: string } }
  append(ev: unknown): void
}
interface Agent {
  status: string
  lastTurn?: Receipt
  session: Session
  model?: {
    current?(): { provider: string; model: string; reasoningEffort?: string } | undefined
    select?(sel: { provider: string; model: string; reasoningEffort?: string }): void
  }
  followup(msg: unknown): void
  cancel(cause?: unknown): void
  whenIdle(): Promise<void>
}
interface Adapter {
  session: Session
  journal: SessionJournal
  model: string
  provider: string
  /** Optional owner-configured attempt cap for this runtime session. */
  attemptLimit?: number
  /** 动态路由读取：Native 的 `/route` / `model.select` 通过它让下一次请求真正生效。 */
  route?: () => { provider: string; model: string }
  /** 暴露给 RouteController 的 agent.model facade（current/select）。 */
  modelControl?: {
    current(): { provider: string; model: string; reasoningEffort?: string }
    select(sel: { provider: string; model: string; reasoningEffort?: string }): void
  }
  binding(): { id: string; revision: number } | undefined
  /** 工作区根：交付物路径键的解析基点，与读取、写入共用同一参照。 */
  workspace: string
  text(value: unknown): string
  emit(name: string, payload: unknown): void
  notify(event: unknown): void
  taskProgress?(): TaskProgress | undefined
  prepare(agent: Agent, turn: number, step: number, branch: string, entries: readonly SequencedHistoryEntry[], user: NativeMessage, signal: AbortSignal, guidance: Guidance):
    Promise<{ system: string; messages: unknown[]; schemas: unknown[]; estimatedTokens: number; dropped?: string[] }>
  stream(req: NativeLlmRequest): AsyncIterable<NativeStreamChunk>
  parallelRead?(call: Call): boolean
  execute(agent: Agent, call: Call, signal: AbortSignal, progress: TurnProgress, readGroup?: object): Promise<{ content: string; isError: boolean }>
  getCompilerPipeline?: () => NativeCompilerPipeline | undefined
  onObservedUsage?: (inputTokens: number, journalHead: number, branch?: string) => void
  onBranchActive?: (branch: string) => void
}

export function createActorSession(deps: Adapter) {
  const { session, journal, model, provider } = deps
  const nativeEffort = (value: string | undefined): NativeLlmRequest['reasoningEffort'] | undefined =>
    value === 'off' || value === 'low' || value === 'medium' || value === 'high' || value === 'max'
      ? value
      : undefined
  const currentRoute = (): { provider: string; model: string; reasoningEffort?: NativeLlmRequest['reasoningEffort'] } => {
    const route = deps.route?.() ?? { provider, model }
    const effort = nativeEffort(deps.modelControl?.current?.()?.reasoningEffort)
    return effort === undefined ? route : { ...route, reasoningEffort: effort }
  }
  const cache = new PrefixCache()
  const history = new NativeHistory()
  const inputs = new Map<string, NativeMessage>()
  const callErrors = new Map<string, string>()
  let user: NativeMessage
  let turn = 0
  let step = 0
  let activeBranch = 'main'
  let progress: TurnProgress
  let attemptsLeft = 0
  let request: NativeLlmRequest | undefined
  let idle = Promise.resolve()
  let pending = 0
  let closed = false
  const agent: Agent = {
    session, status: 'idle',
    ...(deps.modelControl === undefined ? {} : { model: deps.modelControl }),
    followup(raw) {
      if (closed) throw Error('closed')
      const msg = raw as Partial<NativeMessage> | undefined
      const content = typeof raw === 'string' ? raw : msg?.content
      const requestId = msg?.id ?? randomUUID()
      const branch = typeof msg?.branch === 'string' && msg.branch.trim() !== '' ? msg.branch.trim() : undefined
      const text = deps.text(content)
      const ticket = actor.enqueue({ requestId, text, ...(branch === undefined ? {} : { branch }) })
      if (ticket.duplicate) return
      inputs.set(requestId, { id: requestId, role: 'user', content, source: msg?.source ?? { kind: 'user' }, ...(branch === undefined ? {} : { branch }) })
    },
    cancel() { actor.cancelPending() },
    whenIdle: () => idle,
  }
  const frame = (frame: unknown) => deps.emit('agent/assistant-stream', { agent, session, frame })
  const actor = new AgentActor({
    journal, uid: randomUUID,
    ...(deps.attemptLimit === undefined ? {} : { attemptLimit: deps.attemptLimit }),
    boundTask: () => deps.binding()?.id,
    revision: () => deps.binding()?.revision ?? 0,
    execution: {
      kind: 'runtime',
      queued(requestId, turnId, run) {
        pending++
        agent.status = 'running'
        const finish = (result: Receipt) => {
          inputs.delete(requestId)
          agent.lastTurn = result
          const pipeline = deps.getCompilerPipeline?.()
          if (pipeline !== undefined) {
            const turnEvents = journal.turnEvents(turnId)
            const turnBranch = turnEvents.find(e => e.kind === 'accepted')?.branch ?? 'main'
            const doneSeq = result.status === 'completed'
              ? turnEvents.findLast(e => e.kind === 'completed')?.seq
              : undefined
            pipeline.endTurn(session.id, doneSeq, turnBranch)
          }
          if (--pending === 0) agent.status = 'idle'
          if (result.reason === 'cancelled before start') return
          if (result.status === 'blocked') {
            deps.emit('agent/error', { agent, session, error: Error(result.reason), turn, step })
          }
          deps.notify({ type: 'turn/end', turnId })
          deps.emit('agent/turn-stopping', { agent, session, turnId, turn, text: result.text ?? '' })
        }
        idle = run.then(finish, () => finish({ turnId, status: 'blocked', reason: 'engine failure' }))
      },
      started(input) {
        turn += 1
        step = 0
        activeBranch = input.branch
        session.activeBranch = input.branch
        deps.onBranchActive?.(input.branch)
        progress = new TurnProgress(input.text, journal.stoppedTurn(input.branch, input.taskId), deps.taskProgress?.()?.targets ?? [], session.cwd || deps.workspace)
        deps.getCompilerPipeline?.()?.beginTurn(session.id, activeBranch)
        user = inputs.get(input.requestId) ?? { id: input.requestId, role: 'user', content: input.text }
        deps.emit('agent/inbox/claimed', { agent, session, message: user, messages: [user], turn })
      },
      corrected(text) {
        progress = new TurnProgress(text, [], deps.taskProgress?.()?.targets ?? [], session.cwd || deps.workspace)
      },
      deliveryFailed: () => progress.needsRepair,
      onReasoning(_turnId, text, batchId) {
        deps.getCompilerPipeline?.()?.recordReasoning(session.id, text, batchId, activeBranch)
      },
      parallelRead: call => !callErrors.has(call.callId) && deps.parallelRead?.(call) === true,
      invoke: async (call, signal, providerCallId, readGroup) => {
        const error = callErrors.get(providerCallId)
        const result = error === undefined
          ? await deps.execute(agent, call, signal, progress, readGroup)
          : { content: error, isError: true }
        return progress.observe(call, result, !!readGroup, error !== undefined, session.cwd)
      },
      stepEnded() {
        progress.endStep()
        deps.notify({ type: 'step/end', step })
      },
    },
    async compile(branch, signal, remaining) {
      const entries = history.read(journal, branch, actor.activeTurnId!, user)
      const guidance = progress.guide(remaining, deps.taskProgress?.())
      attemptsLeft = guidance.finalOnly ? 0 : remaining - 1
      const { system, messages, schemas, estimatedTokens, dropped = [] } = await deps.prepare(agent, turn, step++, branch, entries, user, signal, guidance)
      signal.throwIfAborted()
      const route = currentRoute()
      request = markAgentLoopRequest({ sessionId: session.id, provider: route.provider, model: route.model, purpose: 'agent-loop',
        ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
        system, messages, tools: schemas, signal })
      const zones = [JSON.stringify([route.provider, route.model, system, schemas]), JSON.stringify(messages)]
      const { keys, reused } = cache.resolve(zones, sha256hex)
      return { model: route.model, zones, keys, reused, estimatedTokens, dropped, finalOnly: guidance.finalOnly }
    },
    driver: {
      async *stream(_plan, signal): AsyncIterable<Frame> {
        frame({ type: 'start' })
        callErrors.clear()
        let usage: NativeStreamChunk['usage']
        const calls: Extract<Frame, { kind: 'call' }>[] = []
        let hasText = false
        // A failed deliverable must not stream a premature success to the owner.
        const holdAnswer = progress.needsRepair
        let finished = false
        try {
          if (!request) throw Error('missing compiled request')
          for await (const chunk of deps.stream(request)) {
            if (signal.aborted && chunk.type !== 'finish') return
            if (finished || chunk.type === 'error') throw Error('invalid stream')
            if (chunk.type === 'reasoning-delta' && chunk.text) {
              yield { kind: 'reasoning', text: chunk.text }
            } else if (chunk.type === 'text-delta' && chunk.text) {
              if (chunk.text.trim() !== '') hasText = true
              if (!holdAnswer) yield { kind: 'text', text: chunk.text }
            } else if (chunk.type === 'tool-call') {
              const cid = chunk.callId ?? randomUUID()
              if (typeof chunk.malformedArgsError === 'string' && chunk.malformedArgsError !== '') {
                callErrors.set(cid, chunk.malformedArgsError)
              }
              calls.push({ kind: 'call', callId: cid, name: chunk.name ?? '', args: chunk.arguments ?? {} })
            } else if (chunk.type === 'finish') {
              finished = true
              usage = chunk.usage
              if (usage) {
                const observedPromptTokens = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0)
                if (Number.isFinite(observedPromptTokens) && observedPromptTokens > 0) {
                  deps.onObservedUsage?.(observedPromptTokens, journal.head(), activeBranch)
                }
                yield { kind: 'usage', input: usage.inputTokens ?? 0, output: usage.outputTokens ?? 0 }
                frame({ type: 'chunk', chunk: { type: 'usage', usage } })
              }
              if (signal.aborted) return
              if (calls.length > 0) {
                if (chunk.reason === 'length') {
                  // Even a syntactically complete call may depend on the missing
                  // tail. Return one correction per call without dispatching any.
                  for (const { callId } of calls) {
                    callErrors.set(callId, 'Tool batch truncated at max_tokens. No calls ran. Retry with smaller calls.')
                  }
                } else if (chunk.reason !== 'tool_calls' && chunk.reason !== 'tool-calls') {
                  throw Error('invalid tool finish')
                }
                yield* calls
                yield { kind: 'finish', reason: 'tool' }
                continue
              }
              if (holdAnswer && hasText && (chunk.reason === 'stop' || chunk.reason === 'length')) {
                if (progress.requestRepair(attemptsLeft)) {
                  yield { kind: 'retry' }
                  continue
                }
                yield { kind: 'text', text: progress.handoff() }
              } else if (chunk.reason === 'length' && hasText) {
                yield { kind: 'text', text: '\n\n[truncated: output reached max_tokens limit]' }
              } else if (chunk.reason !== 'stop') throw Error('invalid text finish')
              yield { kind: 'finish', reason: 'stop' }
            }
          }
        } finally { request = undefined; frame({ type: 'end', usage }) }
      },
    },
    onDelta: (_turn, text) => frame({ type: 'chunk', chunk: { type: 'text-delta', text } }),
  })
  actor.recoverRuntime()
  const clear = () => {
    history.clear()
    cache.clear()
    request = undefined
    deps.getCompilerPipeline?.()?.clearSession(session.id)
  }
  const detach = journal.onRedaction(() => {
    const turnId = actor.activeTurnId
    if (turnId) void actor.interrupt(turnId)
    delete agent.lastTurn
    clear()
  })
  return {
    actor, agent,
    async close() {
      closed = true
      await actor.drain()
      await idle
      detach()
      clear()
    },
  }
}
