/** R3 · external Zemax adapter canonical-source guards (Python wrapper regressions). */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const lde = readFileSync(fileURLToPath(new URL('../../tools/zemax-control/lde.py', import.meta.url)), 'utf8')
const cmd = readFileSync(fileURLToPath(new URL('../../tools/zemax-control/zemax-cli.cmd', import.meta.url)), 'utf8')
const cli = readFileSync(fileURLToPath(new URL('../../tools/zemax-control/cli.py', import.meta.url)), 'utf8')
const optimization = readFileSync(fileURLToPath(new URL('../../tools/zemax-control/optimization.py', import.meta.url)), 'utf8')
const analysis = readFileSync(fileURLToPath(new URL('../../tools/zemax-control/analysis.py', import.meta.url)), 'utf8')
const tolerance = readFileSync(fileURLToPath(new URL('../../tools/zemax-control/tolerance.py', import.meta.url)), 'utf8')
const batchRaytrace = readFileSync(fileURLToPath(new URL('../../tools/zemax-control/batch_raytrace.py', import.meta.url)), 'utf8')
const quickAdjust = readFileSync(fileURLToPath(new URL('../../tools/zemax-control/quick_adjust.py', import.meta.url)), 'utf8')
const catalog = readFileSync(fileURLToPath(new URL('../../tools/zemax-control/catalog.py', import.meta.url)), 'utf8')
const daemon = readFileSync(fileURLToPath(new URL('../../tools/zemax-control/daemon.py', import.meta.url)), 'utf8')

test('R3-T1 get_all_surfaces 使用 ZOS 0 基行号，不能再遍历 1..N 触发 NRE', () => {
  assert.match(lde, /for i in range\(0, self\.number_of_rows\)/)
  assert.doesNotMatch(lde, /for i in range\(1, self\.number_of_rows \+ 1\)/)
})

test('R3-T2 一阶字段按 ZOS 原位序命名，错误旧键与混叫已删除', () => {
  for (const k of ['paraxial_working_f_number', 'real_working_f_number', 'paraxial_image_height', 'paraxial_magnification']) {
    assert.ok(lde.includes('"' + k + '"'), `missing ${k}`)
  }
  assert.ok(!lde.includes('"focal_length": data[1]'), '不能再把 F/# 叫 focal_length')
  assert.ok(!lde.includes('"entrance_pupil_diameter": data[2]'), '不能再把 real F/# 叫 entrance_pupil_diameter')
})

test('R3-T3 .cmd 缺 venv 必须显式失败，不得回退 PATH python；cli.py 不导入包触发 pythonnet', () => {
  assert.match(cmd, /Refusing to fall back to PATH python/)
  assert.ok(!/\bpython\s+"%~dp0cli\.py"/.test(cmd))
  assert.ok(!cli.includes('from zemax_control.daemon import'))
  assert.ok(cli.includes('DEFAULT_ENDPOINT_PATH ='))
  assert.match(cmd, /Python environment was denied/)
})

test('R3-T7 --json 子命令前后都可解析；start 等就绪超时只终止本次拉起的 daemon', () => {
  assert.match(cli, /raw_argv = \["--json"\] \+ \[a for a in raw_argv if a != "--json"\]/)
  assert.match(cli, /ns = parser\.parse_args\(raw_argv\)/)
  assert.match(cli, /Timed out waiting for readiness: stop only the daemon process this call/)
  assert.match(cli, /proc\.terminate\(\)/)
})

test('R3-T9 优化器与分析器对 ZOS-API 返回 None 显式抛领域异常，避免裸 NoneType.GetType', () => {
  for (const fn of ['OpenLocalOptimization', 'OpenGlobalOptimization', 'OpenHammerOptimization']) {
    assert.match(optimization, new RegExp(`_format_none_tool_error\\("${fn}"`))
  }
  assert.match(analysis, /if analysis_obj is None:\r?\n\s+raise AnalysisError\(/)
})

test('R3-T10 其余工具封装补齐 CurrentTool None 保护；GlobalOptimizer 兼容方法型 CurrentMeritFunction；daemon 支持 keep_tool 与 /close-tool', () => {
  for (const [src, name] of [
    [tolerance, 'OpenTolerancing'],
    [batchRaytrace, 'OpenBatchRayTrace'],
    [quickAdjust, 'OpenQuickAdjust'],
    [catalog, 'OpenLensCatalogs'],
    [catalog, 'OpenMaterialsCatalog'],
  ] as const) {
    assert.match(src, new RegExp(`${name}.*CurrentTool`, 's'))
  }
  assert.match(optimization, /CurrentMeritFunction01/)
  assert.match(daemon, /def close_current_tool\(self\)/)
  assert.match(daemon, /"\/close-tool"/)
  assert.match(daemon, /not self\._same_tool\(tool_after, tool_before\) and \(not ok or not keep_tool\)/)
  assert.match(daemon, /"current_tool": current_tool/)
})
