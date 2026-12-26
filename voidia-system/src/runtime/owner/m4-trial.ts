/**
 * B3 · M4 14 天真实试用仪表。
 *
 * 入口：`voidia trial start`（起算标记 + 基线快照，只能追加）、`voidia trial m4`（只读报表）、
 * `voidia trial miss`（owner 显式记录记忆漏检样本）。报表绝不创建或改写任何数据文件。
 *
 * 台账口径：
 * - 任务质量：窗口内有 ledger event 的任务；验收结果/返工/墙钟/usage/tokens/人工介入/失败分类。
 * - 工具频次：窗口内 episodes.tool_traces_json 的 toolName；45 个 voidia_* 零调用也列出。
 * - 记忆漏检：只来自 owner 显式记录的 memory-miss 事件（没有自动语义判伪，允许无样本）。
 * - 接力/分叉：checkpoint、workspace undo、exploration(tombstone/promote/board)。
 * - Charter：旧 scorecard 的 A01/A02/A04/A05 行 + 回执文件存在性/哈希；A12 由起算标记现场计算。
 */
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

import { jsonlChainHash, openReadOnlyDb, ZERO_HASH } from '../../chain/index.ts'
import { NATIVE_SESSIONS_DIR, TRIAL_BASELINE_FILES, resolveDataStorePath } from '../../core/data-stores.ts'
export { openReadOnlyDb }
import {
  DEFERRED_TOOL_GROUPS,
  EXPLORATION_ACTIVE_TOOLS,
  EXPLORATION_START_TOOLS,
  KB_TOOLS,
  PRIMARY_ONLY_TOOLS,
  SKILL_ACTIVE_TOOLS,
  SKILL_CANDIDATE_TOOLS,
  SKILL_LIST_TOOLS,
  SKILL_RETIRED_TOOLS,
  TASK_EXECUTION_TOOLS,
} from '../execution/tool-profile.ts'

export const M4_TRIAL_EVENTS_FILE = 'm4-trial-events.jsonl'
export const M4_TRIAL_SCHEMA = 'prts.m4-trial-event.v1'
export const M4_TRIAL_REPORT_SCHEMA = 'prts.m4-trial-report.v1'
export const M4_TRIAL_TARGET_DAYS = 14
export const M4_TRIAL_TARGET_REAL_TASKS = 50
export const M4_MEMORY_MISS_CATEGORIES = [
  'missed-preference', 'old-value-override', 'temporal-disorder', 'semantic-gap',
] as const
export type M4MemoryMissCategory = (typeof M4_MEMORY_MISS_CATEGORIES)[number]

const EXTRA_VOIDIA_TOOLS = [
  'voidia_task_create', 'voidia_task_list', 'voidia_task_get',
  'voidia_memory_recall', 'voidia_memory_summarize',
  'voidia_session_archive', 'voidia_session_recall',
  'voidia_intent_create', 'voidia_intent_list',
  'voidia_subtask',
]
/** 45 个模型可见 voidia_* 工具；从 tool-profile 的注册分组派生，避免另抄一份漂移。 */
export const VOIDIA_TOOL_CATALOG: readonly string[] = Object.freeze([...new Set([
  ...TASK_EXECUTION_TOOLS,
  ...EXPLORATION_START_TOOLS,
  ...EXPLORATION_ACTIVE_TOOLS,
  ...PRIMARY_ONLY_TOOLS,
  ...KB_TOOLS,
  ...SKILL_CANDIDATE_TOOLS,
  ...SKILL_ACTIVE_TOOLS,
  ...SKILL_RETIRED_TOOLS,
  ...SKILL_LIST_TOOLS,
  ...DEFERRED_TOOL_GROUPS.flatMap((g) => [...g.tools]),
  ...EXTRA_VOIDIA_TOOLS,
])].sort())

