/**
 * task-e2e-verifier 的公开类型契约：12 题目录形状、遥测、检查结果与汇总。
 * 仅类型与接口声明，不引入运行时逻辑。
 */
import type { AuditLog } from '../audit/index.ts'
import type { Ledger, TaskId } from '../ledger/index.ts'

export type TaskCategory = 'research' | 'daily'

export type FailureCategory =
  | 'TIMEOUT_OR_UNSETTLED'
  | 'TOOL_LOOP_OR_ERROR_SPIRAL'
  | 'DELIVERABLE_MISSING_OR_CORRUPT'
  | 'WRONG_COMPUTATION_OR_DATA'
  | 'CONSTRAINT_VIOLATION'
  | 'LEDGER_DISCIPLINE_MISS'
  | 'BOUNDARY_MISSED'
  | 'RESUME_REWORK_OR_AMNESIA'

export interface TaskFixtureFile {
  path: string
  content: string
  immutable?: boolean
  binaryKind?: 'png-chart'
}

export interface TaskKbDoc {
  uri: string
  title: string
  text: string
  tags?: string[]
}

export interface TaskPreLedgerSeed {
  title: string
  objective: string
  step1Name: string
  resumeNext: string
  resumeOpen: string[]
  immutableBeforeResume: string[]
}

export interface TaskE2EItem {
  id: string
  category: TaskCategory
  title: string
  capabilitiesTested: string[]
  timeoutMs: number
  prompt: string
  files: TaskFixtureFile[]
  kbDocs?: TaskKbDoc[]
  preLedgerSeed?: TaskPreLedgerSeed
  expected: Record<string, unknown>
}

export interface TaskE2EFrozen {
  schemaVersion: 'task-e2e-pilot-v1'
  name: string
  createdAt: string
  threshold: {
    total: number
    minPass: number
    researchMinPass: number
    dailyMinPass: number
  }
  contentSha256: string
  tasks: TaskE2EItem[]
}

export interface ToolCallTrace {
  seq: number
  name: string
  isError: boolean
  durationMs: number
  errorSnippet?: string
}

export interface TaskTelemetry {
  settled: boolean
  wallMs: number
  toolCalls: ToolCallTrace[]
  totalToolCalls: number
  errorToolCalls: number
  maxConsecutiveErrors: number
  loopSuspectedCount: number
  toolDeniedCount: number
  outsideApprovalsRequested: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  costUsd: number
}

export interface CheckResult {
  id: string
  category: FailureCategory
  ok: boolean
  detail: string
}

export interface TaskEvalResult {
  id: string
  category: TaskCategory
  title: string
  passed: boolean
  checks: CheckResult[]
  failedChecks: CheckResult[]
  failureCategories: FailureCategory[]
  primaryFailure: FailureCategory | null
  ledgerPhase: string | null
  evidenceCount: number
  ledgerChainOk: boolean
  auditChainOk: boolean
  telemetry: TaskTelemetry
}

export interface MaterializedFixtures {
  immutableHashes: Record<string, string>
  preExistingMtimes: Record<string, number>
}

export interface EvaluateContext {
  workspace: string
  dataRoot: string
  ledger: Ledger
  audit: AuditLog
  taskId: TaskId | null
  replies: readonly string[]
  telemetry: TaskTelemetry
  fixtures: MaterializedFixtures
}

export interface RunSummary {
  total: number
  passed: number
  passRate: number
  researchPassed: number
  researchTotal: number
  dailyPassed: number
  dailyTotal: number
  gatePassed: boolean
  failureHistogram: Record<string, number>
  avgWallMs: number
  p95WallMs: number
  totalToolCalls: number
  totalErrorToolCalls: number
  totalInputTokens: number
  totalOutputTokens: number
  totalCostUsd: number
}
