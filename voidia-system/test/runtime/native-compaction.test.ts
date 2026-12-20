/**
 * Native 生产级上下文压缩测试套件（M2-2 · NC1–NC7）：
 * - NC1: 真实窗口计量与 tokenMeter.measure(session)，消灭 capacity-unknown
 * - NC2: selectCompactionCutIndex 保留近期完整回合，绝不切开 toolCall/toolResult 对
 * - NC3: startRuntime 端到端压缩：滑出约束先落库 + includeOwnSession 回填 + SessionJournal summary + MemoryStore.putSummary
 * - NC4: 会话关闭重启（resume）后直接复用持久化 SessionJournal summary，不重复压缩
 * - NC5: 退化摘要（工具调用/过短/XML 标签/体积未缩减）fail-closed 保留原文不写坏摘要
 * - NC6: 单条遗忘（forgotten）后旧摘要自动失效回退存活原文
 * - NC7: VOIDIA_NATIVE_COMPACT=off 逃生开关跳过压缩
 */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import type { Event } from '../../src/engine/contracts.ts'
import { removals } from '../../src/engine/history.ts'
import type { NativeLlmRequest, NativeStreamChunk } from '../../src/runtime/native/actor-session.ts'
import { SessionJournal } from '../../src/runtime/native/journal.ts'
import {
  NativeCompactor,
  resolveActiveSummary,
  resolveNativeCompactEnabled,
  selectCompactionCutIndex,
} from '../../src/runtime/native/native-compactor.ts'
import { startRuntime } from '../../src/runtime/start.ts'
import { makeTmp } from '../support/tmp.ts'
import { withEnv } from '../support/env.ts'

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((p) => (p && typeof p === 'object' && 'text' in p ? String((p as { text?: unknown }).text ?? '') : ''))
    .join('\n')
}