export interface M4TrialCounts {
  tasks: number
  taskSteps: number
  evidence: number
  ledgerEvents: number
  taskCheckpoints: number
  taskSnapshots: number
  irreversibleActions: number
  memoryTurns: number
  memoryFacts: number
  memoryEvents: number
  costEntries: number
  costUsd: number
  explorationRuns: number
  explorationBranches: number
  explorationTombstones: number
  boardEntries: number
  episodes: number
  episodeToolCalls: number
  episodeToolErrors: number
  proactiveMentions: number
  kbDocs: number
  kbChunks: number
  kbVersions: number
  kbRelations: number
  nativeSessionFiles: number
}

export interface M4TrialDataFile {
  name: string
  exists: boolean
  bytes: number | null
}

export interface M4TrialBaseline {
  capturedAtMs: number
  counts: M4TrialCounts
  dataFiles: M4TrialDataFile[]
}

export interface M4TrialStartEvent {
  schema: typeof M4_TRIAL_SCHEMA
  seq: number
  kind: 'start'
  atMs: number
  trialId: string
  targetDays: number
  note: string
  baseline: M4TrialBaseline
  prevHash: string
  hash: string
}

export interface M4TrialMemoryMissEvent {
  schema: typeof M4_TRIAL_SCHEMA
  seq: number
  kind: 'memory-miss'
  atMs: number
  category: M4MemoryMissCategory
  turnId: string
  memoryId: string
  sessionId: string | null
  query: string | null
  note: string
  prevHash: string
  hash: string
}

export type M4TrialEvent = M4TrialStartEvent | M4TrialMemoryMissEvent

export interface M4TrialEventsReadResult {
  path: string
  exists: boolean
  valid: boolean
  error: string | null
  events: M4TrialEvent[]
}

export interface M4TrialStepCounts {
  total: number
  succeeded: number
  failed: number
  unknown: number
  started: number
}

export interface M4TrialUsageAgg {
  rounds: number
  ms: number
  ledgerCostUsd: number
}

export interface M4TrialTokenAgg {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  costUsd: number
  episodes: number
  toolCalls: number
  toolErrors: number
}

/** 窗口活动（事件发生在 [sinceMs, throughMs] 内）与全生命周期（截至 throughMs）分列。 */
export interface M4TrialTaskWindowActivity {
  eventCount: number
  ownerActions: number
  reworkRounds: number
  doneClaims: number
  evidenceAdded: number
  steps: M4TrialStepCounts
  usage: M4TrialUsageAgg
  tokens: M4TrialTokenAgg | null
  accepted: boolean
  acceptedAtMs: number | null
}

export interface M4TrialTaskRow {
  taskId: string
  title: string
  /** 截至 throughMs 的投影阶段；无法回放（缺 task.created）时为 null。 */
  phase: string | null
  acceptanceResult: string | null
  createdAtMs: number | null
  updatedAtMs: number | null
  wallMs: number | null
  reworkRounds: number
  doneClaims: number
  steps: M4TrialStepCounts
  evidenceCount: number
  usage: M4TrialUsageAgg
  /** episodes.sqlite 不可读时为 null（未知，不填 0）。 */
  tokens: M4TrialTokenAgg | null
  /** 账本事件无法区分人工接管与正常审批；始终为 null（未知），保留博士补记入口。 */
  manualInterventions: number | null
  /** 所有者动作计数（除 task.created 外），仅作定位线索，不计为接管。 */
  ownerActions: number
  /** 创建早于试用窗口但窗口内有活动：跨窗口存量任务单列。 */
  crossWindow: boolean
  reconstructed: boolean
  unknownFields: string[]
  window: M4TrialTaskWindowActivity
  failure: {
    ownerRejections: number
    verificationFailures: number
    failedSteps: number
    unknownSteps: number
    toolErrors: number
    blockedCode: string | null
    lastRejection: string | null
  }
  failureCategories: string[]
}

