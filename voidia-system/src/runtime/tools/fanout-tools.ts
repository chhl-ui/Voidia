/**
 * Chat/Task 全档可用的轻量并发专才扇出工具 `voidia_fanout`（模型工具 #45）：
 *
 * 路径域收敛声明（严格遵守红线 #2）：
 * - 任何传入的 `contextFiles` 必须经过 `resolveWorkspacePath`（`isWithin(realpathBestEffort(...))`
 *   包含主工作区且排除 `protectedRoots` 与 `dataRoot`）；
 * - `researcher` 强制只读（`cwd = workspace`，工具白名单不含任何写/命令工具）；
 * - `coder` / `analyst` 写目录强制收敛在 `.voidia-subtask/fanout-<id>/` 隔离目录，绝不写入主工作区；
 * - `verifier` 走 `registerVerifierSession` 源码读隔离；只传入数值快照，禁用工具和上游交接。
 *
 * 编排与协作（2026-12-19）：
 * - 每个批次落一个持久 team run（`team-*`）与成员/黑板，供 `voidia_board_post/read` 共享发现与死胡同；
 * - 非 verifier 成员每步自动注入黑板摘要（沿用 `explore-board-*` 瞬态链），外部污点单调传染；
 * - `dependsOn` 按拓扑波次调度：上游完成才创建下游，并注入有界摘要 + 产物路径；
 * - `lastTurn.status !== 'completed'` 记 failed/cancelled，下游依赖 skipped 且不创建 agent。
 *
 * 安全不变量：
 * - 深度恒为 1：`authority.isSubagentSession(parentSid)` 为真时立即拒抛 `FORBIDDEN`；
 * - 污点单调传染：任一子会话结束后 `authority.isSessionTainted(childSid)` 为真，立即传染回父会话；
 * - 父任务预算归集：绑定了 `active` 父任务时，子会话用量归集至父任务并在超顶时联动中止。
 */
import { formatUnknownError } from '../../core/error-text.ts'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, statSync, type Dirent } from 'node:fs'
import { join } from 'node:path'
import type {
  BoardEntry,
  TeamBoard,
  TeamMemberStatus,
  TeamRunStatus,
} from '../../exploration/index.ts'
import { createUserMessage } from '../execution/user-message.ts'
import { resolveWorkspacePath, type Authority } from '../../authority/index.ts'
import type { CostArbiter } from '../../cost/arbiter.ts'
import type { Ledger, TaskId } from '../../ledger/index.ts'
import { assistantAfterSeq, resolveTurnTimeoutMs, waitIdle } from '../execution/agent-turn.ts'
import { acquireWorkerResources, type WorkerResourceLease } from '../execution/resource-broker.ts'
import type { LocalGpuMutex } from '../execution/gpu-mutex.ts'
import { ensureSubtaskDir, planSubtask, resolveSubtaskTimeoutMs, type SubtaskPlan } from '../workers/subtask.ts'
import { createWorkerAgent, type WorkerAgentHandle, type WorkerAgentsService } from '../workers/worker-agent.ts'
import {
  resolveProfileAllowedTools,
  resolveWorkerProfile,
  type WorkerProfileId,
} from '../workers/worker-profiles.ts'
import {
  blindMaterials, blindPrompt, captureCandidate, inputKey, inputSnapshots, verificationCoverage,
  type Candidate, type FanoutVerification,
} from './fanout-verification.ts'
import type { WorkerRouteRequest, WorkerRouteResolver } from '../workers/worker-routing.ts'

export type FanoutMode = 'parallel' | 'race'
export type FanoutItemStatus = 'completed' | 'failed' | 'cancelled' | 'timeout' | 'skipped'

export interface FanoutTaskSpec {
  id?: string
  profile: WorkerProfileId
  objective: string
  contextFiles?: readonly string[]
  independent?: boolean
  resultFile?: string
  route?: WorkerRouteRequest
  /** 上游任务 id 列表（仅 parallel 模式）；全部 completed 后本任务才会创建。 */
  dependsOn?: readonly string[]
}

export interface FanoutItemResult {
  id: string
  profile: WorkerProfileId
  routeTarget?: 'local' | 'cloud'
  model?: string
  status: FanoutItemStatus
  durationMs: number
  summary: string
  artifacts: string[]
  tainted: boolean
  dependsOn: string[]
  workDir?: string
  error?: string
}

export interface FanoutBatchResult {
  teamId: string
  mode: FanoutMode
  total: number
  completed: number
  failed: number
  skipped: number
  dedupedCount: number
  tainted: boolean
  boardCount: number
  boardEntries: BoardEntry[]
  verification: FanoutVerification[]
  verificationGap?: string
  results: FanoutItemResult[]
}

export interface FanoutToolRegistry {
  register(definition: unknown): () => void
}

