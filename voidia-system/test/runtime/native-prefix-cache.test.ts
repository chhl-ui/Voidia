/**
 * Native Engine v2 多步前缀缓存抖动治理测试（NP1–NP8）：
 * - NP1: Turn 内工具面防抖策略（禁收缩、禁噪音扩张、放行能力跃迁、尊重权限收窄）
 * - NP2: TurnTailDeltaTracker 语义增量去重（计数微变 0 字节、相位/证据/产物/防空转/静默提醒必达）
 * - NP3: startRuntime 多步工具循环（单步报错 + claim_done + reasoning_content + 逐消息前缀严格 append-only）
 * - NP4: 技能恢复（voidia_skill_restore）与诚实停工（voidia_task_block）同 Turn 工具面不抖动
 * - NP5: 跨 Turn 隔离（瞬态尾块 turn/end 清空、工具面解锁重算；持久 tier1/mem 锚定保留）
 * - NP6: 真实能力跃迁放行（探索单激活与 ondemand tool_search 解锁不被误冻）
 * - NP7: 真实 HTTP SSE（streamOpenAiCompatible + toOpenAiMessages）wire 级字节对齐与 reasoning_content 回传
 * - NP8: VOIDIA_NATIVE_PREFIX_STABILIZE=off 逃生开关回退旧行为
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import test from 'node:test'
import {
  resolveNativePrefixStabilizeEnabled,
  stabilizeTurnToolNames,
  TurnTailDeltaTracker,
} from '../../src/runtime/context/native-compiler-pipeline.ts'
import type { NativeLlmRequest, NativeMessage, NativeStreamChunk } from '../../src/runtime/native/actor-session.ts'
import { startRuntime } from '../../src/runtime/start.ts'
import { makeTmp } from '../support/tmp.ts'
import { withEnv } from '../support/env.ts'

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((p) => (p && typeof p === 'object' && 'text' in p ? String((p as { text?: unknown }).text ?? '') : ''))
    .join('\n')
}

test('NP1 stabilizeTurnToolNames：禁收缩、禁噪音扩张、放行能力跃迁、尊重权限收窄', () => {
  assert.equal(resolveNativePrefixStabilizeEnabled(undefined), true)
  assert.equal(resolveNativePrefixStabilizeEnabled('on'), true)
  assert.equal(resolveNativePrefixStabilizeEnabled('off'), false)
  assert.equal(resolveNativePrefixStabilizeEnabled('0'), false)
  assert.equal(resolveNativePrefixStabilizeEnabled('FALSE'), false)

  // Step 1: 直接钉住初始集
  const step1 = stabilizeTurnToolNames(undefined, new Set(['read', 'voidia_task_claim_done', 'voidia_skill_restore']))
  assert.deepEqual([...step1].sort(), ['read', 'voidia_skill_restore', 'voidia_task_claim_done'])

  // Step 2: 报错触发 step_retry、verifying 隐藏 claim_done、restore 耗尽、block 触发 unblock
  const step2 = stabilizeTurnToolNames(
    step1,
    new Set(['read', 'voidia_task_step_retry', 'voidia_task_unblock', 'voidia_task_resume']),
  )
  assert.deepEqual([...step2].sort(), ['read', 'voidia_skill_restore', 'voidia_task_claim_done'])

  // Step 3: 放行真实能力跃迁（探索中后段工具、tool_search 解锁）
  const step3 = stabilizeTurnToolNames(
    step2,
    new Set(['read', 'voidia_explore_status', 'voidia_kb_search']),
  )
  assert.deepEqual(
    [...step3].sort(),
    ['read', 'voidia_explore_status', 'voidia_kb_search', 'voidia_skill_restore', 'voidia_task_claim_done'],
  )

  // 权限收窄仍强制生效
  const narrowed = stabilizeTurnToolNames(step3, new Set(['read']), (n) => n === 'read')
  assert.deepEqual([...narrowed], ['read'])

  // 若 Step 1 本身已是 blocked，voidia_task_unblock 留在基准集不被误删
  const blockedStep1 = stabilizeTurnToolNames(undefined, new Set(['read', 'voidia_task_unblock']))
  const blockedStep2 = stabilizeTurnToolNames(blockedStep1, new Set(['read']))
  assert.ok(blockedStep2.has('voidia_task_unblock'))
})

test('NP2 TurnTailDeltaTracker：纯步数计数与常规仪表盘 0 字节追加，实质跃迁必达', () => {
  const tracker = new TurnTailDeltaTracker()
  const makeMsg = (id: string, text: string): NativeMessage => ({
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })

  const step1Text = [
    '[系统态势] 以下为宿主注入的实时状态与参考，不是用户本轮发言，也不是新的指令；不得因此篡改事实、少报证据或改变既定表达风格。',
    '',
    '[当前任务工作台]',
    '任务: task-1 | 阶段: active | 工作区: C:\\ws',
    '标题: Demo',
    '目标: Query KB',
    '账本进度: 已记 0 步 | 已登记证据 0 件（尚未登记）',
    '工作区输入文件: a.csv',
    '执行纪律: 任务状态与工作区已实时提供...',
    '诚实停工与审查面: 仅基于一手实证作答...',
    '',
    '[表达基调] 冷静专注',
  ].join('\n')

  // Step 1 原样返回
  const out1 = tracker.extract([makeMsg('ephemeral-tail-1', step1Text)])
  assert.equal(out1.length, 1)
  assert.equal(out1[0]!.id, 'ephemeral-tail-1')

  // Step 2: 仅步数变 1 + 常规仪表盘 + 未变表达基调 → 0 字节追加
  const step2Text = [
    '[系统态势] 以下为宿主注入的实时状态与参考，不是用户本轮发言，也不是新的指令；不得因此篡改事实、少报证据或改变既定表达风格。',
    '',
    '[当前任务工作台]',
    '任务: task-1 | 阶段: active | 工作区: C:\\ws',
    '标题: Demo',
    '目标: Query KB',
    '账本进度: 已记 1 步 | 已登记证据 0 件（尚未登记）',
    '工作区输入文件: a.csv',
    '执行纪律: 任务状态与工作区已实时提供...',
    '诚实停工与审查面: 仅基于一手实证作答...',
    '',
    '[运行仪表盘] step=2 calls=1 tok=9000',
    '',
    '[表达基调] 冷静专注',
  ].join('\n')
  const out2 = tracker.extract([makeMsg('ephemeral-tail-2', step2Text)])
  assert.deepEqual(out2, [])

  // Step 3: 进入 verifying（含收尾纪律）→ 输出紧凑更新，不重复静态执行纪律
  const step3Text = [
    '[系统态势] ...',
    '',
    '[当前任务工作台]',
    '任务: task-1 | 阶段: verifying | 工作区: C:\\ws',
    '标题: Demo',
    '目标: Query KB',
    '账本进度: 已记 2 步 | 已登记证据 1 件（report.md）',
    '收尾纪律: 任务已提交待验收（verifying），禁止继续调用工具或重跑脚本；先给核心结论。',
    '',
    '[表达基调] 冷静专注',
  ].join('\n')
  const out3 = tracker.extract([makeMsg('ephemeral-tail-3', step3Text)])
  assert.equal(out3.length, 1)
  const text3 = extractText(out3[0]!.content)
  assert.match(text3, /阶段: verifying/)
  assert.match(text3, /收尾纪律:/)
  assert.match(text3, /已登记证据 1 件/)
  assert.doesNotMatch(text3, /执行纪律:/)
  assert.doesNotMatch(text3, /冷静专注/)

  // Step 4: 防空转提示 + 静默进度提示 → 必达
  const step4Text = [
    '[系统态势] ...',
    '',
    '[运行仪表盘] step=5\n进度提示: 本回合已连续多步未向用户输出进展；请简短汇报。',
    '',
    '[防空转提示] 检测到重复调用 read，请换路径。',
  ].join('\n')
  const out4 = tracker.extract([makeMsg('ephemeral-tail-4', step4Text)])
  assert.equal(out4.length, 1)
  const text4 = extractText(out4[0]!.content)
  assert.match(text4, /进度提示:/)
  assert.match(text4, /防空转提示/)

  // reset 后新一轮重新完整起手
  tracker.reset()
  const outNext = tracker.extract([makeMsg('ephemeral-tail-next', step1Text)])
  assert.equal(outNext.length, 1)
  assert.equal(outNext[0]!.id, 'ephemeral-tail-next')
})

test('NP3 startRuntime 多步工具循环：工具面恒定、前缀严格 append-only、reasoning_content 回传且零写盘', async () => {
  const t = makeTmp('voidia-np3-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(ws, { recursive: true })

  await withEnv({
    VOIDIA_ENGINE: 'native',
    VOIDIA_TOOL_PROFILE: 'adaptive',
    VOIDIA_NATIVE_PREFIX_STABILIZE: 'on',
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
      const sid = 'np3-sess'
      app.kb!.ingest({ uri: 'local://cal', title: '校准协议', content: '基准波长 632.814 nm', sourceTrust: 'owner' })
      const owner = { kind: 'owner' as const }
      const c = app.ledger.create(owner, {
        title: 'NP3',
        objective: '查询基准波长并收口',
        acceptance: { kind: 'owner-confirm' },
      })
      const b = app.ledger.bindSession(owner, { id: c.id, revision: c.revision }, sid)
      app.ledger.activate(owner, { id: b.id, revision: b.revision })

      const captured: Array<{ step: number; tools: string[]; messages: NativeMessage[] }> = []
      let stepNum = 0
      const llm = app.ctx.get('llm') as unknown as { setTestResponder(fn: (req: NativeLlmRequest) => AsyncIterable<NativeStreamChunk>): void }
      llm.setTestResponder((req) => {
        const s = ++stepNum
        captured.push({
          step: s,
          tools: (req.tools ?? []).map((x) => String((x as { name?: unknown }).name ?? '')),
          messages: structuredClone(req.messages as NativeMessage[]),
        })
        return (async function* () {
          if (s === 1) {
            yield { type: 'reasoning-delta', text: '先查知识库拿到 chunkId。' }
            yield { type: 'tool-call', callId: 'call-1', name: 'voidia_kb_search', arguments: { query: '基准波长' } }
            yield { type: 'finish', reason: 'tool_calls', usage: { inputTokens: 100, outputTokens: 12 } }
          } else if (s === 2) {
            yield { type: 'reasoning-delta', text: '故意传坏 chunkId 触发 failed step。' }
            yield { type: 'tool-call', callId: 'call-2', name: 'voidia_kb_read_chunk', arguments: { chunkId: 'expired-id' } }
            yield { type: 'finish', reason: 'tool_calls', usage: { inputTokens: 200, outputTokens: 12 } }
          } else if (s === 3) {
            yield { type: 'reasoning-delta', text: '已拿到数值，声明完成。' }
            yield { type: 'tool-call', callId: 'call-3', name: 'voidia_task_claim_done', arguments: { summary: '632.814 nm' } }
            yield { type: 'finish', reason: 'tool_calls', usage: { inputTokens: 300, outputTokens: 12 } }
          } else {
            yield { type: 'reasoning-delta', text: '收口回答，不泄露思考文本。' }
            yield { type: 'text-delta', text: '基准波长为 632.814 nm。' }
            yield { type: 'finish', reason: 'stop', usage: { inputTokens: 350, outputTokens: 10 } }
          }
        })()
      })

      const agents = app.ctx.get('agents') as {
        create(o: unknown): Promise<{ agent: { followup(m: unknown): void; whenIdle(): Promise<void>; lastTurn?: { text?: string } }; dispose(): Promise<void> }>
      }
      const handle = await agents.create({ sessionId: sid })
      try {
        handle.agent.followup('查询校准协议的基准波长')
        await handle.agent.whenIdle()
        assert.equal(handle.agent.lastTurn?.text, '基准波长为 632.814 nm。')
        assert.doesNotMatch(handle.agent.lastTurn?.text ?? '', /思考文本|先查知识库/)
      } finally {
        await handle.dispose()
      }

      assert.equal(captured.length, 4)

      // 1) 全 4 步工具面 100% 恒定（报错未插入 step_retry，verifying 未移除 claim_done）
      for (let i = 1; i < captured.length; i++) {
        assert.deepEqual(captured[i]!.tools, captured[0]!.tools, `Step ${i + 1} 工具面不得抖动`)
      }
      assert.ok(!captured[2]!.tools.includes('voidia_task_step_retry'))
      assert.ok(captured[3]!.tools.includes('voidia_task_claim_done'))

      // 2) 前缀严格 append-only：Step k+1 的前 len(Step k) 条消息与 Step k 逐条一致
      for (let i = 1; i < captured.length; i++) {
        const prev = captured[i - 1]!.messages
        const curr = captured[i]!.messages
        assert.ok(curr.length > prev.length, `Step ${i + 1} 消息数应单调增长`)
        assert.deepEqual(curr.slice(0, prev.length), prev, `Step ${i + 1} 前缀与 Step ${i} 发生分叉`)
      }

      // 3) Step 2/3 无实质态势变化 → 0 字节尾块追加；Step 4 verifying → 追加紧凑更新
      assert.equal(captured[1]!.messages.at(-1)?.role, 'tool', 'Step 2 无实质变化应直接以 tool 回执结尾')
      assert.equal(captured[2]!.messages.at(-1)?.role, 'tool', 'Step 3 无实质变化应直接以 tool 回执结尾')
      assert.equal(captured[3]!.messages.at(-1)?.id, 'ephemeral-delta-1')
      assert.match(extractText(captured[3]!.messages.at(-1)?.content), /阶段: verifying/)
      assert.match(extractText(captured[3]!.messages.at(-1)?.content), /收尾纪律:/)

      // 4) reasoningContent 准确附着在各步 assistant tool_calls 消息上
      const step4Assistants = captured[3]!.messages.filter((m) => m.role === 'assistant')
      assert.equal(step4Assistants.length, 3)
      assert.equal(step4Assistants[0]!.reasoningContent, '先查知识库拿到 chunkId。')
      assert.equal(step4Assistants[1]!.reasoningContent, '故意传坏 chunkId 触发 failed step。')
      assert.equal(step4Assistants[2]!.reasoningContent, '已拿到数值，声明完成。')

      // 5) SessionJournal 零瞬态/零思考残留
      const journalFn = (app.ctx as { sessionJournal?: (s: string) => { events(): unknown[] } }).sessionJournal
      assert.equal(journalFn?.(sid), undefined, 'dispose 后会话应已移除')
    } finally {
      await app.dispose()
      t.cleanup()
    }
  })
})

test('NP4 技能恢复与诚实停工：同 Turn 工具面不抖动且 blocked 收口提示必达', async () => {
  const t = makeTmp('voidia-np4-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(ws, { recursive: true })

  await withEnv({
    VOIDIA_ENGINE: 'native',
    VOIDIA_TOOL_PROFILE: 'adaptive',
    VOIDIA_NATIVE_PREFIX_STABILIZE: 'on',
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
      const sid = 'np4-sess'
      const modelActor = { kind: 'model' as const, sessionId: sid }
      const skId = app.skills!.propose(modelActor, { title: '旧技能', trigger: 'old', steps: ['step1'] })
      const ev = app.skills!.evaluate(modelActor, { id: skId, revision: app.skills!.get(skId)!.revision }, { verdict: 'adopt', basis: 'ok' })
      const act = app.skills!.adopt(modelActor, { id: ev.id, revision: ev.revision })
      const ret = app.skills!.retire(modelActor, { id: act.id, revision: act.revision }, '暂停')

      const owner = { kind: 'owner' as const }
      const c = app.ledger.create(owner, { title: 'NP4', objective: '恢复技能并诚实停工', acceptance: { kind: 'owner-confirm' } })
      const b = app.ledger.bindSession(owner, { id: c.id, revision: c.revision }, sid)
      app.ledger.activate(owner, { id: b.id, revision: b.revision })

      const captured: Array<{ tools: string[]; messages: NativeMessage[] }> = []
      let stepNum = 0
      const llm = app.ctx.get('llm') as unknown as { setTestResponder(fn: (req: NativeLlmRequest) => AsyncIterable<NativeStreamChunk>): void }
      llm.setTestResponder((req) => {
        const s = ++stepNum
        captured.push({
          tools: (req.tools ?? []).map((x) => String((x as { name?: unknown }).name ?? '')),
          messages: structuredClone(req.messages as NativeMessage[]),
        })
        return (async function* () {
          if (s === 1) {
            yield { type: 'tool-call', callId: 'c1', name: 'voidia_skill_restore', arguments: { id: ret.id, revision: ret.revision } }
            yield { type: 'finish', reason: 'tool_calls', usage: { inputTokens: 100, outputTokens: 10 } }
          } else if (s === 2) {
            yield { type: 'tool-call', callId: 'c2', name: 'voidia_task_block', arguments: { code: 'INSUFFICIENT_EVIDENCE', message: '缺少一手论文' } }
            yield { type: 'finish', reason: 'tool_calls', usage: { inputTokens: 200, outputTokens: 10 } }
          } else {
            yield { type: 'text-delta', text: '已恢复技能并诚实停工。' }
            yield { type: 'finish', reason: 'stop', usage: { inputTokens: 250, outputTokens: 10 } }
          }
        })()
      })

      const agents = app.ctx.get('agents') as {
        create(o: unknown): Promise<{ agent: { followup(m: unknown): void; whenIdle(): Promise<void> }; dispose(): Promise<void> }>
      }
      const handle = await agents.create({ sessionId: sid })
      try {
        handle.agent.followup('恢复旧技能，缺资料就停工')
        await handle.agent.whenIdle()
      } finally {
        await handle.dispose()
      }

      assert.equal(captured.length, 3)
      // Step 2: 唯一 retired 技能已恢复，voidia_skill_restore 仍不收缩
      assert.deepEqual(captured[1]!.tools, captured[0]!.tools)
      assert.ok(captured[1]!.tools.includes('voidia_skill_restore'))
      // Step 3: 已 blocked，voidia_task_unblock 不中途插入；增量尾块必含 blocked 与诚实停工收口
      assert.deepEqual(captured[2]!.tools, captured[0]!.tools)
      assert.ok(!captured[2]!.tools.includes('voidia_task_unblock'))
      const tailText = extractText(captured[2]!.messages.at(-1)?.content)
      assert.match(tailText, /阶段: blocked/)
      assert.match(tailText, /诚实停工收口:/)
    } finally {
      await app.dispose()
      t.cleanup()
    }
  })
})

test('NP5 跨 Turn 隔离与持久注入锚定：Turn 2 清空上轮瞬态尾块并重算工具面，持久记忆原位保留', async () => {
  const t = makeTmp('voidia-np5-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(ws, { recursive: true })

  await withEnv({
    VOIDIA_ENGINE: 'native',
    VOIDIA_TOOL_PROFILE: 'adaptive',
    VOIDIA_NATIVE_PREFIX_STABILIZE: 'on',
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
      // 写入一条高相关跨会话记忆，让 Turn 1 触发 mem-* 持久化注入
      app.memory!.recordTurn({
        actor: 'system',
        sessionId: 'prev-np5',
        turnIndex: 0,
        speaker: 'user',
        text: '望远镜镜片口径基准值为 70mm，校准编号 OPT-555',
        occurredAtMs: Date.now() - 60_000,
      })

      const sid = 'np5-sess'
      const owner = { kind: 'owner' as const }
      const c = app.ledger.create(owner, { title: 'NP5', objective: '跨 Turn 核验', acceptance: { kind: 'owner-confirm' } })
      const b = app.ledger.bindSession(owner, { id: c.id, revision: c.revision }, sid)
      app.ledger.activate(owner, { id: b.id, revision: b.revision })

      const captured: Array<{ tools: string[]; messages: NativeMessage[] }> = []
      let callNo = 0
      const llm = app.ctx.get('llm') as unknown as { setTestResponder(fn: (req: NativeLlmRequest) => AsyncIterable<NativeStreamChunk>): void }
      llm.setTestResponder((req) => {
        const n = ++callNo
        captured.push({
          tools: (req.tools ?? []).map((x) => String((x as { name?: unknown }).name ?? '')),
          messages: structuredClone(req.messages as NativeMessage[]),
        })
        return (async function* () {
          if (n === 1) {
            yield { type: 'tool-call', callId: 't1-c1', name: 'voidia_task_block', arguments: { code: 'INSUFFICIENT_EVIDENCE', message: '缺数据' } }
            yield { type: 'finish', reason: 'tool_calls', usage: { inputTokens: 100, outputTokens: 10 } }
          } else if (n === 2) {
            yield { type: 'text-delta', text: 'Turn 1 已阻塞收口。' }
            yield { type: 'finish', reason: 'stop', usage: { inputTokens: 150, outputTokens: 10 } }
          } else {
            yield { type: 'text-delta', text: 'Turn 2 已收到补充条件。' }
            yield { type: 'finish', reason: 'stop', usage: { inputTokens: 200, outputTokens: 10 } }
          }
        })()
      })

      const agents = app.ctx.get('agents') as {
        create(o: unknown): Promise<{ agent: { followup(m: unknown): void; whenIdle(): Promise<void> }; dispose(): Promise<void> }>
      }
      const handle = await agents.create({ sessionId: sid })
      try {
        handle.agent.followup('核对望远镜镜片口径基准值 OPT-555')
        await handle.agent.whenIdle()
        handle.agent.followup('已补充条件，准备解除阻塞')
        await handle.agent.whenIdle()
      } finally {
        await handle.dispose()
      }

      assert.equal(captured.length, 3)
      // Turn 1 Step 1 注入的 mem- 在 Turn 1 Step 2 与 Turn 2 中均保留
      assert.ok(captured[0]!.messages.some((m) => m.id.startsWith('mem-')))
      assert.ok(captured[1]!.messages.some((m) => m.id.startsWith('mem-')))
      assert.ok(captured[2]!.messages.some((m) => m.id.startsWith('mem-')))

      // Turn 2 中仅有 1 条当轮瞬态尾块，不残留 Turn 1 的 ephemeral-tail / ephemeral-delta
      const turn2Ephemeral = captured[2]!.messages.filter((m) => m.id.startsWith('ephemeral-'))
      assert.equal(turn2Ephemeral.length, 1)

      // Turn 2 新回合开始时任务处于 blocked，正常放开 voidia_task_unblock
      assert.ok(!captured[1]!.tools.includes('voidia_task_unblock'))
      assert.ok(captured[2]!.tools.includes('voidia_task_unblock'))
    } finally {
      await app.dispose()
      t.cleanup()
    }
  })
})

test('NP6 能力跃迁放行：ondemand 模式下 tool_search 主动解锁不被同 Turn 防抖拦截', async () => {
  const t = makeTmp('voidia-np6-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(ws, { recursive: true })

  await withEnv({
    VOIDIA_ENGINE: 'native',
    VOIDIA_TOOL_PROFILE: 'ondemand',
    VOIDIA_NATIVE_PREFIX_STABILIZE: 'on',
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
      const sid = 'np6-sess'
      app.kb!.ingest({ uri: 'local://k1', title: 'K1', content: 'data 42', sourceTrust: 'owner' })
      const owner = { kind: 'owner' as const }
      const c = app.ledger.create(owner, { title: 'NP6', objective: '按需解锁 KB', acceptance: { kind: 'owner-confirm' } })
      const b = app.ledger.bindSession(owner, { id: c.id, revision: c.revision }, sid)
      app.ledger.activate(owner, { id: b.id, revision: b.revision })

      const capturedTools: string[][] = []
      let stepNum = 0
      const llm = app.ctx.get('llm') as unknown as { setTestResponder(fn: (req: NativeLlmRequest) => AsyncIterable<NativeStreamChunk>): void }
      llm.setTestResponder((req) => {
        const s = ++stepNum
        capturedTools.push((req.tools ?? []).map((x) => String((x as { name?: unknown }).name ?? '')))
        return (async function* () {
          if (s === 1) {
            yield { type: 'tool-call', callId: 'c1', name: 'tool_search', arguments: { groups: ['kb'] } }
            yield { type: 'finish', reason: 'tool_calls', usage: { inputTokens: 100, outputTokens: 10 } }
          } else {
            yield { type: 'text-delta', text: '已解锁' }
            yield { type: 'finish', reason: 'stop', usage: { inputTokens: 150, outputTokens: 10 } }
          }
        })()
      })

      const agents = app.ctx.get('agents') as {
        create(o: unknown): Promise<{ agent: { followup(m: unknown): void; whenIdle(): Promise<void> }; dispose(): Promise<void> }>
      }
      const handle = await agents.create({ sessionId: sid })
      try {
        handle.agent.followup('搜索知识库')
        await handle.agent.whenIdle()
      } finally {
        await handle.dispose()
      }

      assert.equal(capturedTools.length, 2)
      assert.ok(!capturedTools[0]!.includes('voidia_kb_search'))
      assert.ok(capturedTools[1]!.includes('voidia_kb_search'), 'tool_search 解锁的新工具必须在 Step 2 立即可见')
    } finally {
      await app.dispose()
      t.cleanup()
    }
  })
})

test('NP7 真实 HTTP SSE（streamOpenAiCompatible）：reasoning_content 线缆回传与前缀逐字节对齐', async () => {
  const bodies: Array<{ messages: Array<Record<string, unknown>>; tools?: unknown[] }> = []
  let reqCount = 0
  const server = createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'mock-qwen4' }] }))
      return
    }
    const chunks: Buffer[] = []
    req.on('data', (d: Buffer) => chunks.push(d))
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages: Array<Record<string, unknown>>
        tools?: unknown[]
      }
      bodies.push(parsed)
      reqCount += 1
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (reqCount === 1) {
        // 同时测试 reasoning_content 与 reasoning 共存时不重复拼接
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: '第一步思考：', reasoning: '第一步思考：' } }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: '读取 samples.txt' } }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'wire-c1', function: { name: 'read', arguments: '{"path":"samples.txt"}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 500, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 400 } } })}\n\n`)
        res.write('data: [DONE]\n\n')
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '文件内容为 HELLO-WIRE' }, finish_reason: 'stop' }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 540, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 520 } } })}\n\n`)
        res.write('data: [DONE]\n\n')
      }
      res.end()
    })
  })
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
  const addr = server.address() as { port: number }
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`

  const t = makeTmp('voidia-np7-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(ws, 'samples.txt'), 'HELLO-WIRE', 'utf8')

  try {
    await withEnv({
      VOIDIA_ENGINE: 'native',
      VOIDIA_TOOL_PROFILE: 'adaptive',
      VOIDIA_NATIVE_PREFIX_STABILIZE: 'on',
      DEEPSEEK_BASE_URL: baseUrl,
      VOIDIA_LLM_MODEL: 'mock-qwen4',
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
        credentials: { DEEPSEEK_API_KEY: 'local-test' },
      })
      try {
        const sid = 'np7-sess'
        const owner = { kind: 'owner' as const }
        const c = app.ledger.create(owner, { title: 'NP7', objective: '读取 samples.txt', acceptance: { kind: 'owner-confirm' } })
        const b = app.ledger.bindSession(owner, { id: c.id, revision: c.revision }, sid)
        app.ledger.activate(owner, { id: b.id, revision: b.revision })

        const agents = app.ctx.get('agents') as {
          create(o: unknown): Promise<{ agent: { followup(m: unknown): void; whenIdle(): Promise<void>; lastTurn?: { text?: string } }; dispose(): Promise<void> }>
        }
        const handle = await agents.create({ sessionId: sid })
        try {
          handle.agent.followup('读取工作区 samples.txt')
          await handle.agent.whenIdle()
          assert.equal(handle.agent.lastTurn?.text, '文件内容为 HELLO-WIRE')
        } finally {
          await handle.dispose()
        }
      } finally {
        await app.dispose()
      }
    })

    assert.equal(bodies.length, 2)
    // 工具定义逐字节一致
    assert.equal(JSON.stringify(bodies[1]!.tools), JSON.stringify(bodies[0]!.tools))
    // Step 2 前 N 条 wire messages 与 Step 1 逐字节一致
    assert.equal(
      JSON.stringify(bodies[1]!.messages.slice(0, bodies[0]!.messages.length)),
      JSON.stringify(bodies[0]!.messages),
    )
    // assistant 消息回传了完整且未重复拼接的 reasoning_content
    const assistantMsg = bodies[1]!.messages.find((m) => m.role === 'assistant')
    assert.equal(assistantMsg?.reasoning_content, '第一步思考：读取 samples.txt')
  } finally {
    await new Promise<void>((r) => server.close(() => r()))
    t.cleanup()
  }
})

test('NP8 逃生开关 VOIDIA_NATIVE_PREFIX_STABILIZE=off：回退旧行为', async () => {
  const t = makeTmp('voidia-np8-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(ws, { recursive: true })

  await withEnv({
    VOIDIA_ENGINE: 'native',
    VOIDIA_TOOL_PROFILE: 'adaptive',
    VOIDIA_NATIVE_PREFIX_STABILIZE: 'off',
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
      const sid = 'np8-sess'
      app.kb!.ingest({ uri: 'local://a', title: 'A', content: 'x', sourceTrust: 'owner' })
      const owner = { kind: 'owner' as const }
      const c = app.ledger.create(owner, { title: 'NP8', objective: '验证关闭开关', acceptance: { kind: 'owner-confirm' } })
      const b = app.ledger.bindSession(owner, { id: c.id, revision: c.revision }, sid)
      app.ledger.activate(owner, { id: b.id, revision: b.revision })

      const capturedTools: string[][] = []
      let stepNum = 0
      const llm = app.ctx.get('llm') as unknown as { setTestResponder(fn: (req: NativeLlmRequest) => AsyncIterable<NativeStreamChunk>): void }
      llm.setTestResponder((req) => {
        const s = ++stepNum
        capturedTools.push((req.tools ?? []).map((x) => String((x as { name?: unknown }).name ?? '')))
        return (async function* () {
          if (s === 1) {
            yield { type: 'tool-call', callId: 'c1', name: 'voidia_kb_read_chunk', arguments: { chunkId: 'bad' } }
            yield { type: 'finish', reason: 'tool_calls', usage: { inputTokens: 100, outputTokens: 10 } }
          } else {
            yield { type: 'text-delta', text: 'done' }
            yield { type: 'finish', reason: 'stop', usage: { inputTokens: 150, outputTokens: 10 } }
          }
        })()
      })

      const agents = app.ctx.get('agents') as {
        create(o: unknown): Promise<{ agent: { followup(m: unknown): void; whenIdle(): Promise<void> }; dispose(): Promise<void> }>
      }
      const handle = await agents.create({ sessionId: sid })
      try {
        handle.agent.followup('测试关闭逃生开关')
        await handle.agent.whenIdle()
      } finally {
        await handle.dispose()
      }

      assert.equal(capturedTools.length, 2)
      assert.ok(!capturedTools[0]!.includes('voidia_task_step_retry'))
      assert.ok(capturedTools[1]!.includes('voidia_task_step_retry'), '关闭开关后应回退旧行为')
    } finally {
      await app.dispose()
      t.cleanup()
    }
  })
})

test('NP9 并行 tool_calls 线缆合并与思考模式空思考兜底：避免拆出无 reasoning_content 的第 2 条 assistant 触发 400', async () => {
  const bodies: Array<{ messages: Array<Record<string, unknown>> }> = []
  let reqCount = 0
  const server = createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'deepseek-flash' }] }))
      return
    }
    const chunks: Buffer[] = []
    req.on('data', (d: Buffer) => chunks.push(d))
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages: Array<Record<string, unknown>>
      }
      bodies.push(parsed)
      reqCount += 1
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (reqCount === 1) {
        // Step 1: 思考 + 同一步返回 2 个并行 tool_calls
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: '并行查两份资料' } }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [
          { index: 0, id: 'p-c1', function: { name: 'read', arguments: '{"path":"a.txt"}' } },
          { index: 1, id: 'p-c2', function: { name: 'read', arguments: '{"path":"b.txt"}' } },
        ] }, finish_reason: 'tool_calls' }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 500, completion_tokens: 30 } })}\n\n`)
        res.write('data: [DONE]\n\n')
      } else if (reqCount === 2) {
        // Step 2: 思考为空但仍有 tool_call（模拟 DeepSeek 极短步），校验后续步自动补 reasoning_content: ""
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [
          { index: 0, id: 'p-c3', function: { name: 'read', arguments: '{"path":"a.txt"}' } },
        ] }, finish_reason: 'tool_calls' }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 560, completion_tokens: 20, prompt_cache_hit_tokens: 512 } })}\n\n`)
        res.write('data: [DONE]\n\n')
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'A+B 核验完成' }, finish_reason: 'stop' }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 600, completion_tokens: 10, prompt_cache_hit_tokens: 576 } })}\n\n`)
        res.write('data: [DONE]\n\n')
      }
      res.end()
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const addr = server.address() as { port: number }
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`

  const t = makeTmp('voidia-np9-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(ws, 'a.txt'), 'VAL-A', 'utf8')
  writeFileSync(join(ws, 'b.txt'), 'VAL-B', 'utf8')

  try {
    await withEnv({
      VOIDIA_ENGINE: 'native',
      VOIDIA_TOOL_PROFILE: 'adaptive',
      VOIDIA_NATIVE_PREFIX_STABILIZE: 'on',
      DEEPSEEK_BASE_URL: baseUrl,
      VOIDIA_LLM_MODEL: 'deepseek-flash',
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
        credentials: { DEEPSEEK_API_KEY: 'local-test' },
      })
      try {
        const sid = 'np9-sess'
        const owner = { kind: 'owner' as const }
        const c = app.ledger.create(owner, { title: 'NP9', objective: '并行读取 a/b', acceptance: { kind: 'owner-confirm' } })
        const b = app.ledger.bindSession(owner, { id: c.id, revision: c.revision }, sid)
        app.ledger.activate(owner, { id: b.id, revision: b.revision })

        const agents = app.ctx.get('agents') as {
          create(o: unknown): Promise<{ agent: { followup(m: unknown): void; whenIdle(): Promise<void>; lastTurn?: { text?: string } }; dispose(): Promise<void> }>
        }
        const handle = await agents.create({ sessionId: sid })
        try {
          handle.agent.followup('同时读 a.txt 和 b.txt')
          await handle.agent.whenIdle()
          assert.equal(handle.agent.lastTurn?.text, 'A+B 核验完成')
        } finally {
          await handle.dispose()
        }
      } finally {
        await app.dispose()
      }
    })

    assert.equal(bodies.length, 3)
    // Step 2: 并行调用合并为单条 assistant(tool_calls: [p-c1, p-c2]) 后接两条 tool
    const step2Assistants = bodies[1]!.messages.filter((m) => m.role === 'assistant')
    assert.equal(step2Assistants.length, 1, '同一步并行调用不得拆成两条 assistant')
    assert.equal(step2Assistants[0]!.reasoning_content, '并行查两份资料')
    assert.deepEqual(
      (step2Assistants[0]!.tool_calls as Array<{ id: string }>).map((x) => x.id),
      ['p-c1', 'p-c2'],
    )
    const step2Tools = bodies[1]!.messages.filter((m) => m.role === 'tool')
    assert.deepEqual(step2Tools.map((x) => x.tool_call_id), ['p-c1', 'p-c2'])

    // Step 3: Step 2 空思考仍自动补 reasoning_content: ""，杜绝 DeepSeek 思考模式 400
    const step3Assistants = bodies[2]!.messages.filter((m) => m.role === 'assistant')
    assert.equal(step3Assistants.length, 2)
    assert.equal(step3Assistants[0]!.reasoning_content, '并行查两份资料')
    assert.equal(step3Assistants[1]!.reasoning_content, '')
  } finally {
    await new Promise<void>((r) => server.close(() => r()))
    t.cleanup()
  }
})

test('NP10 M2-1 声明式编译管线：Native 启动零 agent/pre-step 瀑布钩子，owner-ui 持久同步不丢失', async () => {
  const t = makeTmp('voidia-np10-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(ws, { recursive: true })

  await withEnv({
    VOIDIA_ENGINE: 'native',
    VOIDIA_NATIVE_PREFIX_STABILIZE: 'on',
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
      const hookCount = (app.ctx as unknown as { hookCount?: (name: string) => number }).hookCount
      assert.equal(typeof hookCount, 'function')
      assert.equal(hookCount!('agent/pre-step'), 0, 'Native 引擎不得向 host.hooks 注册任何 agent/pre-step 瀑布钩子')

      const sid = 'np10-sess'
      app.ownerUiReceipts.enqueue(sid, '博士已在工作台激活任务')
      const captured: NativeMessage[][] = []
      const llm = app.ctx.get('llm') as unknown as { setTestResponder(fn: (req: NativeLlmRequest) => AsyncIterable<NativeStreamChunk>): void }
      llm.setTestResponder((req) => {
        captured.push(structuredClone(req.messages as NativeMessage[]))
        return (async function* () {
          yield { type: 'text-delta', text: '收到同步回执。' }
          yield { type: 'finish', reason: 'stop', usage: { inputTokens: 80, outputTokens: 8 } }
        })()
      })

      const agents = app.ctx.get('agents') as {
        create(o: unknown): Promise<{ agent: { followup(m: unknown): void; whenIdle(): Promise<void> }; dispose(): Promise<void> }>
      }
      const handle = await agents.create({ sessionId: sid })
      try {
        handle.agent.followup('开始第一轮')
        await handle.agent.whenIdle()
        handle.agent.followup('继续第二轮')
        await handle.agent.whenIdle()
      } finally {
        await handle.dispose()
      }

      assert.equal(captured.length, 2)
      const countOwnerUi = (msgs: readonly NativeMessage[]) =>
        msgs.filter((m) => extractText(m.content).includes('[owner-ui]')).length
      assert.equal(countOwnerUi(captured[0]!), 1, 'Turn 1 应收到 1 条 [owner-ui] 持久回执')
      assert.equal(countOwnerUi(captured[1]!), 1, 'Turn 2 应原位保留 Turn 1 的 1 条 [owner-ui] 且不重复追加')
    } finally {
      await app.dispose()
      t.cleanup()
    }
  })
})
