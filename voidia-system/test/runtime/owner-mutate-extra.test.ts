/**
 * P1-2 回归：Owner v2 补充直操（owner-mutate-extra.ts）与 `/skill` 查询的 v2 路径。
 *
 * 这些直操是桌面端补齐 `/task-approve` `/tasks` `/budget` `/step-*` `/skill`
 * `/sandbox` `/undo`(已有) `/verify-clean` `/clock` `/intent cancel` `/sessions prune`
 * `/dispatch --bg` 的服务端落点；全部固定 owner actor，不走模型工具面。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import type { TaskSnapshot } from '../../src/ledger/index.ts'
import type { OwnerMutateDeps } from '../../src/runtime/owner/owner-mutate.ts'
import {
  MODEL, OWNER, SID, makeOwnerMutateRig, okData, receiptOf, type OwnerMutateRig,
} from '../support/owner-mutate-rig.ts'

function newTask(r: OwnerMutateRig, title = '任务'): TaskSnapshot {
  return r.ledger.create(OWNER, { title, objective: `目标：${title}`, acceptance: { kind: 'owner-confirm' } })
}

/** 直接把任务推进到已绑定本会话的 active（跳过 draft 审批）。 */
function activeBoundTask(r: OwnerMutateRig, title = '任务'): TaskSnapshot {
  const draft = newTask(r, title)
  const bound = r.ledger.bindSession(OWNER, { id: draft.id, revision: draft.revision }, SID)
  return r.ledger.activate(OWNER, { id: bound.id, revision: bound.revision })
}

test('EX1 task.approve 走会话 draft 指针：draft → 绑定本会话 → active', async () => {
  const r = makeOwnerMutateRig('voidia-extra-')
  try {
    const draft = newTask(r)
    assert.equal(draft.phase, 'draft')
    const switched = await r.mutate('task.approve', { taskId: draft.id, sessionId: 'previous-session' })
    assert.equal(switched.ok, false)
    assert.equal(switched.error?.code, 'conflict')
    assert.equal(r.ledger.taskForSession(SID), undefined)
    assert.deepEqual(r.ledger.get(draft.id), draft)
    const res = await r.mutate('task.approve', {}, { draftTaskForSession: (sid) => (sid === SID ? draft.id : undefined) })
    const task = okData(res).task as TaskSnapshot
    assert.equal(task.phase, 'active')
    assert.equal(okData(res).sessionId, SID)
    assert.equal(r.ledger.taskForSession(SID)?.id, draft.id)
    assert.equal(r.patches.at(-1)?.domain, 'tasks')

    // 没有 draft 指针且无参数 → bad-request；已 active 的任务再批 → bad-request
    const miss = await r.mutate('task.approve')
    assert.equal(miss.ok, false)
    assert.equal(miss.error?.code, 'bad-request')
    const again = await r.mutate('task.approve', { taskId: draft.id })
    assert.equal(again.ok, false)
  } finally { r.dispose() }
})

for (const op of ['task.accept', 'task.reject'] as const) {
  test(`桌面 ${op} 不得用旧版本裁决重新提交的任务`, async () => {
    const r = makeOwnerMutateRig('voidia-review-')
    try {
      const first = r.ledger.claimDone(OWNER, activeBoundTask(r))
      const rework = r.ledger.ownerReject(first, '补充样本')
      const current = r.ledger.claimDone(OWNER, rework)
      const args = { taskId: first.id, expectedRevision: first.revision, reason: '再次返工' }
      const stale = await r.mutate(op, args)
      assert.equal(stale.ok, false)
      assert.equal(stale.error?.code, 'conflict')
      assert.deepEqual(r.ledger.get(first.id), current)
      assert.equal(r.patches.length, 0)

      const fresh = await r.mutate(op, { ...args, expectedRevision: current.revision })
      assert.equal((okData(fresh).task as TaskSnapshot).phase, op === 'task.accept' ? 'done' : 'active')
    } finally { r.dispose() }
  })
}

