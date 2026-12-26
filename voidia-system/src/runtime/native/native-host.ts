/**
 * Zero-DSH production NativeRuntimeHost (First Decision default engine).
 *
 * Implements the full `RuntimeHostSeam` + `ctx` service surface without loading
 * `@deepseek-ai/*` or `cordis`:
 * - Ordered middleware hooks (`agent/pre-step`, `tools/pre-execute`, `tools/execute`,
 *   `tools/post-execute`, `llm/stream`, `approval/request`, `session/event`, `session/disposed`);
 * - Event bus (`agent/inbox/claimed`, `agent/assistant-stream`, `agent/turn-stopping`, `tools/result`);
 * - Synchronous K2a tool guard & registry (`tools.guard`, `tools.register`, `tools.schemas`, `tools.definitions`);
 * - Native `llm` streaming client (OpenAI-compatible SSE for local Strata & DeepSeek Cloud + test hook);
 * - Native `agents` session manager with per-session SQLite `SessionJournal` under
 *   `<dataRoot>/native-sessions/*.sqlite` (never mutating legacy `dsh-home/sessions/*.v4.jsonl`);
 * - `systemPrompt`, `tokenMeter`, `sandboxPolicy`, `workingDirectory`, `jobs`, `web`, `credentials`, and MCP handle.
 */
import { createActorSession, type NativeLlmRequest, type NativeStreamChunk } from './actor-session.ts'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { sanitizeFileSlug } from './session-slug.ts'
import { canonicalJson } from '../../chain/index.ts'
import type { Call } from '../../engine/contracts.ts'
import type { Authority } from '../../authority/index.ts'
import type { TaskProgress } from './turn-progress.ts'
import { registerLiveJournal } from '../execution/agent-turn.ts'
import { DEFAULT_SUBTASK_ALLOWED_TOOLS, READONLY_SUBTASK_ALLOWED_TOOLS } from '../workers/worker-policy.ts'
import type { McpRuntimeHandle } from '../boot/mcp-wiring.ts'
import { attachNativeMcpServers } from './native-mcp.ts'
import type { RuntimeHostSeam } from '../boot/host-seam.ts'
import type { RouteProviderSpec } from '../providers/route-providers.ts'
import { isLocalLoopbackBaseUrl } from '../providers/anthropic-sse-compat.ts'
import { NativeProviderRegistry } from '../context/declarative-providers.ts'
import { NativeCompilerPipeline } from '../context/native-compiler-pipeline.ts'
import {
  extractText,
  streamOpenAiCompatible,
} from './llm-transport.ts'
import { SessionJournal } from './journal.ts'
import { estimateNativeTokens, requestMessage } from './native-history.ts'
import { NativeCompactor } from './native-compactor.ts'
import { project } from '../../engine/history.ts'
import { createNativeHostServices } from './native-host-services.ts'
import { createNativeToolRegistry } from './native-tool-registry.ts'
import {
  policyModeFromAppendEvent,
  restoredPolicyFromEvents,
  restoredSandboxModeFromEvents,
  sandboxModeForPolicyScope,
  type PolicyModePayload,
} from './policy-mode.ts'

import type {
  BranchRuntimePolicy,
  NativeCompactionCallbacks,
  NativeHostHandle,
  NativeHostOptions,
  NativeSessionLifecycleEvent,
} from './native-host-types.ts'
export type {
  BranchRuntimePolicy,
  NativeCompactionCallbacks,
  NativeHostHandle,
  NativeHostOptions,
  NativeSessionLifecycleEvent,
} from './native-host-types.ts'
import { createNativeHookBus } from './native-hook-bus.ts'
import { createNativeAttachmentsService } from './native-attachments.ts'
import { createNativeEndpointResolver } from './native-endpoint.ts'
import { createModelProviders } from '../providers/model-providers.ts'
import { readVoidiaEnv } from '../../core/env-compat.ts'

