/**
 * R0 · B1 证据 runner 的离线失败测试/重放口径。
 * 只读历史证据；测试临时目录自清理，不向任何历史 SQLite / 日志写回。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeTmp } from '../support/tmp.ts'
// @ts-expect-error — plain .mjs runner library (d.mts is intentionally not a product API)
import { prepareRunPaths, summarizeNativeSession, summarizeSkillOffers, redactSecrets, assessPilotReport, warmStartFailed } from '../../scripts/lib/b1-evidence.mjs'

const EVIDENCE = 'C:/voidia-benchmark/b1-optical-20261215'

test('R0-T1 已存在的 run 输出目录必须拒绝覆盖；新 runId 才给新路径', () => {
  const t = makeTmp('voidia-r0-dir-')
  try {
    const root = join(t.dir, 'runs')
    mkdirSync(join(root, 'run-a'), { recursive: true })
    assert.throws(() => prepareRunPaths(root, 'run-a'), /already exists|RUN_DIR_EXISTS/i)
    const p = prepareRunPaths(root, 'run-b')
    assert.equal(p.runId, 'run-b')
    assert.equal(p.outDir, join(root, 'run-b'))
    assert.equal(p.dataRoot, join(root, 'run-b', 'data-root'))
    assert.equal(p.workspace, join(root, 'run-b', 'workspace'))
    assert.equal(existsSync(p.outDir), false, 'prepare 只算路径；建目录由调用者做')
    writeFileSync(join(root, 'owned-marker'), 'x')
    assert.equal(existsSync(join(root, 'owned-marker')), true)
  } finally { t.cleanup() }
})

test('R0-T2 离线复算历史 run1：28 attempt / 31 invocation / 5 error / 2 pipeDenial', (t) => {
  const db = join(EVIDENCE, 'run1-success', 'data-root', 'native-sessions', 'b1-optical-20261215.sqlite')
  if (!existsSync(db)) { t.skip('historical B1 evidence absent on this machine'); return }
  const s = summarizeNativeSession(db)
  assert.equal(s.attempts, 28)
  assert.equal(s.invocations, 31)
  assert.equal(s.observations, 31)
  assert.equal(s.outcomes.ok, 26)
  assert.equal(s.outcomes.error, 5)
  assert.equal(s.pipeDenials, 2)
  assert.equal(s.blocked.length, 0)
  assert.equal(s.businessOkFalse, 3, '命令 outcome=ok 但回执业务 ok=false 的次数')
})

test('R0-T3 离线复算历史 run2：32 attempt / 42 invocation / 7 error / 6 pipeDenial / blocked', (t) => {
  const db = join(EVIDENCE, 'run2-attempt-limit', 'data-root', 'native-sessions', 'b1-optical-20261215.sqlite')
  if (!existsSync(db)) { t.skip('historical B1 evidence absent on this machine'); return }
  const s = summarizeNativeSession(db)
  assert.equal(s.attempts, 32)
  assert.equal(s.invocations, 42)
  assert.equal(s.outcomes.ok, 35)
  assert.equal(s.outcomes.error, 7)
  assert.equal(s.pipeDenials, 6)
  assert.equal(s.blocked.length, 1)
  assert.equal(s.businessOkFalse, 7)
})

test('R0-T4 skill.offered 取现场 revision（run1 是 rev3，不是事后评价的 rev4）', (t) => {
  const db = join(EVIDENCE, 'run1-success', 'data-root', 'skills.sqlite')
  if (!existsSync(db)) { t.skip('historical B1 evidence absent on this machine'); return }
  const offers = summarizeSkillOffers(db, 'b1-optical-20261215')
  const zemax = offers.filter((x: { title: string }) => x.title.includes('zemax-cli'))
  assert.equal(zemax.length, 1)
  assert.equal(zemax[0].skillId, 'sk-75e77c85-3730-4753-8ec8-b099f1757e13')
  assert.equal(zemax[0].offerRevision, 3)
  assert.match(zemax[0].contentSha256, /^[0-9a-f]{64}$/)
})

test('R0-T5 脱敏必须去除 token / api_key / Bearer 值，但不碰普通文本', () => {
  const raw = 'x {"token":"SECRET-123","host":"127.0.0.1","api_key":"SECRET-789"} Authorization: Bearer SECRET-456 tail'
  const red = redactSecrets(raw)
  assert.equal(red.includes('SECRET-123'), false)
  assert.equal(red.includes('SECRET-789'), false)
  assert.equal(red.includes('SECRET-456'), false)
  assert.match(red, /\[REDACTED\]/)
  assert.match(red, /127\.0\.0\.1/)
  assert.equal(redactSecrets('普通说明 xyz'), '普通说明 xyz')
})

test('R0-T6 电子端退出 0 但无交付/任务 blocked/缺计时都必须判失败', () => {
  const base = {
    electronExitCode: 0, electronTimedOut: false,
    timing: { startedAt: '2026-12-15T00:00:00.000Z', finishedAt: '2026-12-15T00:00:01.000Z', electronStartMs: 1, warmStartMs: 1 },
    native: { attempts: 1, invocations: 1, completed: 1, blocked: [], outcomes: { ok: 1, error: 0 } },
    cleanup: { endpointAfterModel: false, endpointAfterRun: false },
  }
  const ok = assessPilotReport(base, { resultExists: true, reportExists: true })
  assert.equal(ok.ok, true, '基线评审应通过')
  const noFiles = assessPilotReport(base, { resultExists: false, reportExists: false })
  assert.equal(noFiles.ok, false)
  assert.ok(noFiles.failures.includes('missing_result'))
  assert.ok(noFiles.failures.includes('missing_report'))
  const blocked = assessPilotReport({ ...base, native: { ...base.native, blocked: [{ reason: 'attempt limit' }] } }, { resultExists: true, reportExists: true })
  assert.equal(blocked.ok, false)
  assert.ok(blocked.failures.includes('turn_blocked'))
  const noTiming = assessPilotReport({ ...base, timing: { startedAt: base.timing.startedAt } }, { resultExists: true, reportExists: true })
  assert.equal(noTiming.ok, false)
  assert.ok(noTiming.failures.includes('missing_timing'))
})

test('R0-T7 预热返回非零或非 JSON/ok=false 时必须视为 runner 失败', () => {
  assert.equal(warmStartFailed({ status: 1, ok: false }), true)
  assert.equal(warmStartFailed({ status: 0, ok: false }), true)
  assert.equal(warmStartFailed({ status: 0, ok: true }), false)
  assert.equal(warmStartFailed({ status: null, ok: false }), true)
})
