/**
 * K2a 守卫、沙箱 read-only 档位拦截与 E3 审批桥接线（从 `start.ts` 拆出）。
 *
 * 不变量：
 * 1. `Authority.guard` 挂载在 DSH `tools.guard`（唯一同步单调拒绝强制点）；
 * 2. `/sandbox view`（`read-only`）档位下，`fs.write:` / `fs.delete:` 在守卫处直接拒，
 *    且 `tools/pre-execute` 跳过审批（避免问了之后守卫照样拒）；
 * 3. `tools/pre-execute` 只对 `decide().kind === 'ask'` 发起审批，并把 capabilities 暂存
 *    进 `ApprovalBridge`，供所有者应答时按 `callId` 取回写出 once 记录。
 */
import { formatUnknownError } from '../../core/error-text.ts'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { classify, isWithin, realpathBestEffort, type Authority } from '../../authority/index.ts'
import type { EgressFirewall } from './egress-firewall.ts'
import type { ComputerUse } from '../tools/computer-use.ts'

/**
 * pre-execute 阶段算出、等审批时暂存的一次性能力快照。
 *
 * 存在的理由：`approval.request` 的载荷只有 agent/toolName/callId/reason/signal
 * （dsh-tools/lib/index.js:3535-3560），不含 capabilities；而
 * `Authority.recordOwnerDecision` 必须拿到 capabilities 才能写出 guard 认的
 * once 记录（authority.ts:162-172）。两侧唯一的交集是 callId，所以只能用
 * 进程内桥把 capabilities 从 pre-execute 传到 answerer。
 */
export interface PendingApproval {
  sessionId: string
  callId: string
  tool: string
  capabilities: string[]
  /** 审批卡展示提示：最高风险级、是否可签授权、自动收窄范围。 */
  riskTier?: string
  grantable?: boolean
  narrowedScope?: string
}

/** E3 审批桥：answerer 按 callId 取走 pre-execute 暂存的 capabilities。取走即删。 */
export interface ApprovalBridge {
  take(callId: string): PendingApproval | undefined
  /**
   * 会话切换：丢弃属于该会话的待审批请求，返回丢弃条数。
   * 切走后这些请求若仍留在桥里，会被**新会话的输入流**应答（终端是同一个），
   * 等于把旧会话的越界动作记到错误的上下文里。其他会话的 pending 不受影响。
   */
  dropSession(sessionId: string): number
}

export interface AuthorityGuardTools {
  guard(guard: (execution: unknown) => string | undefined): () => void
}

export interface BackgroundUnauthorizedRequest {
  sessionId: string
  callId: string
  tool: string
  capabilities: readonly string[]
  reason: string
  decisionKind: 'ask' | 'deny'
}

export interface BranchRuntimePolicy {
  branchId: string
  forkMode: 'readonly-think' | 'workspace-write'
  worktreePath: string | null
  baseWorkspaceFingerprint: string | null
}

export interface AuthorityGuardOptions {
  computerUse?: Pick<ComputerUse, 'describe'>
  /**
   * 后台 Actor 会话在 pre-execute 遇到 `ask` / `deny` 时的非阻塞拦截回调（ADR-04 / P1-f）。
   * 返回 true 表示已接管处理（记 blocked + 推动作卡），pre-execute 跳过前景阻塞审批并放行至
   * `tools.guard` 执行同步拒绝；返回 false 按前台既有逻辑走。
   */
  onBackgroundUnauthorized?: (req: BackgroundUnauthorizedRequest) => boolean
  /** Egress 出境凭据防火墙（ADR-15 / E6 / P2-d）。 */
  egressFirewall?: EgressFirewall
  /** 无法从会话对象取到 cwd 时的兜底工作区根目录。 */
  defaultCwd?: string
  /**
   * 执行前单调循环断路检查（仅在返回非空拒绝理由时直接 `{ kind: 'deny' }` 拦截，绝不放行）。
   * 位于审批之前，防止已熔断的拒权工具继续触发无意义审批与重试死循环。
   */
  checkLoopBlock?: (sessionId: string, toolName: string, args: unknown) => string | undefined
  /** Stage 3 · Branch policy resolver for readonly-think / worktree isolation enforcement. */
  resolveBranchPolicy?: (sessionId: string, branchId: string) => BranchRuntimePolicy | null
  /** Stage 3 · Mid-turn shared workspace drift guard (returns denial reason if drifted). */
  checkSharedBranchDrift?: (sessionId: string, branchId: string) => string | null
}

