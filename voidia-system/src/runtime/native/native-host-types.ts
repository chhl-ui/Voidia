/**
 * native-host.ts 的公开类型契约：宿主选项 / 句柄、压缩回调与生命周期事件。
 */
import type { Authority } from '../../authority/index.ts'
import type { RuntimeHostSeam } from '../boot/host-seam.ts'
import type { McpRuntimeHandle } from '../boot/mcp-wiring.ts'
import type { VoidiaConfig } from '../config/voidia-config.ts'
import type { NativeCompilerPipeline } from '../context/native-compiler-pipeline.ts'
import type { createActorSession } from './actor-session.ts'
import type { SessionJournal } from './journal.ts'
import type { TaskProgress } from './turn-progress.ts'
import type { SessionPolicyStore } from '../guards/session-policy-store.ts'

export interface NativeSessionLifecycleEvent {
  kind: 'opened' | 'closed'
  sessionId: string
  actor: ReturnType<typeof createActorSession>['actor']
  journal: SessionJournal
  worker: boolean
}

export interface NativeHostOptions {
  dataRoot: string
  workspace: string
  credentials?: { DEEPSEEK_API_KEY?: string }
  sandboxBackend: 'local' | 'appcontainer'
  prtsConfig?: VoidiaConfig
  /** Phase 1 会话级策略运行态；缺省不记录（测试/直连仍按默认 standard）。 */
  sessionPolicyStore?: SessionPolicyStore
}

export interface NativeCompactionCallbacks {
  onBeforeCompact?: (sessionId: string) => void
  onCompactionPressure?: (info: {
    sessionId: string
    usedTokens: number
    contextWindow?: number
    compacted: boolean
    reason: string
  }) => void
  resolvePersona?: (sessionId: string) => string
  onCompactionUsage?: (info: {
    sessionId: string
    provider: string
    model: string
    inputTokens: number
    outputTokens: number
    cacheReadTokens?: number
  }) => void
}

export interface BranchRuntimePolicy {
  branchId: string
  forkMode: 'readonly-think' | 'workspace-write'
  worktreePath: string | null
  baseWorkspaceFingerprint: string | null
}

export interface NativeHostHandle {
  ctx: Record<string, unknown>
  host: RuntimeHostSeam
  setSessionContext(binding: (sid: string) => { id: string; revision: number } | undefined, worker: (sid: string) => boolean): void
  setTaskProgress(fn: (sid: string) => TaskProgress | undefined): void
  setProtectedRoots: (fn: () => readonly string[]) => void
  setPrivacyGate: (fn: (sid: string) => boolean) => void
  setLocalOnlyAccess: (fn: {
    isLocalOnlyPath: (path: string) => boolean
    markSessionLocalOnly: (sessionId: string, source: string) => void
  }) => void
  setCompilerPipeline: (pipeline: NativeCompilerPipeline) => void
  setCompactionCallbacks: (cbs: NativeCompactionCallbacks) => void
  setBranchPolicyResolver: (fn: (sessionId: string, branchId: string) => BranchRuntimePolicy | null) => void
  /** 草案只读锁提供方（由 Owner v2 生产接线注入），供策略快照产出 draft-readonly 叠压层。 */
  setDraftReadonlyProvider: (fn: ((sessionId: string, branchId: string) => boolean) | undefined) => void
  setSandbox: (provider: unknown) => void
  attachMcp: (opts: {
    packageServers?: import('../boot/mcp-wiring.ts').PackageServer[]
    ctx: unknown
    dataRoot: string
    workspace: string
    authority: Authority
    onWarning?: (msg: string) => void
  }) => Promise<McpRuntimeHandle>
  dispose: () => Promise<void>
}
