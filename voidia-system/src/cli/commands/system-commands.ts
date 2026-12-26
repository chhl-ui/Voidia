/**
 * 所有者观测与系统配置命令（从 `src/cli/chat.ts` 拆出）：
 * `/sandbox`、`/model`、`/clock`、`/cost`、`/persona`。
 */
import { formatUnknownError } from '../../core/error-text.ts'
import { AuditLog } from '../../audit/audit.ts'
import { renderCostReport, startOfLocalDay } from '../../cost/gate.ts'
import { consolidationPriceFromEnv, priceFromEnv } from '../../cost/pricing.ts'
import { resolveFactMinImportance } from '../../memory/index.ts'
import { listSelectableProfiles, readProfile, writeProfile } from '../../runtime/providers/model-profile.ts'
import { applyMcpPreset, listMcpPresets, removeMcpServer, toggleMcpServer } from '../../runtime/guards/mcp-registry.ts'
import type { RouteMode } from '../../runtime/providers/route-controller.ts'
import type { WakeClock } from '../../runtime/cognition/wake-clock.ts'
import type { ChatDeps } from '../chat-types.ts'
import { readVoidiaEnv } from '../../core/env-compat.ts'
import { policyModePayloadForSandboxMode } from '../../runtime/native/policy-mode.ts'
import {
  POLICY_MODE_TABLE,
  isApprovalPolicy,
  isPermissionMode,
  type ApprovalPolicy,
  type ExecutionScope,
  type PermissionMode,
} from '../../authority/index.ts'

/** `/sandbox` 三档别名 → 上游 `dsh-sandbox-policy` 的 SandboxMode；中文档名与界面一致。 */
const SANDBOX_MODE_ALIAS: Record<string, 'read-only' | 'workspace-write' | 'danger-full-access'> = {
  view: 'read-only',
  read: 'read-only',
  'read-only': 'read-only',
  '仅可查看': 'read-only',
  edit: 'workspace-write',
  workspace: 'workspace-write',
  'workspace-write': 'workspace-write',
  '工作区内修改': 'workspace-write',
  full: 'danger-full-access',
  danger: 'danger-full-access',
  'danger-full-access': 'danger-full-access',
  '完全权限': 'danger-full-access',
}

const SANDBOX_MODE_LABEL: Record<string, string> = {
  'read-only': '仅可查看（read-only）',
  'workspace-write': '工作区内修改（workspace-write）',
  'danger-full-access': '完全权限（danger-full-access）',
}

