/**
 * `task.dispatch` owner 直操：v2 单协议桌面端 `/dispatch` 的薄封套。
 *
 * 这里只验 owner-mutate 的参数边界、回执与补丁；真正的子会话派生由入口注入的
 * `dispatchTask`（chat-serve 内 `dispatchTasks`）负责，避免在单测里起真实模型。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createOwnerMutate } from '../../src/runtime/owner/owner-mutate.ts'

test('D1 task.dispatch 成功后返回 worker 摘要并落 runs 补丁', async () => {
  const calls: Array<{ task: string; taskId: string | undefined }> = []
  const patches: Array<{ domain: string; op: string; receipt: string }> = []
  const mutate = createOwnerMutate({
    currentSessionId: () => 's-main',
    dispatchTask: async (task, taskId) => {
      calls.push({ task, taskId })
      return [{
        taskId: taskId ?? 'auto',
        sessionId: `subtask-${taskId ?? 'auto'}`,
        summary: 'worker 只回这段摘要',
        ok: true,
      }]
    },
    onPatch: (p) => patches.push({ domain: p.domain, op: p.op, receipt: p.receipt }),
  })

  const res = await mutate({
    type: 'owner/mutate', id: 'd1', op: 'task.dispatch', args: { task: '核对本周光谱实验报告', taskId: 'spec-1' },
  })
  assert.equal(res.ok, true)
  if (!res.ok) return
  assert.deepEqual(calls, [{ task: '核对本周光谱实验报告', taskId: 'spec-1' }])
  const data = res.data as { outcomes: Array<{ sessionId: string; summary: string; ok: boolean }> }
  assert.equal(data.outcomes[0]?.sessionId, 'subtask-spec-1')
  assert.equal(data.outcomes[0]?.summary, 'worker 只回这段摘要')
  assert.match(res.receipt, /subtask-spec-1/)
  assert.equal(patches[0]?.domain, 'runs')
  assert.equal(patches[0]?.op, 'task.dispatch')
})

test('D2 worker 失败仍是一次成功的分派，但回执明确写失败原因', async () => {
  const mutate = createOwnerMutate({
    currentSessionId: () => 's-main',
    dispatchTask: async () => [{
      taskId: 't1',
      sessionId: 'subtask-t1',
      summary: '',
      ok: false,
      error: 'worker-timeout: 90s',
    }],
  })

  const res = await mutate({ type: 'owner/mutate', id: 'd2', op: 'task.dispatch', args: { task: '跑一次基准' } })
  assert.equal(res.ok, true)
  if (!res.ok) return
  assert.match(res.receipt, /分派 t1 失败/)
  assert.match(res.receipt, /worker-timeout/)
})

test('D3 task.dispatch 的输入边界与未接线形态', async () => {
  const noDep = createOwnerMutate({ currentSessionId: () => 's-main' })
  const missing = await noDep({ type: 'owner/mutate', id: 'd3', op: 'task.dispatch', args: { task: 'x' } })
  assert.equal(missing.ok, false)
  if (!missing.ok) assert.equal(missing.error.code, 'unavailable')

  const mutate = createOwnerMutate({
    currentSessionId: () => 's-main',
    dispatchTask: async () => [{ taskId: 't1', sessionId: 'subtask-t1', summary: 'ok', ok: true }],
  })
  const empty = await mutate({ type: 'owner/mutate', id: 'd4', op: 'task.dispatch', args: { task: '   ' } })
  assert.equal(empty.ok, false)
  if (!empty.ok) assert.equal(empty.error.code, 'bad-request')

  const badId = await mutate({
    type: 'owner/mutate', id: 'd5', op: 'task.dispatch', args: { task: 'x', taskId: '../escape' },
  })
  assert.equal(badId.ok, false)
  if (!badId.ok) assert.equal(badId.error.code, 'bad-request')

  const noSession = createOwnerMutate({
    currentSessionId: () => '',
    dispatchTask: async () => [{ taskId: 't1', sessionId: 'subtask-t1', summary: 'ok', ok: true }],
  })
  const noSid = await noSession({ type: 'owner/mutate', id: 'd6', op: 'task.dispatch', args: { task: 'x' } })
  assert.equal(noSid.ok, false)
  if (!noSid.ok) assert.equal(noSid.error.code, 'bad-request')
})
