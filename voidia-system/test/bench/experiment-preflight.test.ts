import { test } from 'node:test'
import assert from 'node:assert/strict'
import { evaluateExperimentPreflight, evaluateRunnerPreflight } from '../../src/bench/experiment-preflight.ts'
import { runSingleE2ETask } from '../../src/bench/task-e2e-runner.ts'
import { makeTmp } from '../support/tmp.ts'

const BASE_STATE = {
  harnessTier: 'thin' as const,
  hasBoundTask: true,
  hasExplorationRun: false,
  isExplorationSession: false,
  isSubagent: false,
}

test('PF1 题面要求但 thin 档隐藏 voidia_artifact_check、批准范围禁用 voidia_fanout → 预检不通过', () => {
  const res = evaluateExperimentPreflight({
    taskPrompt: '先调用 voidia_artifact_check 核对产物，再用 voidia_fanout 协作。',
    hostToolNames: ['read', 'pwsh', 'voidia_artifact_check', 'voidia_fanout'],
    sessionState: BASE_STATE,
    mode: 'adaptive',
    approvedDisabledTools: ['voidia_fanout'],
    backend: 'deepseek',
    sandbox: 'local',
    expectedBackend: 'deepseek',
    expectedSandbox: 'local',
  })
  assert.equal(res.ok, false)
  assert.deepEqual(res.promptRequiredButHidden, ['voidia_artifact_check'])
  assert.deepEqual(res.promptRequiredButDisabled, ['voidia_fanout'])
  assert.deepEqual(res.promptRequiredNotInHost, [])
  assert.equal(res.backendMatches, true)
  assert.equal(res.sandboxMatches, true)
  assert.ok(!res.visibleToolNames.includes('voidia_artifact_check'))
  assert.ok(res.visibleToolNames.includes('read'))
  assert.ok(res.reasons.some((r) => r.includes('voidia_artifact_check')))
  assert.ok(res.reasons.some((r) => r.includes('voidia_fanout')))
})

test('PF2 题面工具均可见且后端一致 → 通过；未注册工具与后端不一致会被点名', () => {
  const ok = evaluateExperimentPreflight({
    taskPrompt: '用 read 读取文件，用 pwsh 运行命令。',
    hostToolNames: ['read', 'pwsh', 'voidia_artifact_check'],
    sessionState: { ...BASE_STATE, harnessTier: 'guided' },
    mode: 'adaptive',
    backend: 'deepseek',
    sandbox: 'local',
    expectedBackend: 'deepseek',
    expectedSandbox: 'local',
  })
  assert.equal(ok.ok, true, ok.reasons.join(';'))
  assert.deepEqual(ok.promptMentionedTools, ['pwsh', 'read'])

  const bad = evaluateExperimentPreflight({
    taskPrompt: '调用 voidia_not_registered 和 read。',
    hostToolNames: ['read'],
    sessionState: { ...BASE_STATE, harnessTier: 'guided' },
    mode: 'adaptive',
    backend: 'local',
    sandbox: 'local',
    expectedBackend: 'deepseek',
    expectedSandbox: 'appcontainer',
  })
  assert.equal(bad.ok, false)
  assert.deepEqual(bad.promptRequiredNotInHost, ['voidia_not_registered'])
  assert.equal(bad.backendMatches, false)
  assert.equal(bad.sandboxMatches, false)
  assert.ok(bad.reasons.some((r) => r.includes('运行后端不一致')))
  assert.ok(bad.reasons.some((r) => r.includes('沙箱后端不一致')))
})

test('PF3 full 模式不裁剪工具；否定提及不算题面要求；可重试步骤时 step_retry 可见', () => {
  const full = evaluateExperimentPreflight({
    taskPrompt: '请调用 voidia_artifact_check 核对产物。',
    hostToolNames: ['read', 'voidia_artifact_check'],
    sessionState: BASE_STATE,
    mode: 'full',
    backend: 'local',
    sandbox: 'local',
  })
  assert.equal(full.ok, true, full.reasons.join(';'))
  assert.deepEqual(full.visibleToolNames, ['read', 'voidia_artifact_check'])

  const negated = evaluateExperimentPreflight({
    taskPrompt: '不要调用 voidia_fanout，直接完成；voidia_artifact_check 已禁用，也不要使用。',
    hostToolNames: ['read', 'voidia_fanout', 'voidia_artifact_check'],
    sessionState: BASE_STATE,
    mode: 'adaptive',
    approvedDisabledTools: ['voidia_fanout', 'voidia_artifact_check'],
    backend: 'local',
    sandbox: 'local',
  })
  assert.equal(negated.ok, true, negated.reasons.join(';'))
  assert.deepEqual(negated.promptMentionedTools, [])

  const retry = evaluateRunnerPreflight({
    taskPrompt: '失败后调用 voidia_task_step_retry。',
    hostToolNames: ['read', 'voidia_task_step_retry'],
    harnessTier: 'guided',
    hasBoundTask: true,
    taskPhase: 'active',
    hasRetryableSteps: true,
    mode: 'adaptive',
    backend: 'local',
    sandbox: 'local',
  })
  assert.equal(retry.ok, true, retry.reasons.join(';'))
  assert.ok(retry.visibleToolNames.includes('voidia_task_step_retry'))
})

test('PF4 运行器预检记录执行期状态：终态 verifying 的成功运行不因 claim_done 被隐藏而失败', async () => {
  const t = makeTmp('voidia-pf-runner-')
  const prior = process.env.VOIDIA_HARNESS_TIER
  process.env.VOIDIA_HARNESS_TIER = 'thin'
  try {
    const task = {
      id: 'pf-runner',
      category: 'daily',
      title: 'preflight runner',
      prompt: '写出 out/result.json，使 value=1，完成后调用 voidia_task_claim_done',
      timeoutMs: 30_000,
      files: [],
      expected: {
        jsonChecks: [{ path: 'out/result.json', key: 'value', exact: 1 }],
        minEvidencePaths: ['out/result.json'],
      },
    }
    const res = await runSingleE2ETask({
      task,
      isBatch2: false,
      isDeclarative: true,
      backend: 'scripted',
      sandbox: 'local',
      timeoutMs: 30_000,
      workBaseDir: t.dir,
      keepWorkspace: true,
      scriptedTurns: [
        { text: '', toolCalls: [{ name: 'write', arguments: { file_path: 'out/result.json', content: '{"value":1}' } }] },
        { text: '', toolCalls: [{ name: 'voidia_task_add_evidence', arguments: { artifactPath: 'out/result.json' } }] },
        { text: '', toolCalls: [{ name: 'voidia_task_claim_done', arguments: {} }] },
        { text: 'done' },
      ],
    } as any)
    assert.equal(res.taskState?.phase, 'verifying')
    assert.equal(res.telemetry.preflight.ok, true, res.telemetry.preflight.reasons.join(';'))
    assert.ok(res.telemetry.preflight.promptMentionedTools.includes('voidia_task_claim_done'))
  } finally {
    if (prior === undefined) delete process.env.VOIDIA_HARNESS_TIER
    else process.env.VOIDIA_HARNESS_TIER = prior
    t.cleanup()
  }
})