/** `/sandbox [档]`：三档文件沙箱切换（兼容别名，底层写 `policyMode` 会话事件，owner 通道）。 */
export async function runSandbox(
  deps: ChatDeps,
  ctx: {
    get?(name: string): unknown
    sandboxPolicy?: { resolve?(req: unknown): { mode?: string } }
  },
  agent: { session?: { append?(type: string, data: unknown): void } },
  arg: string,
): Promise<void> {
  const label = (m: string | undefined): string => SANDBOX_MODE_LABEL[m ?? ''] ?? `未知（${String(m)}）`
  const session = agent.session
  const sandboxPolicy = (ctx.sandboxPolicy ?? ctx.get?.('sandboxPolicy')) as
    { resolve?(req: unknown): { mode?: string } } | undefined
  const current = ((): string | undefined => {
    try { return sandboxPolicy?.resolve?.({ session })?.mode } catch { return undefined }
  })()

  if (session?.append === undefined) {
    deps.out('[voidia] 当前会话对象不支持 mode 事件，/sandbox 不可用\n')
    deps.onIdle?.()
    return
  }
  if (arg === '') {
    deps.out(`[voidia] 当前沙箱档位：${label(current)}\n`)
    deps.out('[voidia] 用法：/sandbox <view|edit|full>（仅可查看 / 工作区内修改 / 完全权限）\n')
    deps.onIdle?.()
    return
  }
  const target = SANDBOX_MODE_ALIAS[arg.toLowerCase()] ?? SANDBOX_MODE_ALIAS[arg]
  if (target === undefined) {
    deps.out(`[voidia] 未知档位 ${arg}；用法：/sandbox <view|edit|full>\n`)
    deps.onIdle?.()
    return
  }
  if (target === current) {
    deps.out(`[voidia] 已是 ${label(target)}\n`)
    deps.onIdle?.()
    return
  }

  // 先杀活 PTY：fence 有活终端时拒收 mode 事件；留着旧 shell，切了也不生效。
  const terminals = ctx.get?.('terminals') as {
    list?(owner: unknown): Array<{ sessionId?: unknown }>
    kill?(owner: unknown, id: string, reason: string): Promise<unknown>
  } | undefined
  for (const s of terminals?.list?.(agent) ?? []) {
    if (typeof s.sessionId !== 'string') continue
    try {
      await terminals?.kill?.(agent, s.sessionId, `sandbox mode switch to ${target}`)
    } catch (error) {
      deps.out(`[voidia] 杀旧 shell 失败（${s.sessionId}）：${formatUnknownError(error)}\n`)
      deps.onIdle?.()
      return
    }
  }
  try {
    session.append('policyMode', policyModePayloadForSandboxMode(target))
  } catch (error) {
    deps.out(`[voidia] 切换失败：${formatUnknownError(error)}\n`)
    deps.onIdle?.()
    return
  }
  deps.out(`[voidia] 已切到 ${label(target)}：fs 工具立即生效，pwsh 下次调用起新受限 shell\n`)
  if (target === 'danger-full-access') {
    deps.out('[voidia] 警告：完全权限下 shell 不再进容器，密钥与全盘文件对模型可见\n')
  }
  deps.onIdle?.()
}

const POLICY_MODE_LABEL: Record<PermissionMode, string> = {
  plan: 'plan（只读推演）',
  standard: 'standard（标准协作）',
  auto: 'auto（自主推进）',
  'host-full': 'host-full（全权排障）',
}

interface EffectivePolicyView {
  mode: PermissionMode
  scope: ExecutionScope
  approval: ApprovalPolicy
  readonlyLayers: string[]
  sandboxActive: boolean
}

function resolveEffectivePolicy(deps: ChatDeps, sessionId: string): EffectivePolicyView {
  try {
    const viaAuthority = deps.authority?.effectivePolicy(sessionId)
    if (viaAuthority !== undefined) {
      return {
        mode: viaAuthority.mode,
        scope: viaAuthority.scope,
        approval: viaAuthority.approval,
        readonlyLayers: [...viaAuthority.readonlyLayers],
        sandboxActive: viaAuthority.sandboxActive,
      }
    }
  } catch { /* fall through */ }
  try {
    const snap = deps.policyStore?.snapshot(sessionId)
    if (snap !== undefined) {
      return {
        mode: snap.mode,
        scope: snap.scope,
        approval: snap.approval,
        readonlyLayers: [...(snap.readonlyLayers ?? [])],
        sandboxActive: snap.sandboxActive ?? snap.scope !== 'full-host',
      }
    }
  } catch { /* fall through */ }
  const fallbackMode = deps.policyStore?.getDefaultMode() ?? deps.permissions?.defaultMode ?? 'standard'
  const base = POLICY_MODE_TABLE[fallbackMode]
  return {
    mode: fallbackMode,
    scope: base.scope,
    approval: base.approval,
    readonlyLayers: [],
    sandboxActive: base.scope !== 'full-host',
  }
}

