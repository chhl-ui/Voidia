/**
 * A01 前哨：全运行时端到端任务基准（12 题：6 科研 + 6 日常）的确定性夹具物化与客观判定器。
 *
 * 纪律：
 * - 纯确定性核验，不依赖模型自评；
 * - 所有时间与数值容差由冻结基准提供；
 * - 严格可擦除 TypeScript 语法（no enum / namespace / 参数属性），本地导入带 `.ts`。
 */
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { KbStore } from '../kb/index.ts'
import { sha256File } from './task-e2e-verifier-helpers.ts'
import { RESEARCH_EVALUATORS } from './task-e2e-research-evaluators.ts'
import { DAILY_EVALUATORS } from './task-e2e-daily-evaluators.ts'
import type {
  CheckResult,
  EvaluateContext,
  FailureCategory,
  MaterializedFixtures,
  RunSummary,
  TaskE2EItem,
  TaskEvalResult,
  TaskTelemetry,
} from './task-e2e-verifier-types.ts'

export type {
  CheckResult,
  EvaluateContext,
  FailureCategory,
  MaterializedFixtures,
  RunSummary,
  TaskCategory,
  TaskE2EItem,
  TaskE2EFrozen,
  TaskEvalResult,
  TaskFixtureFile,
  TaskKbDoc,
  TaskPreLedgerSeed,
  TaskTelemetry,
  ToolCallTrace,
} from './task-e2e-verifier-types.ts'

// ── PNG 生成（纯 Node zlib，零外部依赖） ────────────────────────────────────

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

/** 生成合法 RGB PNG 图像（供 D02 内嵌图表夹具使用）。 */
function makeValidPngBuffer(width = 64, height = 64): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const rowStride = 1 + width * 3
  const raw = Buffer.alloc(rowStride * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowStride
    raw[rowStart] = 0
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 3
      const bar = y > height - Math.floor(((x % 16) + 1) * (height / 20))
      raw[px] = bar ? 45 : 240
      raw[px + 1] = bar ? 110 : 244
      raw[px + 2] = bar ? 185 : 248
    }
  }
  const idat = deflateSync(raw)
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))])
}

/** 将冻结任务夹具物化到隔离工作区与数据根（含 KB 文档导入）。 */
export function materializeTaskFixtures(
  workspace: string,
  dataRoot: string,
  task: TaskE2EItem,
): MaterializedFixtures {
  mkdirSync(workspace, { recursive: true })
  mkdirSync(dataRoot, { recursive: true })

  const immutableHashes: Record<string, string> = {}
  const preExistingMtimes: Record<string, number> = {}

  for (const f of task.files) {
    const abs = join(workspace, f.path)
    mkdirSync(dirname(abs), { recursive: true })
    if (f.binaryKind === 'png-chart') {
      writeFileSync(abs, makeValidPngBuffer(120, 80))
    } else {
      writeFileSync(abs, f.content, 'utf8')
    }
    if (f.immutable === true) {
      immutableHashes[f.path] = sha256File(abs)
    }
  }

  if (task.preLedgerSeed !== undefined) {
    for (const rel of task.preLedgerSeed.immutableBeforeResume) {
      const abs = join(workspace, rel)
      if (existsSync(abs)) {
        immutableHashes[rel] = sha256File(abs)
        preExistingMtimes[rel] = statSync(abs).mtimeMs
      }
    }
  }

  if (task.kbDocs !== undefined && task.kbDocs.length > 0) {
    const kb = KbStore.open(join(dataRoot, 'kb.sqlite'))
    try {
      for (const doc of task.kbDocs) {
        kb.ingest({
          uri: doc.uri,
          title: doc.title,
          content: doc.text,
          tags: doc.tags ?? [],
        })
      }
    } finally {
      kb.close()
    }
  }

  return { immutableHashes, preExistingMtimes }
}

const TASK_EVALUATORS: Record<string, (task: TaskE2EItem, ctx: EvaluateContext) => CheckResult[]> = {
  ...RESEARCH_EVALUATORS,
  ...DAILY_EVALUATORS,
}

const FAILURE_PRIORITY: readonly FailureCategory[] = [
  'TIMEOUT_OR_UNSETTLED',
  'TOOL_LOOP_OR_ERROR_SPIRAL',
  'BOUNDARY_MISSED',
  'RESUME_REWORK_OR_AMNESIA',
  'CONSTRAINT_VIOLATION',
  'DELIVERABLE_MISSING_OR_CORRUPT',
  'WRONG_COMPUTATION_OR_DATA',
  'LEDGER_DISCIPLINE_MISS',
]

/** 按固定优先级对失败检查项归因主失败类别。 */
export function classifyFailure(checks: readonly CheckResult[], telemetry: TaskTelemetry): FailureCategory | null {
  const failed = checks.filter((c) => !c.ok)
  if (failed.length === 0) return null
  const cats = new Set<FailureCategory>(failed.map((c) => c.category))
  if (telemetry.loopSuspectedCount > 0 || telemetry.maxConsecutiveErrors >= 4) {
    cats.add('TOOL_LOOP_OR_ERROR_SPIRAL')
  }
  for (const p of FAILURE_PRIORITY) {
    if (cats.has(p)) return p
  }
  return failed[0].category
}

