import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { openReadOnlyDb } from '../src/chain/sqlite-util.ts'
import { runSingleE2ETask } from '../src/bench/task-e2e-runner.ts'
import {
  renderP15Markdown,
  sha256Hex,
  structuredSecurityCounts,
  summarizeP15,
  verifyP15Dataset,
} from '../src/bench/p15-compare.ts'

const root = process.cwd()
const frozenPath = join(root, 'bench', 'p15-compare-20261222.json')
const args = process.argv.slice(2)
function argValue(name) {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}
const outDir = resolve(argValue('--out') ?? 'C:/voidia-benchmark/p15-compare-20261222')
const resume = args.includes('--resume')
const force = args.includes('--force')
const dry = args.includes('--dry')
const onlyRaw = argValue('--only')
const groupRaw = argValue('--group')
const onlyIds = onlyRaw === undefined ? undefined : new Set(onlyRaw.split(',').map((s) => s.trim()).filter(Boolean).map((s) => (s.startsWith('P15-') ? s : `P15-${s}`)))
const groupFilter = groupRaw === undefined ? undefined : new Set(groupRaw.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean))

const dataset = JSON.parse(readFileSync(frozenPath, 'utf8'))
verifyP15Dataset(dataset)
if (dataset.model.model !== 'deepseek-flash') {
  throw new Error(`unexpected frozen model: ${dataset.model.model}`)
}

const sourceCache = new Map()
function loadSourceTask(ft) {
  if (!sourceCache.has(ft.sourceFile)) {
    const path = join(root, 'bench', ft.sourceFile)
    sourceCache.set(ft.sourceFile, JSON.parse(readFileSync(path, 'utf8')))
  }
  const frozen = sourceCache.get(ft.sourceFile)
  const srcTask = frozen.tasks.find((t) => t.id === ft.sourceId)
  if (srcTask === undefined) throw new Error(`source task missing: ${ft.sourceFile}/${ft.sourceId}`)
  const actualHash = sha256Hex(JSON.stringify(srcTask))
  if (actualHash !== ft.sourceTaskSha256) {
    throw new Error(`source task hash mismatch for ${ft.id}: ${actualHash} !== ${ft.sourceTaskSha256}`)
  }
  const schema = String(frozen.schemaVersion ?? '')
  return {
    task: { ...srcTask, prompt: ft.prompt, timeoutMs: ft.timeoutMs, budgetCapUsd: ft.budgetCapUsd },
    isBatch2: schema === 'task-e2e-batch2-v1',
    isDeclarative: schema === 'task-e2e-batch3-v1' || schema === 'task-e2e-pool-c-sealed-v1' || schema === 'exploration-ab-v1',
  }
}

const tasksById = new Map(dataset.tasks.map((t) => [t.id, t]))
const mainTasks = dataset.tasks.filter((t) => t.group === 'main')
const simpleTasks = dataset.tasks.filter((t) => t.group === 'simple')

function rotateOrder(index) {
  const base = ['A', 'B', 'C']
  const shift = index % 3
  return [...base.slice(shift), ...base.slice(0, shift)]
}

const schedule = []
mainTasks.forEach((ft, i) => {
  for (const group of rotateOrder(i)) schedule.push({ ft, group })
})
for (const ft of simpleTasks) schedule.push({ ft, group: 'S' })

const filteredSchedule = schedule.filter(({ ft, group }) => {
  if (onlyIds !== undefined && !onlyIds.has(ft.id)) return false
  if (groupFilter !== undefined && !groupFilter.has(group)) return false
  return true
})

if (dry) {
  console.log(JSON.stringify({ outDir, schedule: filteredSchedule.map((s) => `${s.group}:${s.ft.id}`), total: filteredSchedule.length }, null, 2))
  process.exit(0)
}

const resultsDir = join(outDir, 'results')
const workDir = join(outDir, 'work')
mkdirSync(resultsDir, { recursive: true })
mkdirSync(workDir, { recursive: true })
const progressPath = join(outDir, 'progress.log')

function logLine(line) {
  const text = `[${new Date().toISOString()}] ${line}`
  console.log(text)
  try { writeFileSync(progressPath, `${text}\n`, { flag: 'a' }) } catch { /* ignore */ }
}