export interface AuthorityWiring {
  approvalBridge: ApprovalBridge
  dispose(): void
}

/**
 * `/sandbox` 档位解析：`sandboxPolicy` 服务按会话对象取当前档；
 * 服务或会话缺失、resolve 抛错都当无档（不收紧）——档位收紧是加固不是
 * 强制点，fail-open 与下方「审批链路出错放行」的取向一致。
 * `ctx.sandboxPolicy` 直连服务字段（cordis 声明式注入），`ctx.get` 兜底。
 */
export function resolveSandboxMode(ctx: unknown, session: unknown): string | undefined {
  const c = ctx as {
    get?(name: string): unknown
    sandboxPolicy?: { resolve?(req: { session?: unknown }): { mode?: string } | undefined }
  }
  const svc = c.sandboxPolicy ?? (typeof c.get === 'function' ? c.get('sandboxPolicy') : undefined)
  try {
    return (svc as { resolve?(req: { session?: unknown }): { mode?: string } | undefined } | undefined)
      ?.resolve?.({ session })?.mode
  } catch {
    return undefined
  }
}

function isEgressScannedCapability(c: string): boolean {
  return c.startsWith('net:') || c.startsWith('tool:mcp__') || c.startsWith('system:computer-use:')
}

function isWriteOrDeleteCapability(c: string): boolean {
  return c.startsWith('fs.write:') || c.startsWith('fs.delete:')
}

const RELATIVE_FS_TOOLS: ReadonlySet<string> = new Set([
  'read', 'read_image', 'write', 'edit',
])

const SHELL_TOOLS: ReadonlySet<string> = new Set(['pwsh', 'bash', 'shell', 'exec'])

function shellCommandOf(args: unknown): string {
  if (args === null || typeof args !== 'object') return ''
  const a = args as Record<string, unknown>
  return typeof a.command === 'string' ? a.command : (typeof a.script === 'string' ? a.script : '')
}

function commandTouchesLocalOnly(
  command: string,
  sessionCwd: string | undefined,
  roots: readonly string[],
  isLocalOnlyPath?: (absPath: string) => boolean,
): boolean {
  if (command.trim() === '' || roots.length === 0) return false
  const norm = (s: string): string => s.replace(/\\/g, '/').toLowerCase()
  const cmd = norm(command)
  for (const root of roots) {
    const rootNorm = norm(root)
    if (cmd.includes(rootNorm)) return true
    if (sessionCwd !== undefined && sessionCwd !== '') {
      const rel = norm(relative(sessionCwd, root))
      if (rel !== '' && !rel.startsWith('..') && cmd.includes(rel)) return true
    }
  }
  // 逐 token 解析并交回 Authority（realpath 归一），覆盖短路径/相对路径/引号包裹。
  if (isLocalOnlyPath !== undefined) {
    const tokens = command.match(/"[^"]*"|'[^']*'|[^\s;|&]+/g) ?? []
    for (const raw of tokens) {
      const token = raw
        .replace(/^["']|["']$/g, '')
        .replace(/^[().{},]+|[),;]+$/g, '')
        .replace(/^-[A-Za-z]+:/, '')
      if (token === '' || token.startsWith('-')) continue
      const candidate = isAbsolute(token) ? token : (sessionCwd !== undefined ? resolve(sessionCwd, token) : undefined)
      if (candidate !== undefined && isLocalOnlyPath(candidate)) return true
    }
  }
  return false
}

/** 同步读取会话当前有效工作目录（不触发文件系统 I/O）。 */
function resolveSessionCwd(ctx: unknown, session: unknown, fallbackCwd?: string): string | undefined {
  const c = ctx as {
    get?(name: string): unknown
    workingDirectory?: { get?(s: unknown): unknown }
  }
  const wd = c.workingDirectory ?? (typeof c.get === 'function' ? c.get('workingDirectory') : undefined)
  try {
    const got = (wd as { get?(s: unknown): unknown } | undefined)?.get?.(session)
    if (typeof got === 'string' && got.trim() !== '' && isAbsolute(got)) return got
  } catch { /* 会话未登记 cwd 时回退到 session 字段 */ }
  const s = session as { cwd?: unknown; header?: { cwd?: unknown } } | undefined
  for (const cand of [s?.cwd, s?.header?.cwd, fallbackCwd]) {
    if (typeof cand === 'string' && cand.trim() !== '' && isAbsolute(cand)) return cand
  }
  return undefined
}

/** 对 fs 工具传入的相对 `file_path` 按会话 `cwd` 归一化；无 `cwd` 时原样交由 classify fail-closed。 */
function resolveRelativeFsArgs(toolName: string, args: unknown, sessionCwd: string | undefined): unknown {
  if (!RELATIVE_FS_TOOLS.has(toolName) || sessionCwd === undefined) return args
  if (args === null || typeof args !== 'object') return args
  const a = args as Record<string, unknown>
  const rawPath = typeof a.file_path === 'string' ? a.file_path : a.path
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    return args
  }
  const resolved = isAbsolute(rawPath) ? rawPath : resolve(sessionCwd, rawPath)
  return { ...a, file_path: resolved }
}

