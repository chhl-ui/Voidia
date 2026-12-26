import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { AuditLog } from '../../src/audit/index.ts'
import { chainHash, verifyChainRows, ZERO_HASH } from '../../src/chain/index.ts'
import { openCoreDb } from '../../src/core/init.ts'
import { assertStartupSafe, startupCheck } from '../../src/core/startup-check.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { makeTmp } from '../support/tmp.ts'

const owner = { kind: 'owner' } as const

function fixture() {
  const tmp = makeTmp('voidia-event-stream-')
  const db = openCoreDb(tmp.db())
  const ledger = Ledger.fromDb(db)
  const audit = AuditLog.fromDb(db)
  const task = ledger.create(owner, { title: 'T', objective: 'O', acceptance: { kind: 'owner-confirm' } })
  ledger.activate(owner, task)
  audit.append(owner, { kind: 'grant.issued', grantId: 'g', subject: 's', capability: 'tool:x', expiresAt: null })
  audit.append(owner, { kind: 'grant.revoked', grantId: 'g', reason: 'expired' })
  return { db, ledger, audit, path: tmp.db(), cleanup: () => tmp.cleanup(ledger, audit, db) }
}

test('按迭代器实读条数计数，断链处立即关闭游标', () => {
  let closed = 0
  function* events(broken: boolean) {
    try {
      const hash = chainHash(ZERO_HASH, { seq: 1 })
      yield { seq: 1, prev_hash: ZERO_HASH, hash }
      yield { seq: 2, prev_hash: hash, hash: broken ? 'bad' : chainHash(hash, { seq: 2 }) }
      if (broken) assert.fail('不应继续读取断链后的事件')
    } finally { closed++ }
  }
  const fields = (row: { seq: number }) => ({ seq: row.seq })
  assert.deepEqual(verifyChainRows(events(false), fields), { ok: true, events: 2 })
  assert.deepEqual(verifyChainRows(events(true), fields), { ok: false, brokenAtSeq: 2 })
  assert.equal(closed, 2)
})

test('K5 同时报告两条链的 JSON 损坏位置，与单库验链一致，拒绝读写启动', () => {
  const f = fixture()
  try {
    f.db.exec(`
      UPDATE ledger_events SET actor_json = '{"private":' WHERE seq = 2;
      UPDATE audit_events SET payload_json = '{"private":' WHERE seq = 1;
    `)
    const result = startupCheck(f.path)
    assert.equal(result.mode, 'read-only')
    assert.deepEqual(result.ledger, { ok: false, brokenAtSeq: 2 })
    assert.deepEqual(result.audit, { ok: false, brokenAtSeq: 1 })
    assert.deepEqual(f.ledger.verifyChain(), result.ledger)
    assert.deepEqual(f.audit.verifyChain(), result.audit)
    assert.throws(() => assertStartupSafe(f.path), /ledger_events.*seq 2.*audit_events.*seq 1/)
    assert.doesNotMatch(result.problems.join(' '), /private/)
  } finally { f.cleanup() }
})

test('K1 任务重建遇到后段篡改，回滚已回放的前缀并保留原状态', () => {
  const f = fixture()
  try {
    const before = f.ledger.list()
    f.db.exec("UPDATE ledger_events SET kind = 'task.cancelled' WHERE seq = 2")
    assert.throws(() => f.ledger.rebuildProjections(), { code: 'CHAIN_BROKEN', message: /seq 2/ })
    assert.deepEqual(f.ledger.list(), before)
    assert.equal(f.db.isTransaction, false)
  } finally { f.cleanup() }
})

test('K4 撤销事件损坏时重建回滚，已撤销的授权保持失效', () => {
  const f = fixture()
  try {
    const before = f.audit.listGrants()
    assert.notEqual(before[0].revokedAt, null)
    f.db.exec(`UPDATE audit_events SET payload_json = '{"grantId":"other","reason":"expired"}' WHERE seq = 2`)
    assert.throws(() => f.audit.rebuildProjections(), { code: 'CHAIN_BROKEN', message: /seq 2/ })
    assert.deepEqual(f.audit.listGrants(), before)
    assert.equal(f.db.isTransaction, false)
  } finally { f.cleanup() }
})