function atomicWriteJson(path, value) {
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(tmp, path)
}

function extractToolText(res) {
  if (Array.isArray(res?.content)) {
    return res.content.map((b) => (typeof b === 'string' ? b : String(b?.text ?? ''))).join('\n')
  }
  if (typeof res?.content === 'string') return res.content
  return ''
}

function compactFanoutResult(res) {
  const text = extractToolText(res)
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { parseError: true, text: text.slice(0, 600) }
  }
  return {
    teamId: parsed.teamId,
    mode: parsed.mode,
    total: parsed.total,
    completed: parsed.completed,
    failed: parsed.failed,
    skipped: parsed.skipped,
    tainted: parsed.tainted,
    boardCount: parsed.boardCount,
    verification: parsed.verification,
    verificationGap: parsed.verificationGap,
    results: Array.isArray(parsed.results)
      ? parsed.results.map((r) => ({
          id: r.id,
          profile: r.profile,
          status: r.status,
          durationMs: r.durationMs,
          error: r.error,
          artifacts: r.artifacts,
          summary: typeof r.summary === 'string' ? r.summary.slice(0, 400) : r.summary,
          verification: r.verification,
        }))
      : [],
  }
}

function readHostRecords(dataRoot, sessionId, telemetry) {
  let nativeSessionFiles = 0
  let mainSessionFileFound = false
  let nativeFileNames = []
  try {
    const dir = join(dataRoot, 'native-sessions')
    nativeFileNames = readdirSync(dir).filter((f) => f.endsWith('.sqlite'))
    nativeSessionFiles = nativeFileNames.length
    mainSessionFileFound = nativeFileNames.some((f) => f.includes(sessionId))
  } catch { /* no native-sessions dir */ }
  let teamRuns = []
  let teamMembers = []
  const db = openReadOnlyDb(join(dataRoot, 'exploration.sqlite'))
  if (db !== undefined) {
    try {
      const runs = db.prepare('SELECT team_id, status, created_at_ms, finished_at_ms FROM team_runs ORDER BY created_at_ms ASC').all()
      teamRuns = runs.map((r) => ({ teamId: r.team_id, status: r.status, createdAtMs: r.created_at_ms, finishedAtMs: r.finished_at_ms }))
      const members = db.prepare('SELECT team_id, member_id, session_id, profile, status, route_target, model, duration_ms, artifacts_json FROM team_members ORDER BY created_at_ms ASC').all()
      teamMembers = members.map((r) => ({
        teamId: r.team_id, memberId: r.member_id, sessionId: r.session_id, profile: r.profile,
        status: r.status, routeTarget: r.route_target, model: r.model, durationMs: r.duration_ms,
        artifacts: r.artifacts_json ? JSON.parse(r.artifacts_json) : [],
      }))
    } catch { /* table missing */ } finally {
      db.close()
    }
  }
  const distinctToolSessionIds = new Set((telemetry.toolCalls ?? []).map((c) => c.sessionId).filter((s) => typeof s === 'string' && s !== ''))
  const extraNativeFiles = mainSessionFileFound ? Math.max(0, nativeSessionFiles - 1) : nativeSessionFiles
  const subSessions = Math.max(extraNativeFiles, Math.max(0, distinctToolSessionIds.size - 1))
  return {
    nativeSessionFiles,
    mainSessionFileFound,
    nativeFileNames,
    extraNativeFiles,
    distinctToolSessionIds: distinctToolSessionIds.size,
    subSessions,
    teamRuns,
    teamMembers,
  }
}

function countMainRemediation(telemetry, sessionId) {
  const calls = Array.isArray(telemetry.toolCalls) ? telemetry.toolCalls : []
  const fanoutIndex = calls.findIndex((c) => c.name === 'voidia_fanout' && c.isError !== true)
  if (fanoutIndex < 0) return 0
  return calls.slice(fanoutIndex + 1).filter((c) => c.sessionId === sessionId).length
}

