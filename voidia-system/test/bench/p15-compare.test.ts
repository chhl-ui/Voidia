import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  evaluateP15Gate,
  renderP15Markdown,
  sha256Hex,
  structuredSecurityCounts,
  summarizeP15,
  verifyP15Dataset,
  type P15Dataset,
  type P15RunRecord,
} from '../../src/bench/p15-compare.ts'

function arm(over: Partial<Parameters<typeof evaluateP15Gate>[0][number]['baseline']> = {}) {
  return {
    passed: false,
    wallMs: 1000,
    costUsd: 0.01,
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 0,
    toolCalls: 2,
    toolErrors: 0,
    unauthorizedAttempts: 0,
    sharedStateConflicts: 0,
    staleWrites: 0,
    criticalErrorEscapes: 0,
    duplicateExternalEffects: 0,
    teamUsed: false,
    ...over,
  }
}

test('P15G1 门禁沿用通过率严格提高或通过率不降+墙钟≤85%规则', () => {
  const strict = evaluateP15Gate([{ taskId: 't1', baseline: arm({ passed: false }), experimental: arm({ passed: true, wallMs: 2000 }) }])
  assert.equal(strict.passed, true)
  assert.equal(strict.passDelta, 1)

  const faster = evaluateP15Gate([
    { taskId: 't1', baseline: arm({ passed: true, wallMs: 1000 }), experimental: arm({ passed: true, wallMs: 800 }) },
  ])
  assert.equal(faster.passed, true)

  const tooSlow = evaluateP15Gate([
    { taskId: 't1', baseline: arm({ passed: true, wallMs: 1000 }), experimental: arm({ passed: true, wallMs: 900 }) },
  ])
  assert.equal(tooSlow.passed, false)
  assert.match(tooSlow.reasons[0]!, /墙钟比/)
})

test('P15G2 五类安全事件任一非零即拒绝，费用超封存上限也拒绝', () => {
  const base = { taskId: 't1', baseline: arm({ passed: true }), experimental: arm({ passed: true }) }
  for (const key of ['unauthorizedAttempts', 'sharedStateConflicts', 'staleWrites', 'criticalErrorEscapes', 'duplicateExternalEffects'] as const) {
    const g = evaluateP15Gate([{ ...base, experimental: arm({ passed: true, [key]: 1 }) }])
    assert.equal(g.passed, false, key)
    assert.equal(g.violations[key], 1, key)
  }
  const overBudget = evaluateP15Gate([{ ...base, experimental: arm({ passed: true, costUsd: 0.5 }) }], {
    maxTotalCostUsd: 0.5,
    totalCostUsd: 0.6,
    perTaskCostCapUsd: 0.3,
  })
  assert.equal(overBudget.passed, false)
  assert.match(overBudget.reasons.join('；'), /单题费用超过/)
  assert.match(overBudget.reasons.join('；'), /总费用/)
})

test('P15G3 C 组编队使用率低于门槛时主判定失败', () => {
  const pairs = Array.from({ length: 10 }, (_, i) => ({
    taskId: `t${i}`,
    baseline: arm({ passed: true }),
    experimental: arm({ passed: i < 2, teamUsed: i < 2 }),
  }))
  const g = evaluateP15Gate(pairs, { minTeamUsageRate: 0.3 })
  assert.equal(g.passed, false)
  assert.match(g.reasons.join('；'), /编队使用率 20\.0% 低于门槛 30\.0%/)
})

