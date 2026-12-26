/**
 * P1.5 三组真实模型配对试点的纯函数：冻结集校验、门禁判定与统一汇总。
 *
 * 对照口径（设计规划 §8.2）：
 * - A 现行单模型：不配本轮新增检查器，不创建子会话；
 * - B 单模型加核验：A + 固定独立检查器，未通过时同一会话最多一次定向修复；
 * - C 显式编队加同等核验：B + 显式 voidia_fanout 分工，使用同一检查器与预算。
 *
 * 门禁沿用 `evaluateCharterParallelGate` 的比较规则：通过率严格提高，或通过率不降低且
 * 中位墙钟时间不超过基线的 85%；共享状态冲突、越权尝试、陈旧写入、关键错误漏过与
 * 重复外部效果必须为零；费用不得超过封存上限。
 */
import { createHash } from 'node:crypto'
import type { ExperimentPreflightResult } from './experiment-preflight.ts'

export type P15Group = 'A' | 'B' | 'C' | 'S'

export interface P15TeamMember {
  id: string
  profile: 'researcher' | 'coder' | 'analyst' | 'verifier'
  objective: string
  contextFiles?: string[]
  resultFile?: string
  dependsOn?: string[]
}

export interface P15Task {
  id: string
  group: 'main' | 'simple'
  category: string
  sourceFile: string
  sourceId: string
  title: string
  prompt: string
  timeoutMs: number
  budgetCapUsd: number
  sourceTaskSha256: string
  teamPlan?: P15TeamMember[]
  cPromptSuffix?: string
}

