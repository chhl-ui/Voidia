/**
 * Native tools registry, K2a synchronous guard dispatcher, and 5-stage `executeTool`
 * pipeline extracted from `native-host.ts`.
 */
import { resolveWorkspacePath } from '../../authority/index.ts'
import { canonicalJson } from '../../chain/index.ts'
import { formatUnknownError } from '../../core/error-text.ts'
import type { Call } from '../../engine/contracts.ts'
import type { RuntimeToolRegistry } from '../boot/host-seam.ts'
import { inspectEvidence } from '../tools/task-tools-shared.ts'
import { extractText } from './llm-transport.ts'
import type { createNativeAttachmentsService } from './native-attachments.ts'
import type { createNativeHookBus } from './native-hook-bus.ts'
import type { BranchRuntimePolicy } from './native-host-types.ts'
import type { SandboxMode } from './native-host-services.ts'
import {
  createBuiltinNativeTools,
  type HostBridgeStatus,
  type NativeJobsRegistry,
  type NativeToolDefinition,
  type NativeWebService,
} from './native-tools.ts'
import type { TurnProgress } from './turn-progress.ts'

export interface ResolvedToolSet {
  readonly names: ReadonlySet<string>
  dispose(): void
}

export type NativeToolsService = RuntimeToolRegistry & {
  get(name: string): NativeToolDefinition | undefined
  hostBridges(): HostBridgeStatus[]
  checkGuards(execution: unknown): string | undefined
  definitions(): Array<{ name: string; description: string; parameters?: Record<string, unknown> }>
  resolve(ctx: unknown): Promise<ResolvedToolSet>
  executeTool(
    session: { id: string; cwd: string; header: { cwd: string } },
    agent: unknown,
    call: { callId: string; name: string; arguments: Record<string, unknown> },
    signal?: AbortSignal,
    readGroup?: object,
    progress?: TurnProgress,
  ): Promise<{ content: string; isError: boolean }>
}

export interface NativeToolRegistryDeps {
  dataRoot: string
  workspace: string
  protectedRoots: () => readonly string[]
  sandboxBackend: 'local' | 'appcontainer'
  resolveBranchPolicyFor: (sessionId: string) => BranchRuntimePolicy | null
  sandboxModes: ReadonlyMap<string, SandboxMode>
  jobsService: NativeJobsRegistry
  webService: NativeWebService
  workingDirectoryService: {
    get(session: unknown): string
    set(session: unknown, cwd: string): void
  }
  attachmentsService: ReturnType<typeof createNativeAttachmentsService>
  isLocalOnlyPath: (p: string) => boolean
  markSessionLocalOnly: (sid: string, source: string) => void
  pwshToolchainPaths: readonly string[]
  /** voidia.config.json tools.hostBridges（重启生效）。 */
  hostBridgeConfig?: {
    zemaxReadonly?: { enabled?: boolean; legacyConfigFallback?: boolean }
    zemaxDesign?: { enabled?: boolean; legacyConfigFallback?: boolean; allowRun?: boolean }
  }
  hooks: ReturnType<typeof createNativeHookBus>
  permits: (sid: string, name: string) => boolean
}

