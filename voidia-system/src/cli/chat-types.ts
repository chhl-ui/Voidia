/**
 * 所有者终端共享契约类型（从 `src/cli/chat.ts` 抽离，消除 `chat.ts <-> commands/*` 循环依赖）。
 */
import type { RuntimeContext } from '../runtime/boot/host-seam.ts'
import type { Authority } from '../authority/index.ts'
import type { CostCapConfig } from '../cost/gate.ts'
import type { CostStore } from '../cost/types.ts'
import type { EmotionStore } from '../emotion/index.ts'
import type { Ledger } from '../ledger/index.ts'
import type { MemoryStore } from '../memory/index.ts'
import type { PersonaStore } from '../persona/index.ts'
import type { BackgroundActorPool } from '../runtime/workers/background-actors.ts'
import type { WorkspaceUndoService } from '../runtime/execution/workspace-undo.ts'
import type { DispatchConfig } from '../runtime/execution/dispatch-deps.ts'
import type { ModelBackendStatus } from '../runtime/providers/model-probe.ts'
import type { ChatLineInput } from '../runtime/context/prompt-attachments.ts'
import type { RouteController } from '../runtime/providers/route-controller.ts'
import type { ApprovalBridge } from '../runtime/start.ts'
import type { WakeClock } from '../runtime/cognition/wake-clock.ts'
import type { SkillStore } from '../skills/index.ts'
import type { SessionPolicyStore } from '../runtime/guards/session-policy-store.ts'
import type { VoidiaPermissionsConfig } from '../runtime/config/voidia-config.ts'

/**
 * D2：审批通道收到的询问（只带判定所需的事实，不带 UI 语义）。
 * capabilities 来自 pre-execute 的暂存（start.ts 的 PendingApproval），
 * 是「本次操作会动到哪些能力」，不是渲染好的句子——怎么显示由客户端决定。
 */
export interface ApprovalAsk {
  callId: string
  tool: string
  capabilities: string[]
  reason: string
}

/** D2：一轮结束的事实。text 与 replies 同源（最后一次 attempt 优先）。 */
export interface TurnEndInfo {
  sessionId: string
  /** 1 起的回合序号，等于本会话已产出的 replies 条数。 */
  turn: number
  text: string
  /** 回合是否在 waitIdle 的时限内收敛；false 表示等超时了。 */
  settled: boolean
}

