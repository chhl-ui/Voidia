/**
 * RM：Wave 5 renderer/lib/motion.ts（React 渲染层纯算法）与 legacy renderer/pixel/motion.js 等价性漂移测试。
 * Node 24 直接导入 .ts 受 package.json "type":"commonjs" 影响，故复制为临时 .mts 再动态 import。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const here = path.dirname(fileURLToPath(import.meta.url))
const legacy = require('../renderer/pixel/motion.js')

async function loadPort() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voidia-renderer-motion-'))
  try {
    const src = fs.readFileSync(path.join(here, '..', 'src', 'renderer', 'lib', 'motion.ts'), 'utf8')
    const file = path.join(dir, 'motion.mts')
    fs.writeFileSync(file, src)
    return await import(pathToFileURL(file).href)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('RM1 点阵数字滚动计划与 legacy 逐字段一致，且个位先停、高位后停', async () => {
  const m = await loadPort()
  for (const [from, to, dir] of [['12', '47', 1], ['100', '099', -1], ['0', '9', 1], ['000', '500', 1], ['77', '77', 1]]) {
    assert.deepEqual(m.digitRollPlan(from, to, dir, 40), legacy.digitRollPlan(from, to, dir, 40), `${from}->${to} dir=${dir}`)
  }
  const plan = m.digitRollPlan('00', '47', 1, 40)
  // 索引 1 为个位、索引 0 为十位；个位先停（步数少），十位后停。
  assert.ok(plan[0] && plan[1] && plan[0].steps > plan[1].steps)
})

test('RM2 柱图点亮顺序 / 加载条百分比 / 网点档位与 legacy 一致', async () => {
  const m = await loadPort()
  for (const [counts, rows] of [[[1, 0, 5, 10], 10], [[0, 0], 10], [[3, 7], 8]]) {
    assert.deepEqual(m.chartRevealOrder(counts, rows), legacy.chartRevealOrder(counts, rows))
  }
  for (let c = -2; c <= 24; c++) assert.equal(m.loaderPercent(c), legacy.loaderPercent(c))
  for (let l = 0; l <= 5; l++) {
    assert.equal(m.halftoneNext(l, 1), legacy.halftoneNext(l, 1))
    assert.equal(m.halftoneNext(l, -1), legacy.halftoneNext(l, -1))
  }
})

test('RM3 逐字帧函数抽样与 legacy 一致', async () => {
  const m = await loadPort()
  for (const e of [0, 69, 70, 279, 280, 600, 1500, 2900, 5000]) {
    for (const streaming of [true, false]) {
      assert.deepEqual(m.typewriterFrame(e, 120, streaming), legacy.typewriterFrame(e, 120, streaming), `e=${e} streaming=${streaming}`)
    }
  }
})

test('RM4 字形表 / 图标表 / 洗牌与 legacy 一致', async () => {
  const m = await loadPort()
  for (let d = 0; d <= 9; d++) assert.deepEqual(m.DIGIT_ROWS[d], legacy.DIGIT_ROWS[d])
  for (const [name, rows] of Object.entries(legacy.ICON_PATHS)) {
    assert.equal((m.ICON_ROWS[name] || []).join(''), rows, name)
  }
  assert.deepEqual(m.seededShuffle(24, 7), legacy.seededShuffle(24, 7))
  assert.equal(m.shortDate('2026-12-03'), legacy.shortDate('2026-12-03'))
})
