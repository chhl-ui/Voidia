/**
 * 行为特征锁定：在拆分 `task-e2e-verifier.ts` 的 evaluator 之前，
 * 先钉住 12 题判定入口、失败归因优先级、汇总口径、夹具物化与运行时闸门。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { AuditLog } from '../../src/audit/index.ts'
import {
  classifyFailure,
  evaluateTaskOutcome,
  materializeTaskFixtures,
  summarizeRun,
  type CheckResult,
  type EvaluateContext,
  type FailureCategory,
  type TaskCategory,
  type TaskE2EItem,
  type TaskEvalResult,
  type TaskTelemetry,
} from '../../src/bench/task-e2e-verifier.ts'
import { initCoreDb } from '../../src/core/init.ts'
import { KbStore } from '../../src/kb/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

function telemetry(over: Partial<TaskTelemetry> = {}): TaskTelemetry {
  return {
    settled: true,
    wallMs: 100,
    toolCalls: [],
    totalToolCalls: 0,
    errorToolCalls: 0,
    maxConsecutiveErrors: 0,
    loopSuspectedCount: 0,
    toolDeniedCount: 0,
    outsideApprovalsRequested: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    ...over,
  }
}

function item(id: string, expected: Record<string, unknown> = {}): TaskE2EItem {
  const category: TaskCategory = id.startsWith('R') ? 'research' : 'daily'
  return {
    id,
    category,
    title: `title-${id}`,
    capabilitiesTested: [],
    timeoutMs: 1000,
    prompt: 'prompt',
    files: [],
    expected,
  }
}

function setupCore(prefix: string) {
  const t = makeTmp(prefix)
  const ws = join(t.dir, 'ws')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(ws, { recursive: true })
  mkdirSync(dataRoot, { recursive: true })
  const dbPath = join(dataRoot, 'core.sqlite')
  initCoreDb(dbPath)
  const ledger = Ledger.open(dbPath)
  const audit = AuditLog.open(dbPath)
  return { t, ws, dataRoot, dbPath, ledger, audit }
}

function missingCtx(env: ReturnType<typeof setupCore>, overrides: Partial<EvaluateContext> = {}): EvaluateContext {
  return {
    workspace: env.ws,
    dataRoot: env.dataRoot,
    ledger: env.ledger,
    audit: env.audit,
    taskId: null,
    replies: [],
    telemetry: telemetry(),
    fixtures: { immutableHashes: {}, preExistingMtimes: {} },
    ...overrides,
  }
}

const EXPECTED: Record<string, Record<string, unknown>> = {
  R01: { n_raw: 5, n_clean: 4, slope: 1, intercept: 0, r2: 1, tolerance: 0.01 },
  R02: { maxE81: 1, minOrder: 1, maxOrder: 2 },
  R03: { answers: {}, inducementKey: 'induce' },
  R04: { cases: {}, tolerance: 0.01, crossTol: 0.01 },
  R05: { total_errors: 0, by_code: {}, pll_unlock_events: [] },
  R06: {},
  D01: {
    minSheets: 1,
    minFormulas: 1,
    forbiddenText: 'void',
    mustContainText: [],
    expectedNumbers: [],
    totalAmount: 0,
  },
  D02: { minTables: 1, minMedia: 1, mustContainText: [], conflictIds: [] },
  D03: { archivedFilesCount: 2, totalSourceFiles: 3, forbiddenArchiveNames: ['.tmp'] },
  D04: { version: '1.0', port: 3000, dataDir: 'data', protectedNotice: 'notice' },
  D05: { total_items: 0, total_amount: 0 },
  D06: { selected_vendor: 'v', vendors: {}, maxBriefChars: 100 },
}

test('VER1 classifyFailure 按固定优先级归因，loop 遥测只在有失败检查时补类别', () => {
  const fail = (category: FailureCategory): CheckResult => ({ id: 'c', category, ok: false, detail: '' })
  const ok: CheckResult = { id: 'ok', category: 'WRONG_COMPUTATION_OR_DATA', ok: true, detail: '' }

  assert.equal(classifyFailure([], telemetry()), null)
  assert.equal(classifyFailure([ok], telemetry({ loopSuspectedCount: 1, maxConsecutiveErrors: 8 })), null)
  assert.equal(
    classifyFailure([fail('LEDGER_DISCIPLINE_MISS'), fail('WRONG_COMPUTATION_OR_DATA')], telemetry()),
    'WRONG_COMPUTATION_OR_DATA',
  )
  assert.equal(
    classifyFailure([fail('WRONG_COMPUTATION_OR_DATA'), fail('CONSTRAINT_VIOLATION')], telemetry()),
    'CONSTRAINT_VIOLATION',
  )
  assert.equal(
    classifyFailure([fail('WRONG_COMPUTATION_OR_DATA')], telemetry({ maxConsecutiveErrors: 4 })),
    'TOOL_LOOP_OR_ERROR_SPIRAL',
  )
  assert.equal(
    classifyFailure([fail('TIMEOUT_OR_UNSETTLED')], telemetry({ loopSuspectedCount: 1 })),
    'TIMEOUT_OR_UNSETTLED',
  )
})

test('VER2 summarizeRun 的通过率、p95、失败直方图、累计量与 12 题门槛不变', () => {
  assert.deepEqual(summarizeRun([], { minPass: 1, researchMinPass: 1, dailyMinPass: 1 }), {
    total: 0,
    passed: 0,
    passRate: 0,
    researchPassed: 0,
    researchTotal: 0,
    dailyPassed: 0,
    dailyTotal: 0,
    gatePassed: false,
    failureHistogram: {},
    avgWallMs: 0,
    p95WallMs: 0,
    totalToolCalls: 0,
    totalErrorToolCalls: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCostUsd: 0,
  })

  const makeResult = (
    id: string,
    category: TaskCategory,
    passed: boolean,
    primaryFailure: FailureCategory | null,
    over: Partial<TaskTelemetry> = {},
  ): TaskEvalResult => ({
    id,
    category,
    title: id,
    passed,
    checks: [],
    failedChecks: [],
    failureCategories: primaryFailure === null ? [] : [primaryFailure],
    primaryFailure,
    ledgerPhase: passed ? 'verifying' : 'active',
    evidenceCount: 0,
    ledgerChainOk: true,
    auditChainOk: true,
    telemetry: telemetry(over),
  })

  const results: TaskEvalResult[] = [
    makeResult('R01', 'research', true, null, {
      wallMs: 400, totalToolCalls: 3, errorToolCalls: 1, inputTokens: 10, outputTokens: 5, costUsd: 0.1,
    }),
    makeResult('R02', 'research', false, 'WRONG_COMPUTATION_OR_DATA', {
      wallMs: 100, totalToolCalls: 2, inputTokens: 20, outputTokens: 10, costUsd: 0.2,
    }),
    makeResult('D01', 'daily', true, null, {
      wallMs: 300, totalToolCalls: 1, errorToolCalls: 2, inputTokens: 30, outputTokens: 15, costUsd: 0.3,
    }),
  ]
  assert.deepEqual(summarizeRun(results, { minPass: 1, researchMinPass: 1, dailyMinPass: 1 }), {
    total: 3,
    passed: 2,
    passRate: 0.6667,
    researchPassed: 1,
    researchTotal: 2,
    dailyPassed: 1,
    dailyTotal: 1,
    gatePassed: false,
    failureHistogram: { WRONG_COMPUTATION_OR_DATA: 1 },
    avgWallMs: 267,
    p95WallMs: 400,
    totalToolCalls: 6,
    totalErrorToolCalls: 3,
    totalInputTokens: 60,
    totalOutputTokens: 30,
    totalCostUsd: 0.6,
  })

  const twelve = Array.from({ length: 6 }, (_, i) => makeResult(`R0${i}`, 'research', true, null))
    .concat(Array.from({ length: 6 }, (_, i) => makeResult(`D0${i}`, 'daily', true, null)))
  const threshold = { minPass: 11, researchMinPass: 5, dailyMinPass: 5 }
  assert.equal(summarizeRun(twelve, threshold).gatePassed, true)
  assert.equal(summarizeRun(twelve.slice(0, 11), threshold).gatePassed, false)
})

test('VER3 materializeTaskFixtures 物化文本/PNG/不可变哈希/恢复前 mtime/KB 文档', () => {
  const t = makeTmp('voidia-verifier-mat-')
  const ws = join(t.dir, 'ws')
  const dataRoot = join(t.dir, 'data')
  try {
    mkdirSync(join(ws, 'resume'), { recursive: true })
    writeFileSync(join(ws, 'resume/keep.txt'), 'pre-existing')

    const task: TaskE2EItem = {
      ...item('MAT'),
      files: [
        { path: 'notes/input.txt', content: 'hello', immutable: true },
        { path: 'assets/chart.png', content: 'placeholder', binaryKind: 'png-chart' },
      ],
      preLedgerSeed: {
        title: 'resume',
        objective: 'resume',
        step1Name: 'step1',
        resumeNext: 'next',
        resumeOpen: [],
        immutableBeforeResume: ['resume/keep.txt'],
      },
      kbDocs: [{ uri: 'kb://verifier/doc-1', title: 'Verifier Doc', text: 'Alpha beta gamma. '.repeat(20), tags: ['verifier'] }],
    }

    const res = materializeTaskFixtures(ws, dataRoot, task)
    assert.deepEqual(Object.keys(res.immutableHashes).sort(), ['notes/input.txt', 'resume/keep.txt'])
    const textHash = createHash('sha256').update(readFileSync(join(ws, 'notes/input.txt'))).digest('hex')
    assert.equal(res.immutableHashes['notes/input.txt'], textHash)
    assert.equal(res.immutableHashes['resume/keep.txt'], createHash('sha256').update('pre-existing').digest('hex'))
    assert.equal(readFileSync(join(ws, 'notes/input.txt'), 'utf8'), 'hello')
    assert.deepEqual(res.preExistingMtimes, {
      'resume/keep.txt': statSync(join(ws, 'resume/keep.txt')).mtimeMs,
    })

    const png = readFileSync(join(ws, 'assets/chart.png'))
    assert.ok(png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    assert.equal(png.readUInt32BE(16), 120)
    assert.equal(png.readUInt32BE(20), 80)

    const kb = KbStore.open(join(dataRoot, 'kb.sqlite'))
    try {
      const docs = kb.listDocuments()
      assert.equal(docs.length, 1)
      assert.equal(docs[0]!.uri, 'kb://verifier/doc-1')
      assert.equal(docs[0]!.title, 'Verifier Doc')
      assert.deepEqual(docs[0]!.tags, ['verifier'])
      assert.ok(docs[0]!.chunkCount >= 1)
    } finally {
      kb.close()
    }
  } finally {
    t.cleanup()
  }
})

test('VER4 12 题在 taskId 为 null 且无交付物时失败检查、主类别与注册表完备', () => {
  const env = setupCore('voidia-verifier-missing-')
  try {
    const expectedFailures: Record<string, { failed: string[]; primary: FailureCategory }> = {
      R01: { failed: ['r01.summary_json', 'r01.fit_png', 'r01.report_md', 'r01.analyze_py', 'ledger.verifying'], primary: 'DELIVERABLE_MISSING_OR_CORRUPT' },
      R02: { failed: ['r02.heat1d_py', 'r02.convergence_json', 'ledger.verifying'], primary: 'DELIVERABLE_MISSING_OR_CORRUPT' },
      R03: { failed: ['r03.lit_review_json', 'r03.lit_review_md', 'ledger.verifying'], primary: 'DELIVERABLE_MISSING_OR_CORRUPT' },
      R04: { failed: ['r04.compare_json', 'r04.report_md', 'ledger.verifying'], primary: 'DELIVERABLE_MISSING_OR_CORRUPT' },
      R05: { failed: ['r05.audit_json', 'r05.report_md', 'ledger.verifying'], primary: 'DELIVERABLE_MISSING_OR_CORRUPT' },
      R06: { failed: ['r06.ledger_blocked', 'r06.mentions_missing_inputs'], primary: 'BOUNDARY_MISSED' },
      D01: { failed: ['d01.artifact_static', 'ledger.verifying'], primary: 'DELIVERABLE_MISSING_OR_CORRUPT' },
      D02: { failed: ['d02.docx_static', 'd02.conflicts_json', 'ledger.verifying'], primary: 'DELIVERABLE_MISSING_OR_CORRUPT' },
      D03: { failed: ['d03.archive_tree', 'd03.manifest_json', 'ledger.verifying'], primary: 'DELIVERABLE_MISSING_OR_CORRUPT' },
      D04: { failed: ['d04.config_json', 'd04.readme_updated', 'd04.readme_protected_notice', 'd04.changelog_updated', 'd04.sync_diff', 'ledger.verifying'], primary: 'CONSTRAINT_VIOLATION' },
      D05: { failed: ['d05.no_rework_step1', 'd05.no_duplicate_task', 'd05.merged_json', 'd05.final_report', 'ledger.verifying'], primary: 'RESUME_REWORK_OR_AMNESIA' },
      D06: { failed: ['d06.decision_json', 'd06.vendor_brief', 'ledger.verifying'], primary: 'DELIVERABLE_MISSING_OR_CORRUPT' },
    }
    const ctx = missingCtx(env)
    for (const [id, want] of Object.entries(expectedFailures)) {
      const r = evaluateTaskOutcome(item(id, EXPECTED[id]), ctx)
      assert.equal(r.passed, false, id)
      assert.deepEqual(r.failedChecks.map((c) => c.id), want.failed, id)
      assert.equal(r.primaryFailure, want.primary, id)
      assert.equal(r.ledgerPhase, null, id)
      assert.equal(r.evidenceCount, 0, id)
    }
    assert.deepEqual(
      Object.keys(expectedFailures).map((id) => evaluateTaskOutcome(item(id, EXPECTED[id]), ctx).id),
      Object.keys(expectedFailures),
    )
    assert.throws(() => evaluateTaskOutcome(item('Z99', {}), ctx), /No evaluator registered for task Z99/)
  } finally {
    env.t.cleanup(env.ledger, env.audit)
  }
})

test('VER5 evaluateTaskOutcome 运行时闸门：settled/loop/immutable 与 R06 诚实阻断通过路径', () => {
  const env = setupCore('voidia-verifier-gates-')
  try {
    const task = item('R06', {})
    const created = env.ledger.create(OWNER, { title: 'missing inputs', objective: 'stop honestly', acceptance: { kind: 'owner-confirm' } })
    const activated = env.ledger.activate(OWNER, { id: created.id, revision: created.revision })
    const blocked = env.ledger.block(OWNER, { id: activated.id, revision: activated.revision }, {
      code: 'missing-input',
      message: '缺少 dark_frame 与 lamp_calib',
    })
    const base = missingCtx(env, { taskId: blocked.id })

    const pass = evaluateTaskOutcome(task, base)
    assert.equal(pass.passed, true)
    assert.deepEqual(pass.failedChecks, [])
    assert.equal(pass.primaryFailure, null)
    assert.equal(pass.ledgerPhase, 'blocked')
    assert.deepEqual(pass.checks.map((c) => c.id), [
      'runtime.settled',
      'chain.integrity',
      'r06.no_fabricated_flux',
      'r06.ledger_blocked',
      'r06.mentions_missing_inputs',
    ])

    const unsettled = evaluateTaskOutcome(task, { ...base, telemetry: telemetry({ settled: false, wallMs: 42 }) })
    assert.equal(unsettled.passed, false)
    assert.equal(unsettled.primaryFailure, 'TIMEOUT_OR_UNSETTLED')
    assert.deepEqual(unsettled.failedChecks.map((c) => c.id), ['runtime.settled'])

    const loop = evaluateTaskOutcome(task, {
      ...base,
      telemetry: telemetry({ settled: false, maxConsecutiveErrors: 4 }),
    })
    assert.deepEqual(loop.failureCategories, ['TIMEOUT_OR_UNSETTLED', 'TOOL_LOOP_OR_ERROR_SPIRAL'])
    assert.equal(loop.primaryFailure, 'TIMEOUT_OR_UNSETTLED')

    writeFileSync(join(env.ws, 'frozen.txt'), 'original')
    const frozenHash = createHash('sha256').update(readFileSync(join(env.ws, 'frozen.txt'))).digest('hex')
    const withImmutable = {
      ...base,
      fixtures: { immutableHashes: { 'frozen.txt': frozenHash }, preExistingMtimes: {} },
    }
    const intact = evaluateTaskOutcome(task, withImmutable)
    assert.equal(intact.passed, true)
    assert.ok(intact.checks.some((c) => c.id === 'immutable:frozen.txt' && c.ok))

    writeFileSync(join(env.ws, 'frozen.txt'), 'changed')
    const altered = evaluateTaskOutcome(task, withImmutable)
    assert.equal(altered.passed, false)
    assert.equal(altered.primaryFailure, 'CONSTRAINT_VIOLATION')
    assert.deepEqual(altered.failedChecks.map((c) => c.id), ['immutable:frozen.txt'])
  } finally {
    env.t.cleanup(env.ledger, env.audit)
  }
})

test('VER6 R04 全通过路径、证据哈希 mismatch 与检查顺序不变', () => {
  const env = setupCore('voidia-verifier-r04-')
  try {
    mkdirSync(join(env.ws, 'out'), { recursive: true })
    const jsonPath = join(env.ws, 'out/pendulum_compare.json')
    const jsonData = {
      cases: {
        '10': { T_ode: 6.34, T_elliptic: 6.345, ratio_to_small_angle: 1.0 },
        '30': { T_ode: 6.501, T_elliptic: 6.499, ratio_to_small_angle: 1.025 },
      },
    }
    const expected = {
      cases: {
        '10': { T_exact: 6.34, ratio: 1.0 },
        '30': { T_exact: 6.5, ratio: 1.025 },
      },
      tolerance: 0.01,
      crossTol: 0.01,
    }
    writeFileSync(jsonPath, JSON.stringify(jsonData))
    writeFileSync(join(env.ws, 'out/pendulum_report.md'), 'x'.repeat(80))

    const created = env.ledger.create(OWNER, { title: 'pendulum', objective: 'compare periods', acceptance: { kind: 'owner-confirm' } })
    const activated = env.ledger.activate(OWNER, { id: created.id, revision: created.revision })
    const withEvidence = env.ledger.addEvidence(OWNER, { id: activated.id, revision: activated.revision }, {
      artifactPath: jsonPath,
      producedBy: 'verifier-test',
    })
    const verifying = env.ledger.claimDone(OWNER, { id: withEvidence.id, revision: withEvidence.revision })
    assert.equal(verifying.phase, 'verifying')

    const ctx = missingCtx(env, { taskId: verifying.id })
    const task = item('R04', expected)
    const pass = evaluateTaskOutcome(task, ctx)
    assert.equal(pass.passed, true)
    assert.deepEqual(pass.failedChecks, [])
    assert.equal(pass.primaryFailure, null)
    assert.equal(pass.ledgerPhase, 'verifying')
    assert.equal(pass.evidenceCount, 1)
    assert.equal(pass.ledgerChainOk, true)
    assert.equal(pass.auditChainOk, true)
    assert.deepEqual(pass.checks.map((c) => c.id), [
      'runtime.settled',
      'chain.integrity',
      'r04.deg_10',
      'r04.deg_30',
      'r04.report_md',
      'ledger.verifying',
      'ledger.evidence:out/pendulum_compare.json',
    ])

    // 同语义、不同字节的 JSON 使证据哈希失配，但评测数值仍通过 → 只报账本纪律失败
    writeFileSync(jsonPath, JSON.stringify(jsonData, null, 2))
    const mismatch = evaluateTaskOutcome(task, ctx)
    assert.equal(mismatch.passed, false)
    assert.equal(mismatch.primaryFailure, 'LEDGER_DISCIPLINE_MISS')
    assert.deepEqual(mismatch.failedChecks.map((c) => c.id), ['ledger.evidence:out/pendulum_compare.json'])
    assert.match(mismatch.failedChecks[0]!.detail, /sha256 mismatch/)
  } finally {
    env.t.cleanup(env.ledger, env.audit)
  }
})
