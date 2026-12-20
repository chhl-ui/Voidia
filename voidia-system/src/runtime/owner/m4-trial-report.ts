/**
 * B3 · M4 14 天试用只读报表（从 m4-trial.ts 拆出的报表/格式化实现）。
 * 数据源全部以 readOnly 打开；本文件不写任何文件。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { sha256hex } from '../../chain/index.ts'
import { OPTIONAL_PRIMARY_TOOLS } from '../execution/tool-profile.ts'
import {
  M4_MEMORY_MISS_CATEGORIES, M4_TRIAL_REPORT_SCHEMA, M4_TRIAL_TARGET_DAYS, M4_TRIAL_TARGET_REAL_TASKS, VOIDIA_TOOL_CATALOG,
  arr, asNumber, hasTable, localDayIndex, obj, openReadOnlyDb, readM4TrialEvents, toDayKey, toIso,
  type M4CharterReceipt, type M4MemoryMissCategory, type M4TrialCheckpointRow, type M4TrialMemoryMissEvent,
  type M4TrialPromotionRow, type M4TrialReport, type M4TrialReportOptions, type M4TrialStartEvent, type M4TrialTombstoneRow,
  type M4TrialToolUsageRow, type M4TrialUndoRow,
} from './m4-trial.ts'
interface EpisodeWindow {
  count: number
  withTraces: number
  totalCalls: number
  byTool: Map<string, { calls: number; errors: number }>
  byTask: Map<string, { inputTokens: number; outputTokens: number; cacheReadTokens: number; costUsd: number; episodes: number; toolCalls: number; toolErrors: number }>
}

function emptyEpisodeWindow(): EpisodeWindow {
  return { count: 0, withTraces: 0, totalCalls: 0, byTool: new Map(), byTask: new Map() }
}

function readEpisodeWindow(dataRoot: string, sinceMs: number, throughMs: number): EpisodeWindow {
  const out = emptyEpisodeWindow()
  const db = openReadOnlyDb(join(dataRoot, 'episodes.sqlite'))
  if (db === undefined) return out
  try {
    if (!hasTable(db, 'episodes')) return out
    const rows = db.prepare(
      `SELECT task_id, tool_traces_json, prompt_tokens, completion_tokens, cache_read_tokens, cost_usd,
              tool_calls, tool_errors, created_at_ms
         FROM episodes
        WHERE created_at_ms >= ? AND created_at_ms <= ?
        ORDER BY created_at_ms ASC, rowid ASC`,
    ).all(sinceMs, throughMs) as unknown as Array<{
      task_id: string | null
      tool_traces_json: string
      prompt_tokens: number
      completion_tokens: number
      cache_read_tokens: number
      cost_usd: number
      tool_calls: number
      tool_errors: number
      created_at_ms: number
    }>
    for (const row of rows) {
      out.count += 1
      const taskId = typeof row.task_id === 'string' && row.task_id !== '' ? row.task_id : null
      if (taskId !== null) {
        const task = out.byTask.get(taskId) ?? {
          inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, episodes: 0, toolCalls: 0, toolErrors: 0,
        }
        task.inputTokens += asNumber(row.prompt_tokens)
        task.outputTokens += asNumber(row.completion_tokens)
        task.cacheReadTokens += asNumber(row.cache_read_tokens)
        task.costUsd += asNumber(row.cost_usd)
        task.episodes += 1
        task.toolCalls += asNumber(row.tool_calls)
        task.toolErrors += asNumber(row.tool_errors)
        out.byTask.set(taskId, task)
      }
      let traces: unknown[] = []
      try { traces = arr(JSON.parse(row.tool_traces_json)) } catch { traces = [] }
      if (traces.length > 0) out.withTraces += 1
      for (const t of traces) {
        const trace = obj(t)
        const name = typeof trace.toolName === 'string' && trace.toolName !== '' ? trace.toolName : 'unknown'
        const isErr = trace.ok === false
        const cur = out.byTool.get(name) ?? { calls: 0, errors: 0 }
        cur.calls += 1
        if (isErr) cur.errors += 1
        out.byTool.set(name, cur)
        out.totalCalls += 1
      }
    }
  } finally { db.close() }
  return out
}

function activityDates(dataRoot: string, sinceMs: number, throughMs: number): string[] {
  const days = new Set<string>()
  const add = (ms: unknown): void => {
    const n = asNumber(ms, Number.NaN)
    if (Number.isFinite(n) && n > 0) days.add(toDayKey(n))
  }
  const addRows = (db: DatabaseSync | undefined, table: string, col: string, where = ''): void => {
    if (db === undefined || !hasTable(db, table)) return
    try {
      const rows = db.prepare(`SELECT ${col} AS ts FROM ${table} WHERE ${col} >= ? AND ${col} <= ?${where ? ` ${where}` : ''}`).all(sinceMs, throughMs) as Array<{ ts: number }>
      for (const r of rows) add(r.ts)
    } catch { /* best-effort activity signal */ }
  }
  const core = openReadOnlyDb(join(dataRoot, 'core.sqlite'))
  try { addRows(core, 'ledger_events', 'ts') } finally { core?.close() }
  const mem = openReadOnlyDb(join(dataRoot, 'memory.sqlite'))
  try { addRows(mem, 'mem_turns', 'occurred_at_ms', 'AND deleted_at_ms IS NULL') } finally { mem?.close() }
  const cost = openReadOnlyDb(join(dataRoot, 'cost.sqlite'))
  try { addRows(cost, 'cost_entries', 'recorded_at_ms') } finally { cost?.close() }
  const eps = openReadOnlyDb(join(dataRoot, 'episodes.sqlite'))
  try { addRows(eps, 'episodes', 'created_at_ms') } finally { eps?.close() }
  const pro = openReadOnlyDb(join(dataRoot, 'proactive.sqlite'))
  try { addRows(pro, 'proactive_mentions', 'mentioned_at_ms') } finally { pro?.close() }
  return [...days].sort()
}

