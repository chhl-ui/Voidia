/**
 * Wave 4 · 架构边界静态门禁（「大脑 / 身体」薄切口 + 核心层零 Cordis / 零 DSH）：
 *
 * 沿用 `test/runtime/env-zero-registry.test.ts` 的「先自证能红，再判全仓绿」纪律：
 * - AB1（自证夹具）：证明扫描器能拦住静态 import、import type、multiline import、
 *   export-from、动态 import()、require() 以及 `../runtime/` 上行导入，且不被注释误伤；
 * - AB2（核心层双零红线）：19 个受保护核心与领域数据目录零 `@deepseek-ai/*`、
 *   零 `../runtime/`、零 `../cli/` 上行导入；
 * - AB3（全仓 `@deepseek-ai/*` 严格白名单）：仅允许 `src/runtime/`、`src/cli/`、
 *   `src/sandbox/`、`src/supervisor/` 四个底座适配目录引用 `@deepseek-ai/*`；
 *   `src/exploration/`、`src/evolve/`、`src/bench/` 及未来新增领域目录一律禁止；
 * - AB4（`src/runtime/boot/` 薄切口门禁）：除既有 DSH 插件适配文件
 *   `mcp-wiring.ts` / `wake-clock-wiring.ts` 外，其余全部 `boot/*.ts` 必须零 `@deepseek-ai/*`；
 * - AB5（`start.ts` 体积预算）：`src/runtime/start.ts` 行数硬上限 `<= 400` 行，防重新膨胀；
 * - AB6（全仓零文件级循环依赖）：DFS 扫描全部 `src/**\/*.ts` 相对导入，文件环必须为 0（含合成夹具自证）；
 * - AB7（核心巨石防复发预算）：`src/memory/store.ts <= 950` 行、`src/exploration/runner.ts <= 900` 行；
 * - AB8（`src/runtime/` 根目录防重新平铺）：根仅允许 3 个边界入口与 6 个外部仓兼容壳（每壳 `<= 10` 行）；
 * - AB10（全仓通用行数门禁）：`src/**\/*.ts` 默认硬上限 `<= 1000` 行；存量超限文件进
 *   `SRC_LINE_DEBT` 冻结台账（预算 = 当前行数，只许降不许涨；降到阈值内或文件消失后必须删条目）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, posix, relative } from 'node:path'

const REPO_ROOT = join(import.meta.dirname, '..', '..')
const SRC_ROOT = join(REPO_ROOT, 'src')

/** 19 个受保护核心与领域数据层：不得直接依赖 Cordis/DSH，也不得反向依赖 runtime/cli。 */
const PURE_CORE_DIRS = [
  'archive',
  'artifacts',
  'audit',
  'authority',
  'chain',
  'core',
  'cost',
  'devices',
  'emotion',
  'integrity',
  'kb',
  'ledger',
  'memory',
  'persona',
  'proactive',
  'reminders',
  'skills',
  'spill',
  'stop',
] as const

/** 全仓禁止任何目录再引入 `@deepseek-ai/*` 或 `cordis`（Decision 2 / M2-4b 收紧至零豁免）。 */
const ALLOWED_DSH_TOP_DIRS = new Set<string>([])

/** `src/runtime/boot/` 零豁免：所有装配模块必须零 Cordis/DSH。 */
const ALLOWED_BOOT_DSH_FILES = new Set<string>([])

const START_TS_MAX_LINES = 400
const MEMORY_STORE_MAX_LINES = 950
const EXPLORATION_RUNNER_MAX_LINES = 900

/** AB10：`src/**\/*.ts` 默认行数上限。 */
const SRC_FILE_MAX_LINES = 1000

/**
 * AB10 存量超限文件冻结台账（相对 `src/`）：预算 = 2026-12-20 实测行数。
 * 只许降不许涨；拆到 1000 行以内（或文件删除）后必须把条目从这里删掉，否则 AB10 会红。
 */
const SRC_LINE_DEBT: Readonly<Record<string, number>> = {
  'runtime/execution/workspace-undo.ts': 1103,
  'canvas/layout-store.ts': 1099,
  'runtime/owner/owner-mutate.ts': 1050,
}

const RUNTIME_ROOT_ENTRY_FILES = new Set([
  'start.ts',
  'main.ts',
  'owner-protocol.ts',
])

const RUNTIME_EXTERNAL_SHIM_FILES = new Set([
  'mcp-registry.ts',
  'meta-asset-inject.ts',
  'model-profile.ts',
  'tool-denial.ts',
])

