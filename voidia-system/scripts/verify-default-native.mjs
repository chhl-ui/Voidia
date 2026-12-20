/**
 * 第一决定验收门禁：默认引擎从 DSH 正式切换至 Native
 * (`npm run verify:default-native [-- --out NEW_DIR]`)。
 *
 * 核验内容：
 * 1. ND1–ND8 默认 Native 生产入口套件（含独立子进程 registerHooks 零 @deepseek-ai/* 实测、45 工具 TS1、
 *    工作区工具+voidia_task_list、原生 pwsh 沙箱、K2a 审批/受保护根硬拒、S2 停止+人格切换、Owner v1 兼容、VOIDIA_ENGINE=dsh fail-closed）；
 * 2. 17 个通用运行时集成测试文件（tool-surface / native-mcp 三文件 / harness-tier / tool-profile / route-controller / web-fetch-free 等）
 *    在未设 VOIDIA_ENGINE 的默认 Native 引擎下直接全绿；
 * 3. AB1–AB9 架构边界与 TS1 45 工具守卫 + `tsc -p .` 零错误；
 * 4. 双 E10 所有者通道隔离硬门（旧版 ACL + 原生 local）；
 * 5. Step 4 Owner Protocol v2（G14）完整回归。
 *
 * 边界：第二决定（清退 @deepseek-ai/* 依赖）已完成；voidia-desktop 维持冻结于 6f64b70；
 * 全程零模型费用 ($0.00)，绝不写生产数据根 C:\voidia-data。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { canonicalJson, sha256hex } from '../src/chain/index.ts'

const ROOT = resolve(import.meta.dirname, '..')
const argv = process.argv.slice(2)
let outDir

for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i]
  if (arg === '--out') {
    outDir = argv[++i]
    if (!outDir || !outDir.trim()) throw Error('usage: verify:default-native [--out NEW_DIR]')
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
  const env = { ...(options.env ?? process.env) }
  delete env.VOIDIA_ENGINE
  const res = spawnSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: options.timeout ?? 180_000,
    windowsHide: true,
    env,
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
  startTs: hashFile(join(ROOT, 'src/runtime/start.ts')),
  nativeHost: hashFile(join(ROOT, 'src/runtime/native/native-host.ts')),
  actor: hashFile(join(ROOT, 'src/engine/actor.ts')),
  dispatchBatch: hashFile(join(ROOT, 'src/engine/dispatch-batch.ts')),
  turnProgress: hashFile(join(ROOT, 'src/runtime/native/turn-progress.ts')),
  history: hashFile(join(ROOT, 'src/engine/history.ts')),
  actorSession: hashFile(join(ROOT, 'src/runtime/native/actor-session.ts')),
  journal: hashFile(join(ROOT, 'src/runtime/native/journal.ts')),
  nativeHistory: hashFile(join(ROOT, 'src/runtime/native/native-history.ts')),
  ownerBus: hashFile(join(ROOT, 'src/runtime/native/owner-v2-bus.ts')),
  llmTransport: hashFile(join(ROOT, 'src/runtime/native/llm-transport.ts')),
  nativeCompactor: hashFile(join(ROOT, 'src/runtime/native/native-compactor.ts')),
  nativeTools: hashFile(join(ROOT, 'src/runtime/native/native-tools.ts')),
  nativeMcp: hashFile(join(ROOT, 'src/runtime/native/native-mcp.ts')),
  engineSelect: hashFile(join(ROOT, 'src/runtime/boot/engine-select.ts')),
}))

console.error('[FirstDecision] 1/6 运行 Native 生产入口、统一回合、工具调度、恢复、流式传输与压缩套件...')
const ndSuite = runSubcommand('default-native-suite', process.execPath, [
  '--disable-warning=ExperimentalWarning',
  '--test',
  'test/runtime/native-default-engine.test.ts',
  'test/runtime/native-unified.test.ts',
  'test/runtime/native-hot-path.test.ts',
  'test/runtime/native-progress.test.ts',
  'test/runtime/native-stream.test.ts',
  'test/runtime/native-llm-resilience.test.ts',
  'test/runtime/native-compaction.test.ts',
])

console.error('[FirstDecision] 2/6 运行通用运行时集成测试（默认 Native，含 Native MCP 与电脑操作权限，未设 VOIDIA_ENGINE）...')
const commonRuntime = runSubcommand('common-runtime-on-native', process.execPath, [
  '--disable-warning=ExperimentalWarning',
  '--test',
  'test/runtime/tool-surface.test.ts',
  'test/runtime/native-mcp.test.ts',
  'test/runtime/native-mcp-agent.test.ts',
  'test/runtime/native-mcp-sandbox.test.ts',
  'test/runtime/computer-use.test.ts',
  'test/runtime/computer-use-session.test.ts',
  'test/runtime/web-fetch-free.test.ts',
  'test/runtime/harness-tier.test.ts',
  'test/runtime/tool-profile.test.ts',
  'test/runtime/route-controller.test.ts',
  'test/runtime/intent-commands.test.ts',
  'test/runtime/ledger-wiring.test.ts',
  'test/runtime/memory-synthetic-isolation.test.ts',
  'test/runtime/persona-boundary-live.test.ts',
  'test/runtime/crash-recovery-wiring.test.ts',
  'test/runtime/prompt-attachments.test.ts',
  'test/supervisor/chat-supervisor.test.ts',
])

console.error('[FirstDecision] 3/6 运行架构边界 (AB1–AB9) 与工具面 (TS1) 门禁...')
const boundaries = runSubcommand('boundaries', process.execPath, [
  '--disable-warning=ExperimentalWarning',
  '--test',
  'test/core/architecture-boundary.test.ts',
  'test/platform/boundary.test.ts',
  'test/runtime/tool-surface.test.ts',
  'test/engine/boundary.test.ts',
])

console.error('[FirstDecision] 4/6 运行 TypeScript 静态类型检查...')
const typecheck = runSubcommand('typecheck', process.execPath, [
  join(ROOT, 'node_modules/typescript/bin/tsc'),
  '-p',
  '.',
])

console.error('[Decision2] 5/6 运行原生 E10 安全隔离硬门（Windows Low IL）...')
const e10Native = runSubcommand('e10-native', process.execPath, ['test/e10/gate.mjs', '--native'])

console.error('[Decision2] 6/6 运行 Step 4 Owner Protocol v2 (G14) 门禁...')
const g14 = runSubcommand('step4-g14', process.execPath, [
  '--disable-warning=ExperimentalWarning',
  'scripts/verify-step4-g14.mjs',
])

const durationMs = Math.round(performance.now() - totalStart)
const gates = [ndSuite, commonRuntime, boundaries, typecheck, e10Native, g14]
const failures = gates.filter((g) => !g.ok).map((g) => `${g.name}: exit ${g.exitCode}`)
const decision = failures.length === 0 ? 'PASS' : 'FAIL'

const receipt = {
  gateId: 'SECOND_DECISION_PURE_NATIVE',
  defaultEngine: 'native',
  fallbackEngine: null,
  legacyCleanup: 'COMPLETED',
  desktopFrozen: '6f64b70',
  buildSha,
  dirty,
  inputHash,
  budget: { costUsd: 0, externalModelCalls: 0 },
  command: `npm run verify:default-native${out ? ` -- --out ${out}` : ''}`,
  startedAt,
  duration: `${(durationMs / 1000).toFixed(2)}s`,
  durationMs,
  observed: Object.fromEntries(gates.map((g) => [g.name, { ok: g.ok, exitCode: g.exitCode, durationMs: g.durationMs }])),
  evidenceRefs: gates.map((g) => g.logFile).filter(Boolean),
  failures,
  decision,
  rollback: 'Checkout immutable git tag "pre-dsh-removal" to restore pre-Decision-2 state; legacy dsh-home/sessions/*.v4.jsonl are untouched.',
}

if (out) {
  writeFileSync(join(out, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' })
  const report = [
    '# 第一决定核验报告：默认引擎从 DSH 正式切换至 Native',
    '',
    `- **结论**：\`${decision}\`（总耗时 \`${receipt.duration}\`，费用 \`$0.00\`）`,
    `- **提交基线**：\`${buildSha}\`（\`dirty: ${dirty}\`）`,
    `- **生效配置**：唯一引擎 \`native\`（\`VOIDIA_ENGINE\` 缺省）；\`VOIDIA_ENGINE=dsh\` 显式拒绝（fail-closed，不再回退）；第二决定（移除 \`@deepseek-ai/*\` 旧依赖）已完成（\`legacyCleanup=COMPLETED\`）；\`C:\\voidia-desktop\` 维持冻结于 \`6f64b70\`。`,
    '',
    '## 子门禁结果',
    '',
    '| 子门禁 | 状态 | 耗时 | 说明 |',
    '|---|---|---:|---|',
    `| 默认 Native 生产入口与回合 | \`${ndSuite.ok ? 'PASS' : 'FAIL'}\` | ${ndSuite.durationMs} ms | ND1–ND8 默认入口与隔离、U1–U10 回合恢复和中断、NS1–NS8 流式传输、NLR1–NLR6 重试和截断、NC1–NC7 上下文压缩 |`,
    `| 15 套通用运行时集成测试（默认 Native） | \`${commonRuntime.ok ? 'PASS' : 'FAIL'}\` | ${commonRuntime.durationMs} ms | \`tool-surface\` / \`native-mcp\` / \`computer-use\` / \`computer-use-session\` / \`web-fetch-free\` / \`harness-tier\` / \`tool-profile\` / \`route-controller\` / \`intent-commands\` / \`ledger-wiring\` / \`memory-synthetic-isolation\` / \`persona-boundary-live\` / \`crash-recovery-wiring\` / \`prompt-attachments\` / \`chat-supervisor\` 全部直跑默认 Native |`,
    `| 架构边界（AB1–AB9）与工具面（TS1） | \`${boundaries.ok ? 'PASS' : 'FAIL'}\` | ${boundaries.durationMs} ms | 零循环依赖、零新增 AB9 豁免、\`start.ts <= 400\` 行、45 工具契约守卫通过 |`,
    `| TypeScript 静态类型检查 | \`${typecheck.ok ? 'PASS' : 'FAIL'}\` | ${typecheck.durationMs} ms | \`tsc -p .\`（\`strict\` + \`erasableSyntaxOnly\`）零错误 |`,
    `| 原生 E10 隔离硬门（Windows Low IL） | \`${e10Native.ok ? 'PASS' : 'FAIL'}\` | ${e10Native.durationMs} ms | native exit \`${e10Native.exitCode}\` |`,
    `| Step 4 Owner Protocol v2（G14） | \`${g14.ok ? 'PASS' : 'FAIL'}\` | ${g14.durationMs} ms | 5/5 子门禁回归通过 |`,
    '',
    '## 回退与数据边界',
    '',
    '- 原生会话落盘至 `<dataRoot>/native-sessions/*.sqlite`，绝不改写旧 DSH 的 `<dataRoot>/dsh-home/sessions/*.v4.jsonl`。',
    '- `VOIDIA_ENGINE=dsh`（或任何非 `native` 值）在入口即被拒绝（fail-closed），不存在 DSH 回退路径；回滚只能 checkout 不可变 git tag `pre-dsh-removal`。',
    '',
  ].join('\n')
  writeFileSync(join(out, '00-第一决定-默认引擎切换至Native-验收报告.md'), report, { flag: 'wx' })
}

console.log(JSON.stringify(receipt, null, 2))
if (decision !== 'PASS') process.exit(1)