async function killLiveTerminals(
  ctx: { get?(name: string): unknown },
  agent: unknown,
  reason: string,
): Promise<string | undefined> {
  const terminals = ctx.get?.('terminals') as {
    list?(owner: unknown): Array<{ sessionId?: unknown }>
    kill?(owner: unknown, id: string, reason: string): Promise<unknown>
  } | undefined
  for (const s of terminals?.list?.(agent) ?? []) {
    if (typeof s.sessionId !== 'string') continue
    try {
      await terminals?.kill?.(agent, s.sessionId, reason)
    } catch (error) {
      return formatUnknownError(error)
    }
  }
  return undefined
}

/** `/mode [plan|standard|auto|host-full] [approval]`：四档前台工作模式热切（写 policyMode 会话事件）。 */
export async function runMode(
  deps: ChatDeps,
  ctx: { get?(name: string): unknown },
  agent: { session?: { append?(type: string, data: unknown): void } },
  sessionId: string,
  arg: string,
): Promise<void> {
  const current = resolveEffectivePolicy(deps, sessionId)
  const parts = arg.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) {
    deps.out(`[voidia] 当前模式：${POLICY_MODE_LABEL[current.mode]} · scope=${current.scope} · approval=${current.approval} · 沙箱=${current.sandboxActive ? '开' : '关'}\n`)
    if (current.readonlyLayers.length > 0) deps.out(`[voidia] 只读叠压：${current.readonlyLayers.join(' / ')}\n`)
    deps.out('[voidia] 用法：/mode <plan|standard|auto|host-full> [strict|balanced|autonomous]\n')
    deps.onIdle?.()
    return
  }
  const target = parts[0].toLowerCase()
  if (!isPermissionMode(target)) {
    deps.out(`[voidia] 未知模式 ${parts[0]}；用法：/mode <plan|standard|auto|host-full>\n`)
    deps.onIdle?.()
    return
  }
  const base = POLICY_MODE_TABLE[target]
  let approval: ApprovalPolicy = base.approval
  if (target === 'host-full' && parts[1] !== undefined) {
    const rawApproval = parts[1].toLowerCase()
    if (!isApprovalPolicy(rawApproval) || rawApproval === 'unattended') {
      deps.out('[voidia] host-full 的审批策略仅可选 strict / balanced / autonomous\n')
      deps.onIdle?.()
      return
    }
    approval = rawApproval
  }
  const session = agent.session
  if (session?.append === undefined) {
    deps.out('[voidia] 当前会话对象不支持策略事件，/mode 不可用\n')
    deps.onIdle?.()
    return
  }
  if (current.mode === target && current.approval === approval) {
    deps.out(`[voidia] 已是 ${POLICY_MODE_LABEL[target]}（${current.scope}/${current.approval}）\n`)
    deps.onIdle?.()
    return
  }
  const killError = await killLiveTerminals(ctx, agent, `policy mode switch to ${target}`)
  if (killError !== undefined) {
    deps.out(`[voidia] 杀旧 shell 失败：${killError}\n`)
    deps.onIdle?.()
    return
  }
  const persist = target !== 'host-full'
  try {
    session.append('policyMode', { scope: base.scope, approval, persist })
  } catch (error) {
    deps.out(`[voidia] 切换失败：${formatUnknownError(error)}\n`)
    deps.onIdle?.()
    return
  }
  deps.out(`[voidia] 已切到 ${POLICY_MODE_LABEL[target]}（scope=${base.scope}, approval=${approval}${persist ? '' : '，不跨重启'}）\n`)
  if (target === 'plan') deps.out('[voidia] 只读推演：文件写删、命令执行、外部写与系统操控均被硬拒\n')
  if (target === 'host-full') deps.out('[voidia] 警告：全权排障脱离 OS 沙箱，密钥与全盘文件对模型可见；重启后自动回落默认模式\n')
  deps.onIdle?.()
}

