/**
 * `/dispatch` 分派依赖组装的单一来源。
 *
 * ## 为什么要有这个文件
 *
 * `/dispatch` 有两条入口：本地 REPL/远端管道的斜杠命令（`chat.ts`）与桌面端的
 * owner-mutate `task.dispatch`（`chat-serve.ts`）。两边此前各自内联 `dispatchTasks({...})`，
 * 只传了 `ctx/authority/workspace/dataRoot/parentSessionId/provider/model`，漏掉了
 * 与 `voidia_subtask` 工具同源的四个字段：
 *
 * - `resolveWorkerRoute`：worker 路由策略（本地/云端互补、角色 profile），缺省时
 *   `/dispatch` 无视路由策略直打主对话模型；
 * - `onSessionRoute`：把子会话实际路由登记到 `RouteController`，缺省时路由视图看不到
 *   worker，local-only 判定也拿不到它的路由；
 * - `gpuMutex`：本机 GPU 后台容量锁，缺省时本地路由 worker 与前台/后台任务叠槽；
 * - `parentTurnStartedAtMs`：按父回合剩余预算裁剪子任务超时，缺省时 worker 可能拖过
 *   父回合硬超时。
 *
 * 组装收在 `buildDispatchDeps` 一处，两条入口只传配置与运行时句柄，字段不会再分叉。
 */
import type { Authority } from '../../authority/index.ts'
import type { LocalGpuMutex } from './gpu-mutex.ts'
import type { SpawnSubtaskDeps } from '../workers/subtask.ts'
import type { WorkerRouteResolver } from '../workers/worker-routing.ts'

/** 与 `voidia_subtask` 工具、探索 runner、后台 Actor 池同源的 worker 配置。 */
export interface DispatchConfig {
  /** 子会话派生目录的根（workspace 根）。 */
  workspace: string
  provider: string
  model: string
  /** 异构路由解析：缺省时直接用上方的 provider/model。 */
  resolveWorkerRoute?: WorkerRouteResolver
  /** 子会话路由登记回调；由运行时注入 `RouteController.registerSessionRoute`。 */
  onSessionRoute?: (sessionId: string, provider: string, model: string) => void
  /** 本机 GPU 后台容量锁；仅本地路由的 worker 会占用后台槽位。 */
  gpuMutex?: LocalGpuMutex
  /** 读取父会话当前回合起点，用于按剩余预算裁剪子任务超时。 */
  turnStartedAtMs?: (sessionId: string) => number | undefined
  /** 子会话允许的工具白名单（`policyBundle.subtaskAllowedTools`）。 */
  allowedTools?: readonly string[]
}

/** 组装一次分派所需的本进程句柄。 */
export interface DispatchRuntimeHandles {
  ctx: SpawnSubtaskDeps['ctx']
  authority: Authority
  dataRoot: string
}

/** 把 `/dispatch` 的配置与运行时句柄组装成 `dispatchTasks` 的 `SpawnSubtaskDeps`。 */
export function buildDispatchDeps(
  config: DispatchConfig,
  runtime: DispatchRuntimeHandles,
  parentSessionId: string,
): SpawnSubtaskDeps {
  return {
    ctx: runtime.ctx,
    authority: runtime.authority,
    workspace: config.workspace,
    dataRoot: runtime.dataRoot,
    parentSessionId,
    provider: config.provider,
    model: config.model,
    ...(config.resolveWorkerRoute === undefined ? {} : { resolveWorkerRoute: config.resolveWorkerRoute }),
    ...(config.onSessionRoute === undefined ? {} : { onSessionRoute: config.onSessionRoute }),
    ...(config.gpuMutex === undefined ? {} : { gpuMutex: config.gpuMutex }),
    ...(config.turnStartedAtMs === undefined ? {} : { parentTurnStartedAtMs: config.turnStartedAtMs }),
    ...(config.allowedTools === undefined ? {} : { allowedTools: config.allowedTools }),
  }
}