test('EX2 task.budget / task.retry-step / task.end-step 参数校验与账本生效', async () => {
  const r = makeOwnerMutateRig('voidia-extra-')
  try {
    const active = activeBoundTask(r)

    const b = await r.mutate('task.budget', { budget: { maxRounds: 3, maxCostUsd: 1.5 } })
    const btask = okData(b).task as TaskSnapshot
    assert.equal((btask as unknown as { budget?: { maxRounds?: number } }).budget?.maxRounds, 3)
    const bad = await r.mutate('task.budget', { budget: [1, 2] })
    assert.equal(bad.ok, false)
    assert.equal(bad.error?.code, 'bad-request')

    // 制造一个 unknown 步骤（等价进程死亡后 fold 的未知回执状态）
    r.ledger.beginStep(OWNER, active.id, { stepNo: 1, name: '读文件', idempotent: true })
    const raw = new DatabaseSync(r.corePath)
    raw.prepare("UPDATE task_steps SET status = 'unknown' WHERE task_id = ? AND step_no = 1").run(active.id)
    raw.close()
    assert.equal(r.ledger.steps(active.id)[0].status, 'unknown')

    const retried = await r.mutate('task.retry-step', { taskId: active.id, stepNo: 1 })
    assert.equal(retried.ok, true, JSON.stringify(retried))
    assert.equal(r.ledger.steps(active.id)[0].status, 'started')

    const ended = await r.mutate('task.end-step', { taskId: active.id, stepNo: 1, status: 'succeeded' })
    assert.equal(ended.ok, true, JSON.stringify(ended))
    assert.equal(r.ledger.steps(active.id)[0].status, 'succeeded')
    const badStatus = await r.mutate('task.end-step', { taskId: active.id, stepNo: 1, status: 'maybe' })
    assert.equal(badStatus.ok, false)
  } finally { r.dispose() }
})

test('EX3 skill.eval / reject / restore 与 v2 查询 what=skills', async () => {
  const r = makeOwnerMutateRig('voidia-extra-')
  try {
    const id = r.skills.propose(OWNER, { title: '先读日志', trigger: '排查失败', steps: ['读日志', '再改代码'] })
    const ev = await r.mutate('skill.eval', { skillId: id, verdict: 'adopt', basis: '演练通过' })
    const afterEval = okData(ev).skill as { revision: number; phase: string }
    assert.equal(afterEval.phase, 'candidate')

    const adopted = await r.mutate('skill.adopt', { skillId: id, expectedRevision: afterEval.revision })
    assert.equal(okData(adopted).skill.phase, 'active')

    // 退役 → restore 回 active
    const retired = await r.mutate('skill.retire', { skillId: id, reason: '暂退' })
    assert.equal(okData(retired).skill.phase, 'retired')
    const restored = await r.mutate('skill.restore', { skillId: id, reason: '恢复使用' })
    assert.equal(okData(restored).skill.phase, 'active')

    // 另一条候选 → reject 进终态
    const id2 = r.skills.propose(OWNER, { title: '第二条', trigger: '场景', steps: ['一步'] })
    const rejected = await r.mutate('skill.reject', { skillId: id2, reason: '不适用' })
    assert.equal(okData(rejected).skill.phase, 'rejected')
    const noReason = await r.mutate('skill.reject', { skillId: id2 })
    assert.equal(noReason.ok, false)

    // 非法 verdict 进不了 evaluate
    const badVerdict = await r.mutate('skill.eval', { skillId: id, verdict: 'approve', basis: 'x' })
    assert.equal(badVerdict.ok, false)
    assert.equal(r.patches.at(-1)?.domain, 'skills')

    // 查询面：what=skills 返回全部快照（桌面端 /skill list/show 的数据源）
    const { createOwnerQuery } = await import('../../src/runtime/owner/owner-query.ts')
    const q = createOwnerQuery({ currentSessionId: () => SID, skills: r.skills } as never)
    const qres = await q({ type: 'query', id: 'q1', what: 'skills' } as never)
    assert.equal(qres.ok, true, JSON.stringify(qres))
    const skills = (qres.data as { skills: Array<{ id: string }> }).skills
    assert.ok(skills.some((s) => s.id === id))
  } finally { r.dispose() }
})

test('EX4 sandbox.set 写 policyMode 会话事件；intent.cancel 取消前缀命中的意图', async () => {
  const r = makeOwnerMutateRig('voidia-extra-')
  try {
    const appended: Array<[unknown, unknown]> = []
    const agents = { get: (sid: string) => (sid === SID ? { session: { append: (t: unknown, d: unknown) => { appended.push([t, d]) } } } : undefined) }
    const res = await r.mutate('sandbox.set', { mode: 'view' }, { agents })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.deepEqual(appended, [['policyMode', { scope: 'readonly', persist: true }]])
    assert.equal(r.patches.at(-1)?.domain, 'security')
    const bad = await r.mutate('sandbox.set', { mode: 'god' }, { agents })
    assert.equal(bad.ok, false)
    assert.equal(bad.error?.code, 'bad-request')

    const intentId = r.memory.createIntent({
      actor: 'owner', conditionRaw: '一小时后', fireAtMs: Date.now() + 3_600_000, action: '提醒博士喝水',
    })
    const cancelled = await r.mutate('intent.cancel', { intentId: intentId.slice(0, 10) })
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled))
    assert.equal(r.memory.getIntent(intentId)?.status, 'cancelled')
    const miss = await r.mutate('intent.cancel', { intentId: 'int-nope' })
    assert.equal(miss.ok, false)
  } finally { r.dispose() }
})