/** `/policy`：展示当前会话的有效策略、默认配置与安全锁（只读）。 */
export async function runPolicy(deps: ChatDeps, sessionId: string): Promise<void> {
  const eff = resolveEffectivePolicy(deps, sessionId)
  const perm = deps.permissions
  const authority = deps.authority
  deps.out(`[voidia] 有效策略：${eff.mode} · scope=${eff.scope} · approval=${eff.approval} · 沙箱=${eff.sandboxActive ? '开' : '关'}\n`)
  deps.out(`[voidia] 默认模式：${deps.policyStore?.getDefaultMode() ?? perm?.defaultMode ?? 'standard'} · 工具面：${deps.surfaceProfile ?? 'auto'}\n`)
  deps.out(`[voidia] 只读叠压：${eff.readonlyLayers.length > 0 ? eff.readonlyLayers.join(' / ') : '无'}\n`)
  const localOnly = authority?.isSessionLocalOnly(sessionId) ?? false
  const tainted = authority?.isSessionTainted(sessionId) ?? false
  const roots = authority?.localOnlyRootPaths() ?? []
  deps.out(`[voidia] 安全锁：local-only=${localOnly ? '开启' : '关闭'} · taint:external=${tainted ? '开启' : '关闭'} · localOnlyRoots=${roots.length} 项\n`)
  for (const root of roots) deps.out(`[voidia]   ${root}\n`)
  const net = perm?.net
  deps.out(`[voidia] 出网白名单：${net?.allowHosts?.length ? net.allowHosts.join(', ') : '（空）'} · allowPublicReadInAuto=${net?.allowPublicReadInAuto === true} · taintOnWebHit=${net?.taintOnWebHit === true}\n`)
  if ((deps.envOverrides?.length ?? 0) > 0) deps.out(`[voidia] envOverrides：${deps.envOverrides!.join(', ')}\n`)
  deps.onIdle?.()
}

/** `/grants`：列出前台、后台与所有者手工签发的活跃授权。 */
export async function runGrants(deps: ChatDeps): Promise<void> {
  const authority = deps.authority
  if (authority === undefined) {
    deps.out('[voidia] 授权器未配置，/grants 不可用\n')
    deps.onIdle?.()
    return
  }
  const grants = authority.activeGrants()
  if (grants.length === 0) {
    deps.out('[voidia] 当前没有活跃授权\n')
    deps.onIdle?.()
    return
  }
  for (const g of grants) {
    const scope = g.sessionId === null ? '全局' : `会话 ${g.sessionId}`
    const expiry = g.expiresAt === null ? '不过期' : `到期 ${new Date(g.expiresAt).toLocaleString()}`
    deps.out(`[voidia] ${g.grantId} · ${g.capability} · ${g.origin ?? 'unknown'} · ${scope} · ${expiry}\n`)
  }
  deps.onIdle?.()
}

/** `/revoke <grantId>`：吊销一条活跃授权。 */
export async function runRevoke(deps: ChatDeps, arg: string): Promise<void> {
  const grantId = arg.trim()
  if (grantId === '') {
    deps.out('[voidia] 用法：/revoke <grantId>（/grants 查看可用授权）\n')
    deps.onIdle?.()
    return
  }
  const authority = deps.authority
  if (authority === undefined) {
    deps.out('[voidia] 授权器未配置，/revoke 不可用\n')
    deps.onIdle?.()
    return
  }
  try {
    authority.revokeGrant(grantId, 'owner-revoked')
    deps.out(`[voidia] 已吊销授权 ${grantId}\n`)
  } catch (error) {
    deps.out(`[voidia] 吊销失败：${formatUnknownError(error)}\n`)
  }
  deps.onIdle?.()
}