/** 物理行数：忽略末尾换行带来的空行，CRLF 与 LF 同口径。 */
function countSourceLines(content: string): number {
  if (content === '') return 0
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines.length
}

/**
 * AB10 纯判定：返回全部违规描述（空数组即通过）。
 * 拆成纯函数是为了先自证能红（AB10a），再对真实扫描结果判绿（AB10）。
 */
function checkSrcLineBudgets(
  files: ReadonlyArray<{ rel: string; lines: number }>,
  debt: Readonly<Record<string, number>>,
  limit: number,
): string[] {
  const violations: string[] = []
  const byRel = new Map<string, number>()
  for (const file of files) {
    byRel.set(file.rel, file.lines)
    const budget = debt[file.rel]
    if (budget === undefined) {
      if (file.lines > limit) {
        violations.push(`src/${file.rel} 共 ${file.lines} 行，超过通用上限 ${limit} 行；请拆缝，不要新增存量冻结`)
      }
    } else if (file.lines > budget) {
      violations.push(`src/${file.rel} 共 ${file.lines} 行，超过存量冻结预算 ${budget} 行（只许降不许涨）`)
    }
  }
  for (const [rel, budget] of Object.entries(debt)) {
    const lines = byRel.get(rel)
    if (lines === undefined) {
      violations.push(`SRC_LINE_DEBT 条目 src/${rel}（预算 ${budget}）对应文件不存在，请从台账删除`)
    } else if (lines <= limit) {
      violations.push(`src/${rel} 已降至 ${lines} 行（<= ${limit}），请从 SRC_LINE_DEBT 台账删除该条目`)
    }
  }
  return violations
}

function findFileCycles(adj: ReadonlyMap<string, readonly string[]>): string[][] {
  const state = new Map<string, number>()
  const stack: string[] = []
  const cycles: string[][] = []
  const dfs = (u: string): void => {
    state.set(u, 1)
    stack.push(u)
    for (const v of adj.get(u) ?? []) {
      if (state.get(v) === 1) {
        cycles.push([...stack.slice(stack.indexOf(v)), v])
      } else if (state.get(v) === undefined && adj.has(v)) {
        dfs(v)
      }
    }
    stack.pop()
    state.set(u, 2)
  }
  for (const node of adj.keys()) {
    if (state.get(node) === undefined) dfs(node)
  }
  return cycles
}

/** 剥离 JS/TS 注释，保留字符串字面量，防止注释里的 URL 或示例触发误报。 */
function stripComments(source: string): string {
  return source.replace(
    /('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (match, strLiteral: string | undefined) => (strLiteral !== undefined ? strLiteral : ' '),
  )
}

/** 提取源码中全部静态/动态模块说明符（import / export-from / import() / require()）。 */
function extractModuleSpecifiers(source: string): string[] {
  const clean = stripComments(source)
  const specs: string[] = []
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  for (const re of patterns) {
    for (const m of clean.matchAll(re)) {
      const spec = m[1]
      if (spec !== undefined) specs.push(spec)
    }
  }
  return [...new Set(specs)]
}

function listTsFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...listTsFiles(full))
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full)
    }
  }
  return out.sort()
}

function isDshOrCordisSpecifier(spec: string): boolean {
  return spec.startsWith('@deepseek-ai/') || spec === 'cordis' || spec.startsWith('cordis-')
}

function isUpwardRuntimeOrCliSpecifier(spec: string): boolean {
  return /(?:^|\/)\.\.\/(?:runtime|cli)(?:\/|$)/.test(spec)
    || /^(?:\.\.\/)+(?:runtime|cli)(?:\/|$)/.test(spec)
}