function countBy(values: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const v of values) out[v] = (out[v] ?? 0) + 1
  return out
}

function emptyTaskQuality(): M4TrialReport['taskQuality'] {
  return {
    tasks: [],
    summary: {
      taskCount: 0, acceptedTaskCount: 0, doneCount: 0, activeCount: 0, blockedCount: 0, cancelledCount: 0,
      totalReworkRounds: 0, totalManualInterventions: 0, totalWallMs: 0, totalUsageMs: 0,
      totalLedgerCostUsd: 0, totalEpisodeCostUsd: 0,
      tokens: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
    },
    note: '无样本（尚未起算或窗口内无任务）',
  }
}

function buildTaskQuality(
  dataRoot: string,
  sinceMs: number,
  throughMs: number,
  episodeWindow: EpisodeWindow,
): M4TrialReport['taskQuality'] {
  const out = emptyTaskQuality()
  const db = openReadOnlyDb(join(dataRoot, 'core.sqlite'))
  if (db === undefined) return out
  try {
    if (!hasTable(db, 'tasks')) return out
    const eventRows = hasTable(db, 'ledger_events')
      ? db.prepare('SELECT seq, task_id, kind, actor_json, payload_json, ts FROM ledger_events ORDER BY task_id ASC, seq ASC').all() as unknown as Array<{
        seq: number; task_id: string; kind: string; actor_json: string; payload_json: string; ts: number
      }>
      : []
    const inWindow = new Set<string>()
    const eventsByTask = new Map<string, typeof eventRows>()
    for (const ev of eventRows) {
      const list = eventsByTask.get(ev.task_id)
      if (list === undefined) eventsByTask.set(ev.task_id, [ev])
      else list.push(ev)
      if (ev.ts >= sinceMs && ev.ts <= throughMs) inWindow.add(ev.task_id)
    }
    const rows = db.prepare('SELECT * FROM tasks ORDER BY created_at ASC, task_id ASC').all() as unknown as Array<Record<string, unknown>>
    if (eventRows.length === 0) {
      for (const row of rows) {
        const updated = asNumber(row.updated_at)
        if (updated >= sinceMs && updated <= throughMs) inWindow.add(String(row.task_id))
      }
    }
    const stepStmt = hasTable(db, 'task_steps')
      ? db.prepare('SELECT status, COUNT(*) AS c FROM task_steps WHERE task_id = ? GROUP BY status') : undefined
    const evidenceStmt = hasTable(db, 'evidence')
      ? db.prepare('SELECT COUNT(*) AS c FROM evidence WHERE task_id = ?') : undefined
    for (const row of rows) {
      const taskId = String(row.task_id)
      if (!inWindow.has(taskId)) continue
      const events = eventsByTask.get(taskId) ?? []
      let ownerRejections = 0
      let verificationFailures = 0
      let doneClaims = 0
      let manualInterventions = 0
      let lastAcceptance: { kind: string; ok?: boolean } | undefined
      const countKind = new Map<string, number>()
      for (const ev of events) {
        const n = (countKind.get(ev.kind) ?? 0) + 1
        countKind.set(ev.kind, n)
        let payload: Record<string, unknown> = {}
        try { payload = obj(JSON.parse(ev.payload_json)) } catch { payload = {} }
        let actor: Record<string, unknown> = {}
        try { actor = obj(JSON.parse(ev.actor_json)) } catch { actor = {} }
        if (ev.kind === 'task.owner-rejected') { ownerRejections += 1; lastAcceptance = { kind: ev.kind } }
        else if (ev.kind === 'task.verified') {
          const ok = payload.ok === true
          if (!ok) verificationFailures += 1
          lastAcceptance = { kind: ev.kind, ok }
        } else if (ev.kind === 'task.owner-accepted') lastAcceptance = { kind: ev.kind }
        else if (ev.kind === 'task.done-claimed') doneClaims += 1
        if (actor.kind === 'owner' && ev.kind !== 'task.created') manualInterventions += 1
      }
      const phase = String(row.phase ?? '')
      let acceptanceResult = phase
      if (phase === 'done') {
        acceptanceResult = lastAcceptance?.kind === 'task.verified' && lastAcceptance.ok === true
          ? 'verified-pass' : lastAcceptance?.kind === 'task.owner-accepted' ? 'owner-accepted' : 'done'
      } else if (phase === 'verifying') acceptanceResult = 'pending-verification'
      else if (phase === 'active' && lastAcceptance !== undefined && lastAcceptance.kind !== 'task.owner-accepted') acceptanceResult = 'rework-required'
      else if (phase === 'stopped-by-owner') acceptanceResult = 'stopped'
      const stepCounts = { total: 0, succeeded: 0, failed: 0, unknown: 0, started: 0 }
      if (stepStmt !== undefined) {
        const srows = stepStmt.all(taskId) as Array<{ status: string; c: number }>
        for (const s of srows) {
          const c = asNumber(s.c)
          stepCounts.total += c
          if (s.status === 'succeeded' || s.status === 'failed' || s.status === 'unknown' || s.status === 'started') stepCounts[s.status] += c
        }
      }
      const evidenceCount = evidenceStmt === undefined ? 0 : asNumber((evidenceStmt.get(taskId) as { c: number } | undefined)?.c)
      let usageJson: Record<string, unknown> = {}
      try { usageJson = obj(JSON.parse(String(row.usage_json ?? '{}'))) } catch { usageJson = {} }
      let blocked: Record<string, unknown> = {}
      try { blocked = obj(JSON.parse(String(row.blocked_json ?? 'null'))) } catch { blocked = {} }
      const blockedCode = typeof blocked.code === 'string' && blocked.code !== '' ? blocked.code : null
      const tokenAgg = episodeWindow.byTask.get(taskId) ?? {
        inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, episodes: 0, toolCalls: 0, toolErrors: 0,
      }
      const failure = {
        ownerRejections,
        verificationFailures,
        failedSteps: stepCounts.failed,
        unknownSteps: stepCounts.unknown,
        toolErrors: tokenAgg.toolErrors,
        blockedCode,
        lastRejection: typeof row.last_rejection === 'string' ? row.last_rejection : null,
      }
      const failureCategories: string[] = []
      if (ownerRejections > 0) failureCategories.push('owner-rejected')
      if (verificationFailures > 0) failureCategories.push('verification-failed')
      if (stepCounts.failed > 0) failureCategories.push('step-failed')
      if (stepCounts.unknown > 0) failureCategories.push('step-unknown')
      if (tokenAgg.toolErrors > 0) failureCategories.push('tool-error')
      if (blockedCode !== null) failureCategories.push('blocked')
      failureCategories.sort()
      const created = asNumber(row.created_at)
      const updated = asNumber(row.updated_at)
      out.tasks.push({
        taskId,
        title: String(row.title ?? ''),
        phase,
        acceptanceResult,
        createdAtMs: created,
        updatedAtMs: updated,
        wallMs: Math.max(0, updated - created),
        reworkRounds: ownerRejections + verificationFailures,
        doneClaims,
        steps: stepCounts,
        evidenceCount,
        usage: {
          rounds: asNumber(usageJson.rounds),
          ms: asNumber(usageJson.ms),
          ledgerCostUsd: asNumber(usageJson.costUsd),
        },
        tokens: tokenAgg,
        manualInterventions,
        failure,
        failureCategories,
      })
    }
  } finally { db.close() }
  const s = out.summary
  for (const t of out.tasks) {
    s.taskCount += 1
    if (t.acceptanceResult === 'owner-accepted' || t.acceptanceResult === 'verified-pass' || t.acceptanceResult === 'done') s.acceptedTaskCount += 1
    if (t.phase === 'done') s.doneCount += 1
    if (t.phase === 'active') s.activeCount += 1
    if (t.phase === 'blocked') s.blockedCount += 1
    if (t.phase === 'cancelled') s.cancelledCount += 1
    s.totalReworkRounds += t.reworkRounds
    s.totalManualInterventions += t.manualInterventions
    s.totalWallMs += t.wallMs
    s.totalUsageMs += t.usage.ms
    s.totalLedgerCostUsd += t.usage.ledgerCostUsd
    s.totalEpisodeCostUsd += t.tokens.costUsd
    s.tokens.inputTokens += t.tokens.inputTokens
    s.tokens.outputTokens += t.tokens.outputTokens
    s.tokens.cacheReadTokens += t.tokens.cacheReadTokens
  }
  out.note = out.tasks.length === 0 ? '无样本（窗口内无 ledger task）' : '任务范围：试用窗口内出现 ledger event 的任务'
  return out
}