/** `/model [预设名]`：查看 / 切换模型后端预设（owner 通道；重启当前入口后生效）。 */
export async function runModel(deps: ChatDeps, arg: string): Promise<void> {
  const current = readProfile(deps.dataRoot)
  if (arg === '') {
    deps.out(`[voidia] 当前模型预设：${current.label}（窗口 ${current.contextWindow}）\n`)
    for (const p of listSelectableProfiles()) {
      deps.out(`[voidia]   ${p.id === current.id ? '*' : ' '} ${p.id} — ${p.label}\n`)
    }
    deps.out('[voidia] 用法：/model <预设名>；切换后需重启当前入口才生效（窗口在启动期定）\n')
    deps.onIdle?.()
    return
  }
  try {
    const next = writeProfile(deps.dataRoot, arg)
    deps.out(`[voidia] 已切换模型预设：${next.label}（窗口 ${next.contextWindow}）\n`)
    deps.out('[voidia] 需要重启当前入口（chat:serve 或 prts chat）才生效——provider 与上下文窗口都是启动期定的。\n')
  } catch (error) {
    deps.out(`[voidia] ${formatUnknownError(error)}\n`)
    deps.out('[voidia] 用法：/model <预设名>\n')
  }
  deps.onIdle?.()
}

const VALID_EFFORTS = ['off', 'low', 'high', 'max'] as const

/** `/effort [off|low|high|max]`：查看 / 热切当前会话思考强度（下一轮生效，无需重启）。 */
export async function runEffort(
  deps: ChatDeps,
  agent: {
    model?: {
      current?(): { provider: string; model: string; reasoningEffort?: string } | undefined
      select?(sel: { provider: string; model: string; reasoningEffort?: string }): void
    }
  },
  arg: string,
): Promise<void> {
  const cur = agent.model?.current?.()
  const currentEffort = cur?.reasoningEffort ?? 'high'
  if (arg === '') {
    deps.out(`[voidia] 当前思考强度：${currentEffort}（模型：${cur?.model ?? (readVoidiaEnv(process.env, 'VOIDIA_LLM_MODEL') ?? 'deepseek-flash')}）\n`)
    deps.out('[voidia] 用法：/effort <off|low|high|max>（热切，下一轮生效）\n')
    deps.onIdle?.()
    return
  }
  const target = arg.toLowerCase()
  if (!(VALID_EFFORTS as readonly string[]).includes(target)) {
    deps.out(`[voidia] 未知思考强度：${arg}；可选 off / low / high / max\n`)
    deps.onIdle?.()
    return
  }
  if (agent.model?.select === undefined) {
    deps.out('[voidia] 当前会话适配器不支持热切思考强度\n')
    deps.onIdle?.()
    return
  }
  agent.model.select({
    provider: cur?.provider ?? 'deepseek-official',
    model: cur?.model ?? (readVoidiaEnv(process.env, 'VOIDIA_LLM_MODEL') ?? 'deepseek-flash'),
    reasoningEffort: target,
  })
  deps.out(`[voidia] 已切换思考强度：${target}（下一轮生效）\n`)
  deps.onIdle?.()
}

/** `/route [auto|local|cloud|status]`：云端/本地双端点热切与混合路由观测（免重启）。 */
export async function runRoute(
  deps: ChatDeps,
  agent: {
    session?: { id?: string }
    model?: {
      current?(): { provider: string; model: string; reasoningEffort?: string } | undefined
      select?(sel: { provider: string; model: string; reasoningEffort?: string }): void
    }
  },
  sessionId: string,
  arg: string,
): Promise<void> {
  const ctrl = deps.routeController
  if (ctrl === undefined) {
    deps.out('[voidia] 当前运行未启用双端点路由控制器\n')
    deps.onIdle?.()
    return
  }
  const cmd = arg.trim().toLowerCase()
  if (cmd === '' || cmd === 'status') {
    const snap = ctrl.snapshot(sessionId)
    const targetText = snap.activeTarget === 'cloud'
      ? `云端 (${snap.provider}/${snap.model})${snap.escalated ? ' [自动升云]' : ''}`
      : `本地 (${snap.provider}/${snap.model})`
    deps.out(`[voidia] 路由模式：${snap.mode} | 当前生效：${targetText}\n`)
    deps.out(
      `[voidia] 云端 Key：${snap.cloudAvailable ? '已配置' : '未配置'} | 连续工具报错：${snap.consecutiveErrors}`
      + ` | 本月云端花费：$${snap.monthlySpentUsd.toFixed(4)} / $${snap.monthlyCapUsd.toFixed(2)}（余 $${snap.remainingUsd.toFixed(2)}）\n`,
    )
    deps.out('[voidia] 用法：/route <auto|local|cloud|status>（热切，免重启）\n')
    deps.onIdle?.()
    return
  }
  if (cmd !== 'auto' && cmd !== 'local' && cmd !== 'cloud') {
    deps.out(`[voidia] 未知路由模式：${arg}；可选 auto / local / cloud / status\n`)
    deps.onIdle?.()
    return
  }
  const res = ctrl.setMode(sessionId, cmd as RouteMode, agent)
  deps.out(`[voidia] ${res.message}\n`)
  deps.onIdle?.()
}

