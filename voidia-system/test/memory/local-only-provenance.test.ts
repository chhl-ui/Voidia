/**
 * M3 复检：local-only 来源在 turn / summary / fact / observation 上持久化，
 * 并在检索、近期情景与巩固路径中可识别，避免跨会话注入时丢失隐私锁。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MemoryStore, type TextGenerator } from '../../src/memory/index.ts'
import { summarizeSession } from '../../src/memory/summarize.ts'
import { makeTmp } from '../support/tmp.ts'

function fakeGen(replies: string[]): TextGenerator & { prompts: string[] } {
  const prompts: string[] = []
  let i = 0
  return {
    model: 'fake-1',
    prompts,
    async generate(prompt: string): Promise<string> {
      prompts.push(prompt)
      const reply = replies[Math.min(i, replies.length - 1)] ?? ''
      i += 1
      return reply
    },
  }
}

test('LOP1 local-only turn 在检索与近期情景中保留 sensitivity', () => {
  const t = makeTmp('voidia-lop1-')
  const store = MemoryStore.open(t.db())
  try {
    store.recordTurn({
      actor: 'system', sessionId: 's-local', turnIndex: 0, speaker: 'user',
      text: '机密项目代号 蓝鲸-7 的预算上限是 900 万',
      sensitivity: 'local-only',
    })
    const hits = store.search({ text: '蓝鲸-7 预算', limit: 5 })
    const turnHit = hits.find((h) => h.kind === 'turn')
    assert.ok(turnHit, '应检索到 local-only turn')
    assert.equal(turnHit!.sensitivity, 'local-only')

    const recent = store.recentTurns({ excludeSessionId: 's-other', excludeSyntheticSessions: true })
    assert.equal(recent[0]?.sensitivity, 'local-only')
  } finally {
    t.cleanup(store)
  }
})

test('LOP2 摘要继承 local-only；非回环路径下巩固跳过 local-only turn，正常路径下事实继承标记', async () => {
  const t = makeTmp('voidia-lop2-')
  const store = MemoryStore.open(t.db())
  try {
    store.recordTurn({
      actor: 'system', sessionId: 's-local', turnIndex: 0, speaker: 'user',
      text: '机密文件说 UNPUBLISHED_OPTICS_FORMULA_ALPHA 是 42.7',
      sensitivity: 'local-only',
    })
    store.recordTurn({
      actor: 'system', sessionId: 's-local', turnIndex: 1, speaker: 'assistant',
      text: '已记录该机密参数',
      sensitivity: 'local-only',
    })

    const summaryGen = fakeGen(['会话摘要：机密参数 42.7 已记录'])
    const sum = await summarizeSession({ store, generator: summaryGen }, { sessionId: 's-local' })
    assert.ok(sum, '应写入摘要')
    const summaries = store.recentSummaries({ excludeSubjectId: 's-other' })
    assert.equal(summaries[0]?.sensitivity, 'local-only')

    // 非回环目标：skipLocalOnly=true 时不得把 local-only turn 送进 generator。
    const skipGen = fakeGen(['[]'])
    const skipped = await store.consolidateFacts({ generator: skipGen, skipLocalOnly: true })
    assert.equal(skipped.turns, 0)
    assert.equal(skipGen.prompts.length, 0, 'skipLocalOnly 不应触发云端生成')

    // 正常路径：事实与观察继承 local-only。
    const factGen = fakeGen([JSON.stringify([
      { subject: '博士', predicate: '机密参数', object: 'UNPUBLISHED_OPTICS_FORMULA_ALPHA=42.7', source_index: 0 },
    ])])
    const res = await store.consolidateFacts({ generator: factGen, limit: 10, batchSize: 10 })
    assert.equal(res.turns, 2)
    const hits = store.search({ text: 'UNPUBLISHED_OPTICS_FORMULA_ALPHA', limit: 10 })
    const fact = hits.find((h) => h.kind === 'fact')
    assert.ok(fact, '应写入抽取事实')
    assert.equal(fact!.sensitivity, 'local-only')
  } finally {
    t.cleanup(store)
  }
})