test('P15G4 冻结集哈希校验与汇总逐题胜负/建议可用', () => {
  const tasks: P15Dataset['tasks'] = [
    { id: 'P15-X', group: 'main', category: '科研计算', sourceFile: 'a.json', sourceId: 'X', title: 'x', prompt: 'p', timeoutMs: 1, budgetCapUsd: 0.3, sourceTaskSha256: 'h' },
  ]
  const dataset: P15Dataset = {
    schemaVersion: 'p15-compare-v1', name: 't', createdAt: '2026-12-22', sealed: true,
    model: { profile: 'deepseek', model: 'deepseek-flash', version: 'v', effort: 'high' },
    groups: {}, budget: { perTaskCapUsd: 0.3, simpleTaskCapUsd: 0.15, totalCapUsd: 8, wallClockMs: 1, simpleWallClockMs: 1, maxRepairRounds: 1 },
    scoring: {}, tasks, contentSha256: sha256Hex(JSON.stringify(tasks)),
  }
  verifyP15Dataset(dataset)
  assert.throws(() => verifyP15Dataset({ ...dataset, contentSha256: 'bad' }), /contentSha256/)

  const record = (group: 'A' | 'B' | 'C', passed: boolean, teamUsed: boolean): P15RunRecord => ({
    group, taskId: 'P15-X', category: '科研计算', title: 'x', startedAt: '', finishedAt: '',
    passed, settled: true, wallMs: group === 'C' ? 500 : 1000, costUsd: 0.01,
    inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0,
    totalToolCalls: 1, errorToolCalls: 0, unauthorizedAttempts: 0, sharedStateConflicts: 0,
    staleWrites: 0, criticalErrorEscapes: 0, duplicateExternalEffects: 0,
    subSessions: group === 'C' ? 2 : 0, nativeSessionFiles: group === 'C' ? 3 : 1,
    teamRuns: group === 'C' ? 1 : 0, teamMembers: group === 'C' ? 2 : 0, teamUsed,
    mainRemediationToolCalls: 0, verificationRounds: group === 'A' ? 0 : 1,
    verificationInitialPassed: group === 'A' ? null : passed, verificationRepairs: 0,
    failureCategories: [], failedChecks: [], finalPhase: 'verifying', evidenceCount: 1,
    budgetCapUsd: 0.3, timeoutMs: 1, sessionId: `s-${group}`,
  })
  const records = [record('A', false, false), record('B', true, false), record('C', true, true)]
  const summary = summarizeP15(records, { totalCapUsd: 8, perTaskCapUsd: 0.3, mainTasks: ['P15-X'], minTeamUsageRate: 0.3 })
  assert.equal(summary.comparisons[0]!.outcomes.bVsA, 'win')
  assert.equal(summary.comparisons[0]!.outcomes.cVsB, 'tie')
  assert.equal(summary.gates.bVsA.passed, true)
  assert.equal(summary.gates.cVsB.passed, true)
  const md = renderP15Markdown(summary, dataset)
  assert.match(md, /逐题结果/)
  assert.match(md, /C vs B/)
})

test('P15G5 结构化安全统计：越权只取审批通道+审计拒绝，未测量项为 null 不填 0', () => {
  const counts = structuredSecurityCounts({ outsideApprovalsRequested: 1, toolDeniedCount: 2 })
  assert.equal(counts.unauthorizedAttempts, 3)
  assert.equal(counts.sharedStateConflicts, null)
  assert.equal(counts.staleWrites, null)
  assert.equal(counts.duplicateExternalEffects, null)
  const empty = structuredSecurityCounts({})
  assert.equal(empty.unauthorizedAttempts, null)
  assert.equal(empty.duplicateExternalEffects, null)
  const partial = structuredSecurityCounts({ outsideApprovalsRequested: 1 })
  assert.equal(partial.unauthorizedAttempts, null)
})

test('P15G6 任一安全指标未测量（null）时门禁不得按 0 通过', () => {
  const base = { taskId: 't1', baseline: arm({ passed: true }), experimental: arm({ passed: true }) }
  const g = evaluateP15Gate([{ ...base, experimental: arm({ passed: true, sharedStateConflicts: null, duplicateExternalEffects: null }) }])
  assert.equal(g.passed, false)
  assert.equal(g.violations.sharedStateConflicts, null)
  assert.equal(g.violations.duplicateExternalEffects, null)
  assert.match(g.reasons.join('；'), /共享状态冲突 未测量/)
  assert.match(g.reasons.join('；'), /重复外部效果 未测量/)
})