export interface FanoutToolsDeps {
  ctx: { get(name: string): unknown }
  authority: Authority
  ledger: Ledger
  workspace: string
  dataRoot: string
  provider: string
  model: string
  resolveWorkerRoute?: WorkerRouteResolver
  onSessionRoute?: (sessionId: string, provider: string, model: string) => void
  arbiter?: CostArbiter
  gpuMutex?: LocalGpuMutex
  allowedTools?: readonly string[]
  parentTurnStartedAtMs?: (sessionId: string) => number | undefined
  isLocalBackend?: boolean
  summaryWaitMs?: number
  /** 专才编队持久黑板；未注入时退化为无黑板的一次性扇出（旧测试/降级路径）。 */
  teamBoard?: TeamBoard
}

export interface FanoutTools {
  names: readonly string[]
  isFanoutSession(sessionId: string): boolean
  /** 当前 fanout 会话是否应看到协作黑板工具（非 blind verifier）。 */
  isFanoutBoardSession(sessionId: string): boolean
  taskIdForSession(sessionId: string): TaskId | undefined
  hasActiveTask(taskId: TaskId): boolean
  abortTaskSessions(taskId: TaskId): number
  dispose(): void
}

const VALID_PROFILES: ReadonlySet<string> = new Set(['researcher', 'coder', 'analyst', 'verifier'])
const MAX_FANOUT_TASKS = 4
const MAX_SUMMARY_CHARS = 2_000
const MAX_UPSTREAM_CHARS = 1_200
const MAX_UPSTREAM_TOTAL_CHARS = 3_600
const MAX_ARTIFACTS = 24
const MAX_ARTIFACT_DEPTH = 4
const BOARD_RESULT_LIMIT = 20
const DEFAULT_SUMMARY_WAIT_MS = 10_000
const SKIP_ARTIFACT_DIRS: ReadonlySet<string> = new Set([
  '.git', 'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache',
])

interface ParsedFanoutTask {
  id: string
  profile: WorkerProfileId
  objective: string
  independent: boolean
  resultFile?: string
  resolvedContextFiles: string[]
  route?: WorkerRouteRequest
  dependsOn: string[]
}

interface FanoutPlan {
  tasks: ParsedFanoutTask[]
  waves: string[][]
  dedupedCount: number
}

function collectDirArtifacts(dir: string): string[] {
  const out: string[] = []
  const walk = (current: string, depth: number): void => {
    if (out.length >= MAX_ARTIFACTS || depth > MAX_ARTIFACT_DEPTH) return
    let entries: Dirent[]
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    const sorted = [...entries].sort((a, b) => String(a.name).localeCompare(String(b.name)))
    for (const ent of sorted) {
      if (out.length >= MAX_ARTIFACTS) break
      if (ent.isSymbolicLink()) continue
      const full = join(current, ent.name)
      if (ent.isDirectory()) {
        if (SKIP_ARTIFACT_DIRS.has(ent.name)) continue
        walk(full, depth + 1)
        continue
      }
      if (!ent.isFile()) continue
      try {
        if (statSync(full).size > 0) out.push(full)
      } catch { /* 文件被并发清理时跳过 */ }
    }
  }
  walk(dir, 0)
  return out
}

function sanitizeTaskId(raw: unknown, index: number): string {
  if (typeof raw !== 'string' || raw.trim() === '') return `f${index + 1}`
  const clean = raw.trim().replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 24)
  return clean === '' ? `f${index + 1}` : clean
}

function sanitizeDepId(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.trim().replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 24)
}

