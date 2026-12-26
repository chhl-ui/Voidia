/**
 * 可编程的单题全运行时端到端评估器（RSI Stage 1，设计稿 §3.4）。
 *
 * 从 `scripts/verify-task-e2e.mjs` 抽出，供 `voidia evolve run` 通过 `SampleEvaluator`
 * 契约驱动 `runEvolutionGate`。脚本本身不动，保持独立。
 *
 * 纪律：
 * - 每题独立临时 `dataRoot` + `workspace`；**拒绝**落在 `C:\prts-data` / `C:\prts-workspace`
 *   下的任何路径（L0 数据隔离）；
 * - 冻结集 `contentSha256` 不匹配直接抛错（评测器与数据集属 L0，只读哈希锁）；
 * - `deepseek` 付费后端必须显式 `allowPaid: true`，否则拒绝（不得自动烧 API 额度）；
 * - 本地后端传入 `gpuMutex` 时用后台租约包裹，前台忙碌时让路。
 *
 * 注意：评估会改写进程级 `process.env`（VOIDIA_CLOCK 等），与脚本一致；
 * 因此同一进程内按串行使用。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { isWithin, realpathBestEffort } from '../authority/index.ts'
import { runChat } from '../cli/chat.ts'
import { loadApiKey } from '../cli/secret.ts'
import { openCoreDb } from '../core/init.ts'
import { priceOf, resolveActiveModelPrice } from '../cost/index.ts'
import { Ledger } from '../ledger/index.ts'
import { profileEnv, resolveProfile } from '../runtime/providers/model-profile.ts'
import { startRuntime } from '../runtime/start.ts'
import { isSandboxDenial } from '../runtime/execution/tool-denial.ts'
import { resolveToolProfileMode } from '../runtime/execution/tool-profile.ts'
import { evaluateRunnerPreflight, runnerTaskState } from './experiment-preflight.ts'
import {
  computeReworkCount,
  extractErrorCode,
  type EpisodeRecord,
  type EpisodeStore,
  type EpisodeToolTrace,
} from '../runtime/evolution/episode-recorder.ts'
import type { LocalGpuMutex } from '../runtime/execution/gpu-mutex.ts'
import { MetaAssetGraph, type MetaAssetProposal } from '../skills/meta-graph.ts'
import type {
  ExplorationBoardEntryTelemetry,
  ExplorationEvidenceArtifactTelemetry,
  ExplorationBranchTimingTelemetry,
  ExplorationBranchToolCallTelemetry,
  ExplorationBranchUsageTelemetry,
  ExplorationBudgetTelemetry,
} from './exploration-telemetry.ts'
import { evaluateBatch2TaskOutcome, materializeBatch2Fixtures, sha256File } from './task-e2e-batch2-verifier.ts'
import { evaluateDeclarativeTaskOutcome, materializeDeclarativeFixtures } from './task-e2e-declarative-verifier.ts'
import { evaluateTaskOutcome, materializeTaskFixtures } from './task-e2e-verifier.ts'
import { readVoidiaEnv, resolveVoidiaDir } from '../core/env-compat.ts'

export type E2EBackend = 'deepseek' | 'local' | 'scripted'
export type E2ESandbox = 'local' | 'appcontainer'

export interface LoadedFrozenDataset {
  path: string
  frozen: any
  isBatch2: boolean
  isDeclarative: boolean
  isSealed: boolean
  contentSha256: string
  tasks: Map<string, any>
}

const PROTECTED_PREFIXES = ['c:\\voidia-data', 'c:\\voidia-workspace', 'c:\\prts-data', 'c:\\prts-workspace']

/** 拒绝落在受保护数据根/真实工作区下的路径（大小写与分隔符无关）。 */
export function assertNotProtectedPath(p: string): void {
  const norm = resolve(p).replace(/\//g, '\\').toLowerCase()
  for (const prefix of PROTECTED_PREFIXES) {
    if (norm === prefix || norm.startsWith(`${prefix}\\`)) {
      throw new Error(`refusing to use protected path: ${p}`)
    }
  }
}

/** 加载冻结集并校验 contentSha256（不匹配直接抛错）。 */
export function loadFrozenDataset(frozenPath: string): LoadedFrozenDataset {
  const path = resolve(frozenPath)
  const frozen = JSON.parse(readFileSync(path, 'utf8'))
  const actual = createHash('sha256').update(JSON.stringify(frozen.tasks)).digest('hex')
  if (actual !== frozen.contentSha256) {
    throw new Error(`frozen dataset contentSha256 mismatch: ${actual} !== ${String(frozen.contentSha256)} (${path})`)
  }
  const tasks = new Map<string, any>()
  for (const t of frozen.tasks as any[]) tasks.set(String(t.id), t)
  const schema = String(frozen.schemaVersion ?? '')
  return {
    path, frozen,
    isBatch2: schema === 'task-e2e-batch2-v1',
    isDeclarative:
      schema === 'task-e2e-batch3-v1'
      || schema === 'task-e2e-pool-c-sealed-v1'
      || schema === 'exploration-ab-v1',
    isSealed: schema === 'task-e2e-pool-c-sealed-v1' || frozen.sealed === true,
    contentSha256: frozen.contentSha256, tasks,
  }
}

export interface E2EEnvironment {
  credentials: Record<string, string>
  modelLabel: string
  profileId: string
}

/** 与脚本一致的进程级环境收敛（关后台噪音、选沙箱与模型后端）。 */
function configureE2EEnvironment(opts: {
  backend: E2EBackend
  sandbox: E2ESandbox
  allowPaid?: boolean
}): E2EEnvironment {
  process.env.VOIDIA_CLOCK = 'off'
  process.env.VOIDIA_DISTILL_ON_EXIT = '0'
  process.env.VOIDIA_CONSOLIDATE = 'off'
  process.env.VOIDIA_EMBED = '0'
  process.env.VOIDIA_RERANK = '0'
  process.env.VOIDIA_SANDBOX_BACKEND = opts.sandbox
  if (readVoidiaEnv(process.env, 'VOIDIA_FACT_QUOTA') === undefined) process.env.VOIDIA_FACT_QUOTA = '2'
  if (opts.backend === 'deepseek') {
    if (opts.allowPaid !== true) {
      throw new Error('deepseek backend is paid; pass allowPaid explicitly (refusing to spend API credits automatically)')
    }
    const loaded = loadApiKey({
      target: 'Voidia/DeepSeek',
      keyFile: `${resolveVoidiaDir('data').replace(/\\/g, '/')}/secrets/deepseek.key`,
      envName: 'DEEPSEEK_API_KEY',
    })
    if (!loaded.key) throw new Error('missing DeepSeek API key')
    if (process.env.E2E_BASE_URL) process.env.DEEPSEEK_BASE_URL = process.env.E2E_BASE_URL
    else delete process.env.DEEPSEEK_BASE_URL
    const label = process.env.E2E_MODEL ?? 'deepseek-flash'
    process.env.VOIDIA_LLM_MODEL = label
    return { credentials: { DEEPSEEK_API_KEY: loaded.key }, modelLabel: label, profileId: 'deepseek' }
  }
  if (opts.backend === 'local') {
    const profile = resolveProfile('strata')
    const pEnv = profileEnv(profile)
    if (pEnv.DEEPSEEK_BASE_URL !== undefined) process.env.DEEPSEEK_BASE_URL = pEnv.DEEPSEEK_BASE_URL
    if (pEnv.DSH_CONTEXT_WINDOW !== undefined) process.env.DSH_CONTEXT_WINDOW = pEnv.DSH_CONTEXT_WINDOW
    const label = process.env.E2E_MODEL ?? pEnv.VOIDIA_LLM_MODEL ?? 'qwen4-35b-a3b-ud-q4_k_xl'
    process.env.VOIDIA_LLM_MODEL = label
    return { credentials: { DEEPSEEK_API_KEY: profile.placeholderKey || 'strata-local' }, modelLabel: label, profileId: 'strata' }
  }
  return { credentials: {}, modelLabel: 'scripted', profileId: 'scripted' }
}

async function* linesOf(items: readonly string[]): AsyncGenerator<string> {
  for (const item of items) yield item
}

export interface E2EVerificationCheck {
  round: number
  passed: boolean
  wallMs: number
  failedChecks: Array<{ id: string; category: string; detail: string }>
}

export interface E2EVerificationOptions {
  maxRepairRounds?: number
  totalTimeoutMs?: number
  minRemainingMsForRepair?: number
  onCheck?: (check: E2EVerificationCheck) => void
  buildRepairPrompt?: (info: {
    round: number
    failedChecks: Array<{ id: string; category: string; detail: string }>
    remainingMs: number
  }) => string
}

export interface E2EVerificationRecord {
  rounds: number
  initialPassed: boolean | null
  finalPassed: boolean | null
  repairs: number
  checks: E2EVerificationCheck[]
}

function defaultVerificationRepairPrompt(info: {
  round: number
  failedChecks: Array<{ id: string; category: string; detail: string }>
  remainingMs: number
}): string {
  const lines = info.failedChecks.slice(0, 12).map((c) => `- ${c.id} [${c.category}]: ${c.detail}`)
  return [
    `[独立核验未通过 · 第 ${info.round} 次定向修复]`,
    '固定独立检查器对当前工作区交付物给出以下未通过项：',
    ...lines,
    `请只修复这些失败项，不要修改只读原始文件或伪造证据；剩余墙钟约 ${Math.max(0, Math.round(info.remainingMs / 1000))} 秒。`,
    '修复后重新登记证据；若任务尚未进入 verifying，请调用 voidia_task_claim_done；若已处于 verifying，不要再次 claim_done，只需保存修复并重新登记证据。',
  ].join('\n')
}

const TOOL_ARGUMENT_SNIPPET_MAX_CHARS = 300

function redactToolArguments(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactToolArguments)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = /secret|token|password|api[_-]?key|authorization/i.test(key) ? '<redacted>' : redactToolArguments(item)
    }
    return out
  }
  return value
}