function buildToolFrequency(ep: EpisodeWindow): M4TrialReport['toolFrequency'] {
  const catalog = new Map<string, M4TrialToolUsageRow>()
  for (const name of VOIDIA_TOOL_CATALOG) catalog.set(name, { name, calls: 0, errors: 0 })
  for (const name of OPTIONAL_PRIMARY_TOOLS) {
    if (ep.byTool.has(name)) catalog.set(name, { name, calls: 0, errors: 0 })
  }
  const other = new Map<string, M4TrialToolUsageRow>()
  for (const [name, info] of ep.byTool) {
    const target = catalog.get(name) ?? other.get(name) ?? { name, calls: 0, errors: 0 }
    target.calls += info.calls
    target.errors += info.errors
    if (!catalog.has(name)) other.set(name, target)
  }
  const voidiaTools = [...catalog.values()].sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name))
  const otherTools = [...other.values()].sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name))
  const voidiaCalls = voidiaTools.reduce((n, t) => n + t.calls, 0)
  return {
    source: 'episodes.sqlite episodes.tool_traces_json (created_at_ms in trial window)',
    episodesInWindow: ep.count,
    episodesWithTraces: ep.withTraces,
    totalCalls: ep.totalCalls,
    voidiaCalls,
    voidiaTools,
    otherTools,
    note: ep.count === 0 ? '无样本（窗口内无 episodes 工具轨迹）' : '未记录的会话不会出现在 episodes 工具轨迹中',
  }
}

