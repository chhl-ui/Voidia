/**
 * B3 · M4 14 天试用仪表（B3-T1..T4）：
 * - 只读报表：空根不建任何文件；已有数据读后不写；
 * - 起算标记 + 基线快照：只追加哈希链，重复 start 幂等；
 * - 任务质量 / 45 个 voidia_* 工具频次 / 记忆漏检样本 / 接力分叉 / Charter 回执与 A12 统计。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import { Ledger } from '../../src/ledger/index.ts'
import { MemoryStore } from '../../src/memory/index.ts'
import { ExplorationStore } from '../../src/exploration/index.ts'
import { EpisodeStore } from '../../src/runtime/evolution/episode-recorder.ts'
import {
  m4TrialEventsPath,
  readM4TrialEvents,
  recordMemoryMiss,
  startM4Trial,
} from '../../src/runtime/owner/m4-trial.ts'
import {
  buildM4TrialReport,
  formatM4TrialReport,
} from '../../src/runtime/owner/m4-trial-report.ts'
import {
  CHARTER_SCORECARD_FILE, resolveBenchmarkRoot, resolveCharterScorecardPath,
} from '../../src/core/benchmark-root.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const
const MODEL = (sessionId = 's-a') => ({ kind: 'model', sessionId } as const)
const T0 = Date.parse('2026-12-16T04:00:00Z') // Asia/Shanghai 12:00，自然日边界清楚
const DAY = 86_400_000
const sha256 = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex')

test('B3-T1 空/不存在的数据根：只读报表不建文件，五份台账返回空样本且 45 工具目录仍完整', () => {
  const t = makeTmp('voidia-b3-t1-')
  try {
    const missing = join(t.dir, 'nonexistent-root')
    const rep = buildM4TrialReport(missing, { nowMs: T0, scorecardPath: join(t.dir, 'no-scorecard.json') })
    assert.equal(existsSync(missing), false, '只读报表不得创建数据目录')
    assert.equal(rep.readOnly, true)
    assert.equal(rep.trial.started, false)
    assert.equal(rep.trial.eventsValid, true)
    assert.equal(rep.taskQuality.tasks.length, 0)
    assert.equal(rep.toolFrequency.prtsTools.length, 45)
    assert.equal(rep.toolFrequency.totalCalls, 0)
    assert.equal(rep.toolFrequency.prtsCalls, 0)
    assert.equal(rep.memoryMissSamples.total, 0)
    assert.deepEqual(rep.memoryMissSamples.samples, [])
    assert.equal(rep.memoryMissSamples.byCategory['missed-preference'], 0)
    assert.equal(rep.memoryMissSamples.byCategory['semantic-gap'], 0)
    assert.equal(rep.relayAndFork.checkpoints.length, 0)
    assert.equal(rep.relayAndFork.explorationRuns, 0)
    assert.equal(rep.charter.receipts.length, 4)
    assert.equal(rep.charter.A12.status, 'not-started')
    const text = formatM4TrialReport(rep)
    assert.match(text, /M4/)
    assert.match(text, /尚未落起算标记|未落起算标记/)
  } finally { t.cleanup() }
})

test('B3-T2 起算标记 + 基线快照：只追加哈希链；重复 start 幂等；篡改可检出', () => {
  const t = makeTmp('voidia-b3-t2-')
  try {
    const root = join(t.dir, 'data')
    mkdirSync(root, { recursive: true })
    const ledger = Ledger.open(join(root, 'core.sqlite'), { now: () => T0 - DAY })
    try {
      ledger.create(OWNER, { title: '试用前旧任务', objective: 'baseline', acceptance: { kind: 'owner-confirm' } })
    } finally { ledger.close() }
    const ep = EpisodeStore.open(join(root, 'episodes.sqlite'))
    try {
      ep.record({
        sessionId: 's-old', domain: 'task', structuralTags: [], privacyTier: 'private', modelProfileId: 'deepseek-flash',
        outcomeVerdict: 'pass', failureSignatures: [], wallMs: 1, promptTokens: 1, completionTokens: 1,
        cacheReadTokens: 0, costUsd: 0, toolCalls: 1, toolErrors: 0, reworkCount: 0, injectedAssetIds: [],
        toolTraces: [{ seq: 1, toolName: 'voidia_task_claim_done', ok: true, durationMs: 1 }],
        transcriptRef: 'session:s-old', createdAtMs: T0 - DAY,
      })
    } finally { ep.close() }

    const first = startM4Trial(root, { nowMs: T0, trialId: 'trial-b3', note: '测试起算' })
    assert.equal(first.created, true)
    const ev = first.event
    assert.equal(ev.kind, 'start')
    assert.equal(ev.trialId, 'trial-b3')
    assert.equal(ev.atMs, T0)
    assert.equal(ev.targetDays, 14)
    assert.equal(ev.note, '测试起算')
    assert.equal(ev.baseline.counts.tasks, 1)
    assert.ok(ev.baseline.counts.ledgerEvents >= 1)
    assert.equal(ev.baseline.counts.episodes, 1)
    assert.equal(ev.baseline.dataFiles.find((f) => f.name === 'core.sqlite')?.exists, true)
    assert.match(ev.prevHash, /^[0-9a-f]{64}$/)
    assert.match(ev.hash, /^[0-9a-f]{64}$/)

    const filePath = m4TrialEventsPath(root)
    assert.ok(filePath.endsWith('m4-trial-events.jsonl'))
    const before = readFileSync(filePath, 'utf8')
    assert.equal(before.trim().split(/\r?\n/).length, 1)

    const second = startM4Trial(root, { nowMs: T0 + 5000, trialId: 'ignored-new-id', note: '不应覆盖' })
    assert.equal(second.created, false)
    assert.equal(second.event.hash, ev.hash)
    assert.equal(readFileSync(filePath, 'utf8'), before, '重复 start 不得追加或改写起算标记')

    const read = readM4TrialEvents(root)
    assert.equal(read.valid, true)
    assert.equal(read.events.length, 1)
    assert.equal(read.events[0]?.kind, 'start')
    assert.equal(read.events[0]?.hash, ev.hash)

    const badRoot = join(t.dir, 'bad')
    mkdirSync(badRoot, { recursive: true })
    writeFileSync(join(badRoot, 'm4-trial-events.jsonl'), before.replace('trial-b3', 'tampered'), 'utf8')
    const bad = readM4TrialEvents(badRoot)
    assert.equal(bad.valid, false)
    assert.match(bad.error ?? '', /hash|chain|tamper|mismatch/i)
    assert.throws(() => startM4Trial(badRoot, { nowMs: T0 + 10 }), /valid|hash|chain|tamper/i)

    // 写入前后基线快照/文件未被报表改变
    const eventsBefore = readFileSync(filePath, 'utf8')
    const coreShaBefore = sha256(readFileSync(join(root, 'core.sqlite')))
    void buildM4TrialReport(root, { nowMs: T0 + 10, scorecardPath: join(t.dir, 'no-scorecard.json') })
    assert.equal(readFileSync(filePath, 'utf8'), eventsBefore)
    assert.equal(sha256(readFileSync(join(root, 'core.sqlite'))), coreShaBefore)
  } finally { t.cleanup() }
})

test('B3-T3 五份台账：任务质量、45 工具频次、记忆漏检四分类、接力/分叉与 Charter/A12 取数', () => {
  const t = makeTmp('voidia-b3-t3-')
  const root = join(t.dir, 'data')
  mkdirSync(root, { recursive: true })
  try {
    // 试用前基线：1 个旧任务 + 1 个旧 episode。
    const pre = Ledger.open(join(root, 'core.sqlite'), { now: () => T0 - DAY })
    try {
      pre.create(OWNER, { title: '旧任务', objective: 'baseline only', acceptance: { kind: 'owner-confirm' } })
    } finally { pre.close() }
    const oldEp = EpisodeStore.open(join(root, 'episodes.sqlite'))
    try {
      oldEp.record({
        sessionId: 's-old', domain: 'task', structuralTags: [], privacyTier: 'private', modelProfileId: 'deepseek-flash',
        outcomeVerdict: 'pass', failureSignatures: [], wallMs: 1, promptTokens: 999, completionTokens: 999,
        cacheReadTokens: 0, costUsd: 9, toolCalls: 1, toolErrors: 0, reworkCount: 0, injectedAssetIds: [],
        toolTraces: [{ seq: 1, toolName: 'voidia_task_claim_done', ok: true, durationMs: 1 }],
        transcriptRef: 'session:s-old', createdAtMs: T0 - DAY,
      })
    } finally { oldEp.close() }

    const started = startM4Trial(root, { nowMs: T0, trialId: 'trial-b3-full' })
    assert.equal(started.created, true)
    assert.equal(started.event.baseline.counts.tasks, 1)
    assert.equal(started.event.baseline.counts.episodes, 1)

    let clock = T0 + 60_000
    const ledger = Ledger.open(join(root, 'core.sqlite'), { now: () => clock })
    let taskAId = ''
    try {
      const a0 = ledger.create(OWNER, { title: '真实任务 A', objective: '完成带返工的真实任务', acceptance: { kind: 'owner-confirm' } })
      taskAId = a0.id
      let a = ledger.activate(OWNER, { id: a0.id, revision: a0.revision })
      clock += 1000
      ledger.beginStep(OWNER, a.id, { stepNo: 1, name: '试算', idempotent: true })
      ledger.endStep(OWNER, a.id, 1, { status: 'failed' })
      clock += 1000
      ledger.beginStep(OWNER, a.id, { stepNo: 2, name: '正式计算', idempotent: true })
      ledger.endStep(OWNER, a.id, 2, { status: 'succeeded' })
      ledger.chargeUsage(a.id, { costUsd: 0.5, rounds: 2, ms: 1234 })
      ledger.saveRelayCheckpoint(a.id, {
        trigger: 'branch-falsified', hardConstraints: ['C1 只读原始数据'], completedMilestones: ['初算'],
        tombstones: [{ id: 'tb-1', angle: 'naive-grid', falsificationCriterion: 'RMS>0.1', summary: '失败墓碑', recordedAt: clock }],
        nextAction: '继续修正',
      })
      const snap = ledger.recordWorkspaceSnapshot(a.id, {
        backend: 'file-cas', kind: 'pre-write', toolName: 'write', ref: 'ref-1', workspaceHash: 'hash-1', affectedPaths: ['out/a.txt'],
      })
      ledger.markStepIrreversible(a.id, { stepNo: 1, toolName: 'pwsh', actionSummary: '外部副作用', capabilities: ['exec'] })
      ledger.recordWorkspaceUndo(a.id, {
        targetSnapshotId: snap.snapshotId, targetStepNo: 1, preUndoSnapshotId: 'snap-pre-undo', restoredCount: 1, deletedCount: 0, reason: '测试回退',
      })
      clock += 1000
      a = ledger.claimDone(MODEL(), { id: a.id, revision: ledger.get(a.id).revision })
      a = ledger.ownerReject({ id: a.id, revision: a.revision }, '结果不一致')
      a = ledger.claimDone(MODEL(), { id: a.id, revision: a.revision })
      ledger.ownerAccept({ id: a.id, revision: a.revision })

      clock += 2000
      const b0 = ledger.create(OWNER, { title: '真实任务 B', objective: '缺输入而阻塞', acceptance: { kind: 'owner-confirm' } })
      const b = ledger.activate(OWNER, { id: b0.id, revision: b0.revision })
      ledger.block(OWNER, { id: b.id, revision: b.revision }, { code: 'NEED_INPUT', message: '缺少标定文件' })
    } finally { ledger.close() }

    // 记忆：两个自然日各一条 turn → 活跃日 2。
    const mem = MemoryStore.open(join(root, 'memory.sqlite'))
    try {
      mem.recordTurn({ actor: 'owner', sessionId: 's-a', turnIndex: 0, speaker: 'user', text: '12月16日的中文问题', occurredAtMs: T0 + 60_000 })
      mem.recordTurn({ actor: 'owner', sessionId: 's-a', turnIndex: 1, speaker: 'user', text: '12月17日的中文问题', occurredAtMs: T0 + DAY + 60_000 })
    } finally { mem.close() }

    // Episodes：两条任务 A 回合 + 一条未绑定回合。旧 episode 在窗口外，不应计入。
    const eps = EpisodeStore.open(join(root, 'episodes.sqlite'))
    try {
      const common = {
        domain: 'task', structuralTags: [], privacyTier: 'private' as const, modelProfileId: 'deepseek-flash', outcomeVerdict: 'partial' as const,
        failureSignatures: [], wallMs: 500, promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, costUsd: 0,
        toolCalls: 3, toolErrors: 0, reworkCount: 0, injectedAssetIds: [], transcriptRef: 'session:s-a',
      }
      eps.record({
        ...common, episodeId: 'ep-b3-a1', sessionId: 's-a', taskId: taskAId,
        promptTokens: 100, completionTokens: 20, cacheReadTokens: 30, costUsd: 0.002, toolCalls: 3, toolErrors: 1, reworkCount: 1,
        toolTraces: [
          { seq: 1, toolName: 'voidia_task_step_begin', ok: true, durationMs: 1 },
          { seq: 2, toolName: 'pwsh', ok: true, durationMs: 2 },
          { seq: 3, toolName: 'voidia_task_add_evidence', ok: false, durationMs: 3 },
        ], createdAtMs: T0 + 120_000,
      })
      eps.record({
        ...common, episodeId: 'ep-b3-a2', sessionId: 's-a', taskId: taskAId,
        promptTokens: 20, completionTokens: 5, cacheReadTokens: 10, costUsd: 0.001,
        toolTraces: [
          { seq: 1, toolName: 'voidia_task_step_end', ok: true, durationMs: 1 },
          { seq: 2, toolName: 'voidia_task_claim_done', ok: true, durationMs: 2 },
          { seq: 3, toolName: 'read', ok: true, durationMs: 3 },
        ], createdAtMs: T0 + 130_000,
      })
      eps.record({
        ...common, episodeId: 'ep-b3-u1', sessionId: 's-unbound', domain: 'unbound-work', outcomeVerdict: 'partial',
        costUsd: 0.0005, promptTokens: 5, completionTokens: 2, cacheReadTokens: 0, toolCalls: 4, toolErrors: 0,
        toolTraces: [
          { seq: 1, toolName: 'voidia_kb_search', ok: true, durationMs: 1 },
          { seq: 2, toolName: 'voidia_kb_read_chunk', ok: true, durationMs: 2 },
          { seq: 3, toolName: 'voidia_memory_recall', ok: true, durationMs: 3 },
          { seq: 4, toolName: 'voidia_computer_use', ok: true, durationMs: 3 },
        ], createdAtMs: T0 + 140_000,
      })
    } finally { eps.close() }

    // 记忆漏检样本（owner 显式记录；四分类中记两条）
    recordMemoryMiss(root, {
      category: 'missed-preference', turnId: 'turn-001', memoryId: 'fact-001', sessionId: 's-a', query: '输出偏好', note: '应该召回表格偏好',
    }, { nowMs: T0 + 200_000 })
    recordMemoryMiss(root, {
      category: 'semantic-gap', turnId: 'turn-002', memoryId: 'fact-002', query: '声子谱', note: '词面没命中',
    }, { nowMs: T0 + 300_000 })
    assert.throws(() => recordMemoryMiss(root, {
      category: 'bad-category' as never, turnId: 'turn-x', memoryId: 'fact-x',
    }, { nowMs: T0 + 310_000 }), /category/i)

    // 接力/分叉的 exploration 表夹具（实际 schema 由 ExplorationStore 建好）。
    const expStore = ExplorationStore.open(join(root, 'exploration.sqlite'))
    expStore.close()
    const ex = new DatabaseSync(join(root, 'exploration.sqlite'))
    try {
      ex.prepare(`INSERT INTO exploration_runs
        (run_id, task_id, parent_session_id, goal, phase, strategy, budget_json, spent_usd, winner_branch_id, created_at_ms, updated_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        'run-b3', taskAId, 'main-s', '测试分叉', 'done', 'serial', '{}', 0.01, 'br-winner', T0 + 150_000, T0 + 160_000,
      )
      ex.prepare(`INSERT INTO exploration_branches
        (branch_id, run_id, role, session_id, work_dir, angle, falsification_criterion, prompt, status, verification_verdict, verified_at_ms, execution_ms, created_at_ms, updated_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        'br-winner', 'run-b3', 'deep', 's-br-1', '/tmp/w', 'SVD', 'RMS>0.01', '尝试 SVD', 'completed', 'pass', T0 + 155_000, 400, T0 + 150_000, T0 + 160_000,
      )
      ex.prepare(`INSERT INTO exploration_tombstones
        (tombstone_id, run_id, branch_id, angle, falsification_criterion, outcome, error_code, summary, diff_summary, source_trust, created_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        'tb-ex-1', 'run-b3', 'br-loser', '线性外推', 'RMS>1e3', 'dead_end', 'falsified', '残差爆炸', 'dirty.txt | 1 +', 'local', T0 + 140_000,
      )
      ex.prepare(`INSERT INTO blackboard_entries
        (entry_id, run_id, branch_id, kind, title, content, evidence_refs_json, source_trust, created_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        'be-1', 'run-b3', 'br-winner', 'artifact_candidate', 'SVD 结果', 'RMS 0.002', '[]', 'local', T0 + 152_000,
      )
    } finally { ex.close() }

    // Charter 回执夹具：A01 回执存在，A02 路径不存在。
    const evidenceA01 = join(t.dir, 'a01-receipt.json')
    writeFileSync(evidenceA01, '{"ok":true}\n', 'utf8')
    const scorecardPath = join(t.dir, 'charter-scorecard.json')
    writeFileSync(scorecardPath, JSON.stringify({
      generatedAt: '2026-11-24T01:00:00Z',
      rows: [
        { id: 'A01', status: 'PASS', detail: '总通过 54/60', evidence: evidenceA01 },
        { id: 'A02', status: 'PASS', detail: '定位 40/40', evidence: join(t.dir, 'missing-a02.json') },
        { id: 'A04', status: 'PASS', detail: '正向 10/10', evidence: null },
        { id: 'A05', status: 'PASS', detail: '免修 11/12', evidence: null },
      ],
    }), 'utf8')

    const asOf = T0 + 15 * DAY
    const beforeEvents = readFileSync(m4TrialEventsPath(root), 'utf8')
    const rep = buildM4TrialReport(root, { nowMs: asOf, scorecardPath })
    assert.equal(readFileSync(m4TrialEventsPath(root), 'utf8'), beforeEvents, '报表只读不得改事件文件')
    assert.equal(rep.readOnly, true)
    assert.equal(rep.trial.started, true)
    assert.equal(rep.trial.trialId, 'trial-b3-full')
    assert.equal(rep.trial.elapsedCalendarDays, 15)
    assert.equal(rep.trial.windowComplete, true)
    assert.deepEqual(rep.trial.baseline, started.event.baseline)

    assert.equal(rep.taskQuality.tasks.length, 2, '只统计试用窗口内活跃任务；旧任务在窗口外')
    const aRow = rep.taskQuality.tasks.find((r) => r.taskId === taskAId)
    assert.ok(aRow)
    assert.equal(aRow.phase, 'done')
    assert.equal(aRow.acceptanceResult, 'owner-accepted')
    assert.equal(aRow.reworkRounds, 1)
    assert.equal(aRow.doneClaims, 2)
    assert.equal(aRow.steps.total, 2)
    assert.equal(aRow.steps.failed, 1)
    assert.equal(aRow.steps.succeeded, 1)
    assert.equal(aRow.usage.rounds, 2)
    assert.equal(aRow.usage.ms, 1234)
    assert.equal(aRow.usage.ledgerCostUsd, 0.5)
    const aTokens = aRow.tokens
    assert.ok(aTokens)
    assert.equal(aTokens.inputTokens, 120)
    assert.equal(aTokens.outputTokens, 25)
    assert.equal(aTokens.cacheReadTokens, 40)
    assert.equal(aTokens.costUsd, 0.003)
    assert.equal(aTokens.episodes, 2)
    assert.equal(aRow.failure.ownerRejections, 1)
    assert.equal(aRow.failure.verificationFailures, 0)
    assert.equal(aRow.failure.failedSteps, 1)
    assert.equal(aRow.failure.toolErrors, 1)
    assert.ok(aRow.failureCategories.includes('owner-rejected'))
    assert.ok(aRow.failureCategories.includes('step-failed'))
    assert.ok(aRow.failureCategories.includes('tool-error'))
    assert.equal(aRow.manualInterventions, null, '正常审批/验收不计接管；账本不能区分时显示未知')
    assert.ok(aRow.ownerActions >= 5, '所有者动作计数仅作定位线索')
    assert.ok(aRow.unknownFields.includes('manualInterventions'))
    assert.equal(rep.taskQuality.summary.totalManualInterventions, null)
    assert.ok(rep.taskQuality.summary.totalOwnerActions >= 5)
    const bRow = rep.taskQuality.tasks.find((r) => r.title === '真实任务 B')
    assert.ok(bRow)
    assert.equal(bRow.phase, 'blocked')
    assert.equal(bRow.failure.blockedCode, 'NEED_INPUT')
    assert.ok(bRow.failureCategories.includes('blocked'))
    assert.equal(rep.taskQuality.summary.taskCount, 2)
    assert.equal(rep.taskQuality.summary.acceptedTaskCount, 1)

    // 45 个基础工具（零调用也在），按实际轨迹追加可选工具。
    assert.equal(rep.toolFrequency.prtsTools.length, 46)
    assert.equal(rep.toolFrequency.totalCalls, 10)
    assert.equal(rep.toolFrequency.prtsCalls, 8)
    const byTool = new Map(rep.toolFrequency.prtsTools.map((x) => [x.name, x]))
    assert.equal(byTool.get('voidia_computer_use')?.calls, 1)
    assert.equal(byTool.get('voidia_task_add_evidence')?.calls, 1)
    assert.equal(byTool.get('voidia_task_add_evidence')?.errors, 1)
    assert.equal(byTool.get('voidia_task_claim_done')?.calls, 1)
    assert.equal(byTool.get('voidia_kb_search')?.calls, 1)
    assert.equal(byTool.get('voidia_task_block')?.calls, 0)
    assert.equal(rep.toolFrequency.otherTools.find((x) => x.name === 'pwsh')?.calls, 1)
    assert.equal(rep.toolFrequency.otherTools.find((x) => x.name === 'read')?.calls, 1)
    assert.equal(rep.toolFrequency.episodesInWindow, 3)

    // 记忆漏检四分类与样本 id。
    assert.equal(rep.memoryMissSamples.total, 2)
    assert.equal(rep.memoryMissSamples.byCategory['missed-preference'], 1)
    assert.equal(rep.memoryMissSamples.byCategory['semantic-gap'], 1)
    assert.equal(rep.memoryMissSamples.byCategory['old-value-override'], 0)
    assert.equal(rep.memoryMissSamples.byCategory['temporal-disorder'], 0)
    assert.equal(rep.memoryMissSamples.samples[0]?.turnId, 'turn-001')
    assert.equal(rep.memoryMissSamples.samples[0]?.memoryId, 'fact-001')

    // 接力 / 分叉。
    assert.equal(rep.relayAndFork.checkpoints.length, 1)
    assert.deepEqual(rep.relayAndFork.checkpointTriggers, { 'branch-falsified': 1 })
    assert.equal(rep.relayAndFork.checkpoints[0]?.tombstoneCount, 1)
    assert.equal(rep.relayAndFork.workspaceSnapshots, 1)
    assert.equal(rep.relayAndFork.irreversibleActions, 1)
    assert.equal(rep.relayAndFork.workspaceUndos.length, 1)
    assert.equal(rep.relayAndFork.workspaceUndos[0]?.restoredCount, 1)
    assert.equal(rep.relayAndFork.explorationRuns, 1)
    assert.equal(rep.relayAndFork.explorationBranches, 1)
    assert.deepEqual(rep.relayAndFork.branchesByStatus, { completed: 1 })
    assert.equal(rep.relayAndFork.tombstones.length, 1)
    assert.equal(rep.relayAndFork.tombstones[0]?.outcome, 'dead_end')
    assert.equal(rep.relayAndFork.promotions.length, 1)
    assert.equal(rep.relayAndFork.promotions[0]?.winnerBranchId, 'br-winner')
    assert.equal(rep.relayAndFork.boardEntries, 1)

    // Charter A01/A02/A04/A05 回执存在性与 A12。
    assert.equal(rep.charter.scorecardExists, true)
    assert.equal(rep.charter.scorecardGeneratedAt, '2026-11-24T01:00:00Z')
    const rA01 = rep.charter.receipts.find((r) => r.id === 'A01')
    assert.ok(rA01)
    assert.equal(rA01.status, 'PASS')
    assert.equal(rA01.evidenceExists, true)
    assert.equal(rA01.evidenceSha256, sha256('{"ok":true}\n'))
    const rA02 = rep.charter.receipts.find((r) => r.id === 'A02')
    assert.equal(rA02?.evidenceExists, false)
    assert.equal(rA02?.evidenceSha256, null)
    assert.equal(rep.charter.receipts.find((r) => r.id === 'A04')?.status, 'PASS')
    assert.equal(rA02?.evidenceExists, false)
    assert.equal(rep.charter.A12.status, 'window-complete')
    assert.equal(rep.charter.A12.targetDays, 14)
    assert.equal(rep.charter.A12.elapsedCalendarDays, 15)
    assert.equal(rep.charter.A12.windowComplete, true)
    assert.equal(rep.charter.A12.activeDays, 2)
    assert.equal(rep.charter.A12.taskCount, 2)
    assert.equal(rep.charter.A12.acceptedTaskCount, 1)
    assert.equal(rep.charter.A12.targetRealTasks, 50)
    assert.equal(rep.charter.A12.meetsTaskCount, false)
    assert.equal(rep.charter.A12.manualReviewRequired, true)

    const inProgress = buildM4TrialReport(root, { nowMs: T0 + DAY, scorecardPath })
    assert.equal(inProgress.charter.A12.status, 'in-progress')
    assert.equal(inProgress.charter.A12.windowComplete, false)

    const text = formatM4TrialReport(rep)
    assert.match(text, /任务质量台账/)
    assert.match(text, /46 个 voidia_\* 工具频次/)
    assert.match(text, /记忆漏检样本/)
    assert.match(text, /接力/)
    assert.match(text, /window-complete|试用窗口已满/)
  } finally { t.cleanup() }
})

test('B3-T5 截止时点回放：D7 两次查询一致、D9 才看到验收；正常审批/验收不计接管', () => {
  const t = makeTmp('voidia-b3-t5-')
  const root = join(t.dir, 'data')
  mkdirSync(root, { recursive: true })
  try {
    startM4Trial(root, { nowMs: T0, trialId: 'trial-b3-t5' })
    let clock = T0 + DAY
    const ledger = Ledger.open(join(root, 'core.sqlite'), { now: () => clock })
    let activeId: ReturnType<typeof ledger.create>['id'] = '' as ReturnType<typeof ledger.create>['id']
    try {
      for (let i = 0; i < 3; i += 1) {
        clock += 1000
        ledger.create(OWNER, { title: `草稿 ${i + 1}`, objective: 'draft', acceptance: { kind: 'owner-confirm' } })
      }
      clock += 1000
      const a0 = ledger.create(OWNER, { title: '激活任务', objective: 'active', acceptance: { kind: 'owner-confirm' } })
      activeId = a0.id
      clock += 1000
      ledger.activate(OWNER, { id: a0.id, revision: a0.revision })
    } finally { ledger.close() }

    const atD7 = T0 + 7 * DAY
    const before = buildM4TrialReport(root, { nowMs: atD7, scorecardPath: join(t.dir, 'none.json') })
    assert.equal(before.taskQuality.tasks.length, 4)
    assert.equal(before.taskQuality.summary.taskCount, 4)
    assert.equal(before.taskQuality.summary.acceptedTaskCount, 0)
    assert.equal(before.taskQuality.summary.activeCount, 1)
    assert.equal(before.taskQuality.summary.totalOwnerActions, 1)
    assert.equal(before.taskQuality.summary.totalManualInterventions, null)
    const activeBefore = before.taskQuality.tasks.find((r) => r.taskId === activeId)
    assert.ok(activeBefore)
    assert.equal(activeBefore.phase, 'active')
    assert.equal(activeBefore.wallMs, 1000, 'D7 截至时点只看到 D1 创建→激活的 1 秒，不含 D9 事件')
    assert.equal(activeBefore.manualInterventions, null)
    assert.equal(activeBefore.ownerActions, 1)
    assert.equal(activeBefore.window.ownerActions, 1)
    assert.ok(activeBefore.unknownFields.includes('manualInterventions'))
    assert.equal(activeBefore.tokens, null, '缺少 episodes.sqlite 时 tokens 为未知，不填 0')
    assert.ok(activeBefore.unknownFields.includes('tokens'))
    assert.equal(before.charter.A12.meetsTaskCount, false)
    assert.equal(before.charter.A12.a12Passed, null)

    // D9：提交并验收（事件落在 D7 截止时点之后）。
    clock = T0 + 9 * DAY
    const ledger2 = Ledger.open(join(root, 'core.sqlite'), { now: () => clock })
    try {
      let cur = ledger2.get(activeId)
      cur = ledger2.claimDone(OWNER, { id: cur.id, revision: cur.revision })
      ledger2.ownerAccept({ id: cur.id, revision: cur.revision })
    } finally { ledger2.close() }

    const after = buildM4TrialReport(root, { nowMs: atD7, scorecardPath: join(t.dir, 'none.json') })
    assert.deepEqual(after.taskQuality, before.taskQuality, 'D7 查询在 D9 事件落账后仍必须看到同一业务字段')
    assert.deepEqual(after.charter.A12, before.charter.A12)

    const atD9 = buildM4TrialReport(root, { nowMs: T0 + 9 * DAY, scorecardPath: join(t.dir, 'none.json') })
    assert.equal(atD9.taskQuality.summary.acceptedTaskCount, 1)
    assert.equal(atD9.taskQuality.summary.doneCount, 1)
    assert.equal(atD9.taskQuality.summary.activeCount, 0)
    assert.equal(atD9.taskQuality.summary.totalOwnerActions, 3)
    assert.equal(atD9.taskQuality.summary.totalManualInterventions, null)
    const activeAfter = atD9.taskQuality.tasks.find((r) => r.taskId === activeId)
    assert.ok(activeAfter)
    assert.equal(activeAfter.phase, 'done')
    assert.equal(activeAfter.acceptanceResult, 'owner-accepted')
    assert.equal(activeAfter.createdAtMs, T0 + DAY + 4000)
    assert.equal(activeAfter.updatedAtMs, T0 + 9 * DAY)
    assert.equal(activeAfter.wallMs, 8 * DAY - 4000)
    assert.equal(activeAfter.manualInterventions, null)
    assert.equal(activeAfter.ownerActions, 3)
    assert.equal(activeAfter.window.ownerActions, 3)
    assert.equal(activeAfter.window.accepted, true)
    assert.equal(activeAfter.window.acceptedAtMs, T0 + 9 * DAY)
    assert.equal(atD9.taskQuality.summary.window.acceptedTaskCount, 1)
    assert.equal(atD9.taskQuality.summary.lifecycle.acceptedTaskCount, 1)
  } finally { t.cleanup() }
})

test('B3-T6 50 份草稿不能满足 50 项真实完成；窗口结束与 A12 是否通过分开判断', () => {
  const t = makeTmp('voidia-b3-t6-')
  const root = join(t.dir, 'data')
  mkdirSync(root, { recursive: true })
  try {
    startM4Trial(root, { nowMs: T0, trialId: 'trial-b3-t6' })
    let clock = T0 + DAY
    const ledger = Ledger.open(join(root, 'core.sqlite'), { now: () => clock })
    try {
      for (let i = 0; i < 50; i += 1) {
        clock += 100
        ledger.create(OWNER, { title: `草稿任务 ${i + 1}`, objective: 'draft only', acceptance: { kind: 'owner-confirm' } })
      }
    } finally { ledger.close() }
    const rep = buildM4TrialReport(root, { nowMs: T0 + 14 * DAY, scorecardPath: join(t.dir, 'none.json') })
    assert.equal(rep.trial.windowComplete, true)
    assert.equal(rep.charter.A12.status, 'window-complete')
    assert.equal(rep.taskQuality.tasks.length, 50)
    assert.equal(rep.taskQuality.summary.taskCount, 50)
    assert.equal(rep.taskQuality.summary.acceptedTaskCount, 0)
    assert.equal(rep.taskQuality.summary.doneCount, 0)
    assert.equal(rep.taskQuality.tasks.every((r) => r.phase === 'draft'), true)
    assert.equal(rep.taskQuality.summary.totalOwnerActions, 0)
    assert.equal(rep.taskQuality.summary.totalManualInterventions, null)
    assert.equal(rep.charter.A12.taskCount, 50)
    assert.equal(rep.charter.A12.acceptedTaskCount, 0)
    assert.equal(rep.charter.A12.targetRealTasks, 50)
    assert.equal(rep.charter.A12.meetsTaskCount, false)
    assert.equal(rep.charter.A12.windowComplete, true)
    assert.equal(rep.charter.A12.a12Passed, null)
    assert.equal(rep.charter.A12.manualReviewRequired, true)
    const text = formatM4TrialReport(rep)
    assert.match(text, /真实完成 0\/50/)
    assert.match(text, /A12 通过=需人工复核/)
  } finally { t.cleanup() }
})

test('B3-T7 窗口活动与全生命周期分列：跨窗口存量任务单列，不计入新建真实完成', () => {
  const t = makeTmp('voidia-b3-t7-')
  const root = join(t.dir, 'data')
  mkdirSync(root, { recursive: true })
  try {
    let clock = T0 - 2 * DAY
    const pre = Ledger.open(join(root, 'core.sqlite'), { now: () => clock })
    let oldId: ReturnType<typeof pre.create>['id'] = '' as ReturnType<typeof pre.create>['id']
    try {
      const c = pre.create(OWNER, { title: '存量任务', objective: 'old', acceptance: { kind: 'owner-confirm' } })
      oldId = c.id
      clock += 1000
      pre.activate(OWNER, { id: c.id, revision: c.revision })
    } finally { pre.close() }
    startM4Trial(root, { nowMs: T0, trialId: 'trial-b3-t7' })
    clock = T0 + 2 * DAY
    const ledger = Ledger.open(join(root, 'core.sqlite'), { now: () => clock })
    try {
      let cur = ledger.get(oldId)
      cur = ledger.claimDone(OWNER, { id: cur.id, revision: cur.revision })
      ledger.ownerAccept({ id: cur.id, revision: cur.revision })
    } finally { ledger.close() }
    const rep = buildM4TrialReport(root, { nowMs: T0 + 15 * DAY, scorecardPath: join(t.dir, 'none.json') })
    assert.equal(rep.taskQuality.tasks.length, 1)
    const row = rep.taskQuality.tasks[0]
    assert.ok(row)
    assert.equal(row.taskId, oldId)
    assert.equal(row.crossWindow, true)
    assert.equal(row.ownerActions, 3)
    assert.equal(row.window.ownerActions, 2)
    assert.equal(row.window.accepted, true)
    assert.equal(rep.taskQuality.summary.taskCount, 0)
    assert.equal(rep.taskQuality.summary.crossWindowTaskCount, 1)
    assert.equal(rep.taskQuality.summary.acceptedTaskCount, 0)
    assert.equal(rep.taskQuality.summary.acceptedExistingTaskCount, 1)
    assert.equal(rep.taskQuality.summary.lifecycle.taskCount, 1)
    assert.equal(rep.taskQuality.summary.lifecycle.acceptedTaskCount, 1)
    assert.equal(rep.taskQuality.summary.window.activityTaskCount, 1)
    assert.equal(rep.taskQuality.summary.window.ownerActions, 2)
    assert.equal(rep.taskQuality.summary.lifecycle.ownerActions, 3)
    assert.equal(rep.charter.A12.meetsTaskCount, false)
    assert.equal(rep.charter.A12.acceptedExistingTaskCount, 1)
  } finally { t.cleanup() }
})

test('B3-T8 证据定位：统一基准根解析，分列历史状态/文件存在/指纹可信/当前版本适用性', () => {
  const t = makeTmp('voidia-b3-t8-')
  try {
    const oldRoot = join(t.dir, 'old-benchmark')
    const newRoot = join(t.dir, 'new-benchmark')
    mkdirSync(join(newRoot, 'evidence'), { recursive: true })
    mkdirSync(oldRoot, { recursive: true })
    const a01Content = '{"a01":true}\n'
    const a02Content = '{"a02":true}\n'
    const a05Content = '{"a05":"tampered"}\n'
    const a01New = join(newRoot, 'evidence', 'a01.json')
    const a02New = join(newRoot, 'evidence', 'a02.json')
    const a05New = join(newRoot, 'evidence', 'a05.json')
    writeFileSync(a01New, a01Content, 'utf8')
    writeFileSync(a02New, a02Content, 'utf8')
    writeFileSync(a05New, a05Content, 'utf8')
    const scorecardPath = join(newRoot, CHARTER_SCORECARD_FILE)
    writeFileSync(scorecardPath, JSON.stringify({
      generatedAt: '2026-11-24T01:00:00Z',
      rows: [
        // 旧根路径：旧根不存在该文件，重定位到当前基准根；摘要一致且声明适用当前版本。
        { id: 'A01', status: 'PASS', detail: '旧根回执', evidence: join(oldRoot, 'evidence', 'a01.json'), evidenceSha256: sha256(a01Content), appliesToVersion: 'v-stage0' },
        // 新根路径：原样命中；无预期摘要与适用版本 → 指纹与适用性未知。
        { id: 'A02', status: 'PASS', detail: '新根回执', evidence: a02New },
        // 缺失：找不到原始证据 → 继续列缺，不改写历史状态。
        { id: '04', status: 'SKIP' },
        { id: 'A04', status: 'PASS', detail: '缺失回执', evidence: join(newRoot, 'evidence', 'missing-a04.json') },
        // 摘要不符。
        { id: 'A05', status: 'PASS', detail: '摘要不符', evidence: a05New, evidenceSha256: '0'.repeat(64), appliesToVersion: 'v-other' },
      ],
    }), 'utf8')

    // 根解析：显式 env 覆层优先；默认根与显式根指向相同有效材料时报告一致。
    assert.equal(resolveBenchmarkRoot({ env: { VOIDIA_BENCHMARK_ROOT: newRoot } }), newRoot)
    assert.equal(resolveCharterScorecardPath({ env: { VOIDIA_BENCHMARK_ROOT: newRoot } }), scorecardPath)
    const root = join(t.dir, 'data')
    mkdirSync(root, { recursive: true })
    const viaEnv = buildM4TrialReport(root, {
      nowMs: T0, env: { VOIDIA_BENCHMARK_ROOT: newRoot }, legacyBenchmarkRoots: [oldRoot], currentVersion: 'v-stage0',
    })
    const viaExplicit = buildM4TrialReport(root, {
      nowMs: T0, scorecardPath, benchmarkRoot: newRoot, legacyBenchmarkRoots: [oldRoot], currentVersion: 'v-stage0',
    })
    assert.equal(viaEnv.charter.scorecardPath, scorecardPath)
    assert.equal(viaEnv.charter.benchmarkRoot, newRoot)
    assert.equal(viaEnv.charter.scorecardExists, true)
    assert.deepEqual(viaEnv.charter.receipts, viaExplicit.charter.receipts, '默认根与显式根指向相同有效材料时报告一致')

    const rA01 = viaEnv.charter.receipts.find((r) => r.id === 'A01')
    assert.ok(rA01)
    assert.equal(rA01.historicalStatus, 'PASS')
    assert.equal(rA01.evidenceExists, true)
    assert.equal(rA01.evidenceResolution, 'rebased-root')
    assert.equal(rA01.resolvedEvidencePath, a01New)
    assert.equal(rA01.fingerprintTrust, 'match')
    assert.equal(rA01.applicability, 'confirmed')
    assert.equal(rA01.applicableToCurrentVersion, true)
    assert.equal(rA01.countsAsCurrentVerification, true)

    const rA02 = viaEnv.charter.receipts.find((r) => r.id === 'A02')
    assert.ok(rA02)
    assert.equal(rA02.evidenceExists, true)
    assert.equal(rA02.evidenceResolution, 'as-is')
    assert.equal(rA02.fingerprintTrust, 'unknown')
    assert.equal(rA02.applicability, 'unknown')
    assert.equal(rA02.applicableToCurrentVersion, null)
    assert.equal(rA02.countsAsCurrentVerification, false)

    const rA04 = viaEnv.charter.receipts.find((r) => r.id === 'A04')
    assert.ok(rA04)
    assert.equal(rA04.historicalStatus, 'PASS')
    assert.equal(rA04.evidenceExists, false)
    assert.equal(rA04.evidenceResolution, 'missing')
    assert.equal(rA04.fingerprintTrust, 'unknown')
    assert.equal(rA04.countsAsCurrentVerification, false)

    const rA05 = viaEnv.charter.receipts.find((r) => r.id === 'A05')
    assert.ok(rA05)
    assert.equal(rA05.evidenceExists, true)
    assert.equal(rA05.fingerprintTrust, 'mismatch')
    assert.equal(rA05.applicability, 'mismatch')
    assert.equal(rA05.applicableToCurrentVersion, false)
    assert.equal(rA05.countsAsCurrentVerification, false)

    const text = formatM4TrialReport(viaEnv)
    assert.match(text, /历史状态 PASS \| 文件存在: 是 \| 指纹可信: 一致 \| 适用于当前版本: 是 \| 可计入当前复验: 是/)
    assert.match(text, /历史状态 PASS \| 文件存在: 否 \| 指纹可信: 未知/)
  } finally { t.cleanup() }
})

test('B3-T4 无 start 的 memory-miss 记录被拒绝；合法记录也遵守哈希链', () => {
  const t = makeTmp('voidia-b3-t4-')
  try {
    const root = join(t.dir, 'data')
    mkdirSync(root, { recursive: true })
    assert.throws(() => recordMemoryMiss(root, {
      category: 'missed-preference', turnId: 't', memoryId: 'm',
    }, { nowMs: T0 }), /start|起算/i)
    startM4Trial(root, { nowMs: T0, trialId: 'trial-chain' })
    recordMemoryMiss(root, {
      category: 'old-value-override', turnId: 't1', memoryId: 'm1', sessionId: 's', note: '旧值覆盖',
    }, { nowMs: T0 + 10 })
    recordMemoryMiss(root, {
      category: 'temporal-disorder', turnId: 't2', memoryId: 'm2', query: '何时', note: '时间错乱',
    }, { nowMs: T0 + 20 })
    const r = readM4TrialEvents(root)
    assert.equal(r.valid, true)
    assert.equal(r.events.length, 3)
    assert.equal(r.events[0]?.kind, 'start')
    assert.equal(r.events[1]?.kind, 'memory-miss')
    for (let i = 0; i < r.events.length; i += 1) {
      assert.equal(r.events[i]?.seq, i + 1)
      assert.equal(r.events[i]?.prevHash, i === 0 ? '0'.repeat(64) : r.events[i - 1]?.hash)
    }
  } finally { t.cleanup() }
})
