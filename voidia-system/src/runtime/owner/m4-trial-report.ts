/**
 * B3 · M4 14 天试用只读报表（从 m4-trial.ts 拆出的报表/格式化实现）。
 * 数据源全部以 readOnly 打开；本文件不写任何文件。
 */
import type { DatabaseSync } from 'node:sqlite'
import {
  defaultLegacyBenchmarkRoots, resolveBenchmarkRoot, resolveCharterScorecardPath,
} from '../../core/benchmark-root.ts'
import { resolveDataStorePath } from '../../core/data-stores.ts'
import { OPTIONAL_PRIMARY_TOOLS } from '../execution/tool-profile.ts'
import { readCharterReceipts } from './m4-charter-receipts.ts'
import {
  M4_MEMORY_MISS_CATEGORIES, M4_TRIAL_REPORT_SCHEMA, M4_TRIAL_TARGET_DAYS, M4_TRIAL_TARGET_REAL_TASKS, VOIDIA_TOOL_CATALOG,
  arr, asNumber, hasTable, localDayIndex, obj, openReadOnlyDb, readM4TrialEvents, toDayKey, toIso,
  type M4MemoryMissCategory, type M4TrialCheckpointRow, type M4TrialLifecycleSummary,
  type M4TrialMemoryMissEvent, type M4TrialPromotionRow, type M4TrialReport, type M4TrialReportOptions,
  type M4TrialStartEvent, type M4TrialStepCounts, type M4TrialTaskRow, type M4TrialTokenAgg,
  type M4TrialTombstoneRow, type M4TrialToolUsageRow, type M4TrialUndoRow, type M4TrialUsageAgg,
  type M4TrialWindowSummary,
} from './m4-trial.ts'
interface EpisodeWindow {
  /** episodes.sqlite 是否存在且含 episodes 表；否则 tokens/成本等字段为未知（null）。 */
  available: boolean
  count: number
  withTraces: number
  totalCalls: number
  byTool: Map<string, { calls: number; errors: number }>
  byTask: Map<string, M4TrialTokenAgg>
  lifecycleCount: number
  lifecycleWithTraces: number
  lifecycleTotalCalls: number
  lifecycleByTask: Map<string, M4TrialTokenAgg>
}

function zeroTokenAgg(): M4TrialTokenAgg {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, episodes: 0, toolCalls: 0, toolErrors: 0 }
}

function addTokenAgg(map: Map<string, M4TrialTokenAgg>, taskId: string, row: {
  prompt_tokens: number
  completion_tokens: number
  cache_read_tokens: number
  cost_usd: number
  tool_calls: number
  tool_errors: number
}): void {
  const agg = map.get(taskId) ?? zeroTokenAgg()
  agg.inputTokens += asNumber(row.prompt_tokens)
  agg.outputTokens += asNumber(row.completion_tokens)
  agg.cacheReadTokens += asNumber(row.cache_read_tokens)
  agg.costUsd += asNumber(row.cost_usd)
  agg.episodes += 1
  agg.toolCalls += asNumber(row.tool_calls)
  agg.toolErrors += asNumber(row.tool_errors)
  map.set(taskId, agg)
}

function emptyEpisodeWindow(): EpisodeWindow {
  return {
    available: false, count: 0, withTraces: 0, totalCalls: 0, byTool: new Map(), byTask: new Map(),
    lifecycleCount: 0, lifecycleWithTraces: 0, lifecycleTotalCalls: 0, lifecycleByTask: new Map(),
  }
}

