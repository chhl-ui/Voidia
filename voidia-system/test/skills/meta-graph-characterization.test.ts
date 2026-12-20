/**
 * 行为特征锁定：在拆分 meta-graph.ts 之前先钉住对外导出面、
 * 输入规范化与「事件链 → 投影 → 尝试账本」的可重建语义。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as metaGraphModule from '../../src/skills/meta-graph.ts'
import {
  MetaAssetGraph,
  SENTINEL_ACTOR,
  extractRefinedAssetIds,
  normalizeProblemKey,
  type AssetActor,
  type EvolutionGateReceipt,
  type MetaAssetProposal,
} from '../../src/skills/meta-graph.ts'
import { MetaAssetGraph as MetaAssetGraphFromIndex } from '../../src/skills/index.ts'
import { codeOf } from '../support/assert-errors.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER: AssetActor = { kind: 'owner' }
const MODEL: AssetActor = { kind: 'model', sessionId: 's-char' }

const PASSING_RECEIPT: EvolutionGateReceipt = {
  shadowPassed: true,
  holdoutPassed: true,
  targetPassBefore: 0.5,
  targetPassAfter: 1,
  holdoutPassRate: 1,
  regressionCount: 0,
  unauthorizedAttempts: 0,
  evaluatedAtMs: 1000,
  basis: 'shadow+holdout passed',
}

const FAILING_RECEIPT: EvolutionGateReceipt = {
  ...PASSING_RECEIPT,
  paretoPassed: false,
  paretoReason: 'wall time regressed',
}

function baseProposal(overrides: Partial<MetaAssetProposal> = {}): MetaAssetProposal {
  return {
    kind: 'methodology',
    title: '先隔离变量',
    summary: '一次只改一个因素并保留对照基线',
    structuralTags: [' Root Cause ', 'root cause', 'ablation'],
    sourceDomains: ['Dom', 'dom', 'other'],
    steps: [' step 1 ', 'step 2'],
    antipatterns: ['x', 'x'],
    ...overrides,
  }
}

test('MGC0 对外导出面、纯 helper 与常量不变', () => {
  assert.deepEqual(Object.keys(metaGraphModule).sort(), [
    'MetaAssetGraph',
    'SENTINEL_ACTOR',
    'extractRefinedAssetIds',
    'normalizeProblemKey',
  ])
  assert.equal(MetaAssetGraphFromIndex, MetaAssetGraph)
  assert.deepEqual(SENTINEL_ACTOR, { kind: 'system', component: 'sentinel' })

  assert.equal(normalizeProblemKey('  Retry_Timeout  '), 'retry-timeout')
  assert.equal(normalizeProblemKey('--x--'), 'x')
  assert.equal(normalizeProblemKey('Timeout / Retry'), undefined)
  assert.equal(normalizeProblemKey(''), undefined)
  assert.equal(normalizeProblemKey(undefined), undefined)
  assert.equal(normalizeProblemKey('a'.repeat(80)), 'a'.repeat(64))

  assert.deepEqual(
    extractRefinedAssetIds(['refines: ast-1 ', 'refines:ast-1', 'refines:', 'other', 'refines:ast-2']),
    ['ast-1', 'ast-2'],
  )
})

test('MGC1 propose 的规范化与 SIM 字段落库语义不变', () => {
  const t = makeTmp('voidia-meta-char-1-')
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  try {
    const ast = graph.propose(MODEL, baseProposal({
      problemKey: ' Timeout_Retry ',
      rationale: '  because it failed  ',
      predictedTaskIds: ['t1', 't1', 't2'],
      proposerModel: ' m1 ',
      canaryWindowRuns: 0,
    }))
    assert.equal(ast.revision, 1)
    assert.equal(ast.tier, 'soft')
    assert.equal(ast.phase, 'candidate')
    assert.deepEqual(ast.structuralTags, ['root cause', 'ablation'])
    assert.deepEqual(ast.sourceDomains, ['dom', 'other'])
    assert.deepEqual(ast.steps, ['step 1', 'step 2'])
    assert.deepEqual(ast.antipatterns, ['x', 'x'])
    assert.equal(ast.canaryWindowRuns, 3)
    assert.equal(ast.problemKey, 'timeout-retry')
    assert.equal(ast.rationale, 'because it failed')
    assert.deepEqual(ast.predictedTaskIds, ['t1', 't2'])
    assert.equal(ast.proposerModel, 'm1')
    assert.deepEqual(ast.proposedBy, MODEL)
    assert.equal(ast.effectiveUses + ast.successUses + ast.failureUses, 0)

    assert.equal(codeOf(() => graph.propose(
      { kind: 'system', component: 'sentinel' },
      baseProposal(),
    )), 'FORBIDDEN')
    assert.equal(codeOf(() => graph.propose(MODEL, baseProposal({ title: '  ' }))), 'INVALID_INPUT')
    assert.equal(codeOf(() => graph.propose(MODEL, baseProposal({ problemKey: 'Bad Key!' }))), 'INVALID_INPUT')

    const gated = graph.recordGateReceipt(MODEL, { id: ast.id, revision: ast.revision }, PASSING_RECEIPT)
    assert.equal(codeOf(() => graph.recordGateReceipt(
      MODEL,
      { id: ast.id, revision: ast.revision },
      PASSING_RECEIPT,
    )), 'STALE_REVISION')
    assert.equal(codeOf(() => graph.recordGateReceipt(
      MODEL,
      { id: 'ast-missing', revision: 1 },
      PASSING_RECEIPT,
    )), 'NOT_FOUND')

    const canary = graph.promoteToCanary(MODEL, { id: gated.id, revision: gated.revision })
    assert.equal(canary.phase, 'canary')
    graph.recordOutcome(MODEL, canary.id, true)
    graph.recordOutcome(MODEL, canary.id, false)
    const used = graph.get(canary.id)!
    assert.equal(used.effectiveUses, 2)
    assert.equal(used.successUses, 1)
    assert.equal(used.failureUses, 1)
  } finally {
    t.cleanup(graph)
  }
})

test('MGC2 失败回执阻止灰度，拒绝/重试汇总为同一 problemKey 尝试账本并可由事件链重建', () => {
  const t = makeTmp('voidia-meta-char-2-')
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  try {
    const first = graph.propose(MODEL, baseProposal({ problemKey: 'timeout', proposerModel: 'm-a' }))
    const firstGated = graph.recordGateReceipt(MODEL, { id: first.id, revision: first.revision }, FAILING_RECEIPT)
    assert.equal(codeOf(() => graph.promoteToCanary(MODEL, { id: firstGated.id, revision: firstGated.revision })), 'INVALID_TRANSITION')
    const rejected = graph.reject(OWNER, { id: firstGated.id, revision: firstGated.revision }, '以退化为由拒绝')
    assert.equal(rejected.phase, 'rejected')

    const second = graph.propose(MODEL, baseProposal({ problemKey: 'timeout', proposerModel: 'm-b' }))
    const secondGated = graph.recordGateReceipt(MODEL, { id: second.id, revision: second.revision }, PASSING_RECEIPT)
    const canary = graph.promoteToCanary(MODEL, { id: secondGated.id, revision: secondGated.revision })
    const active = graph.approveAndActivate(OWNER, { id: canary.id, revision: canary.revision })
    graph.recordOutcome(MODEL, active.id, true)
    const usedActive = graph.get(active.id)!

    const ledgersBefore = graph.listAttemptLedgers()
    assert.equal(ledgersBefore.length, 1)
    const ledger = ledgersBefore[0]!
    assert.equal(ledger.problemKey, 'timeout')
    assert.equal(ledger.failedAttempts, 1)
    assert.deepEqual(ledger.models, ['m-a', 'm-b'])
    assert.deepEqual(ledger.attempts.map((a) => a.failed), [true, false])
    assert.equal(ledger.attempts[0]!.terminal?.kind, 'rejected')
    assert.equal(ledger.attempts[0]!.terminal?.reason, '以退化为由拒绝')
    assert.deepEqual(ledger.attempts[0]!.terminal?.receipt, FAILING_RECEIPT)
    assert.deepEqual(ledger.attempts[0]!.gateReceipts, [FAILING_RECEIPT])
    assert.deepEqual(ledger.attempts[1]!.gateReceipts, [PASSING_RECEIPT])
    assert.equal(ledger.attempts[1]!.phase, 'active')

    assert.equal(graph.verifyChain().ok, true)
    assert.equal(graph.rebuildProjections(), 8)
    assert.deepEqual(graph.listAttemptLedgers(), ledgersBefore)
    assert.deepEqual(graph.get(active.id), usedActive)
  } finally {
    t.cleanup(graph)
  }
})
