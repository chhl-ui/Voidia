/**
 * 压缩预算不变量：`maxOutputTokens` 必须先给消息与 headroom 让出位置（基于单一强类型配置源 `voidia-config.ts`）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { DEFAULT_VOIDIA_CONFIG, parseVoidiaConfig } from '../../src/runtime/config/voidia-config.ts'
import { headroomForWindow, resolveCompactionBudget } from '../../src/runtime/context/compaction-budget.ts'
import { MODEL_PROFILES } from '../../src/runtime/providers/model-profile.ts'

const EXAMPLE_CONFIG = fileURLToPath(new URL('../../voidia.config.example.json', import.meta.url))

function effectiveMaxTokens(): number {
  const raw = JSON.parse(readFileSync(EXAMPLE_CONFIG, 'utf8'))
  return parseVoidiaConfig(raw).compaction.maxOutputTokens
}

test('C1 产品配置必须显式声明 maxOutputTokens——与默认配置同源且不为超大值', () => {
  const maxTokens = effectiveMaxTokens()
  assert.equal(maxTokens, DEFAULT_VOIDIA_CONFIG.compaction.maxOutputTokens)
  assert.ok(maxTokens <= 32_768, `maxOutputTokens=${maxTokens} 过大，会吃光小窗口的消息预算`)
})

test('C2 每个模型预设的压缩预算都必须为正且占窗口至少一半——否则压缩静默不触发或频繁触发', () => {
  const maxTokens = effectiveMaxTokens()
  assert.ok(Number.isSafeInteger(maxTokens) && maxTokens > 0, `maxTokens 必须是正整数，实测 ${maxTokens}`)
  const budget = resolveCompactionBudget({})
  for (const p of MODEL_PROFILES) {
    const headroom = headroomForWindow(p.contextWindow, budget)
    const messageBudget = p.contextWindow - maxTokens
    const pressureBudget = messageBudget - headroom
    assert.ok(
      pressureBudget > 0,
      `${p.id}（窗口 ${p.contextWindow}）：${p.contextWindow} − ${maxTokens} − ${headroom} = ${pressureBudget} ≤ 0，压缩不会触发`,
    )
    assert.ok(
      pressureBudget / p.contextWindow >= 0.5,
      `${p.id}（窗口 ${p.contextWindow}）：压力预算占比 ${(pressureBudget / p.contextWindow * 100).toFixed(1)}% < 50%`,
    )
  }
})

test('C3 maxTokens 不能把单次输出挤没——至少留 4096 token 的回复空间', () => {
  const maxTokens = effectiveMaxTokens()
  assert.ok(maxTokens >= 4096, `maxTokens = ${maxTokens} 过小，长报告会被截断`)
})