export function createNativeToolRegistry(deps: NativeToolRegistryDeps) {
  const {
    dataRoot,
    workspace,
    protectedRoots,
    sandboxBackend,
    resolveBranchPolicyFor,
    sandboxModes,
    jobsService,
    webService,
    workingDirectoryService,
    attachmentsService,
    isLocalOnlyPath,
    markSessionLocalOnly,
    pwshToolchainPaths,
    hostBridgeConfig,
    hooks,
    permits,
  } = deps
  const { emitEvent, runMiddleware, runMiddlewareArgs } = hooks

  const guards: Array<(execution: unknown) => string | undefined> = []
  const registeredTools = new Map<string, NativeToolDefinition>()
  const toolActivators = new Map<string, (context: unknown) => boolean | Promise<boolean>>()

  const builtins = createBuiltinNativeTools({
    dataRoot,
    workspace,
    protectedRoots,
    sandboxBackend,
    resolveSandboxMode: (sid) => {
      const policy = resolveBranchPolicyFor(sid)
      if (policy?.forkMode === 'readonly-think') return 'read-only'
      return sandboxModes.get(sid) ?? 'workspace-write'
    },
    jobs: jobsService,
    web: webService,
    workingDirectory: workingDirectoryService,
    attachments: {
      saveImage: (input) => attachmentsService.saveImage(input),
    },
    isLocalOnlyPath,
    markSessionLocalOnly,
    pwshToolchainPaths: [...pwshToolchainPaths],
    ...(hostBridgeConfig === undefined ? {} : { hostBridgeConfig }),
  })
  for (const def of builtins.tools) registeredTools.set(def.name, def)
  // A replacement registered under a builtin name never inherits its scheduling policy.
  const reads = new Set(builtins.tools.filter((d) => ['read', 'grep', 'glob'].includes(d.name)))
  const groups = new WeakMap<object, Map<string, Promise<string>>>()

  const toolsService: NativeToolsService = {
    get(name) {
      return registeredTools.get(name)
    },
    hostBridges() {
      return builtins.hostBridges.map((b) => ({ ...b }))
    },
    checkGuards(execution) {
      for (const g of guards) {
        const reason = g(execution)
        if (typeof reason === 'string' && reason.length > 0) return reason
      }
      return undefined
    },
    guard(fn) {
      guards.push(fn)
      return () => {
        const idx = guards.indexOf(fn)
        if (idx >= 0) guards.splice(idx, 1)
      }
    },
    register(definition, regOptions) {
      const def = definition as {
        name?: string
        description?: string
        parameters?: Record<string, unknown>
        inputSchema?: Record<string, unknown>
        execute?: (args: unknown, ctx: unknown) => unknown
        handler?: (args: unknown, ctx: unknown) => unknown
        output?: { render?: (args: unknown, value: unknown) => unknown }
      }
      if (!def?.name || typeof def.name !== 'string') {
        throw new Error('tool definition missing name')
      }
      const execFn = def.execute ?? def.handler
      const renderOutput = def.output?.render
      const wrapped: NativeToolDefinition = {
        name: def.name,
        description: def.description ?? '',
        parameters: def.parameters ?? def.inputSchema,
        async execute(args, ctx) {
          if (typeof execFn !== 'function') return '(no-op)'
          const out = await execFn(args, {
            agent: ctx.agent,
            callId: ctx.callId,
            sessionId: ctx.sessionId,
            session: { id: ctx.sessionId, cwd: ctx.cwd },
            cwd: ctx.cwd,
            signal: ctx.signal,
          })
          const rendered = typeof renderOutput === 'function' ? renderOutput(args, out) : out
          if (typeof rendered === 'string') return rendered
          if (Array.isArray(rendered)) return extractText(rendered)
          if (rendered && typeof rendered === 'object' && 'content' in rendered) {
            return extractText((rendered as { content?: unknown }).content)
          }
          return rendered === undefined ? '' : JSON.stringify(rendered)
        },
      }
      const defName = def.name
      registeredTools.set(defName, wrapped)
      if (typeof regOptions?.when === 'function') toolActivators.set(defName, regOptions.when)
      else toolActivators.delete(defName)
      return () => {
        if (registeredTools.get(defName) === wrapped) {
          registeredTools.delete(defName)
          toolActivators.delete(defName)
        }
      }
    },
    async resolve(activationCtx) {
      const names = new Set<string>()
      const sid = (activationCtx as { agent?: { session?: { id?: string } } })?.agent?.session?.id
      for (const name of registeredTools.keys()) {
        if (sid && !permits(sid, name)) continue
        const when = toolActivators.get(name)
        if (when === undefined) {
          names.add(name)
          continue
        }
        try {
          if (await when(activationCtx)) names.add(name)
        } catch { /* fail-closed: omit on activator error */ }
      }
      return { names, dispose() { /* no-op */ } }
    },
    schemas(scope?: unknown, toolSet?: unknown) {
      const sid = (scope as { session?: { id?: string } } | undefined)?.session?.id
      const allowed = (toolSet as ResolvedToolSet | undefined)?.names
      const out: Array<{ name: string; description: string; parameters?: Record<string, unknown> }> = []
      for (const d of registeredTools.values()) {
        if ((allowed && !allowed.has(d.name)) || (sid && !permits(sid, d.name))) continue
        out.push({
          name: d.name,
          description: d.description,
          ...(d.parameters ? { parameters: d.parameters } : {}),
        })
      }
      return out
    },
    definitions() {
      return [...registeredTools.values()].map((d) => ({
        name: d.name,
        description: d.description,
        ...(d.parameters ? { parameters: d.parameters } : {}),
      }))
    },
    list() {
      return [...registeredTools.keys()]
    },
    async executeTool(session, agent, call, signal, readGroup, progress) {
      const def = registeredTools.get(call.name)
      const execution = {
        session,
        agent,
        toolName: call.name,
        name: call.name,
        callId: call.callId,
        args: call.arguments,
        arguments: call.arguments,
        input: call.arguments,
        signal,
      }
      if (!def || !permits(session.id, call.name) || (readGroup && !reads.has(def))) {
        const res = { content: `unknown tool: ${call.name}`, isError: true }
        emitEvent('tools/result', execution, res)
        return res
      }

      // 1) Pre-execute waterfall (approval / loop-break / background unauthorized).
      const preDecision = await runMiddleware<{ kind?: string; reason?: string; approved?: boolean } | undefined>(
        'tools/pre-execute',
        execution,
        () => ({ kind: 'allow' }),
      )
      if (preDecision?.kind === 'deny' || preDecision?.kind === 'cancel') {
        const res = { content: preDecision.reason ?? 'denied by pre-execute', isError: true }
        emitEvent('tools/result', execution, res)
        return res
      }
      if (preDecision?.kind === 'ask') {
        const answer = await runMiddleware<unknown>('approval/request', {
          agent,
          session,
          toolName: call.name,
          callId: call.callId,
          reason: preDecision.reason ?? 'owner approval required',
          signal,
        }, () => 'unavailable')
        const approved = answer === 'allowed-once'
          || (answer !== null && typeof answer === 'object' && (answer as { approved?: boolean }).approved === true)
        if (!approved) {
          const feedback = answer !== null && typeof answer === 'object'
            && typeof (answer as { feedback?: unknown }).feedback === 'string'
            ? (answer as { feedback: string }).feedback
            : ''
          const res = {
            content: `approval denied for ${call.name}${feedback !== '' ? `: ${feedback}` : ''}`,
            isError: true,
          }
          emitEvent('tools/result', execution, res)
          return res
        }
      }

      if (signal?.aborted) return { content: 'cancelled', isError: true }
      // 2) K2a synchronous guard (sole enforcement point — unbypassable).
      const guardDenial = toolsService.checkGuards(execution)
      if (guardDenial !== undefined) {
        const res = { content: guardDenial, isError: true }
        emitEvent('tools/result', execution, res)
        return res
      }

      // 3) Execute middleware chain (K1 ledger beginStep + tool feed) -> actual tool execution.
      let result: { content: string; isError: boolean }
      try {
        const raw = await runMiddleware<unknown>('tools/execute', execution, async () => {
          const liveCwd = workingDirectoryService.get(session) || session.cwd
          const written = new Set<string>()
          const execute = () => def.execute(call.arguments ?? {}, {
            onWritten: (path) => written.add(path),
            sessionId: session.id,
            cwd: liveCwd,
            agent,
            callId: call.callId,
            signal,
          })
          // Share only the raw, successful read, inside K2a and the execute hooks.
          // Every logical call has its own approval, guard, K1 step and post-processing.
          const sharedRead = async (group: object) => {
            let cache = groups.get(group)
            if (!cache) groups.set(group, cache = new Map())
            const key = canonicalJson([def.name, liveCwd, call.arguments])
            const hit = cache.get(key)
            if (hit) return hit
            const pending = Promise.resolve(execute()).then((out) => {
              // The three builtin readers return plain text and throw on error.
              if (typeof out !== 'string') throw Error('unexpected read result')
              return out
            })
            cache.set(key, pending)
            try { return await pending } catch (error) { cache.delete(key); throw error }
          }
          const out = readGroup ? await sharedRead(readGroup) : await execute()
          const updatedCwd = workingDirectoryService.get(session)
          if (updatedCwd && updatedCwd !== session.cwd) {
            session.cwd = updatedCwd
          }
          if (out && typeof out === 'object' && 'content' in out) {
            return { content: String(out.content), isError: Boolean(out.isError) }
          }
          let content = typeof out === 'string' ? out : JSON.stringify(out ?? '')
          if (progress) for (const path of written) {
            content += progress.written(path, (p) => {
              try {
                return inspectEvidence(resolveWorkspacePath(p, { workspace, protectedRoots: protectedRoots() }))
              } catch { return { warning: '\n[产物自检告警] 无法在工作区内安全复核该路径。', blocking: true } }
            })
          }
          return { content, isError: false }
        })
        if (raw && typeof raw === 'object' && 'content' in raw) {
          const r = raw as { content?: unknown; isError?: boolean }
          result = {
            content: typeof r.content === 'string' ? r.content : extractText(r.content),
            isError: Boolean(r.isError),
          }
        } else {
          result = { content: typeof raw === 'string' ? raw : JSON.stringify(raw ?? ''), isError: false }
        }
      } catch (error) {
        result = {
          content: formatUnknownError(error),
          isError: true,
        }
      }

      // 4) Post-execute 3-arg waterfall `(execution, result, next) => Promise<PostToolDecision>`.
      const postBlocks = [{ type: 'text', text: result.content }]
      const post = await runMiddlewareArgs<unknown>(
        'tools/post-execute',
        [execution, { isError: result.isError, content: postBlocks }],
        () => ({ kind: 'accept', content: postBlocks }),
      )
      if (post && typeof post === 'object') {
        const p = post as { kind?: string; content?: unknown; feedback?: unknown; isError?: boolean }
        if (p.kind === 'block') {
          result = {
            content: extractText(p.feedback ?? p.content) || 'blocked by post-execute',
            isError: true,
          }
        } else if ('content' in p && p.content !== undefined) {
          result = {
            content: typeof p.content === 'string' ? p.content : extractText(p.content),
            isError: p.isError !== undefined ? Boolean(p.isError) : result.isError,
          }
        }
      }

      // 5) Result observation (K1 endStep, taint, loop counters, UI feed).
      emitEvent('tools/result', execution, result)
      return result
    },
  }

  return {
    toolsService,
    registeredTools,
    isParallelRead(sid: string, call: Call): boolean {
      const def = registeredTools.get(call.name)
      return !!def && reads.has(def) && permits(sid, call.name)
    },
    clearSession: (sid: string) => builtins.clearSession(sid),
    stopSessionShell: (sid: string) => builtins.stopShell(sid),
    dispose: () => builtins.dispose(),
  }
}