test('AB1 扫描器自证：合成违规夹具必红，注释中的提及不误报', () => {
  const syntheticViolations = [
    `import type { Context } from '@deepseek-ai/cordis'`,
    `import {\n  createUserMessage,\n} from '@deepseek-ai/dsh-llm'`,
    `export { boot } from '@deepseek-ai/dsh-app-boot'`,
    `const mod = await import('@deepseek-ai/dsh-tools')`,
    `const legacy = require('@deepseek-ai/cordis')`,
  ]
  for (const sample of syntheticViolations) {
    const specs = extractModuleSpecifiers(sample)
    assert.ok(
      specs.some(isDshOrCordisSpecifier),
      `扫描器未能拦截合成 DSH/Cordis 导入：${sample}`,
    )
  }

  const upwardSamples = [
    `import { startRuntime } from '../runtime/start.ts'`,
    `import type { Foo } from '../../runtime/gpu-mutex.ts'`,
    `import { x } from '../cli/chat.ts'`,
  ]
  for (const sample of upwardSamples) {
    const specs = extractModuleSpecifiers(sample)
    assert.ok(
      specs.some(isUpwardRuntimeOrCliSpecifier),
      `扫描器未能拦截合成 runtime/cli 上行导入：${sample}`,
    )
  }

  const commentOnly = [
    `// 注意：@deepseek-ai/dsh-web-fetch-http 的行为由 net-guard 兜底`,
    `/* import { boot } from '@deepseek-ai/dsh-app-boot' */`,
    `export const docUrl = 'https://example.com/@deepseek-ai/cordis'`,
  ].join('\n')
  const commentSpecs = extractModuleSpecifiers(commentOnly)
  assert.equal(
    commentSpecs.some(isDshOrCordisSpecifier),
    false,
    `注释或普通字符串常量不应被误报为导入：${commentSpecs.join(', ')}`,
  )
})

test('AB2 19 个核心与领域数据层零 Cordis/DSH 且零 runtime/cli 上行导入', () => {
  const violations: string[] = []
  let scannedFiles = 0
  for (const dir of PURE_CORE_DIRS) {
    const files = listTsFiles(join(SRC_ROOT, dir))
    assert.ok(files.length > 0, `核心目录 src/${dir} 缺失或为空，请检查目录清单`)
    for (const file of files) {
      scannedFiles += 1
      const rel = relative(REPO_ROOT, file).replace(/\\/g, '/')
      const specs = extractModuleSpecifiers(readFileSync(file, 'utf8'))
      for (const spec of specs) {
        if (isDshOrCordisSpecifier(spec)) {
          violations.push(`${rel} 禁止导入 Cordis/DSH：${spec}`)
        }
        if (isUpwardRuntimeOrCliSpecifier(spec)) {
          violations.push(`${rel} 禁止上行导入 runtime/cli：${spec}`)
        }
      }
    }
  }
  assert.ok(scannedFiles >= 80, `核心层扫描基线异常偏低（仅 ${scannedFiles} 文件）`)
  assert.deepEqual(violations, [], `核心层架构红线违规：\n${violations.join('\n')}`)
})

test('AB3 全仓生产源码与依赖清单零 @deepseek-ai/* / cordis（Decision 2 / M2-4b 零豁免）', () => {
  const violations: string[] = []
  const files = listTsFiles(SRC_ROOT)
  assert.ok(files.length >= 250, `全仓扫描文件数异常偏低（${files.length}）`)
  for (const file of files) {
    const rel = relative(SRC_ROOT, file).replace(/\\/g, '/')
    const topDir = rel.split('/')[0] ?? ''
    const specs = extractModuleSpecifiers(readFileSync(file, 'utf8'))
    const dshSpecs = specs.filter(isDshOrCordisSpecifier)
    if (dshSpecs.length === 0) continue
    if (!ALLOWED_DSH_TOP_DIRS.has(topDir)) {
      violations.push(`src/${rel} 禁止导入 ${dshSpecs.join(', ')}`)
    }
  }
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
    optionalDependencies?: Record<string, string>
  }
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies'] as const) {
    for (const dep of Object.keys(pkg[section] ?? {})) {
      if (isDshOrCordisSpecifier(dep)) {
        violations.push(`package.json ${section} 禁止包含 ${dep}`)
      }
    }
  }
  const lockRaw = readFileSync(join(REPO_ROOT, 'package-lock.json'), 'utf8')
  if (lockRaw.includes('@deepseek-ai/')) {
    violations.push('package-lock.json 仍包含 @deepseek-ai/* 残留条目')
  }
  assert.equal(existsSync(join(REPO_ROOT, 'src', 'runtime', 'dsh')), false, 'src/runtime/dsh/ 应已删除')
  assert.equal(existsSync(join(REPO_ROOT, 'config', 'voidia.yml')), false, 'config/voidia.yml 应已删除')
  assert.equal(existsSync(join(REPO_ROOT, 'src', 'runtime', 'boot', 'l3-plugins.ts')), false, 'l3-plugins.ts 应已删除')
  assert.deepEqual(violations, [], `全仓零 @deepseek-ai/* 红线违规：\n${violations.join('\n')}`)
})

