/** R1 · owner-enabled Zemax typed read-only bridge: auth, arg shape, hash, isolation, token redaction. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeTmp } from '../support/tmp.ts'
import {
  createZemaxReadonlyTool, loadZemaxReadonlyConfig, parseZemaxReadonlyConfig, readZemaxReadonlyConfig,
  type ZemaxCliRunner,
} from '../../src/runtime/native/zemax-readonly.ts'
import { startRuntime } from '../../src/runtime/start.ts'
import { runChat } from '../../src/cli/chat.ts'
import type { RuntimeContext as Context } from '../../src/runtime/boot/host-seam.ts'
import { scriptedLlmPlugin } from '../support/scripted-llm.ts'
import { readNativeTranscript } from '../support/native-journal.ts'

function sha(s: string): string { return createHash('sha256').update(s).digest('hex') }

/** Structured result of the fixed probe for the approved 2-Singlet sample. */
function probeResult(): Record<string, unknown> {
  return {
    schema: 'zemax-first-order-v2', lens_name: '45274 PCX', lens_units: 'Millimeters', length_unit: 'mm', wavelength_unit: 'um',
    design_wavelength_um: 0.633, design_wavelength_index: 1, wavelength_count: 1,
    wavelengths: [{ index: 1, um: 0.633, weight: 1 }],
    glass: 'N-BK7', materials: ['N-BK7'], surface_count: 5, lde_rows: 5,
    surfaces: [
      { index: 0, role: 'object', radius_mm: null, is_plane: true, thickness_mm: null, material: '', semi_diameter_mm: 0 },
      { index: 1, role: 'dummy', radius_mm: null, is_plane: true, thickness_mm: 5, material: '', semi_diameter_mm: 0 },
      { index: 2, role: 'lens_front', radius_mm: 51.68, is_plane: false, thickness_mm: 2.5, material: 'N-BK7', semi_diameter_mm: 7 },
      { index: 3, role: 'lens_back', radius_mm: null, is_plane: true, thickness_mm: 99.22366329435, material: '', semi_diameter_mm: 7 },
      { index: 4, role: 'image', radius_mm: null, is_plane: true, thickness_mm: null, material: '', semi_diameter_mm: 0.3281791401431 },
    ],
    prescription: {
      front_index: 2, back_index: 3, front_radius_mm: 51.68, back_radius_mm: null,
      front_is_plane: false, back_is_plane: true, glass_thickness_mm: 2.5, glass: 'N-BK7',
    },
    entrance_pupil: { aperture_type: 'EntrancePupilDiameter', aperture_value: 12, diameter_mm: 12 },
    entrance_pupil_diameter_mm: 12,
    first_order: {
      efl_mm: 100.33347055889594, paraxial_working_f_number: 8.361122546574661,
      real_working_f_number: 8.323832222190314, paraxial_image_height_mm: 0, paraxial_magnification: 0,
    },
    surface_1_radius_mm: 51.68, surface_2_radius_mm: null, surface_2_is_plane: true, glass_thickness_mm: 2.5,
    efl_mm: 100.33347055889594, paraxial_working_f_number: 8.361122546574661,
    real_working_f_number: 8.323832222190314, paraxial_image_height_mm: 0, paraxial_magnification: 0,
    aperture_type: 'EntrancePupilDiameter', aperture_value: 12,
    token: 'SECRET-TOKEN', endpoint: 'SECRET-ENDPOINT', script: 'SECRET-SCRIPT',
  }
}

function fixture() {
  const t = makeTmp('voidia-zemax-r1-')
  const dataRoot = join(t.dir, 'data')
  const workspace = join(t.dir, 'ws')
  const trusted = join(t.dir, 'trusted')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(trusted, { recursive: true })
  for (const f of ['python.exe', 'cli.py', 'probe.py']) writeFileSync(join(trusted, f), f, 'utf8')
  const lens = join(trusted, 'lens.zmx')
  writeFileSync(lens, 'LENS-A', 'utf8')
  const config = parseZemaxReadonlyConfig({
    version: 1, enabled: true,
    pythonExe: join(trusted, 'python.exe'), cliPath: join(trusted, 'cli.py'), probeScript: join(trusted, 'probe.py'),
    cliSha256: sha('cli.py'), probeSha256: sha('probe.py'),
    sourceLens: lens, lensSha256: sha('LENS-A'), idleTimeoutSec: 300,
  })
  return { t, dataRoot, workspace, trusted, lens, config }
}