function guardedCapabilitiesFor(
  authority: Authority,
  sessionId: string,
  toolName: string,
  args: unknown,
  sessionCwd?: string,
  sandboxMode?: string,
): string[] {
  const executionScope = sandboxMode === 'danger-full-access'
    ? 'full-host' as const
    : sandboxMode === 'read-only' ? 'readonly' as const : 'workspace' as const
  const classifyOpts = {
    ...(sessionCwd === undefined ? {} : { cwd: sessionCwd }),
    isReadOnlyMcpTool: (name: string) => authority.isReadOnlyMcpTool(name),
    executionScope,
    sandboxActive: sandboxMode !== 'danger-full-access',
  }
  // 权限治理 Phase 1：取消前缀白名单过滤，全部已注册工具的能力统一进 Authority.guard。
  return classify(toolName, args, classifyOpts)
}

function guardVerifierDiscoveryTool(
  authority: Authority,
  sessionId: string,
  toolName: string,
  args: unknown,
): string | undefined {
  if (toolName !== 'glob' && toolName !== 'grep' && toolName !== 'working_directory') {
    return undefined
  }
  if (args === null || typeof args !== 'object') return undefined
  const a = args as Record<string, unknown>
  const rawTarget = toolName === 'working_directory' ? (a.cd ?? a.path) : a.path
  if (typeof rawTarget !== 'string' || rawTarget.trim() === '') return undefined
  const workDir = authority.verifierWorkDir(sessionId)
  if (workDir === undefined) {
    return 'fs.read denied: clean-room verifier workDir missing'
  }
  const resolved = isAbsolute(rawTarget) ? rawTarget : resolve(workDir, rawTarget)
  return authority.checkVerifierRead(sessionId, resolved)
}

function activeBranchOf(session: unknown): string {
  const b = (session as { activeBranch?: unknown } | undefined)?.activeBranch
  return typeof b === 'string' && b.trim() !== '' ? b.trim() : 'main'
}