/** 读取截至 throughMs 的全部 episodes；窗口活动取 [sinceMs, throughMs]，全生命周期取 <= throughMs。 */
function readEpisodeWindow(dataRoot: string, sinceMs: number, throughMs: number): EpisodeWindow {
  const out = emptyEpisodeWindow()
  const db = openReadOnlyDb(resolveDataStorePath(dataRoot, 'episodes.sqlite'))
  if (db === undefined) return out
  try {
    if (!hasTable(db, 'episodes')) return out
    out.available = true
    const rows = db.prepare(
      `SELECT task_id, tool_traces_json, prompt_tokens, completion_tokens, cache_read_tokens, cost_usd,
              tool_calls, tool_errors, created_at_ms
         FROM episodes
        WHERE created_at_ms <= ?
        ORDER BY created_at_ms ASC, rowid ASC`,
    ).all(throughMs) as unknown as Array<{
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
      const inWindow = asNumber(row.created_at_ms) >= sinceMs
      out.lifecycleCount += 1
      const taskId = typeof row.task_id === 'string' && row.task_id !== '' ? row.task_id : null
      if (taskId !== null) {
        addTokenAgg(out.lifecycleByTask, taskId, row)
        if (inWindow) addTokenAgg(out.byTask, taskId, row)
      }
      let traces: unknown[] = []
      try { traces = arr(JSON.parse(row.tool_traces_json)) } catch { traces = [] }
      if (traces.length > 0) {
        out.lifecycleWithTraces += 1
        if (inWindow) out.withTraces += 1
      }
      out.lifecycleTotalCalls += traces.length
      if (!inWindow) continue
      out.count += 1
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
  const core = openReadOnlyDb(resolveDataStorePath(dataRoot, 'core.sqlite'))
  try { addRows(core, 'ledger_events', 'ts') } finally { core?.close() }
  const mem = openReadOnlyDb(resolveDataStorePath(dataRoot, 'memory.sqlite'))
  try { addRows(mem, 'mem_turns', 'occurred_at_ms', 'AND deleted_at_ms IS NULL') } finally { mem?.close() }
  const cost = openReadOnlyDb(resolveDataStorePath(dataRoot, 'cost.sqlite'))
  try { addRows(cost, 'cost_entries', 'recorded_at_ms') } finally { cost?.close() }
  const eps = openReadOnlyDb(resolveDataStorePath(dataRoot, 'episodes.sqlite'))
  try { addRows(eps, 'episodes', 'created_at_ms') } finally { eps?.close() }
  const pro = openReadOnlyDb(resolveDataStorePath(dataRoot, 'proactive.sqlite'))
  try { addRows(pro, 'proactive_mentions', 'mentioned_at_ms') } finally { pro?.close() }
  return [...days].sort()
}

function countBy(values: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const v of values) out[v] = (out[v] ?? 0) + 1
  return out
}

function zeroSteps(): M4TrialStepCounts {
  return { total: 0, succeeded: 0, failed: 0, unknown: 0, started: 0 }
}

function zeroUsage(): M4TrialUsageAgg {
  return { rounds: 0, ms: 0, ledgerCostUsd: 0 }
}

function zeroWindowSummary(): M4TrialWindowSummary {
  return {
    activityTaskCount: 0, createdTaskCount: 0, crossWindowTaskCount: 0, acceptedTaskCount: 0,
    acceptedExistingTaskCount: 0, ownerActions: 0, reworkRounds: 0, doneClaims: 0, evidenceAdded: 0,
    steps: zeroSteps(), usage: zeroUsage(), tokens: null,
  }
}

function zeroLifecycleSummary(): M4TrialLifecycleSummary {
  return {
    taskCount: 0, acceptedTaskCount: 0, ownerActions: 0, reworkRounds: 0, doneClaims: 0,
    evidenceAdded: 0, steps: zeroSteps(), usage: zeroUsage(), tokens: null, wallMs: 0, wallMsUnknownTasks: 0,
  }
}

function emptyTaskQuality(): M4TrialReport['taskQuality'] {
  return {
    tasks: [],
    summary: {
      taskCount: 0, acceptedTaskCount: 0, acceptedExistingTaskCount: 0, crossWindowTaskCount: 0,
      doneCount: 0, activeCount: 0, blockedCount: 0, cancelledCount: 0,
      totalReworkRounds: 0, totalOwnerActions: 0, totalManualInterventions: null, totalWallMs: 0,
      totalUsageMs: 0, totalLedgerCostUsd: 0, totalEpisodeCostUsd: null, tokens: null,
      window: zeroWindowSummary(),
      lifecycle: zeroLifecycleSummary(),
    },
    note: '无样本（尚未起算或窗口内无任务）',
  }
}

function addSteps(dst: M4TrialStepCounts, src: M4TrialStepCounts): void {
  dst.total += src.total
  dst.succeeded += src.succeeded
  dst.failed += src.failed
  dst.unknown += src.unknown
  dst.started += src.started
}

function addUsage(dst: M4TrialUsageAgg, src: M4TrialUsageAgg): void {
  dst.rounds += src.rounds
  dst.ms += src.ms
  dst.ledgerCostUsd += src.ledgerCostUsd
}

function addTokens(dst: M4TrialTokenAgg | null, src: M4TrialTokenAgg | null): M4TrialTokenAgg | null {
  if (src === null) return dst
  const t = dst ?? zeroTokenAgg()
  t.inputTokens += src.inputTokens
  t.outputTokens += src.outputTokens
  t.cacheReadTokens += src.cacheReadTokens
  t.costUsd += src.costUsd
  t.episodes += src.episodes
  t.toolCalls += src.toolCalls
  t.toolErrors += src.toolErrors
  return t
}

interface ReplayEventRow {
  seq: number
  task_id: string
  kind: string
  actor_json: string
  payload_json: string
  ts: number
}

interface ReplayState {
  taskId: string
  created: boolean
  title: string
  createdAtMs: number | null
  updatedAtMs: number | null
  phase: string | null
  blockedCode: string | null
  lastRejection: string | null
  lastAcceptance: { kind: string; ok?: boolean } | null
  acceptedAtMs: number | null
  reworkRounds: number
  doneClaims: number
  ownerActions: number
  evidenceCount: number
  usage: M4TrialUsageAgg
  budget: { maxCostUsd?: number; maxRounds?: number; maxMs?: number }
  steps: Map<number, string>
  ownerRejections: number
  verificationFailures: number
  window: {
    active: boolean
    eventCount: number
    ownerActions: number
    reworkRounds: number
    doneClaims: number
    evidenceAdded: number
    steps: M4TrialStepCounts
    usage: M4TrialUsageAgg
    acceptedAtMs: number | null
  }
}

function newReplayState(taskId: string): ReplayState {
  return {
    taskId, created: false, title: '', createdAtMs: null, updatedAtMs: null, phase: null, blockedCode: null,
    lastRejection: null, lastAcceptance: null, acceptedAtMs: null, reworkRounds: 0, doneClaims: 0,
    ownerActions: 0, evidenceCount: 0, usage: zeroUsage(), budget: {}, steps: new Map(),
    ownerRejections: 0, verificationFailures: 0,
    window: {
      active: false, eventCount: 0, ownerActions: 0, reworkRounds: 0, doneClaims: 0, evidenceAdded: 0,
      steps: zeroSteps(), usage: zeroUsage(), acceptedAtMs: null,
    },
  }
}

function budgetExceeded(usage: M4TrialUsageAgg, budget: { maxCostUsd?: number; maxRounds?: number; maxMs?: number }): boolean {
  if (budget.maxCostUsd !== undefined && usage.ledgerCostUsd > budget.maxCostUsd) return true
  if (budget.maxRounds !== undefined && usage.rounds > budget.maxRounds) return true
  if (budget.maxMs !== undefined && usage.ms > budget.maxMs) return true
  return false
}

/** 纯事件回放：只消费 ts <= throughMs 的 ledger_events，复刻 fold.ts 的投影语义。 */
function applyReplayEvent(st: ReplayState, ev: ReplayEventRow, sinceMs: number, throughMs: number): void {
  const inWindow = ev.ts >= sinceMs && ev.ts <= throughMs
  let payload: Record<string, unknown> = {}
  try { payload = obj(JSON.parse(ev.payload_json)) } catch { payload = {} }
  let actor: Record<string, unknown> = {}
  try { actor = obj(JSON.parse(ev.actor_json)) } catch { actor = {} }
  if (st.updatedAtMs === null || ev.ts > st.updatedAtMs) st.updatedAtMs = ev.ts
  if (inWindow) {
    st.window.active = true
    st.window.eventCount += 1
  }
  if (actor.kind === 'owner' && ev.kind !== 'task.created') {
    st.ownerActions += 1
    if (inWindow) st.window.ownerActions += 1
  }
  switch (ev.kind) {
    case 'task.created':
      st.created = true
      st.title = typeof payload.title === 'string' ? payload.title : ''
      st.createdAtMs = ev.ts
      st.updatedAtMs = ev.ts
      st.phase = 'draft'
      st.budget = obj(payload.budget) as { maxCostUsd?: number; maxRounds?: number; maxMs?: number }
      break
    case 'task.activated':
      st.phase = 'active'
      break
    case 'task.paused':
      st.phase = 'paused'
      break
    case 'task.resumed':
      st.phase = 'active'
      break
    case 'task.blocked':
      st.phase = 'blocked'
      st.blockedCode = typeof payload.code === 'string' && payload.code !== '' ? payload.code : null
      break
    case 'task.unblocked':
      st.phase = 'active'
      st.blockedCode = null
      break
    case 'task.done-claimed':
      st.phase = 'verifying'
      st.blockedCode = null
      st.doneClaims += 1
      if (inWindow) st.window.doneClaims += 1
      break
    case 'task.owner-accepted':
      st.phase = 'done'
      st.lastAcceptance = { kind: ev.kind }
      if (st.acceptedAtMs === null) {
        st.acceptedAtMs = ev.ts
        if (inWindow) st.window.acceptedAtMs = ev.ts
      }
      break
    case 'task.cancelled':
      st.phase = 'cancelled'
      break
    case 'task.stopped':
      st.phase = 'stopped-by-owner'
      break
    case 'task.resumed-from-stop':
      st.phase = 'paused'
      break
    case 'task.verified': {
      const ok = payload.ok === true
      st.lastAcceptance = { kind: ev.kind, ok }
      if (ok) {
        st.phase = 'done'
        if (st.acceptedAtMs === null) {
          st.acceptedAtMs = ev.ts
          if (inWindow) st.window.acceptedAtMs = ev.ts
        }
      } else {
        st.phase = 'active'
        st.blockedCode = null
        st.lastRejection = typeof payload.rejection === 'string' ? payload.rejection : ''
        st.verificationFailures += 1
        st.reworkRounds += 1
        if (inWindow) st.window.reworkRounds += 1
      }
      break
    }
    case 'task.owner-rejected':
      st.phase = 'active'
      st.blockedCode = null
      st.lastRejection = typeof payload.reason === 'string' ? payload.reason : ''
      st.lastAcceptance = { kind: ev.kind }
      st.ownerRejections += 1
      st.reworkRounds += 1
      if (inWindow) st.window.reworkRounds += 1
      break
    case 'step.begun': {
      const stepNo = asNumber(payload.stepNo, -1)
      if (stepNo >= 0) st.steps.set(stepNo, 'started')
      if (inWindow) { st.window.steps.started += 1; st.window.steps.total += 1 }
      break
    }
    case 'step.retried': {
      const stepNo = asNumber(payload.stepNo, -1)
      if (stepNo >= 0 && st.steps.has(stepNo)) st.steps.set(stepNo, 'started')
      if (inWindow) { st.window.steps.started += 1; st.window.steps.total += 1 }
      break
    }
    case 'step.recovered': {
      const stepNo = asNumber(payload.stepNo, -1)
      if (stepNo >= 0 && st.steps.has(stepNo)) st.steps.set(stepNo, 'unknown')
      if (inWindow) { st.window.steps.unknown += 1; st.window.steps.total += 1 }
      break
    }
    case 'step.ended': {
      const stepNo = asNumber(payload.stepNo, -1)
      const status = payload.status === 'succeeded' ? 'succeeded' : payload.status === 'failed' ? 'failed' : 'unknown'
      if (stepNo >= 0 && st.steps.has(stepNo)) st.steps.set(stepNo, status)
      if (inWindow) {
        if (status === 'succeeded') st.window.steps.succeeded += 1
        else if (status === 'failed') st.window.steps.failed += 1
        else st.window.steps.unknown += 1
        st.window.steps.total += 1
      }
      break
    }
    case 'evidence.added':
      st.evidenceCount += 1
      if (inWindow) st.window.evidenceAdded += 1
      break
    case 'usage.charged': {
      const delta = obj(payload.delta)
      const cost = asNumber(delta.costUsd)
      const rounds = asNumber(delta.rounds)
      const ms = asNumber(delta.ms)
      st.usage.rounds += rounds
      st.usage.ms += ms
      st.usage.ledgerCostUsd += cost
      if (inWindow) {
        st.window.usage.rounds += rounds
        st.window.usage.ms += ms
        st.window.usage.ledgerCostUsd += cost
      }
      if (st.phase === 'active' && budgetExceeded(st.usage, st.budget)) {
        st.phase = 'blocked'
        st.blockedCode = 'budget-exceeded'
      }
      break
    }
    case 'task.budget-set':
      st.budget = obj(payload.budget) as { maxCostUsd?: number; maxRounds?: number; maxMs?: number }
      break
    default:
      break
  }
}

function buildTaskQuality(
  dataRoot: string,
  sinceMs: number,
  throughMs: number,
  episodeWindow: EpisodeWindow,
): M4TrialReport['taskQuality'] {
  const out = emptyTaskQuality()
  if (episodeWindow.available) {
    out.summary.tokens = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }
    out.summary.totalEpisodeCostUsd = 0
    out.summary.window.tokens = zeroTokenAgg()
    out.summary.lifecycle.tokens = zeroTokenAgg()
  }
  const db = openReadOnlyDb(resolveDataStorePath(dataRoot, 'core.sqlite'))
  if (db === undefined) {
    out.note = '无法回放：缺少 core.sqlite，任务字段显示未知'
    return out
  }
  const states = new Map<string, ReplayState>()
  try {
    if (!hasTable(db, 'ledger_events')) {
      out.note = '无法回放：缺少 ledger_events 表，任务字段显示未知'
      return out
    }
    const eventRows = db.prepare(
      'SELECT seq, task_id, kind, actor_json, payload_json, ts FROM ledger_events WHERE ts <= ? ORDER BY seq ASC',
    ).all(throughMs) as unknown as ReplayEventRow[]
    for (const ev of eventRows) {
      let st = states.get(ev.task_id)
      if (st === undefined) {
        st = newReplayState(ev.task_id)
        states.set(ev.task_id, st)
      }
      applyReplayEvent(st, ev, sinceMs, throughMs)
    }
  } finally { db.close() }

  const s = out.summary
  for (const st of states.values()) {
    const tokens = episodeWindow.available ? (episodeWindow.lifecycleByTask.get(st.taskId) ?? zeroTokenAgg()) : null
    const stepCounts = zeroSteps()
    for (const status of st.steps.values()) {
      stepCounts.total += 1
      if (status === 'succeeded' || status === 'failed' || status === 'unknown' || status === 'started') stepCounts[status] += 1
    }
    // 全生命周期汇总（截至 throughMs，含窗口外任务）
    const life = s.lifecycle
    life.taskCount += 1
    if (st.acceptedAtMs !== null) life.acceptedTaskCount += 1
    life.ownerActions += st.ownerActions
    life.reworkRounds += st.reworkRounds
    life.doneClaims += st.doneClaims
    life.evidenceAdded += st.evidenceCount
    addSteps(life.steps, stepCounts)
    addUsage(life.usage, st.usage)
    life.tokens = addTokens(life.tokens, tokens)
    if (st.created && st.createdAtMs !== null && st.updatedAtMs !== null) {
      life.wallMs += Math.max(0, st.updatedAtMs - st.createdAtMs)
    } else {
      life.wallMsUnknownTasks += 1
    }
    if (!st.window.active) continue

    const phase = st.phase
    let acceptanceResult: string | null = phase
    if (phase === 'done') {
      acceptanceResult = st.lastAcceptance?.kind === 'task.verified' && st.lastAcceptance.ok === true
        ? 'verified-pass' : st.lastAcceptance?.kind === 'task.owner-accepted' ? 'owner-accepted' : 'done'
    } else if (phase === 'verifying') acceptanceResult = 'pending-verification'
    else if (phase === 'active' && st.lastAcceptance !== null && st.lastAcceptance.kind !== 'task.owner-accepted') acceptanceResult = 'rework-required'
    else if (phase === 'stopped-by-owner') acceptanceResult = 'stopped'

    const windowTokens = episodeWindow.available ? (episodeWindow.byTask.get(st.taskId) ?? zeroTokenAgg()) : null
    const createdAtMs = st.created ? st.createdAtMs : null
    const updatedAtMs = st.created ? st.updatedAtMs : null
    const wallMs = createdAtMs !== null && updatedAtMs !== null ? Math.max(0, updatedAtMs - createdAtMs) : null
    const crossWindow = createdAtMs !== null && createdAtMs < sinceMs
    const acceptedAtMs = st.acceptedAtMs
    const acceptedInWindow = acceptedAtMs !== null && acceptedAtMs >= sinceMs && acceptedAtMs <= throughMs
    const unknownFields: string[] = ['manualInterventions']
    if (!st.created) unknownFields.push('title', 'createdAtMs', 'updatedAtMs', 'wallMs')
    if (!episodeWindow.available) unknownFields.push('tokens')
    const toolErrors = tokens?.toolErrors ?? 0
    const failure = {
      ownerRejections: st.ownerRejections,
      verificationFailures: st.verificationFailures,
      failedSteps: stepCounts.failed,
      unknownSteps: stepCounts.unknown,
      toolErrors,
      blockedCode: st.blockedCode,
      lastRejection: st.lastRejection,
    }
    const failureCategories: string[] = []
    if (failure.ownerRejections > 0) failureCategories.push('owner-rejected')
    if (failure.verificationFailures > 0) failureCategories.push('verification-failed')
    if (failure.failedSteps > 0) failureCategories.push('step-failed')
    if (failure.unknownSteps > 0) failureCategories.push('step-unknown')
    if (failure.toolErrors > 0) failureCategories.push('tool-error')
    if (failure.blockedCode !== null) failureCategories.push('blocked')
    failureCategories.sort()

    const row: M4TrialTaskRow = {
      taskId: st.taskId,
      title: st.created ? st.title : '',
      phase,
      acceptanceResult,
      createdAtMs,
      updatedAtMs,
      wallMs,
      reworkRounds: st.reworkRounds,
      doneClaims: st.doneClaims,
      steps: stepCounts,
      evidenceCount: st.evidenceCount,
      usage: st.usage,
      tokens,
      manualInterventions: null,
      ownerActions: st.ownerActions,
      crossWindow,
      reconstructed: st.created,
      unknownFields,
      window: {
        eventCount: st.window.eventCount,
        ownerActions: st.window.ownerActions,
        reworkRounds: st.window.reworkRounds,
        doneClaims: st.window.doneClaims,
        evidenceAdded: st.window.evidenceAdded,
        steps: st.window.steps,
        usage: st.window.usage,
        tokens: windowTokens,
        accepted: acceptedInWindow,
        acceptedAtMs: acceptedInWindow ? acceptedAtMs : null,
      },
      failure,
      failureCategories,
    }
    out.tasks.push(row)
  }
  out.tasks.sort((a, b) => (a.createdAtMs ?? 0) - (b.createdAtMs ?? 0) || a.taskId.localeCompare(b.taskId))

  for (const t of out.tasks) {
    const win = s.window
    win.activityTaskCount += 1
    if (!t.crossWindow && t.createdAtMs !== null) win.createdTaskCount += 1
    if (t.crossWindow) win.crossWindowTaskCount += 1
    if (t.window.accepted && !t.crossWindow) win.acceptedTaskCount += 1
    if (t.window.accepted && t.crossWindow) win.acceptedExistingTaskCount += 1
    win.ownerActions += t.window.ownerActions
    win.reworkRounds += t.window.reworkRounds
    win.doneClaims += t.window.doneClaims
    win.evidenceAdded += t.window.evidenceAdded
    addSteps(win.steps, t.window.steps)
    addUsage(win.usage, t.window.usage)
    win.tokens = addTokens(win.tokens, t.window.tokens)

    if (t.phase === 'done') s.doneCount += 1
    if (t.phase === 'active') s.activeCount += 1
    if (t.phase === 'blocked') s.blockedCount += 1
    if (t.phase === 'cancelled') s.cancelledCount += 1
    s.totalReworkRounds += t.reworkRounds
    s.totalOwnerActions += t.ownerActions
    s.totalWallMs += t.wallMs ?? 0
    s.totalUsageMs += t.usage.ms
    s.totalLedgerCostUsd += t.usage.ledgerCostUsd
    if (t.tokens !== null) s.totalEpisodeCostUsd = (s.totalEpisodeCostUsd ?? 0) + t.tokens.costUsd
    if (t.tokens !== null && s.tokens !== null) {
      s.tokens.inputTokens += t.tokens.inputTokens
      s.tokens.outputTokens += t.tokens.outputTokens
      s.tokens.cacheReadTokens += t.tokens.cacheReadTokens
    }
  }
  s.taskCount = s.window.createdTaskCount
  s.acceptedTaskCount = s.window.acceptedTaskCount
  s.acceptedExistingTaskCount = s.window.acceptedExistingTaskCount
  s.crossWindowTaskCount = s.window.crossWindowTaskCount
  out.note = out.tasks.length === 0
    ? '无样本（窗口内无 ledger task）'
    : '任务范围：试用窗口内出现 ledger event 的任务（截至时点回放；窗口活动与全生命周期分列；人工介入未知，所有者动作仅作定位线索）'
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
  const prtsTools = [...catalog.values()].sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name))
  const otherTools = [...other.values()].sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name))
  const prtsCalls = prtsTools.reduce((n, t) => n + t.calls, 0)
  return {
    source: 'episodes.sqlite episodes.tool_traces_json (created_at_ms in trial window)',
    episodesInWindow: ep.count,
    episodesWithTraces: ep.withTraces,
    totalCalls: ep.totalCalls,
    prtsCalls,
    prtsTools,
    otherTools,
    note: ep.count === 0 ? '无样本（窗口内无 episodes 工具轨迹）' : '未记录的会话不会出现在 episodes 工具轨迹中',
  }
}