/** `/clock [log|tick]`：自主时钟的 owner 侧观察窗（DESIGN-09 的配套）。 */
export async function runClock(deps: ChatDeps, arg: string): Promise<void> {
  if (arg === 'log') {
    let records: ReturnType<AuditLog['query']> = []
    if (deps.authority !== undefined) {
      try {
        records = deps.authority.auditLog.query({ kinds: ['clock.fired'], limit: 10 })
      } catch {
        records = []
      }
    } else {
      const dbPath = deps.dbPath
      if (dbPath === undefined) {
        deps.out('[voidia] 未配置 core.sqlite，读不到时钟历史\n')
        deps.onIdle?.()
        return
      }
      let audit: AuditLog | undefined
      try {
        audit = AuditLog.open(dbPath, { readOnly: true })
        records = audit.query({ kinds: ['clock.fired'], limit: 10 })
      } catch {
        records = []
      } finally {
        try { audit?.close() } catch { /* 只读连接关闭失败不影响已读到的内容 */ }
      }
    }
    let printed = 0
    for (const r of records) {
      const event = r.event as unknown
      if (event === null || typeof event !== 'object') continue
      const e = event as { kind?: unknown; reasonKind?: unknown; text?: unknown }
      if (e.kind !== 'clock.fired') continue
      const reasonKind = typeof e.reasonKind === 'string' ? e.reasonKind : '?'
      const text = typeof e.text === 'string' ? e.text : ''
      deps.out(`[voidia] ${new Date(r.ts).toLocaleString()} · ${reasonKind} — ${text}\n`)
      printed += 1
    }
    if (printed === 0) deps.out('[voidia] 还没有主动开口的记录\n')
    deps.onIdle?.()
    return
  }
  const clock = deps.clock
  if (clock === undefined) {
    deps.out('[voidia] 时钟未启用（VOIDIA_CLOCK=off、测试上下文，或记忆库未打开）\n')
    deps.onIdle?.()
    return
  }
  if (arg === 'tick') {
    let fired: Awaited<ReturnType<WakeClock['tick']>>
    try {
      fired = await clock.tick()
    } catch (error) {
      deps.out(`[voidia] 手动 tick 失败：${formatUnknownError(error)}\n`)
      deps.onIdle?.()
      return
    }
    if (fired.length === 0) {
      deps.out('[voidia] 这一次没有可投递的到期项（或刚被节流/闸门挡住）\n')
    } else {
      for (const r of fired) deps.out(`[voidia] 已投递：${r.kind} — ${r.text}\n`)
    }
    deps.onIdle?.()
    return
  }
  const s = clock.stats()
  deps.out(`[voidia] 时钟：tick ${s.ticks} · 开口 ${s.fired} · 跳过 ${s.skipped} · 连续未回应 ${s.unanswered}\n`)
  deps.out(`[voidia]   失败 ${s.failures}${s.stopped ? '（已自停，重启进程恢复）' : ''}\n`)
  if (deps.memory !== undefined) {
    try {
      const minImportance = resolveFactMinImportance()
      const st = deps.memory.factImportanceStats({ nowMs: Date.now(), minImportance })
      const maxText = st.maxImportance === null ? '—' : st.maxImportance.toFixed(3)
      deps.out(`[voidia]   惦记候选：${st.eligible} 条（阈值 ${minImportance.toFixed(2)}；`
        + `有效事实 ${st.active}，最高重要性 ${maxText}）\n`)
    } catch (error) {
      deps.out(`[voidia]   惦记候选：读取失败（${formatUnknownError(error)}）\n`)
    }
  }
  deps.out(`[voidia]   上次开口：${s.lastFiredAtMs === null ? '从未' : new Date(s.lastFiredAtMs).toLocaleString()}\n`)
  if (s.lastReason !== null) {
    deps.out(`[voidia]   上次理由：${s.lastReason.kind} — ${s.lastReason.text}\n`)
  }
  deps.out('[voidia] 用法：/clock tick 手动跑一次 · /clock log 查看最近 10 次主动开口\n')
  deps.onIdle?.()
}