export interface ChatDeps {
  ctx: RuntimeContext
  /** 逐行输入（纯文本或带多模态附件的对象）；EOF 或 '/exit' 结束。 */
  lines: AsyncIterable<ChatLineInput>
  /** 输出一段文本（不带换行）。 */
  out: (text: string) => void
  sessionId?: string
  cwd: string
  /** 数据根：回合结束后从会话日志兜底取文本。 */
  dataRoot: string
  /** 每轮结束后的回调，CLI 用来打提示符。 */
  onIdle?: () => void
  /** RSI Stage 1：owner 验收/驳回后的任务终态回调（演进资产归因）；抛错被吞。 */
  onTaskOutcome?: (taskId: string, success: boolean, sessionId?: string) => void
  /**
   * 会话结束回调（正常退出路径，`/switch` 后的最终 sessionId）。
   * T1-a 挂自动蒸馏；失败只打一行警告，不改变退出流程。
   */
  onSessionEnd?: (sessionId: string) => Promise<void> | void
  /** 任务账本；未提供时 /task 系列命令不可用（明确报错，不静默忽略）。 */
  ledger?: Ledger
  /** 记忆库句柄；未提供时 /memory /forget /correct 报不可用。 */
  memory?: MemoryStore
  /** 人格、技能、情绪库共享单句柄（未提供时对应命令报不可用或跳过）。 */
  persona?: PersonaStore
  skills?: SkillStore
  emotion?: EmotionStore
  /** core.sqlite 路径；forget 用它在同库记 K4 删除。 */
  dbPath?: string
  /**
   * E3 授权句柄（与运行时同库）。未提供时越界操作走 fail-closed：
   * pre-execute 仍会发起 ask，但没有 answerer 应答，结果是 'unavailable' → 拒绝。
   */
  authority?: Authority
  /** E3 审批桥：按 callId 取 pre-execute 暂存的 capabilities。 */
  approvalBridge?: ApprovalBridge
  /** 权限治理 Phase 2：/mode /policy 的会话策略运行态与配置视图（只读）。 */
  policyStore?: SessionPolicyStore
  permissions?: VoidiaPermissionsConfig
  envOverrides?: readonly string[]
  surfaceProfile?: string
  /** ADR-04 后台 Actor 池：`/dispatch --bg` 与 `/bg` 使用。 */
  backgroundActors?: BackgroundActorPool
  /** M3-3：所有者 `/undo` 命令绑定的全局工作区撤销服务。 */
  workspaceUndo?: WorkspaceUndoService
  /** 云端/本地双端点热切与混合路由控制器（`/route` 使用）。 */
  routeController?: RouteController
  /** 受管外部 MCP Server 运行态句柄（`/mcp` 使用）。 */
  mcp?: { snapshot(): import('../runtime/boot/mcp-wiring.ts').McpRuntimeSnapshot }
  /**
   * `/dispatch` 的分派配置（Router 侧一次性分派，worker 只回摘要）。
   * 未提供时该命令明确报不可用——不静默忽略，也不猜 provider/model。
   * 路由解析、路由登记、GPU 容量锁与父回合起点由 `buildOwnerDispatchConfig` 从运行时句柄带入。
   */
  dispatch?: DispatchConfig
  /**
   * 自主时钟（§G2 / DESIGN-09）。注入后 `/clock` 才有观察位：读 `stats()` 或
   * 手动 `tick()` 一次。未注入（VOIDIA_CLOCK=off、记忆库没打开、测试上下文）时
   * 命令明确报不可用——静默什么都不做会让人以为时钟停摆。
   */
  clock?: WakeClock
  /**
   * V1-16 费用库句柄（`startRuntime` 的 `cost`）。注入后 `/cost` 才有观察位，
   * 未注入时命令明确报不可用——静默什么都不做会让人以为「没花钱」。
   */
  cost?: CostStore
  /**
   * 费用闸门配置（`VOIDIA_COST_CAP_USD` / `VOIDIA_COST_SINCE` 的解析结果）。
   * 只有 `capUsd` 有值时才真的拦：超限时**不发**这一轮（不是发完再截断），
   * 命令（`/cost`、`/forget` 等）不受影响——它们是 owner 通道，不花模型钱。
   */
  costCap?: CostCapConfig
  /** 模型后端探活（`app.probeModelBackend`）；未提供时停滞提示只给通用文案。 */
  probeModelBackend?: () => Promise<ModelBackendStatus>
  /**
   * 首轮之前（或运行中途心跳判定掉线后）等本地模型后端就绪（Voidia 刚拉起后端的加载窗口，实测 20–120s）。
   * 未提供时行为不变；不就绪也**不拦这一轮**——调用方自己打提示，回合照发（否则模型晚起就永远发不出消息）。
   */
  awaitBackendReady?: () => Promise<{ ready: boolean; detail: string }>
  /**
   * 运行期心跳是否已判定本地模型后端断开（`state === 'down'`）。
   * 为 true 时在下一轮发消息前重新触发 `awaitBackendReady`（按需自愈重拉，空闲期不偷偷抢显存）。
   */
  isBackendDown?: () => boolean
  /**
   * 本会话最近一次模型创建的 draft 任务（来自 startRuntime）。
   * 无参 /task-approve 靠它寻址——draft 不绑定会话，指针是唯一入口。
   * 未注入时 /task-approve 只接受显式 id，不崩。
   */
  draftTaskForSession?: (sessionId: string) => unknown
  /**
   * 会话切换通知（`/switch` `/new`，两者共用 applySwitch）。
   *
   * `sessionId` 是 runChat 的局部可变量，切换会整体替换它；宿主（chat-serve 的只读查询）
   * 要跟踪「当前是哪个会话」只能靠回调——启动时传进来的值是死的。
   */
  onSessionChange?: (sessionId: string) => void
  /**
   * D2：模型文本增量分流口。只承载模型回复的 text-delta——审批提示、宿主命令
   * 回显、命令报错仍只走 out，两者不混。未提供时行为不变（out 照写）。
   */
  onAssistantDelta?: (text: string) => void
  /**
   * D2：审批应答通道（远端客户端/前端用它应答 pre-execute 的审批）。
   * 提供时**完全不碰 lines**——否则通道与主循环会抢同一行（e3-approval 的
   * inputs 顺序断言依赖它）。返回值即裁决：true → allowed-once，false → rejected。
   * 需要 approvalBridge（取 capabilities）与 authority（落记录）同时在场，
   * 否则 answerer 不注册，审批仍走下游默认的 fail-closed。
   */
  approvalChannel?: {
    ask(info: ApprovalAsk): Promise<boolean>
  }
  /** D2：每轮结束回调，在 onIdle 之前触发；缺省无副作用。 */
  onTurnEnd?: (info: TurnEndInfo) => void
  /**
   * P2b：注册/卸载「中止当前回合」触发器（远端 `type:'abort'` / `/abort` 走旁路调用）。
   * 回调返回 `true` 表示确实中止了一个正在运行的回合，`false` 表示当前空闲。
   */
  onAbortRegister?: (abortFn: (() => boolean) | undefined) => void
  /**
   * 双人格独立频道外部切换注册器：供 chat-serve 的 `persona.switch` 在空闲时直接替换
   * runChat 的活跃 `(agent, sessionId)`，复用 `applySwitch` 复位中间态。
   */
  onExternalSwitchRegister?: (
    switchFn: ((agent: { status: string; followup(m: unknown): void; cancel?(c: unknown): void }, sessionId: string) => void) | undefined,
  ) => void
  /** 双人格独立频道切换入口（存在时 CLI `/persona <preset>` 同步切换独立会话）。 */
  switchPersonaChannel?: (preset: string) => Promise<{ active: string; sessionId: string; created: boolean }>
  /**
   * T1-a 远端与桌面链路：`/new` 新开会话或 `archive/requested` 模型归档切走旧会话时，
   * 对已完结的旧会话触发蒸馏钩子（普通 `/switch` 浏览切换不触发）。
   */
  onSessionRollover?: (endedSessionId: string) => Promise<void> | void
  /**
   * Wave 2A：取出并清除该会话因 `onLoopAbort` 自动熔断而记录的一次性回执。
   * 用于防止熔断强杀本轮时上游收到静默空串。
   */
  consumeLoopAbortNotice?: (sessionId: string) => string | undefined
}

export interface ChatResult {
  turns: number
  replies: string[]
  /** 最终会话 id（`/switch` 可能换过）；会话结束钩子与调用方用它定位会话。 */
  sessionId: string
}