test('EX5 bg.submit 建任务或复用绑定任务；费用闸门拦在提交前', async () => {
  const r = makeOwnerMutateRig('voidia-extra-')
  try {
    const submitted: Array<Record<string, unknown>> = []
    const backgroundActors = {
      submit: (input: Record<string, unknown>) => {
        submitted.push(input)
        return { jobId: `job-${submitted.length}`, taskId: input.taskId, sessionId: 'sess-bg', status: 'queued', prompt: input.prompt }
      },
    } as unknown as OwnerMutateDeps['backgroundActors']

    const first = await r.mutate('bg.submit', { prompt: '后台整理归档清单' }, { backgroundActors })
    assert.equal(first.ok, true, JSON.stringify(first))
    const job = okData(first).job as { jobId: string; taskId: string }
    assert.equal(job.jobId, 'job-1')
    // 未绑定任务 → 新建并激活（与 v1 /dispatch --bg 相同）
    assert.equal(r.ledger.get(job.taskId as never).phase, 'active')
    assert.equal(r.patches.at(-1)?.domain, 'background')

    const blocked = await r.mutate('bg.submit', { prompt: '又来' }, {
      backgroundActors, costBlocked: () => '费用闸门未通过：今日额度已用尽',
    })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.error?.code, 'conflict')
    assert.equal(submitted.length, 1, '被闸门拦住时不得提交后台作业')
  } finally { r.dispose() }
})

test('EX6 task.verify-clean 直操委托注入实现并广播 tasks patch；失败错误码透传', async () => {
  const r = makeOwnerMutateRig('voidia-extra-')
  try {
    const draft = newTask(r)
    const task = r.ledger.bindSession(OWNER, { id: draft.id, revision: draft.revision }, SID)
    const calls: Array<{ raw: string; sessionId: string }> = []
    const verifyClean = async (input: { raw: string; sessionId: string }) => {
      calls.push(input)
      return {
        ok: true as const,
        taskId: task.id,
        task,
        result: { verdict: 'pass' as const, sessionId: 'clean-1', reproVerified: false, evidenceCount: 2, summary: '结果一致', workDir: r.t.dir, brief: '' },
        ruling: null,
        messages: ['[voidia] Clean-Room 盲验完成（clean-1）：结论 PASS'],
      } as never
    }
    const res = await r.mutate('task.verify-clean', { raw: '--deny src/a.ts --apply' }, { verifyClean })
    const data = okData(res)
    assert.deepEqual(calls, [{ raw: '--deny src/a.ts --apply', sessionId: SID }])
    assert.equal(data.verdict, 'pass')
    assert.equal(data.sessionId, 'clean-1')
    assert.equal(r.patches.at(-1)?.domain, 'tasks')
    assert.match(receiptOf(res), /Clean-Room 盲验完成/)

    const denied = await r.mutate('task.verify-clean', { raw: '' }, {
      verifyClean: async () => ({ ok: false as const, code: 'conflict' as const, message: '费用闸门未通过，Clean-Room 盲验已取消' }),
    })
    assert.equal(denied.ok, false)
    assert.equal(denied.error?.code, 'conflict')
    const unconfigured = await r.mutate('task.verify-clean', { raw: '' })
    assert.equal(unconfigured.ok, false)
    assert.equal(unconfigured.error?.code, 'unavailable')
  } finally { r.dispose() }
})

test('EX7 clock.run 状态/推进/历史与 sessions.prune 空集提示', async () => {
  const r = makeOwnerMutateRig('voidia-extra-')
  try {
    const stats = {
      ticks: 2, fired: 1, skipped: 0, unanswered: 0, failures: 0, stopped: false,
      lastFiredAtMs: null, lastReason: null,
    }
    const clock = {
      stats: () => stats,
      tick: async () => [{ kind: 'reminder', text: '该喝水了' }],
    } as unknown as OwnerMutateDeps['clock']
    const status = await r.mutate('clock.run', {}, { clock })
    assert.match(receiptOf(status), /tick 2/)
    const tick = await r.mutate('clock.run', { mode: 'tick' }, { clock })
    assert.match(receiptOf(tick), /已投递/)
    const noClock = await r.mutate('clock.run', { mode: 'tick' })
    assert.equal(noClock.ok, false)
    assert.equal(noClock.error?.code, 'unavailable')

    const auditLog = { query: () => [] } as unknown as OwnerMutateDeps['auditLog']
    const log = await r.mutate('clock.run', { mode: 'log' }, { auditLog })
    assert.equal(receiptOf(log), '还没有主动开口的记录')

    const prune = await r.mutate('sessions.prune', {}, { auditLog, agents: { get: () => undefined, list: () => [] } as never })
    assert.equal(prune.ok, true, JSON.stringify(prune))
    assert.match(receiptOf(prune), /没有超过 \d+ 天未写入的空闲会话/)
  } finally { r.dispose() }
})
