import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runSingleE2ETask } from '../../src/bench/task-e2e-runner.ts'
import { makeTmp } from '../support/tmp.ts'

test('P15R1 disabledTools 在守卫层拒绝 fanout/subtask，不创建子会话', async () => {
  const t = makeTmp('voidia-p15-disabled-')
  try {
    const task = {
      id: 'p15-disabled',
      category: 'daily',
      title: 'disabled tools',
      prompt: '不要调用委派工具',
      timeoutMs: 30_000,
      files: [],
      expected: { expectedPhase: 'active' },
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
      disabledTools: ['voidia_fanout', 'voidia_subtask', 'voidia_explore_*', 'voidia_board_*'],
      scriptedTurns: [
        {
          text: '',
          toolCalls: [
            { name: 'voidia_fanout', arguments: { mode: 'parallel', tasks: [{ id: 'a', profile: 'analyst', objective: 'x' }] } },
            { name: 'voidia_subtask', arguments: { objective: 'x', profile: 'analyst' } },
          ],
        },
        { text: 'done' },
      ],
    } as any)
    const calls = res.telemetry.toolCalls as Array<{ name: string; isError: boolean }>
    const fanout = calls.find((c) => c.name === 'voidia_fanout')
    const subtask = calls.find((c) => c.name === 'voidia_subtask')
    assert.equal(fanout?.isError, true)
    assert.equal(subtask?.isError, true)
    assert.equal(res.verification, undefined)
  } finally {
    t.cleanup()
  }
})

test('P15R2 核验回路：首轮错误 → 反馈修复一次 → 终评通过', async () => {
  const t = makeTmp('voidia-p15-verify-')
  try {
    const task = {
      id: 'p15-verify',
      category: 'daily',
      title: 'verification loop',
      prompt: '写出 out/result.json，使 value=1',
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
      verification: { maxRepairRounds: 1, totalTimeoutMs: 30_000, minRemainingMsForRepair: 1_000 },
      scriptedTurns: [
        { text: '', toolCalls: [{ name: 'write', arguments: { file_path: 'out/result.json', content: '{"value":0}' } }] },
        { text: '', toolCalls: [{ name: 'voidia_task_add_evidence', arguments: { artifactPath: 'out/result.json' } }] },
        { text: '', toolCalls: [{ name: 'voidia_task_claim_done', arguments: {} }] },
        { text: 'done' },
        { text: '', toolCalls: [{ name: 'write', arguments: { file_path: 'out/result.json', content: '{"value":1}' } }] },
        { text: '', toolCalls: [{ name: 'voidia_task_add_evidence', arguments: { artifactPath: 'out/result.json' } }] },
        { text: 'fixed' },
      ],
    } as any)
    assert.equal(res.evalResult.passed, true)
    assert.equal(res.verification?.rounds, 2)
    assert.equal(res.verification?.initialPassed, false)
    assert.equal(res.verification?.repairs, 1)
    assert.equal(res.verification?.finalPassed, true)
    const writes = (res.telemetry.toolCalls as Array<{ name: string; isError: boolean }>).filter((c) => c.name === 'write')
    assert.equal(writes.length, 2)
    assert.equal(writes.every((c) => !c.isError), true)
  } finally {
    t.cleanup()
  }
})