test('AB4 src/runtime/boot/ 薄切口门禁：新拆出的装配模块保持零 Cordis/DSH', () => {
  const bootDir = join(SRC_ROOT, 'runtime', 'boot')
  const bootFiles = listTsFiles(bootDir)
  assert.ok(bootFiles.length >= 8, `src/runtime/boot/ 文件数异常偏低：${bootFiles.length}`)
  const violations: string[] = []
  for (const file of bootFiles) {
    const relInBoot = relative(bootDir, file).replace(/\\/g, '/')
    if (ALLOWED_BOOT_DSH_FILES.has(relInBoot)) continue
    const specs = extractModuleSpecifiers(readFileSync(file, 'utf8'))
    const dshSpecs = specs.filter(isDshOrCordisSpecifier)
    if (dshSpecs.length > 0) {
      violations.push(`src/runtime/boot/${relInBoot} 应走 host-seam 保持零 Cordis/DSH，实测导入：${dshSpecs.join(', ')}`)
    }
  }
  assert.deepEqual(violations, [], `boot 层薄切口违规：\n${violations.join('\n')}`)
})

test(`AB5 src/runtime/start.ts 体积预算：<= ${START_TS_MAX_LINES} 行`, () => {
  const startPath = join(SRC_ROOT, 'runtime', 'start.ts')
  const lines = readFileSync(startPath, 'utf8').split(/\r?\n/).length
  assert.ok(
    lines <= START_TS_MAX_LINES,
    `src/runtime/start.ts 当前 ${lines} 行，超过 Wave 4 预算上限 ${START_TS_MAX_LINES} 行`,
  )
})

test('AB6 全仓零文件级循环依赖（含合成环夹具自证能红）', () => {
  const synthetic = new Map<string, readonly string[]>([
    ['src/a.ts', ['src/b.ts']],
    ['src/b.ts', ['src/c.ts']],
    ['src/c.ts', ['src/a.ts']],
  ])
  assert.ok(findFileCycles(synthetic).length > 0, '循环依赖检测器未能拦住合成三角环')

  const files = listTsFiles(SRC_ROOT)
  const relFiles = files.map((f) => relative(REPO_ROOT, f).replace(/\\/g, '/'))
  const fileSet = new Set(relFiles)
  const adj = new Map<string, string[]>()
  for (let i = 0; i < files.length; i += 1) {
    const rel = relFiles[i]!
    const specs = extractModuleSpecifiers(readFileSync(files[i]!, 'utf8'))
    const deps: string[] = []
    for (const spec of specs) {
      if (!spec.startsWith('./') && !spec.startsWith('../')) continue
      if (!spec.endsWith('.ts')) continue
      const target = posix.normalize(posix.join(posix.dirname(rel), spec))
      if (fileSet.has(target)) deps.push(target)
    }
    adj.set(rel, deps)
  }
  assert.ok(adj.size >= 250, `全仓扫描文件数异常偏低：${adj.size}`)
  const cycles = findFileCycles(adj)
  assert.deepEqual(
    cycles.map((c) => c.join(' -> ')),
    [],
    `全仓出现文件级循环依赖：\n${cycles.map((c) => c.join(' -> ')).join('\n')}`,
  )
})

test(`AB7 核心巨石防复发体积预算：memory/store.ts <= ${MEMORY_STORE_MAX_LINES} 行，exploration/runner.ts <= ${EXPLORATION_RUNNER_MAX_LINES} 行`, () => {
  const storeLines = readFileSync(join(SRC_ROOT, 'memory', 'store.ts'), 'utf8').split(/\r?\n/).length
  assert.ok(
    storeLines <= MEMORY_STORE_MAX_LINES,
    `src/memory/store.ts 当前 ${storeLines} 行，超过上限 ${MEMORY_STORE_MAX_LINES} 行`,
  )
  const runnerLines = readFileSync(join(SRC_ROOT, 'exploration', 'runner.ts'), 'utf8').split(/\r?\n/).length
  assert.ok(
    runnerLines <= EXPLORATION_RUNNER_MAX_LINES,
    `src/exploration/runner.ts 当前 ${runnerLines} 行，超过上限 ${EXPLORATION_RUNNER_MAX_LINES} 行`,
  )
})

