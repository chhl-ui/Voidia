/**
 * 子会话 Worker 共享策略常量与叶子工具函数（从 `subtask.ts` / `worker-profiles.ts` / `clean-room-verifier.ts` 抽离，
 * 消除 4 个 worker 编排模块间的循环依赖）。
 */
import { formatUnknownError } from '../../core/error-text.ts'
import { isLocalLoopbackBaseUrl } from '../providers/anthropic-sse-compat.ts'
import { readVoidiaEnv } from '../../core/env-compat.ts'

export type WorkerProfileId = 'researcher' | 'coder' | 'analyst' | 'verifier'

export const DEFAULT_SUBTASK_ALLOWED_TOOLS = [
  'read',
  'write',
  'edit',
  'apply_patch',
  'glob',
  'grep',
  'working_directory',
  'pwsh',
  'bash',
  'voidia_artifact_check',
  'voidia_doc_inspect',
  'voidia_board_post',
  'voidia_board_read',
] as const

/** 父会话处于只读叠压（plan / readonly-think / 草案锁）时，派生 worker 的只读工具面。 */
export const READONLY_SUBTASK_ALLOWED_TOOLS = [
  'read',
  'read_image',
  'glob',
  'grep',
  'working_directory',
  'voidia_artifact_check',
  'voidia_doc_inspect',
  'voidia_board_read',
] as const

/** Clean-Room Verifier 最小必需工具白名单（剔除账本/探索/记忆/意图/技能等主会话工具，避免每轮背负 43 个 schema）。 */
export const VERIFIER_ALLOWED_TOOLS = [
  'read',
  'write',
  'edit',
  'apply_patch',
  'glob',
  'grep',
  'working_directory',
  'pwsh',
  'bash',
  'voidia_artifact_check',
  'voidia_doc_inspect',
] as const

type SubtaskScopedTools = {
  restrict?: (filter: { allow: readonly string[] }) => unknown
  definitions?: () => Array<{ name?: unknown }>
}

/**
 * 收窄子会话工具面，剔除账本/技能/意图/派生等仅属主会话的工具。
 * 与已注册工具名取交集，避免 win32 缺 `bash`、非 win32 缺 `pwsh` 或精简桩抛 `ToolNotFoundError`。
 */
export function applySubtaskToolPolicy(scoped: unknown, allowed?: readonly string[]): void {
  const service = scoped as SubtaskScopedTools | null | undefined
  if (typeof service?.restrict !== 'function') return
  const candidate = allowed ?? DEFAULT_SUBTASK_ALLOWED_TOOLS
  let allow: string[]
  if (typeof service.definitions === 'function') {
    const registered = new Set(
      service.definitions()
        .map((d) => (typeof d?.name === 'string' ? d.name : ''))
        .filter((n) => n !== ''),
    )
    allow = candidate.filter((name) => registered.has(name))
  } else {
    allow = [...candidate]
  }
  try {
    service.restrict({ allow })
  } catch (error) {
    console.error(`[voidia] subtask: tools.restrict failed: ${formatUnknownError(error)}`)
  }
}

/**
 * 本地回环推理后端下，子会话默认采用 `'low'` 思考强度（`thinking.budget_tokens=384`），
 * 避免父+子会话串联超过单轮总时限；支持 `VOIDIA_SUBTASK_EFFORT=low|high|max|default|inherit` 覆盖。
 */
export function resolveSubtaskReasoningEffort(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = readVoidiaEnv(env, 'VOIDIA_SUBTASK_EFFORT')?.trim().toLowerCase()
  if (raw === 'default' || raw === 'inherit') return undefined
  if (raw === 'low' || raw === 'high' || raw === 'max') return raw
  return isLocalLoopbackBaseUrl(env.DEEPSEEK_BASE_URL) ? 'low' : undefined
}
