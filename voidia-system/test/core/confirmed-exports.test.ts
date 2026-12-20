/**
 * 契约锁定：按博士指示，把此前 10 个「无外部引用、待确认」的运行时导出
 * 确认为正式导出并保留；任何移除 export 的改动都会让 typecheck 或本测试失败。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { evaluateCharterA01Gate } from '../../src/bench/task-e2e-declarative-verifier.ts'
import { adaptRuntimeHost } from '../../src/runtime/boot/host-seam.ts'
import { isAgentLoopRequest, registerExternalAgentLoopChecker } from '../../src/runtime/execution/user-message.ts'
import { L3_TOOL_NAME_PREFIX } from '../../src/runtime/guards/l3-plugin-contract.ts'
import { deepseekDriver, deepseekModelsEndpoint, loadDeepSeekTrialKey } from '../../src/runtime/native/deepseek.ts'
import { runNativePreflight } from '../../src/runtime/native/native-preflight.ts'
import { strataDriver } from '../../src/runtime/native/strata.ts'
import { isConfinedMode } from '../../src/sandbox/confine.ts'

test('EX1 十个待确认导出已确认为正式导出且运行时形态不变', () => {
  assert.equal(typeof evaluateCharterA01Gate, 'function')
  assert.equal(typeof adaptRuntimeHost, 'function')
  assert.equal(typeof registerExternalAgentLoopChecker, 'function')
  assert.equal(L3_TOOL_NAME_PREFIX, 'voidia_ext_')
  assert.equal(typeof deepseekModelsEndpoint, 'string')
  assert.equal(deepseekModelsEndpoint, 'https://api.deepseek.com/models')
  assert.equal(typeof loadDeepSeekTrialKey, 'function')
  assert.equal(typeof deepseekDriver, 'function')
  assert.equal(typeof runNativePreflight, 'function')
  assert.equal(typeof strataDriver, 'function')
  assert.equal(typeof isConfinedMode, 'function')
})

test('EX2 已确认导出的纯判定契约与外部 loop checker 注册语义保持可用', () => {
  assert.equal(isConfinedMode('read-only'), true)
  assert.equal(isConfinedMode('workspace-write'), true)
  assert.equal(isConfinedMode('danger-full-access'), false)
  assert.equal(isConfinedMode(''), false)

  const pass = evaluateCharterA01Gate([
    { category: 'research', pool: 'pool-c', passed: true },
    { category: 'daily', pool: 'pool-a', passed: true },
  ])
  assert.equal(pass.passed, true)
  assert.equal(pass.totalPassRate, 1)
  assert.equal(pass.poolCPassRate, 1)

  const fail = evaluateCharterA01Gate([{ category: 'research', pool: 'pool-c', passed: false }])
  assert.equal(fail.passed, false)
  assert.ok(fail.reasons.length > 0)

  const seen: unknown[] = []
  const probe = { seed: 1 }
  const off = registerExternalAgentLoopChecker((req) => {
    seen.push(req)
    return req === probe
  })
  try {
    assert.equal(isAgentLoopRequest(probe), true)
    assert.deepEqual(seen, [probe])
    assert.equal(isAgentLoopRequest({ seed: 2 }), false)
  } finally {
    off()
  }
  assert.equal(isAgentLoopRequest(probe), false)
})