async function makeFixture() {
  const f = fixture()
  const calls: string[][] = []
  let failFirstOrder = false
  const endpointFrom = (args: readonly string[]) => {
    const i = args.indexOf('--endpoint')
    return i >= 0 ? args[i + 1] : ''
  }
  const runCli = async (_file: string, args: readonly string[]) => {
    calls.push([...args])
    const ep = endpointFrom(args)
    const cmd = args.find((a) => ['start', 'first-order', 'stop', 'status'].includes(a)) ?? ''
    if (cmd === 'start') {
      mkdirSync(join(ep, '..'), { recursive: true })
      writeFileSync(ep, '{}', 'utf8')
      return { status: 0, stdout: JSON.stringify({ ok: true, reused: false }), stderr: '' }
    }
    if (cmd === 'first-order' && failFirstOrder) return { status: 1, stdout: '', stderr: 'token=SECRET-TOKEN failed' }
    if (cmd === 'first-order') {
      return { status: 0, stdout: JSON.stringify({ ok: true, result: probeResult() }), stderr: '' }
    }
    if (cmd === 'stop') { try { unlinkSync(ep) } catch { /* absent */ } return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' } }
    return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
  }
  const handle = createZemaxReadonlyTool({
    dataRoot: f.dataRoot, workspace: f.workspace, protectedRoots: () => [f.dataRoot],
    config: f.config, runCli, listOpticStudioPids: () => [],
  })
  return { ...f, handle, calls, setFailOpen: (v: boolean) => { failFirstOrder = v } }
}

test('R1-1 config 只从 owner dataRoot 读；disabled/坏 hash 不注册工具', () => {
  const f = fixture()
  try {
    assert.equal(loadZemaxReadonlyConfig(f.dataRoot), undefined)
    writeFileSync(join(f.dataRoot, 'zemax-readonly.config.json'), JSON.stringify({ ...f.config, enabled: false }))
    assert.equal(loadZemaxReadonlyConfig(f.dataRoot), undefined)
    writeFileSync(join(f.dataRoot, 'zemax-readonly.config.json'), JSON.stringify({ ...f.config, lensSha256: 'nope' }))
    assert.equal(loadZemaxReadonlyConfig(f.dataRoot), undefined)
    assert.match(readZemaxReadonlyConfig(f.dataRoot).error ?? '', /lensSha256/)
    writeFileSync(join(f.dataRoot, 'zemax-readonly.config.json'), JSON.stringify(f.config))
    assert.equal(loadZemaxReadonlyConfig(f.dataRoot)?.sourceLens, f.lens)
  } finally { f.t.cleanup() }
})

test('R1-2 模型只能传 op；script/path/write/endpoint 等参数在宿主调用前拒绝', async () => {
  const f = await makeFixture()
  try {
    for (const bad of [
      { op: 'first_order', script: 'evil.py' }, { op: 'first_order', path: 'x.zmx' }, { op: 'write' },
      { op: 'status', extra: 1 }, { op: 'release', endpoint: 'http://127.0.0.1:1' },
    ]) {
      const r = await f.handle.tool.execute(bad as Record<string, unknown>, { sessionId: 's1' })
      assert.equal(r.isError, true)
      assert.match(r.content, /only \{"op"/)
    }
    assert.equal(f.calls.length, 0, 'invalid args must not reach any host CLI')
  } finally { await f.handle.dispose(); f.t.cleanup() }
})

test('R1-3 first_order 用 owner 快照与固定 probe，不把 token/脚本/端点透传给模型', async () => {
  const f = await makeFixture()
  try {
    const r = await f.handle.tool.execute({ op: 'first_order' }, { sessionId: 's1' })
    assert.equal(r.isError, false)
    const out = JSON.parse(r.content)
    assert.equal(out.efl_mm, 100.33347055889594)
    assert.equal(out.sovereign, undefined)
    assert.equal(out.token, undefined)
    assert.equal(r.content.includes('SECRET'), false)
    const startCall = f.calls.find((a) => a.includes('start'))
    assert.ok(startCall)
    assert.ok(startCall.includes('--readonly'))
    const snapshotArg = startCall[startCall.indexOf('--readonly-snapshot') + 1]
    assert.ok(snapshotArg.includes(join('zemax-readonly', 'snapshots')))
    assert.equal(startCall[startCall.indexOf('--readonly-probe') + 1], f.config.probeScript)
    assert.ok(f.calls.some((a) => a.includes('first-order')))
    assert.equal(f.calls.some((a) => a.includes('open') || a.includes('run')), false, 'broker 不得用完整 CLI 的 open/run')
    assert.ok(f.calls.every((a) => a.includes('--endpoint')))
  } finally { await f.handle.dispose(); f.t.cleanup() }
})

test('R1-4 source lens 被替换/篡改后 first_order 拒绝且不调用宿主', async () => {
  const f = await makeFixture()
  try {
    writeFileSync(f.lens, 'TAMPERED', 'utf8')
    const r = await f.handle.tool.execute({ op: 'first_order' }, { sessionId: 's1' })
    assert.equal(r.isError, true)
    assert.match(r.content, /hash mismatch/)
    assert.equal(f.calls.length, 0)
  } finally { await f.handle.dispose(); f.t.cleanup() }
})

test('R1-5 CLI 失败信息中的 token 必须脱敏，不能进入模型回执', async () => {
  const f = await makeFixture()
  try {
    f.setFailOpen(true)
    const r = await f.handle.tool.execute({ op: 'first_order' }, { sessionId: 's1' })
    assert.equal(r.isError, true)
    assert.equal(r.content.includes('SECRET-TOKEN'), false)
    assert.match(r.content, /\[REDACTED\]/)
  } finally { await f.handle.dispose(); f.t.cleanup() }
})

test('R1-6 release/clearSession 只停当前会话私有的 endpoint', async () => {
  const f = await makeFixture()
  try {
    assert.equal(JSON.parse((await f.handle.tool.execute({ op: 'first_order' }, { sessionId: 'sA' })).content).ok, true)
    assert.equal(JSON.parse((await f.handle.tool.execute({ op: 'first_order' }, { sessionId: 'sB' })).content).ok, true)
    const startCalls = f.calls.filter((a) => a.includes('start'))
    assert.equal(startCalls.length, 2)
    const epA = startCalls[0][startCalls[0].indexOf('--endpoint') + 1]
    const epB = startCalls[1][startCalls[1].indexOf('--endpoint') + 1]
    assert.notEqual(epA, epB)
    await f.handle.tool.execute({ op: 'release' }, { sessionId: 'sA' })
    const stops = f.calls.filter((a) => a.includes('stop'))
    assert.equal(stops.length, 1)
    assert.equal(stops[0][stops[0].indexOf('--endpoint') + 1], epA)
    assert.equal(existsSync(epB), true, 'B 的私有守护不能被 A 的 release 清掉')
    await f.handle.clearSession('sB')
    assert.equal(existsSync(epB), false)
  } finally { await f.handle.dispose(); f.t.cleanup() }
})

function controlledFixture(mutateResult?: (result: Record<string, unknown>) => void, listPids?: () => number[]) {
  const f = fixture()
  const calls: string[][] = []
  const control = {
    failStartAfterPublish: false,
    failFirstOrder: false,
    hangFirstOrder: false,
    stopFailures: 0,
  }
  const endpointFrom = (args: readonly string[]) => {
    const i = args.indexOf('--endpoint')
    return i >= 0 ? args[i + 1] : ''
  }
  const runCli: ZemaxCliRunner = async (_file, args, opts) => {
    calls.push([...args])
    const ep = endpointFrom(args)
    const cmd = args.find((a) => ['start', 'first-order', 'stop', 'status'].includes(a)) ?? ''
    if (cmd === 'start') {
      mkdirSync(join(ep, '..'), { recursive: true })
      writeFileSync(ep, '{}', 'utf8')
      // A timed-out/aborted start can have published its endpoint already;
      // the bridge must still clean that endpoint up.
      if (control.failStartAfterPublish) throw Error('timeout')
      return { status: 0, stdout: JSON.stringify({ ok: true, reused: false }), stderr: '' }
    }
    if (cmd === 'first-order') {
      if (control.hangFirstOrder) {
        await new Promise<void>((_, reject) => {
          if (opts.signal?.aborted) { reject(Error('cancelled')); return }
          opts.signal?.addEventListener('abort', () => reject(Error('cancelled')), { once: true })
        })
      }
      if (control.failFirstOrder) return { status: 1, stdout: '', stderr: 'probe failed' }
      const result = probeResult()
      mutateResult?.(result)
      return { status: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' }
    }
    if (cmd === 'stop') {
      if (control.stopFailures > 0) {
        control.stopFailures--
        return { status: 1, stdout: '', stderr: 'stop refused' }
      }
      try { unlinkSync(ep) } catch { /* absent */ }
      return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
    return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
  }
  const handle = createZemaxReadonlyTool({
    dataRoot: f.dataRoot, workspace: f.workspace, protectedRoots: () => [f.dataRoot],
    config: f.config, runCli, listOpticStudioPids: listPids ?? (() => []),
  })
  return { ...f, handle, calls, control }
}

function endpointOf(call: readonly string[]): string {
  return call[call.indexOf('--endpoint') + 1]
}

test('R1-9 取消 first_order 只清理本会话实例，另一会话继续可用', async () => {
  const f = controlledFixture()
  try {
    assert.equal((await f.handle.tool.execute({ op: 'first_order' }, { sessionId: 'sB' })).isError, false)
    f.control.hangFirstOrder = true
    const abort = new AbortController()
    const pending = f.handle.tool.execute({ op: 'first_order' }, { sessionId: 'sA', signal: abort.signal })
    await new Promise((r) => setTimeout(r, 20))
    abort.abort()
    const r = await pending
    assert.equal(r.isError, true)
    assert.match(r.content, /cancelled/)
    const starts = f.calls.filter((a) => a.includes('start'))
    assert.equal(starts.length, 2)
    const epA = endpointOf(starts[1])
    const epB = endpointOf(starts[0])
    assert.notEqual(epA, epB)
    const stops = f.calls.filter((a) => a.includes('stop'))
    assert.deepEqual(stops.map(endpointOf), [epA], '只能停止被取消的 sA 私有端点')
    assert.equal(existsSync(epA), false)
    assert.equal(existsSync(epB), true, 'sB 的实例不能被取消的 sA 清掉')
    f.control.hangFirstOrder = false
    const rB = await f.handle.tool.execute({ op: 'first_order' }, { sessionId: 'sB' })
    assert.equal(rB.isError, false)
    assert.equal(f.calls.filter((a) => a.includes('start')).length, 2, 'sB 应复用原实例，不被 sA 的取消影响')
  } finally { await f.handle.dispose(); f.t.cleanup() }
})

test('R1-10 start 已发布端点后超时：保留首错、清理本会话，随后可重建', async () => {
  const f = controlledFixture()
  try {
    f.control.failStartAfterPublish = true
    const r = await f.handle.tool.execute({ op: 'first_order' }, { sessionId: 's1' })
    assert.equal(r.isError, true)
    assert.match(r.content, /timeout/)
    const start = f.calls.find((a) => a.includes('start'))
    assert.ok(start)
    const ep = endpointOf(start)
    assert.equal(f.calls.some((a) => a.includes('first-order')), false, '启动失败不得继续发数据请求')
    assert.ok(f.calls.some((a) => a.includes('stop') && endpointOf(a) === ep))
    assert.equal(existsSync(ep), false)
    f.control.failStartAfterPublish = false
    const second = await f.handle.tool.execute({ op: 'first_order' }, { sessionId: 's1' })
    assert.equal(second.isError, false, '清理确认成功后可重新开始本会话实例')
  } finally { await f.handle.dispose(); f.t.cleanup() }
})

test('R1-11 启动失败且清理失败：关闭入口、不新建实例，仍允许重试释放', async () => {
  const f = controlledFixture()
  try {
    f.control.failStartAfterPublish = true
    f.control.stopFailures = 1
    const r = await f.handle.tool.execute({ op: 'first_order' }, { sessionId: 's1' })
    assert.equal(r.isError, true)
    assert.match(r.content, /timeout/)
    assert.match(r.content, /cleanup failed/i)
    const start = f.calls.find((a) => a.includes('start'))
    assert.ok(start)
    const ep = endpointOf(start)
    assert.equal(existsSync(ep), true, '清理失败的端点仍归属本会话，等待重试')
    const status = JSON.parse((await f.handle.tool.execute({ op: 'status' }, { sessionId: 's1' })).content)
    assert.equal(status.closed, true)
    assert.equal(status.enabled, false)
    const callsBefore = f.calls.length
    const again = await f.handle.tool.execute({ op: 'first_order' }, { sessionId: 's1' })
    assert.equal(again.isError, true)
    assert.match(again.content, /closed/)
    assert.equal(f.calls.length, callsBefore, '关闭后不得再触达宿主 CLI/新起实例')
    await f.handle.clearSession('s1')
    assert.equal(existsSync(ep), false, '后续重试 stop 成功后才删除端点')
    assert.equal(f.calls.filter((a) => a.includes('start')).length, 1)
    const after = await f.handle.tool.execute({ op: 'first_order' }, { sessionId: 's2' })
    assert.equal(after.isError, true)
    assert.match(after.content, /closed/, '关闭后连新会话也不得绕过入口')
    assert.equal(f.calls.filter((a) => a.includes('start')).length, 1)
  } finally { await f.handle.dispose(); f.t.cleanup() }
})

test('R1-12 clearSession 失败保留归属，release 可重试确认清理', async () => {
  const f = controlledFixture()
  try {
    assert.equal((await f.handle.tool.execute({ op: 'first_order' }, { sessionId: 's1' })).isError, false)
    const start = f.calls.find((a) => a.includes('start'))
    assert.ok(start)
    const ep = endpointOf(start)
    f.control.stopFailures = 1
    await f.handle.clearSession('s1')
    assert.equal(existsSync(ep), true)
    const callsBefore = f.calls.length
    const closed = await f.handle.tool.execute({ op: 'first_order' }, { sessionId: 's1' })
    assert.equal(closed.isError, true)
    assert.match(closed.content, /closed/)
    assert.equal(f.calls.length, callsBefore)
    const released = JSON.parse((await f.handle.tool.execute({ op: 'release' }, { sessionId: 's1' })).content)
    assert.equal(released.ok, true)
    assert.equal(existsSync(ep), false)
    assert.equal(f.calls.filter((a) => a.includes('start')).length, 1)
  } finally { await f.handle.dispose(); f.t.cleanup() }
})

test('R3-T6 探针结果错置/缺字段/错单位/面序不符时宿主明确失败，不把坏数据当成功回执', async () => {
  const mutations: Array<[string, (r: Record<string, unknown>) => void]> = [
    ['缺 efl', (r) => { delete (r.first_order as Record<string, unknown>).efl_mm }],
    ['错置 F# 与 EFL', (r) => {
      const fo = r.first_order as Record<string, unknown>
      fo.efl_mm = 8.361122546574661; fo.paraxial_working_f_number = 100.33347055889594
    }],
    ['错单位', (r) => { r.length_unit = 'in'; r.lens_units = 'Inches' }],
    ['错面序', (r) => { const s = r.surfaces as unknown[]; const t = s[2]; s[2] = s[3]; s[3] = t }],
    ['缺 surfaces', (r) => { delete r.surfaces }],
  ]
  for (const [label, mutate] of mutations) {
    const f = controlledFixture(mutate)
    try {
      const out = await f.handle.tool.execute({ op: 'first_order' }, { sessionId: 's1' })
      assert.equal(out.isError, true, label)
      assert.equal(out.content.includes('"ok":true'), false, `${label}: 不得返回成功回执`)
      assert.ok(f.calls.some((a) => a.includes('stop')), `${label}: 失败后必须清理本会话实例`)
    } finally { await f.handle.dispose(); f.t.cleanup() }
  }
})

test('R4-N1 同一会话连续两次 first_order 复用同一私有实例，读数稳定且只启动一次', async () => {
  const f = await makeFixture()
  try {
    const a = await f.handle.tool.execute({ op: 'first_order' }, { sessionId: 'same-session' })
    const b = await f.handle.tool.execute({ op: 'first_order' }, { sessionId: 'same-session' })
    assert.equal(a.isError, false)
    assert.equal(b.isError, false)
    const ao = JSON.parse(a.content), bo = JSON.parse(b.content)
    assert.equal(ao.efl_mm, bo.efl_mm)
    assert.equal(ao.bfl_mm, bo.bfl_mm)
    assert.equal(ao.lens_sha256, bo.lens_sha256)
    assert.equal(ao.surfaces.length, bo.surfaces.length)
    assert.equal(f.calls.filter((x) => x.includes('start')).length, 1, '第二次读数必须复用本会话实例')
    assert.equal(f.calls.filter((x) => x.includes('first-order')).length, 2)
    assert.equal((await f.handle.tool.execute({ op: 'release' }, { sessionId: 'same-session' })).isError, false)
  } finally { await f.handle.dispose(); f.t.cleanup() }
})

test('R4-N2 已有用户 OpticStudio 进程不被当成本会话实例，也不被等待回收拖住', async () => {
  const userPid = 4242, ourPid = 5555
  let calls = 0, ourAlive = true
  const pidsFn = () => {
    calls += 1
    if (calls === 1) return [userPid] // pidsBefore, before our start
    if (calls === 2) { ourAlive = true; setTimeout(() => { ourAlive = false }, 80); return [userPid, ourPid] } // pidsAfterStart
    return ourAlive ? [userPid, ourPid] : [userPid]
  }
  const f = controlledFixture(undefined, pidsFn)
  try {
    const r = await f.handle.tool.execute({ op: 'first_order' }, { sessionId: 's1' })
    assert.equal(r.isError, false)
    const began = Date.now()
    const rel = await f.handle.tool.execute({ op: 'release' }, { sessionId: 's1' })
    const ms = Date.now() - began
    assert.equal(JSON.parse(rel.content).ok, true)
    assert.ok(ms < 5000, `release 不能等待用户已有 PID：${ms}ms`)
    assert.equal(calls > 2, true)
    assert.equal(pidsFn().includes(userPid), true, '用户已有进程仍应存在（本工具从不 kill 它）')
  } finally { await f.handle.dispose(); f.t.cleanup() }
})

test('R1-7 startRuntime.toolNames 只在 owner 配置有效时加入 zemax_readonly', { timeout: 180000 }, async () => {
  const t = makeTmp('voidia-zemax-r1-boot-')
  try {
    const data = join(t.dir, 'data'), ws = join(t.dir, 'ws'), trusted = join(t.dir, 'trusted')
    for (const d of [data, ws, trusted]) mkdirSync(d, { recursive: true })
    for (const f of ['py.exe', 'cli.py', 'probe.py']) writeFileSync(join(trusted, f), f, 'utf8')
    const lens = join(trusted, 'lens.zmx')
    writeFileSync(lens, 'LENS', 'utf8')
    const config = [{
      version: 1, enabled: true, pythonExe: join(trusted, 'py.exe'), cliPath: join(trusted, 'cli.py'),
      probeScript: join(trusted, 'probe.py'), cliSha256: sha('cli.py'), probeSha256: sha('probe.py'),
      sourceLens: lens, lensSha256: sha('LENS'), idleTimeoutSec: 300,
    }]
    let app = await startRuntime({ dataRoot: data, workspace: ws, mode: 'normal', patches: [{ id: 'llm-deepseek', disabled: true }] })
    let prtsBefore = 0
    try {
      assert.equal(app.toolNames.includes('zemax_readonly'), false, '默认关闭')
      prtsBefore = app.toolNames.filter((n) => n.startsWith('voidia_')).length
    } finally { await app.dispose() }
    writeFileSync(join(data, 'zemax-readonly.config.json'), JSON.stringify(config[0]), 'utf8')
    app = await startRuntime({ dataRoot: data, workspace: ws, mode: 'normal', patches: [{ id: 'llm-deepseek', disabled: true }] })
    try {
      assert.equal(app.toolNames.includes('zemax_readonly'), true, 'owner 启用后必须进入权威 manifest')
      assert.equal(app.toolNames.filter((n) => n.startsWith('voidia_')).length, prtsBefore, '不得污染 voidia_* 契约')
    } finally { await app.dispose() }
  } finally { t.cleanup() }
})

test('R1-8 默认 AppContainer 下脚本化模型能真实调用 zemax_readonly 并拿到 EFL', { timeout: 240000 }, async () => {
  const t = makeTmp('voidia-zemax-r1-appcontainer-')
  try {
    const data = join(t.dir, 'data'), ws = join(t.dir, 'ws')
    mkdirSync(data, { recursive: true }); mkdirSync(ws, { recursive: true })
    const lens = 'C:/voidia-data/zemax-adapter/lens/2-Singlet.zmx'
    const cliPath = 'C:/voidia-data/zemax-adapter/v1/zemax_control/cli.py'
    const probeScript = fileURLToPath(new URL('../../scripts/zemax/read_first_order.py', import.meta.url))
    writeFileSync(join(data, 'zemax-readonly.config.json'), JSON.stringify({
      version: 1, enabled: true,
      pythonExe: 'C:/Users/Administrator/.venvs/zemax-api/Scripts/python.exe',
      cliPath,
      probeScript,
      cliSha256: createHash('sha256').update(readFileSync(cliPath)).digest('hex'),
      probeSha256: createHash('sha256').update(readFileSync(probeScript)).digest('hex'),
      sourceLens: lens, lensSha256: createHash('sha256').update(readFileSync(lens)).digest('hex'), idleTimeoutSec: 600,
    }), 'utf8')
    writeFileSync(join(data, 'prts.config.json'), JSON.stringify({ sandbox: { backend: 'appcontainer' } }), 'utf8')
    const app = await startRuntime({ dataRoot: data, workspace: ws, mode: 'normal', patches: [{ id: 'llm-deepseek', disabled: true }] })
    try {
      assert.equal(app.sandboxBackend, 'appcontainer')
      assert.equal(app.toolNames.includes('zemax_readonly'), true)
      scriptedLlmPlugin([
        { toolCalls: [{ name: 'zemax_readonly', arguments: { op: 'first_order' } }] },
        { text: 'done' },
      ]).apply(app.ctx as Context)
      const printed: string[] = []
      await runChat({
        ctx: app.ctx as Context,
        lines: (async function* () { yield 'hi'; yield '/exit' })(),
        out: (s) => printed.push(s), cwd: ws, dataRoot: data, ledger: app.ledger,
        authority: app.authority, approvalBridge: app.approvalBridge,
      })
      const transcript = readNativeTranscript(data)
      if (!transcript.includes('100.33347055889594')) {
        const snippet = transcript
          .replace(/("?token"?\s*[:=]\s*"?)([^",\s}]+)/gi, '$1[REDACTED]')
          .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/g, 'Bearer [REDACTED]')
          .slice(-2000)
        assert.fail(`真实 AppContainer 回执里应有 EFL；transcript tail:\n${snippet}`)
      }
      assert.equal(transcript.includes('zemax_readonly'), true)
      assert.ok(printed.join('').includes('done'))
    } finally { await app.dispose() }
  } finally { t.cleanup() }
})
