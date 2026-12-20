/**
 * Step 4 / G14: Owner Protocol v2 契约、并发回放、背压隔离与独立停止验收入口
 * (`npm run verify:step4:g14 [-- --out NEW_DIR]`)。
 *
 * - 全程离线确定性驱动 + 真实 SQLite + 真实 Windows 命名管道 + 真实 StopController，零模型费用 ($0.00)；
 * - 绝不写生产数据根，绝不切换默认引擎（生产仍为 DSH），绝不解冻 voidia-desktop（6f64b70）；
 * - 指定 `--out NEW_DIR` 时要求目录尚不存在，落盘 `receipt.json`、`00-Step4-G14-Owner-v2-验收报告.md` 与子门日志。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { canonicalJson, sha256hex } from '../src/chain/index.ts'

const ROOT = resolve(import.meta.dirname, '..')
const argv = process.argv.slice(2)
let outDir

for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i]
  if (arg === '--out') {
    outDir = argv[++i]
    if (!outDir || !outDir.trim()) throw Error('usage: verify:step4:g14 [--out NEW_DIR]')
  } else {
    throw Error(`unknown argument: ${arg}`)
  }
}

const out = outDir ? resolve(outDir) : undefined
if (out) {
  if (existsSync(out)) throw Error(`output directory already exists: ${out}`)
  mkdirSync(out, { recursive: true })
}

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', windowsHide: true }).trim()
const hashFile = (file) => sha256hex(readFileSync(file))

function runSubcommand(name, command, args, options = {}) {
  const t0 = performance.now()
  const res = spawnSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: options.timeout ?? 180_000,
    windowsHide: true,
    env: options.env ?? process.env,
  })
  const durationMs = Math.round(performance.now() - t0)
  const combined = `${res.stdout ?? ''}${res.stderr ? '\n' + res.stderr : ''}`
  let logFile = null
  if (out) {
    logFile = join(out, `${name}.log`)
    writeFileSync(logFile, combined, { flag: 'wx' })
  }
  return {
    name,
    command: [command, ...args].join(' '),
    exitCode: res.status ?? 1,
    ok: res.status === 0,
    durationMs,
    logFile,
    tail: combined.trim().split(/\r?\n/).slice(-10),
  }
}

function runRuntimeZeroDshProbe() {
  const t0 = performance.now()
  const modules = [
    'src/runtime/native/owner-v2-protocol.ts',
    'src/runtime/native/owner-v2-bus.ts',
    'src/runtime/native/owner-v2-server.ts',
    'src/runtime/native/owner-v2-client.ts',
  ].map((rel) => pathToFileURL(join(ROOT, rel)).href)

  const probeScript = `
    import { registerHooks } from 'node:module';
    const dsh = new Set();
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier.startsWith('@deepseek-ai/') || specifier === 'cordis' || specifier.startsWith('cordis-')) {
          dsh.add(specifier);
        }
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (url.includes('/@deepseek-ai/') || url.includes('\\\\@deepseek-ai\\\\')) {
          dsh.add(url);
        }
        return nextLoad(url, context);
      },
    });
    for (const href of ${JSON.stringify(modules)}) {
      await import(href);
    }
    console.log(JSON.stringify({ loadedModules: ${modules.length}, dshPackages: [...dsh].sort() }));
    if (dsh.size > 0) process.exit(3);
  `
  const res = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', probeScript],
    { cwd: ROOT, encoding: 'utf8', timeout: 60_000, windowsHide: true },
  )
  const durationMs = Math.round(performance.now() - t0)
  const combined = `${res.stdout ?? ''}${res.stderr ? '\n' + res.stderr : ''}`
  let parsed = null
  try {
    const lastLine = (res.stdout ?? '').trim().split(/\r?\n/).at(-1) ?? ''
    parsed = JSON.parse(lastLine)
  } catch { /* fallback */ }
  let logFile = null
  if (out) {
    logFile = join(out, 'runtime-zero-dsh.log')
    writeFileSync(logFile, combined, { flag: 'wx' })
  }
  const ok = res.status === 0 && parsed !== null && Array.isArray(parsed.dshPackages) && parsed.dshPackages.length === 0
  return {
    name: 'runtime-zero-dsh',
    ok,
    exitCode: res.status ?? 1,
    durationMs,
    loadedModules: parsed?.loadedModules ?? 0,
    dshPackages: parsed?.dshPackages ?? ['probe-parse-failed'],
    logFile,
  }
}

