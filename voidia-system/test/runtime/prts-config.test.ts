/**
 * M2-4a 单一强类型配置源 & 代际拐杖显式分层测试套件（CFG1–CFG5）：
 * - CFG1: voidia.config.example.json 通过严格 schema 解析且 8 节齐全
 * - CFG2: 未知顶层键、未知节内键、类型错误、越界比例/窗口一律大声抛出带路径的 VoidiaConfigError
 * - CFG3: 加载优先级 DEFAULT < prts.config.json < 显式应急环境变量覆层
 * - CFG4: REMOVABLE_SCAFFOLDS 显式清单与 resolveEffectiveScaffolds 一键关闭对照
 * - CFG5: startRuntime 端到端加载 <dataRoot>/prts.config.json（关闭全部拐杖时不挂载认知契约、工作台、仪表盘与防空转）
 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import {
  DEFAULT_VOIDIA_CONFIG,
  loadVoidiaConfig,
  parseVoidiaConfig,
  VoidiaConfigError,
} from '../../src/runtime/config/voidia-config.ts'
import {
  REMOVABLE_SCAFFOLDS,
  resolveEffectiveScaffolds,
} from '../../src/runtime/scaffolds/index.ts'
import { startRuntime } from '../../src/runtime/start.ts'
import { makeTmp } from '../support/tmp.ts'

const EXAMPLE_JSON_PATH = resolve('voidia.config.example.json')

test('CFG1 voidia.config.example.json 严格通过 schema 解析并与默认配置一致', () => {
  const raw = JSON.parse(readFileSync(EXAMPLE_JSON_PATH, 'utf8'))
  const parsed = parseVoidiaConfig(raw)
  assert.equal(parsed.engine.mode, 'native')
  assert.equal(parsed.model.contextWindow, 1_000_000)
  assert.equal(parsed.compaction.thresholdRatio, 0.8)
  assert.equal(parsed.context.prefixStabilize, true)
  assert.equal(parsed.scaffolds.enabled, true)
  assert.deepEqual(parsed, DEFAULT_VOIDIA_CONFIG)
})

test('CFG2 严格校验大声失败：未知键、类型错误、越界比例与坏 JSON 必抛 VoidiaConfigError', () => {
  assert.throws(
    () => parseVoidiaConfig({ unknownTop: 1 }),
    (e: unknown) => e instanceof VoidiaConfigError && e.path === 'unknownTop',
  )
  assert.throws(
    () => parseVoidiaConfig({ compaction: { typoField: true } }),
    (e: unknown) => e instanceof VoidiaConfigError && e.path === 'compaction.typoField',
  )
  assert.throws(
    () => parseVoidiaConfig({ compaction: { thresholdRatio: 1.5 } }),
    (e: unknown) => e instanceof VoidiaConfigError && e.path === 'compaction.thresholdRatio',
  )
  assert.throws(
    () => parseVoidiaConfig({ model: { contextWindow: 100 } }),
    (e: unknown) => e instanceof VoidiaConfigError && e.path === 'model.contextWindow',
  )
  assert.throws(
    () => parseVoidiaConfig({ engine: { mode: 'invalid-engine' } }),
    (e: unknown) => e instanceof VoidiaConfigError && e.path === 'engine.mode',
  )
  assert.throws(
    () => parseVoidiaConfig({ scaffolds: { enabled: 'yes' } }),
    (e: unknown) => e instanceof VoidiaConfigError && e.path === 'scaffolds.enabled',
  )

  const t = makeTmp('voidia-cfg2-')
  try {
    const badFile = join(t.dir, 'prts.config.json')
    writeFileSync(badFile, '{ broken json', 'utf8')
    assert.throws(
      () => loadVoidiaConfig({ dataRoot: t.dir, env: {} }),
      (e: unknown) => e instanceof VoidiaConfigError && e.path === '$',
    )
  } finally {
    t.cleanup()
  }
})

test('CFG2b sandbox.toolchainPaths 只接受非空字符串数组并去重', () => {
  const parsed = parseVoidiaConfig({ sandbox: { toolchainPaths: [' C:\\Python314 ', 'C:\\Python314', 'C:\\Program Files\\nodejs'] } })
  assert.deepEqual(parsed.sandbox.toolchainPaths, ['C:\\Python314', 'C:\\Program Files\\nodejs'])
  assert.throws(
    () => parseVoidiaConfig({ sandbox: { toolchainPaths: [''] } }),
    (e: unknown) => e instanceof VoidiaConfigError && e.path === 'sandbox.toolchainPaths',
  )
  assert.throws(
    () => parseVoidiaConfig({ sandbox: { toolchainPaths: 'C:\\Python314' } }),
    (e: unknown) => e instanceof VoidiaConfigError && e.path === 'sandbox.toolchainPaths',
  )
  assert.equal(parseVoidiaConfig({ engine: { maxAttempts: 64 } }).engine.maxAttempts, 64)
  assert.throws(
    () => parseVoidiaConfig({ engine: { maxAttempts: 0 } }),
    (e: unknown) => e instanceof VoidiaConfigError && e.path === 'engine.maxAttempts',
  )
})

test('CFG2c permissions.protectedRoots 只接受绝对路径并去重', () => {
  const cwd = process.cwd()
  const parsed = parseVoidiaConfig({ permissions: { protectedRoots: [` ${cwd} `, cwd] } })
  assert.deepEqual(parsed.permissions.protectedRoots, [cwd])
  assert.throws(
    () => parseVoidiaConfig({ permissions: { protectedRoots: ['relative/path'] } }),
    (e: unknown) => e instanceof VoidiaConfigError && e.path === 'permissions.protectedRoots',
  )
})

test('CFG3 加载优先级：DEFAULT < prts.config.json < 显式应急环境变量覆层', () => {
  const t = makeTmp('voidia-cfg3-')
  try {
    writeFileSync(join(t.dir, 'prts.config.json'), JSON.stringify({
      model: { contextWindow: 524_288, modelId: 'qwen4-35b-a3b-ud-q4_k_xl' },
      compaction: { thresholdRatio: 0.72, keepRecentTokens: 1200 },
      scaffolds: { loopHint: false },
    }), 'utf8')

    const fromFile = loadVoidiaConfig({ dataRoot: t.dir, env: {} })
    assert.equal(fromFile.sourcePath, join(t.dir, 'prts.config.json'))
    assert.equal(fromFile.config.model.modelId, 'qwen4-35b-a3b-ud-q4_k_xl')
    assert.equal(fromFile.config.model.contextWindow, 524_288)
    assert.equal(fromFile.config.compaction.thresholdRatio, 0.72)
    assert.equal(fromFile.config.compaction.keepRecentTokens, 1200)
    assert.equal(fromFile.config.scaffolds.loopHint, false)
    assert.deepEqual(fromFile.envOverrides, [])

    const withEnv = loadVoidiaConfig({
      dataRoot: t.dir,
      env: {
        DSH_CONTEXT_WINDOW: '32768',
        VOIDIA_COMPACT_RATIO: '0.6',
        VOIDIA_SCAFFOLDS: 'off',
      },
    })
    assert.equal(withEnv.config.model.contextWindow, 32_768)
    assert.equal(withEnv.config.compaction.thresholdRatio, 0.6)
    assert.equal(withEnv.config.scaffolds.enabled, false)
    assert.deepEqual(withEnv.envOverrides, ['DSH_CONTEXT_WINDOW', 'VOIDIA_COMPACT_RATIO', 'VOIDIA_SCAFFOLDS'])
  } finally {
    t.cleanup()
  }
})

test('CFG4 可卸载代际拐杖清单与一键关闭对照开关', () => {
  const ids = REMOVABLE_SCAFFOLDS.map((s) => s.id)
  assert.deepEqual(ids, ['task-workbench', 'epistemic-contract', 'loop-hint', 'runtime-meter', 'harness-tier'])
  for (const s of REMOVABLE_SCAFFOLDS) {
    assert.ok(s.purpose.length > 0 && s.removalCriterion.length > 0)
  }

  const allOn = resolveEffectiveScaffolds(DEFAULT_VOIDIA_CONFIG.scaffolds)
  assert.equal(allOn.masterEnabled, true)
  assert.equal(allOn.harnessTier, 'guided')
  assert.equal(allOn.activeIds.length, 5)

  const allOff = resolveEffectiveScaffolds({ ...DEFAULT_VOIDIA_CONFIG.scaffolds, enabled: false })
  assert.equal(allOff.masterEnabled, false)
  assert.equal(allOff.taskWorkbench, false)
  assert.equal(allOff.epistemicContract, false)
  assert.equal(allOff.loopHint, false)
  assert.equal(allOff.runtimeMeter, false)
  assert.equal(allOff.harnessTier, 'thin')
  assert.deepEqual(allOff.activeIds, [])
})

test('CFG6 privacy.localOnlyRoots 从配置读取，并支持 VOIDIA_LOCAL_ONLY_ROOTS 应急覆层', () => {
  const t = makeTmp('voidia-cfg6-')
  try {
    writeFileSync(join(t.dir, 'prts.config.json'), JSON.stringify({
      privacy: { localOnlyRoots: ['C:/secret-lab', 'C:/secret-lab', 'C:/patents'] },
    }), 'utf8')
    const fromFile = loadVoidiaConfig({ dataRoot: t.dir, env: {} })
    assert.deepEqual(fromFile.config.privacy.localOnlyRoots, ['C:/secret-lab', 'C:/patents'])
    const withEnv = loadVoidiaConfig({
      dataRoot: t.dir,
      env: { VOIDIA_LOCAL_ONLY_ROOTS: 'D:/private;D:/confidential, D:/private' },
    })
    assert.deepEqual(withEnv.config.privacy.localOnlyRoots, ['D:/private', 'D:/confidential'])
    assert.ok(withEnv.envOverrides.includes('VOIDIA_LOCAL_ONLY_ROOTS'))
  } finally {
    t.cleanup()
  }
})

test('CFG7 旧配置残留字段（model.profile/localAutostart、sandbox.pwshMode、privacy.enforceLocalOnlyEgress）兼容忽略', () => {
  const cfg = parseVoidiaConfig({
    model: { profile: 'strata', localAutostart: false, modelId: 'deepseek-flash' },
    sandbox: { pwshMode: 'pipe' },
    privacy: { enforceLocalOnlyEgress: false },
  })
  assert.equal(cfg.model.modelId, 'deepseek-flash')
  assert.equal('profile' in cfg.model, false)
  assert.equal('localAutostart' in cfg.model, false)
  assert.equal('pwshMode' in cfg.sandbox, false)
  assert.equal('enforceLocalOnlyEgress' in cfg.privacy, false)
})

test('CFG5 startRuntime 端到端加载 <dataRoot>/prts.config.json：一键关闭全部代际拐杖', async () => {
  const t = makeTmp('voidia-cfg5-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(dataRoot, 'prts.config.json'), JSON.stringify({
    engine: { mode: 'native' },
    scaffolds: { enabled: false },
  }), 'utf8')

  const prev = {
    VOIDIA_LOCAL_BACKEND_AUTOSTART: process.env.VOIDIA_LOCAL_BACKEND_AUTOSTART,
    VOIDIA_CLOCK: process.env.VOIDIA_CLOCK,
    VOIDIA_DISTILL_ON_EXIT: process.env.VOIDIA_DISTILL_ON_EXIT,
    VOIDIA_CONSOLIDATE: process.env.VOIDIA_CONSOLIDATE,
    VOIDIA_EVOLVE_SCHEDULER: process.env.VOIDIA_EVOLVE_SCHEDULER,
  }
  process.env.VOIDIA_LOCAL_BACKEND_AUTOSTART = '0'
  process.env.VOIDIA_CLOCK = 'off'
  process.env.VOIDIA_DISTILL_ON_EXIT = '0'
  process.env.VOIDIA_CONSOLIDATE = 'off'
  process.env.VOIDIA_EVOLVE_SCHEDULER = 'off'

  try {
    const app = await startRuntime({
      dataRoot,
      workspace: ws,
      mode: 'normal',
      credentials: { DEEPSEEK_API_KEY: 'test' },
    })
    try {
      assert.equal(app.engine, 'native')
      assert.equal(app.resolvedConfig.sourcePath, join(dataRoot, 'prts.config.json'))
      assert.equal(app.scaffolds.masterEnabled, false)
      assert.deepEqual(app.scaffolds.activeIds, [])

      const sysPrompt = await (app.ctx.get('systemPrompt') as unknown as { render(ctx?: unknown): Promise<string> }).render({})
      assert.doesNotMatch(sysPrompt, /30 秒审查面/, '关闭全部拐杖后不应再注入静态认知契约')
    } finally {
      await app.dispose()
    }
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    t.cleanup()
  }
})