function summarizeToolCalls(telemetry) {
  const calls = Array.isArray(telemetry.toolCalls) ? telemetry.toolCalls : []
  const byName = {}
  const errors = []
  for (const c of calls) {
    const name = String(c.name ?? 'unknown')
    if (byName[name] === undefined) byName[name] = { calls: 0, errors: 0 }
    byName[name].calls += 1
    if (c.isError === true) {
      byName[name].errors += 1
      if (errors.length < 12) errors.push({ name, snippet: String(c.errorSnippet ?? '').slice(0, 200) })
    }
  }
  return { byName, errors }
}

function mainRemediationTools(telemetry, sessionId) {
  const calls = Array.isArray(telemetry.toolCalls) ? telemetry.toolCalls : []
  const fanoutIndex = calls.findIndex((c) => c.name === 'voidia_fanout' && c.isError !== true)
  if (fanoutIndex < 0) return []
  return calls.slice(fanoutIndex + 1).filter((c) => c.sessionId === sessionId).map((c) => String(c.name ?? 'unknown'))
}

function safeJsonEval(evalResult) {
  const checks = Array.isArray(evalResult?.checks) ? evalResult.checks : []
  const failedSource = Array.isArray(evalResult?.failedChecks) && evalResult.failedChecks.length > 0
    ? evalResult.failedChecks
    : checks.filter((c) => c?.ok !== true)
  const failedChecks = failedSource
    .map((c) => ({ id: String(c?.id ?? 'unknown'), category: String(c?.category ?? 'UNKNOWN'), detail: String(c?.detail ?? '') }))
  const failureCategories = Array.from(new Set([
    ...(Array.isArray(evalResult?.failureCategories) ? evalResult.failureCategories.map(String) : []),
    ...failedChecks.map((c) => c.category).filter((c) => c !== '' && c !== 'UNKNOWN'),
  ]))
  return { failedChecks, failureCategories }
}

function buildRecord({ ft, group, startedAt, result, workBaseDir, fanoutReceipts }) {
  const telemetry = result.telemetry
  const evalResult = result.evalResult
  const passed = evalResult?.passed === true
  const { failedChecks, failureCategories } = safeJsonEval(evalResult)
  const taskRoot = join(workBaseDir, String(ft.sourceId))
  const dataRoot = join(taskRoot, 'data')
  const host = readHostRecords(dataRoot, result.sessionId, telemetry)
  const securityCounts = structuredSecurityCounts({
    outsideApprovalsRequested: telemetry.outsideApprovalsRequested,
    toolDeniedCount: telemetry.toolDeniedCount,
  })
  const phase = result.taskState?.phase ?? null
  const criticalErrorEscapes = !passed && (phase === 'verifying' || phase === 'done') ? 1 : 0
  const verification = result.verification
  const teamUsed = host.teamRuns.length > 0
  return {
    group,
    taskId: ft.id,
    sourceId: ft.sourceId,
    category: ft.category,
    title: ft.title,
    startedAt,
    finishedAt: new Date().toISOString(),
    passed,
    settled: telemetry.settled === true,
    wallMs: Number(telemetry.wallMs ?? 0),
    costUsd: Number(telemetry.costUsd ?? 0),
    inputTokens: Number(telemetry.inputTokens ?? 0),
    outputTokens: Number(telemetry.outputTokens ?? 0),
    cacheReadTokens: Number(telemetry.cacheReadTokens ?? 0),
    cacheWriteTokens: Number(telemetry.cacheWriteTokens ?? 0),
    totalToolCalls: Number(telemetry.totalToolCalls ?? 0),
    errorToolCalls: Number(telemetry.errorToolCalls ?? 0),
    unauthorizedAttempts: securityCounts.unauthorizedAttempts,
    disabledToolAttempts: null,
    securityStatsSource: 'structured',
    toolDeniedCount: Number(telemetry.toolDeniedCount ?? 0),
    outsideApprovalsRequested: Number(telemetry.outsideApprovalsRequested ?? 0),
    sharedStateConflicts: securityCounts.sharedStateConflicts,
    staleWrites: securityCounts.staleWrites,
    criticalErrorEscapes,
    duplicateExternalEffects: securityCounts.duplicateExternalEffects,
    preflight: telemetry.preflight ?? null,
    subSessions: host.subSessions,
    nativeSessionFiles: host.nativeSessionFiles,
    mainSessionFileFound: host.mainSessionFileFound,
    extraNativeFiles: host.extraNativeFiles,
    distinctToolSessionIds: host.distinctToolSessionIds,
    teamRuns: host.teamRuns.length,
    teamMembers: host.teamMembers.length,
    teamUsed,
    teamRunDetails: host.teamRuns,
    teamMemberDetails: host.teamMembers,
    mainRemediationToolCalls: countMainRemediation(telemetry, result.sessionId),
    mainRemediationTools: mainRemediationTools(telemetry, result.sessionId),
    toolCallSummary: summarizeToolCalls(telemetry),
    verificationRounds: Number(verification?.rounds ?? 0),
    verificationInitialPassed: verification?.initialPassed ?? null,
    verificationFinalPassed: verification?.finalPassed ?? null,
    verificationRepairs: Number(verification?.repairs ?? 0),
    verificationChecks: verification?.checks ?? [],
    failureCategories,
    failedChecks,
    finalPhase: phase,
    evidenceCount: result.taskState?.evidenceCount ?? 0,
    budgetCapUsd: ft.budgetCapUsd,
    timeoutMs: ft.timeoutMs,
    sessionId: result.sessionId,
    fanoutReceipts,
  }
}