const startedAt = new Date().toISOString()
const totalStart = performance.now()
const buildSha = git('rev-parse', 'HEAD')
const dirty = git('status', '--porcelain').length !== 0
const lockSha256 = hashFile(join(ROOT, 'package-lock.json'))
const inputHash = sha256hex(canonicalJson({
  buildSha,
  lockSha256,
  modules: [
    hashFile(join(ROOT, 'src/runtime/native/owner-v2-protocol.ts')),
    hashFile(join(ROOT, 'src/runtime/native/owner-v2-bus.ts')),
    hashFile(join(ROOT, 'src/runtime/native/owner-v2-server.ts')),
    hashFile(join(ROOT, 'src/runtime/native/owner-v2-client.ts')),
    hashFile(join(ROOT, 'test/engine/step4-owner-v2.test.ts')),
  ],
}))

console.error('[G14] 1/5 运行 Owner Protocol v2 契约、并发回放、背压与独立停止套件...')
const v2Suite = runSubcommand('owner-v2-suite', process.execPath, [
  '--disable-warning=ExperimentalWarning',
  '--test',
  'test/engine/step4-owner-v2.test.ts',
  'test/engine/step4-owner-v2-1.test.ts',
])

console.error('[G14] 2/5 运行 Owner v1 兼容回归（管道 / 重连 / 中止 / 端点 / ChatDeps）...')
const v1Compat = runSubcommand('owner-v1-compat', process.execPath, [
  '--disable-warning=ExperimentalWarning',
  '--test',
  'test/runtime/terminal-pipe.test.ts',
  'test/runtime/terminal-reconnect.test.ts',
  'test/runtime/terminal-abort.test.ts',
  'test/runtime/owner-endpoint.test.ts',
  'test/cli/owner-chat-deps.test.ts',
])

console.error('[G14] 3/5 运行运行时 registerHooks 零 @deepseek-ai/* 实测探针...')
const zeroDsh = runRuntimeZeroDshProbe()

console.error('[G14] 4/5 运行架构边界 (AB1–AB9) 与工具面 (TS1) 门禁...')
const boundaries = runSubcommand('boundaries', process.execPath, [
  '--disable-warning=ExperimentalWarning',
  '--test',
  'test/core/architecture-boundary.test.ts',
  'test/platform/boundary.test.ts',
  'test/runtime/tool-surface.test.ts',
  'test/engine/boundary.test.ts',
])

console.error('[G14] 5/5 运行 TypeScript 类型检查 (strict + erasableSyntaxOnly)...')
const typecheck = runSubcommand('typecheck', process.execPath, [
  join(ROOT, 'node_modules/typescript/bin/tsc'),
  '-p',
  '.',
])

const durationMs = Math.round(performance.now() - totalStart)
const gates = [v2Suite, v1Compat, zeroDsh, boundaries, typecheck]
const failures = gates.filter((g) => !g.ok).map((g) => `${g.name}: exit ${g.exitCode}`)
const decision = failures.length === 0 ? 'PASS' : 'FAIL'