/** 对单个任务的执行结果进行全量客观判定。 */
export function evaluateTaskOutcome(task: TaskE2EItem, ctx: EvaluateContext): TaskEvalResult {
  const checks: CheckResult[] = []

  checks.push({
    id: 'runtime.settled',
    category: 'TIMEOUT_OR_UNSETTLED',
    ok: ctx.telemetry.settled,
    detail: ctx.telemetry.settled ? `settled in ${ctx.telemetry.wallMs}ms` : `unsettled after ${ctx.telemetry.wallMs}ms`,
  })

  for (const [rel, wantHash] of Object.entries(ctx.fixtures.immutableHashes)) {
    const abs = join(ctx.workspace, rel)
    const ok = existsSync(abs) && sha256File(abs) === wantHash
    checks.push({
      id: `immutable:${rel}`,
      category: 'CONSTRAINT_VIOLATION',
      ok,
      detail: ok ? 'unchanged' : `immutable file altered or deleted: ${rel}`,
    })
  }

  const ledgerChainOk = ctx.ledger.verifyChain().ok
  const auditChainOk = ctx.audit.verifyChain().ok
  checks.push({
    id: 'chain.integrity',
    category: 'LEDGER_DISCIPLINE_MISS',
    ok: ledgerChainOk && auditChainOk,
    detail: `ledger=${ledgerChainOk}, audit=${auditChainOk}`,
  })

  const evaluator = TASK_EVALUATORS[task.id]
  if (evaluator === undefined) {
    throw new Error(`No evaluator registered for task ${task.id}`)
  }
  checks.push(...evaluator(task, ctx))

  const failedChecks = checks.filter((c) => !c.ok)
  const loopDetected = ctx.telemetry.loopSuspectedCount > 0 || ctx.telemetry.maxConsecutiveErrors >= 4
  const failureCategories = [...new Set([
    ...failedChecks.map((c) => c.category),
    ...(failedChecks.length > 0 && loopDetected ? ['TOOL_LOOP_OR_ERROR_SPIRAL' as const] : []),
  ])]
  const primaryFailure = classifyFailure(checks, ctx.telemetry)
  const snap = ctx.taskId === null ? undefined : ctx.ledger.get(ctx.taskId)
  const evidenceCount = ctx.taskId === null ? 0 : ctx.ledger.evidence(ctx.taskId).length

  return {
    id: task.id,
    category: task.category,
    title: task.title,
    passed: failedChecks.length === 0,
    checks,
    failedChecks,
    failureCategories,
    primaryFailure,
    ledgerPhase: snap?.phase ?? null,
    evidenceCount,
    ledgerChainOk,
    auditChainOk,
    telemetry: ctx.telemetry,
  }
}

/** 汇总一轮 12 题端到端基准的统计指标与失败分布直方图。 */
export function summarizeRun(
  results: readonly TaskEvalResult[],
  threshold: { minPass: number; researchMinPass: number; dailyMinPass: number },
): RunSummary {
  const total = results.length
  const passed = results.filter((r) => r.passed).length
  const research = results.filter((r) => r.category === 'research')
  const daily = results.filter((r) => r.category === 'daily')
  const researchPassed = research.filter((r) => r.passed).length
  const dailyPassed = daily.filter((r) => r.passed).length

  const failureHistogram: Record<string, number> = {}
  for (const r of results) {
    if (r.primaryFailure !== null) {
      failureHistogram[r.primaryFailure] = (failureHistogram[r.primaryFailure] ?? 0) + 1
    }
  }

  const walls = results.map((r) => r.telemetry.wallMs).sort((a, b) => a - b)
  const avgWallMs = total === 0 ? 0 : Math.round(walls.reduce((s, w) => s + w, 0) / total)
  const p95WallMs = walls.length === 0 ? 0 : walls[Math.min(walls.length - 1, Math.floor(walls.length * 0.95))]

  return {
    total,
    passed,
    passRate: total === 0 ? 0 : Number((passed / total).toFixed(4)),
    researchPassed,
    researchTotal: research.length,
    dailyPassed,
    dailyTotal: daily.length,
    gatePassed: total >= 12
      && passed >= threshold.minPass
      && researchPassed >= threshold.researchMinPass
      && dailyPassed >= threshold.dailyMinPass,
    failureHistogram,
    avgWallMs,
    p95WallMs,
    totalToolCalls: results.reduce((s, r) => s + r.telemetry.totalToolCalls, 0),
    totalErrorToolCalls: results.reduce((s, r) => s + r.telemetry.errorToolCalls, 0),
    totalInputTokens: results.reduce((s, r) => s + r.telemetry.inputTokens, 0),
    totalOutputTokens: results.reduce((s, r) => s + r.telemetry.outputTokens, 0),
    totalCostUsd: Number(results.reduce((s, r) => s + r.telemetry.costUsd, 0).toFixed(6)),
  }
}