function buildRelayAndFork(dataRoot: string, sinceMs: number, throughMs: number): M4TrialReport['relayAndFork'] {
  const checkpoints: M4TrialCheckpointRow[] = []
  const workspaceUndos: M4TrialUndoRow[] = []
  let workspaceSnapshots = 0
  let irreversibleActions = 0
  const core = openReadOnlyDb(join(dataRoot, 'core.sqlite'))
  if (core !== undefined) {
    try {
      if (hasTable(core, 'task_checkpoints')) {
        const rows = core.prepare(
          `SELECT checkpoint_id, task_id, epoch, trigger, created_at, tombstones_json, completed_milestones_json, next_action
             FROM task_checkpoints WHERE created_at >= ? AND created_at <= ?
            ORDER BY created_at ASC, checkpoint_id ASC`,
        ).all(sinceMs, throughMs) as unknown as Array<Record<string, unknown>>
        for (const r of rows) {
          let tbCount = 0
          let msCount = 0
          try { tbCount = arr(JSON.parse(String(r.tombstones_json))).length } catch { /* malformed */ }
          try { msCount = arr(JSON.parse(String(r.completed_milestones_json))).length } catch { /* malformed */ }
          checkpoints.push({
            checkpointId: String(r.checkpoint_id), taskId: String(r.task_id), epoch: asNumber(r.epoch),
            trigger: String(r.trigger), createdAtMs: asNumber(r.created_at), tombstoneCount: tbCount,
            milestoneCount: msCount, nextAction: String(r.next_action ?? ''),
          })
        }
      }
      if (hasTable(core, 'task_snapshots')) {
        workspaceSnapshots = asNumber((core.prepare(
          'SELECT COUNT(*) AS c FROM task_snapshots WHERE created_at >= ? AND created_at <= ?',
        ).get(sinceMs, throughMs) as { c: number } | undefined)?.c)
      }
      if (hasTable(core, 'task_irreversible_actions')) {
        irreversibleActions = asNumber((core.prepare(
          'SELECT COUNT(*) AS c FROM task_irreversible_actions WHERE recorded_at >= ? AND recorded_at <= ?',
        ).get(sinceMs, throughMs) as { c: number } | undefined)?.c)
      }
      if (hasTable(core, 'ledger_events')) {
        const rows = core.prepare(
          "SELECT task_id, payload_json, ts FROM ledger_events WHERE kind = 'workspace.undo-performed' AND ts >= ? AND ts <= ? ORDER BY seq ASC",
        ).all(sinceMs, throughMs) as unknown as Array<{ task_id: string; payload_json: string; ts: number }>
        for (const r of rows) {
          let p: Record<string, unknown> = {}
          try { p = obj(JSON.parse(r.payload_json)) } catch { p = {} }
          workspaceUndos.push({
            taskId: r.task_id, undoId: String(p.undoId ?? ''), targetSnapshotId: String(p.targetSnapshotId ?? ''),
            restoredCount: asNumber(p.restoredCount), deletedCount: asNumber(p.deletedCount),
            reason: typeof p.reason === 'string' ? p.reason : null, ts: r.ts,
          })
        }
      }
    } finally { core.close() }
  }
  const tombstoneRows: M4TrialTombstoneRow[] = []
  const promotionRows: M4TrialPromotionRow[] = []
  const branchesByStatus: Record<string, number> = {}
  let explorationRuns = 0
  let explorationBranches = 0
  let boardEntries = 0
  let backgroundJobs = 0
  const exp = openReadOnlyDb(join(dataRoot, 'exploration.sqlite'))
  if (exp !== undefined) {
    try {
      if (hasTable(exp, 'exploration_runs')) {
        explorationRuns = countRowsWhere(exp, 'exploration_runs', 'created_at_ms', sinceMs, throughMs)
        const runs = exp.prepare(
          `SELECT r.run_id, r.task_id, r.winner_branch_id, r.updated_at_ms, b.verification_verdict
             FROM exploration_runs r
             LEFT JOIN exploration_branches b ON b.branch_id = r.winner_branch_id AND b.run_id = r.run_id
            WHERE r.created_at_ms >= ? AND r.created_at_ms <= ? AND r.winner_branch_id IS NOT NULL
            ORDER BY r.created_at_ms ASC`, 
        ).all(sinceMs, throughMs) as unknown as Array<Record<string, unknown>>
        for (const r of runs) {
          promotionRows.push({
            runId: String(r.run_id), taskId: String(r.task_id), winnerBranchId: String(r.winner_branch_id),
            verificationVerdict: typeof r.verification_verdict === 'string' ? r.verification_verdict : null,
            updatedAtMs: asNumber(r.updated_at_ms),
          })
        }
      }
      if (hasTable(exp, 'exploration_branches')) {
        const rows = exp.prepare(
          'SELECT status FROM exploration_branches WHERE created_at_ms >= ? AND created_at_ms <= ?',
        ).all(sinceMs, throughMs) as Array<{ status: string }>
        explorationBranches = rows.length
        Object.assign(branchesByStatus, countBy(rows.map((r) => String(r.status))))
      }
      if (hasTable(exp, 'exploration_tombstones')) {
        const rows = exp.prepare(
          `SELECT tombstone_id, run_id, branch_id, angle, falsification_criterion, outcome, error_code,
                  summary, diff_summary, source_trust, created_at_ms
             FROM exploration_tombstones WHERE created_at_ms >= ? AND created_at_ms <= ?
            ORDER BY created_at_ms ASC, tombstone_id ASC`,
        ).all(sinceMs, throughMs) as unknown as Array<Record<string, unknown>>
        for (const r of rows) {
          tombstoneRows.push({
            tombstoneId: String(r.tombstone_id), runId: String(r.run_id), branchId: String(r.branch_id),
            angle: String(r.angle), falsificationCriterion: String(r.falsification_criterion),
            outcome: String(r.outcome), errorCode: typeof r.error_code === 'string' ? r.error_code : null,
            summary: String(r.summary ?? ''), diffSummary: typeof r.diff_summary === 'string' ? r.diff_summary : null,
            sourceTrust: String(r.source_trust ?? ''), createdAtMs: asNumber(r.created_at_ms),
          })
        }
      }
      if (hasTable(exp, 'blackboard_entries')) {
        boardEntries = countRowsWhere(exp, 'blackboard_entries', 'created_at_ms', sinceMs, throughMs)
      }
      if (hasTable(exp, 'bg_jobs')) {
        backgroundJobs = countRowsWhere(exp, 'bg_jobs', 'created_at_ms', sinceMs, throughMs)
      }
    } finally { exp.close() }
  }
  const checkpointTriggers = countBy(checkpoints.map((c) => c.trigger))
  const tombstoneOutcomes = countBy(tombstoneRows.map((t) => t.outcome))
  const empty = checkpoints.length === 0 && workspaceUndos.length === 0 && workspaceSnapshots === 0
    && explorationRuns === 0 && explorationBranches === 0 && tombstoneRows.length === 0
  return {
    checkpoints,
    checkpointTriggers,
    workspaceSnapshots,
    irreversibleActions,
    workspaceUndos,
    explorationRuns,
    explorationBranches,
    branchesByStatus,
    tombstones: tombstoneRows,
    tombstoneOutcomes,
    promotions: promotionRows,
    boardEntries,
    backgroundJobs,
    note: empty ? '无样本（窗口内无接力/分叉记录）' : '接力/分叉记录来自 core 账本与 exploration.sqlite 的窗口内数据',
  }
}

