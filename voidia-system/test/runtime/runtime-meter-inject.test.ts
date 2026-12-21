/**
 * Wave 5A · 真瞬态单行资源仪表盘与静默进度搭便车测试（RM1–RM4）。
 *
 * 借鉴 `microsoft/FreeHand`（commit 8606c8c9，MIT）每轮 Meter 与 `progress.py` 静默提醒，
 * 但走 Voidia 现有 `ephemeral-tail` 真瞬态通道，不污染 `session.v4.jsonl`、不破坏 KV Cache。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { attachAssembly, DEFAULT_EPHEMERAL_CHAINS } from '../../src/runtime/context/assembly.ts'
import { coalesceEphemeralTail } from '../../src/runtime/context/ephemeral-coalesce.ts'
import {
  attachRuntimeMeterInjection,
  createSessionMeterTracker,
  resolveProgressReminderEnabled,
  resolveRuntimeMeterEnabled,
} from '../../src/runtime/context/runtime-meter-inject.ts'

type PreStepHandler = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>

function makeHookBus() {
  const handlers: PreStepHandler[] = []
  return {
    on(name: string, fn: PreStepHandler): () => void {
      assert.equal(name, 'agent/pre-step')
      handlers.push(fn)
      return () => {
        const idx = handlers.indexOf(fn)
        if (idx >= 0) handlers.splice(idx, 1)
      }
    },
    async run(payload: unknown, baseMessages: unknown[] = []): Promise<{ kind: string; messages?: unknown[] }> {
      const chain = [...handlers]
      const dispatch = async (idx: number): Promise<unknown> => {
        if (idx >= chain.length) return { kind: 'enter', messages: [...baseMessages] }
        return chain[idx]!(payload, () => dispatch(idx + 1))
      }
      return (await dispatch(0)) as { kind: string; messages?: unknown[] }
    },
  }
}

function textOf(msg: unknown): string {
  const content = (msg as { content?: Array<{ type?: string; text?: string }> } | undefined)?.content
  if (!Array.isArray(content)) return ''
  return content.map((b) => b.text ?? '').join('\n')
}

test('RM1 首步零注入；第 2 步起注入单行 [运行仪表盘]，支持上下文占比、本地零费省略与任务预算', async () => {
  let nowMs = 1_000_000
  const tracker = createSessionMeterTracker({ now: () => nowMs })
  const bus = makeHookBus()
  let usedCtx: number | undefined = 12_480
  let taskBudget: { rounds?: number; costUsd?: number; usedRounds: number; usedCostUsd: number } | undefined

  const inj = attachRuntimeMeterInjection(bus, {
    tracker,
    now: () => nowMs,
    measureContextTokens: () => usedCtx,
    resolveContextWindow: () => 512_000,
    turnStartedAtMs: () => nowMs - 18_000,
    turnTimeoutMs: () => 150_000,
    taskBudgetForSession: () => taskBudget,
  })

  try {
    // 首步且尚无前置调用：不注入（普通单轮问答 0 token 开销）
    const s0 = await bus.run({ agent: { session: { id: 'sess-rm1' } }, turn: 0, step: 0 })
    assert.equal(s0.messages?.length, 0, '首步且无调用记录时不应注入仪表盘')

    // 记录一次本地零费模型用量后进入 step 1
    tracker.recordUsage({
      sessionId: 'sess-rm1',
      inputTokens: 10_000,
      cacheReadTokens: 8_000,
      outputTokens: 600,
      usd: 0,
    })
    const s1 = await bus.run({ agent: { session: { id: 'sess-rm1' } }, turn: 0, step: 1 })
    assert.equal(s1.messages?.length, 1)
    const msg1 = s1.messages![0] as { id: string }
    assert.ok(msg1.id.startsWith('meter-'), `消息 id 须以 meter- 开头，实得 ${msg1.id}`)
    const line1 = textOf(msg1)
    assert.ok(line1.startsWith('[运行仪表盘]'), line1)
    assert.ok(line1.includes('step 2'), `应显示 1-based step 2：${line1}`)
    assert.ok(line1.includes('ctx 12,480 / 512,000 (2.4%)'), `应含上下文占比：${line1}`)
    assert.ok(line1.includes('in 10,000 (cached 8,000) out 600'), `应含累计 token 与 cache：${line1}`)
    assert.ok(!line1.includes('$'), `本地零费场景不应显示金额：${line1}`)
    assert.ok(line1.includes('18s / 150s'), `应含回合已耗时与预算：${line1}`)
    assert.equal(line1.includes('\n'), false, '正常仪表盘应保持紧凑单行')

    // 切云端非零费用 + 绑定任务预算
    tracker.recordUsage({
      sessionId: 'sess-rm1',
      inputTokens: 14_900,
      cacheReadTokens: 10_200,
      outputTokens: 850,
      usd: 0.042,
    })
    usedCtx = undefined // 回落到 lastContextTokens (=14,900)
    taskBudget = { rounds: 10, usedRounds: 3, costUsd: 1.5, usedCostUsd: 0.042 }
    const s2 = await bus.run({ agent: { session: { id: 'sess-rm1' } }, turn: 0, step: 2 })
    const line2 = textOf(s2.messages![0])
    assert.ok(line2.includes('ctx 14,900 / 512,000 (2.9%)'), `tokenMeter 缺失时应回落 lastContextTokens：${line2}`)
    assert.ok(line2.includes('$0.042'), `非零费用时应展示金额：${line2}`)
    assert.ok(line2.includes('任务预算 3/10 轮'), `应展示任务轮次预算：${line2}`)
  } finally {
    inj.dispose()
  }
})

test('RM2 静默进度搭便车：连续 5 步或 60s 无可见文本时提醒，输出即清零，单回合上限 3 次', async () => {
  let nowMs = 2_000_000
  const tracker = createSessionMeterTracker({ now: () => nowMs })
  const bus = makeHookBus()
  const sid = 'sess-rm2'

  const inj = attachRuntimeMeterInjection(bus, {
    tracker,
    now: () => nowMs,
    resolveContextWindow: () => 256_000,
    progressReminderEnabled: true,
  })

  try {
    tracker.onTurnStart(sid)
    // 连续 4 轮静默模型调用（无可见文本）：未达 5 步阈值且未满 60s
    for (let i = 1; i <= 4; i++) {
      nowMs += 5_000
      tracker.recordAssistantRoundEnd(sid, false)
      tracker.recordUsage({ sessionId: sid, inputTokens: 1000 * i, outputTokens: 100, usd: 0 })
    }
    const beforeThreshold = await bus.run({ agent: { session: { id: sid } }, turn: 0, step: 4 })
    assert.equal(textOf(beforeThreshold.messages![0]).includes('进度提示'), false, '4 步且 20s 时不应触发进度提醒')

    // 第 5 步静默调用：触发第 1 次提醒
    nowMs += 5_000
    tracker.recordAssistantRoundEnd(sid, false)
    const hit1 = await bus.run({ agent: { session: { id: sid } }, turn: 0, step: 5 })
    assert.ok(textOf(hit1.messages![0]).includes('进度提示'), '连续 5 步无可见输出应触发进度提醒')

    // 紧接着下 1 步（未再累积 5 步或 60s）：不应连续刷屏
    nowMs += 5_000
    tracker.recordAssistantRoundEnd(sid, false)
    const afterHit1 = await bus.run({ agent: { session: { id: sid } }, turn: 0, step: 6 })
    assert.equal(textOf(afterHit1.messages![0]).includes('进度提示'), false, '触发后应重置计时，不得连续刷屏')

    // 静默超过 60s：触发第 2 次提醒
    nowMs += 61_000
    tracker.recordAssistantRoundEnd(sid, false)
    const hit2 = await bus.run({ agent: { session: { id: sid } }, turn: 0, step: 7 })
    assert.ok(textOf(hit2.messages![0]).includes('进度提示'), '超过 60s 无可见输出应触发第 2 次提醒')

    // 再过 60s：触发第 3 次（上限）
    nowMs += 61_000
    tracker.recordAssistantRoundEnd(sid, false)
    const hit3 = await bus.run({ agent: { session: { id: sid } }, turn: 0, step: 8 })
    assert.ok(textOf(hit3.messages![0]).includes('进度提示'), '应触发第 3 次提醒')

    // 再过 60s：已达单回合 3 次上限，不再提醒
    nowMs += 61_000
    tracker.recordAssistantRoundEnd(sid, false)
    const capped = await bus.run({ agent: { session: { id: sid } }, turn: 0, step: 9 })
    assert.equal(textOf(capped.messages![0]).includes('进度提示'), false, '超过单回合 3 次上限后不应再提醒')

    // 一旦有可见文本输出：计数与上限清零，重新累积 60s 后可再次提醒
    tracker.recordAssistantRoundEnd(sid, true)
    nowMs += 61_000
    tracker.recordAssistantRoundEnd(sid, false)
    const rearmed = await bus.run({ agent: { session: { id: sid } }, turn: 0, step: 10 })
    assert.ok(textOf(rearmed.messages![0]).includes('进度提示'), '有可见文本输出后应重新武装提醒器')
  } finally {
    inj.dispose()
  }
})

test('RM3 真瞬态分流与合包：meter-* 仅进 onEphemeralTail，且排在工作台之后、防空转之前', async () => {
  const tracker = createSessionMeterTracker()
  const bus = makeHookBus()
  let capturedTail: readonly unknown[] = []

  const assembly = attachAssembly(bus, {
    ephemeralChains: DEFAULT_EPHEMERAL_CHAINS,
    onEphemeralTail: (_sid, msgs) => { capturedTail = msgs },
  })
  const inj = attachRuntimeMeterInjection(bus, {
    tracker,
    resolveContextWindow: () => 512_000,
  })

  try {
    tracker.recordUsage({ sessionId: 'sess-rm3', inputTokens: 4000, cacheReadTokens: 3000, outputTokens: 200, usd: 0 })
    const res = await bus.run({ agent: { session: { id: 'sess-rm3' } }, turn: 0, step: 1 }, [
      { id: 'loop-hint-1', role: 'user', content: [{ type: 'text', text: '[防空转提示] 换路' }] },
      { id: 'task-wb-1', role: 'user', content: [{ type: 'text', text: '[当前任务工作台]\n任务: t1' }] },
    ])
    assert.equal(res.messages?.length, 0, 'meter/task-wb/loop-hint 全部应剥离出持久化消息流')
    assert.equal(capturedTail.length, 3, '三路瞬态消息均应进入 onEphemeralTail')

    const merged = coalesceEphemeralTail(capturedTail)
    assert.equal(merged.length, 1)
    const mergedText = textOf(merged[0])
    const idxWb = mergedText.indexOf('[当前任务工作台]')
    const idxMeter = mergedText.indexOf('[运行仪表盘]')
    const idxLoop = mergedText.indexOf('[防空转提示]')
    assert.ok(idxWb >= 0 && idxMeter > idxWb && idxLoop > idxMeter, `合包顺序应为 工作台 → 仪表盘 → 防空转：\n${mergedText}`)
  } finally {
    inj.dispose()
    assembly.dispose()
  }
})

test('RM4 环境变量开关解析与依赖抛错容错', async () => {
  assert.equal(resolveRuntimeMeterEnabled(undefined), true)
  assert.equal(resolveRuntimeMeterEnabled('on'), true)
  assert.equal(resolveRuntimeMeterEnabled('off'), false)
  assert.equal(resolveRuntimeMeterEnabled('0'), false)
  assert.equal(resolveProgressReminderEnabled(undefined), true)
  assert.equal(resolveProgressReminderEnabled('OFF'), false)
  assert.equal(resolveProgressReminderEnabled('0'), false)

  const tracker = createSessionMeterTracker()
  tracker.recordUsage({ sessionId: 'sess-err', inputTokens: 1000, outputTokens: 50, usd: 0 })
  const bus = makeHookBus()
  const inj = attachRuntimeMeterInjection(bus, {
    tracker,
    measureContextTokens: () => { throw new Error('boom-measure') },
    resolveContextWindow: () => { throw new Error('boom-window') },
    taskBudgetForSession: () => { throw new Error('boom-budget') },
  })
  try {
    const res = await bus.run({ agent: { session: { id: 'sess-err' } }, turn: 0, step: 1 })
    assert.equal(res.kind, 'enter')
    assert.equal(res.messages?.length, 1, '单项采集抛错应优雅降级而非丢失或中断 pre-step')
    assert.ok(textOf(res.messages![0]).includes('ctx 1,000 tokens'))
  } finally {
    inj.dispose()
  }
})