function checkBranchWriteDenial(
  options: AuthorityGuardOptions,
  sessionId: string,
  session: unknown,
  toolName: string,
  capabilities: readonly string[],
): string | undefined {
  if (sessionId === '' || options.resolveBranchPolicy === undefined) return undefined
  const branchId = activeBranchOf(session)
  const policy = options.resolveBranchPolicy(sessionId, branchId)
  if (policy === null) return undefined

  const lower = toolName.toLowerCase()
  const isShell = SHELL_TOOLS.has(lower)
  const isPromote = lower === 'voidia_explore_promote'
  const isMutating = capabilities.some(isWriteOrDeleteCapability)
    || capabilities.some((c) => c.startsWith('system:computer-use:'))
    || isShell
    || isPromote

  if (!isMutating) return undefined

  if (policy.forkMode === 'readonly-think') {
    return `[readonly-think] 当前思考分支「${branchId}」处于只读推演模式，禁止写盘/写命令；请先在画布或对话栏升级为写分叉。`
  }

  if (policy.worktreePath !== null && policy.worktreePath.trim() !== '') {
    const wtReal = realpathBestEffort(policy.worktreePath)
    const wtGitReal = realpathBestEffort(join(wtReal, '.git'))
    for (const c of capabilities) {
      if (!isWriteOrDeleteCapability(c)) continue
      const colon = c.indexOf(':')
      const targetRaw = colon >= 0 ? c.slice(colon + 1) : ''
      if (targetRaw === '') continue
      const targetReal = realpathBestEffort(targetRaw)
      if (!isWithin(targetReal, wtReal) || isWithin(targetReal, wtGitReal)) {
        return `[worktree-isolation] 写分叉工作树隔离限制：目标路径超出分支工作树 ${policy.worktreePath}`
      }
    }
    return undefined
  }

  if (options.checkSharedBranchDrift !== undefined) {
    const driftReason = options.checkSharedBranchDrift(sessionId, branchId)
    if (typeof driftReason === 'string' && driftReason.trim() !== '') {
      return driftReason
    }
  }
  return undefined
}