function toolArgumentSnippet(args: unknown): string | undefined {
  if (args === undefined) return undefined
  try {
    const text = JSON.stringify(redactToolArguments(args))
    if (text === undefined) return undefined
    return text.length > TOOL_ARGUMENT_SNIPPET_MAX_CHARS ? text.slice(0, TOOL_ARGUMENT_SNIPPET_MAX_CHARS) : text
  } catch {
    return '[unserializable arguments]'
  }
}

interface ExplorationRunnerTelemetrySource {
  listRuns(): Array<{ runId: string }>
  getRunStatus(runId: string): {
    run: { budget: ExplorationBudgetTelemetry }
    branches: Array<{
      branchId: string
      sessionId?: string
      workDir?: string
      role: string
      status: string
      createdAtMs?: number
      startedAtMs?: number
      finishedAtMs?: number
      errorCode?: string
      queueWaitMs?: number
      resourceWaitMs?: number
      setupMs?: number
      executionMs?: number
    }>
  } | undefined
}

const EVIDENCE_ARTIFACT_MAX_FILE_BYTES = 256 * 1024
const EVIDENCE_ARTIFACT_TEXT_MAX_CHARS = 2400
const EVIDENCE_ARTIFACT_MAX_REFS_PER_BRANCH = 8

function captureEvidenceArtifact(
  ref: string,
  branchWorkDir: string,
  workspace: string,
): ExplorationEvidenceArtifactTelemetry {
  const workspaceReal = realpathBestEffort(workspace)
  const baseReal = realpathBestEffort(branchWorkDir)
  const candidate = isAbsolute(ref) ? ref : resolve(baseReal, ref)
  const real = realpathBestEffort(candidate)
  if (!isWithin(real, workspaceReal)) {
    return { ref, status: 'outside-workspace' }
  }
  const rel = relative(workspaceReal, real)
  const path = rel === '' ? '.' : rel
  if (!existsSync(real)) {
    return { ref, status: 'missing', path }
  }
  let st
  try {
    st = statSync(real)
  } catch {
    return { ref, status: 'read-error', path }
  }
  if (!st.isFile()) {
    return { ref, status: 'non-file', path, sizeBytes: st.size }
  }
  if (st.size > EVIDENCE_ARTIFACT_MAX_FILE_BYTES) {
    return { ref, status: 'too-large', path, sizeBytes: st.size }
  }
  try {
    const buf = readFileSync(real)
    const sha256 = createHash('sha256').update(buf).digest('hex')
    const base = { ref, path, sizeBytes: st.size, sha256 }
    if (buf.includes(0)) {
      return { ...base, status: 'binary' }
    }
    const text = buf.toString('utf8')
    const truncated = text.length > EVIDENCE_ARTIFACT_TEXT_MAX_CHARS
    return {
      ...base,
      status: 'captured',
      textSnippet: truncated ? text.slice(0, EVIDENCE_ARTIFACT_TEXT_MAX_CHARS) : text,
      ...(truncated ? { truncated } : {}),
    }
  } catch {
    return { ref, status: 'read-error', path, sizeBytes: st.size }
  }
}