test('AB8 src/runtime/ 根目录防重新平铺：仅限 3 边界入口与 6 外部仓薄兼容壳', () => {
  const runtimeDir = join(SRC_ROOT, 'runtime')
  const entries = readdirSync(runtimeDir, { withFileTypes: true })
  const flatFiles = entries.filter((e) => e.isFile() && e.name.endsWith('.ts')).map((e) => e.name).sort()
  const subdirs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort()
  assert.ok(subdirs.length >= 10, `src/runtime/ 领域子目录数量异常偏低：${subdirs.join(', ')}`)

  const violations: string[] = []
  for (const name of flatFiles) {
    if (RUNTIME_ROOT_ENTRY_FILES.has(name)) continue
    if (!RUNTIME_EXTERNAL_SHIM_FILES.has(name)) {
      violations.push(`src/runtime/${name} 不得平铺在根目录，请归入对应领域子目录`)
      continue
    }
    const content = readFileSync(join(runtimeDir, name), 'utf8')
    const lineCount = content.split(/\r?\n/).length
    if (lineCount > 10 || !/\bexport\s+\*\s+from\s+['"]\.\/[a-z0-9-]+\//.test(content)) {
      violations.push(`src/runtime/${name} 必须保持 <=10 行的外部兼容 re-export 薄壳（当前 ${lineCount} 行）`)
    }
  }
  assert.deepEqual(violations, [], `src/runtime/ 根目录平铺门禁违规：\n${violations.join('\n')}`)
})

test('AB10a 行数门禁自证：合成新超限、存量上涨、过期台账与缺失文件必红，合规样本必绿', () => {
  const debt = { 'legacy/big.ts': 1200 }
  assert.deepEqual(
    checkSrcLineBudgets([{ rel: 'ok.ts', lines: 1000 }, { rel: 'legacy/big.ts', lines: 1200 }], debt, 1000),
    [],
    '恰好等于上限与恰好等于预算都应放行',
  )

  const newOver = checkSrcLineBudgets([{ rel: 'fresh/huge.ts', lines: 1001 }], {}, 1000)
  assert.equal(newOver.length, 1, '新文件超限必须被拦')
  assert.match(newOver[0] ?? '', /fresh\/huge\.ts.*超过通用上限 1000/)

  const grown = checkSrcLineBudgets([{ rel: 'legacy/big.ts', lines: 1201 }], debt, 1000)
  assert.equal(grown.length, 1, '存量冻结文件上涨 1 行也必须被拦')
  assert.match(grown[0] ?? '', /只许降不许涨/)

  const stale = checkSrcLineBudgets([{ rel: 'legacy/big.ts', lines: 999 }], debt, 1000)
  assert.equal(stale.length, 1, '已降到阈值内的文件必须从台账删除')
  assert.match(stale[0] ?? '', /请从 SRC_LINE_DEBT 台账删除/)

  const missing = checkSrcLineBudgets([{ rel: 'ok.ts', lines: 10 }], debt, 1000)
  assert.equal(missing.length, 1, '台账里不存在的文件条目必须被拦')
  assert.match(missing[0] ?? '', /对应文件不存在/)
})

test(`AB10 全仓通用行数门禁：src/**/*.ts 默认 <= ${SRC_FILE_MAX_LINES} 行，存量超限只许降不许涨`, () => {
  for (const [rel, budget] of Object.entries(SRC_LINE_DEBT)) {
    assert.ok(
      budget > SRC_FILE_MAX_LINES,
      `SRC_LINE_DEBT 条目 src/${rel} 预算 ${budget} 不大于通用上限 ${SRC_FILE_MAX_LINES}，应直接删除条目`,
    )
  }
  const files = listTsFiles(SRC_ROOT).map((file) => ({
    rel: relative(SRC_ROOT, file).replace(/\\/g, '/'),
    lines: countSourceLines(readFileSync(file, 'utf8')),
  }))
  assert.ok(files.length >= 250, `全仓扫描文件数异常偏低（${files.length}）`)
  const overLimit = files.filter((f) => f.lines > SRC_FILE_MAX_LINES).length
  assert.ok(
    overLimit <= Object.keys(SRC_LINE_DEBT).length,
    `超限文件数 ${overLimit} 多于存量台账 ${Object.keys(SRC_LINE_DEBT).length} 条`,
  )
  const violations = checkSrcLineBudgets(files, SRC_LINE_DEBT, SRC_FILE_MAX_LINES)
  assert.deepEqual(violations, [], `src 行数门禁违规：\n${violations.join('\n')}`)
})