function normalizeFanoutTasks(
  rawTasks: unknown[],
  mode: FanoutMode,
  resolveContextFiles: (paths: readonly string[]) => string[],
  versions: (paths: string[]) => string | undefined,
): FanoutPlan {
  if (rawTasks.length === 0) throw new Error('prts: tasks 必须是非空数组（1..4 项）')
  if (rawTasks.length > MAX_FANOUT_TASKS) {
    throw new Error(`prts: tasks 最多 ${MAX_FANOUT_TASKS} 项（收到 ${rawTasks.length} 项）`)
  }
  const parsed: ParsedFanoutTask[] = []
  const seenIds = new Set<string>()
  for (let i = 0; i < rawTasks.length; i += 1) {
    const raw = rawTasks[i] as Record<string, unknown> | undefined
    if (!raw || typeof raw !== 'object') throw new Error(`prts: tasks[${i}] 必须是对象`)
    const profileRaw = typeof raw.profile === 'string' ? raw.profile.trim() : ''
    if (!VALID_PROFILES.has(profileRaw)) throw new Error(`prts: 非法专才角色 '${profileRaw}'`)
    const objective = typeof raw.objective === 'string' ? raw.objective.trim() : ''
    if (objective === '') throw new Error('prts: fanout 子任务 objective 不能为空')
    const id = sanitizeTaskId(raw.id, i)
    if (seenIds.has(id)) throw new Error(`prts: fanout 任务 id 重复：'${id}'（id 必须唯一且只含字母数字/_-）`)
    seenIds.add(id)
    const contextFiles = raw.contextFiles ?? []
    if (!Array.isArray(contextFiles) || contextFiles.some(f => typeof f !== 'string' || !f.trim())) {
      throw Error('fanout contextFiles 必须是非空路径数组')
    }
    const resolvedContextFiles = resolveContextFiles(contextFiles)
    if (raw.independent !== undefined && typeof raw.independent !== 'boolean') throw Error('invalid independent')
    const resultFile = raw.resultFile
    if (resultFile !== undefined && ((profileRaw !== 'coder' && profileRaw !== 'analyst') ||
      typeof resultFile !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,114}\.json$/i.test(resultFile))) {
      throw Error('resultFile 必须是产出成员工作目录下的单个 JSON 文件名')
    }
    const route = raw.route
    if (route !== undefined && route !== 'local' && route !== 'cloud' && route !== 'auto') throw Error('invalid route')
    const dependsRaw = raw.dependsOn
    if (dependsRaw !== undefined && !Array.isArray(dependsRaw)) {
      throw new Error(`prts: tasks[${i}].dependsOn 必须是任务 id 字符串数组`)
    }
    const dependsOn: string[] = []
    for (const dep of Array.isArray(dependsRaw) ? dependsRaw : []) {
      if (typeof dep !== 'string' || dep.trim() === '') {
        throw new Error(`prts: tasks[${i}].dependsOn 必须是任务 id 字符串数组`)
      }
      const clean = sanitizeDepId(dep)
      if (clean === '') throw new Error(`prts: tasks[${i}].dependsOn 含非法任务 id`)
      dependsOn.push(clean)
    }
    parsed.push({
      id,
      profile: profileRaw as WorkerProfileId,
      objective,
      independent: raw.independent === true,
      ...(resultFile === undefined ? {} : { resultFile }),
      resolvedContextFiles,
      ...(route === undefined ? {} : { route }),
      dependsOn,
    })
  }

  const kept: ParsedFanoutTask[] = []
  const byKey = new Map<string, ParsedFanoutTask>()
  const alias = new Map<string, string>()
  let dedupedCount = 0
  for (const task of parsed) {
    // 路径和内容版本同时相同才可复用。保留顺序、大小写、显式路由及独立尝试。
    const input = versions(task.resolvedContextFiles)
    const unique = mode === 'race' || task.independent || task.profile === 'verifier' || input === undefined
    const key = JSON.stringify([task.profile, task.objective, task.route, task.resultFile,
      task.resolvedContextFiles, input, task.dependsOn])
    const previous = byKey.get(key)
    if (unique || !previous) {
      if (!unique) byKey.set(key, task)
      kept.push(task)
      continue
    }
    alias.set(task.id, previous.id)
    dedupedCount += 1
  }
  const resolveAlias = (id: string): string => {
    let current = id
    for (let guard = 0; guard <= parsed.length; guard += 1) {
      const next = alias.get(current)
      if (next === undefined) return current
      current = next
    }
    return current
  }
  for (const task of kept) task.dependsOn = [...new Set(task.dependsOn.map(resolveAlias))]
  const byId = new Map(kept.map((task) => [task.id, task]))
  for (const task of kept) {
    for (const dep of task.dependsOn) {
      if (dep === task.id) throw new Error(`prts: 任务 ${task.id} 不能依赖自身`)
      if (!byId.has(dep)) throw new Error(`prts: 任务 ${task.id} 的 dependsOn 引用了不存在的任务 '${dep}'`)
    }
  }
  if (mode === 'race' && kept.some((task) => task.dependsOn.length > 0)) {
    throw new Error('prts: mode="race" 不支持 dependsOn；竞速任务必须互相独立，分阶段编排请用 mode="parallel"')
  }

  const indexOf = new Map(kept.map((task, i) => [task.id, i]))
  const indegree = new Map(kept.map((task) => [task.id, task.dependsOn.length]))
  const children = new Map<string, string[]>(kept.map((task) => [task.id, []]))
  for (const task of kept) {
    for (const dep of task.dependsOn) children.get(dep)!.push(task.id)
  }
  let ready = kept.filter((task) => (indegree.get(task.id) ?? 0) === 0).map((task) => task.id)
  const waves: string[][] = []
  while (ready.length > 0) {
    const wave = [...ready].sort((a, b) => (indexOf.get(a) ?? 0) - (indexOf.get(b) ?? 0))
    waves.push(wave)
    const next: string[] = []
    for (const id of wave) {
      for (const child of children.get(id) ?? []) {
        const left = (indegree.get(child) ?? 0) - 1
        indegree.set(child, left)
        if (left === 0) next.push(child)
      }
    }
    ready = next
  }
  if (waves.reduce((sum, wave) => sum + wave.length, 0) !== kept.length) {
    throw new Error('prts: fanout 任务 dependsOn 存在环（cycle），请检查依赖方向')
  }
  return { tasks: kept, waves, dedupedCount }
}

function clipText(text: string, maxChars: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= maxChars) return trimmed
  return `${trimmed.slice(0, Math.max(0, maxChars - 1))}…`
}