function countRowsWhere(db: DatabaseSync, table: string, col: string, lo: number, hi: number): number {
  try {
    const row = db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${col} >= ? AND ${col} <= ?`).get(lo, hi) as { c: number } | undefined
    return asNumber(row?.c)
  } catch { return 0 }
}

function readCharterReceipts(
  scorecardPath: string,
): { exists: boolean; generatedAt: string | null; receipts: M4CharterReceipt[] } {
  const expected = ['A01', 'A02', 'A04', 'A05']
  const rowsById = new Map<string, Record<string, unknown>>()
  let exists = false
  let generatedAt: string | null = null
  if (existsSync(scorecardPath)) {
    try {
      const parsed = obj(JSON.parse(readFileSync(scorecardPath, 'utf8')))
      exists = true
      if (typeof parsed.generatedAt === 'string') generatedAt = parsed.generatedAt
      for (const row of arr(parsed.rows)) {
        const r = obj(row)
        if (typeof r.id === 'string') rowsById.set(r.id, r)
      }
    } catch { exists = false }
  }
  const receipts = expected.map((id): M4CharterReceipt => {
    const row = rowsById.get(id)
    if (row === undefined) {
      return { id, status: 'MISSING', detail: '', evidencePath: null, evidenceExists: false, evidenceBytes: null, evidenceSha256: null }
    }
    const evidencePath = typeof row.evidence === 'string' && row.evidence !== '' ? row.evidence : null
    let evidenceExists = false
    let evidenceBytes: number | null = null
    let evidenceSha256: string | null = null
    if (evidencePath !== null && existsSync(evidencePath)) {
      try {
        const buf = readFileSync(evidencePath)
        evidenceExists = true
        evidenceBytes = buf.length
        evidenceSha256 = sha256hex(buf)
      } catch { evidenceExists = false }
    }
    return {
      id,
      status: typeof row.status === 'string' ? row.status : 'UNKNOWN',
      detail: typeof row.detail === 'string' ? row.detail : '',
      evidencePath,
      evidenceExists,
      evidenceBytes,
      evidenceSha256,
    }
  })
  return { exists, generatedAt, receipts }
}

export function buildM4TrialReport(dataRoot: string, opts: M4TrialReportOptions = {}): M4TrialReport {
  const nowMs = opts.nowMs ?? Date.now()
  const read = readM4TrialEvents(dataRoot)
  const start = read.valid
    ? read.events.find((e) => e.kind === 'start') as M4TrialStartEvent | undefined
    : undefined
  const targetDays = start?.targetDays ?? M4_TRIAL_TARGET_DAYS
  const elapsedCalendarDays = start === undefined ? 0 : Math.max(0, localDayIndex(nowMs) - localDayIndex(start.atMs))
  const windowComplete = start !== undefined && elapsedCalendarDays >= targetDays
  const elapsedDays = start === undefined ? 0 : Math.max(0, nowMs - start.atMs) / 86_400_000
  const episodeWindow = start === undefined ? emptyEpisodeWindow() : readEpisodeWindow(dataRoot, start.atMs, nowMs)
  const taskQuality = start === undefined ? emptyTaskQuality() : buildTaskQuality(dataRoot, start.atMs, nowMs, episodeWindow)
  const toolFrequency = buildToolFrequency(episodeWindow)
  const missEvents = start === undefined || !read.valid
    ? []
    : read.events.filter((e): e is M4TrialMemoryMissEvent =>
      e.kind === 'memory-miss' && e.atMs >= start.atMs && e.atMs <= nowMs)
  const byCategory = Object.fromEntries(
    M4_MEMORY_MISS_CATEGORIES.map((c) => [c, 0]),
  ) as Record<M4MemoryMissCategory, number>
  for (const e of missEvents) byCategory[e.category] += 1
  const memorySamples = missEvents.map((e) => ({
    seq: e.seq, atMs: e.atMs, atIso: toIso(e.atMs), category: e.category,
    turnId: e.turnId, memoryId: e.memoryId, sessionId: e.sessionId, query: e.query, note: e.note,
  }))
  const relayAndFork = start === undefined
    ? buildRelayAndFork(dataRoot, 0, -1)
    : buildRelayAndFork(dataRoot, start.atMs, nowMs)
  const scorecardPath = opts.scorecardPath ?? 'C:/voidia-benchmark/charter-scorecard-2026-11-24.json'
  const charterBase = readCharterReceipts(scorecardPath)
  const activity = start === undefined ? [] : activityDates(dataRoot, start.atMs, nowMs)
  const a12Status: 'not-started' | 'in-progress' | 'window-complete' = start === undefined
    ? 'not-started' : windowComplete ? 'window-complete' : 'in-progress'
  const taskCount = taskQuality.summary.taskCount
  const acceptedTaskCount = taskQuality.summary.acceptedTaskCount
  return {
    schema: M4_TRIAL_REPORT_SCHEMA,
    generatedAt: toIso(nowMs),
    generatedAtMs: nowMs,
    readOnly: true,
    dataRoot,
    trial: {
      started: start !== undefined,
      eventsValid: read.valid,
      eventsError: read.error,
      markerPath: read.path,
      trialId: start?.trialId ?? null,
      startedAtMs: start?.atMs ?? null,
      startedAtIso: start === undefined ? null : toIso(start.atMs),
      targetDays,
      elapsedDays: Math.round(elapsedDays * 1000) / 1000,
      elapsedCalendarDays,
      windowComplete,
      markerHash: start?.hash ?? null,
      baseline: start?.baseline ?? null,
    },
    taskQuality,
    toolFrequency,
    memoryMissSamples: {
      total: memorySamples.length,
      byCategory,
      samples: memorySamples,
      note: memorySamples.length === 0 ? '无样本（未记录记忆漏检）' : '样本来自 owner 显式记录的 memory-miss 事件',
    },
    relayAndFork,
    charter: {
      scorecardPath,
      scorecardExists: charterBase.exists,
      scorecardGeneratedAt: charterBase.generatedAt,
      receipts: charterBase.receipts,
      A12: {
        status: a12Status,
        targetDays,
        elapsedCalendarDays,
        windowComplete,
        activeDays: activity.length,
        activityDates: activity,
        taskCount,
        acceptedTaskCount,
        targetRealTasks: M4_TRIAL_TARGET_REAL_TASKS,
        meetsTaskCount: taskCount >= M4_TRIAL_TARGET_REAL_TASKS,
        manualReviewRequired: true,
        note: start === undefined
          ? '尚未落起算标记；先运行 voidia trial start'
          : '自然日与任务数自动统计；操作降幅等 A12 质量判断需人工复核，不自动宣称 PASS',
      },
    },
  }
}

export function formatM4TrialReport(r: M4TrialReport): string {
  const lines: string[] = [
    `VOIDIA M4 14 天试用只读报表（${r.generatedAt}）`,
    `数据根: ${r.dataRoot} | 只读: ${r.readOnly ? '是' : '否'} | 起算标记: ${r.trial.eventsValid ? '有效' : `损坏（${r.trial.eventsError ?? 'unknown'}）`}`,
  ]
  if (!r.trial.started) {
    lines.push('[试用起算] 尚未落起算标记（先运行 voidia trial start 记录起算日与基线快照）')
  } else {
    lines.push(
      `[试用起算] ${r.trial.trialId} @ ${r.trial.startedAtIso} | 已过自然日 ${r.trial.elapsedCalendarDays}/${r.trial.targetDays}`
      + ` | ${r.trial.windowComplete ? '试用窗口已满（window-complete）' : '进行中（in-progress）'}`,
    )
  }
  const s = r.taskQuality.summary
  lines.push(
    `[任务质量台账] 任务 ${s.taskCount}（验收通过 ${s.acceptedTaskCount} / done ${s.doneCount} / active ${s.activeCount} / blocked ${s.blockedCount} / cancelled ${s.cancelledCount}）`
    + ` | 返工 ${s.totalReworkRounds} | 人工介入 ${s.totalManualInterventions} | 墙钟 ${s.totalWallMs}ms`
    + ` | 账本成本 $${s.totalLedgerCostUsd.toFixed(6)} | episode 成本 $${s.totalEpisodeCostUsd.toFixed(6)}`
    + ` | tokens ${s.tokens.inputTokens}/${s.tokens.outputTokens}/${s.tokens.cacheReadTokens}`,
  )
  for (const t of r.taskQuality.tasks.slice(0, 20)) {
    lines.push(
      `  - ${t.taskId.slice(0, 20)} ${t.phase}/${t.acceptanceResult} rework=${t.reworkRounds}`
      + ` failures=${t.failureCategories.join(',') || '无'} tokens=${t.tokens.inputTokens} cost=$${t.usage.ledgerCostUsd.toFixed(6)}`,
    )
  }
  if (r.taskQuality.tasks.length > 20) lines.push(`  … 共 ${r.taskQuality.tasks.length} 条，完整见 --json`)
  if (r.taskQuality.tasks.length === 0) lines.push(`  ${r.taskQuality.note}`)
  const invoked = r.toolFrequency.voidiaTools.filter((t) => t.calls > 0)
  lines.push(
    `[${r.toolFrequency.voidiaTools.length} 个 voidia_* 工具频次] 总调用 ${r.toolFrequency.totalCalls}（voidia ${r.toolFrequency.voidiaCalls} / 其他 ${r.toolFrequency.totalCalls - r.toolFrequency.voidiaCalls}）`
    + ` | 已调用 ${invoked.length}/${r.toolFrequency.voidiaTools.length} | episodes ${r.toolFrequency.episodesInWindow}`)
  if (invoked.length > 0) lines.push(`  ${invoked.map((t) => `${t.name}=${t.calls}`).join(' ')}`)
  lines.push(`  ${r.toolFrequency.note}`)
  lines.push(
    `[记忆漏检样本] ${r.memoryMissSamples.total} 条（漏偏好 ${r.memoryMissSamples.byCategory['missed-preference']}`
    + ` / 旧值覆盖 ${r.memoryMissSamples.byCategory['old-value-override']}`
    + ` / 时间错乱 ${r.memoryMissSamples.byCategory['temporal-disorder']}`
    + ` / 语义词差 ${r.memoryMissSamples.byCategory['semantic-gap']}） | ${r.memoryMissSamples.note}`,
  )
  for (const m of r.memoryMissSamples.samples.slice(0, 10)) {
    lines.push(`  - ${m.atIso} ${m.category} turn=${m.turnId} memory=${m.memoryId}${m.note ? ` ${m.note}` : ''}`)
  }
  const rf = r.relayAndFork
  lines.push(
    `[接力 / 分叉] checkpoints=${rf.checkpoints.length} snapshots=${rf.workspaceSnapshots} irreversible=${rf.irreversibleActions}`
    + ` undos=${rf.workspaceUndos.length} | exploration runs=${rf.explorationRuns} branches=${rf.explorationBranches}`
    + ` tombstones=${rf.tombstones.length} promotions=${rf.promotions.length} board=${rf.boardEntries} bgJobs=${rf.backgroundJobs}`,
  )
  if (Object.keys(rf.checkpointTriggers).length > 0) {
    lines.push(`  checkpoint triggers: ${Object.entries(rf.checkpointTriggers).map(([k, v]) => `${k}=${v}`).join(' ')}`)
  }
  if (rf.checkpoints.length === 0 && rf.workspaceUndos.length === 0 && rf.explorationRuns === 0
    && rf.explorationBranches === 0 && rf.tombstones.length === 0) {
    lines.push(`  ${rf.note}`)
  }
  for (const rcp of r.charter.receipts) {
    lines.push(
      `[Charter ${rcp.id}] ${rcp.status} | 回执: ${rcp.evidenceExists ? '在' : '缺'}`
      + `${rcp.evidencePath === null ? '' : ` (${rcp.evidencePath})`}${rcp.detail === '' ? '' : ` | ${rcp.detail}`}`,
    )
  }
  const a12 = r.charter.A12
  lines.push(
    `[Charter A12] 状态 ${a12.status} | 自然日 ${a12.elapsedCalendarDays}/${a12.targetDays}`
    + ` | 活跃日 ${a12.activeDays} | 任务 ${a12.taskCount}/${a12.targetRealTasks}（meetsTaskCount=${a12.meetsTaskCount}）`
    + ` | 需人工复核=${a12.manualReviewRequired}`,
  )
  return lines.join('\n')
}