function buildRelayAndFork(dataRoot: string, sinceMs: number, throughMs: number): M4TrialReport['relayAndFork'] {
  const checkpoints: M4TrialCheckpointRow[] = []
  const workspaceUndos: M4TrialUndoRow[] = []
  let workspaceSnapshots = 0
  let irreversibleActions = 0
  const core = openReadOnlyDb(resolveDataStorePath(dataRoot, 'core.sqlite'))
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
  const exp = openReadOnlyDb(resolveDataStorePath(dataRoot, 'exploration.sqlite'))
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
  const env = opts.env ?? process.env
  const benchmarkRoot = opts.benchmarkRoot ?? resolveBenchmarkRoot({ env })
  const scorecardPath = opts.scorecardPath ?? resolveCharterScorecardPath({ env, benchmarkRoot })
  const currentVersion = opts.currentVersion?.trim() || null
  const charterBase = readCharterReceipts(scorecardPath, {
    benchmarkRoot,
    legacyRoots: opts.legacyBenchmarkRoots ?? defaultLegacyBenchmarkRoots(),
    currentVersion,
  })
  const activity = start === undefined ? [] : activityDates(dataRoot, start.atMs, nowMs)
  const a12Status: 'not-started' | 'in-progress' | 'window-complete' = start === undefined
    ? 'not-started' : windowComplete ? 'window-complete' : 'in-progress'
  const taskCount = taskQuality.summary.taskCount
  const acceptedTaskCount = taskQuality.summary.acceptedTaskCount
  const acceptedExistingTaskCount = taskQuality.summary.acceptedExistingTaskCount
  const crossWindowTaskCount = taskQuality.summary.crossWindowTaskCount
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
      benchmarkRoot,
      scorecardPath,
      scorecardExists: charterBase.exists,
      scorecardGeneratedAt: charterBase.generatedAt,
      currentVersion,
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
        acceptedExistingTaskCount,
        crossWindowTaskCount,
        targetRealTasks: M4_TRIAL_TARGET_REAL_TASKS,
        meetsTaskCount: acceptedTaskCount >= M4_TRIAL_TARGET_REAL_TASKS,
        a12Passed: null,
        manualInterventions: null,
        manualReviewRequired: true,
        note: start === undefined
          ? '尚未落起算标记；先运行 prts trial start'
          : '窗口结束与 A12 是否通过分开判断；真实完成数按窗口内创建并完成验收的唯一任务计（草稿/驳回不计），跨窗口存量任务单列；人工介入未知（账本无法区分接管与正常审批）；操作降幅等质量判断需人工复核，不自动宣称 PASS',
      },
    },
  }
}