function buildFanoutPrompt(args: {
  workspace: string
  workDir: string
  profileId: WorkerProfileId
  guidance: string
  objective: string
  contextFiles: readonly string[]
  timeoutMs: number
  teamId: string
  boardEnabled: boolean
  upstream: readonly FanoutItemResult[]
}): string {
  const lines = [
    `[专才并行子任务 · ${args.profileId}]`,
    `编队单(teamId): ${args.teamId}`,
    `主工作区(只读参考): ${args.workspace}`,
    args.profileId === 'researcher'
      ? `工作目录(只读): ${args.workspace}`
      : `你的隔离可写目录(cwd): ${args.workDir}`,
    `执行预算: 约 ${Math.max(1, Math.ceil(args.timeoutMs / 1000))} 秒，请直奔重点并给出简洁结构化结论。`,
    `角色约束: ${args.guidance}`,
  ]
  if (args.contextFiles.length > 0) {
    lines.push('参考文件(只读):')
    for (const f of args.contextFiles) lines.push(`- ${f}`)
  }
  if (args.boardEnabled) {
    lines.push(
      '',
      '[协作黑板 · 与同批同伴共享结论，不写闲聊]',
      '- 用 voidia_board_post 写 finding / dead_end / artifact_candidate / hypothesis（正文 <=500 字）；finding/artifact_candidate 必须带工作区内真实文件的绝对路径 evidenceRefs，无法给出时写 hypothesis/dead_end。',
      '- 用 voidia_board_read 查看同伴新发现；宿主会在每步自动注入最新黑板摘要，切勿空等或反复轮询。',
      '- 只写可复核的结论、死胡同与候选产物路径；读到的 [external] 条目会单调污染本会话。',
    )
  }
  if (args.upstream.length > 0) {
    lines.push('', '[上游已交付 · 仅供引用，自述未经独立核验]')
    let budget = MAX_UPSTREAM_TOTAL_CHARS
    for (const up of args.upstream) {
      const summary = budget > 0
        ? clipText(up.summary || '（无摘要）', Math.min(MAX_UPSTREAM_CHARS, budget))
        : '（上游摘要预算已用尽，请读产物）'
      budget -= summary.length
      lines.push(`- ${up.id} (${up.profile}, status=${up.status}): ${summary}`)
      if (up.artifacts.length > 0) lines.push(`  产物: ${up.artifacts.join(', ')}`)
    }
  }
  lines.push('', '[任务要求]', args.objective)
  return lines.join('\n')
}

function resolveBatchStatus(results: readonly FanoutItemResult[], mode: FanoutMode): TeamRunStatus {
  if (results.length === 0) return 'failed'
  if (results.every((r) => r.status === 'completed')) return 'completed'
  if (results.some((r) => r.status === 'completed')) {
    if (mode === 'race' && results.every((r) => r.status === 'completed' || r.status === 'cancelled')) {
      return 'completed'
    }
    return 'partial'
  }
  if (results.every((r) => r.status === 'cancelled' || r.status === 'skipped')) return 'cancelled'
  if (results.every((r) => r.status === 'timeout' || r.status === 'skipped')) return 'timeout'
  return 'failed'
}