test('NC1 真实窗口计量与 tokenMeter.measure(session)：消灭 capacity-unknown', async () => {
  const t = makeTmp('voidia-nc1-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(ws, { recursive: true })

  await withEnv({
    VOIDIA_ENGINE: 'native',
    DSH_CONTEXT_WINDOW: '32768',
    VOIDIA_COMPACT_MAX_TOKENS: '2048',
    VOIDIA_COMPACT_HEADROOM: '1024',
    VOIDIA_LOCAL_BACKEND_AUTOSTART: '0',
    VOIDIA_CLOCK: 'off',
    VOIDIA_DISTILL_ON_EXIT: '0',
    VOIDIA_CONSOLIDATE: 'off',
    VOIDIA_EVOLVE_SCHEDULER: 'off',
  }, async () => {
    const app = await startRuntime({
      dataRoot,
      workspace: ws,
      mode: 'normal',
      credentials: { DEEPSEEK_API_KEY: 'test' },
    })
    try {
      const llm = app.ctx.get('llm') as unknown as {
        setTestResponder(fn: (req: NativeLlmRequest) => AsyncIterable<NativeStreamChunk>): void
        resolveModelInfo(p: string, m: string): Promise<{ context: { contextWindow: number } }>
      }
      const meter = app.ctx.get('tokenMeter') as { measure(s: unknown): { totalTokens: number } | undefined }
      const agents = app.ctx.get('agents') as {
        create(o: unknown): Promise<{
          agent: {
            session: { id: string; requestHeader(): { config: { provider: string; model: string } } }
            followup(m: unknown): void
            whenIdle(): Promise<void>
          }
          dispose(): Promise<void>
        }>
      }

      llm.setTestResponder(() => (async function* () {
        yield { type: 'text-delta', text: '收到。' }
        yield { type: 'finish', reason: 'stop', usage: { inputTokens: 1234, outputTokens: 12 } }
      })())

      const handle = await agents.create({ sessionId: 'nc1-sess', agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' } })
      try {
        const hdr = handle.agent.session.requestHeader()
        assert.equal(hdr.config.provider, 'deepseek-official')
        assert.equal(hdr.config.model, 'deepseek-flash')

        const info = await llm.resolveModelInfo(hdr.config.provider, hdr.config.model)
        assert.equal(info.context.contextWindow, 32_768)

        handle.agent.followup('测一次真实计量')
        await handle.agent.whenIdle()

        const measured = meter.measure(handle.agent.session)
        assert.ok(measured !== undefined && measured.totalTokens >= 1234, `tokenMeter.measure 应返回实报 inputTokens，实测: ${JSON.stringify(measured)}`)
      } finally {
        await handle.dispose()
      }
    } finally {
      await app.dispose()
      t.cleanup()
    }
  })
})

test('NC2 selectCompactionCutIndex：保留近期完整回合且绝不切开 toolCall/toolResult 对', () => {
  const events: Event[] = [
    { seq: 1, turnId: 't1', kind: 'accepted', requestId: 'r1', text: 'u1', branch: 'main' },
    { seq: 2, turnId: 't1', kind: 'claimedInput' },
    { seq: 3, turnId: 't1', kind: 'invocation', id: 'e1', call: { callId: 'c1', name: 'read', args: {} }, text: '' },
    { seq: 4, turnId: 't1', kind: 'observation', id: 'e1', receipt: 'ok1', outcome: 'ok' },
    { seq: 5, turnId: 't1', kind: 'settling', text: 'a1', claim: false, revision: 0 },
    { seq: 6, turnId: 't1', kind: 'completed' },
    { seq: 7, turnId: 't2', kind: 'accepted', requestId: 'r2', text: 'u2', branch: 'main' },
    { seq: 8, turnId: 't2', kind: 'claimedInput' },
    { seq: 9, turnId: 't2', kind: 'invocation', id: 'e2', call: { callId: 'c2', name: 'read', args: {} }, text: '' },
    { seq: 10, turnId: 't2', kind: 'observation', id: 'e2', receipt: 'ok2', outcome: 'ok' },
    { seq: 11, turnId: 't2', kind: 'settling', text: 'a2', claim: false, revision: 0 },
    { seq: 12, turnId: 't2', kind: 'completed' },
    { seq: 13, turnId: 't3', kind: 'accepted', requestId: 'r3', text: 'u3', branch: 'main' },
    { seq: 14, turnId: 't3', kind: 'claimedInput' },
    { seq: 15, turnId: 't3', kind: 'invocation', id: 'e3', call: { callId: 'c3', name: 'read', args: {} }, text: '' },
    { seq: 16, turnId: 't3', kind: 'observation', id: 'e3', receipt: 'ok3', outcome: 'ok' },
  ]
  const entries = [
    { seq: 2, message: { id: 'n2', role: 'user' as const, content: 'A'.repeat(200) } },
    { seq: 3, effectId: 'e1', message: { id: 'n3', role: 'assistant' as const, content: '', toolCalls: [{ callId: 'c1', name: 'read', arguments: {} }] } },
    { seq: 4, observationEffectId: 'e1', message: { id: 'n4', role: 'tool' as const, toolCallId: 'c1', toolName: 'read', content: 'R'.repeat(200) } },
    { seq: 6, message: { id: 'n6', role: 'assistant' as const, content: 'A1'.repeat(100) } },
    { seq: 8, message: { id: 'n8', role: 'user' as const, content: 'B'.repeat(200) } },
    { seq: 9, effectId: 'e2', message: { id: 'n9', role: 'assistant' as const, content: '', toolCalls: [{ callId: 'c2', name: 'read', arguments: {} }] } },
    { seq: 10, observationEffectId: 'e2', message: { id: 'n10', role: 'tool' as const, toolCallId: 'c2', toolName: 'read', content: 'R2'.repeat(100) } },
    { seq: 12, message: { id: 'n12', role: 'assistant' as const, content: 'A2'.repeat(100) } },
    { seq: 14, message: { id: 'n14', role: 'user' as const, content: 'C'.repeat(100) } },
    { seq: 15, effectId: 'e3', message: { id: 'n15', role: 'assistant' as const, content: '', toolCalls: [{ callId: 'c3', name: 'read', arguments: {} }] } },
    { seq: 16, observationEffectId: 'e3', message: { id: 'n16', role: 'tool' as const, toolCallId: 'c3', toolName: 'read', content: 'ok3' } },
  ]
  const est = (msgs: readonly unknown[]) => Math.ceil(JSON.stringify(msgs).length / 4)
  // 保留 t2（约 250 tok），因此切分点必须严格落在 t1 的 completed（index 4，seq 6）
  const cut = selectCompactionCutIndex(events, entries, 0, 150, est)
  assert.equal(cut, 4, '应切在 t1 completed 边界，保留完整 t2 与未完结的 t3')
  assert.equal(events[entries[cut - 1]!.seq - 1]?.kind, 'completed')
  // 验证切分后尾部没有任何孤立 toolResult
  const tail = entries.slice(cut)
  const seenCalls = new Set<string>()
  for (const e of tail) {
    if (e.effectId) seenCalls.add(e.effectId)
    if (e.observationEffectId) assert.ok(seenCalls.has(e.observationEffectId), '尾部不得出现孤立 toolResult')
  }
})

test('NC3+NC4 startRuntime 端到端压缩：滑出约束先落库 + SessionJournal summary + MemoryStore.putSummary + 重启回读复用', async () => {
  const t = makeTmp('voidia-nc34-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(ws, { recursive: true })

  await withEnv({
    VOIDIA_ENGINE: 'native',
    DSH_CONTEXT_WINDOW: '16000',
    VOIDIA_COMPACT_MAX_TOKENS: '1024',
    VOIDIA_COMPACT_HEADROOM: '512',
    VOIDIA_COMPACT_RATIO: '0.5',
    VOIDIA_COMPACT_KEEP_RECENT_TOKENS: '400',
    VOIDIA_NATIVE_COMPACT: 'on',
    VOIDIA_LOCAL_BACKEND_AUTOSTART: '0',
    VOIDIA_CLOCK: 'off',
    VOIDIA_DISTILL_ON_EXIT: '0',
    VOIDIA_CONSOLIDATE: 'off',
    VOIDIA_EVOLVE_SCHEDULER: 'off',
  }, async () => {
    const app = await startRuntime({
      dataRoot,
      workspace: ws,
      mode: 'normal',
      credentials: { DEEPSEEK_API_KEY: 'test' },
    })
    try {
      let compactionCalls = 0
      const loopRequests: NativeLlmRequest[] = []
      const llm = app.ctx.get('llm') as unknown as { setTestResponder(fn: (req: NativeLlmRequest) => AsyncIterable<NativeStreamChunk>): void }
      llm.setTestResponder((req) => {
        if (req.purpose === 'compaction') {
          compactionCalls += 1
          return (async function* () {
            yield {
              type: 'text-delta',
              text: [
                '## 初始硬约束与背景',
                '1. 波长基准固定 632.814 nm，严禁修改。',
                '2. 报告文件必须使用 UTF-8 编码并保留四位有效数字。',
                '## 已完成进展',
                '已完成多轮大数据灌入与中间背景记录，待办：整理最终实验结论。',
              ].join('\n'),
            }
            yield { type: 'finish', reason: 'stop', usage: { inputTokens: 800, outputTokens: 90 } }
          })()
        }
        loopRequests.push(structuredClone(req))
        return (async function* () {
          yield { type: 'text-delta', text: `第 ${loopRequests.length} 轮收到确认。` }
          yield { type: 'finish', reason: 'stop', usage: { inputTokens: 300, outputTokens: 12 } }
        })()
      })

      const agents = app.ctx.get('agents') as {
        create(o: unknown): Promise<{ agent: { followup(m: unknown): void; whenIdle(): Promise<void> }; dispose(): Promise<void> }>
        resume(o: unknown): Promise<{ agent: { followup(m: unknown): void; whenIdle(): Promise<void> }; dispose(): Promise<void> }>
      }
      const sid = 'nc34-sess'
      const handle = await agents.create({ sessionId: sid })
      try {
        // Turn 1: 含明确约束（供 extractSlideOutConstraints 抓取）
        handle.agent.followup('必须遵守约束：基准波长必须固定 632.814 nm，且严禁改动报告编码 UTF-8。')
        await handle.agent.whenIdle()
        // Turn 2–4: 灌入长文本撑破 24000 × 0.5 = 12000 token 阈值（system + tools 约 7k-9k）
        const filler = '实验日志背景段落：光学腔体热漂移采样数据记录与常规噪声监控。'.repeat(160)
        for (let i = 1; i <= 4; i++) {
          handle.agent.followup(`第 ${i} 批灌入背景数据：\n${filler}`)
          await handle.agent.whenIdle()
        }
        // Turn 5: 此时必定已触发压缩
        handle.agent.followup('请复核开头的波长基准约束。')
        await handle.agent.whenIdle()

        assert.ok(compactionCalls >= 1, `应触发至少 1 次 Native 生产压缩，实际: ${compactionCalls}`)
        const lastReq = loopRequests.at(-1)!
        assert.ok(
          lastReq.messages.some((m) => textOf((m as { content?: unknown }).content).includes('[会话前情摘要')),
          '压缩后的 agent-loop 请求必须携带 [会话前情摘要]',
        )
        // 验证 SessionJournal 已持久化 { kind: 'summary' }
        const journal = (app.ctx as unknown as { sessionJournal(s: string): SessionJournal }).sessionJournal(sid)
        assert.ok(journal.events().some((e) => e.kind === 'summary'), 'SessionJournal 必须持久化 summary 事件')
        // 验证 compactionSummaryBridge 已写入 MemoryStore.putSummary + summary-expand 可回表原文
        assert.ok(app.memory!.countSummaries() >= 1, 'compaction/summary 必须经桥接落库 mem_summaries')
        const hits = app.memory!.search({ text: '四位有效数字', limit: 20, summaryQuota: 2, diversityCap: 0 })
        assert.ok(
          hits.some((h) => h.kind === 'summary' && h.text.includes('632.814'))
            && hits.some((h) => h.recallPath === 'summary-expand' && h.text.includes('632.814')),
          `压缩摘要应可经 summary-expand 回表原始约束轮，实际命中: ${JSON.stringify(hits.map((h) => ({ kind: h.kind, path: h.recallPath, text: h.text.slice(0, 40) })))}`,
        )
      } finally {
        await handle.dispose()
      }

      // NC4: resume 重开会话，直接复用持久化 summary，不再重复触发压缩
      const prevCompactionCalls = compactionCalls
      const resumed = await agents.resume({ resumeSessionId: sid })
      try {
        resumed.agent.followup('重启后继续对话，确认摘要已复用。')
        await resumed.agent.whenIdle()
        assert.equal(compactionCalls, prevCompactionCalls, '重启后已覆盖的旧前缀不得重复压缩')
        const afterResumeReq = loopRequests.at(-1)!
        assert.ok(
          afterResumeReq.messages.some((m) => textOf((m as { content?: unknown }).content).includes('[会话前情摘要')),
          '重启后应直接从 SessionJournal 复用历史摘要',
        )
      } finally {
        await resumed.dispose()
      }
    } finally {
      await app.dispose()
      t.cleanup()
    }
  })
})

test('NC5+NC6+NC7 退化拒写保留原文、遗忘自动失效旧摘要、VOIDIA_NATIVE_COMPACT=off 逃生', async () => {
  assert.equal(resolveNativeCompactEnabled(undefined), true)
  assert.equal(resolveNativeCompactEnabled('off'), false)
  assert.equal(resolveNativeCompactEnabled('0'), false)
  assert.equal(resolveNativeCompactEnabled('FALSE'), false)

  const t = makeTmp('voidia-nc567-')
  const journal = new SessionJournal(join(t.dir, 's.sqlite'), true)
  try {
    // 构造 3 轮已完成对话
    const filler = '详细技术记录内容段落。'.repeat(120)
    for (let i = 1; i <= 3; i++) {
      const tid = `t${i}`
      journal.commit(journal.head(), [
        { kind: 'accepted', turnId: tid, requestId: `r${i}`, text: `问题 ${i}: ${filler}`, branch: 'main' },
        { kind: 'claimedInput', turnId: tid },
        { kind: 'settling', turnId: tid, revision: 0, text: `回答 ${i}: ${filler}`, claim: false },
        { kind: 'completed', turnId: tid },
      ])
    }
    journal.commit(journal.head(), [
      { kind: 'accepted', turnId: 't4', requestId: 'r4', text: '最新提问', branch: 'main' },
      { kind: 'claimedInput', turnId: 't4' },
    ])

    const buildEntries = () => {
      const evs = journal.events()
      const out = []
      const inputs = new Map<string, string>()
      const answers = new Map<string, string>()
      for (const e of evs) {
        if (e.kind === 'accepted') inputs.set(e.turnId, e.text)
        if (e.kind === 'settling') answers.set(e.turnId, e.text)
        if (e.kind === 'claimedInput' && inputs.has(e.turnId)) {
          out.push({ seq: e.seq, message: { id: `n-${e.seq}`, role: 'user' as const, content: inputs.get(e.turnId)! } })
        }
        if (e.kind === 'completed' && answers.has(e.turnId)) {
          out.push({ seq: e.seq, message: { id: `n-${e.seq}`, role: 'assistant' as const, content: answers.get(e.turnId)! } })
        }
      }
      return out
    }

    const est = (msgs: readonly unknown[]) => Math.ceil(JSON.stringify(msgs).length / 3.2)

    // NC7: enabled=false 时跳过压缩
    let streamCalled = 0
    const offCompactor = new NativeCompactor({
      estimate: est,
      resolveWindow: async () => 2000,
      isLocalEndpoint: () => true,
      enabled: () => false,
      thresholdRatio: () => 0.5,
      budget: () => ({ maxTokens: 256, headroomRatio: 0.05, problems: [] }),
      stream: () => {
        streamCalled++
        return (async function* () {
          yield { type: 'finish', reason: 'stop' }
        })()
      },
    })
    const entries0 = buildEntries()
    const offRes = await offCompactor.prepareEntries({
      sessionId: 's', branch: 'main', preset: 'voidia', provider: 'p', model: 'm',
      journal, entries: entries0, overheadTokens: 100, signal: new AbortController().signal,
    })
    assert.equal(offRes.compacted, false)
    assert.equal(offRes.decision.action, 'skip')
    assert.equal(streamCalled, 0)
    assert.equal(offRes.entries.length, entries0.length)

    // NC5: 退化摘要（工具前导语 / XML tool_call）必须拒写并保留原文
    const rejectedReasons: string[] = []
    const compactionUsage: Array<{ inputTokens: number; outputTokens: number }> = []
    let badStreamCalls = 0
    const badCompactor = new NativeCompactor({
      estimate: est,
      resolveWindow: async () => 2000,
      isLocalEndpoint: () => true,
      enabled: () => true,
      thresholdRatio: () => 0.5,
      budget: () => ({ maxTokens: 256, headroomRatio: 0.05, problems: [] }),
      keepRecentTokens: () => 200,
      onRejected: ({ reason }) => rejectedReasons.push(reason),
      onUsage: (info) => compactionUsage.push({ inputTokens: info.inputTokens, outputTokens: info.outputTokens }),
      stream: () => (async function* () {
        badStreamCalls += 1
        yield { type: 'text-delta', text: '<tool_call><function=read></function></tool_call>让我先查看一下历史' }
        yield { type: 'finish', reason: 'stop', usage: { inputTokens: 800, outputTokens: 30 } }
      })(),
    })
    const badRes = await badCompactor.prepareEntries({
      sessionId: 's', branch: 'main', preset: 'voidia', provider: 'p', model: 'm',
      journal, entries: entries0, overheadTokens: 100, signal: new AbortController().signal,
    })
    assert.equal(badRes.compacted, false)
    assert.equal(rejectedReasons.length, 1)
    assert.deepEqual(compactionUsage, [{ inputTokens: 800, outputTokens: 30 }], '压缩摘要用量必须进入 onUsage')
    assert.equal(journal.events().some((e) => e.kind === 'summary'), false, '退化摘要绝不能写入 SessionJournal')
    assert.equal(badRes.entries.length, entries0.length, '拒写后必须完整保留原文')
    // 同一会话紧邻下一步：退避窗口内不得再次打模型。
    const badRes2 = await badCompactor.prepareEntries({
      sessionId: 's', branch: 'main', preset: 'voidia', provider: 'p', model: 'm',
      journal, entries: entries0, overheadTokens: 100, signal: new AbortController().signal,
    })
    assert.equal(badRes2.compacted, false)
    assert.match(badRes2.rejectedReason ?? '', /cooldown/)
    assert.equal(badStreamCalls, 1, '拒写后应退避，不得每步重试')

    // A plausible summary is still unsafe if the generation did not finish cleanly.
    const compactWithTail = (tail: NativeStreamChunk[]) => new NativeCompactor({
      estimate: est,
      resolveWindow: async () => 2000,
      isLocalEndpoint: () => true,
      enabled: () => true,
      thresholdRatio: () => 0.5,
      budget: () => ({ maxTokens: 256, headroomRatio: 0.05, problems: [] }),
      keepRecentTokens: () => 200,
      stream: () => (async function* () {
        yield {
          type: 'text-delta',
          text: '结构化摘要：已完成第 1 至第 2 轮技术数据采集，关键指标与约束均已记录完毕，后续继续第 3 轮与最新提问核验。'.repeat(2),
        }
        yield* tail
      })(),
    }).prepareEntries({
      sessionId: 's', branch: 'main', preset: 'voidia', provider: 'p', model: 'm',
      journal, entries: entries0, overheadTokens: 100, signal: new AbortController().signal,
    })
    const stop: NativeStreamChunk = { type: 'finish', reason: 'stop' }
    for (const tail of [[], [{ ...stop, reason: 'content_filter' }], [stop, stop], [stop, { type: 'text-delta' as const, text: 'late' }]]) {
      const incomplete = await compactWithTail(tail)
      assert.equal(incomplete.compacted, false)
      assert.deepEqual(incomplete.entries, entries0)
      assert.ok(!journal.events().some(e => e.kind === 'summary'))
    }

    // 写入一份合法摘要，再验证 NC6 单条遗忘自动失效
    const goodRes = await compactWithTail([stop])
    assert.equal(goodRes.compacted, true)
    assert.ok(goodRes.activeSummary !== undefined)

    // NC6: 遗忘第 1 轮的用户输入（seq 2），旧摘要应自动失效
    const refs = removals(journal.events(), 2)
    journal.commit(journal.head(), [{ kind: 'forgotten', turnId: '', target: 2, refs }])
    const entriesAfterForget = buildEntries()
    const activeAfterForget = resolveActiveSummary(journal.events(), entriesAfterForget, 'main', 'voidia')
    assert.equal(activeAfterForget, undefined, '单条遗忘后旧摘要必须自动失效')
  } finally {
    journal.close()
    t.cleanup()
  }
})
