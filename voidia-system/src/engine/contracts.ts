/** Native v2 contracts. Data only. A driver sees a compiled plan and a signal, never the host. */
export type Part =
  | { type: 'text'; text: string }
  | { type: 'media'; ref: string; width: number; height: number }
  | { type: 'citation' | 'summary'; ref: string; text: string }
  | { type: 'continuation'; provider: string; ref: string }
  | { type: 'toolCall'; effectId: string; name: string; args: unknown }
  | { type: 'toolResult'; effectId: string; receipt: string }

export interface Message {
  version: 1
  role: 'user' | 'assistant' | 'tool'
  origin: 'owner' | 'model' | 'tool' | 'runtime' | 'external'
  persist: 'history' | 'request'
  parts: readonly Part[]
}
export interface Model {
  id: string
  local: boolean
  available: boolean
  tools: boolean
  window: number
  price: number
}
export interface Plan {
  /** A terminal sample cannot dispatch a tool even if the provider ignores the empty schema. */
  finalOnly?: 'attempt limit' | 'stalled' | 'budget'
  attemptId: string
  model: string
  zones: readonly string[]
  keys: readonly string[]
  dropped: readonly string[]
  estimatedTokens: number
  reused: number
}
export type Usage = { input: number; output: number }
export type Call = { callId: string; name: string; args: unknown }
export type PendingDelivery = { name: string; cause: 'observation' | 'verification' }
export type ToolResult = { content: string; isError: boolean; pendingDelivery?: PendingDelivery[] }
export type Frame =
  | { kind: 'text'; text: string }
  | { kind: 'reasoning'; text: string }
  | ({ kind: 'usage'; cached?: number } & Usage) // provider-reported subset of input, never a credit
  | ({ kind: 'call' } & Call)
  | { kind: 'retry' }
  | { kind: 'finish'; reason: 'stop' | 'claim' | 'tool' }
export interface Driver {
  stream(plan: Plan, signal: AbortSignal): AsyncIterable<Frame>
}

/** 任务预算已熔断。以类型而不是消息文本穿过 compile 边界。 */
export class BudgetExceeded extends Error {
  constructor() { super('budget') }
}