test('K5 双链完好但撤销、审批消费或会话释放状态过期时拒绝启动，不自动改库', () => {
  const f = fixture()
  try {
    const actor = { kind: 'system', component: 'authority' } as const
    f.audit.registerSession(actor, { sessionId: 's', kind: 'primary', roots: ['private-root'] })
    f.audit.append(owner, {
      kind: 'approval.decided', callId: 'c', sessionId: 's', tool: 'x',
      capabilities: ['tool:x'], outcome: 'allowed-once',
    })
    assert.equal(f.audit.consumeOnce(actor, 'c'), true)
    f.audit.releaseSession(actor, 's')
    assert.equal(startupCheck(f.path).mode, 'normal')
    const events = f.audit.exportDoc()
    for (const [table, change] of [
      ['audit_grants', 'revoked_at = NULL'],
      ['audit_once', 'consumed = 0'],
      ['audit_sessions', 'released_at_ms = NULL'],
    ]) {
      f.db.exec(`UPDATE ${table} SET ${change}`)
      const result = startupCheck(f.path)
      assert.equal(result.audit.ok, true)
      assert.equal(result.ledger.ok, true)
      assert.equal(result.mode, 'read-only', table)
      assert.match(result.problems.join(' '), new RegExp(table))
      assert.doesNotMatch(result.problems.join(' '), /private-root/)
      assert.throws(() => assertStartupSafe(f.path), new RegExp(table))
      f.audit.rebuildProjections()
      assert.equal(startupCheck(f.path).mode, 'normal')
    }
    assert.deepEqual(f.audit.exportDoc(), events)
  } finally { f.cleanup() }
})

test('K5 识别授权投影多行与缺行，旧库缺 session_id/origin 的全局授权仍可读', () => {
  const f = fixture()
  try {
    f.db.exec('ALTER TABLE audit_grants DROP COLUMN session_id')
    f.db.exec('ALTER TABLE audit_grants DROP COLUMN origin')
    assert.equal(startupCheck(f.path).mode, 'normal')
    assert.equal(f.db.prepare("SELECT 1 FROM pragma_table_info('audit_grants') WHERE name = 'session_id'").get(), undefined)
    assert.equal(f.db.prepare("SELECT 1 FROM pragma_table_info('audit_grants') WHERE name = 'origin'").get(), undefined)
    f.db.exec("INSERT INTO audit_grants VALUES ('extra','s','tool:x',NULL,1,NULL,NULL)")
    assert.equal(startupCheck(f.path).mode, 'read-only')
    f.db.exec('DELETE FROM audit_grants')
    assert.equal(startupCheck(f.path).mode, 'read-only')
  } finally { f.cleanup() }
})

test('K5 已有记录无法按顺序回放时保留验链结果，报告首个冲突序号', () => {
  const f = fixture()
  try {
    // 模拟一次投影丢失后旧版本又写入同一 grantId，事件单独验链仍通过。
    f.db.exec('DELETE FROM audit_grants')
    f.audit.append(owner, { kind: 'grant.issued', grantId: 'g', subject: 's', capability: 'tool:y', expiresAt: null })
    const result = startupCheck(f.path)
    assert.deepEqual(result.audit, { ok: true, events: 3 })
    assert.equal(result.mode, 'read-only')
    assert.match(result.problems.join(' '), /audit_events.*seq 3/)
  } finally { f.cleanup() }
})