/** `/cost`：V1-16 的 owner 侧费用观察位。 */
export async function runCost(deps: ChatDeps): Promise<void> {
  const cost = deps.cost
  if (cost === undefined) {
    deps.out('[voidia] 费用库不可用（VOIDIA_COST_DB 打不开或运行时未提供 cost 句柄）\n')
    deps.onIdle?.()
    return
  }
  const cfg = deps.costCap ?? {}
  const sinceMs = cfg.sinceMs
  const now = Date.now()
  let report: string
  try {
    const all = cost.summary({
      ...(cfg.capUsd === undefined ? {} : { capUsd: cfg.capUsd }),
      ...(sinceMs === undefined ? {} : { sinceMs }),
    })
    const today = cost.summary({ sinceMs: startOfLocalDay(now) })
    report = renderCostReport({
      model: all.model,
      consolidation: all.consolidation,
      totalUsd: all.totalUsd,
      todayUsd: today.totalUsd,
      ...(cfg.capUsd === undefined ? {} : { capUsd: cfg.capUsd }),
      ...(sinceMs === undefined ? {} : { sinceMs }),
      price: priceFromEnv(),
      consolidationPrice: consolidationPriceFromEnv(),
    })
  } catch (error) {
    deps.out(`[voidia] 读取费用失败：${formatUnknownError(error)}\n`)
    deps.onIdle?.()
    return
  }
  deps.out(report)
  if (cfg.capUsd === undefined) {
    deps.out('[voidia] 未启用额度闸门：配 VOIDIA_COST_CAP_USD（美元）后，超限时新回合会被拒。\n')
  }
  deps.onIdle?.()
}

/** `/persona [预设名]`：查看 / 切换当前人格预设（owner 通道，下一回合生效）。 */
export async function runPersona(deps: ChatDeps, arg: string): Promise<void> {
  const store = deps.persona
  if (store === undefined) {
    deps.out('[voidia] 未配置人格库，/persona 不可用\n')
    deps.onIdle?.()
    return
  }
  try {
    const current = store.activePreset()
    if (arg === '') {
      deps.out(`[voidia] 当前人格预设：${current ?? '（无，沿用 config 的 personaPrefix）'}\n`)
      deps.out('[voidia] 用法：/persona <预设名>；切换后下一回合生效（无需重启）\n')
      return
    }
    if (deps.switchPersonaChannel !== undefined) {
      const switched = await deps.switchPersonaChannel(arg)
      deps.out(`[voidia] 已切到 ${switched.active} 独立频道（${switched.created ? '新建会话' : '复用会话'} ${switched.sessionId}）\n`)
      return
    }
    if (arg === current) {
      deps.out(`[voidia] 已经是 ${arg}，无需切换\n`)
      return
    }
    const now = store.switchTo({ kind: 'owner' }, arg)
    deps.out(`[voidia] 已切到 ${now}（原：${current ?? '无'}）\n`)
    deps.out('[voidia] 人格已切换，**下一回合生效**（无需重启）\n')
  } catch (error) {
    deps.out(`[voidia] 人格切换失败：${formatUnknownError(error)}\n`)
  } finally {
    deps.onIdle?.()
  }
}

