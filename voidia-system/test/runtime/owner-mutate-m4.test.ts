/** OM5：M4-2 桌面单协议迁移所需的三个 owner-mutate 新直操（task.create / memory.correct / memory.forget）。 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { openCoreDb } from '../../src/core/init.ts'
import { AuditLog } from '../../src/audit/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { MemoryStore } from '../../src/memory/index.ts'
import { createOwnerMutate } from '../../src/runtime/owner/owner-mutate.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const
const tmps: Array<ReturnType<typeof makeTmp>> = []
const cleanups: Array<() => void> = []

after(() => {
  for (const fn of cleanups.reverse()) { try { fn() } catch { /* ignore */ } }
  for (const t of tmps) t.cleanup()
})

test('OM5 M4 v2 ops：/task 对应的 task.create、记忆 correct/forget 走 owner-mutate 并落补丁', async () => {
  const t = makeTmp('voidia-om5-')
  tmps.push(t)
  const db = openCoreDb(join(t.dir, 'core.sqlite'))
  const ledger = Ledger.fromDb(db)
  const audit = AuditLog.fromDb(db)
  const memory = MemoryStore.open(join(t.dir, 'memory.sqlite'))
  cleanups.push(
    () => { try { memory.close() } catch { /* ignore */ } },
    () => { try { ledger.close() } catch { /* ignore */ } },
    () => { try { db.close() } catch { /* ignore */ } },
  )
  mkdirSync(join(t.dir, 'dsh-home', 'sessions'), { recursive: true })
  const patches: Array<{ domain: string; op: string; receipt: string }> = []
  const mutate = createOwnerMutate({
    ledger,
    auditLog: audit,
    memory,
    dataRoot: t.dir,
    currentSessionId: () => 's-op5',
    onPatch: (p) => patches.push({ domain: p.domain, op: p.op, receipt: p.receipt }),
  })

  const created = await mutate({
    type: 'owner/mutate', id: 'm1', op: 'task.create', args: { objective: '核对本周光谱实验报告并输出摘要' },
  })
  assert.equal(created.ok, true)
  if (created.ok) {
    const data = created.data as { task: { id: string; title: string; phase: string; objective: string }; sessionId: string }
    assert.equal(data.sessionId, 's-op5')
    assert.equal(data.task.phase, 'active')
    assert.equal(data.task.objective, '核对本周光谱实验报告并输出摘要')
    assert.equal(ledger.taskForSession('s-op5')?.id, data.task.id)
    assert.match(created.receipt, /已开任务/)
  }
  const bound = ledger.taskForSession('s-op5')
  assert.ok(bound)
  assert.equal(bound!.phase, 'active')

  const fact = memory.assertFact({
    actor: 'owner', subject: '博士', predicate: '报告口径', object: '旧口径',
    provenance: 'stated', confirmationBasis: 'owner-stated',
  })
  const corrected = await mutate({
    type: 'owner/mutate', id: 'm2', op: 'memory.correct', args: { factId: fact, object: '新口径' },
  })
  assert.equal(corrected.ok, true)
  let newFactId = ''
  if (corrected.ok) {
    const data = corrected.data as { ok: boolean; newFactId?: string; message: string }
    assert.equal(data.ok, true)
    assert.ok(typeof data.newFactId === 'string' && data.newFactId !== '')
    newFactId = data.newFactId!
    assert.match(corrected.receipt, /已纠正/)
  }

  const unconfirmed = await mutate({
    type: 'owner/mutate', id: 'm3', op: 'memory.forget', args: { ids: [newFactId], confirm: false },
  })
  assert.equal(unconfirmed.ok, false)
  if (!unconfirmed.ok) assert.equal(unconfirmed.error.code, 'bad-request')

  const forgotten = await mutate({
    type: 'owner/mutate', id: 'm4', op: 'memory.forget', args: { ids: [newFactId], confirm: true },
  })
  assert.equal(forgotten.ok, true, forgotten.ok ? '' : forgotten.error.message)
  if (forgotten.ok) assert.match(forgotten.receipt, /删除|遗忘|forget|已清除|计划|turn:|fact:/)

  assert.deepEqual(patches.map((p) => p.op), ['task.create', 'memory.correct', 'memory.forget'])
  assert.ok(patches.every((p) => p.domain === 'tasks' || p.domain === 'memory'))
})