export interface M4TrialWindowSummary {
  /** 窗口内有 ledger event 的任务数（含跨窗口存量任务）。 */
  activityTaskCount: number
  /** 窗口内创建的任务数（试用任务数；跨窗口存量任务单列）。 */
  createdTaskCount: number
  crossWindowTaskCount: number
  acceptedTaskCount: number
  acceptedExistingTaskCount: number
  ownerActions: number
  reworkRounds: number
  doneClaims: number
  evidenceAdded: number
  /** 窗口内步骤事件计数（begun/retried/recovered/ended 各计一次），与任务唯一步骤数口径不同。 */
  steps: M4TrialStepCounts
  usage: M4TrialUsageAgg
  tokens: M4TrialTokenAgg | null
}

export interface M4TrialLifecycleSummary {
  taskCount: number
  acceptedTaskCount: number
  ownerActions: number
  reworkRounds: number
  doneClaims: number
  evidenceAdded: number
  steps: M4TrialStepCounts
  usage: M4TrialUsageAgg
  tokens: M4TrialTokenAgg | null
  wallMs: number
  wallMsUnknownTasks: number
}

export interface M4TrialToolUsageRow {
  name: string
  calls: number
  errors: number
}

export interface M4TrialMemoryMissSample {
  seq: number
  atMs: number
  atIso: string
  category: M4MemoryMissCategory
  turnId: string
  memoryId: string
  sessionId: string | null
  query: string | null
  note: string
}

export interface M4TrialCheckpointRow {
  checkpointId: string
  taskId: string
  epoch: number
  trigger: string
  createdAtMs: number
  tombstoneCount: number
  milestoneCount: number
  nextAction: string
}

export interface M4TrialUndoRow {
  taskId: string
  undoId: string
  targetSnapshotId: string
  restoredCount: number
  deletedCount: number
  reason: string | null
  ts: number
}

export interface M4TrialTombstoneRow {
  tombstoneId: string
  runId: string
  branchId: string
  angle: string
  falsificationCriterion: string
  outcome: string
  errorCode: string | null
  summary: string
  diffSummary: string | null
  sourceTrust: string
  createdAtMs: number
}

export interface M4TrialPromotionRow {
  runId: string
  taskId: string
  winnerBranchId: string
  verificationVerdict: string | null
  updatedAtMs: number
}

export interface M4CharterReceipt {
  id: string
  /** 历史成绩单原始状态（保留原样，不因当前文件缺失而改写）。 */
  status: string
  historicalStatus: string
  detail: string
  evidencePath: string | null
  /** 实际命中的证据路径（原样或重定位到当前基准根）。 */
  resolvedEvidencePath: string | null
  evidenceResolution: 'as-is' | 'rebased-root' | 'missing' | 'not-recorded'
  evidenceExists: boolean
  evidenceBytes: number | null
  evidenceSha256: string | null
  /** 成绩单若记录了预期摘要则比对；未记录时为 null。 */
  expectedSha256: string | null
  fingerprintTrust: 'match' | 'mismatch' | 'unknown'
  /** 历史回执是否声明适用于当前版本。 */
  applicability: 'confirmed' | 'mismatch' | 'unknown'
  applicableToCurrentVersion: boolean | null
  /** 是否可计入当前版本复验：历史 PASS + 回执存在 + 摘要一致 + 适用当前版本。 */
  countsAsCurrentVerification: boolean
}