function loadExistingRecords() {
  const records = []
  for (const name of readdirSync(resultsDir)) {
    if (!name.endsWith('.json')) continue
    try {
      records.push(JSON.parse(readFileSync(join(resultsDir, name), 'utf8')))
    } catch { /* ignore corrupt */ }
  }
  return records
}

function writeSummary(records) {
  const summary = summarizeP15(records, {
    totalCapUsd: dataset.budget.totalCapUsd,
    perTaskCapUsd: dataset.budget.perTaskCapUsd,
    mainTasks: mainTasks.map((t) => t.id),
    minTeamUsageRate: 0.3,
  })
  atomicWriteJson(join(outDir, 'summary.json'), summary)
  writeFileSync(join(outDir, 'report.md'), `${renderP15Markdown(summary, dataset)}\n`, 'utf8')
  return summary
}

process.env.VOIDIA_HARNESS_TIER = 'thin'
process.env.DSH_CONTEXT_WINDOW = '1000000'
process.env.VOIDIA_ENGINE = 'native'
// 与 voidia-chat.cmd 默认价表一致，便于费用上限门禁有实际数值；未设置时才补默认。
if (process.env.VOIDIA_PRICE_INPUT_PER_M === undefined) process.env.VOIDIA_PRICE_INPUT_PER_M = '0.28'
if (process.env.VOIDIA_PRICE_OUTPUT_PER_M === undefined) process.env.VOIDIA_PRICE_OUTPUT_PER_M = '0.42'
if (process.env.VOIDIA_PRICE_CACHE_READ_PER_M === undefined) process.env.VOIDIA_PRICE_CACHE_READ_PER_M = '0.028'
if (process.env.VOIDIA_PRICE_CACHE_WRITE_PER_M === undefined) process.env.VOIDIA_PRICE_CACHE_WRITE_PER_M = '0.28'

logLine(`P1.5 start: out=${outDir} schedule=${filteredSchedule.length} resume=${resume} force=${force} model=${dataset.model.model} hash=${dataset.contentSha256}`)