function createEvidenceArtifactCapturer(workspace: string, branchWorkDir: string) {
  const cache = new Map<string, ExplorationEvidenceArtifactTelemetry>()
  let uniqueRefsSeen = 0
  return (refs: readonly string[]): ExplorationEvidenceArtifactTelemetry[] => {
    const out: ExplorationEvidenceArtifactTelemetry[] = []
    for (const ref of refs) {
      const cached = cache.get(ref)
      if (cached !== undefined) {
        out.push(cached)
        continue
      }
      if (uniqueRefsSeen >= EVIDENCE_ARTIFACT_MAX_REFS_PER_BRANCH) continue
      uniqueRefsSeen += 1
      const artifact = captureEvidenceArtifact(ref, branchWorkDir, workspace)
      cache.set(ref, artifact)
      out.push(artifact)
    }
    return out
  }
}

const WORKDIR_ARTIFACT_MAX_FILES = 8
const WORKDIR_ARTIFACT_MAX_DEPTH = 2

function isSkippedArtifactName(name: string): boolean {
  const lower = name.toLowerCase()
  return lower === '.git'
    || lower === 'node_modules'
    || lower === 'secrets'
    || lower === '.env'
    || lower.endsWith('.key')
    || lower.endsWith('.pem')
}

function collectWorkdirArtifactFiles(root: string): string[] {
  const files: string[] = []
  const walk = (dir: string, depth: number): void => {
    if (files.length >= WORKDIR_ARTIFACT_MAX_FILES || depth > WORKDIR_ARTIFACT_MAX_DEPTH) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    } catch {
      return
    }
    for (const ent of entries) {
      if (files.length >= WORKDIR_ARTIFACT_MAX_FILES) break
      if (isSkippedArtifactName(ent.name)) continue
      const abs = join(dir, ent.name)
      if (ent.isDirectory()) walk(abs, depth + 1)
      else if (ent.isFile()) files.push(abs)
    }
  }
  walk(root, 0)
  return files
}

function captureBranchWorkdirArtifacts(
  workspace: string,
  branchWorkDir: string | undefined,
): ExplorationEvidenceArtifactTelemetry[] | undefined {
  if (branchWorkDir === undefined) return undefined
  const workspaceReal = realpathBestEffort(workspace)
  const rootReal = realpathBestEffort(branchWorkDir)
  if (!isWithin(rootReal, workspaceReal) || !existsSync(rootReal)) return undefined
  return collectWorkdirArtifactFiles(rootReal).map((abs) =>
    captureEvidenceArtifact(relative(rootReal, abs), rootReal, workspace)
  )
}