export interface M4TrialReport {
  schema: typeof M4_TRIAL_REPORT_SCHEMA
  generatedAt: string
  generatedAtMs: number
  readOnly: true
  dataRoot: string
  trial: {
    started: boolean
    eventsValid: boolean
    eventsError: string | null
    markerPath: string
    trialId: string | null
    startedAtMs: number | null
    startedAtIso: string | null
    targetDays: number
    elapsedDays: number
    elapsedCalendarDays: number
    windowComplete: boolean
    markerHash: string | null
    baseline: M4TrialBaseline | null
  }
  taskQuality: {
    tasks: M4TrialTaskRow[]
    summary: {
      /** 窗口内创建的任务数（跨窗口存量任务单列，不计入）。 */
      taskCount: number
      /** 窗口内创建并完成验收的真实任务数（草稿/驳回不计）。 */
      acceptedTaskCount: number
      /** 窗口内完成验收但创建早于窗口的存量任务（单列）。 */
      acceptedExistingTaskCount: number
      crossWindowTaskCount: number
      doneCount: number
      activeCount: number
      blockedCount: number
      cancelledCount: number
      totalReworkRounds: number
      /** 所有者动作计数（定位线索，不等于人工接管）。 */
      totalOwnerActions: number
      /** 未知：账本事件无法区分人工接管与正常审批。 */
      totalManualInterventions: number | null
      totalWallMs: number
      totalUsageMs: number
      totalLedgerCostUsd: number
      totalEpisodeCostUsd: number | null
      tokens: { inputTokens: number; outputTokens: number; cacheReadTokens: number } | null
      window: M4TrialWindowSummary
      lifecycle: M4TrialLifecycleSummary
    }
    note: string
  }
  toolFrequency: {
    source: string
    episodesInWindow: number
    episodesWithTraces: number
    totalCalls: number
    prtsCalls: number
    prtsTools: M4TrialToolUsageRow[]
    otherTools: M4TrialToolUsageRow[]
    note: string
  }
  memoryMissSamples: {
    total: number
    byCategory: Record<M4MemoryMissCategory, number>
    samples: M4TrialMemoryMissSample[]
    note: string
  }
  relayAndFork: {
    checkpoints: M4TrialCheckpointRow[]
    checkpointTriggers: Record<string, number>
    workspaceSnapshots: number
    irreversibleActions: number
    workspaceUndos: M4TrialUndoRow[]
    explorationRuns: number
    explorationBranches: number
    branchesByStatus: Record<string, number>
    tombstones: M4TrialTombstoneRow[]
    tombstoneOutcomes: Record<string, number>
    promotions: M4TrialPromotionRow[]
    boardEntries: number
    backgroundJobs: number
    note: string
  }
  charter: {
    benchmarkRoot: string
    scorecardPath: string
    scorecardExists: boolean
    scorecardGeneratedAt: string | null
    currentVersion: string | null
    receipts: M4CharterReceipt[]
    A12: {
      status: 'not-started' | 'in-progress' | 'window-complete'
      targetDays: number
      elapsedCalendarDays: number
      windowComplete: boolean
      activeDays: number
      activityDates: string[]
      taskCount: number
      acceptedTaskCount: number
      acceptedExistingTaskCount: number
      crossWindowTaskCount: number
      targetRealTasks: number
      /** 按窗口内创建并完成验收的真实任务数判断；50 份草稿不满足。 */
      meetsTaskCount: boolean
      /** 窗口结束与 A12 是否通过分开判断：null = 需人工复核，不自动宣称通过。 */
      a12Passed: boolean | null
      /** 未知：账本无法区分人工接管与正常审批。 */
      manualInterventions: number | null
      manualReviewRequired: boolean
      note: string
    }
  }
}

export interface M4TrialReportOptions {
  nowMs?: number
  scorecardPath?: string
  /** 基准根覆层；默认走 resolveBenchmarkRoot()。 */
  benchmarkRoot?: string
  /** 历史基准根别名；用于把旧根回执路径重定位到当前根。 */
  legacyBenchmarkRoots?: readonly string[]
  /** 当前系统版本标识；用于判断历史回执是否适用于当前版本。 */
  currentVersion?: string
  env?: Readonly<Record<string, string | undefined>>
}

export interface StartM4TrialOptions {
  nowMs?: number
  trialId?: string
  targetDays?: number
  note?: string
  baseline?: M4TrialBaseline
}

export interface M4MemoryMissInput {
  category: M4MemoryMissCategory
  turnId: string
  memoryId: string
  sessionId?: string
  query?: string
  note?: string
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

export function obj(v: unknown): Record<string, unknown> {
  return isRecord(v) ? v : {}
}

export function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : []
}