test('K5 检测全部 7 张 K1 投影表篡改（哈希链完好），拒绝启动且不改源库', () => {
  const f = fixture()
  try {
    const task = f.ledger.list()[0]!
    const artifact = `${f.path}.artifact`
    f.ledger.bindSession(owner, task, 'sess-k5')
    f.ledger.beginStep(owner, task.id, { stepNo: 1, name: 'step-1', idempotent: true })
    f.ledger.endStep(owner, task.id, 1, { status: 'succeeded', outputRef: 'ok' })
    f.ledger.saveRelayCheckpoint(task.id, {
      trigger: 'owner-manual',
      hardConstraints: ['keep-safe'],
      completedMilestones: ['m1'],
      artifacts: [],
      tombstones: [],
      nextAction: 'next',
    })
    f.ledger.recordWorkspaceSnapshot(task.id, {
      stepNo: 1,
      backend: 'file-cas',
      kind: 'pre-write',
      toolName: 'write',
      ref: 'ref-1',
      workspaceHash: 'a'.repeat(64),
      affectedPaths: ['a.txt'],
    })
    f.ledger.markStepIrreversible(task.id, {
      stepNo: 1,
      toolName: 'pwsh',
      actionSummary: 'sent external ping',
      capabilities: ['net:example.com'],
    })
    writeFileSync(artifact, 'evidence', 'utf8')
    const cur = f.ledger.get(task.id)
    f.ledger.addEvidence(owner, cur, {
      artifactPath: artifact,
      producedBy: 'test',
      repro: { stage: 'chart', command: 'node run.js', seed: 7 },
    })

    // Rebuild projections resets task_irreversible_actions AUTOINCREMENT sequence; must remain normal.
    f.ledger.rebuildProjections()
    assert.equal(startupCheck(f.path).mode, 'normal')

    // Reorder JSON keys in tasks/evidence — semantic compare MUST accept it.
    f.db.exec(`UPDATE tasks SET budget_json = '{"maxRounds":5,"maxCostUsd":1}' WHERE task_id = '${task.id}'`)
    const tamperedBudget = startupCheck(f.path)
    assert.equal(tamperedBudget.mode, 'read-only', 'budget mismatch must fail')
    f.ledger.rebuildProjections()

    // Now set real budget with reverse key order in source DB projection vs canonical/insertion order.
    const tNow = f.ledger.get(task.id)
    f.ledger.setBudget(tNow, { maxCostUsd: 2, maxRounds: 5 })
    f.db.exec(`UPDATE tasks SET budget_json = '{"maxRounds":5,"maxCostUsd":2}' WHERE task_id = '${task.id}'`)
    f.db.exec(`UPDATE evidence SET repro_json = '{"seed":7,"command":"node run.js","stage":"chart"}' WHERE task_id = '${task.id}'`)
    assert.equal(startupCheck(f.path).mode, 'normal', 'key-order difference alone must pass semantic compare')

    // Tamper each of the 7 projection tables one by one while hash chain stays intact.
    const cases: Array<[string, string]> = [
      ['tasks', `UPDATE tasks SET phase = 'done' WHERE task_id = '${task.id}'`],
      ['tasks', `UPDATE tasks SET budget_json = '{"maxRounds":99}' WHERE task_id = '${task.id}'`],
      ['tasks', `UPDATE tasks SET usage_json = '{"costUsd":9,"rounds":0,"ms":0}' WHERE task_id = '${task.id}'`],
      ['task_steps', `UPDATE task_steps SET status = 'failed' WHERE task_id = '${task.id}'`],
      ['task_bindings', `UPDATE task_bindings SET session_id = 'hijacked' WHERE task_id = '${task.id}'`],
      ['evidence', `UPDATE evidence SET sha256 = '${'f'.repeat(64)}' WHERE task_id = '${task.id}'`],
      ['task_checkpoints', `UPDATE task_checkpoints SET next_action = 'evil' WHERE task_id = '${task.id}'`],
      ['task_snapshots', `UPDATE task_snapshots SET workspace_hash = '${'0'.repeat(64)}' WHERE task_id = '${task.id}'`],
      ['task_irreversible_actions', `UPDATE task_irreversible_actions SET tool_name = 'tampered' WHERE task_id = '${task.id}'`],
    ]
    const ledgerEventsBefore = f.ledger.exportDoc()
    for (const [table, sql] of cases) {
      f.db.exec(sql)
      const res = startupCheck(f.path)
      assert.equal(res.ledger.ok, true, `${table}: chain must stay ok`)
      assert.equal(res.mode, 'read-only', `${table}: tampered projection must return read-only`)
      assert.match(res.problems.join(' '), new RegExp(table), `${table}: diagnostic must name table`)
      f.ledger.rebuildProjections()
      assert.equal(startupCheck(f.path).mode, 'normal', `${table}: normal after rebuild`)
    }
    assert.deepEqual(f.ledger.exportDoc(), ledgerEventsBefore)
  } finally { f.cleanup() }
})
