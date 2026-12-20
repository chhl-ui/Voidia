/**
 * `proactive.enabled` 的接线自证：
 * - false 时离屏自主时钟不启动（此前只关注入器）；
 * - false 时普瑞赛斯留言不再生成（`VOIDIA_PRIESTESS_NOTES=off` 作为历史开关仍生效）；
 * - 缺省 true 保持原行为。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { wireWakeClock } from '../../src/runtime/boot/wake-clock-wiring.ts'
import { priestessNoteEnabled } from '../../src/runtime/boot/lifecycle-services.ts'
import { DisposeRegistry } from '../../src/runtime/boot/disposables.ts'
import { startRuntime } from '../../src/runtime/start.ts'
import { makeTmp } from '../support/tmp.ts'

const WIN = process.platform === 'win32'

function fakeMemory(): never {
  return {
    dueIntents: () => [],
    lonelyFacts: () => [],
    lastOwnerTurnAtMs: () => Date.now(),
    markFired: () => {},
  } as never
}

function wakeClock(proactiveEnabled: boolean | undefined): { clock: unknown; dispose: () => Promise<void> } {
  const disposables = new DisposeRegistry()
  const clock = wireWakeClock({
    ctx: { get: () => undefined } as never,
    workspace: process.cwd(),
    memory: fakeMemory(),
    ledger: { list: () => [] } as never,
    authority: { auditLog: { append: () => {} } } as never,
    costGateConfig: {},
    arbiter: { check: () => ({ ok: true }) } as never,
    gpuMutex: { isForegroundTurnBusy: () => false } as never,
    silenceBudget: {} as never,
    clockRegisteredTools: new Set<string>(),
    ...(proactiveEnabled === undefined ? {} : { proactiveEnabled }),
    disposables,
  })
  return { clock, dispose: () => disposables.dispose() }
}

test('P1 proactive.enabled=false 不启动离屏时钟，缺省 true 仍启动', async () => {
  const prev = process.env.VOIDIA_CLOCK
  process.env.VOIDIA_CLOCK = 'on'
  try {
    const off = wakeClock(false)
    assert.equal(off.clock, undefined)
    await off.dispose()

    const on = wakeClock(undefined)
    assert.notEqual(on.clock, undefined)
    await on.dispose()
  } finally {
    if (prev === undefined) delete process.env.VOIDIA_CLOCK
    else process.env.VOIDIA_CLOCK = prev
  }
})

test('P2 留言生成双闸门：proactive=false 与 VOIDIA_PRIESTESS_NOTES=off 任一关闭', () => {
  assert.equal(priestessNoteEnabled(false, {}), false)
  assert.equal(priestessNoteEnabled(true, { VOIDIA_PRIESTESS_NOTES: 'off' }), false)
  assert.equal(priestessNoteEnabled(undefined, { VOIDIA_PRIESTESS_NOTES: 'off' }), false)
  assert.equal(priestessNoteEnabled(undefined, {}), true)
  assert.equal(priestessNoteEnabled(true, {}), true)
})

test('P3 startRuntime 把配置里的 proactive.enabled=false 传进时钟与留言线', { skip: !WIN, timeout: 180000 }, async () => {
  const t = makeTmp('voidia-proactive-')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(join(t.dir, 'ws'), { recursive: true })
  const configPath = join(t.dir, 'voidia.config.json')
  writeFileSync(configPath, JSON.stringify({ proactive: { enabled: false } }), 'utf8')
  const prev = process.env.VOIDIA_CLOCK
  process.env.VOIDIA_CLOCK = 'on'
  const app = await startRuntime({
    dataRoot,
    workspace: join(t.dir, 'ws'),
    mode: 'normal',
    voidiaConfigPath: configPath,
    patches: [{ id: 'llm-deepseek', disabled: true }],
  })
  try {
    assert.equal(app.clock, undefined, 'proactive.enabled=false 时不应启动离屏时钟')
    assert.notEqual(app.priestessNotes, undefined, '留言库仍应打开，只关闭生成入口')
  } finally {
    await app.dispose()
    if (prev === undefined) delete process.env.VOIDIA_CLOCK
    else process.env.VOIDIA_CLOCK = prev
    t.cleanup()
  }
})
