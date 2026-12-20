/**
 * 战术工具遥测盒与工作脉络纯逻辑单元测试。
 */
'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const td = require('../renderer/workbench/tool-deck.js')

test('TD1 inferKind 正确分类 8 类工具并优先尊重显式 kind', () => {
  assert.equal(td.inferKind('pwsh'), 'shell')
  assert.equal(td.inferKind('read'), 'read')
  assert.equal(td.inferKind('edit'), 'edit')
  assert.equal(td.inferKind('write'), 'edit')
  assert.equal(td.inferKind('grep'), 'search')
  assert.equal(td.inferKind('glob'), 'search')
  assert.equal(td.inferKind('voidia_memory_recall'), 'memory')
  assert.equal(td.inferKind('voidia_task_status'), 'task')
  assert.equal(td.inferKind('voidia_web_search'), 'web')
  assert.equal(td.inferKind('custom_tool'), 'other')
  assert.equal(td.inferKind('custom_tool', 'shell'), 'shell')
})

test('TD2 fmtDuration 覆盖毫秒、秒、分钟与非法输入', () => {
  assert.equal(td.fmtDuration(420), '420ms')
  assert.equal(td.fmtDuration(1460), '1.5s')
  assert.equal(td.fmtDuration(72000), '1m 12s')
  assert.equal(td.fmtDuration(-5), '')
  assert.equal(td.fmtDuration(NaN), '')
})

test('TD3 buildUnifiedDiff 生成带行号的红绿变更与上下文并统计增删行数', () => {
  const oldText = 'line1\nline2\nline3\nconst x = 1\nconst y = 2\nend1\nend2\nend3'
  const newText = 'line1\nline2\nline3\nconst x = 42\nconst y = 2\nconst z = 3\nend1\nend2\nend3'
  const diff = td.buildUnifiedDiff(oldText, newText)
  assert.equal(diff.removed, 2)
  assert.equal(diff.added, 3)
  assert.equal(diff.truncated, false)
  assert.ok(diff.lines.some((l) => l.type === 'ctx' && l.text === 'line3'))
  assert.ok(diff.lines.some((l) => l.type === 'del' && l.text === 'const x = 1'))
  assert.ok(diff.lines.some((l) => l.type === 'add' && l.text === 'const x = 42'))
  assert.ok(diff.lines.some((l) => l.type === 'add' && l.text === 'const z = 3'))
})

test('TD4 parseSummaryFields 解析归档摘要结构化键值行', () => {
  const text = '任务ID：app_optics_learning\n当前状态：已完成第1-4章，第5-22章待学习\n下一步待办：继续学习第五章（光学系统中的光阑）\n补充说明'
  const parsed = td.parseSummaryFields(text)
  assert.equal(parsed.fields.length, 3)
  assert.equal(parsed.fields[1].key, '当前状态')
  assert.equal(parsed.fields[2].key, '下一步待办')
  assert.deepEqual(parsed.plain, ['补充说明'])
})

test('TD5 inferLangFromPath 按后缀推断高亮语言', () => {
  assert.equal(td.inferLangFromPath('C:\\voidia-system\\src\\app.ts'), 'ts')
  assert.equal(td.inferLangFromPath('build_ppt.py'), 'python')
  assert.equal(td.inferLangFromPath('deploy.ps1'), 'pwsh')
  assert.equal(td.inferLangFromPath('unknown.bin'), 'text')
})

test('TD6 fmtCompactTokens 格式化 0 / 百 / K / M / B', () => {
  assert.equal(td.fmtCompactTokens(0), '0')
  assert.equal(td.fmtCompactTokens(842), '842')
  assert.equal(td.fmtCompactTokens(12_400), '12.4K')
  assert.equal(td.fmtCompactTokens(744_000_000), '744M')
  assert.equal(td.fmtCompactTokens(4_000_000_000), '4.0B')
})

test('TD7 buildTokenHeatmap / buildWeeklySeries / buildCumulativeSeries 完整覆盖近一年窗口与累计单调性', () => {
  const days = [
    { day: '2026-11-14', inputTokens: 1000, outputTokens: 50000, cacheReadTokens: 5000000, cacheWriteTokens: 0, totalTokens: 5051000, calls: 80, usd: 0.2 },
    { day: '2026-12-02', inputTokens: 400000, outputTokens: 100000, cacheReadTokens: 9500000, cacheWriteTokens: 0, totalTokens: 10000000, calls: 210, usd: 0.4 },
    { day: '2026-12-03', inputTokens: 500000, outputTokens: 40000, cacheReadTokens: 6000000, cacheWriteTokens: 0, totalTokens: 6540000, calls: 150, usd: 0.25 },
  ]
  const hm = td.buildTokenHeatmap(days, '2026-12-03')
  assert.ok(hm.weeks.length >= 52 && hm.weeks.length <= 54)
  const inWinCells = hm.weeks.flat().filter((c) => c.inWindow)
  assert.equal(inWinCells.length, 365, '近一年窗口应精确覆盖 365 天')
  const peakCell = inWinCells.find((c) => c.day === '2026-12-02')
  assert.equal(peakCell?.level, 4, '峰值日应为最高色阶 4')
  const emptyCell = inWinCells.find((c) => c.day === '2026-06-01')
  assert.equal(emptyCell?.level, 0, '无消费日色阶为 0')

  const wk = td.buildWeeklySeries(days, '2026-12-03')
  assert.equal(wk.bars.length, hm.weeks.length)
  assert.equal(wk.maxWeekTokens, 16_540_000)

  const cum = td.buildCumulativeSeries(days, '2026-12-03')
  assert.equal(cum.totalTokens, 21_591_000)
  for (let i = 1; i < cum.points.length; i += 1) {
    assert.ok(cum.points[i].cumulativeTokens >= cum.points[i - 1].cumulativeTokens, '累计序列必须单调不减')
  }
})
