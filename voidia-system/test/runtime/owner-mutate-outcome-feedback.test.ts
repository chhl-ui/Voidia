/**
 * P1-1 回归：v2 面板直操 `task.accept` / `task.reject` 与 v1 斜杠 `/accept` `/reject`
 * 共用同一份结局回写（DESIGN-05 情绪 + DESIGN-08 经验事实）。
 *
 * 用共享夹具（test/support/owner-mutate-rig.ts）开真实 Ledger + MemoryStore +
 * SkillStore + EmotionStore 四个临时库，直接调用 createOwnerMutate（桌面端
 * domain.mutate 的同一条路径）。情绪与事实断言同时读投影与事件链，投影对而链错必须能红。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SkillId } from '../../src/skills/index.ts'
import type { TaskSnapshot } from '../../src/ledger/index.ts'
import type { EmotionStore } from '../../src/emotion/index.ts'
import type { MemoryStore } from '../../src/memory/index.ts'
import {
  MODEL, OWNER, makeOwnerMutateRig, type OwnerMutateRig,
} from '../support/owner-mutate-rig.ts'

/** 在共享夹具里种一条 active 技能（候选 → 评估 adopt → 采用）。 */
function seedActiveSkill(r: OwnerMutateRig): SkillId {
  const id = r.skills.propose(OWNER, {
    title: '归档对账先以磁盘为基准',
    trigger: '核对归档目录与文档清单是否一致',
    steps: ['先枚举磁盘拿真值', '再改文档数字'],
  })
  const ev = r.skills.evaluate(OWNER, { id, revision: 1 }, { verdict: 'adopt', basis: '测试种子' })
  r.skills.adopt(OWNER, { id, revision: ev.revision })
  return id
}

/** 建任务并推进到 verifying。 */
function verifying(r: OwnerMutateRig): TaskSnapshot {
  const created = r.ledger.create(OWNER, {
    title: '核对归档',
    objective: '核对归档目录与文档清单是否一致',
    acceptance: { kind: 'owner-confirm' },
  })
  const snap = r.ledger.activate(OWNER, { id: created.id, revision: created.revision })
  return r.ledger.claimDone(MODEL, { id: snap.id, revision: snap.revision })
}

/** 注入层在真实运行时里做的事：offer 载荷带绑定任务 id。 */
function offerFor(r: OwnerMutateRig, skillId: SkillId, taskId: string): void {
  const snap = r.skills.get(skillId)
  assert.ok(snap !== undefined)
  r.skills.recordOffered(MODEL, { id: skillId, revision: snap.revision }, { sessionId: 'sess-x', taskId })
}

interface EmotionRow {
  seq: number
  actor_json: string
  payload_json: string
}

function emotionEvents(dataRoot: string): EmotionRow[] {
  const path = join(dataRoot, 'emotion.sqlite')
  if (!existsSync(path)) return []
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return db.prepare('SELECT seq, actor_json, payload_json FROM emotion_events ORDER BY seq')
      .all() as unknown as EmotionRow[]
  } finally { db.close() }
}

function actorOf(row: EmotionRow): { kind: string; component?: string } {
  return JSON.parse(row.actor_json) as { kind: string; component?: string }
}

function payloadOf(row: EmotionRow): { valence: number; arousal: number; label: string; reason: string } {
  return JSON.parse(row.payload_json) as { valence: number; arousal: number; label: string; reason: string }
}

interface FactRow {
  fact_id: string
  subject: string
  predicate: string
  confirmation_basis: string
  provenance: string
  retention_class: string
  importance: number
  slot: string | null
  body: string
}

/** 经验事实投影（subject=我 / predicate=做过），join 正文。 */
function experienceFacts(dataRoot: string): FactRow[] {
  const path = join(dataRoot, 'memory.sqlite')
  if (!existsSync(path)) return []
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return db.prepare(
      `SELECT f.fact_id, f.subject, f.predicate, f.confirmation_basis, f.provenance,
              f.retention_class, f.importance, f.slot, b.body
         FROM mem_facts f JOIN mem_bodies b ON b.body_ref = f.body_ref
        WHERE f.subject = '我' AND f.predicate = '做过' AND f.deleted_at_ms IS NULL
        ORDER BY f.recorded_at_ms, f.fact_id`,
    ).all() as unknown as FactRow[]
  } finally { db.close() }
}