export function formatM4TrialReport(r: M4TrialReport): string {
  const lines: string[] = [
    `Voidia M4 14 天试用只读报表（${r.generatedAt}）`,
    `数据根: ${r.dataRoot} | 只读: ${r.readOnly ? '是' : '否'} | 起算标记: ${r.trial.eventsValid ? '有效' : `损坏（${r.trial.eventsError ?? 'unknown'}）`}`,
  ]
  if (!r.trial.started) {
    lines.push('[试用起算] 尚未落起算标记（先运行 prts trial start 记录起算日与基线快照）')
  } else {
    lines.push(
      `[试用起算] ${r.trial.trialId} @ ${r.trial.startedAtIso} | 已过自然日 ${r.trial.elapsedCalendarDays}/${r.trial.targetDays}`
      + ` | ${r.trial.windowComplete ? '试用窗口已满（window-complete）' : '进行中（in-progress）'}`,
    )
  }
  const s = r.taskQuality.summary
  const tokensText = s.tokens === null ? '未知' : `${s.tokens.inputTokens}/${s.tokens.outputTokens}/${s.tokens.cacheReadTokens}`
  const episodeCostText = s.totalEpisodeCostUsd === null ? '未知' : `$${s.totalEpisodeCostUsd.toFixed(6)}`
  const manualText = s.totalManualInterventions === null ? '未知' : String(s.totalManualInterventions)
  lines.push(
    `[任务质量台账] 窗口内创建任务 ${s.taskCount}（真实完成 ${s.acceptedTaskCount} / 跨窗口存量完成 ${s.acceptedExistingTaskCount} / 跨窗口存量 ${s.crossWindowTaskCount}）`
    + ` | 当前状态 done ${s.doneCount} / active ${s.activeCount} / blocked ${s.blockedCount} / cancelled ${s.cancelledCount}`
    + ` | 返工 ${s.totalReworkRounds} | 人工介入 ${manualText}（所有者动作 ${s.totalOwnerActions} 次仅作定位线索） | 墙钟 ${s.totalWallMs}ms`
    + ` | 账本成本 $${s.totalLedgerCostUsd.toFixed(6)} | episode 成本 ${episodeCostText} | tokens ${tokensText}`,
  )
  const w = s.window
  const l = s.lifecycle
  lines.push(
    `  [窗口活动] 活跃任务 ${w.activityTaskCount} / 新建 ${w.createdTaskCount} / 所有者动作 ${w.ownerActions} / 返工 ${w.reworkRounds}`
    + ` / 送审 ${w.doneClaims} / 证据 ${w.evidenceAdded} / 步骤事件 ${w.steps.total} / usage ${w.usage.ms}ms $${w.usage.ledgerCostUsd.toFixed(6)}`
    + ` | [全生命周期截至时点] 任务 ${l.taskCount} / 完成 ${l.acceptedTaskCount} / 所有者动作 ${l.ownerActions} / 返工 ${l.reworkRounds}`
    + ` / 证据 ${l.evidenceAdded} / 墙钟 ${l.wallMs}ms${l.wallMsUnknownTasks > 0 ? `（${l.wallMsUnknownTasks} 项未知）` : ''}`
    + ` / usage ${l.usage.ms}ms $${l.usage.ledgerCostUsd.toFixed(6)}`,
  )
  for (const t of r.taskQuality.tasks.slice(0, 20)) {
    const taskTokens = t.tokens === null ? '未知' : `${t.tokens.inputTokens}`
    lines.push(
      `  - ${t.taskId.slice(0, 20)} ${t.phase ?? '未知'}/${t.acceptanceResult ?? '未知'}${t.crossWindow ? ' [跨窗口存量]' : ''}`
      + ` rework=${t.reworkRounds}（窗口 ${t.window.reworkRounds}）`
      + ` failures=${t.failureCategories.join(',') || '无'} tokens=${taskTokens} cost=$${t.usage.ledgerCostUsd.toFixed(6)}`
      + ` 窗口事件=${t.window.eventCount}${t.unknownFields.length > 0 ? ` 未知字段=${t.unknownFields.join(',')}` : ''}`,
    )
  }
  if (r.taskQuality.tasks.length > 20) lines.push(`  … 共 ${r.taskQuality.tasks.length} 条，完整见 --json`)
  if (r.taskQuality.tasks.length === 0) lines.push(`  ${r.taskQuality.note}`)
  const invoked = r.toolFrequency.prtsTools.filter((t) => t.calls > 0)
  lines.push(
    `[${r.toolFrequency.prtsTools.length} 个 voidia_* 工具频次] 总调用 ${r.toolFrequency.totalCalls}（prts ${r.toolFrequency.prtsCalls} / 其他 ${r.toolFrequency.totalCalls - r.toolFrequency.prtsCalls}）`
    + ` | 已调用 ${invoked.length}/${r.toolFrequency.prtsTools.length} | episodes ${r.toolFrequency.episodesInWindow}`)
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
    const evidenceText = rcp.evidenceResolution === 'not-recorded'
      ? '未记录'
      : rcp.evidenceExists
        ? `在（${rcp.evidenceResolution === 'rebased-root' ? '重定位' : '原样'}：${rcp.resolvedEvidencePath ?? ''}）`
        : `缺（${rcp.evidencePath ?? ''}）`
    const trustText = rcp.fingerprintTrust === 'match' ? '一致' : rcp.fingerprintTrust === 'mismatch' ? '不符' : '未知'
    const applicabilityText = rcp.applicableToCurrentVersion === true ? '是' : rcp.applicableToCurrentVersion === false ? '否' : '未知'
    lines.push(
      `[Charter ${rcp.id}] 历史状态 ${rcp.historicalStatus} | 文件存在: ${rcp.evidenceExists ? '是' : '否'}`
      + ` | 指纹可信: ${trustText} | 适用于当前版本: ${applicabilityText}`
      + ` | 可计入当前复验: ${rcp.countsAsCurrentVerification ? '是' : '否'}`
      + ` | 回执: ${evidenceText}${rcp.detail === '' ? '' : ` | ${rcp.detail}`}`,
    )
  }
  const a12 = r.charter.A12
  lines.push(
    `[Charter A12] 状态 ${a12.status} | 自然日 ${a12.elapsedCalendarDays}/${a12.targetDays}`
    + ` | 活跃日 ${a12.activeDays} | 真实完成 ${a12.acceptedTaskCount}/${a12.targetRealTasks}（meetsTaskCount=${a12.meetsTaskCount}）`
    + ` | 新建任务 ${a12.taskCount} | 跨窗口存量完成 ${a12.acceptedExistingTaskCount} / 存量 ${a12.crossWindowTaskCount}`
    + ` | A12 通过=${a12.a12Passed === null ? '需人工复核' : a12.a12Passed}`
    + ` | 人工介入=${a12.manualInterventions === null ? '未知' : a12.manualInterventions} | 需人工复核=${a12.manualReviewRequired}`,
  )
  return lines.join('\n')
}