export function attachAuthorityGuard(
  ctx: unknown,
  tools: AuthorityGuardTools,
  authority: Authority,
  options: AuthorityGuardOptions = {},
): AuthorityWiring {
  // Re-resolve the target and sandbox at the mandatory guard, even if approval middleware was skipped.
  function computerRequest(execution: unknown, sid: string, args: unknown): string {
    const session = (execution as { session?: { id?: string } }).session
    if (!options.computerUse || (session && session.id !== sid)) throw Error('CUA unavailable for this session')
    return options.computerUse.describe(sid, args, resolveSandboxMode(ctx, session ?? { id: sid }))
  }
  const detachGuard = tools.guard((execution) => {
    const exec = execution as {
      readonly callId: unknown
      readonly name: string
      readonly arguments: unknown
      readonly agent?: { session?: { id?: string } }
    }
    try {
      const sessionId = exec.agent?.session?.id ?? ''
      if (exec.name === 'voidia_computer_use') computerRequest(execution, sessionId, exec.arguments)
      if (sessionId !== '' && authority.isVerifierSession(sessionId)) {
        const discoveryDenial = guardVerifierDiscoveryTool(authority, sessionId, exec.name, exec.arguments)
        if (discoveryDenial !== undefined) return discoveryDenial
      }
      // K2a + K2b(net) + P2-d(taint 高权工具 + Egress 防火墙)
      const sessionCwd = resolveSessionCwd(ctx, exec.agent?.session, options.defaultCwd)
      const effectiveArgs = resolveRelativeFsArgs(
        exec.name,
        exec.arguments,
        sessionCwd,
      )
      const sandboxMode = resolveSandboxMode(ctx, exec.agent?.session)
      const capabilities = guardedCapabilitiesFor(authority, sessionId, exec.name, effectiveArgs, sessionCwd, sandboxMode)
      // M1-5：任意读操作或目录发现命中 localOnlyRoots 时，在返回任何内容前单调锁定会话为 local-only。
      if (sessionId !== '' && authority.localOnlyRootPaths().length > 0) {
        for (const c of capabilities) {
          if (c.startsWith('fs.read:')) {
            const p = c.slice('fs.read:'.length)
            if (authority.isLocalOnlyPath(p)) {
              authority.markSessionLocalOnly(sessionId, { source: `fs.read:${p}` })
            }
          }
        }
        if ((exec.name === 'glob' || exec.name === 'grep' || exec.name === 'voidia_doc_inspect')
          && exec.arguments !== null && typeof exec.arguments === 'object') {
          const a = exec.arguments as Record<string, unknown>
          const rawP = a.path ?? a.file_path
          if (typeof rawP === 'string' && rawP.trim() !== '') {
            const absP = isAbsolute(rawP) ? rawP : (sessionCwd ? resolve(sessionCwd, rawP) : rawP)
            if (authority.isLocalOnlyPath(absP)) {
              authority.markSessionLocalOnly(sessionId, { source: `${exec.name}:${absP}` })
            }
          } else if (sessionCwd && authority.isLocalOnlyPath(sessionCwd)) {
            authority.markSessionLocalOnly(sessionId, { source: `${exec.name}:${sessionCwd}` })
          }
        }
        // shell 命令体无法逐参数审计：若命令文本直接引用 localOnly 根（绝对或相对 cwd），
        // 或 cwd 本身就在涉密目录内，先单调锁定；随后 Authority 会拒绝 exec:shell，避免
        // “命令已读涉密数据、会话却仍未上锁”的竞态。
        if (SHELL_TOOLS.has(exec.name.toLowerCase())) {
          const cmd = shellCommandOf(exec.arguments)
          if (commandTouchesLocalOnly(cmd, sessionCwd, authority.localOnlyRootPaths(), (p) => authority.isLocalOnlyPath(p))
            || (sessionCwd !== undefined && authority.isLocalOnlyPath(sessionCwd))) {
            authority.markSessionLocalOnly(sessionId, { source: `${exec.name}:local-only` })
          }
        }
        if (exec.name === 'working_directory' && exec.arguments !== null && typeof exec.arguments === 'object') {
          const a = exec.arguments as Record<string, unknown>
          const rawP = a.cd ?? a.path
          if (typeof rawP === 'string' && rawP.trim() !== '') {
            const absP = isAbsolute(rawP) ? rawP : (sessionCwd ? resolve(sessionCwd, rawP) : rawP)
            if (authority.isLocalOnlyPath(absP)) {
              authority.markSessionLocalOnly(sessionId, { source: `working_directory:${absP}` })
            }
          }
        }
      }
      // shell 不在 K2a 能力过滤面内（由 OS 沙箱约束写删）；local-only 是 L0 例外：
      // 命中 local-only 根或已锁定的会话一律在同步守卫处硬拒，避免经 shell 外泄。
      if (SHELL_TOOLS.has(exec.name.toLowerCase()) && sessionId !== '' && authority.isSessionLocalOnly(sessionId)) {
        return `[local-only] session is locked to local-only privacy gate; shell execution is forbidden (${exec.name})`
      }
      // Stage 3 · Branch policy enforcement (readonly-think / worktree-isolation / shared mid-turn drift).
      const branchDenial = checkBranchWriteDenial(options, sessionId, exec.agent?.session, exec.name, capabilities)
      if (branchDenial !== undefined) return branchDenial
      if (capabilities.length === 0) return undefined
      if (capabilities.some(isEgressScannedCapability) && options.egressFirewall !== undefined) {
        const eg = options.egressFirewall.inspect({
          target: 'tool-egress',
          tool: exec.name,
          payload: exec.arguments,
          sessionId,
        })
        if (eg.action !== 'allow') return eg.reason
      }
      // /sandbox view（read-only）下 fs 写/删一律拒。
      if (capabilities.some(isWriteOrDeleteCapability)
        && sandboxMode === 'read-only') {
        return 'prts: 会话处于仅可查看（read-only）档，fs 写/删不可用（/sandbox edit 恢复）'
      }
      return authority.guard({
        sessionId,
        callId: String(exec.callId),
        tool: exec.name,
        capabilities,
        args: exec.arguments,
      })
    } catch (error) {
      // classify 对非法输入抛 INVALID_INPUT；DSH 对「抛异常的 guard」行为未核实，
      // 所以在这里转成拒绝理由，与 authority.ts:126 的 fail-closed 保持一致。
      return `voidia authority: ${formatUnknownError(error)}`
    }
  })

  const pendingApprovals = new Map<string, PendingApproval>()
  const approvalBridge: ApprovalBridge = {
    take(callId) {
      const p = pendingApprovals.get(callId)
      if (p !== undefined) pendingApprovals.delete(callId)
      return p
    },
    dropSession(sessionId) {
      let dropped = 0
      for (const [callId, p] of pendingApprovals) {
        if (p.sessionId === sessionId) {
          pendingApprovals.delete(callId)
          dropped += 1
        }
      }
      return dropped
    },
  }

  const offPreExecute = (ctx as {
    on(name: string, fn: (exec: unknown, next: () => unknown) => unknown): () => void
  }).on('tools/pre-execute', async (execution: unknown, next: () => unknown) => {
    try {
      const exec = execution as {
        readonly callId: unknown
        readonly name: string
        readonly arguments: unknown
        readonly agent?: { session?: { id?: string } }
      }
      const sessionId = exec.agent?.session?.id ?? ''
      if (sessionId !== '' && options.checkLoopBlock !== undefined) {
        const loopDenyReason = options.checkLoopBlock(sessionId, exec.name, exec.arguments)
        if (loopDenyReason !== undefined && loopDenyReason !== '') {
          return { kind: 'deny', reason: loopDenyReason }
        }
      }
      const sessionCwd = resolveSessionCwd(ctx, exec.agent?.session, options.defaultCwd)
      const effectiveArgs = resolveRelativeFsArgs(
        exec.name,
        exec.arguments,
        sessionCwd,
      )
      const sandboxMode = resolveSandboxMode(ctx, exec.agent?.session)
      const capabilities = guardedCapabilitiesFor(authority, sessionId, exec.name, effectiveArgs, sessionCwd, sandboxMode)
      // Stage 3 · Skip approval prompt if branch policy will synchronously deny at tools.guard.
      if (checkBranchWriteDenial(options, sessionId, exec.agent?.session, exec.name, capabilities) !== undefined) {
        return next()
      }
      if (capabilities.length === 0) return next()
      // Egress 命中凭据的调用守卫必阻断，不弹无意义审批
      if (capabilities.some(isEgressScannedCapability) && options.egressFirewall !== undefined) {
        const eg = options.egressFirewall.inspect({
          target: 'tool-egress',
          tool: exec.name,
          payload: exec.arguments,
          sessionId,
        })
        if (eg.action !== 'allow') return next()
      }
      // 只读档下的写/删不问人：问了守卫照样拒，白制造一次审批。
      if (capabilities.some(isWriteOrDeleteCapability)
        && sandboxMode === 'read-only') {
        return next()
      }
      const callId = String(exec.callId)
      const decision = authority.decide({ sessionId, callId, tool: exec.name, capabilities, args: exec.arguments })
      if (
        (decision.kind === 'ask' || decision.kind === 'deny')
        && options.onBackgroundUnauthorized?.({
          sessionId,
          callId,
          tool: exec.name,
          capabilities,
          reason: decision.reason,
          decisionKind: decision.kind,
        }) === true
      ) {
        return next()
      }
      if (decision.kind !== 'ask') return next()
      const reason = exec.name === 'voidia_computer_use'
        ? computerRequest(execution, sessionId, exec.arguments)
        : decision.reason
      const hints = authority.approvalHints({ sessionId, callId, tool: exec.name, capabilities, args: exec.arguments })
      pendingApprovals.set(callId, {
        sessionId, callId, tool: exec.name, capabilities,
        riskTier: hints.riskTier,
        grantable: hints.grantable,
        ...(hints.narrowedScope === null ? {} : { narrowedScope: hints.narrowedScope }),
      })
      return { kind: 'ask', reason }
    } catch (error) {
      console.error(`[voidia] approval gate failed: ${formatUnknownError(error)}`)
      return next()
    }
  })

  return {
    approvalBridge,
    dispose() {
      detachGuard()
      offPreExecute()
    },
  }
}