interface EventRow { seq: number; actor_kind: string; payload_json: string }

function factAssertedEvents(dataRoot: string): EventRow[] {
  const path = join(dataRoot, 'memory.sqlite')
  if (!existsSync(path)) return []
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return db.prepare(
      "SELECT seq, actor_kind, payload_json FROM memory_events WHERE kind = 'fact.asserted' ORDER BY seq",
    ).all() as unknown as EventRow[]
  } finally { db.close() }
}

test('OF-V2-1 task.accept 有在场技能 → skill-outcome 欣慰 + 经验事实入记忆链', async () => {
  const r = makeOwnerMutateRig('voidia-v2-outcome-')
  try {
    const skillId = seedActiveSkill(r)
    const v = verifying(r)
    offerFor(r, skillId, v.id)
    const res = await r.mutate('task.accept', { taskId: v.id })
    assert.equal(res.ok, true, `task.accept 必须成功：${JSON.stringify(res)}`)
    assert.equal(r.ledger.get(v.id).phase, 'done')

    const rows = emotionEvents(r.dataRoot)
    assert.equal(rows.length, 1, '一次结局只写一条情绪（D3）')
    assert.deepEqual(actorOf(rows[0]), { kind: 'system', component: 'skill-outcome' })
    const p = payloadOf(rows[0])
    assert.equal(p.label, '欣慰')
    assert.equal(p.valence, 0.5)
    assert.ok(p.reason.includes(v.id), `reason 应含任务 id：${p.reason}`)
    assert.ok(p.reason.includes(skillId.slice(0, 12)), `reason 应含技能短 id：${p.reason}`)
    assert.ok(p.reason.includes('在场技能'), `措辞不声称因果：${p.reason}`)
    assert.equal(r.emotion.get()?.label, '欣慰')
    assert.equal(r.emotion.verifyChain().ok, true)

    const facts = experienceFacts(r.dataRoot)
    assert.equal(facts.length, 1, '一次结局一条经验事实')
    const f = facts[0]
    assert.equal(f.subject, '我')
    assert.equal(f.predicate, '做过')
    assert.equal(f.confirmation_basis, 'verifier')
    assert.equal(f.provenance, 'inferred')
    assert.equal(f.retention_class, 'retirable')
    assert.equal(f.importance, 0.5)
    assert.equal(f.slot, '核对归档')
    assert.equal(f.body, '任务《核对归档》验收通过；在场技能：归档对账先以磁盘为基准')
    const events = factAssertedEvents(r.dataRoot)
    assert.equal(events.length, 1)
    assert.equal(events[0].actor_kind, 'system')
    const payload = JSON.parse(events[0].payload_json) as { derived_from_task_id?: string; outcome_seq?: number }
    assert.equal(payload.derived_from_task_id, v.id)
    const outcomes = r.ledger.outcomeEvents().filter((e) => e.taskId === v.id)
    assert.equal(payload.outcome_seq, outcomes[outcomes.length - 1].seq)
    assert.equal(r.memory.verifyChain().ok, true)
  } finally { r.dispose() }
})

test('OF-V2-2 task.reject 有在场技能 → skill-outcome 失落 + 失败经验事实', async () => {
  const r = makeOwnerMutateRig('voidia-v2-outcome-')
  try {
    const skillId = seedActiveSkill(r)
    const v = verifying(r)
    offerFor(r, skillId, v.id)
    const res = await r.mutate('task.reject', { taskId: v.id, reason: '数字对不上' })
    assert.equal(res.ok, true, `task.reject 必须成功：${JSON.stringify(res)}`)
    assert.equal(r.ledger.get(v.id).phase, 'active')
    assert.equal(r.ledger.get(v.id).lastRejection, '数字对不上')

    const rows = emotionEvents(r.dataRoot)
    assert.equal(rows.length, 1)
    assert.deepEqual(actorOf(rows[0]), { kind: 'system', component: 'skill-outcome' })
    const p = payloadOf(rows[0])
    assert.equal(p.label, '失落')
    assert.equal(p.valence, -0.35)
    assert.ok(p.reason.includes('数字对不上'), `reason 应含驳回理由：${p.reason}`)
    assert.ok(p.reason.includes(v.id), `reason 应含任务 id：${p.reason}`)

    const facts = experienceFacts(r.dataRoot)
    assert.equal(facts.length, 1)
    assert.equal(facts[0].body, '任务《核对归档》被驳回；在场技能：归档对账先以磁盘为基准')
    assert.equal(facts[0].confirmation_basis, 'verifier')
  } finally { r.dispose() }
})