export function asNumber(v: unknown, fallback = 0): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

export function toIso(ms: number): string { return new Date(ms).toISOString() }

export function toDayKey(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export function localDayIndex(ms: number): number {
  const d = new Date(ms)
  return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000)
}

export function hasTable(db: DatabaseSync, table: string): boolean {
  const row = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { x: number } | undefined
  return row !== undefined
}

function countRows(db: DatabaseSync, table: string): number {
  if (!hasTable(db, table)) return 0
  try {
    const row = db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number } | undefined
    return asNumber(row?.c)
  } catch { return 0 }
}

function sumExpr(db: DatabaseSync, table: string, expr: string): number {
  if (!hasTable(db, table)) return 0
  try {
    const row = db.prepare(`SELECT ${expr} AS v FROM ${table}`).get() as { v: number | null } | undefined
    return asNumber(row?.v)
  } catch { return 0 }
}

function withDb<T>(dataRoot: string, file: string, fn: (db: DatabaseSync) => T, fallback: T): T {
  const db = openReadOnlyDb(resolveDataStorePath(dataRoot, file))
  if (db === undefined) return fallback
  try { return fn(db) } finally { db.close() }
}

export function m4TrialEventsPath(dataRoot: string): string {
  return join(dataRoot, M4_TRIAL_EVENTS_FILE)
}

/** 读取并验证只追加事件链。文件缺失 = 合法空链；损坏/篡改 = valid:false（events 保留已验前缀）。 */
export function readM4TrialEvents(dataRoot: string): M4TrialEventsReadResult {
  const path = m4TrialEventsPath(dataRoot)
  if (!existsSync(path)) return { path, exists: false, valid: true, error: null, events: [] }
  let text: string
  try { text = readFileSync(path, 'utf8') } catch (err) {
    return { path, exists: true, valid: false, error: String(err), events: [] }
  }
  const events: M4TrialEvent[] = []
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '')
  for (let i = 0; i < lines.length; i += 1) {
    let raw: unknown
    try { raw = JSON.parse(lines[i] as string) } catch (err) {
      return { path, exists: true, valid: false, error: `line ${i + 1}: JSON ${String(err)}`, events }
    }
    if (!isRecord(raw)) return { path, exists: true, valid: false, error: `line ${i + 1}: not an object`, events }
    const { prevHash, hash, ...body } = raw
    const expectedPrev = events.length === 0 ? ZERO_HASH : (events[events.length - 1] as M4TrialEvent).hash
    if (body.schema !== M4_TRIAL_SCHEMA || body.seq !== i + 1 || typeof body.kind !== 'string' || typeof body.atMs !== 'number') {
      return { path, exists: true, valid: false, error: `line ${i + 1}: schema/seq/kind/atMs invalid`, events }
    }
    if (body.kind !== 'start' && body.kind !== 'memory-miss') {
      return { path, exists: true, valid: false, error: `line ${i + 1}: unknown kind ${body.kind}`, events }
    }
    if (typeof prevHash !== 'string' || prevHash !== expectedPrev) {
      return { path, exists: true, valid: false, error: `line ${i + 1}: prevHash chain mismatch`, events }
    }
    if (typeof hash !== 'string' || hash !== jsonlChainHash(prevHash, body)) {
      return { path, exists: true, valid: false, error: `line ${i + 1}: hash mismatch`, events }
    }
    events.push(raw as unknown as M4TrialEvent)
  }
  return { path, exists: true, valid: true, error: null, events }
}