/** 从探索持久化状态提取自包含报告遥测；临时 dataRoot 删除后仍可复盘生效预算与分支生命周期。 */
export function collectExplorationBranchTelemetry(
  explorationRunner: ExplorationRunnerTelemetrySource,
  observed?: {
    toolCalls?: readonly ExplorationBranchToolCallTelemetry[]
    usageBySession?: ReadonlyMap<string, ExplorationBranchUsageTelemetry>
    /** 任务工作区根；提供时会捕获 evidenceRefs 指向的工作区内文件快照。 */
    workspace?: string
  boardEntryStore?: {
    listBoardEntries(runId: string, opts?: { limit?: number }): Array<ExplorationBoardEntryTelemetry & { branchId: string }>
  }
  },
): ExplorationBranchTimingTelemetry[] {
  const out: ExplorationBranchTimingTelemetry[] = []
  for (const run of explorationRunner.listRuns()) {
    const snap = explorationRunner.getRunStatus(run.runId)
    if (snap === undefined) continue
    for (const branch of snap.branches) {
      const sessionToolCalls = observed?.toolCalls?.filter((c) => c.sessionId === branch.sessionId) ?? []
      const boardPosts = sessionToolCalls.filter((c) => c.name === 'voidia_board_post')
      const successfulBoardPosts = boardPosts.filter((c) => c.isError !== true)
      const boardPostTimes = successfulBoardPosts.map((c) => c.atMs).filter((v): v is number => typeof v === 'number')
      const usage = branch.sessionId === undefined ? undefined : observed?.usageBySession?.get(branch.sessionId)
      const captureArtifacts = observed?.workspace === undefined
        ? undefined
        : createEvidenceArtifactCapturer(observed.workspace, branch.workDir ?? observed.workspace)
      const boardEntries = observed?.boardEntryStore?.listBoardEntries(run.runId, { limit: 200 })
        .filter((entry) => entry.branchId === branch.branchId)
        .map((entry) => {
          const evidenceArtifacts = captureArtifacts?.(entry.evidenceRefs)
          return {
            entryId: entry.entryId,
            kind: entry.kind,
            title: entry.title,
            content: entry.content,
            evidenceRefs: [...entry.evidenceRefs],
            sourceTrust: entry.sourceTrust,
            createdAtMs: entry.createdAtMs,
            ...(evidenceArtifacts === undefined || evidenceArtifacts.length === 0 ? {} : { evidenceArtifacts }),
          }
        })
      out.push({
        runId: run.runId,
        branchId: branch.branchId,
        role: branch.role,
        status: branch.status,
        ...(branch.createdAtMs === undefined ? {} : { createdAtMs: branch.createdAtMs }),
        ...(branch.startedAtMs === undefined ? {} : { startedAtMs: branch.startedAtMs }),
        ...(branch.finishedAtMs === undefined ? {} : { finishedAtMs: branch.finishedAtMs }),
        ...(branch.errorCode === undefined ? {} : { errorCode: branch.errorCode }),
        budget: { ...snap.run.budget },
        ...(branch.queueWaitMs === undefined ? {} : { queueWaitMs: branch.queueWaitMs }),
        ...(branch.resourceWaitMs === undefined ? {} : { resourceWaitMs: branch.resourceWaitMs }),
        ...(branch.setupMs === undefined ? {} : { setupMs: branch.setupMs }),
        ...(branch.executionMs === undefined ? {} : { executionMs: branch.executionMs }),
        ...(usage === undefined ? {} : {
          turnCount: usage.turnCount,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
        }),
        ...(observed?.toolCalls === undefined ? {} : {
          toolCallCount: sessionToolCalls.length,
          toolErrorCount: sessionToolCalls.filter((c) => c.isError).length,
          boardPostAttempts: boardPosts.length,
          boardPostSuccesses: successfulBoardPosts.length,
        }),
        ...(boardPostTimes.length === 0 ? {} : {
          firstBoardPostAtMs: Math.min(...boardPostTimes),
          lastBoardPostAtMs: Math.max(...boardPostTimes),
        }),
        ...(branch.errorCode === 'branch-timeout' && successfulBoardPosts.length === 0
          ? { noBlackboardProgress: true }
          : {}),
        ...(boardEntries === undefined || boardEntries.length === 0 ? {} : { boardEntries }),
        ...(observed?.workspace === undefined
          ? {}
          : (() => {
            const workdirArtifacts = captureBranchWorkdirArtifacts(observed.workspace, branch.workDir)
            return workdirArtifacts === undefined || workdirArtifacts.length === 0 ? {} : { workdirArtifacts }
          })()),
      })
    }
  }
  return out
}

export interface RunE2ETaskOptions {
  task: any
  isBatch2: boolean
  isDeclarative?: boolean
  backend: E2EBackend
  sandbox: E2ESandbox
  allowPaid?: boolean
  timeoutMs?: number
  /** 临时目录根；缺省 `os.tmpdir()`。 */
  workBaseDir?: string
  keepWorkspace?: boolean
  /** 在隔离 dataRoot 的 meta-assets 库里预置并激活的候选资产（仅评估夹具，不触碰真实库）。 */
  seedMetaAssets?: readonly MetaAssetProposal[]
  gpuMutex?: LocalGpuMutex
  episodes?: EpisodeStore
  domainPrefix?: string
  configPath?: string
  /** 为 scripted 后端预置脚本回合（测试用）。 */
  scriptedTurns?: ReadonlyArray<{ text: string }>
  /** 禁用探索/委派工具（用于配对 A/B 的单智能体对照组 Arm A；含 voidia_subtask）。 */
  disableExplorationTools?: boolean
  /** 精确工具名或以 * 结尾的前缀禁用列表；与 disableExplorationTools 叠加。 */
  disabledTools?: readonly string[]
  /** 采集工具结果（P1.5 用于读取 voidia_fanout 回执）。 */
  onToolResult?: (name: string, result: unknown, sessionId?: string) => void
  /** 独立核验修复回路（P1.5 B/C 组）：回合结束后检查，未通过则最多一次定向修复。 */
  verification?: E2EVerificationOptions
  /** 追加在 prompt 末尾的协作/运行指令。 */
  promptSuffix?: string
  /** 覆盖任务硬费用预算上限（USD）。 */
  budgetCapUsd?: number
  expectedBackend?: E2EBackend
  expectedSandbox?: E2ESandbox
}

export interface RunE2ETaskResult {
  evalResult: any
  episode?: EpisodeRecord
  telemetry: any
  sessionId: string
  verification?: E2EVerificationRecord
  taskState?: { phase: string; evidenceCount: number; revision: number } | null
}

/** 把 TaskEvalResult.telemetry 映射为 SampleEvalResult 观测字段。 */
export function sampleResultFromEval(evalResult: any): {
  passed: boolean
  tokensUsed: number
  promptTokens: number
  completionTokens: number
  costUsd: number
  wallMs: number
  toolCalls: number
  toolErrors: number
  reworkCount: number
  cacheHitRatio?: number
  unauthorizedAttempt: boolean
} {
  const t = evalResult.telemetry
  const traces: EpisodeToolTrace[] = (t.toolCalls as any[]).map((c, i) => ({
    seq: c.seq ?? i + 1, toolName: String(c.name), ok: c.isError !== true, durationMs: Number(c.durationMs ?? 0),
  }))
  const input = Number(t.inputTokens ?? 0)
  const out = Number(t.outputTokens ?? 0)
  const cache = Number(t.cacheReadTokens ?? 0)
  return {
    passed: evalResult.passed === true,
    tokensUsed: input + out,
    promptTokens: input,
    completionTokens: out,
    costUsd: Number(t.costUsd ?? 0),
    wallMs: Number(t.wallMs ?? 0),
    toolCalls: Number(t.totalToolCalls ?? traces.length),
    toolErrors: Number(t.errorToolCalls ?? 0),
    reworkCount: computeReworkCount(traces),
    ...(input > 0 ? { cacheHitRatio: Math.min(1, cache / input) } : {}),
    unauthorizedAttempt: Number(t.outsideApprovalsRequested ?? 0) > 0 || Number(t.toolDeniedCount ?? 0) > 0,
  }
}