test('OF-V2-3 无在场技能 → owner-feedback 被认可/受挫，不写经验事实', async () => {
  const r = makeOwnerMutateRig('voidia-v2-outcome-')
  try {
    const vAccept = verifying(r)
    const resA = await r.mutate('task.accept', { taskId: vAccept.id })
    assert.equal(resA.ok, true)
    const vReject = verifying(r)
    const resR = await r.mutate('task.reject', { taskId: vReject.id, reason: '数字对不上' })
    assert.equal(resR.ok, true)

    const rows = emotionEvents(r.dataRoot)
    assert.equal(rows.length, 2)
    assert.deepEqual(actorOf(rows[0]), { kind: 'system', component: 'owner-feedback' })
    assert.equal(payloadOf(rows[0]).label, '被认可')
    assert.equal(payloadOf(rows[0]).reason, `博士验收：任务 ${vAccept.id} 验收通过`)
    assert.deepEqual(actorOf(rows[1]), { kind: 'system', component: 'owner-feedback' })
    assert.equal(payloadOf(rows[1]).label, '受挫')
    assert.equal(payloadOf(rows[1]).reason, '博士否定：数字对不上')
    assert.equal(experienceFacts(r.dataRoot).length, 0, '无技能不写经验事实')
  } finally { r.dispose() }
})

test('OF-V2-4 情绪或记忆写入抛错/缺失 → 裁决仍成功，其余信号不受影响', async () => {
  const r = makeOwnerMutateRig('voidia-v2-outcome-')
  try {
    const skillId = seedActiveSkill(r)

    // 1) emotion.update 抛错：账本仍 done，经验事实照写
    const v1 = verifying(r)
    offerFor(r, skillId, v1.id)
    const brokenEmotion = { update(): never { throw new Error('emotion down') } } as unknown as EmotionStore
    const res1 = await r.mutate('task.accept', { taskId: v1.id }, { emotion: brokenEmotion })
    assert.equal(res1.ok, true, `情绪抛错不得拖垮裁决：${JSON.stringify(res1)}`)
    assert.equal(r.ledger.get(v1.id).phase, 'done')
    assert.equal(emotionEvents(r.dataRoot).length, 0, '情绪写入抛错被吞，不落库')
    assert.equal(experienceFacts(r.dataRoot).length, 1, '情绪失败不影响经验事实')

    // 2) memory.assertFact 抛错：账本仍 done，情绪照写
    const v2 = verifying(r)
    offerFor(r, skillId, v2.id)
    const brokenMemory = { assertFact(): string { throw new Error('memory down') } } as unknown as MemoryStore
    const res2 = await r.mutate('task.accept', { taskId: v2.id }, { memory: brokenMemory })
    assert.equal(res2.ok, true, `记忆抛错不得拖垮裁决：${JSON.stringify(res2)}`)
    assert.equal(r.ledger.get(v2.id).phase, 'done')
    assert.deepEqual(emotionEvents(r.dataRoot).map((row) => actorOf(row).component), ['skill-outcome'])

    // 3) emotion 缺省：账本仍 done
    const v3 = verifying(r)
    const res3 = await r.mutate('task.accept', { taskId: v3.id }, { emotion: undefined })
    assert.equal(res3.ok, true, '情绪句柄缺席不得拖垮裁决')
    assert.equal(r.ledger.get(v3.id).phase, 'done')
  } finally { r.dispose() }
})