function appendTrialEvent(dataRoot: string, fields: Record<string, unknown>): M4TrialEvent {
  const read = readM4TrialEvents(dataRoot)
  if (!read.valid) throw new Error(`m4 trial events invalid: ${read.error ?? 'unknown'}`)
  const seq = read.events.length + 1
  const prevHash = read.events.length === 0 ? ZERO_HASH : (read.events[read.events.length - 1] as M4TrialEvent).hash
  const body: Record<string, unknown> = { schema: M4_TRIAL_SCHEMA, seq, ...fields }
  const event = { ...body, prevHash, hash: jsonlChainHash(prevHash, body) } as unknown as M4TrialEvent
  appendFileSync(m4TrialEventsPath(dataRoot), `${JSON.stringify(event)}\n`, 'utf8')
  return event
}

export function collectM4TrialBaseline(dataRoot: string, atMs = Date.now()): M4TrialBaseline {
  const counts: M4TrialCounts = {
    tasks: 0, taskSteps: 0, evidence: 0, ledgerEvents: 0, taskCheckpoints: 0, taskSnapshots: 0,
    irreversibleActions: 0, memoryTurns: 0, memoryFacts: 0, memoryEvents: 0, costEntries: 0, costUsd: 0,
    explorationRuns: 0, explorationBranches: 0, explorationTombstones: 0, boardEntries: 0,
    episodes: 0, episodeToolCalls: 0, episodeToolErrors: 0, proactiveMentions: 0,
    kbDocs: 0, kbChunks: 0, kbVersions: 0, kbRelations: 0, nativeSessionFiles: 0,
  }
  withDb(dataRoot, 'core.sqlite', (db) => {
    counts.tasks = countRows(db, 'tasks')
    counts.taskSteps = countRows(db, 'task_steps')
    counts.evidence = countRows(db, 'evidence')
    counts.ledgerEvents = countRows(db, 'ledger_events')
    counts.taskCheckpoints = countRows(db, 'task_checkpoints')
    counts.taskSnapshots = countRows(db, 'task_snapshots')
    counts.irreversibleActions = countRows(db, 'task_irreversible_actions')
  }, undefined)
  withDb(dataRoot, 'memory.sqlite', (db) => {
    counts.memoryTurns = countRows(db, 'mem_turns')
    counts.memoryFacts = countRows(db, 'mem_facts')
    counts.memoryEvents = countRows(db, 'memory_events')
  }, undefined)
  withDb(dataRoot, 'cost.sqlite', (db) => {
    counts.costEntries = countRows(db, 'cost_entries')
    counts.costUsd = sumExpr(db, 'cost_entries', 'COALESCE(SUM(usd), 0)')
  }, undefined)
  withDb(dataRoot, 'exploration.sqlite', (db) => {
    counts.explorationRuns = countRows(db, 'exploration_runs')
    counts.explorationBranches = countRows(db, 'exploration_branches')
    counts.explorationTombstones = countRows(db, 'exploration_tombstones')
    counts.boardEntries = countRows(db, 'blackboard_entries')
  }, undefined)
  withDb(dataRoot, 'episodes.sqlite', (db) => {
    counts.episodes = countRows(db, 'episodes')
    counts.episodeToolCalls = sumExpr(db, 'episodes', 'COALESCE(SUM(tool_calls), 0)')
    counts.episodeToolErrors = sumExpr(db, 'episodes', 'COALESCE(SUM(tool_errors), 0)')
  }, undefined)
  withDb(dataRoot, 'proactive.sqlite', (db) => {
    counts.proactiveMentions = countRows(db, 'proactive_mentions')
  }, undefined)
  withDb(dataRoot, 'kb.sqlite', (db) => {
    counts.kbDocs = countRows(db, 'kb_documents')
    counts.kbChunks = countRows(db, 'kb_chunks')
    counts.kbVersions = countRows(db, 'kb_document_versions')
    counts.kbRelations = countRows(db, 'kb_relations')
  }, undefined)
  try {
    counts.nativeSessionFiles = readdirSync(join(dataRoot, NATIVE_SESSIONS_DIR))
      .filter((name) => name.endsWith('.sqlite')).length
  } catch { /* no native sessions dir */ }
  const dataFiles: M4TrialDataFile[] = TRIAL_BASELINE_FILES.map((name) => {
    const file = resolveDataStorePath(dataRoot, name)
    try {
      const st = statSync(file)
      return { name, exists: st.isFile(), bytes: st.isFile() ? st.size : null }
    } catch { return { name, exists: false, bytes: null } }
  })
  return { capturedAtMs: atMs, counts, dataFiles }
}

