/**
 * 点阵帧动效的纯算法契约。DOM 级动画由 dev/mock-main.cjs 的 pixel-motion 场景与截图复核。
 */
'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const M = require(path.join(__dirname, '..', 'renderer', 'pixel', 'motion.js'))

test('MOTION-01 点阵数字滚动：个位先停、高位后停，最后一帧落到目标数字', () => {
  const plans = M.digitRollPlan('0019', '0020', 1)
  assert.equal(plans[0], null)
  assert.equal(plans[1], null)
  assert.ok(plans[2] && plans[3])
  // 索引 3 是个位（place 0），必须严格早于十位停下。
  assert.equal(plans[3].place, 0)
  assert.equal(plans[2].place, 1)
  assert.ok(plans[3].steps < plans[2].steps, '个位的结束帧应小于十位')
  assert.equal(plans[2].frames.at(-1), 2)
  assert.equal(plans[2].frames[0], 1)
  assert.equal(plans[3].frames.at(-1), 0)
  assert.equal(plans[3].frames[0], 9)
  // 只允许 +1 逐帧变化。
  for (const p of [plans[2], plans[3]]) {
    for (let i = 1; i < p.frames.length; i++) assert.equal(p.frames[i], (p.frames[i - 1] + 1) % 10)
  }
})

test('MOTION-02 点阵数字滚动：数值下降时向下翻，多位变化仍严格按位停', () => {
  const plans = M.digitRollPlan('0129', '0099', -1)
  const changed = plans.filter(Boolean)
  assert.equal(changed.length, 2) // 百位 1→0、十位 2→9（向下 2→1→0→9）、个位 9 不变
  assert.ok(changed.every((p) => p.direction === -1))
  const ordered = [...changed].sort((a, b) => a.place - b.place)
  for (let i = 1; i < ordered.length; i++) assert.ok(ordered[i].steps > ordered[i - 1].steps, '高位结束帧应晚于低位')
  const tens = ordered.find((p) => p.place === 1)
  assert.deepEqual(tens.frames.slice(0, 4), [2, 1, 0, 9])
  assert.equal(tens.frames.at(-1), 9)
  assert.equal(ordered.find((p) => p.place === 2).frames.at(-1), 0)
})

test('MOTION-03 数值方向：能读逗号、货币、百分号；读不出时默认向上', () => {
  assert.equal(M.rollDirection('$0.0019', '$0.0048'), 1)
  assert.equal(M.rollDirection('1,299', '998'), -1)
  assert.equal(M.rollDirection('12%', '8%'), -1)
  assert.equal(M.rollDirection('—', '2'), 1)
})

test('MOTION-04 点阵柱状图先左到右、列内自下而上', () => {
  const order = M.chartRevealOrder([2, 1, 3], 4)
  assert.deepEqual(order, [
    { col: 0, row: 0 }, { col: 0, row: 1 },
    { col: 1, row: 0 },
    { col: 2, row: 0 }, { col: 2, row: 1 }, { col: 2, row: 2 },
  ])
  // 最后点亮的是最右一列的最高点。
  assert.deepEqual(order.at(-1), { col: 2, row: 2 })
})

test('MOTION-05 溶解转场：洗牌是完整排列且同种子可复现', () => {
  const a = M.seededShuffle(100, 20261216)
  const b = M.seededShuffle(100, 20261216)
  assert.deepEqual(a, b)
  assert.deepEqual([...a].sort((x, y) => x - y), Array.from({ length: 100 }, (_, i) => i))
  const d = M.dissolveClipPath([0, 1, 2], 2, 2, 10, 8)
  assert.equal(d, 'M0.00 0.00H20.00V8.00H0.00ZM0.00 8.00H10.00V16.00H0.00Z')
  assert.equal(M.dissolveClipPath([], 2, 2, 10, 8), '')
  assert.equal(M.DISSOLVE_MS, 400)
})

test('MOTION-06 20 格加载条每格 5%，只在 0..20 之间跳变', () => {
  assert.equal(M.FRAME_LOADER_CELLS, 20)
  assert.equal(M.loaderPercent(0), 0)
  assert.equal(M.loaderPercent(1), 5)
  assert.equal(M.loaderPercent(7), 35)
  assert.equal(M.loaderPercent(20), 100)
  assert.equal(M.loaderPercent(99), 100)
  assert.equal(M.loaderPercent(-3), 0)
})

test('MOTION-07 四档渐变网点：每次只走一档并夹在 0..4', () => {
  assert.equal(M.HALFTONE_MAX, 4)
  assert.deepEqual([0, 1, 2, 3, 4].map((n) => M.halftoneNext(n, 1)), [1, 2, 3, 4, 4])
  assert.deepEqual([4, 3, 2, 1, 0].map((n) => M.halftoneNext(n, -1)), [3, 2, 1, 0, 0])
})

test('MOTION-08 逐字光标先闪两轮，再逐字，数字高亮，完成时消失', () => {
  // 前 280ms：70ms 一个帧；亮、灭、亮、灭 = 闪两次。
  assert.equal(M.typewriterFrame(0, 20, false).cursorOn, true)
  assert.equal(M.typewriterFrame(70, 20, false).cursorOn, false)
  assert.equal(M.typewriterFrame(140, 20, false).cursorOn, true)
  assert.equal(M.typewriterFrame(210, 20, false).cursorOn, false)
  const atBlinkEnd = M.typewriterFrame(280, 20, true)
  assert.equal(atBlinkEnd.blinkDone, true)
  assert.equal(atBlinkEnd.cursorOn, true)
  assert.equal(atBlinkEnd.shown, 0)
  const typedOne = M.typewriterFrame(280 + atBlinkEnd.perChar, 20, true)
  assert.ok(typedOne.shown >= 1)
  const allShown = 280 + atBlinkEnd.perChar * 20 + 10
  const stillStreaming = M.typewriterFrame(allShown, 20, true)
  assert.equal(stillStreaming.shown, 20)
  assert.equal(stillStreaming.complete, false) // 流未结束，光标仍在
  assert.equal(M.typewriterFrame(allShown, 20, false).complete, true) // 结束即移除光标
  assert.match(M.highlightNumbersHtml('剩余 $4.94，共 <12> 项'), /<span class="num">4\.94<\/span>/)
  assert.ok(M.highlightNumbersHtml('<12>').includes('&lt;<span class="num">12</span>&gt;'))
})

test('MOTION-09 点阵图标只用 SVG 方块且强调色只来自 px-o 类', () => {
  const svg = M.pixelSvg('mark')
  assert.match(svg, /^<svg /)
  assert.ok(svg.includes('<rect '))
  assert.ok(!/<(path|circle|text)/.test(svg))
  assert.ok(svg.includes('px-o'))
  assert.ok(!/#[0-9a-f]{3,6}/i.test(svg), '颜色由 CSS 令牌提供，不在图标里写死')
  const digits = M.pixelDigitsSvg('01')
  assert.match(digits, /viewBox="0 0 7 5"/)
  assert.ok((digits.match(/<rect /g) || []).length > 0, '点阵数字 SVG 必须真的有方块，不是空壳')
})

test('MOTION-10 仅使用离散帧：源码不包含 CSS 平滑缓动或淡入淡出属性', () => {
  const fs = require('node:fs')
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'pixel', 'motion.js'), 'utf8')
  // 文档注释里可以说明不使用；实现里不应出现 requestAnimationFrame 之外的补间。
  assert.ok(!/bezier-easing|ease-in-out|ease-out|linear-gradient\(/i.test(src))
  assert.match(src, /requestAnimationFrame/)
  assert.match(src, /performance\.now/)
})
