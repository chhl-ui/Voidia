/**
 * Wave 5A · 按模型能力分层的 `VOIDIA_HARNESS_TIER=guided|thin` 测试（HT1–HT4）。
 *
 * 验证：
 * - HT1：`resolveHarnessTier` 默认回落 `'guided'`，仅显式 `'thin'` 进入薄模式；
 * - HT2：`thin` 档动态工具面精准裁剪（保留核心任务闭环与安全边界，隐藏自动记账/技能/探针/低频工具）；
 * - HT3：`task-workbench-inject` 在 `concise: true` 时仅输出客观任务状态，剥离长篇流程说教；
 * - HT4：真实 `startRuntime` 下 `VOIDIA_HARNESS_TIER=thin` 守住 45 工具注册契约且 `tools.resolve()` 显著瘦身。
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import type { TaskId, TaskSnapshot } from '../../src/ledger/index.ts'
import { resolveHarnessTier } from '../../src/runtime/execution/harness-tier.ts'
import { startRuntime } from '../../src/runtime/start.ts'
import { attachTaskWorkbenchInjection } from '../../src/runtime/context/task-workbench-inject.ts'
import {
  EXPLORATION_ACTIVE_TOOLS,
  EXPLORATION_START_TOOLS,
  isToolVisibleInProfile,
  KB_TOOLS,
  PRIMARY_ONLY_TOOLS,
  SKILL_ACTIVE_TOOLS,
  SKILL_CANDIDATE_TOOLS,
  SKILL_LIST_TOOLS,
  SKILL_RETIRED_TOOLS,
  TASK_EXECUTION_TOOLS,
  THIN_HIDDEN_TOOLS,
} from '../../src/runtime/execution/tool-profile.ts'
import { makeTmp } from '../support/tmp.ts'

const WIN = process.platform === 'win32'

test('HT1 resolveHarnessTier 默认 guided，显式 thin 才切换薄模式', () => {
  assert.equal(resolveHarnessTier(undefined), 'guided')
  assert.equal(resolveHarnessTier(''), 'guided')
  assert.equal(resolveHarnessTier('guided'), 'guided')
  assert.equal(resolveHarnessTier('invalid-value'), 'guided')
  assert.equal(resolveHarnessTier('thin'), 'thin')
  assert.equal(resolveHarnessTier(' THIN '), 'thin')
})

test('HT2 thin 档工具面策略矩阵：裁剪低频/自动记账工具，保留最小核心闭环与已有探索单解锁', () => {
  const activeTaskBase = {
    hasBoundTask: true,
    taskPhase: 'active' as const,
    hasRetryableSteps: false,
    hasExplorationRun: false,
    isExplorationSession: false,
    isSubagent: false,
    hasKbDocuments: false,
    hasCandidateSkills: true,
    hasActiveSkills: true,
    hasRetiredSkills: true,
  }

  // guided 档保留现有行为（含真实 session/intent 工具名）
  for (const name of [
    'voidia_task_step_begin',
    'voidia_task_step_end',
    'voidia_task_note',
    'voidia_artifact_check',
    'voidia_doc_inspect',
    'voidia_skill_propose',
    'voidia_session_archive',
    'voidia_session_recall',
    'voidia_intent_create',
    'voidia_intent_list',
    'voidia_explore_start',
  ]) {
    assert.equal(isToolVisibleInProfile(name, { ...activeTaskBase, harnessTier: 'guided' }), true, `guided 档应保留 ${name}`)
  }

  // thin 档隐藏低频/自动记账/技能/探针/会话/意图及未启动的探索入口（独立显式断言打破同义反复）
  const thinTask = { ...activeTaskBase, harnessTier: 'thin' as const }
  for (const hidden of [
    ...THIN_HIDDEN_TOOLS,
    'voidia_task_step_retry',
    'voidia_session_archive',
    'voidia_session_recall',
    'voidia_intent_create',
    'voidia_intent_list',
    'voidia_skill_list',
    'voidia_skill_evaluate',
    'voidia_skill_adopt',
    'voidia_skill_reject',
    'voidia_skill_retire',
    'voidia_skill_restore',
    'voidia_explore_start',
  ]) {
    assert.equal(isToolVisibleInProfile(hidden, thinTask), false, `thin 档应隐藏 ${hidden}`)
  }

  // thin 档必须保留核心任务闭环 + 记忆 + 联网/学术 + 主会话编排
  for (const kept of [
    'voidia_task_create',
    'voidia_task_list',
    'voidia_task_get',
    'voidia_task_add_evidence',
    'voidia_task_claim_done',
    'voidia_task_block',
    'voidia_memory_recall',
    'voidia_memory_summarize',
    'voidia_academic_search',
    'voidia_web_search',
    'voidia_web_fetch',
    'voidia_subtask',
    'voidia_fanout',
  ]) {
    assert.equal(isToolVisibleInProfile(kept, thinTask), true, `thin 档必须保留 ${kept}`)
  }

  // 状态机闭合：thin 档即使存在可重试步骤，也不暴露半开的 voidia_task_step_retry
  assert.equal(isToolVisibleInProfile('voidia_task_step_retry', { ...thinTask, hasRetryableSteps: true }), false)
  // 只读子会话/探索分支在 thin 档仍保留 voidia_doc_inspect / voidia_artifact_check（受各自白名单约束）
  assert.equal(isToolVisibleInProfile('voidia_doc_inspect', { ...thinTask, isSubagent: true }), true)
  assert.equal(isToolVisibleInProfile('voidia_artifact_check', { ...thinTask, isExplorationSession: true }), true)
  // 有 KB 文档时仍解锁 KB 工具；已有探索单时解锁探索管理防死锁
  assert.equal(isToolVisibleInProfile('voidia_kb_search', { ...thinTask, hasKbDocuments: true }), true)
  assert.equal(isToolVisibleInProfile('voidia_explore_status', { ...thinTask, hasExplorationRun: true }), true)
  assert.equal(isToolVisibleInProfile('voidia_task_unblock', { ...thinTask, taskPhase: 'blocked' }), true)
  assert.equal(isToolVisibleInProfile('voidia_task_resume', { ...thinTask, taskPhase: 'paused' }), true)
})

test('HT3 task-workbench-inject concise 模式：保留客观状态，去掉长篇流程说教', async () => {
  const t = makeTmp('voidia-ht3-')
  const ws = join(t.dir, 'ws')
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(ws, 'data.csv'), 'a,b\n1,2\n', 'utf8')
  const now = Date.now()
  const task: TaskSnapshot = {
    id: 'task-ht3' as TaskId,
    revision: 2,
    title: '分析样本',
    objective: '统计 data.csv 并产出报告',
    phase: 'active',
    acceptance: { kind: 'owner-confirm' },
    budget: {},
    usage: { costUsd: 0, rounds: 0, ms: 0 },
    resume: { lastCompletedStep: 0, open: [], next: null },
    createdAt: now,
    updatedAt: now,
  }
  const ledger = {
    taskForSession: (sid: string) => (sid === 'sess-ht3' ? task : undefined),
    steps: () => [],
    evidence: () => [],
  }
  try {
    const runWith = async (concise: boolean): Promise<string> => {
      let fn: ((p: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
      const inj = attachTaskWorkbenchInjection(
        { on: (_n, handler) => { fn = handler; return () => {} } },
        { ledger, workspace: ws, concise },
      )
      try {
        const res = await fn!({ agent: { session: { id: 'sess-ht3' } } }, async () => ({ kind: 'enter', messages: [] })) as {
          messages: Array<{ content: Array<{ text: string }> }>
        }
        return res.messages[0]!.content[0]!.text
      } finally {
        inj.dispose()
      }
    }

    const guidedText = await runWith(false)
    const thinText = await runWith(true)

    assert.ok(guidedText.includes('执行纪律:'), 'guided 模式保留执行纪律')
    assert.ok(thinText.includes('[当前任务工作台]'), 'concise 模式保留标准头标记')
    assert.ok(thinText.includes('data.csv'), 'concise 模式保留工作区输入清单')
    assert.equal(thinText.includes('执行纪律:'), false, 'concise 模式应剥离长段执行纪律说教')
    assert.equal(thinText.includes('产物提示:'), false, 'concise 模式应剥离产物提示说教')
    assert.ok(thinText.length < guidedText.length * 0.65, `concise 模式文本应显著短于 guided（${thinText.length} vs ${guidedText.length}）`)
  } finally {
    t.cleanup()
  }
})

test('HT4 真实 startRuntime 下 VOIDIA_HARNESS_TIER=thin：守住 45 工具注册契约，Task 档可见工具压缩至 13 个且教学链关闭', { skip: !WIN, timeout: 180000 }, async () => {
  const t = makeTmp('voidia-ht4-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(dataRoot, 'secrets', 'firecrawl.key'), 'test-key', 'utf8')

  const priorTier = process.env.VOIDIA_HARNESS_TIER
  const priorProfile = process.env.VOIDIA_TOOL_PROFILE
  process.env.VOIDIA_HARNESS_TIER = 'thin'
  delete process.env.VOIDIA_TOOL_PROFILE

  let app: Awaited<ReturnType<typeof startRuntime>> | undefined
  try {
    app = await startRuntime({
      dataRoot,
      workspace: ws,
      mode: 'normal',
      patches: [{ id: 'llm-deepseek', disabled: true }],
    })
    assert.equal(app.toolNames.filter((n) => n.startsWith('voidia_')).length, 45, 'thin 档仍必须守住 45 工具注册契约')
    assert.equal(app.metaAssetInjection, undefined, 'thin 档应跳过教学型 metaAssetInjection 链')

    // 静态防幽灵名守卫：tool-profile.ts 全部 10 组导出常量必须 100% 属于真实已注册 toolNames
    const registeredSet = new Set(app.toolNames)
    const allProfileConstants = [
      ...TASK_EXECUTION_TOOLS,
      ...EXPLORATION_START_TOOLS,
      ...EXPLORATION_ACTIVE_TOOLS,
      ...PRIMARY_ONLY_TOOLS,
      ...KB_TOOLS,
      ...SKILL_CANDIDATE_TOOLS,
      ...SKILL_ACTIVE_TOOLS,
      ...SKILL_RETIRED_TOOLS,
      ...SKILL_LIST_TOOLS,
      ...THIN_HIDDEN_TOOLS,
    ]
    const ghosts = [...new Set(allProfileConstants)].filter((name) => !registeredSet.has(name))
    assert.deepEqual(ghosts, [], `tool-profile.ts 存在幽灵工具名：${ghosts.join(', ')}`)

    const owner = { kind: 'owner' as const }
    const created = app.ledger.create(owner, {
      title: 'Thin 验证',
      objective: '核对 thin 档可见工具数',
      acceptance: { kind: 'owner-confirm' },
    })
    const active = app.ledger.activate(owner, { id: created.id, revision: created.revision })
    const sid = 'sess-ht4-main'
    app.ledger.bindSession(owner, { id: active.id, revision: active.revision }, sid)

    const toolsSvc = app.ctx.get('tools') as {
      resolve(ctx: { agent: unknown; modelSelection: unknown; signal: AbortSignal }): Promise<{ dispose(): void }>
      schemas(scope?: unknown, toolSet?: unknown): Array<{ name: string }>
    }
    const fakeAgent = { session: { id: sid } }
    const ac = new AbortController()
    const ts = await toolsSvc.resolve({
      agent: fakeAgent,
      modelSelection: { provider: 'deepseek-official', model: 'deepseek-flash' },
      signal: ac.signal,
    })
    try {
      const visible = toolsSvc.schemas(fakeAgent, ts)
        .map((s) => s.name)
        .filter((n) => n.startsWith('voidia_'))
        .sort()
      assert.deepEqual(
        visible,
        [
          'voidia_academic_search',
          'voidia_fanout',
          'voidia_memory_recall',
          'voidia_memory_summarize',
          'voidia_subtask',
          'voidia_task_add_evidence',
          'voidia_task_block',
          'voidia_task_claim_done',
          'voidia_task_create',
          'voidia_task_get',
          'voidia_task_list',
          'voidia_web_fetch',
          'voidia_web_search',
        ],
        `thin 档空 KB active 任务应精确暴露 13 个核心 voidia_* 工具，实得 ${visible.length}: ${visible.join(', ')}`,
      )
    } finally {
      ts.dispose()
    }

    // 离屏自主时钟会话在 thin 档下自动回落 guided，保留 voidia_session_recall / voidia_intent_create 等时钟白名单工具
    const clockAgent = { session: { id: 'voidia-clock-ht4-verify' } }
    const clockTs = await toolsSvc.resolve({
      agent: clockAgent,
      modelSelection: { provider: 'deepseek-official', model: 'deepseek-flash' },
      signal: new AbortController().signal,
    })
    try {
      const clockVisible = new Set(toolsSvc.schemas(clockAgent, clockTs).map((s) => s.name))
      assert.ok(clockVisible.has('voidia_session_recall'), 'voidia-clock-* 会话应豁免 thin 隐藏并保留 voidia_session_recall')
      assert.ok(clockVisible.has('voidia_intent_create'), 'voidia-clock-* 会话应豁免 thin 隐藏并保留 voidia_intent_create')
    } finally {
      clockTs.dispose()
    }
  } finally {
    if (priorTier === undefined) delete process.env.VOIDIA_HARNESS_TIER
    else process.env.VOIDIA_HARNESS_TIER = priorTier
    if (priorProfile === undefined) delete process.env.VOIDIA_TOOL_PROFILE
    else process.env.VOIDIA_TOOL_PROFILE = priorProfile
    if (app !== undefined) await app.dispose()
    t.cleanup()
  }
})