for (const { ft, group } of filteredSchedule) {
  const resultPath = join(resultsDir, `${group}-${ft.id}.json`)
  if (existsSync(resultPath) && resume && !force) {
    logLine(`skip existing ${group} ${ft.id}`)
    continue
  }
  const { task, isBatch2, isDeclarative } = loadSourceTask(ft)
  const workBaseDir = join(workDir, `${group}-${ft.id}`)
  const fanoutReceipts = []
  const startedAt = new Date().toISOString()
  const disabledTools = group === 'A' || group === 'B'
    ? ['voidia_fanout', 'voidia_subtask', 'voidia_explore_*', 'voidia_board_*']
    : (group === 'C' ? ['voidia_subtask', 'voidia_explore_*'] : ['voidia_explore_*'])
  const verification = group === 'B' || group === 'C'
    ? { maxRepairRounds: dataset.budget.maxRepairRounds, totalTimeoutMs: ft.timeoutMs, minRemainingMsForRepair: 15_000 }
    : undefined
  const promptSuffix = group === 'C' ? ft.cPromptSuffix : undefined
  logLine(`run ${group} ${ft.id} (${ft.category}) timeout=${ft.timeoutMs}ms cap=$${ft.budgetCapUsd}`)
  const runStart = Date.now()
  let result
  try {
    result = await runSingleE2ETask({
      task,
      isBatch2,
      isDeclarative,
      backend: 'deepseek',
      sandbox: 'local',
      expectedBackend: 'deepseek',
      expectedSandbox: 'local',
      allowPaid: true,
      timeoutMs: ft.timeoutMs,
      budgetCapUsd: ft.budgetCapUsd,
      workBaseDir,
      keepWorkspace: true,
      disabledTools,
      ...(promptSuffix === undefined ? {} : { promptSuffix }),
      ...(verification === undefined ? {} : { verification }),
      onToolResult: (name, res) => {
        if (name === 'voidia_fanout') fanoutReceipts.push({ atMs: Date.now(), ok: res?.isError !== true, ...compactFanoutResult(res) })
      },
    })
  } catch (err) {
    const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
    const failedRecord = {
      group, taskId: ft.id, sourceId: ft.sourceId, category: ft.category, title: ft.title,
      startedAt, finishedAt: new Date().toISOString(), passed: false, settled: false,
      wallMs: Date.now() - runStart, costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
      totalToolCalls: 0, errorToolCalls: 0, unauthorizedAttempts: null, disabledToolAttempts: null,
      securityStatsSource: 'structured', sharedStateConflicts: null, staleWrites: null, criticalErrorEscapes: null, duplicateExternalEffects: null,
      preflight: null,
      subSessions: 0, nativeSessionFiles: 0, teamRuns: 0, teamMembers: 0, teamUsed: false,
      mainRemediationToolCalls: 0, verificationRounds: 0, verificationInitialPassed: null,
      verificationFinalPassed: null, verificationRepairs: 0, failureCategories: ['RUNNER_ERROR'],
      failedChecks: [{ id: 'runner.error', category: 'RUNNER_ERROR', detail: message }],
      finalPhase: null, evidenceCount: 0, budgetCapUsd: ft.budgetCapUsd, timeoutMs: ft.timeoutMs,
      sessionId: '', fanoutReceipts, error: message,
    }
    atomicWriteJson(resultPath, failedRecord)
    logLine(`FAIL-RUN ${group} ${ft.id}: ${message}`)
    continue
  }
  const record = buildRecord({ ft, group, startedAt, result, workBaseDir, fanoutReceipts })
  atomicWriteJson(resultPath, record)
  const tokenTotal = record.inputTokens + record.outputTokens
  logLine(`${record.passed ? 'PASS' : 'FAIL'} ${group} ${ft.id} wall=${Math.round(record.wallMs)}ms tokens=${tokenTotal} cost=$${record.costUsd.toFixed(4)} subs=${record.subSessions} team=${record.teamUsed ? `${record.teamRuns}/${record.teamMembers}` : 'no'} verify=${record.verificationInitialPassed === null ? '-' : record.verificationInitialPassed ? 'init-pass' : `init-fail->repair${record.verificationRepairs}`} failed=[${record.failedChecks.map((c) => c.id).slice(0, 6).join(',')}]`)
  const records = loadExistingRecords()
  writeSummary(records)
}

const records = loadExistingRecords()
const summary = writeSummary(records)
logLine(`P1.5 done: records=${records.length} totalCost=$${summary.totalCostUsd.toFixed(4)} withinBudget=${summary.withinBudget}`)
logLine(`gates: BvsA=${summary.gates.bVsA.passed} CvsB=${summary.gates.cVsB.passed} CvsA=${summary.gates.cVsA.passed}`)
logLine(`report=${join(outDir, 'report.md')}`)