export type Effect = {
  id: string
  callId: string
  taskId: string
  revision: number
  turnId: string
  stepNo: number
} & (
  | { receipt: string; marker: string; publication?: never; calculation?: never }
  | { receipt: string; publication: { path: string; text: string }; marker?: never; calculation?: never }
  | { calculation: { code: string }; receipt?: never; marker?: never; publication?: never }
)
export interface Removal { seq: number; turnId: string; requestId?: string; branch?: string }
export type Persona = string
export type PolicyScope = 'readonly' | 'workspace' | 'full-host'
export type Entry = { turnId: string } & (
  | { kind: 'sessionScope'; sessionId: string; cwd: string; worker: boolean; parent?: string; allow?: string[] }
  | { kind: 'invocation'; id: string; call: Call; text: string; batchId?: string }
  | { kind: 'observation'; id: string; receipt: string; outcome: 'ok' | 'error' | 'unknown'; pendingDelivery?: PendingDelivery[] }
  | { kind: 'reserved'; attemptId: string; taskId: string; child: string; maxTokens: number; maxMs: number; started: number }
  | { kind: 'charging'; attemptId: string; revision: number; input: number; output: number; ms: number }
  | { kind: 'charged'; attemptId: string }
  | { kind: 'child'; child: string; taskId: string; privacy: 'private' | 'benchmark' }
  | { kind: 'external'; child: string }
  | { kind: 'childRead'; child: string; tool: string; fingerprint: string }
  | { kind: 'persona'; preset: Persona }
  | { kind: 'policyMode'; turnId: ''; scope: PolicyScope; approval?: 'strict' | 'balanced' | 'autonomous'; persist: boolean }
  | { kind: 'summary'; branch: string; preset: Persona; source: string; through: number; model: string; text: string }
  | {
      kind: 'tier1Snapshot'
      branch: string
      version: string
      text: string
      entries: readonly { id: string; version?: string; tokens: number }[]
      anchorSeq?: number
      includedIds?: {
        factIds: readonly string[]
        worldStateIds: readonly string[]
        policyRuleIds: readonly string[]
        obsIds: readonly string[]
      }
      localOnlyIds?: readonly string[]
    }
  | { kind: 'accepted'; requestId: string; text: string; branch: string; taskId?: string }
  | { kind: 'claimedInput' }
  | { kind: 'correction'; requestId: string; text: string }
  | { kind: 'attempt'; attemptId: string; keys: readonly string[]; model: string; dropped: readonly string[]; estimate: number; reused: number }
  | { kind: 'bindingRequested'; draftId: string }
  | { kind: 'usage'; attemptId: string; input: number; output: number }
  | { kind: 'proposed'; effect: Effect }
  | { kind: 'result'; id: string; receipt: string }
  | { kind: 'blocked' | 'interrupted'; reason: string }
  | { kind: 'settling'; text: string; claim: boolean; revision: number }
  | { kind: 'completed' }
  | { kind: 'fork'; branch: string; parent: number; source: string; requestId?: string; mode?: 'readonly-think' | 'workspace-write'; anchorNodeId?: string; quoteText?: string; baseSnapshotId?: string; baseWorkspaceFingerprint?: string; baseGitHead?: string }
  | { kind: 'synthesis'; requestId: string; sourceBranch: string; sourceSeqs: number[]; targetBranch: string; summary: string; evidenceRefs: string[]; taintFlags: string[]; sensitivity: 'normal' | 'local-only' }
  | { kind: 'import'; branch: string; digest: string; messages: { id: string; role: 'user' | 'assistant'; text: string }[] }
  | { kind: 'erased' }
  | { kind: 'forgotten'; target: number; refs: Removal[] }
  | { kind: 'tombstone'; requestId?: string; branch?: string }
)
export type Event = Entry & { seq: number }
export interface Journal {
  head(): number
  commit(expected: number, entries: readonly Entry[]): number
  events(): Event[]
  readAfter(after: number, through: number): Event[]
  /** Isolated projections of the committed stream, including any redactions. */
  kindAt(seq: number): Event['kind'] | undefined
  turnEvents(turnId: string): Event[]
  requestEvent(requestId: string): Event | undefined
  hasBranch(branch: string): boolean
  hasEarlierOpen(seq: number, mode: ExecutionMode['kind']): boolean
  summaries(): Extract<Event, { kind: 'summary' }>[]
}
export interface Input { requestId: string; text: string; branch?: string }
export interface Correction { expectedTurnId: string; requestId: string; text: string }
export interface SteerResult { mode: 'aborted-resample' | 'queued-after-tools'; duplicate?: boolean }
export interface Receipt {
  turnId: string
  status: 'queued' | 'active' | 'blocked' | 'interrupted' | 'completed'
  reason?: string
  text?: string
}
export interface Dispatcher {
  requestBinding(call: Call): string
  prepare(turnId: string, taskId: string, call: Call): Effect
  execute(effect: Effect): string | undefined | { result: string }
}
/** Single execution union for AgentActor:
 * - `'runtime'`: production host tools (async, parallel tool calls, optional usage, streaming reasoning);
 * - `'effect'`: isolated owner-bound effect protocol (Step 1-3 trial harness). */
export type ExecutionMode =
  | {
      kind: 'runtime'
      /** call.callId is the durable effect id. The provider id only correlates this batch's validation errors. */
      invoke(call: Call, signal: AbortSignal, providerCallId: string, readGroup?: object): Promise<ToolResult>
      /** Fail closed. Only the host knows which installed definitions can safely overlap. */
      parallelRead?(call: Call): boolean
      queued?(requestId: string, turnId: string, run: Promise<Receipt>): void
      started?(input: Extract<Entry, { kind: 'accepted' }>): void
      corrected?(text: string): void
      deliveryFailed?(): boolean
      stepEnded?(): void
      onReasoning?(turnId: string, text: string, batchId?: string): void
    }
  | {
      kind: 'effect'
      dispatcher: Dispatcher
      settle(event: Extract<Entry, { kind: 'settling' }>, taskId?: string): void
    }

export interface Ports {
  journal: Journal
  driver: Driver
  execution: ExecutionMode
  /** Hard safety cap for model attempts in one turn. Defaults to 32 (runtime) / 12 (test). */
  attemptLimit?: number
  uid(): string
  boundTask(): string | undefined
  revision(taskId?: string): number
  compile(branch: string, signal: AbortSignal, remaining: number): Promise<Omit<Plan, 'attemptId'>>
  onDelta?: (turnId: string, text: string) => void
}
