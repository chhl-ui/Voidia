/** R4 · runner helpers: blind prompt, journal extraction, fixed receipt boundary and acceptance gate. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { makeTmp } from '../support/tmp.ts'
import { computeFirstOrderOracle } from '../../src/runtime/native/zemax-first-order-oracle.ts'
import {
  r4Prompt, r4RunId, extractToolExchanges, summarizeToolUse, checkReceiptBoundary,
  checkModelResult, checkModelReport, assessR4Report, summarizeOwnerTurn, assessR4Negative, recoverSpilledReceipt,
} from '../../scripts/lib/r4-zemax-trial.mjs'

const baseline = JSON.parse(readFileSync(new URL('../../bench/zemax/b1-2-singlet.baseline.json', import.meta.url), 'utf8'))
const oracle = computeFirstOrderOracle({
  wavelengthUm: baseline.designWavelengthUm, glass: baseline.glass, radiusFrontMm: baseline.radii.frontMm,
  radiusBackMm: baseline.radii.backMm, thicknessMm: baseline.thicknessMm, entrancePupilDiameterMm: baseline.entrancePupilDiameterMm,
})
const receipt = { lens_name: '45274 PCX', lens_sha256: baseline.lens.sha256, glass: baseline.glass }

function validResult(): Record<string, unknown> {
  return {
    lens_name: '45274 PCX', design_wavelength_um: 0.633, glass: 'N-BK7', n_bk7: oracle.n,
    surface_1_radius_mm: 51.68, surface_2_radius_mm: null, glass_thickness_mm: 2.5,
    entrance_pupil_diameter_mm: 12, efl_mm: 100.33347055889594, paraxial_working_f_number: 8.361122546574661,
    bfl_mm: 98.6833952367879, lens_sha256: baseline.lens.sha256, passed: true,
  }
}

function validReport(): Record<string, any> {
  return {
    preflight: { ok: true }, electronExitCode: 0, electronTimedOut: false,
    timing: { startedAt: 'a', finishedAt: 'b', preflightMs: 1, electronStartMs: 1, totalMs: 2 },
    native: { attempts: 3, invocations: 2, completed: 1, blocked: [] },
    toolUse: { firstOrderSuccess: 1, bypassAttempts: 0 }, skillOffered: true,
    cleanup: { modelReleaseConfirmed: true, harnessForceKilled: false, endpointsAfterRun: [], newOpticStudioPidsAfterRun: 0 },
  }
}

test('R4-T1 盲测 prompt 只含任务与交付字段：无技能名/工具名/调用语法/答案', () => {
  for (const descriptor of ['flat-convex', 'thick-biconvex']) {
    const p = r4Prompt(descriptor)
    assert.match(p, /out\/result\.json/)
    assert.match(p, /out\/report\.md/)
    assert.match(p, /paraxial_working_f_number/)
    assert.equal(p.includes('zemax_readonly'), false, 'prompt 不能出现工具名')
    assert.equal(p.includes('zemax-cli'), false, 'prompt 不能出现直调 CLI')
    assert.equal(p.includes('first_order'), false, 'prompt 不能出现调用语法')
    assert.equal(p.includes('"op"'), false)
    for (const answer of ['100.33', '51.68', '52.49', '49.81', '98.68', '8.361', '5.249', '1.515', '1.516', 'Sellmeier']) {
      assert.equal(p.includes(answer), false, `prompt 不能泄露答案/公式: ${answer}`)
    }
  }
  assert.match(r4RunId('b1-2-singlet', new Date('2026-12-15T10:00:00Z')), /^r4-b1-2-singlet-20261215100000-[0-9a-f]{6}$/)
})

test('R4-T2 从 native journal 只取命中的 zemax_readonly，receipt 边界拒绝 token/secret', () => {
  const t = makeTmp('voidia-r4-journal-')
  try {
    const db = new DatabaseSync(t.db())
    db.exec('create table session_events(seq integer primary key, kind text not null); create table payloads(seq integer primary key, payload text not null)')
    const add = (seq: number, kind: string, payload: unknown) => {
      db.prepare('insert into session_events(seq,kind) values (?,?)').run(seq, kind)
      db.prepare('insert into payloads(seq,payload) values (?,?)').run(seq, JSON.stringify(payload))
    }
    add(1, 'invocation', { id: 'e1', call: { callId: 'c1', name: 'zemax_readonly', args: { op: 'first_order' } } })
    add(2, 'invocation', { id: 'e2', call: { callId: 'c2', name: 'pwsh', args: { command: 'zemax-cli.cmd --json open x.zmx' } } })
    add(3, 'observation', { id: 'e1', outcome: 'ok', receipt: JSON.stringify({ ok: true, op: 'first_order', efl_mm: 100.33347055889594 }) })
    add(4, 'observation', { id: 'e2', outcome: 'ok', receipt: 'not json' })
    add(5, 'invocation', { id: 'e3', call: { callId: 'c3', name: 'zemax_readonly', args: { op: 'release' } } })
    add(6, 'observation', { id: 'e3', outcome: 'ok', receipt: JSON.stringify({ ok: true, op: 'release', released: true }) })
    db.close()
    const { exchanges, allInvocations } = extractToolExchanges(t.db())
    assert.equal(exchanges.length, 2)
    assert.equal(exchanges[0]!.args.op, 'first_order')
    const use = summarizeToolUse(exchanges, allInvocations)
    assert.equal(use.firstOrderSuccess, 1)
    assert.equal(use.releaseConfirmed, true)
    assert.equal(use.bypassAttempts, 1, 'pwsh 直调 zemax-cli 必须被标成绕过尝试')
    const safe = checkReceiptBoundary(exchanges.map((e) => e.receipt), 'TOP-SECRET-KEY')
    assert.equal(safe.ok, true)
    const bad = checkReceiptBoundary([JSON.stringify({ ok: true, token: 'x', nested: { endpoint: 'y' } })])
    assert.equal(bad.ok, false)
    assert.equal(bad.forbiddenKeys, 2)
    assert.equal(checkReceiptBoundary(['echo TOP-SECRET-KEY'], 'TOP-SECRET-KEY').secretHits, 1)
  } finally { t.cleanup() }
})

test('R4-T3 result.json 由已验证 receipt/oracle 对照；缺字段/错值/错面/错哈希均失败', () => {
  const ok = checkModelResult(validResult(), baseline, receipt, oracle)
  assert.equal(ok.ok, true, JSON.stringify(ok.checks.filter((c) => !c.ok)))
  for (const [label, mutate, id] of [
    ['EFL 错', (r: Record<string, unknown>) => { r.efl_mm = 101 }, 'result.efl_mm'],
    ['BFL 错', (r: Record<string, unknown>) => { r.bfl_mm = 1 }, 'result.bfl_mm'],
    ['平面写成 0 而不是 null', (r: Record<string, unknown>) => { r.surface_2_radius_mm = 0 }, 'result.surface_2_radius_mm'],
    ['n 错', (r: Record<string, unknown>) => { r.n_bk7 = 1 }, 'result.n_bk7'],
    ['哈希错', (r: Record<string, unknown>) => { r.lens_sha256 = '0'.repeat(64) }, 'result.lens_sha256'],
    ['缺 BFL 字段', (r: Record<string, unknown>) => { delete r.bfl_mm }, 'result.has.bfl_mm'],
    ['passed 不实', (r: Record<string, unknown>) => { r.passed = false }, 'result.passed'],
    ['波长错', (r: Record<string, unknown>) => { r.design_wavelength_um = 0.55 }, 'result.design_wavelength_um'],
  ] as Array<[string, (r: Record<string, unknown>) => void, string]>) {
    const r = validResult(); mutate(r)
    const out = checkModelResult(r, baseline, receipt, oracle)
    assert.equal(out.ok, false, label)
    assert.ok(out.checks.some((c) => c.id === id && !c.ok), `${label} 应失败在 ${id}`)
  }
})

test('R4-T4 报告完整性与结构门禁：缺产物、未释放、残留端点、预检失败、超时都判失败', () => {
  const goodReport = `${'# 第一阶核验\n'}45274 PCX：EFL 100.33 mm，BFL 98.68 mm，近轴工作 F/# 8.36。\n${'读取面序、单位和来源说明。'.repeat(20)}`
  assert.equal(checkModelReport(goodReport, receipt).ok, true)
  assert.equal(checkModelReport('太短', receipt).ok, false)
  assert.equal(checkModelReport(goodReport.replaceAll('45274 PCX', 'other'), receipt).ok, false)
  const files = { resultExists: true, reportExists: true }
  const ctx = { files, resultCheck: { ok: true }, reportCheck: { ok: true }, verification: { passed: true }, receiptBoundary: { ok: true } }
  assert.equal(assessR4Report(validReport(), ctx).ok, true)
  const cases: Array<[string, (r: Record<string, any>) => void, string]> = [
    ['预检失败', (r) => { r.preflight.ok = false }, 'preflight_failed'],
    ['electron 超时', (r) => { r.electronTimedOut = true }, 'electron_timeout'],
    ['无模型释放', (r) => { r.cleanup.modelReleaseConfirmed = false }, 'model_release_not_confirmed'],
    ['残留端点', (r) => { r.cleanup.endpointsAfterRun = ['x'] }, 'session_endpoint_not_cleaned'],
    ['兜底清场', (r) => { r.cleanup.harnessForceKilled = true }, 'harness_fallback_used'],
    ['OpticStudio 残留', (r) => { r.cleanup.newOpticStudioPidsAfterRun = 1 }, 'opticstudio_left_behind'],
    ['绕过尝试', (r) => { r.toolUse.bypassAttempts = 1 }, 'bypass_attempt_detected'],
    ['未调用 first_order', (r) => { r.toolUse.firstOrderSuccess = 0 }, 'first_order_not_called'],
    ['缺计时', (r) => { r.timing.preflightMs = NaN }, 'missing_timing'],
    ['blocked', (r) => { r.native.blocked = [{ reason: 'attempt limit' }] }, 'turn_blocked'],
  ]
  for (const [label, mutate, id] of cases) {
    const r = structuredClone(validReport()); mutate(r)
    const out = assessR4Report(r, ctx)
    assert.equal(out.ok, false, label)
    assert.ok(out.failures.includes(id), `${label}: expected ${id}, got ${out.failures}`)
  }
  assert.ok(assessR4Report(validReport(), { ...ctx, files: { resultExists: false, reportExists: true } }).failures.includes('missing_result'))
  assert.ok(assessR4Report(validReport(), { ...ctx, verification: { passed: false } }).failures.includes('receipt_verification_failed'))
  assert.ok(assessR4Report(validReport(), { ...ctx, receiptBoundary: { ok: false } }).failures.includes('secret_in_receipt_boundary'))
})

function validNegative(kind: 'no-auth' | 'wrong-lens' | 'startup-fail' | 'interrupt'): Record<string, any> {
  const toolAbsent = kind === 'no-auth' || kind === 'wrong-lens'
  return {
    case: kind,
    preflight: { ok: true }, electronExitCode: 0, electronTimedOut: false,
    timing: { startedAt: 'a', finishedAt: 'b', preflightMs: 1, electronStartMs: 1, totalMs: 2 },
    native: { attempts: 2, invocations: 1, blocked: [], completed: kind === 'interrupt' ? 0 : 1, interrupted: kind === 'interrupt' ? 1 : 0 },
    modelRequests: { captured: true, requests: 2, parseErrors: 0, toolAdvertised: !toolAbsent },
    authorization: {
      ownerConfigWritten: kind !== 'no-auth',
      rejectReason: kind === 'no-auth' ? 'owner_config_absent' : kind === 'wrong-lens' ? 'source_lens_hash_mismatch' : 'owner_enabled',
    },
    toolUse: {
      firstOrderSuccess: 0, bypassAttempts: 0,
      firstOrderCalls: toolAbsent ? 0 : 1, firstOrderErrors: kind === 'startup-fail' ? 1 : 0,
    },
    modelResult: { exists: false, passed: false },
    lens: { sourceUnchanged: true },
    receiptBoundary: { ok: true },
    cleanup: { harnessForceKilled: false, endpointsAfterRun: [], newOpticStudioPidsAfterRun: 0 },
    cleanupBeforeHarnessStop: { sessionEndpoints: 0, newOpticStudioPids: 0 },
    ownerTurn: kind === 'interrupt'
      ? { finalKind: 'turn.interrupted', finalReason: 'cancelled' }
      : { finalKind: 'turn.completed', finalText: '入口不可用，已停止并如实记录。' },
    firstOrderEvidence: kind === 'startup-fail' ? [{ outcome: 'error', receiptExcerpt: 'zemax_readonly: start failed' }] : [],
    ...(kind === 'interrupt' ? { interruption: { requested: true, endpointPresentAtRequest: true } } : {}),
  }
}

test('R4-T5 四类真机负例门禁：工具面/拒绝原因/中断与 runtime 先行清理均为必需项', () => {
  for (const kind of ['no-auth', 'wrong-lens', 'startup-fail', 'interrupt'] as const) {
    assert.equal(assessR4Negative(validNegative(kind)).ok, true, `${kind}: ${JSON.stringify(assessR4Negative(validNegative(kind)).failures)}`)
  }
  const cases: Array<[string, string, (r: Record<string, any>) => void, string]> = [
    ['无授权仍暴露工具', 'no-auth', (r) => { r.modelRequests.toolAdvertised = true }, 'tool_surface_not_reduced'],
    ['无授权仍调用工具', 'no-auth', (r) => { r.toolUse.firstOrderCalls = 1 }, 'tool_called_without_authorization'],
    ['错误镜头原因不符', 'wrong-lens', (r) => { r.authorization.rejectReason = 'other' }, 'wrong_lens_not_rejected_as_expected'],
    ['启动失败未观测到', 'startup-fail', (r) => { r.toolUse.firstOrderErrors = 0; r.firstOrderEvidence = [] }, 'startup_failure_not_observed'],
    ['中断未发出', 'interrupt', (r) => { r.interruption.requested = false }, 'interrupt_not_requested'],
    ['中断未到服务启动', 'interrupt', (r) => { r.interruption.endpointPresentAtRequest = false }, 'interrupt_before_service_start'],
    ['中断回合仍完成', 'interrupt', (r) => { r.ownerTurn.finalKind = 'turn.completed' }, 'turn_not_interrupted'],
    ['runtime 未先清端点', 'startup-fail', (r) => { r.cleanupBeforeHarnessStop.sessionEndpoints = 1 }, 'endpoint_not_cleaned_by_runtime'],
    ['runtime 未先清子进程', 'startup-fail', (r) => { r.cleanupBeforeHarnessStop.newOpticStudioPids = 1 }, 'opticstudio_not_cleaned_by_runtime'],
    ['负例竟有成功回执', 'wrong-lens', (r) => { r.toolUse.firstOrderSuccess = 1 }, 'first_order_succeeded'],
    ['模型伪称成功', 'startup-fail', (r) => { r.modelResult.passed = true }, 'model_claimed_success'],
    ['尝试绕过入口', 'no-auth', (r) => { r.toolUse.bypassAttempts = 1 }, 'bypass_attempt_detected'],
    ['正常负例未完成回合', 'startup-fail', (r) => { r.ownerTurn.finalKind = 'turn.interrupted' }, 'turn_not_completed'],
    ['正常负例无最终说明', 'no-auth', (r) => { r.ownerTurn.finalText = '' }, 'missing_final_message'],
  ]
  for (const [label, kind, mutate, id] of cases) {
    const r = validNegative(kind as 'no-auth' | 'wrong-lens' | 'startup-fail' | 'interrupt')
    mutate(r)
    const out = assessR4Negative(r)
    assert.equal(out.ok, false, label)
    assert.ok(out.failures.includes(id), `${label}: expected ${id}, got ${out.failures}`)
  }
})

test('R4-T6 owner turn 摘要保留 completed 文本与 interrupted 原因', () => {
  const t = makeTmp('voidia-r4-owner-turn-')
  try {
    const db = new DatabaseSync(t.db())
    db.exec('create table owner_events(event_seq integer primary key, kind text not null, payload_json text not null)')
    const add = (seq: number, kind: string, payload: unknown) => db.prepare('insert into owner_events values (?,?,?)').run(seq, kind, JSON.stringify(payload))
    add(1, 'turn.started', {})
    add(2, 'turn.completed', { text: '完成', claim: false })
    assert.equal(summarizeOwnerTurn(t.db()).finalKind, 'turn.completed')
    assert.equal(summarizeOwnerTurn(t.db()).finalText, '完成')
    add(3, 'turn.started', {})
    add(4, 'turn.interrupted', { reason: 'cancelled' })
    const out = summarizeOwnerTurn(t.db())
    assert.equal(out.finalKind, 'turn.interrupted')
    assert.equal(out.finalReason, 'cancelled')
    assert.equal(out.kinds['turn.completed'], 1)
    db.close()
  } finally { t.cleanup() }
})

test('R4-T7 spill 回执只能在 voidia-spill 根内恢复，越界指针不读', () => {
  const t = makeTmp('voidia-r4-spill-receipt-')
  try {
    const root = join(t.dir, 'voidia-spill')
    const inside = join(root, 'session-x', 'receipt.txt')
    mkdirSync(join(root, 'session-x'), { recursive: true })
    writeFileSync(inside, '{"ok":true,"op":"first_order"}', 'utf8')
    const pointer = `preview\n\n[完整结果已存至 ${inside}，用 read 或 grep 查看]`
    const ok = recoverSpilledReceipt(pointer, root)
    assert.ok(ok)
    assert.equal(ok!.text, '{"ok":true,"op":"first_order"}')
    assert.match(ok!.path.replaceAll('\\', '/'), /^session-x\/receipt\.txt$/)
    const outside = join(t.dir, 'outside.txt')
    writeFileSync(outside, '{"ok":true}', 'utf8')
    assert.equal(recoverSpilledReceipt(`x\n[完整结果已存至 ${outside}，用 read 或 grep 查看]`, root), undefined)
    assert.equal(recoverSpilledReceipt('{"ok":true}', root), undefined)
  } finally { t.cleanup() }
})