export function createFanoutTools(
  tools: FanoutToolRegistry,
  deps: FanoutToolsDeps,
): FanoutTools {
  const names: string[] = []
  const disposers: Array<() => void> = []
  const activeSessions = new Set<string>()
  const boardSessions = new Set<string>()
  const sessionToTaskId = new Map<string, TaskId>()
  const sessionAbort = new Map<string, AbortController>()

  const reg = (def: Record<string, unknown> & { name: string }): void => {
    disposers.push(tools.register({
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args: unknown, r: unknown): { type: 'text'; text: string }[] => [
          { type: 'text', text: typeof r === 'string' ? r : JSON.stringify(r) },
        ],
      },
      ...def,
    }))
    names.push(def.name)
  }

  reg({
    name: 'voidia_fanout',
    description:
      '轻量并行专才编队（≤4 成员，parallel/race；角色：researcher/analyst/coder/verifier；仅主会话可用）。'
      + '可选 dependsOn 按波次交接上游摘要与产物；非盲验成员通过 voidia_board_post/read 共享黑板。',
    parameters: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['parallel', 'race'],
          description: 'parallel（默认）或 race；race 不支持 dependsOn',
        },
        timeoutMs: {
          type: 'number',
          description: '整批总超时 ms',
        },
        tasks: {
          type: 'array',
          description: '1..4 个子任务；id 缺省为 f1..fN，相同职责、目标、输入版本、依赖与路由才去重。盲验仅接收显式纯数值 JSON 或无表头 CSV/TSV/TXT，直接依赖产出成员',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              profile: { type: 'string', enum: ['researcher', 'coder', 'analyst', 'verifier'] },
              objective: { type: 'string' },
              contextFiles: { type: 'array', items: { type: 'string' } },
              independent: { type: 'boolean', description: '保留独立执行次数，不复用同项结果' },
              resultFile: { type: 'string', description: 'coder/analyst 数值交付文件名，如 value.json。与同输入的 verifier 独立结果精确比较' },
              route: { type: 'string', enum: ['auto', 'local', 'cloud'] },
              dependsOn: { type: 'array', items: { type: 'string' } },
            },
            required: ['profile', 'objective'],
          },
        },
      },
      required: ['tasks'],
      additionalProperties: false,
    },
    execute: async (args: unknown, exec: unknown) => {
      const parentSid = String((exec as { agent?: { session?: { id?: unknown } } } | undefined)?.agent?.session?.id ?? '').trim()
      if (parentSid === '') {
        throw new Error('prts: voidia_fanout 无法确定当前会话')
      }
      if (deps.authority.isSubagentSession(parentSid)) {
        throw new Error('FORBIDDEN: 子会话禁止调用 voidia_fanout（委托深度上限为 1）')
      }

      const a = (args ?? {}) as { mode?: unknown; timeoutMs?: unknown; tasks?: unknown }
      if (!Array.isArray(a.tasks) || a.tasks.length === 0) {
        throw new Error('prts: tasks 必须是非空数组（1..4 项）')
      }
      const mode: FanoutMode = a.mode === 'race' ? 'race' : 'parallel'
      const protectedRoots = [...deps.authority.protectedRootPaths(), deps.dataRoot]
      const plan = normalizeFanoutTasks(a.tasks, mode, (paths) => paths.map((p) => resolveWorkspacePath(p, {
        workspace: deps.workspace,
        protectedRoots,
        paramName: 'contextFiles',
        label: 'fanout 参考文件',
      })), paths => {
        const files = inputSnapshots(deps, parentSid, paths)
        return files && inputKey(files)
      })
      for (const spec of plan.tasks) {
        if (spec.profile === 'verifier') blindMaterials(deps, inputSnapshots(deps, parentSid, spec.resolvedContextFiles))
      }
      const candidates = new Map<string, Candidate>()
      const blindInputs = new Map<string, string>()

      const agents = deps.ctx.get('agents') as WorkerAgentsService | undefined
      if (agents === undefined) {
        throw new Error('voidia_fanout: agents service unavailable')
      }

      const boundTask = deps.ledger.taskForSession(parentSid)
      const parentTaskId = boundTask !== undefined && boundTask.phase === 'active' ? boundTask.id : undefined
      const effectiveTimeoutMs = resolveSubtaskTimeoutMs({
        explicitTimeoutMs: typeof a.timeoutMs === 'number' && Number.isFinite(a.timeoutMs) && a.timeoutMs > 0
          ? Math.floor(a.timeoutMs)
          : undefined,
        parentTurnStartedAtMs: deps.parentTurnStartedAtMs?.(parentSid),
        parentTurnTimeoutMs: resolveTurnTimeoutMs(),
      })

      const teamId = `team-${randomUUID().replace(/-/g, '').slice(0, 10)}`
      const batchSuffix = randomUUID().replace(/-/g, '').slice(0, 8)
      const plans = new Map<string, SubtaskPlan>(plan.tasks.map((task) => [
        task.id,
        planSubtask(deps.workspace, `fanout-${task.id}-${batchSuffix}`),
      ]))
      const teamBoard = deps.teamBoard
      if (teamBoard !== undefined) {
        teamBoard.beginRun({
          teamId,
          ...(parentTaskId === undefined ? {} : { taskId: parentTaskId }),
          parentSessionId: parentSid,
          mode,
          goal: plan.tasks.map((t) => t.objective).join(' | ').slice(0, 500),
        })
        for (const task of plan.tasks) {
          const p = plans.get(task.id)!
          teamBoard.registerMember({
            teamId,
            memberId: task.id,
            sessionId: p.sessionId,
            profile: task.profile,
            objective: task.objective,
            dependsOn: task.dependsOn,
            workDir: p.dir,
          })
        }
      }

      const batchAbort = new AbortController()
      const wallDeadlineMs = Date.now() + effectiveTimeoutMs
      let batchTainted = false
      let raceWinnerSettled = false
      const summaryWaitMs = deps.summaryWaitMs ?? DEFAULT_SUMMARY_WAIT_MS
      let computedStatus: TeamRunStatus = 'failed'

      const runOne = async (
        spec: ParsedFanoutTask,
        upstream: readonly FanoutItemResult[],
      ): Promise<FanoutItemResult> => {
        const startedAtMs = Date.now()
        const planTask = plans.get(spec.id)!
        const profileDef = resolveWorkerProfile({ profile: spec.profile })
        const roleForRouting = spec.profile === 'researcher'
          ? 'scout'
          : spec.profile === 'verifier' ? 'verify' : 'deep'
        const resolvedRoute = deps.resolveWorkerRoute !== undefined
          ? deps.resolveWorkerRoute({
              profile: spec.profile,
              role: roleForRouting,
              requestedRoute: spec.route,
              concurrencyHint: plan.tasks.length,
            })
          : {
              target: (deps.isLocalBackend === true ? 'local' : 'cloud') as 'local' | 'cloud',
              provider: deps.provider,
              model: deps.model,
              isLocal: deps.isLocalBackend === true,
              reason: 'fanout-default',
            }

        const itemAbort = new AbortController()
        const onBatchAbort = (): void => { itemAbort.abort(batchAbort.signal.reason) }
        if (batchAbort.signal.aborted) itemAbort.abort(batchAbort.signal.reason)
        else batchAbort.signal.addEventListener('abort', onBatchAbort, { once: true })

        let lease: WorkerResourceLease | undefined
        let handle: WorkerAgentHandle | undefined
        let registered = false
        let itemTainted = false
        let finalResult: FanoutItemResult | undefined

        const baseResult = (overrides: Partial<FanoutItemResult> & { status: FanoutItemStatus }): FanoutItemResult => ({
          id: spec.id,
          profile: spec.profile,
          routeTarget: resolvedRoute.target,
          model: resolvedRoute.model,
          durationMs: Date.now() - startedAtMs,
          summary: '',
          artifacts: [],
          tainted: false,
          dependsOn: [...spec.dependsOn],
          workDir: planTask.dir,
          ...overrides,
        })
        const done = (overrides: Partial<FanoutItemResult> & { status: FanoutItemStatus }): FanoutItemResult => {
          finalResult = baseResult(overrides)
          return finalResult
        }

        try {
          if (spec.profile === 'researcher') {
            mkdirSync(planTask.dir, { recursive: true })
          } else {
            ensureSubtaskDir(planTask)
          }

          const blind = spec.profile === 'verifier'
          if (blind) {
            deps.authority.registerVerifierSession(planTask.sessionId, {
              workDir: planTask.dir,
              allowReadPaths: [planTask.dir],
              denyReadPaths: upstream.flatMap(item => item.workDir ? [item.workDir] : []),
              parentSession: parentSid,
            })
          } else {
            deps.authority.registerSessionRoots(planTask.sessionId, [planTask.dir], parentSid)
          }
          registered = true
          activeSessions.add(planTask.sessionId)
          if (spec.profile !== 'verifier') boardSessions.add(planTask.sessionId)
          sessionAbort.set(planTask.sessionId, itemAbort)
          if (parentTaskId !== undefined) sessionToTaskId.set(planTask.sessionId, parentTaskId)
          const taintSources: string[] = []
          if (deps.authority.isSessionTainted(parentSid)) taintSources.push('parent')
          if (upstream.some((up) => up.tainted)) taintSources.push('upstream')
          if (taintSources.length > 0) {
            deps.authority.markSessionTainted(planTask.sessionId, {
              source: `fanout-inherited:${taintSources.join('+')}`,
              note: 'subagent inherits external taint from parent or upstream result',
            })
          }
          teamBoard?.updateMember(teamId, spec.id, {
            status: 'running',
            routeTarget: resolvedRoute.target,
            model: resolvedRoute.model,
            startedAtMs,
          })

          const shouldUseGpu = deps.resolveWorkerRoute !== undefined
            ? (resolvedRoute.isLocal && deps.gpuMutex !== undefined)
            : (deps.gpuMutex !== undefined)
          const resAcq = await acquireWorkerResources({
            ...(shouldUseGpu ? { gpuMutex: deps.gpuMutex } : {}),
            ...(deps.arbiter === undefined ? {} : { arbiter: deps.arbiter }),
            lane: 'background-task',
            label: `fanout:${spec.id}`,
            signal: itemAbort.signal,
            wallDeadlineMs,
          })
          if (!resAcq.ok) {
            return done({
              status: resAcq.kind === 'wall-clock-exceeded' ? 'timeout' : 'cancelled',
              error: resAcq.message,
            })
          }
          lease = resAcq.lease

          if (itemAbort.signal.aborted) {
            return done({ status: 'cancelled', error: 'fanout batch aborted' })
          }

          const inputs = (blind || spec.resultFile) ? inputSnapshots(deps, parentSid, spec.resolvedContextFiles) : undefined
          const materials = blind ? blindMaterials(deps, inputs) : undefined
          if (deps.authority.isSessionLocalOnly(parentSid) || deps.authority.isTaskLocalOnly(parentTaskId)) {
            deps.authority.markSessionLocalOnly(planTask.sessionId, { source: 'fanout-parent' })
          }
          if (deps.authority.isSessionLocalOnly(planTask.sessionId) && !resolvedRoute.isLocal) {
            return done({status: 'failed', error: 'local-only: 需要本机执行'})
          }
          const allowedTools = blind ? [] : resolveProfileAllowedTools(profileDef, deps.allowedTools)
          handle = await createWorkerAgent({
            agents,
            sessionId: planTask.sessionId,
            cwd: spec.profile === 'researcher' ? deps.workspace : planTask.dir,
            parentSessionId: parentSid,
            provider: resolvedRoute.provider,
            model: resolvedRoute.model,
            allowedTools,
            ...(blind ? { blindFanout: true } : {}),
            role: roleForRouting,
            profile: spec.profile,
            ...(resolvedRoute.reasoningEffort === undefined ? {} : { reasoningEffort: resolvedRoute.reasoningEffort }),
            ...(deps.onSessionRoute === undefined ? {} : { onSessionRoute: deps.onSessionRoute }),
          })

          const prompt = materials !== undefined ? blindPrompt(spec.objective, spec.dependsOn, materials) : buildFanoutPrompt({
            workspace: deps.workspace,
            workDir: planTask.dir,
            profileId: spec.profile,
            guidance: profileDef.systemGuidance,
            objective: spec.objective + (spec.resultFile
              ? '\n将独立核对的数值或数值数组以纯 JSON 写入工作目录的 ' + spec.resultFile : ''),
            contextFiles: spec.resolvedContextFiles,
            timeoutMs: Math.max(5_000, wallDeadlineMs - Date.now()),
            teamId,
            boardEnabled: teamBoard !== undefined && spec.profile !== 'verifier',
            upstream,
          })
          await Promise.resolve(handle.agent.followup(createUserMessage({
            content: [{ type: 'text', text: prompt }],
            source: { kind: 'user' },
          })))

          const waitMs = Math.max(1_000, wallDeadlineMs - Date.now())
          const settled = await waitIdle(handle.agent, waitMs, undefined, itemAbort.signal)
          if (itemAbort.signal.aborted) {
            try { handle.agent.cancel?.({ kind: 'system' }) } catch { /* ignore */ }
            return done({ status: 'cancelled', error: itemAbort.signal.reason instanceof Error ? itemAbort.signal.reason.message : 'fanout aborted' })
          }
          if (!settled) {
            try { handle.agent.cancel?.({ kind: 'system' }) } catch { /* ignore */ }
            return done({
              status: 'timeout',
              error: 'fanout worker did not settle before deadline',
            })
          }

          const receipt = handle.agent.lastTurn
          if (receipt !== undefined && receipt.status !== 'completed') {
            const status: FanoutItemStatus = receipt.status === 'interrupted' ? 'cancelled' : 'failed'
            return done({
              status,
              summary: receipt.text?.trim().slice(0, MAX_SUMMARY_CHARS) ?? '',
              error: `worker-${receipt.status}: ${receipt.reason ?? receipt.status}`,
              artifacts: spec.profile === 'researcher' ? [] : collectDirArtifacts(planTask.dir),
            })
          }

          let summary = (receipt?.text ?? '').trim().slice(0, MAX_SUMMARY_CHARS)
          if (summary === '') {
            const deadline = Date.now() + Math.min(summaryWaitMs, 5_000)
            let lastSeq = -1
            let quietTicks = 0
            while (Date.now() < deadline) {
              const read = assistantAfterSeq(deps.dataRoot, planTask.sessionId, 0)
              if (read.text.trim() !== '') {
                summary = read.text.trim().slice(0, MAX_SUMMARY_CHARS)
                break
              }
              if (read.seq > 0) {
                if (read.seq === lastSeq) quietTicks += 1
                else { quietTicks = 0; lastSeq = read.seq }
                if (quietTicks >= 8) break
              }
              await new Promise((r) => setTimeout(r, 25))
            }
          }

          itemTainted = deps.authority.isSessionTainted(planTask.sessionId)
          if (itemTainted) {
            batchTainted = true
            deps.authority.markSessionTainted(parentSid, { source: `fanout:${spec.id}` })
          }

          const artifacts = spec.profile === 'researcher' ? [] : collectDirArtifacts(planTask.dir)
          if (spec.resultFile) {
            const candidate = captureCandidate(deps, parentSid, planTask.dir, spec.resultFile, artifacts, inputs)
            if (candidate) candidates.set(spec.id, candidate)
          }
          if (blind && inputs && receipt?.status === 'completed' && receipt.text?.trim() === summary) {
            blindInputs.set(spec.id, inputKey(inputs))
          }
          if (mode === 'race' && !raceWinnerSettled) {
            raceWinnerSettled = true
            batchAbort.abort(new Error(`race-winner:${spec.id}`))
          }
          return done({ status: 'completed', summary, artifacts, tainted: itemTainted })
        } catch (error) {
          return done({
            status: itemAbort.signal.aborted ? 'cancelled' : 'failed',
            error: formatUnknownError(error),
            ...(itemTainted ? { tainted: true } : {}),
          })
        } finally {
          batchAbort.signal.removeEventListener('abort', onBatchAbort)
          if (handle !== undefined) {
            try { await handle.dispose() } catch { /* ignore */ }
          }
          lease?.release()
          activeSessions.delete(planTask.sessionId)
          boardSessions.delete(planTask.sessionId)
          sessionAbort.delete(planTask.sessionId)
          sessionToTaskId.delete(planTask.sessionId)
          if (registered) {
            try {
              if (deps.authority.isSessionTainted(planTask.sessionId)) {
                itemTainted = true
                batchTainted = true
                deps.authority.markSessionTainted(parentSid, { source: `fanout:${spec.id}` })
              }
              deps.authority.releaseSession(planTask.sessionId)
            } catch { /* ignore */ }
          }
          const final = finalResult ?? baseResult({
            status: itemAbort.signal.aborted ? 'cancelled' : 'failed',
            error: 'fanout worker ended without a result',
          })
          if (itemTainted) final.tainted = true
          if (teamBoard !== undefined) {
            try {
              teamBoard.updateMember(teamId, spec.id, {
                status: final.status as TeamMemberStatus,
                ...(final.routeTarget === undefined ? {} : { routeTarget: final.routeTarget }),
                ...(final.model === undefined ? {} : { model: final.model }),
                summary: final.summary,
                ...(final.error === undefined ? {} : { error: final.error }),
                artifacts: final.artifacts,
                durationMs: final.durationMs,
                finishedAtMs: Date.now(),
              })
            } catch { /* 状态回写失败不掩盖子任务结果 */ }
          }
        }
      }

      try {
        const resultsById = new Map<string, FanoutItemResult>()
        for (const wave of plan.waves) {
          const runnable: ParsedFanoutTask[] = []
          for (const id of wave) {
            const spec = plan.tasks.find((task) => task.id === id)!
            const failedDeps = spec.dependsOn.filter((dep) => resultsById.get(dep)?.status !== 'completed')
            if (failedDeps.length > 0) {
              const planTask = plans.get(id)!
              const skipped: FanoutItemResult = {
                id,
                profile: spec.profile,
                status: 'skipped',
                durationMs: 0,
                summary: '',
                artifacts: [],
                tainted: false,
                dependsOn: [...spec.dependsOn],
                workDir: planTask.dir,
                error: `upstream-not-completed:${failedDeps.join(',')}`,
              }
              resultsById.set(id, skipped)
              teamBoard?.updateMember(teamId, id, {
                status: 'skipped',
                error: skipped.error,
                summary: '',
                artifacts: [],
                durationMs: 0,
                finishedAtMs: Date.now(),
              })
              continue
            }
            runnable.push(spec)
          }
          if (runnable.length === 0) continue
          const waveResults = await Promise.all(runnable.map((spec) => runOne(
            spec,
            spec.dependsOn.map((dep) => resultsById.get(dep)!).filter(Boolean),
          )))
          for (const result of waveResults) resultsById.set(result.id, result)
        }
        const results = plan.tasks.map((task) => resultsById.get(task.id)!).filter(Boolean)
        computedStatus = resolveBatchStatus(results, mode)

        let boardEntries: BoardEntry[] = []
        let boardCount = 0
        if (teamBoard !== undefined) {
          try {
            const boardRead = teamBoard.read({
              runId: teamId,
              readerSessionId: parentSid,
              limit: BOARD_RESULT_LIMIT,
              tail: true,
            })
            boardEntries = boardRead.entries
            boardCount = teamBoard.count(teamId)
            if (boardRead.tainted) {
              batchTainted = true
              deps.authority.markSessionTainted(parentSid, { source: `fanout-board:${teamId}` })
            }
          } catch { /* 黑板读取失败不抹掉已完成的子任务回执 */ }
        }

        const verification = verificationCoverage(deps, parentSid, results, candidates, blindInputs)
        const gaps = verification.filter(item => item.status !== 'passed')
        const verificationGap = gaps.length
          ? 'verifier 核验缺口：' + gaps.map(g => g.id + ' [' + g.status + '] ' + g.reason).join('，')
          : undefined

        const response: FanoutBatchResult = {
          verification,
          teamId,
          mode,
          total: results.length,
          completed: results.filter((r) => r.status === 'completed').length,
          failed: results.filter((r) => r.status === 'failed' || r.status === 'timeout').length,
          skipped: results.filter((r) => r.status === 'skipped').length,
          dedupedCount: plan.dedupedCount,
          tainted: batchTainted || deps.authority.isSessionTainted(parentSid),
          boardCount,
          boardEntries,
          ...(verificationGap === undefined ? {} : { verificationGap }),
          results,
        }
        return response
      } finally {
        if (teamBoard !== undefined) {
          try { teamBoard.finishRun(teamId, computedStatus) } catch { /* 收尾失败不掩盖主结果 */ }
        }
      }
    },
  })

  return {
    names,
    isFanoutSession: (sid) => activeSessions.has(sid),
    isFanoutBoardSession: (sid) => boardSessions.has(sid),
    taskIdForSession: (sid) => sessionToTaskId.get(sid),
    hasActiveTask(taskId: TaskId): boolean {
      for (const [sid, tid] of sessionToTaskId) {
        if (tid === taskId && activeSessions.has(sid)) return true
      }
      return false
    },
    abortTaskSessions(taskId: TaskId): number {
      let count = 0
      for (const [sid, tid] of sessionToTaskId) {
        if (tid !== taskId) continue
        const ac = sessionAbort.get(sid)
        if (ac !== undefined && !ac.signal.aborted) {
          ac.abort(new Error(`task ${taskId} aborted`))
          count += 1
        }
      }
      return count
    },
    dispose(): void {
      for (const ac of sessionAbort.values()) {
        try { ac.abort(new Error('fanout-tools disposed')) } catch { /* ignore */ }
      }
      for (const off of disposers.splice(0)) {
        try { off() } catch { /* ignore */ }
      }
      names.length = 0
    },
  }
}