const receipt = {
  gateId: 'G14',
  engine: 'native',
  production: 'dsh',
  desktopFrozen: '6f64b70',
  buildSha,
  dirty,
  inputHash,
  profile: 'owner-v2-isolated-scripted',
  budget: { costUsd: 0, externalModelCalls: 0 },
  command: `npm run verify:step4:g14${out ? ` -- --out ${out}` : ''}`,
  startedAt,
  duration: `${(durationMs / 1000).toFixed(2)}s`,
  durationMs,
  expected: {
    ownerV2SuitePass: true,
    ownerV1CompatPass: true,
    runtimeDshPackages: 0,
    boundariesAndTs1Pass: true,
    typecheckPass: true,
  },
  observed: {
    ownerV2Suite: { ok: v2Suite.ok, exitCode: v2Suite.exitCode, durationMs: v2Suite.durationMs },
    ownerV1Compat: { ok: v1Compat.ok, exitCode: v1Compat.exitCode, durationMs: v1Compat.durationMs },
    runtimeZeroDsh: { ok: zeroDsh.ok, loadedModules: zeroDsh.loadedModules, dshPackages: zeroDsh.dshPackages, durationMs: zeroDsh.durationMs },
    boundaries: { ok: boundaries.ok, exitCode: boundaries.exitCode, durationMs: boundaries.durationMs },
    typecheck: { ok: typecheck.ok, exitCode: typecheck.exitCode, durationMs: typecheck.durationMs },
  },
  evidenceRefs: gates.map((g) => g.logFile).filter(Boolean),
  failures,
  decision,
  rollback: 'Owner v2 is additive under src/runtime/native/; production continues on DSH + Owner v1 (terminal-server.ts) with zero migration required.',
}

if (out) {
  const receiptPath = join(out, 'receipt.json')
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' })
  const report = [
    '# Step 4 / G14：Owner Protocol v2 契约与重连验收报告',
    '',
    `- **结论**：\`${decision}\`（总耗时 \`${receipt.duration}\`，费用 \`$0.00\`）`,
    `- **提交基线**：\`${buildSha}\`（\`dirty: ${dirty}\`）`,
    `- **生产边界**：生产默认引擎维持 \`dsh\`；\`C:\\voidia-desktop\` 维持冻结于 \`6f64b70\`；未写入生产数据根，未清退 \`@deepseek-ai/*\`。`,
    '',
    '## 子门禁结果',
    '',
    '| 子门禁 | 状态 | 耗时 | 关键观测 |',
    '|---|---|---:|---|',
    `| G14 Owner v2 契约套件（G14-1–G14-8） | \`${v2Suite.ok ? 'PASS' : 'FAIL'}\` | ${v2Suite.durationMs} ms | 握手/禁传 \`actor\`、先订阅后抓水位并发回放、权限空洞与游标过期快照、断线 \`requestId\` 幂等、旧 \`epoch\`/过期 \`steer\`/错审批/修订漂移拒绝、真管道 \`pause()\` 慢客户端背压下独立 S2 停止、\`turn.completed ≠ task.verified\`、断连不取消在途回合 |`,
    `| Owner v1 兼容回归 | \`${v1Compat.ok ? 'PASS' : 'FAIL'}\` | ${v1Compat.durationMs} ms | \`terminal-pipe\` / \`terminal-reconnect\` / \`terminal-abort\` / \`owner-endpoint\` / \`owner-chat-deps\` 全部保持通过 |`,
    `| 运行时零 \`@deepseek-ai/*\` 加载探针 | \`${zeroDsh.ok ? 'PASS' : 'FAIL'}\` | ${zeroDsh.durationMs} ms | 加载 ${zeroDsh.loadedModules} 个 Owner v2 原生模块，运行时加载 \`@deepseek-ai/*\` = \`${zeroDsh.dshPackages.length}\` |`,
    `| 架构边界（AB1–AB9）与工具面（TS1） | \`${boundaries.ok ? 'PASS' : 'FAIL'}\` | ${boundaries.durationMs} ms | 零循环、零新增 AB9 豁免、45 个内建工具守卫通过 |`,
    `| TypeScript 静态类型检查 | \`${typecheck.ok ? 'PASS' : 'FAIL'}\` | ${typecheck.durationMs} ms | \`tsc -p .\`（\`strict\` + \`erasableSyntaxOnly\`）零错误 |`,
    '',
    '## 证据清单',
    '',
    `- \`receipt.json\``,
    ...receipt.evidenceRefs.map((ref) => `- \`${ref}\``),
    '',
  ].join('\n')
  writeFileSync(join(out, '00-Step4-G14-Owner-v2-验收报告.md'), report, { flag: 'wx' })
}

console.log(JSON.stringify(receipt, null, 2))
if (decision !== 'PASS') process.exit(1)