/** 允许重复调用：已有 start 时原样返回（不追加、不改起算日）。 */
export function startM4Trial(
  dataRoot: string,
  opts: StartM4TrialOptions = {},
): { created: boolean; event: M4TrialStartEvent; path: string } {
  const read = readM4TrialEvents(dataRoot)
  if (!read.valid) throw new Error(`m4 trial events invalid: ${read.error ?? 'unknown'}`)
  const existing = read.events.find((e) => e.kind === 'start') as M4TrialStartEvent | undefined
  if (existing !== undefined) return { created: false, event: existing, path: read.path }
  if (read.events.length > 0) throw new Error('m4 trial events contain non-start records without a start marker')
  const nowMs = opts.nowMs ?? Date.now()
  const targetDays = opts.targetDays ?? M4_TRIAL_TARGET_DAYS
  if (!Number.isInteger(targetDays) || targetDays <= 0) throw new Error('m4 trial targetDays must be a positive integer')
  const note = String(opts.note ?? '').trim().slice(0, 2000)
  const trialId = opts.trialId === undefined || opts.trialId.trim() === ''
    ? `m4trial-${nowMs.toString(36)}-${randomBytes(2).toString('hex')}`
    : opts.trialId.trim()
  if (!/^[A-Za-z0-9._-]+$/.test(trialId)) throw new Error('m4 trial trialId must match [A-Za-z0-9._-]+')
  mkdirSync(dataRoot, { recursive: true })
  const baseline = opts.baseline ?? collectM4TrialBaseline(dataRoot, nowMs)
  const event = appendTrialEvent(dataRoot, {
    kind: 'start', atMs: nowMs, trialId, targetDays, note, baseline,
  }) as M4TrialStartEvent
  return { created: true, event, path: read.path }
}

export function recordMemoryMiss(
  dataRoot: string,
  input: M4MemoryMissInput,
  opts: { nowMs?: number } = {},
): { event: M4TrialMemoryMissEvent; path: string } {
  const read = readM4TrialEvents(dataRoot)
  if (!read.valid) throw new Error(`m4 trial events invalid: ${read.error ?? 'unknown'}`)
  const start = read.events.find((e) => e.kind === 'start') as M4TrialStartEvent | undefined
  if (start === undefined) throw new Error('m4 trial not started: run prts trial start first')
  if (!M4_MEMORY_MISS_CATEGORIES.includes(input?.category as M4MemoryMissCategory)) {
    throw new Error(`m4 memory miss category must be one of: ${M4_MEMORY_MISS_CATEGORIES.join(', ')}`)
  }
  const turnId = String(input?.turnId ?? '').trim()
  const memoryId = String(input?.memoryId ?? '').trim()
  if (turnId === '') throw new Error('m4 memory miss turnId is required')
  if (memoryId === '') throw new Error('m4 memory miss memoryId is required')
  const nowMs = opts.nowMs ?? Date.now()
  if (nowMs < start.atMs) throw new Error('m4 memory miss time is before trial start')
  const sessionId = input.sessionId === undefined || input.sessionId.trim() === '' ? null : input.sessionId.trim()
  const query = input.query === undefined || input.query.trim() === '' ? null : input.query.trim()
  const event = appendTrialEvent(dataRoot, {
    kind: 'memory-miss', atMs: nowMs, category: input.category,
    turnId, memoryId, sessionId, query, note: String(input.note ?? '').trim().slice(0, 2000),
  }) as M4TrialMemoryMissEvent
  return { event, path: read.path }
}