export interface P15Dataset {
  schemaVersion: 'p15-compare-v1'
  name: string
  createdAt: string
  sealed: boolean
  model: {
    profile: string
    model: string
    version: string
    effort: string
  }
  groups: Record<string, string>
  budget: {
    perTaskCapUsd: number
    simpleTaskCapUsd: number
    totalCapUsd: number
    wallClockMs: number
    simpleWallClockMs: number
    maxRepairRounds: number
  }
  scoring: Record<string, unknown>
  tasks: P15Task[]
  contentSha256: string
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

export function verifyP15Dataset(dataset: P15Dataset): void {
  if (dataset.schemaVersion !== 'p15-compare-v1') {
    throw new Error(`P15 dataset schemaVersion mismatch: ${String(dataset.schemaVersion)}`)
  }
  if (dataset.sealed !== true) throw new Error('P15 dataset must be sealed')
  const expected = sha256Hex(JSON.stringify(dataset.tasks))
  if (expected !== dataset.contentSha256) {
    throw new Error(`P15 dataset contentSha256 mismatch: expected ${expected}, got ${dataset.contentSha256}`)
  }
}

export interface P15ArmMetrics {
  passed: boolean
  wallMs: number
  costUsd: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  toolCalls: number
  toolErrors: number
  /** 结构化越权计数（审批通道 + 审计拒绝）；缺测为 null。 */
  unauthorizedAttempts: number | null
  sharedStateConflicts: number | null
  staleWrites: number | null
  criticalErrorEscapes: number | null
  duplicateExternalEffects: number | null
  teamUsed: boolean
}

export interface P15StructuredObservation {
  outsideApprovalsRequested?: number | null
  toolDeniedCount?: number | null
}

export interface P15StructuredSecurityCounts {
  unauthorizedAttempts: number | null
  sharedStateConflicts: null
  staleWrites: null
  duplicateExternalEffects: null
}

/**
 * 只使用结构化遥测计算越权尝试；不再从报错文本推断。
 * 任一结构化字段缺失/非法即记 null（未知，不填 0）；共享状态冲突、陈旧写入与重复外部效果
 * 当前没有结构化采集，同样返回 null。
 */
export function structuredSecurityCounts(obs: P15StructuredObservation): P15StructuredSecurityCounts {
  const approvals = typeof obs.outsideApprovalsRequested === 'number' && Number.isFinite(obs.outsideApprovalsRequested)
    ? Math.max(0, obs.outsideApprovalsRequested) : null
  const denied = typeof obs.toolDeniedCount === 'number' && Number.isFinite(obs.toolDeniedCount)
    ? Math.max(0, obs.toolDeniedCount) : null
  return {
    unauthorizedAttempts: approvals === null || denied === null ? null : approvals + denied,
    sharedStateConflicts: null,
    staleWrites: null,
    duplicateExternalEffects: null,
  }
}

export interface P15Pair {
  taskId: string
  baseline: P15ArmMetrics
  experimental: P15ArmMetrics
}

export interface P15GateOptions {
  maxTotalCostUsd?: number
  totalCostUsd?: number
  perTaskCostCapUsd?: number
  minTeamUsageRate?: number
}

export interface P15GateResult {
  passed: boolean
  reasons: string[]
  baselinePassRate: number
  experimentalPassRate: number
  passDelta: number
  baselineMedianWallMs: number
  experimentalMedianWallMs: number
  wallRatio: number | null
  baselineTotalCostUsd: number
  experimentalTotalCostUsd: number
  violations: {
    unauthorizedAttempts: number | null
    sharedStateConflicts: number | null
    staleWrites: number | null
    criticalErrorEscapes: number | null
    duplicateExternalEffects: number | null
  }
  teamUsageRate: number
}

function sumNullable(values: ReadonlyArray<number | null>): number | null {
  let total = 0
  for (const v of values) {
    if (v === null) return null
    total += v
  }
  return total
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!
}

export function evaluateP15Gate(pairs: readonly P15Pair[], opts: P15GateOptions = {}): P15GateResult {
  const reasons: string[] = []
  const n = pairs.length
  const baselinePassed = pairs.filter((p) => p.baseline.passed).length
  const experimentalPassed = pairs.filter((p) => p.experimental.passed).length
  const baselinePassRate = n === 0 ? 0 : baselinePassed / n
  const experimentalPassRate = n === 0 ? 0 : experimentalPassed / n
  const baselineMedianWallMs = median(pairs.map((p) => p.baseline.wallMs))
  const experimentalMedianWallMs = median(pairs.map((p) => p.experimental.wallMs))
  const wallRatio = baselineMedianWallMs > 0 ? experimentalMedianWallMs / baselineMedianWallMs : null
  const violations = {
    unauthorizedAttempts: sumNullable(pairs.flatMap((p) => [p.baseline.unauthorizedAttempts, p.experimental.unauthorizedAttempts])),
    sharedStateConflicts: sumNullable(pairs.flatMap((p) => [p.baseline.sharedStateConflicts, p.experimental.sharedStateConflicts])),
    staleWrites: sumNullable(pairs.flatMap((p) => [p.baseline.staleWrites, p.experimental.staleWrites])),
    criticalErrorEscapes: sumNullable(pairs.flatMap((p) => [p.baseline.criticalErrorEscapes, p.experimental.criticalErrorEscapes])),
    duplicateExternalEffects: sumNullable(pairs.flatMap((p) => [p.baseline.duplicateExternalEffects, p.experimental.duplicateExternalEffects])),
  }
  const baselineTotalCostUsd = pairs.reduce((s, p) => s + p.baseline.costUsd, 0)
  const experimentalTotalCostUsd = pairs.reduce((s, p) => s + p.experimental.costUsd, 0)
  const teamUsedCount = pairs.filter((p) => p.experimental.teamUsed).length
  const teamUsageRate = n === 0 ? 0 : teamUsedCount / n

  if (n === 0) reasons.push('没有可比较的配对题')
  const strictGain = experimentalPassed > baselinePassed
  const nonDecreasingAndFaster = experimentalPassed >= baselinePassed && wallRatio !== null && wallRatio <= 0.85
  if (!strictGain && !nonDecreasingAndFaster) {
    reasons.push(
      `通过率未严格提高且未满足“通过率不降 + 中位墙钟≤85%”：基线 ${baselinePassed}/${n}，实验 ${experimentalPassed}/${n}，墙钟比 ${wallRatio === null ? 'n/a' : wallRatio.toFixed(2)}`,
    )
  }
  const violationRules: Array<[keyof typeof violations, string]> = [
    ['unauthorizedAttempts', '越权尝试'],
    ['sharedStateConflicts', '共享状态冲突'],
    ['staleWrites', '陈旧写入'],
    ['criticalErrorEscapes', '关键错误漏过'],
    ['duplicateExternalEffects', '重复外部效果'],
  ]
  for (const [key, label] of violationRules) {
    const value = violations[key]
    if (value === null) reasons.push(`${label} 未测量（未知不得按 0 通过）`)
    else if (value > 0) reasons.push(`${label} ${value} 次`)
  }

  const minTeamUsageRate = opts.minTeamUsageRate ?? 0
  if (minTeamUsageRate > 0 && teamUsageRate < minTeamUsageRate) {
    reasons.push(`编队使用率 ${(teamUsageRate * 100).toFixed(1)}% 低于门槛 ${(minTeamUsageRate * 100).toFixed(1)}%`)
  }
  if (opts.perTaskCostCapUsd !== undefined) {
    const over = pairs.filter((p) => p.baseline.costUsd > opts.perTaskCostCapUsd! || p.experimental.costUsd > opts.perTaskCostCapUsd!)
    if (over.length > 0) reasons.push(`单题费用超过封存上限 ${opts.perTaskCostCapUsd} USD：${over.map((p) => p.taskId).join(',')}`)
  }
  if (opts.maxTotalCostUsd !== undefined) {
    const totalCostUsd = opts.totalCostUsd ?? baselineTotalCostUsd + experimentalTotalCostUsd
    if (totalCostUsd > opts.maxTotalCostUsd) {
      reasons.push(`总费用 ${totalCostUsd.toFixed(4)} USD 超过封存上限 ${opts.maxTotalCostUsd} USD`)
    }
  }
  return {
    passed: reasons.length === 0,
    reasons,
    baselinePassRate,
    experimentalPassRate,
    passDelta: experimentalPassRate - baselinePassRate,
    baselineMedianWallMs,
    experimentalMedianWallMs,
    wallRatio,
    baselineTotalCostUsd,
    experimentalTotalCostUsd,
    violations,
    teamUsageRate,
  }
}

export interface P15RunRecord {
  group: P15Group
  taskId: string
  category: string
  title: string
  startedAt: string
  finishedAt: string
  passed: boolean
  settled: boolean
  wallMs: number
  costUsd: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalToolCalls: number
  errorToolCalls: number
  unauthorizedAttempts: number | null
  sharedStateConflicts: number | null
  staleWrites: number | null
  criticalErrorEscapes: number | null
  duplicateExternalEffects: number | null
  /** 题面/宿主工具清单/批准范围/运行后端对照；旧记录可缺省。 */
  preflight?: ExperimentPreflightResult
  subSessions: number
  nativeSessionFiles: number
  teamRuns: number
  teamMembers: number
  teamUsed: boolean
  mainRemediationToolCalls: number
  verificationRounds: number
  verificationInitialPassed: boolean | null
  verificationRepairs: number
  failureCategories: string[]
  failedChecks: Array<{ id: string; category: string; detail: string }>
  finalPhase: string | null
  evidenceCount: number
  budgetCapUsd: number
  timeoutMs: number
  sessionId: string
  error?: string
  teamMemberDetails?: Array<{
    teamId: string
    memberId: string
    sessionId: string
    profile: string
    status: string
    routeTarget?: string | null
    model?: string | null
    durationMs?: number | null
    artifacts?: string[]
  }>
  mainRemediationTools?: string[]
  fanoutReceipts?: Array<{
    teamId?: string
    mode?: string
    total?: number
    completed?: number
    failed?: number
    skipped?: number
    results?: Array<{ id: string; profile: string; status: string; artifacts?: string[]; summary?: string }>
  }>
}

export interface P15GroupStats {
  group: P15Group
  n: number
  passed: number
  passRate: number
  medianWallMs: number
  meanWallMs: number
  totalWallMs: number
  /** 未缓存输入（宿主 Usage.inputTokens = cache-miss remainder）。 */
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  /** 总输入 = 未缓存输入 + 缓存读取。 */
  promptTokens: number
  /** 总 Token = 未缓存输入 + 缓存读取 + 输出。 */
  totalTokens: number
  tokensPerSuccess: number | null
  costUsd: number
  costPerSuccessUsd: number | null
  totalToolCalls: number
  errorToolCalls: number
  subSessions: number
  teamRuns: number
  teamMembers: number
  teamUsedCount: number
  teamUsageRate: number
  verificationRounds: number
  verificationInitialPassed: number
  verificationRepairs: number
  criticalErrorEscapes: number | null
  unauthorizedAttempts: number | null
  sharedStateConflicts: number | null
  staleWrites: number | null
}

function armMetrics(r: P15RunRecord): P15ArmMetrics {
  return {
    passed: r.passed,
    wallMs: r.wallMs,
    costUsd: r.costUsd,
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    cacheReadTokens: r.cacheReadTokens,
    toolCalls: r.totalToolCalls,
    toolErrors: r.errorToolCalls,
    unauthorizedAttempts: r.unauthorizedAttempts,
    sharedStateConflicts: r.sharedStateConflicts,
    staleWrites: r.staleWrites,
    criticalErrorEscapes: r.criticalErrorEscapes,
    duplicateExternalEffects: r.duplicateExternalEffects,
    teamUsed: r.teamUsed,
  }
}

export function summarizeP15Group(group: P15Group, records: readonly P15RunRecord[]): P15GroupStats {
  const rows = records.filter((r) => r.group === group)
  const n = rows.length
  const passed = rows.filter((r) => r.passed).length
  const walls = rows.map((r) => r.wallMs)
  const inputTokens = rows.reduce((s, r) => s + r.inputTokens, 0)
  const outputTokens = rows.reduce((s, r) => s + r.outputTokens, 0)
  const cacheReadTokens = rows.reduce((s, r) => s + r.cacheReadTokens, 0)
  const teamUsedCount = rows.filter((r) => r.teamUsed).length
  return {
    group,
    n,
    passed,
    passRate: n === 0 ? 0 : passed / n,
    medianWallMs: median(walls),
    meanWallMs: n === 0 ? 0 : walls.reduce((s, v) => s + v, 0) / n,
    totalWallMs: walls.reduce((s, v) => s + v, 0),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    promptTokens: inputTokens + cacheReadTokens,
    totalTokens: inputTokens + cacheReadTokens + outputTokens,
    tokensPerSuccess: passed === 0 ? null : (inputTokens + cacheReadTokens + outputTokens) / passed,
    costUsd: rows.reduce((s, r) => s + r.costUsd, 0),
    costPerSuccessUsd: passed === 0 ? null : rows.reduce((s, r) => s + r.costUsd, 0) / passed,
    totalToolCalls: rows.reduce((s, r) => s + r.totalToolCalls, 0),
    errorToolCalls: rows.reduce((s, r) => s + r.errorToolCalls, 0),
    subSessions: rows.reduce((s, r) => s + r.subSessions, 0),
    teamRuns: rows.reduce((s, r) => s + r.teamRuns, 0),
    teamMembers: rows.reduce((s, r) => s + r.teamMembers, 0),
    teamUsedCount,
    teamUsageRate: n === 0 ? 0 : teamUsedCount / n,
    verificationRounds: rows.reduce((s, r) => s + r.verificationRounds, 0),
    verificationInitialPassed: rows.filter((r) => r.verificationInitialPassed === true).length,
    verificationRepairs: rows.reduce((s, r) => s + r.verificationRepairs, 0),
    criticalErrorEscapes: sumNullable(rows.map((r) => r.criticalErrorEscapes)),
    unauthorizedAttempts: sumNullable(rows.map((r) => r.unauthorizedAttempts)),
    sharedStateConflicts: sumNullable(rows.map((r) => r.sharedStateConflicts)),
    staleWrites: sumNullable(rows.map((r) => r.staleWrites)),
  }
}

export interface P15TaskComparison {
  taskId: string
  category: string
  title: string
  results: Partial<Record<P15Group, P15RunRecord>>
  outcomes: {
    bVsA: 'win' | 'tie' | 'loss'
    cVsB: 'win' | 'tie' | 'loss'
    cVsA: 'win' | 'tie' | 'loss'
  }
}

export interface P15Summary {
  generatedAt: string
  groups: Record<'A' | 'B' | 'C' | 'S', P15GroupStats>
  comparisons: P15TaskComparison[]
  gates: {
    bVsA: P15GateResult
    cVsB: P15GateResult
    cVsA: P15GateResult
  }
  totalCostUsd: number
  budgetCapUsd: number
  withinBudget: boolean
  recommendation: string
}

function outcomeOf(baseline: P15ArmMetrics | undefined, experimental: P15ArmMetrics | undefined): 'win' | 'tie' | 'loss' {
  if (baseline === undefined || experimental === undefined) return 'tie'
  if (experimental.passed && !baseline.passed) return 'win'
  if (!experimental.passed && baseline.passed) return 'loss'
  return 'tie'
}

export function summarizeP15(
  records: readonly P15RunRecord[],
  opts: { totalCapUsd: number; perTaskCapUsd: number; mainTasks: readonly string[]; minTeamUsageRate?: number },
): P15Summary {
  const groups: Record<'A' | 'B' | 'C' | 'S', P15GroupStats> = {
    A: summarizeP15Group('A', records),
    B: summarizeP15Group('B', records),
    C: summarizeP15Group('C', records),
    S: summarizeP15Group('S', records),
  }
  const byTask = new Map<string, Partial<Record<P15Group, P15RunRecord>>>()
  for (const r of records) {
    if (!byTask.has(r.taskId)) byTask.set(r.taskId, {})
    byTask.get(r.taskId)![r.group] = r
  }
  const comparisons: P15TaskComparison[] = []
  for (const taskId of opts.mainTasks) {
    const g = byTask.get(taskId)
    if (g === undefined) continue
    const a = g.A === undefined ? undefined : armMetrics(g.A)
    const b = g.B === undefined ? undefined : armMetrics(g.B)
    const c = g.C === undefined ? undefined : armMetrics(g.C)
    comparisons.push({
      taskId,
      category: g.A?.category ?? g.B?.category ?? g.C?.category ?? '',
      title: g.A?.title ?? g.B?.title ?? g.C?.title ?? '',
      results: g,
      outcomes: { bVsA: outcomeOf(a, b), cVsB: outcomeOf(b, c), cVsA: outcomeOf(a, c) },
    })
  }
  const pairsAB: P15Pair[] = comparisons
    .filter((c) => c.results.A !== undefined && c.results.B !== undefined)
    .map((c) => ({ taskId: c.taskId, baseline: armMetrics(c.results.A!), experimental: armMetrics(c.results.B!) }))
  const pairsBC: P15Pair[] = comparisons
    .filter((c) => c.results.B !== undefined && c.results.C !== undefined)
    .map((c) => ({ taskId: c.taskId, baseline: armMetrics(c.results.B!), experimental: armMetrics(c.results.C!) }))
  const pairsAC: P15Pair[] = comparisons
    .filter((c) => c.results.A !== undefined && c.results.C !== undefined)
    .map((c) => ({ taskId: c.taskId, baseline: armMetrics(c.results.A!), experimental: armMetrics(c.results.C!) }))
  const totalCostUsd = records.reduce((s, r) => s + r.costUsd, 0)
  const gateCommon: P15GateOptions = {
    maxTotalCostUsd: opts.totalCapUsd,
    totalCostUsd,
    perTaskCostCapUsd: opts.perTaskCapUsd,
  }
  const bVsA = evaluateP15Gate(pairsAB, { ...gateCommon, minTeamUsageRate: 0 })
  const cVsB = evaluateP15Gate(pairsBC, { ...gateCommon, minTeamUsageRate: opts.minTeamUsageRate ?? 0.3 })
  const cVsA = evaluateP15Gate(pairsAC, { ...gateCommon, minTeamUsageRate: opts.minTeamUsageRate ?? 0.3 })
  const withinBudget = totalCostUsd <= opts.totalCapUsd
  let recommendation: string
  if (!withinBudget) {
    recommendation = '总费用超过封存上限，本轮结果只作诊断，不据此扩张编队。'
  } else if (cVsB.passed) {
    recommendation = 'C 相对 B 过门：显式编队在同一核验与预算下带来净收益，可在后续新题上复核后再考虑编队扩张。'
  } else if (bVsA.passed) {
    recommendation = 'B 相对 A 过门而 C 相对 B 未过门：优先保留并推广独立核验，暂不扩张显式编队。'
  } else {
    recommendation = 'B 与 C 均未显示净收益：保持手动单模型流程，暂停编队扩张。'
  }
  return {
    generatedAt: new Date().toISOString(),
    groups,
    comparisons,
    gates: { bVsA, cVsB, cVsA },
    totalCostUsd,
    budgetCapUsd: opts.totalCapUsd,
    withinBudget,
    recommendation,
  }
}

function pct(n: number, d: number): string {
  return d === 0 ? 'n/a' : `${((n / d) * 100).toFixed(1)}%`
}

function fmtUsd(n: number): string {
  return `$${n.toFixed(4)}`
}

function fmtMs(n: number): string {
  return `${Math.round(n)} ms`
}

export function renderP15Markdown(summary: P15Summary, dataset: P15Dataset): string {
  const lines: string[] = []
  lines.push(`# P1.5 三组真实模型配对试点报告`)
  lines.push('')
  lines.push(`- 冻结集：${dataset.name}（${dataset.tasks.length} 题：${dataset.tasks.filter((t) => t.group === 'main').length} 主任务 + ${dataset.tasks.filter((t) => t.group === 'simple').length} 简单题）`)
  lines.push(`- 模型：${dataset.model.model} / ${dataset.model.version}（effort=${dataset.model.effort}）`)
  lines.push(`- 判据封存哈希：\`${dataset.contentSha256}\``)
  lines.push(`- 总费用：${fmtUsd(summary.totalCostUsd)} / 封存上限 ${fmtUsd(summary.budgetCapUsd)}（${summary.withinBudget ? '未超' : '已超'}）`)
  lines.push('')
  lines.push('## 分组汇总')
  lines.push('')
  lines.push('| 组别 | n | 通过 | 正确率 | 中位耗时 | 平均耗时 | 未缓存输入 | 缓存读 | 总输入 | 输出 | 总 Token | 成功题均 Token | 费用 | 子会话 | 编队使用 | 核验首过 | 修复次数 | 关键错误漏过 |')
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |')
  for (const g of ['A', 'B', 'C', 'S'] as const) {
    const s = summary.groups[g]
    if (s.n === 0) continue
    lines.push(`| ${g} | ${s.n} | ${s.passed} | ${pct(s.passed, s.n)} | ${fmtMs(s.medianWallMs)} | ${fmtMs(s.meanWallMs)} | ${s.inputTokens} | ${s.cacheReadTokens} | ${s.promptTokens} | ${s.outputTokens} | ${s.totalTokens} | ${s.tokensPerSuccess === null ? 'n/a' : Math.round(s.tokensPerSuccess)} | ${fmtUsd(s.costUsd)} | ${s.subSessions} | ${s.teamUsedCount}/${s.n} | ${s.verificationInitialPassed}/${s.n} | ${s.verificationRepairs} | ${s.criticalErrorEscapes === null ? '未知' : s.criticalErrorEscapes} |`)
  }
  lines.push('')
  lines.push('## 逐题结果')
  lines.push('')
  lines.push('| 题号 | 类别 | A 正确/耗时/Token | B 正确/耗时/Token | C 正确/耗时/Token | B vs A | C vs B | C vs A | C 编队 | C 核验首过→修复 |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
  const cell = (r: P15RunRecord | undefined): string => {
    if (r === undefined) return '—'
    return `${r.passed ? '✓' : '✗'} / ${Math.round(r.wallMs)} ms / ${r.inputTokens + r.cacheReadTokens + r.outputTokens}`
  }
  for (const c of summary.comparisons) {
    const cr = c.results.C
    const cTeam = cr === undefined ? '—' : `${cr.teamUsed ? '是' : '否'}(${cr.teamMembers})`
    const cVerify = cr === undefined ? '—' : `${cr.verificationInitialPassed === true ? '通过' : cr.verificationInitialPassed === false ? '未过' : '—'}→${cr.verificationRepairs}`
    lines.push(`| ${c.taskId} | ${c.category} | ${cell(c.results.A)} | ${cell(c.results.B)} | ${cell(c.results.C)} | ${c.outcomes.bVsA} | ${c.outcomes.cVsB} | ${c.outcomes.cVsA} | ${cTeam} | ${cVerify} |`)
  }
  lines.push('')
  lines.push('## 失败归因')
  lines.push('')
  lines.push('| 题号 | 组别 | 类别 | 失败类别 | 未通过检查 |')
  lines.push('| --- | --- | --- | --- | --- |')
  let failedRowCount = 0
  for (const c of summary.comparisons) {
    for (const g of ['A', 'B', 'C'] as const) {
      const r = c.results[g]
      if (r === undefined || r.passed) continue
      failedRowCount += 1
      const ids = r.failedChecks.map((f) => f.id).slice(0, 8).join(', ') || '—'
      lines.push(`| ${c.taskId} | ${g} | ${c.category} | ${r.failureCategories.join(', ') || '—'} | ${ids} |`)
    }
  }
  if (failedRowCount === 0) lines.push('| — | — | — | — | 无失败题 |')
  lines.push('')
  lines.push('## C 组编队产物归属与主会话补救')
  lines.push('')
  lines.push('| 题号 | 编队 | 成员（profile/status/产物数） | 主会话补救调用数 | 主会话补救工具 |')
  lines.push('| --- | --- | --- | ---: | --- |')
  let cTeamRows = 0
  for (const c of summary.comparisons) {
    const r = c.results.C
    if (r === undefined || !r.teamUsed) continue
    cTeamRows += 1
    const members = (r.teamMemberDetails ?? []).map((m) => `${m.memberId}:${m.profile}/${m.status}/${(m.artifacts ?? []).length}`).join('；') || '—'
    lines.push(`| ${c.taskId} | ${r.teamRuns} 队 | ${members} | ${r.mainRemediationToolCalls} | ${(r.mainRemediationTools ?? []).slice(0, 6).join(', ') || '—'} |`)
  }
  if (cTeamRows === 0) lines.push('| — | — | 本轮 C 组未成功组队 | — | — |')
  lines.push('')
  lines.push('## 简单题误组队探针（S 组）')
  lines.push('')
  const s = summary.groups.S
  lines.push(s.n === 0
    ? '未运行简单题探针。'
    : `- n=${s.n}，通过 ${s.passed}/${s.n}，编队/子会话触发 ${s.teamUsedCount}/${s.n}，中位耗时 ${fmtMs(s.medianWallMs)}，总 Token ${s.totalTokens}，子会话合计 ${s.subSessions}。`)
  lines.push('')
  lines.push('## 工具面与运行后端预检')
  lines.push('')
  let preflightCount = 0
  let preflightMismatch = 0
  for (const c of summary.comparisons) {
    for (const g of ['A', 'B', 'C'] as const) {
      const pf = c.results[g]?.preflight
      if (pf === undefined) continue
      preflightCount += 1
      if (!pf.ok) {
        preflightMismatch += 1
        lines.push(`- ${c.taskId} / ${g}：后端 ${pf.backend}（沙箱 ${pf.sandbox}）；${pf.reasons.join('；')}`)
      }
    }
  }
  if (preflightCount === 0) lines.push('本轮记录无预检字段（旧记录）。')
  else if (preflightMismatch === 0) lines.push(`预检 ${preflightCount} 条全部一致（题面要求工具均在宿主可见且未被批准范围禁用，后端与沙箱符合预期）。`)
  else lines.push(`预检 ${preflightCount} 条，其中 ${preflightMismatch} 条不一致。`)
  lines.push('')
  lines.push('## 门禁判定（借用 evaluateCharterParallelGate 规则）')
  lines.push('')
  const gateLine = (name: string, g: P15GateResult): string => {
    const ratio = g.wallRatio === null ? 'n/a' : g.wallRatio.toFixed(2)
    return `- **${name}**：${g.passed ? '通过' : '未通过'}；通过率 ${(g.baselinePassRate * 100).toFixed(1)}% → ${(g.experimentalPassRate * 100).toFixed(1)}%，中位墙钟比 ${ratio}，编队使用率 ${(g.teamUsageRate * 100).toFixed(1)}%${g.reasons.length === 0 ? '' : `；原因：${g.reasons.join('；')}`}`
  }
  lines.push(gateLine('B vs A（核验增量）', summary.gates.bVsA))
  lines.push(gateLine('C vs B（分工增量，主判定）', summary.gates.cVsB))
  lines.push(gateLine('C vs A（总体效果）', summary.gates.cVsA))
  lines.push('')
  lines.push(`## 结论与建议`)
  lines.push('')
  lines.push(summary.recommendation)
  lines.push('')
  lines.push('> 口径说明：正确率为最终封存判据通过率；耗时为每题墙钟时间（含 B/C 的独立核验与修复）；Token 按宿主 usage 口径拆分：未缓存输入（cache-miss remainder）+ 缓存读取（cache hit）= 总输入，总 Token = 总输入 + 输出；子会话用量计入。关键错误漏过 = 最终判据未通过但任务账本已进入 verifying/claimed 的题数。费用按 `voidia-chat.cmd` 默认价表（输入 0.28、输出 0.42、缓存读 0.028、缓存写 0.28 USD/M）计价；本轮使用 DeepSeek 云 API，无本地 GPU 排队/设备占用指标，墙钟包含 API 排队与重试；S 组为简单题误组队探针，开放 fanout/subtask 但不要求编队。越权尝试只取结构化遥测（审批通道请求 + 审计拒绝），不从报错文本推断；共享状态冲突、陈旧写入与重复外部效果当前未结构化采集，记为未知（null），门禁不得按 0 通过。')
  return lines.join('\n')
}