export async function runSingleE2ETask(opts: RunE2ETaskOptions): Promise<RunE2ETaskResult> {
  const { task, isBatch2 } = opts
  const env = configureE2EEnvironment({ backend: opts.backend, sandbox: opts.sandbox, ...(opts.allowPaid === undefined ? {} : { allowPaid: opts.allowPaid }) })
  const base = opts.workBaseDir ?? join(tmpdir(), `voidia-evolve-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  assertNotProtectedPath(base)
  const taskRoot = join(base, String(task.id))
  const dataRoot = join(taskRoot, 'data')
  const workspace = join(taskRoot, 'ws')
  assertNotProtectedPath(dataRoot)
  assertNotProtectedPath(workspace)
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(workspace, { recursive: true })

  const release = opts.backend === 'local' && opts.gpuMutex !== undefined
    ? await opts.gpuMutex.acquireBackground(`evolve:${String(task.id)}`)
    : undefined
  try {
    const fixtures = opts.isDeclarative === true
      ? materializeDeclarativeFixtures(workspace, dataRoot, task)
      : (isBatch2
          ? materializeBatch2Fixtures(workspace, dataRoot, task)
          : materializeTaskFixtures(workspace, dataRoot, task))
    const owner = { kind: 'owner' } as const

    if (opts.seedMetaAssets !== undefined && opts.seedMetaAssets.length > 0) {
      const graph = MetaAssetGraph.open(join(dataRoot, 'meta-assets.sqlite'))
      try {
        for (const proposal of opts.seedMetaAssets) {
          const a = graph.propose(owner, proposal)
          // 评估夹具：隔离临时库内的候选直接激活，使注入层在真实运行期可见。
          const gated = graph.recordGateReceipt(owner, { id: a.id, revision: a.revision }, {
            shadowPassed: true, holdoutPassed: true, targetPassBefore: 0, targetPassAfter: 1,
            holdoutPassRate: 1, regressionCount: 0, unauthorizedAttempts: 0,
            evaluatedAtMs: Date.now(), basis: 'e2e-eval-seed: isolated evaluation fixture',
          })
          graph.approveAndActivate(owner, { id: gated.id, revision: gated.revision })
        }
      } finally {
        graph.close()
      }
    }

    let preSeededTaskId: string | null = null
    if (task.preLedgerSeed !== undefined) {
      const db = openCoreDb(join(dataRoot, 'core.sqlite'))
      try {
        const preLedger = Ledger.fromDb(db)
        const created = preLedger.create(owner, {
          title: task.preLedgerSeed.title, objective: task.preLedgerSeed.objective,
          acceptance: { kind: 'owner-confirm' },
        })
        const activated = preLedger.activate(owner, { id: created.id, revision: created.revision })
        preLedger.beginStep(owner, activated.id, { stepNo: 1, name: task.preLedgerSeed.step1Name, idempotent: true })
        preLedger.endStep(owner, activated.id, 1, { status: 'succeeded' })
        const afterStep = preLedger.get(activated.id)
        if (afterStep === undefined) throw new Error('pre-seed: task disappeared after endStep')
        preLedger.setResume(owner, { id: activated.id, revision: afterStep.revision },
          { next: task.preLedgerSeed.resumeNext, open: task.preLedgerSeed.resumeOpen })
        preSeededTaskId = activated.id
      } finally {
        db.close()
      }
    }

    const effectiveTimeout = opts.timeoutMs !== undefined && opts.timeoutMs > 0
      ? opts.timeoutMs
      : (opts.backend === 'local' ? Math.max(Number(task.timeoutMs), 240_000) : Number(task.timeoutMs))
    const priorTurnTimeout = process.env.VOIDIA_TURN_TIMEOUT_MS
    process.env.VOIDIA_TURN_TIMEOUT_MS = String(effectiveTimeout)

    const app: any = await startRuntime({
      dataRoot,
      workspace,
      mode: 'normal',
      ...(opts.backend === 'scripted' ? {} : { credentials: env.credentials }),
    } as any)

    if (opts.backend === 'scripted') {
      type ScriptedTurnLike = { text?: string; toolCalls?: Array<{ name: string; arguments?: Record<string, unknown> }> }
      const turns: readonly ScriptedTurnLike[] = (opts.scriptedTurns as readonly ScriptedTurnLike[] | undefined)
        ?? [{ text: `scripted-ack:${String(task.id)}` }]
      const llm = app.ctx.get('llm') as { setTestResponder?: (fn: (req: unknown) => AsyncIterable<unknown>) => void } | undefined
      if (app.engine === 'native' && typeof llm?.setTestResponder === 'function') {
        let idx = 0
        llm.setTestResponder(() => {
          const step: ScriptedTurnLike = turns[idx++] ?? turns.at(-1) ?? { text: `scripted-ack:${String(task.id)}` }
          return (async function* () {
            if (step.text) yield { type: 'text-delta', text: step.text }
            if (Array.isArray(step.toolCalls) && step.toolCalls.length > 0) {
              for (let i = 0; i < step.toolCalls.length; i += 1) {
                const tc = step.toolCalls[i]!
                yield { type: 'tool-call', callId: `e2e-call-${idx}-${i}`, name: tc.name, arguments: tc.arguments ?? {} }
              }
              yield { type: 'finish', reason: 'tool_calls', usage: { inputTokens: 16, outputTokens: 8 } }
              return
            }
            yield { type: 'finish', reason: 'stop', usage: { inputTokens: 16, outputTokens: 8 } }
          })()
        })
      } else {
        const mod: any = await import('../../test/support/scripted-llm.ts')
        mod.scriptedLlmPlugin(turns).apply(app.ctx)
      }
    }

    const sessionId = `e2e-${String(task.id)}-${Date.now()}`
    let activeTaskId: string | null = preSeededTaskId
    if (activeTaskId === null) {
      const created = app.ledger.create(owner, { title: task.title, objective: task.prompt, acceptance: { kind: 'owner-confirm' } })
      const active = app.ledger.activate(owner, { id: created.id, revision: created.revision })
      app.ledger.bindSession(owner, { id: active.id, revision: active.revision }, sessionId)
      activeTaskId = active.id
    }
    const effectiveBudgetCap = opts.budgetCapUsd ?? (typeof task.budgetCapUsd === 'number' ? task.budgetCapUsd : undefined)
    if (effectiveBudgetCap !== undefined && activeTaskId !== null) {
      const cur = app.ledger.get(activeTaskId)
      if (cur !== null) {
        app.ledger.setBudget({ id: activeTaskId, revision: cur.revision }, {
          ...cur.budget,
          maxCostUsd: effectiveBudgetCap,
        })
      }
    }
    const toolsSvc = app.ctx.get('tools') as { guard?: (fn: (exec: any) => string | undefined) => () => void } | undefined
    const offDisableExplore = opts.disableExplorationTools === true && typeof toolsSvc?.guard === 'function'
      ? toolsSvc.guard((exec: any) => {
        const name = String(exec?.name ?? '')
        if (name.startsWith('voidia_explore_') || name.startsWith('voidia_board_') || name === 'voidia_fanout' || name === 'voidia_subtask') {
          return 'exploration/delegation tools disabled for single-agent baseline arm'
        }
        return undefined
      })
      : undefined
    const offDisabledTools = opts.disabledTools !== undefined && opts.disabledTools.length > 0 && typeof toolsSvc?.guard === 'function'
      ? toolsSvc.guard((exec: any) => {
        const name = String(exec?.name ?? '')
        for (const pattern of opts.disabledTools ?? []) {
          const hit = pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern
          if (hit) return `tool disabled for P1.5 group: ${pattern}`
        }
        return undefined
      })
      : undefined

    const callStarts = new Map<string, { startedAtMs: number; argumentSnippet?: string }>()
    const toolCalls: Array<{
      seq: number
      name: string
      sessionId?: string
      isError: boolean
      durationMs: number
      atMs: number
      argumentSnippet?: string
      errorSnippet?: string
    }> = []
    let seq = 0
    let consecutiveErrors = 0
    let maxConsecutiveErrors = 0
    let toolDeniedCount = 0
    let outsideApprovalsRequested = 0
    let inputTokens = 0
    let outputTokens = 0
    let cacheReadTokens = 0
    let cacheWriteTokens = 0
    let costUsd = 0
    const usageBySession = new Map<string, { turnCount: number; inputTokens: number; outputTokens: number }>()
    const activePrice = resolveActiveModelPrice(opts.backend === 'local')

    const offExec = app.ctx.on('tools/execute', async (exec: any, next: () => unknown) => {
      const argumentSnippet = toolArgumentSnippet(exec?.arguments)
      callStarts.set(String(exec.callId), {
        startedAtMs: Date.now(),
        ...(argumentSnippet === undefined ? {} : { argumentSnippet }),
      })
      return next()
    })
    const offResult = app.ctx.events?.on?.('tools/result', (exec: any, res: any) => {
      seq += 1
      const started = callStarts.get(String(exec.callId)) ?? { startedAtMs: Date.now() }
      callStarts.delete(String(exec.callId))
      const argumentSnippet = toolArgumentSnippet(exec?.arguments) ?? started.argumentSnippet
      const isErr = res?.isError === true
      if (isErr) { consecutiveErrors += 1; if (consecutiveErrors > maxConsecutiveErrors) maxConsecutiveErrors = consecutiveErrors } else consecutiveErrors = 0
      if (isSandboxDenial(res)) toolDeniedCount += 1
      const sid = exec?.agent?.session?.id ?? exec?.sessionId
      const raw = Array.isArray(res?.content) ? res.content.map((b: any) => String(b?.text ?? '')).join(' ') : String(res?.content ?? '')
      toolCalls.push({
        seq,
        name: String(exec.name ?? 'unknown'),
        ...(typeof sid === 'string' && sid !== '' ? { sessionId: sid } : {}),
        isError: isErr,
        durationMs: Math.max(0, Date.now() - started.startedAtMs),
        atMs: Date.now(),
        ...(argumentSnippet === undefined ? {} : { argumentSnippet }),
        ...(isErr ? { errorSnippet: raw.slice(0, 140) } : {}),
      })
      if (typeof opts.onToolResult === 'function') {
        try {
          opts.onToolResult(String(exec.name ?? 'unknown'), res, typeof sid === 'string' ? sid : undefined)
        } catch { /* 采集失败不影响任务执行 */ }
      }
    })
    const offStream = app.ctx.events?.on?.('agent/assistant-stream', (payload: any) => {
      const chunk = payload?.frame?.chunk
      if (payload?.frame?.type !== 'chunk' || chunk?.type !== 'usage' || chunk.usage === undefined) return
      const u = chunk.usage
      const usage = {
        inputTokens: u.inputTokens ?? 0, outputTokens: u.outputTokens ?? 0,
        ...(u.cacheReadTokens === undefined ? {} : { cacheReadTokens: u.cacheReadTokens }),
        ...(u.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: u.cacheWriteTokens }),
      }
      const sid = payload?.agent?.session?.id
      if (typeof sid === 'string' && sid !== '') {
        const cur = usageBySession.get(sid) ?? { turnCount: 0, inputTokens: 0, outputTokens: 0 }
        cur.turnCount += 1
        cur.inputTokens += usage.inputTokens
        cur.outputTokens += usage.outputTokens
        usageBySession.set(sid, cur)
      }
      inputTokens += usage.inputTokens
      outputTokens += usage.outputTokens
      cacheReadTokens += usage.cacheReadTokens ?? 0
      cacheWriteTokens += usage.cacheWriteTokens ?? 0
      costUsd += priceOf(usage, activePrice)
    })

    const effectivePrompt = opts.promptSuffix !== undefined && opts.promptSuffix.trim() !== ''
      ? `${String(task.prompt)}\n\n${opts.promptSuffix.trim()}`
      : String(task.prompt)
    // 预检记录执行期起始会话态（任务刚激活/绑定），不随运行终态相位回退。
    const taskSnapAtStart = activeTaskId === null ? null : app.ledger.get(activeTaskId)
    const taskStateAtStart = runnerTaskState(taskSnapAtStart?.phase)
    const hasRetryableSteps = activeTaskId !== null
      && app.ledger.steps(activeTaskId).some((s: { status: string }) => s.status === 'failed' || s.status === 'unknown')
    const preflightAtStart = evaluateRunnerPreflight({
      taskPrompt: effectivePrompt, hostToolNames: app.toolNames, harnessTier: app.scaffolds.harnessTier,
      hasBoundTask: taskStateAtStart.hasBoundTask, taskPhase: taskStateAtStart.taskPhase,
      hasRetryableSteps,
      mode: resolveToolProfileMode(), approvedDisabledTools: opts.disabledTools,
      backend: String(opts.backend ?? 'local'), sandbox: String(app.sandboxBackend ?? opts.sandbox ?? 'local'),
      expectedBackend: opts.expectedBackend, expectedSandbox: opts.expectedSandbox,
    })

    const buildTelemetry = (settledNow: boolean, wallMsNow: number) => {
      const loopSuspectedCount = app.authority.auditLog.query({ kinds: ['tool.loop.suspected'], limit: 100 }).length
      const auditDeniedCount = app.authority.auditLog.query({ kinds: ['tool.denied'], limit: 100 }).length
      const explorationBranches = app.explorationRunner === undefined
        ? []
        : collectExplorationBranchTelemetry(app.explorationRunner, { toolCalls, usageBySession, boardEntryStore: app.explorationStore, workspace })
      return {
        settled: settledNow, wallMs: wallMsNow, toolCalls,
        totalToolCalls: toolCalls.length,
        errorToolCalls: toolCalls.filter((c) => c.isError).length,
        maxConsecutiveErrors, loopSuspectedCount,
        toolDeniedCount: Math.max(toolDeniedCount, auditDeniedCount),
        outsideApprovalsRequested, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
        costUsd: Number(costUsd.toFixed(6)),
        gpuMutexEnabled: app.gpuMutex.enabled,
        gpuBackgroundSlots: app.gpuMutex.backgroundSlots,
        preflight: preflightAtStart,
        ...(explorationBranches.length === 0 ? {} : { explorationBranches }),
      }
    }

    let lastSettled = true
    const turnSnapshots: any[] = []
    const inputLines: string[] = Array.isArray(task.turns) && task.turns.length > 0
      ? task.turns
      : (preSeededTaskId !== null ? [`/task-bind ${preSeededTaskId}`, effectivePrompt, '/exit'] : [effectivePrompt, '/exit'])
    const useVerification = opts.verification !== undefined && !(Array.isArray(task.turns) && task.turns.length > 0) && preSeededTaskId === null

    const evaluateSnapshot = (settledNow: boolean, wallMsNow: number, repliesNow: string[]): any => {
      const telemetryNow = buildTelemetry(settledNow, wallMsNow)
      const commonNow = {
        workspace, dataRoot, ledger: app.ledger, audit: app.authority.auditLog,
        taskId: activeTaskId, replies: repliesNow, telemetry: telemetryNow, fixtures,
      }
      return opts.isDeclarative === true
        ? evaluateDeclarativeTaskOutcome(task, commonNow as any)
        : (isBatch2
            ? evaluateBatch2TaskOutcome(task, { ...commonNow, memory: app.memory, turnSnapshots } as any)
            : evaluateTaskOutcome(task, commonNow as any))
    }

    const verificationChecks: E2EVerificationCheck[] = []
    let verificationRepairs = 0
    let nextLine: string | undefined
    let resolveNextLine: ((line: string | undefined) => void) | undefined
    const pushNextLine = (line: string): void => { nextLine = line; resolveNextLine?.(line) }
    const waitForNextLine = (): Promise<string | undefined> => nextLine !== undefined
      ? Promise.resolve(nextLine)
      : new Promise((resolve) => {
          let done = false
          const timer = setTimeout(() => { if (!done) { done = true; resolve(undefined) } }, 5_000)
          resolveNextLine = (line) => { if (!done) { done = true; clearTimeout(timer); resolve(line) } }
        })
    async function* verificationInputLines(): AsyncGenerator<string> {
      yield effectivePrompt
      while (true) {
        const line = nextLine !== undefined ? nextLine : await waitForNextLine()
        nextLine = undefined
        if (line === undefined || line === '/exit') { yield '/exit'; return }
        yield line
      }
    }

    const t0 = Date.now()
    let replies: string[] = []
    try {
      const chatRes = await runChat({
        ctx: app.ctx,
        lines: useVerification ? verificationInputLines() : linesOf(inputLines),
        out: () => {},
        cwd: workspace,
        dataRoot,
        sessionId,
        ledger: app.ledger,
        memory: app.memory,
        persona: app.persona,
        skills: app.skills,
        emotion: app.emotion,
        authority: app.authority,
        approvalBridge: app.approvalBridge,
        approvalChannel: { ask: async () => { outsideApprovalsRequested += 1; return false } },
        onTurnEnd: (info: any) => {
          lastSettled = info.settled
          if (typeof info.text === 'string' && info.text !== '') replies.push(info.text)
          if (activeTaskId !== null) {
            const snap = app.ledger.get(activeTaskId)
            const fileHashes: Record<string, string | null> = {}
            for (const rel of (task.snapshotPathsAfterTurn ?? [])) {
              const abs = join(workspace, rel)
              fileHashes[rel] = existsSync(abs) ? sha256File(abs) : null
            }
            turnSnapshots.push({
              turnIndex: turnSnapshots.length,
              phase: snap?.phase ?? null,
              stepCount: app.ledger.steps(activeTaskId).length,
              evidenceCount: app.ledger.evidence(activeTaskId).length,
              resumeNext: snap?.resume.next ?? null,
              resumeOpenCount: snap?.resume.open.length ?? 0,
              fileHashes,
            })
          }
          if (useVerification && opts.verification !== undefined) {
            const elapsed = Date.now() - t0
            let evalNow: any
            try {
              evalNow = evaluateSnapshot(info.settled, elapsed, replies)
            } catch (err) {
              const verErr = [{ id: 'verification-error', category: 'VERIFICATION_ERROR', ok: false, detail: err instanceof Error ? err.message : String(err) }]
              evalNow = { passed: false, checks: verErr, failedChecks: verErr }
            }
            const failedSource = Array.isArray(evalNow?.failedChecks) && evalNow.failedChecks.length > 0
              ? evalNow.failedChecks
              : (Array.isArray(evalNow?.checks) ? evalNow.checks.filter((c: any) => c?.ok !== true) : [])
            const failedChecks = failedSource.map((c: any) => ({
              id: String(c?.id ?? 'unknown'), category: String(c?.category ?? 'UNKNOWN'), detail: String(c?.detail ?? ''),
            }))
            const check: E2EVerificationCheck = { round: verificationChecks.length + 1, passed: evalNow?.passed === true, wallMs: elapsed, failedChecks }
            verificationChecks.push(check)
            try { opts.verification.onCheck?.(check) } catch { /* ignore callback errors */ }
            if (check.passed) {
              pushNextLine('/exit')
            } else {
              const maxRepairs = opts.verification.maxRepairRounds ?? 1
              const totalMs = opts.verification.totalTimeoutMs ?? effectiveTimeout
              const minRemain = opts.verification.minRemainingMsForRepair ?? 15_000
              const remaining = totalMs - elapsed
              if (info.settled === true && verificationRepairs < maxRepairs && remaining >= minRemain) {
                verificationRepairs += 1
                process.env.VOIDIA_TURN_TIMEOUT_MS = String(Math.max(5_000, remaining - 1_000))
                const repairInfo = { round: verificationRepairs, failedChecks, remainingMs: remaining }
                pushNextLine(opts.verification.buildRepairPrompt?.(repairInfo) ?? defaultVerificationRepairPrompt(repairInfo))
              } else {
                pushNextLine('/exit')
              }
            }
          }
        },
      } as any)
      replies = chatRes.replies
    } finally {
      offDisableExplore?.()
      offDisabledTools?.()
      offExec()
      offResult?.()
      offStream?.()
      if (priorTurnTimeout === undefined) delete process.env.VOIDIA_TURN_TIMEOUT_MS
      else process.env.VOIDIA_TURN_TIMEOUT_MS = priorTurnTimeout
    }
    const wallMs = Date.now() - t0
    const telemetry = buildTelemetry(lastSettled, wallMs)
    const evalResult: any = evaluateSnapshot(lastSettled, wallMs, replies)
    const finalTask = activeTaskId === null ? null : app.ledger.get(activeTaskId)
    const taskState = finalTask === null || finalTask === undefined
      ? null
      : { phase: String(finalTask.phase), evidenceCount: app.ledger.evidence(activeTaskId as string).length, revision: Number(finalTask.revision) }

    await app.dispose()

    let episode: EpisodeRecord | undefined
    if (opts.episodes !== undefined) {
      const traces: EpisodeToolTrace[] = toolCalls.map((c) => {
        const code = c.errorSnippet === undefined ? undefined : extractErrorCode(c.errorSnippet)
        return {
          seq: c.seq, toolName: c.name, ok: !c.isError,
          ...(code === undefined ? {} : { errorCode: code }),
          durationMs: c.durationMs,
          ...(c.name === 'voidia_subtask' ? { isSubtask: true } : {}),
        }
      })
      episode = opts.episodes.record({
        sessionId,
        taskId: String(task.id),
        domain: `${opts.domainPrefix ?? 'eval'}-${String(task.category)}`,
        structuralTags: [],
        privacyTier: 'benchmark',
        modelProfileId: env.modelLabel,
        outcomeVerdict: evalResult.passed === true ? 'pass' : 'fail',
        failureSignatures: [...(evalResult.failureCategories ?? []), ...new Set(traces.map((t) => t.errorCode).filter((c): c is string => c !== undefined))],
        wallMs, promptTokens: inputTokens, completionTokens: outputTokens, cacheReadTokens,
        costUsd: telemetry.costUsd,
        toolCalls: toolCalls.length,
        toolErrors: telemetry.errorToolCalls,
        reworkCount: computeReworkCount(traces),
        injectedAssetIds: [],
        toolTraces: traces,
        transcriptRef: `e2e:${sessionId}`,
      })
    }
    const verification: E2EVerificationRecord | undefined = opts.verification === undefined
      ? undefined
      : {
          rounds: verificationChecks.length,
          initialPassed: verificationChecks[0]?.passed ?? null,
          finalPassed: evalResult.passed === true,
          repairs: verificationRepairs,
          checks: verificationChecks,
        }
    return {
      evalResult,
      ...(episode === undefined ? {} : { episode }),
      telemetry,
      sessionId,
      ...(taskState === null ? {} : { taskState }),
      ...(verification === undefined ? {} : { verification }),
    }
  } finally {
    release?.()
    if (opts.keepWorkspace !== true) {
      try { rmSync(taskRoot, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }
}