export function createNativeHost(options: NativeHostOptions): NativeHostHandle {
  const { dataRoot, workspace, credentials, sandboxBackend, prtsConfig, sessionPolicyStore } = options
  const nativeSessionsDir = join(dataRoot, 'native-sessions')
  let taskBinding: (sid: string) => { id: string; revision: number } | undefined = () => undefined
  let isWorker: (sid: string) => boolean = () => false
  let taskProgress: (sid: string) => TaskProgress | undefined = () => undefined
  let protectedRootsFn: () => readonly string[] = () => [dataRoot]
  let isLocalOnlySessionFn: (sid: string) => boolean = () => false
  let localOnlyAccess: {
    isLocalOnlyPath: (path: string) => boolean
    markSessionLocalOnly: (sessionId: string, source: string) => void
  } | undefined
  let compilerPipeline: NativeCompilerPipeline = new NativeCompilerPipeline({
    registry: new NativeProviderRegistry(),
  })
  let compactionCallbacks: NativeCompactionCallbacks = {}
  let branchPolicyResolver: ((sessionId: string, branchId: string) => BranchRuntimePolicy | null) | undefined
  let draftReadonlyProvider: ((sessionId: string, branchId: string) => boolean) | undefined
  const activeBranchBySession = new Map<string, string>()
  const observedUsageBySession = new Map<string, { inputTokens: number; journalHead: number }>()
  const lastCompiledTokensBySession = new Map<string, number>()

  const resolveBranchPolicyFor = (sessionId: string, branchIdRaw?: string): BranchRuntimePolicy | null => {
    const branchId = (branchIdRaw ?? activeBranchBySession.get(sessionId) ?? 'main').trim() || 'main'
    if (sessionId === '') return null
    if (branchPolicyResolver !== undefined) {
      const resolved = branchPolicyResolver(sessionId, branchId)
      if (resolved !== null) return resolved
    }
    const managed = managedSessions.get(sessionId)
    if (managed !== undefined) {
      if (branchId === 'main') {
        return {
          branchId: 'main',
          forkMode: 'workspace-write',
          worktreePath: null,
          baseWorkspaceFingerprint: null,
        }
      }
      const events = managed.journal.events()
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const e = events[i]!
        if (e.kind === 'fork' && e.branch === branchId) {
          return {
            branchId,
            forkMode: e.mode ?? 'readonly-think',
            worktreePath: null,
            baseWorkspaceFingerprint: e.baseWorkspaceFingerprint ?? null,
          }
        }
      }
    }
    return null
  }

  // Phase 1 只读叠压接线：分支只读（readonly-think）与草案只读锁进入策略快照，
  // 由 PolicyEngine 第 2 层统一判定，并随 inheritFromParent 传给子会话。
  sessionPolicyStore?.setBranchLayerResolver((sessionId) => {
    const branchId = activeBranchBySession.get(sessionId) ?? 'main'
    const layers: string[] = []
    if (resolveBranchPolicyFor(sessionId, branchId)?.forkMode === 'readonly-think') layers.push('branch-readonly')
    if (draftReadonlyProvider?.(sessionId, branchId) === true) layers.push('draft-readonly')
    return layers
  })

  // ---------------------------------------------------------------- Hooks & Event Bus
  const hooks = createNativeHookBus()
  const { onHook, onEvent, emitHook, emitEvent, runMiddleware, runSyncMiddleware } = hooks

  // ---------------------------------------------------------------- Jobs, Web, SandboxPolicy, WorkingDirectory, SystemPrompt
  const {
    jobsService,
    webService,
    sandboxModes,
    sandboxPolicyService,
    sessionCwds,
    workingDirectoryService,
    systemPromptService,
  } = createNativeHostServices({ workspace, resolveBranchPolicyFor })

  const clearObservedUsageForSession = (sessionId: string): void => {
    const prefix = `${sessionId}::`
    for (const key of [...observedUsageBySession.keys()]) {
      if (key === sessionId || key.startsWith(prefix)) observedUsageBySession.delete(key)
    }
  }
  const usageKey = (sessionId: string, branch = 'main'): string => `${sessionId}::${branch.trim() || 'main'}`

  const tokenMeterService = {
    estimate: estimateNativeTokens,
    measure(session: unknown): { totalTokens: number } | undefined {
      const sid = (session as { id?: unknown } | undefined)?.id
      if (typeof sid !== 'string' || sid === '') return undefined
      const managed = managedSessions.get(sid)
      if (managed === undefined) return undefined
      const branch = (session as { activeBranch?: string })?.activeBranch ?? activeBranchBySession.get(sid) ?? 'main'
      const obs = observedUsageBySession.get(usageKey(sid, branch)) ?? (branch === 'main' ? observedUsageBySession.get(sid) : undefined)
      const head = managed.journal.head()
      if (obs !== undefined) {
        let delta = 0
        if (head > obs.journalHead) {
          const added = managed.journal.readAfter(obs.journalHead, head)
          delta = tokenMeterService.estimate(added)
        }
        return { totalTokens: obs.inputTokens + delta }
      }
      const lastCompiled = lastCompiledTokensBySession.get(sid)
      if (lastCompiled !== undefined) return { totalTokens: lastCompiled }
      const nodes = project(managed.journal.events(), branch)
      return { totalTokens: tokenMeterService.estimate(nodes) }
    },
  }

  // ---------------------------------------------------------------- Tools Registry & K2a Guard
  const attachmentsService = createNativeAttachmentsService(dataRoot)
  const toolRegistry = createNativeToolRegistry({
    dataRoot,
    workspace,
    protectedRoots: () => protectedRootsFn(),
    sandboxBackend,
    resolveBranchPolicyFor: (sid) => resolveBranchPolicyFor(sid),
    sandboxModes,
    jobsService,
    webService,
    workingDirectoryService,
    attachmentsService,
    isLocalOnlyPath: (p) => localOnlyAccess?.isLocalOnlyPath(p) ?? false,
    markSessionLocalOnly: (sid, source) => { localOnlyAccess?.markSessionLocalOnly(sid, source) },
    pwshToolchainPaths: prtsConfig?.sandbox.toolchainPaths ?? [],
    ...(prtsConfig?.tools.hostBridges === undefined ? {} : { hostBridgeConfig: prtsConfig.tools.hostBridges }),
    hooks,
    permits,
  })
  const { toolsService, registeredTools } = toolRegistry

  // ---------------------------------------------------------------- Native LLM Service
  const routeProviders = new Map<string, RouteProviderSpec>()
  let testResponder: ((req: NativeLlmRequest) => AsyncIterable<NativeStreamChunk>) | undefined

  const { resolveLlmEndpoint, resolveEndpointVisionSupport } = createNativeEndpointResolver(routeProviders, credentials)

  const llmService = {
    setTestResponder(fn: ((req: NativeLlmRequest) => AsyncIterable<NativeStreamChunk>) | undefined): void {
      testResponder = fn
    },
    async resolveModelInfo(provider: string, model: string): Promise<{
      id: string
      provider: string
      context: { contextWindow: number; maxTokens: number }
    } | undefined> {
      const envWinRaw = process.env.DSH_CONTEXT_WINDOW?.trim()
      const envWin = envWinRaw ? Number(envWinRaw) : Number.NaN
      const hasEnvWin = Number.isFinite(envWin) && envWin > 0
      const configuredWin = hasEnvWin
        ? Math.floor(envWin)
        : (prtsConfig !== undefined ? prtsConfig.model.contextWindow : undefined)
      const maxOut = prtsConfig?.compaction.maxOutputTokens ?? 16_384
      const spec = routeProviders.get(provider)
      if (spec) {
        const contextWindow = configuredWin !== undefined
          ? Math.min(spec.defaultContextWindow, configuredWin)
          : spec.defaultContextWindow
        return {
          id: model || spec.defaultModelId,
          provider,
          context: { contextWindow, maxTokens: maxOut },
        }
      }
      const endpoint = resolveLlmEndpoint(provider, model)
      const localEndpoint = isLocalLoopbackBaseUrl(endpoint.baseUrl)
      const defaultWin = localEndpoint ? 524_288 : 1_000_000
      // 本地回环即使未探测到 n_ctx，也不能被默认 1M 配置放大；显式更小配置仍然生效。
      const fallbackWin = configuredWin === undefined
        ? defaultWin
        : (localEndpoint ? Math.min(configuredWin, 524_288) : configuredWin)
      return {
        id: model || endpoint.model,
        provider,
        context: { contextWindow: fallbackWin, maxTokens: maxOut },
      }
    },
    stream(rawReq: NativeLlmRequest): AsyncIterable<NativeStreamChunk> {
      return runSyncMiddleware<AsyncIterable<NativeStreamChunk>>('llm/stream', rawReq, () => {
        const endpoint = resolveLlmEndpoint(rawReq.provider, rawReq.model)
        // M1-5 L0 local-only 出站硬闸：任何已锁定为 local-only 的会话禁止向非回环云端端点发请求（零出网包）。
        if (
          typeof rawReq.sessionId === 'string'
          && rawReq.sessionId !== ''
          && isLocalOnlySessionFn(rawReq.sessionId)
          && !isLocalLoopbackBaseUrl(endpoint.baseUrl)
        ) {
          throw new Error(
            `[local-only] L0 privacy egress gate blocked cloud LLM endpoint (${endpoint.baseUrl}); switch to local Strata`,
          )
        }
        if (testResponder) return testResponder(rawReq)
        return streamOpenAiCompatible(rawReq, endpoint, {
          resolveImage: attachmentsService.readImage,
          resolveVisionSupport: resolveEndpointVisionSupport,
        })
      })
    },
  }

  const nativeCompactor = new NativeCompactor({
    estimate: tokenMeterService.estimate,
    resolveWindow: async (provider, model) => {
      const info = await llmService.resolveModelInfo(provider, model)
      return info?.context.contextWindow
    },
    isLocalEndpoint: (provider, model) => isLocalLoopbackBaseUrl(resolveLlmEndpoint(provider, model).baseUrl),
    stream: llmService.stream,
    ...(prtsConfig === undefined
      ? {}
      : {
          enabled: () => prtsConfig.compaction.enabled,
          thresholdRatio: () => prtsConfig.compaction.thresholdRatio,
          budget: () => ({
            maxTokens: prtsConfig.compaction.maxOutputTokens,
            headroomRatio: prtsConfig.compaction.headroomRatio,
            ...(prtsConfig.compaction.headroomTokens === undefined ? {} : { headroomTokens: prtsConfig.compaction.headroomTokens }),
            problems: [],
          }),
          ...(prtsConfig.compaction.keepRecentTokens === undefined
            ? {}
            : { keepRecentTokens: () => prtsConfig.compaction.keepRecentTokens! }),
        }),
    onBeforeCompact: ({ sessionId }) => {
      compactionCallbacks.onBeforeCompact?.(sessionId)
    },
    onCompacted: ({ sessionId, compactionId, summary, throughSeq, model }) => {
      clearObservedUsageForSession(sessionId)
      const ms = managedSessions.get(sessionId)
      ms?.agent.session.append({
        type: 'compaction/summary',
        data: { compactionId, summary, through: throughSeq, model },
      })
    },
    onRejected: ({ sessionId, reason }) => {
      console.error(`[voidia] Native 压缩已拒写（保留原文）会话 ${sessionId}: ${reason}`)
    },
    onUsage: (info) => {
      compactionCallbacks.onCompactionUsage?.(info)
    },
  })

  // ---------------------------------------------------------------- Sessions (one actor and one scoped registry per live id)
  type OpenOptions = {
    sessionId: string
    meta?: {
      cwd?: string
      origin?: string
      parentSession?: string
      delegationDepth?: number
      blindFanout?: boolean
      context?: 'primary' | 'researcher' | 'coder' | 'analyst' | 'verifier' | 'background' | 'clock'
    }
    agentOptions?: { provider?: string; model?: string; reasoningEffort?: string }
    setup?: (scope: { get(name: string): unknown }) => void
  }
  interface ManagedSession {
    agent: ReturnType<typeof createActorSession>['agent']
    actor: ReturnType<typeof createActorSession>['actor']
    journal: SessionJournal
    worker: boolean
    allow?: ReadonlySet<string>
    dispose(): Promise<void>
  }
  const managedSessions = new Map<string, ManagedSession>()
  const sessionLifecycleListeners = new Set<(ev: NativeSessionLifecycleEvent) => void>()
  const compactionPressureListeners = new Set<(info: {
    sessionId: string
    usedTokens: number
    contextWindow?: number
    compacted: boolean
    reason: string
  }) => void>()
  function emitSessionLifecycle(ev: NativeSessionLifecycleEvent): void {
    for (const fn of [...sessionLifecycleListeners]) {
      try { fn(ev) } catch { /* observer error never breaks session lifecycle */ }
    }
  }
  const primaryOnly = new Set(['voidia_fanout', 'voidia_subtask', 'voidia_explore_start', 'voidia_computer_use', 'zemax_design'])
  function permits(sid: string, name: string) {
    const live = managedSessions.get(sid)
    if (live?.worker && primaryOnly.has(name)) return false
    return live?.allow === undefined || live.allow.has(name)
  }

  function openSession(opts: OpenOptions, resume: boolean) {
    const sid = opts.sessionId
    if (!sid?.trim()) throw Error('missing session id')
    const existing = managedSessions.get(sid)
    if (existing) {
      if (opts.setup || opts.meta?.origin === 'subagent' || existing.worker) throw Error('session already active')
      return { agent: existing.agent, dispose: existing.dispose }
    }
    mkdirSync(nativeSessionsDir, { recursive: true })
    const file = join(nativeSessionsDir, sanitizeFileSlug(sid) + '.sqlite')
    const create = !existsSync(file)
    const blind = opts.meta?.blindFanout === true
    if (blind && (!create || opts.meta?.context !== 'verifier' || opts.meta.origin !== 'subagent')) {
      throw Error('blind fanout requires a fresh verifier session')
    }
    if (resume && create) throw Error('unknown native session')
    const journal = new SessionJournal(file, create)
    try {
      const saved = journal.events().findLast(e => e.kind === 'sessionScope')
      if (saved && saved.sessionId !== sid) throw Error('session identity mismatch')
      const cwd = opts.meta?.cwd ?? saved?.cwd ?? workspace
      const parent = opts.meta?.parentSession ?? saved?.parent
      const worker = saved?.worker === true || opts.meta?.origin === 'subagent' || isWorker(sid)
      if (saved && (saved.worker !== worker || saved.cwd !== cwd || saved.parent !== parent)) throw Error('session scope mismatch')
      if (worker && ((opts.meta?.delegationDepth ?? 1) !== 1 || (parent && (isWorker(parent) || managedSessions.get(parent)?.worker)))) {
        throw Error('invalid delegation depth')
      }
      // Phase 1：恢复会话策略（policyMode 末条事件），子会话按父会话上限收窄继承。
      if (sessionPolicyStore !== undefined) {
        const restored = restoredPolicyFromEvents(journal.events())
        sessionPolicyStore.setMode(sid, restored)
        if (opts.meta?.context !== undefined) sessionPolicyStore.setContext(sid, opts.meta.context)
        else if (sid.startsWith('voidia-clock-')) sessionPolicyStore.setContext(sid, 'clock')
        if (worker && parent !== undefined && parent !== '') {
          sessionPolicyStore.inheritFromParent(sid, parent)
        }
      }
      const parentSnapshot = worker && parent !== undefined && parent !== ''
        ? sessionPolicyStore?.snapshot(parent)
        : undefined
      const inheritedReadonly = parentSnapshot !== undefined
        && (parentSnapshot.scope === 'readonly' || (parentSnapshot.readonlyLayers?.length ?? 0) > 0)
      let allow = saved?.allow ? new Set(saved.allow) : undefined
      let scoped = false
      const restrict = (filter: { allow: readonly string[] }) => {
        if (!Array.isArray(filter.allow)) throw Error('invalid tool policy')
        const narrowed = new Set(filter.allow.filter(name => registeredTools.has(name) && (!allow || allow.has(name))))
        allow = narrowed
        scoped = true
      }
      const localTools = { restrict, definitions: () => toolsService.definitions().filter(d => !allow || allow.has(d.name)) }
      opts.setup?.({ get: (name) => name === 'tools' ? localTools : undefined })
      if (blind) restrict({ allow: [] })
      if (worker && opts.setup && !scoped) throw Error('missing session tool policy')
      if (worker && !allow) {
        restrict({ allow: inheritedReadonly ? READONLY_SUBTASK_ALLOWED_TOOLS : DEFAULT_SUBTASK_ALLOWED_TOOLS })
      } else if (worker && allow !== undefined && inheritedReadonly) {
        // 父会话只读叠压：派生 worker 工具面同步裁剪为只读（禁写/命令/补丁）。
        const roSet = new Set<string>(READONLY_SUBTASK_ALLOWED_TOOLS)
        restrict({ allow: [...allow].filter((name) => roSet.has(name)) })
      }
      const allowedNames = allow ? [...allow].sort() : undefined
      if (!saved || canonicalJson(saved.allow) !== canonicalJson(allowedNames)) {
        journal.commit(journal.head(), [{ kind: 'sessionScope', turnId: '', sessionId: sid, cwd,
          parent, worker, allow: allowedNames }])
      }
      let activeProvider = opts.agentOptions?.provider ?? 'deepseek-official'
      let activeModel = opts.agentOptions?.model ?? readVoidiaEnv(process.env, 'VOIDIA_LLM_MODEL') ?? 'deepseek-flash'
      let activeReasoningEffort: string | undefined = opts.agentOptions?.reasoningEffort
      const modelControl = {
        current: () => ({
          provider: activeProvider,
          model: activeModel,
          ...(activeReasoningEffort === undefined ? {} : { reasoningEffort: activeReasoningEffort }),
        }),
        select: (sel: { provider: string; model: string; reasoningEffort?: string }): void => {
          if (typeof sel?.provider === 'string' && sel.provider.trim() !== '') activeProvider = sel.provider.trim()
          if (typeof sel?.model === 'string' && sel.model.trim() !== '') activeModel = sel.model.trim()
          if (typeof sel?.reasoningEffort === 'string' && sel.reasoningEffort.trim() !== '') {
            activeReasoningEffort = sel.reasoningEffort.trim()
          }
        },
      }
      const applyPolicyMode = (policy: PolicyModePayload): void => {
        if (managedSessions.get(sid)?.journal !== journal) return
        // 切档前先终止该会话在途 pwsh 子进程（stop() 同步发起进程树终止）。
        try { void toolRegistry.stopSessionShell(sid) } catch { /* ignore */ }
        const persist = policy.persist && policy.scope !== 'full-host'
        journal.commit(journal.head(), [{
          kind: 'policyMode',
          turnId: '',
          scope: policy.scope,
          ...(policy.approval === undefined ? {} : { approval: policy.approval }),
          persist,
        }])
        sandboxModes.set(sid, sandboxModeForPolicyScope(policy.scope))
        sessionPolicyStore?.setMode(sid, {
          scope: policy.scope,
          ...(policy.approval === undefined ? {} : { approval: policy.approval }),
        })
      }
      const session = {
        id: sid, cwd, activeBranch: 'main', header: { cwd },
        requestHeader() {
          return { config: { provider: activeProvider, model: activeModel } }
        },
        append(evOrType: unknown, data?: unknown) {
          const ev = typeof evOrType === 'string'
            ? { type: evOrType, data }
            : evOrType
          const rec = ev as { type?: unknown; data?: unknown } | undefined
          const policy = policyModeFromAppendEvent(rec?.type, rec?.data)
          if (policy !== undefined) applyPolicyMode(policy)
          emitHook('session/event', session, ev)
        },
      }
      journal.onRedaction(() => {
        clearObservedUsageForSession(sid)
        lastCompiledTokensBySession.delete(sid)
      })
      const live = createActorSession({
        session, journal, model: activeModel, provider: activeProvider, binding: () => taskBinding(sid),
        workspace,
        taskProgress: () => taskProgress(sid),
        ...(prtsConfig?.engine.maxAttempts === undefined ? {} : { attemptLimit: prtsConfig.engine.maxAttempts }),
        route: () => ({ provider: activeProvider, model: activeModel }),
        modelControl,
        getCompilerPipeline: () => compilerPipeline,
        onObservedUsage: (inputTokens, journalHead, branch = 'main') => {
          observedUsageBySession.set(usageKey(sid, branch), { inputTokens, journalHead })
        },
        onBranchActive: (branch) => {
          activeBranchBySession.set(sid, branch)
          const effectiveCwd = workingDirectoryService.get(session)
          session.cwd = effectiveCwd
        },
        text: extractText, emit: emitEvent, notify: ev => emitHook('session/event', session, ev),
        stream: llmService.stream,
        async prepare(agent, turn, step, branch, entries, user, signal, guidance) {
          // 独立复算不装配记忆、技能、工作区、黑板或父会话历史。请求仅含宿主筛选的题面。
          if (blind) {
            signal.throwIfAborted()
            const system = '仅按给定的数值材料完成独立复算，返回单个 JSON 对象。'
            const messages = [{ role: 'user', content: extractText(user.content) }]
            return { system, messages, schemas: [], estimatedTokens: tokenMeterService.estimate([system, messages]) }
          }
          const route = () => ({ provider: activeProvider, model: activeModel })
          const system = await systemPromptService.render({ session, agent })
          signal.throwIfAborted()
          const tools = await toolsService.resolve({ agent, modelSelection: route(), signal })
          try {
            signal.throwIfAborted()
            const rawSchemas = toolsService.schemas?.(agent, tools) ?? []
            const overheadTokens = tokenMeterService.estimate([system, rawSchemas])
            const obs = observedUsageBySession.get(usageKey(sid, branch))
            const observedTokens = obs !== undefined
              ? obs.inputTokens + (journal.head() > obs.journalHead
                  ? tokenMeterService.estimate(journal.readAfter(obs.journalHead, journal.head()))
                  : 0)
              : undefined
            const toTier1Snapshot = (ev: NonNullable<ReturnType<typeof journal.tier1Snapshot>>) => ({
              version: ev.version,
              text: ev.text,
              entries: ev.entries,
              ...(ev.includedIds === undefined ? {} : { includedIds: ev.includedIds }),
              ...(ev.localOnlyIds === undefined ? {} : { localOnlyIds: ev.localOnlyIds }),
            })
            const savedTier1 = journal.tier1Snapshot(branch)
            const forkEv = branch !== 'main' ? journal.forkEvent(branch) : undefined
            // Restore persisted Tier 1 snapshot / local-only lock BEFORE compaction can call an LLM or extractor.
            if (branch !== 'main') {
              if (forkEv !== undefined && compilerPipeline.tier1VersionFor(sid, forkEv.source) === undefined) {
                const savedSourceTier1 = journal.tier1Snapshot(forkEv.source)
                if (savedSourceTier1 !== undefined) {
                  compilerPipeline.seedTier1(
                    sid,
                    toTier1Snapshot(savedSourceTier1),
                    forkEv.source,
                    savedSourceTier1.anchorSeq,
                  )
                }
              }
              if (savedTier1?.localOnlyIds !== undefined && savedTier1.localOnlyIds.length > 0) {
                localOnlyAccess?.markSessionLocalOnly(sid, `tier1:${savedTier1.localOnlyIds.join(',')}`)
              }
            } else if (savedTier1 !== undefined && compilerPipeline.tier1VersionFor(sid, branch) === undefined) {
              compilerPipeline.seedTier1(sid, toTier1Snapshot(savedTier1), branch, savedTier1.anchorSeq)
            }
            const activePreset = compactionCallbacks.resolvePersona?.(sid) ?? 'prts'
            const compacted = await nativeCompactor.prepareEntries({
              sessionId: sid,
              branch,
              preset: activePreset,
              provider: route().provider,
              model: route().model,
              journal,
              entries,
              overheadTokens,
              ...(observedTokens === undefined ? {} : { observedInputTokens: observedTokens }),
              signal,
            })
            signal.throwIfAborted()
            const effectiveEntries = compacted.entries
            if (compacted.decision.action === 'compact') {
              const pressureInfo = {
                sessionId: sid,
                usedTokens: compacted.usedTokens,
                ...(compacted.contextWindow === undefined ? {} : { contextWindow: compacted.contextWindow }),
                compacted: compacted.compacted,
                reason: compacted.compacted ? 'compaction-executed' : (compacted.rejectedReason ?? 'compaction-threshold-exceeded'),
              }
              try { compactionCallbacks.onCompactionPressure?.(pressureInfo) } catch { /* ignore */ }
              for (const fn of [...compactionPressureListeners]) {
                try { fn(pressureInfo) } catch { /* ignore */ }
              }
              if (signal.aborted) {
                return { system: '', messages: [], schemas: [], estimatedTokens: 0, dropped: [] }
              }
            }

            // 仅当外部测试显式注册了额外 `agent/pre-step` 钩子时才透传；生产 Native 默认 0 层 waterfall。
            let externalExtra: unknown[] | undefined
            if ((hooks.hookCount('agent/pre-step')) > 0) {
              const history = effectiveEntries.map(e => requestMessage(e.message))
              const decision = await runMiddleware<{ kind?: string; messages?: unknown[] }>(
                'agent/pre-step', { agent, session, messages: [user], history, turn, step },
                () => ({ kind: 'enter', messages: [user] }))
              if (decision?.kind === 'reject') throw Error('pre-step rejected')
              externalExtra = (decision?.messages ?? []).filter(m => m !== user)
            }

            signal.throwIfAborted()
            if (branch !== 'main' && forkEv !== undefined && forkEv.kind === 'fork') {
              const ancestorBatchIds = new Set<string>()
              for (const e of effectiveEntries) {
                if (e.batchId !== undefined && e.seq <= forkEv.parent) ancestorBatchIds.add(e.batchId)
              }
              compilerPipeline.seedBranch(sid, branch, forkEv.source, forkEv.parent, ancestorBatchIds, {
                skipTier1: savedTier1 !== undefined,
              })
            }
            if (savedTier1 !== undefined && compilerPipeline.tier1VersionFor(sid, branch) === undefined) {
              compilerPipeline.seedTier1(sid, toTier1Snapshot(savedTier1), branch, savedTier1.anchorSeq)
            }
            const compiled = await compilerPipeline.compileStep({
              session,
              branch,
              agent,
              turn,
              step,
              user,
              entries: effectiveEntries,
              system,
              freshToolNames: tools.names,
              isToolPermitted: (name) => registeredTools.has(name) && permits(sid, name),
              resolveSchemas: (effectiveNames) => toolsService.schemas?.(agent, {
                names: effectiveNames,
                dispose() {},
              }) ?? [],
              ...(externalExtra === undefined ? {} : { externalExtra }),
              signal,
            })
            const frozenTier1 = compilerPipeline.tier1SnapshotFor(sid, branch)
            if (
              savedTier1 === undefined
              && frozenTier1 !== undefined
              && frozenTier1.snapshot !== null
              && frozenTier1.snapshot.text.trim() !== ''
              && journal.kindAt(journal.head()) !== 'erased'
            ) {
              const snap = frozenTier1.snapshot
              journal.commit(journal.head(), [{
                kind: 'tier1Snapshot',
                turnId: '',
                branch,
                version: snap.version,
                text: snap.text,
                entries: snap.entries.map((item) => ({
                  id: item.id,
                  ...(item.version === undefined ? {} : { version: item.version }),
                  tokens: item.tokens,
                })),
                ...(frozenTier1.anchorSeq === undefined ? {} : { anchorSeq: frozenTier1.anchorSeq }),
                ...(snap.includedIds === undefined ? {} : { includedIds: snap.includedIds }),
                ...(snap.localOnlyIds === undefined ? {} : { localOnlyIds: snap.localOnlyIds }),
              }])
            }
            signal.throwIfAborted()
            const schemas = guidance.finalOnly ? [] : compiled.schemas
            const messages = guidance.note ? [...compiled.messages, {
              id: 'native-progress-' + step, role: 'user' as const, source: { kind: 'runtime-context' }, content: guidance.note,
            }] : compiled.messages
            const estimatedTokens = tokenMeterService.estimate([compiled.system, schemas, ...messages])
            lastCompiledTokensBySession.set(sid, estimatedTokens)
            return {
              system: compiled.system,
              messages: messages.map(requestMessage),
              estimatedTokens,
              schemas,
              dropped: compiled.dropped,
            }
          } finally { tools.dispose() }
        },
        parallelRead(call: Call) {
          return toolRegistry.isParallelRead(sid, call)
        },
        execute(agent, call, signal, progress, readGroup) {
          return toolsService.executeTool(session, agent, {
            callId: call.callId, name: call.name, arguments: call.args as Record<string, unknown>,
          }, signal, readGroup, progress)
        },
      })
      sessionCwds.set(sid, cwd)
      const effectivePolicySnapshot = sessionPolicyStore?.snapshot(sid)
      sandboxModes.set(
        sid,
        effectivePolicySnapshot !== undefined
          ? sandboxModeForPolicyScope(effectivePolicySnapshot.scope)
          : restoredSandboxModeFromEvents(journal.events()),
      )
      const unregister = registerLiveJournal(dataRoot, sid, journal)
      let closing: Promise<void> | undefined
      async function release() {
        try { await live.close() } finally {
          emitHook('session/disposed', session)
          unregister()
          managedSessions.delete(sid)
          activeBranchBySession.delete(sid)
          nativeCompactor.clearSession(sid)
          clearObservedUsageForSession(sid)
          lastCompiledTokensBySession.delete(sid)
          sessionCwds.delete(sid)
          sandboxModes.delete(sid)
          sessionPolicyStore?.clearSession(sid)
          await toolRegistry.clearSession(sid).catch(() => {})
          emitSessionLifecycle({ kind: 'closed', sessionId: sid, actor: live.actor, journal, worker })
          journal.close()
        }
      }
      const dispose = () => closing ??= release()
      managedSessions.set(sid, {
        agent: live.agent,
        actor: live.actor,
        journal,
        worker,
        allow,
        dispose,
      })
      emitSessionLifecycle({ kind: 'opened', sessionId: sid, actor: live.actor, journal, worker })
      return { agent: live.agent, dispose }
    } catch (error) {
      journal.close()
      throw error
    }
  }
  const agentsService = {
    async create(opts: OpenOptions) { return openSession(opts, false) },
    async resume(opts: Omit<OpenOptions, 'sessionId'> & { resumeSessionId: string }) {
      return openSession({ ...opts, sessionId: opts.resumeSessionId }, true)
    },
    get(id: string) { return managedSessions.get(id)?.agent },
    list() { return [...managedSessions.values()].map(m => m.agent) },
  }

  const credentialsService = {
    modelProviders: createModelProviders(dataRoot, routeProviders),
    resolve(ref: string): { value: string } | undefined {
      if (ref === 'DEEPSEEK_API_KEY' && credentials?.DEEPSEEK_API_KEY) {
        return { value: credentials.DEEPSEEK_API_KEY }
      }
      return undefined
    },
  }

  // ---------------------------------------------------------------- Service Locator & Context Facade
  const services = new Map<string, unknown>([
    ['tools', toolsService],
    ['agents', agentsService],
    ['llm', llmService],
    ['systemPrompt', systemPromptService],
    ['tokenMeter', tokenMeterService],
    ['sandboxPolicy', sandboxPolicyService],
    ['workingDirectory', workingDirectoryService],
    ['jobs', jobsService],
    ['web', webService],
    ['credentials', credentialsService],
    ['attachments', attachmentsService],
    ['loader', { native: true }],
  ])

  const eventsApi = { on: onEvent, emit: emitEvent }
  const ctx: Record<string, unknown> = {
    get: (name: string) => services.get(name),
    on: onHook,
    events: eventsApi,
    tools: toolsService,
    agents: agentsService,
    llm: llmService,
    systemPrompt: systemPromptService,
    tokenMeter: tokenMeterService,
    sandboxPolicy: sandboxPolicyService,
    workingDirectory: workingDirectoryService,
    jobs: jobsService,
    web: webService,
    credentials: credentialsService,
    registerNativeRouteProvider: (spec: RouteProviderSpec) => {
      routeProviders.set(spec.provider, spec)
    },
    nativeEngine: true,
    hookCount: (name: string) => hooks.hookCount(name),
    sessionActor: (sessionId: string) => managedSessions.get(sessionId)?.actor,
    sessionJournal: (sessionId: string) => managedSessions.get(sessionId)?.journal,
    listNativeSessions: () => [...managedSessions.entries()].map(([sessionId, m]) => ({
      sessionId,
      actor: m.actor,
      journal: m.journal,
      worker: m.worker,
    })),
    onNativeSessionLifecycle: (fn: (ev: NativeSessionLifecycleEvent) => void) => {
      sessionLifecycleListeners.add(fn)
      return () => { sessionLifecycleListeners.delete(fn) }
    },
    onCompactionPressure: (fn: (info: {
      sessionId: string
      usedTokens: number
      contextWindow?: number
      compacted: boolean
      reason: string
    }) => void) => {
      compactionPressureListeners.add(fn)
      return () => { compactionPressureListeners.delete(fn) }
    },
  }

  const host: RuntimeHostSeam = {
    rawCtx: ctx,
    hooks: {
      on: onHook as RuntimeHostSeam['hooks']['on'],
      get: (name: string) => services.get(name),
    },
    events: eventsApi,
    services: {
      get: (name: string) => services.get(name),
    },
    tools: toolsService,
  }

  async function attachMcp(opts: {
    packageServers?: import('../boot/mcp-wiring.ts').PackageServer[]
    ctx: unknown
    dataRoot: string
    workspace: string
    authority: Authority
    onWarning?: (msg: string) => void
  }): Promise<McpRuntimeHandle> {
    return await attachNativeMcpServers({
      packageServers: opts.packageServers,
      tools: toolsService,
      events: eventsApi,
      attachments: attachmentsService,
      jobs: jobsService,
      dataRoot: opts.dataRoot,
      workspace: opts.workspace,
      authority: opts.authority,
      onWarning: opts.onWarning,
    })
  }

  async function dispose(): Promise<void> {
    for (const ms of [...managedSessions.values()]) await ms.dispose()
    credentialsService.modelProviders.dispose()
    await toolRegistry.dispose()
    sessionLifecycleListeners.clear()
    compactionPressureListeners.clear()
    hooks.clear()
  }

  return {
    ctx,
    host,
    setSessionContext(binding, worker) { taskBinding = binding; isWorker = worker },
    setTaskProgress(fn) { taskProgress = fn },
    setProtectedRoots(fn) { protectedRootsFn = fn },
    setPrivacyGate(fn) { isLocalOnlySessionFn = fn },
    setLocalOnlyAccess(fn) { localOnlyAccess = fn },
    setCompilerPipeline(pipeline) { compilerPipeline = pipeline },
    setCompactionCallbacks(cbs) { compactionCallbacks = cbs },
    setBranchPolicyResolver(fn) { branchPolicyResolver = fn },
    setDraftReadonlyProvider(fn) { draftReadonlyProvider = fn },
    setSandbox(provider) {
      services.set('sandbox', provider)
      ctx.sandbox = provider
    },
    attachMcp,
    dispose,
  }
}
