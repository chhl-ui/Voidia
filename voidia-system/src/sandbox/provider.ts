/**
 * `AppContainerSandboxProvider`：把 Voidia 的 shell 执行接到 Windows AppContainer 上（零外部依赖）。
 *
 * 真正的包装逻辑在 `confine.ts`（纯函数、可独立测试）。这里加三件事：
 * 1. 提前响应取消信号；
 * 2. 拒绝 `danger-full-access`——它不该被 confine 处理，真走到这里说明上游
 *    策略解析出了问题，静默放行会变成「以为有沙箱其实没有」；
 * 3. 把抛错转成 `SandboxUnavailableError`，让调用方拿到结构化的
 *    `SANDBOX_UNAVAILABLE` 而不是一条普通异常——失败必须是可识别的失败。
 */
import { formatUnknownError } from '../core/error-text.ts'
import { confineArgv, type ConfinedArgv } from './confine.ts'
import { readVoidiaEnv } from '../core/env-compat.ts'

export type { ConfinedArgv }

export interface SandboxPolicy {
  mode: 'read-only' | 'workspace-write' | 'danger-full-access'
  workspaceRoot: string
  sessionId?: string
}

export class SandboxUnavailableError extends Error {
  readonly code = 'SANDBOX_UNAVAILABLE'
  readonly mode: string

  constructor(mode: string, message: string) {
    super(message)
    this.name = 'SandboxUnavailableError'
    this.mode = mode
  }
}

/** AppContainer 沙箱 profile 名：provider、workspace-acl 修法的容器 SID 派生共用此名。 */
export const VOIDIA_APPCONTAINER_PROFILE = 'Voidia.Sandbox'

/**
 * 解析「本次进程该用的 AppContainer profile 名」。
 *
 * 解析顺序：
 * 1. `VOIDIA_APPCONTAINER_PROFILE_NAME` 非空白 → 用它的 trim 结果；
 * 2. 否则 `NODE_TEST_CONTEXT` 非空 → `Voidia.Sandbox.Test-<pid>`（避免并发测试互踩）；
 * 3. 否则仍是 `Voidia.Sandbox`。
 */
export function appContainerProfileName(env: Record<string, string | undefined> = process.env): string {
  const override = readVoidiaEnv(env, 'VOIDIA_APPCONTAINER_PROFILE_NAME')?.trim()
  if (override) return override
  if (env.NODE_TEST_CONTEXT?.trim()) return `${VOIDIA_APPCONTAINER_PROFILE}.Test-${process.pid}`
  return VOIDIA_APPCONTAINER_PROFILE
}

export interface AppContainerProviderOptions {
  /** AppContainer profile 名。同名复用；建议按部署固定。 */
  profile: string
  /** runner 脚本绝对路径（`src/sandbox/runner.ts` 的位置）。 */
  runnerPath: string
  /**
   * 需要额外授予读权限的目录（如 spill 存储根）。
   */
  readPaths?: readonly string[]
}

export class AppContainerSandboxProvider {
  private readonly opts: AppContainerProviderOptions

  constructor(ctx: { sandbox?: unknown } | undefined, opts: AppContainerProviderOptions) {
    this.opts = opts
    if (ctx !== undefined && ctx !== null && typeof ctx === 'object') {
      ctx.sandbox = this
    }
  }

  async confine(
    argv: readonly string[],
    policy: SandboxPolicy,
    signal?: AbortSignal,
  ): Promise<ConfinedArgv> {
    signal?.throwIfAborted()

    if (policy.mode !== 'read-only' && policy.mode !== 'workspace-write') {
      throw new SandboxUnavailableError(
        'workspace-write',
        `AppContainer provider 不能以 ${String(policy.mode)} 模式执行；该模式应绕过沙箱而非经过 confine`,
      )
    }

    try {
      return confineArgv(argv, {
        mode: policy.mode,
        workspaceRoot: policy.workspaceRoot,
        profile: this.opts.profile,
        runnerPath: this.opts.runnerPath,
        readPaths: this.opts.readPaths,
      })
    } catch (error) {
      throw new SandboxUnavailableError(
        policy.mode,
        formatUnknownError(error),
      )
    }
  }
}