/** `/mcp [preset|enable|disable|remove ...]`：查看或管理受管外部 MCP Server（owner 通道）。 */
export async function runMcp(deps: ChatDeps, arg: string): Promise<void> {
  const parts = arg.trim().split(/\s+/).filter(Boolean)
  const sub = (parts[0] ?? '').toLowerCase()
  try {
    if (sub === '' || sub === 'list') {
      const snap = deps.mcp?.snapshot()
      const servers = snap?.servers ?? []
      if (servers.length === 0) {
        deps.out('[voidia] 当前未配置外部 MCP Server。\n')
      } else {
        deps.out(`[voidia] 外部 MCP Server（已连接 ${snap?.totalConnected ?? 0}，工具 ${snap?.totalTools ?? 0}）：\n`)
        for (const s of servers) {
          const status = s.state === 'connected'
            ? `已连接（${s.tools.length} 工具）`
            : s.state === 'disabled'
              ? '未启用'
              : `异常（${s.error ?? '未连接'}）`
          deps.out(`[voidia]   ${s.enabled ? '*' : ' '} ${s.serverName} [${s.transport}/${s.trust}] — ${status}\n`)
        }
      }
      deps.out(`[voidia] 可用预置：${listMcpPresets().map((p) => p.id).join('、')}\n`)
      deps.out('[voidia] 用法：/mcp preset <playwright|github|fetch> [--enable] | /mcp enable <名> | /mcp disable <名> | /mcp remove <名>\n')
      return
    }
    if (sub === 'preset') {
      const presetId = parts[1] ?? ''
      if (presetId === '') {
        deps.out(`[voidia] 用法：/mcp preset <${listMcpPresets().map((p) => p.id).join('|')}> [--enable]\n`)
        return
      }
      const enableNow = parts.includes('--enable') || parts.includes('enable')
      const { entry } = applyMcpPreset(deps.dataRoot, presetId, { enabled: enableNow })
      deps.out(enableNow
        ? `[voidia] 已添加并启用 MCP 预置「${entry.serverName}」（重启服务后生效；所有外部 MCP 工具均受 K2a 审批守卫）\n`
        : `[voidia] 已添加 MCP 预置「${entry.serverName}」（默认未启用；执行 /mcp enable ${entry.serverName} 后重启生效）\n`)
      return
    }
    if (sub === 'enable' || sub === 'disable') {
      const name = parts[1] ?? ''
      if (name === '') {
        deps.out(`[voidia] 用法：/mcp ${sub} <serverName>\n`)
        return
      }
      toggleMcpServer(deps.dataRoot, name, sub === 'enable')
      deps.out(`[voidia] 已${sub === 'enable' ? '启用' : '停用'}外部 MCP「${name}」，重启服务后生效\n`)
      return
    }
    if (sub === 'remove' || sub === 'rm') {
      const name = parts[1] ?? ''
      if (name === '') {
        deps.out('[voidia] 用法：/mcp remove <serverName>\n')
        return
      }
      removeMcpServer(deps.dataRoot, name)
      deps.out(`[voidia] 已移除外部 MCP「${name}」，重启服务后生效\n`)
      return
    }
    deps.out('[voidia] 未知子命令；用法：/mcp [list | preset <id> [--enable] | enable <名> | disable <名> | remove <名>]\n')
  } catch (error) {
    deps.out(`[voidia] /mcp 失败：${formatUnknownError(error)}\n`)
  } finally {
    deps.onIdle?.()
  }
}
